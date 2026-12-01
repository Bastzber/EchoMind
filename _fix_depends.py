# -*- coding: utf-8 -*-
import io, os, re

ROOT = r"E:\AI音效库管理软件\EchoMind\EchoMind-main\backend\api\routers".replace("音效库管理软件", "音效库管理软件")
ROOT = r"E:\音效库管理软件\EchoMind\EchoMind-main\backend\api\routers"
fixed = []
for name in os.listdir(ROOT):
    if not name.endswith(".py"):
        continue
    p = os.path.join(ROOT, name)
    src = io.open(p, encoding="utf-8").read()
    if "Depends(" not in src:
        continue
    m = re.search(r"^from fastapi import (.+)$", src, re.M)
    if m and "Depends" in [x.strip() for x in m.group(1).split(",")]:
        continue
    if m:
        names = [x.strip() for x in m.group(1).split(",")]
        names.append("Depends")
        src = src.replace(m.group(0), "from fastapi import " + ", ".join(names), 1)
    else:
        src = "from fastapi import Depends\n" + src
    io.open(p, "w", encoding="utf-8", newline="").write(src)
    fixed.append(name)
print("fixed imports in:", fixed)
