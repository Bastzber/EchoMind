#!/usr/bin/env node
// 把 docs/隐私政策.md 与 docs/用户协议.md 转成 assets/renderer/legal-text.js
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const privacy = read('docs/隐私政策.md');
const terms = read('docs/用户协议.md');
const out = [
  '/* legal-text.js —— 隐私政策与用户协议正文（内置，离线可看）',
  ' *',
  ' * 正文的源文件是 docs/隐私政策.md 与 docs/用户协议.md，',
  ' * 这里由脚本转成字符串随包走，保证没网也能在软件里看。',
  ' * 改文档后重新生成：node scripts/build_legal_text.mjs',
  ' */',
  'window.ECHOMIND_LEGAL = {',
  '  privacy: ' + JSON.stringify(privacy) + ',',
  '  terms: ' + JSON.stringify(terms) + ',',
  '};',
  '',
].join('\n');
fs.writeFileSync(path.join(root, 'assets/renderer/legal-text.js'), out, 'utf8');
console.log('legal-text.js 已生成（privacy %d 字 / terms %d 字）', privacy.length, terms.length);
