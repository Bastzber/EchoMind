/* index-rebuild.js —— 重建索引：先选范围，点开始后同一个面板就地变进度
 *
 * 以前是 confirm('确定完整重建…？') 一句话，不说三条索引、不说要 1~2 小时、也没得选。
 * 这里做两件事：
 *   1) V2 范围选择卡：三条索引分开勾，各自显示已建/失败和预计耗时
 *   2) V3 就地进度：点「重建 N 项」后同一张卡变成进度条 + 分项状态 + 取消
 * 进度数据来自 job（total / processed / state / stage），显示：百分比、当前项、已处理/总数、剩余时间。
 */
(function () {
    'use strict';

    // 实测：6.5 万条大约 波形 25 分钟 / 音频向量 75 分钟 / 文本向量 20 分钟
    const SECONDS_PER_ITEM = { waveform: 0.023, audio_vector: 0.069, text_vector: 0.018 };

    const KIND_META = [
        { id: 'waveform', name: '波形', desc: '列表里的波形图，缩略图那种', artifact: 'waveform' },
        { id: 'audio_vector', name: '音频向量', desc: '听感指纹（CLAP），决定「按声音找相似」准不准', artifact: 'audio_vector' },
        { id: 'text_vector', name: '文本向量', desc: '文件名 / 标签 / 描述编成向量，决定「按描述搜」', artifact: 'text_vector' },
    ];

    const HELP_TEXT = '重建 = 先扔掉旧的再全量重算，跟「修复索引」不同（修复只补缺的）。&#10;&#10;'
        + '7 万条全部重算大概 1~2 小时，期间可以继续用软件听音效，只是搜索会变慢。&#10;&#10;'
        + '中途取消，已经算完的会保留。';

    function fmtDuration(seconds) {
        if (!isFinite(seconds) || seconds <= 0) return '不到 1 分钟';
        if (seconds < 90) return Math.round(seconds / 10) * 10 + ' 秒';
        const minutes = Math.round(seconds / 60);
        if (minutes < 60) return minutes + ' 分钟';
        const hours = seconds / 3600;
        return (hours >= 1.95 ? '约 2 小时' : '约 ' + hours.toFixed(1).replace('.0', '') + ' 小时');
    }

    function estimateSeconds(kinds, counts) {
        return kinds.reduce(function (total, kind) {
            const info = counts[kind] || {};
            const n = Number(info.total || 0);
            return total + n * (SECONDS_PER_ITEM[kind] || 0.02);
        }, 0);
    }

    function readCounts(status) {
        const counts = {};
        KIND_META.forEach(function (meta) {
            const raw = status && status.artifacts ? status.artifacts[meta.artifact] : null;
            const ready = Number(raw && raw.ready || 0);
            const failed = Number(raw && raw.failed || 0);
            const pending = Number(raw && raw.pending || 0) + Number(raw && raw.processing || 0)
                + Number(raw && raw.stale || 0);
            counts[meta.id] = { ready, failed, pending, total: ready + failed + pending };
        });
        return counts;
    }

    function optionRow(meta, info, checked) {
        const failed = info.failed ? '<em style="color:#e2b354">失败 ' + info.failed + '</em>' : '<em>&nbsp;</em>';
        return '<label class="ir-opt' + (checked ? ' is-on' : '') + '" data-kind="' + meta.id + '">'
            + '<span class="ir-box">' + (checked ? '✓' : '') + '</span>'
            + '<span class="ir-text"><b>' + meta.name + '</b><i>' + meta.desc + '</i></span>'
            + '<span class="ir-stat">' + Number(info.ready || 0).toLocaleString() + ' 条' + failed + '</span>'
            + '</label>';
    }

    function overlayHtml(counts, selected) {
        return '<div id="indexRebuildOverlay" class="ir-overlay">'
            + '<div class="ir-panel" role="dialog" aria-modal="true">'
            + '<div class="ir-head">'
            + '<i data-lucide="database" class="w-4 h-4"></i>'
            + '<span>重建索引</span>'
            + '<span class="help-dot ir-help" data-help="' + HELP_TEXT + '">?</span>'
            + '</div>'
            + '<div class="ir-body">'
            + '<div class="ir-lead">要重算哪几项？（不勾的保持原样）</div>'
            + KIND_META.map(function (meta) {
                return optionRow(meta, counts[meta.id] || {}, selected.indexOf(meta.id) >= 0);
            }).join('')
            + '<div class="ir-note" id="irEstimate"></div>'
            + '</div>'
            + '<div class="ir-acts">'
            + '<button type="button" class="ac-btn" data-ir="cancel"><span>取消</span><span class="ac-kbd">Esc</span></button>'
            + '<button type="button" class="ac-btn is-danger" data-ir="start"><span id="irStartLabel">重建 3 项</span></button>'
            + '</div></div></div>';
    }

    window.showIndexRebuildDialog = async function showIndexRebuildDialog() {
        if (typeof indexJobRunning !== 'undefined' && indexJobRunning) {
            showNotification('已经有一个索引任务在跑', 'info');
            return;
        }
        const projectId = currentProject?.id || 'default';
        let status = null;
        try { status = await rendererProjects.indexStatus(projectId); } catch (_e) { status = null; }
        const counts = readCounts(status);
        const selected = KIND_META.map(function (meta) { return meta.id; });

        document.getElementById('indexRebuildOverlay')?.remove();
        const holder = document.createElement('div');
        holder.innerHTML = overlayHtml(counts, selected);
        const overlay = holder.firstElementChild;
        document.body.appendChild(overlay);
        if (typeof lucide !== 'undefined' && lucide.createIcons) lucide.createIcons();

        const panel = overlay.querySelector('.ir-panel');
        const startBtn = overlay.querySelector('[data-ir="start"]');
        const startLabel = overlay.querySelector('#irStartLabel');
        const estimateBox = overlay.querySelector('#irEstimate');

        function refreshEstimate() {
            const est = estimateSeconds(selected, counts);
            startLabel.textContent = '重建 ' + selected.length + ' 项';
            startBtn.disabled = selected.length === 0;
            startBtn.style.opacity = selected.length ? '1' : '0.45';
            if (!selected.length) { estimateBox.textContent = '一项都没勾'; return; }
            const parts = selected.map(function (id) {
                const meta = KIND_META.filter(function (m) { return m.id === id; })[0];
                return meta ? meta.name : id;
            });
            estimateBox.textContent = '选了 ' + parts.join(' + ') + '，预计 ' + fmtDuration(est)
                + '。期间可以继续用软件，搜索会变慢。';
        }
        refreshEstimate();

        overlay.querySelectorAll('.ir-opt').forEach(function (row) {
            row.addEventListener('click', function (event) {
                event.preventDefault();
                const kind = row.dataset.kind;
                const at = selected.indexOf(kind);
                if (at >= 0) selected.splice(at, 1); else selected.push(kind);
                row.classList.toggle('is-on', at < 0);
                row.querySelector('.ir-box').textContent = at < 0 ? '✓' : '';
                refreshEstimate();
            });
        });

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
        // 取消按钮（以前漏了这一步：点它没反应，只能按 Esc）
        overlay.querySelector('[data-ir="cancel"]').addEventListener('click', function () { close(); });

        // 点开始：同一张卡切成进度面板
        startBtn.addEventListener('click', function () {
            if (!selected.length) return;
            const scope = selected.slice();
            panel.classList.add('is-running');

            const head = panel.querySelector('.ir-head');
            head.innerHTML = '<i data-lucide="database" class="w-4 h-4"></i><span>正在重建索引</span>'
                + '<span class="help-dot ir-help" data-help="' + HELP_TEXT + '">?</span>'
                + '<span class="ir-pct" id="irPct">0%</span>';
            if (typeof lucide !== 'undefined' && lucide.createIcons) lucide.createIcons();

            panel.querySelector('.ir-body').innerHTML = ''
                + '<div class="ir-bar"><i id="irBar" style="width:0%"></i></div>'
                + '<div class="ir-stage" id="irStage">排队中…</div>'
                + KIND_META.filter(function (meta) { return scope.indexOf(meta.id) >= 0; }).map(function (meta) {
                    return '<div class="ir-opt is-running" data-row="' + meta.id + '">'
                        + '<span class="ir-box">•</span>'
                        + '<span class="ir-text"><b>' + meta.name + '</b><i>' + meta.desc + '</i></span>'
                        + '<span class="ir-stat" data-stat="' + meta.id + '">等待</span></div>';
                }).join('')
                + '<div class="ir-note">已经算完的会保留，取消不会白跑。</div>';

            const acts = panel.querySelector('.ir-acts');
            acts.innerHTML = ''
                + '<button type="button" class="ac-btn" data-ir="cancelJob"><span>取消重建</span></button>'
                + '<button type="button" class="ac-btn" data-ir="hide"><span>放到后台</span></button>';

            let jobId = null;
            let hidden = false;
            acts.querySelector('[data-ir="hide"]').addEventListener('click', function () {
                hidden = true;
                close();
                showNotification('索引任务在后台继续跑，设置里能看到进度', 'info');
            });
            acts.querySelector('[data-ir="cancelJob"]').addEventListener('click', async function () {
                if (!jobId) { close(); return; }
                try {
                    await rendererApi.delete('/api/v1/jobs/' + encodeURIComponent(jobId));
                    showNotification('已请求取消索引任务', 'info');
                } catch (error) {
                    showNotification('取消失败: ' + (error?.message || error), 'error');
                }
            });

            const pctEl = () => document.getElementById('irPct');
            const barEl = () => document.getElementById('irBar');
            const stageEl = () => document.getElementById('irStage');
            // 剩余时间：按选中项的总耗时 / 总条数算平均速度，别只拿第一项的系数
            const totalEstSec = estimateSeconds(scope, counts);
            const totalItems = scope.reduce(function (sum, id) {
                return sum + Number((counts[id] && counts[id].total) || 0);
            }, 0);
            const secPerItem = totalItems > 0 ? totalEstSec / totalItems : 0.03;

            // 当前在跑哪一条：job.stage 里带关键词就对号入座，顺便把前后的行标成完成/等待
            function paintRows(jobStage) {
                const text = String(jobStage || '');
                let active = null;
                if (/waveform|波形/i.test(text)) active = 'waveform';
                else if (/text|文本/i.test(text)) active = 'text_vector';
                else if (/audio|音频/i.test(text)) active = 'audio_vector';
                const order = scope.slice();
                const activeAt = active ? order.indexOf(active) : -1;
                order.forEach(function (id, index) {
                    const cell = panel.querySelector('[data-stat="' + id + '"]');
                    if (!cell) return;
                    if (index === activeAt) { cell.textContent = '进行中'; cell.style.color = 'var(--accent-color, #6b8afd)'; return; }
                    cell.style.color = '';
                    cell.textContent = activeAt >= 0 && index < activeAt ? '已完成' : '等待';
                });
            }

            runProjectIndexAction('rebuild', scope, {
                onJob: function (job) { if (job && job.job_id) jobId = job.job_id; },
                onProgress: function (job) {
                    if (hidden) return;
                    const total = Number(job?.total || 0);
                    const processed = Number(job?.processed || 0);
                    const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
                    if (pctEl()) pctEl().textContent = pct + '%';
                    if (barEl()) barEl().style.width = pct + '%';
                    const remaining = total > 0 ? (total - processed) * secPerItem : 0;
                    const stage = job?.stage || job?.state || '';
                    paintRows(stage);
                    if (stageEl()) {
                        stageEl().textContent = (stage ? stage + ' · ' : '')
                            + (total > 0 ? '已处理 ' + processed.toLocaleString() + ' / ' + total.toLocaleString()
                                + ' · 剩约 ' + fmtDuration(remaining) : '准备中…');
                    }
                },
                onDone: function (completed) {
                    if (completed && completed.state === 'completed') {
                        if (!hidden) close();
                    } else if (!hidden) {
                        const err = panel.querySelector('.ir-stage');
                        if (err) err.textContent = '任务' + (completed?.state || '结束') + (completed?.error_message ? '：' + completed.error_message : '');
                    }
                },
            });
        });
    };
})();
