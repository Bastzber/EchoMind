/**
 * SoundBot - AI 音效管理器 (PyInstaller 一体化版本)
 * Copyright (C) 2026 Nagisa_Huckrick (胡杨)
 *
 * 前后端一体化打包，无需单独安装 Python 环境
 */

const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, dialog, protocol, shell, safeStorage, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const net = require('net');
const crypto = require('crypto');
const fsSync = fs;   // 增量更新里用到同步 API（existsSync/createReadStream）
// 透明窗口（自绘圆角）在部分 Windows 驱动上需要显式打开这个开关
try { app.commandLine.appendSwitch('enable-transparent-visuals'); } catch (e) { /* 忽略 */ }
// 机械盘上限制 Chromium 磁盘缓存上限 256MB，减少小文件持续写入。
try { app.commandLine.appendSwitch('disk-cache-size', '268435456'); } catch (e) { /* 忽略 */ }
const audioCapabilityManifest = require('./config/audio_capabilities.json');
const supportedAudioExtensions = new Set(Object.keys(audioCapabilityManifest.formats || {}));
const supportedAudioFilterExtensions = [...supportedAudioExtensions].map((value) => value.slice(1));

const globalSearch = require('./lib/global-search');
const delivery = require('./lib/delivery');
const crashStore = require('./lib/crash-store');

// 崩溃记录：只写本机，绝不自动上传。stamp 取 package.json 的 buildStamp。
function currentBuildStamp() {
  try { return String(require('./package.json').buildStamp || ''); } catch (_e) { return ''; }
}
// 最近一次后端 IPC 动作，崩溃时带上，能知道「崩在干什么的时候」
let lastBackendAction = '';

/* ---------- 库目录监视（审计 L03） ----------
 * 用户在资源管理器里删/改名/移动文件之后，列表不会自己变：
 * 以前只能手动「重读目录」或跑修复路径。
 * 这里用 fs.watch（Windows 支持 recursive）监听库根，把变化批量推给后端：
 *   · 消失的路径 → 记录标「文件缺失」
 *   · 同一批里「消失 + 新出现且大小相同」→ 判定改名/移动，直接改路径
 *   · 其它新文件 → 只报告，不自动入库
 * 拿不到库根时不启动，失败也不影响主流程。
 */
let libraryWatchers = [];
let libraryWatchTimer = null;
let libraryWatchPaths = new Set();

function stopLibraryWatchers() {
  for (const watcher of libraryWatchers) {
    try { watcher.close(); } catch (_e) {}
  }
  libraryWatchers = [];
  if (libraryWatchTimer) {
    clearTimeout(libraryWatchTimer);
    libraryWatchTimer = null;
  }
  libraryWatchPaths = new Set();
}

async function flushLibraryChanges() {
  libraryWatchTimer = null;
  const paths = [...libraryWatchPaths];
  libraryWatchPaths = new Set();
  if (!paths.length) return;
  try {
    const result = await requestBackendJson(`${apiBaseUrl}/db/library/paths-changed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: paths.slice(0, 3000) }),
      timeoutMs: 120000,
    });
    const changed = (result && (result.missing || result.renamed || result.added)) || 0;
    if (changed) {
      updateLogSafe('[Watch] 库变化：缺失 ' + (result.missing || 0)
        + ' / 改名重连 ' + (result.renamed || 0) + ' / 新文件 ' + (result.added || 0));
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('library-files-changed', {
            missing: result.missing || 0,
            renamed: result.renamed || 0,
            added: result.added || 0,
          });
        }
      } catch (_e) {}
    }
  } catch (error) {
    updateLogSafe('[Watch] 上报失败: ' + (error?.message || error));
  }
}

function updateLogSafe(message) {
  try {
    const root = path.dirname(app.getPath('exe'));
    fsSync.appendFileSync(path.join(root, 'updater.log'),
      new Date().toISOString() + ' | ' + message + '\r\n', 'utf8');
  } catch (_e) {}
}

async function startLibraryWatchers() {
  stopLibraryWatchers();
  let roots = [];
  try {
    const data = await requestBackendJson(`${apiBaseUrl}/library/roots`, { timeoutMs: 15000 });
    roots = (data && data.roots) || [];
  } catch (_e) {
    return;
  }
  for (const root of roots) {
    try {
      const watcher = fsSync.watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const name = String(filename);
        // 忽略临时/中间文件，避免自己写文件把自己唤醒
        if (/\.(tmp|part|updating|crdownload)$|\.updating$|~\$/.test(name)) return;
        const full = path.join(root, name);
        if (!/\.(mp3|wav|flac|ape|m4a|aac|ogg|oga|opus|aiff|aif|wma|caf|alac|dsf|dff|mid|midi)$/i.test(full)) return;
        libraryWatchPaths.add(full);
        if (libraryWatchPaths.size > 3000) libraryWatchPaths = new Set([...libraryWatchPaths].slice(-3000));
        if (libraryWatchTimer) clearTimeout(libraryWatchTimer);
        // 抖动合并：批量操作（拖一堆文件）只上报一次
        libraryWatchTimer = setTimeout(flushLibraryChanges, 1500);
      });
      watcher.on('error', (error) => {
        console.warn('[Watch] 监听失败 ' + root + ': ' + (error?.message || error));
      });
      libraryWatchers.push(watcher);
      console.log('[Watch] 开始监视库目录: ' + root);
    } catch (error) {
      console.warn('[Watch] 无法监视 ' + root + ': ' + (error?.message || error));
    }
  }
}

// 主动停止后端时置 true：kill 出来的退出码 1 不算崩溃
let backendStopping = false;

/* ---------- 更新过程日志与替换脚本（审计 H01/H02/H03） ---------- */
function updateLog(installRoot, message) {
  try {
    const line = new Date().toISOString() + ' | ' + message + '\r\n';
    fsSync.appendFileSync(path.join(installRoot, 'updater.log'), line, 'utf8');
  } catch (_e) { /* 安装目录只读就算了，别影响更新 */ }
}

/**
 * 起替换脚本。优先 wscript（隐藏窗口），失败退回 cmd。
 * 返回 true 表示至少有一个启动方式成功。
 */
// 用「自己的可执行文件 + ELECTRON_RUN_AS_NODE」跑的替换脚本：
// 同一份签名二进制，第二个进程，代码用 -e 内联传参 —— 不落任何文本文件，
// 也就不存在 .cmd/.vbs 的代码页问题（H02/I01 连犯两次的根因）。
const SELF_UPDATER_CODE = [
  "const fs=require('fs'),path=require('path'),cp=require('child_process');",
  "const marker=process.argv[1],installRoot=process.argv[2],exe=process.argv[3];",
  "const log=(m)=>{try{fs.appendFileSync(path.join(installRoot,'updater.log'),new Date().toISOString()+' | [self-updater] '+m+String.fromCharCode(13,10))}catch(e){}};",
  "const wait=(ms)=>new Promise(r=>setTimeout(r,ms));",
  "(async()=>{",
  "  try{",
  "    const payload=JSON.parse(fs.readFileSync(marker,'utf8'));",
  "    const entries=payload.entries||[];",
  "    log('start entries='+entries.length);",
  "    await wait(2500);",
  "    for(const e of entries){",
  "      let done=false;",
  "      for(let i=0;i<80;i++){",
  "        try{",
  "          if(!fs.existsSync(e.temp)){ log('temp gone '+e.temp); done=true; break; }",
  "          try{ fs.renameSync(e.temp,e.target); }catch(err){ fs.copyFileSync(e.temp,e.target); fs.unlinkSync(e.temp); }",
  "          log('replaced '+path.basename(e.target)); done=true; break;",
  "        }catch(err){ log('retry '+i+' '+(err&&err.code)); await wait(500); }",
  "      }",
  "      if(!done) log('FAILED '+e.target);",
  "    }",
  "    try{fs.unlinkSync(marker);}catch(e){}",
  "    try{fs.unlinkSync(path.join(installRoot,'.update-attempts'));}catch(e){}",
  "    for(const f of ['.finish-update.cmd','.finish-update.vbs']) { try{fs.unlinkSync(path.join(installRoot,f));}catch(e){} }",
  "    try{ const env=Object.assign({},process.env); delete env.ELECTRON_RUN_AS_NODE; cp.spawn(exe,[],{detached:true,stdio:'ignore',windowsHide:true,env:env}).unref(); log('restarted'); }",
  "    catch(err){ log('restart failed '+(err&&err.message)); }",
  "    process.exit(0);",
  "  }catch(err){ log('fatal '+(err&&err.message)); process.exit(1); }",
  "})();",
].join("\n");

function spawnSwapHelper(installRoot, reason) {
  const marker = path.join(installRoot, '.update-pending.json');
  if (!fsSync.existsSync(marker)) {
    updateLog(installRoot, '没有待替换标记，跳过（' + reason + '）');
    return false;
  }
  // 首选：自己的 exe 以 Node 模式跑内联脚本（同签名二进制，不依赖任何外部程序）
  try {
    const child = spawn(process.execPath, [
      '-e', SELF_UPDATER_CODE,
      marker, installRoot, process.execPath,
    ], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    updateLog(installRoot, '已启动内置替换进程（自身 exe + node 模式，' + reason + '）');
    return true;
  } catch (error) {
    updateLog(installRoot, '内置替换进程启动失败: ' + (error?.message || error));
  }

  // 兜底 1：PowerShell -EncodedCommand（不经过代码页）
  try {
    const psScript = require(path.join(__dirname, 'lib', 'updater-apply.js'))
      .buildSwapPowerShell(installRoot, process.execPath);
    if (psScript) {
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      updateLog(installRoot, '已用 PowerShell 兜底启动替换（' + reason + '）');
      return true;
    }
  } catch (_psError) {
    updateLog(installRoot, 'PowerShell 兜底失败: ' + (_psError?.message || _psError));
  }

  // 兜底 2：wscript(.vbs, UTF-16LE) / cmd
  const bat = path.join(installRoot, '.finish-update.cmd');
  const vbs = path.join(installRoot, '.finish-update.vbs');
  const tries = [];
  if (fsSync.existsSync(vbs)) tries.push({ file: 'wscript.exe', args: [vbs] });
  if (fsSync.existsSync(bat)) tries.push({ file: 'cmd.exe', args: ['/c', bat] });
  for (const attempt of tries) {
    try {
      spawn(attempt.file, attempt.args, {
        detached: true, stdio: 'ignore', windowsHide: true,
      }).unref();
      updateLog(installRoot, '已启动兜底脚本（' + attempt.file + '，' + reason + '）');
      return true;
    } catch (error) {
      updateLog(installRoot, '启动 ' + attempt.file + ' 失败: ' + (error?.message || error));
    }
  }
  return false;
}

/**
 * 启动时检查上一次没做完的更新（审计 H03）。
 * 有 .update-pending.json + .updating 文件 → 说明上次没替换成功，这次启动直接接管：
 * 先把替换脚本拉起来，然后本进程退出，脚本换完文件会重新启动软件。
 * 连续 3 次都没换成就不再自动重试，避免每次开机都闪退。
 */
function resumePendingUpdateOnStartup() {
  try {
    const installRoot = path.dirname(app.getPath('exe'));
    const marker = path.join(installRoot, '.update-pending.json');
    const attemptFile = path.join(installRoot, '.update-attempts');
    if (!fsSync.existsSync(marker)) return false;
    let attempts = 0;
    try { attempts = Number(fsSync.readFileSync(attemptFile, 'utf8').trim() || '0') || 0; } catch (_e) {}
    if (attempts >= 3) {
      updateLog(installRoot, '待完成更新已重试 ' + attempts + ' 次仍未成功，停止自动重试，请重新安装更新包');
      try { fsSync.renameSync(marker, marker + '.failed'); } catch (_e) {}
      // 明确告诉用户「没更新成功」，别让人以为已经是新版（审计 I01 的教训）
      try {
        const { dialog } = require('electron');
        dialog.showMessageBox({
          type: 'warning',
          title: '上次更新没有完成',
          message: '程序文件被占用，更新连续 ' + attempts + ' 次都没替换成功。',
          detail: '当前仍在使用旧版本。请完全退出软件（含托盘），再重新安装一次更新包。\n'
            + '日志：' + path.join(installRoot, 'updater.log'),
          buttons: ['知道了'],
        });
      } catch (_e) {}
      return false;
    }
    fsSync.writeFileSync(attemptFile, String(attempts + 1), 'utf8');
    updateLog(installRoot, '启动时发现未完成的更新（第 ' + (attempts + 1) + ' 次尝试），交给替换脚本');
    if (!spawnSwapHelper(installRoot, 'startup-resume')) return false;
    setTimeout(() => { try { app.exit(0); } catch (_e) {} }, 800);
    return true;
  } catch (error) {
    console.warn('[Updater] 启动时续做更新失败:', error?.message || error);
    return false;
  }
}

// 后端输出环形缓冲（只留最近 60 行），崩溃时附到报告里
const backendOutputTail = [];
function rememberBackendOutput(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    backendOutputTail.push(line.slice(0, 400));
  }
  while (backendOutputTail.length > 60) backendOutputTail.shift();
}

function recordCrash(kind, error, context) {
  const err = error instanceof Error ? error : new Error(String(error || kind));
  const entry = {
    kind,
    message: err.message || String(error || ''),
    stack: err.stack || '',
    stamp: currentBuildStamp(),
    context: {
      action: (context && context.action) || lastBackendAction || '',
      ...(context && context.extra ? context.extra : {}),
    },
  };
  const saved = crashStore.record(app.getPath('userData'), entry);
  if (saved) console.warn('[Crash] 已记录本地崩溃（' + kind + '）：' + saved.fingerprint);
  return saved;
}
// 单实例锁：重复双击快捷方式时聚焦已有窗口，避免出现多个实例、
// 每个实例又各自拉起一个后端去写同一个数据库。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    try { showMainWindow(); } catch (error) { console.warn('[App] 聚焦已有窗口失败:', error.message); }
  });
}

// 自定义协议：用于在渲染进程中安全加载本地音频
const AUDIO_PROTOCOL = 'soundmind-audio';

// 必须在 app.ready 之前调用
protocol.registerSchemesAsPrivileged([
  {
    scheme: AUDIO_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      // stream: true 必须开。
      // 少了它，<audio> 走这个协议加载会直接判「不支持的源」(MEDIA_ERR_SRC_NOT_SUPPORTED, err=4)，
      // 在 Electron 45 上更进一步：整个主进程 CHECK 挂掉，退出码 0x80000003，界面直接消失。
      // 11-04 实测：迷你程序里加与不加这个开关，一个小 WAV 一个是 rs=4 正常播放、一个是 rs=0 err=4。
      stream: true
    }
  }
]);

let mainWindow;
// createWindow() 里的浮现逻辑要用到「静默启动」标记。
// 之前它只是 app 启动闭包里的局部 const，挪进 createWindow 后会 ReferenceError。
let startedHiddenFlag = false;
let backendProcess = null;
// 后端接口令牌：每次启动重新生成，只存在内存里，不落盘。
let backendApiToken = '';
let backendStartupPromise = null;
let ipcHandlersInitialized = false;
let floatWindows = {}; // id → 独立浮动面板窗口
let backendPort = Number(process.env.SOUNDBOT_PORT || 8000);
let backendOrigin = `http://127.0.0.1:${backendPort}`;
let backendWsOrigin = `ws://127.0.0.1:${backendPort}`;
let apiBaseUrl = `${backendOrigin}/api/v1`;
let secureSecretsCache = null;

// ==================== 窗口行为（关闭按钮 / 托盘） ====================
// closeBehavior: 'tray' 最小化到托盘 | 'minimize' 最小化到任务栏 | 'quit' 直接退出
let appTray = null;
let isQuitting = false;

function windowPrefsPath() {
  return path.join(app.getPath('userData'), 'window-prefs.json');
}

function readWindowPrefs() {
  const fallback = { closeBehavior: 'tray', openAtLogin: false };
  try {
    const file = windowPrefsPath();
    if (!fs.existsSync(file)) return fallback;
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const value = String(data?.closeBehavior || '');
    return {
      closeBehavior: ['tray', 'minimize', 'quit'].includes(value) ? value : fallback.closeBehavior,
      openAtLogin: data?.openAtLogin === true,
    };
  } catch (error) {
    console.warn('[Window] 读取窗口偏好失败:', error.message);
  }
  return fallback;
}

// ==================== 开机启动 ====================
// 写的是当前用户的 Run 键（HKCU\...\Run），不需要管理员权限。
// 开机启动时带 --autostart，主窗口不显示、先进托盘，并且延后 8 秒再干活，
// 避免和系统启动时的磁盘/内存高峰抢资源（库里有 6.5 万个文件要扫）。
const AUTOSTART_DELAY_MS = 8000;

function autostartArgs() {
  return ['--autostart'];
}

// Electron 的 setLoginItemSettings 在这个项目里不落地（实测写完注册表还是空的），
// 直接自己写 HKCU 的 Run 键：reg add / reg delete，行为完全可预期、可检查。
const AUTOSTART_REG_PATH = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOSTART_REG_NAME = 'EchoMind';
// 审计 N03：换过安装目录/版本后，旧值可能残留导致「取消勾选仍自启」。
// 清理时把历史名一起删（删不存在的值 reg 会报错，忽略即可）。
// 2026-12-24：旧版 / Electron 写过 electron.app.EchoMind，值名不是 EchoMind，
// 以前既检测不到也删不掉，导致界面显示未勾选、开机照样启动。
const AUTOSTART_LEGACY_NAMES = ['EchoMind', 'electron.app.EchoMind'];

function autostartCommandLine() {
  const args = autostartArgs().join(' ');
  return '"' + process.execPath + '" ' + args;
}

function regRun(args) {
  const { execFileSync } = require('child_process');
  try {
    execFileSync('reg', args, { windowsHide: true, encoding: 'utf-8', timeout: 10000 });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: String((error && error.message) || error) };
  }
}

function autostartLog(message) {
  try {
    const root = path.dirname(app.getPath('exe'));
    fsSync.appendFileSync(path.join(root, 'startup.log'),
      new Date().toISOString() + ' | ' + message + '\r\n', 'utf8');
  } catch (_e) { /* 安装目录只读就算了 */ }
}

// 读 HKCU\...\Run 里的全部值；旧版本可能用了别的值名（如 electron.app.EchoMind），
// 只查固定值名会漏掉这些残留。
function readAutostartEntries() {
  const { execFileSync } = require('child_process');
  try {
    const out = execFileSync('reg', ['query', AUTOSTART_REG_PATH], {
      windowsHide: true,
      encoding: 'utf-8',
      timeout: 10000,
    });
    const entries = [];
    for (const raw of String(out || '').split(/\r?\n/)) {
      const match = raw.match(/^\s{2,}(.+?)\s{4,}(REG_(?:EXPAND_)?SZ)\s{4,}(.*)$/);
      if (match) {
        entries.push({ name: match[1].trim(), type: match[2], data: match[3].trim() });
      }
    }
    return entries;
  } catch (error) {
    return [];
  }
}

function isOwnAutostartEntry(entry) {
  const name = String(entry && entry.name || '');
  const data = String(entry && entry.data || '');
  if (AUTOSTART_LEGACY_NAMES.includes(name)) return true;
  if (/^electron\.app\./i.test(name) && /EchoMind/i.test(name)) return true;
  // 安装目录换过时旧值名可能不认识，但命令行里仍然是 EchoMind.exe ... --autostart
  return /EchoMind\.exe/i.test(data) && /--autostart/i.test(data);
}

function ownAutostartEntries() {
  return readAutostartEntries().filter(isOwnAutostartEntry);
}

async function applyOpenAtLogin(enabled) {
  // 审计 N03：删除时必须回读校验。原实现只看 reg delete 的退出码，
  // 被拦/权限不足时会显示「已关闭」但注册表还在，重启照样自启。
  if (enabled) {
    // 先清掉所有历史值（含 electron.app.EchoMind），只保留一个标准值名
    for (const entry of ownAutostartEntries()) {
      if (entry.name === AUTOSTART_REG_NAME) continue;
      const cleaned = regRun(['delete', AUTOSTART_REG_PATH, '/v', entry.name, '/f']);
      autostartLog('cleanup legacy ' + entry.name + ' -> ' + (cleaned.ok ? 'ok' : 'fail: ' + cleaned.message));
    }
    const out = regRun(['add', AUTOSTART_REG_PATH, '/v', AUTOSTART_REG_NAME, '/t', 'REG_SZ',
      '/d', autostartCommandLine(), '/f']);
    autostartLog('add -> ' + (out.ok ? 'ok' : 'fail: ' + out.message));
    if (!out.ok) return { ok: false, error: '写入启动项失败：' + out.message };
    const check = actualOpenAtLogin();
    autostartLog('verify add -> ' + JSON.stringify(check));
    return check.openAtLogin ? { ok: true } : { ok: false, error: '写入后回读不到启动项' };
  }
  const names = new Set([AUTOSTART_REG_NAME, ...AUTOSTART_LEGACY_NAMES]);
  for (const entry of ownAutostartEntries()) names.add(entry.name);
  for (const name of names) {
    const out = regRun(['delete', AUTOSTART_REG_PATH, '/v', name, '/f']);
    autostartLog('delete ' + name + ' -> ' + (out.ok ? 'ok' : 'fail: ' + out.message));
  }
  const check = actualOpenAtLogin();
  autostartLog('verify delete -> ' + JSON.stringify(check));
  if (check.openAtLogin) {
    const left = (check.entries || []).map((item) => item.name).join(', ') || AUTOSTART_REG_NAME;
    return {
      ok: false,
      error: '注册表里的启动项没删掉（' + left + '，可能被杀软拦截），请在任务管理器 → 启动 里手动禁用 EchoMind',
    };
  }
  return { ok: true };
}

// 读注册表里的真实状态，不听界面记的
function actualOpenAtLogin() {
  const entries = ownAutostartEntries();
  return { openAtLogin: entries.length > 0, entries };
}

// 启动时对账：保存的偏好是关闭（或没存过）就清掉所有历史残留；
// 是开启但启动项丢了就补回来。避免「界面未勾选、开机照样启动」。
async function reconcileAutostartOnStartup() {
  try {
    const prefs = readWindowPrefs();
    const wanted = prefs.openAtLogin === true;
    const actual = actualOpenAtLogin();
    if (!wanted && actual.openAtLogin) {
      const res = await applyOpenAtLogin(false);
      autostartLog('startup cleanup -> ' + JSON.stringify(res));
    } else if (wanted && !actual.openAtLogin) {
      const res = await applyOpenAtLogin(true);
      autostartLog('startup restore -> ' + JSON.stringify(res));
    }
  } catch (error) {
    console.warn('[Autostart] 启动对账失败:', error && error.message || error);
  }
}

function writeWindowPrefs(prefs) {
  try {
    const file = windowPrefsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(prefs, null, 2), 'utf-8');
  } catch (error) {
    console.warn('[Window] 保存窗口偏好失败:', error.message);
  }
}

function resolveTrayImage() {
  const candidates = [
    path.join(__dirname, 'assets', 'audio-icon.png'),
    path.join(process.resourcesPath || '', 'app.asar', 'assets', 'audio-icon.png'),
  ];
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) {
        const image = nativeImage.createFromPath(candidate);
        if (!image.isEmpty()) return image;
      }
    } catch (error) {
      // 忽略，继续尝试下一个
    }
  }
  return nativeImage.createEmpty();
}

function ensureTray() {
  if (appTray) return appTray;
  appTray = new Tray(resolveTrayImage());
  appTray.setToolTip('回声 EchoMind');
  appTray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开主界面', click: () => showMainWindow() },
    { type: 'separator' },
    { label: '退出回声', click: () => { isQuitting = true; app.quit(); } }
  ]));
  appTray.on('click', () => showMainWindow());
  return appTray;
}

function showMainWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
let backendSecretsHydrated = false;
let audioProtocolRegistered = false;
let rendererBridgeReady = false;
let rendererPreloadFailure = null;
const activeBackendRequests = new Map();
let quitInProgress = false;
let pendingSplashState = {
  status: '正在启动服务…',
  progress: '初始化中',
  isError: false
};
let nativeOpenDialogActive = false;
const BACKEND_ERROR_SENTINEL = '__soundbotBackendError';
// sfx 也走同一套加密存储：音效生成的 key 同样能计费，不该明文落盘。
const SECRET_KEY_PATTERN = /^(llm|embedding|sfx)\.[a-z0-9_-]+\.api_key$/;
// ---------- 文件操作边界 ----------
// 渲染层是可以被注入的（XSS / 恶意预制件），而主进程在沙箱外有完整文件权限。
// 凡是「渲染层给路径、主进程落盘」的入口，一律先过这里，只放行素材库根目录以内。
// 边界来自后端索引状态（真实库根），不信任渲染层传进来的任何根。
let cachedLibraryRoots = { roots: [], at: 0 };
const LIBRARY_ROOTS_TTL = 60 * 1000;

async function getLibraryRoots() {
  const now = Date.now();
  if (cachedLibraryRoots.roots.length && (now - cachedLibraryRoots.at) < LIBRARY_ROOTS_TTL) {
    return cachedLibraryRoots.roots;
  }
  try {
    // 注意：apiBaseUrl 本身已经以 /api/v1 结尾，这里再拼就是 /api/v1/api/v1 → 404。
    // 404 的连锁反应很隐蔽：库根取不到 → 边界退化成「用户数据/安装/临时」三条 →
    // 所有库内文件判「路径不在素材库范围内」→ 删除源文件、重命名全坏。
    const data = await requestBackendJson(`${apiBaseUrl}/library/roots`);
    const roots = Array.isArray(data?.roots) ? data.roots.map(String).filter(Boolean) : [];
    cachedLibraryRoots = { roots, at: now };
    return roots;
  } catch (error) {
    // 取不到库根时不要静默：这会直接影响删除/重命名的边界判断
    console.warn('[LibraryRoots] 读取库根失败，沿用缓存/兜底边界:', error?.message || error);
    libraryRootsFallbackUsed = true;
    return cachedLibraryRoots.roots;
  }
}

// 供 assertInsideRoots 判断：这次边界是不是「退化」的（库根没读到）
let libraryRootsFallbackUsed = false;

// 库根改名后，库里存的绝对路径会指向旧根，文件看着「不存在」。
// 这里按当前库根 + 尾部相对路径重映射一次，返回真实存在的路径（找不到返回空串）。
async function remapLibraryPath(target) {
  if (!target) return '';
  try {
    if (fs.existsSync(target)) return target;
  } catch (_e) { /* 忽略 */ }
  let roots = [];
  try { roots = (await getLibraryRoots()) || []; } catch (_e) { roots = []; }
  const normalized = String(target).replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  for (const root of roots) {
    const rootPath = typeof root === 'string' ? root : (root && (root.path || root.root_path));
    if (!rootPath) continue;
    const rootNorm = String(rootPath).replace(/\\/g, '/').replace(/\/$/, '');
    if (normalized.toLowerCase().startsWith(rootNorm.toLowerCase() + '/')) {
      const rel = normalized.slice(rootNorm.length + 1);
      const candidate = path.join(rootPath, rel);
      try { if (fs.existsSync(candidate)) return candidate; } catch (_e) { /* 忽略 */ }
    }
    // 旧根名字变了：用尾部 5~1 段逐层试
    for (let take = Math.min(5, parts.length - 1); take >= 1; take--) {
      const suffix = parts.slice(parts.length - take).join(path.sep);
      const candidate = path.join(rootPath, suffix);
      try { if (fs.existsSync(candidate)) return candidate; } catch (_e) { /* 忽略 */ }
    }
  }
  return '';
}

function assertInsideRoots(targetPath, roots) {
  const raw = String(targetPath || '');
  if (!raw) throw Object.assign(new Error('缺少路径'), { code: 'PATH_REQUIRED' });
  if (!path.isAbsolute(raw)) throw Object.assign(new Error('只接受绝对路径'), { code: 'PATH_NOT_ABSOLUTE' });
  if (!roots.length) {
    // 库还没索引完（首次启动）：退化为「用户数据目录 + 安装目录」两条安全边界
    roots = [getUserDataDir(), app.getPath('userData'), app.getPath('temp')].filter(Boolean);
  }
  const abs = path.resolve(raw);
  for (const root of roots) {
    const rootAbs = path.resolve(String(root));
    const rel = path.relative(rootAbs, abs);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return abs;
  }
  throw Object.assign(new Error('路径不在素材库范围内: ' + abs), { code: 'PATH_OUTSIDE_LIBRARY' });
}

const MAIN_LOG_MAX_BYTES = 5 * 1024 * 1024;
let mainLogPath = null;

function redactDiagnosticText(value) {
  return String(value)
    .replace(
      /((?:["']?api[_-]?key["']?|["']?access[_-]?token["']?|["']?secret["']?)\s*[=:]\s*["']?)[^"',;\s}&\]]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(["']?authorization["']?\s*[=:]\s*["']?bearer\s+)[^"',;\s}&\]]+/gi,
      '$1[REDACTED]'
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]');
}

function formatDiagnosticValue(value) {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}${value.stack ? `\n${value.stack}` : ''}`;
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (_error) {
    return String(value);
  }
}

function initializeMainLogging() {
  const original = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  };
  try {
    app.setAppLogsPath();
    const logDir = app.getPath('logs');
    fs.mkdirSync(logDir, { recursive: true });
    mainLogPath = path.join(logDir, 'soundbot-main.log');
    if (fs.existsSync(mainLogPath) && fs.statSync(mainLogPath).size > MAIN_LOG_MAX_BYTES) {
      const previous = `${mainLogPath}.1`;
      if (fs.existsSync(previous)) fs.unlinkSync(previous);
      fs.renameSync(mainLogPath, previous);
    }
    const stream = fs.createWriteStream(mainLogPath, { flags: 'a', encoding: 'utf8' });
    // 日志攒着写。
    // 老写法是一条日志一次 stream.write，索引/检索跑起来一秒几十上百条，
    // 全是同步小写入，白磨硬盘还占着事件循环。现在先进内存队列，
    // 攒够 64 KB 或者过 400 毫秒再一次性落盘；退出前强制冲一次。
    const LOG_FLUSH_MS = 400;
    const LOG_FLUSH_BYTES = 64 * 1024;
    let pendingLines = [];
    let pendingBytes = 0;
    let flushTimer = null;
    // 攒批效果的计数器：每分钟汇报一次「多少行 / 写了几次 / 多少字节」，
    // 用来对照老写法（每行一次 write）到底省了多少次系统调用。
    const logStats = { lines: 0, flushes: 0, bytes: 0, reportedAt: Date.now() };
    const flushLogs = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!pendingLines.length) return;
      const chunk = pendingLines.join('');
      const flushedBytes = pendingBytes;
      pendingLines = [];
      pendingBytes = 0;
      try {
        stream.write(chunk);
        logStats.flushes += 1;
        logStats.bytes += flushedBytes;
      } catch (_error) {
        // 写不进就算了，日志不能反过来拖垮程序
      }
    };
    const scheduleFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(flushLogs, LOG_FLUSH_MS);
      if (typeof flushTimer.unref === 'function') flushTimer.unref();
    };
    for (const level of ['log', 'warn', 'error']) {
      console[level] = (...args) => {
        original[level](...args);
        const message = args.map(formatDiagnosticValue).join(' ');
        const line = `${new Date().toISOString()} | ${level.toUpperCase()} | ${redactDiagnosticText(message)}\n`;
        pendingLines.push(line);
        pendingBytes += line.length;
        logStats.lines += 1;
        if (pendingBytes >= LOG_FLUSH_BYTES) flushLogs();
        else scheduleFlush();
      };
    }
    // 每分钟报一次攒批成绩（没有新日志就不报）
    const statsTimer = setInterval(() => {
      if (!logStats.lines) return;
      const windowSeconds = Math.max(1, Math.round((Date.now() - logStats.reportedAt) / 1000));
      logStats.reportedAt = Date.now();
      console.log(
        `[Main] 日志攒批：${logStats.lines} 行 / 写盘 ${logStats.flushes} 次 / ${(logStats.bytes / 1024).toFixed(0)} KB（近 ${windowSeconds}s，老写法要写 ${logStats.lines} 次）`
      );
      logStats.lines = 0;
      logStats.flushes = 0;
      logStats.bytes = 0;
    }, 60000);
    if (typeof statsTimer.unref === 'function') statsTimer.unref();

    app.on('before-quit', flushLogs);
    process.on('exit', flushLogs);
    process.on('uncaughtExceptionMonitor', error => {
      console.error('[Main] Uncaught exception:', error);
      recordCrash('uncaughtException', error);
    });
    console.log(`[Main] Persistent diagnostics enabled: ${mainLogPath}`);
  } catch (error) {
    original.error('[Main] Failed to initialize persistent diagnostics:', error);
  }
}

// ==================== 路径辅助函数 ====================

/**
 * 获取应用根目录
 */
function getAppRootDir() {
  if (app.isPackaged) {
    return path.dirname(process.execPath);
  }
  return __dirname;
}

/**
 * 获取用户数据目录
 */
function getUserDataDir() {
  return app.getPath('userData');
}

// 固定用户数据目录为 AppData\EchoMind：产品已更名为"回声 EchoMind"，
// 显式固定数据目录，确保索引/配置存储位置稳定、名称与产品一致。
if (app && typeof app.setPath === 'function') {
  try {
    app.setPath('userData', path.join(app.getPath('appData'), 'EchoMind'));
  } catch (error) {
    console.error('[Main] Failed to pin userData dir:', error);
  }
}

function getSecureSecretsPath() {
  return path.join(getUserDataDir(), 'secure_secrets.json');
}

function validateSecretKey(key) {
  if (typeof key !== 'string' || !SECRET_KEY_PATTERN.test(key)) {
    throw new Error('无效的密钥标识');
  }
}

function readSecureSecrets() {
  if (secureSecretsCache) return secureSecretsCache;

  try {
    const secretsPath = getSecureSecretsPath();
    if (fs.existsSync(secretsPath)) {
      const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf-8'));
      secureSecretsCache = parsed && typeof parsed === 'object' ? parsed : {};
      return secureSecretsCache;
    }
  } catch (error) {
    console.warn('[Secrets] Failed to read encrypted secret store:', error);
  }

  secureSecretsCache = {};
  return secureSecretsCache;
}

function writeSecureSecrets(secrets) {
  const secretsPath = getSecureSecretsPath();
  const temporaryPath = `${secretsPath}.tmp-${process.pid}`;
  fs.mkdirSync(getUserDataDir(), { recursive: true });
  fs.writeFileSync(temporaryPath, JSON.stringify(secrets, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(temporaryPath, secretsPath);
  secureSecretsCache = secrets;
}

let safeStorageStatusCache = null;

function computeSafeStorageStatusSync() {
  // 老版本 Electron 只有同步接口，保留这条兜底路径。
  let encryptionAvailable = false;
  try {
    if (typeof safeStorage.isEncryptionAvailable === 'function') {
      encryptionAvailable = safeStorage.isEncryptionAvailable();
    }
  } catch (_error) {
    encryptionAvailable = false;
  }
  let backend = null;
  if (encryptionAvailable && typeof safeStorage.getSelectedStorageBackend === 'function') {
    try {
      backend = safeStorage.getSelectedStorageBackend();
    } catch (error) {
      console.warn('[Secrets] Failed to inspect safeStorage backend:', error);
    }
  }
  // Linux's basic_text backend is obfuscation, not OS-backed encryption.  It
  // is outside the supported release targets and must not be advertised as a
  // secure credential store.
  const available = encryptionAvailable && backend !== 'basic_text';
  return { available, backend };
}

function getSafeStorageStatus() {
  if (!safeStorageStatusCache) {
    safeStorageStatusCache = computeSafeStorageStatusSync();
  }
  return safeStorageStatusCache;
}

// Electron 45 把 isEncryptionAvailable 标成 deprecated，每次调用都往 stderr 打警告；
// 新接口是异步的 isAsyncEncryptionAvailable。整条调用链都改 async 动静太大，
// 所以这里在 app ready 时用异步版探一次，结果缓存给同步调用点用。
async function primeSafeStorageStatus() {
  try {
    if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
      const encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable();
      let backend = null;
      if (encryptionAvailable && typeof safeStorage.getSelectedStorageBackend === 'function') {
        try {
          backend = safeStorage.getSelectedStorageBackend();
        } catch (_error) {
          backend = null;
        }
      }
      safeStorageStatusCache = {
        available: Boolean(encryptionAvailable) && backend !== 'basic_text',
        backend
      };
      return safeStorageStatusCache;
    }
  } catch (error) {
    console.warn('[Secrets] isAsyncEncryptionAvailable failed:', error?.message || error);
  }
  return getSafeStorageStatus();
}

function isSecureStorageAvailable() {
  return getSafeStorageStatus().available;
}

function secretKeyFor(scope, provider) {
  const key = `${scope}.${String(provider || '').toLowerCase()}.api_key`;
  validateSecretKey(key);
  return key;
}

function hasEncryptedSecret(key) {
  validateSecretKey(key);
  const secrets = readSecureSecrets();
  return typeof secrets[key] === 'string' && secrets[key].length > 0;
}

function decryptStoredSecret(key) {
  validateSecretKey(key);
  const encoded = readSecureSecrets()[key];
  if (!encoded) return null;
  // Fallback entries are written when the OS keyring is unavailable (see
  // setStoredSecret). They are local-only obfuscation, not OS encryption.
  if (encoded.startsWith('plain:')) {
    return Buffer.from(encoded.slice(6), 'base64').toString('utf8');
  }
  if (!isSecureStorageAvailable()) return null;
  // safeStorage.decryptString 在 Electron 45 已弃用（诊断包里刷了 48 条 WARN）。
  // 老 API 仍可用，保留一条兜底：进程启动早期还没拿到 async 能力时仍能读。
  if (typeof safeStorage.decryptStringAsync !== 'function') {
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
  }
  // 同步位置拿不到 Promise 结果，这里返回 null；需要真值的调用方用下面的 Async 版本。
  return null;
}

// Electron 45 的 safeStorage.decryptStringAsync() 返回的对象是
// { shouldReEncrypt: boolean, result: string }，不是字符串（类型声明还是旧的同步版本）。
// 以前直接把返回值当字符串塞进后端 JSON，api_key 变成 {result:...} → 所有 LLM 请求 401。
function normalizeDecryptedSecretValue(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.result === 'string') {
    return value.result;
  }
  return null;
}

async function decryptStoredSecretAsync(key) {
  validateSecretKey(key);
  const encoded = readSecureSecrets()[key];
  if (!encoded) return null;
  if (encoded.startsWith('plain:')) {
    return Buffer.from(encoded.slice(6), 'base64').toString('utf8');
  }
  if (!isSecureStorageAvailable()) return null;
  if (typeof safeStorage.decryptStringAsync === 'function') {
    let out;
    try {
      out = await safeStorage.decryptStringAsync(Buffer.from(encoded, 'base64'));
    } catch (error) {
      // async 解密失败时回退同步解密；两条路都失败就返回 null，由调用方记录告警
      try {
        const syncOut = safeStorage.decryptString(Buffer.from(encoded, 'base64'));
        const plain = normalizeDecryptedSecretValue(syncOut);
        if (plain === null) {
          console.warn('[Secrets] 同步回退解密返回了非字符串:', key, typeof syncOut);
        }
        return plain;
      } catch (syncError) {
        console.warn('[Secrets] 解密失败:', key, error?.message || error, '/', syncError?.message || syncError);
        return null;
      }
    }
    const plain = normalizeDecryptedSecretValue(out);
    if (plain === null) {
      console.warn(
        '[Secrets] decryptStringAsync 返回了无法识别的结果类型:',
        key,
        typeof out,
        out && typeof out === 'object' ? Object.keys(out) : ''
      );
      return null;
    }
    if (out && typeof out === 'object' && out.shouldReEncrypt === true) {
      try {
        let reEncrypted = null;
        if (typeof safeStorage.encryptStringAsync === 'function') {
          const enc = await safeStorage.encryptStringAsync(plain);
          if (Buffer.isBuffer(enc)) reEncrypted = enc.toString('base64');
          else if (typeof enc === 'string') reEncrypted = enc;
        } else if (typeof safeStorage.encryptString === 'function') {
          reEncrypted = safeStorage.encryptString(plain).toString('base64');
        }
        if (reEncrypted) {
          const secrets = { ...readSecureSecrets() };
          secrets[key] = reEncrypted;
          writeSecureSecrets(secrets);
          console.warn('[Secrets] 已按明文重新加密并写回:', key);
        }
      } catch (reEncryptError) {
        console.warn('[Secrets] 重加密写回失败（继续使用旧密文）:', key, reEncryptError?.message || reEncryptError);
      }
    }
    return plain;
  }
  try {
    const syncOut = safeStorage.decryptString(Buffer.from(encoded, 'base64'));
    const plain = normalizeDecryptedSecretValue(syncOut);
    if (plain === null) console.warn('[Secrets] 同步解密返回了非字符串:', key, typeof syncOut);
    return plain;
  } catch (error) {
    console.warn('[Secrets] 同步解密失败:', key, error?.message || error);
    return null;
  }
}

function setStoredSecret(key, value) {
  validateSecretKey(key);
  if (typeof value !== 'string' || value.length === 0) {
    const error = new Error('密钥值不能为空');
    error.code = 'INVALID_SECRET';
    throw error;
  }
  const secrets = { ...readSecureSecrets() };
  if (!isSecureStorageAvailable()) {
    // 系统钥匙串不可用时，至少把密钥持久化到用户数据目录，避免每次重启
    // 都要重填 API Key。这里是本地混淆而非系统加密，会记录告警。
    secrets[key] = 'plain:' + Buffer.from(value, 'utf8').toString('base64');
    writeSecureSecrets(secrets);
    console.warn('[Secrets] safeStorage unavailable; stored credential with local fallback');
    return;
  }
  secrets[key] = safeStorage.encryptString(value).toString('base64');
  writeSecureSecrets(secrets);
}

function deleteStoredSecret(key) {
  validateSecretKey(key);
  const secrets = { ...readSecureSecrets() };
  const existed = Object.prototype.hasOwnProperty.call(secrets, key);
  if (existed) {
    delete secrets[key];
    writeSecureSecrets(secrets);
  }
  return existed;
}

function redactLegacyConfigSecrets(configData) {
  const migrated = [];
  const sanitized = JSON.parse(JSON.stringify(configData || {}));
  const llm = sanitized.llm && typeof sanitized.llm === 'object' ? sanitized.llm : {};
  for (const [provider, providerConfig] of Object.entries(llm)) {
    if (!providerConfig || typeof providerConfig !== 'object' || Array.isArray(providerConfig)) continue;
    const value = typeof providerConfig.api_key === 'string' ? providerConfig.api_key : '';
    if (value && value !== '***') {
      migrated.push({ key: secretKeyFor('llm', provider), value });
    }
    delete providerConfig.api_key;
    if (providerConfig.headers && typeof providerConfig.headers === 'object') {
      for (const header of Object.keys(providerConfig.headers)) {
        if (/(authorization|api[-_]?key|access[-_]?token|secret)/i.test(header)) {
          delete providerConfig.headers[header];
        }
      }
    }
  }

  const embedding = sanitized.embedding && typeof sanitized.embedding === 'object'
    ? sanitized.embedding
    : {};
  for (const [provider, providerConfig] of Object.entries(embedding)) {
    if (!providerConfig || typeof providerConfig !== 'object' || Array.isArray(providerConfig)) continue;
    const value = typeof providerConfig.api_key === 'string' ? providerConfig.api_key : '';
    if (value && value !== '***') {
      migrated.push({ key: secretKeyFor('embedding', provider), value });
    }
    delete providerConfig.api_key;
  }
  return { sanitized, migrated };
}

// 旧版把音效 key 明文写在 %APPDATA%\soundbot\.sfx_config.json 里。
// 启动时搬进 DPAPI 存储，搬完把明文那一行删掉（文件留着，save_dir 还在用）。
function migrateLegacySfxSecret() {
  const file = path.join(app.getPath('appData'), 'soundbot', '.sfx_config.json');
  if (!fs.existsSync(file)) return { migrated: false };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (_error) {
    return { migrated: false };
  }
  const plain = String((parsed && parsed.api_key) || '').trim();
  if (!plain) return { migrated: false };
  try {
    const key = secretKeyFor('sfx', 'default');
    if (!hasEncryptedSecret(key)) setStoredSecret(key, plain);
    const next = { ...parsed };
    delete next.api_key;
    fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf-8');
    console.log('[Secrets] Migrated legacy sfx api_key into OS secure storage');
    return { migrated: true };
  } catch (error) {
    // 搬失败就原样留着，至少别把用户的 key 弄丢
    console.warn('[Secrets] sfx api_key migration deferred:', error && error.message);
    return { migrated: false, error: String(error && error.message) };
  }
}

function migrateLegacyPlaintextSecrets() {
  const configPath = path.join(getUserDataDir(), 'ai_config.json');
  if (!fs.existsSync(configPath)) return { success: true, migrated: 0 };
  if (!isSecureStorageAvailable()) {
    console.warn('[Secrets] Legacy plaintext migration pending: OS secure storage is unavailable');
    return { success: false, pending: true, migrated: 0 };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (error) {
    console.warn('[Secrets] Legacy plaintext migration skipped: config is unreadable');
    return { success: false, pending: true, migrated: 0 };
  }

  const { sanitized, migrated } = redactLegacyConfigSecrets(parsed);
  const hasApiKeyFields = JSON.stringify(parsed) !== JSON.stringify(sanitized);
  if (!hasApiKeyFields) return { success: true, migrated: 0 };

  const originalSecrets = { ...readSecureSecrets() };
  try {
    for (const { key, value } of migrated) {
      if (!hasEncryptedSecret(key)) {
        setStoredSecret(key, value);
      }
    }
    const temporaryPath = `${configPath}.tmp-${process.pid}`;
    fs.writeFileSync(temporaryPath, JSON.stringify(sanitized, null, 2), {
      encoding: 'utf-8',
      mode: 0o600
    });
    fs.renameSync(temporaryPath, configPath);
    console.log(`[Secrets] Migrated ${migrated.length} legacy credential(s) into OS secure storage`);
    return { success: true, migrated: migrated.length };
  } catch (error) {
    // Keep the legacy file untouched and restore the previous secure store so
    // a partial migration never loses or changes the user's credential.
    try {
      writeSecureSecrets(originalSecrets);
    } catch (_) {
    }
    console.warn('[Secrets] Legacy plaintext migration failed; original config was preserved');
    return { success: false, pending: true, migrated: 0 };
  }
}

function toBackendError(error, context = {}) {
  const rawDetails = error && Object.prototype.hasOwnProperty.call(error, 'details')
    ? error.details
    : (error && Object.prototype.hasOwnProperty.call(error, 'detail') ? error.detail : {});
  const details = rawDetails && typeof rawDetails === 'object'
    ? rawDetails
    : (rawDetails == null ? {} : { detail: rawDetails });
  return {
    [BACKEND_ERROR_SENTINEL]: true,
    error: {
      code: error?.code || context.code || 'BACKEND_REQUEST_FAILED',
      message: error?.message || context.message || '后端请求失败',
      retryable: Boolean(error?.retryable ?? context.retryable ?? false),
      details,
      // v0.1 renderer compatibility; new code should use `details`.
      detail: details,
      status: Number.isInteger(error?.status) ? error.status : null,
      action: context.action || null,
      url: context.url || null
    }
  };
}

// 自定义协议要自己给 Content-Type，否则 <audio> 拿不到正确的解码提示，
// 部分格式（flac/m4a）会直接报「不支持」。
// 按扩展名猜 Content-Type 会出事：库里就有 .mp3 后缀、内容其实是 24 位 WAV 的文件
// （节奏循环.mp3，5.4 MB，44.1k / 2ch / 24bit）。声明成 audio/mpeg 之后，
// 解码器按 MP3 去读 WAV 的字节 —— 出来的就是一片雪花噪声。
// 全库扫过一遍：扩展名和真实容器对不上的有 1,040 个（mp3 实为 wav 400、aac 实为 mp3 350 等）。
// 所以先看文件头，认得出就按真实容器给类型，认不出才退回扩展名。
const AUDIO_MAGIC = [
  { ext: '.wav', ok: (h) => h.slice(0, 4) === 'RIFF' && h.slice(8, 12) === 'WAVE' },
  { ext: '.aiff', ok: (h) => h.slice(0, 4) === 'FORM' && (h.slice(8, 12) === 'AIFF' || h.slice(8, 12) === 'AIFC') },
  { ext: '.flac', ok: (h) => h.slice(0, 4) === 'fLaC' },
  { ext: '.ogg', ok: (h) => h.slice(0, 4) === 'OggS' },
  { ext: '.mp3', ok: (h) => h.slice(0, 3) === 'ID3' },
  { ext: '.m4a', ok: (h) => h.slice(4, 8) === 'ftyp' },
  { ext: '.caf', ok: (h) => h.slice(0, 4) === 'caff' },
  { ext: '.ape', ok: (h) => h.slice(0, 3) === 'MAC' },
  // ASF 容器头，WMA 就是它：30 26 B2 75
  { ext: '.wma', ok: (h) => h.charCodeAt(0) === 0x30 && h.charCodeAt(1) === 0x26 && h.charCodeAt(2) === 0xb2 && h.charCodeAt(3) === 0x75 },
  // MP3 帧同步字
  { ext: '.mp3', ok: (h) => h.charCodeAt(0) === 0xff && (h.charCodeAt(1) & 0xe0) === 0xe0 },
];

function sniffAudioContainer(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(16);
    const read = fs.readSync(fd, buffer, 0, 16, 0);
    if (read < 12) return null;
    const head = buffer.slice(0, read).toString('latin1');
    for (const item of AUDIO_MAGIC) {
      if (item.ok(head)) return item.ext;
    }
    return null;
  } catch (_error) {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_error) { /* 关不掉就算了 */ }
    }
  }
}

function guessAudioContentType(filePath) {
  const typeByExt = {
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
    '.aiff': 'audio/aiff',
    '.aif': 'audio/aiff',
    '.wma': 'audio/x-ms-wma',
    '.ape': 'audio/x-ape',
    '.caf': 'audio/x-caf',
  };
  const declared = path.extname(String(filePath || '')).toLowerCase();
  const sniffed = sniffAudioContainer(filePath);
  const real = sniffed || declared;
  if (sniffed && sniffed !== declared) {
    console.warn('[AudioProtocol] 扩展名与真实格式不一致，按真实格式处理: ' + path.basename(filePath) + ' (' + declared + ' -> ' + sniffed + ')');
  }
  return typeByExt[real] || 'application/octet-stream';
}

function registerAudioProtocol() {
  if (audioProtocolRegistered) return;

  // 解析 URL 到磁盘路径（新旧两套 API 共用这段逻辑）
  const resolveAudioPath = (requestUrl) => {
    const parsed = new URL(requestUrl);
    const encodedPath = parsed.pathname.startsWith('/')
      ? parsed.pathname.slice(1)
      : parsed.pathname;
    const filePath = decodeURIComponent(encodedPath);
    if (!filePath || !path.isAbsolute(filePath)) return null;
    if (!fs.existsSync(filePath)) return null;
    try {
      if (!fs.statSync(filePath).isFile()) return null;
    } catch (_error) {
      return null;
    }
    return filePath;
  };

  // Electron 25 起 protocol.handle 是推荐写法，registerFileProtocol 已废弃；
  // 34 之后旧 API 被移除，所以升级到新版本前先把这里换掉。
  // 保留旧分支是为了让旧版本还能跑（万一要回退）。
  if (typeof protocol.handle === 'function') {
    protocol.handle(AUDIO_PROTOCOL, async (request) => {
      const filePath = resolveAudioPath(request.url);
      if (!filePath) {
        return new Response('not found', { status: 404 });
      }
      // 这里必须自己读成 Buffer 并显式给 Content-Length。
      // 换成 net.fetch(file://) 或者不带长度的流，Chromium 拿不到总字节数，
      // 音频元素算出的 duration 就是 Infinity —— 播放条显示 Infinity:NaN:NaN，
      // 点波形跳转时 currentTime 被设成 NaN，直接抛
      // "Failed to set the 'currentTime' ... non-finite" 红条。
      // 11-04 实测（同一个 mp3，三种写法）：
      //   net.fetch            → duration = Infinity
      //   读 Buffer + 带长度    → duration = 190.0112  ✅
      //   registerFileProtocol → duration = 190.0112  ✅（Electron 45 已移除，不用）
      // 必须支持 Range（206）。只回 200 全量的时候，Chromium 能读元数据、能从头播，
      // 但一旦 seek（点波形定位、拖进度条、切到靠后的位置）它就卡住不再前进 ——
      // 表现出来就是「点了位置又从头发」或「声音跟着卡死」。
      try {
        const total = (await fs.promises.stat(filePath)).size;
        const contentType = guessAudioContentType(filePath);
        const rangeHeader = request.headers.get('Range') || request.headers.get('range') || '';
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (match && (match[1] || match[2])) {
          let start = match[1] ? parseInt(match[1], 10) : 0;
          let end = match[2] ? parseInt(match[2], 10) : total - 1;
          if (!match[1]) {
            // "bytes=-N"：最后 N 字节
            const suffix = parseInt(match[2], 10);
            start = Math.max(0, total - suffix);
            end = total - 1;
          }
          if (start >= total) {
            return new Response('range not satisfiable', {
              status: 416,
              headers: { 'Content-Range': `bytes */${total}` },
            });
          }
          end = Math.min(end, total - 1);
          const length = end - start + 1;
          const handle = await fs.promises.open(filePath, 'r');
          try {
            const buffer = Buffer.alloc(length);
            await handle.read(buffer, 0, length, start);
            return new Response(buffer, {
              status: 206,
              headers: {
                'Content-Type': contentType,
                'Content-Length': String(length),
                'Content-Range': `bytes ${start}-${end}/${total}`,
                'Accept-Ranges': 'bytes',
              },
            });
          } finally {
            await handle.close();
          }
        }
        const data = await fs.promises.readFile(filePath);
        return new Response(data, {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(data.byteLength),
            'Accept-Ranges': 'bytes',
          },
        });
      } catch (error) {
        console.error('[AudioProtocol] read failed:', error);
        return new Response('read error', { status: 500 });
      }
    });
  } else {
    protocol.registerFileProtocol(AUDIO_PROTOCOL, (request, callback) => {
      try {
        const filePath = resolveAudioPath(request.url);
        if (!filePath) { callback({ error: -6 }); return; }
        callback({ path: filePath });
      } catch (error) {
        console.error('[AudioProtocol] Failed to resolve audio URL:', error);
        callback({ error: -2 });
      }
    });
  }

  audioProtocolRegistered = true;
}

/**
 * 获取后端可执行文件路径
 * onedir 模式：resources/backend/soundbot-backend/soundbot-backend
 */
function getBackendExecutable() {
  // 开发模式：强制走 .venv 的 python 跑源码，避免用到旧的打包后端
  if (process.env.SOUNDBOT_BACKEND_DEV === '1') {
    console.log('[Backend] DEV mode: skipping packaged backend, using source python');
    return null;
  }
  const exeName = process.platform === 'win32'
    ? 'soundbot-backend.exe'
    : 'soundbot-backend';

  // 可能的路径（按优先级）
  const possiblePaths = [
    // 1. 生产环境 - extraResources 路径
    path.join(process.resourcesPath, 'backend', 'soundbot-backend', exeName),

    // 2. 开发环境
    path.join(__dirname, 'dist', 'backend', 'soundbot-backend', exeName),
    path.join(__dirname, 'backend', 'dist', 'backend', 'soundbot-backend', exeName),

    // 3. 应用目录（便携模式）
    path.join(getAppRootDir(), 'backend', 'soundbot-backend', exeName),
    path.join(getAppRootDir(), 'resources', 'backend', 'soundbot-backend', exeName),
  ];

  console.log('[Backend] Searching for backend executable...');
  for (const p of possiblePaths) {
    console.log(`[Backend] Checking: ${p}`);
    if (fs.existsSync(p)) {
      console.log(`[Backend] ✓ Found backend executable: ${p}`);
      return p;
    }
  }

  console.error('[Backend] ✗ Backend executable not found. Tried paths:');
  possiblePaths.forEach(p => console.error(`  - ${p}`));
  return null;
}

/**
 * 获取后端启动命令：优先已打包的 PyInstaller 后端；
 * 源码开发模式下回退到 .venv 中的 python 直接运行 backend/main.py。
 * 返回 { exe, args, backendDir, isSourceMode } 或 null。
 */
function getBackendSpawnInfo() {
  const exe = getBackendExecutable();
  if (exe) {
    return { exe, args: [], backendDir: path.dirname(exe), isSourceMode: false };
  }

  // 源码开发模式：查找 venv 中的 python
  const backendDir = path.join(__dirname, 'backend');
  const pythonCandidates = [
    path.join(backendDir, '.venv', 'Scripts', 'python.exe'),
    path.join(__dirname, '.venv', 'Scripts', 'python.exe'),
  ];
  for (const py of pythonCandidates) {
    if (fs.existsSync(py)) {
      console.log(`[Backend] Source mode: using python ${py}`);
      return {
        exe: py,
        args: [path.join(backendDir, 'main.py')],
        backendDir,
        isSourceMode: true,
      };
    }
  }
  return null;
}

/**
 * 验证后端目录完整性
 */
function verifyBackendIntegrity(backendDir) {
  console.log(`[Backend] Verifying backend integrity: ${backendDir}`);

  const exeName = process.platform === 'win32'
    ? 'soundbot-backend.exe'
    : 'soundbot-backend';

  const requiredItems = [
    'soundbot-backend',
    'soundbot-backend.exe',
    '_internal',  // PyInstaller 新版本使用 _internal
    'lib',        // 旧版本使用 lib
    'base_library.zip'
  ];

  const foundItems = [];
  for (const item of requiredItems) {
    const itemPath = path.join(backendDir, item);
    if (fs.existsSync(itemPath)) {
      foundItems.push(item);
      const stats = fs.statSync(itemPath);
      console.log(`[Backend] ✓ ${item} (${stats.isDirectory() ? 'dir' : 'file'})`);
    }
  }

  const executablePath = path.join(backendDir, exeName);
  const executableFound = fs.existsSync(executablePath) && fs.statSync(executablePath).isFile();
  const runtimeFound = foundItems.some((item) => ['_internal', 'lib', 'base_library.zip'].includes(item));

  if (!executableFound || !runtimeFound) {
    console.error('[Backend] ✗ Backend executable or runtime files are missing');
    return false;
  }

  const executableSize = fs.statSync(executablePath).size;
  if (executableSize < 100 * 1024) {
    console.error('[Backend] ✗ Backend executable is unexpectedly small');
    return false;
  }

  return true;
}

/**
 * 自动检索模型目录
 * 优先级：环境变量 > 应用目录 > 用户数据目录 > 开发目录
 */
function findModelsDir() {
  // An explicit override is authoritative, including when it intentionally
  // points at a missing directory for diagnostics. Falling through to the
  // bundled model would make configuration mistakes and missing-model tests
  // look healthy.
  const envPath = process.env.SOUNDBOT_MODELS_PATH;
  if (envPath) {
    const explicitPath = path.resolve(envPath);
    console.log(`[Models] Using explicit model directory: ${explicitPath}`);
    return explicitPath;
  }

  const possiblePaths = [];

  // 2. 应用资源目录
  possiblePaths.push(path.join(process.resourcesPath, 'models'));
  possiblePaths.push(path.join(getAppRootDir(), 'models'));

  // 3. 用户数据目录
  possiblePaths.push(path.join(getUserDataDir(), 'models'));

  // 4. 开发环境
  possiblePaths.push(path.join(__dirname, 'models'));
  possiblePaths.push(path.join(__dirname, '..', 'models'));

  console.log('[Models] Searching for models directory...');

  // 查找第一个包含 clap 子目录的路径
  for (const modelsPath of possiblePaths) {
    const clapDir = path.join(modelsPath, 'clap');
    console.log(`[Models] Checking: ${modelsPath}`);
    if (fs.existsSync(clapDir) && fs.statSync(clapDir).isDirectory()) {
      console.log(`[Models] ✓ Found models directory: ${modelsPath}`);
      return modelsPath;
    }
  }

  // 没找到，返回第一个路径（用于错误提示）
  const defaultPath = possiblePaths[0] || path.join(getUserDataDir(), 'models');
  console.log(`[Models] ✗ Models not found, using default: ${defaultPath}`);
  return defaultPath;
}

/**
 * 检查模型是否存在
 */
function checkModels() {
  const modelsDir = findModelsDir();
  const clapDir = path.join(modelsDir, 'clap');

  return {
    exists: fs.existsSync(clapDir) && fs.statSync(clapDir).isDirectory(),
    path: modelsDir
  };
}

// ==================== 后端管理 ====================

/**
 * 查找可用端口（从 startPort 开始递增）
 */
function findFreePort(startPort) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(findFreePort(startPort + 1)));
    server.once('listening', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.listen(startPort, '127.0.0.1');
  });
}

function updateBackendEndpoint(port) {
  const parsed = Number(port);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid backend port: ${port}`);
  }
  backendPort = parsed;
  backendOrigin = `http://127.0.0.1:${backendPort}`;
  backendWsOrigin = `ws://127.0.0.1:${backendPort}`;
  apiBaseUrl = `${backendOrigin}/api/v1`;
}

/**
 * 启动后端服务
 */
// 找出占用某个端口的进程是不是我们自己的后端。
// 审计 F04：上一个后端没退出时，findFreePort 会换一个新端口再起一个 ——
// 两个后端指向同一个 SQLite，互相抢写锁（database is locked）。
function findPortOwnerPid(port) {
  try {
    const { execSync } = require('child_process');
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command "' +
      '(Get-NetTCPConnection -LocalPort ' + Number(port) + ' -State Listen -ErrorAction SilentlyContinue | ' +
      'Select-Object -First 1 -ExpandProperty OwningProcess)"',
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 }
    ).toString().trim();
    const pid = Number(out);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch (_e) {
    return null;
  }
}

function processImagePath(pid) {
  try {
    const { execSync } = require('child_process');
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command "' +
      '(Get-Process -Id ' + Number(pid) + ' -ErrorAction SilentlyContinue).Path"',
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 }
    ).toString().trim();
    return out || '';
  } catch (_e) {
    return '';
  }
}

// 端口被自己的旧后端占着就杀掉它（同一个 SQLite 只能有一个写入者）。
function reclaimBackendPort(port) {
  const pid = findPortOwnerPid(port);
  if (!pid || pid === process.pid) return false;
  const image = processImagePath(pid).toLowerCase();
  if (!image.includes('soundbot-backend')) {
    console.log('[Backend] 端口 ' + port + ' 被其它程序占用（' + (image || '未知路径') + '），改用新端口');
    return false;
  }
  try {
    const { execSync } = require('child_process');
    console.log('[Backend] 发现残留后端 pid=' + pid + '（占用 ' + port + '），先结束它');
    execSync('taskkill /F /T /PID ' + Number(pid), { windowsHide: true, stdio: 'ignore', timeout: 8000 });
    // 等端口真的释放（Windows 上 TIME_WAIT 之前监听会立刻消失，最多等 3 秒）
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (!findPortOwnerPid(port)) return true;
      try { execSync('powershell -NoProfile -Command "Start-Sleep -Milliseconds 200"', { windowsHide: true, stdio: 'ignore' }); } catch (_e) {}
    }
    return !findPortOwnerPid(port);
  } catch (error) {
    console.warn('[Backend] 结束残留后端失败:', error?.message || error);
    return false;
  }
}

async function startBackend() {
  migrateLegacyPlaintextSecrets();
  migrateLegacySfxSecret();
  if (backendProcess) {
    console.log('[Backend] Backend service already running');
    return { success: true };
  }

  backendStopping = false;

  // 先尝试收回自己的端口；收不回来（被别人占着）才换端口
  reclaimBackendPort(backendPort);

  // 找可用端口，避免 "Address already in use" 错误
  const freePort = await findFreePort(backendPort);
  if (freePort !== backendPort) {
    console.log(`[Backend] Port ${backendPort} busy, switching to ${freePort}`);
    updateBackendEndpoint(freePort);
  }

  // 检查模型
  const modelStatus = checkModels();
  if (!modelStatus.exists) {
    console.warn('[Backend] Model files not found:', modelStatus.path);
    console.warn('[Backend] Starting without CLAP; management and keyword search remain available.');
  }

  // 获取后端启动命令（打包 exe 或源码模式 python）
  const spawnInfo = getBackendSpawnInfo();
  if (!spawnInfo) {
    return { success: false, error: '未找到后端可执行文件' };
  }
  const backendExe = spawnInfo.exe;
  const backendArgs = spawnInfo.args || [];
  const backendDir = spawnInfo.backendDir;

  // 打包模式才校验 PyInstaller 目录完整性；源码模式跳过
  if (!spawnInfo.isSourceMode && !verifyBackendIntegrity(backendDir)) {
    return { success: false, error: '后端文件不完整' };
  }

  // 一次性接口令牌：主进程生成，只经环境变量交给后端，渲染层从 preload 取。
  // 后端对着 /api/v1/* 校验，没有令牌一律 401 —— 本机任意进程或网页都拿不到数据。
  if (!backendApiToken) {
    backendApiToken = crypto.randomBytes(24).toString('hex');
  }

  // 设置环境变量
  const env = {
    ...process.env,
    SOUNDBOT_PORT: String(backendPort),
    // 父进程心跳：主进程被杀后，后端自己退出，不留孤儿继续抢写锁（审计 F04）
    ECHOMIND_PARENT_PID: String(process.pid),
    ECHOMIND_API_TOKEN: backendApiToken,
    SOUNDBOT_MODELS_PATH: modelStatus.path,
    // 允许显式覆盖（README 里就是这么写的：测试/便携诊断用）。
    // 不设置时行为不变，仍然固定 %APPDATA%\EchoMind。
    SOUNDBOT_USER_DATA_DIR: process.env.SOUNDBOT_USER_DATA_DIR || getUserDataDir(),
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    // 限制 BLAS/OpenMP 线程数：20 核机器上 torch 默认会起满线程，
    // 与 Python 检索线程抢 CPU（实测单进程内并发检索被拖慢上百倍）。
    OMP_NUM_THREADS: '4',
    MKL_NUM_THREADS: '4',
    OPENBLAS_NUM_THREADS: '4',
    NUMEXPR_NUM_THREADS: '4'
  };

  console.log(`[Backend] Starting backend: ${backendExe}`);
  console.log(`[Backend] Working directory: ${backendDir}`);
  console.log(`[Backend] Model path: ${env.SOUNDBOT_MODELS_PATH}`);

  try {
    // 启动后端进程
    backendProcess = spawn(backendExe, backendArgs, {
      env,
      cwd: backendDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: false,
      // Keep the console-mode PyInstaller executable (stdout carries the
      // authoritative BOUND_PORT handshake) without flashing a separate
      // console window in the installed Windows application.
      windowsHide: true
    });

    // The Python process performs a final bind check and announces the actual
    // port before starting Uvicorn. Treat that handshake as authoritative so
    // a process racing for the Electron-probed port cannot split the app.
    let resolvePortHandshake;
    let portHandshakeSettled = false;
    let stdoutHandshakeBuffer = '';
    const portHandshake = new Promise((resolve) => {
      resolvePortHandshake = (value) => {
        if (portHandshakeSettled) return;
        portHandshakeSettled = true;
        resolve(value);
      };
    });

    // 日志处理
    backendProcess.stdout.on('data', (data) => {
      const rawText = data.toString();
      const text = rawText.trim();
      if (text) console.log(`[Backend] ${text}`);
      stdoutHandshakeBuffer = `${stdoutHandshakeBuffer}${rawText}`;
      const match = stdoutHandshakeBuffer.match(/BOUND_PORT=(\d{1,5})/);
      if (match) {
        try {
          updateBackendEndpoint(Number(match[1]));
          console.log(`[Backend] Confirmed bound port ${backendPort}`);
          resolvePortHandshake(backendPort);
        } catch (error) {
          console.error('[Backend] Invalid port handshake:', error);
          resolvePortHandshake(null);
        }
      }
      stdoutHandshakeBuffer = stdoutHandshakeBuffer.slice(-4096);
    });

    backendProcess.stderr.on('data', (data) => {
      const text = data.toString().trim();
      if (!text) return;
      // 留最近 60 行：后端如果是原生崩溃（0xC0000005 这种），Python 层没有异常，
      // 只有 stderr 尾巴能说明它死在哪个模块（审计：三份崩溃报告都只有退出码，判断不了原因）。
      try { rememberBackendOutput(text); } catch (_e) {}
      // Python 的进度条、jieba 加载提示都走 stderr；一律记成 ERROR 会让
      // soundbot-main.log 全是假错误。只有真像异常的才升到 ERROR。
      if (/(Traceback|\bERROR\b|Exception|Error:|CRITICAL)/.test(text)) {
        console.error(`[Backend] ${text}`);
      } else {
        try { rememberBackendOutput(text); } catch (_e) {}
        console.log(`[Backend:stderr] ${text}`);
      }
    });

    backendProcess.on('error', (error) => {
      console.error('[Backend] Process error:', error);
      backendProcess = null;
      backendStartupPromise = null;
      backendSecretsHydrated = false;
      resolvePortHandshake(null);
    });

    backendProcess.on('exit', (code, signal) => {
    // 我们自己 stopBackend()/退出应用时 kill 掉的，Windows 上退出码就是 1 ——
    // 以前全部记成「后端崩溃」，Gitee 上那两条 code=1 就是正常关机（审计跟进）。
    if (backendStopping) {
      console.log('[Backend] Process exited (stopped by app), code: ' + code);
      backendProcess = null;
      backendStartupPromise = null;
      backendSecretsHydrated = false;
      resolvePortHandshake(null);
      return;
    }
    if (code !== 0 && code !== null) {
      // 后端自己挂掉（不是我们 stopBackend 杀的）算一条崩溃，带退出码 + 最后输出
      const tail = backendOutputTail.slice(-25).join('\n');
      try {
        crashStore.record(app.getPath('userData'), {
          kind: 'backend-exit',
          message: '后端退出 code=' + code + ' signal=' + (signal || ''),
          stack: '退出码: ' + code + '\n后端最后输出:\n' + (tail || '(无输出)'),
          stamp: currentBuildStamp(),
          context: { action: lastBackendAction || 'unknown' },
        });
        console.warn('[Crash] 已记录后端退出（code=' + code + '）');
      } catch (_e) {}
    }
      console.log(`[Backend] Process exited, code: ${code}, signal: ${signal}`);
      backendProcess = null;
      backendStartupPromise = null;
      backendSecretsHydrated = false;
      resolvePortHandshake(null);
    });

    let handshakeTimer;
    const announcedPort = await Promise.race([
      portHandshake,
      new Promise((resolve) => {
        // 冷启动（关掉所有进程后再开）实测会超过 10 秒：数据库 5 万行 + FTS + 标签表初始化
    // 都要时间，10 秒会把正常启动误判成失败。给到 45 秒，只是兜底上限。
    handshakeTimer = setTimeout(() => resolve(null), 240000);
      })
    ]);
    clearTimeout(handshakeTimer);
    if (!announcedPort) {
      console.error('[Backend] ✗ Port handshake timeout');
      if (backendProcess && backendProcess.exitCode === null) backendProcess.kill();
      return { success: false, error: '后端端口握手失败' };
    }

    const health = await waitForBackendHealth(300000, (elapsed) => {
      updateSplashStatus('正在启动后端服务...', `数据库加载中 ${elapsed}s`);
    });
    if (health.success) {
      console.log('[Backend] ✓ Backend service started successfully');
      // 审计 L03：后端起来了才开始监视库目录（拿库根需要后端在跑）
      startLibraryWatchers().catch(() => {});
    } else {
      console.error(`[Backend] ✗ ${health.error}`);
    }
    return health;

  } catch (error) {
    console.error('[Backend] Startup failed:', error);
    return { success: false, error: error.message };
  }
}

// 健康探测同时也是「冷启动进度条」。
// 2026-11-04 实测：库里有 195,174 行文件、6.2 GB 的 SQLite + 3.2 GB 向量库，
// 全部读进内存要 2 分半，而这里的预算只有 120 秒 —— 结果后端一切正常，
// 主进程却已经判了「启动超时」，界面死在启动窗上，提示「请重新安装」。
// 现在：预算放到 5 分钟，同时在启动窗上滚已等秒数，超时文案也不再吓人。
let backendVersionMismatch = null;
async function waitForBackendHealth(timeoutMs = 300000, onProgress = null) {
  const startedAt = Date.now();
  const appVersion = app.getVersion();
  let lastNotifiedSecond = 0;

  while (Date.now() - startedAt < timeoutMs) {
    if (!backendProcess || backendProcess.exitCode !== null) {
      const code = backendProcess ? backendProcess.exitCode : 'unknown';
      return { success: false, error: `后端进程意外退出 (code: ${code})` };
    }
    const controller = new AbortController();
    const requestTimer = setTimeout(() => controller.abort(), 2000);
    try {
      // /api/v1/health 也在令牌闸门后面（H1 把 /api/v1/* 全收了）。
      // 不带这个头，新后端一律 401，健康检查永远不通过 —— 老的后端 exe 没有这道闸门，
      // 所以「重打后端」之后才会暴露：这正是 11-04 这台机器上打不开的原因之一。
      const res = await fetch(`${apiBaseUrl}/health`, {
        signal: controller.signal,
        headers: backendApiToken ? { 'X-EchoMind-Token': backendApiToken } : {}
      });
      if (res.ok) {
        const payload = await res.json().catch(() => null);
        if (payload?.status === 'degraded' && payload?.audio_decoder_available === false) {
          return {
            success: false,
            error: '安装包内置音频解码器不可用',
            code: 'AUDIO_RUNTIME_UNAVAILABLE'
          };
        }
        if (payload?.status === 'healthy' && payload?.audio_decoder_available === true) {
          // 原来这里要求后端版本必须严格等于应用版本，否则一直轮询到超时。
          // 后果是「后端 exe 没跟着重新打包」等于整台机器打不开（11-04 就撞上了：
          // 应用升到 beta.20，后端 exe 还是 beta.19）。版本对不上只是打包没同步，
          // 功能本身是好的，降级成告警，别再拿它当启动失败的理由。
          const backendVersion = String(payload?.version || '');
          if (backendVersion && backendVersion !== appVersion) {
            // 只报一次：这个函数会被状态查询反复调用，每次都打会把日志刷满
            if (!backendVersionMismatch) {
              console.warn(`[Backend] ⚠ 后端版本 ${backendVersion} 与应用版本 ${appVersion} 不一致，继续启动`);
              updateSplashStatus('服务已就绪', `后端 ${backendVersion} · 应用 ${appVersion}`);
            }
            backendVersionMismatch = { backend: backendVersion, app: appVersion };
          }
          return { success: true, versionMismatch: backendVersionMismatch };
        }
      }
    } catch (error) {
    } finally {
      clearTimeout(requestTimer);
    }

    // 每 5 秒往启动窗报一次已经等了多久，用户能看出程序在动，不是死了
    const elapsed = Math.floor((Date.now() - startedAt) / 1000);
    if (typeof onProgress === 'function' && elapsed - lastNotifiedSecond >= 5) {
      lastNotifiedSecond = elapsed;
      try { onProgress(elapsed); } catch (_error) { /* 进度只是提示，别影响探测 */ }
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  return {
    success: false,
    error: `启动超时（已等 ${Math.round((Date.now() - startedAt) / 1000)} 秒）`
  };
}

async function ensureBackendStarted() {
  if (backendProcess) {
    const result = await waitForBackendHealth();
    if (result.success) await hydrateBackendAISecrets();
    return result;
  }

  if (backendStartupPromise) {
    return await backendStartupPromise;
  }

  backendStartupPromise = startBackend()
    .then(async (result) => {
      if (result.success) await hydrateBackendAISecrets();
      return result;
    })
    .finally(() => {
      if (!backendProcess) {
        backendStartupPromise = null;
      }
    });

  return await backendStartupPromise;
}

function getBuildStamp() {
  // package.json 的 version 一直停在 beta.19（按你的要求没动版本号），
  // 所以界面上看不出装的是哪一次打包。buildStamp 每次打包时改，
  // 用来分辨「到底装没装上新包」。
  try {
    const pkg = require('./package.json');
    return String(pkg.build?.buildStamp || pkg.buildStamp || pkg.build?.extraMetadata?.buildStamp || '');
  } catch (_error) {
    return '';
  }
}

// 渲染层每次切换工程都会告诉主进程一声；全局搜索小窗靠它拿当前工程。
// 空串 = 还没确定，这时请求里干脆不带 project_id，让后端用它自己的当前工程。
let activeProjectId = '';

function getRuntimeConfig() {
  return {
    port: backendPort,
    buildStamp: getBuildStamp(),
    projectId: activeProjectId,
    apiBase: backendOrigin,
    apiV1Base: apiBaseUrl,
    wsBase: backendWsOrigin,
    // 渲染层用它给每个 /api/v1/* 请求加 X-EchoMind-Token 头。
    // 走 preload 的 contextBridge，页面脚本能拿到，外部 iframe 拿不到。
    apiToken: backendApiToken
  };
}

async function parseBackendError(response) {
  const contentType = response.headers.get('content-type') || '';

  try {
    if (contentType.includes('application/json')) {
      const data = await response.json();
      const detailError = data?.detail && typeof data.detail === 'object' ? data.detail : null;
      const structuredError = data?.error && typeof data.error === 'object'
        ? data.error
        : (detailError || data);
      const message = typeof data.detail === 'string'
        ? data.detail
        : (typeof data.error === 'string'
          ? data.error
          : (structuredError?.message || `HTTP ${response.status}`));
      return {
        code: structuredError?.code || data.code || `HTTP_${response.status}`,
        message,
        retryable: Boolean(
          structuredError?.retryable
          ?? [408, 425, 429, 502, 503, 504].includes(response.status)
        ),
        details: structuredError?.details && typeof structuredError.details === 'object'
          ? structuredError.details
          : {},
        status: response.status
      };
    }

    const text = await response.text();
    return {
      code: `HTTP_${response.status}`,
      message: text || `HTTP ${response.status}`,
      retryable: [408, 425, 429, 502, 503, 504].includes(response.status),
      details: text ? { response: text } : {},
      status: response.status
    };
  } catch (error) {
    return {
      code: `HTTP_${response.status}`,
      message: `HTTP ${response.status}`,
      retryable: [408, 425, 429, 502, 503, 504].includes(response.status),
      details: {},
      status: response.status
    };
  }
}

async function throwBackendResponseError(response) {
  const parsed = await parseBackendError(response);
  const error = new Error(parsed.message);
  error.code = parsed.code;
  error.retryable = parsed.retryable;
  error.details = parsed.details;
  error.detail = parsed.details;
  error.status = parsed.status;
  throw error;
}

async function requestBackendJson(url, options = {}) {
  // 后端在跑全量索引时可能长时间不响应；没有超时会让界面永远停在"保存中…"
  const timeoutMs = Number(options.timeoutMs || 60000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // 走 IPC 代理的每一个后端请求都得带令牌。
  // 老的后端 exe 没有这道闸门，所以一直没人发现这里漏了；换成 beta.20 之后
  // 界面上一片 401（列表、波形、标签全拿不到），才暴露出来。
  const authHeaders = backendApiToken ? { 'X-EchoMind-Token': backendApiToken } : {};
  const mergedHeaders = { ...authHeaders, ...(options.headers || {}) };
  let response;
  try {
    response = await fetch(url, { ...options, headers: mergedHeaders, signal: options.signal || controller.signal });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      const timeoutError = new Error('后端无响应（可能正在索引），请稍后重试');
      timeoutError.code = 'BACKEND_TIMEOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    await throwBackendResponseError(response);
  }

  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return await response.json();
  }

  return { success: true, data: await response.text() };
}

function cloneConfig(value) {
  return JSON.parse(JSON.stringify(value || {}));
}

function stripRendererSecretFields(providerConfig) {
  const sanitized = cloneConfig(providerConfig);
  delete sanitized.api_key;
  delete sanitized.has_api_key;
  delete sanitized.secret_action;
  return sanitized;
}

function normalizeSecretUpdate(value) {
  const action = value?.action || 'keep';
  if (!['keep', 'set', 'clear'].includes(action)) {
    const error = new Error('无效的密钥更新操作');
    error.code = 'INVALID_SECRET_ACTION';
    throw error;
  }
  if (action === 'set') {
    if (typeof value?.value !== 'string' || value.value.trim().length === 0) {
      const error = new Error('新密钥不能为空');
      error.code = 'INVALID_SECRET';
      throw error;
    }
    return { action, value: value.value.trim() };
  }
  return { action, value: null };
}

async function resolveSecretForRequest(scope, provider, update) {
  const key = secretKeyFor(scope, provider);
  const normalized = normalizeSecretUpdate(update);
  if (normalized.action === 'set') {
    return { key, ...normalized, resolved: normalized.value };
  }
  if (normalized.action === 'clear') {
    return { key, ...normalized, resolved: '' };
  }
  // 若存储里有密钥但当前解不开（例如钥匙串短暂不可用），decryptStoredSecret
  // 会返回 null；这里不再直接抛错，否则一次保存失败会连带把后续设置卡死。
  // keep 意图：仅当本地安全存储确有密钥时才回填；否则省略 api_key 字段，
  // 让后端保留其内存配置（例如 .env.ark 注入的密钥），避免空串误清密钥。
  const stored = await decryptStoredSecretAsync(key);
  if (typeof stored !== 'string' || !stored) {
    // 审计 V01：解密失败/返回非字符串时必须留下告警，不能把 undefined 当成功悄悄发给后端
    if (hasEncryptedSecret(key)) {
      console.warn('[Secrets] 解密失败，后端本次没有拿到 api_key:', key);
    }
    return { key, ...normalized, resolved: undefined };
  }
  return { key, ...normalized, resolved: stored };
}

async function prepareAIConfigRequest(payload = {}) {
  const llmProvider = String(payload.llm_provider || '');
  const embeddingProvider = String(payload.embedding_provider || '');
  // Deriving the key also validates provider identifiers before any store or
  // backend operation occurs.
  const llmSecret = await resolveSecretForRequest('llm', llmProvider, payload.llm_secret);
  const embeddingSecret = await resolveSecretForRequest(
    'embedding', embeddingProvider, payload.embedding_secret
  );
  const llmConfig = stripRendererSecretFields(payload.llm_config);
  const embeddingConfig = stripRendererSecretFields(payload.embedding_config);
  llmConfig.api_key = llmSecret.resolved;
  embeddingConfig.api_key = embeddingSecret.resolved;
  return {
    body: {
      llm_provider: llmProvider,
      llm_config: llmConfig,
      embedding_provider: embeddingProvider,
      embedding_config: embeddingConfig
    },
    updates: [llmSecret, embeddingSecret]
  };
}

function overlaySecureSecretStatus(responseData) {
  const result = cloneConfig(responseData);
  const groups = [
    ['llm', result?.llm?.config],
    ['embedding', result?.embedding?.config]
  ];
  for (const [scope, configs] of groups) {
    if (!configs || typeof configs !== 'object') continue;
    for (const [provider, providerConfig] of Object.entries(configs)) {
      if (!providerConfig || typeof providerConfig !== 'object' || Array.isArray(providerConfig)) continue;
      delete providerConfig.api_key;
      try {
        providerConfig.has_api_key = hasEncryptedSecret(secretKeyFor(scope, provider));
      } catch (_) {
        providerConfig.has_api_key = false;
      }
    }
  }
  result.secure_storage = getSafeStorageStatus();
  return result;
}

function snapshotSecretStore() {
  return { ...readSecureSecrets() };
}

function restoreSecretStore(snapshot) {
  writeSecureSecrets({ ...(snapshot || {}) });
}

function applyPersistentSecretUpdates(updates) {
  for (const update of updates) {
    if (update.action === 'set') {
      setStoredSecret(update.key, update.value);
    } else if (update.action === 'clear') {
      deleteStoredSecret(update.key);
    }
  }
}

// 审计 V01 补充：重启后做一次轻量 LLM 凭据自检（只请求 /models，不消耗 token），
// 失败写进日志，免得用户再遇到「保存成功、重启 401」却查无实据。
async function verifyLlmCredentialAfterHydrate(preparedBody) {
  try {
    const llmConfig = (preparedBody && preparedBody.llm_config) || {};
    const baseUrl = String(llmConfig.base_url || '').replace(/\/+$/, '');
    if (!baseUrl) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const headers = { Accept: 'application/json' };
      if (typeof llmConfig.api_key === 'string' && llmConfig.api_key) {
        headers.Authorization = 'Bearer ' + llmConfig.api_key;
      }
      const response = await fetch(baseUrl + '/models', { headers, signal: controller.signal });
      if (response.status === 401 || response.status === 403) {
        console.warn('[Secrets] LLM 凭据自检失败: authentication_failed (HTTP ' + response.status + ')，后端可能没有拿到有效的 api_key');
      } else if (!response.ok) {
        console.warn('[Secrets] LLM 凭据自检失败: HTTP ' + response.status);
      } else {
        console.log('[Secrets] LLM 凭据自检通过');
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    console.warn('[Secrets] LLM 凭据自检失败:', error?.name === 'AbortError' ? 'timeout' : (error?.message || error));
  }
}

async function hydrateBackendAISecrets() {
  if (backendSecretsHydrated) return;
  // 安全存储不可用时，只要本地还有密钥（plain: 回退格式）就继续回填，
  // 否则用户每次重启都要重新填一次 API Key。
  if (!isSecureStorageAvailable() && Object.keys(readSecureSecrets()).length === 0) {
    console.warn('[Secrets] Backend credential hydration skipped: no stored credentials');
    return;
  }
  try {
    const current = await requestBackendJson(`${apiBaseUrl}/ai/config`);
    const llmProvider = current?.llm?.provider;
    const embeddingProvider = current?.embedding?.provider;
    if (!llmProvider || !embeddingProvider) return;
    const prepared = await prepareAIConfigRequest({
      llm_provider: llmProvider,
      llm_config: current?.llm?.config?.[llmProvider] || {},
      llm_secret: { action: 'keep' },
      embedding_provider: embeddingProvider,
      embedding_config: current?.embedding?.config?.[embeddingProvider] || {},
      embedding_secret: { action: 'keep' }
    });
    // 审计 V01：检查每个 keep 意图的密钥是否真的解出来了；空值不能算 hydration 成功
    const missingSecrets = [];
    for (const [scope, update] of [['llm', prepared.updates[0]], ['embedding', prepared.updates[1]]]) {
      if (update && update.action === 'keep' && hasEncryptedSecret(update.key)
          && (typeof update.resolved !== 'string' || !update.resolved)) {
        missingSecrets.push(scope);
      }
    }
    await requestBackendJson(`${apiBaseUrl}/ai/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prepared.body)
    });
    if (missingSecrets.length) {
      backendSecretsHydrated = false;
      console.warn('[Secrets] 解密失败，后端没有拿到 api_key:', missingSecrets.join(', '));
      return;
    }
    backendSecretsHydrated = true;
    console.log('[Secrets] Backend runtime credentials hydrated');
    // 不阻塞启动，异步自检；成功/失败都留日志
    verifyLlmCredentialAfterHydrate(prepared.body).catch((error) => {
      console.warn('[Secrets] LLM 凭据自检异常:', error?.message || error);
    });
  } catch (error) {
    console.warn('[Secrets] Backend credential hydration failed:', error?.code || error?.message);
  }
}

function requireProjectId(value) {
  const projectId = typeof value === 'string' ? value.trim() : '';
  if (!projectId) {
    const error = new Error('projectId is required');
    error.code = 'PROJECT_ID_REQUIRED';
    throw error;
  }
  return projectId;
}

function createBackendRequest(action, data = {}) {
  const filePath = typeof data === 'string' ? data : (data.filePath || data.path || '');
  const encodedPath = encodeURIComponent(filePath);

  switch (action) {
    case 'health':
      return { url: `${apiBaseUrl}/health` };
    case 'scan-only':
      return {
        url: `${apiBaseUrl}/scan-only`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folder_path: data.folderPath,
            recursive: data.recursive ?? true
          })
        }
      };
    case 'import-async':
      return {
        url: `${apiBaseUrl}/projects/${encodeURIComponent(requireProjectId(data.projectId))}/imports`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folder_path: data.folderPath,
            recursive: data.recursive ?? true,
            client_id: data.clientId || 'default',
            skip_existing: Boolean(data.skipExisting)
          })
        }
      };
    case 'import-files':
      return {
        url: `${apiBaseUrl}/projects/${encodeURIComponent(requireProjectId(data.projectId))}/imports`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            file_paths: Array.isArray(data.filePaths) ? data.filePaths : [],
            client_id: data.clientId || 'default'
          })
        }
      };
    case 'search':
      return {
        url: `${apiBaseUrl}/search`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: data.query,
            top_k: data.topK,
            threshold: data.threshold,
            page: data.page || 1,
            page_size: data.page_size || 50,
            project_id: requireProjectId(data.projectId)
          })
        }
      };
    case 'index-status':
      return { url: `${apiBaseUrl}/index/status` };
    case 'indexed-files':
      return { url: `${apiBaseUrl}/files` };
    case 'db-files':
      return { url: `${apiBaseUrl}/db/files` };
    case 'db-file':
      return { url: `${apiBaseUrl}/db/file/${encodedPath}` };
    case 'db-file-tags':
      return {
        url: `${apiBaseUrl}/db/file/${encodeURIComponent(data.path)}/tags`,
        options: {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tags: data.tags || [],
            // 自定义标签（左侧「我的标签」那套）：后端按路径反查 uuid 写 tags/file_tags
            custom: Array.isArray(data.custom) ? data.custom : [],
            // scene（场景，互斥）/ attr（属性，可多选）。默认 attr。
            custom_layer: data.customLayer === 'scene' ? 'scene' : 'attr'
          })
        }
      };
    case 'db-tags':
      return { url: `${apiBaseUrl}/db/tags` };
    case 'db-tags-batch':
      return {
        url: `${apiBaseUrl}/db/tags/batch`,
        options: {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: data.paths || [], tags: data.tags || [] })
        }
      };
    case 'db-tag-rename':
      return {
        url: `${apiBaseUrl}/db/tags`,
        options: {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ old: data.old, new: data.new })
        }
      };
    case 'db-tag-delete':
      return {
        url: `${apiBaseUrl}/db/tags/${encodeURIComponent(data)}`,
        options: { method: 'DELETE' }
      };
    case 'db-file-reanalyze':
      return {
        url: `${apiBaseUrl}/db/file/${encodedPath}/reanalyze`,
        options: { method: 'POST' }
      };
    case 'db-file-delete':
      return {
        url: `${apiBaseUrl}/db/file/${encodedPath}`,
        options: { method: 'DELETE' }
      };
    case 'db-stats':
      return { url: `${apiBaseUrl}/db/stats` };
    case 'audio-url':
      return { localOnly: true, result: { success: true, url: `${apiBaseUrl}/audio/${encodedPath}` } };
    case 'waveform':
      return { url: `${backendOrigin}/api/waveform?path=${encodedPath}` };
    case 'waveform-by-id': {
      // 不带 project_id = 让后端按 uuid 全局找（旧行为）；带了就严格按工程。
      // 以前这里兜 'default'，正好会把当前工程的键查成空工程 → 404。
      const qs = data.projectId ? `?project_id=${encodeURIComponent(data.projectId)}` : '';
      return { url: `${apiBaseUrl}/files/${encodeURIComponent(data.fileId)}/waveform${qs}` };
    }
    case 'waveforms-batch':
      {
        const body = { file_ids: Array.isArray(data.fileIds) ? data.fileIds : [] };
        if (data.projectId) body.project_id = data.projectId;
        return {
          url: `${apiBaseUrl}/waveforms/batch`,
          options: {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          }
        };
      }
    case 'export-clip':
      return {
        url: `${backendOrigin}/api/export/clip`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // 裁切要走解码 + 写盘，索引任务正忙时会排到后面。
          // 60 秒的默认超时太紧（诊断包里出现过「后端无响应（可能正在索引）」），单独放宽到 180 秒。
          timeoutMs: 180000,
          body: JSON.stringify({
            path: data.filePath,
            start: data.start,
            end: data.end,
            temp_file: data.tempFile
          })
        }
      };
    case 'audio-fade':
      return {
        url: `${backendOrigin}/api/audio/fade`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: data.filePath,
            fade_in: data.fadeIn,
            fade_out: data.fadeOut
          })
        }
      };
    case 'get-temp-dir':
      return { url: `${apiBaseUrl}/config/temp-dir` };
    case 'set-temp-dir':
      return {
        url: `${apiBaseUrl}/config/temp-dir`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ temp_dir: data.tempDir })
        }
      };
    case 'disk-space':
      return { url: `${apiBaseUrl}/disk-space` };
    case 'clear-temp-clips':
      return {
        url: `${apiBaseUrl}/temp-clips/clear`,
        options: { method: 'POST' }
      };
    default:
      return null;
  }
}

/**
 * 停止后端服务
 */
async function stopBackend() {
  for (const controller of activeBackendRequests.values()) controller.abort();
  activeBackendRequests.clear();
  // 主动停止期间不记崩溃；启动新后端前复位
  backendStopping = true;
  stopLibraryWatchers();
  if (!backendProcess) {
    return { success: true };
  }

  console.log('[Backend] Stopping backend service');

  return new Promise((resolve) => {
    // 发送 SIGTERM
    if (process.platform === 'win32') {
      backendProcess.kill();
    } else {
      backendProcess.kill('SIGTERM');
    }

    // 等待进程退出
    const timeout = setTimeout(() => {
      console.warn('[Backend] Force killing backend process');
      backendProcess.kill('SIGKILL');
      backendProcess = null;
      resolve({ success: true });
    }, 5000);

    backendProcess.on('exit', () => {
      clearTimeout(timeout);
      backendProcess = null;
      resolve({ success: true });
    });
  });
}

// ==================== 窗口管理 ====================

// 后端接口令牌：除了渲染层自己在请求头里带一份，这里再兜一层。
// 页面里有些请求根本不经过 api.js —— 启动阶段那几个预热请求、
// 以及 <audio>/<img> 这类由浏览器直接发的资源请求，都没法自己加头；
// 换成带令牌闸门的 beta.20 后端之后，它们就是一片 401（日志实测四条：
// broken-files / effect-presets / assistant-events / favorites）。
// 在主进程的会话层统一补头，只补 127.0.0.1 和 localhost 的 /api/ 请求，令牌不外泄。
let backendAuthHeaderInstalled = false;
function installBackendAuthHeader() {
  if (backendAuthHeaderInstalled) return;
  try {
    const { session } = require('electron');
    // 过滤交给回调里的正则判断：URL 匹配模式对端口不敏感，写 127.0.0.1 带不带端口都容易漏，
    // 用 <all_urls> 全量过一遍回调，只对回环地址的 /api/ 请求补头。
    const filter = { urls: ['<all_urls>'] };
    session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
      const requestHeaders = { ...(details.requestHeaders || {}) };
      const isApi = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/api\//i.test(details.url || '');
      if (isApi && backendApiToken) {
        requestHeaders['X-EchoMind-Token'] = backendApiToken;
      }
      callback({ requestHeaders });
    });
    backendAuthHeaderInstalled = true;
  } catch (error) {
    console.warn('[Backend] 安装令牌注入头失败:', error?.message || error);
  }
}

function applyCSP(win) {
  win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; " +
          // script-src 去掉 unsafe-inline：index.html 里已经没有内联脚本了
          // （11-04 把 4301 行内联 JS 拆成 app-core/app-ui/app-data 三个文件），
          // 保留 unsafe-inline 等于把 XSS 的最后一道网也撤了。
          "script-src 'self'; " +
          // style-src 还得留 unsafe-inline：界面里有 250+ 个内联 style 属性
          // （动态主题色、面板宽度都靠它），改成 nonce 要动整站渲染，另开一次做。
          "style-src 'self' 'unsafe-inline'; " +
          "font-src 'self'; " +
          "img-src 'self' data: blob:; " +
          `media-src 'self' blob: soundmind-audio: ${backendOrigin}; ` +
          // soundmind-audio 要进 connect-src：波形重算要 fetch 音频字节喂给 decodeAudioData
          `connect-src 'self' blob: soundmind-audio: ${backendOrigin} ${backendWsOrigin} ` +
          "https://api.openai.com https://api.moonshot.cn https://api.anthropic.com " +
          "https://api.deepseek.com https://api.siliconflow.cn " +
          "https://generativelanguage.googleapis.com; " +
          // 下面三条是纵深：禁插件、禁 <base> 劫持、禁被 iframe 嵌套。
          "object-src 'none'; " +
          "base-uri 'none'; " +
          "frame-src 'none'; " +
          "frame-ancestors 'none'; " +
          "form-action 'self';"
        ]
      }
    });
  });
}

function readSavedWindowBounds() {
  try {
    const file = path.join(app.getPath('userData'), 'window-bounds.json');
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data.width !== 'number' || typeof data.height !== 'number') return null;
    return data;
  } catch (error) {
    console.warn('[Window] 读取窗口尺寸失败:', error?.message);
    return null;
  }
}

// 拖拽窗口时 resize/move 每秒能触发上百次，每次同步写盘会把主进程拖住。
// 改成 400ms 防抖：只在停下来之后落一次盘；窗口关闭时走 flush 立刻写。
let windowBoundsTimer = null;
let windowBoundsPending = null;

function writeWindowBoundsNow() {
  if (!windowBoundsPending) return;
  const bounds = windowBoundsPending;
  windowBoundsPending = null;
  try {
    const file = path.join(app.getPath('userData'), 'window-bounds.json');
    fs.writeFileSync(file, JSON.stringify(bounds), 'utf8');
  } catch (error) {
    console.warn('[Window] 保存窗口尺寸失败:', error?.message);
  }
}

function saveWindowBounds(win, { immediate = false } = {}) {
  try {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
    windowBoundsPending = win.getBounds();
    if (immediate) {
      if (windowBoundsTimer) { clearTimeout(windowBoundsTimer); windowBoundsTimer = null; }
      writeWindowBoundsNow();
      return;
    }
    if (windowBoundsTimer) clearTimeout(windowBoundsTimer);
    windowBoundsTimer = setTimeout(() => {
      windowBoundsTimer = null;
      writeWindowBoundsNow();
    }, 400);
  } catch (error) {
    console.warn('[Window] 保存窗口尺寸失败:', error?.message);
  }
}

function resolveWindowBounds() {
  const saved = readSavedWindowBounds();
  const { screen } = require('electron');
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  // 首次启动：占屏幕 92%，但不超过 1720 宽；导航栏能一行放下
  const preferredWidth = Math.min(1720, Math.round(workArea.width * 0.92));
  const preferredHeight = Math.min(1040, Math.round(workArea.height * 0.92));
  if (saved) {
    const width = Math.min(Math.max(saved.width, 1280), workArea.width);
    const height = Math.min(Math.max(saved.height, 760), workArea.height);
    const x = typeof saved.x === 'number' ? Math.min(Math.max(saved.x, 0), Math.max(0, workArea.width - width)) : undefined;
    const y = typeof saved.y === 'number' ? Math.min(Math.max(saved.y, 0), Math.max(0, workArea.height - height)) : undefined;
    return { width, height, x, y };
  }
  return { width: Math.max(1280, preferredWidth), height: Math.max(760, preferredHeight) };
}


// ---- 本地语音服务（Breeze TTS 2 / GGUF） ----
// 需要用户把 breeze-server.exe 与 GGUF 放到指定位置；找不到就静默跳过，
// EchoMind 的语音层会自动回退到豆包或提示未配置。
// 在目录里找一个文件：先试确切名字，再扫一层子目录，最后按扩展名兜底。
function _findInDir(base, names, depth = 2) {
  if (!base || !fs.existsSync(base)) return null;
  for (const name of names) {
    const direct = path.join(base, name);
    if (fs.existsSync(direct)) return direct;
  }
  try {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      const child = path.join(base, entry.name);
      if (entry.isDirectory() && depth > 0) {
        const found = _findInDir(child, names, depth - 1);
        if (found) return found;
      }
    }
  } catch (_) { /* 目录不可读就跳过 */ }
  return null;
}

function resolveBreezePaths() {
  // 打包版把 breeze-server 和 GGUF 一起放在 resources\breeze 下，
  // 这样装完就有声音，不用用户自己摆文件。其它路径保留给老用户。
  const os = require('os');
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'breeze') : null,
    path.join(app.getPath('exe'), '..', 'breeze'),
    path.join(getUserDataDir(), 'breeze'),
    // 开发机想指定别的目录，用环境变量，别把某台机器的绝对路径写进代码
    process.env.ECHOMIND_BREEZE_DIR || null,
  ].filter(Boolean);

  const modelNames = ['breeze-tts-2-q8_0.gguf', 'breeze-tts-2.gguf'];
  for (const base of candidates) {
    const exe = _findInDir(base, ['breeze-server.exe'], 2);
    if (!exe) continue;
    const model =
      _findInDir(path.join(base, 'weights'), modelNames, 1) ||
      _findInDir(path.join(base, 'breeze-weights'), modelNames, 1) ||
      _findInDir(base, modelNames, 2) ||
      _findInDir(path.join(os.homedir(), 'breeze-weights'), modelNames, 1);
    if (!model) continue;
    return { exe, model, cwd: path.dirname(exe) };
  }
  return null;
}

async function ensureBreezeServer() {
  try {
    const probe = await fetch('http://127.0.0.1:8080/health').catch(() => null);
    if (probe && probe.ok) return;
    const paths = resolveBreezePaths();
    if (!paths) return;
    const { spawn } = require('child_process');
    const child = spawn(paths.exe, [paths.model, '--port', '8080', '--host', '127.0.0.1'], {
      cwd: paths.cwd, detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    console.log('[TTS] 已拉起本地 Breeze 语音服务');
  } catch (error) {
    console.warn('[TTS] 启动本地语音服务失败:', error?.message || error);
  }
}
/**
 * Windows：给窗口套一层 DWM 亚克力模糊（SetWindowCompositionAttribute）。
 *
 * 为什么这么写：Electron 的 backdrop-filter 只糊「页面内」的内容，糊不到窗口后面的桌面；
 * Win10 又没有 Win11 的 backgroundMaterial。真正能糊桌面的是 Win32 的 AccentPolicy，
 * Node 里调不了，所以借 powershell 的 Add-Type 现场编译一小段 C# 去调。
 * 零原生依赖、零 npm 包；失败只影响观感，不影响功能。
 */
function applyWindowsAcrylicBlur(win) {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return;
  let hwnd = '0';
  try {
    const buf = win.getNativeWindowHandle();
    hwnd = buf.length >= 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0));
  } catch (error) {
    console.warn('[Blur] 取不到窗口句柄:', error && error.message);
    return;
  }
  const tint = process.env.ECHOMIND_ACRYLIC_TINT || '0x400A0A0A'; // AABBGGRR：深色 + 25% 不透明
  // 3 = ACCENT_ENABLE_BLURBEHIND（高斯模糊，开销小，拖动不卡）
  // 4 = ACCENT_ENABLE_ACRYLICBLURBEHIND（更「亚克力」，Win10 上拖动掉帧明显）
  const accentState = String(process.env.ECHOMIND_ACRYLIC_MODE || '').toLowerCase() === 'acrylic' ? 4 : 3;
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class EchoMindAccent {',
    '  [StructLayout(LayoutKind.Sequential)] public struct AccentPolicy { public int AccentState; public int AccentFlags; public int GradientColor; public int AnimationId; }',
    '  [StructLayout(LayoutKind.Sequential)] public struct WindowCompositionAttributeData { public int Attribute; public IntPtr Data; public int SizeOfData; }',
    '  [DllImport("user32.dll")] public static extern int SetWindowCompositionAttribute(IntPtr hwnd, ref WindowCompositionAttributeData data);',
    '  public static int Apply(IntPtr hwnd, int gradientColor) {',
    '    AccentPolicy policy = new AccentPolicy();',
    '    policy.AccentState = ' + accentState + ';',
    '    policy.AccentFlags = 2;',
    '    policy.GradientColor = gradientColor;',
    '    policy.AnimationId = 0;',
    '    int size = Marshal.SizeOf(policy);',
    '    IntPtr ptr = Marshal.AllocHGlobal(size);',
    '    Marshal.StructureToPtr(policy, ptr, false);',
    '    WindowCompositionAttributeData data = new WindowCompositionAttributeData();',
    '    data.Attribute = 19;               // WCA_ACCENT_POLICY',
    '    data.SizeOfData = size;',
    '    data.Data = ptr;',
    '    int result = SetWindowCompositionAttribute(hwnd, ref data);',
    '    Marshal.FreeHGlobal(ptr);',
    '    return result;',
    '  }',
    '}',
    '"@',
    "[EchoMindAccent]::Apply([IntPtr]" + hwnd + ", " + tint + ") | Out-Null",
  ].join('\n');
  try {
    const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
      detached: false,
    });
    child.on('error', (error) => console.warn('[Blur] 调用失败:', error && error.message));
    child.on('exit', (code) => console.log('[Blur] 背景模糊已应用 hwnd=' + hwnd + ' state=' + accentState + ' exit=' + code));
  } catch (error) {
    console.warn('[Blur] 启动 powershell 失败:', error && error.message);
  }
}

function createWindow() {
  rendererBridgeReady = false;
  rendererPreloadFailure = null;
  const initialBounds = resolveWindowBounds();
  mainWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: Math.min(1280, require('electron').screen.getPrimaryDisplay().workAreaSize.width),
    minHeight: 720,
    // 不用系统标题栏（那条白色 caption 和软件皮肤打架）：
    // hidden + 深色 overlay，只保留右上角的 最小化/最大化/关闭
    title: '',
    icon: path.join(__dirname, 'assets', 'audio-icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      webSecurity: true,
      allowRunningInsecureContent: false
    },
    // Win10 没有 DWM 圆角，只能无边框 + 透明窗口，由页面自己画圆角
    frame: false,
    transparent: true,
    roundedCorners: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000'
  });
  // 透明窗口在部分 Windows 显卡驱动上要显式把背景刷成全透明
  try { mainWindow.setBackgroundColor('#00000000'); } catch (e) { /* 老版本 Electron 忽略 */ }

  // 真·毛玻璃：让 DWM 把窗口后面的桌面糊掉（Win10 1803+ 的 AccentPolicy）。
  // 只用系统自带的 powershell + Add-Type，不引入任何原生依赖；
  // 失败就算了，界面照样能看（顶多是「透出清晰桌面」而不是「透出糊掉的桌面」）。
  applyWindowsAcrylicBlur(mainWindow);

  // A preload failure removes every desktop API from the renderer while the
  // HTML can still look healthy. Capture it explicitly instead of allowing a
  // browser-only fallback to masquerade as a working installed application.
  // 拖动/缩放窗口时先关掉页面级的 backdrop-filter：每帧重算模糊很吃 GPU，
  // 配合 DWM 的背景模糊会更明显（用户反馈「拖动像有延迟」）。
  let moveTimer = null;
  const notifyMoving = (moving) => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.webContents.send('window-moving', moving);
    } catch (_e) { /* 忽略 */ }
  };
  const onMoveOrResize = () => {
    notifyMoving(true);
    if (moveTimer) clearTimeout(moveTimer);
    moveTimer = setTimeout(() => notifyMoving(false), 180);
  };
  mainWindow.on('move', onMoveOrResize);
  mainWindow.on('resize', onMoveOrResize);

  mainWindow.on('resize', () => saveWindowBounds(mainWindow));
  mainWindow.on('move', () => saveWindowBounds(mainWindow));
  // 关闭时立刻落盘，别让防抖把最后一次尺寸丢掉
  mainWindow.on('close', () => saveWindowBounds(mainWindow, { immediate: true }));

  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    rendererPreloadFailure = {
      preloadPath,
      message: error?.message || 'Unknown preload error'
    };
    console.error('[Renderer] Preload failed:', preloadPath, error);
  });
  mainWindow.webContents.on('ipc-message', (_event, channel, payload) => {
    if (channel === 'renderer-bridge-ready' && payload?.version === 1) {
      rendererBridgeReady = true;
    }
  });

  // 导航与开窗拦截：以前只有启动窗装了，主窗口和浮窗都没装。
  // 不装的后果是把一个网址拖进界面就可能把主窗口整个导航走，
  // 或者 target=_blank 开出一个没有 preload 的裸窗（那窗里 nodeIntegration 依然是关的，
  // 但它是个完全不受管的浏览器，等于给攻击者一块干净的画布）。
  // 规则：只允许留在本地 file:// 页面内，其它一律拦下；外链交给系统浏览器。
  const isLocalAppUrl = (targetUrl) => {
    const value = String(targetUrl || '');
    if (!value) return false;
    if (!value.startsWith('file://')) return false;
    try {
      const decoded = decodeURIComponent(value.replace(/^file:\/\//, ''));
      return path.resolve(decoded).startsWith(path.resolve(__dirname));
    } catch (_error) {
      return false;
    }
  };
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (isLocalAppUrl(targetUrl)) return;
    event.preventDefault();
    console.warn('[Window] 拦截导航: ' + String(targetUrl).slice(0, 120));
    try {
      if (/^https?:/i.test(targetUrl)) shell.openExternal(targetUrl);
    } catch (_error) { /* 打不开就算了，至少没导航走 */ }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      try { shell.openExternal(url); } catch (_error) { /* ignore */ }
    }
    return { action: 'deny' };
  });
  // 禁止 webview 与外部协议跳转
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  // 设置 CSP
  applyCSP(mainWindow);

  // 加载页面
  const indexPath = path.join(__dirname, 'index.html');

  // 主窗口浮现：ready-to-show 是一次性事件，注册晚于首帧就永远收不到
  // （globalSearch.init() 要跑几百毫秒，主窗口往往在这期间就把首帧画完了）。
  // 所以这里在 loadFile 之前就把两个入口都挂上，用 isVisible() 去重。
  const revealMainWindow = (attempt = 0) => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isVisible()) return;
    if (rendererPreloadFailure || !rendererBridgeReady) {
      // 桥接还没就绪：did-finish-load 常常早于 preload 的握手，等几轮再判死刑
      if (attempt < 12) {
        setTimeout(() => revealMainWindow(attempt + 1), 250);
        return;
      }
      const reason = rendererPreloadFailure
        ? '桌面桥接组件加载失败'
        : '桌面桥接组件未完成初始化';
      console.error('[Renderer] Bridge startup assertion failed:', {
        rendererBridgeReady,
        rendererPreloadFailure
      });
      updateSplashStatus('界面加载失败', `${reason} · 请重新安装应用`, true);
      try { mainWindow.destroy(); } catch (_e) { /* 已经没了 */ }
      return;
    }
    closeSplashWindow();
    if (startedHiddenFlag) {
      // 开机自启/hidden：窗口不弹，先躲进托盘
      try { ensureTray(); } catch (error) { console.warn('[Autostart] 托盘创建失败:', error.message); }
    } else {
      mainWindow.show();
    }
    try { mainWindow.webContents.send('backend-ready', { success: true }); } catch (_e) { /* 页面已关 */ }
    if (process.argv.includes('--dev')) {
      mainWindow.webContents.openDevTools();
    }
  };
  mainWindow.once('ready-to-show', () => revealMainWindow(0));
  mainWindow.webContents.once('did-finish-load', () => setTimeout(() => revealMainWindow(0), 200));

  mainWindow.loadFile(indexPath);

  // 窗口关闭处理
  // 关闭按钮行为：托盘 / 任务栏 / 退出（可在设置里切换）
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    const { closeBehavior } = readWindowPrefs();
    if (closeBehavior === 'quit') return;
    event.preventDefault();
    if (closeBehavior === 'tray') {
      try {
        ensureTray();
        mainWindow.hide();
        return;
      } catch (error) {
        // 托盘创建失败（例如图标缺失）时退回最小化，避免窗口"消失且找不回"
        console.warn('[Window] 托盘不可用，改为最小化:', error.message);
      }
    }
    mainWindow.minimize();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  createMenu();
  if (!ipcHandlersInitialized) {
    setupIpcHandlers();
    ipcHandlersInitialized = true;
  }
}

function createMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '导入文件夹',
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            mainWindow.webContents.send('menu-import-folder');
          }
        },
        { type: 'separator' },
        {
          label: '退出',
          accelerator: process.platform === 'darwin' ? 'Cmd+Q' : 'Ctrl+Q',
          click: () => {
            app.quit();
          }
        }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具', accelerator: 'F12' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

let nativeOpenDialogStartedAt = 0;
const NATIVE_DIALOG_STALE_MS = 30000;

async function showOwnedOpenDialog(event, options = {}) {
  // 防重入的锁加了超时：对话框如果因为异常没返回，锁会永久卡住，
  // 之后所有「选文件夹」都被静默拒绝（11-05 实测：点按钮没任何反应）。
  // 超过 30 秒视为上一次已经死了，允许重新打开。
  if (nativeOpenDialogActive) {
    const stuckMs = Date.now() - nativeOpenDialogStartedAt;
    if (stuckMs < NATIVE_DIALOG_STALE_MS) {
      const error = new Error('已有文件选择窗口正在打开');
      error.code = 'DIALOG_BUSY';
      throw error;
    }
    console.warn('[Dialog] 上一次文件选择卡了 ' + Math.round(stuckMs / 1000) + ' 秒，强制重置');
    nativeOpenDialogActive = false;
  }

  const owner = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (!owner || owner.isDestroyed()) {
    const error = new Error('主窗口当前不可用');
    error.code = 'WINDOW_UNAVAILABLE';
    throw error;
  }

  nativeOpenDialogActive = true;
  nativeOpenDialogStartedAt = Date.now();
  try {
    if (owner.isMinimized()) owner.restore();
    if (!owner.isVisible()) owner.show();
    owner.focus();
    // Electron 45 下 dialog 偶尔会卡在 owner 未就绪的状态，加个兜底：
    // 先试带 owner 的调用，抛错再退回不带 owner 的。
    try {
      return await dialog.showOpenDialog(owner, options);
    } catch (firstError) {
      console.warn('[Dialog] 带窗口调用失败，退回无窗口模式:', firstError && firstError.message);
      return await dialog.showOpenDialog(options);
    }
  } finally {
    nativeOpenDialogActive = false;
    nativeOpenDialogStartedAt = 0;
    if (!owner.isDestroyed()) owner.focus();
  }
}

// ==================== IPC 处理 ====================

function setupIpcHandlers() {
  // ---- 全局搜索 ----
  ipcMain.handle('global-search:get-state', () => globalSearch.getState());
  ipcMain.handle('global-search:set-accelerator', (event, accelerator) =>
    globalSearch.applyAccelerator(accelerator));
  ipcMain.handle('global-search:reset-accelerator', () => globalSearch.resetAccelerator());
  ipcMain.handle('global-search:show', () => { globalSearch.showSearchWindow(); return true; });
  ipcMain.handle('global-search:hide', () => { globalSearch.hideSearchWindow(); return true; });
  // ---- 投递（把拖出去的片段落进当前剪辑工程的音频目录）----
  ipcMain.handle('delivery:detect', async () => {
    await delivery.refreshDetection();
    return delivery.getDetected();
  });
  ipcMain.handle('delivery:commit', async (event, payload) => {
    const appDataDir = path.join(app.getPath('appData'), 'EchoMind');
    // D09：兜底只认"设置里的手动投递目录"，不再拿后端的裁剪临时区顶替 ——
    // 那个目录是预览暂存区，可以清理，把交付件丢进去就等着被误删。
    const settings = delivery.readSettings(appDataDir);
    const result = await delivery.commitStaged({
      ...(payload || {}),
      fallbackDir: settings.manualDir || '',
      appDataDir,
    });
    // D11：投递到剪辑工程的片段是工程素材，不该被库根的目录扫描重新收进来。
    // 落进工程（kind=project）才记排除；落手动目录/临时区的不动（用户可能就是想入库）。
    if (result && result.ok && result.kind === 'project' && result.file) {
      requestBackendJson(`${apiBaseUrl}/db/excluded?project_id=${encodeURIComponent(activeProjectId || '')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [result.file], reason: 'delivered' }),
        timeoutMs: 8000,
      }).catch((error) => {
        console.warn('[Delivery] 记排除失败（不影响投递）:', error?.message || error);
      });
    }
    return result;
  });
  ipcMain.handle('delivery:status', async () => {
    await delivery.refreshDetection();
    return delivery.getStatus(path.join(app.getPath('appData'), 'EchoMind'));
  });
  ipcMain.handle('delivery:set-manual-dir', (event, dir) => {
    return delivery.writeSettings(path.join(app.getPath('appData'), 'EchoMind'), { manualDir: dir });
  });
  ipcMain.handle('delivery:pick-manual-dir', async (event) => {
    const result = await dialog.showOpenDialog({
      title: '选择投递目录（没检测到剪辑工程时用）',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '用这个目录',
    });
    if (result.canceled || !result.filePaths || !result.filePaths.length) return { ok: false, canceled: true };
    return delivery.writeSettings(path.join(app.getPath('appData'), 'EchoMind'), { manualDir: result.filePaths[0] });
  });
  ipcMain.handle('delivery:discard', (event, stagedPath) => delivery.discardStaged(stagedPath));
  ipcMain.handle('global-search:get-drag-size', () => globalSearch.getDragSize());
  ipcMain.handle('global-search:set-drag-size', (event, key) => globalSearch.setDragSize(key));

  // 小窗里 Ctrl+Enter：把音效交给主窗口选中并显示
  ipcMain.handle('global-search:open-in-main', (event, payload) => {
    const filePath = String(payload?.filePath || '');
    const fileId = String(payload?.fileId || '');
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
    globalSearch.withBlurSuppressed(() => {
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('global-search:select-file', { filePath, fileId });
    });
    return { ok: true };
  });

  ipcMain.on('global-search:popup-ready', () => {
    // 小窗加载完成 —— 目前只用于确认通道通了，热键已经注册过了
  });

  // 独立浮动面板窗口（可拖到任意屏幕）
  ipcMain.handle('float-panel-open', (event, payload) => {
    const { id, title, rect } = payload || {};
    if (!id || floatWindows[id]) return false;
    const [wx, wy] = mainWindow ? mainWindow.getPosition() : [0, 0];
    const x = Math.max(0, Math.round(wx + (rect?.left || 40)));
    const y = Math.max(0, Math.round(wy + (rect?.top || 40)));
    const win = new BrowserWindow({
      width: 560,
      height: 440,
      x,
      y,
      minWidth: 280,
      minHeight: 180,
      frame: false,
      title: title || '回声',
      backgroundColor: '#0a0a0a',
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        preload: path.join(__dirname, 'preload.js'),
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    });
    applyCSP(win);
    win.loadFile(path.join(__dirname, 'index.html'), { query: { float: id } });
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => { delete floatWindows[id]; });
    floatWindows[id] = win;
    // 通知主窗口：浮窗已打开，请把当前选中的音效推给浮窗
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('float-request-current-sound', id);
    }
    return true;
  });

  // 主窗口广播当前音效 → 转发给所有独立浮窗
  ipcMain.handle('float-panel-broadcast-sound', (event, payload) => {
    for (const win of Object.values(floatWindows)) {
      if (!win.isDestroyed()) win.webContents.send('float-sound-changed', payload);
    }
    return true;
  });

  ipcMain.handle('float-panel-close', (event, id) => {
    const win = floatWindows[id];
    if (win) win.close();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('float-panel-docked', id);
    return true;
  });

  ipcMain.handle('float-panel-dock', (event, id) => {
    const win = floatWindows[id];
    if (win) win.close();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('float-panel-docked', id);
    return true;
  });

  ipcMain.handle('audio-capabilities', () => ({
    version: audioCapabilityManifest.version || 1,
    formats: audioCapabilityManifest.formats || {},
    extensions: [...supportedAudioExtensions]
  }));

  // 窗口控制
  ipcMain.handle('window-control', (event, action) => {
    if (!mainWindow) return;

    switch (action) {
      case 'minimize':
        mainWindow.minimize();
        break;
      case 'maximize':
        if (mainWindow.isMaximized()) {
          mainWindow.unmaximize();
        } else {
          mainWindow.maximize();
        }
        break;
      case 'close':
        mainWindow.close();
        break;
      case 'isMaximized':
        return mainWindow.isMaximized();
    }
  });

  // 文件对话框
  ipcMain.handle('dialog-open', async (event, options) => {
    return await showOwnedOpenDialog(event, options);
  });

  ipcMain.handle('file-write-text', async (event, payload = {}) => {
    try {
        const filePath = String(payload.filePath || '');
        if (!filePath) return { success: false, error: '缺少文件路径' };
        // 只允许写素材库以内：渲染层被注入时不能借这里写启动项或系统目录
        let safePath;
        try {
            safePath = assertInsideRoots(filePath, await getLibraryRoots());
        } catch (boundaryError) {
            console.warn('[fs-guard] file-write-text 拒绝: ' + boundaryError.message);
            return { success: false, error: boundaryError.message, code: boundaryError.code };
        }
        await fs.promises.writeFile(safePath, String(payload.content ?? ''), 'utf8');
        return { success: true, path: safePath };
    } catch (error) {
        return { success: false, error: error?.message || String(error) };
    }
});

ipcMain.handle('dialog-save', async (event, options) => {
    return await dialog.showSaveDialog(mainWindow, options);
  });

  ipcMain.handle('dialog-message', async (event, options) => {
    return await dialog.showMessageBox(mainWindow, options);
  });

  // 后端 API 代理
  ipcMain.handle('backend-api', async (event, action, data) => {
    lastBackendAction = String(action || '');
    let requestConfig = null;
    let requestKey = null;
    let requestController = null;
    try {
      if (action === 'start-server') {
        const result = await ensureBackendStarted();
        return result?.success === false
          ? toBackendError(new Error(result.error || '后端启动失败'), { action, code: 'BACKEND_START_FAILED' })
          : result;
      }

      if (action === 'stop-server') {
        return await stopBackend();
      }

      if (action === 'runtime-config') {
        return getRuntimeConfig();
      }

      const startupResult = await ensureBackendStarted();
      if (!startupResult.success) {
        return toBackendError(new Error(startupResult.error || '后端未就绪'), {
          action,
          code: 'BACKEND_NOT_READY'
        });
      }

      requestConfig = createBackendRequest(action, data);
      if (!requestConfig) {
        return toBackendError(new Error(`未知操作: ${action}`), {
          action,
          code: 'UNKNOWN_BACKEND_ACTION'
        });
      }

      if (requestConfig.localOnly) {
        return requestConfig.result;
      }

      const requestId = data && typeof data === 'object'
        ? String(data.requestId || '').trim()
        : '';
      if (requestId) {
        requestKey = `${event.sender.id}:${requestId}`;
        const previous = activeBackendRequests.get(requestKey);
        if (previous) previous.abort();
        requestController = new AbortController();
        activeBackendRequests.set(requestKey, requestController);
        requestConfig.options = {
          ...(requestConfig.options || {}),
          signal: requestController.signal
        };
      }

      return await requestBackendJson(requestConfig.url, requestConfig.options);
    } catch (error) {
      if (error?.name === 'AbortError') {
        const cancelledError = new Error('请求已取消');
        cancelledError.code = 'REQUEST_CANCELLED';
        cancelledError.retryable = true;
        cancelledError.details = { cancelled: true };
        return toBackendError(cancelledError, {
          action,
          url: requestConfig?.url || null
        });
      }
      console.error('[IPC] Backend API error:', error);
      return toBackendError(error, { action, url: requestConfig?.url || null });
    } finally {
      if (requestKey && activeBackendRequests.get(requestKey) === requestController) {
        activeBackendRequests.delete(requestKey);
      }
    }
  });

  ipcMain.handle('backend-api-cancel', (event, requestId) => {
    const normalized = String(requestId || '').trim();
    if (!normalized) return { success: false, cancelled: false };
    const requestKey = `${event.sender.id}:${normalized}`;
    const controller = activeBackendRequests.get(requestKey);
    if (!controller) return { success: true, cancelled: false };
    controller.abort();
    activeBackendRequests.delete(requestKey);
    return { success: true, cancelled: true };
  });

  // Credential-aware AI config proxy.  Plaintext keys never cross back from
  // the Electron main process into the renderer and are never persisted by
  // the Python backend.
  ipcMain.handle('ai-config', async (event, action, payload = {}) => {
    try {
      const startupResult = await ensureBackendStarted();
      if (!startupResult.success) {
        return {
          success: false,
          code: 'BACKEND_NOT_READY',
          error: startupResult.error || '后端未就绪'
        };
      }

      if (action === 'get') {
        const result = await requestBackendJson(`${apiBaseUrl}/ai/config`);
        return overlaySecureSecretStatus(result);
      }

      // 审计 V01：认证失败后允许渲染层请求重新水合一次已保存密钥
      if (action === 'hydrate') {
        backendSecretsHydrated = false;
        await hydrateBackendAISecrets();
        return { success: backendSecretsHydrated, hydrated: backendSecretsHydrated };
      }

      if (!['save', 'test'].includes(action)) {
        return { success: false, code: 'UNKNOWN_AI_CONFIG_ACTION', error: '未知 AI 配置操作' };
      }

      const prepared = await prepareAIConfigRequest(payload);
      const snapshot = action === 'save' ? snapshotSecretStore() : null;
      try {
        if (action === 'save') {
          // Persist first, then roll back if the metadata/backend update fails.
          // This makes the secure store and runtime configuration one logical
          // transaction from the renderer's perspective.
          applyPersistentSecretUpdates(prepared.updates);
        }
        const result = await requestBackendJson(
          `${apiBaseUrl}/ai/config${action === 'test' ? '/test' : ''}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(prepared.body)
          }
        );
        if (action === 'save') backendSecretsHydrated = true;
        return result;
      } catch (error) {
        if (action === 'save') {
          try {
            restoreSecretStore(snapshot);
          } catch (_) {
          }
        }
        throw error;
      }
    } catch (error) {
      console.error('[AI Config] Secure proxy request failed:', error?.code || error?.message);
      return {
        success: false,
        code: error?.code || 'AI_CONFIG_FAILED',
        error: error?.message || 'AI 配置请求失败',
        status: Number.isInteger(error?.status) ? error.status : null
      };
    }
  });

  // 音频生成配置：直接写本地文件，不依赖（可能正忙的）后端。
  // 写完后在后台重试推送给后端，让运行中的进程立刻拿到 Key。
  // 音效 key 现在存在 secure_secrets 里（DPAPI），读取时只回掩码 + 是否存在，
  // 渲染层拿不到明文。旧版的 .sfx_config.json 明文文件会在启动时迁移并删除。
  ipcMain.handle('sfx-config-get', async () => {
    try {
      const file = path.join(app.getPath('appData'), 'soundbot', '.sfx_config.json');
      const saveDir = fs.existsSync(file)
        ? String((JSON.parse(fs.readFileSync(file, 'utf-8')) || {}).save_dir || '')
        : '';
      let hasKey = false;
      let tail = '';
      try {
        const key = secretKeyFor('sfx', 'default');
        hasKey = hasEncryptedSecret(key);
        if (hasKey) {
          const decrypted = await decryptStoredSecretAsync(key);
          const plain = typeof decrypted === 'string' ? decrypted : '';
          if (decrypted !== null && typeof decrypted !== 'string') {
            console.warn('[Secrets] sfx 密钥解密结果不是字符串，已忽略尾码显示');
          }
          tail = plain ? '••••' + plain.slice(-4) : '';
        }
      } catch (_e) { hasKey = false; }
      return { success: true, has_api_key: hasKey, apiKey: '', api_key_tail: tail, saveDir };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('sfx-config-save', async (event, payload = {}) => {
    const apiKey = String(payload.apiKey || '').trim();
    const saveDir = String(payload.saveDir || '').trim();
    // 密钥进 DPAPI，明文只留在内存里传给后端；磁盘上只存加密后的串。
    // save_dir 不是机密，继续放在原文件里，保持旧版本能读。
    if (apiKey) {
      try {
        setStoredSecret(secretKeyFor('sfx', 'default'), apiKey);
      } catch (error) {
        return { success: false, error: '保存密钥失败: ' + error.message };
      }
    }
    try {
      const dir = path.join(app.getPath('appData'), 'soundbot');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, '.sfx_config.json');
      const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {};
      const next = { ...current };
      delete next.api_key;      // 明文 key 不留在磁盘上
      if (saveDir) next.save_dir = saveDir;
      fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf-8');
    } catch (error) {
      return { success: false, error: '写入配置文件失败: ' + error.message };
    }
    // 后台推送，失败不影响保存结果（文件已落盘，重启后一定生效）
    // 审计 B01：以前这里把明文 api_key 推给后端，而后端 core/sfx_generator.save_config
    // 会把它写进 %APPDATA%\soundbot\.sfx_config.json 明文 —— 与「密钥存 DPAPI」的承诺不符。
    // 现在只推 save_dir；后端需要 key 时由主进程在请求头里临时带上（只在内存里）。
    (async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await requestBackendJson(`${apiBaseUrl}/sfx/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ save_dir: saveDir })
          });
          console.log('[SFX] 后端已接受配置推送');
          return;
        } catch (error) {
          console.warn('[SFX] 推送配置失败(第' + (attempt + 1) + '次):', error.message);
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
      }
    })();
    return { success: true, saved: true };
  });

  // 描述包导出/导入（换机器时把一句话描述带走）
  ipcMain.handle('descriptions-export', async (event, payload = {}) => {
    try {
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '导出描述包',
        defaultPath: 'EchoMind-描述包.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (result.canceled || !result.filePath) return { success: false, canceled: true };
      fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 1), 'utf-8');
      return { success: true, path: result.filePath, count: payload?.count ?? 0 };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('descriptions-import', async () => {
    try {
      // 安装包里预置了描述包，直接定位到 exe 同目录，省得用户翻文件夹
      const bundled = path.join(path.dirname(app.getPath('exe')), 'EchoMind-描述包.json');
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择描述包',
        defaultPath: fs.existsSync(bundled) ? bundled : undefined,
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (result.canceled || !result.filePaths?.length) return { success: false, canceled: true };
      const raw = fs.readFileSync(result.filePaths[0], 'utf-8');
      return { success: true, path: result.filePaths[0], data: JSON.parse(raw) };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // 拖拽导入：判断拖入的是文件夹还是文件
  ipcMain.handle('classify-paths', (event, paths = []) => {
    const list = Array.isArray(paths) ? paths : [];
    return list.map((item) => {
      const target = String(item || '');
      try {
        const stat = fs.statSync(target);
        return { path: target, isDirectory: stat.isDirectory(), missing: false };
      } catch (error) {
        return { path: target, isDirectory: false, missing: true };
      }
    });
  });

  ipcMain.handle('window-prefs-get', () => {
    const prefs = readWindowPrefs();
    // openAtLogin 以注册表为准：界面上看到的就是系统里真正生效的状态
    const actual = actualOpenAtLogin();
    if (actual.openAtLogin !== prefs.openAtLogin) {
      prefs.openAtLogin = actual.openAtLogin;
      writeWindowPrefs(prefs);
    }
    return { success: true, ...prefs, openAtLoginEffective: actual.openAtLogin };
  });

  ipcMain.handle('window-prefs-set', async (event, prefs = {}) => {
    const current = readWindowPrefs();
    const value = String(prefs?.closeBehavior || '');
    const next = {
      closeBehavior: ['tray', 'minimize', 'quit'].includes(value) ? value : current.closeBehavior,
      openAtLogin: current.openAtLogin,
    };
    let autostartError = '';
    if (Object.prototype.hasOwnProperty.call(prefs || {}, 'openAtLogin')) {
      const want = prefs.openAtLogin === true;
      const applied = await applyOpenAtLogin(want);
      // 审计 N03：删除失败必须让界面知道，不能显示「已关闭」但注册表还在
      if (!applied.ok) autostartError = applied.error || '启动项设置失败';
      const actual = actualOpenAtLogin();
      next.openAtLogin = actual.openAtLogin;
    }
    writeWindowPrefs(next);
    return {
      success: true,
      ...next,
      openAtLoginEffective: actualOpenAtLogin().openAtLogin,
      error: autostartError || undefined,
    };
  });

  ipcMain.handle('secure-secret', async (event, action, payload = {}) => {
    try {
      if (action === 'status') {
        return { success: true, ...getSafeStorageStatus() };
      }

      validateSecretKey(payload.key);
      if (!isSecureStorageAvailable()) {
        return { success: false, code: 'ENCRYPTION_UNAVAILABLE', error: '系统安全存储当前不可用' };
      }

      if (action === 'set') {
        setStoredSecret(payload.key, payload.value);
        return { success: true };
      }

      if (action === 'get' || action === 'has') {
        // Deliberately expose existence only.  Renderer code must never be
        // able to retrieve an already stored plaintext credential.
        return { success: true, exists: hasEncryptedSecret(payload.key) };
      }

      if (action === 'delete') {
        const existed = deleteStoredSecret(payload.key);
        return { success: true, existed };
      }

      return { success: false, code: 'UNKNOWN_SECRET_ACTION', error: `未知密钥操作: ${action}` };
    } catch (error) {
      console.error('[Secrets] IPC error:', error);
      return { success: false, code: 'SECRET_STORE_ERROR', error: error.message };
    }
  });

  ipcMain.handle('wait-backend-ready', async (event, timeoutMs = 240000) => {
    const startupResult = await ensureBackendStarted();
    if (!startupResult.success) {
      return startupResult;
    }

    return await waitForBackendHealth(timeoutMs);
  });

  ipcMain.handle('get-runtime-config', () => getRuntimeConfig());
  ipcMain.on('set-active-project', (event, projectId) => {
    activeProjectId = String(projectId || '');
  });
  ipcMain.handle('open-log-directory', async () => {
    const logDir = app.getPath('logs');
    const error = await shell.openPath(logDir);
    return { success: !error, error: error || null, path: logDir };
  });
  ipcMain.handle('get-app-path', () => getAppRootDir());

  // ===== 检查更新 =====
  // 更新信息放在 Gitee（国内直连，用户不需要 GitHub 也不需要代理）；
  // 下载仍然走百度网盘，这里只负责"告诉用户有没有新版"。
  // 主源是 Gitee（国内直连，0.3 秒级）；后两个是兜底：gh-proxy 是第三方转发，
  // 实测能用但慢（约 6 秒）；直连 GitHub raw 在国内基本不通，只留给海外用户。
  const UPDATE_FEED_URLS = [
    'https://gitee.com/bastzber/echomind-updates/raw/master/update.json',
    'https://gh-proxy.com/https://raw.githubusercontent.com/Bastzber/EchoMind/main/update.json',
    'https://raw.githubusercontent.com/Bastzber/EchoMind/main/update.json'
  ];

  async function fetchUpdateFeed() {
    for (const url of UPDATE_FEED_URLS) {
      if (!/^https?:\/\//i.test(url) || url.includes('<')) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      try {
        // Gitee raw 带 max-age=60 的 CDN 缓存：加个时间戳，保证点一次就是最新的
        const target = url + (url.includes('?') ? '&' : '?') + 't=' + Date.now();
        const response = await fetch(target, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) continue;
        return await response.json();
      } catch (_error) {
        // 换下一个源；全部失败就当"没有更新"，绝不打扰用户
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }


  // ===== 增量更新 =====
  // 安装目录只放程序；用户数据在 %APPDATA%\\EchoMind，更新绝不碰它。
  const UPDATER_BACKUP_ROOT = () => path.join(app.getPath('userData'), 'update-backup');
  const updaterApply = require(path.join(__dirname, 'lib', 'updater-apply.js'));

  ipcMain.handle('updater-pick', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择增量更新包',
      filters: [{ name: '更新包', extensions: ['zip'] }],
      properties: ['openFile']
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true };
    return { canceled: false, zipPath: picked.filePaths[0] };
  });

  ipcMain.handle('updater-inspect', async (event, zipPath) => {
    try {
      if (!zipPath || !fsSync.existsSync(zipPath)) return { ok: false, error: '更新包不存在' };
      const installRoot = path.dirname(app.getPath('exe'));
      const { manifest, plan } = await updaterApply.inspect(zipPath, installRoot);
      // 增量包能不能装，看的是「包里的文件比本地新」，不是版本号相等。
      // 以前要求 baseVersion 严格等于当前版本，结果每台机器都得单独打包，
      // 用户手上拿着包也装不上（11-04 实测：beta.10 的包盖不到 beta.19）。
      // 现在改成：baseVersion 只要不高于当前版本就放行 —— 老包覆盖到新版本上
      // 最多是「该改的改了、没改的保持」，不会把新东西退回去（文件是同一份）。
      // 只有 baseVersion 比当前版本还新时才拦，那才是真的会退版本。
      const normalize = (value) => String(value || '').split('-r')[0].trim();
      const parseVersion = (value) => {
        const m = String(value || '').match(/(\d+)\.(\d+)\.(\d+)-beta\.(\d+)/);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : null;
      };
      const targetVersion = normalize(manifest.baseVersion);
      const currentVersion = app.getVersion();
      if (targetVersion) {
        const target = parseVersion(targetVersion);
        const current = parseVersion(currentVersion);
        if (target && current) {
          const newer = target[0] > current[0]
            || (target[0] === current[0] && target[1] > current[1])
            || (target[0] === current[0] && target[1] === current[1] && target[2] > current[2])
            || (target[0] === current[0] && target[1] === current[1] && target[2] === current[2]
                && target[3] > current[3]);
          if (newer) {
            return {
              ok: false,
              error: '这个更新包要求至少 ' + targetVersion + '，当前是 ' + currentVersion
                + '。包比你的版本新，装上会把旧文件盖回去，请用当前版本的包或完整安装包。',
              version: manifest.version,
              baseVersion: manifest.baseVersion,
              currentVersion,
            };
          }
        } else if (targetVersion !== currentVersion) {
          // 版本号格式认不出来时保守处理：只允许相等
          return {
            ok: false,
            error: '这个更新包对应 ' + targetVersion + '，当前是 ' + currentVersion + '。',
            version: manifest.version,
            baseVersion: manifest.baseVersion,
            currentVersion,
          };
        }
      }
      return {
        ok: true,
        installRoot,
        version: manifest.version,
        baseVersion: manifest.baseVersion,
        createdAt: manifest.createdAt,
        fileCount: manifest.files.length,
        replaceCount: plan.replace.length,
        replaceBytes: plan.replaceBytes,
        totalBytes: plan.totalBytes,
        removeCount: plan.remove.length,
        upToDate: plan.upToDate,
        files: plan.replace.slice(0, 40).map((item) => ({ path: item.path, size: item.size })),
        removeFiles: plan.remove.slice(0, 40)
      };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ensureBreezeServer();

  ipcMain.handle('updater-apply', async (event, zipPath) => {
    const installRoot = path.dirname(app.getPath('exe'));
    let backupRoot = UPDATER_BACKUP_ROOT();
    // 先干掉后端进程。soundbot-backend.exe 常驻，是最常见的占用源；
    // 不杀就会走「留 .updating 等下次启动」那条路，用户看到「更新成功」
    // 却还是旧版本（M14：公司电脑连装三次都没落地）。
    // 这里不是 stopBackend()，而是直接 taskkill —— 必须同样置「主动停止」标志，
    // 否则退出码 1 会被记成「后端崩溃」。Gitee #IL0ADQ / #IL0AG2 那几条就是这么来的：
    // 后端正在加载 BertModel（启动预热），更新把它 kill 了，报告里就成了崩溃。
    backendStopping = true;
    try {
      const { execSync } = require('child_process');
      execSync('taskkill /F /IM soundbot-backend.exe /T', { stdio: 'ignore', windowsHide: true });
      await new Promise((resolve) => setTimeout(resolve, 1200));
    } catch (_) { /* 本来就没在跑 */ }
    // 更新流程跑完后如果有需要，新的启动会再把它置 false（startBackend 里复位）
    setTimeout(() => { backendStopping = false; }, 5000);
    try {
      const result = await updaterApply.apply(zipPath, installRoot, backupRoot);
      if (result && result.needsRestart) {
        // app.asar / soundbot-backend.exe 正在被占用：留 .updating，等退出后换。
        // 审计 H01：以前这里 spawn 完就在 1.5 秒后 app.exit(0)，用户什么都看不到 ——
        // 现在只把脚本准备好，退不退出交给渲染层的「立即重启 / 稍后重启」。
        updaterApply.schedulePendingSwap(installRoot, process.execPath);
        const pendingBat = path.join(installRoot, '.finish-update.cmd');
        if (!fsSync.existsSync(pendingBat)) {
          return {
            ...result, ok: false,
            error: '有 ' + result.pendingCount + ' 个文件被占用，替换脚本没有生成，请完全退出程序后重装更新包',
          };
        }
        updateLog(installRoot, '待替换文件 ' + result.pendingCount + ' 个，替换脚本已生成，等待用户选择重启时机');
        return { ...result, pendingSwapReady: true };
      }
      updateLog(installRoot, '更新已全部落地（替换 ' + (result.replaced || 0) + ' 个，删除 ' + (result.removed || 0) + ' 个）');
      return result;
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  // ===== 崩溃记录（本地聚类 + 一键复制/反馈，零联网） =====
  process.on('unhandledRejection', (reason) => {
    recordCrash('unhandledRejection', reason);
  });
  // ===== 审计 R01/R02：渲染进程崩溃恢复 + 内存监控 =====
  // 主窗口是 transparent:true，渲染进程一崩就没有任何内容可画，整窗透明透出桌面。
  // 这里记录崩溃原因、把窗口先涂成不透明、自动重载；5 分钟内连续 3 次则弹窗
  // 让用户选择重启或复制诊断信息，不再无限重载。
  const RENDERER_CRASH_WINDOW_MS = 5 * 60 * 1000;
  const RENDERER_CRASH_LIMIT = 3;
  let rendererCrashTimes = [];
  let lastRendererMemory = [];
  let lastGpuCrashAt = 0;
  let rendererReloadTimer = null;
  let rendererReloadPending = false;

  const readSystemMemory = () => {
    try {
      const info = process.getSystemMemoryInfo();
      return {
        totalMB: Math.round((info.total || 0) / 1024),
        freeMB: Math.round((info.free || 0) / 1024),
        swapTotalMB: Math.round((info.swapTotal || 0) / 1024),
        swapFreeMB: Math.round((info.swapFree || 0) / 1024),
      };
    } catch (_e) {
      return null;
    }
  };

  const readRendererMemory = () => {
    try {
      const metrics = app.getAppMetrics() || [];
      const snapshot = metrics
        .filter((m) => m && (m.type === 'Tab' || m.type === 'Renderer'))
        .map((m) => ({
          pid: m.pid,
          type: m.type,
          workingSetMB: Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024),
          peakWorkingSetMB: Math.round(((m.memory && m.memory.peakWorkingSetSize) || 0) / 1024),
        }));
      if (snapshot.length) lastRendererMemory = snapshot;
      const worst = snapshot.reduce((max, item) => Math.max(max, item.workingSetMB), 0);
      if (worst >= 1536) {
        console.warn('[Memory] 渲染进程内存偏高: ' + JSON.stringify(snapshot));
      }
      return snapshot;
    } catch (_e) {
      return [];
    }
  };
  const memoryTimer = setInterval(readRendererMemory, 30 * 1000);
  if (memoryTimer.unref) memoryTimer.unref();

  const handleRendererCrash = async (details) => {
    const reason = String((details && details.reason) || 'unknown');
    const exitCode = details && details.exitCode != null ? details.exitCode : '';
    const now = Date.now();
    // 已经排了自动重载、还没 reload 时，同一次故障可能重复上报；不计入崩溃次数，
    // 免得把一次 GPU 故障连带出来的重复事件误判成「5 分钟 3 次」弹窗。
    if (rendererReloadPending) {
      console.warn('[Crash] 重载尚未执行，忽略重复的 render-process-gone（reason=' + reason + '）');
      return;
    }
    rendererCrashTimes = rendererCrashTimes.filter((t) => now - t < RENDERER_CRASH_WINDOW_MS);
    rendererCrashTimes.push(now);
    const crashCount = rendererCrashTimes.length;
    let bounds = null;
    try { if (mainWindow && !mainWindow.isDestroyed()) bounds = mainWindow.getBounds(); } catch (_e) { /* 忽略 */ }
    recordCrash(
      'render-process-gone',
      new Error('渲染进程退出 reason=' + reason + ' code=' + exitCode),
      {
        action: 'render-process-gone',
        extra: {
          reason,
          exitCode,
          crashCountInWindow: crashCount,
          windowBounds: bounds,
          rendererMemory: lastRendererMemory,
          systemMemory: readSystemMemory(),
          gpuCrashedAgoMs: lastGpuCrashAt ? (now - lastGpuCrashAt) : null,
        },
      }
    );
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // 先把窗口背景变成不透明深色，避免「透明窗口 + 无渲染」看起来像界面消失了
    try { mainWindow.setBackgroundColor('#0b0c10'); } catch (_e) { /* 忽略 */ }

    if (crashCount >= RENDERER_CRASH_LIMIT) {
      try {
        const choice = await dialog.showMessageBox(mainWindow, {
          type: 'error',
          title: 'EchoMind 界面进程反复崩溃',
          message: '界面进程在 5 分钟内崩溃了 ' + crashCount + ' 次',
          detail: '已停止自动重载。可以复制诊断信息发给开发者，或立即重启软件。',
          buttons: ['重启软件', '复制诊断信息', '取消'],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });
        if (choice.response === 0) {
          app.relaunch();
          app.exit(0);
          return;
        }
        if (choice.response === 1) {
          try {
            const text = crashStore.reportText(app.getPath('userData'), crashMeta());
            clipboard.writeText(text);
            await dialog.showMessageBox(mainWindow, {
              type: 'info', title: '诊断信息已复制',
              message: '诊断信息已复制到剪贴板，可以直接粘贴给开发者。',
              buttons: ['好'],
            });
          } catch (_e) { /* 忽略 */ }
        }
      } catch (_e) { /* 弹窗失败就保持不透明窗口，用户仍可手动关闭 */ }
      return;
    }

    // GPU 进程刚崩过就先等它被 Electron 拉起来再 reload；否则新 renderer 在
    // GPU 还没恢复时初始化，会紧接着再 OOM/崩溃，形成 1 秒内的连环崩。
    const gpuRecentlyCrashed = lastGpuCrashAt && (now - lastGpuCrashAt) < 10000;
    const reloadDelayMs = gpuRecentlyCrashed ? 2500 : 500;
    rendererReloadPending = true;
    if (rendererReloadTimer) clearTimeout(rendererReloadTimer);
    rendererReloadTimer = setTimeout(() => {
      rendererReloadTimer = null;
      rendererReloadPending = false;
      try {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        rendererBridgeReady = false;
        rendererPreloadFailure = null;
        mainWindow.webContents.once('did-finish-load', () => {
          try { mainWindow.setBackgroundColor('#00000000'); } catch (_e) { /* 忽略 */ }
          // 等页面初始化完成再通知刷新列表（页面本身也会重新加载）
          setTimeout(() => {
            try {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('renderer-recovered', { crashCount });
              }
            } catch (_e) { /* 忽略 */ }
          }, 1500);
        });
        mainWindow.webContents.reload();
        console.warn('[Crash] 界面进程崩溃（reason=' + reason + '），已自动重载'
          + (gpuRecentlyCrashed ? '（等待 GPU 恢复后 2.5s）' : ''));
      } catch (error) {
        console.error('[Crash] 自动重载渲染进程失败:', error);
      }
    }, reloadDelayMs);
  };

  app.on('render-process-gone', (_event, webContents, details) => {
    // 渲染层崩溃（白屏）：reason 是 crashed / oom / killed 之类
    const isMainWindow = !!(mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents);
    if (isMainWindow) {
      handleRendererCrash(details).catch((error) => console.error('[Crash] 恢复流程失败:', error));
      return;
    }
    recordCrash('render-process-gone', new Error('渲染进程退出 reason=' + (details && details.reason) + ' code=' + (details && details.exitCode)));
  });
  app.on('child-process-gone', (_event, details) => {
    if (!details) return;
    const type = String(details.type || '');
    const reason = String(details.reason || '');
    // Electron 自己的 Utility/网络/GPU 辅助进程崩了会自己重启，用户完全无感，
    // 记进「崩溃报告」只会淹没真正的问题（Gitee 上那条 Utility/crashed 就是）。
    // 只保留渲染进程（白屏）和 OOM 两类真正影响使用的。
    const matters = type === 'GPU' || reason === 'oom'
      || (type === 'Utility' && reason === 'oom');
    if (!matters && reason !== 'crashed') return;
    if (type === 'Utility' && reason === 'crashed') {
      console.warn('[Crash] Utility 子进程崩溃（Electron 会自行重启，不计入报告）: ' + reason);
      return;
    }
    if (type === 'GPU') lastGpuCrashAt = Date.now();
    recordCrash(
      'child-process-gone',
      new Error('子进程退出 type=' + type + ' reason=' + reason
        + ' code=' + (details.exitCode == null ? '' : details.exitCode)),
      {
        action: 'child-process-gone',
        extra: {
          type,
          reason,
          exitCode: details.exitCode == null ? '' : details.exitCode,
          systemMemory: readSystemMemory(),
        },
      }
    );
  });

  const crashMeta = () => ({
    stamp: currentBuildStamp(),
    version: app.getVersion(),
    os: (() => { try { const os = require('os'); return (os.version ? os.version() : os.release()) + ' ' + process.arch; } catch (_e) { return ''; } })(),
  });
  ipcMain.handle('crash-report:summary', () => {
    try {
      const dir = app.getPath('userData');
      return { ok: true, ...crashStore.summary(dir) };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });
  ipcMain.handle('crash-report:list', () => {
    try {
      return { ok: true, clusters: crashStore.clusters(app.getPath('userData')) };
    } catch (error) {
      return { ok: false, error: error?.message || String(error), clusters: [] };
    }
  });
  ipcMain.handle('crash-report:text', () => {
    try {
      return { ok: true, text: crashStore.reportText(app.getPath('userData'), crashMeta()) };
    } catch (error) {
      return { ok: false, error: error?.message || String(error), text: '' };
    }
  });
  ipcMain.handle('crash-report:clear', () => {
    try {
      return { ok: crashStore.clear(app.getPath('userData')) };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });
  // 一键反馈：报告进剪贴板 + 打开新建 issue 页（内容由用户自己粘贴发送）
  ipcMain.handle('crash-report:submit', async () => {
    try {
      const text = crashStore.reportText(app.getPath('userData'), crashMeta());
      const { clipboard, shell } = require('electron');
      clipboard.writeText(text);
      const summary = crashStore.summary(app.getPath('userData'));
      const title = encodeURIComponent('[崩溃] ' + (crashMeta().stamp || '') + ' ' + summary.kinds + ' 类 / ' + summary.total + ' 次');
      shell.openExternal('https://gitee.com/bastzber/echomind-updates/issues/new?issue[title]=' + title);
      return { ok: true, copied: true };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  // ===== 诊断包 =====
  // 用户报问题时让他点一下，把这个 zip 发过来：日志尾巴、库状态、脱敏配置、环境信息。
  // 不偷偷上传任何东西，包留在本机，用户自己决定发给谁。
  ipcMain.handle('diagnostics-bundle', async () => {
    const os = require('os');
    const fsPromises = fsSync.promises;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const userData = app.getPath('userData');
    const logDir = path.join(userData, 'logs');
    const baseDir = (() => {
      try { return app.getPath('desktop'); } catch (_e) { return app.getPath('documents'); }
    })();
    const outDir = path.join(baseDir, 'EchoMind-诊断包');
    const tmpDir = path.join(os.tmpdir(), 'echomind-diag-' + Date.now());

    // 日志里的中文有两套来源：Electron 主进程写 UTF-8，Python 后端写 GBK（控制台默认）。
    // 一律按 UTF-8 读会把后端那些行读成「鍠濆僵」这种乱码，所以先严格试 UTF-8，
    // 出现替换字符（U+FFFD）就改用 GB18030 重新解码。
    const decodeLog = (buf) => {
      const utf8 = buf.toString('utf8');
      if (!utf8.includes('\uFFFD')) return utf8;
      try {
        return new TextDecoder('gb18030').decode(buf);
      } catch (_e) {
        return utf8;
      }
    };
    const tail = (file, bytes) => {
      try {
        const stat = fsSync.statSync(file);
        const start = Math.max(0, stat.size - bytes);
        const fd = fsSync.openSync(file, 'r');
        const buf = Buffer.alloc(stat.size - start);
        fsSync.readSync(fd, buf, 0, buf.length, start);
        fsSync.closeSync(fd);
        return decodeLog(buf);
      } catch (_e) { return ''; }
    };
    // 审计 P02：隐私政策写着「绝对路径替换为 <path>」，以前只替换了用户名。
    // 结果是诊断包里带着 X:\医院\…\样音\42号原音.wav 这种客户信息。
    const redact = (text) => {
      const user = (() => { try { return os.userInfo().username; } catch (_e) { return ''; } })();
      let out = String(text || '');
      if (user) out = out.split(user).join('<user>');
      // 先处理盘符路径（保留扩展名，方便看是什么格式出错）
      out = out.replace(/[A-Za-z]:\\[^\s"'<>|,;]*/g, '<path>');
      // UNC 路径 \\server\share\...
      out = out.replace(/\\\\[^\s"'<>|,;]+/g, '<path>');
      out = out.replace(/("?(?:api[_-]?key|token|secret|password|passwd)"?\s*[:=]\s*)"[^"]*"/gi, '$1"***"');
      return out;
    };

    try {
      await fsPromises.mkdir(tmpDir, { recursive: true });
      await fsPromises.mkdir(outDir, { recursive: true });

      // 1) 日志：主进程日志 + 当天后端日志，各取尾部 2MB
      const logFiles = [];
      try {
        for (const name of fsSync.readdirSync(logDir)) {
          const full = path.join(logDir, name);
          const stat = fsSync.statSync(full);
          if (stat.isFile() && /\.log(\.1)?$/.test(name)) logFiles.push({ name, full, mtime: stat.mtimeMs });
        }
      } catch (_e) { /* 没有日志目录也照打 */ }
      logFiles.sort((a, b) => b.mtime - a.mtime);
      for (const item of logFiles.slice(0, 3)) {
        await fsPromises.writeFile(path.join(tmpDir, item.name.replace(/[^\w.-]/g, '_')), redact(tail(item.full, 2 * 1024 * 1024)), 'utf8');
      }

      // 2) 最近错误单独抽一份
      const errLines = [];
      for (const item of logFiles.slice(0, 2)) {
        const text = tail(item.full, 1024 * 1024);
        for (const line of text.split(/\r?\n/)) {
          if (/\b(ERROR|WARN|Traceback|Exception)\b/.test(line)) errLines.push(line);
        }
      }
      await fsPromises.writeFile(
        path.join(tmpDir, 'errors.txt'),
        redact(errLines.slice(-50).join('\n')) || '（最近没有 ERROR/WARN，挺好的）',
        'utf8'
      );

      // 3) 库状态：走体检接口（只算数）
      const pid = activeProjectId || '';
      let doctor = null;
      try {
        doctor = await requestBackendJson(`${apiBaseUrl}/maintenance/doctor?project_id=${encodeURIComponent(pid)}`, { timeoutMs: 60000 });
      } catch (error) {
        doctor = { error: String(error?.message || error) };
      }
      await fsPromises.writeFile(path.join(tmpDir, 'library.json'), JSON.stringify(doctor, null, 2), 'utf8');

      // 4) 脱敏配置
      const settings = {};
      for (const name of ['delivery.json', 'global-search.json', 'settings.json', 'telemetry.json']) {
        try {
          settings[name] = JSON.parse(fsSync.readFileSync(path.join(userData, name), 'utf8'));
        } catch (_e) { /* 没有就算了 */ }
      }
      await fsPromises.writeFile(path.join(tmpDir, 'settings-redacted.json'), redact(JSON.stringify(settings, null, 2)), 'utf8');

      // 5) 环境
      const disks = [];
      try {
        for (const d of ['C:', 'D:', 'E:', 'F:']) {
          try {
            const st = await fsPromises.statfs(d + '\\');
            disks.push({ drive: d, freeGB: Math.round((st.bfree * st.bsize) / 1e9) });
          } catch (_e) { /* 盘不存在 */ }
        }
      } catch (_e) { /* ignore */ }
      const env = {
        buildStamp: (() => { try { return require(__dirname + '/package.json').buildStamp || ''; } catch (_e) { return ''; } })(),
        appVersion: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        os: os.version ? os.version() : os.release(),
        arch: process.arch,
        cpus: os.cpus().length,
        totalMemGB: Math.round(os.totalmem() / 1e9),
        freeMemGB: Math.round(os.freemem() / 1e9),
        uptimeMin: Math.round(process.uptime() / 60),
        appPath: app.getAppPath(),
        userData,
        backendPort,
        activeProjectId,
        disks,
      };
      await fsPromises.writeFile(path.join(tmpDir, 'environment.json'), redact(JSON.stringify(env, null, 2)), 'utf8');

      // 6) 打包（用系统 Compress-Archive，不引依赖，也不弹窗）
      const zipPath = path.join(outDir, `EchoMind-诊断包-${stamp}.zip`);
      const ps = [`Compress-Archive -Path '${tmpDir}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`].join(';');
      await new Promise((resolve, reject) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
          windowsHide: true,
        });
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('压缩失败，退出码 ' + code))));
      });
      try { await fsPromises.rm(tmpDir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
      return { ok: true, path: zipPath, sizeMB: Math.round(fsSync.statSync(zipPath).size / 1048576 * 10) / 10 };
    } catch (error) {
      try { await fsPromises.rm(tmpDir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('updater-restart', async () => {
    const installRoot = path.dirname(app.getPath('exe'));
    // 有待替换文件时，必须先起替换脚本再退出：脚本负责换文件 + 重新启动。
    // 直接 app.relaunch() 只会重新跑旧版本（审计 H01/H03）。
    const marker = path.join(installRoot, '.update-pending.json');
    if (fsSync.existsSync(marker)) {
      const launched = spawnSwapHelper(installRoot, 'user-restart');
      if (!launched) {
        return { ok: false, error: '替换脚本启动失败，请完全退出程序后手动安装更新包' };
      }
      setTimeout(() => { try { app.exit(0); } catch (_) { } }, 300);
      return { ok: true, pendingSwap: true };
    }
    app.relaunch();
    app.exit(0);
    return { ok: true };
  });

  ipcMain.handle('updater-download', async (event, url, options = {}) => {
    try {
      const target = path.join(app.getPath('temp'), 'echomind-update-' + Date.now() + '.zip');
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok || !response.body) {
        return { ok: false, error: '下载失败: HTTP ' + response.status };
      }
      const total = Number(response.headers.get('content-length') || 0);
      const fileStream = fsSync.createWriteStream(target);
      let received = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (!fileStream.write(Buffer.from(value))) {
          await new Promise((resolve) => fileStream.once('drain', resolve));
        }
        if (total) {
          event.sender.send('updater-progress', {
            received, total, percent: Math.round((received / total) * 100)
          });
        }
      }
      await new Promise((resolve) => fileStream.end(resolve));
      return { ok: true, zipPath: target, size: received };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('app-version', () => app.getVersion());

  ipcMain.handle('check-update', async () => {
    const current = app.getVersion();
    const result = { ok: false, current, hasUpdate: false, latest: null, error: '' };
    try {
      const raw = await fetchUpdateFeed();
      if (!raw) {
        result.error = '更新信息源不可用（可能没联网）';
        return result;
      }
      const { normalizeFeed, isNewer } = require('./lib/update-feed');
      const latest = normalizeFeed(raw);
      result.ok = true;
      result.latest = latest;
      result.hasUpdate = isNewer(latest.version, current);
      return result;
    } catch (error) {
      result.error = (error && error.message) || '检查更新失败';
      return result;
    }
  });

  // ===== 匿名使用统计 =====
  // 只上报「启动次数 / 当天启动 / 版本 / 平台 / 首次安装」这几个计数，
  // 不带安装 ID、路径、文件名等任何能定位个人的信息；设置里可以关。
  const telemetryFile = () => path.join(app.getPath('userData'), 'telemetry.json');

  function readTelemetryState() {
    try {
      return JSON.parse(fs.readFileSync(telemetryFile(), 'utf8'));
    } catch (_error) {
      return {};
    }
  }

  function writeTelemetryState(state) {
    try {
      fs.mkdirSync(path.dirname(telemetryFile()), { recursive: true });
      fs.writeFileSync(telemetryFile(), JSON.stringify(state, null, 2), 'utf8');
    } catch (_error) {
      // 写不进去就算了，统计不能影响使用
    }
  }

  let telemetrySent = false;

  async function telemetryTick() {
    if (telemetrySent) return;
    telemetrySent = true;
    try {
      const { buildPings, normalizeState } = require('./lib/telemetry');
      const state = normalizeState(readTelemetryState());
      if (!state.enabled) return;
      const firstRun = !state.firstRunDone;
      const urls = buildPings({ version: app.getVersion(), platform: process.platform, firstRun });
      for (const url of urls) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        try {
          await fetch(url, { signal: controller.signal });
        } catch (_error) {
          // 没网也不影响，接着打下一个
        } finally {
          clearTimeout(timer);
        }
      }
      writeTelemetryState({
        ...state,
        firstRunDone: true,
        createdAt: state.createdAt || new Date().toISOString()
      });
    } catch (_error) {
      // 统计永远不抛错
    }
  }

  app.whenReady().then(() => {
    // 审计 P01：只有用户明确同意过（state.enabled && consentAt）才会执行；
    // telemetryTick 内部还会再判一次，双保险。
    const state = require('./lib/telemetry').normalizeState(readTelemetryState());
    if (state.enabled) setTimeout(telemetryTick, 8000);
  });

  // 上一次更新没替换成功（app.asar 被占用 / 脚本没跑起来）：这次启动先把它做完。
  // 放在窗口出来之前 —— 反正马上要退出，别让用户看到一个半截的界面（审计 H03）。
  app.whenReady().then(() => {
    if (resumePendingUpdateOnStartup()) {
      console.log('[Updater] 接管未完成的更新，正在退出以便替换文件…');
    }
  });

  ipcMain.handle('telemetry-get', () => {
    const { normalizeState } = require('./lib/telemetry');
    return { success: true, ...normalizeState(readTelemetryState()) };
  });

  // 明确记录「用户做的决定」：开启时写 consentAt，关闭时清掉 —— 这是同意证明。
  ipcMain.handle('telemetry-consent', (_event, enabled) => {
    const { normalizeState } = require('./lib/telemetry');
    const state = normalizeState(readTelemetryState());
    writeTelemetryState({
      ...state,
      enabled: enabled === true,
      consentAt: enabled === true ? new Date().toISOString() : '',
      createdAt: state.createdAt || new Date().toISOString(),
    });
    return { success: true, enabled: enabled === true };
  });

  ipcMain.handle('telemetry-set', (_event, enabled) => {
    const { normalizeState } = require('./lib/telemetry');
    const state = normalizeState(readTelemetryState());
    // 默认关闭：只有明确传 true 才开；开启时写 consentAt 作为同意记录。
    const next = {
      ...state,
      enabled: enabled === true,
      consentAt: enabled === true ? (state.consentAt || new Date().toISOString()) : '',
    };
    writeTelemetryState(next);
    return { success: true, enabled: next.enabled, consentAt: next.consentAt };
  });

  ipcMain.handle('open-external', async (_event, url) => {
    try {
      const target = String(url || '');
      if (!/^https?:\/\//i.test(target)) {
        return { success: false, error: '只允许打开 http(s) 链接' };
      }
      await shell.openExternal(target);
      return { success: true };
    } catch (error) {
      return { success: false, error: (error && error.message) || '打开失败' };
    }
  });
  ipcMain.handle('check-full-disk-access', async () => {
    if (process.platform !== 'darwin') {
      return true;
    }

    try {
      fs.readdirSync(app.getPath('documents'));
      return true;
    } catch (error) {
      return false;
    }
  });
  ipcMain.handle('open-privacy-settings', async () => {
    if (process.platform !== 'darwin') {
      return { success: false, error: '仅支持 macOS' };
    }

    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
    return { success: true };
  });

  function toImportFileInfo(filePath) {
    const stats = fs.statSync(filePath);
    const extension = path.extname(filePath).toLowerCase();

    return {
      path: filePath,
      name: path.basename(filePath),
      size: stats.size,
      type: extension,
      lastModified: stats.mtimeMs
    };
  }

  ipcMain.handle('file-import', async (event, action, payload) => {
    try {
      switch (action) {
        case 'select-audio': {
          const result = await showOwnedOpenDialog(event, {
            ...payload,
            properties: ['openFile', 'multiSelections'],
            filters: [
              { name: 'Audio Files', extensions: supportedAudioFilterExtensions }
            ]
          });

          if (result.canceled) {
            return { success: false, canceled: true, filePaths: [] };
          }

          const files = (result.filePaths || [])
            .filter((filePath) => supportedAudioExtensions.has(path.extname(filePath).toLowerCase()))
            .filter((filePath) => fs.existsSync(filePath))
            .map(toImportFileInfo);

          return {
            success: true,
            canceled: false,
            filePaths: result.filePaths || [],
            files
          };
        }
        case 'select-folder': {
          const result = await showOwnedOpenDialog(event, {
            ...payload,
            properties: ['openDirectory']
          });

          if (result.canceled) {
            return { success: false, canceled: true, filePaths: [] };
          }

          const folder = (result.filePaths || [])[0] || '';
          return {
            success: Boolean(folder),
            canceled: false,
            filePaths: result.filePaths || [],
            folder
          };
        }
        case 'handle-drop':
          return {
            success: true,
            files: (payload || [])
              .filter((filePath) => typeof filePath === 'string' && fs.existsSync(filePath))
              .map(toImportFileInfo)
          };
        case 'get-info': {
          if (!payload || !fs.existsSync(payload)) {
            return { success: false, error: '文件不存在' };
          }

          const stats = fs.statSync(payload);
          return {
            success: true,
            path: payload,
            name: path.basename(payload),
            size: stats.size,
            isDirectory: stats.isDirectory(),
            extension: path.extname(payload).toLowerCase()
          };
        }
        case 'validate-type': {
          const extension = path.extname(payload || '').toLowerCase();
          return {
            success: true,
            valid: supportedAudioExtensions.has(extension),
            extension
          };
        }
        case 'mascot-load': {
          try {
            const file = path.join(app.getPath('userData'), 'mascot.png');
            if (!fs.existsSync(file)) return { success: true, image: null };
            const buf = fs.readFileSync(file);
            if (buf.length > 4 * 1024 * 1024) return { success: false, error: '图片过大（>4MB）' };
            return { success: true, image: 'data:image/png;base64,' + buf.toString('base64') };
          } catch (error) {
            return { success: false, error: error?.message || String(error) };
          }
        }
        case 'mascot-pick': {
          try {
            const result = await dialog.showOpenDialog(mainWindow, {
              title: '选择吉祥物图片',
              filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
              properties: ['openFile'],
            });
            if (result.canceled || !result.filePaths?.length) return { success: false, canceled: true };
            const source = result.filePaths[0];
            const target = path.join(app.getPath('userData'), 'mascot.png');
            fs.copyFileSync(source, target);
            const buf = fs.readFileSync(target);
            const ext = path.extname(source).toLowerCase();
            const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : (ext === '.webp' ? 'image/webp' : 'image/png');
            return { success: true, image: 'data:' + mime + ';base64,' + buf.toString('base64') };
          } catch (error) {
            return { success: false, error: error?.message || String(error) };
          }
        }
        case 'trash-files': {
          const list = Array.isArray(payload?.paths) ? payload.paths : [];
          const ok = [], failed = [];
          for (const target of list) {
            try {
              if (!target) { failed.push({ path: target, error: '路径为空' }); continue; }
              // 库根改名后，库里存的旧绝对路径要先重映射到新根，否则一律「文件不存在」
              const resolved = await remapLibraryPath(target);
              if (!resolved) { failed.push({ path: target, error: '文件不存在' }); continue; }
              const realTarget = resolved;
              // 只许删素材库以内的文件：串到别处就是把用户其它资料送进回收站
              try {
                assertInsideRoots(realTarget, await getLibraryRoots());
              } catch (boundaryError) {
                console.warn('[fs-guard] trash-files 拒绝: ' + boundaryError.message);
                failed.push({ path: target, error: boundaryError.message });
                continue;
              }
              await shell.trashItem(realTarget);   // 送系统回收站，可还原
              ok.push(realTarget);
            } catch (error) {
              failed.push({ path: target, error: error?.message || String(error) });
            }
          }
          return { success: failed.length === 0, ok, failed };
        }
        case 'open-folder': {
          const dir = typeof payload === 'string' ? payload : (payload?.dir || payload?.filePath || '');
          if (!dir) return { success: false, error: '目录为空' };
          const exists = fs.existsSync(dir);
          if (!exists) return { success: false, error: '目录不存在: ' + dir };
          const opened = await shell.openPath(dir);
          return opened ? { success: false, error: opened } : { success: true };
        }
        case 'reveal-in-explorer': {
          // 在系统资源管理器中定位文件
          const rawTarget = typeof payload === 'string' ? payload : (payload?.filePath || '');
          const target = (await remapLibraryPath(rawTarget)) || rawTarget;
          console.log('[FileOps] reveal-in-explorer target=', target, 'exists=', fs.existsSync(target));
          if (!target || !fs.existsSync(target)) {
            // 文件没了但目录还在：打开目录，别让用户以为按钮没反应
            const dir = path.dirname(rawTarget || target || '');
            if (dir && fs.existsSync(dir)) {
              console.log('[FileOps] 文件不存在，改开所在目录:', dir);
              const opened = await shell.openPath(dir);
              return opened ? { success: false, error: opened } : { success: true, fallback: 'opened-dir', missing: true };
            }
            return { success: false, error: '文件不存在' };
          }
          try {
            shell.showItemInFolder(target);
            return { success: true };
          } catch (revealError) {
            // 降级：直接打开所在文件夹
            try {
              shell.openPath(path.dirname(target));
              return { success: true, fallback: true };
            } catch (openError) {
              return { success: false, error: `无法打开资源管理器: ${openError?.message || openError}` };
            }
          }
        }
        case 'copy-file-clipboard': {
          // 将文件复制到系统剪贴板（支持在资源管理器中直接粘贴）
          const target = typeof payload === 'string' ? payload : (payload?.filePath || '');
          console.log('[FileOps] copy-file-clipboard target=', target, 'exists=', fs.existsSync(target));
          if (!target || !fs.existsSync(target)) {
            return { success: false, error: '文件不存在' };
          }
          try {
            // 先试 Electron 原生 clipboard：进程内调用，几毫秒出结果。
            // 以前一律起 powershell.exe -STA，每次 200~500ms，连点几次就明显卡。
            try {
              const { clipboard } = require('electron');
              if (clipboard && typeof clipboard.writeBuffer === 'function') {
                // CF_HDROP（15）的缓冲区格式：DROPFILES 头 + UTF-16 路径 + 双 NUL
                const headerSize = 20;
                const fileList = Buffer.from(target + '\u0000\u0000', 'utf16le');
                const dropfiles = Buffer.alloc(headerSize + fileList.length);
                dropfiles.writeUInt32LE(headerSize, 0);   // pFiles 偏移
                dropfiles.writeUInt32LE(0, 4);            // pt.x
                dropfiles.writeUInt32LE(0, 8);            // pt.y
                dropfiles.writeUInt32LE(0, 12);           // fNC
                dropfiles.writeUInt32LE(1, 16);           // fWide = 1（UTF-16）
                fileList.copy(dropfiles, headerSize);
                clipboard.writeBuffer('CF_HDROP', dropfiles);
                if (clipboard.availableFormats().includes('FileNameW')) {
                  return { success: true, method: 'clipboard-native' };
                }
              }
            } catch (nativeClipboardError) {
              console.warn('[FileOps] 原生剪贴板失败，回退 powershell:', nativeClipboardError?.message);
            }
            // 兜底：Windows 原生 CF_HDROP via System.Windows.Forms.SetFileDropList，
            // 与资源管理器 100% 兼容（含中文路径）。
            // -STA 线程为剪贴板访问所必需；-EncodedCommand 避免中文编码问题。
            const escaped = target.replace(/'/g, "''");
            const psScript = [
              'Add-Type -AssemblyName System.Windows.Forms',
              "$c = New-Object System.Collections.Specialized.StringCollection",
              `$c.AddRange(@('${escaped}'))`,
              '[System.Windows.Forms.Clipboard]::SetFileDropList($c)',
              "Write-Output ('CF_HDROP=' + [System.Windows.Forms.Clipboard]::ContainsFileDropList())"
            ].join('; ');
            const psBase64 = Buffer.from(psScript, 'utf16le').toString('base64');
            let verify = '';
            await new Promise((resolve, reject) => {
              execFile('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', psBase64], { timeout: 15000 }, (err, stdout, stderr) => {
                if (stdout) verify = stdout.toString().trim();
                if (err) reject(new Error((stderr || err.message).toString().trim() || err.message));
                else resolve();
              });
            });
            console.log('[FileOps] SetFileDropList done, verify=', verify);
            return { success: true, method: 'cf_hdrop', verify };
          } catch (psError) {
            console.error('[FileOps] SetFileDropList failed:', psError.message || psError);
            // 降级：Electron clipboard 写入 + 文本路径
            try {
              clipboard.write([{ path: target }]);
              clipboard.write({ text: target });
              return { success: true, method: 'fallback' };
            } catch (clipError) {
              return { success: false, error: `无法写入剪贴板: ${clipError?.message || clipError}` };
            }
          }
        }
        case 'rename-on-disk': {
          // 磁盘重命名 + 后端同步数据库记录
          const oldPath = payload?.oldPath || '';
          const newName = payload?.newName || '';
          if (!oldPath || !newName || !fs.existsSync(oldPath)) {
            return { success: false, error: '源文件不存在' };
          }
          // newName 只当文件名用：拒绝 ../ 和路径分隔符，避免改名成「跳出当前目录」
          const baseName = path.basename(String(newName));
          if (!baseName || baseName === '.' || baseName === '..' || /[\\/]/.test(String(newName))) {
            return { success: false, error: '新文件名不合法' };
          }
          let safeOld;
          try {
            safeOld = assertInsideRoots(oldPath, await getLibraryRoots());
          } catch (boundaryError) {
            console.warn('[fs-guard] rename-on-disk 拒绝: ' + boundaryError.message);
            return { success: false, error: boundaryError.message, code: boundaryError.code };
          }
          const dir = path.dirname(safeOld);
          const newPath = path.join(dir, baseName);
          if (fs.existsSync(newPath)) {
            return { success: false, error: '目标文件名已存在' };
          }
          fs.renameSync(oldPath, newPath);
          try {
            const encodedOld = encodeURIComponent(oldPath);
            await requestBackendJson(`${apiBaseUrl}/db/file/${encodedOld}/rename`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ new_name: newName })
            });
          } catch (backendError) {
            // 后端同步失败时回滚磁盘重命名
            try { fs.renameSync(newPath, oldPath); } catch (_) {}
            return { success: false, error: `数据库同步失败: ${backendError?.message || ''}` };
          }
          return { success: true, newPath };
        }
        default:
          return { success: false, error: `未知文件导入操作: ${action}` };
      }
    } catch (error) {
      const code = error?.code || 'FILE_IMPORT_FAILED';
      const message = error?.message || '文件导入操作失败';
      console.error('[FileImport] IPC action failed:', { action, code, message });
      return {
        success: false,
        error: message,
        code,
        retryable: code === 'DIALOG_BUSY',
        details: { action }
      };
    }
  });

  // ==================== 全局搜索小窗：两条拖拽导出管线 ====================
  // 共用「临时裁切目录」（设置里能指到剪辑工程的音效文件夹）：
  //   clip —— 波形条拖出去：只导选区那一段，WAV，命名 <原名>_<起>-<止>.wav
  //   copy —— 列表行拖出去：原格式原名拷一份，绝不把库里的源路径甩给外部软件
  // 铁律：不覆盖已有文件、不删任何文件。同名同大小直接复用，同名不同内容另起 (2)。

  const CLIP_STEM_LIMIT = 80;

  function sanitizeClipStem(raw) {
    const base = String(raw || '').replace(/\.(wav|mp3|ogg|flac|aif|aiff|m4a|aac|wma|opus)$/i, '');
    const cleaned = base
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/[\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return (cleaned || 'clip').slice(0, CLIP_STEM_LIMIT);
  }

  async function resolveClipDir() {
    const payload = await requestBackendJson(`${apiBaseUrl}/config/temp-dir`, { timeoutMs: 15000 });
    const dir = String(payload?.temp_dir || '');
    if (!dir) throw new Error('拿不到临时裁切目录');
    await fs.promises.mkdir(dir, { recursive: true });
    return dir;
  }

  async function fileSizeOrNull(target) {
    try {
      const st = await fs.promises.stat(target);
      return st.isFile() ? st.size : null;
    } catch (_error) {
      return null;
    }
  }

  // 波形条拖拽：裁一段（选区）或整条，落地成全字节 WAV
  ipcMain.handle('global-search:prepare-clip', async (_event, payload = {}) => {
    try {
      const srcPath = String(payload.path || '');
      const start = Number(payload.start);
      const end = Number(payload.end);
      if (!srcPath || !fs.existsSync(srcPath)) return { ok: false, error: '源文件不存在' };
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        return { ok: false, error: '裁切范围不对' };
      }
      const dir = await resolveClipDir();
      const stem = sanitizeClipStem(payload.filename || path.basename(srcPath));
      const target = path.join(dir, `${stem}_${start.toFixed(2)}-${end.toFixed(2)}.wav`);
      // 同名且不是空壳 = 同一段早裁过，直接复用，省一次重新编码
      const existing = await fileSizeOrNull(target);
      if (existing !== null && existing > 44) return { ok: true, file: target, reused: true };
      const result = await requestBackendJson(`${backendOrigin}/api/export/clip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // temp_file 必须显式 false：schema 里它默认 true，一旦走 temp 分支
        // 后端就自己起 clip_<时间戳>_<随机>.wav 的名字，把我们传的 output 整个忽略掉。
        body: JSON.stringify({ path: srcPath, start, end, output: target, temp_file: false }),
        timeoutMs: 180000
      });
      if (!result?.success || !result.output_path) {
        return { ok: false, error: result?.message || '裁切失败' };
      }
      return { ok: true, file: result.output_path, reused: false };
    } catch (error) {
      console.error('[GlobalSearch] 裁切导出失败:', error);
      return { ok: false, error: error?.message || '裁切失败' };
    }
  });

  // 列表行拖拽：原格式原样拷一份，名字不动，方便 PR 里认
  ipcMain.handle('global-search:prepare-copy', async (_event, payload = {}) => {
    try {
      const srcPath = String(payload.path || '');
      if (!srcPath) return { ok: false, error: '源文件不存在' };
      const srcStat = await fs.promises.stat(srcPath);
      if (!srcStat.isFile()) return { ok: false, error: '源文件不存在' };
      const dir = await resolveClipDir();
      const baseName = path.basename(srcPath);
      const target = path.join(dir, baseName);
      const existing = await fileSizeOrNull(target);
      if (existing !== null && existing === srcStat.size) {
        return { ok: true, file: target, reused: true };
      }
      // 同名但内容不同：不覆盖用户手里的东西，另起一个序号
      let finalTarget = target;
      const ext = path.extname(baseName);
      const stem = path.basename(baseName, ext);
      for (let i = 2; fs.existsSync(finalTarget) && i < 1000; i += 1) {
        finalTarget = path.join(dir, `${stem} (${i})${ext}`);
      }
      await fs.promises.copyFile(srcPath, finalTarget);
      return { ok: true, file: finalTarget, reused: false };
    } catch (error) {
      console.error('[GlobalSearch] 复制副本失败:', error);
      return { ok: false, error: error?.message || '复制失败' };
    }
  });

  // 拖拽文件
  ipcMain.handle('start-drag', async (event, payload) => {
    try {
      // 兼容老调用方：直接传字符串路径也算
      const filePath = typeof payload === 'string'
        ? payload
        : String(payload?.filePath || '');
      const iconDataUrl = (payload && typeof payload === 'object' && payload.iconDataUrl)
        ? String(payload.iconDataUrl)
        : '';

      if (!filePath || !fs.existsSync(filePath)) {
        return { success: false, error: '文件不存在' };
      }

      // 拖影：渲染层把这条音频的波形画成小 PNG 传过来，拖起来看到的就是那条波形。
      // 传空的时候 Windows 会用文件关联图标 —— 那正好是软件 logo，所以要自己画。
      let dragIcon = null;
      // startDrag 的 icon 参数是必需的：传空 Electron 直接抛
      // "'icon' parameter is required"（诊断包里出现过 5 次），拖拽就哑了。
      // 用一个 1x1 的透明 PNG 兜底，保证永远有值。
      const blankIcon = () => nativeImage.createFromDataURL(
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
      );
      if (iconDataUrl.startsWith('data:image/')) {
        try {
          const img = nativeImage.createFromDataURL(iconDataUrl);
          if (img && !img.isEmpty()) dragIcon = img;
        } catch (iconError) {
          console.warn('[Drag] 拖影图解析失败，退回默认:', iconError?.message || iconError);
        }
      }

      // 用发起方的 webContents：全局搜索小窗拖出去的 OLE 拖拽要挂在小窗自己的 HWND 上
      const source = (event && event.sender) ? event.sender : mainWindow.webContents;
      // 拖起来的时候把来源窗口调淡，好让用户看清 PR 里的落点（小窗是 alwaysOnTop 的）
      const sourceWindow = BrowserWindow.fromWebContents(source) || mainWindow;
      const dim = () => {
        try {
          if (sourceWindow && !sourceWindow.isDestroyed() && sourceWindow.setOpacity) {
            sourceWindow.setOpacity(0.35);
          }
        } catch (_error) { /* 忽略 */ }
      };
      const undim = () => {
        try {
          if (sourceWindow && !sourceWindow.isDestroyed() && sourceWindow.setOpacity) {
            sourceWindow.setOpacity(1);
          }
        } catch (_error) { /* 忽略 */ }
      };
      dim();
      // 兜底：OLE 拖拽的返回时机在 Windows 上不稳，6 秒后无条件恢复
      const restoreTimer = setTimeout(undim, 6000);
      try {
        if (dragIcon) {
          source.startDrag({ file: filePath, icon: dragIcon });
        } else {
          // 没有缩略图（波形还没拿到）时先带小图标，别退回软件 logo
          const fallbackIcon = path.join(__dirname, 'assets', 'audio-icon-drag.png');
          if (fs.existsSync(fallbackIcon)) {
            source.startDrag({ file: filePath, icon: fallbackIcon });
          } else {
            source.startDrag({ file: filePath, icon: blankIcon() });
          }
        }
      } finally {
        clearTimeout(restoreTimer);
        undim();
      }

      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

}

// ==================== 应用生命周期 ====================

// 创建启动窗口（显示加载状态）
let splashWindow = null;

function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 400,
    height: 240,
    frame: false,
    alwaysOnTop: true,
    // 透明 + 自绘圆角，和主窗口同一套观感（Win10 没有系统圆角）
    transparent: true,
    hasShadow: false,
    resizable: false,
    backgroundColor: '#00000000',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });

  splashWindow.loadFile(path.join(__dirname, 'splash.html'));
  splashWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl.startsWith('soundbot-action://open-logs')) {
      event.preventDefault();
      shell.openPath(app.getPath('logs')).then((error) => {
        if (error) console.error('[Splash] Failed to open log directory:', error);
      });
    }
  });
  splashWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  splashWindow.webContents.once('did-finish-load', () => {
    applySplashState();
  });
  return splashWindow;
}

function applySplashState() {
  if (!splashWindow || splashWindow.isDestroyed() || splashWindow.webContents.isLoading()) return;
  const payload = JSON.stringify(pendingSplashState);
  splashWindow.webContents.executeJavaScript(
    `window.setSoundBotSplashStatus(${payload})`
  ).catch(() => {});
}

// 更新启动窗口状态
function updateSplashStatus(status, progress, isError = false) {
  pendingSplashState = {
    status: String(status || ''),
    progress: String(progress || ''),
    isError: Boolean(isError)
  };
  applySplashState();
}

// 关闭启动窗口
function closeSplashWindow() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
    splashWindow = null;
  }
}

app.whenReady().then(async () => {
  initializeMainLogging();
  registerAudioProtocol();
  installBackendAuthHeader();
  await primeSafeStorageStatus();
  await reconcileAutostartOnStartup();

  // 开机自启：延后 8 秒再干活，别和系统启动高峰抢磁盘；界面直接进托盘
  const launchedByAutostart = process.argv.includes('--autostart');
  const startedHidden = launchedByAutostart || process.argv.includes('--hidden');
  startedHiddenFlag = startedHidden;
  if (launchedByAutostart) {
    await new Promise((resolve) => setTimeout(resolve, AUTOSTART_DELAY_MS));
  }

  // 创建启动窗口（静默启动时不要弹启动动画）
  if (!startedHidden) createSplashWindow();
  
  // 先启动后端
  updateSplashStatus('正在启动后端服务...', '检查模型文件');
  const result = await ensureBackendStarted();
  
  if (!result.success) {
    console.error('[App] Backend startup failed:', result.error);
    updateSplashStatus(
      '启动失败',
      `${result.error || '未知错误'} · 点「打开日志」看后端输出，重开程序可再试`,
      true
    );
    return;
  }
  
  updateSplashStatus('服务已就绪', '正在加载界面...');
  
  // 后端启动成功后再创建主窗口
  createWindow();

  // 投递：后台每 5 秒看一下有没有开着的剪辑工程（窗口标题 → .prproj → 音频目录）。
  // 拖拽瞬间只读缓存，绝不现场解析（D06）。
  try { delivery.startWatcher(); } catch (error) {
    console.warn('[Delivery] 检测器启动失败:', error.message);
  }

  // 全局搜索热键：在别的软件里也能呼出
  try {
    const shortcutState = globalSearch.init(mainWindow);
    if (!shortcutState.ok) {
      console.warn('[GlobalSearch] 热键未注册:', shortcutState.message);
    }
  } catch (error) {
    console.warn('[GlobalSearch] 初始化失败:', error.message);
  }
  
  // 启动窗关闭与主窗口显示已移到 createWindow() 内（ready-to-show + did-finish-load 双入口）
});

app.on('before-quit', () => {
  isQuitting = true;
  try { globalSearch.dispose(); } catch (_e) { /* 退出时忽略 */ }
  try { delivery.stopWatcher(); } catch (_e) { /* 退出时忽略 */ }
  // 退出时一定带走后端，否则下次启动会再起一个，多个后端抢同一个数据库
  if (backendProcess && backendProcess.exitCode === null) {
    try { backendProcess.kill(); } catch (error) { console.warn('[Backend] kill on quit failed:', error.message); }
    backendProcess = null;
  }
});

app.on('window-all-closed', () => {
  // 托盘常驻时不退出；其余行为沿用 Electron 默认
  if (readWindowPrefs().closeBehavior === 'tray' && !isQuitting) return;
  app.quit();
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  }

  if (!backendProcess) {
    ensureBackendStarted().catch((error) => {
      console.error('[App] Backend restart failed:', error);
    });
  }
});

app.on('before-quit', async (event) => {
  if (quitInProgress) {
    return;
  }
  event.preventDefault();
  quitInProgress = true;
  await stopBackend();
  app.exit(0);
});
