# -*- coding: utf-8 -*-
"""文件列表查询接口（按 id 批量 / 分页列表），从 backend/main.py 搬出来。"""

import time
import asyncio
from typing import Dict, Any, List, Optional

from fastapi import APIRouter, HTTPException, Query

import config
from core.database import get_db_manager, is_safe_project_id
from core.errors import SoundBotAPIError
from utils.logger import logger

router = APIRouter()

# 文件列表的标签查询缓存（原来在 main.py 里，只有这两个接口用）
_TAG_QUERY_CACHE: Dict[Any, Any] = {}

@router.get("/api/v1/files/by-ids")
async def get_files_by_ids(
    ids: str = Query(..., description="逗号分隔的 file_uuid，最多 200 个"),
    project_id: Optional[str] = None,
):
    """按 id 批量取文件元数据（最近使用 / 历史记录要按顺序回填列表）。"""
    wanted = [x.strip() for x in str(ids or "").split(",") if x.strip()][:200]
    if not wanted:
        return {"project_id": project_id or "default", "files": []}
    effective_project = project_id or getattr(config, "CURRENT_PROJECT_ID", "default")
    db_manager = get_db_manager()
    if not is_safe_project_id(effective_project) or not db_manager.get_project(effective_project):
        raise SoundBotAPIError("project_not_found", "工程不存在", status_code=404)
    placeholders = ",".join("?" for _ in wanted)
    with db_manager.get_cursor() as cursor:
        rows = cursor.execute(
            f"""
            SELECT file_uuid, path, filename, duration, file_size, sample_rate, channels, tags, ai_description
            FROM files
            WHERE project_id=? AND file_uuid IN ({placeholders})
            """,
            (effective_project, *wanted),
        ).fetchall()
    by_id = {
        r[0]: {
            "id": r[0],
            "path": r[1],
            "filename": r[2],
            "duration": r[3],
            "size": r[4],
            "sample_rate": r[5],
            "channels": r[6],
            "tags": r[7],
            "ai_description": r[8],
        }
        for r in rows
    }
    # 按传入顺序返回，前端不用再排
    files = [by_id[i] for i in wanted if i in by_id]
    return {"project_id": effective_project, "total": len(files), "files": files}


@router.get("/api/v1/files")
async def get_indexed_files(
    project_id: Optional[str] = None,
    limit: int = Query(default=200, ge=1, le=500),
    cursor: Optional[int] = Query(default=None, ge=1),
    folder: Optional[str] = Query(default=None, description="只返回该目录（含子目录）下的文件"),
    tag: Optional[str] = Query(default=None, description="只返回带该标签的文件（M4 双层标签）"),
    source: Optional[str] = Query(default=None, description="ai / user"),
    sort: Optional[str] = Query(default=None, description="name / duration / size / date"),
    order: Optional[str] = Query(default="desc"),
):
    """获取工程内的分页元数据，波形按可见项另行加载。"""
    try:
        effective_project = project_id or getattr(config, 'CURRENT_PROJECT_ID', 'default')
        db_manager = get_db_manager()
        if not is_safe_project_id(effective_project) or not db_manager.get_project(effective_project):
            raise SoundBotAPIError("project_not_found", "工程不存在", status_code=404)
        if tag:
            # 标签筛选：先走 file_tags（左侧「我的标签」那套）。
            # 系统标签只存在 files.tags 里，JSON 展开一次 2 秒；按 tag 缓存 60 秒，
            # 同一标签第二次点就是 0ms。
            cache_key = (effective_project, tag, limit)
            cached = _TAG_QUERY_CACHE.get(cache_key)
            if cached and time.monotonic() - cached[0] < 60.0:
                return cached[1]
            # 查不到再落到 files.tags 的 JSON 里 —— 系统标签（环境/紧张/循环）
            # 只存在 files.tags，不在 tags 表，原来只查 file_tags 会返回空列表。
            with db_manager.get_cursor() as tag_cursor:
                rows = tag_cursor.execute(
                    """
                    SELECT f.file_uuid, f.path, f.filename, f.duration, f.file_size,
                           f.sample_rate, f.channels, f.channels, f.tags, f.ai_description
                    FROM file_tags ft
                    JOIN tags t ON t.id = ft.tag_id AND t.project_id = ft.project_id
                    JOIN files f ON f.file_uuid = ft.file_uuid AND f.project_id = ft.project_id
                    WHERE ft.project_id=? AND t.name=?
                    ORDER BY f.filename
                    LIMIT ?
                    """,
                    (effective_project, tag, limit),
                ).fetchall()
                if not rows:
                    # json_each 比 LIKE '%"tag"%' 准（不会把 环境声 当成 环境）
                    rows = tag_cursor.execute(
                        """
                        SELECT f.file_uuid, f.path, f.filename, f.duration, f.file_size,
                               f.sample_rate, f.channels, f.channels, f.tags, f.ai_description
                        FROM files f, json_each(f.tags) j
                        WHERE f.project_id=?
                          AND json_valid(f.tags)
                          AND trim(CAST(j.value AS TEXT)) = ?
                        ORDER BY f.filename
                        LIMIT ?
                        """,
                        (effective_project, tag, limit),
                    ).fetchall()
            files = [
                {
                    "id": r[0],
                    "path": r[1],
                    "filename": r[2],
                    "duration": r[3],
                    "size": r[4],
                    "sample_rate": r[5],
                    "channels": r[6],
                    "tags": r[8],
                    "ai_description": r[9],
                }
                for r in rows
            ]
            payload = {"project_id": effective_project, "total": len(files), "files": files, "next_cursor": None}
            _TAG_QUERY_CACHE[cache_key] = (time.monotonic(), payload)
            if len(_TAG_QUERY_CACHE) > 64:
                oldest = min(_TAG_QUERY_CACHE.items(), key=lambda kv: kv[1][0])[0]
                _TAG_QUERY_CACHE.pop(oldest, None)
            return payload

        files, next_cursor = db_manager.get_files_cursor_page(
            effective_project, limit=limit, before_id=cursor, folder=folder
        )
        filtered_total = None
        if source:
            files = [f for f in files if str(f.get("source") or "user") == source]
            filtered_total = len(files)
        if sort:
            reverse = str(order or "desc").lower() != "asc"
            key_map = {
                "name": lambda f: str(f.get("filename") or "").lower(),
                "duration": lambda f: float(f.get("duration") or 0),
                "size": lambda f: int(f.get("file_size") or 0),
                "date": lambda f: int(f.get("id") or 0),
            }
            key_func = key_map.get(sort)
            if key_func:
                try:
                    files = sorted(files, key=key_func, reverse=reverse)
                except Exception:
                    pass
        for item in files:
            item["size"] = item.pop("file_size")
        total = filtered_total if filtered_total is not None else (
            db_manager.count_files_in_folder(effective_project, folder)
            if folder
            else db_manager.get_file_count(effective_project)
        )
        return {
            "project_id": effective_project,
            "total": total,
            "files": files,
            "next_cursor": next_cursor,
        }
    except SoundBotAPIError:
        raise
    except Exception as e:
        logger.error(f"获取文件列表失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))
