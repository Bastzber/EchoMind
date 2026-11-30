/* context-menu-transcode.js —— 右键「转码」弹窗
 * 从 context-menu.js 按功能拆出，全局语义不变（都是 defer 载入的普通脚本）。
 */

// 转码：把剪辑软件不认的格式转成 WAV/MP3（顺手救损坏文件）
function showTranscodeModal(sounds) {
    document.getElementById('transcodeModal')?.remove();
    const list = (sounds || []).filter(Boolean);
    if (!list.length) return;

    const overlay = document.createElement('div');
    overlay.id = 'transcodeModal';
    overlay.className = 'fixed inset-0 z-[310] flex items-center justify-center';
    overlay.style.background = 'rgba(0,0,0,0.55)';
    overlay.innerHTML =
        '<div class="rounded-lg w-[540px] flex flex-col" style="background: var(--bg-secondary); border: 1px solid var(--border-color);">' +
        '  <div class="px-4 py-3 border-b text-sm font-medium" style="border-color: var(--border-color);">转码 ' + list.length + ' 个音频</div>' +
        '  <div class="p-4 space-y-3 text-sm">' +
        '    <div class="flex items-center gap-2"><span class="w-20 opacity-70">目标格式</span>' +
        '      <select id="tcFormat" class="flex-1 px-2 py-1 rounded" style="background: var(--bg-tertiary);">' +
        '        <option value="wav">WAV（无损，剪辑软件都认）</option>' +
        '        <option value="mp3">MP3（体积小）</option>' +
        '      </select></div>' +
        '    <div class="flex items-center gap-2"><span class="w-20 opacity-70">输出到</span>' +
        '      <input id="tcOutDir" type="text" class="flex-1 px-2 py-1 rounded" style="background: var(--bg-tertiary);" placeholder="留空 = 原文件夹下的 _转码 子目录"></div>' +
        '    <label class="flex items-center gap-2 opacity-70"><input id="tcKeepSource" type="checkbox" checked> 转码后替换源文件（库里记录改成新格式，标签/索引保留）</label>' +
        '    <label class="flex items-center gap-2 opacity-70"><input id="tcOverwrite" type="checkbox"> 同名输出文件直接覆盖</label>' +
        '    <div class="flex items-center gap-1"><span class="w-20 opacity-70">说明</span><span class="help-dot" data-help="损坏的文件会自动尽量救回能解码的部分，救回多少算多少。&#10;转码会保留标签和索引，替换源文件后库里记录指向新格式。">?</span></div>' +
        '    <div id="tcProgress" class="text-xs opacity-60 h-4"></div>' +
        '    <div id="tcResults" class="max-h-44 overflow-y-auto text-[11px] space-y-1 pr-1"></div>' +
        '    <div id="tcOutHint" class="text-[11px] opacity-55"></div>' +
        '  </div>' +
        '  <div class="px-4 py-3 flex justify-end gap-2 border-t" style="border-color: var(--border-color);">' +
        '    <button id="tcCancel" class="px-3 py-1 rounded text-xs border" style="border-color: var(--border-color);">取消</button>' +
        '    <button id="tcStart" class="px-3 py-1 rounded text-xs text-white" style="background: #8b5cf6;">开始转码</button>' +
        '  </div>' +
        '</div>';
    document.body.appendChild(overlay);
    overlay.addEventListener('mousedown', (event) => { if (event.target === overlay) overlay.remove(); });
    overlay.querySelector('#tcCancel').addEventListener('click', () => overlay.remove());

    overlay.querySelector('#tcStart').addEventListener('click', async () => {
        const format = overlay.querySelector('#tcFormat').value;
        const outDir = overlay.querySelector('#tcOutDir').value.trim();
        const overwrite = overlay.querySelector('#tcOverwrite').checked;
        const replaceSource = overlay.querySelector('#tcKeepSource')?.checked ?? false;
        const progress = overlay.querySelector('#tcProgress');
        const button = overlay.querySelector('#tcStart');
        button.disabled = true;
        button.style.opacity = '0.5';

        // 列表对象用的是 filePath（历史遗留有 path/file_path 两种），三个都要兼容
        const paths = list.map(item => item.filePath || item.path || item.file_path).filter(Boolean);
        const resultsEl = overlay.querySelector('#tcResults');
        const outHint = overlay.querySelector('#tcOutHint');
        let done = 0, ok = 0, salvaged = 0, failed = 0;
        let firstOutput = '';
        const addRow = (name, state, detail) => {
            if (!resultsEl) return;
            const row = document.createElement('div');
            row.className = 'flex items-start gap-1.5';
            const icon = state === 'ok' ? '✓' : (state === 'warn' ? '⚠' : '✗');
            const color = state === 'ok' ? '#22c55e' : (state === 'warn' ? '#f59e0b' : '#ef4444');
            row.innerHTML = '<span style="color:' + color + '">' + icon + '</span>'
                + '<span class="truncate" title="' + String(name).replace(/"/g, '&quot;') + '">' + name + '</span>'
                + (detail ? '<span class="opacity-45 truncate" title="' + String(detail).replace(/"/g, '&quot;') + '">' + detail + '</span>' : '');
            resultsEl.appendChild(row);
            resultsEl.scrollTop = resultsEl.scrollHeight;
        };
        if (!paths.length) {
            progress.textContent = '';
            addRow('没有选中任何文件', 'fail', '先在列表里选中要转码的音效');
            button.disabled = false; button.style.opacity = '1';
            return;
        }
        const CHUNK = 20;
        for (let i = 0; i < paths.length; i += CHUNK) {
            const chunk = paths.slice(i, i + CHUNK);
            try {
                const result = await rendererApi.post('/api/v1/transcode', {
                    paths: chunk,
                    target_format: format,
                    out_dir: replaceSource ? null : (outDir || null),
                    overwrite,
                    replace_source: replaceSource,
                }, { timeoutMs: 600000 });
                ok += result.ok || 0;
                failed += result.failed || 0;
                salvaged += result.salvaged || 0;
                (result.results || []).forEach((item) => {
                    const name = String(item.source || '').split(/[\\/]/).pop();
                    // 只认成功落盘的结果：失败项的 destination 是不存在的路径，
                    // 拿它去「打开」就会静默无反应（B12）。
                    if (item.ok !== false && item.destination && !firstOutput) firstOutput = item.destination;
                    if (item.ok && item.salvaged) addRow(name, 'warn', '救回（部分数据损坏）');
                    else if (item.ok) addRow(name, 'ok', '');
                    else addRow(name, 'fail', (item.error || '失败').slice(0, 60));
                });
            } catch (error) {
                failed += chunk.length;
                addRow('本批 ' + chunk.length + ' 个', 'fail', (error?.message || String(error)).slice(0, 60));
            }
            done += chunk.length;
            progress.textContent = '进度 ' + done + ' / ' + paths.length + '（成功 ' + ok + '，救回 ' + salvaged + '，失败 ' + failed + '）';
        }
        progress.textContent = '完成：成功 ' + ok + '，其中救回 ' + salvaged + '，失败 ' + failed;
        if (outHint) {
            if (firstOutput) {
                const dir = firstOutput.replace(/[\\/][^\\/]+$/, '');
                outHint.innerHTML = '输出目录：<span class="opacity-80">' + dir + '</span>'
                    + ' <button id="tcOpenOut" class="ml-1 underline">打开</button>';
                outHint.querySelector('#tcOpenOut')?.addEventListener('click', () => {
                    const openDir = dir;
                    const api = window.electronAPI?.fileImport;
                    const run = api?.openFolder ? api.openFolder(openDir) : api?.revealInExplorer?.(firstOutput);
                    Promise.resolve(run).then((res) => {
                        if (res && res.success === false) {
                            showNotification('打开目录失败：' + (res.error || '目录不存在'), 'error');
                        }
                    }).catch((error) => {
                        showNotification('打开目录失败：' + (error?.message || error), 'error');
                    });
                });
            } else if (!outDir) {
                outHint.textContent = '输出位置：每个源文件同级的「_转码」子文件夹';
            }
        }
        if (typeof rememberEvent === 'function') {
            list.slice(0, 20).forEach((item) => rememberEvent('usage', item, '转码'));
        }
        showNotification('转码完成：' + ok + ' 个成功' + (salvaged ? '，' + salvaged + ' 个是救回的' : ''), failed ? 'warning' : 'success');
        if (ok > 0) {
            // 替换模式下文件名/格式变了，刷新列表让用户立刻看到 .wav
            try {
                await loadFilesFromDatabase({ reset: true });
                if (currentSound) renderSoundDetail(currentSound);
            } catch (refreshError) {
                console.warn('[Transcode] 刷新列表失败:', refreshError);
            }
        }
        button.disabled = false;
        button.style.opacity = '1';
    });
    lucide.createIcons();
}
