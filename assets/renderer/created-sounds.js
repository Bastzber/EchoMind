/* created-sounds.js —— 「我创建的音效」：声音克隆 / AI 造音 / 采样拟音 三类
 *
 * 为什么单独一个文件：左栏那几个抽屉（文件夹 / 标签 / 历史）都是「一个面板一件事」，
 * 这里要的是「一个面板三分类」，还要能展开看最近几条，逻辑放 o-nav 里会挤。
 *
 * 数据来源：GET /api/v1/created-sounds（按 files.source 聚合）+ /{source} 取全量。
 * 折叠状态、展开状态都在内存里，不落盘。
 */
(function createdSounds() {
    'use strict';

    const state = {
        groups: [],
        total: 0,
        expanded: null,     // 展开查看最近几条的 source
        active: null,       // 当前在右侧筛着的 source
        loading: false,
    };

    function icon(name) {
        try {
            if (typeof lucide !== 'undefined' && lucide.icons && lucide.icons[name]) {
                const node = lucide.icons[name];
                return '<i data-lucide="' + name + '" class="w-3.5 h-3.5"></i>';
            }
        } catch (_e) { /* 忽略 */ }
        return '<i data-lucide="' + name + '" class="w-3.5 h-3.5"></i>';
    }

    function refreshIcons() {
        try { if (typeof lucide !== 'undefined') lucide.createIcons(); } catch (_e) { /* 忽略 */ }
    }

    async function load(force) {
        if (state.loading) return;
        if (!force && state.groups.length) return;
        state.loading = true;
        try {
            const projectId = (typeof currentProject !== 'undefined' && currentProject && currentProject.id) || 'default';
            const data = await rendererApi.get('/api/v1/created-sounds?project_id=' + encodeURIComponent(projectId) + '&recent=3');
            state.groups = (data && data.groups) || [];
            state.total = Number((data && data.total) || 0);
            const badge = document.getElementById('createdCount');
            if (badge) badge.textContent = state.total ? String(state.total) : '';
            const totalEl = document.getElementById('createdTotal');
            if (totalEl) totalEl.textContent = state.total ? state.total + ' 条' : '';
        } catch (error) {
            console.warn('[我创建的音效] 读取失败', error && error.message);
            state.groups = [];
        } finally {
            state.loading = false;
        }
    }

    function renderList() {
        const box = document.getElementById('createdList');
        if (!box) return;
        if (!state.groups.length) {
            box.innerHTML = '<div class="px-2 py-2 text-[11px] opacity-50">还没有创建过的声音</div>';
            return;
        }
        box.innerHTML = state.groups.map((group) => {
            const on = state.active === group.source;
            const open = state.expanded === group.source;
            const rows = (group.recent || []).map((item) => {
                const name = String(item.name || '').replace(/</g, '&lt;');
                return '<div class="flex items-center gap-1.5 pl-6 pr-1 py-0.5 text-[11px] opacity-70">'
                    + '<span class="truncate flex-1">' + name + '</span>'
                    + '<span class="opacity-60">' + (item.created_at ? String(item.created_at).slice(5, 16).replace('T', ' ') : '') + '</span>'
                    + '</div>';
            }).join('');
            return '<div class="created-group">'
                + '<div class="created-row flex items-center gap-1.5 px-2 py-1 rounded cursor-pointer text-[12px]" '
                + 'data-source="' + group.source + '" '
                + 'style="' + (on ? 'background: var(--bg-tertiary);' : '') + '">'
                + '<button type="button" class="created-toggle w-3 h-3 shrink-0 opacity-60" data-toggle="' + group.source + '">'
                + (open ? '▾' : '▸') + '</button>'
                + icon(group.icon)
                + '<span class="truncate">' + group.label + '</span>'
                + '<span class="ml-auto text-[10px] opacity-60">' + (group.count || 0) + '</span>'
                + '</div>'
                + (open ? rows : '')
                + '</div>';
        }).join('');

        box.querySelectorAll('[data-toggle]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const source = btn.getAttribute('data-toggle');
                state.expanded = state.expanded === source ? null : source;
                renderList();
            });
        });
        box.querySelectorAll('[data-source]').forEach((row) => {
            row.addEventListener('click', () => {
                const source = row.getAttribute('data-source');
                state.active = source;
                state.expanded = source;
                renderList();
                showSource(source);
            });
        });
        refreshIcons();
    }

    // 右侧主列表换成某一个来源的全部文件
    async function showSource(source) {
        const projectId = (typeof currentProject !== 'undefined' && currentProject && currentProject.id) || 'default';
        try {
            const data = await rendererApi.get(
                '/api/v1/created-sounds/' + encodeURIComponent(source)
                + '?project_id=' + encodeURIComponent(projectId) + '&limit=300'
            );
            const rows = (data && data.files) || [];
            const mapper = (typeof mapDbFileToSound === 'function') ? mapDbFileToSound : null;
            const sounds = mapper ? rows.map(mapper) : rows;
            if (typeof renderSoundList === 'function') {
                window.__recentMode = false;
                window.__createdMode = true;
                window.__createdSource = source;
                renderSoundList('', sounds);
            }
            const label = (state.groups.find((g) => g.source === source) || {}).label || source;
            if (typeof showNotification === 'function') {
                showNotification(rows.length ? label + '：' + rows.length + ' 条' : label + '：还没有文件', rows.length ? 'info' : 'warning');
            }
        } catch (error) {
            if (typeof showNotification === 'function') showNotification('读取失败：' + (error && error.message), 'error');
        }
    }

    async function openDrawer() {
        await load(true);
        renderList();
    }

    window.openCreatedSounds = openDrawer;
    window.showCreatedSource = showSource;
    window.refreshCreatedCounts = () => load(true).then(renderList);

    // 左栏导航第一次画出来之后补一次计数（角标）
    document.addEventListener('DOMContentLoaded', () => {
        setTimeout(() => { load(false).then(renderList); }, 1500);
    });
})();
