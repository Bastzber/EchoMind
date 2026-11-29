# -*- coding: utf-8 -*-
"""跨模块共享的运行时状态（不依赖任何其它业务模块，谁都能 import）。

为什么单独拉一个文件：
  索引/导入这条流水线有一批「全局状态」——停机标志、正在删除的工程、
  每个工程的索引锁、自动索引任务注册表、哈希补算标志。
  以前它们散在 backend/main.py 顶部，路由模块只能通过 `_deps` 桥 `_d.attr(...)`
  隔墙取；既容易拼错名字，也让「状态归谁」变得含糊。
  现在集中在这里：main.py 和 api/routers/* 直接 import，不再借。

注意：这些都是「同一进程内共享的可变对象」。
  - set / dict 用引用共享（add / discard / pop 直接生效）
  - bool 是值语义，改的时候一律写 runtime_state.shutting_down = True
"""

import asyncio
from typing import Dict, Any

from utils.logger import logger


# 停机中：lifespan 退出时置 True，索引/导入循环看到就收手
shutting_down: bool = False

# 正在删除的工程 id（删除期间不许再往里写）
projects_deleting: set = set()

# 内容哈希补算是否在跑（一次只允许一个）
hash_task_running: bool = False

# 索引进度心跳：影子索引完成前 ready 不会变，用这个让界面看出「在动」
index_progress: Dict[str, Any] = {"audio": 0, "text": 0, "target": 0, "active": False}

# 每个工程一把索引锁（同一工程同时只跑一个索引任务）
_project_index_locks: Dict[str, asyncio.Lock] = {}

# 自动索引任务注册表（工程 -> {task, job_id, ...}）
automatic_index_tasks: Dict[str, Dict[str, Any]] = {}

# 自动续跑连续失败计数（一轮一条都没成功就别再排）
auto_chain_failures: Dict[str, int] = {}


def get_project_index_lock(project_id: str) -> asyncio.Lock:
    """取某工程的索引锁（不存在就建）。"""
    return _project_index_locks.setdefault(str(project_id), asyncio.Lock())


class SoftIndexLock:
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
        self._lock = get_project_index_lock(project_id)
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


def soft_index_lock(project_id: str, timeout: float = 0.6) -> SoftIndexLock:
    """main.py 与路由模块共用的工厂（以前是 main 里的 _soft_index_lock）。"""
    return SoftIndexLock(project_id, timeout)
