#!/usr/bin/env node
// scripts/smoke-e2e.mjs —— 端到端冒烟测试
//
// 连到正在运行的 EchoMind（Electron 调试端口），在渲染层里把真实链路跑一遍：
// 健康检查 → 列表 → 搜索 → 波形 → 裁切 → 投递检测 → 投递落盘 → 清理
//
// 用法：
//   1) 先带调试端口启动应用：EchoMind.exe --remote-debugging-port=9333
//   2) node scripts/smoke-e2e.mjs            （默认 9333）
//      CDP_PORT=9334 node scripts/smoke-e2e.mjs
//
// 退出码：0 全过；1 有失败（失败项会在表里标 FAIL）

const PORT = Number(process.env.CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;

// 只删这个脚本自己造的东西：后端裁切的 clip_*，或投递时打的 _smoke_test_ 前缀
function safeToDelete(file) {
  const name = String(file || '').split(/[\\/]/).pop().toLowerCase();
  return name.startsWith('clip_') || name.includes('_smoke_test_');
}

// 用 Windows 回收站删除（不是直接抹盘），出问题还能捞回来
async function recycle(files) {
  const { spawnSync } = await import('node:child_process');
  const ps = [
    'Add-Type -AssemblyName Microsoft.VisualBasic;',
    ...files.map((f) => 'try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('
      + JSON.stringify(f) + ", 'OnlyErrorDialogs', 'SendToRecycleBin') } catch { }"),
  ].join(' ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
    windowsHide: true,
  });
  return result.status === 0 ? files.length : 0;
}

async function pickTarget() {
  const res = await fetch(BASE + '/json/list');
  const targets = await res.json();
  const main = targets.find((t) => String(t.url || '').includes('index.html'));
  if (!main || !main.webSocketDebuggerUrl) {
    throw new Error('没找到主窗口（确认 EchoMind 带 --remote-debugging-port 启动）');
  }
  return main.webSocketDebuggerUrl;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.onopen = () => resolve({
      send(method, params) {
        const msgId = ++id;
        return new Promise((res, rej) => {
          pending.set(msgId, { res, rej });
          ws.send(JSON.stringify({ id: msgId, method, params }));
        });
      },
      close() { try { ws.close(); } catch (_e) { /* ignore */ } },
    });
    ws.onerror = (e) => reject(new Error('CDP 连接失败: ' + (e?.message || e)));
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch (_e) { return; }
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.rej(new Error(msg.error.message || 'CDP 调用失败'));
      else entry.res(msg.result);
    };
  });
}

// 在渲染层执行：所有断言都在这里做，返回结构化结果
const PAGE_SCRIPT = String.raw`
(async () => {
  const steps = [];
  const push = (name, ok, detail, ms) => steps.push({ name, ok: !!ok, detail: String(detail ?? ''), ms: ms || 0 });
  const timed = async (fn) => {
    const t0 = performance.now();
    try {
      const value = await fn();
      return { value, ms: Math.round(performance.now() - t0) };
    } catch (error) {
      return { error: error?.message || String(error), ms: Math.round(performance.now() - t0) };
    }
  };
  const api = window.electronAPI || {};
  const cleanup = [];

  // 1) 运行时配置
  const cfg = await timed(() => api.runtime.getConfig());
  push('运行时配置', cfg.value && cfg.value.apiBase, 'buildStamp=' + (cfg.value?.buildStamp || '?'), cfg.ms);

  // 2) 后端健康
  const health = await timed(() => rendererApi.get('/api/v1/health'));
  push('后端健康', health.value && (health.value.status === 'ok' || health.value.status === 'healthy' || health.value.success), JSON.stringify(health.value || health.error).slice(0, 60), health.ms);

  // 3) 列表
  const list = await timed(() => rendererApi.get('/api/v1/files?page=1&page_size=5'));
  const items = (list.value?.items || list.value?.files || []);
  push('列表加载', items.length > 0, '取到 ' + items.length + ' 条', list.ms);
  const sample = items[0] || null;
  if (!sample) return { steps, fatal: '列表为空，后面的步骤没法跑' };

  // 4) 搜索
  const search = await timed(() => rendererApi.post('/api/v1/search', {
    query: '水',
    top_k: 20,
    threshold: 0.15,
    page: 1,
    page_size: 5,
    project_id: (window.currentProject && window.currentProject.id) || 'default',
    fast: true,
  }));
  const hits = (search.value?.results || search.value?.items || []);
  push('搜索「水」', hits.length > 0, hits.length + ' 条命中' + (search.value?.error ? (' / ' + search.value.error) : ''), search.ms);

  // 5) 波形
  const wave = await timed(() => api.backendAPI.getWaveformById(sample.id, 'default'));
  const peaks = wave.value?.peaks;
  push('波形', Array.isArray(peaks) && peaks.length >= 100, (peaks ? peaks.length : 0) + ' 个峰值', wave.ms);

  // 6) 裁切（拖拽前预生成那段链路）
  const clip = await timed(() => api.backendAPI.exportClip(sample.path, 0.2, 1.2, true));
  const staged = clip.value?.output_path || '';
  push('裁切片段', !!(clip.value?.success && staged), staged ? staged.split('\\').pop() : (clip.value?.message || clip.error || ''), clip.ms);
  if (staged) cleanup.push(staged);

  // 7) 投递检测（读 PR 窗口标题 + 解 prproj）
  const detect = await timed(() => api.delivery.detect());
  push('投递检测', !!detect.value, detect.value
    ? ('工程 ' + (detect.value.projectPath ? detect.value.projectPath.split('\\').pop() : '?') + ' → ' + detect.value.audioDir)
    : '没检测到剪辑工程', detect.ms);

  // 8) 投递落盘
  if (staged) {
    const commit = await timed(() => api.delivery.commit({
      stagedPath: staged,
      label: '_smoke_test',
      sourcePath: sample.path,
      fileId: sample.id,
      start: 0.2,
      end: 1.2,
    }));
    const file = commit.value?.file || '';
    push('投递落盘', !!(commit.value?.ok && file), file ? (commit.value.kind + ' → ' + file) : (commit.value?.error || commit.error || ''), commit.ms);
    if (file) cleanup.push(file);
  }

  // 9) 清理交给外层脚本（临时区与工程目录都不在素材库根范围内，
  //    trashFiles 的边界守卫会拒；外层用回收站 API 精确删除自己造的文件）
  return { steps, cleanup };
})()
`;

function render(result) {
  const steps = result?.steps || [];
  const pad = (s, n) => String(s).padEnd(n, ' ');
  console.log('');
  console.log(pad('步骤', 14) + pad('结果', 6) + pad('耗时', 8) + '证据');
  console.log('-'.repeat(96));
  let failed = 0;
  for (const s of steps) {
    if (!s.ok) failed++;
    console.log(
      pad(s.name, 14) + pad(s.ok ? 'PASS' : 'FAIL', 6)
      + pad((s.ms || 0) + 'ms', 8) + String(s.detail || '').slice(0, 60)
    );
  }
  console.log('-'.repeat(96));
  console.log((failed === 0 ? '全部通过' : failed + ' 项失败') + '（共 ' + steps.length + ' 步）');
  if (result?.fatal) console.log('中止原因：' + result.fatal);
  return failed;
}

(async () => {
  let session;
  try {
    const wsUrl = await pickTarget();
    session = await connect(wsUrl);
    // send() 解析出来就是 msg.result，这里直接取 result / exceptionDetails，
    // 不要再往下剥一层（第一版就是多剥了一层，永远读到 undefined，显示「共 0 步」）。
    const evaluated = await session.send('Runtime.evaluate', {
      expression: PAGE_SCRIPT,
      awaitPromise: true,
      returnByValue: true,
    });
    if (evaluated?.exceptionDetails) {
      const detail = evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text;
      throw new Error('页面脚本异常: ' + detail);
    }
    const payload = evaluated?.result?.value || {};
    const failed = render(payload);
    const junk = Array.isArray(payload.cleanup) ? payload.cleanup.filter(safeToDelete) : [];
    if (junk.length) {
      const removed = await recycle(junk);
      console.log('清理：' + removed + ' / ' + junk.length + ' 个测试产物已送回收站');
    }
    process.exit(failed === 0 ? 0 : 1);
  } catch (error) {
    console.error('冒烟测试无法执行：' + (error?.message || error));
    process.exit(1);
  } finally {
    if (session) session.close();
  }
})();
