/* delivery-settings.js —— 设置页里的「投递目录」一节
 *
 * 只做三件事：显示"现在会落到哪"、改手动目录、重新检测。
 * 检测在主进程后台跑（5 秒一轮），这里只读状态。
 */
(function () {
    'use strict';

    function $(id) { return document.getElementById(id); }

    function esc(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function paint(status) {
        const el = $('deliveryStatus');
        if (!el) return;
        if (!status) { el.textContent = '读不到投递状态'; return; }
        const detected = status.detected;
        const effective = status.effective || {};
        const lines = [];
        if (detected && detected.projectPath) {
            const name = String(detected.projectPath).split(/[\\/]/).pop();
            lines.push('已检测到剪辑工程：' + name);
            lines.push('落点：' + (effective.dir || detected.audioDir || ''));
            lines.push(detected.derived ? '（取自工程里已有的音频目录）' : '（工程里没有音频目录，落工程根下的「音效」）');
        } else {
            lines.push('没检测到剪辑工程（PR 没开，或窗口标题里没有工程路径）');
            if (status.manualDir) lines.push('会用你指定的目录：' + status.manualDir);
            else lines.push('会落系统临时区 —— 建议先选一个手动目录');
        }
        el.innerHTML = lines.map(function (line) { return '<div>' + esc(line) + '</div>'; }).join('');
        el.style.color = detected ? '#22c55e' : '#f59e0b';
    }

    async function refresh() {
        const api = window.electronAPI && window.electronAPI.delivery;
        if (!api || !api.status) { paint(null); return; }
        try {
            paint(await api.status());
        } catch (error) {
            const el = $('deliveryStatus');
            if (el) { el.textContent = '读取失败：' + (error.message || error); el.style.color = '#ef4444'; }
        }
    }

    let bound = false;
    function bindOnce() {
        if (bound) return;
        $('deliveryPickDir')?.addEventListener('click', async () => {
            const api = window.electronAPI && window.electronAPI.delivery;
            if (!api || !api.pickManualDir) return;
            await api.pickManualDir();
            await refresh();
        });
        $('deliveryClearDir')?.addEventListener('click', async () => {
            const api = window.electronAPI && window.electronAPI.delivery;
            if (!api || !api.setManualDir) return;
            await api.setManualDir('');
            await refresh();
        });
        $('deliveryRefresh')?.addEventListener('click', refresh);
        document.querySelectorAll('.settings-tab').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.id === 'shortcutTabBtn') refresh();
            });
        });
        bound = true;
    }

    window.__initDeliverySettings = function () {
        bindOnce();
        refresh();
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindOnce);
    } else {
        bindOnce();
    }
})();
