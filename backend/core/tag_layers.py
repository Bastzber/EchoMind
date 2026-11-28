# -*- coding: utf-8 -*-
"""M4 标签双层：scene（场景，互斥） / attr（属性，可多选）。

现有标签都存在 files.tags 的 JSON 数组里，这里做两件事：
1. 建 tags / file_tags 两张表
2. 首次启动时把 files.tags 迁移成 tag 记录（默认层 attr），之后可提升为 scene
"""

import json
import logging
import sqlite3
import uuid
from datetime import datetime
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

LAYER_SCENE = "scene"
LAYER_ATTR = "attr"
VALID_LAYERS = (LAYER_SCENE, LAYER_ATTR)


def ensure_schema(cursor: sqlite3.Cursor) -> None:
    cursor.execute(
        "CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)"
    )
    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS tags (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL DEFAULT 'default',
            name TEXT NOT NULL,
            layer TEXT NOT NULL DEFAULT 'attr',
            color TEXT,
            sort_order INTEGER DEFAULT 0,
            created_at TEXT
        )
        """
    )
    cursor.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_name ON tags(project_id, name)"
    )
    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS file_tags (
            project_id TEXT NOT NULL,
            file_uuid TEXT NOT NULL,
            tag_id TEXT NOT NULL,
            created_at TEXT,
            PRIMARY KEY (project_id, file_uuid, tag_id)
        )
        """
    )
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS idx_file_tags_tag ON file_tags(project_id, tag_id)"
    )
    # 统计标签用量是「按 tag_id 聚合」，上面那个索引的前缀是 project_id，
    # 聚合时用不上；补一个 tag_id 打头的索引（388k 行的库里建一次约 1 秒）
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS idx_file_tags_tagid ON file_tags(tag_id, project_id)"
    )
    # origin: 'user' = 用户自己手打/新建的标签（左栏只显示这些）
    #         'ai'   = 从 files.tags 回填的 AI 标签（只用于搜索，不上左栏）
    cols = {row[1] for row in cursor.execute("PRAGMA table_info(tags)").fetchall()}
    if "origin" not in cols:
        cursor.execute("ALTER TABLE tags ADD COLUMN origin TEXT NOT NULL DEFAULT 'ai'")


def migrate_from_files(cursor: sqlite3.Cursor, project_id: str = "default") -> int:
    """把 files.tags 的 JSON 数组迁移到 tags + file_tags，返回迁移的关联数。"""
    rows = cursor.execute(
        "SELECT file_uuid, tags FROM files WHERE project_id=? AND tags IS NOT NULL AND tags != '[]'",
        (project_id,),
    ).fetchall()
    if not rows:
        return 0

    existing = {
        name: tag_id
        for tag_id, name in cursor.execute(
            "SELECT id, name FROM tags WHERE project_id=?", (project_id,)
        ).fetchall()
    }
    linked = 0
    now = datetime.now().isoformat()
    for file_uuid, raw in rows:
        try:
            names = json.loads(raw) if isinstance(raw, str) else (raw or [])
        except Exception:
            continue
        if not isinstance(names, list):
            continue
        for name in names:
            name = str(name).strip()
            if not name:
                continue
            tag_id = existing.get(name)
            if not tag_id:
                tag_id = "tag_" + uuid.uuid4().hex[:10]
                cursor.execute(
                    "INSERT OR IGNORE INTO tags (id, project_id, name, layer, sort_order, created_at) "
                    "VALUES (?,?,?,?,?,?)",
                    (tag_id, project_id, name, LAYER_ATTR, 0, now),
                )
                existing[name] = tag_id
            cursor.execute(
                "INSERT OR IGNORE INTO file_tags (project_id, file_uuid, tag_id, created_at) "
                "VALUES (?,?,?,?)",
                (project_id, file_uuid, tag_id, now),
            )
            linked += 1
    return linked


def list_tags(
    cursor: sqlite3.Cursor, project_id: str = "default", origin: Optional[str] = None
) -> List[Dict[str, Any]]:
    # 以前是 tags LEFT JOIN file_tags 再 GROUP BY：标签一多（5000+）就是
    # 每个标签扫一遍几十万行的 file_tags，实测 65k 文件的库上要 291 秒，
    # 而且它跑在事件循环里，整条后端都被堵住。
    # 改成先在 file_tags 上按 tag_id 聚合一次（小表），再和 tags join。
    sql = """
        SELECT t.id, t.name, t.layer, t.color, t.sort_order, COALESCE(c.n, 0) AS cnt
        FROM tags t
        LEFT JOIN (
            SELECT tag_id, COUNT(*) AS n
            FROM file_tags
            WHERE project_id = ?
            GROUP BY tag_id
        ) c ON c.tag_id = t.id
        WHERE t.project_id = ?
        """
    params: List[Any] = [project_id, project_id]
    if origin:
        sql += " AND t.origin=?"
        params.append(origin)
    sql += " ORDER BY t.layer DESC, t.sort_order, cnt DESC"
    rows = cursor.execute(sql, tuple(params)).fetchall()
    return [
        {
            "id": r[0],
            "name": r[1],
            "layer": r[2],
            "color": r[3],
            "sort_order": r[4],
            "count": r[5],
        }
        for r in rows
    ]


def set_layer(cursor: sqlite3.Cursor, project_id: str, tag_id: str, layer: str) -> bool:
    if layer not in VALID_LAYERS:
        return False
    cursor.execute(
        "UPDATE tags SET layer=? WHERE id=? AND project_id=?", (layer, tag_id, project_id)
    )
    return cursor.rowcount > 0


def set_origin(cursor: sqlite3.Cursor, project_id: str, tag_id: str, origin: str) -> bool:
    """改标签来源：'user' 上左栏「我的标签」，'ai' 只参与搜索。"""
    if origin not in ("user", "ai"):
        return False
    cursor.execute(
        "UPDATE tags SET origin=? WHERE id=? AND project_id=?",
        (origin, tag_id, project_id),
    )
    return cursor.rowcount > 0


def rename_tag(cursor: sqlite3.Cursor, project_id: str, tag_id: str, name: str) -> bool:
    name = str(name or "").strip()
    if not name:
        return False
    try:
        cursor.execute(
            "UPDATE tags SET name=? WHERE id=? AND project_id=?", (name, tag_id, project_id)
        )
    except sqlite3.IntegrityError:
        return False
    return cursor.rowcount > 0


def delete_tag(cursor: sqlite3.Cursor, project_id: str, tag_id: str) -> bool:
    cursor.execute(
        "DELETE FROM file_tags WHERE project_id=? AND tag_id=?", (project_id, tag_id)
    )
    cursor.execute("DELETE FROM tags WHERE id=? AND project_id=?", (tag_id, project_id))
    return cursor.rowcount > 0


def file_tag_ids(cursor: sqlite3.Cursor, project_id: str, file_uuid: str) -> List[str]:
    """某个文件挂的标签 id；顺序跟 file_tag_names 一致（按名字排），方便前端配对。"""
    return [
        r[0]
        for r in cursor.execute(
            "SELECT ft.tag_id FROM file_tags ft "
            "JOIN tags t ON t.id = ft.tag_id AND t.project_id = ft.project_id "
            "WHERE ft.project_id=? AND ft.file_uuid=? "
            "ORDER BY t.name",
            (project_id, file_uuid),
        ).fetchall()
    ]


def file_tag_names(cursor: sqlite3.Cursor, project_id: str, file_uuid: str) -> List[str]:
    """某个文件挂的「我的标签」名字列表。"""
    return [
        r[0]
        for r in cursor.execute(
            "SELECT t.name FROM file_tags ft "
            "JOIN tags t ON t.id = ft.tag_id AND t.project_id = ft.project_id "
            "WHERE ft.project_id=? AND ft.file_uuid=? "
            "ORDER BY t.name",
            (project_id, file_uuid),
        ).fetchall()
        if r[0]
    ]


def set_file_tags(
    cursor: sqlite3.Cursor, project_id: str, file_uuid: str, tag_ids: List[str]
) -> None:
    """设置某文件的标签；scene 层最多一个（约束）。"""
    scene_ids = set(
        r[0]
        for r in cursor.execute(
            "SELECT id FROM tags WHERE project_id=? AND layer='scene'", (project_id,)
        ).fetchall()
    )
    chosen = [t for t in tag_ids if t]
    scenes = [t for t in chosen if t in scene_ids]
    if len(scenes) > 1:
        raise ValueError("场景标签只能有一个")
    now = datetime.now().isoformat()
    cursor.execute(
        "DELETE FROM file_tags WHERE project_id=? AND file_uuid=?", (project_id, file_uuid)
    )
    for tag_id in chosen:
        cursor.execute(
            "INSERT OR IGNORE INTO file_tags (project_id, file_uuid, tag_id, created_at) "
            "VALUES (?,?,?,?)",
            (project_id, file_uuid, tag_id, now),
        )
