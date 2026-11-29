# -*- coding: utf-8 -*-
"""扫描 / 导入接口（从 backend/main.py 搬出来）。

这一批只搬「薄接口层」：真正的导入流水线（_start_folder_import、
_scan_and_import_task、_import_selected_files_task…）仍旧留在 main.py，
这里通过 _deps 桥调用，避免把 1000 多行索引流水线一起挪动。
"""

import os
from pathlib import Path
from typing import List, Dict

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query

import config
from core.database import get_db_manager, is_safe_project_id
from core.errors import SoundBotAPIError
from core.websocket_manager import get_ws_manager
from models import schemas
from utils.logger import logger
from api.routers import _deps as _d

router = APIRouter()


def validate_path(path: str, allow_absolute: bool = True) -> bool:
    if not path:
        return False
    if '\x00' in path:
        return False
    normalized = os.path.normpath(path)
    if any(part == '..' for part in os.path.normpath(path).split(os.sep)):
        return False
    if not allow_absolute and os.path.isabs(normalized):
        return False
    return True


async def _run_audio_work(*args, **kwargs):
    return await _d.call("_run_audio_work", *args, **kwargs)


def _projects_deleting():
    from core import runtime_state as _rs
    return _rs.projects_deleting


async def _start_folder_import(*args, **kwargs):
    return await _d.call("_start_folder_import", *args, **kwargs)


async def _import_selected_files_task(*args, **kwargs):
    return await _d.call("_import_selected_files_task", *args, **kwargs)

@router.post("/api/v1/scan", deprecated=True)
async def scan_and_index(request: schemas.ScanRequest):
    """Reject the pre-v0.2 path that wrote Chroma without durable SQLite state."""
    raise SoundBotAPIError(
        "legacy_scan_removed",
        "该入口已停用；请使用项目导入作业接口",
        status_code=410,
        details={"replacement": "/api/v1/projects/{project_id}/imports"},
    )


# ==================== 仅扫描文件（不建索引）====================
@router.post("/api/v1/scan-only", response_model=schemas.ScanResponse)
async def scan_only(request: schemas.ScanRequest):
    """
    仅扫描音频文件，不建立索引（用于没有模型的情况）
    """
    # 验证路径安全性，防止路径遍历攻击
    if not validate_path(request.folder_path):
        raise HTTPException(status_code=400, detail="路径包含非法字符")
    
    folder = Path(request.folder_path)
    
    if not folder.exists():
        raise HTTPException(status_code=404, detail=f"文件夹不存在: {request.folder_path}")
    
    if not folder.is_dir():
        raise HTTPException(status_code=400, detail=f"路径不是文件夹: {request.folder_path}")
    
    try:
        from core.scanner import AudioScanner
        scanner = AudioScanner()
        audio_files = await _run_audio_work(
            scanner.scan, str(folder), request.recursive
        )
        
        audio_file_list = []
        for f in audio_files:
            audio_file_list.append(schemas.AudioFile(
                path=f.path,
                filename=f.filename,
                duration=f.duration,
                sample_rate=f.sample_rate,
                channels=f.channels,
                format=f.format,
                size=f.size
            ))
        
        return schemas.ScanResponse(
            total=len(audio_file_list),
            files=audio_file_list
        )
        
    except Exception as e:
        logger.error(f"扫描失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/api/v1/import/async", deprecated=True)
async def import_folder_async(
    request: schemas.ScanRequest,
    background_tasks: BackgroundTasks,
    client_id: str = Query(default="default"),
):
    """Compatibility adapter; new callers use the project-explicit route."""
    project_id = getattr(config, "CURRENT_PROJECT_ID", "default") or "default"
    return await _start_folder_import(
        project_id,
        request.folder_path,
        request.recursive,
        client_id,
        background_tasks,
    )

@router.post("/api/v1/import/files", deprecated=True)
async def import_selected_files(
    request: schemas.ImportFilesRequest,
    background_tasks: BackgroundTasks,
):
    """Persist and index files selected by Electron without copying bytes over IPC."""
    from core.audio_service import get_audio_service

    db_manager = get_db_manager()
    project_id = request.project_id or getattr(config, 'CURRENT_PROJECT_ID', 'default')
    if not is_safe_project_id(project_id) or not db_manager.get_project(project_id):
        raise SoundBotAPIError("project_not_found", "工程不存在", status_code=404)
    if project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    audio_service = get_audio_service()
    accepted: List[str] = []
    rejected: List[Dict[str, str]] = []
    for raw_path in request.file_paths:
        path = Path(raw_path)
        if not path.is_file():
            rejected.append({"path": raw_path, "reason": "not_found"})
        elif not audio_service.is_supported(path):
            rejected.append({"path": raw_path, "reason": "unsupported_format"})
        else:
            accepted.append(str(path.resolve()))
    if not accepted:
        raise SoundBotAPIError(
            "no_importable_files",
            "没有可导入的音频文件",
            details={"rejected": rejected},
        )
    job_id = db_manager.create_job(project_id, "file_import", len(accepted))
    client_id = request.client_id or "default"
    get_ws_manager().register_task(job_id, client_id)
    background_tasks.add_task(
        _import_selected_files_task,
        job_id,
        accepted,
        project_id,
        client_id,
    )
    return {
        "job_id": job_id,
        "task_id": job_id,
        "project_id": project_id,
        "state": "pending",
        "total": len(accepted),
        "rejected": rejected,
    }
