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

    const REMEMBER_KEY = 'echomind.trimRemember';
    let currentDir = '';
    let stats = { count: 0, bytes: 0 };

    function rememberEnabled() {
        return localStorage.getItem(REMEMBER_KEY) !== '0';
    }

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

    function openMenu(anchor, keepOpen) {
        const menu = document.getElementById('trimOutputMenu');
        if (!menu) return;
        if (keepOpen) menu.dataset.reopened = '1';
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
        // 记住这个选择（不勾的话下次打开回到默认临时区）
        const rememberRow = document.createElement('button');
        rememberRow.type = 'button';
        rememberRow.className = 'w-full flex items-center gap-2 px-3 py-2 text-left text-xs hover:bg-white/5 border-t';
        rememberRow.style.borderColor = 'var(--border-color)';
        const on = rememberEnabled();
        rememberRow.innerHTML = '<span class="w-[15px] h-[15px] rounded flex items-center justify-center text-[10px] border shrink-0"'
            + ' style="border-color:' + (on ? 'var(--accent-color, #6b8afd)' : '#4b5563') + ';'
            + 'background:' + (on ? 'var(--accent-color, #6b8afd)' : 'transparent') + ';color:#fff">' + (on ? '✓' : '') + '</span>'
            + '<span class="flex-1">记住这个选择</span>'
            + '<span class="opacity-50 text-[10.5px]">下次还用</span>';
        rememberRow.addEventListener('click', (event) => {
            event.stopPropagation();
            localStorage.setItem(REMEMBER_KEY, rememberEnabled() ? '0' : '1');
            closeMenu();
            showNotification(rememberEnabled() ? '已记住，下次打开还用这个目录' : '不再记住，下次打开会回到默认临时区', 'info');
            openMenu(anchor, true);
        });
        menu.appendChild(rememberRow);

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
        menu.style.top = (rect.bottom + 8) + 'px';
        // 顶栏按钮在最上面，菜单一定往下弹；给个高度上限免得跨过整屏
        menu.style.maxHeight = 'calc(100vh - ' + Math.round(rect.bottom + 24) + 'px)';
        menu.style.overflowY = 'auto';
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
        // 上次没勾「记住这个选择」→ 这次启动先回到默认临时区，
        // 免得上一台剪辑工程的目录一直跟着走（后端记的是持久值）
        if (!rememberEnabled()) {
            Promise.resolve()
                .then(() => (typeof resetTempDirToDefault === 'function' ? resetTempDirToDefault() : null))
                .catch(() => {})
                .then(() => refresh());
        } else {
            refresh();
        }
        // 设置里改过目录也要跟着变
        window.addEventListener('focus', () => { refresh(); });
    });

/* ------------------------------------------------------------------
 * 目录写不进去的诊断卡（替代原来的裸 confirm）
 *   - Windows：常见于 Program Files、根目录、只读盘、网络盘
 *   - macOS：TCC 会拦「桌面/文稿/下载/外接盘」以外的地方，要在系统设置里授权
 * 用法：await showDirUnwritableDialog({ path, reason })
 * ------------------------------------------------------------------ */
window.showDirUnwritableDialog = async function showDirUnwritableDialog(options) {
    const opts = options || {};
    const target = String(opts.path || '');
    const isMac = (window.electronAPI && window.electronAPI.platform === 'darwin')
        || /^\/|^~\//.test(target);
    const reason = String(opts.reason || '').trim();

    const steps = isMac
        ? [
            '点「打开系统设置」，在「隐私与安全性 → 完全磁盘访问权限」里把回声勾上',
            '授权之后回来再选一次目录（授权通常要重开软件才完全生效）',
            '嫌麻烦就直接换成「文稿/回声裁剪」这类不需要授权的位置',
        ]
        : [
            '换一个你自己的文件夹，比如「文档\\回声裁剪」—— 最省事',
            '如果是移动硬盘或网络盘，先在资源管理器里试着往里拖一个文件，确认真的能写',
            '一定要用受保护的位置：右键以管理员身份运行回声（不推荐，以后每次都要提权）',
        ];

    const buttons = [{ id: 'cancel', label: '取消' }];
    if (isMac) {
        buttons.push({ id: 'settings', label: '打开系统设置' });
    } else {
        buttons.push({ id: 'reveal', label: '打开文件夹' });
    }
    buttons.push({ id: 'pick', label: '选别的文件夹', kind: 'primary', default: true });

    const pick = await appConfirm({
        title: isMac ? '这个文件夹需要磁盘访问权限' : '这个文件夹写不进去',
        icon: 'shield-alert',
        danger: true,
        body: reason || (isMac
            ? 'macOS 会拦下程序往「桌面 / 文稿 / 下载 / 外接盘」以外的地方写入，直到你在这里授权。'
            : '系统不让普通程序往这里写文件（常见于 Program Files、根目录、只读盘或网络盘）。'),
        path: target,
        steps: steps,
        help: '换目录不影响已经裁好的片段。&#10;&#10;清理临时文件只删软件自己生成的 clip_*.wav，你目录里的其它文件不会被碰。',
        note: '设置没有改动 —— 你现在能用的目录还在。',
        buttons: buttons,
    });

    if (pick === 'settings') {
        try { await window.electronAPI.openPrivacySettings?.(); }
        catch (_e) { showNotification?.('打开系统设置失败，可以手动到「隐私与安全性」里找', 'warning'); }
        return 'settings';
    }
    if (pick === 'reveal') {
        try { await window.electronAPI?.fileImport?.revealInExplorer?.(target); }
        catch (_e) { showNotification?.('打开文件夹失败', 'error'); }
        return 'reveal';
    }
    if (pick === 'pick') {
        await selectTempDir();
        return 'pick';
    }
    return 'cancel';
};
})();
