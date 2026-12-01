# -*- coding: utf-8 -*-
"""打包「软件能识别的增量更新包」（zip 根目录带 manifest.json + Ed25519 签名）。

用法：
  python scripts/make_update_package.py --out <zip> --base-version <当前版本> --version <新版本>
                                          --include <install-root 相对路径>=<源文件> [...]
"""
import argparse, datetime, hashlib, json, os, sys, zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from update_signing import attach_signature


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--version", required=True)
    ap.add_argument("--base-version", required=True)
    ap.add_argument("--include", action="append", default=[])
    ap.add_argument("--remove", action="append", default=[])
    ap.add_argument("--note", default="")
    args = ap.parse_args()

    files, missing = [], []
    for pair in args.include:
        rel, _, src = pair.partition("=")
        rel = rel.replace("\\", "/").strip("/")
        src_path = Path(src)
        if not src_path.is_file():
            missing.append(pair)
            continue
        files.append({
            "path": rel,
            "sha256": sha256_file(src_path),
            "size": src_path.stat().st_size,
        })
        print("  + %-58s %8.1f MB" % (rel, src_path.stat().st_size / 1048576))

    if missing:
        print("[ERR] 源文件不存在: %s" % missing)
        return 2
    if not files:
        print("[ERR] 没有任何文件")
        return 2

    manifest = {
        "version": args.version,
        "baseVersion": args.base_version,
        "createdAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        "note": args.note,
        "remove": args.remove,
        "files": files,
    }
    manifest = attach_signature(manifest)
    if not manifest.get("signature"):
        print("[WARN] 没有签名，应用会拒装（除非设置 ECHOMIND_ALLOW_UNSIGNED_UPDATE=1）")

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        for pair, item in zip(args.include, files):
            src = Path(pair.partition("=")[2])
            z.write(src, item["path"])
    print("[OK] %s  %.1f MB  文件 %d 个" % (out, out.stat().st_size / 1048576, len(files)))
    print("     sha256 %s" % sha256_file(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
