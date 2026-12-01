# -*- coding: utf-8 -*-
import os, av

files = [
 r"F:\CJ音效库整合包V1\人声与身体\群众反应\喝彩-kids-cheer.mp3",
 r"F:\CJ音效库整合包V1\人声与身体\情绪发声\可笑-Crazy-Laugh.mp3",
]

for p in files:
    print("=" * 70)
    print(os.path.basename(p))
    for kwargs in ({'metadata_errors': 'ignore'}, {'metadata_errors': 'replace'}, {'format': 'mp3', 'metadata_errors': 'ignore'}):
        try:
            c = av.open(p, **kwargs)
            st = c.streams.audio[0]
            n = 0
            try:
                for _ in c.decode(st):
                    n += 1
            except Exception as exc:
                print(f"  {kwargs} -> open OK, 解码失败 {type(exc).__name__}: {str(exc)[:80]}")
                continue
            print(f"  {kwargs} -> open OK, 解码 {n} 帧  codec={st.codec_context.name} rate={st.rate} ch={st.channels}")
            break
        except Exception as exc:
            print(f"  {kwargs} -> 失败 {type(exc).__name__}: {str(exc)[:80]}")
