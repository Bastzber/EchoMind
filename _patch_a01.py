# -*- coding: utf-8 -*-
"""把所有 project-scoped 端点的默认值从 'default' 换成「后端当前工程」（审计 A01）。

做法：project_id: str = Query(default="default")  ->  project_id: str = Depends(_d.project_dep)
并确保文件里 import 了 Depends 和 _deps。
"""
import io, os, re, sys

ROOT = r"E:\音效库管理软件\EchoMind\EchoMind-main\backend\api\routers"
targets = []
for name in os.listdir(ROOT):
    if not name.endswith(".py"):
        continue
    p = os.path.join(ROOT, name)
    src = io.open(p, encoding="utf-8").read()
    if 'project_id: str = Query(default="default")' in src:
        targets.append((p, src))

print("files to patch:", len(targets))
patched = 0
for p, src in targets:
    out = src.replace('project_id: str = Query(default="default")',
                      "project_id: str = Depends(_d.project_dep)")
    # 确保 Depends 已导入
    if "Depends" not in out.split("\n")[0:40].__str__():
        m = re.search(r"^from fastapi import (.+)$", out, re.M)
        if m:
            names = [x.strip() for x in m.group(1).split(",")]
            if "Depends" not in names:
                names.append("Depends")
                new_import = "from fastapi import " + ", ".join(names)
                out = out.replace(m.group(0), new_import, 1)
        else:
            out = "from fastapi import Depends\n" + out
    # 确保 _deps 已导入
    if "from api.routers import _deps as _d" not in out:
        anchor = re.search(r"^import config$", out, re.M)
        if anchor:
            out = out.replace(anchor.group(0), anchor.group(0) + "\n\nfrom api.routers import _deps as _d", 1)
        else:
            out = "from api.routers import _deps as _d\n" + out
    if out != src:
        io.open(p, "w", encoding="utf-8", newline="").write(out)
        patched += 1

print("patched:", patched)
