# -*- coding: utf-8 -*-
"""转码接口（从 backend/main.py 搬出来，行为不变）。"""

import os
import asyncio
from pathlib import Path
from typing import Optional, List, Dict, Any

from fastapi import APIRouter, HTTPException, Query, Depends
from pydantic import BaseModel

import config

from api.routers import _deps as _d
from core.database import get_db_manager
from utils.logger import logger

router = APIRouter()

class TranscodeRequest(BaseModel):
    paths: List[str]
    target_format: str = "wav"
    bitrate: Optional[str] = None
    out_dir: Optional[str] = None
    overwrite: bool = False
    # 转码后用新文件替换源文件，并同步库里的路径（保留标签/索引）
    replace_source: bool = False


def _transcode_one(
    source: str,
    target_format: str,
    bitrate: Optional[str],
    out_dir: Optional[str],
    overwrite: bool,
    replace_source: bool = False,
) -> Dict[str, Any]:
    from core.transcode import target_extension, transcode_file

    try:
        extension = target_extension(target_format)
    except ValueError as exc:
        return {"source": source, "ok": False, "error": str(exc)}

    source_path = Path(source)
    if not source_path.is_file():
        return {"source": source, "ok": False, "error": "文件不存在"}

    # 替换模式：输出到源文件同级目录（同主名 + 新扩展名）
    destination_dir = Path(out_dir) if out_dir else source_path.parent / "_转码"
    if replace_source:
        destination_dir = source_path.parent
    destination = destination_dir / (source_path.stem + extension)
    if destination.exists() and not overwrite:
        index = 2
        while destination.exists():
            destination = destination_dir / f"{source_path.stem} ({index}){extension}"
            index += 1

    result = transcode_file(str(source_path), str(destination), target_format, bitrate=bitrate, tolerate_errors=True)
    payload = {
        "source": source,
        "destination": str(destination),
        "ok": bool(result.get("ok")),
        "salvaged": bool(result.get("salvaged")),
        "frames": int(result.get("frames") or 0),
        "error": result.get("error") or "",
        "replaced": False,
    }

    if payload["ok"] and replace_source and destination.resolve() != source_path.resolve():
        # 先改库里的路径，再删源文件：顺序反了会导致记录瞬间指向不存在的文件
        try:
            from core.database import canonicalize_path

            db_manager = get_db_manager()
            project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
            new_canon = canonicalize_path(str(destination))
            with db_manager.get_cursor() as cursor:
                cursor.execute(
                    "UPDATE files SET path=?, canonical_path=?, filename=? "
                    "WHERE project_id=? AND canonical_path=?",
                    (str(destination), new_canon, destination.name, project_id,
                     canonicalize_path(str(source_path))),
                )
            try:
                source_path.unlink()
            except Exception as exc:
                logger.warning("[转码] 删除源文件失败: %s", exc)
            payload["replaced"] = True
            logger.info("[转码] 已替换源文件: %s -> %s", source_path.name, destination.name)
        except Exception as exc:
            payload["error"] = f"替换源文件失败：{exc}"
            payload["replaced"] = False

    return payload






@router.post("/api/v1/transcode")
async def transcode_files(payload: TranscodeRequest):
    """把一批音频转成 WAV/MP3；坏文件尽量救回能解的部分。"""
    if not payload.paths:
        raise HTTPException(status_code=422, detail="paths 不能为空")
    if len(payload.paths) > 500:
        raise HTTPException(status_code=422, detail="单次最多 500 个文件")
    if payload.target_format.lower() not in ("wav", "mp3"):
        raise HTTPException(status_code=422, detail="只支持 wav / mp3")

    loop = asyncio.get_running_loop()
    results = []
    for path in payload.paths:
        results.append(
            await loop.run_in_executor(
                None,
                _transcode_one,
                str(path),
                payload.target_format,
                payload.bitrate,
                payload.out_dir,
                payload.overwrite,
                bool(getattr(payload, "replace_source", False)),
            )
        )
    ok = sum(1 for item in results if item["ok"])
    salvaged = sum(1 for item in results if item.get("salvaged"))
    return {
        "success": True,
        "total": len(results),
        "ok": ok,
        "failed": len(results) - ok,
        "salvaged": salvaged,
        "results": results,
    }


@router.post("/api/v1/transcode/scan-broken")
async def scan_broken_files(project_id: str = Depends(_d.project_dep)):
    """列出解码失败的文件，附真实容器格式，便于判断是"格式不支持"还是"文件损坏"。"""
    from core.transcode import probe_format

    db_manager = get_db_manager()
    with db_manager.get_cursor() as cursor:
        rows = cursor.execute(
            """
            SELECT f.path, f.filename, f.file_size, a.error_message
            FROM files f
            JOIN file_artifacts a ON a.file_uuid = f.file_uuid AND a.project_id = f.project_id
            WHERE f.project_id = ? AND a.kind='waveform' AND a.state='failed'
            ORDER BY f.filename
            """,
            (project_id,),
        ).fetchall()

    items = []
    for row in rows:
        path = row[0]
        items.append({
            "path": path,
            "filename": row[1],
            "size": int(row[2] or 0),
            "error": row[3] or "",
            "container": probe_format(path) if os.path.exists(path) else "",
        })
    return {"success": True, "total": len(items), "files": items}
