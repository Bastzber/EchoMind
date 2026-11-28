/* trim-output.js —— 裁剪输出位置（工具条上的「输出：…」）
 *
 * 以前裁剪出来的片段一律落在软件临时区，用户还得自己复制进剪辑工程。
 * 这里给一个随时可切的选择器：
 *   软件临时区（默认） / 选一个文件夹… / 打开当前目录 / 恢复默认
 * 目录本身复用后端已有的 set-temp-dir（设置里那个「临时文件目录」就是它），
 * 所以不用新管道，切完立刻生效、下次打开还记着。
 */
(function () {
    'use strict';

    let currentDir = '';
    let stats = { count: 0, bytes: 0 };

    function shortName(path) {
        const parts = String(path || '').split(/[\\/]/).filter(Boolean);
        return parts.length ? parts[parts.length - 1] : '临时区';
    }

    function fmtBytes(bytes) {
        const n = Number(bytes || 0);
        if (!n) return '0 B';
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
        if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
        return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    }

    async function readStats() {
        try {
            const r = await rendererApi.get('/api/v1/temp-clips/stats');
            stats = { count: Number(r?.count || 0), bytes: Number(r?.bytes || 0) };
            if (r && r.temp_dir) currentDir = String(r.temp_dir);
        } catch (_e) { /* 后端旧版本没有这个接口就算了 */ }
        return stats;
    }

    async function readDir() {
        try {
            const r = await window.electronAPI?.backendAPI?.getTempDir?.();
            if (r && r.temp_dir) currentDir = String(r.temp_dir);
        } catch (_e) { /* 忽略 */ }
        return currentDir;
    }

    function paint() {
        const label = document.getElementById('trimOutputLabel');
        const btn = document.getElementById('trimOutputBtn');
        if (!label || !btn) return;
        const name = currentDir ? shortName(currentDir) : '临时区';
        label.textContent = name;
        btn.title = (currentDir || '软件临时区') + (stats.count ? '\n里面 ' + stats.count + ' 个文件 · ' + fmtBytes(stats.bytes) : '');
    }

    async function refresh() {
        await readDir();
        await readStats();
        paint();
    }
    window.refreshTrimOutput = refresh;

    function closeMenu() {
        document.getElementById('trimOutputMenu')?.classList.add('hidden');
    }

    function menuItem(icon, text, hint, onClick, accent) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'w-full flex items-center gap-2 px-3 py-2 text-left text-xs hover:bg-white/5';
        if (accent) row.style.color = '#c7d4ff';
        row.innerHTML = '<i data-lucide="' + icon + '" class="w-3.5 h-3.5 opacity-70"></i>'
            + '<span class="flex-1 min-w-0 truncate">' + text + '</span>'
            + (hint ? '<span class="opacity-50 text-[11px]">' + hint + '</span>' : '');
        row.addEventListener('click', async (event) => {
            event.stopPropagation();
            closeMenu();
            await onClick();
        });
        return row;
    }

    function openMenu(anchor) {
        const menu = document.getElementById('trimOutputMenu');
        if (!menu) return;
        menu.innerHTML = '';
        const isDefault = !currentDir;

        const head = document.createElement('div');
        head.className = 'px-3 py-2 text-[11px] opacity-50 border-b';
        head.style.borderColor = 'var(--border-color)';
        head.textContent = currentDir || '软件临时区（默认）';
        menu.appendChild(head);

        menu.appendChild(menuItem('folder',
            isDefault ? '✓ 软件临时区（默认）' : '用软件临时区（默认）',
            stats.count ? stats.count + ' 个文件' : '',
            async () => { await resetTempDirToDefault(); await refreshSleep(); }, !isDefault));

        menu.appendChild(menuItem('folder-open', '选一个文件夹…', '如 F:\\剪辑\\我的短片',
            async () => { await selectTempDir(); await refreshSleep(); }));

        if (currentDir) {
            menu.appendChild(menuItem('external-link', '打开这个目录', '',
                async () => {
                    try { await window.electronAPI?.fileImport?.revealInExplorer?.(currentDir); }
                    catch (e) { showNotification('打开失败: ' + (e?.message || e), 'error'); }
                }));
        }
        if (stats.count) {
            const foot = document.createElement('div');
            foot.className = 'px-3 py-2 text-[11px] opacity-50 border-t';
            foot.style.borderColor = 'var(--border-color)';
            foot.textContent = '现有 ' + stats.count + ' 个裁剪片段 · ' + fmtBytes(stats.bytes)
                + '（清理只删这些 clip_*.wav，你目录里的其它文件不会动）';
            menu.appendChild(foot);
        }

        const rect = anchor.getBoundingClientRect();
        menu.classList.remove('hidden');
        menu.style.left = Math.max(8, Math.min(rect.right - 256, window.innerWidth - 264)) + 'px';
        menu.style.top = (rect.bottom + 6) + 'px';
        if (typeof lucide !== 'undefined' && lucide.createIcons) lucide.createIcons();
    }

    async function refreshSleep() {
        // 选完目录后稍等一下再读，给后端落盘的时间
        await new Promise((r) => setTimeout(r, 300));
        await refresh();
    }

    document.addEventListener('DOMContentLoaded', () => {
        const btn = document.getElementById('trimOutputBtn');
        if (!btn) return;
        btn.addEventListener('click', (event) => {
            event.stopPropagation();
            const menu = document.getElementById('trimOutputMenu');
            if (menu && !menu.classList.contains('hidden')) { closeMenu(); return; }
            openMenu(btn);
        });
        document.addEventListener('click', (event) => {
            if (event.target.closest('#trimOutputBtn') || event.target.closest('#trimOutputMenu')) return;
            closeMenu();
        });
        window.addEventListener('resize', closeMenu);
        refresh();
        // 设置里改过目录也要跟着变
        window.addEventListener('focus', () => { refresh(); });
    });
})();
