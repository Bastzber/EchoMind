# -*- coding: utf-8 -*-
import os, av

files = [
 r"F:\CJ音效库整合包V1\人声与身体\群众反应\喝彩-kids-cheer.mp3",
 r"F:\CJ音效库整合包V1\人声与身体\情绪发声\可笑-Crazy-Laugh.mp3",
 r"F:\CJ音效库整合包V1\人声与身体\身体动作\暗器打斗.mp3",
]

def sniff(head):
    if head[:4] == b'RIFF': return 'wav'
    if head[:4] == b'OggS': return 'ogg'
    if head[:4] == b'fLaC': return 'flac'
    if head[:3] == b'ID3': return 'mp3(id3)'
    if head[:2] in (b'\xff\xfb', b'\xff\xf3', b'\xff\xf2', b'\xff\xfa'): return 'mp3(sync)'
    if head[4:8] == b'ftyp': return 'mp4/m4a'
    if head[:4] == b'MAC ': return 'ape'
    return 'unknown'

for p in files:
    print("=" * 70)
    print(os.path.basename(p), os.path.getsize(p))
    with open(p, 'rb') as f:
        head = f.read(64)
    print("magic:", sniff(head), " 前 16 字节:", head[:16].hex(' '))
    # 统计整文件里连续合法 MP3 帧头的比例（粗判）
    with open(p, 'rb') as f:
        data = f.read()
    sync = sum(1 for i in range(len(data) - 1) if data[i] == 0xFF and (data[i+1] & 0xE0) == 0xE0)
    print("FF Ex 出现次数:", sync, f"（每 {len(data)/max(sync,1):.0f} 字节一次）")
    for kwargs in ({'format': 'mp3', 'metadata_errors': 'ignore'}, {'format': 'ogg'}, {'format': 'wav'}, {'format': 'aac'}, {'format': 'flac'}):
        try:
            c = av.open(p, **kwargs)
            st = c.streams.audio[0]
            n = sum(1 for _ in c.decode(st))
            print(f"  以 {kwargs} 打开成功，解出 {n} 帧")
        except Exception as exc:
            print(f"  以 {kwargs} 失败: {type(exc).__name__}")
