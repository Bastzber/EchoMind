# -*- coding: utf-8 -*-
"""音色 / TTS 相关接口（从 backend/main.py 搬出来，行为不变）。

包含：
  GET  /api/v1/tts/status
  GET  /api/v1/voice/profiles          PATCH/DELETE /api/v1/voice/profiles/{id}
  GET  /api/v1/voice/omnivoice/status  POST /api/v1/voice/omnivoice/download
  POST /api/v1/voice/clone             POST /api/v1/voice/speak
  POST /api/v1/voice/export            POST /api/v1/voice/save-to-library
"""

import os
import asyncio
from datetime import datetime
from pathlib import Path
from typing import Optional, List

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query
from pydantic import BaseModel

import config
from core.database import get_db_manager
from core.errors import SoundBotAPIError
from core.websocket_manager import get_ws_manager
from api.routers import _deps as _d
from utils.logger import logger

router = APIRouter()


async def _run_main_async(name, *args, **kwargs):
    """把 main.py 里的异步函数通过 _deps 桥调起来（background_tasks 需要 awaitable）。"""
    return await _d.call(name, *args, **kwargs)

@router.get("/api/v1/tts/status")
async def tts_status():
    from core import tts

    return {"success": True, **(await asyncio.to_thread(tts.status))}


class VoiceCloneRequest(BaseModel):
    path: str
    name: str = ""
    duration: Optional[float] = 0.0
    provider: str = "volc"
    ref_text: str = ""


class VoiceSpeakRequest(BaseModel):
    text: str
    speaker_id: str = ""
    profile_id: str = ""
    # 合成引擎：下拉框选什么就用什么，不被「这条档案是谁建的」绑死。
    # 空字符串时退回档案自带的 provider（兼容老前端）。
    engine: str = ""
    save_dir: Optional[str] = None
    channels: int = 1
    sample_rate: int = 24000


@router.get("/api/v1/voice/profiles")
async def voice_profiles():
    """已克隆的音色列表 + 各本地引擎在不在。"""
    from core import tts as _tts
    from core.voice_clone import engine_name, load_profiles, voicestudio_available

    engines = {"breeze": False, "voicestudio": False, "omnivoice": False}
    try:
        engines["breeze"] = bool(_tts.breeze_available())
    except Exception:
        pass
    try:
        engines["voicestudio"] = bool(await asyncio.to_thread(voicestudio_available))
    except Exception:
        pass
    try:
        from core import omnivoice_local

        engines["omnivoice"] = bool(omnivoice_local.available())
    except Exception:
        pass
    return {"success": True, "engine": engine_name(), "engines": engines, "profiles": load_profiles()}


@router.get("/api/v1/voice/omnivoice/status")
async def voice_omnivoice_status():
    """内置 OmniVoice 引擎：权重在不在、worker 能不能起。"""
    from core import omnivoice_local

    state = await asyncio.to_thread(omnivoice_local.weights_state)
    return {"success": True, **state}


@router.post("/api/v1/voice/omnivoice/download")
async def voice_omnivoice_download(background_tasks: BackgroundTasks):
    """下载内置 OmniVoice 权重（约 3.1 GB）。返回 job_id，前端轮询状态。"""
    from core import omnivoice_local

    if omnivoice_local.available():
        return {"success": True, "already": True, "path": omnivoice_local.find_local_weights()}

    # 原代码直接用了模块级没定义的 db_manager，一调下载就 NameError
    db_manager = get_db_manager()
    job_id = db_manager.create_job("default", "omnivoice_download", 1)

    async def _run() -> None:
        try:
            result = await asyncio.to_thread(omnivoice_local.download_weights)
            if result.get("ok"):
                db_manager.update_job(job_id, state="completed", processed=1, stage="done")
            else:
                db_manager.update_job(job_id, state="failed", stage="failed",
                                      error=str(result.get("error") or "下载失败")[:300])
        except Exception as exc:  # noqa: BLE001
            db_manager.update_job(job_id, state="failed", stage="failed", error=str(exc)[:300])

    background_tasks.add_task(_run)
    return {"success": True, "job_id": job_id, "size_gb": 3.1}


@router.post("/api/v1/voice/clone")
async def voice_clone_endpoint(payload: VoiceCloneRequest):
    """用一段人声复刻音色。"""
    from core.voice_clone import clone_voice

    if not payload.path:
        raise HTTPException(status_code=422, detail="path 不能为空")
    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(
        None,
        lambda: clone_voice(
            payload.path,
            payload.name,
            payload.duration or 0.0,
            getattr(payload, "provider", "volc") or "volc",
            getattr(payload, "ref_text", "") or "",
        ),
    )
    if not result.get("ok"):
        raise SoundBotAPIError("voice_clone_failed", str(result.get("error") or "复刻失败"), status_code=400)
    return {"success": True, **result}


@router.post("/api/v1/voice/speak")
async def voice_speak_endpoint(payload: VoiceSpeakRequest):
    """用克隆音色合成语音；breeze 档案走本地模型，其余走豆包。"""
    from core import tts
    from core.voice_clone import load_profiles, speak

    profile = None
    if payload.profile_id:
        profile = next((item for item in load_profiles() if str(item.get("id")) == payload.profile_id), None)
    elif payload.speaker_id:
        profile = next((item for item in load_profiles() if str(item.get("speaker_id")) == payload.speaker_id), None)

    # 引擎以请求里的选择为准；没传才看档案自己的 provider。
    # 以前只看 provider：用户在下拉框里换引擎完全没效果，克隆出来永远是同一个声音。
    engine = (payload.engine or "").strip().lower()
    if not engine and profile:
        engine = str(profile.get("provider") or "").strip().lower()

    if engine in ("voicestudio", "vs"):
        from core.voice_clone import ensure_voicestudio_profile, vs_speak_to_cache

        if not profile:
            raise SoundBotAPIError("profile_required", "先选一个音色（或先克隆一个）", status_code=400)
        mapped = await asyncio.to_thread(ensure_voicestudio_profile, profile)
        if not mapped.get("ok"):
            raise SoundBotAPIError(
                "voicestudio_unavailable",
                str(mapped.get("error") or "VoiceStudio 不可用"),
                status_code=400,
            )
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None,
            lambda: vs_speak_to_cache(payload.text, str(mapped.get("id") or "default")),
        )
        if not result.get("ok"):
            raise SoundBotAPIError("voice_speak_failed", str(result.get("error") or "合成失败"), status_code=400)
        return {"success": True, "path": result.get("path"), "provider": "voicestudio"}

    if engine in ("omnivoice", "builtin", "native"):
        # 内置 OmniVoice：不依赖 VoiceStudio，自己加载模型、自己在子进程里跑
        import hashlib as _hashlib
        import time as _time

        from core import omnivoice_local
        from core import tts as _tts

        if not omnivoice_local.available():
            raise SoundBotAPIError(
                "omnivoice_weights_missing",
                "内置 OmniVoice 模型还没下载（约 3.1 GB）。点「下载模型」下一次，之后离线也能用。",
                status_code=400,
            )
        sample = str((profile or {}).get("sample") or "")
        ref_text = str((profile or {}).get("ref_text") or "").strip()
        use_ref = sample if (sample and os.path.isfile(sample)) else ""
        if use_ref and not ref_text:
            # 零样本克隆必须成对给样音和原话，缺了就退回默认声音（跟 Breeze 一个坑）
            raise SoundBotAPIError(
                "voice_ref_text_missing",
                "这条音色缺「样音文稿」，OmniVoice 会念成默认声音。点音色列表里的「补文稿」补上这句原话。",
                status_code=400,
            )
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None,
            lambda: omnivoice_local.synth(payload.text, ref_audio=use_ref, ref_text=ref_text),
        )
        if not result.get("ok"):
            raise SoundBotAPIError(
                "voice_speak_failed", str(result.get("error") or "合成失败"), status_code=400
            )
        sample_rate = int(result.get("sample_rate") or 24000)
        wav = _tts._pcm_to_wav(result.get("pcm") or b"", channels=1, sample_rate=sample_rate)
        digest = _hashlib.sha1((payload.text + str(_time.time())).encode("utf-8")).hexdigest()[:16]
        target = _tts.cache_dir() / ("omni-%s.wav" % digest)
        target.write_bytes(wav)
        return {"success": True, "path": str(target), "provider": "omnivoice"}

    if engine == "breeze":
        from core import tts as _tts

        sample = str((profile or {}).get("sample") or "")
        ref_text = str((profile or {}).get("ref_text") or "").strip()
        # Breeze 的克隆是零样本：ref_audio 和 ref_text 必须成对给，少一个服务端直接拒。
        # 以前少给就被静默降级成默认声音 —— 用户看到的就是「克隆了但都一样」。
        if not sample or not os.path.isfile(sample):
            raise SoundBotAPIError(
                "voice_sample_missing",
                "这个音色没有样音文件，Breeze 没法复用它。改用 VoiceStudio 或豆包，或重新克隆一个。",
                status_code=400,
            )
        if not ref_text:
            raise SoundBotAPIError(
                "voice_ref_text_missing",
                "这个音色缺「样音文稿」，Breeze 会用默认声音念。点音色列表里的「补文稿」补上这句原话，再生成。",
                status_code=400,
            )
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None,
            lambda: _tts.breeze_speak(
                payload.text,
                ref_audio=sample,
                ref_text=ref_text,
                channels=2 if int(getattr(payload, "channels", 1) or 1) >= 2 else 1,
                sample_rate=int(getattr(payload, "sample_rate", 24000) or 24000),
            ),
        )
        if not result.get("ok"):
            raise SoundBotAPIError("voice_speak_failed", str(result.get("error") or "合成失败"), status_code=400)
        return {"success": True, "path": result.get("path"), "provider": "breeze"}

    if profile and (profile.get("provider") or "") == "voicestudio":
        # VoiceStudio 那边已经存了音色档案，这里只按档案 id 让它合成
        from core.voice_clone import vs_speak_to_cache

        voice_ref = str(profile.get("speaker_id") or profile.get("name") or "default")
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None,
            lambda: vs_speak_to_cache(payload.text, voice_ref),
        )
        if not result.get("ok"):
            raise SoundBotAPIError("voice_speak_failed", str(result.get("error") or "合成失败"), status_code=400)
        return {"success": True, "path": result.get("path"), "provider": "voicestudio"}

    if profile and (profile.get("provider") or "volc") == "breeze":
        sample = str(profile.get("sample") or "")
        ref_text = str(profile.get("ref_text") or "").strip()
        if not sample or not os.path.isfile(sample):
            raise SoundBotAPIError(
                "voice_sample_missing",
                "这个音色没有样音文件，Breeze 没法复用它。改用 VoiceStudio 或豆包，或重新克隆一个。",
                status_code=400,
            )
        if not ref_text:
            raise SoundBotAPIError(
                "voice_ref_text_missing",
                "这个音色缺「样音文稿」，Breeze 会用默认声音念。点音色列表里的「补文稿」补上这句原话，再生成。",
                status_code=400,
            )
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None,
            lambda: tts.breeze_speak(
                payload.text,
                ref_audio=sample,
                ref_text=ref_text,
                channels=2 if int(getattr(payload, "channels", 1) or 1) >= 2 else 1,
                sample_rate=int(getattr(payload, "sample_rate", 24000) or 24000),
            ),
        )
        if not result.get("ok"):
            raise SoundBotAPIError("voice_speak_failed", str(result.get("error") or "合成失败"), status_code=400)
        return {"success": True, "path": result.get("path"), "provider": "breeze"}

    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(None, speak, payload.text, payload.speaker_id, payload.save_dir)
    if not result.get("ok"):
        raise SoundBotAPIError("voice_speak_failed", str(result.get("error") or "合成失败"), status_code=400)
    return {"success": True, **result}


class VoiceProfilePatch(BaseModel):
    name: Optional[str] = None
    ref_text: Optional[str] = None


@router.patch("/api/v1/voice/profiles/{profile_id}")
async def voice_update_profile(profile_id: str, payload: VoiceProfilePatch):
    from core.voice_clone import update_profile

    updated = update_profile(profile_id, payload.name, payload.ref_text)
    if not updated:
        raise HTTPException(status_code=404, detail="音色不存在")
    return {"success": True, "profile": updated}


@router.delete("/api/v1/voice/profiles/{profile_id}")
async def voice_delete_profile(profile_id: str):
    from core.voice_clone import delete_profile

    if not delete_profile(profile_id):
        raise HTTPException(status_code=404, detail="音色不存在")
    return {"success": True}


class VoiceExportRequest(BaseModel):
    source: str
    destination: str
    overwrite: bool = True


class VoiceSaveToLibraryRequest(BaseModel):
    source: str
    folder: str = "克隆语音"
    project_id: str = "default"


def _app_generated_roots() -> List[str]:
    from core.path_guard import app_generated_roots

    return app_generated_roots()


def _voice_source_path(source: str) -> Path:
    """克隆/合成的结果可以来自 tts_cache，也可以来自库内已有文件。"""
    from core.path_guard import PathOutsideLibrary, resolve_generated_source

    db_manager = get_db_manager()
    project_id = str(getattr(config, "CURRENT_PROJECT_ID", "default") or "default")
    try:
        roots = db_manager.list_library_roots(project_id)
    except Exception:
        roots = []
    try:
        return resolve_generated_source(source, roots, field="source")
    except PathOutsideLibrary as exc:
        raise HTTPException(status_code=403, detail=str(exc))


def _unique_target(folder: Path, stem: str, suffix: str = ".wav") -> Path:
    """同名就加 _1 _2，绝不静默覆盖用户已有的文件。"""
    candidate = folder / (stem + suffix)
    index = 1
    while candidate.exists():
        candidate = folder / ("%s_%d%s" % (stem, index, suffix))
        index += 1
    return candidate


@router.get("/api/v1/voice/cache")
async def voice_cache_list():
    """列出克隆缓存里的生成结果（带文本/音色/是否入库），供「未入库的生成」分组用。"""
    from core import tts as _tts

    return {"success": True, **_tts.list_cache_files()}


class VoiceCacheDirRequest(BaseModel):
    dir: str
    migrate: bool = False


@router.post("/api/v1/voice/cache/dir")
async def voice_cache_set_dir(payload: VoiceCacheDirRequest):
    """改克隆缓存目录；migrate=true 时把旧目录里的文件搬过去。"""
    from core import tts as _tts

    result = _tts.set_cache_dir(payload.dir, migrate=bool(payload.migrate))
    if not result.get("ok"):
        raise HTTPException(status_code=400, detail=str(result.get("error") or "改目录失败"))
    return {"success": True, **result}


class VoiceCacheCleanupRequest(BaseModel):
    only_unsaved: bool = True


@router.post("/api/v1/voice/cache/cleanup")
async def voice_cache_cleanup(payload: VoiceCacheCleanupRequest = VoiceCacheCleanupRequest()):
    """清理缓存：默认只删「既没入库也没导出过」的生成结果。"""
    from core import tts as _tts

    result = _tts.cleanup_cache(only_unsaved=bool(payload.only_unsaved))
    return {"success": True, **result}


class VoiceCacheDeleteRequest(BaseModel):
    path: str


@router.post("/api/v1/voice/cache/delete")
async def voice_cache_delete(payload: VoiceCacheDeleteRequest):
    from core import tts as _tts

    result = _tts.delete_cache_file(payload.path)
    if not result.get("ok"):
        raise HTTPException(status_code=400, detail=str(result.get("error") or "删除失败"))
    return {"success": True, **result}


@router.post("/api/v1/voice/export")
async def voice_export_endpoint(payload: VoiceExportRequest):
    """导出克隆/合成的语音到用户选定的任意目录。

    这是「另存为」，不走素材库边界校验：位置来自系统保存对话框，用户选哪里就写哪里。
    只挡空路径、相对路径、指向目录、以及没带 overwrite 的覆盖。
    """
    import shutil as _shutil

    src = _voice_source_path(payload.source)
    if not src.is_file():
        raise HTTPException(status_code=404, detail="源文件不存在")

    raw_dest = str(payload.destination or "").strip()
    if not raw_dest:
        raise HTTPException(status_code=422, detail="destination 不能为空")
    if not os.path.isabs(raw_dest):
        raise HTTPException(status_code=422, detail="destination 必须是绝对路径：%s" % raw_dest)
    dest = Path(os.path.abspath(raw_dest))
    if dest.is_dir():
        raise HTTPException(status_code=400, detail="目标是一个文件夹：%s" % dest)
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="目标文件夹建不出来：%s" % exc)
    if dest.exists() and not payload.overwrite:
        raise HTTPException(status_code=409, detail="目标文件已存在")

    try:
        if os.path.normcase(str(dest)) != os.path.normcase(str(src.resolve())):
            temp = Path(str(dest) + ".part")
            try:
                _shutil.copy2(str(src), temp)
                os.replace(temp, dest)
            finally:
                if temp.exists():
                    try:
                        temp.unlink()
                    except Exception:
                        pass
    except Exception as exc:
        raise SoundBotAPIError("export_failed", f"导出失败：{exc}", status_code=500)
    logger.info("[克隆] 导出 %s -> %s", src, dest)
    # 导出成功就回收缓存副本（审计 F12：导出后缓存还留一份，只涨不减）。
    # 只有缓存目录里的文件才删；库内文件绝不动。
    cache_removed = False
    try:
        from core import tts as _tts

        if dest.stat().st_size > 0 and _tts.cache_dir().resolve() in src.resolve().parents:
            _tts.mark_sidecar(src, exported=True, exported_to=str(dest))
            cache_removed = bool(_tts.delete_cache_file(str(src)).get("removed"))
    except Exception as exc:
        logger.debug("[克隆] 回收缓存副本失败（不影响导出）: %s", exc)
    return {"success": True, "path": str(dest), "size": dest.stat().st_size, "cache_removed": cache_removed}


@router.post("/api/v1/voice/save-to-library")
async def voice_save_to_library_endpoint(
    payload: VoiceSaveToLibraryRequest,
    background_tasks: BackgroundTasks,
):
    """把缓存里的 WAV 复制进素材库并入库。

    以前这一步是拿 tts_cache 的路径直接过库范围校验，必然被拒（11-24 报错原文
    「source 不在素材库范围内」）。正确做法是先复制进库，再走正常入库流程。
    """
    import shutil as _shutil

    from core.audio_service import get_audio_service

    src = _voice_source_path(payload.source)
    if not src.is_file():
        raise HTTPException(status_code=404, detail="源文件不存在")

    project_id = str(payload.project_id or getattr(config, "CURRENT_PROJECT_ID", "default") or "default")
    db_manager = get_db_manager()
    try:
        roots = [str(item) for item in db_manager.list_library_roots(project_id) if str(item).strip()]
    except Exception:
        roots = []
    if not roots:
        raise SoundBotAPIError(
            "library_root_unknown",
            "还没添加过素材库文件夹，先在「文件夹」面板里加一个再保存",
            status_code=400,
        )
    library_root = Path(roots[0])
    folder_name = str(payload.folder or "克隆语音").strip().replace("/", "_").replace("\\", "_")[:40] or "克隆语音"
    target_dir = library_root / folder_name
    try:
        target_dir.mkdir(parents=True, exist_ok=True)
    except Exception as exc:
        raise SoundBotAPIError("library_write_failed", f"素材库目录写不进去：{exc}", status_code=500)

    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    target = _unique_target(target_dir, "克隆_%s" % stamp, src.suffix or ".wav")
    try:
        temp = Path(str(target) + ".part")
        try:
            _shutil.copy2(str(src), temp)
            os.replace(temp, target)
        finally:
            if temp.exists():
                try:
                    temp.unlink()
                except Exception:
                    pass
    except Exception as exc:
        raise SoundBotAPIError("library_write_failed", f"复制进素材库失败：{exc}", status_code=500)

    audio_service = get_audio_service()
    if not audio_service.is_supported(target):
        raise SoundBotAPIError("unsupported_audio_format", "这个音频格式不支持入库", status_code=415)

    # 先打来源标记（入库任务随后跑；set_file_source 对不存在的行是空更新，
    # 所以入库完成后再补一次 —— 两处都打，保证最终一定是 voice_clone）
    try:
        db_manager.set_file_source(str(target), "voice_clone", project_id)
    except Exception as exc:
        logger.debug("[克隆] 标记来源失败: %s", exc)

    job_id = db_manager.create_job(project_id, "file_import", 1)
    client_id = "default"
    try:
        get_ws_manager().register_task(job_id, client_id)
    except Exception:
        pass
    # 入库任务本体还在 main.py 里，走 _deps 桥取（不能 import main，打包后会二次执行入口）
    async def _import_then_mark() -> None:
        await _run_main_async("_import_selected_files_task", job_id, [str(target)], project_id, client_id)
        try:
            get_db_manager().set_file_source(str(target), "voice_clone", project_id)
        except Exception as exc:
            logger.debug("[克隆] 入库后标记来源失败: %s", exc)

    background_tasks.add_task(_import_then_mark)
    logger.info("[克隆] 已复制进素材库 %s，入库任务 %s", target, job_id)

    # 复制进库成功后回收缓存副本（审计 F12：入库后缓存还留一份，用户以为导出后就没了）。
    # 失败就保留缓存并告知，绝不因为删缓存把用户的东西弄丢。
    cache_removed = False
    try:
        from core import tts as _tts

        if target.stat().st_size > 0 and _tts.cache_dir().resolve() in src.resolve().parents:
            _tts.mark_sidecar(src, saved_to_library=True, saved_to=str(target))
            cache_removed = bool(_tts.delete_cache_file(str(src)).get("removed"))
    except Exception as exc:
        logger.debug("[克隆] 回收缓存副本失败（缓存保留）: %s", exc)

    return {
        "success": True,
        "path": str(target),
        "job_id": job_id,
        "library_root": str(library_root),
        "cache_removed": cache_removed,
    }

