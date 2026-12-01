# -*- coding: utf-8 -*-
"""生成 SBOM（软件物料清单）：Python 依赖 + npm 依赖，带版本与许可证。

为什么需要：依赖出了漏洞（比如某个 npm 包被投毒、某个 Python 包爆 CVE）时，
第一件事是问「我这版用了没有、用的哪个版本」。没有清单只能靠猜。

用法：
  python scripts/make_sbom.py            # 生成 docs/SBOM.json 与 docs/SBOM.md
  python scripts/make_sbom.py --check    # 只比对，不一致就退出码 1（CI 用）
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REQ = ROOT / 'backend' / 'requirements.txt'
REQ_BUILD = ROOT / 'backend' / 'requirements-build.txt'
LOCK = ROOT / 'package-lock.json'
OUT_JSON = ROOT / 'docs' / 'SBOM.json'
OUT_MD = ROOT / 'docs' / 'SBOM.md'

# 少数几个包在 requirements 里不带许可证信息，手工兜底（都是常见开源许可）
LICENSE_FALLBACK = {
    'av': 'BSD-3-Clause',
    'chromadb': 'Apache-2.0',
    'torch': 'BSD-3-Clause',
    'numpy': 'BSD-3-Clause',
    'fastapi': 'MIT',
    'uvicorn': 'BSD-3-Clause',
}


def parse_requirements(path: Path) -> list[dict]:
    items: list[dict] = []
    if not path.is_file():
        return items
    for raw in path.read_text(encoding='utf-8').splitlines():
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        m = re.match(r'^([A-Za-z0-9_.\-]+)\s*(?:==\s*([^\s;]+))?', line)
        if not m:
            continue
        name = m.group(1)
        version = m.group(2) or 'unspecified'
        items.append({
            'name': name,
            'version': version,
            'license': LICENSE_FALLBACK.get(name.lower(), 'see-package-metadata'),
        })
    return items


def parse_npm_lock(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    data = json.loads(path.read_text(encoding='utf-8'))
    packages = data.get('packages') or {}
    items: list[dict] = []
    for key, meta in packages.items():
        if not key:
            continue  # 根包自己
        name = (meta or {}).get('name') or key.split('node_modules/')[-1]
        version = str((meta or {}).get('version') or 'unspecified')
        dev = bool((meta or {}).get('dev'))
        items.append({
            'name': name,
            'version': version,
            'license': str((meta or {}).get('license') or 'see-package-metadata'),
            'dev': dev,
        })
    items.sort(key=lambda it: it['name'])
    return items


def build() -> dict:
    py = parse_requirements(REQ)
    py_build = parse_requirements(REQ_BUILD)
    npm = parse_npm_lock(LOCK)
    return {
        'format': 'EchoMind-SBOM/1',
        'components': {
            'python': py,
            'pythonBuild': py_build,
            'npm': npm,
        },
        'counts': {
            'python': len(py),
            'pythonBuild': len(py_build),
            'npm': len(npm),
            'npmProd': len([it for it in npm if not it.get('dev')]),
        },
    }


def to_markdown(sbom: dict) -> str:
    lines = [
        '# SBOM（软件物料清单）',
        '',
        '> 本文件由 `python scripts/make_sbom.py` 生成，请勿手改。',
        '> CI 会比对它与 `backend/requirements.txt`、`package-lock.json` 是否一致。',
        '',
        '| 来源 | 数量 |',
        '|---|---|',
        f"| Python 运行依赖 | {sbom['counts']['python']} |",
        f"| Python 构建依赖 | {sbom['counts']['pythonBuild']} |",
        f"| npm 全部（含开发） | {sbom['counts']['npm']} |",
        f"| npm 运行依赖 | {sbom['counts']['npmProd']} |",
        '',
        '## Python 运行依赖',
        '',
        '| 包 | 版本 | 许可证 |',
        '|---|---|---|',
    ]
    for it in sbom['components']['python']:
        lines.append(f"| {it['name']} | {it['version']} | {it['license']} |")
    lines += ['', '## npm 运行依赖（不含 devDependencies）', '', '| 包 | 版本 | 许可证 |', '|---|---|---|']
    for it in sbom['components']['npm']:
        if it.get('dev'):
            continue
        lines.append(f"| {it['name']} | {it['version']} | {it['license']} |")
    lines += ['', '## npm 开发依赖（打包工具链，不进产物）', '', '| 包 | 版本 | 许可证 |', '|---|---|---|']
    for it in sbom['components']['npm']:
        if not it.get('dev'):
            continue
        lines.append(f"| {it['name']} | {it['version']} | {it['license']} |")
    return '\n'.join(lines) + '\n'


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--check', action='store_true', help='只比对，不写盘')
    args = ap.parse_args()
    sbom = build()
    payload = json.dumps(sbom, ensure_ascii=False, indent=2, sort_keys=False) + '\n'
    md = to_markdown(sbom)
    if args.check:
        old_json = OUT_JSON.read_text(encoding='utf-8') if OUT_JSON.is_file() else ''
        old_md = OUT_MD.read_text(encoding='utf-8') if OUT_MD.is_file() else ''
        if old_json != payload or old_md != md:
            print('[FAIL] SBOM 与依赖清单不一致：依赖变了但没重新生成 SBOM')
            print('       跑 python scripts/make_sbom.py 重新生成后一起提交')
            return 1
        print('[OK] SBOM 与依赖清单一致（python %d / npm %d）' % (
            sbom['counts']['python'], sbom['counts']['npm']))
        return 0
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(payload, encoding='utf-8')
    OUT_MD.write_text(md, encoding='utf-8')
    print('[OK] 已生成 %s 与 %s' % (OUT_JSON.name, OUT_MD.name))
    print('     python %d / pythonBuild %d / npm %d（运行 %d）' % (
        sbom['counts']['python'], sbom['counts']['pythonBuild'],
        sbom['counts']['npm'], sbom['counts']['npmProd']))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
