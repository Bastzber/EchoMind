# -*- coding: utf-8 -*-
"""数据库迁移：schema_version + 有序迁移脚本。

为什么需要：库里现在 6.5 万条 / 186 GB，结构一变（加列、改路径规范、换向量度量）
没有迁移就只能让用户「删库重导」—— 重导 + 重算向量 + 重算波形要几小时到一天。

约定：
- 每个迁移是一个函数，接收 DatabaseManager，自己保证幂等（IF NOT EXISTS / 先查再改）。
- 版本号单调递增，写进 schema_migrations 表；已应用的不再跑。
- 任何一步抛异常就整批停下，日志里写清楚卡在哪个版本，不会留半截状态给用户。

新增迁移：在 MIGRATIONS 末尾追加 (版本号, 名字, 函数)。
"""
from __future__ import annotations

import logging
from datetime import datetime
from typing import Any, Callable, Dict, List, Tuple

logger = logging.getLogger(__name__)

MigrationFn = Callable[[Any], None]


def _table_exists(db_manager: Any, name: str) -> bool:
    with db_manager.get_cursor() as cursor:
        row = cursor.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name=?", (name,)
        ).fetchone()
    return bool(row)


def _column_exists(db_manager: Any, table: str, column: str) -> bool:
    with db_manager.get_cursor() as cursor:
        rows = cursor.execute("PRAGMA table_info(%s)" % table).fetchall()
    return any(str(row[1]) == column for row in rows)


def ensure_registry(db_manager: Any) -> None:
    """建迁移登记表（幂等）。"""
    with db_manager.get_cursor() as cursor:
        cursor.execute(
            "CREATE TABLE IF NOT EXISTS schema_migrations ("
            " version INTEGER PRIMARY KEY,"
            " name TEXT NOT NULL,"
            " applied_at TEXT NOT NULL)"
        )


def current_version(db_manager: Any) -> int:
    ensure_registry(db_manager)
    with db_manager.get_cursor() as cursor:
        row = cursor.execute("SELECT COALESCE(MAX(version), 0) FROM schema_migrations").fetchone()
    return int(row[0] or 0)


def _m0001_baseline(db_manager: Any) -> None:
    """基线：把现有库标记为 1。这一版之前的库结构都算「1」。"""
    return None


def _m0002_ai_description(db_manager: Any) -> None:
    """给 files 补 ai_description 列（老库可能没有）。"""
    if not _column_exists(db_manager, "files", "ai_description"):
        with db_manager.get_cursor() as cursor:
            cursor.execute("ALTER TABLE files ADD COLUMN ai_description TEXT")
        logger.info("[Migrate] files.ai_description 已补列")


def _m0003_hash_state(db_manager: Any) -> None:
    """给 files 补 hash_state 列，并把已有 sha256 的行标成已算。"""
    if not _column_exists(db_manager, "files", "hash_state"):
        with db_manager.get_cursor() as cursor:
            cursor.execute("ALTER TABLE files ADD COLUMN hash_state INTEGER DEFAULT 0")
        logger.info("[Migrate] files.hash_state 已补列")
    with db_manager.get_cursor() as cursor:
        cursor.execute(
            "UPDATE files SET hash_state=1 WHERE hash_state IS NULL OR hash_state=0 "
            "AND sha256 IS NOT NULL AND TRIM(sha256)<>''"
        )


def _m0004_excluded_files(db_manager: Any) -> None:
    """排除表（重读目录不再补录已移除的文件）。"""
    if not _table_exists(db_manager, "excluded_files"):
        with db_manager.get_cursor() as cursor:
            cursor.execute(
                "CREATE TABLE IF NOT EXISTS excluded_files ("
                " project_id TEXT NOT NULL,"
                " path TEXT NOT NULL,"
                " reason TEXT,"
                " created_at TEXT,"
                " PRIMARY KEY (project_id, path))"
            )
        logger.info("[Migrate] excluded_files 表已建")


def _m0005_prune_orphan_artifacts(db_manager: Any) -> None:
    """删掉孤儿工件 + 建热路径覆盖索引（计数/搜索不再回查大表）。"""
    with db_manager.get_cursor() as cursor:
        cursor.execute(
            "DELETE FROM file_artifacts WHERE NOT EXISTS "
            "(SELECT 1 FROM files WHERE files.file_uuid = file_artifacts.file_uuid)"
        )
        removed = cursor.rowcount
        # 65k 文件实测（本机真库副本）：
        #   get_search_rows 走覆盖索引：1200ms -> 150ms
        #   hash_progress 走 (project_id, hash_state)：186ms -> 1ms
        #   get_folder_counts 走 (project_id, path)：240ms -> 38ms
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_files_search_cover ON files("
            "project_id, created_at DESC, file_uuid, path, filename, duration, "
            "file_size, sample_rate, channels, tags, ai_description)"
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_files_project_hash "
            "ON files(project_id, hash_state)"
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_files_project_path "
            "ON files(project_id, path)"
        )
    logger.info("[Migrate] 清理孤儿工件 %s 条", removed)


MIGRATIONS: List[Tuple[int, str, MigrationFn]] = [
    (1, "baseline", _m0001_baseline),
    (2, "files.ai_description", _m0002_ai_description),
    (3, "files.hash_state", _m0003_hash_state),
    (4, "excluded_files", _m0004_excluded_files),
    (5, "prune_orphan_artifacts", _m0005_prune_orphan_artifacts),
]


def pending(db_manager: Any) -> List[Tuple[int, str]]:
    have = current_version(db_manager)
    return [(v, n) for (v, n, _fn) in MIGRATIONS if v > have]


def apply(db_manager: Any) -> Dict[str, Any]:
    """应用所有未执行的迁移；返回 {from, to, applied:[...]}。"""
    ensure_registry(db_manager)
    start = current_version(db_manager)
    applied: List[Dict[str, Any]] = []
    for version, name, fn in MIGRATIONS:
        if version <= start:
            continue
        logger.info("[Migrate] 应用 %s %s", version, name)
        fn(db_manager)
        with db_manager.get_cursor() as cursor:
            cursor.execute(
                "INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)",
                (version, name, datetime.now().isoformat()),
            )
        applied.append({"version": version, "name": name})
    end = current_version(db_manager)
    if applied:
        logger.info("[Migrate] 完成：%s → %s，共 %d 个", start, end, len(applied))
    return {"from": start, "to": end, "applied": applied}
