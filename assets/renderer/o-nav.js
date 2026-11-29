/* o-nav.js —— 左栏顶部换成「库 / 生产 / 整理 / 维护」分组导航（原型 G 的排法）
 *
 * 原来的左栏是「文件夹树 + 标签 + 历史」三块平铺，看着挤；现在把功能入口收进分组导航，
 * 文件夹树仍然留在下面（浏览目录是高频操作，不能藏）。
 *
 * 每一项都复用已有按钮的点击，不新写业务逻辑：
 *   生产三项 → 顶栏 #sfxMenuBtn / #voiceCloneBtn / #recipeMenuBtn
 *   整理/维护 → 工具条里的同名按钮（#quickActions 里按文字找）
 */
(function oNav() {
    'use strict';

    const GROUPS = [
        {
            title: '库',
            items: [
                { label: '全部音效', icon: 'library-big', badge: 'allCount', action: 'all' },
                { label: '收藏', icon: 'star', badge: 'favCount', action: 'favorites' },
                { label: '最近使用', icon: 'history', badge: 'recentCount', action: 'recent' },
            ],
        },

        {
            title: '整理',
            items: [
                { label: '标签管理', icon: 'tags', action: 'tagpanel' },
                { label: '操作记录', icon: 'history', badge: 'usageCount', action: 'history' },
                { label: '我创建的音效', icon: 'sparkles', badge: 'createdCount', action: 'created' },
                { label: '损坏文件', icon: 'alert-triangle', badge: 'brokenCount', action: 'btn:#brokenFilesBtn', danger: true },
            ],
        },

    ];

    function findTool(label) {
        const box = document.getElementById('quickActions');
        if (!box) return null;
        return Array.from(box.querySelectorAll('.quick-btn'))
            .find((btn) => (btn.textContent || '').includes(label)) || null;
    }

    function readBadge(kind) {
        if (kind === 'allCount') {
            const el = document.querySelector('#folderTree .tree-count, #folderTree span');
            return '';
        }
        if (kind === 'usageCount') {
            const list = (typeof readHistory === 'function') ? readHistory('usage') : [];
            return list.length ? String(list.length) : '';
        }
        if (kind === 'favCount') {
            const el = document.getElementById('favoritesCount');
            return el ? el.textContent.trim() : '';
        }
        if (kind === 'createdCount') {
            const el = document.getElementById('createdCount');
            return el ? el.textContent.trim() : '';
        }
        if (kind === 'brokenCount') {
            const el = document.getElementById('brokenFilesCount');
            return el ? el.textContent.trim() : '';
        }
        return '';
    }

    function clickInTree(text) {
        const tree = document.getElementById('folderTree');
        if (!tree) return false;
        const row = Array.from(tree.querySelectorAll('*')).find((el) => {
            if (el.children.length > 3) return false;
            const t = (el.textContent || '').trim();
            return t.startsWith(text) && t.length < 24;
        });
        if (row) { row.click(); return true; }
        return false;
    }

    // 左栏默认只显示分组导航；文件夹树 / 标签 / 历史按需拉出来
    function showDrawer(which) {
        const panels = {
            folder: document.getElementById('folderPanelSection'),
            tag: document.getElementById('tagPanelSection'),
            history: document.getElementById('historyPanels'),
            created: document.getElementById('createdPanels'),
        };
        Object.keys(panels).forEach((key) => {
            const el = panels[key];
            if (!el) return;
            el.classList.toggle('o-drawer-on', key === which);
        });
    }

    // 「最近使用」：把主列表换成使用历史里的那些音效（按时间倒序）
    async function showRecentUsed() {
        // 主列表显示「历史播放记录」；左侧抽屉里显示的是「历史使用记录」
        const list = (typeof readHistory === 'function') ? readHistory('play') : [];
        if (!list.length) {
            showNotification('还没有播放记录：播放过的音效会出现在这里', 'info');
            return;
        }
        const ids = list.map((item) => item.fileId).filter(Boolean).slice(0, 100);
        let sounds = [];
        if (ids.length && typeof rendererApi !== 'undefined') {
            try {
                const data = await rendererApi.get('/api/v1/files/by-ids?ids=' + encodeURIComponent(ids.join(',')));
                const mapper = (typeof mapDbFileToSound === 'function') ? mapDbFileToSound : null;
                const rows = (data && data.files) || [];
                sounds = mapper ? rows.map(mapper) : rows;
            } catch (error) {
                console.warn('[o-nav] 读取最近使用失败', error && error.message);
            }
        }
        if (!sounds.length) {
            showNotification('这些播放记录对应的文件已不在库里', 'warning');
            return;
        }
        if (typeof renderSoundList === 'function') {
            if (typeof currentProject !== 'undefined' && currentProject) { /* 保持工程不变 */ }
            // 标记「当前主列表是最近使用」，好让工具条出现「清空最近使用」
            window.__recentSounds = sounds;
            window.__recentMode = true;
            window.__recentEmpty = false;
            renderSoundList('', sounds);
            const header = document.querySelector('#soundList')?.previousElementSibling;
            showNotification('最近播放 ' + sounds.length + ' 条', 'info');
        } else if (typeof showAllSounds === 'function') {
            showAllSounds();
        }
    }

    function activate(item) {
        const action = item.action || '';
        if (action.startsWith('btn:')) {
            const btn = document.querySelector(action.slice(4));
            if (btn) btn.click();
            return;
        }
        if (action.startsWith('tool:')) {
            const btn = findTool(action.slice(5));
            if (btn) { btn.click(); return; }
            // 工具没加进「常用」条：先展开工具抽屉，提示一下
            const toggle = document.getElementById('toolDrawerToggle');
            const bar = document.getElementById('quickBar');
            if (bar && bar.style.display === 'none' && toggle) toggle.click();
            return;
        }
        if (action === 'history') {
            // 操作记录：左栏那个面板平时是收起的，点这里拉开；再点一次收起
            const panel = document.getElementById('historyPanels');
            const on = panel && panel.classList.contains('o-drawer-on');
            if (on) {
                showDrawer(null);
            } else {
                showDrawer('history');
                // 顺手把列表展开，不然还得再点一次标题
                const listEl = panel && panel.querySelector('.history-block[data-kind="usage"] .history-list');
                if (listEl) {
                    listEl.classList.remove('hidden');
                    const chevron = panel.querySelector('.history-block[data-kind="usage"] .history-chevron');
                    if (chevron) chevron.style.transform = 'rotate(90deg)';
                }
                if (typeof renderHistoryPanels === 'function') renderHistoryPanels();
            }
            return;
        }
        if (action === 'all') {
            showDrawer('folder');
            // 用应用自己的「全部音效」入口，别靠点树节点（树里不一定有那一行）
            if (typeof showAllSounds === 'function') { showAllSounds(); return; }
            clickInTree('全部');
            return;
        }
        if (action === 'favorites') {
            // 收藏行是 app-ui.js 动态建在标签树里的 #favoriteRow，点它会 toggle。
            // 这里直接调 showFavorites()，保证「点一次就看收藏」，不会被 toggle 掉。
            if (typeof showFavorites === 'function') {
                if (typeof setSidebarView === 'function') setSidebarView('favorites');
                document.querySelectorAll('#categoryTree .sidebar-item, #folderTree .sidebar-item')
                    .forEach((el) => el.classList.remove('active'));
                document.getElementById('favoriteRow')?.classList.add('active');
                showFavorites();
                return;
            }
            clickInTree('收藏');
            return;
        }
        if (action === 'recent') {
            showRecentUsed();
            return;
        }
        if (action === 'created') {
            // 我创建的音效：抽屉换成三个来源分类；再点一次收起
            const panel = document.getElementById('createdPanels');
            const on = panel && panel.classList.contains('o-drawer-on');
            if (on) { showDrawer(null); return; }
            showDrawer('created');
            if (typeof openCreatedSounds === 'function') openCreatedSounds();
            return;
        }
        if (action === 'tagpanel') { showDrawer('tag'); return; }
    }

    // 最近使用：右键导航项 → 「清空最近使用（N 条）」（Q1~Q7 定下来的形态）
    function closeRecentMenu() {
        document.getElementById("recentNavMenu")?.remove();
    }
    function openRecentMenu(event) {
        closeRecentMenu();
        const count = (typeof readHistory === "function") ? readHistory("play").length : 0;
        const menu = document.createElement("div");
        menu.id = "recentNavMenu";
        menu.className = "fixed rounded-lg border shadow-xl py-1 w-56";
        menu.style.cssText = "z-index:600;background:var(--bg-secondary);border-color:var(--border-color)";
        const item = document.createElement("button");
        item.type = "button";
        item.className = "w-full flex items-center gap-2 px-3 py-2 text-left text-xs";
        item.style.color = count ? "#f87171" : "var(--text-secondary)";
        if (!count) { item.disabled = true; item.style.opacity = "0.5"; item.style.cursor = "default"; }
        item.innerHTML = '<i data-lucide="eraser" class="w-3.5 h-3.5 opacity-70"></i>'
            + '<span class="flex-1">清空最近使用</span>'
            + '<span class="opacity-50 text-[10.5px]">' + count + ' 条</span>';
        item.addEventListener("click", function (ev) {
            ev.stopPropagation();
            closeRecentMenu();
            if (count) clearRecentUsed();
        });
        menu.appendChild(item);
        document.body.appendChild(menu);
        if (typeof lucide !== "undefined" && lucide.createIcons) lucide.createIcons();
        const rect = menu.getBoundingClientRect();
        const left = Math.min(event.clientX, window.innerWidth - rect.width - 8);
        const top = Math.min(event.clientY, window.innerHeight - rect.height - 8);
        menu.style.left = Math.max(8, left) + "px";
        menu.style.top = Math.max(8, top) + "px";
        setTimeout(function () {
            const off = function (e) { if (!menu.contains(e.target)) { closeRecentMenu(); document.removeEventListener("click", off); } };
            document.addEventListener("click", off);
        }, 50);
    }

    async function clearRecentUsed() {
        const list = (typeof readHistory === "function") ? readHistory("play") : [];
        if (!list.length) { showNotification("最近使用是空的", "info"); return; }
        const pick = await appConfirm({
            title: "清空最近使用（" + list.length + " 条）？",
            icon: "eraser",
            danger: true,
            body: "清的是这份播放清单，不是音效。",
            impact: [
                { label: "会影响", value: "最近使用列表归零" },
                { label: "音效文件", value: "一个都不删，磁盘上的源文件不动" },
                { label: "能恢复吗", value: "10 秒内可撤销；之后再播放会重新记" },
            ],
            note: "清空后 10 秒内还能撤销。",
            buttons: [{ id: "clear", label: "清空 " + list.length + " 条", kind: "danger" }],
        });
        if (pick === "cancel") return;
        const snapshot = list.slice();
        writeHistory("play", []);
        // 按 Q8：留在最近使用视图，只显示空态
        // 注意：必须把同一个数组引用交给 renderSoundList，否则它判定成「换数据源」会退出该模式
        const emptyList = [];
        window.__recentSounds = emptyList;
        window.__recentMode = true;
        window.__recentEmpty = true;
        renderSoundList("", emptyList);
        showRecentUndo(snapshot.length, snapshot);
    }

    function showRecentUndo(count, snapshot) {
        document.getElementById("recentUndoBar")?.remove();
        const bar = document.createElement("div");
        bar.id = "recentUndoBar";
        bar.className = "fixed left-1/2 -translate-x-1/2 bottom-6 z-[600] flex items-center gap-3 px-3 py-2 rounded-lg text-[12px]";
        bar.style.cssText = "background:rgba(20,22,28,.97);border:1px solid rgba(74,222,128,.35);color:#4ade80;box-shadow:0 18px 48px rgba(0,0,0,.55)";
        const text = document.createElement("span");
        text.textContent = "已清空最近使用 " + count + " 条";
        bar.appendChild(text);
        const undo = document.createElement("button");
        undo.type = "button";
        undo.className = "px-2 py-0.5 rounded";
        undo.style.border = "1px solid rgba(74,222,128,.45)";
        undo.textContent = "撤销";
        undo.addEventListener("click", function () {
            writeHistory("play", snapshot);
            bar.remove();
            showNotification("已恢复 " + snapshot.length + " 条最近使用", "success");
            showRecentUsed();
        });
        bar.appendChild(undo);
        document.body.appendChild(bar);
        // 提示别杵太久，10 秒够了（用户反馈 30 秒太久）
        setTimeout(function () { bar.remove(); }, 10000);
    }

    function build() {
        if (document.getElementById('oNav')) return;
        const aside = document.getElementById('leftAside');
        if (!aside) return;

        const nav = document.createElement('nav');
        nav.id = 'oNav';

        GROUPS.forEach((group) => {
            const head = document.createElement('div');
            head.className = 'o-nav-group';
            head.textContent = group.title;
            nav.appendChild(head);
            group.items.forEach((item) => {
                const row = document.createElement('button');
                row.className = 'o-nav-item' + (item.danger ? ' o-nav-danger' : '');
                row.innerHTML = '<i data-lucide="' + item.icon + '" class="o-nav-icon"></i>'
                    + '<span class="o-nav-label">' + item.label + '</span>'
                    + (item.badge ? '<span class="o-nav-badge" data-badge="' + item.badge + '"></span>' : '');
                row.addEventListener('click', () => {
                    Array.from(nav.querySelectorAll('.o-nav-item')).forEach((n) => n.classList.remove('is-on'));
                    row.classList.add('is-on');
                    activate(item);
                });
                // 右键「最近使用」→ 清空入口（工具条那个按钮已删，这里只有一个入口）
                if (item.action === 'recent') {
                    row.addEventListener('contextmenu', (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        openRecentMenu(event);
                    });
                    row.title = '左键查看最近使用；右键可以清空这个列表';
                }
                nav.appendChild(row);
            });
        });

        // 旧左栏残留的「待处理」小标题清掉（那批入口已经并进「整理」组）
        Array.from(aside.children).forEach((child) => {
            if (child === nav) return;
            if (child.tagName === 'DIV' && !child.id && (child.textContent || '').trim() === '待处理') {
                child.remove();
            }
        });

        aside.insertBefore(nav, aside.firstElementChild);
        if (typeof lucide !== 'undefined' && lucide.createIcons) lucide.createIcons();

        // 数字徽标跟着真实数据刷新
        const syncBadges = () => {
            nav.querySelectorAll('[data-badge]').forEach((badge) => {
                const value = readBadge(badge.getAttribute('data-badge'));
                badge.textContent = value || '';
            });
        };
        syncBadges();
        setInterval(syncBadges, 2000);
    }

    function boot() {
        build();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
