# -*- coding: utf-8 -*-
"""数据库迁移 CLI。

用法：
  python scripts/migrate.py --status   # 看当前版本与待应用迁移
  python scripts/migrate.py --apply    # 应用（幂等，可重复跑）

后端启动时会自动调用同一套迁移（core/migrations.py），这里只是给运维一个手动入口。
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    import config
    from core.database import DatabaseManager
    from core import migrations

    db_path = str(config.get_user_data_dir() / "db" / "soundmind.db")
    manager = DatabaseManager(db_path)
    have = migrations.current_version(manager)
    todo = migrations.pending(manager)
    if args.status or not args.apply:
        print("数据库：%s" % db_path)
        print("当前版本：%s" % have)
        if todo:
            print("待应用：")
            for version, name in todo:
                print("  %s  %s" % (version, name))
        else:
            print("没有待应用的迁移")
        return 0

    result = migrations.apply(manager)
    print("完成：%s → %s，应用 %d 个" % (result["from"], result["to"], len(result["applied"])))
    for item in result["applied"]:
        print("  + %s %s" % (item["version"], item["name"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
