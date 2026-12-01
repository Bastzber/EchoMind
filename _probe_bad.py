# -*- coding: utf-8 -*-
import sys, os
files = [
 r"F:\CJ音效库整合包V1\人声与身体\群众反应\喝彩-kids-cheer.mp3",
 r"F:\CJ音效库整合包V1\人声与身体\情绪发声\可笑-Crazy-Laugh.mp3",
]
import av
for p in files:
    print("=" * 70)
    print(os.path.basename(p), os.path.getsize(p), "bytes")
    with open(p, "rb") as f:
        head = f.read(16)
    print("head:", head.hex(" "), head[:4])
    try:
        c = av.open(p)
        st = c.streams.audio[0]
        print("codec:", st.codec_context.name, "rate:", st.rate, "ch:", st.channels,
              "frames:", st.frames, "dur:", float(st.duration * st.time_base) if st.duration else None)
        decoded, errors = 0, 0
        first_err = None
        for frame in c.decode(st):
            decoded += 1
        print("decoded frames:", decoded)
    except Exception as exc:
        print("decode error:", type(exc).__name__, str(exc)[:200])
