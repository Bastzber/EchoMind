/* onboarding.js —— 新用户引导（强制弹窗式，一步一步指着界面说）
 *
 * 为什么单独一个文件：index.html 已经够大了，引导逻辑独立、只依赖全局函数。
 *
 * 触发：localStorage['echomind.onboarding'] 里记的版本号 != 当前版本时，自动跑一次。
 * 手动重看：设置 → 关于与更新 →「再看一次新手引导」，或者控制台 window.startOnboarding()。
 *
 * 形态：整屏压暗 + 目标元素挖个洞高亮 + 旁边气泡（标题 / 说明 / 1-9 进度 / 上一步·下一步·跳过）。
 * 强制：点背景不关、Esc 不关；只有「跳过」和走完才结束（跳过会记已经看过，不再骚扰）。
 */
(function onboarding() {
    'use strict';

    const STORAGE_KEY = 'echomind.onboarding';
    // 将来加了新步骤就把这个串改一下，老用户也会再看一遍
    const VERSION = 'onboarding-2026-12a';

    const STEPS = [
        {
            target: null,
            title: '欢迎用回声 EchoMind',
            body: '这是一个本地音效库：**用大白话描述你要的声音**，它把库里的音效找出来给你听。<br><br>下面 12 步带你把主要功能认一遍，大概 1 分钟。随时可以点右上角「跳过」。',
            place: 'center',
        },
        {
            target: '#oNav',
            title: '① 这里是「库」和「整理」',
            body: '全部音效 / 收藏 / 最近使用，下面是标签管理、操作记录、损坏文件。<br>文件夹树和标签栏按需展开，不占地方。',
            place: 'right',
        },
        {
            target: '#searchInput',
            title: '② 用一句话搜',
            body: '不用记文件名。写「玻璃被击碎那种清脆的声音」「潮湿的木头断裂」这种描述，越具体越准。<br>右边那个 <b>AI</b> 按钮是自然语言搜索。',
            place: 'bottom',
        },
        {
            target: '#soundList',
            title: '③ 列表：单击就播',
            body: '**单击整行**＝选中并从这条开头播放；想只选中不播，点前面的勾选框。<br>空格＝播放/暂停，F2＝重命名，Del＝从库里移除（不删文件）。',
            place: 'top',
            spotlightFull: true,
        },
        {
            target: '#detailAside',
            title: '④ 右边是详情',
            body: '标签、一句话描述、格式时长都能在这看和改。<br>改完描述会自动进搜索索引 —— 你写的话就是将来的搜索依据。',
            place: 'left',
        },
        {
            target: '#descPackMenuBtn',
            title: '⑤ 顶栏这一排工具',
            body: '**导入知识包**：随软件带的描述+标签+向量包，一次套用几万条。<br>右边还有「AI 造音」「采样拟音」「声音克隆」，新东西都在这一排。',
            place: 'bottom',
        },
        {
            target: '#waveformPanel',
            title: '⑥ 底部波形：拖一段就能裁',
            body: '在波形上拖选一段 → **按住选区那块高亮，直接拖到剪辑软件**（Premiere / AE / 剪映都认）。<br>拖出去的同时，这一小段已经存进顶栏「音频裁切临时文件」那个文件夹了。<br>下面还有播放、变速、倒放。',
            place: 'top',
        },
        {
            target: '#trimOutputBtn',
            title: '⑦ 拖出去的片段落在哪',
            body: '新版会自动认出你正在剪的工程：读 Premiere 窗口标题、解开 prproj，**把片段直接放进工程的音效目录**（比如 F:\\你的工程\\音效）。<br>蓝条拖出＝裁好的 WAV；卡片拖出＝原格式副本。按下只暂存，拖起来才落盘，松手没拖走就丢弃。<br>软件不会自动清理落点目录 —— 那是你的工程素材。',
            place: 'bottom',
        },
        {
            target: '#settingsBtn',
            title: '⑧ 设置里看「投递目录」',
            body: '设置 → 快捷键 → **投递目录**：这里显示检测到的剪辑工程和落点目录（绿字＝检测到了，橙字＝没检测到、先落临时区）。<br>没开 Premiere 时也能手动指定一个目录；换目录只对之后的拖拽生效，旧目录里已经落下的文件不会自动搬。',
            place: 'bottom',
        },
        {
            target: '#settingsBtn',
            title: '⑨ 出问题就靠这两个按钮',
            body: '设置 → 关于与更新：<br>**导出诊断包**：把日志、库状态、脱敏配置、环境信息打成一个 zip，出问题时发给作者，比一句「打不开」有用一百倍。<br>**数据体检**：告诉你库里有多少坏文件、缺波形、缺哈希、路径失效，每项都能一键修。',
            place: 'bottom',
        },
        {
            target: '#quickBar',
            before: () => {
                const bar = document.getElementById('quickBar');
                const toggle = document.getElementById('toolDrawerToggle');
                const hidden = bar && (bar.style.display === 'none' || bar.offsetParent === null);
                if (hidden && toggle) { try { toggle.click(); } catch (_e) { } }
            },
            title: '⑩ 工具抽屉：重活都在这',
            body: '重复检测、批量重命名、修复路径、重建索引、AI 分轨、去人声……<br>按 <b>Ctrl+T</b> 收起/展开这一栏。',
            place: 'bottom',
        },
        {
            target: '#settingsBtn',
            title: '⑪ 设置：填 Key、换皮肤',
            body: 'AI 设置里填大模型/语音 Key（只用本地搜索可以不填）。「外观 / 皮肤」里有四款毛玻璃皮肤。<br><br>**这就完了，去用吧。** 想再看一遍：设置 → 关于与更新 →「再看一次新手引导」。',
            place: 'bottom',
        },
    ];

    let index = 0;
    let overlay = null;

    function esc(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // 允许在文案里用 **粗体**（先转义再替换，避免注入）
    function rich(text) {
        // 文案是我们自己写的（不是用户输入），所以直出 HTML：
        // 支持 **粗体** 和换行，`<br>` 也照原样渲染
        return String(text == null ? '' : text)
            .replace(/\*\*([^*]+)\*\*/g, '<b style="color:#fff">$1</b>')
            .replace(/\n/g, '<br>');
    }

    function current() {
        return STEPS[index] || STEPS[0];
    }

    function ensureOverlay() {
        if (overlay && document.body.contains(overlay)) return overlay;
        overlay = document.createElement('div');
        overlay.id = 'onboardingOverlay';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:100000;pointer-events:auto';
        overlay.innerHTML = [
            '<div class="ob-mask" style="position:absolute;inset:0;background:rgba(0,0,0,.62)"></div>',
            '<div class="ob-hole" style="position:absolute;border-radius:12px;box-shadow:0 0 0 2px rgba(107,138,253,.85), 0 0 0 9999px rgba(0,0,0,.62);transition:all .18s ease;pointer-events:none"></div>',
            '<div class="ob-card" style="position:absolute;width:340px;background:#15171d;border:1px solid #2c313c;border-radius:14px;',
            '  box-shadow:0 24px 64px rgba(0,0,0,.6);padding:16px 16px 12px;transition:all .18s ease">',
            '  <div class="ob-head" style="display:flex;align-items:center;gap:8px;margin-bottom:8px">',
            '    <span class="ob-step" style="font-size:11px;color:#8b93a7;letter-spacing:.04em">1 / 10</span>',
            '    <button class="ob-skip" type="button" style="margin-left:auto;background:none;border:0;color:#8b93a7;font:12px inherit;cursor:pointer">跳过</button>',
            '  </div>',
            '  <div class="ob-title" style="font-size:15px;font-weight:600;color:#fff;margin-bottom:6px"></div>',
            '  <div class="ob-body" style="font-size:12.5px;line-height:1.75;color:#c8cedb"></div>',
            '  <div class="ob-acts" style="display:flex;align-items:center;gap:8px;margin-top:14px">',
            '    <button class="ob-prev" type="button" style="height:30px;padding:0 12px;border-radius:8px;border:1px solid #333a45;background:transparent;color:#cfd4e0;font:12px inherit;cursor:pointer">上一步</button>',
            '    <button class="ob-next" type="button" style="height:30px;padding:0 14px;border-radius:8px;border:1px solid #6b8afd;background:#6b8afd;color:#fff;font:12.5px inherit;font-weight:600;cursor:pointer;margin-left:auto">下一步</button>',
            '  </div>',
            '</div>',
        ].join('');
        document.body.appendChild(overlay);

        overlay.querySelector('.ob-skip').addEventListener('click', finish);
        overlay.querySelector('.ob-prev').addEventListener('click', () => go(index - 1));
        overlay.querySelector('.ob-next').addEventListener('click', () => {
            if (index >= STEPS.length - 1) finish();
            else go(index + 1);
        });
        // 强制：点背景什么都不做
        overlay.querySelector('.ob-mask').addEventListener('click', (e) => e.stopPropagation());
        return overlay;
    }

    function placeCard(card, hole, step) {
        const pad = 8;
        const cw = card.offsetWidth || 340;
        const ch = card.offsetHeight || 180;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        let left;
        let top;

        if (step.place === 'center' || !hole.width) {
            left = (vw - cw) / 2;
            top = (vh - ch) / 2;
        } else {
            const wantBottom = step.place === 'bottom';
            const wantTop = step.place === 'top';
            const wantLeft = step.place === 'left';
            if (wantBottom) {
                left = hole.left + hole.width / 2 - cw / 2;
                top = hole.top + hole.height + 14;
            } else if (wantTop) {
                left = hole.left + hole.width / 2 - cw / 2;
                top = hole.top - ch - 14;
            } else if (wantLeft) {
                left = hole.left - cw - 14;
                top = hole.top + hole.height / 2 - ch / 2;
            } else {
                left = hole.left + hole.width + 14;
                top = hole.top + hole.height / 2 - ch / 2;
            }
            // 越界翻转/夹取
            if (top + ch > vh - 12) top = Math.max(12, hole.top - ch - 14);
            if (top < 12) top = Math.min(vh - ch - 12, hole.top + hole.height + 14);
            left = Math.max(12, Math.min(left, vw - cw - 12));
        }
        card.style.left = Math.round(left) + 'px';
        card.style.top = Math.round(top) + 'px';
    }

    function go(next) {
        if (next < 0 || next >= STEPS.length) return;
        index = next;
        const step = current();
        if (typeof step.before === 'function') {
            try { step.before(); } catch (_e) { }
            setTimeout(render, 160);
            return;
        }
        render();
    }

    function render() {
        const step = current();
        const root = ensureOverlay();
        const hole = root.querySelector('.ob-hole');
        const card = root.querySelector('.ob-card');

        root.querySelector('.ob-step').textContent = (index + 1) + ' / ' + STEPS.length;
        root.querySelector('.ob-title').textContent = step.title;
        root.querySelector('.ob-body').innerHTML = rich(step.body || '');
        const prev = root.querySelector('.ob-prev');
        prev.style.visibility = index === 0 ? 'hidden' : 'visible';
        root.querySelector('.ob-next').textContent = index === STEPS.length - 1 ? '开始使用' : '下一步';

        // 找到目标：不存在就退化成居中卡片（不卡住流程）
        const el = step.target ? document.querySelector(step.target) : null;
        if (el && typeof el.scrollIntoView === 'function') {
            try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_e) { }
        }
        let rect = null;
        if (el) {
            const r = el.getBoundingClientRect();
            if (r.width > 4 && r.height > 4) rect = r;
        }

        if (!rect) {
            hole.style.display = 'none';
            card.style.left = '';
            card.style.top = '';
            placeCard(card, { width: 0, height: 0, left: 0, top: 0 }, { place: 'center' });
            return;
        }

        const pad = 6;
        const box = {
            left: Math.max(0, rect.left - pad),
            top: Math.max(0, rect.top - pad),
            width: Math.min(window.innerWidth, rect.width + pad * 2),
            height: Math.min(window.innerHeight, rect.height + pad * 2),
        };
        hole.style.display = 'block';
        hole.style.left = Math.round(box.left) + 'px';
        hole.style.top = Math.round(box.top) + 'px';
        hole.style.width = Math.round(box.width) + 'px';
        hole.style.height = Math.round(box.height) + 'px';
        placeCard(card, box, step);
    }

    function finish() {
        try { localStorage.setItem(STORAGE_KEY, VERSION); } catch (_e) { }
        if (overlay) {
            overlay.remove();
            overlay = null;
        }
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', render);
        if (typeof showNotification === 'function') {
            showNotification('新手引导看完了。想再看一遍：设置 → 关于与更新', 'info');
        }
    }

    function onKey(event) {
        if (!overlay) return;
        // 强制引导：Esc 也不关，只有跳过/走完
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); return; }
        if (event.key === 'ArrowRight' || event.key === 'Enter') {
            event.preventDefault(); event.stopPropagation();
            if (index >= STEPS.length - 1) finish(); else go(index + 1);
            return;
        }
        if (event.key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); go(index - 1); }
    }

    function shouldRun() {
        let seen = '';
        try { seen = localStorage.getItem(STORAGE_KEY) || ''; } catch (_e) { seen = ''; }
        return String(seen) !== String(VERSION);
    }

    function start(force) {
        if (overlay && document.body.contains(overlay)) return;
        if (!force && !shouldRun()) return;
        index = 0;
        ensureOverlay();
        render();
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', render);
    }

    window.startOnboarding = () => start(true);
    window.closeOnboarding = () => finish();

    // 设置 → 关于与更新 里的「再看一次新手引导」
    function bindReplayButton() {
        const btn = document.getElementById('replayOnboardingBtn');
        if (!btn || btn.dataset.bound === '1') return;
        btn.dataset.bound = '1';
        btn.addEventListener('click', () => {
            try { if (typeof closeSettingsModal === 'function') closeSettingsModal(); } catch (_e) { }
            setTimeout(() => start(true), 260);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindReplayButton);
    } else {
        bindReplayButton();
    }

    // 等界面真就绪（后端就绪 + 列表有数据）再弹，避免指着还没渲染出来的元素
    function waitReadyAndStart() {
        if (!shouldRun()) return;
        let tries = 0;
        const timer = setInterval(() => {
            tries += 1;
            const ready = (typeof backendReady === 'undefined' || backendReady)
                && document.querySelectorAll('#soundList .sound-row, #soundList .sound-card').length > 0;
            if (ready || tries > 120) {
                clearInterval(timer);
                if (ready) start(false);
            }
        }, 1000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', waitReadyAndStart);
    } else {
        waitReadyAndStart();
    }
})();
