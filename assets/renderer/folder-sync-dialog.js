/* folder-sync-dialog.js —— 目录和磁盘对不上时的修复流程
 *
 * 以前 syncLibraryFolders() 里是个裸 confirm()：目录名靠换行拼进正文，
 * 点确定就直接开始扫盘 + 改数据库，事先看不到影响面。
 *
 * 现在分三步，全在同一张卡里：
 *   1) 选择：列出对不上的目录，可勾掉不修的
 *   2) 预演：dry_run 扫一遍（只读），显示「受影响 / 能修回 / 找不到」
 *   3) 修复：确认后真写库（大库几分钟），完成给结果
 */
(function () {
    'use strict';

    const HELP = '按「文件名 + 文件大小」在磁盘上找同名文件，找到就把数据库里的路径改过去。&#10;&#10;'
        + '只改数据库，不动磁盘上的任何文件。&#10;&#10;'
        + '能修回的会保留原来的标签、描述和向量，搜索里还在。&#10;&#10;扫一遍大库要几分钟。';

    function fmt(n) {
        return Number(n || 0).toLocaleString();
    }

    // 审计 L04：以前这里有独立的一套「预演 + 修复」界面，和「数据体检 → 修复路径」
    // 行为不一致（那个能按内容认改名文件，这个只认文件名+大小），
    // 于是同一个库两个入口给出完全不同的结论（一个 0 条、一个 50 条）。
    // 现在统一：先看目录是否漂移，需要修就跳同一个修复流程（含扫描范围选择）。
    window.showFolderSyncDialog = async function showFolderSyncDialog() {
        const health = await checkFolderDrift();
        if (!health) { showNotification('无法读取目录状态', 'error'); return; }
        const missing = Array.isArray(health.missing) ? health.missing : [];
        const missingFileCount = Number(health.missing_file_count || health.missing_files || 0);
        if (!missing.length && !missingFileCount) {
            showNotification('目录与磁盘一致（' + Number(health.total_dirs || 0) + ' 个目录）', 'success');
            return;
        }
        if (typeof repairLibraryPaths === 'function') {
            showNotification('检测到 ' + (missing.length || missingFileCount)
                + ' 处路径与磁盘不一致，打开修复流程（只改数据库路径，不动磁盘文件）', 'info');
            await repairLibraryPaths();
            return;
        }

        const dirs = missing.map(function (item) {
            return { path: String(item.path || ''), files: Number(item.files || 0) };
        });

        // 重复打开时先清掉所有旧的（同一个 id 只能删掉第一个，靠 class 兜底）
        document.querySelectorAll('.fs-overlay').forEach(function (el) { el.remove(); });

        const holder = document.createElement('div');
        holder.innerHTML = '<div id="folderSyncOverlay" class="fs-overlay"><div class="fs-panel" role="dialog" aria-modal="true">'
            + '<div class="fs-head"><i data-lucide="alert-triangle" class="w-4 h-4"></i>'
            + '<span>目录和磁盘对不上</span>'
            + '<span class="help-dot fs-help" data-help="' + HELP + '">?</span></div>'
            + '<div class="fs-body" id="fsBody"></div>'
            + '<div class="fs-acts" id="fsActs"></div>'
            + '</div></div>';
        document.body.appendChild(holder.firstElementChild);
        if (typeof lucide !== 'undefined' && lucide.createIcons) lucide.createIcons();

        const overlay = document.getElementById('folderSyncOverlay');
        const body = document.getElementById('fsBody');
        const acts = document.getElementById('fsActs');
        const selected = new Set(dirs.map(function (d) { return d.path; }));

        function close() {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
        }
        function onKey(event) {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
        }
        document.addEventListener('keydown', onKey, true);
        overlay.addEventListener('mousedown', function (event) {
            if (event.target === overlay) close();
        });

        function paintSelect() {
            const rows = dirs.length
                ? dirs.map(function (d) {
                    const on = selected.has(d.path);
                    return '<div class="fs-dir' + (on ? ' is-on' : '') + '" data-path="' + encodeURIComponent(d.path) + '">'
                        + '<span class="fs-box">' + (on ? '✓' : '') + '</span>'
                        + '<span class="fs-path">' + d.path + '</span>'
                        + '<span class="fs-count">' + fmt(d.files) + ' 个文件</span></div>';
                }).join('')
                : '<div class="fs-empty">没有目录级不一致（只是个别文件被移走）</div>';

            body.innerHTML = ''
                + '<div class="fs-lead">这些目录里的音效记录还在，但文件被移走或改过名，播放会失败。'
                + '勾掉不想修的（比如你刚手动整理过、想让记录跟着一起清掉的那些）。</div>'
                + '<div class="fs-list">' + rows + '</div>'
                + '<div class="fs-sum">'
                + '<div><b id="fsSelCount">' + selected.size + '</b><span>个目录</span></div>'
                + '<div><b>' + fmt(missingFileCount) + '</b><span>个文件受影响</span></div>'
                + '<div><b>约 ' + Math.max(1, Math.round(dirs.reduce(function (s, d) { return s + d.files; }, 0) / 200)) + ' 分钟</b><span>扫描耗时</span></div>'
                + '</div>';

            acts.innerHTML = ''
                + '<button type="button" class="ac-btn" data-fs="cancel"><span>稍后再说</span><span class="ac-kbd">Esc</span></button>'
                + '<button type="button" class="ac-btn is-primary" data-fs="preview"><span>预演（只读，不动库）</span></button>';

            body.querySelectorAll('.fs-dir').forEach(function (row) {
                row.addEventListener('click', function () {
                    const path = decodeURIComponent(row.dataset.path);
                    if (selected.has(path)) selected.delete(path); else selected.add(path);
                    row.classList.toggle('is-on', selected.has(path));
                    row.querySelector('.fs-box').textContent = selected.has(path) ? '✓' : '';
                    const counter = document.getElementById('fsSelCount');
                    if (counter) counter.textContent = selected.size;
                });
            });
            acts.querySelector('[data-fs="cancel"]').addEventListener('click', close);
            acts.querySelector('[data-fs="preview"]').addEventListener('click', runPreview);
        }

        let previewToken = '';
        function payloadFor(dryRun) {
            const prefixes = Array.from(selected);
            const body = {
                dry_run: dryRun,
                roots: health.root ? [health.root] : [],
                only_prefixes: prefixes.length === dirs.length ? [] : prefixes,
            };
            // 执行时带上预演生成的计划令牌：直接复用那份计划，不再重扫一遍磁盘。
            // 不传的话 apply 会重新扫描，候选可能漂移（审计 F11：预演 313 可修，执行 0 个）。
            if (!dryRun && previewToken) body.plan_token = previewToken;
            return body;
        }

        function summaryBox(plan) {
            const fixable = Number(plan.fixable || 0);
            const missingN = Number(plan.missing || 0);
            const notFound = Number(plan.not_found || 0);
            const ambiguous = Number(plan.ambiguous || 0);
            return '<div class="fs-sum">'
                + '<div><b>' + fmt(missingN) + '</b><span>受影响文件</span></div>'
                + '<div><b style="color:#4ade80">' + fmt(fixable) + '</b><span>能修回</span></div>'
                + '<div><b style="color:#e2b354">' + fmt(notFound + ambiguous) + '</b><span>找不到 / 分不清</span></div>'
                + '</div>';
        }

        async function runPreview() {
            body.innerHTML = '<div class="fs-lead">正在扫描磁盘（只读，不动数据库）…大库要几分钟，可以先看别的。</div>'
                + '<div class="fs-bar"><i></i></div>';
            acts.innerHTML = '';
            let plan;
            try {
                plan = await rendererApi.post('/api/v1/db/library/repair-paths?project_id='
                    + encodeURIComponent(currentProject?.id || 'default'), payloadFor(true), { timeoutMs: 900000 });
            } catch (error) {
                body.innerHTML = '<div class="fs-lead">扫描失败：' + (error?.message || error) + '</div>';
                acts.innerHTML = '';
                const again = document.createElement('button');
                again.type = 'button';
                again.className = 'ac-btn is-primary';
                again.innerHTML = '<span>再试一次</span>';
                again.addEventListener('click', paintSelect);
                acts.appendChild(again);
                return;
            }
            previewToken = String(plan.plan_token || '');
            const fixable = Number(plan.fixable || 0);
            const stuck = Number(plan.not_found || 0) + Number(plan.ambiguous || 0);

            if (!fixable) {
                // 一条都修不回来：不是「没得确认」，而是这些文件真没了。
                // 别给死胡同，告诉他下一步能去哪。
                body.innerHTML = ''
                    + '<div class="fs-lead">扫完了。这 ' + fmt(stuck || Number(plan.missing || 0))
                    + ' 个文件在磁盘上确实找不到，不是改名也不是搬走 —— 没有可修的路径。</div>'
                    + summaryBox(plan)
                    + '<div class="fs-note">它们现在只剩库里的记录，点了播放会失败。'
                    + '想清理的话去「损坏文件」里逐条处理（能重新检测、也能只移除记录，磁盘文件不动）；'
                    + '先留着也行，不影响别的音效。</div>';
                acts.innerHTML = ''
                    + '<button type="button" class="ac-btn" data-fs="close"><span>先留着</span></button>'
                    + '<button type="button" class="ac-btn" data-fs="back"><span>返回改勾选</span></button>'
                    + '<button type="button" class="ac-btn is-primary" data-fs="broken"><span>去损坏文件处理</span></button>';
                acts.querySelector('[data-fs="close"]').addEventListener('click', close);
                acts.querySelector('[data-fs="back"]').addEventListener('click', paintSelect);
                acts.querySelector('[data-fs="broken"]').addEventListener('click', function () {
                    close();
                    try { window.openBrokenFilesModal?.(); }
                    catch (_e) { showNotification('打不开损坏文件面板', 'error'); }
                });
                return;
            }

            body.innerHTML = ''
                + '<div class="fs-lead">扫完了，还没改数据库。确认之后才写。</div>'
                + summaryBox(plan)
                + '<div class="fs-note">能修回的 ' + fmt(fixable) + ' 个会保留标签、描述和向量；'
                + (stuck ? '剩下 ' + fmt(stuck) + ' 个找不到的会留在列表里，标记成「文件不存在」。' : '')
                + '</div>';
            acts.innerHTML = ''
                + '<button type="button" class="ac-btn" data-fs="back"><span>返回改勾选</span></button>'
                + '<button type="button" class="ac-btn is-primary" data-fs="apply"><span>确认修复 ' + fmt(fixable) + ' 个</span></button>';
            acts.querySelector('[data-fs="back"]').addEventListener('click', paintSelect);
            acts.querySelector('[data-fs="apply"]').addEventListener('click', runApply);
        }

        async function runApply() {
            body.innerHTML = '<div class="fs-lead" id="fsApplyLead">正在修复路径…大库要几分钟，别关软件。</div>'
                + '<div class="fs-bar"><i></i></div>';
            acts.innerHTML = '';
            try {
                const result = await rendererApi.post('/api/v1/db/library/repair-paths?project_id='
                    + encodeURIComponent(currentProject?.id || 'default'), payloadFor(false), { timeoutMs: 1800000 });
                const fixed = Number(result?.updated || 0);
                const merged = Number(result?.merged || 0);
                const skipped = Number(result?.skipped_count || 0);
                const left = Number(result?.not_found || 0) + Number(result?.ambiguous || 0);
                const skippedRows = Array.isArray(result?.skipped) ? result.skipped.slice(0, 5) : [];
                // 以前只显示 updated，合并和跳过的全都不说 —— 预演说 313、执行显示「修好了 0 个」就是这么来的。
                body.innerHTML = ''
                    + '<div class="fs-lead">改路径：' + fmt(fixed) + ' 个'
                    + (merged ? '；合并重复记录：' + fmt(merged) + ' 个' : '')
                    + (skipped ? '；跳过（目标被占）：' + fmt(skipped) + ' 个' : '')
                    + (left ? '；仍没找到：' + fmt(left) + ' 个' : '')
                    + '。</div>'
                    + (skippedRows.length
                        ? '<div class="fs-note" style="max-height:120px;overflow:auto">'
                          + skippedRows.map(r => '· ' + String(r.new || '').split(/[\\/]/).pop() + '：' + (r.reason || '冲突')).join('<br>')
                          + '</div>'
                        : '')
                    + '<div class="fs-note">列表会刷新；没找到的会标成「文件不存在」。点下面按钮收工。</div>';
                acts.innerHTML = '<button type="button" class="ac-btn is-primary" data-fs="close"><span>完成</span></button>';
                acts.querySelector('[data-fs="close"]').addEventListener('click', function () {
                    close();
                    try { loadFilesFromDatabase({ reset: true }); } catch (_e) {}
                    try { loadFolderStats(true); } catch (_e) {}
                    window.__folderDriftNotifiedReset?.();
                });
                return;
            } catch (error) {
                body.innerHTML = '<div class="fs-lead">修复失败：' + (error?.message || error) + '</div>';
                acts.innerHTML = '<button type="button" class="ac-btn" data-fs="close"><span>关闭</span></button>';
                acts.querySelector('[data-fs="close"]').addEventListener('click', close);
            }
        }

        paintSelect();
    };
})();
