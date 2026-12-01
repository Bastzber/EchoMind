# -*- coding: utf-8 -*-
"""元数据（描述 / 标签包）接口 + 库根目录推断（从 backend/main.py 搬出来）。

_detect_library_root / _relative_to_root 被 tags.py、descriptions.py 通过 _deps 桥调用，
所以 main.py 里保留同名再导出。
"""

import os
import asyncio
from pathlib import Path
from typing import List, Dict, Any, Optional

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Depends

import config
from core.database import get_db_manager
from core.errors import SoundBotAPIError
from utils.logger import logger
from api.routers import _deps as _d

router = APIRouter()

def _detect_library_root(paths: List[str]) -> str:
    """推断音效库根目录：按「盘符+首层」分组，取文件数最多那组的公共前缀。"""
    parts_list = [[seg for seg in str(p).replace('/', '\\').split('\\') if seg] for p in paths]
    if not parts_list:
        return ""

    def group_key(parts):
        return ((parts[0] if parts else "") + "\\" + (parts[1] if len(parts) > 1 else "")).lower()

    counts: Dict[str, int] = {}
    for parts in parts_list:
        key = group_key(parts)
        counts[key] = counts.get(key, 0) + 1
    if not counts:
        return ""
    main_key = max(counts, key=counts.get)
    common: List[str] = []
    for parts in parts_list:
        if group_key(parts) != main_key:
            continue
        if not common:
            common = parts[:-1]
            continue
        i = 0
        while i < len(common) and i < len(parts) - 1 and common[i].lower() == parts[i].lower():
            i += 1
        common = common[:i]
    return "\\".join(common)


def _relative_to_root(path: str, root: str) -> str:
    """把绝对路径转成相对库根的形式；不在库根下时返回原路径。"""
    if not root:
        return str(path)
    norm_path = str(path).replace('/', '\\')
    norm_root = root.replace('/', '\\').rstrip('\\')
    if norm_path.lower().startswith(norm_root.lower() + '\\'):
        return norm_path[len(norm_root) + 1:]
    return norm_path


@router.post("/api/v1/metadata/preview")
async def metadata_preview(payload: Dict[str, Any], project_id: str = Depends(_d.project_dep)):
    """描述包导入预览：只算匹配，不写库。"""
    from core.metadata_pack import preview as run_preview

    items = payload.get("items") or []
    if not isinstance(items, list) or not items:
        raise SoundBotAPIError("empty_pack", "描述包为空", status_code=400)
    try:
        result = await asyncio.to_thread(run_preview, project_id, items)
        if not payload.get("include_pairs"):
            # pairs 可能很大，默认只回传样例
            result.pop("pairs", None)
        return {"success": True, **result}
    except Exception as exc:
        logger.error("描述包预览失败: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))


async def _after_metadata_apply(project_id: str) -> None:
    """描述包写入之后的收尾：标脏文本向量 + 排一次补索引。

    这些操作原来挤在请求里：mark_project_artifacts 要扫全库、_schedule_project_reconcile
    还要 list_artifacts_for_work(limit=100000)。实测提交 20 条也要 35.9 秒，渲染层
    30 秒超时，界面必然先报失败（B7）。现在挪到响应之后做。
    """
    try:
        db_manager = get_db_manager()
        # 逐文件标脏已经在 metadata_pack.apply 里做了，这里只更新 manifest 和排队。
        db_manager.upsert_index_manifest(
            project_id, "text_vector", state="stale", revision_increment=1
        )
        await asyncio.sleep(1.0)
        _d.call("_schedule_project_reconcile", project_id, ("text_vector",), reason="metadata_apply")
    except Exception as exc:
        logger.debug("标记/重建文本索引失败: %s", exc)


@router.post("/api/v1/metadata/apply")
async def metadata_apply(
    payload: Dict[str, Any],
    background_tasks: BackgroundTasks,
    project_id: str = Depends(_d.project_dep),
):
    """按预览结果写库：默认只补空白字段。"""
    from core.metadata_pack import apply as run_apply

    pairs = payload.get("pairs") or []
    overwrite = bool(payload.get("overwrite"))
    if not isinstance(pairs, list) or not pairs:
        raise SoundBotAPIError("empty_pairs", "没有可应用的结果", status_code=400)
    try:
        result = await asyncio.to_thread(run_apply, project_id, pairs, overwrite)
        if result.get("applied"):
            background_tasks.add_task(_after_metadata_apply, project_id)
        return {"success": True, **result}
    except Exception as exc:
        logger.error("描述包应用失败: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))


# ==================== 音频裁切 ====================

