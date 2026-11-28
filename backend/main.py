# -*- coding: utf-8 -*-
# SoundBot - AI 音效管理器
# Copyright (C) 2026 Nagisa_Huckrick (胡杨)
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program.  If not, see <https://www.gnu.org/licenses/>.

"""FastAPI 后端服务，用于音效管理器的 AI 语义搜索功能。"""

import os
import re
import hmac
import time
import uuid
import tempfile
import asyncio
import threading
import json
import numpy as np
import math
import functools
from datetime import datetime
from pathlib import Path
from typing import Optional, List, Dict, Any, Mapping, Sequence, Tuple
from contextlib import asynccontextmanager
from concurrent.futures import ThreadPoolExecutor


def validate_path(path: str, allow_absolute: bool = True) -> bool:
    """
    验证路径是否安全，防止路径遍历攻击
    
    Args:
        path: 要验证的路径
        allow_absolute: 是否允许绝对路径
        
    Returns:
        bool: 路径是否安全
    """
    if not path:
        return False
    
    # FastAPI already decodes URL path parameters once. JSON body paths are
    # native filesystem strings. Decoding again corrupts legitimate ``%``
    # names, so validation operates on the value exactly as received.
    if '\x00' in path:
        return False
    normalized = os.path.normpath(path)
    components = re.split(r"[\\/]", path)
    if any(component == ".." for component in components):
        return False
    
    # 如果不允许绝对路径，检查是否是相对路径
    if not allow_absolute and os.path.isabs(normalized):
        return False
    
    return True

from fastapi import FastAPI, HTTPException, Query, BackgroundTasks, WebSocket, WebSocketDisconnect, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import uvicorn

import config
from core.db_common import serialize_peaks
from core.errors import SoundBotAPIError
from models import schemas
from core.indexer import reset_all_indexers, reset_chroma_client
from core.searcher import reset_searcher
from core.embedder import get_embedder, reset_embedder, is_embedder_available, is_embedder_loaded
from core.database import (
    get_db_manager,
    reset_db_manager,
    AudioFileRecord,
    is_safe_project_id,
    canonicalize_path,
    canonical_path_is_within,
)
from core.websocket_manager import (
    get_ws_manager,
    reset_ws_manager,
)
from utils.logger import logger

# 线程池用于 CPU 密集型任务
_executor = ThreadPoolExecutor(max_workers=4)
# DB 写操作专用单线程：SQLite 只允许一个写者，4 个线程抢锁会互相等 busy_timeout，
# 表现就是「导入进度长时间不动」（用户 11-01 18:2x 卡在 9%）。
_db_executor = ThreadPoolExecutor(max_workers=1)
_model_executor = ThreadPoolExecutor(max_workers=1)
_project_index_locks: Dict[str, asyncio.Lock] = {}
_projects_deleting: set[str] = set()

# 大批量导入时不在导入循环里逐条算 CLAP/BGE 向量
# （每文件 ~50ms，7 万条要好几个小时）；先入库 + 波形，向量标记 pending，
# 交给后台对账任务按批计算。
IMPORT_INLINE_INDEX_LIMIT = 500

# 索引进度心跳：影子索引完成前 ready 不会变，用这个让界面看出"在动"
_index_progress = {"audio": 0, "text": 0, "target": 0, "active": False}
_automatic_index_tasks: Dict[str, Dict[str, Any]] = {}
_shutting_down = False


async def _run_audio_work(function, *args, **kwargs):
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(
        _executor, functools.partial(function, *args, **kwargs)
    )


async def _run_db_work(function, *args, **kwargs):
    """数据库写操作走单线程 executor（SQLite 单写者）。"""
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(
        _db_executor, functools.partial(function, *args, **kwargs)
    )


async def _run_model_work(function, *args, **kwargs):
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(
        _model_executor, functools.partial(function, *args, **kwargs)
    )


def _get_project_index_lock(project_id: str) -> asyncio.Lock:
    return _project_index_locks.setdefault(str(project_id), asyncio.Lock())


class _SoftIndexLock:
    # 尽力拿工程索引锁，拿不到也放行。
    #
    # 背景：索引任务（导入 / 重扫 / 修复）会整段持有工程锁，几十秒到几分钟。
    # 用户的改标签、改名、改描述、收藏这些操作只动一两行数据，
    # 排在索引后面等会让界面一直转「保存中」（11-10 实测）。
    #
    # 这里给一个短等待窗口：拿得到就照常互斥，拿不到就直接干。
    # SQLite 跑在 WAL 模式，写操作本身有事务保证；而且这些操作改的是
    # files / tags 两张表，索引任务改的是 file_artifacts，不是同一批行。

    def __init__(self, project_id: str, timeout: float = 0.6):
        self._lock = _get_project_index_lock(project_id)
        self._timeout = timeout
        self._acquired = False

    async def __aenter__(self):
        try:
            await asyncio.wait_for(self._lock.acquire(), timeout=self._timeout)
            self._acquired = True
        except (asyncio.TimeoutError, TimeoutError):
            logger.debug('[IndexLock] busy, proceed without waiting')
        return self

    async def __aexit__(self, exc_type, exc, tb):
        if self._acquired:
            try:
                self._lock.release()
            except RuntimeError:
                pass
        return False


def _soft_index_lock(project_id: str, timeout: float = 0.6) -> _SoftIndexLock:
    # 给 routers 用的工厂：它们通过 _d.call 拿到本函数的返回值。
    return _SoftIndexLock(project_id, timeout)


async def _prepare_import_candidate(
    file_path: str,
    project_id: str,
    scanner: Any,
    audio_service: Any,
    *,
    import_root: Optional[str] = None,
) -> Dict[str, Any]:
    """Persist path/stat identity before any decoder or model work begins."""
    absolute = Path(file_path).resolve()
    existing = get_db_manager().get_file(str(absolute), project_id)
    stat = await _run_audio_work(absolute.stat)
    source = await _run_audio_work(audio_service.fingerprint, str(absolute))
    parsed_name, name_tokens, name_description = scanner._parse_filename(absolute.name)
    folder_path = ""
    if import_root:
        try:
            relative = absolute.parent.relative_to(Path(import_root).resolve())
            folder_path = "" if str(relative) == "." else str(relative)
        except ValueError:
            folder_path = ""

    from core.scanner import AudioFile as ScannedAudioFile

    placeholder = ScannedAudioFile(
        path=str(absolute),
        filename=absolute.name,
        duration=0.0,
        sample_rate=0,
        channels=0,
        format=absolute.suffix.lower().lstrip("."),
        size=stat.st_size,
        folder_path=folder_path,
        parsed_name=parsed_name,
        name_tokens=name_tokens,
        name_description=name_description,
        metadata_tags={},
    )
    # 这里不再写库：主循环（写库阶段）本来就会 upsert 一次，
    # preparing 阶段每条再写一次等于把写库成本翻倍，6.5 万条要多花十几分钟。
    return {
        "audio_file": placeholder,
        "file_uuid": None,
        "source": source,
        "existing": existing,
    }


async def _record_probe_failure(
    project_id: str,
    candidate: Dict[str, Any],
    *,
    message: str = "PyAV could not decode this supported file",
    folder_context: Optional[Sequence[Mapping[str, Any]]] = None,
) -> None:
    db_manager = get_db_manager()
    file_uuid = candidate["file_uuid"]
    source_key = candidate["source"].source_key
    for kind in ("waveform", "audio_vector"):
        db_manager.set_artifact_state(
            project_id,
            file_uuid,
            kind,
            "failed",
            source_fingerprint=source_key,
            error_code="audio_probe_failed",
            error_message=message,
        )
    await _index_text_metadata_artifact(
        project_id,
        file_uuid,
        candidate["audio_file"],
        tags=(candidate["existing"].tags if candidate["existing"] else "[]"),
        folder_context=folder_context,
    )


def cleanup_old_clips(max_keep=100):
    """
    清理多余的临时文件，只保留最新的max_keep个
    
    注意：此功能已禁用，临时文件由用户自行管理
    保留函数是为了向后兼容，但不再执行实际清理操作
    """
    # 临时文件由用户自行管理，不再自动清理
    logger.info("临时文件自动清理已禁用，由用户自行管理")
    return


def _inject_ark_config() -> None:
    """从项目根 .env.ark 注入豆包 LLM/Embedding 配置。

    密钥只进入内存配置，写入磁盘的 ai_config.json 元数据不含密钥
    （llm_config_manager._config_for_disk 负责过滤）。
    """
    try:
        env_path = Path(__file__).resolve().parent.parent / ".env.ark"
        if not env_path.exists():
            logger.debug("未找到 .env.ark，跳过豆包配置注入")
            return
        values: dict = {}
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            values[key.strip()] = value.strip()
        api_key = values.get("ARK_API_KEY", "")
        base_url = values.get("ARK_BASE_URL", "")
        if not api_key or not base_url:
            logger.warning(".env.ark 缺少 ARK_API_KEY / ARK_BASE_URL，跳过注入")
            return
        from core.llm_config_manager import get_llm_config_manager

        manager = get_llm_config_manager()
        # 用户在界面里配过别的 LLM（比如 DeepSeek）时不要覆盖，否则每次
        # 重启后端都会把 custom 改回豆包。
        try:
            _current = manager.get_current_llm_config()
            _base = str(getattr(_current, "base_url", "") or "")
        except Exception:
            _base = ""
        if _base and "ark.cn-beijing.volces.com" not in _base:
            logger.info("检测到用户自定义 LLM 配置（%s），跳过豆包注入", _base)
            return

        chat_model = values.get("ARK_CHAT_MODEL", "")
        if chat_model:
            manager.update_llm_config(
                "custom",
                {"base_url": base_url, "api_key": api_key, "model": chat_model},
            )
            logger.info("豆包 LLM 配置已注入: provider=custom model=%s", chat_model)
        embed_model = values.get("ARK_EMBED_MODEL", "")
        if embed_model:
            manager.update_embedding_config(
                "external",
                {
                    "base_url": base_url,
                    "api_key": api_key,
                    "model": embed_model,
                    "dimension": int(values.get("ARK_EMBED_DIM", "2048") or 2048),
                    "endpoint": values.get("ARK_EMBED_ENDPOINT", "/embeddings/multimodal"),
                },
            )
            logger.info(
                "豆包 Embedding 配置已注入: provider=external model=%s endpoint=%s",
                embed_model,
                values.get("ARK_EMBED_ENDPOINT", "/embeddings/multimodal"),
            )
    except Exception as exc:
        logger.error("豆包配置注入失败: %s", exc)


def _load_sfx_config() -> None:
    """加载「创造音效」配置。

    这条链路必须独立于 LLM 注入：用户把 LLM 改成 DeepSeek 后，上面的注入会
    提前 return，导致界面里保存的语音 Key 永远加载不到（表现为「未配置」）。
    优先级：磁盘上的界面配置 > .env.ark 默认值。
    """
    values: dict = {}
    try:
        env_path = Path(__file__).resolve().parent.parent / ".env.ark"
        if env_path.exists():
            for raw_line in env_path.read_text(encoding="utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, value = line.partition("=")
                values[key.strip()] = value.strip()
    except Exception as exc:
        logger.debug("读取 .env.ark 失败: %s", exc)

    try:
        from core.sfx_generator import (
            configure_voice_api_key,
            configure_save_dir,
            load_config,
        )

        voice_key = values.get("DOUBAO_VOICE_API_KEY", "")
        configure_voice_api_key(voice_key)
        if voice_key:
            logger.info("豆包语音 API Key 已从 .env.ark 注入")
        save_dir = values.get("SFX_SAVE_DIR", "")
        if save_dir:
            configure_save_dir(save_dir)
        load_config()
        from core.sfx_generator import is_configured

        logger.info(
            "创造音效配置: %s", "已配置" if is_configured() else "未配置语音 Key"
        )
    except Exception as exc:
        logger.warning("加载创造音效配置失败: %s", exc)


def _ensure_current_project(db_manager) -> str:
    """启动时确保 CURRENT_PROJECT_ID 指向真实存在的工程（B13）。

    旧版删工程不会回退指针，于是下次启动界面空白、所有查询都落到
    一个不存在的 project_id 上。这里校验并从最近的工程里回退。
    """
    current_id = str(getattr(config, "CURRENT_PROJECT_ID", "default") or "default")
    if db_manager.get_project(current_id):
        logger.info("[Startup] 当前工程: %s", current_id)
        return current_id

    projects = db_manager.get_all_projects()
    if not projects:
        logger.warning("[Startup] 一个工程都没有，创建「默认工程」")
        db_manager.create_project("default", "默认工程")
        fallback = "default"
    else:
        fallback = str(projects[0]["id"])
        logger.warning(
            "[Startup] 当前工程 %s 不存在，回退到最近的工程 %s（共 %d 个）",
            current_id, fallback, len(projects),
        )
    config.CURRENT_PROJECT_ID = fallback
    try:
        (config.get_user_data_dir() / "current_project.txt").write_text(fallback, encoding="utf-8")
    except Exception as exc:
        logger.debug("[Startup] 写 current_project.txt 失败: %s", exc)
    return fallback


@asynccontextmanager
async def lifespan(app: FastAPI):
    """应用生命周期管理"""
    global _shutting_down
    _shutting_down = False
    logger.info(f"SoundBot API 启动中...")
    logger.info(f"设备: {config.get_device()}")
    logger.info(f"数据库路径: {config.get_db_path()}")

    # 环境检查：记录路径信息，模型缺失时提前打印明确错误
    try:
        from bootstrap import check_environment
        env_result = check_environment()
        logger.info(f"[Bootstrap] 路径检查: {env_result['paths']}")
        if not env_result['ok']:
            for err in env_result['errors']:
                logger.error(f"[Bootstrap] {err['type']}: {err['message']}")
                logger.error(f"[Bootstrap] 解决方案: {err['solution']}")
    except Exception as _e:
        logger.debug(f"[Bootstrap] 环境检查跳过: {_e}")

    # Breeze 是 C++ 原生进程，畸形输入或驱动问题会直接退出；崩了之后语音功能全废。
    # 起一个守护线程每 15 秒探一次 /health，连续 3 次失败就自动拉起。
    try:
        from core import breeze_guard

        breeze_guard.start()
    except Exception as exc:
        logger.warning("[Breeze] 守护线程启动失败: %s", exc)

    # 注入豆包 LLM/Embedding 配置（密钥仅进内存，不落盘）
    _inject_ark_config()
    # 创造音效的语音 Key 独立加载：LLM 换成 DeepSeek 时也必须恢复
    _load_sfx_config()

    # 初始化 SQLite 数据库
    db_manager = get_db_manager()

    # 当前工程可能指向一个已经被删掉的 id（旧版删项目不会回退指针），
    # 那样界面会空白、所有接口都查不到文件（B13）。启动时校验并回退。
    try:
        _ensure_current_project(db_manager)
    except Exception as exc:
        logger.warning("[Startup] 校验当前工程失败: %s", exc)

    file_count = db_manager.get_file_count()
    logger.info(f"SQLite 数据库已加载，当前文件数: {file_count}")

    # 「找相似」的词表倒排要扫一遍全库（实测 64k 条约 3 秒）。放到后台线程预热，
    # 用户第一次右键点「找相似」时就不用等这 3 秒了。
    try:
        import threading as _threading

        from core import similar as _similar_core

        _threading.Thread(
            target=_similar_core.warm_index,
            args=(db_manager, config.CURRENT_PROJECT_ID),
            daemon=True,
            name="similar-warmup",
        ).start()
    except Exception as exc:
        logger.debug("[相似] 预热启动失败: %s", exc)

    # 上次进程被强杀时，artifacts 会停在 processing，之后 reconcile 只挑
    # pending/stale/failed，导致这些条目永远不再被处理（数字冻结）。
    # 启动时没有任务在跑，统一把它们退回 pending，让自动补索引能接手。
    try:
        with db_manager.get_cursor() as cursor:
            running = cursor.execute(
                "SELECT COUNT(*) FROM jobs WHERE state IN ('running','pending')"
            ).fetchone()[0]
            if not running:
                fixed = cursor.execute(
                    "UPDATE file_artifacts SET state='pending' WHERE state='processing'"
                ).rowcount
                if fixed:
                    logger.info("启动自愈：%d 条中断的 processing 状态已退回 pending", fixed)
    except Exception as exc:
        logger.warning("启动自愈失败: %s", exc)

    # 使用动态获取的临时文件目录
    temp_dir = Path(config.get_temp_clip_dir())
    temp_dir.mkdir(parents=True, exist_ok=True)
    logger.info(f"临时文件目录: {temp_dir}")

    logger.info("临时文件由用户自行管理，不执行自动清理")

    # 启动模型预加载（后台异步）。完成事件会自动修复所有工程中
    # 因模型缺失而保持 pending/failed/stale 的双索引 artifact。
    from core.model_preloader import (
        get_preloader,
        preload_models_on_startup,
        reset_preloader,
    )
    preloader = get_preloader()
    event_loop = asyncio.get_running_loop()

    def on_model_progress(stage: str, _progress: float) -> None:
        if stage == "complete" and not _shutting_down:
            # 延后 60 秒：模型就绪立刻开跑会把启动阶段拖住，HTTP 端口迟迟不绑定
            def _later() -> None:
                try:
                    time.sleep(60)
                    event_loop.call_soon_threadsafe(_schedule_model_ready_reconcile)
                except Exception as exc:
                    logger.debug("延后对账失败: %s", exc)
            try:
                threading.Thread(target=_later, daemon=True).start()
            except Exception:
                event_loop.call_soon_threadsafe(_schedule_model_ready_reconcile)

    # 限制 torch 的 CPU 线程数，避免与检索线程抢核心
    try:
        import torch as _torch
        _threads = int(os.environ.get("OMP_NUM_THREADS", "4") or 4)
        _torch.set_num_threads(max(1, _threads))
        logger.info("torch CPU 线程数已限制为 %d", _threads)
    except Exception as _exc:
        logger.debug("设置 torch 线程数失败: %s", _exc)

    preloader.add_progress_callback(on_model_progress)
    await preload_models_on_startup()

    async def _loop_lag_watchdog() -> None:
        """事件循环卡顿探针：卡住超过 3 秒就记一条日志，带上「到底堵在哪」。

        老写法有个要命的毛病：探针本身跑在事件循环里，它自己也要等循环转起来
        才能醒；等它醒过来再去取主线程栈，取到的永远是「探针自己那一帧」。
        11-04 翻日志复现过：一整天 125 条卡顿记录，栈全是 main.py 的 _loop_lag_watchdog，
        等于什么都没查出来，白记。

        现在改成两个角色：事件循环只负责往前推心跳（每 0.25 秒一次），
        另起一个守护线程盯这个心跳。心跳三秒没动，就由那个线程去 dump
        主线程此刻的调用栈 —— 那才是真正堵住循环的代码。
        """
        import sys as _sys
        import traceback as _traceback

        heartbeat = {"at": time.monotonic()}
        threshold = 3.0
        stopped = threading.Event()

        def _sampler() -> None:
            main_ident = threading.main_thread().ident
            while not stopped.is_set():
                time.sleep(0.5)
                if stopped.is_set():
                    return
                idle = time.monotonic() - heartbeat["at"]
                if idle <= threshold:
                    continue
                try:
                    frames = _sys._current_frames()
                    stack = _traceback.format_stack(frames.get(main_ident))
                    detail = "".join(stack[-8:]).strip()
                except Exception as exc:
                    detail = f"(取栈失败: {exc})"
                logger.warning("[Loop] 事件循环卡顿 %.1fs\n%s", idle, detail)
                # 同一次卡顿只记一条：等循环重新转起来再继续盯
                while not stopped.is_set() and (time.monotonic() - heartbeat["at"]) <= threshold:
                    time.sleep(0.2)
                heartbeat["at"] = time.monotonic()

        threading.Thread(target=_sampler, name="loop-lag-sampler", daemon=True).start()
        try:
            while True:
                heartbeat["at"] = time.monotonic()
                await asyncio.sleep(0.25)
        finally:
            stopped.set()

    try:
        asyncio.create_task(_loop_lag_watchdog(), name="loop-lag-watchdog")
    except Exception as exc:
        logger.debug("启动事件循环探针失败: %s", exc)

    async def _stalled_job_watchdog() -> None:
        """卡死任务看门狗：长时间没有进度更新的 running 任务判失败。

        原来编码卡住时任务会永远停在 running，界面看不出问题、也没有重试入口
        （B2/B5）。阈值用 ECHOMIND_JOB_STALL_MINUTES 可调，默认 10 分钟。
        """
        try:
            minutes = float(os.environ.get("ECHOMIND_JOB_STALL_MINUTES", "10") or 10)
        except Exception:
            minutes = 10.0
        while True:
            await asyncio.sleep(60)
            try:
                stalled = await asyncio.to_thread(
                    get_db_manager().fail_stalled_jobs, minutes
                )
                for job in stalled:
                    logger.warning(
                        "[Jobs] 任务 %s 判定卡死：%s", job.get("id"), job.get("error_message")
                    )
            except Exception as exc:
                logger.debug("卡死任务检查失败: %s", exc)

    try:
        asyncio.create_task(_stalled_job_watchdog(), name="stalled-job-watchdog")
    except Exception as exc:
        logger.debug("启动卡死任务看门狗失败: %s", exc)

    # 预热关键词搜索的文件快照：5 万条从 SQLite 重建约 10 秒，放在后台做，
    # 用户第一次搜索就不必等这一下。
    async def _warm_zh_embedder() -> None:
        """P3：启动后预热中文文本模型，避免第一次长句搜索等 10 秒以上。"""
        await asyncio.sleep(8)
        try:
            from core import zh_embedder

            if not zh_embedder.available():
                return
            started = time.time()
            await asyncio.to_thread(zh_embedder.encode, ["预热"])
            logger.info("[Embed] BGE 预热完成 %.1fs", time.time() - started)
        except Exception as exc:
            logger.warning("[Embed] 预热失败: %s", exc)

    async def _ensure_fts_ready() -> None:
        """后台建/补 FTS5 中文检索索引（不阻塞启动）。"""
        await asyncio.sleep(6)
        try:
            project_id = getattr(config, "CURRENT_PROJECT_ID", "default")
            db = get_db_manager()
            started = time.time()
            inserted = await asyncio.to_thread(db.ensure_fts, project_id)
            logger.info(
                "[FTS] 中文检索索引就绪：灌入 %s 行，耗时 %.1fs",
                inserted,
                time.time() - started,
            )
        except Exception as exc:
            logger.warning("[FTS] 构建失败（检索会回退旧通道）: %s", exc)

    async def _warm_search_snapshot() -> None:
        await asyncio.sleep(8)
        try:
            project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
            # 先建检索器（首次构造要 7~13 秒），再建文件快照，这样用户第一次
            # 搜索不必再等这两个一次性开销。
            searcher = await asyncio.to_thread(_get_project_searcher, project_id)
            logger.info("[Warmup] 检索器已预热")
            if searcher is not None:
                await asyncio.to_thread(searcher._get_all_files, None)
                logger.info("[Warmup] 关键词搜索文件快照已预热")
                # 再跑一次真实检索：Chroma 的向量是懒加载的，不先查一遍，
                # 用户的首个语义搜索仍要等 20 秒以上的冷读。
                # 但要延后：这句会占住 GPU/CPU 十几秒，紧跟启动跑会和用户
                # 刚打开界面时的第一次关键词搜索抢资源（实测把 0.1s 拖成 26s）。
                await asyncio.sleep(45)
                _t = time.time()
                try:
                    await searcher.search_async(
                        query="sound", top_k=5, use_cache=False
                    )
                    logger.info(
                        "[Warmup] 语义检索已预热 %.1fs", time.time() - _t
                    )
                except Exception as warm_exc:
                    logger.debug("[Warmup] 语义预热失败: %s", warm_exc)
        except Exception as exc:
            logger.debug(f"[Warmup] 搜索预热失败: {exc}")


    asyncio.create_task(_ensure_fts_ready())
    asyncio.create_task(_backfill_content_hashes())
    asyncio.create_task(_warm_search_snapshot())
    asyncio.create_task(_warm_zh_embedder())

    yield

    _shutting_down = True
    logger.info("SoundBot API 关闭中...")
    logger.info("临时文件由用户自行管理，不执行自动清理")
    preloader.remove_progress_callback(on_model_progress)
    for entry in list(_automatic_index_tasks.values()):
        get_db_manager().update_job(entry["job_id"], cancel_requested=1)
    if _automatic_index_tasks:
        await asyncio.gather(
            *(entry["task"] for entry in list(_automatic_index_tasks.values())),
            return_exceptions=True,
        )
    await preloader.close()
    reset_preloader()
    reset_embedder()
    from core.search_engine import reset_optimized_searcher
    from core.ai_chat_service import reset_ai_chat_service

    reset_optimized_searcher()
    reset_ai_chat_service()
    reset_all_indexers()
    reset_searcher()
    reset_chroma_client()
    reset_db_manager()
    reset_ws_manager()
    logger.info("全局单例状态已清理")


# 创建 FastAPI 应用
app = FastAPI(
    title="SoundBot API",
    description="AI 音效管理器的语义搜索后端",
    version=config.APP_VERSION,
    lifespan=lifespan
)

# 按域拆分的路由放在 backend/api/routers/（AGENTS.md：新接口别继续堆这个文件）。
# 静态 import，PyInstaller 打包时能正确收集 backend/api 包。
from api.routers import ai as _ai_router  # noqa: E402
from api.routers import data_admin as _data_admin_router  # noqa: E402
from api.routers import tts_stream as _tts_stream_router  # noqa: E402
from api.routers import db as _db_router  # noqa: E402
from api.routers import knowledge as _knowledge_router  # noqa: E402
from api.routers import projects as _projects_router  # noqa: E402
from api.routers import jobs as _jobs_router  # noqa: E402
from api.routers import assistant as _assistant_router  # noqa: E402
from api.routers import files as _files_router  # noqa: E402
from api.routers import search as _search_router  # noqa: E402
from api.routers import audio as _audio_router  # noqa: E402
from api.routers import descriptions as _descriptions_router  # noqa: E402
from api.routers import duplicates as _duplicates_router  # noqa: E402
from api.routers import maintenance as _maintenance_router  # noqa: E402
from api.routers import recipes as _recipes_router  # noqa: E402
from api.routers import sfx as _sfx_router  # noqa: E402
from api.routers import favorites as _favorites_router  # noqa: E402
from api.routers import media as _media_router  # noqa: E402
from api.routers import tags as _tags_router  # noqa: E402
from api.routers import nl_search as _nl_search_router  # noqa: E402
from api.routers import similar as _similar_router  # noqa: E402

app.include_router(_similar_router.router)
app.include_router(_data_admin_router.router)
app.include_router(_tts_stream_router.router)
app.include_router(_nl_search_router.router)
app.include_router(_media_router.router)
app.include_router(_favorites_router.router)
app.include_router(_tags_router.router)
app.include_router(_descriptions_router.router)
app.include_router(_jobs_router.router)
app.include_router(_db_router.router)
app.include_router(_projects_router.router)
app.include_router(_knowledge_router.router)
app.include_router(_audio_router.router)
app.include_router(_sfx_router.router)
app.include_router(_duplicates_router.router)
app.include_router(_maintenance_router.router)
app.include_router(_recipes_router.router)
app.include_router(_assistant_router.router)
app.include_router(_ai_router.router)
app.include_router(_search_router.router)
app.include_router(_files_router.router)


@app.exception_handler(SoundBotAPIError)
async def soundbot_api_error_handler(_request, exc: SoundBotAPIError):
    return JSONResponse(status_code=exc.status_code, content=exc.payload)


@app.exception_handler(HTTPException)
async def http_error_handler(_request, exc: HTTPException):
    if isinstance(exc.detail, dict) and exc.detail.get("code"):
        payload = {
            "code": str(exc.detail["code"]),
            "message": str(exc.detail.get("message") or "请求失败"),
            "retryable": bool(exc.detail.get("retryable", False)),
            "details": dict(exc.detail.get("details") or {}),
        }
    else:
        payload = {
            "code": f"http_{exc.status_code}",
            "message": str(exc.detail or "请求失败"),
            "retryable": exc.status_code in {408, 425, 429, 502, 503, 504},
            "details": {},
        }
    return JSONResponse(status_code=exc.status_code, content=payload)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_request, exc: RequestValidationError):
    # Exclude Pydantic's raw input values: configuration requests may contain
    # credentials that must never be echoed into renderer-visible responses.
    issues = [
        {
            "field": ".".join(str(part) for part in error.get("loc", ())),
            "message": str(error.get("msg", "invalid value")),
            "type": str(error.get("type", "validation_error")),
        }
        for error in exc.errors()
    ]
    return JSONResponse(
        status_code=422,
        content={
            "code": "validation_error",
            "message": "请求参数无效",
            "retryable": False,
            "details": {"issues": issues},
        },
    )


@app.exception_handler(Exception)
async def unhandled_error_handler(_request, exc: Exception):
    logger.exception("未处理的 API 异常: %s", exc)
    return JSONResponse(
        status_code=500,
        content={
            "code": "internal_error",
            "message": "后端发生未预期错误，请查看日志",
            "retryable": False,
            "details": {},
        },
    )

# 添加 CORS 中间件
# allow_origins 是精确字符串匹配，写 "http://127.0.0.1:*" 一条都不会命中——
# 审计实测过：那些带 * 的条目形同虚设，真正生效的只有字面量 null。
# 这里改成显式列举 + 正则兜住端口，让每一条都真的在起作用。
# null 必须留着：主窗口是 loadFile 加载的，页面 Origin 就是 null，
# 去掉它界面所有直连请求都会被浏览器拦掉。真正的防线是 API_TOKEN（见下）。
app.add_middleware(
    CORSMiddleware,
    allow_origins=config.CORS_ORIGINS,
    allow_origin_regex=config.CORS_ORIGIN_REGEX,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "X-EchoMind-Token"],
)


# ---------- 接口鉴权 ----------
# 后端监听在回环地址上没错，但「回环」不等于「只有主程序能访问」：
# 本机任何进程、以及浏览器里的任意页面（间接）都能打到这个端口。
# 主进程启动时生成一次性令牌经环境变量注入，渲染层从 preload 取到后放请求头；
# 没有这个头的请求一律 401，写接口也就跟着安全了。
# 未注入令牌时（本地开发直接跑 uvicorn）跳过校验，保持调试便利。
_API_TOKEN = str(getattr(config, "API_TOKEN", "") or "").strip()
_TOKEN_EXEMPT_PREFIXES = (
    "/docs",
    "/openapi.json",
    "/redoc",
    "/health",
)


@app.middleware("http")
async def require_api_token(request: Request, call_next):
    if not _API_TOKEN:
        return await call_next(request)
    path = request.url.path or ""
    if request.method == "OPTIONS":
        return await call_next(request)
    if any(path.startswith(prefix) for prefix in _TOKEN_EXEMPT_PREFIXES):
        return await call_next(request)
    if path.startswith("/api/"):
        provided = request.headers.get("x-echomind-token", "")
        if not hmac.compare_digest(provided, _API_TOKEN):
            return JSONResponse(
                {"detail": "unauthorized", "reason": "missing or invalid X-EchoMind-Token"},
                status_code=401,
            )
    return await call_next(request)


# ==================== WebSocket 端点 ====================

@app.websocket("/ws/scan/{client_id}")
async def websocket_scan_progress(websocket: WebSocket, client_id: str):
    """
    WebSocket 端点：接收扫描进度推送

    前端通过此 WebSocket 接收实时扫描进度。

    接收消息格式:
    - {"type": "cancel", "task_id": "xxx"} - 取消扫描任务
    - {"type": "ping"} - 心跳检测

    发送消息格式:
    - scan_progress: {"type": "scan_progress", "task_id": "xxx", "data": {...}}
    - scan_complete: {"type": "scan_complete", "task_id": "xxx", "data": {...}}
    - scan_error: {"type": "scan_error", "task_id": "xxx", "data": {...}}
    """
    logger.info(f"[WS] WebSocket 连接尝试: client_id={client_id}, origin={websocket.headers.get('origin')}")
    ws_manager = get_ws_manager()
    await ws_manager.connect(websocket, client_id)
    logger.info(f"[WS] WebSocket 连接成功: client_id={client_id}")
    try:
        while True:
            data = await websocket.receive_text()
            message = json.loads(data)
            msg_type = message.get("type", "")

            if msg_type == "cancel":
                task_id = message.get("task_id")
                if task_id:
                    ws_manager.cancel_task(task_id)
                    logger.info(f"任务已取消: {task_id}")

            elif msg_type == "ping":
                await websocket.send_json({"type": "pong"})

    except WebSocketDisconnect:
        logger.info(f"[WS] WebSocket 断开: client_id={client_id}")
        ws_manager.disconnect(websocket, client_id)
    except json.JSONDecodeError:
        logger.warning(f"[WS] 无效的 JSON 消息 from {client_id}")
    except Exception as e:
        logger.error(f"[WS] WebSocket 错误: {e}")
        ws_manager.disconnect(websocket, client_id)


# ==================== 健康检查 ====================

@app.get("/api/v1/health", response_model=schemas.HealthResponse)
def health_check():
    """
    健康检查接口

    返回服务状态、版本号和当前设备信息
    """
    from core.audio_service import get_audio_service

    audio_runtime = get_audio_service().runtime_status()
    audio_decoder_available = bool(audio_runtime["available"])
    return schemas.HealthResponse(
        status="healthy" if audio_decoder_available else "degraded",
        version=config.APP_VERSION,
        device=config.get_device(),
        model_loaded=is_embedder_loaded(),
        audio_decoder_available=audio_decoder_available,
    )


@app.get(
    "/api/v1/runtime/capabilities",
    response_model=schemas.RuntimeCapabilitiesResponse,
)
async def get_runtime_capabilities():
    """Report required and optional frozen-runtime capabilities.

    The response is safe to show in a startup diagnostic: it never includes
    local paths, environment variables, exception messages, or credentials.
    """
    from core.audio_service import get_audio_service

    audio_runtime = get_audio_service().runtime_status()
    return schemas.RuntimeCapabilitiesResponse(
        status="ready" if audio_runtime["available"] else "degraded",
        version=config.APP_VERSION,
        audio_decoder=schemas.AudioDecoderCapability(**audio_runtime),
        semantic_search=schemas.SemanticSearchCapability(
            available=is_embedder_loaded()
        ),
        supported_audio_extensions=sorted(config.AUDIO_FORMAT_CAPABILITIES),
    )


@app.get("/api/v1/model/status")
async def get_model_status():
    """
    获取 AI 模型加载状态

    返回模型是否已预加载到内存，以及加载进度
    """
    from core.model_preloader import get_preloader
    preloader = get_preloader()
    # Polling this endpoint is also the recovery signal after the desktop app
    # installs/replaces a previously missing local model package. Unchanged
    # corrupt packages are not retried on every poll.
    preloader.retry_if_source_changed()

    return {
        "status": "success",
        "model_status": preloader.get_status(),
        "embedder_available": preloader.get_embedder() is not None
    }


# ==================== 扫描与索引 ====================

@app.post("/api/v1/scan", deprecated=True)
async def scan_and_index(request: schemas.ScanRequest):
    """Reject the pre-v0.2 path that wrote Chroma without durable SQLite state."""
    raise SoundBotAPIError(
        "legacy_scan_removed",
        "该入口已停用；请使用项目导入作业接口",
        status_code=410,
        details={"replacement": "/api/v1/projects/{project_id}/imports"},
    )


# ==================== 仅扫描文件（不建索引）====================
@app.post("/api/v1/scan-only", response_model=schemas.ScanResponse)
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


# ==================== 异步导入（带进度推送） ====================

def _filter_duplicate_paths(paths, duplicate_pairs):
    """按「文件名小写 + 字节数」过滤掉库里已有的文件；返回 (保留列表, 跳过数量)。"""
    if not duplicate_pairs:
        return list(paths), 0
    kept = []
    skipped = 0
    for item in paths:
        try:
            size = int(item.stat().st_size)
        except OSError:
            kept.append(item)
            continue
        if (item.name.lower(), size) in duplicate_pairs:
            skipped += 1
            continue
        kept.append(item)
    return kept, skipped


async def _start_folder_import(
    project_id: str,
    folder_path: str,
    recursive: bool,
    client_id: str,
    background_tasks: BackgroundTasks,
    skip_existing: bool = False,
) -> Dict[str, Any]:
    """Validate and enqueue one immutable project-scoped folder import."""
    db_manager = get_db_manager()
    if not is_safe_project_id(project_id) or not db_manager.get_project(project_id):
        raise SoundBotAPIError("project_not_found", "工程不存在", status_code=404)
    if project_id in _projects_deleting:
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)

    # 验证路径安全性，防止路径遍历攻击
    if not validate_path(folder_path):
        raise HTTPException(status_code=400, detail="路径包含非法字符")

    folder = Path(folder_path).expanduser()

    if not folder.exists() or not folder.is_dir():
        raise HTTPException(status_code=400, detail="无效的文件夹路径")
    folder = folder.resolve(strict=True)

    task_id = db_manager.create_job(project_id, "folder_import")
    ws_manager = get_ws_manager()
    ws_manager.register_task(task_id, client_id)

    # 后台执行扫描
    background_tasks.add_task(
        _scan_and_import_task,
        task_id=task_id,
        folder_path=str(folder),
        recursive=recursive,
        client_id=client_id,
        project_id=project_id,
        skip_existing=skip_existing,
    )

    return {
        "task_id": task_id,
        "job_id": task_id,
        "project_id": project_id,
        "state": "pending",
        "message": "扫描任务已启动",
    }


@app.post("/api/v1/import/async", deprecated=True)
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


@app.post("/api/v1/import/files", deprecated=True)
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
    if project_id in _projects_deleting:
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


async def _import_selected_files_task(
    job_id: str,
    file_paths: List[str],
    project_id: str,
    client_id: str,
) -> None:
    if project_id in _projects_deleting:
        get_db_manager().update_job(
            job_id, state="cancelled", stage="project_deleting"
        )
        return
    async with _get_project_index_lock(project_id):
        if project_id in _projects_deleting or not get_db_manager().get_project(project_id):
            get_db_manager().update_job(
                job_id, state="cancelled", stage="project_deleting"
            )
            return
        await _import_selected_files_task_locked(
            job_id, file_paths, project_id, client_id
        )


async def _import_selected_files_task_locked(
    job_id: str,
    file_paths: List[str],
    project_id: str,
    client_id: str,
) -> None:
    from core.audio_service import get_audio_service, AudioServiceError
    from core.scanner import AudioScanner

    db_manager = get_db_manager()
    ws_manager = get_ws_manager()
    service = get_audio_service()
    scanner = AudioScanner(service)
    folder_context = _load_logical_folder_context(project_id)
    db_manager.update_job(job_id, state="running", stage="analyzing")
    added = 0
    failed = 0
    try:
        _last_index_report = 0.0
        defer_vectors = len(file_paths) > IMPORT_INLINE_INDEX_LIMIT
        if defer_vectors:
            logger.info(
                "[IMPORT] 本次 %d 个文件，跳过逐条向量计算，交给后台批量处理", len(file_paths)
            )

        for index, file_path in enumerate(file_paths):
            job = db_manager.get_job(job_id)
            if (job and job["cancel_requested"]) or ws_manager.is_task_cancelled(job_id):
                db_manager.update_job(
                    job_id, state="cancelled", stage="cancelled", processed=index
                )
                return
            candidate = await _prepare_import_candidate(
                file_path, project_id, scanner, service
            )
            existing = candidate["existing"]
            if not existing:
                added += 1
            audio_file = await _run_audio_work(scanner._process_file, Path(file_path))
            if not audio_file:
                failed += 1
                await _record_probe_failure(
                    project_id, candidate, folder_context=folder_context
                )
                db_manager.update_job(job_id, processed=index + 1, stage="failed_item")
                await ws_manager.send_scan_progress(
                    client_id,
                    job_id,
                    index + 1,
                    len(file_paths),
                    Path(file_path).name,
                    "failed",
                    progress=int(((index + 1) / len(file_paths)) * 100),
                )
                continue
            waveform = None
            waveform_error = None
            try:
                waveform = await _run_audio_work(service.waveform, audio_file.path)
            except AudioServiceError as exc:
                waveform_error = exc
            source_fp = await _run_audio_work(service.fingerprint, audio_file.path)
            record = AudioFileRecord(
                path=audio_file.path,
                filename=audio_file.filename,
                duration=audio_file.duration,
                sample_rate=audio_file.sample_rate,
                channels=audio_file.channels,
                file_size=audio_file.size,
                peaks_json=serialize_peaks(waveform.peaks) if waveform else None,
                tags="[]",
                source_fingerprint=source_fp.source_key,
                waveform_fingerprint=waveform.fingerprint.key if waveform else None,
                waveform_version=int(source_fp.waveform_version),
            )
            file_uuid = await _run_audio_work(
                db_manager.upsert_file, record, project_id
            )
            if waveform_error:
                # 解码失败（waveform_decode_failed / 元数据读不出来）打终态码，
                # 自动索引下一轮直接跳过，不再为一条坏文件反复等超时。
                _wf_code = _artifact_failure_code(
                    f"{waveform_error.code} {waveform_error.message}",
                    waveform_error.code,
                )
                db_manager.set_artifact_state(
                    project_id, file_uuid, "waveform", "failed",
                    source_fingerprint=source_fp.source_key,
                    error_code=_wf_code,
                    error_message=waveform_error.message,
                )
                if _wf_code == DECODE_FAILED_ERROR_CODE:
                    _mark_poison(audio_file.path)
            if is_embedder_available() and not defer_vectors:
                try:
                    indexer = _get_active_audio_indexer(project_id)
                    indexed = await _run_model_work(
                        indexer.add_single_audio,
                        audio_file.path,
                        {
                            "filename": audio_file.filename,
                            "duration": audio_file.duration,
                            "sample_rate": audio_file.sample_rate,
                            "channels": audio_file.channels,
                            "format": audio_file.format,
                            "size": audio_file.size,
                            "project_id": project_id,
                            "file_id": file_uuid,
                        },
                    )
                    db_manager.set_artifact_state(
                        project_id,
                        file_uuid,
                        "audio_vector",
                        "ready" if indexed else "failed",
                        source_fingerprint=source_fp.source_key,
                        engine_fingerprint=(
                            indexer.get_manifest().get("engine_fingerprint")
                            if indexed else None
                        ),
                        error_code=None if indexed else "audio_index_failed",
                    )
                except Exception as exc:
                    db_manager.set_artifact_state(
                        project_id, file_uuid, "audio_vector", "failed",
                        error_code="audio_index_failed", error_message=str(exc),
                    )
            if defer_vectors:
                db_manager.set_artifact_state(
                    project_id, file_uuid, "audio_vector", "pending",
                    source_fingerprint=source_fp.source_key,
                )
            else:
                await _index_text_metadata_artifact(
                    project_id,
                    file_uuid,
                    audio_file,
                    tags=existing.tags if existing else "[]",
                    folder_context=folder_context,
                )
            _now_index = time.monotonic()
            if _now_index - _last_index_report >= 0.5 or index + 1 == len(file_paths):
                _last_index_report = _now_index
                db_manager.update_job(job_id, processed=index + 1, stage="indexing")
            await ws_manager.send_scan_progress(
                client_id,
                job_id,
                index + 1,
                len(file_paths),
                audio_file.filename,
                "indexing",
                progress=int(((index + 1) / len(file_paths)) * 100),
            )
        await _bump_project_index_revision(project_id)
        if defer_vectors:
            try:
                await asyncio.sleep(1.0)
                if getattr(config, "AUTO_INDEX_AFTER_IMPORT", False):
                    _schedule_project_reconcile(project_id, ("audio_vector", "text_vector"), reason="bulk_import")
                else:
                    # 刚导入完别急着跑向量：用户往往紧接着要导描述包，
                    # 两条长写事务撞在一起就是 database is locked / 向量管道卡死。
                    logger.info(
                        "[IMPORT] 向量索引已暂停（%d 个文件待处理）：先导描述包，"
                        "再在常用条分别点「修复音频向量」「修复文本向量」",
                        len(file_paths),
                    )
                _schedule_waveform_after_import(project_id)
            except Exception as exc:
                logger.debug("调度批量索引进程失败: %s", exc)
        db_manager.update_job(
            job_id,
            state="completed",
            stage="done",
            processed=len(file_paths),
            error_message=f"{failed} files failed" if failed else None,
        )
        await ws_manager.send_scan_complete(
            client_id, job_id, len(file_paths), added, len(file_paths) - added
        )
    except Exception as exc:
        logger.exception(f"文件导入失败: {exc}")
        db_manager.update_job(
            job_id,
            state="failed",
            stage="failed",
            error_code="import_failed",
            error_message=str(exc),
        )
        await ws_manager.send_scan_error(client_id, job_id, str(exc))
    finally:
        ws_manager.unregister_task(job_id)


async def _index_text_metadata_artifact(
    project_id: str,
    file_uuid: str,
    audio_file: Any,
    tags: Any = "[]",
    *,
    folder_context: Optional[Sequence[Mapping[str, Any]]] = None,
) -> bool:
    db_manager = get_db_manager()
    record = db_manager.get_file_by_uuid(file_uuid, project_id)
    source_fingerprint = record.source_fingerprint if record else None
    try:
        metadata = _build_text_metadata_payload(
            project_id,
            file_uuid,
            audio_file,
            tags=tags,
            source_fingerprint=source_fingerprint,
            folder_context=folder_context,
        )
        result = await _get_active_text_indexer(project_id).upsert_metadata([metadata])
        success = result.get("indexed", 0) == 1
        db_manager.set_artifact_state(
            project_id,
            file_uuid,
            "text_vector",
            "ready" if success else "failed",
            source_fingerprint=source_fingerprint,
            engine_fingerprint=result.get("fingerprint"),
            error_code=None if success else "text_index_failed",
        )
        return success
    except Exception as exc:
        db_manager.set_artifact_state(
            project_id,
            file_uuid,
            "text_vector",
            "failed",
            error_code="text_index_failed",
            error_message=str(exc),
        )
        logger.warning(f"文本元数据索引失败 {audio_file.path}: {exc}")
        return False


def _source_value(source: Any, key: str, default: Any = None) -> Any:
    if isinstance(source, Mapping):
        return source.get(key, default)
    return getattr(source, key, default)


def _flatten_metadata_values(value: Any) -> List[str]:
    """Flatten user/file metadata into deterministic searchable strings."""
    if value is None:
        return []
    if isinstance(value, str):
        rendered = value.strip()
        if not rendered:
            return []
        if rendered[:1] in {"[", "{"}:
            try:
                return _flatten_metadata_values(json.loads(rendered))
            except (TypeError, ValueError):
                pass
        return [rendered]
    if isinstance(value, Mapping):
        result: List[str] = []
        for key in sorted(value, key=lambda item: str(item)):
            result.extend(_flatten_metadata_values(key))
            result.extend(_flatten_metadata_values(value[key]))
        return result
    if isinstance(value, (list, tuple, set, frozenset)):
        result = []
        for item in value:
            result.extend(_flatten_metadata_values(item))
        return result
    return [str(value)]


def _load_logical_folder_context(project_id: str) -> List[Dict[str, Any]]:
    """Snapshot imported mappings and their user-facing folder metadata."""
    db_manager = get_db_manager()
    folders = {
        str(folder["id"]): folder
        for folder in db_manager.get_user_folders(project_id)
    }
    context: List[Dict[str, Any]] = []
    for mapping in db_manager.get_imported_folder_mappings(project_id):
        folder = folders.get(str(mapping.get("user_folder_id") or ""))
        context.append({
            "folder_path": mapping.get("folder_path") or "",
            "canonical_path": canonicalize_path(mapping.get("folder_path") or ""),
            "logical_folder": (folder or {}).get("name") or "",
            "description": (folder or {}).get("description") or "",
            "user_folder_id": mapping.get("user_folder_id"),
        })
    # Longest ancestor wins when an import root and one of its nested folders
    # are both present in the mapping table.
    return sorted(
        context,
        key=lambda item: len(str(item.get("canonical_path") or "")),
        reverse=True,
    )


def _derive_ucs_metadata(values: Sequence[Any]) -> Dict[str, Any]:
    """Derive UCS categories and their synonyms from filename/user metadata."""
    from core.ucs_keywords import get_ucs_keywords

    flattened: List[str] = []
    for value in values:
        flattened.extend(_flatten_metadata_values(value))
    corpus = " ".join(flattened).casefold()
    normalized_corpus = " ".join(
        token for token in re.split(r"[^0-9a-z\u3400-\u9fff]+", corpus) if token
    )
    corpus_tokens = set(normalized_corpus.split())

    def matches(term: str) -> bool:
        normalized = " ".join(
            token
            for token in re.split(
                r"[^0-9a-z\u3400-\u9fff]+", str(term).casefold()
            )
            if token
        )
        if not normalized:
            return False
        if re.search(r"[\u3400-\u9fff]", normalized):
            return normalized.replace(" ", "") in normalized_corpus.replace(" ", "")
        if " " not in normalized:
            return normalized in corpus_tokens
        return f" {normalized} " in f" {normalized_corpus} "

    categories: List[str] = []
    keywords: List[str] = []
    seen_keywords = set()
    for category, synonyms in get_ucs_keywords().items():
        if not (matches(category) or any(matches(synonym) for synonym in synonyms)):
            continue
        categories.append(str(category))
        for synonym in synonyms:
            rendered = str(synonym).strip()
            identity = rendered.casefold()
            if rendered and identity not in seen_keywords:
                seen_keywords.add(identity)
                keywords.append(rendered)
    return {
        "categories": categories,
        "keywords": keywords,
        # build_metadata_text consumes this field, so include both the UCS
        # labels and their searchable synonyms in a deterministic string.
        "search_text": " ".join([*categories, *keywords]),
    }


def _build_text_metadata_payload(
    project_id: str,
    file_uuid: str,
    source: Any,
    *,
    tags: Any = "[]",
    source_fingerprint: Optional[str] = None,
    folder_context: Optional[Sequence[Mapping[str, Any]]] = None,
) -> Dict[str, Any]:
    """Build the complete, project-scoped metadata document for text indexing."""
    file_path = str(_source_value(source, "file_path") or _source_value(source, "path") or "")
    filename = str(_source_value(source, "filename") or Path(file_path).name)
    parsed_name = str(_source_value(source, "parsed_name") or "")
    name_description = str(_source_value(source, "name_description") or "")
    ai_description = str(_source_value(source, "ai_description") or "")
    if not parsed_name or not name_description:
        stem = Path(filename).stem
        derived = " ".join(
            part for part in re.split(r"[_\-\s.]+", stem) if part
        )
        parsed_name = parsed_name or derived
        name_description = name_description or derived

    context = list(folder_context) if folder_context is not None else _load_logical_folder_context(project_id)
    logical = next(
        (
            item for item in context
            if item.get("user_folder_id")
            and canonical_path_is_within(
                file_path, str(item.get("folder_path") or "")
            )
        ),
        {},
    )
    logical_folder = str(logical.get("logical_folder") or "")
    description = str(logical.get("description") or "")
    metadata_tags = _source_value(source, "metadata_tags", {}) or {}
    ucs = _derive_ucs_metadata((
        filename,
        tags,
        metadata_tags,
        logical_folder,
        description,
        name_description,
    ))
    return {
        "file_id": file_uuid,
        "file_path": file_path,
        "filename": filename,
        "folder_path": _source_value(source, "folder_path", "") or str(Path(file_path).parent),
        "logical_folder": logical_folder,
        "logical_folder_id": logical.get("user_folder_id") or "",
        "description": description,
        "parsed_name": parsed_name,
        "name_description": name_description,
        "ai_description": ai_description,
        "metadata_tags": metadata_tags,
        "ucs_category": ucs["search_text"],
        "ucs_categories": ucs["categories"],
        "ucs_keywords": ucs["keywords"],
        "duration": float(_source_value(source, "duration", 0.0) or 0.0),
        "sample_rate": int(_source_value(source, "sample_rate", 0) or 0),
        "channels": int(_source_value(source, "channels", 0) or 0),
        "format": str(_source_value(source, "format") or Path(file_path).suffix.lower().lstrip(".")),
        "size": int(_source_value(source, "size", _source_value(source, "file_size", 0)) or 0),
        "tags": tags,
        "source_fingerprint": source_fingerprint,
        "project_id": project_id,
    }


def _get_active_audio_indexer(project_id: str):
    from core.index_lifecycle import get_active_audio_indexer

    return get_active_audio_indexer(get_db_manager(), project_id)


def _get_active_text_indexer(project_id: str):
    from core.index_lifecycle import get_active_text_indexer

    return get_active_text_indexer(get_db_manager(), project_id)


def _manifest_update_values(manifest: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "collection_name": manifest.get("collection"),
        "engine_fingerprint": manifest.get("engine_fingerprint"),
        "model_id": manifest.get("model_id"),
        "model_revision": manifest.get("model_revision"),
        "dimensions": manifest.get("dimensions"),
        "preprocessing_version": manifest.get("preprocessing_version"),
        "metric": manifest.get("metric") or "cosine",
        "state": "rebuild_required" if manifest.get("needs_rebuild") else "ready",
    }


async def _bump_project_index_revision(project_id: str) -> None:
    db_manager = get_db_manager()
    for kind, indexer in (
        ("audio_vector", _get_active_audio_indexer(project_id)),
        ("text_vector", _get_active_text_indexer(project_id)),
    ):
        db_manager.upsert_index_manifest(
            project_id,
            kind,
            **_manifest_update_values(indexer.get_manifest()),
            revision_increment=1,
        )
    try:
        await _get_project_searcher(project_id).clear_cache()
    except Exception as exc:
        logger.debug(f"索引版本已更新，旧搜索缓存将自然失效: {exc}")


def _find_mapping_by_path(
    mappings: Sequence[Mapping[str, Any]], folder_path: str
) -> Optional[Mapping[str, Any]]:
    target = canonicalize_path(folder_path)
    return next(
        (
            mapping for mapping in mappings
            if canonicalize_path(str(mapping.get("folder_path") or "")) == target
        ),
        None,
    )


def _invalidate_text_metadata_for_paths_locked(
    project_id: str,
    folder_paths: Sequence[str],
    background_tasks: BackgroundTasks,
) -> Dict[str, Any]:
    """Invalidate affected metadata and enqueue repair while caller holds the lock."""
    db_manager = get_db_manager()
    affected = db_manager.mark_text_artifacts_for_folders(
        project_id, folder_paths, "stale"
    )
    if not affected:
        return {"affected_files": 0, "reindex_job_id": None}

    db_manager.upsert_index_manifest(
        project_id,
        "text_vector",
        state="stale",
        revision_increment=1,
    )
    # Reset, rather than instantiate, the project-scoped search clients.  A
    # subsequent request will observe the new manifest revision in its cache
    # key while the active collection remains searchable during reconciliation.
    from core.search_engine import reset_optimized_searcher
    from core.ai_chat_service import reset_ai_chat_service

    reset_optimized_searcher(project_id)
    reset_ai_chat_service(project_id)
    job_id = db_manager.create_job(project_id, "index_reconcile", affected)
    background_tasks.add_task(
        _repair_index_task,
        job_id,
        project_id,
        ["text_vector"],
        "reconcile",
    )
    return {"affected_files": affected, "reindex_job_id": job_id}


async def _flush_vector_batch(
    pending: List[Tuple[str, str, Dict[str, Any], Optional[str]]],
    project_id: str,
) -> int:
    """Batch-encode audio vectors (one GPU forward per 32 files) and mark
    artifact state per file. ``pending`` items are
    (file_uuid, file_path, metadata, source_fingerprint)."""
    if not pending:
        return 0
    indexer = _get_active_audio_indexer(project_id)
    db_manager = get_db_manager()
    entries = [(file_path, file_uuid, _meta) for file_uuid, file_path, _meta, _fp in pending]
    try:
        ok_ids = await _run_model_work(indexer.add_audio_batch, entries)
    except Exception as exc:
        logger.warning(f"批量音频向量索引异常（{len(pending)} 条）: {exc}")
        for file_uuid, _path, _meta, source_fp in pending:
            db_manager.set_artifact_state(
                project_id, file_uuid, "audio_vector", "failed",
                source_fingerprint=source_fp,
                error_code="audio_index_failed", error_message=str(exc),
            )
        return 0
    ok_set = set(ok_ids)
    for file_uuid, _path, _meta, source_fp in pending:
        ok = file_uuid in ok_set
        db_manager.set_artifact_state(
            project_id, file_uuid, "audio_vector",
            "ready" if ok else "failed",
            source_fingerprint=source_fp,
            engine_fingerprint=(
                indexer.get_manifest().get("engine_fingerprint") if ok else None
            ),
            error_code=None if ok else "audio_index_failed",
            error_message=None if ok else "CLAP indexer returned false",
        )
    return len(ok_set)


async def _flush_text_batch(
    pending: List[Tuple[str, Any, str]],
    project_id: str,
    folder_context: Optional[Sequence[Mapping[str, Any]]],
) -> int:
    """Batch upsert metadata-text vectors (one API call per batch)."""
    if not pending:
        return 0
    db_manager = get_db_manager()
    indexer = _get_active_text_indexer(project_id)
    metadatas = []
    for file_uuid, audio_file, tags in pending:
        record = db_manager.get_file_by_uuid(file_uuid, project_id)
        source_fp = record.source_fingerprint if record else None
        metadatas.append(_build_text_metadata_payload(
            project_id, file_uuid, audio_file,
            tags=tags, source_fingerprint=source_fp, folder_context=folder_context,
        ))
    try:
        result = await indexer.upsert_metadata(metadatas)
        fingerprint = result.get("fingerprint")
        for file_uuid, _audio_file, _tags in pending:
            record = db_manager.get_file_by_uuid(file_uuid, project_id)
            db_manager.set_artifact_state(
                project_id, file_uuid, "text_vector", "ready",
                source_fingerprint=record.source_fingerprint if record else None,
                engine_fingerprint=fingerprint,
            )
        return result.get("indexed", 0)
    except Exception as exc:
        logger.warning(f"批量文本向量索引异常（{len(pending)} 条）: {exc}")
        for file_uuid, _audio_file, _tags in pending:
            record = db_manager.get_file_by_uuid(file_uuid, project_id)
            db_manager.set_artifact_state(
                project_id, file_uuid, "text_vector", "failed",
                source_fingerprint=record.source_fingerprint if record else None,
                error_code="text_index_failed", error_message=str(exc),
            )
        return 0


class _SkipWaveform(Exception):
    """大库导入时跳过波形计算（内部信号，不外抛）。"""


async def _scan_and_import_task(
    task_id: str,
    folder_path: str,
    recursive: bool,
    client_id: str,
    project_id: str,
    skip_existing: bool = False,
):
    if project_id in _projects_deleting:
        get_db_manager().update_job(
            task_id, state="cancelled", stage="project_deleting"
        )
        return
    async with _get_project_index_lock(project_id):
        if project_id in _projects_deleting or not get_db_manager().get_project(project_id):
            get_db_manager().update_job(
                task_id, state="cancelled", stage="project_deleting"
            )
            return
        await _scan_and_import_task_locked(
            task_id, folder_path, recursive, client_id, project_id, skip_existing
        )


async def _scan_and_import_task_locked(
    task_id: str,
    folder_path: str,
    recursive: bool,
    client_id: str,
    project_id: str,
    skip_existing: bool = False,
):
    """
    后台扫描导入任务

    执行流程：
    1. 扫描所有音频文件
    2. 检查文件是否已存在于数据库
    3. 对新文件计算波形峰值
    4. 写入 SQLite 数据库
    5. 通过 WebSocket 推送进度
    """
    from core.scanner import AudioScanner
    from core.audio_service import get_audio_service, AudioServiceError

    ws_manager = get_ws_manager()
    db_manager = get_db_manager()
    scanner = AudioScanner()
    audio_service = get_audio_service()

    logger.info(f"[SCAN_TASK] 任务ID: {task_id}, 文件夹: {folder_path}, 递归: {recursive}, 客户端: {client_id}, 工程: {project_id}")
    logger.info(f"[SCAN_TASK] ws_manager 连接数: {ws_manager.get_connection_count()}")
    logger.info(f"[SCAN_TASK] 活跃连接: {list(ws_manager.active_connections.keys())}")

    try:
        # 第一步：扫描所有文件
        logger.info(f"[SCAN_TASK] 发送扫描状态: 正在扫描文件...")
        await ws_manager.send_scan_status(
            client_id, task_id, "scanning", "正在扫描文件..."
        )
        logger.info(f"[SCAN_TASK] 扫描状态已发送，当前连接数: {ws_manager.get_connection_count()}")

        # Persist every supported path before probing it. A corrupt file is
        # still a durable library record with repairable failed artifacts.
        db_manager.update_job(task_id, state="running", stage="scanning")
        candidate_paths = await _run_audio_work(
            scanner.collect_audio_paths, folder_path, recursive
        )
        total = len(candidate_paths)
        db_manager.update_job(task_id, total=total)

        # 「只导入新文件」：必须在候选入库之前判定，否则准备阶段已经把记录写进去了。
        duplicate_pairs: set = set()
        if skip_existing:
            try:
                with db_manager.get_cursor() as cursor:
                    for row in cursor.execute(
                        "SELECT LOWER(filename), COALESCE(file_size,0) FROM files WHERE project_id=?",
                        (project_id,),
                    ):
                        duplicate_pairs.add((str(row[0]), int(row[1] or 0)))
                logger.info("[IMPORT] 只导入新文件模式：库里已有 %d 个文件名+大小组合", len(duplicate_pairs))
            except Exception as exc:
                logger.warning("[IMPORT] 读取重复集合失败，退化为全部导入: %s", exc)
                duplicate_pairs = set()
        duplicate_skipped = 0
        if duplicate_pairs:
            kept_paths, duplicate_skipped = _filter_duplicate_paths(candidate_paths, duplicate_pairs)
            logger.info(
                "[IMPORT] 准备阶段跳过重复 %d 个，待导入 %d 个", duplicate_skipped, len(kept_paths)
            )
            candidate_paths = kept_paths
            total = len(candidate_paths)
            db_manager.update_job(task_id, total=total)

        candidates: Dict[str, Dict[str, Any]] = {}
        added = 0
        # 立刻把阶段名切成「正在登记文件」：之前 job 的 stage 还是空的，
        # 前端只能显示保底文案「正在处理」，看着像卡死。
        db_manager.update_job(task_id, stage="preparing", total=total, processed=0)
        # 每个文件都要入库/探测，这一段是导入最慢的部分。
        # 之前这里从不更新 processed，前端只能看到"共 N 条"却一直没有进度，
        # 用户会以为卡死。现在按时间节流上报进度（每 0.5 秒一次）。
        import time as _time

        _last_report = 0.0
        for candidate_index, candidate_path in enumerate(candidate_paths):
            if ws_manager.is_task_cancelled(task_id):
                db_manager.update_job(
                    task_id,
                    state="cancelled",
                    stage="cancelled",
                    processed=candidate_index,
                )
                return
            candidate = await _prepare_import_candidate(
                str(candidate_path),
                project_id,
                scanner,
                audio_service,
                import_root=folder_path,
            )
            candidates[canonicalize_path(str(candidate_path))] = candidate
            if not candidate["existing"]:
                added += 1

            now = _time.monotonic()
            if now - _last_report >= 0.5 or candidate_index + 1 == total:
                _last_report = now
                db_manager.update_job(
                    task_id,
                    stage="preparing",
                    processed=candidate_index + 1,
                    total=total,
                )

        # Decode/probe only after SQLite owns the candidate set.
        # 注意：这里**不能**把 processed 直接写成 total ——一进解码阶段就显示 100%，
        # 用户以为卡住了（B1）。保持已完成的候选数，只换阶段名。
        # 进解码阶段时把 processed 归零：之前写成 total 会让进度条一进去就 100%，
        # 而这一步其实要读完 6 万个文件的元数据，看着就像卡死。
        # 大库（≥2000）不逐个 probe：打开 6.5 万个音频要几十分钟，
        # 而时长可以随知识包一起进来、波形交给后台延迟补。
        # 小库仍然 probe，保证「导完就能看到时长」。
        probe_inline = total < 2000
        db_manager.update_job(task_id, stage="decoding", total=total, processed=0)
        audio_files, folder_structure = await _run_audio_work(
            scanner.scan_with_structure, folder_path, recursive, probe_inline
        )
        if duplicate_skipped:
            audio_files = [
                item for item in audio_files
                if canonicalize_path(item.path) in candidates
            ]
        decoded_keys = {canonicalize_path(item.path) for item in audio_files}
        probe_failures = [
            candidate for key, candidate in candidates.items() if key not in decoded_keys
        ]
        logger.info(
            f"[SCAN_TASK] 扫描完成，候选 {total} 个，"
            f"可解码 {len(audio_files)} 个，失败 {len(probe_failures)} 个"
        )

        # 发送扫描统计日志到前端
        await ws_manager.send_scan_log(
            client_id, task_id, 'info',
            f"扫描完成统计: 找到 {total} 个音频文件",
            {
                'total': total,
                'decodable': len(audio_files),
                'failed': len(probe_failures),
                'folder_path': folder_path,
            }
        )

        # 发送文件夹结构到前端
        await ws_manager.send_folder_structure(
            client_id, task_id, folder_structure.model_dump()
        )

        # 创建导入文件夹映射记录（未分类）
        try:
            from core.scanner import FolderNode

            def collect_folder_paths(node: FolderNode, paths: list):
                """递归收集所有文件夹路径"""
                if node.path:
                    paths.append(node.path)
                for child in node.children:
                    collect_folder_paths(child, paths)

            folder_paths = []
            collect_folder_paths(folder_structure, folder_paths)

            # 为每个文件夹创建映射记录（未分类，user_folder_id 为 None）
            for folder_path in folder_paths:
                db_manager.add_imported_folder_mapping(
                    project_id=project_id,
                    folder_path=folder_path,
                    user_folder_id=None,
                    folder_name=Path(folder_path).name
                )

            logger.info(f"[SCAN_TASK] 创建了 {len(folder_paths)} 个文件夹映射记录")
        except Exception as e:
            logger.warning(f"[SCAN_TASK] 创建文件夹映射记录失败: {e}")

        # Use one immutable mapping snapshot for this locked import.  Nested
        # mappings are already ordered longest-first by the helper.
        folder_context = _load_logical_folder_context(project_id)

        if total == 0:
            await ws_manager.send_scan_complete(
                client_id, task_id, 0, 0, 0, "未找到音频文件"
            )
            ws_manager.unregister_task(task_id)
            db_manager.update_job(task_id, state="completed", stage="done", processed=0)
            return

        logger.info(f"开始导入 {total} 个文件到 SQLite")

        # 第二步：逐个处理文件
        skipped = 0
        indexed = 0
        # 批量向量索引积攒队列（每满 32 条批量 GPU 编码 / 批量 API 调用）
        vector_pending: List[Tuple[str, str, Dict[str, Any], Optional[str]]] = []
        text_pending: List[Tuple[str, Any, str]] = []

        # 大批量导入：向量/文本索引整批交给后台对账，导入只负责入库 + 波形。
        # 逐批算 CLAP/BGE 会让导入慢到 250ms/文件（7 万条要好几个小时）。
        # 导入阶段不再逐条算 CLAP/BGE：大库会卡在进度框里几十分钟。
        # 现在导入只写库 + 波形，向量交给导入完成后的后台索引任务。
        defer_vectors = True if total >= 1 else False
        if defer_vectors:
            logger.info("[IMPORT] 文件数 %d 超过 %d，导入阶段跳过向量计算，交给后台批量处理",
                        total, IMPORT_INLINE_INDEX_LIMIT)

        _ws_loop_start = 0.0
        # M11 批量提交：大库导入把写库攒成一个事务，每 200 条落盘一次。
        # 前提是所有写都走同一个单线程 executor（同一连接），否则就是 r15 的死锁。
        _bulk_commit = not probe_inline
        if _bulk_commit:
            await _run_db_work(db_manager.begin_batch)
        for i, audio_file in enumerate(audio_files):
            _iter_start = time.monotonic()
            # 检查是否取消
            if ws_manager.is_task_cancelled(task_id):
                await ws_manager.send_scan_complete(
                    client_id, task_id, total, added, i - added,
                    "用户取消"
                )
                ws_manager.unregister_task(task_id)
                if _bulk_commit:
                    await _run_db_work(db_manager.end_batch)
                db_manager.update_job(
                    task_id, state="cancelled", stage="cancelled", processed=i
                )
                return

            current_file = Path(audio_file.path).name
            progress_pct = int((i / total) * 100)

            # 发送进度 - 扫描阶段 (0-40%)
            await ws_manager.send_scan_progress(
                client_id, task_id, i, total, current_file, "scanning",
                progress=int(progress_pct * 0.4)
            )

            # Existing metadata is not sufficient evidence that waveform/vector
            # artifacts are healthy. Reconcile it instead of permanently skipping.
            candidate = candidates[canonicalize_path(audio_file.path)]
            existing_record = candidate["existing"]

            # 同名同大小且不是同一条记录 → 视为重复，跳过
            if skip_existing and duplicate_pairs and not existing_record:
                pair = (audio_file.filename.lower(), int(getattr(audio_file, "size", 0) or 0))
                if pair in duplicate_pairs:
                    duplicate_skipped += 1
                    if duplicate_skipped <= 5:
                        logger.info("[IMPORT] 跳过重复文件: %s", audio_file.filename)
                    await ws_manager.send_scan_progress(
                        client_id, task_id, i, total, current_file, "skipped",
                        progress=int(40 + progress_pct * 0.3),
                    )
                    continue

            # 发送进度 - 分析阶段 (40-70%)
            await ws_manager.send_scan_progress(
                client_id, task_id, i, total, current_file, "analyzing",
                progress=int(40 + progress_pct * 0.3)
            )

            # 计算波形峰值
            peaks_json = None
            waveform_fingerprint = None
            waveform_version = 0
            source_fingerprint = None
            waveform_error = None
            try:
                # 大库导入不算波形：每个文件都要解码整段音频，6.5 万条能拖一两个小时。
                # 大羽音效库的做法就是「导入只登记，时长/波形后台补」，这里对齐它。
                if not probe_inline:
                    raise _SkipWaveform()
                source_fp = await _run_audio_work(
                    audio_service.fingerprint, audio_file.path
                )
                source_fingerprint = source_fp.source_key
                cached_is_current = bool(
                    existing_record
                    and existing_record.get_peaks()
                    and existing_record.source_fingerprint == source_fingerprint
                    and str(existing_record.waveform_version) == str(source_fp.waveform_version)
                )
                if not cached_is_current:
                    waveform = await _run_audio_work(
                        audio_service.waveform, audio_file.path
                    )
                    peaks_json = serialize_peaks(waveform.peaks)
                    waveform_fingerprint = waveform.fingerprint.key
                    waveform_version = int(waveform.fingerprint.waveform_version)
                else:
                    skipped += 1
            except _SkipWaveform:
                pass
            except AudioServiceError as e:
                logger.warning(f"计算波形失败 {audio_file.path}: {e.message}")
                waveform_error = e

            # 发送进度 - 保存到数据库阶段 (70-85%)
            await ws_manager.send_scan_progress(
                client_id, task_id, i, total, current_file, "saving",
                progress=int(70 + progress_pct * 0.15)
            )

            _t_write_start = time.monotonic()
            # 写入数据库（使用当前工程ID）
            record = AudioFileRecord(
                path=audio_file.path,
                filename=audio_file.filename,
                duration=audio_file.duration,
                sample_rate=audio_file.sample_rate,
                channels=audio_file.channels,
                file_size=audio_file.size,
                peaks_json=peaks_json,
                tags='[]',
                source_fingerprint=source_fingerprint,
                waveform_fingerprint=waveform_fingerprint,
                waveform_version=waveform_version,
            )
            file_uuid = await _run_db_work(
                db_manager.upsert_file, record, project_id
            )
            if file_uuid:
                if waveform_error:
                    await _run_db_work(
                        db_manager.set_artifact_state,
                        project_id,
                        file_uuid,
                        "waveform",
                        "failed",
                        source_fingerprint=source_fingerprint,
                        error_code=waveform_error.code,
                        error_message=waveform_error.message,
                    )
                if added and (i + 1) % 10 == 0:
                    logger.info(f"[SCAN_TASK] 已添加 {added} 个文件，当前: {current_file}")

                # 发送进度 - 向量索引阶段 (85-100%)
                await ws_manager.send_scan_progress(
                    client_id, task_id, i, total, current_file, "indexing",
                    progress=int(85 + progress_pct * 0.15)
                )

                try:
                    if is_embedder_available() and not defer_vectors:
                        vector_pending.append((
                            file_uuid,
                            audio_file.path,
                            {
                                "filename": audio_file.filename,
                                "duration": audio_file.duration,
                                "sample_rate": audio_file.sample_rate,
                                "channels": audio_file.channels,
                                "format": audio_file.format,
                                "size": audio_file.size,
                                "project_id": project_id,
                                "file_id": file_uuid,
                            },
                            source_fingerprint,
                        ))
                        if len(vector_pending) >= 32:
                            indexed += await _flush_vector_batch(vector_pending, project_id)
                            vector_pending = []
                    elif defer_vectors:
                        await _run_db_work(
                            db_manager.set_artifact_state,
                            project_id, file_uuid, "audio_vector", "pending",
                            source_fingerprint=source_fingerprint,
                        )
                except Exception as e:
                    logger.warning(f"生成语义索引失败 {audio_file.path}: {e}")
                    await _run_db_work(
                        db_manager.set_artifact_state,
                        project_id, file_uuid, "audio_vector", "failed",
                        error_code="audio_index_failed", error_message=str(e),
                    )
                if defer_vectors:
                    await _run_db_work(
                        db_manager.set_artifact_state,
                        project_id, file_uuid, "text_vector", "pending",
                        source_fingerprint=source_fingerprint,
                    )
                else:
                    text_pending.append((file_uuid, audio_file, existing_record.tags if existing_record else "[]"))
                    if len(text_pending) >= 32:
                        await _flush_text_batch(text_pending, project_id, folder_context)
                        text_pending = []
            _t_before_job = time.monotonic()
            if _bulk_commit:
                # 批量模式下当前连接持有写事务，主线程直接写会等锁；
                # 每 20 条报一次进度就够了（前端 2 秒轮询一次）。
                if (i + 1) % 20 == 0:
                    await _run_db_work(
                        db_manager.update_job, task_id,
                        processed=i + 1, stage="indexing",
                    )
                if (i + 1) % 200 == 0:
                    await _run_db_work(db_manager.flush_batch)
            else:
                db_manager.update_job(task_id, processed=i + 1, stage="indexing")
            if os.getenv("ECHOMIND_IMPORT_PROFILE") == "1" and i < 40:
                logger.info(
                    "[IMPORT_PROFILE] %s iter=%.0fms write=%.0fms job=%.0fms",
                    audio_file.filename,
                    (time.monotonic() - _iter_start) * 1000,
                    (_t_before_job - _t_write_start) * 1000,
                    (time.monotonic() - _t_before_job) * 1000,
                )

        if defer_vectors:
            try:
                await asyncio.sleep(1.0)
                if getattr(config, "AUTO_INDEX_AFTER_IMPORT", False):
                    _schedule_project_reconcile(project_id, ("audio_vector", "text_vector"), reason="bulk_import")
                    logger.info("[IMPORT] 已调度后台批量索引")
                else:
                    logger.info(
                        "[IMPORT] 向量索引已暂停（%d 个文件待处理）：先导描述包，"
                        "再分别修复音频/文本向量",
                        total,
                    )
                _schedule_waveform_after_import(project_id)
            except Exception as exc:
                logger.debug("调度批量索引失败: %s", exc)

        # 批量提交收尾：最后不足 200 条的那批落盘（正常路径）
        if _bulk_commit:
            await _run_db_work(db_manager.end_batch)

        # 循环结束：flush 剩余的批量向量/文本索引
        if vector_pending:
            indexed += await _flush_vector_batch(vector_pending, project_id)
            vector_pending = []
        if text_pending:
            await _flush_text_batch(text_pending, project_id, folder_context)
            text_pending = []

        for failure_index, candidate in enumerate(probe_failures, start=len(audio_files)):
            if ws_manager.is_task_cancelled(task_id):
                if _bulk_commit:
                    await _run_db_work(db_manager.end_batch)
                db_manager.update_job(
                    task_id,
                    state="cancelled",
                    stage="cancelled",
                    processed=failure_index,
                )
                return
            await _record_probe_failure(
                project_id, candidate, folder_context=folder_context
            )
            db_manager.update_job(
                task_id,
                processed=failure_index + 1,
                stage="failed_item",
            )
            await ws_manager.send_scan_progress(
                client_id,
                task_id,
                failure_index + 1,
                total,
                candidate["audio_file"].filename,
                "failed",
                progress=int(((failure_index + 1) / total) * 100),
            )

        await _bump_project_index_revision(project_id)
        if duplicate_skipped:
            logger.info(f"其中 {duplicate_skipped} 个因同名同大小已在库中而跳过")
        await ws_manager.send_scan_complete(
            client_id, task_id, total, added, skipped + duplicate_skipped,
            "已跳过重复文件" if duplicate_skipped else None,
        )
        ws_manager.unregister_task(task_id)
        db_manager.update_job(
            task_id,
            state="completed",
            stage="done",
            processed=total,
            error_message=(
                f"{len(probe_failures)} files failed to decode"
                if probe_failures else None
            ),
        )
        logger.info(f"导入完成: 新增 {added} 个文件，跳过 {skipped} 个")

        # 导入后只补波形（便宜、不占模型），两种向量留给用户手动跑：
        # 先把描述包导入，再跑文本向量，否则会白算 3 万条描述（B17/B10）。
        # 以前这里排的是 audio_vector + text_vector，界面却提示「索引已暂停」，
        # 行为和提示互相矛盾。
        if added:
            # 导入完成后立刻在后台补时长（只读头，6.5 万条约 3 分钟，不挡界面）。
            # 波形仍然延迟补：那要整段解码，跟知识包抢写锁，没必要抢跑。
            await _bump_project_index_revision(project_id)
            try:
                asyncio.create_task(_backfill_durations(project_id))
            except Exception as exc:
                logger.debug("[Duration] 调度失败: %s", exc)
            _schedule_waveform_after_import(project_id)

    except Exception as e:
        # 打完整堆栈：11-01 19:1x 那次只留了一行「Set changed size during iteration」，
        # 定位不到是哪段循环，查了半天。
        logger.exception(f"扫描导入失败: {e}")
        try:
            await _run_db_work(db_manager.end_batch)
        except Exception:
            pass
        db_manager.update_job(
            task_id, state="failed", stage="failed",
            error_code="import_failed", error_message=str(e),
        )
        await ws_manager.send_scan_error(client_id, task_id, str(e))
        ws_manager.unregister_task(task_id)


# ==================== SQLite 数据库 API ====================

# ==================== 声音配方（本地分层合成） ====================

_RECIPE_CACHE: Dict[str, Any] = {}
_RECIPE_DEFS = [
    {
        "id": "amb_wind",
        "synth": "wind",
        "name": "风与气流",
        "category": "环境音",
        "mode": "env",
        "labels": ["远处 · 微风", "远处 · 强风", "近处 · 微风", "近处 · 强风"],
        "queries": [
            {"layer": "base", "label": "柔风底声", "q": "风", "prob": 1.0, "gain_db": -8.0,
             "trim_seconds": 1.6, "strength_gain": 3.0, "require": ["风"]},
            {"layer": "gust", "label": "阵风细节", "q": "阵风", "prob": 0.25, "gain_db": -12.0,
             "trim_seconds": 1.2, "strength_gain": 4.0, "prob_min": 0.15, "prob_max": 0.8,
             "require": ["阵风", "风"]},
            {"layer": "strong", "label": "强风气流", "q": "大风", "prob": 0.2, "gain_db": -10.0,
             "trim_seconds": 1.4, "strength_gain": 9.0, "prob_min": 0.08, "prob_max": 0.9,
             "require": ["大风", "呼啸", "风"]},
            {"layer": "accent", "label": "点缀音", "q": "树叶", "prob": 0.08, "gain_db": -16.0,
             "trim_seconds": 0.6, "prob_min": 0.03, "prob_max": 0.35,
             "require": ["树叶", "沙沙"]},
        ],
    },
    {
        "id": "amb_rain",
        "synth": "rain",
        "name": "雨天",
        "category": "环境音",
        "mode": "env",
        "labels": ["远处 · 细雨", "远处 · 暴雨", "近处 · 细雨", "近处 · 暴雨"],
        "queries": [
            {"layer": "base", "label": "雨声底噪", "q": "雨", "prob": 1.0, "gain_db": -8.0,
             "trim_seconds": 2.0, "strength_gain": 3.0, "require": ["雨"]},
            {"layer": "gust", "label": "雨点细节", "q": "雨滴", "prob": 0.4, "gain_db": -14.0,
             "trim_seconds": 1.2, "prob_min": 0.2, "prob_max": 0.9, "require": ["雨滴", "雨"]},
            {"layer": "strong", "label": "雷声", "q": "雷", "prob": 0.12, "gain_db": -8.0,
             "trim_seconds": 2.0, "strength_gain": 6.0, "prob_min": 0.02, "prob_max": 0.35,
             "require": ["雷"]},
        ],
    },
    {
        "id": "amb_forest",
        "synth": "forest",
        "name": "林间鸟鸣",
        "category": "环境音",
        "mode": "env",
        "labels": ["远处 · 稀疏鸟鸣", "远处 · 密集鸟鸣", "近处 · 稀疏鸟鸣", "近处 · 密集鸟鸣"],
        "queries": [
            {"layer": "base", "label": "林间底噪", "q": "树林", "prob": 1.0, "gain_db": -10.0,
             "trim_seconds": 2.0, "strength_gain": 2.0, "require": ["树林", "森林"]},
            {"layer": "gust", "label": "鸟鸣", "q": "鸟叫", "prob": 0.5, "gain_db": -10.0,
             "trim_seconds": 1.2, "prob_min": 0.15, "prob_max": 0.95, "require": ["鸟"]},
            {"layer": "strong", "label": "虫声", "q": "虫鸣", "prob": 0.3, "gain_db": -14.0,
             "trim_seconds": 1.2, "prob_min": 0.05, "prob_max": 0.6, "require": ["虫"]},
        ],
    },
    {
        "id": "amb_sea",
        "synth": "sea",
        "name": "海边浪潮",
        "category": "环境音",
        "mode": "env",
        "labels": ["远处 · 平静", "远处 · 巨浪", "近处 · 平静", "近处 · 巨浪"],
        "queries": [
            {"layer": "base", "label": "海浪底声", "q": "海浪", "prob": 1.0, "gain_db": -8.0,
             "trim_seconds": 2.4, "strength_gain": 4.0, "require": ["海浪", "海"]},
            {"layer": "gust", "label": "浪花细节", "q": "浪花", "prob": 0.45, "gain_db": -12.0,
             "trim_seconds": 1.2, "prob_min": 0.15, "prob_max": 0.9, "require": ["浪花", "海水"]},
            {"layer": "strong", "label": "海风", "q": "海风", "prob": 0.2, "gain_db": -14.0,
             "trim_seconds": 1.4, "strength_gain": 5.0, "prob_min": 0.05, "prob_max": 0.5, "require": ["海风"]},
        ],
    },
    {
        "id": "amb_fire",
        "synth": "fire",
        "name": "篝火燃烧",
        "category": "环境音",
        "mode": "env",
        "labels": ["远处 · 小火", "远处 · 大火", "近处 · 小火", "近处 · 大火"],
        "queries": [
            {"layer": "base", "label": "火焰底声", "q": "火", "prob": 1.0, "gain_db": -10.0,
             "trim_seconds": 2.0, "strength_gain": 3.0, "require": ["火"]},
            {"layer": "gust", "label": "噼啪细节", "q": "噼啪", "prob": 0.5, "gain_db": -12.0,
             "trim_seconds": 0.6, "prob_min": 0.15, "prob_max": 0.9, "require": ["噼啪", "燃烧"]},
        ],
    },
    {
        "id": "footstep_wood",
        "name": "木板脚步",
        "category": "脚步",
        "queries": [
            {"layer": "step", "q": "脚步", "prob": 1.0, "gain_db": 0.0, "pitch_span": 0.02,
             "trim_seconds": 0.55, "require": ["脚步", "步", "footstep"]},
        ],
    },
    {
        "id": "footstep_concrete",
        "name": "水泥脚步",
        "category": "脚步",
        "queries": [
            {"layer": "step", "q": "脚步", "prob": 1.0, "pitch_span": 0.02,
             "trim_seconds": 0.55, "require": ["脚步", "步", "footstep"]},
        ],
    },
    {
        "id": "door_wood",
        "name": "木门开关",
        "category": "门与开关",
        "queries": [
            {"layer": "open", "q": "开门", "prob": 1.0, "pitch_span": 0.04, "trim_seconds": 2.2,
             "require": ["开门", "门"]},
            {"layer": "latch", "q": "咔哒", "prob": 0.25, "gain_db": -14.0, "offset_ms": [120, 320],
             "trim_seconds": 0.5, "require": ["咔哒", "锁"]},
        ],
    },
]


def _get_recipe(recipe_id: str):
    from core.sound_recipe import build_from_library

    if recipe_id in _RECIPE_CACHE:
        return _RECIPE_CACHE[recipe_id]
    spec = next((d for d in _RECIPE_DEFS if d["id"] == recipe_id), None)
    if not spec:
        return None
    if spec.get("synth"):
        try:
            import threading as _threading

            from core.noise_ambience import warmup as _warmup

            _threading.Thread(target=_warmup, daemon=True).start()
        except Exception:
            pass

    recipe = build_from_library(
        spec["id"], spec["name"], spec["category"], spec["queries"],
        mode=spec.get("mode", "step"),
        synth=spec.get("synth", ""),
    )
    _RECIPE_CACHE[recipe_id] = recipe
    return recipe


@app.get("/api/v1/recipes")
async def list_recipes():
    """列出可用的声音配方（每层样本从用户自己的音效库自动组装）。"""
    _RECIPE_CACHE.clear()
    result = []
    for spec in _RECIPE_DEFS:
        recipe = _get_recipe(spec["id"])
        info = recipe.to_dict() if recipe else {"id": spec["id"], "name": spec["name"], "category": spec["category"], "layers": []}
        info["labels"] = spec.get("labels") or []
        info["usable"] = bool(recipe and (recipe.layers or recipe.synth))
        result.append(info)
    return {"success": True, "recipes": result}


def _serve_recipe_audio(samples) -> Dict[str, Any]:
    import tempfile
    from core.sound_recipe import to_wav_bytes

    wav = to_wav_bytes(samples)
    directory = Path(tempfile.gettempdir()) / "echomind_recipe"
    directory.mkdir(parents=True, exist_ok=True)
    name = f"recipe_{uuid.uuid4().hex[:10]}.wav"
    path = directory / name
    path.write_bytes(wav)
    return {
        "url": f"/api/v1/temp-audio/recipe/{name}",
        "file_path": str(path),
        "duration": round(len(samples) / 48000.0, 3),
        "bytes": len(wav),
    }


@app.get("/api/v1/temp-audio/recipe/{name}")
async def serve_recipe_audio(name: str):
    """把临时生成的配方音频回传给界面试听。"""
    from fastapi.responses import FileResponse
    import tempfile
    import re

    if not re.fullmatch(r"recipe_[0-9a-f]{10}\.wav", name):
        raise HTTPException(status_code=400, detail="非法文件名")
    path = Path(tempfile.gettempdir()) / "echomind_recipe" / name
    if not path.exists():
        raise HTTPException(status_code=404, detail="音频不存在")
    return FileResponse(str(path), media_type="audio/wav")


@app.get("/api/v1/temp-audio/stems/{name}")
async def serve_stem_audio(name: str):
    """回传音轨；带上 CORS 头，方便前端用 WebAudio/audio 标签播放。"""
    from fastapi.responses import FileResponse
    from core.noise_ambience import is_servable_stem_name

    if not is_servable_stem_name(name):
        raise HTTPException(status_code=400, detail="非法文件名")
    path = Path(tempfile.gettempdir()) / "echomind_stems" / name
    if not path.exists():
        raise HTTPException(status_code=404, detail="音轨不存在")
    return FileResponse(str(path), media_type="audio/wav", headers={"Access-Control-Allow-Origin": "*"})


def _wav_duration(audio_bytes: bytes) -> float:
    """从 WAV bytes 读时长（标准化后重新算一次，别沿用编码前的值）。"""
    import io as _io
    import wave as _wave

    try:
        with _wave.open(_io.BytesIO(audio_bytes), "rb") as reader:
            rate = reader.getframerate() or 0
            frames = reader.getnframes() or 0
            if rate > 0:
                return frames / float(rate)
    except Exception:
        return 0.0
    return 0.0


async def _regenerate_file_description(project_id: str, record: Any) -> bool:
    """只重生成一个文件的一句话描述（不动音频向量、不动标签）。

    注意 record 是 AudioFileRecord（dataclass），只能取属性，不能 .get()。
    """
    from core.llm_client import get_llm_client

    client = get_llm_client()
    if not getattr(client, "is_available", True):
        return False
    filename = str(
        getattr(record, "filename", "")
        or Path(str(getattr(record, "path", "") or "")).name
    )
    system = (
        "你是音效库管理员。只输出最终的一句话描述，"
        "不要分析、不要解释、不要复述任务。"
    )
    user = (
        "用一句简体中文（不超过25字）描述这个音效的声音内容。"
        "只输出这句话本身，不要引号、不要思考过程。\n"
        f"文件名：{filename}"
    )
    try:
        chunks: List[str] = []
        async for chunk in client.chat(
            messages=[{"role": "user", "content": user}],
            system_prompt=system,
            temperature=0.3,
            max_tokens=800,
            stream=False,
        ):
            if isinstance(chunk, dict) and chunk.get("type") == "content":
                chunks.append(str(chunk.get("content") or ""))
        text = "".join(chunks).strip().strip('"\'“”‘’《》').strip()
        text = text.splitlines()[0].strip() if text else ""
        if not text or len(text) > 60:
            logger.warning("重生成描述内容异常 %s: %.40s", filename, text)
            return False
        return bool(
            get_db_manager().update_ai_description(
                str(getattr(record, "path", "") or ""), text, project_id
            )
        )
    except Exception as exc:
        logger.warning("重生成描述失败 %s: %s", filename, exc)
        return False


# ==================== 批量重命名 ====================

# ==================== 收藏 + 重复检测 ====================

_hash_task_running = False

DUPLICATE_BACKUP_DIRNAME = "duplicate-backups"


def _duplicate_backup_root() -> Path:
    """备份清单和副本都放在用户数据目录下，不和音效库混在一起。"""
    return Path(config.get_user_data_dir()) / DUPLICATE_BACKUP_DIRNAME


def _write_backup_manifest(entries, action: str, target_dir: str) -> Path:
    import json as _json
    import time as _time

    root = _duplicate_backup_root()
    (root / "manifests").mkdir(parents=True, exist_ok=True)
    stamp = _time.strftime("%Y%m%d-%H%M%S")
    manifest = root / "manifests" / f"{stamp}-{action}.json"
    index = 1
    while manifest.exists():
        manifest = root / "manifests" / f"{stamp}-{action}-{index}.json"
        index += 1
    manifest.write_text(
        _json.dumps(
            {
                "created_at": _time.strftime("%Y-%m-%dT%H:%M:%S"),
                "action": action,
                "target_dir": target_dir,
                "entries": entries,
            },
            ensure_ascii=False,
            indent=1,
        ),
        encoding="utf-8",
    )
    return manifest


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

        while not _shutting_down:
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

@app.get("/api/v1/index/hash")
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


@app.post("/api/v1/index/hash")
async def start_hash_backfill(background_tasks: BackgroundTasks, project_id: str = Query(default="default")):
    """手动触发哈希补算（导入完成后、或想立刻查重时调用）。"""
    if _hash_task_running:
        return {"success": True, "already_running": True}
    background_tasks.add_task(_run_hash_backfill, project_id)
    return {"success": True, "started": True}




GENERIC_FOLDER_NAMES = {"音效", "音效素材", "音效库", "声音", "音频", "新文件夹", "新建文件夹", "下载"}


def _folder_tag_name(path: str) -> str:
    """从文件路径推出一个可读的分类标签（目录名）。"""
    from pathlib import Path as _Path

    parts = [p for p in _Path(str(path)).parent.parts if p]
    for name in reversed(parts):
        cleaned = name.strip().strip('[]【】()（）')
        if not cleaned or cleaned in GENERIC_FOLDER_NAMES:
            continue
        if cleaned.replace(' ', '').replace('-', '').replace('_', '').isdigit():
            continue
        return cleaned[:24]
    return ""


# ==================== 转码 / 损坏文件修复 ====================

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





@app.get("/api/v1/tts/status")
async def tts_status():
    from core import tts

    return {"success": True, **(await asyncio.to_thread(tts.status))}


async def _cleanup_vectors_after_delete(project_id: str, items) -> None:
    """后台清理已删除记录的向量；失败只记日志，避免影响用户体验。"""
    try:
        await asyncio.sleep(0.5)
        audio_removed = 0
        text_removed = 0
        for path, file_uuid in items:
            try:
                await _run_model_work(
                    _get_active_audio_indexer(project_id).remove_audio, path, file_uuid
                )
                audio_removed += 1
            except Exception as exc:
                logger.debug("[批量删除] 音频向量清理失败 %s: %s", path, exc)
            try:
                await _run_model_work(
                    _get_active_text_indexer(project_id).remove, file_id=file_uuid
                )
                text_removed += 1
            except Exception as exc:
                logger.debug("[批量删除] 文本向量清理失败 %s: %s", file_uuid, exc)
        logger.info(
            "[批量删除] 向量清理完成：音频 %d/%d，文本 %d/%d",
            audio_removed, len(items), text_removed, len(items),
        )
    except Exception as exc:
        logger.warning("[批量删除] 向量清理任务失败: %s", exc)


# ==================== 声音克隆 ====================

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


@app.get("/api/v1/voice/profiles")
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


@app.get("/api/v1/voice/omnivoice/status")
async def voice_omnivoice_status():
    """内置 OmniVoice 引擎：权重在不在、worker 能不能起。"""
    from core import omnivoice_local

    state = await asyncio.to_thread(omnivoice_local.weights_state)
    return {"success": True, **state}


@app.post("/api/v1/voice/omnivoice/download")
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


@app.post("/api/v1/voice/clone")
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


@app.post("/api/v1/voice/speak")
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


@app.patch("/api/v1/voice/profiles/{profile_id}")
async def voice_update_profile(profile_id: str, payload: VoiceProfilePatch):
    from core.voice_clone import update_profile

    updated = update_profile(profile_id, payload.name, payload.ref_text)
    if not updated:
        raise HTTPException(status_code=404, detail="音色不存在")
    return {"success": True, "profile": updated}


@app.delete("/api/v1/voice/profiles/{profile_id}")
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


@app.post("/api/v1/voice/export")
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
    return {"success": True, "path": str(dest), "size": dest.stat().st_size}


@app.post("/api/v1/voice/save-to-library")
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

    job_id = db_manager.create_job(project_id, "file_import", 1)
    client_id = "default"
    try:
        get_ws_manager().register_task(job_id, client_id)
    except Exception:
        pass
    background_tasks.add_task(
        _import_selected_files_task,
        job_id,
        [str(target)],
        project_id,
        client_id,
    )
    logger.info("[克隆] 已复制进素材库 %s，入库任务 %s", target, job_id)
    return {
        "success": True,
        "path": str(target),
        "job_id": job_id,
        "library_root": str(library_root),
    }

# ==================== 效果器（混响） ====================

# ==================== 多声道 ====================

# ==================== 倒放 ====================

# ==================== 皮肤 / 主题包 ====================

class SkinImportRequest(BaseModel):
    path: str


@app.get("/api/v1/skins")
async def list_skins_endpoint():
    """列出内置 + 用户导入的皮肤。"""
    from core.skins import list_skins

    items = await asyncio.to_thread(list_skins)
    return {"success": True, "skins": items, "total": len(items)}


@app.post("/api/v1/skins/import")
async def import_skin_endpoint(payload: SkinImportRequest):
    """把用户选的皮肤文件夹复制到 skins 目录。"""
    from core.skins import import_skin

    try:
        skin = await asyncio.to_thread(import_skin, payload.path)
        return {"success": True, "skin": skin}
    except ValueError as exc:
        raise SoundBotAPIError("invalid_skin", str(exc), status_code=400)
    except Exception as exc:
        logger.error("导入皮肤失败: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))


@app.delete("/api/v1/skins/{skin_id}")
async def delete_skin_endpoint(skin_id: str):
    from core.skins import delete_skin

    try:
        removed = await asyncio.to_thread(delete_skin, skin_id)
        if not removed:
            raise SoundBotAPIError("skin_not_found", "皮肤不存在", status_code=404)
        return {"success": True}
    except ValueError as exc:
        raise SoundBotAPIError("builtin_skin", str(exc), status_code=400)


# ==================== 去人声（中置声道消除） ====================

# ==================== AI 分轨（Demucs） ====================

def _stems_staging_root() -> Path:
    """分轨产物先落在这里，由用户决定要不要、放到哪。"""
    root = Path(tempfile.gettempdir()) / 'echomind-stems'
    root.mkdir(parents=True, exist_ok=True)
    return root


@app.post("/api/v1/transcode")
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


@app.post("/api/v1/transcode/scan-broken")
async def scan_broken_files(project_id: str = Query(default="default")):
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




# ==================== P3：中文文本向量（BGE-M3） ====================

@app.get("/api/v1/embed/status")
async def embed_status():
    from core import zh_embedder

    return {"success": True, **zh_embedder.status()}


@app.post("/api/v1/embed/rebuild")
async def embed_rebuild(payload: Dict[str, Any] = None):
    """后台重建中文文本向量索引（可传 limit 先小规模验证）。"""
    from core import zh_text_index

    limit = (payload or {}).get("limit")
    limit = int(limit) if limit else None
    state = zh_text_index.start_async(limit=limit)
    return {"success": True, **state}


@app.get("/api/v1/embed/rebuild/status")
async def embed_rebuild_status():
    from core import zh_text_index

    return {"success": True, **zh_text_index.status()}


@app.post("/api/v1/embed/preview")
async def embed_preview(payload: Dict[str, Any]):
    """调试用：给几段文本，返回向量维度与两两相似度（验证模型可用）。"""
    from core import zh_embedder

    texts = [str(t) for t in (payload.get("texts") or [])]
    if not texts:
        raise HTTPException(status_code=422, detail="texts 不能为空")
    vectors = await asyncio.to_thread(zh_embedder.encode, texts)
    if vectors is None:
        raise HTTPException(status_code=503, detail="BGE-M3 模型未就绪")
    matrix = np.asarray(vectors, dtype=np.float32)
    sims = (matrix @ matrix.T).round(3).tolist()
    return {
        "success": True,
        "dim": int(matrix.shape[1]),
        "count": int(matrix.shape[0]),
        "similarity": sims,
    }


# ==================== M4：标签双层（scene / attr） ====================

def _assert_safe_delete_target(path: str, stats: Dict[str, Any]) -> Path:
    """删除源文件前的硬性护栏。

    必须挡住：盘符根目录、程序目录、用户数据目录、以及任何"库里没有文件"的
    目录 —— 后者通常说明前端传错了路径（真实事故：误传库根/安装目录）。
    """
    target = Path(path).resolve()
    if not target.exists():
        raise HTTPException(status_code=404, detail="目录不存在")
    if target.parent == target or len(target.parts) < 3:
        raise HTTPException(status_code=400, detail="不能删除盘符根目录或过浅的目录")
    if int(stats.get("files") or 0) <= 0:
        raise HTTPException(status_code=400, detail="该目录下没有已导入的音效，已阻止删除")

    protected: List[Path] = []
    try:
        protected.append(Path(sys.executable).resolve().parent)
    except Exception:
        pass
    try:
        protected.append((Path(os.environ.get("APPDATA", "")) / "EchoMind").resolve())
    except Exception:
        pass
    try:
        protected.append(Path(config.get_models_dir()).resolve())
    except Exception:
        pass

    for guard in protected:
        if target == guard or target in guard.parents or guard in target.parents:
            raise HTTPException(
                status_code=400,
                detail="该目录包含程序或数据目录，出于安全考虑已阻止删除",
            )
    return target


def _move_to_recycle_bin(target: Path) -> None:
    """移入回收站而不是直接 rmtree —— 误删还能恢复。"""
    import ctypes
    from ctypes import wintypes

    FO_DELETE = 3
    FOF_SILENT = 0x0004
    FOF_NOCONFIRMATION = 0x0010
    FOF_ALLOWUNDO = 0x0040
    FOF_NOERRORUI = 0x0400

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [
            ("hwnd", wintypes.HWND),
            ("wFunc", wintypes.UINT),
            ("pFrom", wintypes.LPCWSTR),
            ("pTo", wintypes.LPCWSTR),
            ("fFlags", wintypes.WORD),
            ("fAnyOperationsAborted", wintypes.BOOL),
            ("hNameMappings", wintypes.LPVOID),
            ("lpszProgressTitle", wintypes.LPCWSTR),
        ]

    operation = SHFILEOPSTRUCTW()
    operation.hwnd = None
    operation.wFunc = FO_DELETE
    operation.pFrom = str(target) + "\0\0"
    operation.pTo = None
    operation.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI
    result = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(operation))
    if result != 0:
        raise RuntimeError(f"移入回收站失败，错误码 {result}")


class VectorPackImportRequest(BaseModel):
    """导入预计算向量包：kind + 包目录（或包里的 manifest 路径）。"""

    kind: str
    path: str
    project_id: Optional[str] = None


@app.post("/api/v1/vectors/import")
async def vectors_import(payload: VectorPackImportRequest, background_tasks: BackgroundTasks):
    """导入向量包：只按 sha256 匹配本机文件，不重新计算向量。"""
    from core import vector_pack
    from pathlib import Path as _Path

    kind = (payload.kind or "").strip()
    if kind not in ("audio_vector", "text_vector"):
        raise HTTPException(status_code=422, detail="kind 只能是 audio_vector 或 text_vector")
    pack_dir = _Path(payload.path)
    if pack_dir.is_file():
        pack_dir = pack_dir.parent
    if not pack_dir.is_dir():
        raise HTTPException(status_code=404, detail=f"路径不存在: {pack_dir}")
    try:
        pack = vector_pack.load_manifest(pack_dir, kind)
        local = get_db_manager().get_index_manifest(
            payload.project_id or getattr(config, "CURRENT_PROJECT_ID", "default"), kind
        )
        vector_pack.validate(pack, local, kind)
    except vector_pack.VectorPackError as exc:
        raise HTTPException(status_code=422, detail=str(exc))

    project_id = payload.project_id or getattr(config, "CURRENT_PROJECT_ID", "default")
    total = int(pack.get("count") or 0)
    db_manager = get_db_manager()
    job_id = db_manager.create_job(project_id, f"vector_import_{kind}", total)
    background_tasks.add_task(_vector_pack_import_task, job_id, project_id, kind, pack_dir)
    return {
        "success": True,
        "job_id": job_id,
        "kind": kind,
        "count": total,
        "message": f"开始导入 {total} 条 {kind} 向量",
    }


@app.get("/api/v1/vectors/import/{job_id}")
async def vectors_import_status(job_id: str):
    job = get_db_manager().get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在")
    return {"success": True, **job}


async def _vector_pack_import_task(job_id: str, project_id: str, kind: str, pack_dir) -> None:
    """后台导入：写 shadow collection → 校验条数 → 原子切换。"""
    import asyncio

    from core import vector_pack

    db_manager = get_db_manager()
    db_manager.update_job(job_id, state="running", stage="importing")

    def progress(done: int, matched: int) -> None:
        try:
            db_manager.update_job(job_id, processed=int(done))
        except Exception:
            pass

    def cancelled() -> bool:
        try:
            job = db_manager.get_job(job_id)
            return bool(job and job.get("cancel_requested"))
        except Exception:
            return False

    try:
        result = await asyncio.to_thread(
            vector_pack.import_pack,
            db_manager, project_id, kind, pack_dir, None, progress, cancelled,
        )
        db_manager.update_job(
            job_id,
            state="completed",
            stage=f"done written={result['written']} missing={result['missing']}",
            processed=result["written"],
        )
        logger.info("[VectorPack] 导入完成 %s", result)
    except vector_pack.VectorPackError as exc:
        db_manager.update_job(job_id, state="failed", stage=f"error {exc}")
        logger.warning("[VectorPack] 导入失败: %s", exc)
    except Exception as exc:
        db_manager.update_job(job_id, state="failed", stage=f"error {exc}")
        logger.error("[VectorPack] 导入异常: %s", exc)


async def _backfill_durations_task(job_id: str, project_id: str) -> None:
    import asyncio
    from concurrent.futures import ThreadPoolExecutor

    db_manager = get_db_manager()
    from core.audio_service import get_audio_service

    service = get_audio_service()
    db_manager.update_job(job_id, state="running", stage="probe")

    with db_manager.get_cursor() as cursor:
        rows = cursor.execute(
            "SELECT file_uuid, path FROM files WHERE project_id=? AND (duration <= 0 OR sample_rate <= 0)",
            (project_id,),
        ).fetchall()

    def work(row):
        file_uuid, path = row[0], row[1]
        try:
            meta = service.probe(path)
            if meta.duration <= 0:
                return None
            return (float(meta.duration), int(meta.sample_rate), int(meta.channels), file_uuid)
        except Exception:
            return None

    done = 0
    updated = 0
    failed = 0
    batch: list = []
    loop = asyncio.get_running_loop()

    def flush():
        nonlocal updated
        if not batch:
            return
        try:
            with db_manager.get_cursor() as cursor:
                cursor.executemany(
                    "UPDATE files SET duration=?, sample_rate=?, channels=? WHERE file_uuid=?",
                    batch,
                )
                cursor.connection.commit()
            updated += len(batch)
        except Exception as exc:
            logger.warning("[Backfill] 写库失败 %d 条: %s", len(batch), exc)
        batch.clear()

    def handle(result):
        nonlocal done, failed
        done += 1
        if result:
            batch.append(result)
        else:
            failed += 1
        if done % 2000 == 0:
            flush()
            try:
                db_manager.update_job(job_id, processed=done)
            except Exception:
                pass

    try:
        with ThreadPoolExecutor(max_workers=12) as pool:
            futures = [loop.run_in_executor(pool, work, row) for row in rows]
            for fut in asyncio.as_completed(futures):
                handle(await fut)
        flush()
        db_manager.update_job(
            job_id, state="completed", stage="done",
            processed=done, error_message=None,
        )
        logger.info("[Backfill] 完成：探测 %d，回填 %d，失败 %d", done, updated, failed)
    except Exception as exc:
        db_manager.update_job(job_id, state="failed", stage="error", error_message=str(exc)[:300])
        logger.error("[Backfill] 异常: %s", exc)


# ==================== 语义搜索 ====================


_PROJECT_SEARCHER_CACHE: Dict[tuple, Any] = {}
# 构造检索器要 7~13 秒；启动预热和用户的首个搜索若同时进来会各建一次
# （实测首次搜索 24 秒）。用锁串行化，让后来者等前者建好直接复用。
_SEARCHER_BUILD_LOCK = threading.Lock()


def _get_project_searcher(project_id: str):
    from core.search_engine import get_optimized_searcher_sync

    db_manager = get_db_manager()
    audio_manifest = db_manager.get_index_manifest(project_id, "audio_vector") or {}
    text_manifest = db_manager.get_index_manifest(project_id, "text_vector") or {}
    revision = int(audio_manifest.get("revision", 0)) + int(text_manifest.get("revision", 0))
    fingerprint = "|".join(filter(None, (
        audio_manifest.get("engine_fingerprint"),
        text_manifest.get("engine_fingerprint"),
    ))) or None
    audio_collection = audio_manifest.get("collection_name") or "audio_embeddings"
    text_collection = text_manifest.get("collection_name") or "text_metadata_embeddings"

    # 构造 searcher 要打开 Chroma 集合、初始化各层索引，实测 7~13 秒；
    # 每次搜索都重建就是搜索慢的真正原因。按「工程 + 索引版本 + 集合名」缓存。
    # 键里不带 revision：索引每写一批 revision 就变一次，带上会导致每次
    # 重建检索器（7~13 秒）。集合名变化（影子激活）才真正需要新实例。
    cache_key = (project_id, audio_collection, text_collection)
    cached = _PROJECT_SEARCHER_CACHE.get(cache_key)
    if cached is not None:
        return cached

    with _SEARCHER_BUILD_LOCK:
        cached = _PROJECT_SEARCHER_CACHE.get(cache_key)
        if cached is not None:
            return cached
        searcher = get_optimized_searcher_sync(
            project_id=project_id,
            collection_name=audio_collection,
            text_collection_name=text_collection,
            index_revision=revision,
            model_fingerprint=fingerprint,
        )
        _PROJECT_SEARCHER_CACHE[cache_key] = searcher
    if len(_PROJECT_SEARCHER_CACHE) > 8:
        _PROJECT_SEARCHER_CACHE.pop(next(iter(_PROJECT_SEARCHER_CACHE)), None)
    return searcher

async def _search_task(
    search_id: str,
    query: str,
    top_k: Optional[int],
    min_similarity: Optional[float],
    filters: Dict[str, Any],
    client_id: str,
    project_id: str,
):
    """
    后台搜索任务（带 WebSocket 进度推送）
    """
    ws_manager = get_ws_manager()
    searcher = _get_project_searcher(project_id)

    # 构建过滤条件
    where_clause = {}
    if filters.get("min_duration") is not None:
        where_clause["duration"] = {"$gte": filters["min_duration"]}
    if filters.get("max_duration") is not None:
        if "duration" in where_clause:
            where_clause["duration"]["$lte"] = filters["max_duration"]
        else:
            where_clause["duration"] = {"$lte": filters["max_duration"]}
    if filters.get("sample_rate") is not None:
        where_clause["sample_rate"] = filters["sample_rate"]
    if filters.get("channels") is not None:
        where_clause["channels"] = filters["channels"]
    if filters.get("format") is not None:
        where_clause["format"] = filters["format"]

    try:
        # 定义进度回调
        async def progress_callback(stage: str, progress: float):
            await ws_manager.send_search_progress(
                client_id=client_id,
                search_id=search_id,
                stage=stage,
                progress=progress,
                message=f"搜索阶段: {stage}"
            )

        # 执行搜索
        results, stats = await searcher.search_async(
            query=query,
            top_k=top_k,
            min_similarity=min_similarity,
            filters=where_clause if where_clause else None,
            use_cache=True,
            progress_callback=progress_callback
        )

        # 发送完成消息
        await ws_manager.send_search_complete(
            client_id=client_id,
            search_id=search_id,
            results_count=len(results),
            duration=stats.get("duration", 0),
            cache_hit=stats.get("cache_hit", False)
        )

        # 发送搜索结果
        search_results_data = []
        for r in results:
            file_uuid = r.metadata.get("file_id")
            if not file_uuid:
                record = get_db_manager().get_file(r.file_path, project_id)
                file_uuid = record.file_uuid if record else None
            search_results_data.append({
                "file_id": file_uuid,
                "path": r.file_path,
                "filename": r.filename,
                "duration": r.duration,
                "format": r.format,
                "similarity": r.similarity,
                "metadata": r.metadata
            })

        await ws_manager.broadcast({
            "type": "search_results",
            "search_id": search_id,
            "data": {
                "query": query,
                "total": len(results),
                "results": search_results_data,
                "stats": stats
            }
        }, client_id)

        logger.info(f"异步搜索 '{query}' 完成: 找到 {len(results)} 个结果, 耗时 {stats.get('duration', 0):.3f}s")

    except Exception as e:
        logger.error(f"异步搜索失败: {e}")
        await ws_manager.send_search_error(
            client_id=client_id,
            search_id=search_id,
            error=str(e)
        )


# ==================== 音频波形 ====================

@app.get("/api/waveform")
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


@app.post("/api/v1/waveforms/batch")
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


# ==================== 通用音频文件服务 ====================

# ==================== 索引状态 ====================

# 自动续跑的连续失败计数：一轮里一条都没成功就不许立刻再排，否则
# 一个永远失败的工件会让任务以每 3 秒一次的节奏无限自转（11-10 实测：
# 一个文本集合打不开，5 条工件 20 秒内排了 18 个任务）。连续 3 轮没进展就停下，
# 留给用户手动「修复索引」。
_auto_chain_failures: Dict[str, int] = {}


async def _run_automatic_reconcile(
    job_id: str,
    project_id: str,
    kinds: List[str],
) -> None:
    stats: Optional[Dict[str, Any]] = None
    try:
        stats = await _repair_index_task(job_id, project_id, kinds, "reconcile")
    finally:
        current = _automatic_index_tasks.get(project_id)
        if current and current.get("job_id") == job_id:
            _automatic_index_tasks.pop(project_id, None)
        # 一次只认领 512 条，跑完如果还有积压就接着排下一批（链式），
        # 这样大批量导入照样能连续跑完，但单次中断的损失被限制在 512 条。
        if not _shutting_down and project_id not in _projects_deleting:
            processed = int((stats or {}).get("processed") or 0)
            failed = int((stats or {}).get("failures") or 0)
            made_progress = bool(processed) and processed > failed
            if made_progress:
                _auto_chain_failures.pop(project_id, None)
                delay = 0.0
            else:
                strikes = int(_auto_chain_failures.get(project_id, 0)) + 1
                _auto_chain_failures[project_id] = strikes
                if strikes >= 3:
                    logger.warning(
                        "[索引] 连续 %d 轮没有任何进展，停止自动续跑（本轮 %d 条失败）。"
                        "剩下的用「修复索引」手动重试",
                        strikes, failed,
                    )
                    return
                delay = min(120.0, 20.0 * strikes)
                logger.info(
                    "[索引] 本轮 %d 条没有一条成功，%d 秒后再试（第 %d 次）",
                    failed or processed, int(delay), strikes,
                )
            try:
                if delay > 0:
                    asyncio.get_running_loop().call_later(
                        delay,
                        lambda: _schedule_project_reconcile(
                            project_id, tuple(kinds), reason="chain"
                        ),
                    )
                else:
                    _schedule_project_reconcile(project_id, kinds, reason="chain")
            except Exception as exc:
                logger.debug("[Index] 链式续跑调度失败: %s", exc)


def _schedule_project_reconcile(
    project_id: str,
    kinds: Sequence[str],
    *,
    reason: str,
) -> Optional[str]:
    """Create one durable automatic reconcile job per project at a time."""
    if _shutting_down or project_id in _projects_deleting:
        return None
    db_manager = get_db_manager()
    if not is_safe_project_id(project_id) or not db_manager.get_project(project_id):
        return None
    valid_kinds = [
        kind for kind in dict.fromkeys(kinds)
        if kind in {"waveform", "audio_vector", "text_vector"}
    ]
    if not valid_kinds:
        return None
    current = _automatic_index_tasks.get(project_id)
    if current and not current["task"].done():
        return str(current["job_id"])
    # 单次任务最多认领 512 条：中断时只丢这一批，不再出现
    # 「一次认领 9.8 万条 → 被打断 → 全部卡在 processing」。
    # 512 = 64 块 × 8，足够喂满 mel worker 的流水线。
    work = db_manager.list_artifacts_for_work(
        project_id, valid_kinds, limit=512
    )
    if not work:
        logger.debug("[索引] %s：没有待办工件，不建任务", reason)
        return None
    job_id = db_manager.create_job(
        project_id, f"index_auto_{reason}", len(work)
    )
    if reason != "chain":
        logger.info("[索引] 排队 %s：%d 条工件（%s）", reason, len(work), ",".join(valid_kinds))
    task = asyncio.create_task(
        _run_automatic_reconcile(job_id, project_id, valid_kinds),
        name=f"soundbot-index-{project_id}-{reason}",
    )
    _automatic_index_tasks[project_id] = {"job_id": job_id, "task": task}
    return job_id


# 用户改动（标签 / 描述 / 改名）不再「一改一排任务」。
# 排一次任务就要付一遍任务底座：11-10 实测单条任务 14 秒，其中模型只占 4 毫秒，
# 剩下全是开集合、重建搜索快照、任务落库。用户在界面上连着改十条，后台就白跑十遍。
# 现在改成「停手 N 秒后跑一次」：连续改动合并成一个任务，而且落在用户停手之后，
# 不跟用户的操作抢。
_USER_EDIT_QUIET_SECONDS = 6.0        # 停手多久才开始
_USER_EDIT_MAX_DELAY_SECONDS = 45.0   # 一直不停手也不许无限推迟
_user_edit_pending: Dict[str, Dict[str, Any]] = {}


def _fire_user_edit_index(project_id: str) -> None:
    """防抖计时到点：把这一批改动合并成一个索引任务。"""
    entry = _user_edit_pending.pop(project_id, None)
    if not entry:
        return
    if _shutting_down or project_id in _projects_deleting:
        return
    kinds = list(entry.get("kinds") or [])
    reasons = ",".join(entry.get("reasons") or []) or "user_edit"
    waited = time.time() - float(entry.get("first_at") or time.time())
    running = _automatic_index_tasks.get(project_id)
    if running and not running["task"].done():
        # 已经有任务在跑：它手里的取活清单是改之前取的，这批改动没进去。
        # 不能就这么丢掉——等它跑完再补一轮（不排队，只挂一个重试）。
        logger.debug(
            "[索引] 已有任务在跑（job=%s），%d 类改动等它跑完再补",
            running.get("job_id"), len(kinds),
        )
        _rearm_user_edit(project_id, kinds, entry.get("reasons") or [], entry.get("first_at"))
        return
    try:
        job_id = _schedule_project_reconcile(project_id, kinds, reason="user_edit")
    except Exception as exc:  # 后台失败不能影响用户已经保存的数据
        logger.warning("[索引] 用户改动的对账调度失败(%s): %s", reasons, exc)
        return
    if job_id:
        logger.info(
            "[索引] 用户停手 %.1fs，合并 %s（%d 类工件）后开始，job=%s",
            waited, reasons, len(kinds), job_id,
        )
    else:
        logger.debug("[索引] 用户停手 %.1fs 后没有待办工件（%s）", waited, reasons)


def _rearm_user_edit(project_id: str, kinds: Sequence[str], reasons: Sequence[str], first_at: Any) -> None:
    """把改动重新挂回待办，稍后再试（已有任务在跑时用）。"""
    entry = _user_edit_pending.get(project_id)
    if entry is None:
        entry = {"kinds": [], "reasons": [], "handle": None, "first_at": first_at or time.time()}
        _user_edit_pending[project_id] = entry
    for kind in dict.fromkeys(kinds or ()):
        if kind not in entry["kinds"]:
            entry["kinds"].append(kind)
    for reason in reasons or []:
        if reason not in entry["reasons"]:
            entry["reasons"].append(str(reason))
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    handle = entry.get("handle")
    if handle is not None:
        try:
            handle.cancel()
        except Exception:
            pass
    entry["handle"] = loop.call_later(8.0, _fire_user_edit_index, project_id)


def _defer_user_index(project_id: str, kinds: Sequence[str], reason: str = "user_edit") -> None:
    """登记一次用户改动；静默一段时间后只建一个任务。

    连续调用只会重置计时器，不会多排任务；最长推迟 _USER_EDIT_MAX_DELAY_SECONDS。
    """
    if _shutting_down or not project_id or project_id in _projects_deleting:
        return
    valid_kinds = [
        kind for kind in dict.fromkeys(kinds or ())
        if kind in {"waveform", "audio_vector", "text_vector"}
    ]
    if not valid_kinds:
        return
    entry = _user_edit_pending.get(project_id)
    if entry is None:
        entry = {"kinds": [], "reasons": [], "handle": None, "first_at": time.time()}
        _user_edit_pending[project_id] = entry
    for kind in valid_kinds:
        if kind not in entry["kinds"]:
            entry["kinds"].append(kind)
    if reason and str(reason) not in entry["reasons"]:
        entry["reasons"].append(str(reason))
    handle = entry.get("handle")
    if handle is not None:
        try:
            handle.cancel()
        except Exception:
            pass
        entry["handle"] = None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    if loop is None:
        # 没有事件循环（脚本/测试里同步调用）：立刻走一遍，别把改动丢了
        _fire_user_edit_index(project_id)
        return
    elapsed = time.time() - float(entry["first_at"] or time.time())
    delay = max(0.5, min(_USER_EDIT_QUIET_SECONDS, _USER_EDIT_MAX_DELAY_SECONDS - elapsed))
    entry["handle"] = loop.call_later(delay, _fire_user_edit_index, project_id)


async def _deferred_reconcile(project_id: str, kinds: List[str], reason: str) -> None:
    """兼容旧调用点：保存接口原来在这里 sleep 2.5 秒再排任务。

    现在改走「用户停手后合并」的防抖调度（_defer_user_index），理由见上面的注释。
    """
    _defer_user_index(project_id, kinds, reason)


def _schedule_model_ready_reconcile() -> None:
    """Backfill vector artifacts after a newly available CLAP model loads.

    每次启动都全量对账会把 5 万文件重扫一遍，期间接口明显变慢、启动像卡住。
    这里加一个 24 小时节流：首次安装/导入仍会自动建索引，但不会每次开软件都跑。
    """
    if _shutting_down:
        return
    # 如果有积压（上次导入/索引被进程退出打断），必须立刻补，不能被 24h 节流挡住。
    pending_backlog = 0
    try:
        counts = get_db_manager().get_artifact_counts(
            getattr(config, "CURRENT_PROJECT_ID", "default")
        )
        for kind in ("audio_vector", "text_vector"):
            pending_backlog += int(counts.get(kind, {}).get("pending", 0) or 0)
    except Exception as exc:
        logger.debug("读取积压数量失败: %s", exc)
    if pending_backlog > 2000:
        logger.warning(
            "检测到 %d 条待补索引，数量过大，跳过自动补索引（避免启动卡死）。"
            "请在空闲时用常用条的「重建索引」处理", pending_backlog
        )
        return
    if pending_backlog:
        logger.info("检测到 %d 条待补索引，跳过 24 小时节流直接补", pending_backlog)

    marker = config.get_user_data_dir() / ".last_auto_reconcile"
    try:
        if marker.exists() and not pending_backlog:
            last = float(marker.read_text(encoding="utf-8").strip() or 0)
            if (time.time() - last) < 24 * 3600:
                logger.info("自动对账已在本日内执行过，跳过本轮")
                return
    except Exception as exc:
        logger.debug("读取自动对账时间戳失败: %s", exc)
    db_manager = get_db_manager()
    scheduled = 0
    for project in db_manager.get_all_projects():
        project_id = str(project["id"])
        job_id = _schedule_project_reconcile(
            project_id,
            ("audio_vector", "text_vector"),
            reason="model_ready",
        )
        if job_id:
            scheduled += 1
    if scheduled:
        try:
            marker.write_text(str(time.time()), encoding="utf-8")
        except Exception as exc:
            logger.debug("写入自动对账时间戳失败: %s", exc)

@app.get("/api/v1/index/status", response_model=schemas.IndexStatus)
async def get_index_status():
    """获取当前索引状态"""
    try:
        project_id = getattr(config, 'CURRENT_PROJECT_ID', 'default')
        db_manager = get_db_manager()
        artifacts = db_manager.get_artifact_counts(project_id)
        audio_ready = artifacts["audio_vector"]["ready"]
        return schemas.IndexStatus(
            project_id=project_id,
            total_files=db_manager.get_file_count(project_id),
            indexed_files=audio_ready,
            artifacts=artifacts,
            manifests={
                kind: db_manager.get_index_manifest(project_id, kind) or {}
                for kind in ("audio_vector", "text_vector")
            },
        )
    except Exception as e:
        logger.error(f"获取索引状态失败: {e}")
        return schemas.IndexStatus(total_files=0, indexed_files=0)


def _zh_text_status() -> Dict[str, Any]:
    try:
        from core import zh_embedder, zh_text_index

        count = zh_text_index.collection_count()
        model_ready = bool(zh_embedder.available())
        return {
            "available": count > 0 and model_ready,
            "count": count,
            "model_ready": model_ready,
            "state": zh_text_index.status(),
            "hint": (
                "" if count > 0 and model_ready
                else ("中文语义模型没加载" if not model_ready else "中文语义索引还没建（text_zh 为空）")
            ),
        }
    except Exception as exc:
        logger.debug("读取中文语义索引状态失败: %s", exc)
        return {"available": False, "count": 0, "model_ready": False, "hint": "状态读取失败"}


async def _start_index_job(
    project_id: str,
    kinds: List[str],
    mode: str,
    background_tasks: BackgroundTasks,
) -> Dict[str, Any]:
    db_manager = get_db_manager()
    if not is_safe_project_id(project_id) or not db_manager.get_project(project_id):
        raise SoundBotAPIError("project_not_found", "工程不存在", status_code=404)
    if project_id in _projects_deleting:
        raise SoundBotAPIError("project_deleting", "工程正在删除", status_code=409)
    valid_kinds = [
        kind for kind in dict.fromkeys(kinds)
        if kind in {"waveform", "audio_vector", "text_vector"}
    ]
    if not valid_kinds:
        raise SoundBotAPIError("invalid_index_kinds", "没有有效的索引类型")
    if mode == "rebuild" and "waveform" in valid_kinds:
        # Waveforms have no shadow store, so an explicit rebuild invalidates
        # them immediately. Vector rebuilds keep the old active artifacts
        # ready until a verified shadow is atomically activated.
        db_manager.mark_project_artifacts(project_id, ["waveform"], "stale")
    if mode == "rebuild":
        total = 0
        if "waveform" in valid_kinds:
            total += len(db_manager.list_artifacts_for_work(
                project_id, ["waveform"], limit=100000
            ))
        for kind in ("audio_vector", "text_vector"):
            if kind in valid_kinds:
                total += len(db_manager.list_artifacts_for_work(
                    project_id,
                    [kind],
                    states=("pending", "processing", "ready", "failed", "stale"),
                    limit=100000,
                ))
    else:
        total = len(db_manager.list_artifacts_for_work(
            project_id, valid_kinds, limit=100000
        ))
    job_id = db_manager.create_job(project_id, f"index_{mode}", total)
    background_tasks.add_task(
        _repair_index_task, job_id, project_id, valid_kinds, mode
    )
    return {
        "job_id": job_id,
        "project_id": project_id,
        "state": "pending",
        "mode": mode,
        "kinds": valid_kinds,
        "total": total,
    }


def _heavy_task_busy(except_name: str) -> bool:
    """有别的重活在跑就返回 True（让路的任务用）。"""
    from core import heavy_task

    return heavy_task.busy(except_name)


async def _backfill_durations(project_id: str) -> None:
    """导入完成后补时长（后台，不阻塞）。"""
    from core import duration_backfill
    from core import heavy_task as _heavy

    _heavy.enter("duration")
    try:
        report = await asyncio.to_thread(
            duration_backfill.backfill, get_db_manager(), project_id,
            None,
            None,
            lambda: _heavy_task_busy("duration") or __import__("core.task_flags", fromlist=["x"]).knowledge_import_running(),
        )
        logger.info("[Duration] 结果: %s", report)
    except Exception as exc:
        logger.warning("[Duration] 失败: %s", exc)
    finally:
        _heavy.leave("duration")


def _schedule_waveform_after_import(project_id: str) -> None:
    """导入后延迟一小会儿再补波形：不跟描述包导入抢写锁，也不占 GPU（B17）。"""
    if not getattr(config, "AUTO_WAVEFORM_AFTER_IMPORT", True):
        return
    delay = max(10.0, float(getattr(config, "AUTO_WAVEFORM_DELAY_SECONDS", 180.0) or 180.0))
    try:
        loop = asyncio.get_running_loop()

        def _kick() -> None:
            try:
                _schedule_project_reconcile(project_id, ("waveform",), reason="post_import")
                logger.info("[IMPORT] 已排队补波形（延迟 %.0fs）", delay)
            except Exception as exc:
                logger.debug("补波形排队失败: %s", exc)

        loop.call_later(delay, _kick)
    except Exception as exc:
        logger.debug("补波形调度失败: %s", exc)


def _adopt_before_reconcile(db_manager, project_id: str, kinds) -> list:
    """对账之前先把"其实已经建好"的行接管回 ready。

    没有这一步，reconcile 会把 6.5 万条老向量当缺失重新编码 —— 内存直接爆
    （历史上真把机器搞崩过）。这里只在账面明显不对（ready 占比 < 90%）时才跑，
    正常情况下几毫秒就返回。
    """
    from core import index_adopt

    results = []
    try:
        counts_all = db_manager.get_artifact_counts(project_id)
    except Exception as exc:
        logger.debug("读取工件统计失败: %s", exc)
        return results
    for kind in kinds:
        if kind not in ("audio_vector", "text_vector"):
            continue
        try:
            manifest = db_manager.get_index_manifest(project_id, kind) or {}
            if manifest.get("state") != "ready":
                continue
            counts = counts_all.get(kind) or {}
            ready = int(counts.get("ready", 0) or 0)
            total = sum(int(value or 0) for value in counts.values())
            if total and ready >= total * 0.9:
                continue
            indexer = (
                _get_active_audio_indexer(project_id)
                if kind == "audio_vector"
                else _get_active_text_indexer(project_id)
            )
            if indexer.get_indexed_count() <= 0:
                continue
            summary = index_adopt.adopt_existing_vectors(
                db_manager, indexer, project_id, kind
            )
            logger.info("[Index] 接管已有向量 %s: %s", kind, summary)
            results.append(summary)
        except Exception as exc:
            logger.warning("[Index] 接管 %s 失败（继续正常对账）: %s", kind, exc)
    return results


# 解码类失败是终态：文件本身坏或格式不支持，重试一万次还是坏。
# 打上这个码之后 list_artifacts_for_work 直接跳过——以前不区分，
# 32 条坏文件让每一轮自动对账都白等 632 秒（11-10 实测，20.4 秒/条全是超时罚站）。
DECODE_FAILED_ERROR_CODE = "decode_failed"
_DECODE_FAILURE_HINTS = (
    "decode_error",
    "decode_timeout",
    "unsupported",
    "unable to decode",
    "unable to build waveform",
    "unable to read audio metadata",
    "audio_decode_failed",
    "waveform_decode_failed",
    "audio_probe_failed",
    "cannot decode",
    "invalid data",
    "format not recognized",
)


def _artifact_failure_code(reason: str, fallback: str) -> str:
    """worker 明确报了解码失败就给终态码；其它错误保留可重试的码。"""
    text = str(reason or "").strip().lower()
    if text and any(hint in text for hint in _DECODE_FAILURE_HINTS):
        return DECODE_FAILED_ERROR_CODE
    return fallback


def _mark_poison(path: Any) -> None:
    """把确认解不开的文件记进毒名单：即使被强制重建也一秒跳过，不再等超时。

    只对 worker 明确回报解码失败的文件调用（两次才拉黑，见 embedder._note_bad_file），
    不会因为父进程超时就误封正常文件。
    """
    if not path:
        return
    try:
        from core.embedder import _note_bad_file

        _note_bad_file(str(path))
    except Exception as exc:  # 记账失败不影响索引
        logger.debug("[索引] 记录毒文件失败: %s", exc)


async def _repair_index_task(
    job_id: str,
    project_id: str,
    kinds: List[str],
    mode: str,
) -> None:
    if project_id in _projects_deleting:
        get_db_manager().update_job(
            job_id, state="cancelled", stage="project_deleting"
        )
        return
    async with _get_project_index_lock(project_id):
        if project_id in _projects_deleting or not get_db_manager().get_project(project_id):
            get_db_manager().update_job(
                job_id, state="cancelled", stage="project_deleting"
            )
            return
        # 卡死时把全部线程栈打到日志里（faulthandler 在打包 exe 里也能用）。
        # 没有这个，任务跑到 98/98 不动时完全看不到卡在哪。
        import faulthandler
        import sys as _sys

        faulthandler.dump_traceback_later(120, repeat=True, file=_sys.stderr)
        stats = None
        try:
            stats = await _repair_index_task_locked(job_id, project_id, kinds, mode)
        finally:
            try:
                faulthandler.cancel_dump_traceback_later()
            except Exception:
                pass
            # 任务异常/取消退出时，本轮标成 processing 的工件必须退回 pending，
            # 否则它们不会被任何对账再捡起来（数字冻结的典型成因）。
            # 只在任务不是正常完成时做，避免和正常流程抢写。
            db_manager = get_db_manager()
            try:
                job = db_manager.get_job(job_id)
                if job and job.get("state") not in ("completed",):
                    with db_manager.get_cursor() as cursor:
                        fixed = cursor.execute(
                            """
                            UPDATE file_artifacts
                            SET state='pending', error_code='job_interrupted',
                                error_message='Index job stopped before finishing',
                                updated_at=?
                            WHERE project_id=? AND state='processing'
                            """,
                            (datetime.now().isoformat(), project_id),
                        ).rowcount
                    if fixed:
                        logger.info(
                            "[索引] 任务 %s 异常退出，%d 条 processing 退回 pending",
                            job_id, fixed,
                        )
            except Exception as exc:
                logger.debug("回滚 processing 失败: %s", exc)
        return stats


async def _repair_index_task_locked(
    job_id: str,
    project_id: str,
    kinds: List[str],
    mode: str,
) -> None:
    from core.audio_service import get_audio_service, AudioServiceError
    from core.index_lifecycle import (
        activate_verified_shadows,
        create_shadow_indexer,
    )
    from core.search_engine import reset_optimized_searcher
    from core.ai_chat_service import reset_ai_chat_service

    db_manager = get_db_manager()
    service = get_audio_service()
    # 阶段计时：改一次标签要等十几秒，日志里必须能看出时间花在哪一段，
    # 不能靠猜（11-10 实测：模型只占 4 毫秒）。
    _t_stage = time.perf_counter()
    _t_marks: List[Tuple[str, float]] = []

    def _mark(label: str) -> None:
        nonlocal _t_stage
        _now = time.perf_counter()
        _t_marks.append((label, _now - _t_stage))
        _t_stage = _now

    folder_context = _load_logical_folder_context(project_id)
    _mark("folder_context")
    db_manager.update_job(job_id, state="running", stage="reconciling")
    try:
        _index_progress.update({"audio": 0, "text": 0, "target": 0, "active": False})
    except Exception:
        pass
    try:
        # 只要三个字段，用轻量查询：get_files_by_project 会构造 6.5 万个
        # AudioFileRecord，实测 12.7 秒，是「索引一跑 /health 就卡十几秒」的元凶。
        identities = await asyncio.to_thread(db_manager.get_file_identities, project_id)
        _mark("identities(%d)" % len(identities))
        expected = [
            {"file_id": uuid_value, "file_path": path_value, "source_fingerprint": fp}
            for uuid_value, path_value, fp in identities
        ]
        vector_targets: Dict[str, Any] = {}
        shadow_kinds = set()
        if "audio_vector" in kinds:
            active_audio = _get_active_audio_indexer(project_id)
            needs_shadow = mode == "rebuild" or active_audio.get_manifest().get("needs_rebuild")
            if needs_shadow:
                shadow_kinds.add("audio_vector")
                vector_targets["audio_vector"] = create_shadow_indexer(
                    project_id, "audio_vector", job_id
                )
            else:
                vector_targets["audio_vector"] = active_audio
        if "text_vector" in kinds:
            active_text = _get_active_text_indexer(project_id)
            needs_shadow = mode == "rebuild" or active_text.get_manifest().get("needs_rebuild")
            if needs_shadow:
                shadow_kinds.add("text_vector")
                vector_targets["text_vector"] = create_shadow_indexer(
                    project_id, "text_vector", job_id
                )
            else:
                vector_targets["text_vector"] = active_text
        _mark("indexers")

        if mode != "rebuild":
            # 先把已经存在且指纹匹配的向量接管回 ready，避免把老数据当缺失重编码
            _adopt_before_reconcile(
                db_manager, project_id, [k for k in kinds if k not in shadow_kinds]
            )
            # 小批量修复跳过全量对账：reconcile 要把 6.5 万条 collection 元数据搬到
            # Python 里逐条比，实测 20~30 秒（线程里跑也卡 GIL，事件循环照样停摆）。
            # 只有重建、或本轮工作量很大、或 manifest 要求重建时才做。
            # 注意：work 还没算出来（在下面），这里用工件统计估本轮规模
            _counts_now = db_manager.get_artifact_counts(project_id)
            _backlog = sum(
                int((_counts_now.get(kind) or {}).get(state, 0) or 0)
                for kind in vector_targets if kind not in shadow_kinds
                for state in ("pending", "failed", "stale")
            )
            _skip_reconcile = (
                _backlog <= 5000
                and not any(
                    (db_manager.get_index_manifest(project_id, kind) or {}).get("needs_rebuild")
                    for kind in vector_targets
                )
            )
            if _skip_reconcile:
                logger.info(
                    "[索引] 本轮只有 %d 条要补，跳过全量对账（避免 20 秒级事件循环卡顿）",
                    _backlog,
                )
            for kind, indexer in vector_targets.items():
                if kind in shadow_kinds or _skip_reconcile:
                    continue
                reconciliation = await _run_model_work(
                    indexer.reconcile, expected, remove_orphans=True
                )
                for file_id in (
                    reconciliation.get("missing", [])
                    + reconciliation.get("stale", [])
                ):
                    db_manager.set_artifact_state(project_id, file_id, kind, "stale")
        _mark("adopt+reconcile")

        direct_kinds = [kind for kind in kinds if kind not in shadow_kinds]
        # 单次任务最多处理这么多条；剩下的留给下一次调度。
        # 全库一次塞进来会把内存吃到天花板（6.5 万条曾是 OOM 的直接原因）。
        try:
            work_limit = int(os.environ.get("ECHOMIND_INDEX_WORK_LIMIT", "3000") or 3000)
        except ValueError:
            work_limit = 3000
        work = db_manager.list_artifacts_for_work(
            project_id,
            direct_kinds,
            states=("pending", "failed", "stale"),
            limit=max(50, work_limit),
        )
        # A shadow must be a complete snapshot of all currently indexable
        # records, including rows whose old active vectors remain ready.
        # Reading ready rows here does not mutate their online artifact state.
        for kind in sorted(shadow_kinds):
            work.extend(db_manager.list_artifacts_for_work(
                project_id,
                [kind],
                states=("pending", "processing", "ready", "failed", "stale"),
                limit=100000,
            ))
        _truncated = len(work) >= max(50, work_limit)
        _mark("worklist(%d)" % len(work))
        db_manager.update_job(job_id, total=len(work), stage="processing")
        shadow_success: Dict[str, List[str]] = {
            kind: [] for kind in shadow_kinds
        }
        shadow_outcomes: Dict[str, Dict[str, Dict[str, Any]]] = {
            kind: {} for kind in shadow_kinds
        }
        shadow_candidate_counts = {
            kind: sum(1 for artifact in work if artifact["kind"] == kind)
            for kind in shadow_kinds
        }
        failures: Dict[str, int] = {kind: 0 for kind in kinds}
        # audio_vector 攒批：批量编码一次 GPU forward 处理一批文件
        audio_batch_queue: List[Tuple[str, str, Dict[str, Any], bool, str]] = []
        # text_vector 攒批：CLAP 文本编码一次 GPU forward 处理一批文本
        text_batch_queue: List[Tuple[str, str, Dict[str, Any], bool, str]] = []
        # 每 20 条查一次取消标志并让出事件循环：原来每条都 get_job + 写 processing，
        # 6.5 万条就是 13 万次独立事务，事件循环被 SQLite 拖住（B3）。
        CANCEL_POLL_EVERY = 20
        _cancel_requested = False
        for index, artifact in enumerate(work):
            if index % CANCEL_POLL_EVERY == 0:
                await asyncio.sleep(0)
                try:
                    _job_now = db_manager.get_job(job_id)
                    _cancel_requested = bool(_job_now and _job_now.get("cancel_requested"))
                except Exception:
                    _cancel_requested = False
            if _cancel_requested:
                if artifact["kind"] not in shadow_kinds:
                    db_manager.set_artifact_state(
                        project_id, artifact["file_uuid"], artifact["kind"], "stale"
                    )
                db_manager.update_job(
                    job_id, state="cancelled", stage="cancelled", processed=index
                )
                return
            kind = artifact["kind"]
            file_uuid = artifact["file_uuid"]
            is_shadow = kind in shadow_kinds
            if not is_shadow:
                db_manager.set_artifact_state(project_id, file_uuid, kind, "processing")
            try:
                if kind == "waveform":
                    waveform = await _run_audio_work(service.waveform, artifact["path"])
                    db_manager.update_peaks(
                        artifact["path"],
                        waveform.peaks,
                        project_id,
                        source_fingerprint=waveform.fingerprint.source_key,
                        waveform_fingerprint=waveform.fingerprint.key,
                        waveform_version=int(waveform.fingerprint.waveform_version),
                    )
                elif kind == "audio_vector":
                    if not is_embedder_available():
                        outcome = {
                            "state": "pending",
                            "error_code": "model_unavailable",
                            "error_message": "CLAP model is not installed or ready",
                            "permanent": False,
                        }
                        if is_shadow:
                            shadow_outcomes[kind][file_uuid] = outcome
                        else:
                            db_manager.set_artifact_state(
                                project_id, file_uuid, kind, "pending",
                                error_code=outcome["error_code"],
                                error_message=outcome["error_message"],
                            )
                        failures[kind] += 1
                        continue
                    # 攒批：遍历阶段只登记，由循环尾部统一小批量编码+落库。
                    # 编码在落库阶段按小批（batch_size=8）执行，避开大批量
                    # GPU forward 偶发挂起，同时保证整体吞吐。
                    audio_batch_queue.append((
                        artifact["path"],
                        file_uuid,
                        {
                            "file_id": file_uuid,
                            "filename": artifact["filename"],
                            "duration": artifact["duration"],
                            "sample_rate": artifact["sample_rate"],
                            "channels": artifact["channels"],
                            "size": artifact["file_size"],
                            "tags": artifact["tags"],
                            "project_id": project_id,
                        },
                        is_shadow,
                        artifact["source_fingerprint"],
                    ))
                    continue
                else:
                    metadata = _build_text_metadata_payload(
                        project_id,
                        file_uuid,
                        artifact,
                        tags=artifact["tags"],
                        source_fingerprint=artifact["source_fingerprint"],
                        folder_context=folder_context,
                    )
                    text_batch_queue.append((
                        artifact["path"],
                        file_uuid,
                        metadata,
                        is_shadow,
                        artifact["source_fingerprint"],
                    ))
                    continue
            except AudioServiceError as exc:
                failures[kind] += 1
                if is_shadow:
                    shadow_outcomes[kind][file_uuid] = {
                        "state": "failed",
                        "error_code": exc.code,
                        "error_message": exc.message,
                        "permanent": not exc.retryable,
                    }
                else:
                    db_manager.set_artifact_state(
                        project_id, file_uuid, kind, "failed",
                        error_code=exc.code, error_message=exc.message,
                    )
            except Exception as exc:
                failures[kind] += 1
                if is_shadow:
                    permanent_codes = {
                        "audio_probe_failed",
                        "audio_decode_failed",
                        "unsupported_audio_format",
                    }
                    shadow_outcomes[kind][file_uuid] = {
                        "state": "failed",
                        "error_code": f"{kind}_failed",
                        "error_message": str(exc),
                        "permanent": bool(
                            kind == "audio_vector"
                            and artifact.get("error_code") in permanent_codes
                        ),
                    }
                else:
                    # 解码失败打终态码，下一轮自动对账直接跳过这条，不再反复超时；
                    # 源文件换了（指纹变了会清掉 error_code）才会重新试。
                    _exc_code = str(getattr(exc, "code", "") or "")
                    _code = _artifact_failure_code(
                        (_exc_code + " " + str(exc)).strip(), f"{kind}_failed"
                    )
                    db_manager.set_artifact_state(
                        project_id, file_uuid, kind, "failed",
                        error_code=_code, error_message=str(exc),
                    )
                    if _code == DECODE_FAILED_ERROR_CODE:
                        _mark_poison(artifact.get("path"))
            finally:
                db_manager.update_job(job_id, processed=index + 1, stage=kind)

        # 循环尾：批量落库攒下的 audio_vector（一次 GPU forward 一批）
        if audio_batch_queue:
            audio_target = vector_targets.get("audio_vector")
            if audio_target is None:
                for _path, file_uuid, _meta, _is_shadow, _fp in audio_batch_queue:
                    failures["audio_vector"] += 1
                    db_manager.set_artifact_state(
                        project_id, file_uuid, "audio_vector", "failed",
                        error_code="audio_index_failed",
                    )
            else:
                entries = [
                    (path, file_uuid, metadata)
                    for path, file_uuid, metadata, _is_shadow, _fp in audio_batch_queue
                ]
                # 分块落库：整批 5 万条一次性编码容易触发批量规模相关的
                # CUDA 偶发挂起；按 256 条分块（2048 实测 chroma rust upsert
                # 长时间停滞，512 实测 mel 内存峰值可致进程崩溃），块间清空显存。
                # 分块大小调小，配合"每块落库即标记"，前端进度能持续跳动
                AUDIO_FLUSH_CHUNK = 4
                ok_set: set = set()
                marked_audio: set = set()
                marked_count = 0
                queue_by_uuid = {item[1]: item for item in audio_batch_queue}
                _chunk_timeout = float(os.environ.get("ECHOMIND_ENCODE_CHUNK_TIMEOUT", "300") or 300)
                _single_timeout = float(os.environ.get("ECHOMIND_ENCODE_SINGLE_TIMEOUT", "60") or 60)
                _last_error = ""
                for ci in range(0, len(entries), AUDIO_FLUSH_CHUNK):
                    # 取消要在每块之间生效：块内编码不可中断，块与块之间必须能停
                    _job = db_manager.get_job(job_id)
                    if _job and _job["cancel_requested"]:
                        for _p, _fid, _m, _sh, _fp in entries[ci:]:
                            if not _sh:
                                db_manager.set_artifact_state(
                                    project_id, _fid, "audio_vector", "pending"
                                )
                        db_manager.update_job(
                            job_id, state="cancelled", stage="cancelled",
                            processed=min(ci, len(entries)),
                        )
                        return
                    chunk = entries[ci:ci + AUDIO_FLUSH_CHUNK]
                    try:
                        # 单批看门狗：坏文件会让编码永久挂起，超时后标记失败并重启 worker
                        chunk_ok = await asyncio.wait_for(
                            _run_model_work(audio_target.add_audio_batch, chunk),
                            timeout=_chunk_timeout,
                        )
                        if chunk_ok:
                            ok_set.update(chunk_ok)
                    except asyncio.TimeoutError:
                        _last_error = f"编码超时（>{int(_chunk_timeout)}s）"
                        logger.error(
                            "[索引] 编码超时（>%ss），疑似损坏文件，标记失败并重启 worker: %s",
                            int(_chunk_timeout), "|".join(p for p, _f, _m in chunk),
                        )
                        try:
                            from core.embedder import get_embedder
                            _emb = get_embedder()
                            if _emb is not None:
                                _emb.release_gpu()
                        except Exception:
                            pass
                        # 拆成单文件重试：只有真正卡死的那个会被记为失败，
                        # 同批其它正常文件照样入库。
                        for _single in chunk:
                            try:
                                _ok = await asyncio.wait_for(
                                    _run_model_work(audio_target.add_audio_batch, [_single]),
                                    timeout=_single_timeout,
                                )
                                if _ok:
                                    ok_set.update(_ok)
                            except asyncio.TimeoutError:
                                # 策略：编码超时**不**写毒文件名单（宁可漏封、不要误封）。
                                # 这里原来写的是 `路径\t时间戳\t1` 三列，而
                                # core.embedder._load_blacklist 只认两列（多出来的
                                # \t1 让 float(ts) 抛异常 → 当成"无时间戳"忽略），
                                # 所以这条写入从来没生效过。2026-10-31 有一条假名单
                                # 把一个正常配乐卡了 3 天（见 docs/长ID3音频向量-*），
                                # 因此保持"只记日志、不封禁"：超时本轮记 failed，
                                # 下一轮还会重试，不会永久跳过。
                                logger.warning(
                                    "[索引] 单文件编码超时（>%ss），本轮记失败但不禁用: %s",
                                    int(_single_timeout), _single[0],
                                )
                            except Exception:
                                pass
                    except Exception as exc:
                        _last_error = f"{type(exc).__name__}: {exc}"[:200]
                        logger.exception("批量 audio_vector 落库失败")
                        try:
                            logger.error("AUDIO_BATCH_FAIL_PATHS=%s",
                                         "|".join(p for p, _fid, _m in chunk))
                        except Exception:
                            pass
                    if ci + AUDIO_FLUSH_CHUNK < len(entries):
                        try:
                            import torch as _torch
                            if _torch.cuda.is_available():
                                _torch.cuda.empty_cache()
                        except Exception:
                            pass
                    # 立即落库这一块：前端「已索引」能随处理逐块 +N
                    for _p2, _fid2, _m2 in chunk:
                        if _fid2 in marked_audio:
                            continue
                        marked_audio.add(_fid2)
                        pair = queue_by_uuid.get(_fid2)
                        if pair is None:
                            continue
                        _path3, _uuid3, _meta3, _is_shadow3, _fp3 = pair
                        if _fid2 in ok_set:
                            if _is_shadow3:
                                shadow_success["audio_vector"].append(_fid2)
                            else:
                                db_manager.set_artifact_state(
                                    project_id, _fid2, "audio_vector", "ready",
                                    source_fingerprint=_fp3,
                                )
                        else:
                            failures["audio_vector"] += 1
                            # 失败原因要能定位：带上 worker 回报的具体原因、时长、
                            # 采样率、声道，否则只看「批量编码未产出向量」根本分不清
                            # 是损坏、超时、被黑名单拦住还是格式不支持（B5 / B9）。
                            try:
                                from core.embedder import _MEL_FAIL_REASONS

                                _why = str(_MEL_FAIL_REASONS.get(str(_path3 or "")) or "")
                            except Exception:
                                _why = ""
                            _detail = (
                                "%s｜%s%s｜%ss｜%sHz｜%sch"
                                % (
                                    os.path.basename(str(_path3 or "")),
                                    _last_error or "批量编码未产出向量",
                                    ("（%s）" % _why) if _why else "（原因未知）",
                                    (_meta3 or {}).get("duration", 0),
                                    (_meta3 or {}).get("sample_rate", 0),
                                    (_meta3 or {}).get("channels", 0),
                                )
                            )[:400]
                            logger.warning("[索引] 音频失败: %s", _detail)
                            _fail_code = _artifact_failure_code(
                                _why or _last_error, "audio_index_failed"
                            )
                            _is_decode_fail = _fail_code == DECODE_FAILED_ERROR_CODE
                            if _is_shadow3:
                                shadow_outcomes["audio_vector"][_fid2] = {
                                    "state": "failed",
                                    "error_code": _fail_code,
                                    "error_message": _detail,
                                    "permanent": _is_decode_fail,
                                }
                            else:
                                db_manager.set_artifact_state(
                                    project_id, _fid2, "audio_vector", "failed",
                                    error_code=_fail_code,
                                    error_message=_detail,
                                )
                        marked_count += 1
                        try:
                            _index_progress["audio"] = _index_progress.get("audio", 0) + 1
                        except Exception:
                            pass
                    try:
                        # 只推进 processed，不动 total：total 是整轮任务的总数，
                        # 改成音频队列长度会让界面在阶段切换瞬间显示成 100%（B1）。
                        # 只更新阶段：processed 由外层按工件推进，这里再写一次会让
                        # 进度数字来回跳（500 → 96 → 416 这种，B1）。
                        db_manager.update_job(job_id, stage="audio_vector")
                    except Exception:
                        pass
                for path, file_uuid, _meta, is_shadow, source_fingerprint in audio_batch_queue:
                    if file_uuid in marked_audio:
                        continue
                    if file_uuid in ok_set:
                        if is_shadow:
                            shadow_success["audio_vector"].append(file_uuid)
                        else:
                            db_manager.set_artifact_state(
                                project_id, file_uuid, "audio_vector", "ready",
                                source_fingerprint=source_fingerprint,
                            )
                    else:
                        failures["audio_vector"] += 1
                        try:
                            from core.embedder import _MEL_FAIL_REASONS as _REASONS

                            _why2 = str(_REASONS.get(str(path or "")) or "")
                        except Exception:
                            _why2 = ""
                        _code2 = _artifact_failure_code(_why2, "audio_index_failed")
                        if is_shadow:
                            shadow_outcomes["audio_vector"][file_uuid] = {
                                "state": "failed",
                                "error_code": _code2,
                                "error_message": "批量编码未产出向量（%s）" % (_why2 or "unknown"),
                                "permanent": _code2 == DECODE_FAILED_ERROR_CODE,
                            }
                        else:
                            db_manager.set_artifact_state(
                                project_id, file_uuid, "audio_vector", "failed",
                                error_code=_code2,
                                error_message="批量编码未产出向量（%s）" % (_why2 or "unknown"),
                            )
                            if _code2 == DECODE_FAILED_ERROR_CODE:
                                _mark_poison(path)

        # 循环尾：批量落库攒下的 text_vector（CLAP 文本一次 GPU forward 一批）
        if text_batch_queue:
            text_target = vector_targets.get("text_vector")
            if text_target is None:
                for _path, file_uuid, _meta, _is_shadow, _fp in text_batch_queue:
                    failures["text_vector"] += 1
                    db_manager.set_artifact_state(
                        project_id, file_uuid, "text_vector", "failed",
                        error_code="text_index_failed",
                    )
            else:
                TEXT_BATCH = 32
                for i in range(0, len(text_batch_queue), TEXT_BATCH):
                    _job = db_manager.get_job(job_id)
                    if _job and _job["cancel_requested"]:
                        for _p, _fid, _m, _sh, _fp in text_batch_queue[i:]:
                            if not _sh:
                                db_manager.set_artifact_state(
                                    project_id, _fid, "text_vector", "pending"
                                )
                        db_manager.update_job(
                            job_id, state="cancelled", stage="cancelled",
                            processed=min(i, len(text_batch_queue)),
                        )
                        return
                    chunk = text_batch_queue[i:i + TEXT_BATCH]
                    fingerprint = None
                    try:
                        result = await asyncio.wait_for(
                            text_target.upsert_metadata(
                                [meta for _p, _fid, meta, _is, _fp in chunk]
                            ),
                            timeout=180,
                        )
                        ok_count = int(result.get("indexed", 0) or 0)
                        fingerprint = result.get("fingerprint")
                    except Exception as exc:
                        logger.exception("批量 text_vector 落库失败")
                        if "device-side assert" in str(exc) or "CUDA 上下文已损坏" in str(exc):
                            # CUDA 上下文被断言污染，进程内不可恢复：继续跑只会把
                            # 剩余几万条全部标成 failed，进而让 needs_rebuild 常为真。
                            # 中止本轮，把剩余产物留给重启后的下一轮。
                            logger.error(
                                "文本嵌入 CUDA 上下文已损坏，中止本轮文本落库，"
                                "剩余产物保持待处理状态"
                            )
                            break
                        ok_count = 0
                    try:
                        db_manager.update_job(job_id, stage="text_vector")
                    except Exception:
                        pass
                    for j, (_p, file_uuid, _meta, is_shadow, source_fingerprint) in enumerate(chunk):
                        if j < ok_count:
                            if is_shadow:
                                shadow_success["text_vector"].append(file_uuid)
                            else:
                                db_manager.set_artifact_state(
                                    project_id, file_uuid, "text_vector", "ready",
                                    source_fingerprint=source_fingerprint,
                                    engine_fingerprint=fingerprint,
                                )
                        else:
                            failures["text_vector"] += 1
                            if is_shadow:
                                shadow_outcomes["text_vector"][file_uuid] = {
                                    "state": "failed",
                                    "error_code": "text_index_failed",
                                    "error_message": "批量编码未产出向量",
                                    "permanent": False,
                                }
                            else:
                                db_manager.set_artifact_state(
                                    project_id, file_uuid, "text_vector", "failed",
                                    error_code="text_index_failed",
                                    error_message="批量编码未产出向量",
                                )

        _mark("process")

        if shadow_kinds:
            eligible: Dict[str, Any] = {}
            for kind in shadow_kinds:
                success_count = len(set(shadow_success.get(kind, [])))
                outcomes = shadow_outcomes.get(kind, {})
                candidate_count = shadow_candidate_counts.get(kind, 0)
                all_permanently_excluded = bool(
                    candidate_count > 0
                    and len(outcomes) == candidate_count
                    and all(
                        outcome.get("state") == "failed"
                        and outcome.get("permanent")
                        for outcome in outcomes.values()
                    )
                )
                # At least one valid vector proves the target engine works.
                # An empty project or a library consisting solely of known
                # permanently unindexable audio may also activate an empty
                # verified shadow. A total transient/provider failure may not.
                if success_count > 0 or candidate_count == 0 or all_permanently_excluded:
                    eligible[kind] = vector_targets[kind]
            if eligible:
                activate_verified_shadows(
                    db_manager,
                    project_id,
                    eligible,
                    {
                        kind: len(set(shadow_success.get(kind, [])))
                        for kind in eligible
                    },
                )
                for kind in eligible:
                    engine_fingerprint = eligible[kind].get_manifest().get(
                        "engine_fingerprint"
                    )
                    for file_id in shadow_success[kind]:
                        record = db_manager.get_file_by_uuid(file_id, project_id)
                        db_manager.set_artifact_state(
                            project_id,
                            file_id,
                            kind,
                            "ready",
                            source_fingerprint=(record.source_fingerprint if record else None),
                            engine_fingerprint=engine_fingerprint,
                        )
                    for file_id, outcome in shadow_outcomes.get(kind, {}).items():
                        record = db_manager.get_file_by_uuid(file_id, project_id)
                        db_manager.set_artifact_state(
                            project_id,
                            file_id,
                            kind,
                            outcome["state"],
                            source_fingerprint=(record.source_fingerprint if record else None),
                            error_code=outcome.get("error_code"),
                            error_message=outcome.get("error_message"),
                        )
            for kind, indexer in vector_targets.items():
                if kind not in shadow_kinds:
                    db_manager.upsert_index_manifest(
                        project_id,
                        kind,
                        **_manifest_update_values(indexer.get_manifest()),
                        revision_increment=1,
                    )
                    continue
                if kind in eligible:
                    continue
                db_manager.upsert_index_manifest(
                    project_id, kind, state="rebuild_failed"
                )
        else:
            for kind, indexer in vector_targets.items():
                db_manager.upsert_index_manifest(
                    project_id,
                    kind,
                    **_manifest_update_values(indexer.get_manifest()),
                    revision_increment=1,
                )

        _mark("manifest")
        reset_optimized_searcher(project_id)
        reset_ai_chat_service(project_id)
        _mark("reset_services")
        total_failures = sum(failures.values())
        _job_stats = {"processed": len(work), "failures": total_failures}
        if _t_marks:
            logger.info(
                "[索引] 阶段耗时 %s ｜ 共 %.2fs",
                " | ".join("%s %.2fs" % (label, seconds) for label, seconds in _t_marks),
                sum(seconds for _label, seconds in _t_marks),
            )
        # 容忍批量临时跳过（未扫描区域黑名单）+ 少量永久性坏文件：只要激活成功、
        # 向量主体可用，不因个别失败项将整个任务判为失败。
        # 阈值放宽到 40000：覆盖“先测试 2.1 万条、其余稍后补全”的场景。
        if total_failures and total_failures > 40000:
            db_manager.update_job(
                job_id,
                state="failed",
                stage="done_with_errors",
                error_code="index_items_failed",
                error_message=f"{total_failures} artifact(s) failed or remain pending",
            )
        else:
            db_manager.update_job(job_id, state="completed", stage="done")
        # 单轮只处理 work_limit 条，剩下的必须接着排，否则会留下几万条 stale 没人碰
        if _truncated:
            try:
                remaining = db_manager.get_artifact_counts(project_id)
                left = sum(
                    int((remaining.get(kind) or {}).get(state, 0) or 0)
                    for kind in direct_kinds
                    for state in ("pending", "stale", "failed")
                )
                if left > 0:
                    logger.info(
                        "[索引] 本轮达到单次上限 %d 条，还剩 %d 条，排队继续",
                        len(work), left,
                    )
                    # 间隔拉到 60 秒：每轮都要重扫一遍 6.5 万条做 reconcile，
                    # 连着排会把事件循环一直按住（实测 13~25 秒的卡顿）。
                    asyncio.get_running_loop().call_later(
                        60.0,
                        lambda: _schedule_project_reconcile(
                            project_id, tuple(direct_kinds), reason="continue"
                        ),
                    )
            except Exception as exc:
                logger.debug("排队续跑失败: %s", exc)
        return _job_stats
    except Exception as exc:
        logger.exception(f"索引修复任务失败: {exc}")
        db_manager.update_job(
            job_id, state="failed", stage="failed",
            error_code="index_job_failed", error_message=str(exc),
        )
        return {"processed": 0, "failures": 1, "error": str(exc)[:200]}


# ==================== 文件列表 ====================

# 标签筛选结果缓存：(project, tag, limit) -> (时间戳, payload)。
# 系统标签的 JSON 展开要 2 秒，同一标签反复点没必要重扫。
_TAG_QUERY_CACHE: Dict[Any, Any] = {}

@app.get("/api/v1/files/by-ids")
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


@app.get("/api/v1/files")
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


# ==================== 描述包（可移植） ====================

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


@app.post("/api/v1/metadata/preview")
async def metadata_preview(payload: Dict[str, Any], project_id: str = Query(default="default")):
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
        _schedule_project_reconcile(project_id, ("text_vector",), reason="metadata_apply")
    except Exception as exc:
        logger.debug("标记/重建文本索引失败: %s", exc)


@app.post("/api/v1/metadata/apply")
async def metadata_apply(
    payload: Dict[str, Any],
    background_tasks: BackgroundTasks,
    project_id: str = Query(default="default"),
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

@app.post("/api/export/clip", response_model=schemas.ClipResponse)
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

@app.delete("/api/temp/{file_path:path}")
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

@app.post("/api/audio/fade", response_model=schemas.FadeResponse)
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

@app.post("/api/export/clip_with_fade", response_model=schemas.ClipResponse)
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

@app.get("/api/clip/verify")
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


# ==================== 临时文件路径配置 ====================

@app.get("/api/v1/config/temp-dir", response_model=schemas.TempDirResponse)
async def get_temp_dir():
    """
    获取当前临时文件存放目录
    """
    return schemas.TempDirResponse(
        temp_dir=config.get_temp_clip_dir(),
        default_dir=config.DEFAULT_TEMP_CLIP_DIR
    )


@app.post("/api/v1/config/temp-dir", response_model=schemas.TempDirResponse)
async def set_temp_dir(request: schemas.TempDirRequest):
    """
    设置临时文件存放目录
    
    - **temp_dir**: 新的临时文件目录路径
    """
    import json
    
    new_dir = request.temp_dir
    
    # 验证路径安全性，防止路径遍历攻击
    if not validate_path(new_dir):
        raise HTTPException(status_code=400, detail="路径包含非法字符")
    
    # 验证路径是否存在
    if not os.path.exists(new_dir):
        raise HTTPException(status_code=400, detail="指定的目录不存在")
    
    if not os.path.isdir(new_dir):
        raise HTTPException(status_code=400, detail="指定的路径不是目录")
    
    # 保存到用户数据目录；config.get_temp_clip_dir() 也从这里读取
    config_path = config.get_user_data_dir() / "user_config.json"
    
    try:
        # 确保配置目录存在
        config_path.parent.mkdir(parents=True, exist_ok=True)
        
        # 读取现有配置或创建新配置
        if config_path.exists():
            with config_path.open('r', encoding='utf-8') as f:
                current_config = json.load(f)
        else:
            current_config = {}
        
        # 更新临时文件目录
        current_config['tempClipDir'] = new_dir
        
        # 保存配置
        with config_path.open('w', encoding='utf-8') as f:
            json.dump(current_config, f, ensure_ascii=False, indent=2)

        config.TEMP_CLIP_DIR = config.get_temp_clip_dir()
        
        logger.info(f"临时文件目录已更新: {new_dir}")
        
        return schemas.TempDirResponse(
            temp_dir=new_dir,
            default_dir=config.DEFAULT_TEMP_CLIP_DIR,
            message="临时文件目录设置成功"
        )
        
    except Exception as e:
        logger.error(f"设置临时文件目录失败: {e}")
        raise HTTPException(status_code=500, detail=f"设置失败: {str(e)}")


@app.get("/api/v1/disk-space")
async def get_disk_space():
    """
    获取临时文件目录所在磁盘的空间信息
    """
    try:
        import shutil
        temp_dir = config.get_temp_clip_dir()
        
        # 获取磁盘使用情况
        usage = shutil.disk_usage(temp_dir)
        
        return {
            "success": True,
            "path": temp_dir,
            "total_bytes": usage.total,
            "used_bytes": usage.used,
            "free_bytes": usage.free
        }
    except Exception as e:
        logger.error(f"获取磁盘空间失败: {e}")
        raise HTTPException(status_code=500, detail=f"获取磁盘空间失败: {str(e)}")


def _is_clip_temp_file(name: str) -> bool:
    """裁切临时文件只认我们自己生成的 clip_<时间戳>_<随机>.wav。
    用户如果把临时目录指到剪辑工程里，那里面还有他自己的素材，绝对不能一起删。"""
    lower = name.lower()
    if not lower.startswith("clip_"):
        return False
    return lower.endswith(".wav") or lower.endswith(".mp3")


def _iter_clip_temp_files(temp_dir):
    if not os.path.isdir(temp_dir):
        return
    for dirpath, _dirnames, filenames in os.walk(temp_dir):
        for name in filenames:
            if not _is_clip_temp_file(name):
                continue
            full = os.path.join(dirpath, name)
            try:
                yield full, os.path.getsize(full)
            except OSError:
                continue


@app.get("/api/v1/temp-clips/stats")
async def temp_clips_stats():
    """临时裁切文件有多少、占多大 —— 清理前先告诉用户，别盲删。"""
    try:
        temp_dir = config.get_temp_clip_dir()
        count = 0
        total_bytes = 0
        for _full, size in _iter_clip_temp_files(temp_dir):
            count += 1
            total_bytes += size
        return {
            "success": True,
            "temp_dir": temp_dir,
            "count": count,
            "bytes": total_bytes,
        }
    except Exception as e:
        logger.error(f"统计临时文件失败: {e}")
        return {"success": False, "temp_dir": "", "count": 0, "bytes": 0, "detail": str(e)}


@app.post("/api/v1/temp-clips/clear")
async def clear_temp_clips():
    """
    清理所有临时裁切文件
    """
    try:
        temp_dir = config.get_temp_clip_dir()
        
        if not os.path.exists(temp_dir):
            return {
                "success": True,
                "deleted_count": 0,
                "freed_space": 0,
                "message": "临时文件目录不存在"
            }
        
        deleted_count = 0
        freed_space = 0
        
        # 只删我们自己生成的 clip_*.wav。
        # 临时目录可能被用户指到剪辑工程里，那儿的其它文件一概不碰。
        for full, file_size in list(_iter_clip_temp_files(temp_dir)):
            try:
                os.remove(full)
                deleted_count += 1
                freed_space += file_size
            except Exception as e:
                logger.warning(f"删除文件失败 {full}: {e}")
        
        logger.info(f"清理临时文件完成: 删除 {deleted_count} 项, 释放 {freed_space} 字节")
        
        return {
            "success": True,
            "deleted_count": deleted_count,
            "freed_space": freed_space,
            "message": f"已清理 {deleted_count} 个文件，释放 {freed_space / (1024*1024):.2f} MB"
        }
    except Exception as e:
        logger.error(f"清理临时文件失败: {e}")
        raise HTTPException(status_code=500, detail=f"清理失败: {str(e)}")


# ==================== 工程管理 API ====================

# 注意：/api/v1/projects/recent 必须在 /api/v1/projects/{project_id} 之前定义
# 否则 FastAPI 会将 "recent" 匹配为 project_id 参数


# ==================== 工程文件和文件夹管理 ====================

# ==================== 用户自定义文件夹 API ====================

# ==================== AI Chat API ====================

def _text_embedding_config_signature(provider: str, provider_config: Dict[str, Any]) -> str:
    """Fingerprint only settings that can change persisted text vectors."""
    import hashlib

    relevant = {
        "provider": provider,
        "type": provider_config.get("type"),
        "base_url": str(provider_config.get("base_url", "")).rstrip("/"),
        "model": provider_config.get("model"),
        "model_name": provider_config.get("model_name"),
        "dimension": provider_config.get("dimension"),
        "revision": provider_config.get("revision"),
        "preprocessing_version": provider_config.get("preprocessing_version"),
    }
    encoded = json.dumps(relevant, ensure_ascii=True, sort_keys=True).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


# ==================== 主入口 ====================

if __name__ == "__main__":
    # PyInstaller 打包后的 Windows 多进程支持
    import sys
    import socket
    import multiprocessing
    multiprocessing.freeze_support()

    # 冻结环境里 melworker.py 不再是磁盘上的独立脚本，
    # 由本 exe 用 --mel-worker 参数复用自身充当 worker 子进程。
    if "--mel-worker" in sys.argv:
        from core.melworker import _main as _run_mel_worker
        _run_mel_worker()
        raise SystemExit(0)

    # OmniVoice 内置引擎的推理子进程（同 melworker 套路，隔离 CUDA 崩溃）
    if "--omnivoice-worker" in sys.argv:
        from core.omnivoice_worker import _main as _run_omni_worker
        _run_omni_worker()
        raise SystemExit(0)

    # 自动寻找可用端口（避免端口冲突）
    _port = config.PORT
    for _attempt in range(20):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as _s:
                _s.bind((config.HOST, _port))
                break
        except OSError:
            _port += 1
    else:
        print(f"[FATAL] No free port found in range {config.PORT}–{config.PORT + 19}", flush=True)
        sys.exit(1)

    if _port != config.PORT:
        print(f"[SoundBot] Port {config.PORT} busy, using port {_port}", flush=True)
    print(f"[SoundBot] BOUND_PORT={_port}", flush=True)

    # 必须传 app 对象而非字符串 "main:app"
    # 字符串形式会让 uvicorn 尝试 importlib.import_module("main")，
    # 在 PyInstaller 冻结环境中会失败：Could not import module "main"
    uvicorn.run(
        app,
        host=config.HOST,
        port=_port,
        log_level="info"
    )
