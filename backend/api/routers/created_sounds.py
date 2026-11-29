# -*- coding: utf-8 -*-
"""「我创建的音效」：声音克隆 / AI 造音 / 采样拟音 三类产出的聚合接口。

为什么单独一个路由：这三类在库里靠 files.source 区分，
但主列表是分页的（每页 200 条），在页内过滤会把结果切碎。
这里直接按 source 查全量（每类最多几百条），一次返回给左侧抽屉。
"""

import logging
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Query

import config
from core.database import get_db_manager

logger = logging.getLogger(__name__)

router = APIRouter(tags=["created-sounds"])

# source → 界面上的名字与图标（前端只认 key，文案在这边定，方便以后加新来源）
SOURCES = [
    {"source": "voice_clone", "label": "声音克隆", "icon": "mic"},
    {"source": "ai_sfx", "label": "AI 造音", "icon": "sparkles"},
    {"source": "recipe", "label": "采样拟音", "icon": "sliders"},
]
_VALID = {item["source"] for item in SOURCES}


def _project(project_id: Optional[str]) -> str:
    return str(project_id or getattr(config, "CURRENT_PROJECT_ID", "default") or "default")


@router.get("/api/v1/created-sounds")
async def created_sounds_summary(project_id: Optional[str] = None, recent: int = Query(default=3, ge=0, le=10)):
    """三个来源的条数 + 各自最近几条（抽屉里直接展开看）。"""
    effective = _project(project_id)
    db_manager = get_db_manager()
    try:
        counts = db_manager.count_files_by_source(effective)
    except Exception as exc:
        logger.error("统计来源失败: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))
    groups = []
    total = 0
    for item in SOURCES:
        n = int(counts.get(item["source"], 0))
        total += n
        try:
            rows = db_manager.recent_by_source(item["source"], effective, recent) if recent else []
        except Exception as exc:
            logger.debug("取最近记录失败: %s", exc)
            rows = []
        groups.append({**item, "count": n, "recent": rows})
    return {"success": True, "project_id": effective, "total": total, "groups": groups}


@router.get("/api/v1/created-sounds/{source}")
async def created_sounds_list(
    source: str,
    project_id: Optional[str] = None,
    limit: int = Query(default=300, ge=1, le=1000),
):
    """某一种来源的全部文件（点击分类后右侧列表用）。"""
    if source not in _VALID:
        raise HTTPException(status_code=400, detail="未知来源")
    effective = _project(project_id)
    db_manager = get_db_manager()
    try:
        rows = db_manager.recent_by_source(source, effective, limit)
    except Exception as exc:
        logger.error("读取来源列表失败: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))
    files = [
        {
            "id": r.get("id"),
            "file_uuid": r.get("id"),
            "path": r.get("path"),
            "filename": r.get("name"),
            "duration": r.get("duration"),
            "created_at": r.get("created_at"),
            "source": source,
        }
        for r in rows
    ]
    label = next((item["label"] for item in SOURCES if item["source"] == source), source)
    return {"success": True, "project_id": effective, "source": source, "label": label,
            "total": len(files), "files": files}
