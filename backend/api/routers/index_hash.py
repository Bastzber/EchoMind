# -*- coding: utf-8 -*-
"""内容哈希（sha256）补算 + 索引状态（从 backend/main.py 搬出来）。

_run_hash_backfill 被 db.py、knowledge.py 通过 _deps 桥按名字回 main 取，
所以 main.py 里保留同名再导出。
_shutting_down 是 main 的全局，这里通过桥读当前值。
"""

import asyncio

from fastapi import APIRouter, BackgroundTasks, Query

import config
from core.database import get_db_manager
from utils.logger import logger
from api.routers import _deps as _d

router = APIRouter()

_hash_task_running = False


def _is_shutting_down() -> bool:
    try:
        return bool(_d.attr("_shutting_down"))
    except AttributeError:
        return False

async def _run_hash_backfill(project_id: str) -> None:
    """补算 sha256（大文件优先，限速避免打满机械盘）。可重复调用，跑完即退出。"""
    global _hash_task_running
    if _hash_task_running:
        return
    _hash_task_running = True
    from core import heavy_task as _heavy

    _heavy.enter("hash")
    try:
        from core.content_hash import sha256_file

        db = get_db_manager()
        from core import heavy_task as _heavy

        while not _is_shutting_down():
            # 有导入/知识包在跑就让路：算哈希要读 6 万个文件 + 写库，
            # 撞上导入就是「两边都卡 + database is locked」（11-01 20:56 实测）。
            if _heavy.busy("hash"):
                await asyncio.sleep(2.0)
                continue
            batch = await asyncio.to_thread(db.files_needing_hash, project_id, 60)
            if not batch:
                break
            for item in batch:
                digest = await asyncio.to_thread(sha256_file, item["path"])
                await asyncio.to_thread(
                    db.set_file_hash,
                    item["file_uuid"],
                    digest,
                    1 if digest else 2,
                )
            await asyncio.sleep(0.2)
        progress = await asyncio.to_thread(db.hash_progress, project_id)
        logger.info(
            "[Hash] 内容哈希补算完成：%s/%s",
            progress.get("done"),
            progress.get("total"),
        )
    except Exception as exc:
        logger.warning("[Hash] 补算失败: %s", exc)
    finally:
        _heavy.leave("hash")
        _hash_task_running = False

async def _backfill_content_hashes() -> None:
    await asyncio.sleep(12)
    await _run_hash_backfill(getattr(config, "CURRENT_PROJECT_ID", "default"))



# 知识包导入互斥状态在 core/task_flags.py（拆路由后端点搬到 knowledge.py，
# 补时长任务要读它，放主模块会跨模块改可变全局）。

@router.get("/api/v1/index/hash")
async def get_hash_status(project_id: str = Query(default="default")):
    """内容哈希（sha256）补算进度。重复检测依赖它，没算完就查不全。"""
    db_manager = get_db_manager()
    progress = db_manager.hash_progress(project_id)
    pending = max(0, progress["total"] - progress["done"])
    return {
        "success": True,
        "total": progress["total"],
        "done": progress["done"],
        "pending": pending,
        "running": _hash_task_running,
    }


@router.post("/api/v1/index/hash")
async def start_hash_backfill(background_tasks: BackgroundTasks, project_id: str = Query(default="default")):
    """手动触发哈希补算（导入完成后、或想立刻查重时调用）。"""
    if _hash_task_running:
        return {"success": True, "already_running": True}
    background_tasks.add_task(_run_hash_backfill, project_id)
    return {"success": True, "started": True}
