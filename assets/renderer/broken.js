/* ============================================================
 * 损坏文件管理：分类查看 + 单个/批量清理
 * 清理仅从软件库移除记录，保留磁盘上的原始文件
 * ============================================================ */
(function () {
    'use strict';

    let currentList = [];
    let cleaningAll = false;

    // 打包后页面来自 dsh-app://，相对路径 fetch 会失败；优先用带后端地址的 api
    function apiFetch(path, options) {
        const api = window.SoundBotRenderer?.api;
        if (api && typeof api.fetch === 'function') return api.fetch(path, options);
        return fetch(path, options);
    }

    async function fetchBroken() {
        const resp = await apiFetch('/api/v1/db/broken-files');
        if (!resp.ok) throw new Error('加载失败');
        return (await resp.json()).files || [];
    }

    function updateSidebarCount(n) {
        const el = document.getElementById('brokenFilesCount');
        if (el) el.textContent = n;
        if (n > 0) {
            document.getElementById('brokenFilesBtn').style.display = 'flex';
        } else {
            document.getElementById('brokenFilesBtn').style.display = 'none';
        }
    }

    function fmtSize(bytes) {
        if (!bytes) return '';
        const mb = bytes / 1024 / 1024;
        return mb >= 1 ? mb.toFixed(1) + ' MB' : Math.round(bytes / 1024) + ' KB';
    }

    function errorText(failedArtifacts) {
        if (!failedArtifacts || !failedArtifacts.length) return '索引失败';
        const codes = failedArtifacts.map(a => a.error_code || a.kind).filter((v, i, arr) => arr.indexOf(v) === i);
        const firstMsg = failedArtifacts.find(a => a.error_message)?.error_message || '';
        return codes.join(' / ') + (firstMsg ? ' — ' + firstMsg.slice(0, 80) : '');
    }

    function renderList() {
        const box = document.getElementById('brokenFilesList');
        document.getElementById('brokenFilesModalCount').textContent = currentList.length;
        const cleanupBtn = document.getElementById('cleanupAllBrokenBtn');
        cleanupBtn.disabled = currentList.length === 0 || cleaningAll;
        cleanupBtn.textContent = cleaningAll ? '清理中…' : '一键清理全部';
        if (!currentList.length) {
            box.innerHTML = '<div class="text-sm opacity-50 py-8 text-center">🎉 没有损坏文件</div>';
            return;
        }
        box.innerHTML = '';
        currentList.forEach((f, idx) => {
            const row = document.createElement('div');
            row.className = 'flex items-center gap-3 px-3 py-2.5 rounded-lg mb-2 border' +
                (idx % 2 ? '' : '');
            row.style.borderColor = 'var(--border-color)';
            row.style.background = 'var(--bg-tertiary)';
            const icon = document.createElement('div');
            icon.className = 'w-9 h-9 rounded-md flex items-center justify-center shrink-0';
            icon.style.background = 'rgba(239,68,68,.12)';
            icon.innerHTML = '<i data-lucide="file-x-2" class="w-4 h-4" style="color:#ef4444;"></i>';
            const info = document.createElement('div');
            info.className = 'flex-1 min-w-0';
            const name = document.createElement('div');
            name.className = 'text-sm font-medium truncate';
            name.textContent = f.filename || f.path.split(/[\\/]/).pop();
            const path = document.createElement('div');
            path.className = 'text-[10px] opacity-40 truncate';
            path.textContent = f.path;
            const err = document.createElement('div');
            err.className = 'text-[11px] truncate mt-0.5';
            err.style.color = '#ef4444';
            err.textContent = '❌ ' + errorText(f.failed_artifacts);
            info.appendChild(name); info.appendChild(path); info.appendChild(err);
            const meta = document.createElement('div');
            meta.className = 'text-[10px] opacity-40 shrink-0 text-right mr-2';
            meta.textContent = (f.format || '').toUpperCase() + '\n' + fmtSize(f.file_size);
            // 「重新检测」：先别删，重读一次元数据——读得出来就退回索引队列
            const recheckBtn = document.createElement('button');
            recheckBtn.className = 'px-2.5 py-1.5 rounded-md text-xs font-medium shrink-0 mr-2 transition-colors hover:opacity-80';
            recheckBtn.style.background = 'rgba(59,130,246,.15)';
            recheckBtn.style.color = '#60a5fa';
            recheckBtn.textContent = '重新检测';
            recheckBtn.title = '重新读一次元数据（含 MP3 帧头兜底）：读得出来就自动退回索引队列，不删任何东西';
            recheckBtn.addEventListener('click', () => recheckOne(f));
            // 「打开所在文件夹」：先确认源文件到底还在不在，再决定移除还是删源文件
            const openBtn = document.createElement('button');
            openBtn.className = 'px-2.5 py-1.5 rounded-md text-xs font-medium shrink-0 mr-2 transition-colors hover:opacity-80';
            openBtn.style.background = 'rgba(148,163,184,.15)';
            openBtn.style.color = '#94a3b8';
            openBtn.textContent = '打开文件夹';
            openBtn.title = '在资源管理器里定位这个文件（先看一眼它到底还在不在、多大）';
            openBtn.addEventListener('click', async () => {
                const api = window.electronAPI?.fileImport;
                const st = document.getElementById('brokenFilesStatus');
                try {
                    if (api?.revealInExplorer) {
                        const r = await api.revealInExplorer(f.path);
                        if (r && r.success === false && api.openFolder) {
                            // 文件已不在（被删/改名）：退回打开所在目录
                            const dir = String(f.path).replace(/[\\/][^\\/]+$/, '');
                            await api.openFolder(dir);
                            if (st) st.textContent = '文件不在了，已经打开它所在的文件夹：' + dir;
                        }
                    } else if (api?.openFolder) {
                        await api.openFolder(String(f.path).replace(/[\\/][^\\/]+$/, ''));
                    }
                } catch (err) {
                    if (st) st.textContent = '打不开：' + (err?.message || err);
                }
            });
            const rmBtn = document.createElement('button');
            rmBtn.className = 'px-2.5 py-1.5 rounded-md text-xs font-medium shrink-0 transition-colors hover:opacity-80';
            rmBtn.style.background = 'rgba(239,68,68,.15)';
            rmBtn.style.color = '#ef4444';
            rmBtn.textContent = '移除';
            rmBtn.addEventListener('click', () => removeOne(f));
            row.appendChild(icon); row.appendChild(info); row.appendChild(meta); row.appendChild(openBtn); row.appendChild(recheckBtn); row.appendChild(rmBtn);
            // 界面上显示成 0 KB 的（实际 <1KB）就是彻底坏的文件，
            // 给一个「连源文件一起删」的入口
            if (Number(f.file_size || 0) < 1024) {
                const delSrcBtn = document.createElement('button');
                delSrcBtn.className = 'px-2.5 py-1.5 rounded-md text-xs font-medium shrink-0 ml-2 transition-colors hover:opacity-80';
                delSrcBtn.style.background = 'rgba(239,68,68,.85)';
                delSrcBtn.style.color = '#fff';
                delSrcBtn.textContent = '删除源文件';
                delSrcBtn.title = '这个文件不足 1KB，播放不出声音，可连同磁盘文件一起删（进回收站）';
                // 点了也走同一张卡（默认高亮「删源文件」那条路），不再直接删
                delSrcBtn.addEventListener('click', () => removeOne(f, true));
                row.appendChild(delSrcBtn);
            }
            box.appendChild(row);
        });
        if (window.lucide) { try { lucide.createIcons(); } catch (e) {} }
    }

    async function refresh() {
        try {
            currentList = await fetchBroken();
            renderList();
            updateSidebarCount(currentList.length);
        } catch (e) {
            const st = document.getElementById('brokenFilesStatus');
            if (st) st.textContent = '加载失败: ' + e.message;
        }
    }

    async function recheckOne(f) {
        const status = document.getElementById('brokenFilesStatus');
        if (status) status.textContent = '正在重新检测: ' + f.filename;
        try {
            const url = '/api/v1/db/broken/recheck?path=' + encodeURIComponent(f.path);
            const resp = await apiFetch(url, { method: 'POST' });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) throw new Error(data.detail || '检测失败');
            if (data.ok) {
                if (status) status.textContent = '✅ ' + f.filename + ' 其实能读出来（'
                    + Number(data.duration || 0).toFixed(1) + ' 秒），已退回索引队列，没有删除任何文件';
                await refresh();
            } else {
                if (status) status.textContent = '❌ ' + f.filename + ' 仍然读不出来: ' + (data.error || '未知原因');
            }
        } catch (e) {
            if (status) status.textContent = '检测失败: ' + e.message;
        }
    }

    async function removeOne(f, deleteSource) {
        const size = Number(f.file_size || 0);
        const name = f.filename || String(f.path || '').split(/[\\/]/).pop();
        const tiny = size > 0 && size < 1024;
        // errorText 后面会拖一串（decode_error:unknown｜0.0s｜0Hz｜0ch），这里只留短码
        const why = String(errorText(f.failed_artifacts) || '').split(/—|｜/)[0].trim() || '读不出来';

        // 以前这里是个 confirm（两种模式各一套文案），用户得从文字里分辨。
        // 现在一张卡把两种模式都摆出来：删源文件是红描边、移除记录是主按钮。
        const pick = await appConfirm({
            title: '从库里移除「' + name + '」？',
            icon: 'file-x-2',
            body: '原因：' + why + (size ? '（' + fmtSize(size) + '）' : '') + '。磁盘上的原始文件不会被删除。',
            note: (deleteSource || tiny)
                ? '要连磁盘上的文件一起处理，用红色的「删源文件」（进回收站，可找回）。'
                : '这个文件有内容，不建议直接删磁盘文件，先移除记录就行。',
            help: '移除记录 = 只删软件库里的这一条，磁盘文件原样保留，以后重新导入还能找回来。&#10;&#10;删源文件 = 送进回收站并从库里移除，回收站清空后不可恢复。',
            buttons: [
                { id: 'records', label: '移除记录', kind: 'primary', default: true },
                { id: 'source', label: '删源文件', kind: 'ghost-danger' },
            ],
        });
        if (pick === 'cancel') return;
        const doDeleteSource = pick === 'source';
        const status = document.getElementById('brokenFilesStatus');
        try {
            const url = '/api/v1/db/broken/' + encodeURIComponent(f.path)
                + (doDeleteSource ? '?delete_source=true' : '');
            const resp = await apiFetch(url, { method: 'DELETE' });
            if (!resp.ok) {
                const data = await resp.json().catch(() => ({}));
                throw new Error(data.detail || '移除失败');
            }
            if (status) status.textContent = (doDeleteSource ? '已删除源文件并移除: ' : '已移除: ') + name;
            await refresh();
        } catch (e) {
            if (status) status.textContent = '移除失败: ' + e.message;
        }
    }

    async function cleanupAll() {
        if (cleaningAll) return;
        if (!currentList.length) return;
        // 以前是 confirm 把三条规则挤成一段字。现在是清单卡：清的是哪些、为什么、
        // 会先重新检测（读得出来的不清）都看得见。
        const rows = currentList.map((f) => {
            const name = f.filename || String(f.path || '').split(/[\\/]/).pop();
            const shortWhy = String(errorText(f.failed_artifacts) || '').split(/—|｜/)[0].trim() || '读不出来';
            return { label: name + ' · ' + shortWhy };
        });
        // 先估一下磁盘上还剩哪些（审计 H07：要能分清「文件还在」和「文件已经没了」）
        const paths = currentList.map((f) => f.path || '').filter(Boolean);
        let onDisk = 0;
        try {
            const probe = await apiFetch('/api/v1/db/broken/disk-check', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paths }),
            });
            if (probe.ok) onDisk = Number((await probe.json()).exists_on_disk || 0);
        } catch (_e) { onDisk = -1; }
        const onDiskText = onDisk < 0 ? '（磁盘数量没查到）' : String(onDisk);
        const pick = await appConfirm({
            title: '清理 ' + currentList.length + ' 个损坏文件',
            icon: 'trash-2',
            list: rows,
            warn: '会先重新检测一遍：读得出来的文件不会清，退回索引队列重建，只处理剩下真正读不出来的。'
                + '\n共 ' + currentList.length + ' 条：文件仍在磁盘 ' + onDiskText + ' 条，文件已不存在 '
                + (onDisk < 0 ? '若干' : String(Math.max(0, currentList.length - onDisk))) + ' 条。',
            note: '清理过的会被记住，以后「重读目录」不会再补录回来。',
            buttons: [
                { id: 'records', label: '仅清理 ' + currentList.length + ' 条记录', kind: 'primary', default: true },
                { id: 'source', label: '删除源文件并清理', kind: 'danger', disabled: onDisk === 0 },
                { id: 'cancel', label: '取消' },
            ],
        });
        if (pick !== 'records' && pick !== 'source') return;
        const deleteSource = pick === 'source';
        cleaningAll = true;
        const status = document.getElementById('brokenFilesStatus');
        renderList();
        try {
            const resp = await apiFetch('/api/v1/db/broken/cleanup?delete_source=' + (deleteSource ? 'true' : 'false'), { method: 'POST' });
            const data = await resp.json();
            if (!resp.ok || !data.success) throw new Error(data.detail || '提交失败');
            const jobId = data.job_id || '';
            if (status) status.textContent = `已提交清理 ${data.count || 0} 个文件，正在后台执行…`;
            // 轮询直到清理完成；同时取三类结果（审计 L01：不能只报 removed）
            const deadline = Date.now() + 120000;
            let summary = null;
            while (Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 2000));
                try {
                    if (jobId) {
                        const res = await apiFetch('/api/v1/db/broken/cleanup-result?job_id=' + encodeURIComponent(jobId));
                        if (res.ok) {
                            const info = await res.json();
                            if (info && info.found) { summary = info; break; }
                        }
                    }
                    const remain = (await fetchBroken()).length;
                    updateSidebarCount(remain);
                    if (status) status.textContent = `清理中… 剩余 ${remain} 个`;
                } catch (e) {
                    break;
                }
            }
            if (status) {
                if (summary) {
                    const parts = [];
                    if (summary.removed) parts.push('删除记录 ' + summary.removed + ' 条');
                    if (summary.missing_removed) parts.push('其中「文件已不在磁盘」' + summary.missing_removed + ' 条');
                    if (summary.suppressed) parts.push('保留 ' + summary.suppressed + ' 条（能播放，只是波形放弃重试）');
                    if (summary.healed) parts.push('退回重建 ' + summary.healed + ' 条');
                    status.textContent = '✅ 清理完成：' + (parts.join('；') || '没有需要处理的条目');
                } else {
                    status.textContent = '✅ 清理已提交（结果请在「刷新」后查看）';
                }
            }
            await refresh();
        } catch (e) {
            if (status) status.textContent = '清理失败: ' + e.message;
        } finally {
            cleaningAll = false;
            await refresh();
        }
    }

    function openModal() {
        document.getElementById('brokenFilesModal').classList.remove('hidden');
        document.getElementById('brokenFilesModal').classList.add('flex');
        refresh();
        stampRefresh();
        startAutoRefresh();
    }
    // 别的模块（目录同步修复之类的死胡同提示）可以直接打开它
    window.openBrokenFilesModal = openModal;

    function closeModal() {
        document.getElementById('brokenFilesModal').classList.add('hidden');
        document.getElementById('brokenFilesModal').classList.remove('flex');
        stopAutoRefresh();
    }

    // 审计 H08：面板开着就一直显示打开那一刻的数据。加手动刷新 + 10 秒自动刷新。
    let autoTimer = null;
    function stampRefresh() {
        const el = document.getElementById('brokenFilesLastRefresh');
        if (!el) return;
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        el.textContent = '最后刷新 ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    }
    async function manualRefresh() {
        const btn = document.getElementById('refreshBrokenFilesBtn');
        if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
        const before = currentList.length;
        try { await refresh(); } catch (_e) {}
        const after = currentList.length;
        stampRefresh();
        if (before !== after) {
            const status = document.getElementById('brokenFilesStatus');
            if (status) status.textContent = '损坏文件 ' + before + ' → ' + after;
        }
        if (btn) { btn.disabled = false; btn.textContent = '刷新'; }
    }
    function startAutoRefresh() {
        stopAutoRefresh();
        autoTimer = setInterval(() => {
            // 批量清理 / 单条操作进行中就别插队
            if (cleaningAll) return;
            const modal = document.getElementById('brokenFilesModal');
            if (!modal || modal.classList.contains('hidden')) return;
            manualRefresh();
        }, 10000);
    }
    function stopAutoRefresh() {
        if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    }

    function init() {
        document.getElementById('brokenFilesBtn')?.addEventListener('click', openModal);
        document.getElementById('refreshBrokenFilesBtn')?.addEventListener('click', manualRefresh);
        document.getElementById('closeBrokenFilesModal')?.addEventListener('click', closeModal);
        // 兜底：用捕获阶段的事件委托关窗。
        // 之前 ✕ 点不动，怀疑是某个 z-index 更高的层/拖拽区把点击吃掉了；
        // 委托在捕获阶段先跑，点 ✕ 或点遮罩空白处都能关。
        document.addEventListener('click', (event) => {
            const target = event.target;
            if (!target || !target.closest) return;
            if (target.closest('#closeBrokenFilesModal')) {
                event.stopPropagation();
                closeModal();
                return;
            }
            const modal = document.getElementById('brokenFilesModal');
            if (modal && !modal.classList.contains('hidden') && target === modal) closeModal();
        }, true);
        document.getElementById('cleanupAllBrokenBtn')?.addEventListener('click', cleanupAll);
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') closeModal();
        });
        // 初始加载数量徽标
        fetchBroken().then(list => updateSidebarCount(list.length)).catch(() => {});
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
