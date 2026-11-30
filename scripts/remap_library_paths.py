#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""库根改名后，把 files.path / canonical_path 从旧根重映射到当前库根。

用法：
  python scripts/remap_library_paths.py --dry-run     # 只看能修多少
  python scripts/remap_library_paths.py --apply       # 真写

规则：文件按「当前库根 + 尾部相对路径」重映射；目标 canonical_path 已被同工程
另一条记录占用时，把标签并过去、删掉悬空记录（和 API 的修复路径行为一致）。
"""
from __future__ import annotations

import argparse
import os
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

DB = Path(os.environ.get("APPDATA", "")) / "EchoMind" / "db" / "soundmind.db"


def load_roots(con):
    try:
        rows = con.execute("SELECT path FROM library_roots").fetchall()
    except sqlite3.Error:
        return []
    return [str(r[0]) for r in rows if r and r[0]]


def remap(old_path: str, roots):
    if os.path.exists(old_path):
        return ""
    parts = str(old_path).replace("\\", "/").split("/");
    parts = [p for p in parts if p]
    for root in roots:
        for take in range(min(6, len(parts) - 1), 0, -1):
            cand = os.path.join(root, *parts[-take:])
            if os.path.exists(cand):
                return cand
    return ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--db", default=str(DB))
    args = ap.parse_args()
    con = sqlite3.connect(args.db)
    con.row_factory = sqlite3.Row
    roots = load_roots(con)
    print("库根:", roots or "(空)")
    rows = con.execute("SELECT id, file_uuid, project_id, path, canonical_path FROM files").fetchall()
    missing = [r for r in rows if r["path"] and not os.path.exists(r["path"])]
    print("记录:", len(rows), "| 路径不存在:", len(missing))
    fixable = []
    for r in missing:
        new = remap(r["path"], roots)
        if new:
            fixable.append((r, new))
    print("可重映射:", len(fixable))
    for r, new in fixable[:10]:
        print("  ", r["path"], "->", new)
    if not args.apply:
        print("干跑结束（加 --apply 才写库）")
        return 0
    updated = merged = conflicts = 0
    for r, new in fixable:
        canonical = os.path.normcase(os.path.abspath(new))
        con.execute("SAVEPOINT rmp")
        try:
            occ = con.execute(
                "SELECT id FROM files WHERE project_id=? AND canonical_path=? AND id<>? LIMIT 1",
                (r["project_id"], canonical, r["id"]),
            ).fetchone()
            if occ:
                con.execute(
                    "INSERT OR IGNORE INTO file_tags(file_id, tag_id) SELECT ?, tag_id FROM file_tags WHERE file_id=?",
                    (occ[0], r["id"]),
                )
                con.execute("DELETE FROM file_tags WHERE file_id=?", (r["id"],))
                con.execute("DELETE FROM files WHERE id=?", (r["id"],))
                merged += 1
            else:
                con.execute(
                    "UPDATE files SET path=?, canonical_path=?, updated_at=? WHERE id=?",
                    (new, canonical, datetime.now().isoformat(), r["id"]),
                )
                updated += 1
            con.execute("RELEASE rmp")
        except Exception as exc:
            con.execute("ROLLBACK TO rmp")
            con.execute("RELEASE rmp")
            conflicts += 1
            print("  冲突:", r["id"], exc)
    con.commit()
    left = con.execute("SELECT count(*) FROM files WHERE path LIKE ?", ("%" + os.sep + "回声音效管理器" + os.sep + "%",)).fetchone()[0]
    print("完成: updated=%d merged=%d conflicts=%d | 残留旧根记录 %d" % (updated, merged, conflicts, left))
    return 0


if __name__ == "__main__":
    sys.exit(main())
