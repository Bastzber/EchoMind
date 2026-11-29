# -*- coding: utf-8 -*-
"""结构护栏：搬代码 / 改结构之后先跑这个，别等 4 分钟打包完才发现断了。

只读，不改任何业务文件。检查五件事：
  1. pyflakes：backend 全目录不许有 undefined name
  2. 路由清单：和 scripts/structure_baseline.json 比对，少一条就失败（新增只提醒）
  3. _deps 桥：router 里 _d.call("x") / _d.attr("x") 的目标必须在 main 上真实存在
  4. 前端 id：渲染层 getElementById("x") / querySelector("#x") 的 x 必须存在
     （index.html 里有，或 JS 里动态创建）
  5. 原生弹窗：渲染层不许再有裸 confirm( / alert( / window.prompt(

用法：
  python scripts/check_structure.py            # 跑检查
  python scripts/check_structure.py --update   # 重建基线（确认改动是故意的再跑）
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
RENDERER = ROOT / "assets" / "renderer"
INDEX_HTML = ROOT / "index.html"
BASELINE = Path(__file__).resolve().parent / "structure_baseline.json"

failures = []
warnings = []


def fail(msg):
    failures.append(msg)


def ok(msg):
    print("  OK   " + msg)


def check_pyflakes():
    print("[1/5] pyflakes（backend 全目录）")
    try:
        proc = subprocess.run(
            [sys.executable, "-m", "pyflakes", str(BACKEND)],
            capture_output=True, text=True, timeout=300,
        )
    except Exception as exc:
        fail("跑不了 pyflakes：%s（先 pip install pyflakes）" % exc)
        return
    lines = [ln for ln in (proc.stdout or "").splitlines() if "undefined name" in ln]
    if lines:
        for ln in lines[:20]:
            fail("pyflakes: " + ln.strip())
        if len(lines) > 20:
            fail("pyflakes: 还有 %d 条未列出" % (len(lines) - 20))
        return
    ok("backend 无 undefined name")


def import_main():
    sys.path.insert(0, str(BACKEND))
    appdata = os.environ.get("APPDATA") or str(Path.home())
    os.environ.setdefault("SOUNDBOT_USER_DATA_DIR", str(Path(appdata) / "EchoMind"))
    import main  # noqa
    return main


def route_list(app):
    out = set()
    for route in app.routes:
        for method in getattr(route, "methods", []) or []:
            if method in ("HEAD", "OPTIONS"):
                continue
            out.add(method + " " + getattr(route, "path", ""))
    return sorted(out)


def check_routes(main_module, update_baseline):
    print("[2/5] 路由清单 vs 基线")
    current = route_list(main_module.app)
    if update_baseline or not BASELINE.exists():
        BASELINE.write_text(
            json.dumps({"routes": current}, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        ok("基线已写入 %s（%d 条）" % (BASELINE.name, len(current)))
        return
    baseline = set(json.loads(BASELINE.read_text(encoding="utf-8"))["routes"])
    cur = set(current)
    lost = sorted(baseline - cur)
    added = sorted(cur - baseline)
    if lost:
        for item in lost:
            fail("路由丢了: " + item)
    if added:
        warnings.append(
            "新增路由 %d 条（确认无误后跑 --update 更新基线）: %s"
            % (len(added), ", ".join(added[:5]))
        )
    if not lost:
        ok("路由 %d 条，基线内一条没少" % len(current))


def check_bridge(main_module):
    print("[3/5] _deps 桥目标可达性")
    pattern = re.compile(r"_d\.(?:call|attr)\(\s*['\"]([\w_]+)['\"]")
    missing = []
    for path in sorted((BACKEND / "api" / "routers").glob("*.py")):
        text = path.read_text(encoding="utf-8", errors="replace")
        for name in sorted(set(pattern.findall(text))):
            if not hasattr(main_module, name):
                missing.append("%s -> %s" % (path.name, name))
    if missing:
        for item in missing:
            fail("桥目标不存在: " + item)
        return
    ok("所有 _d.call/_d.attr 目标都在 main 上")


def js_known_ids():
    """index.html + 渲染层里出现过的 id（含内联字符串里转义过的写法）。"""
    known = set(re.findall(r'id="([\w-]+)"', INDEX_HTML.read_text(encoding="utf-8", errors="replace")))
    for path in RENDERER.glob("*.js"):
        text = path.read_text(encoding="utf-8", errors="replace")
        # 先把手写字符串里的转义引号摊平，三种写法（"x" / 'x' / \"x\"）就统一了
        flat = text.replace('\\"', '"').replace("\\'", "'")
        flat_ids = set(re.findall(r'id="([\w-]+)"', flat)) | set(re.findall(r"id='([\w-]+)'", flat))
        known |= flat_ids
        known |= set(re.findall(r"\.id\s*=\s*['\"]([\w-]+)['\"]", text))
        known |= set(re.findall(r"setAttribute\(\s*['\"]id['\"]\s*,\s*['\"]([\w-]+)['\"]", text))
    return known

def check_frontend_ids():
    print("[4/5] 前端绑定的元素 id")
    known = js_known_ids()
    pat_get = re.compile(r"getElementById\(\s*['\"]([\w-]+)['\"]\s*\)")
    pat_sel = re.compile(r"querySelector\(\s*['\"]#([\w-]+)['\"]\s*\)")
    broken = []
    guarded = []
    for path in sorted(RENDERER.glob("*.js")):
        for lineno, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            for pat in (pat_get, pat_sel):
                for name in pat.findall(line):
                    if name in known:
                        continue
                    entry = "%s:%d %s" % (path.name, lineno, name)
                    # 只有「取到之后直接点」才可能当场抛错；有 ?. 或同行有判断的都只是空转
                    chained = re.search(
                        r"(?:getElementById|querySelector)\(\s*['\"][^'\"]+['\"]\s*\)\.",
                        line,
                    )
                    if "?." in line or not chained:
                        guarded.append(entry)
                    else:
                        broken.append(entry)
    if broken:
        for item in broken[:15]:
            fail("绑到不存在的 id（无兜底）: " + item)
    else:
        ok("没有「无兜底绑到空气」的 id")
    if guarded:
        warnings.append("这些 id 引用有 ?. 兜底，等于空转（不致命）: " + ", ".join(guarded[:6]))


def check_native_dialogs():
    print("[5/5] 原生弹窗残留")
    bad = re.compile(r"(?<![\w.])(confirm|alert)\s*\(|window\.prompt\s*\(")
    hits = []
    for path in sorted(RENDERER.glob("*.js")):
        for lineno, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            stripped = line.strip()
            if stripped.startswith("//") or stripped.startswith("*") or stripped.startswith("/*"):
                continue
            if bad.search(line):
                hits.append("%s:%d" % (path.name, lineno))
    if hits:
        for item in hits[:15]:
            fail("原生弹窗残留: " + item)
    else:
        ok("渲染层没有裸 confirm/alert/window.prompt")


def main_cli():
    update = "--update" in sys.argv
    print("=== 结构护栏（只读）===")
    check_pyflakes()
    main_module = None
    try:
        main_module = import_main()
    except Exception as exc:
        fail("import main 失败: %s: %s" % (type(exc).__name__, exc))
    if main_module is not None:
        check_routes(main_module, update)
        check_bridge(main_module)
    check_frontend_ids()
    check_native_dialogs()
    print()
    for item in warnings:
        print("  WARN " + item)
    if failures:
        print()
        for item in failures:
            print("  FAIL " + item)
        print()
        print("结论：%d 项失败" % len(failures))
        return 1
    print("结论：全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main_cli())
