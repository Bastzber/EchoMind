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
            const data = await rendererApi.get('/api/v1/created-sounds?project_id=' + encodeURIComponent(projectId) + '&recent=0');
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
        // 三个分类就是三个按钮：点哪个，右侧主列表就只显示哪一类。
        // 不做展开、不列最近几条 —— 那种多一层的东西在抽屉里反而是负担。
        box.innerHTML = state.groups.map((group) => {
            const on = state.active === group.source;
            return '<div class="created-row flex items-center gap-2 px-2 py-1.5 rounded cursor-pointer text-[12px]" '
                + 'data-source="' + group.source + '" '
                + 'style="' + (on ? 'background: var(--bg-tertiary); font-weight: 600;' : '') + '">'
                + icon(group.icon)
                + '<span class="truncate">' + group.label + '</span>'
                + '<span class="ml-auto text-[10px] opacity-60">' + (group.count || 0) + '</span>'
                + '</div>';
        }).join('');
        box.querySelectorAll('[data-source]').forEach((row) => {
            row.addEventListener('click', () => {
                const source = row.getAttribute('data-source');
                state.active = source;
                renderList();
                showSource(source);
            });
        });
        refreshIcons();
    }

    // 右侧主列表换成某一个来源的全部文件

    /* ---- 克隆缓存：未入库的生成（审计 F12） ----
     * 以前克隆完只写进 tts_cache，列表里看不到；导出/入库后缓存也不回收，
     * 目录只涨不减、文件名还是纯哈希，用户根本不知道那是自己生成的东西。
     */
    async function renderCloneCache(box) {
        if (!box) return;
        let data = null;
        try {
            data = await rendererApi.get('/api/v1/voice/cache', { timeoutMs: 15000 });
        } catch (_e) { return; }
        const files = (data && data.files) || [];
        if (!files.length) return;
        const mb = ((Number(data.totalBytes) || 0) / 1048576).toFixed(1);
        const unsaved = files.filter((x) => !x.saved_to_library).length;
        const wrap = document.createElement('div');
        wrap.className = 'mx-2 my-2 rounded-lg p-2';
        wrap.style.border = '1px solid var(--border-color)';
        wrap.style.background = 'var(--bg-tertiary)';
        wrap.innerHTML = '<div class="text-[11px] mb-1" style="color:var(--text-secondary)">'
            + '克隆缓存：' + files.length + ' 个（' + mb + ' MB），其中 ' + unsaved + ' 个还没入库'
            + '</div>'
            + '<div class="flex gap-2 mb-1">'
            + '<button class="cc-open px-2 py-0.5 rounded text-[10.5px] border" style="border-color:var(--border-color)">打开缓存目录</button>'
            + '<button class="cc-clean px-2 py-0.5 rounded text-[10.5px] border" style="border-color:var(--border-color)">清理未入库</button>'
            + '</div>'
            + '<div class="cc-list" style="max-height:120px;overflow:auto"></div>';
        const list = wrap.querySelector('.cc-list');
        list.innerHTML = files.slice(0, 20).map((f) => {
            const label = f.text ? String(f.text).slice(0, 24) : String(f.name).slice(0, 24);
            const tag = f.saved_to_library ? '已入库' : (f.exported ? '已导出' : '未入库');
            return '<div class="flex items-center gap-1 py-0.5 text-[10.5px]">'
                + '<span class="truncate flex-1" title="' + String(f.path).replace(/"/g, '&quot;') + '">' + label + '</span>'
                + '<span style="opacity:.5">' + tag + '</span>'
                + '<button class="cc-del px-1 rounded border" data-path="' + String(f.path).replace(/"/g, '&quot;') + '" style="border-color:var(--border-color)">删</button>'
                + '</div>';
        }).join('');
        wrap.querySelector('.cc-open').addEventListener('click', async () => {
            try { await window.electronAPI?.fileImport?.openFolder?.(data.dir); }
            catch (_e) { showNotification('打不开缓存目录', 'error'); }
        });
        wrap.querySelector('.cc-clean').addEventListener('click', async () => {
            const res = await rendererApi.post('/api/v1/voice/cache/cleanup', { only_unsaved: true }).catch(() => null);
            if (res && res.ok) {
                showNotification('已清理 ' + (res.removed || 0) + ' 个未入库的生成（释放 ' + ((res.freed_bytes || 0) / 1048576).toFixed(1) + ' MB）', 'success');
                wrap.remove();
            }
        });
        list.querySelectorAll('.cc-del').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const p = btn.getAttribute('data-path');
                const res = await rendererApi.post('/api/v1/voice/cache/delete', { path: p }).catch(() => null);
                if (res && res.success) { btn.closest('div').remove(); }
                else showNotification('删除失败', 'error');
            });
        });
        box.parentElement ? box.parentElement.insertBefore(wrap, box.nextSibling) : box.appendChild(wrap);
    }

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
            if (source === 'voice_clone') {
                const listBox = document.getElementById('soundList');
                renderCloneCache(listBox).catch(() => {});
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
