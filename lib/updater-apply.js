'use strict';

/**
 * 增量更新的落地实现（纯 Node，不依赖 Electron）：
 * 读 zip 里的 manifest → 和本地文件比对 → 备份 → 替换 → 校验 → 清理旧文件。
 * 失败会把已替换的文件从备份还原。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yauzl = require('yauzl');
const { parseManifest, planUpdate, verifyManifestSignature } = require('./updater');

/**
 * 把相对路径解析成安装目录内的绝对路径，跳出去就抛。
 * normalizePath 已经在解析 manifest 时挡掉大部分，这里是落盘前的最后一道：
 * 任何 path.join(installRoot, rel) 都必须过这里，四种入口一个不漏。
 */
function resolveInside(root, relative) {
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, String(relative || ''));
  const rel = path.relative(rootAbs, abs);
  if (!rel || rel === '.') {
    throw new Error('拒绝解析到安装目录本身: ' + String(relative));
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('更新包路径越界: ' + String(relative));
  }
  return abs;
}

/**
 * Electron 会把 *.asar 当档案拦截：直接读写 app.asar 会报 "Invalid package"。
 * 更新时必须把它当普通文件，所以临时关掉 asar 支持。
 */
function withoutAsar(fn) {
  const previous = process.noAsar;
  process.noAsar = true;
  try {
    return fn();
  } finally {
    process.noAsar = previous;
  }
}

async function withoutAsarAsync(fn) {
  const previous = process.noAsar;
  process.noAsar = true;
  try {
    return await fn();
  } finally {
    process.noAsar = previous;
  }
}

function sha256File(filePath) {
  return withoutAsar(() => new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  }));
}

function readManifest(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (error, zipfile) => {
      if (error) return reject(error);
      let found = false;
      zipfile.on('entry', (entry) => {
        if (found) { zipfile.readEntry(); return; }
        if (entry.fileName !== 'manifest.json') { zipfile.readEntry(); return; }
        found = true;
        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('end', () => {
            zipfile.close();
            try {
              resolve(parseManifest(Buffer.concat(chunks).toString('utf8')));
            } catch (parseError) {
              reject(parseError);
            }
          });
          stream.on('error', reject);
        });
      });
      zipfile.on('end', () => { if (!found) reject(new Error('更新包里没有 manifest.json')); });
      zipfile.on('error', reject);
      zipfile.readEntry();
    });
  });
}

async function collectHashes(installRoot, relativePaths) {
  const result = {};
  for (const relative of relativePaths) {
    const target = resolveInside(installRoot, relative);
    try {
      const stat = await fs.promises.stat(target);
      if (!stat.isFile()) continue;
      result[relative.toLowerCase()] = await sha256File(target);
    } catch (_) {
      // 不存在 → 需要替换
    }
  }
  return result;
}

async function inspect(zipPath, installRoot) {
  return withoutAsarAsync(async () => {
  const manifest = await readManifest(zipPath);
  // 删除清单里的文件也要纳入本地哈希表，否则永远判不出"需要删除"
  const paths = manifest.files.map((item) => item.path).concat(manifest.remove || []);
  const local = await collectHashes(installRoot, paths);
  const plan = planUpdate(manifest, local);
  return { manifest, plan, installRoot };
  });
}

async function apply(zipPath, installRoot, backupRoot) {
  return withoutAsarAsync(async () => {
  const { manifest, plan } = await inspect(zipPath, installRoot);

  // 验签放在最前面：包内的 manifest 和 sha256 同源，只能防传输损坏。
  // 没有有效签名就一个文件都不动 —— 被替换过的包（或被劫持的更新源）
  // 即使能骗过 sha256，也伪造不出 Ed25519 签名。
  const signatureCheck = verifyManifestSignature(manifest, manifest.signature);
  if (!signatureCheck.ok) {
    // 老版本发的包没有 signature：默认拦住。
    // 审计 P04：旁路只在开发态（未打包）可用 —— 打包后的正式版忽略这个环境变量，
    // 否则任何人设一个环境变量就能把验签关掉。
    const isPackaged = (() => {
      try { return require('electron').app.isPackaged === true; } catch (_e) { return true; }
    })();
    const allowUnsigned = !isPackaged
      && String(process.env.ECHOMIND_ALLOW_UNSIGNED_UPDATE || '') === '1';
    if (!(signatureCheck.reason === 'missing-signature' && allowUnsigned)) {
      throw new Error(
        '更新包签名校验失败（' + signatureCheck.reason + '），已拒绝安装。' +
        '请从官方渠道重新下载。' +
        (signatureCheck.reason === 'missing-signature'
          ? '（这个包是未签名版本，需要重新下载签名包）'
          : '')
      );
    }
    console.warn('[Updater] 未签名更新包已按 ECHOMIND_ALLOW_UNSIGNED_UPDATE 放行一次');
  }

  if (plan.upToDate) return { ok: true, upToDate: true, replaced: 0, removed: 0 };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupRoot, stamp);
  await fs.promises.mkdir(backupDir, { recursive: true });

  const wanted = new Map(plan.replace.map((item) => [item.path, item]));
  const replaced = [];
  // Windows 上正在被进程占用的文件（典型是 app.asar）rename 会 EPERM，
  // 不能当成失败：留在 .updating，等退出后由 .finish-update.cmd 换掉。
  const locked = [];

  await new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (error, zipfile) => {
      if (error) return reject(error);
      zipfile.on('error', reject);
      zipfile.on('end', resolve);
      zipfile.on('entry', (entry) => {
        const wantedItem = wanted.get(entry.fileName);
        if (!wantedItem) { zipfile.readEntry(); return; }
        const target = resolveInside(installRoot, entry.fileName);
        const backupTarget = path.join(backupDir, entry.fileName);
        zipfile.openReadStream(entry, async (streamError, stream) => {
          if (streamError) return reject(streamError);
          try {
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            if (fs.existsSync(target)) {
              await fs.promises.mkdir(path.dirname(backupTarget), { recursive: true });
              await fs.promises.copyFile(target, backupTarget);
            }
            const temp = target + '.updating';
            await new Promise((done, fail) => {
              const out = fs.createWriteStream(temp);
              stream.pipe(out);
              out.on('finish', done);
              out.on('error', fail);
              stream.on('error', fail);
            });
            const digest = await sha256File(temp);
            if (digest !== wantedItem.sha256) {
              await fs.promises.unlink(temp).catch(() => {});
              throw new Error('文件校验失败: ' + entry.fileName);
            }
            try {
              await fs.promises.rename(temp, target);
              replaced.push(entry.fileName);
            } catch (renameError) {
              const code = renameError && renameError.code;
              if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
                locked.push({ target, temp, relative: entry.fileName });
              } else {
                throw renameError;
              }
            }
            zipfile.readEntry();
          } catch (writeError) {
            reject(writeError);
          }
        });
      });
      zipfile.readEntry();
    });
  });

  const removed = [];
  for (const relative of plan.remove) {
    const target = resolveInside(installRoot, relative);
    try {
      const backupTarget = path.join(backupDir, relative);
      await fs.promises.mkdir(path.dirname(backupTarget), { recursive: true });
      await fs.promises.copyFile(target, backupTarget);
      await fs.promises.unlink(target);
      removed.push(relative);
    } catch (_) { }
  }

  await fs.promises.writeFile(
    path.join(backupDir, 'update-state.json'),
    JSON.stringify({
      version: manifest.version,
      from: manifest.baseVersion,
      replaced,
      removed,
      appliedAt: new Date().toISOString()
    }, null, 2),
    'utf8'
  );

  let needsRestart = false;
  if (locked.length) {
    needsRestart = true;
    const marker = path.join(installRoot, '.update-pending.json');
    await fs.promises.writeFile(
      marker,
      JSON.stringify({ installRoot, entries: locked.map((item) => ({ target: item.target, temp: item.temp })), at: new Date().toISOString() }, null, 2),
      'utf8'
    );
  }

  return { ok: true, replaced: replaced.length, removed: removed.length, backupDir, needsRestart, pendingCount: locked.length };
  });
}

/**
 * 生成一个 .cmd：等本进程退出 → 把 .updating 换成正式文件 → 重新启动应用。
 * 用于 Windows 上无法在运行中替换的 app.asar。
 */
function schedulePendingSwap(installRoot, executablePath) {
  const marker = path.join(installRoot, '.update-pending.json');
  if (!fs.existsSync(marker)) return false;
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch (_) {
    return false;
  }
  const entries = payload.entries || [];
  if (!entries.length) return false;
  // 关键约束：这个 .cmd 里**不能出现任何中文**。
  // 以前的版本把安装路径（D:\回声AI音效管理器\…）直接写进脚本，而脚本按 UTF-8 写、
  // cmd 按 GBK 读 —— 中文全变乱码，命令一条都没执行，更新静默失败（审计 H02）。
  // 现在脚本只用相对路径：先 cd 到 %~dp0（= 安装目录，运行时由 cmd 自己展开），
  // 再按相对路径替换，脚本内容纯 ASCII，任何代码页下都读得对。
  const lines = [
    '@echo off',
    'setlocal enabledelayedexpansion',
    'cd /d "%~dp0"',
    'ping -n 6 127.0.0.1 >nul',
  ];
  for (const entry of entries) {
    const relTemp = path.relative(installRoot, entry.temp);
    const relTarget = path.relative(installRoot, entry.target);
    lines.push('set "DONE=0"');
    lines.push('for /L %%i in (1,1,30) do (');
    lines.push('  if "!DONE!"=="0" (');
    lines.push('    if exist "' + relTemp + '" (');
    lines.push('      move /Y "' + relTemp + '" "' + relTarget + '" >nul 2>&1 && set "DONE=1"');
    lines.push('    ) else (');
    lines.push('      set "DONE=1"');
    lines.push('    )');
    lines.push('    if "!DONE!"=="0" ping -n 2 127.0.0.1 >nul');
    lines.push('  )');
    lines.push(')');
  }
  lines.push('del /F /Q ".update-pending.json" >nul 2>&1');
  lines.push('del /F /Q "updater-pending.log" >nul 2>&1');
  lines.push('set "ELECTRON_RUN_AS_NODE="');
  lines.push('start "" "EchoMind.exe"');
  const bat = path.join(installRoot, '.finish-update.cmd');
  // 同步写：调用方紧接着就要 existsSync 判断并启动它，异步写在慢盘上会抢跑
  try { fs.writeFileSync(bat, lines.join('\r\n'), 'utf8'); } catch (_) { /* 抛给调用方判断 */ }
  // wscript 解析 .vbs 时按系统 ANSI 代码页读文件；带 BOM 的 UTF-16LE 才会被正确识别。
  // 内容里虽然有中文路径，但只要编码对，wscript 就能拿到原样路径。
  const vbs = path.join(installRoot, '.finish-update.vbs');
  const vbsBody = 'CreateObject("WScript.Shell").Run "cmd /c ""' + bat + '""", 0, False\r\n';
  try {
    fs.writeFileSync(vbs, Buffer.concat([
      Buffer.from([0xFF, 0xFE]),                    // UTF-16LE BOM
      Buffer.from(vbsBody, 'utf16le'),
    ]));
  } catch (_) { /* 没有 vbs 就走 cmd 兜底 */ }
  return true;
}

async function rollback(backupDir, installRoot) {
  const walk = async (dir, prefix) => {
    for (const name of await fs.promises.readdir(dir)) {
      const full = path.join(dir, name);
      const rel = prefix ? prefix + '/' + name : name;
      const stat = await fs.promises.stat(full);
      if (stat.isDirectory()) { await walk(full, rel); continue; }
      if (name === 'update-state.json') continue;
      const target = resolveInside(installRoot, rel);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.copyFile(full, target);
    }
  };
  await walk(backupDir, '');
}

/**
 * 构造 PowerShell 替换命令（-EncodedCommand 用，base64 UTF-16LE）。
 *
 * 为什么还要这条：.cmd/.vbs 是「文本文件 + 依赖代码页」的组合，
 * 只要写读编码不一致就整条链路静默失败（H02/I01 连犯两次）。
 * PowerShell 的 -EncodedCommand 是 base64 传参，不经过任何代码页解释，
 * 中文路径、空格、括号全都不用转义，最稳。
 */
function buildSwapPowerShell(installRoot, executablePath) {
  const marker = path.join(installRoot, '.update-pending.json');
  if (!fs.existsSync(marker)) return '';
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch (_) {
    return '';
  }
  const entries = (payload && payload.entries) || [];
  if (!entries.length) return '';
  const exe = executablePath || path.join(installRoot, 'EchoMind.exe');
  const psQuote = (value) => "'" + String(value).replace(/'/g, "''") + "'";
  const lines = ['$ErrorActionPreference = "SilentlyContinue"', 'Start-Sleep -Milliseconds 2500'];
  for (const entry of entries) {
    lines.push(
      'for ($i = 0; $i -lt 40; $i++) { '
      + 'if (-not (Test-Path -LiteralPath ' + psQuote(entry.temp) + ')) { break }; '
      + 'Move-Item -LiteralPath ' + psQuote(entry.temp) + ' -Destination ' + psQuote(entry.target) + ' -Force; '
      + 'if (-not (Test-Path -LiteralPath ' + psQuote(entry.temp) + ')) { break }; '
      + 'Start-Sleep -Milliseconds 500 }'
    );
  }
  lines.push('Remove-Item -LiteralPath ' + psQuote(marker) + ' -Force');
  lines.push('Remove-Item -LiteralPath ' + psQuote(path.join(installRoot, '.update-attempts')) + ' -Force');
  // 清掉 ELECTRON_RUN_AS_NODE：这个变量是我们为了让子进程以 Node 模式跑而设的，
  // 传下去会让「重启」变成「node 模式 + 没有脚本」→ 进程立刻退出、窗口不出来（用户反馈的 bug）。
  lines.push('$env:ELECTRON_RUN_AS_NODE = $null');
  lines.push('Start-Process -FilePath ' + psQuote(exe));
  return lines.join('; ');
}

module.exports = {
  inspect, apply, rollback, readManifest, sha256File, collectHashes,
  schedulePendingSwap, buildSwapPowerShell,
};
