/* diagnostics.js —— 数据体检 + 诊断包导出（2026-12-01）
 *
 * 数据体检：一次性问后端各类脏数据有多少，逐项给一个修复入口。
 * 诊断包：把日志、库状态、脱敏配置、环境打成 zip，用户自己决定发给谁。
 */

const DOCTOR_REPAIRS = {
  duration: { label: '重算时长', run: null },
  waveform: { label: '补波形', run: null },
  hash: { label: '补哈希', run: null },
  files: { label: '修复路径', run: null },
};

function doctorRow(key, label, count, hint, actionLabel) {
  const bad = Number(count) > 0;
  return ''
    + '<div class="flex items-center gap-3 py-2 border-b" style="border-color: var(--border-color);" data-row="' + key + '">'
    + '  <div class="w-2 h-2 rounded-full" style="background:' + (bad ? '#f59e0b' : '#22c55e') + '"></div>'
    + '  <div class="flex-1">'
    + '    <div class="text-[12.5px]">' + label + '</div>'
    + '    <div class="text-[11px] opacity-60">' + hint + '</div>'
    + '  </div>'
    + '  <div class="text-[13px] font-semibold tabular-nums" style="color:' + (bad ? '#fbbf24' : 'var(--text-secondary)') + '">'
    + (Number(count) < 0 ? '—' : count.toLocaleString()) + '</div>'
    + (bad && actionLabel
      ? '<button class="doctor-fix px-2.5 py-1 rounded text-[11px] border hover:bg-white/5" data-fix="' + key + '" style="border-color: var(--border-color);">' + actionLabel + '</button>'
      : '<span class="w-[64px]"></span>')
    + '</div>';
}

async function openDataDoctor() {
  if (document.getElementById('doctorOverlay')) return;
  const overlay = document.createElement('div');
  overlay.id = 'doctorOverlay';
  overlay.className = 'fixed inset-0 z-[260] flex items-center justify-center';
  overlay.style.backgroundColor = 'rgba(0,0,0,0.55)';
  overlay.innerHTML = ''
    + '<div class="rounded-xl p-5 w-[520px] max-w-[92vw]" style="background: var(--bg-secondary); border: 1px solid var(--border-color); box-shadow: 0 24px 64px rgba(0,0,0,.6);">'
    + '  <div class="flex items-start justify-between mb-1">'
    + '    <div>'
    + '      <div class="text-[15px] font-semibold">数据体检</div>'
    + '      <div class="text-xs mt-1" style="color: var(--text-secondary);">只统计，不改任何东西；点右边的按钮才动手</div>'
    + '    </div>'
    + '    <button id="doctorClose" class="p-1 rounded hover:bg-white/10"><i data-lucide="x" class="w-4 h-4"></i></button>'
    + '  </div>'
    + '  <div id="doctorBody" class="mt-3 text-[12px] opacity-70">正在体检…</div>'
    + '</div>';
  document.body.appendChild(overlay);
  if (window.lucide?.createIcons) lucide.createIcons();

  const close = () => overlay.remove();
  overlay.querySelector('#doctorClose').addEventListener('click', close);
  overlay.addEventListener('mousedown', (event) => { if (event.target === overlay) close(); });

  const body = overlay.querySelector('#doctorBody');

  const paint = (data) => {
    body.classList.remove('opacity-70');
    body.innerHTML = ''
      + doctorRow('duration', '时长 / 采样率为 0', data.zeroDuration,
          (function () {
            const can = Number(data.zeroDurationRecomputable === undefined ? data.zeroDuration : data.zeroDurationRecomputable);
            const gone = Number(data.zeroDurationMissing || 0);
            if (!gone) return '这些在列表里显示 00:00，播放条也画不出来；点「重算时长」一次跑完';
            if (!can) return '这 ' + gone + ' 条的文件都不在磁盘上，重算没有意义 —— 先用「修复路径」找回，或把它们从库里移除';
            return '可重算 ' + can + ' 条 · 文件已丢失 ' + gone + ' 条（丢失的那些重算无意义）';
          })(),
          Number(data.zeroDurationRecomputable === undefined ? data.zeroDuration : data.zeroDurationRecomputable) > 0 ? '重算时长' : '')
      + doctorRow('waveform', '缺波形', data.waveformPending,
          '点「补波形」一次排队补一批（每批约 3000 条，1 万条要点几次）；补的时候面板数字不会自己变，关掉重开就是新数字'
          + '（失败 ' + (data.waveformFailed || 0) + ' 条）', '补波形')
      + doctorRow('files', '磁盘上找不到', data.missingFiles, Number(data.missingFiles) < 0 ? '本次没扫（deep=false）' : '这些记录指向的文件不在了，走「修复路径」按同名同大小找回', '修复路径')
      + doctorRow('hash', '没有 sha256', data.missingHash, '重复检测和路径修复的第二层匹配都靠它', '补哈希')
      + doctorRow('broken', '损坏文件（解码失败）', data.brokenFiles, (data.brokenReasons || []).length
          ? (data.brokenReasons || []).map(function (r) { return r.kind + ':' + (r.code || '无错误码') + ' ×' + r.count; }).join(' · ')
          : '这些文件解不出波形/音频，列表里显示空波形', '查看')
      + doctorRow('stale', '待重建（stale 工件）', data.staleVectors,
          '这些记录的向量和当前指纹对不上，而索引器只处理 pending，所以以前会一直挂在「待索引」里不动；点「重排」改回 pending 就会重新编码'
          + (Number(data.orphanArtifacts || 0) > 0 ? '（另有 ' + data.orphanArtifacts + ' 条孤儿工件会顺手清掉）' : ''),
          '重排')
      + doctorRow('dupe', '同内容重复记录（sha256 相同）', data.duplicateContentGroups,
          '文件从 A 挪到 B 之后，库里会留下 A 的旧记录（路径失效、标「文件缺失」），B 又建一条新的；点「合并」保留有文件的那条，标签/描述取并集，多余记录删掉（磁盘文件不动）',
          '合并')
      + doctorRow('fts', '全文索引孤儿', data.ftsOrphans, '这些是删记录时没清掉的残留，会让搜索命中已经不存在的条目', '清理')
      + doctorRow('names', '同名文件（仅提示）', data.duplicateNames, '共 ' + (data.duplicateNameFiles || 0) + ' 个文件同名，属于正常现象（02.WAV × 18 这种）', '')
      + '<div class="mt-3 text-[11px] opacity-50">共 ' + (data.files || 0).toLocaleString() + ' 条记录 · 标签 ' + (data.tags || 0) + ' 个</div>';
  };

  const load = async () => {
    try {
      const pid = typeof currentProjectId === 'function' ? currentProjectId() : '';
      const query = pid ? '?project_id=' + encodeURIComponent(pid) : '';
      const data = await rendererApi.get('/api/v1/maintenance/doctor' + query, { timeoutMs: 180000 });
      paint(data);
    } catch (error) {
      body.textContent = '体检失败：' + (error?.message || error);
    }
  };

  body.addEventListener('click', async (event) => {
    const btn = event.target.closest('.doctor-fix');
    if (!btn) return;
    const kind = btn.getAttribute('data-fix');
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = '已提交';
    try {
      const pid = typeof currentProjectId === 'function' ? currentProjectId() : '';
      const q = pid ? '?project_id=' + encodeURIComponent(pid) : '';
      if (kind === 'duration') {
        const res = await rendererApi.post('/api/v1/maintenance/backfill-durations' + q, {});
        showNotification(res?.missing ? '已排队重算 ' + res.missing + ' 条时长' : '没有需要重算的', 'success');
      } else if (kind === 'hash') {
        const res = await rendererApi.post('/api/v1/db/hash/backfill' + q, {});
        showNotification('已排队补哈希' + (res?.missing ? '（' + res.missing + ' 条）' : ''), 'success');
      } else if (kind === 'waveform') {
        const res = await rendererApi.post('/api/v1/projects/' + encodeURIComponent(pid || 'default') + '/index/reconcile', { kinds: ['waveform'] });
        showNotification('已排队补波形' + (res?.job_id ? '（任务 ' + String(res.job_id).slice(0, 8) + '）' : ''), 'success');
      } else if (kind === 'files') {
        overlay.remove();
        await repairLibraryPaths();
        return;
      } else if (kind === 'dupe') {
        const dryUrl = '/api/v1/maintenance/merge-duplicate-content?dry_run=true' + (q ? '&' + q.slice(1) : '');
        const dry = await rendererApi.post(dryUrl, {}).catch(() => null);
        if (!dry?.success) { showNotification('读取重复分组失败', 'error'); return; }
        if (!dry.groups) { showNotification('没有同内容的重复记录', 'success'); return; }
        const pick2 = await appConfirm({
          title: '合并 ' + dry.groups + ' 组重复记录？',
          body: '会删掉 ' + dry.removable + ' 条多余记录（磁盘上的文件不动）。'
            + '每组保留「文件还在」的那条，标签和描述取并集。',
          buttons: [
            { id: 'merge', label: '合并', kind: 'primary', default: true },
            { id: 'cancel', label: '取消' },
          ],
        });
        if (pick2 !== 'merge') return;
        // 后台作业 + 进度条（审计 H04）：279 组同步跑完前端只能干等，看着像卡死。
        const start = await rendererApi.post('/api/v1/maintenance/merge-duplicate-content' + q + '&background=true', {}, { timeoutMs: 60000 }).catch(() => null);
        if (!start?.success || !start.job_id) { showNotification('合并任务启动失败', 'error'); return; }
        const overlay2 = document.createElement('div');
        overlay2.className = 'fixed inset-0 z-[300] flex items-center justify-center';
        overlay2.style.background = 'rgba(0,0,0,.55)';
        overlay2.innerHTML = '<div class="rounded-xl p-5" style="width:420px;background:var(--bg-secondary);border:1px solid var(--border-color)">'
          + '<div class="text-sm font-medium mb-1">正在合并重复记录</div>'
          + '<div class="text-[12px] opacity-70 mb-2" id="dupeStage">准备中…</div>'
          + '<div class="rounded" style="height:8px;background:var(--bg-tertiary);overflow:hidden">'
          + '<i id="dupeBar" style="display:block;height:100%;width:0%;background:#22c55e;transition:width .3s"></i></div>'
          + '<div class="flex items-center gap-2 mt-3">'
          + '<span class="text-[11px] opacity-60" id="dupeCount"></span><span class="flex-1"></span>'
          + '<button id="dupeCancel" class="px-2.5 py-1 rounded text-xs border" style="border-color:var(--border-color)">取消</button>'
          + '</div></div>';
        document.body.appendChild(overlay2);
        let cancelAsked = false;
        overlay2.querySelector('#dupeCancel').addEventListener('click', async () => {
          cancelAsked = true;
          overlay2.querySelector('#dupeCancel').textContent = '正在停止…';
          await rendererApi.delete('/api/v1/jobs/' + encodeURIComponent(start.job_id)).catch(() => null);
        });
        const jobId = start.job_id;
        const total = Number(start.total_groups || 0);
        const poll = async () => {
          const p = await rendererApi.get('/api/v1/maintenance/merge-duplicate-content/progress?job_id=' + encodeURIComponent(jobId), { timeoutMs: 15000 }).catch(() => null);
          if (!p?.found) return null;
          const pct = p.total ? Math.round((p.processed / p.total) * 100) : 0;
          const bar = overlay2.querySelector('#dupeBar');
          if (bar) bar.style.width = pct + '%';
          const stage = overlay2.querySelector('#dupeStage');
          if (stage) stage.textContent = '已处理 ' + p.processed + ' / ' + (p.total || total) + ' 组，已删 ' + p.rows_removed + ' 条记录'
            + (cancelAsked ? '（取消中…）' : '');
          const cnt = overlay2.querySelector('#dupeCount');
          if (cnt) cnt.textContent = pct + '%';
          return p;
        };
        let final = null;
        for (let i = 0; i < 900; i += 1) {
          const p = await poll();
          if (p && (p.done || p.error || p.cancelled)) { final = p; break; }
          await new Promise((r2) => setTimeout(r2, 700));
        }
        overlay2.remove();
        if (!final) { showNotification('合并任务超时，进度请在体检里再看一次', 'warning'); }
        else if (final.error) { showNotification('合并失败：' + final.error, 'error'); }
        else {
          const skipped = (final.skipped || []).length;
          showNotification('合并 ' + (final.groups_merged || 0) + ' 组，删掉 ' + (final.rows_removed || 0) + ' 条重复记录'
            + (skipped ? '，跳过 ' + skipped + ' 组' : '') + (final.cancelled ? '（已取消）' : ''), final.cancelled ? 'info' : 'success');
        }
        setTimeout(function () { try { loadFilesFromDatabase({ reset: true }); } catch (_e) {} }, 400);
        try { await load(); } catch (_e) {}
      } else if (kind === 'stale') {
        const res = await rendererApi.post('/api/v1/maintenance/requeue-stale' + q, {}).catch(() => null);
        if (res?.success) {
          showNotification('已重排 ' + (res.requeued || 0) + ' 条'
            + (res.orphans_removed ? '，清掉孤儿 ' + res.orphans_removed + ' 条' : '')
            + '；索引会自己跑起来', 'success');
        } else showNotification('重排失败', 'error');
      } else if (kind === 'fts') {
        const res = await rendererApi.post('/api/v1/maintenance/fts-cleanup' + q, {});
        showNotification(res?.removed ? '已清理 ' + res.removed + ' 条孤儿索引' : '没有可清理的孤儿索引', 'success');
      } else if (kind === 'broken') {
        // 复用现成的「损坏文件」面板（分类查看 + 单个/批量清理）
        overlay.remove();
        document.getElementById('brokenFilesBtn')?.click();
        return;
      }
      setTimeout(load, 2500);
    } catch (error) {
      btn.textContent = original;
      btn.disabled = false;
      showNotification('提交失败：' + (error?.message || error), 'error');
    }
  });

  await load();
}

async function exportDiagnostics() {
  const api = window.electronAPI?.diagnostics;
  if (!api?.export) { showNotification('当前环境不支持导出诊断包', 'info'); return; }
  showNotification('正在打包诊断包…', 'info');
  const res = await api.export();
  if (!res?.ok) { showNotification('导出失败：' + (res?.error || '未知原因'), 'error'); return; }
  showNotification('诊断包已导出（' + res.sizeMB + ' MB）：' + res.path, 'success');
  try { await api.reveal(res.path); } catch (_e) { /* 定位失败不影响 */ }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('doctorBtn')?.addEventListener('click', () => openDataDoctor());
  document.getElementById('diagBundleBtn')?.addEventListener('click', () => exportDiagnostics());
});

/* ---- 崩溃记录（本地聚类 + 一键复制反馈，零联网） ---- */
async function refreshCrashBox() {
  const api = window.electronAPI?.crashes;
  const box = document.getElementById('crashBox');
  if (!api || !box) return;
  try {
    const s = await api.summary();
    if (!s?.ok || !s.total) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const last = s.lastAt ? new Date(s.lastAt).toLocaleString('zh-CN', { hour12: false }) : '';
    document.getElementById('crashSummary').textContent =
      '崩溃记录：' + s.kinds + ' 类 / 共 ' + s.total + ' 次' + (last ? '（最后一次 ' + last + '）' : '');
  } catch (_e) { box.classList.add('hidden'); }
}

async function openCrashReport() {
  const api = window.electronAPI?.crashes;
  if (!api) return;
  const res = await api.list();
  const clusters = res?.clusters || [];
  const overlay = document.createElement('div');
  overlay.id = 'crashOverlay';
  overlay.className = 'fixed inset-0 z-[265] flex items-center justify-center';
  overlay.style.backgroundColor = 'rgba(0,0,0,0.6)';
  overlay.innerHTML = ''
    + '<div class="rounded-xl p-5 w-[560px] max-w-[94vw]" style="background: var(--bg-secondary); border: 1px solid var(--border-color); box-shadow: 0 24px 64px rgba(0,0,0,.6);">'
    + '  <div class="flex items-start justify-between mb-2">'
    + '    <div><div class="text-[15px] font-semibold">崩溃报告</div>'
    + '    <div class="text-xs mt-1" style="color: var(--text-secondary);">按指纹聚类，同一个 bug 只占一条；报告已脱敏</div></div>'
    + '    <button id="crashClose" class="p-1 rounded hover:bg-white/10">✕</button>'
    + '  </div>'
    + '  <div style="max-height: 320px; overflow-y: auto;">'
    + (clusters.length
      ? clusters.map((c, i) => '<div class="py-2 border-b" style="border-color: var(--border-color);">'
        + '<div class="text-[12px]"><b>' + (i + 1) + '. [' + c.kind + ']</b> ×' + c.count + '</div>'
        + '<div class="text-[11px] mt-0.5" style="color: var(--text-secondary); word-break: break-all;">'
        + String(c.message || '').slice(0, 160) + '</div>'
        + '<div class="text-[10.5px] opacity-50 mt-0.5">首现 ' + String(c.firstAt || '').slice(0, 19).replace('T', ' ')
        + ' · 最后 ' + String(c.lastAt || '').slice(0, 19).replace('T', ' ')
        + (c.stamps?.length ? ' · 版本 ' + c.stamps.join(',') : '') + '</div>'
        + '</div>').join('')
      : '<div class="text-xs opacity-60 py-6 text-center">还没有崩溃记录</div>')
    + '  </div>'
    + '  <div class="flex items-center gap-2 mt-4"><span class="text-[11px] opacity-50 flex-1">点右边按钮：报告进剪贴板，同时打开反馈页，你粘贴发送</span>'
    + '  <button id="crashCopySend" class="px-3 py-1.5 rounded-lg text-white text-sm" style="background:#8b6bff;">复制报告并打开反馈页</button></div>'
    + '</div>';
  document.body.appendChild(overlay);
  overlay.querySelector('#crashClose').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) overlay.remove(); });
  overlay.querySelector('#crashCopySend').addEventListener('click', async () => {
    const r = await api.submit();
    if (r?.ok) showNotification('报告已复制到剪贴板，粘贴到打开的页面即可', 'success');
    else showNotification('提交失败：' + (r?.error || '未知原因'), 'error');
  });
}

document.addEventListener('DOMContentLoaded', () => {
  refreshCrashBox();
  document.getElementById('crashViewBtn')?.addEventListener('click', () => openCrashReport());
  document.getElementById('crashClearBtn')?.addEventListener('click', async () => {
    const api = window.electronAPI?.crashes;
    if (!api) return;
    const res = await api.clear();
    if (res?.ok) { document.getElementById('crashBox')?.classList.add('hidden'); showNotification('崩溃记录已清空', 'success'); }
  });
  // 打开设置页时刷新一次
  document.getElementById('doctorBtn')?.addEventListener('click', refreshCrashBox);
});

/* ---- 隐私政策 / 用户协议（正文内置，离线可看） ---- */
function openLegalDoc(which) {
  const legal = window.ECHOMIND_LEGAL || {};
  const text = which === 'terms' ? (legal.terms || '') : (legal.privacy || '');
  if (!text) { showNotification('文档未内置，请查看项目仓库 docs 目录', 'info'); return; }
  const title = which === 'terms' ? '用户协议' : '隐私政策';
  const overlay = document.createElement('div');
  overlay.id = 'legalOverlay';
  overlay.className = 'fixed inset-0 z-[266] flex items-center justify-center';
  overlay.style.backgroundColor = 'rgba(0,0,0,0.62)';
  overlay.innerHTML = ''
    + '<div class="rounded-xl p-5 w-[620px] max-w-[94vw]" style="background: var(--bg-secondary); border: 1px solid var(--border-color); box-shadow: 0 24px 64px rgba(0,0,0,.6);">'
    + '  <div class="flex items-center justify-between mb-3">'
    + '    <div class="text-[15px] font-semibold">' + title + '</div>'
    + '    <button class="legal-close p-1 rounded hover:bg-white/10">✕</button>'
    + '  </div>'
    + '  <div class="text-[12.5px] leading-relaxed" style="max-height: 62vh; overflow-y: auto; white-space: pre-wrap; color: var(--text-secondary);"></div>'
    + '</div>';
  const body = overlay.querySelector('[style*="pre-wrap"]');
  if (body) body.textContent = text;
  document.body.appendChild(overlay);
  overlay.querySelector('.legal-close').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) overlay.remove(); });
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('privacyBtn')?.addEventListener('click', () => openLegalDoc('privacy'));
  document.getElementById('termsBtn')?.addEventListener('click', () => openLegalDoc('terms'));
});

/* ---- 克隆缓存（设置 → 本地数据） ---- */
async function refreshCloneCache() {
  const info = document.getElementById('cloneCacheInfo');
  if (!info) return;
  try {
    const data = await rendererApi.get('/api/v1/voice/cache', { timeoutMs: 15000 });
    const count = Number(data?.count || 0);
    const mb = ((Number(data?.totalBytes) || 0) / 1048576).toFixed(1);
    const unsaved = (data?.files || []).filter((f) => !f.saved_to_library).length;
    info.textContent = count
      ? '（' + count + ' 个 / ' + mb + ' MB，未入库 ' + unsaved + ' 个）'
      : '（空）';
    info.title = String(data?.dir || '');
  } catch (_e) { info.textContent = '（读取失败）'; }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('cloneCacheOpenBtn')?.addEventListener('click', async () => {
    try {
      const data = await rendererApi.get('/api/v1/voice/cache', { timeoutMs: 10000 });
      await window.electronAPI?.fileImport?.openFolder?.(data?.dir || '');
    } catch (_e) { showNotification('打不开缓存目录', 'error'); }
  });
  document.getElementById('cloneCacheMoveBtn')?.addEventListener('click', async () => {
    try {
      const picked = await window.electronAPI?.fileImport?.selectFolder?.({ title: '选一个文件夹放克隆缓存' });
      const dir = picked?.path || picked?.filePath || (Array.isArray(picked) ? picked[0] : '') || picked?.dir;
      if (!dir) return;
      const migrate = await appConfirm({
        title: '把已有的克隆文件搬过去？',
        body: '新目录：' + dir,
        buttons: [
          { id: 'move', label: '搬过去', kind: 'primary', default: true },
          { id: 'keep', label: '只改以后' },
        ],
      });
      if (migrate === 'cancel') return;
      const res = await rendererApi.post('/api/v1/voice/cache/dir', { dir, migrate: migrate === 'move' });
      if (res?.success) {
        showNotification('缓存目录已改为 ' + (res.dir || dir) + (res.moved ? '，搬了 ' + res.moved + ' 个文件' : ''), 'success');
        refreshCloneCache();
      } else showNotification('改目录失败：' + (res?.detail || res?.error || '未知原因'), 'error');
    } catch (error) { showNotification('改目录失败：' + (error?.message || error), 'error'); }
  });
  document.getElementById('cloneCacheCleanBtn')?.addEventListener('click', async () => {
    const res = await rendererApi.post('/api/v1/voice/cache/cleanup', { only_unsaved: true }).catch(() => null);
    if (res?.ok) {
      showNotification('已清理 ' + (res.removed || 0) + ' 个（释放 ' + ((res.freed_bytes || 0) / 1048576).toFixed(1) + ' MB）', 'success');
      refreshCloneCache();
    } else showNotification('清理失败', 'error');
  });
  refreshCloneCache();
});
