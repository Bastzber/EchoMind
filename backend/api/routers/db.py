# -*- coding: utf-8 -*-
"""db 域，从 main.py 拆出（AGENTS.md：新接口别继续堆那个文件）。
"""

import os
import json
import time
import asyncio
import logging
from pathlib import Path
from typing import Optional, List, Dict, Any

from fastapi import APIRouter, BackgroundTasks, Body, HTTPException, Query, Depends
from pydantic import BaseModel, Field

from core.errors import SoundBotAPIError
from core.database import canonicalize_path
from models import schemas

import uuid
from datetime import datetime
import config
from starlette.concurrency import run_in_threadpool

from core.database import AudioFileRecord

from api.routers import _deps as _d

async def _clear_searcher_cache(project_id: str) -> None:
    """后台清搜索缓存：6.5 万条词表重建约 10 秒，不能卡在保存请求里。"""
    try:
        await _get_project_searcher(project_id).clear_cache()
    except Exception as exc:
        logger.debug("清理搜索缓存失败: %s", exc)


logger = logging.getLogger(__name__)


def get_ws_manager():
    return _d.call("get_ws_manager")


def _projects_deleting():
    from core import runtime_state as _rs
    return _rs.projects_deleting
router = APIRouter(tags=["db"])


def get_db_manager():
    return _d.call("get_db_manager")


def _cfg():
    return _d.attr("config")


def _assert_safe_delete_target(*a, **k):
    return _d.call("_assert_safe_delete_target", *a, **k)


def _cleanup_vectors_after_delete(*a, **k):
    return _d.call("_cleanup_vectors_after_delete", *a, **k)


def _duplicate_backup_root(*a, **k):
    return _d.call("_duplicate_backup_root", *a, **k)


def _get_active_audio_indexer(*a, **k):
    return _d.call("_get_active_audio_indexer", *a, **k)


def _get_active_text_indexer(*a, **k):
    return _d.call("_get_active_text_indexer", *a, **k)


def _get_project_index_lock(*a, **k):
    """同步函数：返回 asyncio.Lock（不是协程），调用方用 async with。"""
    return _d.call("_get_project_index_lock", *a, **k)


def _soft_index_lock(*a, **k):
    """尽力拿工程索引锁，拿不到也放行。用户改标签/改名这类操作走它，
    不用排在索引任务后面干等（11-10：索引一跑，存标签就卡在「保存中」）。"""
    return _d.call("_soft_index_lock", *a, **k)


def _get_project_searcher(*a, **k):
    return _d.call("_get_project_searcher", *a, **k)


def _move_to_recycle_bin(*a, **k):
    return _d.call("_move_to_recycle_bin", *a, **k)


def _regenerate_file_description(*a, **k):
    return _d.call("_regenerate_file_description", *a, **k)


async def _repair_index_task(*a, **k):
    return await _d.call("_repair_index_task", *a, **k)


def _defer_user_index(project_id, kinds, reason):
    """用户改动后的索引：主模块按「停手 N 秒后合并」防抖调度。"""
    return _d.call("_defer_user_index", project_id, kinds, reason)


def _run_hash_backfill(*a, **k):
    return _d.call("_run_hash_backfill", *a, **k)


def _run_model_work(*a, **k):
    return _d.call("_run_model_work", *a, **k)


async def _start_index_job(*a, **k):
    return await _d.call("_start_index_job", *a, **k)


def _write_backup_manifest(*a, **k):
    return _d.call("_write_backup_manifest", *a, **k)


class ReviewMoveRequest(BaseModel):
    file_uuid: str
    target_dir: str


class BatchDeleteRequest(BaseModel):
    paths: List[str]
    delete_source: bool = False


class RetryFolderRequest(BaseModel):
    path_prefix: str
    kinds: List[str] = ["audio_vector", "text_vector"]
    start_job: bool = True


_rescan_state = {"running": False, "scanned": 0, "added": 0, "roots": [], "error": ""}


async def _run_library_rescan(project_id: str, roots: List[str]) -> None:
    """扫描库目录，把磁盘上有、库里没有的音频补录进来（回收站还原、手动拷贝）。"""
    import asyncio as _asyncio
    from pathlib import Path as _Path

    global _rescan_state
    _rescan_state = {"running": True, "scanned": 0, "added": 0, "roots": roots, "error": ""}
    try:
        audio_exts = {'.wav', '.mp3', '.aac', '.m4a', '.wma', '.ogg', '.aiff', '.aif', '.flac', '.opus', '.ape', '.caf'}
        db_manager = get_db_manager()
        known = set()
        with db_manager.get_cursor() as cursor:
            for (path,) in cursor.execute("SELECT path FROM files WHERE project_id=?", (project_id,)):
                if path:
                    known.add(canonicalize_path(str(path)))
        # 用户主动移除过的文件不再自动补录：否则「一键清理损坏文件」之后
        # 一重读目录又全冒出来，用户会以为是软件出了问题。
        excluded = {
            canonicalize_path(str(item))
            for item in db_manager.list_excluded_paths(project_id)
        }
        skipped = 0

        added = 0
        scanned = 0
        for root_dir in roots:
            base = _Path(root_dir)
            if not base.is_dir():
                continue
            for entry in base.rglob("*"):
                if not entry.is_file() or entry.suffix.lower() not in audio_exts:
                    continue
                scanned += 1
                _rescan_state["scanned"] = scanned
                try:
                    normalized = canonicalize_path(str(entry))
                    if normalized in known:
                        continue
                    if normalized in excluded:
                        skipped += 1
                        continue
                    stat = entry.stat()
                    record = AudioFileRecord(
                        path=str(entry),
                        filename=entry.name,
                        file_size=stat.st_size,
                    )
                    if db_manager.upsert_file(record, project_id):
                        added += 1
                        _rescan_state["added"] = added
                except Exception as exc:
                    logger.debug("补录失败 %s: %s", entry, exc)
                if scanned % 500 == 0:
                    await _asyncio.sleep(0.05)
        _rescan_state["skipped"] = skipped
        logger.info(
            "[Rescan] 扫描 %d 个音频，补录 %d 个，跳过 %d 个已移除文件",
            scanned, added, skipped,
        )
        if added:
            await _run_hash_backfill(project_id)
    except Exception as exc:
        logger.error("[Rescan] 失败: %s", exc)
        _rescan_state["error"] = str(exc)
    finally:
        _rescan_state["running"] = False


async def _broken_cleanup_task(
    job_id: str,
    project_id: str,
    entries: List[Dict[str, Any]],
    delete_source: bool = False,
) -> None:
    """批量清理损坏文件（仅移除软件库记录，磁盘原文件不动）。

    两条关键改动：
    1. 按 file_uuid 批量删记录：原来按路径删，路径规范形式不一致（斜杠方向）会全部匹配失败；
    2. 不再逐个删 Chroma 向量：每个文件都要打开一次集合（实测 9.8s + 14.6s），200 个就是一小时。
       向量留着只是孤儿，不影响搜索（搜索按 DB 命中），需要时用重建流程统一回收。
    """
    db_manager = get_db_manager()
    ws_manager = get_ws_manager()
    db_manager.update_job(job_id, state="running", stage="rechecking")
    removed = 0
    failed = 0
    healed = 0
    try:
        # 先重探一遍：读得出来的文件不删，退回 pending 重新索引（F1/F2）
        from core import broken_files as _broken_files

        # 审计 L01：按原因分流，不再「探一下能读就重置回去」——
        # 那样会造成 清理 → 重置 → 索引再失败 → 又出现 的死循环。
        kept_uuids = set()        # 文件能读：resync 或放弃波形重试
        suppressed = 0
        missing_records = []      # 路径上没有文件：直接删记录
        for entry in entries:
            path_str = str(entry.get("path") or "")
            uuid_str = str(entry.get("file_uuid") or "")
            if not path_str or not os.path.isfile(path_str):
                missing_records.append(uuid_str)
                continue
            probe = await asyncio.to_thread(_broken_files.heal, db_manager, project_id, path_str)
            if probe.get("ok") or probe.get("suppressed"):
                kept_uuids.add(uuid_str)
                if probe.get("suppressed"):
                    suppressed += 1
                else:
                    healed += 1
        if kept_uuids or missing_records:
            drop = set(kept_uuids)
            entries = [
                e for e in entries
                if str(e.get("file_uuid") or "") not in drop
            ]
            logger.info(
                "[Broken] 分流：文件可读（退回 pending）%d 条 / 波形放弃重试 %d 条 / 文件已不在 %d 条",
                healed, suppressed, len(missing_records),
            )
        db_manager.update_job(job_id, stage=f"removing healed={healed}")

        uuids = [str(entry.get("file_uuid") or "") for entry in entries]
        uuids = [u for u in uuids if u]
        job = db_manager.get_job(job_id)
        if (job and job["cancel_requested"]) or ws_manager.is_task_cancelled(job_id):
            db_manager.update_job(job_id, state="cancelled", stage="cancelled", processed=0)
            return

        # 审计 H07：「仅删记录」和「删源文件」是两个动作。
        # delete_source=True 时先送回收站（必须在删记录之前，否则文件还在记录没了），
        # 送不进去的那条记录保留。
        trashed = 0
        if delete_source:
            import os as _os

            blocked = set()
            for entry in entries:
                path_str = str(entry.get("path") or "")
                if not path_str or not _os.path.isfile(path_str):
                    continue
                try:
                    _move_to_recycle_bin(path_str)
                    trashed += 1
                except Exception as exc:
                    logger.warning("[Broken] 送回收站失败 %s: %s", path_str, exc)
                    blocked.add(str(entry.get("file_uuid") or ""))
            if blocked:
                uuids = [u for u in uuids if u not in blocked]
            db_manager.update_job(job_id, stage="trashed=" + str(trashed))
            logger.info("[Broken] 已送回收站 %d 个源文件（%d 条记录保留）", trashed, len(blocked))

        for offset in range(0, len(uuids), 400):
            chunk = uuids[offset:offset + 400]
            removed += db_manager.delete_files_by_uuids(project_id, chunk)
            db_manager.update_job(job_id, processed=min(offset + len(chunk), len(uuids)))

        failed = max(0, len(uuids) - removed)
        logger.info("[Broken] 清理完成：删除记录 %d 条，未匹配 %d 条", removed, failed)
        db_manager.update_job(
            job_id,
            state="completed",
            stage=(
                f"done removed={removed} failed={failed} healed={healed} "
                f"suppressed={suppressed} missing={len(missing_records)}"
            ),
            processed=len(uuids) + len(missing_records),
        )
        _BROKEN_CLEANUP_RESULT[job_id] = {
            "removed": removed,
            "suppressed": suppressed,
            "healed": healed,
            "missing_removed": len(missing_records),
            "failed": failed,
        }
    except Exception as exc:
        logger.error("损坏文件清理任务异常: %s", exc)
        db_manager.update_job(
            job_id, state="failed", stage=f"error removed={removed} failed={failed}"
        )
    try:
        asyncio.create_task(_clear_searcher_cache(project_id))
    except Exception as exc:
        logger.debug(f"清理搜索缓存失败: {exc}")
    except Exception as exc:
        logger.debug(f"清理搜索缓存失败: {exc}")


@router.get("/api/v1/db/files")
async def get_all_db_files(
    limit: int = Query(default=200, ge=1, le=500),
    cursor: Optional[int] = Query(default=None, ge=1),
):
    """
    从 SQLite 获取当前工程的所有文件列表（启动时加载）

    返回格式：
    {
        "total": 1000,
        "files": [
            {
                "path": "/path/to/file.wav",
                "filename": "file.wav",
                "duration": 12.5,
                "sample_rate": 48000,
                "channels": 2,
                "size": 1234567,
                "peaks": [0.1, 0.2, ...],  # 波形峰值数组
                "tags": ["标签1", "标签2"],
                "created_at": "2024-01-01T00:00:00"
            }
        ]
    }
    """
    try:
        db_manager = get_db_manager()
        current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
        items, next_cursor = db_manager.get_files_cursor_page(
            current_project_id, limit=limit, before_id=cursor
        )
        for item in items:
            item["size"] = item.pop("file_size")
            # Compatibility marker: absence is null, never an empty truthy array.
            item["peaks"] = None
        return {
            "project_id": current_project_id,
            "total": db_manager.get_file_count(current_project_id),
            "files": items,
            "next_cursor": next_cursor,
        }
    except Exception as e:
        logger.error(f"获取文件列表失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/api/v1/db/file/{path:path}")
async def get_db_file(path: str):
    """
    获取单个文件详情

    - **path**: URL 编码的文件路径
    """
    file_path = path

    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    record = db_manager.get_file(file_path, current_project_id)

    if not record:
        raise HTTPException(status_code=404, detail="文件不存在")

    return {
        "id": record.file_uuid,
        "path": record.path,
        "filename": record.filename,
        "duration": record.duration,
        "sample_rate": record.sample_rate,
        "channels": record.channels,
        "size": record.file_size,
        "peaks": record.get_peaks(),
        "tags": record.get_tags(),
        "created_at": record.created_at
    }


@router.put("/api/v1/db/file/{path:path}/tags")
async def update_file_tags(
    path: str,
    background_tasks: BackgroundTasks,
    payload: Any = Body(...),
):
    """更新文件标签。

    入参三种形态都收：
      ["环境", "紧张"]                      ← 只改系统标签（老前端）
      {"tags": [...], "custom": [...]}      ← 系统标签 + 我的标签，一次搞定
      {"tags": [...]}                        ← 只改系统标签

    为什么把「我的标签」也放这里：前端拿不到 file_uuid 时（列表里只有 path），
    原来会静默跳过自定义标签的写入 —— 提示保存成功、库里其实什么都没写
    （11-02 用户实测：输入「氛围音乐」，tags 表里查不到）。
    """
    from core import tag_layers

    file_path = path
    custom_tags: List[str] = []
    # 新标签归到哪一层：scene（场景，互斥）/ attr（属性，可多选）。
    # 只影响本次新建的标签，已有标签不动。以前写死 attr，
    # 左侧「场景」分组永远不会有新标签（11-03 用户反馈）。
    custom_layer = "attr"
    if isinstance(payload, dict):
        tags = payload.get("tags") or []
        raw_custom = payload.get("custom") or []
        if isinstance(raw_custom, list):
            custom_tags = [str(t).strip() for t in raw_custom if str(t).strip()]
        requested = str(payload.get("custom_layer") or "").strip().lower()
        if requested in tag_layers.VALID_LAYERS:
            custom_layer = requested
    elif isinstance(payload, list):
        tags = payload
    else:
        tags = getattr(payload, "tags", []) or []

    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    if current_project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    # 标签保存只改一行，不必排在索引任务后面等整轮跑完。
    # 以前这里直接 async with 工程索引锁，索引一开跑（几十秒到几分钟），
    # 存个标签要等到索引让出锁，界面一直转「保存中」（11-10 实测）。
    # 改成「最多等 600ms，拿不到就靠 SQLite 自己的写事务保证一致性」。
    # WAL 模式下并发写是安全的，标签和索引改的也不是同一批列。
    _lock = _get_project_index_lock(current_project_id)
    _acquired = False
    try:
        await asyncio.wait_for(_lock.acquire(), timeout=0.6)
        _acquired = True
    except (asyncio.TimeoutError, TimeoutError):
        logger.debug("[标签] 索引锁被占用，直接写入（不等索引）")
    try:
        success = db_manager.update_tags(file_path, tags, current_project_id)

        if not success:
            raise HTTPException(status_code=404, detail="文件不存在")

        # 我的标签：按路径反查 file_uuid，写 tags + file_tags 两层。
        # 注意：系统标签（payload.tags）也要一起写进 file_tags —— 侧边栏计数读的是
        # file_tags，以前只有 custom 非空才写，于是「AI 打标签 / 批量打标签」全变成
        # files.tags 有、file_tags 空，左侧属性标签全显示 0（补2）。
        custom_written = 0
        sync_names = [str(t).strip() for t in (list(tags) if isinstance(tags, list) else []) if str(t).strip()]
        for extra in custom_tags:
            if extra not in sync_names:
                sync_names.append(extra)
        if sync_names:
            record = db_manager.get_file(file_path, current_project_id)
            file_uuid = getattr(record, "file_uuid", None) if record else None
            if file_uuid:
                with db_manager.get_cursor() as cursor:
                    resolved: List[str] = []
                    for tag_name in sync_names:
                        row = cursor.execute(
                            "SELECT id FROM tags WHERE project_id=? AND name=?",
                            (current_project_id, tag_name),
                        ).fetchone()
                        if row:
                            resolved.append(str(row[0]))
                        else:
                            new_id = uuid.uuid4().hex
                            # 新标签归哪一层由前端指定。以前写死 attr，导致左侧「场景」
                            # 分组永远不会有新标签 —— 用户以为是不刷新，其实压根没进去
                            # （11-03 反馈）。已有标签保持原层，不覆盖。
                            new_layer = tag_layers.LAYER_ATTR
                            if str(custom_layer or "").lower() in tag_layers.VALID_LAYERS:
                                new_layer = str(custom_layer).lower()
                            cursor.execute(
                                "INSERT INTO tags (id, project_id, name, layer, created_at) "
                                "VALUES (?,?,?,?,?)",
                                (new_id, current_project_id, tag_name, new_layer,
                                 datetime.now().isoformat()),
                            )
                            resolved.append(new_id)
                    try:
                        tag_layers.set_file_tags(
                            cursor, current_project_id, str(file_uuid), resolved
                        )
                        custom_written = len(resolved)
                    except Exception as exc:
                        logger.warning("[标签] 写入我的标签失败: %s", exc)
        # 标签统计缓存作废，否则左侧树的计数要等 60 秒才更新
        db_manager.invalidate_all_tags()
        try:
            asyncio.create_task(_clear_searcher_cache(current_project_id))
        except Exception as exc:
            logger.debug(f"清理搜索缓存失败: {exc}")
        # 不再一改就排一个任务（一次 14 秒的任务底座），交给「停手后合并」的防抖调度。
        _defer_user_index(current_project_id, ["text_vector"], "tags")
        job_id = None
    finally:
        if _acquired:
            try:
                _lock.release()
            except RuntimeError:
                pass
    return {
        "success": True,
        "message": "标签已更新",
        "job_id": job_id,
        "custom_written": custom_written,
    }


@router.get("/api/v1/db/tags")
async def list_tags():
    """列出工程内所有标签及使用次数（标签管理面板用）。"""
    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    # 这个统计要扫 6.5 万行的标签 JSON，实测 3 秒；同步跑在事件循环上，
    # 界面每次开标签面板都把整个后端按住（日志里一串 3.0s 卡顿就是它）。
    tags = await asyncio.to_thread(db_manager.list_all_tags, current_project_id)
    return {"success": True, "tags": tags, "total": len(tags)}


@router.put("/api/v1/db/tags/batch")
async def batch_set_tags(
    payload: schemas.BatchTagsRequest,
    background_tasks: BackgroundTasks,
):
    """批量设置标签：同一组标签应用到多个文件路径。"""
    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    if current_project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    tags = [str(t).strip() for t in payload.tags if str(t).strip()]
    async with _soft_index_lock(current_project_id):
        applied = 0
        for path in payload.paths:
            if db_manager.update_tags(path, tags, current_project_id):
                applied += 1
        try:
            asyncio.create_task(_clear_searcher_cache(current_project_id))
        except Exception as exc:
            logger.debug(f"清理搜索缓存失败: {exc}")
        _defer_user_index(current_project_id, ["text_vector"], "tags_batch")
        job_id = None
    return {"success": True, "message": f"已更新 {applied} 个文件标签", "applied": applied, "job_id": job_id}


@router.patch("/api/v1/db/tags")
async def rename_tag(
    payload: schemas.RenameTagRequest,
    background_tasks: BackgroundTasks,
):
    """全局重命名标签。"""
    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    if current_project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    async with _soft_index_lock(current_project_id):
        affected_uuids = []
        try:
            with db_manager.get_cursor() as cursor:
                affected_uuids = [
                    row[0] for row in cursor.execute(
                        "SELECT file_uuid FROM files WHERE project_id=? AND tags LIKE ?",
                        (current_project_id, f'%"{payload.old}"%'),
                    ).fetchall()
                ]
        except Exception as exc:
            logger.debug(f"收集改名受影响的文件失败: {exc}")
        changed = db_manager.rename_tag(current_project_id, payload.old, payload.new)
        try:
            asyncio.create_task(_clear_searcher_cache(current_project_id))
        except Exception as exc:
            logger.debug(f"清理搜索缓存失败: {exc}")
        if changed > 0:
            _defer_user_index(current_project_id, ["text_vector"], "tag_rename")
    return {"success": True, "message": f"已重命名标签，影响 {changed} 个文件", "changed": changed}


@router.delete("/api/v1/db/tags/{tag}")
async def delete_tag(tag: str, background_tasks: BackgroundTasks):
    """全局删除标签（从所有文件移除）。"""
    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    if current_project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    async with _soft_index_lock(current_project_id):
        affected_uuids = []
        try:
            with db_manager.get_cursor() as cursor:
                affected_uuids = [
                    row[0] for row in cursor.execute(
                        "SELECT file_uuid FROM files WHERE project_id=? AND tags LIKE ?",
                        (current_project_id, f'%"{tag}"%'),
                    ).fetchall()
                ]
        except Exception as exc:
            logger.debug(f"收集删标签受影响的文件失败: {exc}")
        changed = db_manager.delete_tag(current_project_id, tag)
        try:
            asyncio.create_task(_clear_searcher_cache(current_project_id))
        except Exception as exc:
            logger.debug(f"清理搜索缓存失败: {exc}")
        if changed > 0:
            for file_uuid in affected_uuids:
                db_manager.sync_layers_from_files_tags(current_project_id, file_uuid=file_uuid)
            _defer_user_index(current_project_id, ["text_vector"], "tag_delete")
    return {"success": True, "message": f"已删除标签，影响 {changed} 个文件", "changed": changed}


@router.post("/api/v1/db/file/{path:path}/rename")
async def rename_db_file(
    path: str,
    payload: schemas.RenameFileRequest,
    background_tasks: BackgroundTasks,
):
    """重命名文件记录（磁盘文件重命名由 Electron 主进程完成，此处同步数据库）。"""
    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    if current_project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    async with _soft_index_lock(current_project_id):
        success = db_manager.rename_file(path, payload.new_name, current_project_id)
        if not success:
            raise HTTPException(status_code=404, detail="文件不存在")
        try:
            asyncio.create_task(_clear_searcher_cache(current_project_id))
        except Exception as exc:
            logger.debug(f"清理搜索缓存失败: {exc}")
        _defer_user_index(current_project_id, ["text_vector"], "rename")
        job_id = None
    return {"success": True, "message": "文件已重命名", "job_id": job_id}


@router.post("/api/v1/db/file/{path:path}/reanalyze")
async def reanalyze_db_file(
    path: str,
    background_tasks: BackgroundTasks,
    scope: str = Query(default="all"),
):
    """重新分析单个素材。

    scope:
      all         重建波形 + 音频向量 + 文本向量（旧行为，默认）
      audio       只重建波形 + 音频向量（CLAP），不动描述/标签
      description 只重生成一句话描述，再重算这一个文件的文本向量
      tags        只重生成标签（当前没有独立入口，返回明确提示）
    """
    scope = (scope or "all").strip().lower()
    if scope not in {"all", "audio", "description", "tags"}:
        raise HTTPException(status_code=422, detail="scope 只能是 all / audio / description / tags")
    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    if current_project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    async with _soft_index_lock(current_project_id):
        record = db_manager.get_file(path, current_project_id)
        if not record:
            raise HTTPException(status_code=404, detail="文件不存在")
        now = datetime.now().isoformat()

        if scope == "description":
            ok = await _regenerate_file_description(current_project_id, record)
            if not ok:
                raise SoundBotAPIError(
                    "description_failed",
                    "描述生成失败：请检查设置里的 LLM 配置",
                    status_code=503,
                )
            db_manager.mark_artifacts_stale_for_file(
                current_project_id, record.file_uuid, ["text_vector"], now
            )
            try:
                asyncio.create_task(_clear_searcher_cache(current_project_id))
            except Exception as exc:
                logger.debug(f"清理搜索缓存失败: {exc}")
            job_id = db_manager.create_job(current_project_id, "index_reconcile", 1)
            background_tasks.add_task(
                _repair_index_task, job_id, current_project_id, ["text_vector"], "reconcile",
            )
            return {"success": True, "scope": "description", "job_id": job_id,
                    "message": "已重生成描述，正在重算文本向量"}

        if scope == "tags":
            raise SoundBotAPIError(
                "tags_scope_unsupported",
                "标签还没有独立的重生成入口（会随「全部重新分析」一起刷新）",
                status_code=501,
            )

        kinds = ["waveform", "audio_vector"] if scope == "audio" else ["waveform", "audio_vector", "text_vector"]
        db_manager.mark_artifacts_stale_for_file(
            current_project_id, record.file_uuid, kinds, now
        )
        try:
            asyncio.create_task(_clear_searcher_cache(current_project_id))
        except Exception as exc:
            logger.debug(f"清理搜索缓存失败: {exc}")
        job_id = db_manager.create_job(current_project_id, "index_reconcile", 1)
        background_tasks.add_task(
            _repair_index_task,
            job_id,
            current_project_id,
            kinds,
            "reconcile",
        )
    return {"success": True, "scope": scope, "message": "已提交重新分析", "job_id": job_id}


@router.post("/api/v1/db/duplicates/resolve")
async def resolve_duplicates(payload: Dict[str, Any], project_id: str = Depends(_d.project_dep)):
    """处理重复文件的"多余副本"。

    - backup：**复制**到备份目录（原文件与库记录都保留），并写一份可撤回的清单
    - records：只删库内记录，磁盘文件保留（重新导入即恢复）
    - source：源文件移入回收站并删记录（回收站可还原）

    判定重复用 sha256（字节级一致），所以留哪一份都不会丢内容。
    """
    import shutil
    from pathlib import Path

    paths = [str(item) for item in (payload.get("paths") or []) if str(item).strip()]
    action = str(payload.get("action") or "records").strip()
    target_dir = str(payload.get("target_dir") or "").strip()

    if not paths:
        raise HTTPException(status_code=422, detail="paths 不能为空")
    if action not in ("records", "source", "backup"):
        raise HTTPException(status_code=422, detail="action 只能是 records / source / backup")
    if action == "backup":
        if not target_dir:
            target_dir = str(_duplicate_backup_root() / "files")
        try:
            Path(target_dir).mkdir(parents=True, exist_ok=True)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"无法创建备份目录: {exc}")

    db_manager = get_db_manager()
    moved = 0
    removed = 0
    failed = 0
    entries = []
    errors: List[str] = []

    for raw_path in paths:
        try:
            source = Path(raw_path)
            if action == "backup":
                if not source.exists():
                    errors.append(f"{raw_path}: 源文件不存在")
                    continue
                destination = Path(target_dir) / source.name
                index = 1
                while destination.exists():
                    destination = Path(target_dir) / f"{source.stem} ({index}){source.suffix}"
                    index += 1
                shutil.copy2(str(source), str(destination))
                entries.append({"original": raw_path, "backup": str(destination)})
                moved += 1
                continue

            if action == "source" and source.exists():
                _move_to_recycle_bin(source)
                moved += 1
            if db_manager.delete_file(raw_path, project_id):
                removed += 1
        except Exception as exc:
            failed += 1
            errors.append(f"{raw_path}: {exc}")
            logger.warning("处理重复文件失败 %s: %s", raw_path, exc)

    manifest_path = ""
    if action == "backup" and entries:
        manifest_path = str(_write_backup_manifest(entries, action, target_dir))

    try:
        asyncio.create_task(_clear_searcher_cache(project_id))
    except Exception as exc:
        logger.debug("清理搜索缓存失败: %s", exc)

    return {
        "success": True,
        "action": action,
        "requested": len(paths),
        "moved": moved,
        "removed": removed,
        "failed": failed,
        "errors": errors[:10],
        "target_dir": target_dir or None,
        "manifest": manifest_path,
    }


@router.post("/api/v1/db/folder/precheck")
async def precheck_folder_import(payload: Dict[str, Any], project_id: str = Depends(_d.project_dep)):
    """导入前的重复预检：这个目录里有多少文件已经以"同名同大小"存在于库里。

    只看文件名 + 字节数，不读内容，所以很快；用来提醒"这个包可能已经导入过"。
    """
    from pathlib import Path

    folder = str(payload.get("path") or "").strip()
    if not folder:
        raise HTTPException(status_code=422, detail="path 不能为空")
    root = Path(folder)
    if not root.is_dir():
        raise HTTPException(status_code=404, detail="目录不存在")

    audio_exts = {'.wav', '.mp3', '.aac', '.m4a', '.wma', '.ogg', '.aiff', '.aif', '.flac', '.opus', '.ape', '.caf'}
    files = []
    try:
        for entry in root.rglob("*"):
            if not entry.is_file():
                continue
            if entry.suffix.lower() not in audio_exts:
                continue
            try:
                files.append((entry.name.lower(), entry.stat().st_size, str(entry)))
            except OSError:
                continue
            if len(files) >= 20000:
                break
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"读取目录失败: {exc}")

    if not files:
        return {"success": True, "total": 0, "existing": 0, "ratio": 0.0, "samples": [], "already_imported": False}

    db_manager = get_db_manager()
    names = sorted({name for name, _size, _path in files})
    existing_pairs = set()
    with db_manager.get_cursor() as cursor:
        for start in range(0, len(names), 400):
            chunk = names[start:start + 400]
            marks = ",".join("?" * len(chunk))
            rows = cursor.execute(
                f"SELECT LOWER(filename), COALESCE(file_size,0) FROM files "
                f"WHERE project_id=? AND LOWER(filename) IN ({marks})",
                (project_id, *chunk),
            ).fetchall()
            existing_pairs.update((str(row[0]), int(row[1] or 0)) for row in rows)

    matched = [path for name, size, path in files if (name, size) in existing_pairs]
    ratio = len(matched) / len(files)
    return {
        "success": True,
        "total": len(files),
        "existing": len(matched),
        "ratio": round(ratio, 3),
        "already_imported": ratio >= 0.9,
        "samples": matched[:5],
    }


@router.get("/api/v1/db/library/rescan")
async def rescan_status():
    return {"success": True, **_rescan_state}


@router.post("/api/v1/db/library/rescan")
async def start_library_rescan(payload: Dict[str, Any] = None, background_tasks: BackgroundTasks = None,
                               project_id: str = Depends(_d.project_dep)):
    """扫描库目录，找回"磁盘上有、库里没有"的文件（比如从回收站还原的）。

    传 dry_run=true 只统计不写入。
    """
    from pathlib import Path as _Path

    payload = payload or {}
    dry_run = bool(payload.get("dry_run"))
    roots = [str(item) for item in (payload.get("roots") or []) if str(item).strip()]
    db_manager = get_db_manager()
    if not roots:
        roots = db_manager.list_library_roots(project_id)
    roots = [item for item in roots if _Path(item).is_dir()]
    if not roots:
        raise HTTPException(status_code=404, detail="没有可扫描的库目录")

    if dry_run:
        audio_exts = {'.wav', '.mp3', '.aac', '.m4a', '.wma', '.ogg', '.aiff', '.aif', '.flac', '.opus', '.ape', '.caf'}
        known = set()
        with db_manager.get_cursor() as cursor:
            for (path,) in cursor.execute("SELECT path FROM files WHERE project_id=?", (project_id,)):
                if path:
                    known.add(canonicalize_path(str(path)))
        missing_count = 0
        samples: List[str] = []
        # 以前只收 20 条样本，确认框里只能给用户看个「示例」；
        # 手上几十个待补录的文件时看不全（11-04 反馈）。放到 200 条，
        # 这个数量级塞进确认框还看得清，再多就在前端折成「还有 N 个」。
        MAX_SAMPLES = 200
        scanned = 0
        for root_dir in roots:
            base = _Path(root_dir)
            if not base.is_dir():
                continue
            for entry in base.rglob("*"):
                if entry.is_file() and entry.suffix.lower() in audio_exts:
                    scanned += 1
                    if canonicalize_path(str(entry)) not in known:
                        missing_count += 1
                        if len(samples) < MAX_SAMPLES:
                            samples.append(str(entry))
        return {
            "success": True,
            "dry_run": True,
            "roots": roots,
            "scanned": scanned,
            "missing": missing_count,
            "missing_sample": samples,
        }

    if _rescan_state.get("running"):
        return {"success": True, "already_running": True}
    background_tasks.add_task(_run_library_rescan, project_id, roots)
    return {"success": True, "started": True, "roots": roots}


@router.get("/api/v1/db/review/targets")
async def review_targets(limit: int = Query(default=400, ge=1, le=1000), project_id: str = Depends(_d.project_dep)):
    """归类目标目录候选：库里已有文件所在的目录（按文件数排序）。"""
    db_manager = get_db_manager()
    with db_manager.get_cursor() as cursor:
        rows = cursor.execute(
            "SELECT path FROM files WHERE project_id=?", (project_id,)
        ).fetchall()
    counts: dict = {}
    for (path,) in rows:
        parent = str(Path(path).parent)
        counts[parent] = counts.get(parent, 0) + 1
    items = [
        {"path": p, "count": n}
        for p, n in sorted(counts.items(), key=lambda kv: -kv[1])
        if "_转码" not in p and "_分轨" not in p and "_待删" not in p
    ][:limit]
    return {"success": True, "total": len(items), "items": items}


@router.get("/api/v1/db/review/unclassified")
async def review_unclassified(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    keyword: str = Query(default=""),
    project_id: str = Depends(_d.project_dep),
):
    """待归类文件列表（_待归类 / 待人工判断 目录下的文件）。"""
    db_manager = get_db_manager()
    where = "project_id=? AND (path LIKE '%_待归类%' OR path LIKE '%待人工判断%')"
    params: list = [project_id]
    if keyword.strip():
        where += " AND (filename LIKE ? OR COALESCE(ai_description,'') LIKE ?)"
        like = f"%{keyword.strip()}%"
        params += [like, like]
    with db_manager.get_cursor() as cursor:
        total = cursor.execute(f"SELECT COUNT(*) FROM files WHERE {where}", params).fetchone()[0]
        rows = cursor.execute(
            f"SELECT file_uuid, path, filename, COALESCE(duration,0), COALESCE(tags,'[]'), "
            f"COALESCE(ai_description,'') FROM files WHERE {where} ORDER BY path LIMIT ? OFFSET ?",
            (*params, limit, offset),
        ).fetchall()
    return {
        "success": True,
        "total": total,
        "items": [
            {
                "file_uuid": r[0], "path": r[1], "filename": r[2],
                "duration": float(r[3] or 0), "tags": r[4], "description": r[5],
            }
            for r in rows
        ],
    }


@router.post("/api/v1/db/review/move")
async def review_move_file(payload: ReviewMoveRequest):
    """把待归类文件移动到目标目录，并同步库内路径（file_uuid 不变，索引保留）。"""
    import shutil

    from core.database import canonicalize_path

    db_manager = get_db_manager()
    project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
    with db_manager.get_cursor() as cursor:
        row = cursor.execute(
            "SELECT path, filename FROM files WHERE project_id=? AND file_uuid=?",
            (project_id, payload.file_uuid),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="文件记录不存在")
    source = Path(row[0])
    if not source.is_file():
        raise HTTPException(status_code=404, detail="源文件不存在")
    target_dir = Path(payload.target_dir)
    if not target_dir.is_dir():
        raise HTTPException(status_code=400, detail="目标目录不存在")
    target = target_dir / source.name
    if target.exists() and target.resolve() != source.resolve():
        raise HTTPException(status_code=409, detail="目标目录已有同名文件")
    try:
        if target.resolve() != source.resolve():
            shutil.move(str(source), str(target))
        with db_manager.get_cursor() as cursor:
            cursor.execute(
                "UPDATE files SET path=?, canonical_path=? WHERE project_id=? AND file_uuid=?",
                (str(target), canonicalize_path(str(target)), project_id, payload.file_uuid),
            )
    except Exception as exc:
        logger.warning("[归类] 移动失败 %s -> %s: %s", source, target, exc)
        raise SoundBotAPIError("move_failed", f"移动失败：{exc}", status_code=500)
    return {"success": True, "path": str(target), "filename": target.name}


class BatchMoveRequest(BaseModel):
    """批量把音频文件移到音效库里的另一个目录（磁盘真移动 + 库内路径同步）。"""

    file_uuids: List[str] = Field(default_factory=list)
    target_dir: str = ""
    overwrite: bool = False


@router.post("/api/v1/db/files/move")
async def batch_move_files(payload: BatchMoveRequest):
    """把选中的文件移动到目标目录。

    与 review/move 的区别是支持批量，并且会逐个回报成功/失败，
    单个文件失败不影响其它文件（重名、源文件丢失这类情况很常见）。
    """
    import shutil

    from core.database import canonicalize_path

    uuids = [str(u).strip() for u in (payload.file_uuids or []) if str(u).strip()]
    if not uuids:
        raise HTTPException(status_code=422, detail="没有选中文件")
    target_dir_raw = str(payload.target_dir or "").strip()
    if not target_dir_raw:
        raise HTTPException(status_code=422, detail="没有指定目标目录")
    target_dir = Path(target_dir_raw)
    if not target_dir.is_dir():
        raise HTTPException(status_code=400, detail="目标目录不存在：%s" % target_dir)

    db_manager = get_db_manager()
    project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
    if project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)

    moved: List[Dict[str, Any]] = []
    failed: List[Dict[str, Any]] = []
    for file_uuid in uuids:
        try:
            with db_manager.get_cursor() as cursor:
                row = cursor.execute(
                    "SELECT path FROM files WHERE project_id=? AND file_uuid=?",
                    (project_id, file_uuid),
                ).fetchone()
            if not row:
                failed.append({"file_uuid": file_uuid, "error": "库中没有这条记录"})
                continue
            source = Path(row[0])
            if not source.is_file():
                failed.append({"file_uuid": file_uuid, "error": "源文件不存在", "path": str(source)})
                continue
            if source.parent.resolve() == target_dir.resolve():
                failed.append({"file_uuid": file_uuid, "error": "已经在目标目录里", "path": str(source)})
                continue
            target = target_dir / source.name
            if target.exists():
                if not payload.overwrite:
                    failed.append({"file_uuid": file_uuid, "error": "目标目录已有同名文件", "path": str(target)})
                    continue
                target.unlink()
            shutil.move(str(source), str(target))
            try:
                with db_manager.get_cursor() as cursor:
                    # files 表没有 folder 列（目录从 path 推出来），只更新路径两列
                    cursor.execute(
                        "UPDATE files SET path=?, canonical_path=? "
                        "WHERE project_id=? AND file_uuid=?",
                        (
                            str(target),
                            canonicalize_path(str(target)),
                            project_id,
                            file_uuid,
                        ),
                    )
            except Exception:
                # 库没写成就把文件挪回去：宁可这次失败，也不能让磁盘和库对不上
                # （11-04 教训：SQL 报错时文件已经移走，库还指着老路径，等于文件失踪）
                try:
                    shutil.move(str(target), str(source))
                except Exception as rollback_exc:
                    logger.error(
                        "[移动] 回滚失败，文件在 %s 但库里还是 %s: %s",
                        target, source, rollback_exc,
                    )
                raise
            moved.append({"file_uuid": file_uuid, "from": str(source), "to": str(target)})
        except Exception as exc:
            logger.warning("[移动] %s 失败: %s", file_uuid, exc)
            failed.append({"file_uuid": file_uuid, "error": str(exc)[:160]})

    if moved:
        try:
            with db_manager.get_cursor() as cursor:
                cursor.execute(
                    "UPDATE file_artifacts SET updated_at=? WHERE project_id=? AND source_fingerprint IS NULL",
                    (datetime.now().isoformat(), project_id),
                )
        except Exception:
            pass

    logger.info("[移动] 成功 %d 个，失败 %d 个 -> %s", len(moved), len(failed), target_dir_raw)
    return {
        "success": len(failed) == 0,
        "moved": moved,
        "failed": failed,
        "moved_count": len(moved),
        "failed_count": len(failed),
        "target_dir": target_dir_raw,
    }


@router.post("/api/v1/db/files/delete")
async def batch_delete_db_files(payload: BatchDeleteRequest):
    """批量删除文件记录。

    设计要点：
    - **记录立即删**（几十毫秒级），界面不会卡在"正在删除"；
    - 向量清理放后台任务（fire-and-forget），失败只记日志，不影响删除结果；
    - 源文件删除由 Electron 主进程送回收站，这里不碰磁盘。
    """
    if not payload.paths:
        raise HTTPException(status_code=422, detail="paths 不能为空")
    project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
    if project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)

    db_manager = get_db_manager()
    removed = 0
    failed = 0
    cleanup: list = []
    for raw_path in payload.paths:
        record = db_manager.get_file(str(raw_path), project_id)
        if not record:
            failed += 1
            continue
        try:
            with db_manager.get_cursor() as cursor:
                cursor.execute(
                    "DELETE FROM files WHERE project_id=? AND file_uuid=?",
                    (project_id, record.file_uuid),
                )
            removed += 1
            cleanup.append((record.path, record.file_uuid))
        except Exception as exc:
            logger.warning("[批量删除] 删除记录失败 %s: %s", record.path, exc)
            failed += 1

    if cleanup:
        asyncio.create_task(_cleanup_vectors_after_delete(project_id, cleanup))

    return {"success": True, "removed": removed, "failed": failed, "total": len(payload.paths)}


@router.get("/api/v1/db/library/folder-health")
async def library_folder_health(project_id: str = Depends(_d.project_dep), limit: int = 200):
    """检测库里的目录是否还存在于磁盘（改名/移动会导致不一致）。"""
    from core.library_health import folder_health

    db_manager = get_db_manager()
    with db_manager.get_cursor() as cursor:
        rows = cursor.execute(
            "SELECT path FROM files WHERE project_id=?", (project_id,)
        ).fetchall()
    paths = [row[0] for row in rows] if rows else []
    result = await asyncio.to_thread(folder_health, paths, limit)
    return {"success": True, **result}


@router.post("/api/v1/db/index/retry-folder")
async def retry_folder_index(payload: RetryFolderRequest, background_tasks: BackgroundTasks):
    """把某个文件夹下失败的产物重置为 pending，并立刻起一轮修复索引。

    用于「先按文件夹分批重试」：一次只跑一个目录，出问题的文件立刻能定位。
    """
    project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
    prefix = str(payload.path_prefix or "").strip()
    if not prefix:
        raise HTTPException(status_code=422, detail="path_prefix 不能为空")

    db_manager = get_db_manager()
    kinds = [k for k in (payload.kinds or []) if k in ("audio_vector", "text_vector")]
    if not kinds:
        kinds = ["audio_vector", "text_vector"]

    with db_manager.get_cursor() as cursor:
        reset = cursor.execute(
            "UPDATE file_artifacts SET state='pending', error_code=NULL, error_message=NULL "
            "WHERE project_id=? AND kind IN (%s) AND state IN ('failed','stale') "
            "AND file_uuid IN (SELECT file_uuid FROM files WHERE project_id=? AND path LIKE ?)"
            % ",".join("?" * len(kinds)),
            (project_id, *kinds, project_id, prefix + "%"),
        ).rowcount

    job = None
    if reset and payload.start_job:
        job = await _start_index_job(project_id, kinds, "reconcile", background_tasks)
    return {"success": True, "reset": reset, "job": job, "kinds": kinds}


@router.get("/api/v1/library/roots")
async def library_roots(project_id: str = Depends(_d.project_dep), all: bool = Query(default=False)):
    """返回素材库的真实根目录。

    主进程要用它做文件操作边界（写文件、重命名、送回收站只放行这些目录以内）。
    边界必须来自后端索引，渲染层传什么都不能当边界用。

    all=true 时返回「所有工程登记过的库根」（审计 J01：修复路径要让用户看到别的库、
    默认不勾选，效果是能选中它们却不默认扫）。
    """
    db_manager = get_db_manager()
    try:
        roots = db_manager.list_library_roots(project_id)
    except Exception as exc:
        logger.warning("[库根] 读取失败: %s", exc)
        roots = []
    current = [str(r) for r in (roots or []) if str(r).strip()]
    if not all:
        return {"success": True, "roots": current}
    others = []
    try:
        with db_manager.get_cursor() as cursor:
            rows = cursor.execute("SELECT DISTINCT root_path FROM library_roots").fetchall()
        for row in rows:
            value = str((row[0] if not isinstance(row, dict) else row.get("root_path")) or "").strip()
            if value and value not in current:
                others.append(value)
    except Exception as exc:
        logger.debug("[库根] 读取全部库根失败: %s", exc)
    return {"success": True, "roots": current, "other_roots": others}


# 只认这些后缀：整盘里 99% 的文件是无关的，扫它们纯属浪费（实测整盘扫要几分钟）
_AUDIO_SUFFIXES = {
    ".mp3", ".wav", ".flac", ".ape", ".m4a", ".aac", ".ogg", ".oga", ".opus",
    ".aiff", ".aif", ".wma", ".caf", ".alac", ".dsf", ".dff", ".mid", ".midi",
}


# 修复路径的实时进度（前端进度条要真数字）。
# 一次请求要跑几分钟，中间不吐状态的话界面只能干转，用户不知道在不在干活。
_REPAIR_STATE: Dict[str, Dict[str, Any]] = {}
_REPAIR_PLANS: Dict[str, Dict[str, Any]] = {}
_REPAIR_PLAN_TTL = 600  # 计划缓存 10 分钟：dry-run 之后用户可能愣一会儿才点确认


def _repair_progress(project_id: str, **fields: Any) -> None:
    state = _REPAIR_STATE.setdefault(project_id, {})
    state.update(fields)
    state["updated_at"] = time.time()


def _repair_snapshot(project_id: str) -> Dict[str, Any]:
    state = dict(_REPAIR_STATE.get(project_id) or {})
    if not state:
        return {"phase": "idle"}
    if state.get("updated_at") and (time.time() - state["updated_at"]) > 1800 and state.get("phase") not in ("done", "error"):
        # 半小时没动静 = 早就结束了（进程被杀/请求断了），别让界面一直转
        state = {"phase": "idle", "stale": True}
    state.pop("updated_at", None)
    return state


def _repair_plan_put(project_id: str, plan: List[Dict[str, Any]], meta: Dict[str, Any]) -> str:
    token = uuid.uuid4().hex
    _REPAIR_PLANS[token] = {
        "project_id": project_id,
        "plan": plan,
        "meta": meta,
        "at": time.time(),
    }
    # 顺手清过期的
    for key in [k for k, v in _REPAIR_PLANS.items() if time.time() - v["at"] > _REPAIR_PLAN_TTL]:
        _REPAIR_PLANS.pop(key, None)
    return token


def _repair_plan_get(token: str, project_id: str) -> Optional[Dict[str, Any]]:
    entry = _REPAIR_PLANS.get(token or "")
    if not entry or entry["project_id"] != project_id:
        return None
    if time.time() - entry["at"] > _REPAIR_PLAN_TTL:
        _REPAIR_PLANS.pop(token, None)
        return None
    return entry


_SCAN_SKIP_NAMES = {
    "$recycle.bin", "system volume information", "recycler",
    "node_modules", ".git", ".svn", "__pycache__", "windows", "$windows.~bt",
    "program files", "program files (x86)", "programdata",
}


def _filter_scan_dirs(dirpath: str, dirnames):
    """扫描时跳过系统目录 / 回收站 / 隐藏目录（审计 G02）。"""
    kept = []
    for name in dirnames:
        if str(name).lower() in _SCAN_SKIP_NAMES:
            continue
        full = os.path.join(dirpath, name)
        try:
            attrs = os.stat(full).st_file_attributes
            if attrs & 0x2 or attrs & 0x4:  # HIDDEN / SYSTEM
                continue
        except (OSError, AttributeError):
            pass
        kept.append(name)
    return kept


def _scan_disk_by_name_size(search_roots, progress=None):
    """扫磁盘建 (文件名, 大小) -> [路径] 的索引。给修复路径用，跑在线程池里。

    progress: 可选回调 (scanned, dirpath)，每扫到一批就回报一次，前端据此画进度。
    """
    disk_index = {}
    scanned = 0
    total_roots = len(search_roots)
    for root_index, search_root in enumerate(search_roots, start=1):
        try:
            if not os.path.isdir(search_root):
                continue
        except OSError:
            continue
        try:
            # 排除系统目录与回收站（审计 G02：库根是整块 D 盘时会把 $RECYCLE.BIN 里
            # 19 万条音频全枚举一遍，还让回收站里的同名文件混进候选）。
            walker = os.walk(search_root, onerror=lambda _e: None)
            for dirpath, dirnames, filenames in walker:
                dirnames[:] = _filter_scan_dirs(dirpath, dirnames)
                for name in filenames:
                    if os.path.splitext(name)[1].lower() not in _AUDIO_SUFFIXES:
                        continue
                    full = os.path.join(dirpath, name)
                    try:
                        disk_index.setdefault((name, os.path.getsize(full)), []).append(full)
                    except OSError:
                        continue
                    scanned += 1
                    if scanned % 2000 == 0:
                        if progress:
                            try:
                                # 带上「第几个根目录」：用户要能看到正在扫哪儿（审计 H06/J01）
                                progress(scanned, "[%d/%d] %s" % (root_index, total_roots, dirpath))
                            except Exception:
                                pass
                    if scanned % 20000 == 0:
                        logger.info("路径修复扫描中: %d", scanned)
        except OSError as exc:
            logger.warning("[修复路径] 扫描 %s 出错，跳过: %s", search_root, exc)
            continue
    return disk_index, scanned


def _file_sha256(path: str) -> str:
    """算一个文件的 sha256（分块读，1MB）。只在候选真的需要区分时才调用。"""
    import hashlib
    h = hashlib.sha256()
    try:
        with open(path, "rb") as fh:
            while True:
                chunk = fh.read(1 << 20)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return ""


def _tail_segments(path: str, n: int) -> str:
    parts = [p for p in str(path).replace("\\", "/").split("/") if p]
    return "/".join(parts[-n:]).lower() if parts else ""


def _cand(path: str) -> Dict[str, Any]:
    """把候选统一成 {path, name, sha256, score} —— 前端只认这几个字段。

    r36 曾经直接塞字符串，前端读 cand.path 得到 undefined，下拉框显示 undefined、
    确认时会把 new_path 提交成字面量 "undefined"（审计 K02）。
    """
    p = str(path or "")
    return {"path": p, "name": os.path.basename(p), "sha256": "", "score": 0}

def _plan_repair(missing, disk_index, hashes=None, sha_index=None, size_index=None, disk_size_index=None):
    """分层匹配：库根重映射 → 相对尾部 → sha256 → 父目录名 → 唯一候选 → 歧义明细。

    为什么不能只靠「文件名 + 大小」：本机 999 组重名（02.WAV 有 18 个），
    一遇重名就放弃，等于把 323 条永远判死。这里按信号强弱逐层收敛，
    真分不清的返回候选明细，交给用户一次性确认，而不是静默丢掉。
    """
    hash_cache = hashes if hashes is not None else {}
    by_name: Dict[str, List[Any]] = {}
    for (name, size), paths in disk_index.items():
        bucket = by_name.setdefault(str(name), [])
        for p in paths:
            bucket.append((str(p), int(size or 0)))

    plan: List[Dict[str, Any]] = []
    ambiguous_items: List[Dict[str, Any]] = []
    not_found = 0
    by_layer: Dict[str, int] = {
        "root_remap": 0, "tail": 0, "hash": 0, "parent": 0, "unique": 0,
        # J02：名字被改过的记录靠内容哈希重连，单独计数，界面要分开显示
        "content": 0, "size_mismatch": 0, "gone": 0,
    }
    sha_index = sha_index or {}
    size_index = size_index or {}
    # 「磁盘上按大小分组的文件」——改名后没被重新收录的文件只能靠这个找到：
    # 库里没有它们的记录（db_rows_at_new = 0），但它们就在扫描结果里。
    disk_size_index = disk_size_index or {}
    hash_budget = 3000   # 最多额外算 3000 个文件的哈希，防止极端库拖慢扫描

    def sha_of(p: str) -> str:
        if p not in hash_cache:
            hash_cache[p] = _file_sha256(p)
        return hash_cache[p]

    for record in missing:
        file_uuid, old_path, filename, size, expected_sha = record
        size = int(size or 0)
        expected = str(expected_sha or "").strip().lower()

        # L0 内容匹配（审计 J02/K01）：用户分类时会把 01.WAV 改成有意义的名字，
        # 文件名这一层必然失配。两条路子：
        #   A 库里已有同内容记录（改名文件被重新收录过）→ 直接用它，不读磁盘；
        #   B 库里没有（改名文件从未入库，最常见）→ 从磁盘扫描结果里取「同大小」候选逐个算哈希。
        # 注意：这一步必须在文件名匹配之前无条件执行。r36 把它放在「没有同名候选」分支里，
        # 所以凡是「有同名文件但大小不同」的记录都直接判成 gone，61 条只认出 11 条。
        disk_same_size: List[str] = []
        if expected:
            content_hits = [p for p in (sha_index.get(expected) or [])
                            if os.path.normcase(str(p)) != os.path.normcase(str(old_path))]
            if len(content_hits) == 1:
                plan.append({
                    "file_uuid": file_uuid, "old": old_path, "new": content_hits[0],
                    "layer": "content",
                })
                by_layer["content"] += 1
                continue
            if len(content_hits) > 1:
                ambiguous_items.append({
                    "file_uuid": file_uuid, "old_path": old_path, "filename": filename,
                    "size": size, "sha256": expected[:16] if expected else "",
                    "reason": "库里有多份内容相同的记录",
                    "candidates": [_cand(p) for p in content_hits[:8]],
                    "suggest": content_hits[0],
                })
                continue

            if size > 0:
                disk_same_size = [
                    p for p in (disk_size_index.get(size) or [])
                    if os.path.normcase(str(p)) != os.path.normcase(str(old_path))
                ][:24]
            if disk_same_size and hash_budget > 0:
                disk_hits = []
                for cand in disk_same_size:
                    if hash_budget <= 0:
                        break
                    if cand not in hash_cache:
                        hash_budget -= 1
                    if sha_of(cand) == expected:
                        disk_hits.append(cand)
                if len(disk_hits) == 1:
                    plan.append({
                        "file_uuid": file_uuid, "old": old_path, "new": disk_hits[0],
                        "layer": "content",
                    })
                    by_layer["content"] += 1
                    continue
                if len(disk_hits) > 1:
                    ambiguous_items.append({
                        "file_uuid": file_uuid, "old_path": old_path, "filename": filename,
                        "size": size, "sha256": expected[:16] if expected else "",
                        "reason": "磁盘上有多份内容相同的文件",
                        "candidates": [_cand(p) for p in disk_hits[:8]],
                        "suggest": disk_hits[0],
                    })
                    continue

        candidates = by_name.get(str(filename), [])
        if not candidates:
            # 名字对不上、内容也没命中：分「同大小但内容不同」和「确实不在」
            mismatch_pool = disk_same_size or [
                p for p in (size_index.get(size) or [])
                if os.path.normcase(str(p)) != os.path.normcase(str(old_path))
            ]
            if mismatch_pool:
                by_layer["size_mismatch"] += 1
                ambiguous_items.append({
                    "file_uuid": file_uuid, "old_path": old_path, "filename": filename,
                    "size": size, "sha256": expected[:16] if expected else "",
                    "reason": "有同大小文件但内容不同（可能重新编码/剪辑过）",
                    "candidates": [_cand(p) for p in mismatch_pool[:8]],
                    "suggest": "",
                })
            else:
                by_layer["gone"] += 1
                not_found += 1
            continue
        same_size = [c for c in candidates if c[1] == size]
        if not same_size:
            # 有同名文件但大小都不同：同大小文件里也可能就是我们要的那份（内容相同）
            mismatch_pool = disk_same_size or []
            if mismatch_pool:
                by_layer["size_mismatch"] += 1
                ambiguous_items.append({
                    "file_uuid": file_uuid, "old_path": old_path, "filename": filename,
                    "size": size, "sha256": expected[:16] if expected else "",
                    "reason": "有同大小文件但内容不同（可能重新编码/剪辑过）",
                    "candidates": [_cand(p) for p in mismatch_pool[:8]],
                    "suggest": "",
                })
            else:
                by_layer["gone"] += 1
                not_found += 1
            continue

        # 同盘优先：跨盘同名同大小基本是另一份素材
        old_drive = os.path.splitdrive(str(old_path))[0].lower()
        same_drive = [c for c in same_size if os.path.splitdrive(c[0])[0].lower() == old_drive]
        pool = same_drive or same_size

        if len(pool) == 1:
            plan.append({"file_uuid": file_uuid, "old": old_path, "new": pool[0][0], "layer": "unique"})
            by_layer["unique"] += 1
            continue

        # L2/L1：相对尾部（N=4..2）；全路径尾部命中即「库根重映射」
        tail_hits = []
        for n in (4, 3, 2):
            tail = _tail_segments(old_path, n)
            if not tail:
                continue
            hits = [c[0] for c in pool if str(c[0]).replace("\\", "/").lower().endswith(tail)]
            if len(hits) == 1:
                tail_hits = hits
                break
            if len(hits) > 1:
                pool = [(p, s) for (p, s) in pool if p in hits] or pool
                break
        if len(tail_hits) == 1:
            layer = "root_remap" if old_drive and not str(tail_hits[0]).lower().startswith(old_drive.lower()) else "tail"
            plan.append({"file_uuid": file_uuid, "old": old_path, "new": tail_hits[0], "layer": layer})
            by_layer[layer] += 1
            continue

        # L3：sha256（库里 99.998% 有哈希；只对候选算，不全库算）
        expected = str(expected_sha or "").strip().lower()
        hash_hits = []
        if expected:
            for p, _s in pool:
                if sha_of(p) == expected:
                    hash_hits.append(p)
            if len(hash_hits) == 1:
                plan.append({"file_uuid": file_uuid, "old": old_path, "new": hash_hits[0], "layer": "hash"})
                by_layer["hash"] += 1
                continue
            if len(hash_hits) > 1:
                pool = [(p, s) for (p, s) in pool if p in hash_hits]

        # L4：旧父目录名出现在候选路径里
        old_parent = os.path.basename(os.path.dirname(str(old_path))).lower()
        if old_parent:
            parent_hits = [p for p, _s in pool if old_parent and old_parent in str(p).replace("\\", "/").lower()]
            if len(parent_hits) == 1:
                plan.append({"file_uuid": file_uuid, "old": old_path, "new": parent_hits[0], "layer": "parent"})
                by_layer["parent"] += 1
                continue

        # L6：还是分不清 → 给候选明细，交给人工
        scored = []
        for p, _s in pool[:8]:
            score = 0.0
            if expected and sha_of(p) == expected:
                score = 1.0
            elif old_parent and old_parent in str(p).replace("\\", "/").lower():
                score = 0.6
            try:
                mtime = datetime.fromtimestamp(os.path.getmtime(p)).isoformat(timespec="seconds")
            except OSError:
                mtime = ""
            scored.append({
                "path": p,
                "score": round(score, 2),
                "mtime": mtime,
                "sha256": (sha_of(p)[:16] if expected else ""),
            })
        scored.sort(key=lambda item: (-item["score"], item["mtime"]), reverse=False)
        ambiguous_items.append({
            "file_uuid": file_uuid,
            "old_path": old_path,
            "filename": filename,
            "size": size,
            "sha256": expected[:16] if expected else "",
            "candidates": scored,
            "suggest": scored[0]["path"] if scored else "",
        })

    return plan, ambiguous_items, not_found, by_layer


@router.get("/api/v1/db/library/repair-paths/progress")
async def repair_paths_progress(project_id: str = Depends(_d.project_dep)):
    """修复路径的实时进度（前端进度条用）。

    phase: idle / scan / planned / apply / done / error
    scan 阶段给 scanned（已扫音频文件数），apply 阶段给 applied/total。
    """
    return {"success": True, **_repair_snapshot(project_id)}


@router.post("/api/v1/db/library/repair-paths")
async def repair_library_paths(payload: Dict[str, Any] = Body(default={}), project_id: str = Depends(_d.project_dep)):
    """磁盘上文件夹改名/移动后，把数据库里的旧路径按"同名同大小"修正回来。

    dry_run=True 只返回计划，不动数据库。
    """
    from core.database import canonicalize_path

    dry_run = bool(payload.get("dry_run", True))
    roots = payload.get("roots") or []
    # 只修这些目录下的记录（前端勾选的范围）；为空表示全部
    only_prefixes = [str(item) for item in (payload.get("only_prefixes") or []) if item]
    db_manager = get_db_manager()

    with db_manager.get_cursor() as cursor:
        rows = cursor.execute(
            "SELECT file_uuid, path, filename, file_size, sha256 FROM files WHERE project_id=?",
            (project_id,),
        ).fetchall()

    missing = []
    by_name_size = {}
    # J02：用库里已有的 sha256 建内容索引（只收录「路径仍在」的记录，不读磁盘）
    sha_index: Dict[str, List[str]] = {}
    size_index: Dict[int, List[str]] = {}
    for file_uuid, path, filename, size, file_sha in rows:
        if os.path.exists(path):
            by_name_size.setdefault((str(filename), int(size or 0)), []).append(path)
            size_key = int(size or 0)
            if size_key > 0:
                size_index.setdefault(size_key, []).append(path)
            sha_key = str(file_sha or "").strip().lower()
            if sha_key:
                sha_index.setdefault(sha_key, []).append(path)
        else:
            if only_prefixes:
                path_str = str(path or '')
                if not any(path_str.startswith(prefix) for prefix in only_prefixes):
                    continue
            # sha256 一起带上：分层匹配的 L3 靠它区分重名文件
            missing.append((file_uuid, path, filename, size, file_sha))

    # 磁盘扫描范围（审计 J01）：
    #   1) 前端传了 roots 就用它（用户在「扫描范围」里勾的目录）；
    #   2) 没传就用当前库根 —— 以前这里直接退到「盘符根」，库根是 D: 时就把
    #      整块盘（含别的音效库、回收站）扫一遍，16 万个文件、几分钟、候选全是噪声；
    #   3) 连库根都没有（新装/未设库）时，才退回盘符根。
    search_roots = [str(item) for item in roots if item]
    scope_source = "payload"
    if not search_roots:
        try:
            lib_roots = [str(item) for item in db_manager.list_library_roots(project_id) if str(item).strip()]
        except Exception:
            lib_roots = []
        if lib_roots:
            search_roots = lib_roots
            scope_source = "library-roots"
    if not search_roots:
        seen = set()
        # missing 里现在是 5 元组（多了 sha256），这里少解一个就是
        # 「too many values to unpack (expected 4)」—— 修复路径一进去就 500 的元凶。
        for _uuid, path, _fn, _size, _sha in missing:
            drive = os.path.splitdrive(path)[0]
            if drive and drive not in seen:
                seen.add(drive)
                search_roots.append(drive + os.sep)
        scope_source = "drive-roots"
    logger.info("[修复路径] 扫描范围（%s）：%s", scope_source, search_roots)

    # 整盘 os.walk 很重（几万文件要几十秒到几分钟），原来直接在事件循环里跑，
    # 期间所有请求都卡住（日志里能看到「事件循环卡顿 3.0s」）。
    # 放到线程池里跑，接口等结果但不占事件循环。
    _repair_progress(
        project_id,
        phase="scan",
        scanned=0,
        missing=len(missing),
        fixable=None,
        applied=0,
        total=0,
        started_at=time.time(),
        error="",
        roots=search_roots,
        scope_source=scope_source,
        current_dir="",
    )
    disk_index, scanned = await run_in_threadpool(
        _scan_disk_by_name_size,
        search_roots,
        lambda count, dirpath: _repair_progress(
            project_id, phase="scan", scanned=count, current_dir=str(dirpath or "")
        ),
    )

    # 磁盘侧按大小分组：改名的文件库里没记录，只能从这里认（J02 复测结论）
    disk_size_index: Dict[int, List[str]] = {}
    for (_name, _size), _paths in disk_index.items():
        if not _size:
            continue
        bucket = disk_size_index.setdefault(int(_size), [])
        bucket.extend(_paths)
    plan, ambiguous_items, not_found, by_layer = _plan_repair(
        missing, disk_index, None, sha_index, size_index, disk_size_index
    )
    ambiguous = len(ambiguous_items)

    if dry_run:
        _repair_progress(
            project_id,
            phase="planned",
            scanned=scanned,
            missing=len(missing),
            fixable=len(plan),
            ambiguous=ambiguous,
            not_found=not_found,
            applied=0,
            total=len(plan),
            by_layer=by_layer,
            content_matched=by_layer.get("content", 0),
            size_mismatch=by_layer.get("size_mismatch", 0),
            gone=by_layer.get("gone", 0),
        )
        # 计划存起来：用户点「确认修正」时直接用它，不再重扫一遍磁盘
        token = _repair_plan_put(project_id, plan, {
            "missing": len(missing),
            "scanned": scanned,
            "ambiguous": ambiguous,
            "not_found": not_found,
        })
        return {
            "success": True,
            "dry_run": True,
            "missing": len(missing),
            "scanned": scanned,
            "fixable": len(plan),
            "ambiguous": ambiguous,
            "ambiguous_items": ambiguous_items[:200],
            "not_found": not_found,
            "by_layer": by_layer,
            "content_matched": by_layer.get("content", 0),
            "size_mismatch": by_layer.get("size_mismatch", 0),
            "gone": by_layer.get("gone", 0),
            "samples": plan[:20],
            "plan_token": token,
        }

    # 应用阶段：带上 dry-run 给的 plan_token 就直接用缓存计划（省掉第二次全盘扫描）
    plan_token = str(payload.get("plan_token") or "")
    cached = _repair_plan_get(plan_token, project_id)
    if cached:
        plan = cached["plan"]
        scanned = int(cached["meta"].get("scanned") or scanned)
        ambiguous = int(cached["meta"].get("ambiguous") or 0)
        not_found = int(cached["meta"].get("not_found") or 0)

    # 人工确认的条目：用户在同名候选里挑了哪一个，就按他挑的改。
    # new_path 必须真存在、且必须在 missing 集合里（防前端传错/传刁）。
    decisions = payload.get("decisions") or []
    if decisions:
        known = {str(item[1]): item for item in missing}
        rejected_decisions: List[Dict[str, Any]] = []
        for pick in decisions:
            old_path = str((pick or {}).get("old_path") or "")
            new_path = str((pick or {}).get("new_path") or "")
            record = known.get(old_path)
            if not record or not new_path:
                continue
            if not new_path.startswith(("\\\\", "/")) and not (
                len(new_path) > 2 and new_path[1] == ":"
            ):
                rejected_decisions.append({"old": old_path, "new": new_path,
                                           "reason": "不是绝对路径"})
                continue
            if not os.path.isfile(new_path):
                rejected_decisions.append({"old": old_path, "new": new_path,
                                           "reason": "候选文件不存在"})
                continue
            # K03：候选必须与记录同大小，否则可能指向「另一个文件」
            try:
                expected_size = int(record[3] or 0)
                if expected_size > 0 and os.path.getsize(new_path) != expected_size:
                    rejected_decisions.append({
                        "old": old_path, "new": new_path,
                        "reason": "大小不一致（%d ≠ %d）" % (os.path.getsize(new_path), expected_size),
                    })
                    continue
            except OSError:
                rejected_decisions.append({"old": old_path, "new": new_path,
                                           "reason": "读取大小失败"})
                continue
            plan.append({
                "file_uuid": record[0],
                "old": old_path,
                "new": new_path,
                "layer": "manual",
            })

    # files 上有 UNIQUE(project_id, canonical_path)：目标被别人占着时直接 UPDATE 会抛
    # IntegrityError，整批回滚（用户看到 14 条一条没落库 + 500）。逐条处理：
    #   目标被占 → 标签并过去、删掉悬空记录（merged）；否则 UPDATE（updated）；
    #   每条套一个 SAVEPOINT，单条冲突不影响其余。
    updated = 0
    merged = 0
    conflicts = 0
    failed_items = []
    skipped_conflict: List[Dict[str, Any]] = []
    _repair_progress(
        project_id,
        phase="apply",
        applied=0,
        total=len(plan),
        fixable=len(plan),
        scanned=scanned,
        missing=len(missing),
    )
    with db_manager.get_cursor() as cursor:
        for item in plan:
            new_path = item["new"]
            new_canonical = canonicalize_path(new_path)
            sp_name = "repair_" + uuid.uuid4().hex[:12]
            cursor.execute("SAVEPOINT " + sp_name)
            try:
                cursor.execute(
                    "SELECT id FROM files WHERE project_id=? AND canonical_path=? AND file_uuid<>? LIMIT 1",
                    (project_id, new_canonical, item["file_uuid"]),
                )
                occupied = cursor.fetchone()
                if occupied:
                    target_id = occupied[0]
                    # 目标被占：只有「同一份文件」（sha256 相同）才安全合并（标签并过去、删悬空记录）。
                    # 内容不同却占了同一个 canonical，说明是另一条记录，直接并过去会把两份素材的记录
                    # 合成一条 —— 这里改成跳过并给原因，让用户看得见（审计 F11：修好 0 个却不说为什么）。
                    cursor.execute(
                        "SELECT sha256 FROM files WHERE project_id=? AND canonical_path=? AND file_uuid<>? LIMIT 1",
                        (project_id, new_canonical, item["file_uuid"]),
                    )
                    occupied_sha_row = cursor.fetchone()
                    occupied_sha = str(occupied_sha_row[0] or "").lower() if occupied_sha_row else ""
                    cursor.execute(
                        "SELECT sha256 FROM files WHERE file_uuid=? AND project_id=?",
                        (item["file_uuid"], project_id),
                    )
                    own_sha_row = cursor.fetchone()
                    own_sha = str(own_sha_row[0] or "").lower() if own_sha_row else ""
                    if occupied_sha and own_sha and occupied_sha != own_sha:
                        skipped_conflict.append({
                            "old": item.get("old"),
                            "new": new_path,
                            "reason": "目标路径已被另一条内容不同的记录占用",
                        })
                        cursor.execute("RELEASE " + sp_name)
                        _repair_progress(
                            project_id, phase="apply", applied=updated + merged,
                            failed=conflicts + len(skipped_conflict), total=len(plan),
                        )
                        continue
                    cursor.execute(
                        "SELECT id FROM files WHERE file_uuid=? AND project_id=?",
                        (item["file_uuid"], project_id),
                    )
                    dangling = cursor.fetchone()
                    if dangling:
                        # file_tags 主键是 (project_id, file_uuid, tag_id)，用 file_id 会直接抛
                        cursor.execute(
                            "INSERT OR IGNORE INTO file_tags(project_id, file_uuid, tag_id) "
                            "SELECT project_id, ?, tag_id FROM file_tags "
                            "WHERE project_id=? AND file_uuid=?",
                            (item["file_uuid"], project_id, item["file_uuid"]),
                        )
                        cursor.execute(
                            "DELETE FROM file_tags WHERE project_id=? AND file_uuid=?",
                            (project_id, item["file_uuid"]),
                        )
                        cursor.execute(
                            "DELETE FROM file_artifacts WHERE project_id=? AND file_uuid=?",
                            (project_id, item["file_uuid"]),
                        )
                        cursor.execute("DELETE FROM files WHERE id=?", (dangling[0],))
                    merged += 1
                else:
                    cursor.execute(
                        "UPDATE files SET path=?, canonical_path=?, updated_at=? WHERE file_uuid=?",
                        (new_path, new_canonical, datetime.now().isoformat(), item["file_uuid"]),
                    )
                    updated += cursor.rowcount
                    # 路径修好了，但「大小+修改时间」指纹可能因为跨盘复制变了 ——
                    # 内容没变（sha256 一致）就不该让向量失效，直接把新指纹采纳过去。
                    # 这就是用户看到的「修完路径 1,187 条又要重编码」的来源。
                    try:
                        from core.db_common import make_source_fingerprint as _mk_fp
                        new_fp = _mk_fp(new_path)
                        row_fp = cursor.execute(
                            "SELECT source_fingerprint, sha256 FROM files WHERE file_uuid=?",
                            (item["file_uuid"],),
                        ).fetchone()
                        if row_fp and str(row_fp[0] or "") != new_fp and str(row_fp[1] or "").strip():
                            cursor.execute(
                                "UPDATE files SET source_fingerprint=? WHERE file_uuid=?",
                                (new_fp, item["file_uuid"]),
                            )
                            cursor.execute(
                                "UPDATE file_artifacts SET source_fingerprint=? "
                                "WHERE project_id=? AND file_uuid=?",
                                (new_fp, project_id, item["file_uuid"]),
                            )
                    except Exception as _fp_exc:
                        logger.debug("[修复路径] 采纳新指纹失败 %s: %s", new_path, _fp_exc)
                cursor.execute("RELEASE " + sp_name)
            except Exception as exc:
                cursor.execute("ROLLBACK TO " + sp_name)
                cursor.execute("RELEASE " + sp_name)
                conflicts += 1
                if len(failed_items) < 20:
                    failed_items.append({"old": item.get("old"), "new": new_path, "error": str(exc)})
            _repair_progress(
                project_id,
                phase="apply",
                applied=updated + merged,
                failed=conflicts,
                total=len(plan),
            )
    _repair_progress(
        project_id,
        phase="done",
        applied=updated + merged,
        updated=updated,
        merged=merged,
        failed=conflicts,
        total=len(plan),
        scanned=scanned,
    )
    if plan_token:
        _REPAIR_PLANS.pop(plan_token, None)
    return {
        "success": True,
        "dry_run": False,
        "missing": len(missing),
        "fixable": len(plan),
        "updated": updated,
        "merged": merged,
        "conflicts": conflicts,
        "skipped": skipped_conflict[:50],
        "rejected_decisions": rejected_decisions[:50] if decisions else [],
        "skipped_count": len(skipped_conflict),
        "failed": failed_items,
        "ambiguous": ambiguous,
        "not_found": not_found,
    }


@router.get("/api/v1/db/duplicates/backups")
async def list_duplicate_backups(limit: int = Query(default=20, le=100)):
    """列出可撤回的备份清单（新的在前）。"""
    import json as _json

    root = _duplicate_backup_root() / "manifests"
    if not root.is_dir():
        return {"success": True, "manifests": []}
    manifests = []
    for item in sorted(root.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:limit]:
        try:
            data = _json.loads(item.read_text(encoding="utf-8"))
            manifests.append({
                "path": str(item),
                "created_at": data.get("created_at", ""),
                "action": data.get("action", ""),
                "target_dir": data.get("target_dir", ""),
                "count": len(data.get("entries") or []),
            })
        except Exception as exc:
            logger.debug("读取备份清单失败 %s: %s", item, exc)
    return {"success": True, "manifests": manifests}


@router.post("/api/v1/db/duplicates/restore")
async def restore_duplicate_backup(payload: Dict[str, Any], project_id: str = Depends(_d.project_dep)):
    """按备份清单把副本还原回**原来的目录**（仅还原缺失的文件，不覆盖已有文件）。"""
    import json as _json
    import shutil
    from pathlib import Path

    manifest = str(payload.get("manifest") or "").strip()
    if not manifest:
        latest = sorted((_duplicate_backup_root() / "manifests").glob("*.json"),
                        key=lambda p: p.stat().st_mtime, reverse=True) if (_duplicate_backup_root() / "manifests").is_dir() else []
        if not latest:
            raise HTTPException(status_code=404, detail="没有可撤回的备份")
        manifest = str(latest[0])

    path = Path(manifest)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="备份清单不存在")

    try:
        data = _json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"备份清单损坏: {exc}")

    restored = 0
    skipped = 0
    failed = 0
    errors: List[str] = []
    for entry in data.get("entries") or []:
        original = Path(str(entry.get("original") or ""))
        backup = Path(str(entry.get("backup") or ""))
        try:
            if not backup.exists():
                skipped += 1
                continue
            if original.exists():
                skipped += 1
                continue
            original.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(str(backup), str(original))
            restored += 1
        except Exception as exc:
            failed += 1
            errors.append(f"{original}: {exc}")
            logger.warning("还原失败 %s: %s", original, exc)

    return {
        "success": True,
        "manifest": str(path),
        "restored": restored,
        "skipped": skipped,
        "failed": failed,
        "errors": errors[:10],
        "note": "文件已还原；库记录需要重新导入对应目录才会回来",
    }


@router.get("/api/v1/db/folder/stats")
async def folder_stats(path: str = Query(...), project_id: str = Depends(_d.project_dep)):
    """目录统计：文件数 / 有描述数 / 有标签数 / 总大小。"""
    db_manager = get_db_manager()
    stats = db_manager.folder_stats(project_id, path)
    stats["path"] = path
    return {"success": True, **stats}


@router.post("/api/v1/db/folder/delete")
async def delete_folder_records(payload: Dict[str, Any], project_id: str = Depends(_d.project_dep)):
    """删除目录下的文件记录。

    默认只删库内记录（描述、标签、索引一起删），保留磁盘源文件；
    delete_source=true 时同时删除磁盘文件（不可恢复，前端需二次确认）。
    """
    import shutil

    folder = str(payload.get("path") or "").strip()
    delete_source = bool(payload.get("delete_source"))
    if not folder:
        raise HTTPException(status_code=422, detail="path 不能为空")

    db_manager = get_db_manager()
    stats = db_manager.folder_stats(project_id, folder)
    removed = 0
    deleted_files = 0
    failed: List[str] = []

    if delete_source:
        target = _assert_safe_delete_target(folder, stats)
        try:
            _move_to_recycle_bin(target)
            deleted_files = stats.get("files", 0)
        except Exception as exc:
            logger.error("删除目录源文件失败 %s: %s", folder, exc)
            raise HTTPException(status_code=500, detail=f"删除源文件失败: {exc}")

    records = db_manager.delete_files_in_folder(project_id, folder)
    removed = len(records)
    # 顺带清掉「我的文件夹」里指向这个目录的映射，否则左侧还会挂着一个空目录
    mappings_removed = db_manager.remove_mappings_under(project_id, folder)
    try:
        asyncio.create_task(_clear_searcher_cache(project_id))
    except Exception as exc:
        logger.debug("清理搜索缓存失败: %s", exc)

    return {
        "success": True,
        "removed": removed,
        "deleted_source": delete_source,
        "deleted_files": deleted_files,
        "failed": failed,
        "mappings_removed": mappings_removed,
        "stats": stats,
    }


@router.delete("/api/v1/db/file/{path:path}")
async def delete_db_file(path: str):
    """
    从数据库删除文件记录

    - **path**: URL 编码的文件路径
    """
    file_path = path

    db_manager = get_db_manager()
    current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
    if current_project_id in _projects_deleting():
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    async with _soft_index_lock(current_project_id):
        record = db_manager.get_file(file_path, current_project_id)
        if not record:
            raise HTTPException(status_code=404, detail="文件不存在")
        # 记住这个路径：以后「重读目录」不要再把它当新文件补录回来
        try:
            db_manager.add_excluded_paths(current_project_id, [file_path], reason="removed")
        except Exception as exc:
            logger.debug("[Delete] 记录排除路径失败: %s", exc)
        try:
            await _run_model_work(
                _get_active_audio_indexer(current_project_id).remove_audio,
                file_path,
                record.file_uuid,
            )
            await _run_model_work(
                _get_active_text_indexer(current_project_id).remove,
                file_id=record.file_uuid,
            )
        except Exception as exc:
            db_manager.set_artifact_state(
                current_project_id,
                record.file_uuid,
                "audio_vector",
                "stale",
                error_code="delete_sync_failed",
                error_message=str(exc),
            )
            db_manager.set_artifact_state(
                current_project_id,
                record.file_uuid,
                "text_vector",
                "stale",
                error_code="delete_sync_failed",
                error_message=str(exc),
            )
            raise SoundBotAPIError(
                "delete_sync_failed",
                "向量删除未完成，文件记录已保留，可重试",
                status_code=503,
                retryable=True,
            ) from exc

        success = db_manager.delete_file(file_path, current_project_id)
        if not success:
            for kind in ("audio_vector", "text_vector"):
                db_manager.set_artifact_state(
                    current_project_id,
                    record.file_uuid,
                    kind,
                    "stale",
                    error_code="delete_metadata_failed",
                    error_message="SQLite delete returned false after vector removal",
                )
            raise SoundBotAPIError(
                "delete_metadata_failed",
                "元数据删除失败；已删除的向量会由修复任务恢复",
                status_code=503,
                retryable=True,
            )

        for kind in ("audio_vector", "text_vector"):
            db_manager.upsert_index_manifest(
                current_project_id, kind, revision_increment=1
            )
        try:
            asyncio.create_task(_clear_searcher_cache(current_project_id))
        except Exception as exc:
            logger.debug(f"清理搜索缓存失败: {exc}")
    return {"success": True, "message": "文件已删除"}


@router.get("/api/v1/db/folder-stats")
async def get_folder_stats(project_id: str = Depends(_d.project_dep)):
    """返回库内所有目录及其直接文件数，供左侧文件夹树构建。

    前端只拿到分页加载的文件，用它们反推目录树会得到不完整、不稳定的结果
    （实测只显示出 7/8/9 三个子目录）。这里直接返回全库聚合。
    """
    try:
        db_manager = get_db_manager()
        folders = db_manager.get_folder_counts(project_id)
        return {
            "success": True,
            "folders": [{"path": path, "count": count} for path, count in folders],
        }
    except Exception as exc:
        logger.error("获取文件夹统计失败: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))


@router.get("/api/v1/db/excluded")
async def list_excluded(project_id: str = Depends(_d.project_dep)):
    """列出「已从库里移除、重读目录不会再补录」的文件。"""
    db_manager = get_db_manager()
    paths = db_manager.list_excluded_paths(project_id)
    return {"success": True, "count": len(paths), "paths": paths}


@router.post("/api/v1/db/excluded")
async def add_excluded(payload: Dict[str, Any] = Body(default={}), project_id: str = Depends(_d.project_dep)):
    """把一批路径加进排除列表（重读目录不会再补录）。

    用途（审计 D11）：投递到剪辑工程的片段不该被库根的目录扫描重新收进来 ——
    那些文件是工程素材，不是库素材。前端投递成功后按需调用。
    """
    paths = [str(p) for p in (payload.get("paths") or []) if p]
    reason = str(payload.get("reason") or "delivered")
    if not paths:
        return {"success": True, "added": 0}
    db_manager = get_db_manager()
    added = db_manager.add_excluded_paths(project_id, paths, reason=reason)
    return {"success": True, "added": added, "paths": paths[:20]}


@router.post("/api/v1/db/excluded/remove")
async def remove_excluded(payload: Dict[str, Any] = Body(default={}), project_id: str = Depends(_d.project_dep)):
    """按路径撤销排除，让这些文件下次重读目录时能被重新收进来。

    以前只有「整表清空」一条路：用户误删了一条想恢复，得把整个排除表清掉，
    连带把真正想排除的也放回来了。
    """
    paths = [str(p) for p in (payload.get("paths") or []) if p]
    if not paths:
        return {"success": True, "removed": 0}
    db_manager = get_db_manager()
    removed = db_manager.remove_excluded_paths(project_id, paths)
    return {"success": True, "removed": removed, "paths": paths[:20]}


@router.delete("/api/v1/db/excluded")
async def clear_excluded(project_id: str = Depends(_d.project_dep)):
    """清空排除列表：之后重读目录又会把这些文件补录回来。"""
    db_manager = get_db_manager()
    removed = db_manager.clear_excluded_paths(project_id)
    return {"success": True, "cleared": removed}


@router.get("/api/v1/db/broken-files")
async def list_broken_files():
    """列出所有损坏/无法索引的文件（仅从软件库移除，保留磁盘原文件）。"""
    db_manager = get_db_manager()
    current_project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
    broken = db_manager.get_broken_files(current_project_id)
    return {
        "success": True,
        "count": len(broken),
        "files": broken,
        "note": "清理仅从软件库移除记录，保留磁盘上的原始文件",
    }


@router.delete("/api/v1/db/broken/{path:path}")
async def delete_broken_file(path: str, delete_source: bool = Query(default=False)):
    """清理单个损坏文件。

    - 默认只从软件库移除记录（保留磁盘原文件）
    - delete_source=true 时连磁盘上的文件一起删（给 0 字节/彻底损坏的文件用）
    """
    if not delete_source:
        return await delete_db_file(path)

    # 边界：这个 path 来自 URL 路径参数，谁都能构造。
    # 只许删素材库里的文件 —— 否则一个请求就能把用户任意目录下的东西送进回收站。
    from core.path_guard import PathOutsideLibrary
    from core.path_guard import is_inside as _path_is_inside

    _guard_project = getattr(config, "CURRENT_PROJECT_ID", "default")
    try:
        _guard_roots = get_db_manager().list_library_roots(_guard_project)
    except Exception:
        _guard_roots = []
    if not _path_is_inside(path, _guard_roots):
        raise HTTPException(
            status_code=403,
            detail="这个路径不在素材库范围内，已拒绝删除：" + str(path),
        )

    # 删源文件前先重探一次：能读出来的文件一律不删（F1 的兜底，
    # 面板可能是旧状态，别让误判把有效音频送进回收站）
    from core import broken_files as _broken_files

    _project = getattr(config, "CURRENT_PROJECT_ID", "default")
    _probe = await asyncio.to_thread(_broken_files.heal, get_db_manager(), _project, path)
    if _probe.get("ok"):
        raise HTTPException(
            status_code=409,
            detail=("这个文件其实能读出来（%.1f 秒），已重新排队索引，没有删除" % float(_probe.get("duration") or 0.0)),
        )

    source = Path(path)
    removed_source = False
    if source.is_file():
        # 优先丢回收站（用户还能找回），失败再直接删
        try:
            if os.name == "nt":
                import ctypes

                class _SHFILEOPSTRUCTW(ctypes.Structure):
                    _fields_ = [
                        ("hwnd", ctypes.c_void_p),
                        ("wFunc", ctypes.c_uint),
                        ("pFrom", ctypes.c_wchar_p),
                        ("pTo", ctypes.c_wchar_p),
                        ("fFlags", ctypes.c_ushort),
                        ("fAnyOperationsAborted", ctypes.c_bool),
                        ("hNameMappings", ctypes.c_void_p),
                        ("lpszProgressTitle", ctypes.c_wchar_p),
                    ]

                op = _SHFILEOPSTRUCTW(
                    None, 3, str(source) + "\0\0", None, 0x0040 | 0x0010, False, None, None
                )
                if ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op)) == 0:
                    removed_source = True
            else:
                source.unlink()
                removed_source = True
        except Exception as exc:
            logger.warning("[Broken] 回收站失败，直接删除: %s", exc)
            try:
                source.unlink()
                removed_source = True
            except Exception as exc2:
                logger.error("[Broken] 删除源文件失败: %s", exc2)
    result = await delete_db_file(path)
    result["source_deleted"] = removed_source
    return result


@router.post("/api/v1/db/broken/recheck")
async def recheck_broken_file(path: str = Query(..., description="文件完整路径")):
    """重新探测一个「损坏文件」：读得出来就退回 pending 等索引，什么都不删。"""
    from core import broken_files as _broken_files

    project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
    result = await asyncio.to_thread(
        _broken_files.heal, get_db_manager(), project_id, path
    )
    return {"success": bool(result.get("ok")), **result}


_BROKEN_CLEANUP_RESULT: Dict[str, Dict[str, Any]] = {}


@router.post("/api/v1/db/library/paths-changed")
async def library_paths_changed(payload: Dict[str, Any] = Body(default={}), project_id: str = Depends(_d.project_dep)):
    """文件系统监视器批量上报：这些路径有新变化，按最省钱的方式更新数据库。

    审计 L03：用户在资源管理器里删/改名/移动文件后，列表不会自己变。
    这里只做三件确定安全的事，不做全盘扫描：
      1 消失的路径 → 对应记录的工件标 failed/audio_not_found（界面立刻显示「文件缺失」）
      2 新出现 + 同批次里有「消失且大小相同」的旧路径 → 判定为改名/移动，直接改记录路径
      3 其它新出现的文件 → 只在响应里报告，交给用户决定要不要导入（不自动入库，避免惊到人）
    """
    import os as _os

    raw = payload.get("paths") if isinstance(payload, dict) else None
    paths = [str(p) for p in (raw or []) if p][:5000]
    if not paths:
        return {"success": True, "checked": 0, "missing": 0, "renamed": 0, "added": 0}

    db_manager = get_db_manager()
    with db_manager.get_cursor() as cursor:
        rows = cursor.execute(
            "SELECT file_uuid, path, filename, file_size FROM files WHERE project_id=?",
            (project_id,),
        ).fetchall()
    by_canonical: Dict[str, Dict[str, Any]] = {}
    for row in rows:
        by_canonical[os.path.normcase(str(row["path"]))] = {
            "file_uuid": str(row["file_uuid"]),
            "path": str(row["path"]),
            "size": int(row["file_size"] or 0),
        }

    gone: List[Dict[str, Any]] = []
    appeared: List[str] = []
    for raw_path in paths:
        try:
            if _os.path.isfile(raw_path):
                if os.path.normcase(raw_path) not in by_canonical:
                    appeared.append(raw_path)
            else:
                hit = by_canonical.get(os.path.normcase(raw_path))
                if hit:
                    gone.append(hit)
        except OSError:
            continue

    renamed = 0
    added: List[str] = []
    if appeared:
        appeared_sizes: Dict[int, List[str]] = {}
        for item in appeared:
            try:
                appeared_sizes.setdefault(_os.path.getsize(item), []).append(item)
            except OSError:
                continue
        # 改名/移动：消失的旧记录 + 新出现的同大小文件 → 直接改路径（不猜内容）
        free_old = list(gone)
        for size, new_paths in appeared_sizes.items():
            olds = [g for g in free_old if g["size"] == size]
            for old, new_path in zip(olds, new_paths):
                try:
                    with db_manager.get_cursor() as cursor:
                        cursor.execute(
                            "UPDATE files SET path=?, canonical_path=?, updated_at=? "
                            "WHERE project_id=? AND file_uuid=?",
                            (new_path, os.path.normcase(new_path), datetime.now().isoformat(),
                             project_id, old["file_uuid"]),
                        )
                        cursor.execute(
                            "UPDATE file_artifacts SET state='pending', error_code=NULL, "
                            "error_message=NULL, updated_at=? "
                            "WHERE project_id=? AND file_uuid=? AND kind IN ('waveform','audio_vector')",
                            (datetime.now().isoformat(), project_id, old["file_uuid"]),
                        )
                    renamed += 1
                    free_old = [g for g in free_old if g["file_uuid"] != old["file_uuid"]]
                    appeared_sizes[size] = [p for p in new_paths if p != new_path]
                except Exception as exc:
                    logger.debug("[监视] 改名重连失败 %s: %s", new_path, exc)
        for item in appeared:
            if os.path.normcase(item) not in {
                os.path.normcase(p) for paths_ in appeared_sizes.values() for p in paths_
            }:
                added.append(item)

    if gone:
        with db_manager.get_cursor() as cursor:
            for item in gone:
                cursor.execute(
                    "UPDATE file_artifacts SET state='failed', error_code='audio_not_found', "
                    "error_message='源文件不在了（可能被移动或删除）', updated_at=? "
                    "WHERE project_id=? AND file_uuid=?",
                    (datetime.now().isoformat(), project_id, item["file_uuid"]),
                )
    logger.info("[监视] 路径变化：缺失 %d / 改名重连 %d / 新文件 %d", len(gone), renamed, len(added))
    return {
        "success": True,
        "checked": len(paths),
        "missing": len(gone),
        "renamed": renamed,
        "added": len(added),
        "added_samples": added[:20],
    }


@router.get("/api/v1/db/broken/cleanup-result")
async def broken_cleanup_result(job_id: str = Query(...)):
    """清理任务的三类结果（审计 L01：别只回一个 removed）。

    removed          = 解码失败 + 文件缺失，记录已删
    missing_removed  = 其中「路径上已经没有文件」的那部分
    suppressed       = 文件能播放、只是波形放弃重试（记录保留）
    healed           = 其实能读、退回 pending 重新索引
    """
    data = _BROKEN_CLEANUP_RESULT.get(job_id)
    if not data:
        return {"success": True, "found": False}
    return {"success": True, "found": True, "job_id": job_id, **data}


@router.post("/api/v1/db/broken/disk-check")
async def broken_disk_check(payload: Dict[str, Any]):
    """给「批量清理」弹窗算一下：这些损坏记录里还有几个源文件在磁盘上（审计 H07）。"""
    import os as _os

    paths = payload.get("paths") if isinstance(payload, dict) else None
    if not isinstance(paths, list):
        paths = []
    exists = 0
    for item in paths[:20000]:
        try:
            if item and _os.path.isfile(str(item)):
                exists += 1
        except OSError:
            continue
    return {"success": True, "checked": len(paths), "exists_on_disk": exists}


@router.post("/api/v1/db/broken/cleanup")
async def cleanup_broken_files(background_tasks: BackgroundTasks, delete_source: bool = Query(default=False)):
    """批量清理损坏文件（审计 H07 拆成两个动作）。

    delete_source=False → 只删库记录，磁盘文件原样保留；
    delete_source=True  → 先把源文件送回收站，再删记录（送不进去的记录保留）。
    """
    import os as _os

    db_manager = get_db_manager()
    current_project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
    broken = db_manager.get_broken_files(current_project_id)
    if not broken:
        return {"success": True, "job_id": None, "count": 0,
                "exists_on_disk": 0, "message": "没有损坏文件"}
    entries = [
        {"path": b.get("path") or "", "file_uuid": b.get("file_uuid") or ""}
        for b in broken
    ]
    on_disk = sum(1 for e in entries if e["path"] and _os.path.isfile(e["path"]))
    if delete_source and on_disk == 0:
        return {
            "success": False,
            "count": len(entries),
            "exists_on_disk": 0,
            "message": "这 %d 条的文件都不在磁盘上了，没有可删除的源文件；用「仅清理记录」" % len(entries),
        }
    job_id = db_manager.create_job(current_project_id, "broken_cleanup", len(entries))
    background_tasks.add_task(_broken_cleanup_task, job_id, current_project_id, entries, delete_source)
    return {
        "success": True,
        "job_id": job_id,
        "count": len(entries),
        "exists_on_disk": on_disk,
        "delete_source": delete_source,
        "message": ("已提交：删除 %d 个源文件并移除 %d 条记录" % (on_disk, len(entries)))
        if delete_source else ("已提交：移除 %d 条记录（磁盘文件不动）" % len(entries)),
    }


@router.get("/api/v1/db/stats")
async def get_db_stats():
    """
    获取数据库统计信息
    """
    try:
        db_manager = get_db_manager()
        current_project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
        return {
            "project_id": current_project_id,
            "total_files": db_manager.get_file_count(current_project_id),
            "total_duration": db_manager.get_total_duration(current_project_id)
        }
    except Exception as e:
        logger.error(f"获取统计失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))
