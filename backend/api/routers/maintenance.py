# -*- coding: utf-8 -*-
"""maintenance 域，从 main.py 拆出（AGENTS.md：新接口别继续堆那个文件）。
"""

import logging
from typing import Any, Dict, List, Optional

import asyncio
from pathlib import Path
from typing import Optional, List, Dict, Any

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Depends
from pydantic import BaseModel, Field
from pydantic import BaseModel, Field

import config

from api.routers import _deps as _d

logger = logging.getLogger(__name__)
router = APIRouter(tags=["maintenance"])


def get_db_manager():
    return _d.call("get_db_manager")


def SoundBotAPIError(*a, **k):
    return _d.attr("SoundBotAPIError")(*a, **k)


async def _backfill_durations_task(*a, **k):
    return await _d.call("_backfill_durations_task", *a, **k)


@router.post("/api/v1/maintenance/prune-collections")
async def prune_empty_collections(
    project_id: str = Depends(_d.project_dep),
    dry_run: bool = Query(default=False),
):
    """删除「没有被 manifest 引用、且里面 0 条向量」的集合（空壳清理）。

    重建索引时会不断产生新的 shadow 集合，旧的那代被切走后如果是空的，
    就永远不会再被用到，只会占着目录。
    """
    from core.indexer import get_chroma_client, safe_project_chroma_path

    db_manager = get_db_manager()
    if not db_manager.get_project(project_id):
        raise SoundBotAPIError("project_not_found", "工程不存在", status_code=404)

    with db_manager.get_cursor() as cursor:
        active = {
            str(row[0])
            for row in cursor.execute(
                "SELECT collection_name FROM index_manifests WHERE project_id=? AND state='ready'",
                (project_id,),
            ).fetchall()
        }

    client = get_chroma_client(str(safe_project_chroma_path(project_id, create=False)))
    removed, kept = [], []
    for item in client.list_collections():
        name = getattr(item, "name", str(item))
        if name in active:
            kept.append({"name": name, "reason": "active"})
            continue
        try:
            count = client.get_collection(name).count()
        except Exception as exc:
            kept.append({"name": name, "reason": f"read_failed: {exc}"})
            continue
        if count > 0:
            kept.append({"name": name, "reason": f"has {count} vectors"})
            continue
        removed.append(name)
        if not dry_run:
            try:
                client.delete_collection(name)
            except Exception as exc:
                logger.warning("[Prune] 删除集合 %s 失败: %s", name, exc)
    logger.info("[Prune] 删除空集合 %d 个，保留 %d 个", len(removed), len(kept))
    return {
        "success": True,
        "dry_run": dry_run,
        "removed": removed,
        "kept": kept,
    }


def _doctor_counts(db_manager, project_id: str) -> Dict[str, Any]:
    """数据体检：只算数，不改任何东西。慢的（磁盘存在性）放到线程里。"""
    out: Dict[str, Any] = {}
    with db_manager.get_cursor() as cursor:
        out["files"] = int(cursor.execute(
            "SELECT COUNT(*) FROM files WHERE project_id=?", (project_id,)).fetchone()[0])
        out["zeroDuration"] = int(cursor.execute(
            "SELECT COUNT(*) FROM files WHERE project_id=? AND (duration <= 0 OR sample_rate <= 0)",
            (project_id,)).fetchone()[0])
        out["missingHash"] = int(cursor.execute(
            "SELECT COUNT(*) FROM files WHERE project_id=? AND (sha256 IS NULL OR TRIM(sha256)='')",
            (project_id,)).fetchone()[0])
        out["duplicateNames"] = int(cursor.execute(
            "SELECT COUNT(*) FROM (SELECT filename FROM files WHERE project_id=? "
            "GROUP BY filename HAVING COUNT(*) > 1)", (project_id,)).fetchone()[0])
        out["duplicateNameFiles"] = int(cursor.execute(
            "SELECT COALESCE(SUM(c),0) FROM (SELECT COUNT(*) AS c FROM files WHERE project_id=? "
            "GROUP BY filename HAVING COUNT(*) > 1)", (project_id,)).fetchone()[0])
        out["tags"] = int(cursor.execute(
            "SELECT COUNT(*) FROM tags WHERE project_id=?", (project_id,)).fetchone()[0])
    try:
        counts = db_manager.get_artifact_counts(project_id)
        out["waveformPending"] = int((counts.get("waveform") or {}).get("pending", 0))
        out["waveformFailed"] = int((counts.get("waveform") or {}).get("failed", 0))
    except Exception:
        out["waveformPending"] = 0
        out["waveformFailed"] = 0
    # 损坏文件（artifact state=failed）+ 失败原因分布：
    # 前端拿这个解释「为什么这条没有波形」，比只给个数字有用
    try:
        with db_manager.get_cursor() as cursor:
            rows = cursor.execute(
                "SELECT kind, COALESCE(error_code,'') AS code, COUNT(*) AS c "
                "FROM file_artifacts a JOIN files f ON f.file_uuid=a.file_uuid "
                "WHERE a.project_id=? AND a.state='failed' "
                "GROUP BY kind, code ORDER BY c DESC LIMIT 6",
                (project_id,),
            ).fetchall()
        out["brokenReasons"] = [
            {"kind": str(r["kind"]), "code": str(r["code"]), "count": int(r["c"])} for r in rows
        ]
        with db_manager.get_cursor() as cursor:
            out["brokenFiles"] = int(cursor.execute(
                "SELECT COUNT(DISTINCT a.file_uuid) FROM file_artifacts a "
                "JOIN files f ON f.file_uuid=a.file_uuid "
                "WHERE a.project_id=? AND a.state='failed'", (project_id,)).fetchone()[0])
    except Exception as exc:
        logger.warning("[体检] 损坏文件统计失败: %s", exc)
        out["brokenFiles"] = 0
        out["brokenReasons"] = []
    return out


def _fts_orphans(db_manager, project_id: str) -> int:
    """全文索引里有、files 表里已经没有的孤儿行数（审计 F02：差 2 条幽灵）。"""
    try:
        with db_manager.get_cursor() as cursor:
            row = cursor.execute(
                "SELECT COUNT(*) FROM files_fts f WHERE f.project_id=? "
                "AND NOT EXISTS (SELECT 1 FROM files x WHERE x.file_uuid=f.file_uuid)",
                (project_id,),
            ).fetchone()
        return int(row[0] or 0)
    except Exception:
        return 0


def _split_zero_duration(db_manager, project_id: str) -> Dict[str, int]:
    """把「时长为 0」拆成两类：文件还在（可重算）/ 文件已丢失（重算没意义）。

    审计 F10：238 条全是死链，点「重算时长」任务 0.13 秒就 completed，
    界面却还显示 238 —— 用户以为按钮坏了。
    """
    import os as _os

    exists = 0
    missing = 0
    with db_manager.get_cursor() as cursor:
        rows = cursor.execute(
            "SELECT path FROM files WHERE project_id=? AND (duration <= 0 OR sample_rate <= 0)",
            (project_id,),
        ).fetchall()
    for row in rows:
        p = str((row[0] if not isinstance(row, dict) else row.get("path")) or "")
        if not p:
            missing += 1
            continue
        try:
            if _os.path.isfile(p):
                exists += 1
            else:
                missing += 1
        except OSError:
            missing += 1
    return {"recomputable": exists, "missing": missing}


def _count_missing_files(db_manager, project_id: str) -> int:
    """磁盘上已经不存在的记录数（65k 条 stat 要几秒，必须放线程池）。"""
    import os as _os
    missing = 0
    with db_manager.get_cursor() as cursor:
        rows = cursor.execute("SELECT path FROM files WHERE project_id=?", (project_id,)).fetchall()
    for row in rows:
        p = str((row[0] if not isinstance(row, dict) else row.get("path")) or "")
        if not p:
            continue
        try:
            if not _os.path.exists(p):
                missing += 1
        except OSError:
            missing += 1
    return missing


@router.get("/system_stats")
async def system_stats_compat():
    """兼容路由：本机有外部工具每 1.5 秒轮询 /system_stats，一直 404 把日志刷满。
    这里回一份轻量快照（CPU / 内存 / 磁盘 / 运行时长），日志干净了好排查真问题。"""
    import shutil
    import time as _time

    started = getattr(system_stats_compat, "_started", None)
    if started is None:
        started = _time.time()
        system_stats_compat._started = started

    out: Dict[str, Any] = {
        "success": True,
        "uptime_seconds": int(_time.time() - started),
        "platform": "EchoMind",
    }
    try:
        import psutil

        out["cpu_percent"] = psutil.cpu_percent(interval=None)
        vm = psutil.virtual_memory()
        out["memory"] = {
            "total_gb": round(vm.total / 1073741824, 1),
            "available_gb": round(vm.available / 1073741824, 1),
            "percent": vm.percent,
        }
        process = psutil.Process()
        out["process"] = {
            "rss_gb": round(process.memory_info().rss / 1073741824, 2),
            "threads": process.num_threads(),
        }
    except Exception as exc:
        out["psutil_error"] = str(exc)[:120]
    try:
        target = str(config.get_user_data_dir())
        usage = shutil.disk_usage(target)
        out["disk"] = {
            "path": target,
            "total_gb": round(usage.total / 1073741824, 1),
            "free_gb": round(usage.free / 1073741824, 1),
        }
    except Exception:
        pass
    return out


@router.get("/api/v1/maintenance/doctor")
async def data_doctor(project_id: str = Depends(_d.project_dep), deep: bool = Query(default=True)):
    """数据体检：各类「脏数据」计数。deep=false 时跳过磁盘存在性扫描（快）。"""
    from starlette.concurrency import run_in_threadpool

    db_manager = get_db_manager()
    try:
        counts = await run_in_threadpool(_doctor_counts, db_manager, project_id)
        if deep:
            counts["missingFiles"] = await run_in_threadpool(_count_missing_files, db_manager, project_id)
        else:
            counts["missingFiles"] = -1
        zero_split = await run_in_threadpool(_split_zero_duration, db_manager, project_id)
        counts["zeroDurationRecomputable"] = zero_split["recomputable"]
        counts["zeroDurationMissing"] = zero_split["missing"]
        counts["ftsOrphans"] = await run_in_threadpool(_fts_orphans, db_manager, project_id)
        try:
            raw = db_manager.artifact_state_counts(project_id)
            counts["staleVectors"] = int((raw.get("audio_vector") or {}).get("stale", 0))
            counts["staleWaveforms"] = int((raw.get("waveform") or {}).get("stale", 0))
            counts["pendingVectors"] = int((raw.get("audio_vector") or {}).get("pending", 0))
            with db_manager.get_cursor() as cursor:
                counts["orphanArtifacts"] = int(cursor.execute(
                    "SELECT COUNT(*) FROM file_artifacts a WHERE a.project_id=? "
                    "AND NOT EXISTS (SELECT 1 FROM files f WHERE f.file_uuid=a.file_uuid)",
                    (project_id,),
                ).fetchone()[0])
                counts["duplicateContentGroups"] = int(cursor.execute(
                    "SELECT COUNT(*) FROM (SELECT sha256, COUNT(*) c FROM files "
                    "WHERE project_id=? AND sha256 IS NOT NULL AND TRIM(sha256)<>'' "
                    "GROUP BY sha256 HAVING c>1)",
                    (project_id,),
                ).fetchone()[0])
        except Exception as exc:
            logger.warning("[体检] 工件状态统计失败: %s", exc)
        counts["success"] = True
        return counts
    except Exception as exc:
        logger.error("[体检] 失败: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))


@router.get("/api/v1/maintenance/duplicate-content")
async def list_duplicate_content(project_id: str = Depends(_d.project_dep), limit: int = Query(default=200, le=2000)):
    """按 sha256 列出「同一份内容多条记录」的分组（审计 G03）。"""
    db_manager = get_db_manager()
    groups = await asyncio.to_thread(db_manager.find_duplicate_content_groups, project_id, limit)
    summary = [
        {
            "sha256": g["sha256"],
            "count": g["count"],
            "exists": sum(1 for i in g["items"] if i["exists"]),
            "sample": [i["path"] for i in g["items"][:4]],
        }
        for g in groups
    ]
    return {"success": True, "groups": summary, "total": len(summary)}


# 合并任务的内存态：一次只允许跑一个（审计 H04：279 组同步跑完，前端只能干等）
_MERGE_TASKS: Dict[str, Dict[str, Any]] = {}


async def _run_merge_duplicate_job(project_id: str, job_id: str) -> None:
    db_manager = get_db_manager()
    state = _MERGE_TASKS.get(job_id)
    if state is None:
        return
    merged_groups = 0
    rows_removed = 0
    skipped: List[Dict[str, Any]] = []
    try:
        groups = state["groups"]
        total = len(groups)
        db_manager.update_job(job_id, state="running", total=total, processed=0, stage="merge")
        for index, group in enumerate(groups, start=1):
            try:
                job = db_manager.get_job(job_id) or {}
                if int(job.get("cancel_requested") or 0):
                    state["cancelled"] = True
                    db_manager.update_job(job_id, state="cancelled", stage="cancelled")
                    break
                result = await asyncio.to_thread(
                    db_manager.merge_duplicate_content, project_id, group["sha256"]
                )
                if result.get("merged"):
                    merged_groups += 1
                    rows_removed += int(result.get("merged") or 0)
                    if len(state["samples"]) < 10 and result.get("kept"):
                        state["samples"].append(result["kept"])
            except Exception as exc:
                if len(skipped) < 50:
                    skipped.append({"sha256": str(group.get("sha256") or "")[:12], "reason": str(exc)[:160]})
            state["processed"] = index
            db_manager.update_job(
                job_id,
                processed=index,
                stage="merge %d/%d，已删 %d 条" % (index, total, rows_removed),
            )
            if index % 5 == 0:
                await asyncio.sleep(0)
        state["done"] = True
        state["groups_merged"] = merged_groups
        state["rows_removed"] = rows_removed
        state["skipped"] = skipped
        if not state.get("cancelled"):
            db_manager.update_job(
                job_id, state="completed", processed=state["processed"],
                stage="done %d 组 / 删 %d 条" % (merged_groups, rows_removed),
            )
        logger.info("[G03] 合并重复内容：%d 组 / 删掉 %d 行 / 跳过 %d 组",
                    merged_groups, rows_removed, len(skipped))
    except Exception as exc:
        state["error"] = str(exc)[:300]
        logger.error("[G03] 合并任务失败: %s", exc)
        try:
            db_manager.update_job(job_id, state="failed", stage="failed: " + str(exc)[:120])
        except Exception:
            pass


@router.get("/api/v1/maintenance/merge-duplicate-content/progress")
async def merge_duplicate_content_progress(job_id: str = Query(...)):
    """合并任务进度（审计 H04）：已处理 x / 总数、删了多少条、跳过明细。"""
    state = _MERGE_TASKS.get(job_id)
    if not state:
        return {"success": True, "found": False}
    return {
        "success": True,
        "found": True,
        "job_id": job_id,
        "processed": int(state.get("processed") or 0),
        "total": len(state.get("groups") or []),
        "groups_merged": int(state.get("groups_merged") or 0),
        "rows_removed": int(state.get("rows_removed") or 0),
        "skipped": (state.get("skipped") or [])[:20],
        "cancelled": bool(state.get("cancelled")),
        "done": bool(state.get("done")),
        "error": state.get("error") or "",
        "samples": (state.get("samples") or [])[:10],
    }

@router.post("/api/v1/maintenance/merge-duplicate-content")
async def merge_duplicate_content(
    project_id: str = Depends(_d.project_dep),
    dry_run: bool = Query(default=False),
    background: bool = Query(default=False),
):
    """合并同内容重复记录：保留有文件的那条，标签并集，其余行删掉。

    background=true 立即返回 job_id，后台逐组处理，前端轮询 progress 看进度（审计 H04）。
    """
    db_manager = get_db_manager()
    groups = await asyncio.to_thread(db_manager.find_duplicate_content_groups, project_id)
    if dry_run:
        return {
            "success": True,
            "dry_run": True,
            "groups": len(groups),
            "removable": sum(max(0, g["count"] - 1) for g in groups),
        }
    if background:
        running = next(
            (jid for jid, st in _MERGE_TASKS.items() if not st.get("done") and not st.get("error")),
            None,
        )
        if running:
            return {
                "success": True,
                "job_id": running,
                "already_running": True,
                "total_groups": len(_MERGE_TASKS[running].get("groups") or []),
            }
        job_id = db_manager.create_job(project_id, "merge_duplicate_content", len(groups))
        _MERGE_TASKS[job_id] = {
            "groups": groups,
            "processed": 0,
            "done": False,
            "samples": [],
            "skipped": [],
            "project_id": project_id,
        }
        asyncio.create_task(_run_merge_duplicate_job(project_id, job_id))
        return {"success": True, "job_id": job_id, "total_groups": len(groups)}
    merged_groups = 0
    rows_removed = 0
    samples = []
    for group in groups:
        result = await asyncio.to_thread(db_manager.merge_duplicate_content, project_id, group["sha256"])
        if result.get("merged"):
            merged_groups += 1
            rows_removed += int(result.get("merged") or 0)
            if len(samples) < 10 and result.get("kept"):
                samples.append(result["kept"])
    logger.info("[G03] 合并重复内容：%d 组 / 删掉 %d 行", merged_groups, rows_removed)
    return {"success": True, "groups_merged": merged_groups, "rows_removed": rows_removed, "samples": samples}


@router.post("/api/v1/maintenance/requeue-stale")
async def requeue_stale(project_id: str = Depends(_d.project_dep), include_waveform: bool = Query(default=False)):
    """把 stale 的向量工件改回 pending（顺手清孤儿工件）。

    界面上的「待索引 1187」就是这么来的：stale 只有重新编码才会消失，
    但它不在索引器的待办队列里，所以数字一直不动。
    """
    kinds = ["audio_vector", "text_vector"]
    if include_waveform:
        kinds.append("waveform")
    db_manager = get_db_manager()
    result = await asyncio.to_thread(db_manager.requeue_stale_artifacts, project_id, kinds)
    return {"success": True, **result, "kinds": kinds}


@router.post("/api/v1/maintenance/fts-cleanup")
async def fts_cleanup(project_id: str = Depends(_d.project_dep), dry_run: bool = Query(default=False)):
    """删掉全文索引里的孤儿行（files 里已经没有对应记录）。

    审计 F02：删文件只清了 files / file_artifacts / file_tags，files_fts 留着，
    于是搜「风与气流」「stupid」还能命中已经不存在的条目。
    """
    db_manager = get_db_manager()
    orphans = await asyncio.to_thread(_fts_orphans, db_manager, project_id)
    if dry_run or orphans == 0:
        return {"success": True, "dry_run": True, "orphans": orphans}
    removed = 0
    with db_manager.get_cursor() as cursor:
        removed = cursor.execute(
            "DELETE FROM files_fts WHERE project_id=? "
            "AND NOT EXISTS (SELECT 1 FROM files x WHERE x.file_uuid=files_fts.file_uuid)",
            (project_id,),
        ).rowcount
    logger.info("[FTS] 清理孤儿 %d 条", removed)
    return {"success": True, "dry_run": False, "orphans": orphans, "removed": removed}


@router.post("/api/v1/maintenance/backfill-durations")
async def backfill_durations(
    project_id: str = Depends(_d.project_dep),
    background_tasks: BackgroundTasks = None,
):
    """回填缺失的时长 / 采样率 / 声道。

    历史库里有大量行这几列是 0（导入时没探测或从旧备份恢复），界面上显示 00:00。
    这里用真正的音频探针重算一遍，按批写回。
    """
    db_manager = get_db_manager()
    with db_manager.get_cursor() as cursor:
        missing = cursor.execute(
            "SELECT COUNT(*) FROM files WHERE project_id=? AND (duration <= 0 OR sample_rate <= 0)",
            (project_id,),
        ).fetchone()[0]
    if not missing:
        return {"success": True, "missing": 0, "message": "没有需要回填的文件"}

    # 全是死链时直接说清楚，别起一个 0.1 秒「完成」的任务骗用户（审计 F10）
    split = _split_zero_duration(db_manager, project_id)
    if split["recomputable"] == 0:
        return {
            "success": False,
            "missing": int(missing),
            "recomputable": 0,
            "skipped_missing": split["missing"],
            "message": "这 %d 条的文件都不在磁盘上，重算没有意义：先去「修复路径」找回，或把它们从库里移除" % split["missing"],
        }

    job_id = db_manager.create_job(project_id, "backfill_durations", int(split["recomputable"]))
    background_tasks.add_task(_backfill_durations_task, job_id, project_id)
    return {"success": True, "job_id": job_id, "missing": int(missing)}


@router.post("/api/v1/maintenance/decode-test")
async def decode_test(path: str = Query(...)):
    """诊断：对一个文件跑完整解码链路，返回每层的结果/异常。

    PyAV 失败时用 miniaudio 兜底，但打包环境里兜底是否生效看不出来——
    这个接口把每层的异常原样返回，省得靠猜。
    """
    from core.audio_service import get_audio_service

    from pathlib import Path as _Path

    # 边界：path 来自查询参数，谁都能传。不加限制的话，这个接口就是
    # 「对机器上任意文件跑一遍完整解码链路」的入口（CPU/内存都能被拉满）。
    from core.path_guard import is_inside as _path_is_inside

    try:
        _roots = get_db_manager().list_library_roots(getattr(config, "CURRENT_PROJECT_ID", "default"))
    except Exception:
        _roots = []
    if not _path_is_inside(path, _roots):
        raise HTTPException(status_code=403, detail="只允许诊断素材库内的文件：" + str(path))

    source = _Path(path)
    if not source.is_file():
        raise HTTPException(status_code=404, detail="文件不存在")
    service = get_audio_service()
    report: Dict[str, Any] = {'path': str(source), 'steps': {}}

    def _describe(exc: BaseException) -> Dict[str, Any]:
        """把异常链摊平：AudioServiceError 只写「Unable to decode audio」，
        真正的原因在 __cause__ 里（InvalidDataError / UnicodeDecodeError 之类）。
        不摊开的话诊断结论会跑偏，甚至把「标签不是 UTF-8」误读成「文件坏了」。"""
        chain = []
        node: BaseException | None = exc
        depth = 0
        while node is not None and depth < 6:
            chain.append(type(node).__name__ + ': ' + str(node)[:160])
            node = node.__cause__ or node.__context__
            depth += 1
        return {
            'error': repr(exc)[:200],
            'chain': chain,
            'details': dict(getattr(exc, 'details', {}) or {}),
        }

    try:
        info = await asyncio.to_thread(service.probe, str(source))
        report['steps']['probe'] = {'ok': True, 'duration': info.duration, 'codec': info.codec}
    except Exception as exc:
        report['steps']['probe'] = {'ok': False, **_describe(exc)}

    try:
        decoded = await asyncio.to_thread(service.decode, str(source))
        report['steps']['decode'] = {'ok': True, 'duration': decoded.duration, 'samples': int(decoded.samples.size)}
    except Exception as exc:
        report['steps']['decode'] = {'ok': False, **_describe(exc)}

    try:
        wave = await asyncio.to_thread(service.waveform, str(source))
        report['steps']['waveform'] = {'ok': True, 'peaks': len(wave.peaks), 'duration': wave.duration}
    except Exception as exc:
        report['steps']['waveform'] = {'ok': False, **_describe(exc)}

    try:
        import miniaudio

        report['miniaudio_import'] = getattr(miniaudio, '__version__', 'ok')
        direct = service._decode_with_miniaudio(source, None, True)
        report['steps']['miniaudio_direct'] = bool(direct)
        stripped = service._strip_id3_tail(source)
        report['steps']['id3_stripped'] = bool(stripped)
        if stripped is not None:
            via_strip = service._decode_with_miniaudio(stripped, None, True)
            report['steps']['miniaudio_stripped'] = {'ok': bool(via_strip), 'samples': int(via_strip.samples.size) if via_strip else 0}
            try:
                stripped.unlink()
            except OSError:
                pass
    except Exception as exc:
        report['miniaudio_error'] = repr(exc)[:200]

    return report
