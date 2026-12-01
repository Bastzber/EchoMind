# -*- coding: utf-8 -*-
"""性能回归基线：用真实数据库代码跑一组合成数据，超过基线就失败。

为什么需要：启动 7.4 秒、搜索 8 毫秒这些数字现在只写在文档里，改坏了没人拦；
等用户反馈「怎么变慢了」，已经发出去两个版本了。

测什么（都用真实的 core.database 代码，不另写一套 SQL）：
  1) 关键词搜索 search_files（2 万条合成库）
  2) 工件计数 get_artifact_counts（6.5 万条规模时这条最贵）
  3) 列表分页查询
  4) 导入 core.database 的耗时（启动成本代理指标）

判定：实测 > 基线 × 容差 且超过地板值才算回归（避免 3ms → 6ms 这种噪声误报）。

用法：
  python scripts/check_perf_baseline.py            # 比对
  python scripts/check_perf_baseline.py --update   # 重测并写回基线
"""

from __future__ import annotations

import argparse
import importlib
import json
import os
import statistics
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))

BASELINE = ROOT / "tests" / "perf" / "baseline.json"
ROW_COUNT = 20000
TOLERANCE = 2.5
FLOOR_MS = 15.0


def seed(db_manager) -> str:
    project = "perf"
    now = "2026-01-01T00:00:00"
    with db_manager.get_cursor() as cursor:
        cursor.execute(
            "INSERT OR REPLACE INTO projects (id, name, created_at, updated_at) VALUES (?,?,?,?)",
            (project, "性能基线", now, now),
        )
        rows = []
        for i in range(ROW_COUNT):
            uuid = "perf-%08d" % i
            name = ("water_%05d.wav" % i) if i % 3 else ("glass_%05d.wav" % i)
            rows.append((uuid, project, "/lib/" + name, "/lib/" + name, name, 44100,
                         2, 1.5, 1024, now, now, "sha-%08d" % i, 1))
        cursor.executemany(
            "INSERT OR REPLACE INTO files (file_uuid, project_id, path, canonical_path, filename,"
            " sample_rate, channels, duration, file_size, created_at, updated_at, sha256, hash_state)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            rows,
        )
        artifacts = []
        for i in range(0, ROW_COUNT, 4):
            artifacts.append(("perf-%08d" % i, project, "waveform", "ready"))
        cursor.executemany(
            "INSERT OR REPLACE INTO file_artifacts (file_uuid, project_id, kind, state) VALUES (?,?,?,?)",
            artifacts,
        )
    return project


def timeit(fn, repeat: int = 3) -> float:
    values = []
    for _ in range(repeat):
        t0 = time.perf_counter()
        fn()
        values.append((time.perf_counter() - t0) * 1000)
    return round(statistics.median(values), 2)


def measure() -> dict:
    t0 = time.perf_counter()
    import core.database  # noqa: F401
    importlib.reload(sys.modules["core.database"])
    import_ms = round((time.perf_counter() - t0) * 1000, 2)

    from core.database import DatabaseManager

    tmp = tempfile.mkdtemp(prefix="echomind-perf-")
    db_path = os.path.join(tmp, "perf.db")
    manager = DatabaseManager(db_path)
    project = seed(manager)

    def search():
        manager.search_files("water")

    def counts():
        manager._artifact_counts_cache = None
        manager.get_artifact_counts(project)

    def page():
        with manager.get_cursor() as cursor:
            cursor.execute(
                "SELECT file_uuid, filename FROM files WHERE project_id=? ORDER BY created_at DESC LIMIT 100",
                (project,),
            )
            cursor.fetchall()

    return {
        "import_core_database_ms": import_ms,
        "search_files_ms": timeit(search),
        "artifact_counts_ms": timeit(counts),
        "list_page_ms": timeit(page),
        "rows": ROW_COUNT,
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--update", action="store_true")
    args = ap.parse_args()

    got = measure()
    if args.update:
        BASELINE.parent.mkdir(parents=True, exist_ok=True)
        BASELINE.write_text(json.dumps({
            "tolerance": TOLERANCE, "floor_ms": FLOOR_MS, "measured": got,
        }, ensure_ascii=False, indent=2) + chr(10), encoding="utf-8")
        print("[OK] 基线已更新：" + str(BASELINE))
        for key, value in got.items():
            print("     %-26s %s" % (key, value))
        return 0

    if not BASELINE.is_file():
        print("[FAIL] 找不到基线文件，先跑 --update")
        return 1
    base = json.loads(BASELINE.read_text(encoding="utf-8"))
    want = base.get("measured") or {}
    tol = float(base.get("tolerance") or TOLERANCE)
    floor = float(base.get("floor_ms") or FLOOR_MS)
    bad = 0
    print("项                        基线      实测      上限")
    print("-" * 58)
    for key, got_ms in got.items():
        if key == "rows":
            continue
        base_ms = float(want.get(key) or 0)
        if not base_ms:
            continue
        limit = max(base_ms * tol, floor)
        flag = "OK" if got_ms <= limit else "FAIL"
        if got_ms > limit:
            bad += 1
        print("%-24s %8.1f  %8.1f  %8.1f  %s" % (key, base_ms, got_ms, limit, flag))
    if bad:
        print("[FAIL] %d 项超出基线；确认是有意为之就跑 --update 并提交基线" % bad)
        return 1
    print("[OK] 全部在基线内")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
