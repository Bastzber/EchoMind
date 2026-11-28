# -*- coding: utf-8 -*-
"""波形 / 裁剪 / 淡入淡出 / 临时文件（从 backend/main.py 搬出来，行为不变）。

_waveform_payload 被 api/routers/files.py 通过 _deps 桥按名字回 main 取，
所以 main.py 里保留同名再导出。
"""

import os
import re
import math
import time
import asyncio
from pathlib import Path
from typing import Dict, Any, Optional

from fastapi import APIRouter, HTTPException, Query

import config
from core.database import get_db_manager
from core.errors import SoundBotAPIError
from api.routers import _deps as _d
from models import schemas
from utils.logger import logger

router = APIRouter()


def validate_path(path: str, allow_absolute: bool = True) -> bool:
    """和 main.py 里同名函数同义（拷一份，避免循环依赖）。"""
    if not path:
        return False
    if '\x00' in path:
        return False
    normalized = os.path.normpath(path)
    if any(component == ".." for component in re.split(r"[\\/]", path)):
        return False
    if not allow_absolute and os.path.isabs(normalized):
        return False
    return True


async def _run_audio_work(*args, **kwargs):
    """main.py 的线程池包装，走 _deps 桥（不能 import main，打包后会二次执行入口）。"""
    return await _d.call("_run_audio_work", *args, **kwargs)


def _schedule_project_reconcile(*args, **kwargs):
    return _d.call("_schedule_project_reconcile", *args, **kwargs)

@router.get("/api/waveform")
async def get_waveform(path: str = Query(..., description="音频文件路径")):
    """
    获取音频波形数据

    优先从 SQLite 数据库读取缓存的波形数据，如果没有则实时计算并缓存。
    将原始波形降采样到 2000 个峰值点，用于前端波形显示。

    返回格式：
    {
        "peaks": [0.1, 0.4, -0.3, ...],  # 降采样后的峰值数组
        "duration": 12.4,                  # 时长（秒）
        "sample_rate": 48000,               # 采样率
        "channels": 2,                       # 声道数
        "cached": true                       # 是否从缓存读取
    }
    """
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default') or 'default'
    return await _waveform_payload(path, current_project_id)


async def _waveform_payload(file_path: str, project_id: str) -> Dict[str, Any]:
    from core.audio_service import get_audio_service, AudioServiceError

    service = get_audio_service()
    db_manager = get_db_manager()
    record = db_manager.get_file(file_path, project_id)
    try:
        fingerprint = await _run_audio_work(service.fingerprint, file_path)
        cached_peaks = record.get_peaks() if record else None
        artifact = (
            db_manager.get_artifact(project_id, record.file_uuid, "waveform")
            if record else None
        )
        if (
            record
            and cached_peaks
            and len(cached_peaks) == config.WAVEFORM_PEAK_COUNT
            and all(
                isinstance(value, (int, float))
                and math.isfinite(value)
                and 0 <= value <= 1
                for value in cached_peaks
            )
            and artifact
            and artifact.get("state") == "ready"
            and record.source_fingerprint == fingerprint.source_key
            and record.waveform_fingerprint == fingerprint.key
            and str(record.waveform_version) == str(fingerprint.waveform_version)
        ):
            return {
                "file_id": record.file_uuid,
                "peaks": cached_peaks,
                "duration": record.duration,
                "sample_rate": record.sample_rate,
                "channels": record.channels,
                "cached": True,
                "source_fingerprint": fingerprint.source_key,
                "waveform_version": fingerprint.waveform_version,
            }

        waveform = await _run_audio_work(service.waveform, file_path)
        metadata = (
            None if record else await _run_audio_work(service.probe, file_path)
        )
        if record:
            source_changed = (
                record.source_fingerprint != waveform.fingerprint.source_key
            )
            updated = db_manager.update_peaks(
                file_path,
                waveform.peaks,
                project_id,
                source_fingerprint=waveform.fingerprint.source_key,
                waveform_fingerprint=waveform.fingerprint.key,
                waveform_version=int(waveform.fingerprint.waveform_version),
            )
            if not updated:
                raise SoundBotAPIError(
                    "waveform_cache_update_failed",
                    "波形已计算，但缓存状态更新失败",
                    status_code=503,
                    retryable=True,
                )
            if source_changed:
                from core.search_engine import reset_optimized_searcher
                from core.ai_chat_service import reset_ai_chat_service

                reset_optimized_searcher(project_id)
                reset_ai_chat_service(project_id)
                _schedule_project_reconcile(
                    project_id,
                    ("audio_vector", "text_vector"),
                    reason="source_changed",
                )
        return {
            "file_id": record.file_uuid if record else None,
            "peaks": waveform.peaks,
            "duration": waveform.duration,
            "sample_rate": waveform.sample_rate,
            "channels": record.channels if record else metadata.channels,
            "cached": False,
            "source_fingerprint": waveform.fingerprint.source_key,
            "waveform_version": waveform.fingerprint.waveform_version,
        }
    except AudioServiceError as exc:
        if record:
            db_manager.set_artifact_state(
                project_id,
                record.file_uuid,
                "waveform",
                "failed",
                error_code=exc.code,
                error_message=exc.message,
            )
        raise SoundBotAPIError(
            exc.code,
            exc.message,
            status_code=404 if exc.code == "audio_not_found" else 422,
            retryable=exc.retryable,
            details=exc.details,
        )


@router.post("/api/v1/waveforms/batch")
async def get_waveforms_batch(request: schemas.WaveformBatchRequest):
    project_id = request.project_id or getattr(config, 'CURRENT_PROJECT_ID', 'default')
    semaphore = asyncio.Semaphore(4)

    async def load(file_id: str) -> Dict[str, Any]:
        async with semaphore:
            record = get_db_manager().get_file_by_uuid(file_id, project_id)
            if not record:
                return {
                    "file_id": file_id,
                    "ok": False,
                    "error": {
                        "code": "file_not_found",
                        "message": "文件不存在",
                        "retryable": False,
                        "details": {},
                    },
                }
            try:
                payload = await _waveform_payload(record.path, project_id)
                return {"file_id": file_id, "ok": True, **payload}
            except SoundBotAPIError as exc:
                return {"file_id": file_id, "ok": False, "error": exc.payload}

    items = await asyncio.gather(*(load(file_id) for file_id in request.file_ids))
    return {"project_id": project_id, "items": items}

def _render_audio_edit(
    source_file: Path,
    output_path: Path,
    *,
    start: float = 0.0,
    end: Optional[float] = None,
    fade_in: float = 0.0,
    fade_out: float = 0.0,
) -> Dict[str, Any]:
    """Decode once through AudioService and atomically export a PCM WAV."""
    import numpy as np
    from core.audio_service import get_audio_service, AudioServiceError

    service = get_audio_service()
    decoded = service.decode(source_file, mono=False)
    total_frames = int(decoded.samples.shape[0])
    start_frame = max(0, int(float(start) * decoded.sample_rate))
    end_frame = (
        total_frames
        if end is None
        else min(total_frames, int(float(end) * decoded.sample_rate))
    )
    if start_frame >= total_frames or end_frame <= start_frame:
        raise AudioServiceError(
            "invalid_clip_range",
            "裁切范围超出音频时长",
            details={"start": start, "end": end, "duration": decoded.duration},
        )
    samples = np.array(decoded.samples[start_frame:end_frame], copy=True)
    frame_count = int(samples.shape[0])
    fade_in_frames = min(frame_count, max(0, int(float(fade_in) * decoded.sample_rate)))
    fade_out_frames = min(frame_count, max(0, int(float(fade_out) * decoded.sample_rate)))
    if fade_in_frames:
        samples[:fade_in_frames] *= np.linspace(
            0.0, 1.0, fade_in_frames, dtype=np.float32
        )[:, None]
    if fade_out_frames:
        samples[-fade_out_frames:] *= np.linspace(
            1.0, 0.0, fade_out_frames, dtype=np.float32
        )[:, None]
    exported = service.export_wav(output_path, samples, decoded.sample_rate)
    return {
        "path": exported,
        "duration": float(frame_count / decoded.sample_rate),
    }


def _raise_audio_edit_error(exc: Exception) -> None:
    from core.audio_service import AudioServiceError

    if isinstance(exc, AudioServiceError):
        raise SoundBotAPIError(
            exc.code,
            exc.message,
            status_code=400 if exc.code == "invalid_clip_range" else 422,
            retryable=exc.retryable,
            details=exc.details,
        )
    raise exc

@router.post("/api/export/clip", response_model=schemas.ClipResponse)
async def export_clip(request: schemas.ClipRequest):
    """
    裁切音频片段

    - **path**: 源音频文件路径
    - **start**: 裁切起始时间（秒）
    - **end**: 裁切结束时间（秒）
    - **output**: 输出文件路径（可选，默认在原文件同目录添加 _clip 后缀）
    - **temp_file**: 是否创建临时文件（用于拖拽导出，会在系统临时目录创建）
    """
    logger.info(f"[裁切请求] path={request.path}, start={request.start}, end={request.end}, temp_file={request.temp_file}")

    source_file = config.validate_audio_path(request.path)

    if request.start >= request.end:
        raise HTTPException(status_code=400, detail="起始时间必须小于结束时间")

    try:
        if request.temp_file:
            import uuid
            temp_name = f"clip_{int(time.time())}_{uuid.uuid4().hex[:8]}.wav"
            output_path = Path(config.get_temp_clip_dir()) / temp_name
        elif request.output:
            if not validate_path(request.output):
                raise HTTPException(status_code=400, detail="输出路径包含非法字符")
            output_path = Path(request.output)
        else:
            output_path = source_file.parent / f"{source_file.stem}_clip.wav"
        result = await _run_audio_work(
            _render_audio_edit,
            source_file,
            output_path,
            start=request.start,
            end=request.end,
        )

        return schemas.ClipResponse(
            success=True,
            output_path=str(result["path"]),
            duration=result["duration"],
            message=f"成功裁切 {request.start:.2f}s - {request.end:.2f}s"
        )
    except (HTTPException, SoundBotAPIError):
        raise
    except Exception as e:
        logger.error(f"裁切失败: {e}")
        _raise_audio_edit_error(e)


# ==================== 删除临时文件 ====================

@router.delete("/api/temp/{file_path:path}")
async def delete_temp_file(file_path: str):
    """
    删除临时文件

    - **file_path**: 临时文件路径（URL编码）
    """
    import os

    try:
        # 安全检查：确保文件在临时目录内
        abs_path = Path(file_path).resolve()
        temp_dir_path = Path(config.get_temp_clip_dir()).resolve()
        try:
            abs_path.relative_to(temp_dir_path)
        except ValueError:
            raise HTTPException(status_code=400, detail="只能删除临时目录中的文件")

        # 删除文件
        if abs_path.exists():
            abs_path.unlink()
            return {"success": True, "message": f"已删除临时文件: {abs_path.name}"}
        else:
            return {"success": True, "message": "文件不存在"}

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"删除临时文件失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ==================== 音频淡入淡出 ====================

@router.post("/api/audio/fade", response_model=schemas.FadeResponse)
async def audio_fade(request: schemas.FadeRequest):
    """
    音频淡入淡出
    
    - **path**: 音频文件路径
    - **fade_in**: 淡入时长（秒）
    - **fade_out**: 淡出时长（秒）
    - **output**: 输出文件路径（可选，默认在原文件同目录添加 _fade 后缀）
    """
    source_file = config.validate_audio_path(request.path)
    
    try:
        if request.output:
            if not validate_path(request.output):
                raise HTTPException(status_code=400, detail="输出路径包含非法字符")
            output_path = Path(request.output)
        else:
            output_path = source_file.parent / f"{source_file.stem}_fade.wav"
        result = await _run_audio_work(
            _render_audio_edit,
            source_file,
            output_path,
            fade_in=request.fade_in,
            fade_out=request.fade_out,
        )
        
        return schemas.FadeResponse(
            success=True,
            output_path=str(result["path"]),
            message=f"淡入: {request.fade_in}s, 淡出: {request.fade_out}s"
        )
    except (HTTPException, SoundBotAPIError):
        raise
    except Exception as e:
        logger.error(f"淡入淡出处理失败: {e}")
        _raise_audio_edit_error(e)


# ==================== 裁切并淡入淡出 ====================

@router.post("/api/export/clip_with_fade", response_model=schemas.ClipResponse)
async def export_clip_with_fade(request: schemas.ClipWithFadeRequest):
    """
    裁切音频片段并应用淡入淡出

    - **path**: 源音频文件路径
    - **start**: 裁切起始时间（秒）
    - **end**: 裁切结束时间（秒）
    - **fade_in**: 淡入时长（秒）
    - **fade_out**: 淡出时长（秒）
    - **temp_file**: 是否创建临时文件
    """
    import uuid

    source_file = config.validate_audio_path(request.path)

    if request.start >= request.end:
        raise HTTPException(status_code=400, detail="起始时间必须小于结束时间")

    try:
        if request.temp_file:
            temp_name = f"clip_fade_{int(time.time())}_{uuid.uuid4().hex[:8]}.wav"
            output_path = Path(config.get_temp_clip_dir()) / temp_name
        else:
            output_path = source_file.parent / f"{source_file.stem}_clip_fade.wav"
        result = await _run_audio_work(
            _render_audio_edit,
            source_file,
            output_path,
            start=request.start,
            end=request.end,
            fade_in=request.fade_in,
            fade_out=request.fade_out,
        )

        return schemas.ClipResponse(
            success=True,
            output_path=str(result["path"]),
            duration=result["duration"],
            message=f"裁切 {request.start:.2f}s - {request.end:.2f}s, 淡入 {request.fade_in}s, 淡出 {request.fade_out}s"
        )
    except (HTTPException, SoundBotAPIError):
        raise
    except Exception as e:
        logger.error(f"裁切并淡入淡出失败: {e}")
        _raise_audio_edit_error(e)


# ==================== 验证临时文件 ====================

@router.get("/api/clip/verify")
async def verify_clip(file_path: str = Query(..., description="临时文件路径")):
    """
    验证临时文件是否存在

    - **file_path**: 临时文件路径（URL编码）
    """
    abs_path = Path(file_path).resolve()
    temp_dir_path = Path(config.get_temp_clip_dir()).resolve()
    try:
        abs_path.relative_to(temp_dir_path)
    except ValueError:
        raise HTTPException(status_code=400, detail="只能验证临时目录中的文件")

    exists = abs_path.exists() and abs_path.is_file()

    return {
        "exists": exists,
        "path": str(abs_path),
        "size": abs_path.stat().st_size if exists else 0
    }

