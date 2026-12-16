/* 从 index.html 内联脚本拆出来的第 3 段（app-data.js）—— 纯搬家，逻辑未改动 */
async function showFavorites() {
    try {
        activeUserFolder = null;
        const data = await rendererApi.get('/api/v1/favorites?limit=2000');
        const list = ((data && data.files) || []).map(mapDbFileToSound);
        if (typeof clearSoundSelection === 'function') clearSoundSelection();
        allSearchResults = list;
        renderSoundList('', list);
        showNotification(`收藏夹共 ${list.length} 个音效`, 'info');
    } catch (error) {
        showNotification('读取收藏失败: ' + error.message, 'error');
    }
}

// ===== 重复音效检测 =====

// 选备份目录（用系统选择文件夹对话框）

// 查看/恢复"已忽略"的重复组（多分类归属的音效）

// 扫描库目录：把"磁盘上有、库里没有"的音频补录回来（回收站还原 / 手动拷入）
// 目录改名/移动后修库里的路径（同名同大小匹配）
// 修复路径：带真实进度的强制弹窗（原型 B）
// 后端 repair-paths 是长请求（扫全盘 + 逐条写），以前只在开始丢一条 toast，
// 用户完全不知道后台在不在干活。现在一边跑一边问进度接口。
// 修复路径第一步：选扫描范围（用户反馈：以前一点就开始扫，来不及选文件夹）
// 返回 string[] = 用户确认的扫描目录；null = 取消。
async function pickRepairScope() {
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    let libRoots = [];
    let otherRoots = [];
    try {
        const rootsRes = await rendererApi.get('/api/v1/library/roots').catch(() => null);
        libRoots = (rootsRes?.roots || rootsRes?.data || [])
            .map((r) => (typeof r === 'string' ? r : (r.path || r.root || ''))).filter(Boolean);
        const all = await rendererApi.get('/api/v1/library/roots?all=1').catch(() => null);
        otherRoots = (all?.other_roots || []).filter((p) => p && !libRoots.includes(p));
    } catch (_e) { /* 读不到就让后端用库根 */ }

    // 默认勾选：上次用过的范围 → 否则当前库根
    const selected = new Set();
    try {
        const saved = JSON.parse(localStorage.getItem('rpScopeRoots') || '[]');
        if (Array.isArray(saved)) saved.filter(Boolean).forEach((p) => selected.add(p));
    } catch (_e) { /* 忽略坏数据 */ }
    selected.forEach((p) => { if (!libRoots.includes(p) && !otherRoots.includes(p)) otherRoots.push(p); });
    if (!selected.size) libRoots.forEach((p) => selected.add(p));

    return await new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'fixed inset-0 z-[265] flex items-center justify-center';
        overlay.style.backgroundColor = 'rgba(0,0,0,0.55)';
        overlay.innerHTML = '<div class="rounded-xl p-5 w-[520px] max-w-[94vw]"'
            + ' style="background: var(--bg-secondary); border: 1px solid var(--border-color); box-shadow: 0 24px 64px rgba(0,0,0,.6);">'
            + '<div class="text-[15px] font-semibold mb-1">修复路径 · 选择扫描范围</div>'
            + '<div class="text-[11.5px] mb-3" style="color: var(--text-secondary);">'
            + '只在勾选的目录里找同名同大小的文件。别的音效库（比如 D:\\CJ音效库）不勾就不会被扫描，'
            + '不会浪费时间，也不会把它们的同名文件混进候选。</div>'
            + '<div id="rpsList" class="rounded-lg p-2.5 mb-2" style="max-height: 210px; overflow-y: auto; background: var(--bg-tertiary); border: 1px solid var(--border-color);"></div>'
            + '<div class="flex items-center gap-2 mb-3 flex-wrap">'
            + '<button type="button" id="rpsPick" class="px-2.5 py-1 rounded text-[11.5px] border whitespace-nowrap" style="border-color: var(--border-color);">选择文件夹…</button>'
            + '<button type="button" id="rpsDefault" class="px-2.5 py-1 rounded text-[11.5px] border whitespace-nowrap" style="border-color: var(--border-color);">恢复默认（当前库）</button>'
            + '<span class="text-[10.5px] opacity-50">可以有多个，扫多个就都勾上</span>'
            + '</div>'
            + '<div class="text-[11px] mb-3" style="color: var(--text-secondary); opacity:.75;">只读扫描：只改数据库里的路径，不移动、不重命名、不删除磁盘上的任何文件。</div>'
            + '<div class="flex items-center gap-2 justify-end">'
            + '<button type="button" id="rpsCancel" class="px-3 py-1.5 rounded-lg border text-xs" style="border-color: var(--border-color);">取消</button>'
            + '<button type="button" id="rpsStart" class="px-3.5 py-1.5 rounded-lg text-white text-xs font-semibold" style="background:#6b8afd;">开始扫描</button>'
            + '</div></div>';
        document.body.appendChild(overlay);
        try { lucide?.createIcons?.(); } catch (_e) {}

        const list = overlay.querySelector('#rpsList');
        const paint = () => {
            const row = (p, note) => '<label class="flex items-center gap-1.5 py-0.5 cursor-pointer">'
                + '<input type="checkbox" class="rps" data-path="' + esc(p) + '"' + (selected.has(p) ? ' checked' : '') + '>'
                + '<code class="font-mono text-[10.5px] truncate" title="' + esc(p) + '">' + esc(p) + '</code>'
                + (note ? '<span class="text-[10px] opacity-50 shrink-0">' + note + '</span>' : '') + '</label>';
            const extras = [...selected].filter((p) => !libRoots.includes(p) && !otherRoots.includes(p));
            list.innerHTML = (libRoots.length || otherRoots.length || extras.length)
                ? libRoots.map((p) => row(p, '当前库')).join('')
                  + otherRoots.map((p) => row(p, '其它库')).join('')
                  + extras.map((p) => row(p, '手动添加')).join('')
                : '<div class="text-[11px] opacity-60">没读到库根。可以点「选择文件夹…」指定一个，否则会按缺失记录所在的盘符扫描（范围很大）。</div>';
            list.querySelectorAll('.rps').forEach((el) => {
                el.addEventListener('change', () => {
                    const p = el.getAttribute('data-path');
                    if (el.checked) selected.add(p); else selected.delete(p);
                });
            });
        };
        paint();

        const close = (value) => { overlay.remove(); resolve(value); };
        overlay.querySelector('#rpsCancel').addEventListener('click', () => close(null));
        overlay.querySelector('#rpsPick').addEventListener('click', async () => {
            try {
                const picked = await window.electronAPI?.fileImport?.selectFolder?.({ title: '选择要扫描的音效库文件夹' });
                const dirs = (picked?.filePaths || (picked?.folder ? [picked.folder] : []))
                    .filter(Boolean).map((p) => String(p).replace(/[\\/]+$/, ''));
                if (!dirs.length) return;
                dirs.forEach((p) => selected.add(p));
                paint();
            } catch (_e) { /* 取消就算了 */ }
        });
        overlay.querySelector('#rpsDefault').addEventListener('click', () => {
            selected.clear();
            libRoots.forEach((p) => selected.add(p));
            paint();
        });
        overlay.querySelector('#rpsStart').addEventListener('click', () => {
            const chosen = [...selected];
            if (!chosen.length) {
                // 一个都没勾 = 让后端用库根（比扫整盘好），但提醒一下
                try { showNotification('没勾目录，将只扫当前库根', 'info'); } catch (_e) {}
            }
            try { localStorage.setItem('rpScopeRoots', JSON.stringify(chosen)); } catch (_e) {}
            close(chosen);
        });
    });
}

const repairLibraryPaths = async (button) => {
    if (button) button.disabled = true;
    // 第一步：先选扫描范围。用户没确认之前一步都不扫（以前是一点就开始扫，来不及选）。
    const chosenRoots = await pickRepairScope();
    if (!chosenRoots) {
        if (button) button.disabled = false;
        return;
    }
    const scanRoots = chosenRoots.slice();

    const pid = typeof currentProjectId === 'function' ? currentProjectId() : (currentProject?.id || '');
    const api = '/api/v1/db/library/repair-paths' + (pid ? '?project_id=' + encodeURIComponent(pid) : '');
    const progressApi = '/api/v1/db/library/repair-paths/progress' + (pid ? '?project_id=' + encodeURIComponent(pid) : '');

    const overlay = document.createElement('div');
    overlay.className = 'fixed inset-0 z-[260] flex items-center justify-center';
    overlay.style.backgroundColor = 'rgba(0,0,0,0.55)';
    overlay.innerHTML = [
        '<div class="rounded-xl p-5 w-[470px] max-w-[92vw]" style="background: var(--bg-secondary); border: 1px solid var(--border-color); box-shadow: 0 24px 64px rgba(0,0,0,.6);">',
        '  <div class="mb-3">',
        '    <div id="rpTitle" class="text-[15px] font-semibold">正在修复路径</div>',
        '    <div id="rpSub" class="text-xs mt-1" style="color: var(--text-secondary);">正在扫描磁盘，这一步在大库上要几十秒到几分钟</div>',
        '  </div>',
        '  <div class="grid grid-cols-2 gap-2 mb-3">',
        '    <div class="rounded-lg p-2.5" style="background: var(--bg-tertiary); border: 1px solid var(--border-color);"><div class="text-[10.5px]" style="color: var(--text-secondary);">已扫描文件</div><div id="rpScanned" class="text-[17px] font-semibold" style="font-variant-numeric: tabular-nums;">0</div></div>',
        '    <div class="rounded-lg p-2.5" style="background: var(--bg-tertiary); border: 1px solid var(--border-color);"><div class="text-[10.5px]" style="color: var(--text-secondary);">可修复</div><div id="rpFixable" class="text-[17px] font-semibold" style="font-variant-numeric: tabular-nums;">—</div></div>',
        '    <div class="rounded-lg p-2.5" style="background: var(--bg-tertiary); border: 1px solid var(--border-color);"><div class="text-[10.5px]" style="color: var(--text-secondary);">已修正</div><div id="rpApplied" class="text-[17px] font-semibold" style="font-variant-numeric: tabular-nums;">0</div></div>',
        '    <div class="rounded-lg p-2.5" style="background: var(--bg-tertiary); border: 1px solid var(--border-color);"><div class="text-[10.5px]" style="color: var(--text-secondary);">剩余时间</div><div id="rpEta" class="text-[17px] font-semibold" style="font-variant-numeric: tabular-nums;">—</div></div>',
        '  </div>',
        '  <div id="rpScope" class="mb-2 text-[11px] leading-relaxed" style="color: var(--text-secondary);">扫描范围：读取库根…</div>',
        '  <div id="rpCurrent" class="mb-2 text-[10.5px] font-mono truncate" style="color: var(--text-secondary); opacity:.7;"></div>',
        '  <div class="h-1.5 rounded-full overflow-hidden" style="background: var(--bg-tertiary);">',
        '    <div id="rpBar" class="h-full" style="width: 8%; background: linear-gradient(90deg,#4b6bd6,#6b8afd); transition: width .3s;"></div>',
        '  </div>',
        '  <div id="rpLog" class="mt-3 rounded-lg p-2.5 text-[11px] leading-relaxed font-mono overflow-hidden" style="height: 92px; background: #0d0e12; border: 1px solid var(--border-color); color: var(--text-secondary);"></div>',
        '  <div id="rpAmbigWrap" class="mt-3 hidden">',
        '    <div class="text-[11px] mb-1" style="color: var(--text-secondary);">下列同名文件分不清，请挑一个（默认选哈希对得上的那个）：</div>',
        '    <div id="rpAmbig" class="rounded-lg p-2 text-[11px]" style="max-height: 150px; overflow-y: auto; background: var(--bg-tertiary); border: 1px solid var(--border-color);"></div>',
        '  </div>',
        '  <div class="flex items-center gap-2 mt-4 text-xs" style="color: var(--text-secondary);">',
        '    <span id="rpElapsed">已用 0 秒</span><span class="flex-1"></span>',
        '    <button id="rpCancel" class="px-3 py-1.5 rounded-lg border hover:bg-white/5" style="border-color: var(--border-color);">关掉</button>',
        '    <button id="rpConfirm" class="px-3.5 py-1.5 rounded-lg text-white font-semibold hidden" style="background: #6b8afd;">确认修正</button>',
        '  </div>',
        '</div>'
    ].join('');
    document.body.appendChild(overlay);
    lucide?.createIcons?.();

    const $ = (id) => overlay.querySelector('#' + id);
    // 扫描范围在这一步已经确定（第一步选的），这里只做只读展示。
    (() => {
        const scope = $('rpScope');
        if (!scope) return;
        const list = scanRoots.length ? scanRoots : ['（未指定，按当前库根扫描）'];
        scope.innerHTML = '扫描范围：'
            + list.map((p) => '<code class="font-mono">' + String(p).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</code>').join('、')
            + '<br>只读扫描，找同名同大小的文件；<b>只改数据库里的路径，不动磁盘文件</b>';
    })();
    const startedAt = Date.now();
    const logs = [];
    let phase = 'scan';
    let snap = { phase: 'scan', scanned: 0 };
    let planToken = '';

    const pushLog = (text) => {
        logs.push(text);
        while (logs.length > 4) logs.shift();
        $('rpLog').innerHTML = logs.map((line) => '<div>' + String(line)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</div>').join('');
    };

    const setPhase = (next, title, sub) => {
        phase = next;
        if (title) $('rpTitle').textContent = title;
        if (sub) $('rpSub').textContent = sub;
    };

    const paint = () => {
        const scanned = Number(snap.scanned || 0);
        const fixable = snap.fixable === undefined || snap.fixable === null ? null : Number(snap.fixable);
        const applied = Number(snap.applied || 0);
        const total = Number(snap.total || 0);
        $('rpScanned').textContent = scanned ? scanned.toLocaleString() : '0';
        $('rpFixable').textContent = fixable === null ? '—' : String(fixable);
        $('rpApplied').textContent = String(applied);
        if (phase === 'apply' && total > 0) {
            const left = Math.max(0, total - applied);
            $('rpEta').textContent = left === 0 ? '—' : Math.max(1, Math.round(left * 0.8)) + ' 秒';
        } else {
            $('rpEta').textContent = '—';
        }
        const pct = phase === 'scan'
            ? Math.min(90, 8 + (scanned / 65125) * 70)
            : (total > 0 ? Math.round((applied / total) * 100) : 100);
        $('rpBar').style.width = Math.max(6, pct) + '%';
        $('rpElapsed').textContent = '已用 ' + Math.round((Date.now() - startedAt) / 1000) + ' 秒';
        // 正在扫哪个目录（后端每 2000 个文件回报一次，带「第 N/M 个根」前缀）
        const cur = $('rpCurrent');
        if (cur) {
            cur.textContent = snap.current_dir ? '正在扫描：' + String(snap.current_dir) : '';
            cur.title = snap.current_dir ? String(snap.current_dir) : '';
        }
    };

    const elapsedTimer = setInterval(paint, 1000);
    const pollTimer = setInterval(async () => {
        try {
            const next = await rendererApi.get(progressApi, { timeoutMs: 8000 });
            if (!next || next.phase === 'idle') return;
            const prev = snap;
            snap = next;
            if (next.phase === 'scan' && (prev.scanned !== next.scanned)) {
                pushLog('扫描中… 已找到 ' + Number(next.scanned || 0).toLocaleString() + ' 个音频文件');
            }
            if (next.phase === 'scan' && next.current_dir && next.current_dir !== prev.current_dir) {
                pushLog('正在扫描 ' + String(next.current_dir));
            }
            if (next.phase === 'apply' && prev.applied !== next.applied) {
                pushLog('写入 ' + Number(next.applied || 0) + ' / ' + Number(next.total || 0) + ' 条');
            }
            paint();
        } catch (_error) { /* 进度接口抖动不影响主流程 */ }
    }, 500);

    const close = () => {
        clearInterval(pollTimer);
        clearInterval(elapsedTimer);
        overlay.remove();
        if (button) button.disabled = false;
    };

    let onConfirm = null;
    $('rpCancel').addEventListener('click', () => {
        // 主请求还在飞：只关窗口，不动后台（后端会自己跑完）
        close();
    });
    $('rpConfirm').addEventListener('click', () => {
        $('rpConfirm').classList.add('hidden');
        if (onConfirm) onConfirm();
    });

    pushLog('开始扫描磁盘…');
    paint();

    try {
        const scopeBody = () => (scanRoots.length ? { roots: scanRoots } : {});
    const preview = await rendererApi.post(api, { dry_run: true, ...scopeBody() }, { timeoutMs: 600000 });
        snap = { ...snap, ...preview, phase: 'planned' };
        paint();
        if (!preview.fixable) {
            setPhase('done', '没有可修复的路径',
                '缺失 ' + preview.missing + ' 条，其中 ' + preview.not_found + ' 条在磁盘上找不到');
            pushLog('扫描完成：缺失 ' + preview.missing + ' 条，磁盘上找不到 ' + preview.not_found + ' 条');
            $('rpBar').style.width = '100%';
            return;
        }
        planToken = preview.plan_token || '';
        const layers = preview.by_layer || {};
        const contentN = Number(preview.content_matched || layers.content || 0);
        const sizeMismatchN = Number(preview.size_mismatch || layers.size_mismatch || 0);
        const goneN = Number(preview.gone || layers.gone || 0);
        setPhase('planned', '找到 ' + preview.fixable + ' 条可自动修',
            (contentN ? '改名重连 ' + contentN + ' 条 · ' : '')
            + '需你确认 ' + (preview.ambiguous || 0) + ' 条 · 找不到 ' + (preview.not_found || 0) + ' 条'
            + '　（库根重映射 ' + (layers.root_remap || 0) + ' / 相对路径 ' + (layers.tail || 0)
            + ' / 哈希 ' + (layers.hash || 0) + ' / 父目录 ' + (layers.parent || 0)
            + ' / 内容相同 ' + contentN + ' / 唯一 ' + (layers.unique || 0) + '）');
        pushLog('扫描完成：缺失 ' + preview.missing + ' 条，自动可修 ' + preview.fixable + ' 条'
            + (contentN ? '（其中 ' + contentN + ' 条是名字改了、内容一样）' : ''));
        // 审计 J02：三类分开说清楚，别把「文件还在、只是改了名」也报成找不到
        if (goneN) pushLog('确实不在磁盘上：' + goneN + ' 条（只能清理或重新找文件）');
        if (sizeMismatchN) pushLog('有同大小但内容不同：' + sizeMismatchN + ' 条（可能重新编码/剪辑过，需人工确认）');
        if (preview.ambiguous) pushLog('同名歧义 ' + preview.ambiguous + ' 条，列在下面等你挑');

        const picks = new Map();
        const ambiguousItems = Array.isArray(preview.ambiguous_items) ? preview.ambiguous_items : [];
        // 审计 K03：歧义项以前默认被强制带上（「确认修正 54 条」= 50 自动 + 4 歧义）。
        // 同大小 ≠ 同内容，可能完全是另一个文件，用户必须能表达「这条先不修」。
        const ambState = new Map();   // old_path -> { selected: path, enabled: bool }
        const ambPatchCount = () => Array.from(ambState.values())
            .filter((st) => st.enabled && st.selected).length;
        const refreshConfirmLabel = () => {
            const btn = $('rpConfirm');
            if (btn) btn.textContent = '确认修正 ' + (preview.fixable + ambPatchCount()) + ' 条';
        };
        if (ambiguousItems.length) {
            const wrap = $('rpAmbigWrap');
            const box = $('rpAmbig');
            box.innerHTML = ambiguousItems.map((group, gi) => {
                // 候选字段归一化（审计 K02）：后端曾经把候选项当字符串塞，前端读 cand.path
                // 得到 undefined → 下拉框只显示"undefined"，确认时把字面量 "undefined" 写进库。
                const candPathOf = (cand) => {
                    if (!cand) return '';
                    if (typeof cand === 'string') return cand;
                    return String(cand.path || cand.file || cand.full_path || cand.fullPath || '');
                };
                const cands = (group.candidates || []).map((cand) => ({
                    path: candPathOf(cand),
                    score: (cand && cand.score) || 0,
                    sha256: (cand && cand.sha256) || '',
                })).filter((cand) => cand.path && cand.path !== 'undefined');
                const suggested = String(group.suggest || (cands[0] && cands[0].path) || '');
                picks.set(group.old_path, cands.length ? suggested : '');
                const options = cands.length
                    ? cands.map((cand) => {
                        const tail = String(cand.path).replace(/\\/g, '/').split('/').slice(-3).join('/');
                        return '<option value="' + String(cand.path).replace(/"/g, '&quot;')
                            + '"' + (cand.path === suggested ? ' selected' : '') + '>'
                            + tail + (cand.score === 1 ? ' ✓哈希' : '') + '　' + String(cand.sha256 || '').slice(0, 8) + '</option>';
                    }).join('')
                    : '<option value="">（没有可用候选，只能跳过这条）</option>';
                const reasonText = String(group.reason || '');
                const hint = /同大小/.test(reasonText) ? '　<span style="color:#e2b354">可能重新编码，试听后再决定</span>' : '';
                const canFix = cands.length > 0;
                ambState.set(group.old_path, {
                    selected: canFix ? suggested : '',
                    enabled: false,          // 默认不修，用户主动勾选才提交
                });
                return '<div class="mb-2" data-old="' + String(group.old_path).replace(/"/g, '&quot;') + '">'
                    + '<label class="flex items-center gap-1.5 cursor-pointer">'
                    + '<input type="checkbox" class="rp-amb-on"' + (canFix ? '' : ' disabled') + '>'
                    + '<span style="color: var(--text-primary);">'
                    + String(group.filename || group.old_path).split(/[\\/]/).pop() + '</span>'
                    + '<span style="opacity:.6">' + (group.size ? (group.size / 1024).toFixed(0) + ' KB' : '') + '</span>'
                    + '</label>'
                    + (reasonText ? '<div class="text-[10.5px] opacity-50 mt-0.5">' + reasonText + hint + '</div>' : '')
                    + '<select class="rp-pick mt-1 w-full rounded px-2 py-1 text-[11px]" style="background:#0d0e12;border:1px solid var(--border-color);color:var(--text-primary)">'
                    + '<option value="">（跳过，不修这条）</option>' + options + '</select></div>';
            }).join('');
            box.querySelectorAll('[data-old]').forEach((row) => {
                const oldPath = row.getAttribute('data-old');
                const chk = row.querySelector('.rp-amb-on');
                const sel = row.querySelector('select.rp-pick');
                const sync = () => {
                    const st = ambState.get(oldPath) || { selected: '', enabled: false };
                    st.selected = sel ? sel.value : '';
                    st.enabled = !!(chk && chk.checked && st.selected);
                    ambState.set(oldPath, st);
                    if (st.enabled) picks.set(oldPath, st.selected);
                    else picks.delete(oldPath);
                    refreshConfirmLabel();
                };
                // 用户没勾复选框却在下拉里选了目标 → 视为要修，自动勾上（少点一次）
                if (sel) sel.addEventListener('change', () => {
                    const st = ambState.get(oldPath);
                    if (sel.value && chk && !chk.checked) chk.checked = true;
                    if (!sel.value && chk) {
                        chk.checked = false;
                        // 选回「跳过」时，下拉复位到第一条可用候选，方便再来一次
                        const first = Array.from(sel.options).find((o) => o.value);
                        if (first) sel.value = first.value;
                    }
                    sync();
                });
                if (chk) chk.addEventListener('change', () => {
                    if (chk.checked && sel && !sel.value) {
                        const first = Array.from(sel.options).find((o) => o.value);
                        if (first) sel.value = first.value;
                    }
                    sync();
                });
                sync();
            });
            wrap.classList.remove('hidden');
        }

        const confirmBtn = $('rpConfirm');
        confirmBtn.textContent = '确认修正 ' + (preview.fixable + ambPatchCount()) + ' 条';
        confirmBtn.classList.remove('hidden');
        refreshConfirmLabel();

        const result = await new Promise((resolve) => {
            onConfirm = async () => {
                setPhase('apply', '正在写入数据库', '逐条改路径，单条冲突不影响其余');
                pushLog('开始写入…');
                try {
                    // 只提交「绝对路径」的决策（审计 K02：以前会把字符串 "undefined" 提交上去）
                    const badDecisions = [];
                    const decisions = Array.from(picks.entries())
                        .map(([oldPath, newPath]) => ({ old_path: oldPath, new_path: String(newPath || '') }))
                        .filter((item) => {
                            const ok = /^[A-Za-z]:[\\/]/.test(item.new_path) || /^\\\\/.test(item.new_path);
                            if (!ok) badDecisions.push(item);
                            return ok;
                        });
                    if (badDecisions.length) {
                        pushLog('跳过 ' + badDecisions.length + ' 条没有有效候选的记录');
                    }
                    const res = await rendererApi.post(api, { dry_run: false, plan_token: planToken, decisions, ...scopeBody() }, { timeoutMs: 900000 });
                    resolve(res);
                } catch (error) {
                    resolve({ __error: error });
                }
            };
        });

        if (result && result.__error) throw result.__error;
        snap = { ...snap, phase: 'done', applied: (result.updated || 0) + (result.merged || 0), total: result.fixable };
        setPhase('done', '修复完成',
            '已修正 ' + result.updated + ' 条' + (result.merged ? '，合并 ' + result.merged + ' 条' : '')
            + (result.conflicts ? '，冲突 ' + result.conflicts + ' 条' : ''));
        pushLog('完成：修正 ' + result.updated + ' 条，合并 ' + result.merged + ' 条，冲突 ' + result.conflicts + ' 条');
        // K03：被校验挡下来的手工选择要说清楚为什么，别静默
        const rejected = Array.isArray(result.rejected_decisions) ? result.rejected_decisions : [];
        if (rejected.length) {
            pushLog('有 ' + rejected.length + ' 条手工选择没通过校验（未改动）：');
            rejected.slice(0, 4).forEach((item) => {
                const name = String(item.new || '').split(/[\\/]/).pop();
                pushLog('　' + name + '：' + (item.reason || '无法确认'));
            });
        }
        $('rpBar').style.width = '100%';
        $('rpCancel').textContent = '完成';
        await loadFilesFromDatabase({ reset: true });
        await loadFolderStats(true);
        showNotification('已修正 ' + result.updated + ' 条路径', 'success');
    } catch (error) {
        setPhase('error', '修复失败', String(error?.message || error));
        pushLog('失败：' + String(error?.message || error));
        $('rpCancel').textContent = '关闭';
    }
};


// 按备份清单把文件还原回原目录（备份是复制，所以原文件可能还在）

// 处理重复副本：records=只删记录 / source=移入回收站 / backup=复制到备份目录

// 重复组里"优先保留哪一份"：默认中文名优先（英文原名当副本删掉）
let duplicateKeepPreference = 'cjk';

const nameCjkScore = (filePath) => {
    const name = String(filePath || '').split(/[\\/]/).pop() || '';
    const cjk = (name.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (name.match(/[A-Za-z]/g) || []).length;
    if (!cjk) return -latin;          // 纯英文名：越长越靠后
    return cjk * 3 - latin;           // 中文越多分越高，英文越少越靠前
};

const preferredKeepIndex = (files) => {
    if (duplicateKeepPreference !== 'cjk' || !Array.isArray(files) || files.length < 2) return 0;
    let best = 0;
    let bestScore = nameCjkScore(files[0].path);
    for (let i = 1; i < files.length; i += 1) {
        const score = nameCjkScore(files[i].path);
        if (score > bestScore) { best = i; bestScore = score; }
    }
    return best;
};

const splitGroupByPreference = (group) => {
    const at = preferredKeepIndex(group.files);
    const keep = group.files[at] || group.files[0];
    const dups = group.files.filter((_, i) => i !== at).map(file => file.path);
    return { keep, dups };
};

// 用户文件夹里手动加入的单个音效


// 从目录树里摘掉被删掉的目录（含子目录），删完立刻生效，不用等重新拉取


// 后端 tags 列是 JSON 字符串，前端统一转成数组（否则 .slice().map 会炸）


// 点击文件夹：直接从后端按目录前缀拉取文件，而不是过滤本地已加载的
// 分页数据（本地可能只有几百条，点大目录会是空的）。
const folderFilter = { path: '', cursor: null, total: 0, loading: false };




// 数据库忙（比如刚删上千条、索引任务在写）时首屏请求会失败，
// 以前会直接渲染成空态，看起来像"数据全没了"。这里做几次退避重试。

let fileListTagFilter = '';

// ==================== EVENT LISTENERS ====================
document.addEventListener('DOMContentLoaded', async () => {
    console.log('[Frontend] DOMContentLoaded 开始执行');
    console.log('[Frontend] window.electronAPI:', window.electronAPI);
    console.log('[Frontend] window.electronAPI?.backendAPI:', window.electronAPI?.backendAPI);

    // ========== 独立浮动面板模式（浮窗窗口加载同一页面，仅显示目标面板） ==========
    const FLOAT_ID = (window.electronAPI?.floatPanel?.floatId?.()) || null;
    if (FLOAT_ID) {
        document.body.dataset.floatMode = FLOAT_ID;
        // 隐藏主布局区域（CSS 兜底 + JS 显式）
        ['header', '#mainContent', '#waveformResizer', '#playerFooter'].forEach(sel => {
            const el = document.querySelector(sel);
            if (el) el.style.display = 'none';
        });
        // 目标面板移入 host（保持 DOM 与绑定不破坏）
        const host = document.createElement('div');
        host.id = 'floatHost';
        document.body.appendChild(host);
        const section = document.querySelector(`[data-panel="${FLOAT_ID}"]`);
        if (section) host.appendChild(section);
        if (FLOAT_ID === 'waveform') {
            const footer = document.getElementById('playerFooter');
            if (footer) host.appendChild(footer);
        }
        // 浮窗标题栏（无边框窗口拖动区 + 停靠/关闭）
        const bar = document.createElement('div');
        bar.className = 'float-win-bar';
        const titleSpan = document.createElement('span');
        const titles = { folder: '文件夹', category: '分类', ai: 'AI 助手', waveform: '波形' };
        titleSpan.textContent = titles[FLOAT_ID] || '回声';
        const btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;gap:6px;';
        const dockBtn = document.createElement('button');
        dockBtn.textContent = '⬇ 停靠';
        dockBtn.addEventListener('click', () => window.electronAPI?.floatPanel?.dock(FLOAT_ID));
        const closeBtn = document.createElement('button');
        closeBtn.textContent = '✕ 关闭';
        closeBtn.addEventListener('click', () => window.electronAPI?.floatPanel?.close(FLOAT_ID));
        btnRow.appendChild(dockBtn); btnRow.appendChild(closeBtn);
        bar.appendChild(titleSpan); bar.appendChild(btnRow);
        document.body.insertBefore(bar, document.body.firstChild);

        // 浮窗：接收主窗口推送的当前音效 → 同步波形与声音
        window.electronAPI?.floatPanel?.onSoundChanged?.((payload) => {
            const s = payload?.sound;
            if (!s?.filePath) return;
            // 波形/选中态同步（主窗口正在播放时跳过预加载，直接走播放路径）
            selectSound(s, { preload: !payload?.playing });
            if (payload?.playing) {
                selectAndPlaySound(s);
            } else if (audioPlayer) {
                audioPlayer.pause();
                isPlaying = false;
                stopPlaybackAnimation?.();
                updatePlaybackUI?.();
                updatePlayButtonState?.();
            }
        });
    } else {
        // 主窗口：浮窗打开时把当前选中音效推过去
        window.electronAPI?.floatPanel?.onRequestCurrent?.((_id) => {
            if (currentSound?.filePath) {
                window.electronAPI.floatPanel.broadcastSound(buildSoundBroadcast(currentSound));
            }
        });
    }
            
    // 绑定输入弹窗事件
    document.getElementById('inputModalCancel').addEventListener('click', hideInputModal);
    document.getElementById('inputModalConfirm').addEventListener('click', confirmInputModal);
    document.getElementById('inputModalField').addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            confirmInputModal();
        }
    });
    document.getElementById('inputModal').addEventListener('click', (e) => {
        if (e.target.id === 'inputModal') {
            hideInputModal();
        }
    });

    // 绑定新建文件夹按钮事件
    const addFolderBtn = document.getElementById('addFolderBtn');
    if (addFolderBtn) {
        addFolderBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showInputModal(i18n.t('folder.new.title'), i18n.t('folder.new.placeholder'), (name) => {
                if (name && name.trim()) {
                    createUserFolder(name.trim());
                }
            });
        });
    }

    document.getElementById('reconcileIndexBtn')?.addEventListener('click', () => {
        runProjectIndexAction('reconcile');
    });
    document.getElementById('rebuildIndexBtn')?.addEventListener('click', () => {
        showIndexRebuildDialog();
    });

    // 本地登记的标签（没有关联任何音效时也能出现在面板里）
    try {
        window.__localTags = JSON.parse(localStorage.getItem('echomind.localTags') || '[]');
    } catch (_) {
        window.__localTags = [];
    }
    document.getElementById('aiSearchBtn')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        runAiSearch();
    });
    document.getElementById('dupCheckBtn')?.addEventListener('click', () => {
        document.getElementById('settingsDropdown').classList.add('hidden');
        showDuplicatesModal();
    });
    document.getElementById('aboutAppBtn')?.addEventListener('click', () => {
        document.getElementById('settingsDropdown').classList.add('hidden');
        document.getElementById('settingsDropdown').classList.remove('visible');
        showAboutDialog();
    });
    document.getElementById('checkUpdateMenuBtn')?.addEventListener('click', () => {
        document.getElementById('settingsDropdown').classList.add('hidden');
        document.getElementById('settingsDropdown').classList.remove('visible');
        checkForUpdatesFromMenu();
    });
    document.getElementById('sortSelect')?.addEventListener('change', () => {
        // 用最近一次渲染的数据源重画；直接拿搜索框文本会把搜索结果换成整库
        if (lastRenderArgs) renderSoundList(lastRenderArgs.filter, lastRenderArgs.sounds);
        else renderSoundList(document.getElementById('searchInput')?.value || '');
    });
    document.getElementById('recipeMenuBtn')?.addEventListener('click', () => openRecipeModal());
    document.getElementById('recipeCloseBtn')?.addEventListener('click', () => {
        if (recipeState.recording) stopRecipeRecording();
        document.getElementById('recipeModal').classList.add('hidden');
        document.getElementById('recipeModal').classList.remove('flex');
    });
    // 环境音：按住拖动 → 连续合成；拟音：点一下 → 演奏一步
    const padEl = document.getElementById('recipePad');
    padEl?.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        recipeState.padDragging = true;
        const params = recipePadParams(e);
        if (recipeState.current && recipeState.current.mode === 'env') {
            startStems(params.x, params.y);
        } else {
            triggerRecipeHit(params);
        }
    });
    padEl?.addEventListener('mousemove', (e) => {
        // 必须按住左键才动，松开后光标位置不再影响声音
        if (!recipeState.padDragging || !recipeState.ambiencePlaying) return;
        const params = recipePadParams(e);
        updateStems(params.x, params.y);
    });
    const endDrag = () => { recipeState.padDragging = false; };
    window.addEventListener('mouseup', endDrag);
    padEl?.addEventListener('mouseleave', endDrag);
    document.getElementById('recipeStopAmbience')?.addEventListener('click', () => stopStems());
    document.getElementById('recipeRecordBtn')?.addEventListener('click', () => {
        if (recipeState.recording) stopRecipeRecording(); else startRecipeRecording();
    });
    document.getElementById('recipePlayBtn')?.addEventListener('click', () => {
        const session = recipeState.lastSession;
        if (!session) return;
        const button = document.getElementById('recipePlayBtn');
        toggleRecipeAudio(session.url, 'session', null);
        button.textContent = (recipeAudioOwner === 'session') ? '暂停试听' : '试听录制';
    });
    document.getElementById('recipeCloseBtn')?.addEventListener('click', () => {
        stopRecipeAudio();
        stopAmbience();
    });
    document.getElementById('recipeSaveBtn')?.addEventListener('click', (event) => {
        // 两选一：存进音效库（要等索引）／直接另存到文件夹（立刻能用）
        const session = (typeof recipeState !== 'undefined' && recipeState.lastSession) || null;
        if (!session) { showNotification('先录一段再保存', 'info'); return; }
        if (typeof openRecipeSaveMenu === 'function') {
            openRecipeSaveMenu(event.currentTarget, {
                name: (recipeState.current ? recipeState.current.name : 'recipe') + '-' + Date.now(),
                file_path: session.file_path,
                url: session.url,
            });
        } else {
            saveRecipeSession();
        }
    });
    document.getElementById('recipeResetLayers')?.addEventListener('click', () => {
        if (recipeState.current) selectRecipe(recipeState.current);
    });
    document.getElementById('recipeVariation')?.addEventListener('change', (e) => {
        recipeState.variation = Number(e.target.value) || 0;
    });
    document.getElementById('viewListBtn')?.addEventListener('click', () => setViewMode('list'));
    document.getElementById('viewCardBtn')?.addEventListener('click', () => setViewMode('card'));
    applyViewMode();
    bindPlaybackRateAndReverse();
    bindChannelBar();
    bindHistoryPanels();
    bindVoiceClone();
    bindNavFish();
    (function bindFishToggle() {
        const btn = document.getElementById('fishToggleBtn');
        const label = document.getElementById('fishToggleLabel');
        const paint = () => {
            const hidden = localStorage.getItem('echomind.fishHidden') === '1';
            if (label) label.textContent = hidden ? '叫出回声' : '藏起回声';
        };
        paint();
        btn?.addEventListener('click', () => {
            const hidden = localStorage.getItem('echomind.fishHidden') === '1';
            localStorage.setItem('echomind.fishHidden', hidden ? '0' : '1');
            fishApplyVisibility();
            paint();
        });
    })();
    loadEffectPresets().then(() => renderEffectPanel(currentSound || null));
    document.getElementById('detailToggleBtn')?.addEventListener('click', () => setDetailPanelOpen(!detailPanelOpen));
    document.getElementById('detailCloseBtn')?.addEventListener('click', () => setDetailPanelOpen(false));
    // 启动时默认展开详情面板（用户点「详情」或 ✕ 可收起）
    setDetailPanelOpen(true);

    initAudioPlayer();
    bindPlayerContextMenu();
    initializeWaveformResizeObserver();
    document.getElementById('waveformRetryBtn').addEventListener('click', () => {
        if (!currentSound) return;
        currentSound.waveform = null;
        currentSound.peaks = null;
        currentSound.waveformError = null;
        loadWaveformForSound(currentSound, { force: true });
    });
    renderFolderTree();
    updateCategoryData();
    renderSoundList();
    drawMainWaveform();

    await initializeRuntimeConfig();
            
    // 异步检查后端状态，不阻塞界面加载
    ensureBackendReady().then(async (isReady) => {
        if (isReady) {
            const projectLoaded = await loadCurrentProject();
            if (!projectLoaded) {
                await loadFilesFromDatabase();
                await loadUserFolders();
                renderFolderTree();
                updateCategoryData();
                renderSoundList();
            }
            // 标签计数用后端全库统计，避免只统计到已加载的分页
            loadTagStats();
            await refreshProjectIndexStatus();
            // 兜底：列表要是还空着，5 秒后自己再拉一次（最多 4 次）
            (function watchEmptyList() {
                let tries = 0;
                const tick = () => {
                    if (soundData.length > 0 || fileListLoading) return;
                    if (tries >= 4) return;
                    tries += 1;
                    console.warn('[Library] 列表还是空的，自动重试第 ' + tries + ' 次');
                    loadFilesFromDatabase({ reset: true }).catch(() => {});
                    setTimeout(tick, 5000);
                };
                setTimeout(tick, 5000);
            })();
        } else {
            const diskSpaceText = document.getElementById('diskSpaceText');
            if (diskSpaceText) {
                diskSpaceText.textContent = '后端未就绪';
            }
        }
    });

    // 确保所有图标都被正确初始化
    lucide.createIcons();

    // 延迟再次初始化，确保动态生成的图标也能显示
    setTimeout(() => {
        lucide.createIcons();
    }, 100);
            
    // 初始化主题切换按钮状态
    // 当前浅色模式 -> 显示月亮（可切换到深色）
    // 当前深色模式 -> 显示太阳（可切换到浅色）
    const isDark = document.documentElement.classList.contains('dark');
    const sunIcon = document.getElementById('themeIconSun');
    const moonIcon = document.getElementById('themeIconMoon');
    const lightText = document.getElementById('themeTextLight');
    const darkText = document.getElementById('themeTextDark');
    if (sunIcon && moonIcon && lightText && darkText) {
        if (isDark) {
            // 深色模式：显示太阳（可切换回浅色）
            moonIcon.classList.add('hidden');
            sunIcon.classList.remove('hidden');
            lightText.classList.add('hidden');
            darkText.classList.remove('hidden');
        } else {
            // 浅色模式：显示月亮（可切换到深色）
            sunIcon.classList.add('hidden');
            moonIcon.classList.remove('hidden');
            lightText.classList.remove('hidden');
            darkText.classList.add('hidden');
        }
    }
            
    // 初始化磁盘空间显示
    updateDiskSpaceDisplay();
    // 定期更新磁盘空间（每30秒）
    setInterval(updateDiskSpaceDisplay, 30000);

    // 初始化模型状态检查
    checkModelStatus();
    // 模型状态很少变，30 秒一次就够（原来 5 秒一次，一天 1.7 万次，
    // 正好撞在索引器卡住的那些窗口上 —— 审计 B02）
    setInterval(checkModelStatus, 30000);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) checkModelStatus();
    });
    // 索引进度自适应轮询：有处理中的任务时 2 秒刷新，空闲时 15 秒
    let indexPollTimer = null;
    const scheduleIndexPoll = (delay) => {
        if (indexPollTimer) clearTimeout(indexPollTimer);
        indexPollTimer = setTimeout(async () => {
            indexPollTimer = null;
            if (!backendReady) {
                scheduleIndexPoll(5000);
                return;
            }
            const status = await refreshProjectIndexStatus();
            // 波形补算不进"忙"的判断：库里有 1.6 万条待补波形（审计 C02），
            // 一算进去界面就永远停在 2 秒轮询，自己把自己打成 45 次/分。
            const busy = Boolean(
                status
                && (Number(status.artifacts?.audio_vector?.pending || 0)
                    + Number(status.artifacts?.audio_vector?.processing || 0)
                    + Number(status.artifacts?.text_vector?.pending || 0)
                    + Number(status.artifacts?.text_vector?.processing || 0)) > 0
            );
            scheduleIndexPoll(busy ? 3000 : 20000);
        }, delay);
    };
    scheduleIndexPoll(3000);

    // ==================== 阈值调整功能 ====================
    let currentSearchThreshold = 0.15; // 默认阈值
    const modelStatusDisplay = document.getElementById('modelStatusDisplay');
    const thresholdPopup = document.getElementById('thresholdPopup');
    const thresholdSlider = document.getElementById('thresholdSlider');
    const thresholdValue = document.getElementById('thresholdValue');
            
    if (thresholdValue) thresholdValue.textContent = currentSearchThreshold.toFixed(2);

    // 点击模型状态按钮显示/隐藏阈值弹窗
    modelStatusDisplay.addEventListener('click', (e) => {
        e.stopPropagation();
        thresholdPopup.classList.toggle('hidden');
        thresholdPopup.classList.toggle('visible');
        if (!thresholdPopup.classList.contains('hidden')) {
            describeThreshold(parseInt(thresholdSlider.value));
        }
    });
            
    // 点击其他地方关闭阈值弹窗
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#thresholdPopup') && !e.target.closest('#modelStatusDisplay')) {
            thresholdPopup.classList.add('hidden');
            thresholdPopup.classList.remove('visible');
        }
    });
            
    // 阈值 -> 一句人话，告诉用户现在是什么效果
    const thresholdEffectEl = document.getElementById('thresholdEffect');
    const describeThreshold = (value) => {
        if (thresholdValue) thresholdValue.textContent = (value / 100).toFixed(2);
        if (!thresholdEffectEl) return;
        let text = '适中：相关度 0.15 以上都会出现';
        if (value < 10) text = '很宽松：几乎沾边就会出来，结果多但要自己筛';
        else if (value < 25) text = '适中：相关度 0.15 上下都会出现';
        else if (value < 50) text = '偏严：只留比较像的，结果少一些但更准';
        else if (value < 75) text = '很严：只留高度相似的，容易搜不到';
        else text = '极严：基本只出几乎一样的声音';
        thresholdEffectEl.textContent = '当前：' + text;
    };

    const resetThresholdBtn = document.getElementById('thresholdResetBtn');
    resetThresholdBtn?.addEventListener('click', () => {
        thresholdSlider.value = '15';
        thresholdSlider.dispatchEvent(new Event('input'));
        thresholdSlider.dispatchEvent(new Event('change'));
    });

    // 滑块值变化时更新显示
    thresholdSlider.addEventListener('input', (e) => {
        const value = parseInt(e.target.value);
        currentSearchThreshold = value / 100;
        thresholdValue.textContent = currentSearchThreshold.toFixed(2);
        describeThreshold(value);
                
        // 更新滑块颜色渐变
        const percent = value;
        thresholdSlider.style.setProperty('--threshold-percent', percent + '%');
                
        // 根据阈值改变数值颜色
        if (value < 15) {
            thresholdValue.style.backgroundColor = '#22c55e'; // 绿色-宽松
            thresholdValue.style.color = '#fff';
        } else if (value < 40) {
            thresholdValue.style.backgroundColor = '#3b82f6'; // 蓝色-适中
            thresholdValue.style.color = '#fff';
        } else if (value < 70) {
            thresholdValue.style.backgroundColor = '#f59e0b'; // 橙色-严格
            thresholdValue.style.color = '#fff';
        } else {
            thresholdValue.style.backgroundColor = '#ef4444'; // 红色-非常严格
            thresholdValue.style.color = '#fff';
        }
    });
            
    // 滑块释放时触发搜索（如果有搜索词）
    thresholdSlider.addEventListener('change', () => {
        const searchQuery = document.getElementById('searchInput').value.trim();
        if (searchQuery && searchQuery.length >= 2) {
            // 重新搜索
            currentSearchQuery = searchQuery;
            currentSearchPage = 1;
            allSearchResults = [];
            hasMoreResults = true;
            loadSearchResults(searchQuery, 1, true);
        }
        showNotification(`搜索阈值已调整为 ${currentSearchThreshold.toFixed(2)}`, 'success');
    });

    // 窗口调整大小时重新绘制波形和更新拖拽按钮位置
    let resizeTimeout;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimeout);
        resizeTimeout = setTimeout(() => {
            drawMainWaveform();
            if (selectionStart !== null && selectionEnd !== null) {
                updateDragHandlePosition();
            }
        }, 100);
    });
    // Settings
    document.getElementById('settingsBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        toggleSettings();
    });
            
    // 导入已并进「文件」菜单，独立导入按钮不再存在；这里保留兼容写法
    document.getElementById('importBtn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const dropdown = document.getElementById('importDropdown');
        if (!dropdown) return;
        dropdown.classList.toggle('hidden');
        dropdown.classList.toggle('visible');
        document.getElementById('settingsDropdown')?.classList.add('hidden');
        document.getElementById('settingsDropdown')?.classList.remove('visible');
    });
            
    // 点击其他地方关闭下拉菜单
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#settingsDropdown') && !e.target.closest('#settingsBtn')) {
            document.getElementById('settingsDropdown').classList.add('hidden');
            document.getElementById('settingsDropdown').classList.remove('visible');
        }
        const importDropdown = document.getElementById('importDropdown');
        if (importDropdown && !e.target.closest('#importDropdown') && !e.target.closest('#importBtn')) {
            importDropdown.classList.add('hidden');
            importDropdown.classList.remove('visible');
        }
    });
            
    document.getElementById('themeToggle')?.addEventListener('click', toggleTheme);
            
    // 临时文件目录按钮
    document.getElementById('tempDirBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        selectTempDir();
    });
            
    // 恢复默认临时文件目录按钮
    document.getElementById('resetTempDirBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        resetTempDirToDefault();
    });
            
            
    document.querySelectorAll('.setting-option').forEach(btn => {
        btn.addEventListener('click', () => {
            updateSetting(btn.dataset.type, btn.dataset.value);
        });
    });
            
    // 首次启动设置弹窗事件
    document.getElementById('firstTimeSelectDirBtn').addEventListener('click', firstTimeSelectDir);
    document.getElementById('firstTimeUseDefaultBtn').addEventListener('click', firstTimeUseDefault);
    document.getElementById('firstTimeConfirmBtn').addEventListener('click', firstTimeConfirm);
            
    initProjectManagement();
    checkFirstTimeSetup();
            
    // ==================== 初始化语言设置 ====================
    // 默认中文；启动时静默切换，不弹提示
    let savedLang = localStorage.getItem('soundbot_language');
    if (!savedLang) {
        savedLang = 'zh';
        localStorage.setItem('soundbot_language', 'zh');
    }
    i18n.setLang(savedLang);
    // 更新语言按钮状态
    updateSetting('lang', savedLang, { notify: false });

    // Search - 支持本地和后端语义搜索（带分页加载）
    let searchTimeout = null;
    let currentSearchQuery = '';
    let currentSearchPage = 1;
    let isLoadingMore = false;
    let hasMoreResults = true;
            
    // 搜索不再边打字边出结果：输入框只接收文本，按回车才发起检索。
    // AI 搜索也不自动触发，必须点右侧「AI」按钮。
    const searchInputEl = document.getElementById('searchInput');
    const runKeywordSearch = async () => {
        document.getElementById('searchHistoryMenu')?.classList.add('hidden');
        // 审计 R03：回车后收起浮层并让输入框失焦，否则浮层会继续挡住结果
        try { searchInputEl.blur(); } catch (_e) { /* 忽略 */ }
    const query = searchInputEl.value.trim();
        activeUserFolder = null; // 搜索/清空都会换列表，移出入口不再适用
        setSidebarView(null);
        // M4：tag:标签名 → 直接按标签筛选
        if (/^tag[:：]/i.test(query)) {
            const name = query.replace(/^tag[:：]/i, '').trim();
            if (!name) return;
            try {
                const page = await rendererApi.get(
                    '/api/v1/files?limit=500&tag=' + encodeURIComponent(name)
                    + '&project_id=' + encodeURIComponent(currentProject?.id || 'default')
                );
                if (typeof clearSoundSelection === 'function') clearSoundSelection();
                allSearchResults = ((page && page.files) || []).map(mapDbFileToSound);
                renderSoundList('', allSearchResults);
                showNotification(`标签「${name}」共 ${allSearchResults.length} 个音效`, 'info');
            } catch (error) {
                showNotification('标签筛选失败: ' + error.message, 'error');
            }
            return;
        }
        if (!query) {
            currentSearchQuery = '';
            allSearchResults = [];
            aiResultMode = false;
            folderFilter.path = '';
            if (typeof clearSoundSelection === 'function') clearSoundSelection();
            renderSoundList('');
            return;
        }
        if (!backendReady) {
            renderSoundList(query);
            return;
        }
        currentSearchQuery = query;
        currentSearchPage = 1;
        allSearchResults = [];
        aiResultMode = false;
        folderFilter.path = '';
        hasMoreResults = true;
        isLoadingMore = false;
        rememberSearch(query);
        await loadSearchResults(query, 1, true);
    };

    searchInputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (searchTimeout) clearTimeout(searchTimeout);
            runKeywordSearch();
        } else if (e.key === 'Escape') {
            searchInputEl.value = '';
            currentSearchQuery = '';
            allSearchResults = [];
            aiResultMode = false;
            folderFilter.path = '';
            renderSoundList('');
        }
    });

    searchInputEl.addEventListener('input', () => {
        // 清空输入时恢复完整列表；其余情况等回车
        if (!searchInputEl.value.trim()) {
            currentSearchQuery = '';
            allSearchResults = [];
            aiResultMode = false;
            folderFilter.path = '';
            renderSoundList('');
        }
    });
            
    // 加载搜索结果（分页）
    // 语义结果后台补充：先用关键词层秒出结果，再等语义层返回后替换。
    // 目的：搜索框不再等 8 秒，语义排序仍然保留。
    window.__searchSeq = window.__searchSeq || 0;

    async function loadSemanticSupplement(query, seq) {
        if (!query || !query.trim()) return;
        try {
            const payload = rendererSearch.buildPayload({
                query,
                topK: 400,
                // 语义补充用更高的阈值，避免弱相关结果污染关键词结果
                threshold: Math.max(currentSearchThreshold || 0, 0.3),
                page: 1,
                pageSize: 50,
                projectId: currentProject?.id,
                fast: false
            });
            const result = await rendererApi.post('/api/v1/search', payload);
            if (window.__searchSeq !== seq) return;   // 期间又搜了别的词，丢弃
            const items = (result && result.results) || [];
            if (!items.length) return;

            const mapped = items.map((r, index) => {
                const libraryMatch = soundData.find(sound => sound.filePath === r.audio_file.path);
                const fileId = r.audio_file.id || r.audio_file.file_uuid || libraryMatch?.fileId || null;
                return {
                    id: fileId || Date.now() + index,
                    fileId,
                    name: r.audio_file.filename,
                    category: '搜索结果',
                    duration: (r.audio_file.duration || 0) * 1000,
                    tags: ['AI搜索'],
                    filePath: r.audio_file.path,
                    size: r.audio_file.size || 0,
                    type: '.' + r.audio_file.format,
                    similarity: r.score,
                    semanticScore: r.metadata?.semantic_score,
                    keywordScore: r.metadata?.keyword_score,
                    keywordOnly: r.metadata?.keyword_only,
                    matchMode: r.metadata?.match_mode || '',
                    matchedTokens: r.metadata?.matched_tokens || [],
                    missingTokens: r.metadata?.missing_tokens || [],
                    aiDescription: r.metadata?.ai_description || '',
                    lastModified: new Date()
                };
            });
            if (!mapped.length) return;
            // 只追加关键词结果里没有的文件，避免把更准的关键词结果挤掉
            const existing = new Set((allSearchResults || []).map(s => s.filePath));
            const extra = mapped.filter(s => s.filePath && !existing.has(s.filePath));
            if (!extra.length) {
                showNotification('语义检索：没有更多相关结果', 'info');
                return;
            }
            allSearchResults = (allSearchResults || []).concat(extra);
            renderSoundList('', allSearchResults, { preserveRendered: true });
            void hydrateResultMeta(extra).then((changed) => {
                if (changed) renderSoundList('', allSearchResults);
            });
            showNotification('语义结果已补充 ' + extra.length + ' 条', 'success');
        } catch (error) {
            // 语义层失败不影响已经显示的关键词结果
            console.warn('[Search] 语义补充失败:', error);
        }
    }

    async function loadSearchResults(query, page, isNewSearch = false) {
        if (isLoadingMore || !hasMoreResults) return;

        if (isNewSearch) window.__searchSeq = (window.__searchSeq || 0) + 1;
        const searchSeq = window.__searchSeq;

        isLoadingMore = true;

        // 显示搜索框加载动画
        document.getElementById('searchIcon').classList.add('hidden');
        document.getElementById('searchLoadingSpinner').classList.remove('hidden');

        // 清空结果区并显示搜索状态
        const soundListContainer = document.getElementById('soundList');
        if (isNewSearch) {
                    soundListContainer.innerHTML = `
                        <div class="flex flex-col items-center justify-center py-16 opacity-60">
                            <div class="animate-spin w-8 h-8 mb-3" viewBox="0 0 24 24" fill="none">
                                <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray="31.4 31.4" opacity="0.25"></circle>
                                <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" stroke-width="3" stroke-linecap="round"></path>
                            </div>
                            <p class="text-sm opacity-70">正在搜索"${query}"...</p>
                        </div>`;
        }

        try {
            const searchRequest = rendererSearch.buildPayload({
                query,
                topK: 400,
                threshold: currentSearchThreshold,
                page,
                pageSize: 50,
                projectId: currentProject?.id,
                fast: true
            });
            const result = await rendererApi.post('/api/v1/search', searchRequest);

            // 隐藏加载动画
            document.getElementById('searchIcon').classList.remove('hidden');
            document.getElementById('searchLoadingSpinner').classList.add('hidden');

            if (result && result.results && result.results.length > 0) {
                // 将后端结果转换为前端格式
                const newSounds = result.results.map((r, index) => {
                    const libraryMatch = soundData.find(sound => sound.filePath === r.audio_file.path);
                    const fileId = r.audio_file.id || r.audio_file.file_uuid || libraryMatch?.fileId || null;
                    return {
                        id: fileId || Date.now() + index + (page - 1) * 50,
                        fileId,
                        name: r.audio_file.filename,
                        category: '搜索结果',
                        duration: (r.audio_file.duration || 0) * 1000,
                        tags: ['AI搜索'],
                        filePath: r.audio_file.path,
                        size: r.audio_file.size || 0,
                        type: '.' + r.audio_file.format,
                        similarity: r.score,
                        semanticScore: r.metadata?.semantic_score,
                        keywordScore: r.metadata?.keyword_score,
                        keywordOnly: r.metadata?.keyword_only,
                        matchMode: r.metadata?.match_mode || '',
                        matchedTokens: r.metadata?.matched_tokens || [],
                        missingTokens: r.metadata?.missing_tokens || [],
                        aiDescription: r.metadata?.ai_description || '',
                        lastModified: new Date()
                    };
                });
                        
                if (isNewSearch) {
                    // 换数据源就清空勾选：看不见的勾选会让批量操作误伤（Q15）
                    if (typeof clearSoundSelection === 'function') clearSoundSelection();
                    allSearchResults = newSounds;
                } else {
                    allSearchResults = allSearchResults.concat(newSounds);
                }
                        
                // 更新分页状态
                currentSearchPage = result.page;
                hasMoreResults = currentSearchPage < result.total_pages;
                        
                // 渲染结果
                document.getElementById('searchHistoryMenu')?.classList.add('hidden');
                renderSoundList('', allSearchResults, { preserveRendered: !isNewSearch });
                // 本地搜索同样只有文件名和分数：批量补描述和系统标签
                void hydrateResultMeta(allSearchResults).then((changed) => {
                    if (changed && currentSearchQuery === query) renderSoundList('', allSearchResults);
                });

                if (isNewSearch) {
                    showNotification(`已显示 ${allSearchResults.length} 个结果，正在补充语义结果…`, 'success');
                    loadSemanticSupplement(query, searchSeq);
                }
            } else if (isNewSearch) {
                // 搜索返回空结果
                allSearchResults = [];
                renderSoundList('', []);
            }
        } catch (error) {
            console.error('搜索失败:', error);
            showNotification('搜索失败: ' + error.message, 'error');
            // 隐藏加载动画并降级到本地搜索
            document.getElementById('searchIcon').classList.remove('hidden');
            document.getElementById('searchLoadingSpinner').classList.add('hidden');
            renderSoundList(query);
        } finally {
            isLoadingMore = false;
        }
    }
            
    // 滚动加载更多
    const soundListContainer = document.getElementById('soundList');
    soundListContainer.addEventListener('scroll', () => {
        queueVisibleWaveformLoad(lastRenderedSounds);
        const { scrollTop, scrollHeight, clientHeight } = soundListContainer;
        const nearBottom = scrollTop + clientHeight >= scrollHeight - 100;
        // 审计 R02：先往 DOM 追加下一批已加载的行；挂到上限后不再继续拉后端分页
        if (nearBottom && typeof window.extendSoundListRender === 'function') {
            if (window.extendSoundListRender()) return;
        }
        if (typeof window.soundListRenderCapped === 'function' && window.soundListRenderCapped()) return;
        // AI 搜索结果模式：分批追加渲染，不再触发搜索框/数据库分页（避免结果被覆盖丢失）
        if (aiResultMode && allSearchResults.length > 0) {
            if (nearBottom && aiRenderedCount < allSearchResults.length) {
                appendAiResults(aiRenderedCount, Math.min(allSearchResults.length, aiRenderedCount + 60));
            }
            return;
        }
        // 待归类列表：一次性铺 1000 条，滚到底也不去拉整库分页
        if (window.__unclassifiedMode) return;
        if (folderFilter.path) {
            if (nearBottom) loadMoreFolderFiles();
            return;
        }
        if (!currentSearchQuery) {
            if (nearBottom && fileListNextCursor && !fileListLoading) {
                loadFilesFromDatabase({ reset: false });
            }
            return;
        }
        if (isLoadingMore || !hasMoreResults) return;

        // 当滚动到距离底部 100px 时加载更多
        if (nearBottom) {
            loadSearchResults(currentSearchQuery, currentSearchPage + 1);
        }
    });
            
    // Select All
    document.getElementById('selectAll').addEventListener('change', (e) => {
        // 只勾「当前列表里看得见的这批」：以前是把整个 soundData 全加进去，
        // 搜索时点全选会连没显示的行一起勾上，批量删除直接误伤
        const visible = Array.isArray(lastRenderedSounds) ? lastRenderedSounds : [];
        if (e.target.checked) {
            selectedSounds.clear();
            visible.forEach(s => { if (s && s.id !== undefined) selectedSounds.add(s.id); });
        } else {
            selectedSounds.clear();
            lastCheckedIndex = -1;
        }
        refreshSelectionUI();
    });
            
    // Playback Controls - 使用 HTML5 Audio 与 Electron 本地安全协议
    document.getElementById('playPauseBtn').addEventListener('click', () => {
        if (!currentSound && soundData.length > 0) {
            selectSound(soundData[0]);
        }
        if (!currentSound) return;

        if (isPlaying) {
            pausePlayback();
        } else {
            // 有选区时智能播放
            if (selectionStart !== null && selectionEnd !== null && audioPlayer && audioPlayer.src && currentSound) {
                const currentTime = audioPlayer.currentTime; // 秒
                const selStart = selectionStart / 1000;     // 毫秒转秒
                const selEnd = selectionEnd / 1000;         // 毫秒转秒

                let playStart;
                let playEnd;

                // 如果上一次播放因为到达选区结束而停止，重新从选区开始播放
                // 使用更宽松的范围（selEnd + 0.5秒）来处理浮点数精度问题
                if (lastStoppedAtSelectionEnd && currentTime >= selStart && currentTime <= selEnd + 0.5) {
                    playStart = selStart;
                    playEnd = selEnd;
                    playbackStartedInSelection = true;
                    lastStoppedAtSelectionEnd = false;  // 重置标记
                } else {
                    // 智能判断播放范围 - 专业音频软件逻辑
                    if (currentTime >= selStart && currentTime <= selEnd) {
                        // 光标在选区内 -> 从选区开始播放到选区结束（始终从选区开头开始）
                        playStart = selStart;
                        playEnd = selEnd;
                        playbackStartedInSelection = true;
                    } else if (currentTime < selStart) {
                        // 光标在选区前 -> 从光标位置播放到选区结束
                        playStart = currentTime;
                        playEnd = selEnd;
                        playbackStartedInSelection = true;
                        lastStoppedAtSelectionEnd = false;  // 重置标记
                    } else {
                        // 光标在选区后 -> 从光标位置播放到音频结尾
                        playStart = currentTime;
                        playEnd = currentSound.duration / 1000;
                        playbackStartedInSelection = false;
                        lastStoppedAtSelectionEnd = false;  // 重置标记
                    }
                }
                        
                playbackStartTime = playStart;  // 记录播放开始时间

                // 设置播放范围
                audioPlayer.currentTime = playStart;
                audioPlayer.removeEventListener('ended', handlePlaybackEnded);
                audioPlayer.addEventListener('ended', handlePlaybackEnded);

                audioPlayer.play().then(() => {
                    isPlaying = true;
                    startPlaybackAnimation();
                    updatePlaybackUI();
                }).catch(err => {
                    console.error('播放失败:', err);
                    startPlayback();
                });
            } else {
                startPlayback();
            }
        }
    });
            
    document.getElementById('stopBtn').addEventListener('click', stopPlayback);
            
    document.getElementById('loopBtn').addEventListener('click', () => {
        isLooping = !isLooping;
        const btn = document.getElementById('loopBtn');
        btn.classList.toggle('opacity-50', !isLooping);
        btn.style.color = isLooping ? '#8b5cf6' : '';
        if (audioPlayer) audioPlayer.loop = isLooping;
        showNotification(isLooping ? '已开启循环播放' : '已关闭循环播放', 'info');
    });
            
    document.getElementById('prevBtn').addEventListener('click', () => {
        if (!currentSound) return;
        const currentIndex = soundData.findIndex(s => s.id === currentSound.id);
        const prevIndex = currentIndex > 0 ? currentIndex - 1 : soundData.length - 1;
        selectSound(soundData[prevIndex]);
        startPlayback();
    });
            
    document.getElementById('nextBtn').addEventListener('click', () => {
        if (!currentSound) return;
        const currentIndex = soundData.findIndex(s => s.id === currentSound.id);
        const nextIndex = currentIndex < soundData.length - 1 ? currentIndex + 1 : 0;
        selectSound(soundData[nextIndex]);
        startPlayback();
    });
            
// Progress Bar
    document.getElementById('progressContainer').addEventListener('click', (e) => {
        if (!currentSound) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const progress = (e.clientX - rect.left) / rect.width;

        if (audioPlayer && audioPlayer.duration) {
            // 倒放时显示位置是反的，seek 也要反着算
            const mediaRatio = reverseMode ? (1 - progress) : progress;
            audioPlayer.currentTime = Math.max(0, Math.min(1, mediaRatio)) * audioPlayer.duration;
            playbackProgress = Math.round(audioPlayer.currentTime * 1000);
        } else {
            playbackProgress = Math.round(progress * currentSound.duration);
        }

        updatePlaybackUI();
        drawMainWaveform();
    });

    // 点击波形跳转播放位置
    document.getElementById('mainWaveform').addEventListener('click', (e) => {
        if (!currentSound) return;
        const canvas = document.getElementById('mainWaveform');
        const waveContainer = document.getElementById('waveformContainer');
        const rect = canvas.getBoundingClientRect();

        // 使用 waveContainer.offsetWidth（与绘制函数一致）
        const canvasWidth = waveContainer.offsetWidth;
                
        // 计算考虑缩放和滚动后的实际点击位置
        const clickX = e.clientX - rect.left;
        const totalWidth = canvasWidth * waveformZoomLevel;
                
        // 鼠标点击位置 + 当前滚动偏移 = 在完整波形上的位置
        const adjustedX = clickX + waveformScrollOffset;
                
        // 计算播放进度 (0-1)
        const progress = Math.max(0, Math.min(1, adjustedX / totalWidth));
                
        if (audioPlayer && audioPlayer.duration) {
            // 倒放时显示位置是反的，seek 也要反着算
            const mediaRatio = reverseMode ? (1 - progress) : progress;
            audioPlayer.currentTime = Math.max(0, Math.min(1, mediaRatio)) * audioPlayer.duration;
            playbackProgress = Math.round(audioPlayer.currentTime * 1000);
        } else {
            playbackProgress = Math.round(progress * currentSound.duration);
        }
        updatePlaybackUI();
        drawMainWaveform();
    });

    // ==================== 区域选择功能 ====================
    const waveformCanvas = document.getElementById('mainWaveform');

    // 用于区分点击和拖拽
    let mouseDownX = 0;
    let mouseDownTime = 0;
    let wasSelecting = false;  // 标记是否发生过拖拽框选
    let mouseStartedInDragHandle = false;  // 标记鼠标是否在dragHandle区域按下
    const DRAG_THRESHOLD = 10; // 移动超过10像素视为拖拽

    // 左键按下 - 记录位置和时间
    waveformCanvas.addEventListener('mousedown', (e) => {
        if (!currentSound) return;

        if (e.button === 0) {
            // 检查是否点击在dragHandle区域
            const dragHandle = document.getElementById('dragHandle');
            if (dragHandle && !dragHandle.classList.contains('hidden')) {
                const handleRect = dragHandle.getBoundingClientRect();
                // 判断点击是否在dragHandle Y轴范围内
                if (e.clientY >= handleRect.top && e.clientY <= handleRect.bottom) {
                    mouseStartedInDragHandle = true;
                    return;
                }
            }
            mouseStartedInDragHandle = false;

            mouseDownX = e.clientX;
            mouseDownTime = Date.now();
            wasSelecting = false;
        }
    });

    // 鼠标移动 - 拖拽时开始框选
    waveformCanvas.addEventListener('mousemove', (e) => {
        if (!currentSound) return;

        // 检查是否是拖拽（按住左键移动超过阈值）
        if (e.buttons === 1) {  // 左键按住
            // 根据需求，鼠标移动到dragHandle区域时选区操作不中断
            // 只有当鼠标确实在dragHandle区域内按下时才不处理选区
            if (mouseStartedInDragHandle) {
                // 完全移除对当前鼠标位置的检查，确保选区操作不会被中断
                return;
            }

            const deltaX = Math.abs(e.clientX - mouseDownX);

            // 如果移动超过阈值，开始框选
            if (deltaX > DRAG_THRESHOLD) {
                e.preventDefault();

                // 只有第一次进入拖拽时才清除之前的选区
                if (!isSelecting) {
                    isSelecting = true;
                    wasSelecting = true;
                    const rect = waveformCanvas.getBoundingClientRect();
                    selectionStartX = mouseDownX - rect.left + waveformScrollOffset;
                    // 清除之前的选区
                    selectionStart = null;
                    selectionEnd = null;
                    updateSelectionInfo(null, null);
                }

                const rect = waveformCanvas.getBoundingClientRect();
                const currentX = e.clientX - rect.left + waveformScrollOffset;
                const startX = Math.min(selectionStartX, currentX);
                const endX = Math.max(selectionStartX, currentX);

                // 转换为时间
                const logicalCanvasWidth = waveformCanvas.getBoundingClientRect().width;
                const startProgress = startX / (logicalCanvasWidth * waveformZoomLevel);
                const endProgress = endX / (logicalCanvasWidth * waveformZoomLevel);

                // 库里 duration 可能是 0（元数据没提取到），用播放器真实时长兜底
                const durMs = (typeof effectiveDurationSec === 'function' && effectiveDurationSec() > 0)
                    ? effectiveDurationSec() * 1000
                    : (Number(currentSound.duration) || 0);
                selectionStart = Math.max(0, startProgress * durMs);
                selectionEnd = Math.min(durMs, endProgress * durMs);

                // 实时更新显示
                updateSelectionInfo(selectionStart, selectionEnd);
                requestAnimationFrame(() => drawMainWaveform());
            }
        }
    });

    // 鼠标松开 - 判断是点击还是拖拽
    waveformCanvas.addEventListener('mouseup', (e) => {
        if (!currentSound) return;
        // 波形还没就绪时别接受定位：这时画布上还是上一条音效的图，点了必然对不上
        if (!getSoundWaveform(currentSound)) return;

        // 重置dragHandle标记
        mouseStartedInDragHandle = false;

        if (e.button === 0) {
            const deltaX = Math.abs(e.clientX - mouseDownX);
            const deltaTime = Date.now() - mouseDownTime;

            if (isSelecting) {
                // 拖拽结束
                isSelecting = false;

                // 调试：确认选区数据（选区在波形显示上是以毫秒存储，但显示时/1000转为秒）
                console.log("选区开始:", selectionStart, "毫秒");
                console.log("选区结束:", selectionEnd, "毫秒");
                console.log("选区开始:", selectionStart / 1000, "秒");
                console.log("选区结束:", selectionEnd / 1000, "秒");

                // 移除选区最小限制，允许单线选区
                // 即使选区很小也保持有效选择
                requestAnimationFrame(() => drawMainWaveform());
                        
                // 选区完成后预生成临时文件
                if (selectionStart !== null && selectionEnd !== null) {
                    pregenerateClip();
                }
            } else if (deltaX <= DRAG_THRESHOLD && deltaTime < 300) {
                // 点击（移动少且时间短）- 定位播放头
                const rect = waveformCanvas.getBoundingClientRect();
                const clickX = e.clientX - rect.left + waveformScrollOffset;
                const logicalCanvasWidth = waveformCanvas.getBoundingClientRect().width;
                const progress = Math.max(0, Math.min(1, clickX / (logicalCanvasWidth * waveformZoomLevel)));
                // duration 可能是 0（库里没提取到），优先用播放器真实时长，否则点哪里都跳回 0
                const durSec = (typeof effectiveDurationSec === 'function' && effectiveDurationSec() > 0)
                    ? effectiveDurationSec()
                    : (Number(currentSound.duration) / 1000) || 0;
                const clickTime = Math.max(0, Math.min(durSec, progress * durSec));

                // 记下想播的位置：按播放键时 loadAndPlaySound 会重设 src（currentTime 归零），
                // 靠这个值把它拉回点击的位置，不然点了波形再播还是从头开始。
                // 同时记「百分比」：换了播放源（原始文件 ↔ 转码 WAV）时长可能不一样，
                // 用百分比换算才落在同一个视觉位置上。
                window.__echomindPendingSeek = clickTime;
                window.__echomindPendingSeekRatio = progress;
                try {
                    audioPlayer.currentTime = clickTime;
                } catch (_e) { /* 还没加载完就先记下位置 */ }
                playbackProgress = Math.round(clickTime * 1000);
                updatePlaybackUI();
                drawMainWaveform();
            }
        }
    });

    // 双击清除选区
    waveformCanvas.addEventListener('dblclick', (e) => {
        if (!currentSound) return;

        selectionStart = null;
        selectionEnd = null;
        updateSelectionInfo(null, null);
        requestAnimationFrame(() => drawMainWaveform());
    });

    // 鼠标离开时结束框选
    waveformCanvas.addEventListener('mouseleave', () => {
        if (isSelecting) {
            isSelecting = false;
            // 移除选区最小限制，允许单线选区
            // 即使选区很小也保持有效选择
            requestAnimationFrame(() => drawMainWaveform());
        }
    });

    // 选区信息更新函数
    const dragHandle = document.getElementById('dragHandle');
    const waveContainer = document.getElementById('waveformContainer');

    function updateSelectionInfo(start, end) {
        const selectionInfoEl = document.getElementById('selectionInfo');
        const selectionStartEl = document.getElementById('selectionStart');
        const selectionEndEl = document.getElementById('selectionEnd');

        if (start !== null && end !== null && start < end) {
            if (selectionInfoEl) selectionInfoEl.classList.remove('hidden');
            // 显示为秒（除以1000）
            if (selectionStartEl) selectionStartEl.textContent = (start / 1000).toFixed(2);
            if (selectionEndEl) selectionEndEl.textContent = (end / 1000).toFixed(2);

            // 使用统一的拖拽手柄更新函数（严格绑定选区）
            updateDragHandlePosition();
        } else {
            if (selectionInfoEl) selectionInfoEl.classList.add('hidden');

            // 隐藏拖拽手柄
            if (dragHandle) {
                dragHandle.classList.add('hidden');
                dragHandle.setAttribute('draggable', 'false');
            }
        }
    }

    // ==================== 拖拽导出功能（原生拖拽到DAW）====================
    // 拖影档位：小 96x28 / 中 128x38 / 大 176x56，设置页里能改，默认最小
    let dragThumbSize = { width: 96, height: 28 };
    async function refreshDragThumbSize() {
        try {
            const size = await window.electronAPI?.globalSearch?.getDragSize?.();
            if (size && size.width && size.height) dragThumbSize = size;
        } catch (_e) { /* 用默认值 */ }
    }
    refreshDragThumbSize();
    window.addEventListener('focus', refreshDragThumbSize);

    let pendingDragPath = null;
    let isGeneratingClip = false;
    let clipGenerationPromise = null;
    let lastSelectionKey = null;  // 用于判断选区是否变化

    // 预生成临时文件函数
    async function pregenerateClip() {
        if (!currentSound || selectionStart === null || selectionEnd === null) {
            return;
        }
                
        // 如果正在生成中，等待完成
        if (isGeneratingClip && clipGenerationPromise) {
            console.log('[拖拽] 等待正在进行的生成...');
            await clipGenerationPromise;
            return;
        }
                
        let startSec = selectionStart / 1000;
        let endSec = selectionEnd / 1000;
        // 范围先收敛到真实时长，别把「裁切范围超出音频时长」这种 400 丢给后端再弹错
        const knownDuration = Number(currentSound.waveformDuration || currentSound.duration) || 0;
        if (knownDuration > 0 && endSec > knownDuration + 0.01) {
            endSec = knownDuration;
            if (startSec >= endSec) startSec = Math.max(0, endSec - 0.05);
            console.warn('[拖拽] 选区超出音频时长，已收敛到', startSec.toFixed(2), '-', endSec.toFixed(2));
        }
        if (endSec - startSec < 0.05) {
            console.warn('[拖拽] 选区太短，跳过生成');
            return;
        }
        const filePath = currentSound.path || currentSound.filePath;
        const selectionKey = `${filePath}_${startSec}_${endSec}`;
                
        // 如果选区没变且已有文件，跳过
        if (selectionKey === lastSelectionKey && pendingDragPath) {
            console.log('[拖拽] 选区未变化，跳过生成');
            return;
        }
                
        lastSelectionKey = selectionKey;
        const clipDuration = endSec - startSec;
        console.log('[拖拽] 预生成临时文件，时长:', clipDuration.toFixed(2), '秒');
                
        // 显示生成中状态
        const dragHandleText = document.getElementById('dragHandleText');
        if (dragHandleText) {
            dragHandleText.textContent = '生成中...';
        }
                
        isGeneratingClip = true;
                
        clipGenerationPromise = (async () => {
            try {
                let result;
                if (window.electronAPI && window.electronAPI.backendAPI) {
                    // 索引任务正忙时后端可能迟迟不返回；超时就退避重试一次，别直接判失败
                    result = await window.electronAPI.backendAPI.exportClip(filePath, startSec, endSec)
                        .catch(async (error) => {
                            if (error?.code !== 'BACKEND_TIMEOUT') throw error;
                            console.warn('[拖拽] 裁切超时，2 秒后重试一次');
                            await new Promise(r => setTimeout(r, 2000));
                            return window.electronAPI.backendAPI.exportClip(filePath, startSec, endSec);
                        });
                } else {
                    const response = await rendererApi.fetch('/api/export/clip', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ path: filePath, start: startSec, end: endSec, temp_file: true })
                    });
                    result = await response.json();
                }

                if (result && result.success && result.output_path) {
                    pendingDragPath = result.output_path;
                    console.log('[拖拽] 文件已生成:', pendingDragPath);
                            
                    // 恢复拖拽文字
                    if (dragHandleText) {
                        dragHandleText.textContent = i18n.t('player.drag.export');
                    }
                            
                    return true;
                } else {
                    console.error('[拖拽] 失败:', result?.message || result?.detail || result?.error || '未知错误', result);
                    if (dragHandleText) {
                        dragHandleText.textContent = i18n.t('player.drag.failed');
                    }
                    return false;
                }
            } catch (error) {
                console.error('[拖拽] 异常:', error);
                if (dragHandleText) {
                    dragHandleText.textContent = i18n.t('player.drag.failed');
                }
                return false;
            } finally {
                isGeneratingClip = false;
            }
        })();
                
        await clipGenerationPromise;
    }

    if (dragHandle) {
        // 使用 HTML5 原生拖拽 API
        dragHandle.setAttribute('draggable', 'true');
                
        // dragstart: 在拖拽开始时同步设置数据
        dragHandle.addEventListener('dragstart', (e) => {
            console.log('[拖拽] dragstart 触发');
                    
            if (!pendingDragPath) {
                console.log('[拖拽] 文件尚未生成，取消拖拽');
                e.preventDefault();
                return;
            }
                    
            // 使用 Electron 的拖拽 API
            if (window.electronAPI && window.electronAPI.startDrag) {
                e.preventDefault();
                // 拖影用这条音频自己的波形，不用软件 logo
                let dragThumb = '';
                try {
                    const waveModule = window.SoundBotRenderer && window.SoundBotRenderer.waveform;
                    if (waveModule && waveModule.makeDragThumbnail && currentSound) {
                        const dragName = String(pendingDragPath || '').split(/[\\/]/).pop() || '';
                        dragThumb = waveModule.makeDragThumbnail(getSoundWaveform(currentSound), {
                            filename: dragName,
                            width: dragThumbSize.width,
                            height: dragThumbSize.height
                        });
                    }
                } catch (_thumbError) { /* 画不出来就让主进程退回小图标 */ }
                // 投递（D03）：拖拽这一刻才把片段落到剪辑工程的音频目录。
                // 暂存文件留在临时区，没拖走就不落工程 —— 工程里不会长出没人要的片段。
                const staged = pendingDragPath;
                const meta = {
                    stagedPath: staged,
                    sourcePath: currentSound && (currentSound.path || currentSound.filePath),
                    fileId: currentSound && (currentSound.fileId || currentSound.file_uuid || currentSound.id),
                    start: selectionStart === null ? null : selectionStart / 1000,
                    end: selectionEnd === null ? null : selectionEnd / 1000,
                    label: currentSound && (currentSound.name || currentSound.filename)
                };
                (async () => {
                    let finalPath = staged;
                    try {
                        const res = await window.electronAPI.delivery?.commit?.(meta);
                        if (res && res.ok && res.file) finalPath = res.file;
                        else if (res && res.error) console.warn('[投递] 失败，先拖临时文件:', res.error);
                    } catch (error) {
                        console.warn('[投递] 异常，先拖临时文件:', error && error.message);
                    }
                    window.electronAPI.startDrag(finalPath, dragThumb);
                    console.log('[拖拽] Electron startDrag 调用:', finalPath);
                })();
            } else {
                // 浏览器环境：设置拖拽数据
                e.dataTransfer.setData('text/plain', pendingDragPath);
                e.dataTransfer.setData('text/uri-list', 'file://' + pendingDragPath);
                e.dataTransfer.effectAllowed = 'copy';
                console.log('[拖拽] 浏览器拖拽数据已设置');
            }
        });
                
        // mousedown: 检查文件是否已生成
        dragHandle.addEventListener('mousedown', async (e) => {
            if (e.button !== 0) return;
            if (!currentSound || selectionStart === null || selectionEnd === null) {
                return;
            }
                    
            // 如果还没有文件，立即开始生成
            if (!pendingDragPath && !isGeneratingClip) {
                await pregenerateClip();
            }
        });

        // dragend: 拖拽结束清理
        dragHandle.addEventListener('dragend', (e) => {
            console.log('[拖拽] dragend');
            pendingDragPath = null;
            clipGenerationPromise = null;
            lastSelectionKey = null;
            window.__dragHandled = true;
        });

        // 按下去又松开、没真拖出去 → 丢掉刚生成的暂存片段，
        // 免得工程/临时区堆一堆没人要的文件（D03）
        window.addEventListener('mouseup', () => {
            setTimeout(() => {
                if (window.__dragHandled) { window.__dragHandled = false; return; }
                if (!pendingDragPath) return;
                window.electronAPI?.delivery?.discard?.(pendingDragPath);
                pendingDragPath = null;
                clipGenerationPromise = null;
                lastSelectionKey = null;
            }, 80);
        });
    }

    // ==================== 波形滚轮缩放 ====================
    document.getElementById('waveformContainer').addEventListener('wheel', (e) => {
        if (!currentSound) return;
        e.preventDefault();

        const waveContainer = document.getElementById('waveformContainer');
        const containerRect = waveContainer.getBoundingClientRect();
                
        const canvasWidth = waveContainer.offsetWidth;
                
        // 鼠标在内容中的相对位置 (0-1)，考虑当前滚动
        const mouseX = e.clientX - containerRect.left;
        const oldTotalWidth = canvasWidth * waveformZoomLevel;
        const mouseContentRatio = (mouseX + waveformScrollOffset) / oldTotalWidth;

        // 计算缩放
        const zoomFactor = e.deltaY > 0 ? 0.9 : 1.1;
        const newZoom = Math.max(WAVEFORM_MIN_ZOOM, Math.min(WAVEFORM_MAX_ZOOM, waveformZoomLevel * zoomFactor));

        // 如果缩放比例变化很小，跳过
        if (Math.abs(newZoom - waveformZoomLevel) < 0.001) return;

        // 计算缩放后波形的总宽度
        const newTotalWidth = canvasWidth * newZoom;
                
        // 缩放后，鼠标应该指向内容的相同位置
        // 新位置 = 新内容宽度 * 鼠标相对位置
        // 滚动偏移 = 新位置 - 鼠标在画布上的位置
        let newScrollOffset = (mouseContentRatio * newTotalWidth) - mouseX;
                
        // 限制滚动范围
        const maxScroll = Math.max(0, newTotalWidth - canvasWidth);
        waveformScrollOffset = Math.max(0, Math.min(maxScroll, newScrollOffset));
                
        // 应用新缩放
        waveformZoomLevel = newZoom;

        // 更新缩放显示
        updateZoomDisplay();

        // 使用 requestAnimationFrame 进行平滑重绘
        requestAnimationFrame(() => {
            drawMainWaveform();
        });
    }, { passive: false });

    // ==================== 波形拖动/滚动功能 ====================
    let isDraggingWaveform = false;
    let lastDragX = 0;

    document.getElementById('waveformContainer').addEventListener('mousedown', (e) => {
        // Shift+拖动 或 中键拖动 来滚动波形
        if (e.shiftKey || e.button === 1) {
            e.preventDefault();
            isDraggingWaveform = true;
            lastDragX = e.clientX;
            document.body.style.cursor = 'grabbing';
        }
    });

    document.addEventListener('mousemove', (e) => {
        if (isDraggingWaveform && currentSound) {
            const deltaX = lastDragX - e.clientX;
            lastDragX = e.clientX;

            const canvas = document.getElementById('mainWaveform');
            const canvasWidth = canvas.getBoundingClientRect().width;
            const totalWidth = canvasWidth * waveformZoomLevel;
            const maxScroll = Math.max(0, totalWidth - canvasWidth);

            waveformScrollOffset = Math.max(0, Math.min(maxScroll, waveformScrollOffset + deltaX));
            requestAnimationFrame(() => drawMainWaveform());
        }
    });

    document.addEventListener('mouseup', () => {
        if (isDraggingWaveform) {
            isDraggingWaveform = false;
            document.body.style.cursor = '';
        }
    });

    // 鼠标离开容器时停止拖动
    document.getElementById('waveformContainer').addEventListener('mouseleave', () => {
        if (isDraggingWaveform) {
            isDraggingWaveform = false;
            document.body.style.cursor = '';
        }
    });

});
