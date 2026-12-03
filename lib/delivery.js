/**
 * lib/delivery.js —— 投递：把拖出去的片段落进"当前剪辑工程的音频目录"
 *
 * 设计（对应 20261201 设计方案 D03–D12 的核心部分）：
 *   D03 两段式：先落系统临时区（stage），dragstart 时才 commit 到工程，dragend 没拖走就 discard
 *   D04 命名 <stem>_<hash6>_<起>-<止>.wav，复用只看"该名字已存在且不是空壳"，不靠同名同大小猜
 *   D05 硬规则：只写工程目录内；检测不到工程 → 手动目录 → 系统临时区，绝不写到公共素材库
 *   D06 检测在后台轮询 + 缓存 10 分钟，拖拽瞬间只读缓存，绝不现场解析
 *   D07 .prproj 用流式 gunzip + 2MB 滑动窗口，不把整份 XML toString()
 *   D08 所有写盘走 \\?\ 前缀，文件名 stem 截到 60
 *   D10 窗口标题四种边界：多实例 / 导出弹窗顶掉 / UNC / 标题被截断
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile } = require('child_process');

const AUDIO_EXT = new Set(['.wav', '.mp3', '.aif', '.aiff', '.flac', '.m4a', '.aac', '.ogg', '.wma']);
const STEM_LIMIT = 60;
const PARSE_WINDOW = 2 * 1024 * 1024;   // 2MB 滑动窗口
const CACHE_TTL_MS = 10 * 60 * 1000;    // 解析结果缓存 10 分钟
const POLL_MS = 5000;                   // 标题轮询

let logger = console;
function setLogger(next) { if (next) logger = next; }

// ---------------------------------------------------------------- 路径工具

/** Windows 长路径：普通路径加 \\?\，UNC 加 \\?\UNC\ */
function longPath(p) {
  const raw = String(p || '');
  if (!raw) return raw;
  if (raw.startsWith('\\\\?\\')) return raw;
  if (raw.startsWith('\\\\')) return '\\\\?\\UNC\\' + raw.replace(/^\\\\/, '');
  return '\\\\?\\' + raw;
}

function isInside(parent, child) {
  if (!parent || !child) return false;
  const a = path.resolve(parent).toLowerCase();
  const b = path.resolve(child).toLowerCase();
  return b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}

/** 文件名主干：去扩展名、去非法字符、截到 60 */
function safeStem(raw) {
  const base = String(raw || '').replace(/\.[^.]+$/, '');
  const cleaned = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'clip').slice(0, STEM_LIMIT);
}

function hash6(sourcePath, fileId) {
  return crypto.createHash('sha1')
    .update(String(sourcePath || '') + '|' + String(fileId || ''))
    .digest('hex')
    .slice(0, 6);
}

function fileSizeOrNull(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? st.size : null;
  } catch (_e) { return null; }
}

// ---------------------------------------------------------------- D10 窗口标题

function readPremiereTitles() {
  return new Promise((resolve) => {
    // PowerShell 在没有控制台时按 GBK 输出，中文会变 ???，所以强制 UTF-8（方案 E03）
    const script = [
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
      'Get-Process -ErrorAction SilentlyContinue |',
      "  Where-Object { $_.MainWindowTitle -and $_.ProcessName -match 'Adobe Premiere|Premiere|premiere' } |",
      '  ForEach-Object { $_.MainWindowTitle }',
    ].join("\n");   // 必须是换行：用空格拼会把上一条语句和 Get-Process 接成一行，PowerShell 直接语法错
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 4000, maxBuffer: 1 << 20 },
      (error, stdout) => {
        if (error) { resolve([]); return; }
        resolve(String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      });
  });
}

/**
 * 从标题里抠出 .prproj 路径。四种边界（D10）：
 *   1 多开 PR：调用方会把每条标题都送进来，最后按工程 mtime 取最新
 *   2 导出/渲染弹窗顶掉标题：抠不到路径 → 这条跳过
 *   3 UNC：标题里可能是 \\NAS\...，正则不限盘符
 *   4 标题被系统截断成 …：路径不存在 → 跳过
 */
function extractProjectPath(title) {
  // PR 的标题在「有未保存改动」时会多一个结尾 *：
  //   Adobe Premiere Pro 2022 - F:\...\穿越剑三.prproj *
  // 不先去掉它，下面所有「以 .prproj 结尾」的判断全部落空 —— 表现就是
  // PR 明明开着，检测却一直说「没检测到剪辑工程」。
  const raw = String(title || '').replace(/\s*\*\s*$/, '').trim();
  if (!raw) return null;
  // 先按整条标题找绝对路径（含 UNC）
  const m = raw.match(/((?:[A-Za-z]:|\\\\[^\s]+)\\[^<>|*?"\r\n]*?\.prproj)\s*$/i);
  if (m) return m[1];
  // 只有文件名（PR 没把路径写进标题）：取最后一段 " - " 之后的部分，
  // 不能整条当成路径 —— 否则 "Adobe Premiere Pro - a.prproj" 会被当成相对路径
  const parts = raw.split(' - ');
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const cand = parts[i].trim().replace(/\s*\*\s*$/, '');
    if (/\.prproj$/i.test(cand)) return cand;
  }
  return null;
}

// ---------------------------------------------------------------- D07 流式解析

/** 流式解 prproj（gzip XML），只保留 2MB 窗口，抠 <FilePath> */
function extractFilePaths(prprojPath) {
  return new Promise((resolve, reject) => {
    const found = new Set();
    const re = /<FilePath>([\s\S]*?)<\/FilePath>/g;
    const decoder = (s) => String(s)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
    let carry = '';
    let settled = false;

    const input = fs.createReadStream(longPath(prprojPath));
    const gunzip = zlib.createGunzip();

    const finish = (err) => {
      if (settled) return;
      settled = true;
      try { input.destroy(); } catch (_e) {}
      try { gunzip.destroy(); } catch (_e) {}
      if (err) reject(err); else resolve(Array.from(found));
    };

    input.on('error', (err) => finish(err));
    gunzip.on('error', (err) => finish(err));

    gunzip.on('data', (chunk) => {
      const text = carry + chunk.toString('utf8');
      carry = text.length > PARSE_WINDOW ? text.slice(-PARSE_WINDOW) : text;
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(carry)) !== null) {
        const value = decoder(m[1]).trim();
        if (value) found.add(value);
      }
      // 只保留尾部 1MB，避免跨块的标签被切断
      if (carry.length > PARSE_WINDOW) carry = carry.slice(-PARSE_WINDOW);
    });

    gunzip.on('end', () => finish(null));
    input.pipe(gunzip);
  });
}

// ---------------------------------------------------------------- 检测 + 缓存

const state = {
  cache: null,          // { projectPath, audioDir, parsedAt, mtimeMs }
  pending: null,
  timer: null,
  lastTitles: [],
  lastError: '',
};

function pickNewestProject(candidates) {
  const existing = candidates
    .map((p) => {
      try {
        const st = fs.statSync(longPath(p));
        return { path: p, mtimeMs: st.mtimeMs };
      } catch (_e) { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return existing[0] || null;
}

/**
 * 从工程里挑音频目录（D05 + 文档 §15 的落点顺序）
 *
 *   1 工程目录内的音频 → 它们的公共父目录
 *   2 工程目录里没有音频，但引用路径都在"工程根"（工程目录的上一级）下
 *     → 工程根下的「音效」（有就用，没有就建）
 *   3 都不满足 → <工程目录>\音效
 *
 * guard 是允许写入的边界：落点必须落在 guard 里，永不写到公共素材库/别的盘。
 */
function isDriveRoot(p) {
  return /^[A-Za-z]:\\?$/.test(String(p || ''));
}

function commonParentOf(dirList) {
  if (!dirList.length) return null;
  let common = path.resolve(dirList[0]);
  for (const dir of dirList.slice(1)) {
    const d = path.resolve(dir);
    while (!isInside(common, d)) {
      const parent = path.dirname(common);
      if (parent === common) return common;
      common = parent;
    }
  }
  return common;
}

// 素材叶子目录：这些名字说明「里面直接躺着的就是素材」，不该在它下面再建「音效」
// 审计 G01：配音\样音\ 下被拼出 音效\，结果落点成了 …\音频\配音\样音\音效。
const MATERIAL_LEAF_NAMES = new Set([
  '样音', '配音', '音乐', '配乐', '实录', '环境声', '音效库', '素材', 'audio', 'sfx',
  'voiceover', 'vo', 'music', 'musicbed', 'foley', 'ambience', 'ambient',
]);

// 已有的音效目录候选名（命中就直接用，绝不新建）
const SFX_DIR_NAMES = new Set(['音效', 'sfx', 'sound effects', 'soundeffects', 'sound_effects']);

function listChildDirs(dir) {
  try {
    const fs = require('fs');
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isDirectory())
      .map((item) => item.name);
  } catch (_e) {
    return [];
  }
}

/**
 * 在 root 下（深度 ≤3）找已存在的音效目录，优先「与 音频 同级、层级最浅」的那个。
 * 找到就返回绝对路径；找不到返回 null —— 调用方据此决定是复用还是新建。
 */
function findExistingSfxDir(root) {
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    for (const name of listChildDirs(dir)) {
      const full = path.join(dir, name);
      if (SFX_DIR_NAMES.has(String(name).toLowerCase())) {
        hits.push({ dir: full, depth, parent: path.basename(dir) });
        continue;
      }
      walk(full, depth + 1);
    }
  };
  walk(root, 1);
  if (!hits.length) return null;
  hits.sort((a, b) => {
    // 「音频/音效」这种与 audio 父目录同级的最优先
    const scoreA = /^(音频|audio|声音)$/i.test(a.parent) ? 0 : 1;
    const scoreB = /^(音频|audio|声音)$/i.test(b.parent) ? 0 : 1;
    return scoreA - scoreB || a.depth - b.depth || a.dir.localeCompare(b.dir);
  });
  return hits[0].dir;
}

function chooseAudioDir(projectPath, filePaths) {
  const projectDir = path.dirname(projectPath);
  const projectRoot = path.dirname(projectDir);
  const audio = filePaths.filter((p) => AUDIO_EXT.has(path.extname(p).toLowerCase()));
  const rootForSearch = isDriveRoot(projectRoot) ? projectDir : projectRoot;

  // 0 工程里已经有音效目录就直接用（审计 G01：音频\音效 明明存在却没被采纳）
  const existing = findExistingSfxDir(rootForSearch);
  if (existing) {
    const guard = isInside(projectRoot, existing) ? projectRoot : projectDir;
    return { dir: existing, derived: false, reused: true, guard, rule: 'existing-sfx-dir' };
  }

  // 1 工程目录内
  const inside = audio.filter((p) => isInside(projectDir, p));
  if (inside.length) {
    const dir = commonParentOf(inside.map((p) => path.dirname(p)));
    if (dir && isInside(projectDir, dir)) {
      return { dir, derived: true, guard: projectDir, rule: 'project-dir' };
    }
  }

  // 2 工程根下：从公共父目录往上找「该建音效」的那一层
  if (!isDriveRoot(projectRoot)) {
    const inRoot = audio.filter((p) => isInside(projectRoot, p));
    if (inRoot.length) {
      let common = commonParentOf(inRoot.map((p) => path.dirname(p)));
      // 公共父目录本身就是素材叶子（配音/样音/音乐…）→ 上浮一级到「音频」
      let guardDir = common;
      let hops = 0;
      while (common && hops < 3) {
        const leaf = path.basename(common).toLowerCase();
        const parent = path.dirname(common);
        const parentIsAudio = /^(音频|audio|声音)$/i.test(path.basename(parent));
        if (MATERIAL_LEAF_NAMES.has(leaf) && parentIsAudio && isInside(projectRoot, parent)) {
          common = parent;
          break;
        }
        if (!MATERIAL_LEAF_NAMES.has(leaf)) break;
        if (!isInside(projectRoot, parent)) break;
        common = parent;
        hops += 1;
      }
      if (common && isInside(projectRoot, common) && !isDriveRoot(common)) {
        const target = path.join(common, '音效');
        // 层级保护：目标相对工程根不超过 3 层，且父目录名像音频目录或就是工程根
        const relDepth = path.relative(projectRoot, target).split(path.sep).filter(Boolean).length;
        const parentName = path.basename(path.dirname(target));
        const parentOk = /^(音频|audio|声音)$/i.test(parentName)
          || path.resolve(path.dirname(target)) === path.resolve(projectRoot);
        if (relDepth <= 4 && parentOk) {
          return { dir: target, derived: false, guard: guardDir, rule: 'project-root-audio' };
        }
      }
    }
  }

  // 3 兜底：工程目录里的「音效」
  return { dir: path.join(projectDir, '音效'), derived: false, guard: projectDir, rule: 'fallback-project-dir' };
}

async function refreshDetection() {
  if (state.pending) return state.pending;
  state.pending = (async () => {
    try {
      const titles = await readPremiereTitles();
      state.lastTitles = titles;
      const candidates = titles.map(extractProjectPath).filter(Boolean);
      const newest = pickNewestProject(candidates);
      if (!newest) {
        // 没开 PR / 标题读不到：保留旧缓存（10 分钟内仍可用），不清空
        if (state.cache && Date.now() - state.cache.parsedAt > CACHE_TTL_MS) state.cache = null;
        return state.cache;
      }
      if (state.cache && state.cache.projectPath === newest.path
          && state.cache.mtimeMs === newest.mtimeMs
          && Date.now() - state.cache.parsedAt < CACHE_TTL_MS) {
        return state.cache;
      }
      const paths = await extractFilePaths(newest.path);
      const picked = chooseAudioDir(newest.path, paths);
      state.cache = {
        projectPath: newest.path,
        projectDir: path.dirname(newest.path),
        audioDir: picked.dir,
        guard: picked.guard,
        derived: picked.derived,
        fileCount: paths.length,
        mtimeMs: newest.mtimeMs,
        parsedAt: Date.now(),
      };
      logger.log('[Delivery] 工程:', newest.path, '→ 音频目录:', picked.dir, '（' + paths.length + ' 个路径）');
      return state.cache;
    } catch (error) {
      state.lastError = error && error.message ? error.message : String(error);
      logger.warn('[Delivery] 检测失败:', state.lastError);
      return state.cache;
    } finally {
      state.pending = null;
    }
  })();
  return state.pending;
}

function startWatcher() {
  if (state.timer) return;
  const tick = () => {
    refreshDetection().catch(() => {});
    state.timer = setTimeout(tick, POLL_MS);
    if (state.timer.unref) state.timer.unref();
  };
  state.timer = setTimeout(tick, 800);
}

function stopWatcher() {
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
}

function getDetected() { return state.cache; }

// ---------------------------------------------------------------- 投递设置（D09）

/**
 * D09：把"临时区"和"投递目标"分开。
 *   临时区  = 预览/没拖走的片段，归后端 tempClipDir，可清理
 *   投递目标 = 检测到的工程音频目录；检测不到才用这里的手动目录（只增不删）
 */
const SETTINGS_NAME = 'delivery.json';
let settingsCache = null;

function settingsPath(appDataDir) {
  const dir = appDataDir || path.join(os.homedir(), 'AppData', 'Roaming', 'EchoMind');
  return path.join(dir, SETTINGS_NAME);
}

function readSettings(appDataDir) {
  if (settingsCache && settingsCache.__dir === appDataDir) return settingsCache;
  const file = settingsPath(appDataDir);
  let parsed = {};
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (_error) { parsed = {}; }
  settingsCache = {
    __dir: appDataDir,
    manualDir: String(parsed.manualDir || ''),
  };
  return settingsCache;
}

function writeSettings(appDataDir, patch) {
  const current = readSettings(appDataDir);
  const next = {
    __dir: appDataDir,
    manualDir: String((patch && patch.manualDir !== undefined) ? patch.manualDir : current.manualDir || ''),
  };
  try {
    fs.mkdirSync(path.dirname(settingsPath(appDataDir)), { recursive: true });
    fs.writeFileSync(settingsPath(appDataDir), JSON.stringify({
      manualDir: next.manualDir,
    }, null, 2), 'utf8');
    settingsCache = next;
    return { ok: true, manualDir: next.manualDir };
  } catch (error) {
    return { ok: false, error: error.message, manualDir: current.manualDir };
  }
}

/** 设置页要显示的东西：检测到谁、会落到哪 */
function getStatus(appDataDir) {
  const settings = readSettings(appDataDir);
  const detected = state.cache;
  const effective = resolveTargetDir(settings.manualDir);
  return {
    detected: detected ? {
      projectPath: detected.projectPath,
      audioDir: detected.audioDir,
      derived: detected.derived,
      parsedAt: detected.parsedAt,
    } : null,
    manualDir: settings.manualDir,
    effective: { dir: effective.dir, kind: effective.kind },
    titles: state.lastTitles,
    lastError: state.lastError,
  };
}

// ---------------------------------------------------------------- 落点决策（D05 + Q2）

/**
 * 目标目录优先级：
 *   1 检测到的工程音频目录（只写工程内）
 *   2 用户在设置里指定的目录（fallbackDir）
 *   3 系统临时区
 */
function resolveTargetDir(fallbackDir) {
  const detected = state.cache;
  // 临时区（系统 tmp）永远排最后：它只是"实在没地方去"的兜底
  if (detected && detected.audioDir) {
    return {
      dir: detected.audioDir,
      kind: 'project',
      projectPath: detected.projectPath,
      guard: detected.guard || path.dirname(detected.projectPath || ''),
    };
  }
  if (fallbackDir) return { dir: fallbackDir, kind: 'manual' };
  return { dir: os.tmpdir(), kind: 'temp' };
}

// ---------------------------------------------------------------- 提交 / 丢弃

function appendRouteRecord(record) {
  try {
    const dir = record.appDataDir;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'clip-routes.jsonl'), JSON.stringify(record) + '\n', 'utf8');
  } catch (error) {
    logger.warn('[Delivery] 记账失败:', error && error.message);
  }
}

/**
 * 把暂存文件 commit 到目标目录。
 * payload: { stagedPath, sourcePath, fileId, start, end, appDataDir }
 * 返回 { ok, file, target, reused, kind, projectPath }
 */
async function commitStaged(payload) {
  const stagedPath = String(payload && payload.stagedPath || '');
  if (!stagedPath) return { ok: false, error: '没有暂存文件' };
  const stagedSize = fileSizeOrNull(stagedPath);
  if (stagedSize === null) return { ok: false, error: '暂存文件不存在' };

  await refreshDetection();
  const target = resolveTargetDir(String(payload.fallbackDir || ''));

  const stem = safeStem(payload.label || path.basename(stagedPath, path.extname(stagedPath)));
  const h = hash6(payload.sourcePath, payload.fileId);
  const start = Number(payload.start);
  const end = Number(payload.end);
  const range = (Number.isFinite(start) && Number.isFinite(end) && end > start)
    ? `_${start.toFixed(2)}-${end.toFixed(2)}`
    : '';
  const name = `${stem}_${h}${range}.wav`;
  const finalPath = path.join(target.dir, name);

  // D05 硬规则：检测到工程时，落点必须在工程目录里
  if (target.kind === 'project' && target.guard) {
    if (!isInside(target.guard, finalPath)) {
      return { ok: false, error: '拒绝写到工程目录外（' + target.guard + '）' };
    }
  }

  // D04 复用：只认"这个名字已存在且不是空壳"
  const existing = fileSizeOrNull(finalPath);
  if (existing !== null && existing > 44) {
    appendRouteRecord({
      at: new Date().toISOString(), action: 'reuse', file: finalPath, kind: target.kind,
      source: payload.sourcePath || '', appDataDir: payload.appDataDir,
    });
    return { ok: true, file: finalPath, target: target.dir, reused: true, kind: target.kind, projectPath: target.projectPath };
  }

  try {
    fs.mkdirSync(longPath(target.dir), { recursive: true });
    if (path.resolve(stagedPath).toLowerCase() === path.resolve(finalPath).toLowerCase()) {
      // 已经在目标位置
    } else {
      fs.copyFileSync(longPath(stagedPath), longPath(finalPath));
    }
  } catch (error) {
    return { ok: false, error: '写入失败：' + (error && error.message ? error.message : error) };
  }

  const written = fileSizeOrNull(finalPath);
  if (written === null || written <= 44) return { ok: false, error: '写入后文件不可用' };

  // 暂存文件在临时区就顺手清掉；在用户目录里则不动
  try {
    if (isInside(os.tmpdir(), stagedPath)) fs.unlinkSync(longPath(stagedPath));
  } catch (_e) { /* 删不掉就算了 */ }

  appendRouteRecord({
    at: new Date().toISOString(), action: 'commit', file: finalPath, kind: target.kind,
    project: target.projectPath || '', source: payload.sourcePath || '',
    start: Number.isFinite(start) ? start : null, end: Number.isFinite(end) ? end : null,
    appDataDir: payload.appDataDir,
  });

  return { ok: true, file: finalPath, target: target.dir, reused: false, kind: target.kind, projectPath: target.projectPath };
}

/** D03：没拖走就把暂存删掉。只认临时区里的 stage_ 开头文件 */
function discardStaged(stagedPath) {
  const p = String(stagedPath || '');
  if (!p) return { ok: false };
  if (!isInside(os.tmpdir(), p)) return { ok: false, error: '不在临时区，不删' };
  if (!/^stage_|^clip_/i.test(path.basename(p))) return { ok: false, error: '不是暂存文件' };
  try { fs.unlinkSync(longPath(p)); return { ok: true }; }
  catch (error) { return { ok: false, error: error.message }; }
}

module.exports = {
  // 检测
  startWatcher,
  stopWatcher,
  refreshDetection,
  getDetected,
  // 落点
  resolveTargetDir,
  // 设置（D09）
  readSettings,
  writeSettings,
  getStatus,
  // 写盘
  commitStaged,
  discardStaged,
  // 工具（测试用）
  extractProjectPath,
  extractFilePaths,
  chooseAudioDir,
  longPath,
  isInside,
  safeStem,
  hash6,
  setLogger,
};
