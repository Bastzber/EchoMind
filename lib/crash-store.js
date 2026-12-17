'use strict';

/**
 * crash-store.js —— 本地崩溃记录 + 聚类（零依赖、零联网、零成本）
 *
 * 设计原则：
 *  1) 只写本机 %APPDATA%\EchoMind\crashes\crashes.jsonl，一行一条，绝不自动上传；
 *  2) 同一个 bug 用指纹聚成一类，界面上按「几类 / 共几次」展示；
 *  3) 报告是给人看的纯文本，脱敏后才允许复制出去。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const MAX_RECORDS = 5000;      // 超过就滚动丢弃最旧的，别把用户磁盘写满
const STACK_LINES = 3;         // 只用前几行栈算指纹，行号变化不该算新 bug
// 现场字段白名单：崩溃报告里带上它们，下次才能一眼看出是 OOM、GPU 崩了还是系统内存耗尽
const DETAIL_KEYS = ['reason', 'exitCode', 'type', 'crashCountInWindow', 'windowBounds', 'rendererMemory', 'systemMemory'];

function extractDetails(context) {
  if (!context || typeof context !== 'object') return null;
  const out = {};
  for (const key of DETAIL_KEYS) {
    if (context[key] !== undefined && context[key] !== null) out[key] = context[key];
  }
  return Object.keys(out).length ? out : null;
}

function storeDir(userDataDir) {
  return path.join(userDataDir, 'crashes');
}

function storeFile(userDataDir) {
  return path.join(storeDir(userDataDir), 'crashes.jsonl');
}

// 归一化：行号、地址、临时路径、时间戳都抹掉，只留「哪个函数、哪个错」
function normalizeLine(line) {
  return String(line || '')
    .replace(/\b0x[0-9a-fA-F]+\b/g, '0x?')
    .replace(/:\d+:\d+/g, ':#')
    .replace(/\b\d{6,}\b/g, 'N')
    .replace(/[A-Za-z]:\\[^\s)'\"]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
}

function fingerprintOf(kind, message, stack) {
  const frames = String(stack || '')
    .split('\n')
    .map(normalizeLine)
    .filter(Boolean)
    .slice(0, STACK_LINES)
    .join(' | ');
  const body = [kind || 'error', normalizeLine(message), frames].join(' || ');
  return crypto.createHash('sha256').update(body).digest('hex').slice(0, 16);
}

function redact(text, username) {
  let out = String(text == null ? '' : text);
  const user = username || (() => { try { return os.userInfo().username; } catch (_e) { return ''; } })();
  if (user) out = out.split(user).join('<user>');
  out = out.replace(/"?(?:api[_-]?key|token|secret|password|passwd)"?\s*[:=]\s*"[^"]*"/gi, '$1"***"');
  out = out.replace(/[A-Za-z]:\\[^\s)'\"]+/g, '<path>');
  return out;
}

/** 追加一条崩溃记录（永不抛：记录本身出问题不能把应用带崩） */
function record(userDataDir, entry) {
  try {
    const dir = storeDir(userDataDir);
    fs.mkdirSync(dir, { recursive: true });
    const kind = String(entry && entry.kind || 'error');
    const message = String(entry && entry.message || '').slice(0, 500);
    const stack = String(entry && entry.stack || '').slice(0, 4000);
    const row = {
      at: new Date().toISOString(),
      kind,
      message,
      stack,
      fingerprint: String(entry && entry.fingerprint || fingerprintOf(kind, message, stack)),
      stamp: String(entry && entry.stamp || ''),
      context: entry && entry.context ? entry.context : {},
    };
    const file = storeFile(userDataDir);
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    // 超过上限就留最近 MAX_RECORDS 条
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (lines.length > MAX_RECORDS) {
        fs.writeFileSync(file, lines.slice(-MAX_RECORDS).join('\n') + '\n', 'utf8');
      }
    } catch (_e) {}
    return row;
  } catch (_e) {
    return null;
  }
}

function readAll(userDataDir) {
  try {
    const file = storeFile(userDataDir);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch (_e) { return null; } })
      .filter(Boolean);
  } catch (_e) {
    return [];
  }
}

/** 聚类：同指纹合成一类，按次数从多到少 */
function clusters(userDataDir) {
  const rows = readAll(userDataDir);
  const map = new Map();
  for (const row of rows) {
    const key = row.fingerprint || fingerprintOf(row.kind, row.message, row.stack);
    let item = map.get(key);
    if (!item) {
      item = {
        fingerprint: key,
        kind: row.kind || 'error',
        message: row.message || '',
        stack: row.stack || '',
        count: 0,
        firstAt: row.at,
        lastAt: row.at,
        stamps: new Set(),
        contexts: new Set(),
        details: null,
      };
      map.set(key, item);
    }
    item.count += 1;
    if (row.at && row.at < item.firstAt) item.firstAt = row.at;
    // 同指纹的新记录要把「最近一次」的现场更新过来：
    // 以前只累加次数，报告里永远是第一次的栈和上下文，r25 起的后端输出尾巴根本看不到。
    if (row.at && row.at >= item.lastAt) {
      item.lastAt = row.at;
      if (row.stack) item.stack = row.stack;
      if (row.message) item.message = row.message;
      if (row.stamp) item.latestStamp = row.stamp;
      item.details = extractDetails(row.context || {});
    }
    if (row.stamp) item.stamps.add(row.stamp);
    const ctx = row.context || {};
    if (ctx.action) item.contexts.add(String(ctx.action));
  }
  const list = [...map.values()].map((item) => ({
    fingerprint: item.fingerprint,
    kind: item.kind,
    message: item.message,
    stack: item.stack,
    count: item.count,
    firstAt: item.firstAt,
    lastAt: item.lastAt,
    stamps: [...item.stamps],
    latestStamp: item.latestStamp || [...item.stamps][0] || '',
    contexts: [...item.contexts],
    details: item.details,
  }));
  list.sort((a, b) => b.count - a.count || String(b.lastAt).localeCompare(String(a.lastAt)));
  return list;
}

function summary(userDataDir) {
  const list = clusters(userDataDir);
  return {
    total: list.reduce((sum, item) => sum + item.count, 0),
    kinds: list.length,
    lastAt: list.length ? list[0].lastAt : '',
  };
}

/** 生成给人看的脱敏报告（复制/粘贴用，绝不自动发） */
function reportText(userDataDir, meta) {
  const list = clusters(userDataDir);
  const info = meta || {};
  const head = [
    '# EchoMind 崩溃报告',
    '',
    '版本：' + (info.stamp || '未知') + '　应用：' + (info.version || '') + '　系统：' + (info.os || ''),
    '生成：' + new Date().toISOString(),
    '共 ' + list.length + ' 类 / ' + list.reduce((sum, item) => sum + item.count, 0) + ' 次',
    '',
  ];
  const body = [];
  list.slice(0, 20).forEach((item, index) => {
    body.push('## ' + (index + 1) + '. [' + item.kind + '] ' + redact(item.message), '');
    body.push('次数：' + item.count + '　首现：' + item.firstAt + '　最后：' + item.lastAt);
    // 版本写「最近一次」，历史版本另附：混在一起会让人以为新版本还在犯老毛病
    if (item.stamps.length) {
      const others = item.stamps.filter((s) => s !== item.latestStamp);
      body.push('版本：' + (item.latestStamp || item.stamps[0])
        + (others.length ? '（历史：' + others.join(', ') + '）' : ''));
    }
    if (item.contexts.length) body.push('上下文：' + item.contexts.slice(0, 5).join(', '));
    if (item.details) body.push('现场：' + redact(JSON.stringify(item.details)));
    body.push('', '```', redact(item.stack.split('\n').slice(0, 8).join('\n')), '```', '');
  });
  return head.concat(body).join('\n');
}

function clear(userDataDir) {
  try {
    const file = storeFile(userDataDir);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return true;
  } catch (_e) {
    return false;
  }
}

module.exports = { record, readAll, clusters, summary, reportText, clear, fingerprintOf, normalizeLine, redact, storeFile };
