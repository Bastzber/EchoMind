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
      + doctorRow('duration', '时长 / 采样率为 0', data.zeroDuration, '这些在列表里显示 00:00，播放条也画不出来', '重算时长')
      + doctorRow('waveform', '缺波形', data.waveformPending, '点「补波形」排队重算（失败 ' + (data.waveformFailed || 0) + ' 条）', '补波形')
      + doctorRow('files', '磁盘上找不到', data.missingFiles, Number(data.missingFiles) < 0 ? '本次没扫（deep=false）' : '这些记录指向的文件不在了，走「修复路径」按同名同大小找回', '修复路径')
      + doctorRow('hash', '没有 sha256', data.missingHash, '重复检测和路径修复的第二层匹配都靠它', '补哈希')
      + doctorRow('broken', '损坏文件（解码失败）', data.brokenFiles, (data.brokenReasons || []).length
          ? (data.brokenReasons || []).map(function (r) { return r.kind + ':' + (r.code || '无错误码') + ' ×' + r.count; }).join(' · ')
          : '这些文件解不出波形/音频，列表里显示空波形', '查看')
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
