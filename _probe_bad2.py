# -*- coding: utf-8 -*-
import os, av

files = [
 r"F:\CJ音效库整合包V1\人声与身体\群众反应\喝彩-kids-cheer.mp3",
 r"F:\CJ音效库整合包V1\人声与身体\情绪发声\可笑-Crazy-Laugh.mp3",
]

def scan_sync(p):
    """找 MP3 帧同步头 FF Ex，估算真实编码"""
    with open(p, "rb") as f:
        data = f.read(4096)
    hits = []
    for i in range(len(data) - 1):
        if data[i] == 0xFF and (data[i + 1] & 0xE0) == 0xE0:
            hits.append(i)
            if len(hits) >= 5:
                break
    return hits

for p in files:
    print("=" * 70)
    print(os.path.basename(p))
    print("帧同步头位置:", scan_sync(p))
    # 1) 只 open
    try:
        c = av.open(p)
        print("open: OK, format:", c.format.name, "streams:", [s.type for s in c.streams])
        st = c.streams.audio[0]
        print("  codec:", st.codec_context.name, st.rate, st.channels)
    except Exception as exc:
        print("open 失败:", type(exc).__name__, str(exc)[:120])
        continue
    # 2) 逐帧解码，统计成功/异常
    ok, err = 0, None
    try:
        for frame in c.decode(st):
            ok += 1
    except Exception as exc:
        err = type(exc).__name__ + ": " + str(exc)[:120]
    print("  解码帧数:", ok, " 异常:", err)
    # 3) 用 metadata 忽略的方式再试
    try:
        c2 = av.open(p, metadata_errors="ignore")
        n = sum(1 for _ in c2.decode(c2.streams.audio[0]))
        print("  metadata_errors=ignore 解码帧数:", n)
    except Exception as exc:
        print("  metadata_errors=ignore 仍失败:", type(exc).__name__, str(exc)[:100])
