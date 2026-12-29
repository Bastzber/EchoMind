/* sound-list.js —— 音效列表渲染与分页
 * 从 index.html 原样搬出，全局语义不变。
 */
// ==================== SOUND LIST ====================
// 索引/波形失败的文件：源文件解不开，库里照常留着记录，列表上得说清楚
// （30 个音频向量失败、31 个波形失败就是这么来的，别让人以为是自己搜错了）
function indexFailureBadge(sound) {
    if (!sound) return '';
    const failed = [];
    if (sound.audioIndexState === 'failed') failed.push('音频向量');
    if (sound.textIndexState === 'failed') failed.push('文本向量');
    if (sound.waveformState === 'failed') failed.push('波形');
    if (!failed.length) return '';
    // 审计 G03：以前所有失败都写成「文件本身坏了」，但大部分是「文件被移动/删掉」。
    // 按错误码分：缺失文件说缺失，解码失败才说坏了。
    const code = String(sound.indexErrorCode || sound.waveformErrorCode || '').toLowerCase();
    const missing = /not_found|notfound|missing|no_such_file|enoent/.test(code);
    const where = String(sound.filePath || sound.path || '');
    const shortPath = where.length > 70 ? '…' + where.slice(-68) : where;
    const label = missing ? '文件缺失' : '无法索引';
    const tip = missing
        ? '源文件不在了（可能被移动或删除）：' + shortPath + '。用「修复路径」按同名同大小找回，或直接移除这条记录'
        : '源文件解不开（' + failed.join(' / ') + '失败），没有波形/索引；这种才是文件本身坏了';
    return '<span class="px-1.5 py-0.5 rounded text-[10px] shrink-0" style="background: rgba(239,68,68,.16); color: #f87171;"'
        + ' title="' + tip.replace(/"/g, '&quot;') + '">' + label + '</span>';
}

// 卡片视图渲染
function renderSoundCards(container, sounds) {
    sounds.forEach((sound) => {
        const card = document.createElement('div');
        card.className = 'sound-card rounded-lg border p-3 flex flex-col gap-2 cursor-pointer transition-colors hover:border-white/20';
        card.style.borderColor = 'var(--border-color)';
        card.style.background = 'var(--bg-secondary)';
        card.dataset.id = sound.id;

        const tags = (sound.tags || []).map((tag) =>
            `<span class="px-1.5 py-0.5 rounded text-[10px]" style="background: var(--bg-tertiary);">${escapeHtml(tag)}</span>`
        ).join('');

        const cardPlaying = Boolean(currentSound && String(currentSound.id) === String(sound.id) && isPlaying);
        if (cardPlaying) card.classList.add('playing');
        // 选中态要在这里就带上：切视图会整块重绘，只靠 refreshSelectionUI() 补的话
        // 从列表切到卡片就只剩勾选框、没有蓝框了
        if (selectedSounds.has(sound.id)) card.classList.add('selected');

        card.innerHTML = `
            <div class="flex items-start justify-between gap-2" data-card-head>
                <input type="checkbox" class="w-4 h-4 rounded sound-card-checkbox shrink-0 mt-0.5" data-sound-id="${escapeHtml(String(sound.id))}"${selectedSounds.has(sound.id) ? ' checked' : ''}>

                <div class="text-sm font-medium truncate flex-1 min-w-0">${escapeHtml(sound.name || '')}</div>
                <button class="card-fav shrink-0" title="${sound.favorite ? '取消收藏' : '收藏'}"
                        style="color: ${sound.favorite ? '#f59e0b' : 'var(--text-secondary)'}; opacity: ${sound.favorite ? 1 : 0.35}; font-size: 14px;">${sound.favorite ? '★' : '☆'}</button>
                <span class="text-[10px] opacity-50 shrink-0">${formatDuration((sound.duration || 0) / 1000)}</span>
            </div>
            <div class="text-xs opacity-60 overflow-hidden" style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;min-height:2.4em;">
                ${escapeHtml(sound.aiDescription || '（暂无描述）')}
            </div>
            <div class="flex flex-wrap items-center gap-1 min-h-[18px]">${tags}${indexFailureBadge(sound)}</div>
            <canvas class="mini-waveform w-full" height="28" data-id="${escapeHtml(String(sound.id))}"></canvas>
        `;

        const cardFav = card.querySelector('.card-fav');
        if (cardFav) {
            cardFav.addEventListener('click', async (e) => {
                e.stopPropagation();
                const next = !sound.favorite;
                sound.favorite = next;
                cardFav.textContent = next ? '★' : '☆';
                cardFav.style.color = next ? '#f59e0b' : 'var(--text-secondary)';
                cardFav.style.opacity = next ? '1' : '0.35';
                try {
                    await rendererApi.post(withProjectId(`/api/v1/files/${encodeURIComponent(sound.id)}/favorite`), { favorite: next }, { timeoutMs: 15000 });
                    loadFavoriteCount();
                } catch (error) {
                    sound.favorite = !next;
                    showNotification('收藏失败: ' + error.message, 'error');
                }
            });
        }

        // 勾选框状态在 mousedown 里改（和列表行同一个套路）：
        // 放到 click 里改，浏览器原生激活会在我们之后把 checked 又翻回去
        const applyCardCheckbox = (event) => {
            const index = sounds.findIndex(item => item.id === sound.id);
            if (event.shiftKey && lastCheckedIndex >= 0 && index >= 0) {
                const from = Math.min(lastCheckedIndex, index);
                const to = Math.max(lastCheckedIndex, index);
                for (let i = from; i <= to; i += 1) {
                    const item = sounds[i];
                    if (item && item.id !== undefined) selectedSounds.add(item.id);
                }
            } else if (selectedSounds.has(sound.id)) {
                selectedSounds.delete(sound.id);
            } else {
                selectedSounds.add(sound.id);
            }
            if (index >= 0) lastCheckedIndex = index;
            refreshSelectionUI();
        };
        card.addEventListener('mousedown', (e) => {
            if (e.button !== 0 || !e.target.closest('.sound-card-checkbox')) return;
            e.preventDefault();
            applyCardCheckbox(e);
        });
        card.addEventListener('click', (e) => {
            if (e.target.closest('.sound-card-checkbox')) {
                e.preventDefault();   // 挡住原生勾选，状态已经在 mousedown 里处理过
                return;
            }
            const additive = e.ctrlKey || e.metaKey;
            applyClickSelection(sound, sounds.findIndex(item => item.id === sound.id), e);
            // 加选（Ctrl / Shift）只改选中，别把正在听的那条换掉
            if (!additive && !e.shiftKey) selectAndPlaySound(sound);
        });
        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showSoundContextMenu(e, sound);
        });
        container.appendChild(card);
    });
    lucide.createIcons();
    drawMiniWaveforms(sounds);
}

// 视图模式：list（表格）/ card（卡片），存本地
let viewMode = (() => {
    try { return localStorage.getItem('echomind.viewMode') || 'list'; } catch (_) { return 'list'; }
})();

// 排序：纯前端对当前列表排序，配合“全选当前筛选结果”
// 默认「匹配度」：搜索结果带 similarity 就按百分比降序；整库列表没有分数，
// 原样保持后端给的顺序（后端按导入时间倒序下发的）。
const RELEVANCE_SORT = 'relevance';

function currentSortMode() {
    const el = document.getElementById('sortSelect');
    const value = (el && el.value) || RELEVANCE_SORT;
    const [field, order] = value.split('-');
    return { field, order };
}

// 搜索结果 / AI 结果 / 相似结果都带 similarity：这类列表的顺序本身就是相关性，
// 不能交给「最近导入 / 文件名」那套排序器重排，否则百分比会乱序。
function isRelevanceList(list) {
    if (!Array.isArray(list) || !list.length) return false;
    return list.some(item => item && typeof item.similarity === 'number' && Number.isFinite(item.similarity));
}

// 时间字段可能是 ISO 串、SQLite 的 "YYYY-MM-DD HH:MM:SS"，也可能是毫秒数
function toTime(value) {
    if (value == null) return 0;
    if (typeof value === 'number') return value;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
}

// 按匹配百分比从高到低；同分保持后端给的先后（Array#sort 稳定）
function sortByRelevance(list) {
    return list.slice().sort((a, b) => {
        const left = Number(a && a.similarity) || 0;
        const right = Number(b && b.similarity) || 0;
        return right - left;
    });
}

function sortSounds(list) {
    // 「找相似」的结果顺序就是相关性顺序，别被列表排序器打乱
    if (window.__similarOrder) return Array.isArray(list) ? list.slice() : list;
    const { field, order } = currentSortMode();
    if (!Array.isArray(list) || !list.length) return list;
    if (field === 'relevance') {
        return isRelevanceList(list) ? sortByRelevance(list) : list.slice();
    }
    const copy = list.slice();
    const desc = order === 'desc';
    copy.sort((a, b) => {
        let result = 0;
        if (field === 'name') result = String(a.name || '').localeCompare(String(b.name || ''), 'zh');
        else if (field === 'duration') result = (a.duration || 0) - (b.duration || 0);
        else if (field === 'size') result = (a.size || 0) - (b.size || 0);
        else {
            // 导入时间：用库里的 created_at（原来拿 UUID 字符串比 id，等于随机顺序）
            const ta = toTime(a.createdAt), tb = toTime(b.createdAt);
            if (ta || tb) result = ta - tb;
            else {
                const na = Number(a.id), nb = Number(b.id);
                result = (Number.isFinite(na) && Number.isFinite(nb))
                    ? na - nb
                    : String(a.id || '').localeCompare(String(b.id || ''));
            }
        }
        return desc ? -result : result;
    });
    return copy;
}

function applyViewMode() {
    const container = document.getElementById('soundList');
    const header = document.getElementById('listHeader');
    const listBtn = document.getElementById('viewListBtn');
    const cardBtn = document.getElementById('viewCardBtn');
    const isCard = viewMode === 'card';
    if (container) {
        container.classList.toggle('p-3', isCard);
        container.classList.toggle('grid', isCard);
        container.classList.toggle('grid-cols-[repeat(auto-fill,minmax(220px,1fr))]', isCard);
        container.classList.toggle('gap-3', isCard);
        container.classList.toggle('content-start', isCard);
    }
    if (header) header.classList.toggle('hidden', isCard);
    if (listBtn) listBtn.style.opacity = isCard ? '0.5' : '1';
    if (cardBtn) cardBtn.style.opacity = isCard ? '1' : '0.5';
}

function setViewMode(mode) {
    viewMode = mode === 'card' ? 'card' : 'list';
    try { localStorage.setItem('echomind.viewMode', viewMode); } catch (_) { }
    applyViewMode();
    if (aiResultMode && allSearchResults.length) {
        renderSoundList('', allSearchResults);
    } else if (lastRenderArgs) {
        renderSoundList(lastRenderArgs.filter, lastRenderArgs.sounds);
    } else {
        renderSoundList(document.getElementById('searchInput')?.value || '');
    }
}

// 记住最近一次渲染用的数据源：切换列表/卡片时要原样重画，
// 否则会退回 soundData（整库分页），搜索结果直接变空
let lastRenderArgs = null;
// 行级更新：只重建某一行的标签单元格，不整表重绘（避免丢滚动位置和选中态）
// 找不到行（卡片视图 / 已被筛选掉）时返回 false，调用方再决定要不要全量重绘。
function updateSoundRowTags(sound) {
    if (!sound) return false;
    const rows = document.querySelectorAll('#soundList .sound-row');
    let row = null;
    for (const candidate of rows) {
        if (candidate.dataset && candidate.dataset.id === String(sound.id)) { row = candidate; break; }
    }
    if (!row) return false;
    const cell = row.querySelector('.w-56');
    if (!cell) return false;
    const tags = Array.isArray(sound.tags) ? sound.tags : [];
    cell.title = tags.join('、');
    cell.innerHTML = '';
    if (tags.length) {
        const wrap = document.createElement('div');
        wrap.className = 'flex flex-nowrap items-center gap-1 overflow-hidden';
        tags.slice(0, 3).forEach((tag) => {
            const pill = document.createElement('span');
            pill.className = 'px-1.5 py-0.5 rounded text-[10px] whitespace-nowrap shrink-0 max-w-[76px] overflow-hidden text-ellipsis';
            pill.style.cssText = 'background: var(--bg-tertiary); color: var(--text-secondary)';
            pill.textContent = tag;
            wrap.appendChild(pill);
        });
        if (tags.length > 4) {
            const more = document.createElement('span');
            more.className = 'text-[10px] opacity-50';
            more.textContent = '+' + (tags.length - 3);
            wrap.appendChild(more);
        }
        cell.appendChild(wrap);
    } else {
        const none = document.createElement('span');
        none.className = 'text-[11px] opacity-35';
        none.textContent = '未打标签';
        cell.appendChild(none);
    }
    try {
        row.scrollIntoView({ block: 'nearest' });
        row.classList.add('row-just-updated');
        setTimeout(() => row.classList.remove('row-just-updated'), 1500);
    } catch (_e) { /* 忽略 */ }
    return true;
}
// 点行/卡片的选中规则：普通点 = 单选替换（已单独选中就保持，方便重听）；
// Ctrl/Cmd 点 = 切换这一条；Shift 点 = 从上次点的那条到这条整段选中。
function applyClickSelection(sound, index, event) {
    if (!sound || sound.id === undefined || sound.id === null) return;
    const additive = !!(event && (event.ctrlKey || event.metaKey));
    const ranged = !!(event && event.shiftKey && typeof lastCheckedIndex === 'number'
        && lastCheckedIndex >= 0 && index >= 0);
    if (ranged) {
        const list = (Array.isArray(lastRenderedSounds) && lastRenderedSounds.length) ? lastRenderedSounds : soundData;
        const from = Math.min(lastCheckedIndex, index);
        const to = Math.max(lastCheckedIndex, index);
        for (let i = from; i <= to; i += 1) {
            const item = list[i];
            if (item && item.id !== undefined && item.id !== null) selectedSounds.add(item.id);
        }
    } else if (additive) {
        if (selectedSounds.has(sound.id)) selectedSounds.delete(sound.id);
        else selectedSounds.add(sound.id);
    } else if (!(selectedSounds.size === 1 && selectedSounds.has(sound.id))) {
        selectedSounds.clear();
        selectedSounds.add(sound.id);
    }
    if (typeof index === 'number' && index >= 0) lastCheckedIndex = index;
    refreshSelectionUI();
}

// 审计 R02：长列表分批挂 DOM，避免一次把几万行塞进页面把渲染进程撑爆（OOM）。
// 每批 120 行，最多挂 2000 行；到上限后底部提示用搜索/筛选缩小范围。
const SOUND_RENDER_BATCH = 120;
const SOUND_RENDER_CAP = 2000;
let renderedSoundCount = 0;
let renderedSoundTotal = 0;

function renderSoundList(filter = '', sounds = soundData, options = {}) {
    // 换数据源就退出「待归类」模式（同一份数组重绘则保持不变）
    if (typeof window !== 'undefined' && sounds !== window.__unclassifiedSounds) {
        window.__unclassifiedMode = false;
    }
    // 「最近使用」同理：换数据源就退出该模式（入口在导航项的右键菜单里，不再有工具条按钮）
    if (typeof window !== 'undefined' && sounds !== window.__recentSounds) {
        window.__recentMode = false;
        window.__recentEmpty = false;
    }
    const previousRenderArgs = lastRenderArgs;
    lastRenderArgs = { filter, sounds };
    const container = document.getElementById('soundList');
    // 审计 R02：清空列表前先释放旧 canvas 的画布内存（大量波形时降内存峰值）
    try {
        container.querySelectorAll('canvas').forEach(canvas => {
            canvas.width = 0;
            canvas.height = 0;
        });
    } catch (_e) { /* 忽略 */ }
    container.innerHTML = '';
    applyViewMode();
    
    let filteredSounds;
    if (!filter) {
        // 空筛选是最常见的情况：以前每个文件都要 toLowerCase().includes('') 一次
        filteredSounds = Array.isArray(sounds) ? sounds.slice() : [];
    } else {
        const needle = String(filter).toLowerCase();
        filteredSounds = sounds.filter(sound =>
            (sound.name || '').toLowerCase().includes(needle) ||
            (Array.isArray(sound.tags) && sound.tags.some(tag => String(tag).toLowerCase().includes(needle)))
        );
    }
    filteredSounds = sortSounds(filteredSounds);
    lastRenderedSounds = filteredSounds;
    const renderLimit = Math.min(filteredSounds.length, SOUND_RENDER_CAP);
    // 同一份数据源重绘（改标签/描述等）保留已挂载行数，别把用户滚下去的半截列表缩回去
    const sameSource = !!previousRenderArgs
        && previousRenderArgs.sounds === sounds
        && previousRenderArgs.filter === filter;
    const keepPrevious = (!!options.preserveRendered || sameSource) && renderedSoundCount > 0;
    renderedSoundCount = keepPrevious
        ? Math.min(renderLimit, Math.max(renderedSoundCount, SOUND_RENDER_BATCH))
        : Math.min(renderLimit, SOUND_RENDER_BATCH);
    renderedSoundTotal = filteredSounds.length;
    
    // 空状态提示 - 区分无文件和搜索无结果
    if (filteredSounds.length === 0) {
        const emptyDiv = document.createElement('div');
        emptyDiv.className = 'flex items-center justify-center h-full';
        if (window.__recentMode && window.__recentEmpty) {
            // 最近使用刚被清空：停在这个视图里给一句明确的空态
            emptyDiv.innerHTML = '<span class="text-sm opacity-40" style="color: var(--text-secondary);">还没有播放记录：播放过的音效会出现在这里</span>';
        } else if (soundData.length === 0) {
            // 没有导入任何文件
            emptyDiv.innerHTML = `<span class="text-sm opacity-40 i18n-empty-import" style="color: var(--text-secondary);" data-i18n="empty.import.audio">请导入音频文件</span>`;
        } else {
            // 有文件但搜索无结果
            emptyDiv.innerHTML = `<span class="text-sm opacity-40" style="color: var(--text-secondary);" data-i18n="search.no.results">未检索到结果</span>`;
        }
        container.appendChild(emptyDiv);
        return;
    }
    
    if (viewMode === 'card') {
        renderSoundCards(container, filteredSounds.slice(0, renderedSoundCount));
        updateSoundListFooter();
        if (typeof refreshSelectionUI === 'function') refreshSelectionUI();
        return;
    }

    window.__soundRowRenderer = (sourceSounds, from, to) => {
    const fragment = document.createDocumentFragment();
    sourceSounds.slice(from, to).forEach(sound => {
        const row = document.createElement('div');
        row.className = `sound-row flex items-center px-4 py-3 border-b cursor-pointer ${selectedSounds.has(sound.id) ? 'selected' : ''}`;
        row.style.borderColor = 'var(--border-color)';
        row.dataset.id = sound.id;
        row.draggable = true;
        
        const isCurrent = currentSound && currentSound.id === sound.id;
        if (isCurrent && isPlaying) row.classList.add('playing');
        
        // 拖拽事件
        row.addEventListener('dragstart', (e) => {
            e.dataTransfer.setData('text/plain', sound.filePath || '');
            e.dataTransfer.setData('text/uri-list', sound.filePath ? 'file://' + sound.filePath : '');
            e.dataTransfer.effectAllowed = 'copy';
            
            // 如果有 filePath，设置为拖拽的文件
            if (sound.filePath) {
                // 尝试设置文件
                try {
                    e.dataTransfer.setData('application/x-moz-file', sound.filePath);
                } catch (err) {}
            }
            
            row.style.opacity = '0.5';
        });
        
        row.addEventListener('dragend', () => {
            row.style.opacity = '1';
        });
        
        // 根据文件格式选择图标
        const fileExt = (sound.name || '').split('.').pop()?.toLowerCase() || '';
        const formatIcons = {
            'wav': 'audio-waveform',
            'mp3': 'music',
            'flac': 'music-2',
            'aiff': 'mic',
            'ogg': 'radio',
            'm4a': 'smartphone',
            'aac': 'music-3'
        };
        const iconName = formatIcons[fileExt] || 'file-audio';

        // 检查是否有封面图片
        const hasCover = sound.cover || sound.coverPath || sound.artwork;
        const coverUrl = sound.cover || sound.coverPath || sound.artwork;

        row.innerHTML = `
            <div class="w-10 flex justify-center">
                <input type="checkbox" class="w-4 h-4 rounded sound-checkbox" data-sound-id="${sound.id}" ${selectedSounds.has(sound.id) ? 'checked' : ''}>
            </div>
            <div class="w-12 flex justify-center">
                <div class="w-8 h-8 rounded border flex items-center justify-center overflow-hidden" style="border-color: var(--border-color);">
                    ${hasCover ? `
                        <img src="${escapeHtml(coverUrl)}" class="w-full h-full object-cover" alt="cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
                        <i data-lucide="${iconName}" class="w-4 h-4 opacity-70 hidden"></i>
                    ` : `
                        <i data-lucide="${iconName}" class="w-4 h-4 opacity-70"></i>
                    `}
                </div>
            </div>
            <div class="w-32 flex justify-center">
                <canvas class="mini-waveform w-28 h-8" data-id="${sound.id}"></canvas>
            </div>
            <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2 min-w-0 flex-wrap">
                    <span class="text-sm truncate">${escapeHtml(sound.name)}</span>
                    ${sound.source === 'ai' ? '<span class="px-1 py-0.5 rounded text-[10px] shrink-0" style="background:rgba(139,92,246,.2);color:#a78bfa;">AI</span>' : ''}
                    ${sound.source === 'ai' ? '<span class="px-1 py-0.5 rounded text-[10px] shrink-0" style="background:rgba(139,92,246,.2);color:#a78bfa;">AI</span>' : ''}
                    ${sound.aiDescription ? `<span class="text-xs truncate opacity-50 shrink-0 max-w-[38%]" style="color: var(--text-secondary);" title="${escapeHtml(sound.aiDescription.replace(/^\[auto\]/,''))}">${escapeHtml(sound.aiDescription.replace(/^\[auto\]/,''))}</span>` : ''}

                    ${sound.similarity !== undefined ? `
                        <div class="flex items-center gap-1 text-xs opacity-60" title="语义: ${(sound.semanticScore || 0).toFixed(2)}, 关键词: ${(sound.keywordScore || 0).toFixed(2)}">
                            <span class="px-1.5 py-0.5 rounded" style="background: ${sound.keywordOnly ? '#f59e0b' : (sound.keywordScore >= 0.7 ? '#22c55e' : '#3b82f6')}; color: white; font-size: 10px;">
                                ${(sound.similarity * 100).toFixed(0)}%
                            </span>
                            ${sound.keywordOnly ? '<span style="color: #f59e0b;">关键词</span>' : ''}
                        </div>
                    ` : ''}
                    ${(sound.matchMode === 'partial' && Array.isArray(sound.missingTokens) && sound.missingTokens.length)
                        ? `<span class="px-1.5 py-0.5 rounded text-[10px] shrink-0" style="background: rgba(245,158,11,.16); color: #fbbf24;" title="命中：${escapeHtml((sound.matchedTokens || []).join('、'))}；未命中：${escapeHtml(sound.missingTokens.join('、'))}">仅含 ${escapeHtml((sound.matchedTokens || []).join('、'))}</span>`
                        : (Array.isArray(sound.matchedTokens) && sound.matchedTokens.length > 1
                            ? `<span class="px-1.5 py-0.5 rounded text-[10px] shrink-0" style="background: rgba(34,197,94,.14); color: #4ade80;" title="命中的词">命中 ${escapeHtml(sound.matchedTokens.join('、'))}</span>`
                            : '')}
                    ${indexFailureBadge(sound)}
                </div>

            </div>
            <div class="w-24 text-right text-sm opacity-70 font-mono">${formatTime(sound.duration)}</div>
            <div class="w-16 flex items-center justify-center gap-1">
                <button class="favorite-btn w-6 h-6 flex items-center justify-center rounded transition-transform hover:scale-110" data-id="${sound.id}"
                        title="${sound.favorite ? '取消收藏' : '收藏'}">
                    <span style="color: ${sound.favorite ? '#f59e0b' : 'var(--text-secondary)'}; opacity: ${sound.favorite ? 1 : 0.35}; font-size: 14px;">${sound.favorite ? '★' : '☆'}</span>
                </button>
                <button class="play-sound-btn w-7 h-7 rounded-full border flex items-center justify-center transition-all hover:scale-110" data-id="${sound.id}"
                        style="border-color: var(--border-color);">
                    <i data-lucide="${isCurrent && isPlaying ? 'pause' : 'play'}" class="w-3.5 h-3.5"></i>
                </button>
            </div>
        `;
        
        // O 排法：标签单独成列（原来挤在文件名下面，扫视时看不见）
        (function insertTagCell() {
            const tagCell = document.createElement('div');
            tagCell.className = 'w-56 shrink-0 px-2 min-w-0 overflow-hidden';
            const tags = Array.isArray(sound.tags) ? sound.tags : [];
            tagCell.title = tags.join('、');
            if (tags.length) {
                const wrap = document.createElement('div');
                wrap.className = 'flex flex-nowrap items-center gap-1 overflow-hidden';
                tags.slice(0, 3).forEach((tag) => {
                    const pill = document.createElement('span');
                    pill.className = 'px-1.5 py-0.5 rounded text-[10px] whitespace-nowrap shrink-0 max-w-[76px] overflow-hidden text-ellipsis';
                    pill.style.cssText = 'background: var(--bg-tertiary); color: var(--text-secondary)';
                    pill.textContent = tag;
                    wrap.appendChild(pill);
                });
                if (tags.length > 4) {
                    const more = document.createElement('span');
                    more.className = 'text-[10px] opacity-50';
                    more.textContent = '+' + (tags.length - 3);
                    wrap.appendChild(more);
                }
                tagCell.appendChild(wrap);
            } else {
                const none = document.createElement('span');
                none.className = 'text-[11px] opacity-35';
                none.textContent = '未打标签';
                tagCell.appendChild(none);
            }
            const durationCell = row.querySelector('.w-24');
            if (durationCell) row.insertBefore(tagCell, durationCell);
            else row.appendChild(tagCell);
        })();
        const favBtn = row.querySelector('.favorite-btn');
        if (favBtn) {
            favBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const next = !sound.favorite;
                sound.favorite = next;
                favBtn.innerHTML = `<span style="color: ${next ? '#f59e0b' : 'var(--text-secondary)'}; opacity: ${next ? 1 : 0.35}; font-size: 14px;">${next ? '★' : '☆'}</span>`;
                favBtn.title = next ? '取消收藏' : '收藏';
                try {
                    await rendererApi.post(
                        withProjectId(`/api/v1/files/${encodeURIComponent(sound.id)}/favorite`),
                        { favorite: next },
                        { timeoutMs: 15000 }
                    );
                    if (typeof rememberEvent === 'function') rememberEvent('usage', sound, next ? '收藏' : '取消收藏');
                    loadFavoriteCount();
                } catch (error) {
                    sound.favorite = !next;
                    showNotification('收藏失败: ' + error.message, 'error');
                }
            });
        }

        row.addEventListener('click', (e) => {
            if (Date.now() < suppressRowClickUntil) return;   // 刚拖选完，别把选区打回单选
            if (e.target.closest('.sound-checkbox')) {
                // 白块的勾选状态由 mousedown（含拖选 / Shift 整段）维护好了，
                // 这里再按 checkbox.checked 去算会读到过期值（曾经把单击变成「没选中」）
                refreshSelectionUI();
            } else if (e.target.closest('.play-sound-btn')) {
                playSound(sound);
            } else {
                // 单击 = 选中这一条并播放；
                // Ctrl/Cmd（切换一条）和 Shift（整段选）只改选中、不切播放
                const additive = e.ctrlKey || e.metaKey;
                applyClickSelection(sound, (lastRenderedSounds || filteredSounds).findIndex(item => item.id === sound.id), e);
                if (!additive && !e.shiftKey) selectAndPlaySound(sound);
            }
        });

        // 右键菜单（Billfish 式文件操作 + 标签操作）
        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showSoundContextMenu(e, sound);
        });
        
        fragment.appendChild(row);
    });
    container.appendChild(fragment);
    };
    window.__soundRowRenderer(filteredSounds, 0, renderedSoundCount);
    
    lucide.createIcons();
    drawMiniWaveforms(filteredSounds.slice(0, renderedSoundCount));
    updateSoundListFooter();
    if (typeof refreshSelectionUI === 'function') refreshSelectionUI();
}

function updateSoundListFooter() {
    const container = document.getElementById('soundList');
    if (!container) return;
    container.querySelectorAll('.sound-list-footer').forEach(el => el.remove());
    if (!lastRenderedSounds || !lastRenderedSounds.length) return;
    const total = lastRenderedSounds.length;
    const mounted = renderedSoundCount;
    if (mounted >= total) return;
    const footer = document.createElement('div');
    footer.className = 'sound-list-footer px-4 py-3 text-xs opacity-50 text-center';
    if (mounted >= SOUND_RENDER_CAP) {
        footer.textContent = '已显示前 ' + mounted + ' 条（共 ' + total + ' 条）—— 列表过长已限制挂载，请输入关键词缩小范围';
    } else {
        footer.textContent = '已显示 ' + mounted + ' / ' + total + ' 条，继续向下滚动加载更多';
    }
    container.appendChild(footer);
}

// 滚动到底部时由 app-data.js 调用：往 DOM 追加下一批（不重新拉数据）
window.extendSoundListRender = function extendSoundListRender(step) {
    const container = document.getElementById('soundList');
    if (!container || !Array.isArray(lastRenderedSounds)) return false;
    const limit = Math.min(lastRenderedSounds.length, SOUND_RENDER_CAP);
    if (renderedSoundCount >= limit) return false;
    container.querySelectorAll('.sound-list-footer').forEach(el => el.remove());
    const previous = renderedSoundCount;
    const next = Math.min(limit, previous + (Number(step) > 0 ? Number(step) : SOUND_RENDER_BATCH));
    if (viewMode === 'card') {
        renderSoundCards(container, lastRenderedSounds.slice(previous, next));
    } else if (typeof window.__soundRowRenderer === 'function') {
        window.__soundRowRenderer(lastRenderedSounds, previous, next);
    }
    renderedSoundCount = next;
    if (viewMode !== 'card') {
        try { lucide.createIcons(); } catch (_e) { /* 忽略 */ }
        drawMiniWaveforms(lastRenderedSounds.slice(previous, next));
    }
    updateSoundListFooter();
    return true;
};

window.soundListRenderCapped = function soundListRenderCapped() {
    return renderedSoundTotal > SOUND_RENDER_CAP && renderedSoundCount >= SOUND_RENDER_CAP;
};

// 翻页增量追加：只在「整库默认视图」下走，追加新行到列表尾部。
// 返回 false 时调用方回退到 renderSoundList 整表重绘。
window.appendLoadedSounds = function appendLoadedSounds(added) {
    if (!Array.isArray(added) || !added.length) return false;
    if (!Array.isArray(lastRenderedSounds) || !Array.isArray(soundData)) return false;
    if (added.length > soundData.length) return false;
    const previousLoaded = soundData.length - added.length;
    // 只有当前挂载的列表就是「全部音效」的顺序视图才安全追加
    if (lastRenderedSounds.length !== previousLoaded) return false;
    if (lastRenderArgs && String(lastRenderArgs.filter || '') !== '') return false;
    if (window.__similarOrder || window.__unclassifiedMode || window.__recentMode) return false;
    if (typeof sidebarView !== 'undefined' && sidebarView === 'favorites') return false;
    if (typeof aiResultMode !== 'undefined' && aiResultMode) return false;
    if (typeof currentSearchQuery !== 'undefined' && String(currentSearchQuery || '').trim()) return false;
    if (typeof fileListTagFilter !== 'undefined' && String(fileListTagFilter || '').trim()) return false;
    if (typeof folderFilter !== 'undefined' && folderFilter && folderFilter.path) return false;
    const sort = currentSortMode();
    if (sort.field !== 'relevance') return false;
    if (isRelevanceList(soundData)) return false;
    if (viewMode !== 'card' && typeof window.__soundRowRenderer !== 'function') return false;
    const container = document.getElementById('soundList');
    if (!container) return false;

    lastRenderedSounds.push(...added);
    renderedSoundTotal = lastRenderedSounds.length;
    lastRenderArgs = { filter: '', sounds: soundData };
    const limit = Math.min(renderedSoundTotal, SOUND_RENDER_CAP);
    if (renderedSoundCount < limit) {
        window.extendSoundListRender(added.length);
    } else {
        updateSoundListFooter();
    }
    return true;
};

function drawMiniWaveforms(renderedSounds = lastRenderedSounds, options = {}) {
    const renderedSoundMap = new Map((renderedSounds || []).map(sound => [String(sound.id), sound]));
    const onlyIds = new Set(renderedSoundMap.keys());
    // 主题色只读一次：之前每个 canvas 调两次 getComputedStyle（120 行 = 240 次样式重算）
    const rootStyle = getComputedStyle(document.documentElement);
    const themeColors = {
        activeColor: rootStyle.getPropertyValue('--text-primary').trim() || '#e5e5e5',
        inactiveColor: rootStyle.getPropertyValue('--text-secondary').trim() || '#a3a3a3'
    };

    document.querySelectorAll('.mini-waveform').forEach(canvas => {
        const soundId = String(canvas.dataset.id);
        if (onlyIds.size && !onlyIds.has(soundId)) return;
        const sound = renderedSoundMap.get(soundId) || findLibrarySoundById(soundId);
        drawMiniWaveformCanvas(canvas, sound, themeColors);
    });

    // 异步加载没有波形数据的声音的波形
    if (options.queueLoad !== false) queueVisibleWaveformLoad(renderedSounds);
}

function drawMiniWaveformCanvas(canvas, sound, colors) {
    if (!sound) return;
    const isCurrent = currentSound && String(currentSound.id) === String(sound.id);
    const theme = colors || {
        activeColor: getComputedStyle(document.documentElement).getPropertyValue('--text-primary').trim() || '#e5e5e5',
        inactiveColor: getComputedStyle(document.documentElement).getPropertyValue('--text-secondary').trim() || '#a3a3a3'
    };
    rendererWaveform.drawMini(canvas, {
        waveformData: getSoundWaveform(sound),
        isCurrent,
        loading: sound.waveformLoading,
        error: sound.waveformError,
        activeColor: theme.activeColor,
        inactiveColor: theme.inactiveColor
    });
}

function getVisibleMiniWaveformIds() {
    const container = document.getElementById('soundList');
    if (!container) return new Set();

    const containerRect = container.getBoundingClientRect();
    const visibleIds = new Set();
    document.querySelectorAll('.mini-waveform').forEach(canvas => {
        const rect = canvas.getBoundingClientRect();
        const nearViewport = rect.bottom >= containerRect.top - 80 && rect.top <= containerRect.bottom + 80;
        if (nearViewport) {
            visibleIds.add(String(canvas.dataset.id));
        }
    });
    return visibleIds;
}

function queueVisibleWaveformLoad(renderedSounds = lastRenderedSounds) {
    if (waveformLoadTimer) {
        clearTimeout(waveformLoadTimer);
    }
    waveformLoadTimer = setTimeout(() => {
        loadMissingWaveforms(renderedSounds);
    }, 80);
}

// 异步加载列表中缺少的波形数据
async function loadMissingWaveforms(renderedSounds = lastRenderedSounds) {
    if (!window.electronAPI?.backendAPI) return;
    
    const visibleIds = getVisibleMiniWaveformIds();
    if (visibleIds.size === 0) return;

    // 失败记忆：解码不了的文件不再反复重试。
    // 诊断包实测：两个坏文件（喝彩-kids-cheer.mp3、可笑-Crazy-Laugh.mp3）在
    // 一次会话里被重试 77 次，日志全是同一个错，纯浪费。
    const waveformFailureMemo = window.__waveformFailureMemo || (window.__waveformFailureMemo = new Map());
    const WAVEFORM_RETRY_MS = 10 * 60 * 1000;
    const failedEarlier = (sound) => {
        const key = String(sound.fileId || sound.filePath || sound.id || '');
        const hit = waveformFailureMemo.get(key);
        if (!hit) return null;
        if (Date.now() - hit.at > WAVEFORM_RETRY_MS) { waveformFailureMemo.delete(key); return null; }
        return hit;
    };

    // 只加载当前可见区域需要波形且未在加载中的声音，避免启动时扫完整个库
    const soundsNeedingWaveform = (renderedSounds || [])
        .filter(s => visibleIds.has(String(s.id)))
        .filter(s => s.filePath && !getSoundWaveform(s) && !s.waveformLoading && !s.waveformError)
        .filter((s) => {
            const hit = failedEarlier(s);
            if (!hit) return true;
            s.waveformError = hit.message;   // 直接用上次的错，不再打后端
            return false;
        })
        .slice(0, 12);
    
    if (soundsNeedingWaveform.length === 0) return;
    
    // 标记为加载中，避免重复加载
    soundsNeedingWaveform.forEach(s => s.waveformLoading = true);
    
    const backendAPI = window.electronAPI?.backendAPI;
    const projectId = currentProject?.id || 'default';
    const failWaveform = (sound, e) => {
        console.warn(`[Waveform] 加载失败: ${sound.name}`, e);
        sound.waveformError = e?.message || i18n.t('waveform.error');
        waveformFailureMemo.set(String(sound.fileId || sound.filePath || sound.id || ''), {
            at: Date.now(),
            message: sound.waveformError,
        });
        drawSingleMiniWaveform(sound.id);
        sound.waveformLoading = false;
    };
    const applyWaveform = (sound, waveformData) => {
        try {
            rendererWaveform.applyPayload(sound, waveformData, i18n.t('waveform.invalid'));
            // 只重绘这个特定的波形，而不是整个列表
            drawSingleMiniWaveform(sound.id);
            sound.waveformLoading = false;
        } catch (e) {
            failWaveform(sound, e);
        }
    };

    // 有 file_uuid 的走一次批量接口（最多100个），省掉逐条 IPC 往返；
    // 只有数字 id / 没有 fileId 的才退回单条 requestForSound。
    const batchIds = [];
    const soundsById = new Map();
    const directSounds = [];
    for (const sound of soundsNeedingWaveform) {
        const rawId = typeof sound.fileId === 'string' ? sound.fileId.trim() : '';
        if (rawId && !/^\d+$/.test(rawId) && backendAPI && backendAPI.getWaveformsBatch) {
            batchIds.push(rawId);
            soundsById.set(rawId, sound);
        } else {
            directSounds.push(sound);
        }
    }
    if (batchIds.length) {
        try {
            const result = await backendAPI.getWaveformsBatch(batchIds, projectId);
            const items = (result && result.items) || [];
            const byId = new Map(items.map((item) => [String(item.file_id), item]));
            for (const fileId of batchIds) {
                const sound = soundsById.get(fileId);
                if (!sound) continue;
                const item = byId.get(fileId);
                if (item && item.ok) {
                    applyWaveform(sound, item);
                } else {
                    failWaveform(sound, new Error((item && item.error && item.error.message) || i18n.t('waveform.error')));
                }
            }
        } catch (e) {
            for (const fileId of batchIds) {
                const sound = soundsById.get(fileId);
                if (sound) failWaveform(sound, e);
            }
        }
    }

    // 兜底路径：仍然最多3个并发
    const batchSize = 3;
    for (let i = 0; i < directSounds.length; i += batchSize) {
        const batch = directSounds.slice(i, i + batchSize);
        await Promise.all(batch.map(async (sound) => {
            try {
                const waveformData = await rendererWaveform.requestForSound(sound, {
                    backendAPI,
                    projectId,
                    unavailableMessage: i18n.t('waveform.api.unavailable')
                });
                applyWaveform(sound, waveformData);
            } catch (e) {
                failWaveform(sound, e);
            }
        }));
        if (i + batchSize < directSounds.length) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }
}

// 只绘制单个波形，不重绘整个列表
function drawSingleMiniWaveform(soundId) {
    const canvas = document.querySelector(`.mini-waveform[data-id="${soundId}"]`);
    if (!canvas) return;
    const sound = findLibrarySoundById(soundId)
        || lastRenderedSounds.find(s => String(s.id) === String(soundId));
    drawMiniWaveformCanvas(canvas, sound);
}

function selectSound(sound, { preload = true } = {}) {
    cancelActiveWaveformRequest();
    const previousSound = currentSound;
    // 换了一条音效：之前点波形留下的定位不再适用
    if (!previousSound || String(previousSound.id) !== String(sound && sound.id)) {
        window.__echomindPendingSeek = null;
    }
    currentSound = sound;
    playbackProgress = 0;
    
    // 暂停当前播放的音频
    if (audioPlayer) {
        audioPlayer.pause();
    }
    
    // 选择新音频时清除选区和相关状态
    selectionStart = null;
    selectionEnd = null;
    playbackStartedInSelection = false;
    playbackStartTime = 0;
    lastStoppedAtSelectionEnd = false;
    
    // 预加载新音频到audioPlayer.src，但不播放。选择后立即播放的
    // 调用方会跳过预加载，避免两个异步加载竞争同一个 Audio 元素。
    if (preload) preloadAudioSource(sound);
    
    updatePlaybackUI();
    
    // 清除拖拽框
    const dragHandle = document.getElementById('dragHandle');
    if (dragHandle) {
        dragHandle.classList.add('hidden');
        dragHandle.setAttribute('draggable', 'false');
    }
    
    // 使用 Canvas 波形 + /api/waveform 的真实数据。
    loadWaveformForSound(sound);
    
    // 只更新选中状态，不重绘整个列表
    updateSelectionState(previousSound, sound);

    // 详情面板跟着选中走
    if (detailPanelOpen) renderSoundDetail(sound);

    // 主窗口：把当前选中音效广播给所有独立浮窗（浮窗模式自身不广播，避免回环）
    broadcastPlayState({ playing: false });
}

// 预加载音频元数据，不读取或解码整文件
async function preloadAudioSource(sound) {
    if (!sound || !sound.filePath) return;

    try {
        releaseCurrentBlobUrl();

        if (audioPlayer) {
            const audioSrc = await rendererAudio.resolvePlaybackSource(sound, {
                api: rendererApi,
                projectId: currentProject?.id || 'default'
            });
            if (currentSound !== sound) return;
            audioPlayer.src = audioSrc;
            audioPlayer.preload = 'metadata';
            audioPlayer.load();
        }
    } catch (error) {
        console.error('[preloadAudioSource] 加载音频失败:', error);
    }
}

// 切歌时的行级更新：只重画这两行的迷你波形。
// 注意：不要再动 .selected —— 那个类现在代表「勾选」（selectedSounds），
// 以前在这里加/删会让「点一下就选中」和「勾选」两套状态互相打脸。
// 「当前在播」用 .playing 类，由 updatePlayButtonState() 逐行维护。
function updateSelectionState(previousSound, newSound) {
    if (previousSound) drawSingleMiniWaveform(previousSound.id);
    if (newSound) drawSingleMiniWaveform(newSound.id);
}

// 从后端加载波形数据
function cancelActiveWaveformRequest() {
    const requestId = activeWaveformBackendRequestId;
    activeWaveformBackendRequestId = null;
    if (requestId && window.electronAPI?.backendAPI?.cancelRequest) {
        window.electronAPI.backendAPI.cancelRequest(requestId).catch(() => {});
    }
}

// 构造可跨窗口序列化的音效摘要（IPC 结构化克隆，剔除函数/大对象）
function buildSoundBroadcast(sound) {
    if (!sound) return null;
    return {
        filePath: sound.filePath,
        id: sound.id,
        fileId: sound.fileId || sound.id,
        filename: sound.filename,
        name: sound.name || sound.filename,
        path: sound.path || sound.filePath,
        duration: sound.duration,
        sampleRate: sound.sampleRate,
        channels: sound.channels,
        fileSize: sound.fileSize,
        tags: sound.tags
    };
}

// 广播当前播放状态（音效 + 是否播放中）给所有独立浮窗
function broadcastPlayState(override = {}) {
    if (document.body.dataset.floatMode) return; // 浮窗不广播，避免回环
    if (!window.electronAPI?.floatPanel?.broadcastSound) return;
    if (!currentSound?.filePath) return;
    try {
        window.electronAPI.floatPanel.broadcastSound({
            sound: buildSoundBroadcast(currentSound),
            playing: override.playing !== undefined ? override.playing : !!isPlaying
        });
    } catch (_e) { /* 序列化失败不影响主窗口 */ }
}

async function loadWaveformForSound(sound, { force = false } = {}) {
    if (!sound || !sound.filePath) {
        if (sound) sound.waveformError = i18n.t('waveform.path.missing');
        if (sound === currentSound) {
            rendererWaveform.setStatus('error', sound.waveformError, { translate: key => i18n.t(key) });
        }
        drawMainWaveform();
        return;
    }

    if (!force && getSoundWaveform(sound)) {
        sound.waveformError = null;
        rendererWaveform.setStatus('ready', '', { translate: key => i18n.t(key) });
        updateAudioInfo(sound);
        drawMainWaveform();
        return;
    }

    const requestId = ++waveformLoadRequestId;
    const backendRequestId = `main-waveform-${requestId}`;
    activeWaveformBackendRequestId = backendRequestId;
    sound.waveformRequestId = requestId;
    sound.waveformLoading = true;
    sound.waveformError = null;
    if (sound === currentSound) rendererWaveform.setStatus('loading', '', { translate: key => i18n.t(key) });

    try {
        const waveformData = await rendererWaveform.requestForSound(sound, {
            backendAPI: window.electronAPI?.backendAPI,
            projectId: currentProject?.id || 'default',
            requestId: backendRequestId,
            unavailableMessage: i18n.t('waveform.api.unavailable')
        });
        rendererWaveform.applyPayload(sound, waveformData, i18n.t('waveform.invalid'));
        console.log('[Waveform] 成功加载波形数据:', waveformData.peaks.length, '个点');
        updateAudioInfo(sound);

        if (sound === currentSound && requestId === waveformLoadRequestId) {
            rendererWaveform.setStatus('ready', '', { translate: key => i18n.t(key) });
        }
    } catch (error) {
        const cancelled = error?.code === 'REQUEST_CANCELLED';
        if (!cancelled) {
            console.warn('[Waveform] 加载波形数据失败:', error);
            sound.waveform = null;
            sound.waveformError = error?.message || i18n.t('waveform.error');
            if (sound === currentSound && requestId === waveformLoadRequestId) {
                rendererWaveform.setStatus('error', sound.waveformError, { translate: key => i18n.t(key) });
            }
        }
    } finally {
        if (sound.waveformRequestId === requestId) {
            sound.waveformLoading = false;
            delete sound.waveformRequestId;
        }
        if (activeWaveformBackendRequestId === backendRequestId) {
            activeWaveformBackendRequestId = null;
        }
    }

    if (sound === currentSound && requestId === waveformLoadRequestId) drawMainWaveform();
}

// 更新音频信息显示（采样率、比特深度等）
function updateAudioInfo(sound = null) {
    const targetSound = sound || currentSound;
    const fileNameEl = document.getElementById('waveformFileName');
    const sampleRateEl = document.getElementById('sampleRateInfo');
    const sampleRateValue = document.getElementById('sampleRateValue');
    const bitDepthEl = document.getElementById('bitDepthInfo');
    const bitDepthValue = document.getElementById('bitDepthValue');
    
    if (!targetSound) {
        // 没有音频时隐藏所有信息
        if (fileNameEl) fileNameEl.textContent = '';
        if (sampleRateEl) sampleRateEl.classList.add('hidden');
        if (bitDepthEl) bitDepthEl.classList.add('hidden');
        return;
    }
    
    // 显示文件名
    if (fileNameEl) fileNameEl.textContent = targetSound.name;
    
    // 显示采样率（如果有数据）
    if (targetSound.waveformSampleRate) {
        if (sampleRateEl) {
            sampleRateEl.classList.remove('hidden');
            sampleRateValue.textContent = targetSound.waveformSampleRate.toLocaleString();
        }
    } else {
        if (sampleRateEl) sampleRateEl.classList.add('hidden');
    }

    // 显示比特深度（根据音频格式估算或从后端获取）
    if (targetSound.waveformChannels) {
        if (bitDepthEl) {
            bitDepthEl.classList.remove('hidden');
            // 根据文件类型估算比特深度
            const fileExt = (targetSound.name || '').split('.').pop().toLowerCase();
            let bitDepth = 16; // 默认16位
            if (fileExt === 'wav' || fileExt === 'aiff' || fileExt === 'aif') {
                bitDepth = 24; // 专业音频格式通常是24位
            } else if (fileExt === 'mp3' || fileExt === 'aac') {
                bitDepth = '压缩'; // 压缩格式没有固定比特深度
            }
            bitDepthValue.textContent = bitDepth;
        }
    } else {
        if (bitDepthEl) bitDepthEl.classList.add('hidden');
    }
}

function playSound(sound, { forcePlay = false } = {}) {
    // 播放统一使用 HTML5 Audio + Electron 本地安全协议。
    const action = rendererAudio.playbackAction(
        currentSound,
        sound,
        isPlaying,
        { forcePlay }
    );
    if (action === 'pause') {
        pausePlayback();
    } else {
        currentSound = sound;
        loadAndPlaySound(sound);
    }
}

function selectAndPlaySound(sound) {
    // Selecting first changes currentSound while the previous sound may
    // still have isPlaying=true. Force this explicit user action down
    // the play branch and load the source only once.
    selectSound(sound, { preload: false });
    playSound(sound, { forcePlay: true });
}

// ==================== 列表快捷键 ====================
// F2 重命名 / Ctrl+C 复制文件 / Del 移除（保留文件）/ Shift+Del 删源文件（回收站）
// 只在「没在输入、没弹窗盖着、有目标音效」时响应；删除两个动作仍然会弹确认框。
function soundShortcutTargets() {
    if (typeof selectedSounds !== 'undefined' && selectedSounds && selectedSounds.size) {
        // 顺序按「屏幕上看到的这一列」来：以前按 soundData（导入顺序）取，
        // 搜索结果/排序切换后 first 和眼睛看到的 first 不是同一条
        const visible = Array.isArray(lastRenderedSounds) ? lastRenderedSounds : [];
        const picked = visible.filter((s) => s && selectedSounds.has(s.id));
        if (Array.isArray(soundData)) {
            soundData.forEach((s) => {
                if (!s || !selectedSounds.has(s.id)) return;
                if (!picked.some((p) => String(p.id) === String(s.id))) picked.push(s);
            });
        }
        if (picked.length) return picked;
    }
    if (typeof currentSound !== 'undefined' && currentSound) return [currentSound];
    return [];
}

function anyDialogOpen() {
    // 右键菜单 / 标签弹窗 / 输入框弹窗 / 各种遮罩，只要盖着就不吃键
    const ids = ['soundContextMenu', 'tagPickerOverlay', 'tagPicker', 'addToMyTagPicker',
        'addToFolderMenu', 'tagSidebarMenu'];
    if (ids.some((id) => document.getElementById(id))) return true;
    return Array.from(document.querySelectorAll('.fixed.inset-0'))
        .some((el) => !el.classList.contains('hidden') && el.getClientRects().length > 0);
}

function isTypingTarget(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}

let __listShortcutsBound = false;
function installSoundListShortcuts() {
    if (__listShortcutsBound) return;
    __listShortcutsBound = true;
    document.addEventListener('keydown', (event) => {
        if (event.defaultPrevented) return;
        if (isTypingTarget(event.target) || isTypingTarget(document.activeElement)) return;

        const key = event.key;
        // Esc：有勾选且没有弹窗开着时清空（不抢弹窗/搜索框的 Esc）
        if (key === 'Escape' && selectedSounds && selectedSounds.size
            && typeof clearSoundSelection === 'function' && !anyDialogOpen()) {
            event.preventDefault();
            clearSoundSelection();
            return;
        }
        const isRename = key === 'F2';
        const isDelete = key === 'Delete';
        const isCopyFile = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey
            && String(key).toLowerCase() === 'c';
        if (!isRename && !isDelete && !isCopyFile) return;
        if (anyDialogOpen()) return;

        const targets = soundShortcutTargets();
        if (!targets.length) {
            event.preventDefault();
            showNotification('先在列表里点一条音效', 'info');
            return;
        }
        event.preventDefault();
        event.stopPropagation();

        if (isRename) {
            renameSoundFile(targets[0]);
            return;
        }
        if (isCopyFile) {
            if (targets.length > 1) {
                showNotification('复制文件一次只支持一个，先单选一条', 'info');
                return;
            }
            copySoundFile(targets[0]);
            return;
        }
        // Del = 只移除记录；Shift+Del = 连源文件一起（两个都会弹确认）
        batchDeleteSounds(targets, event.shiftKey);
    }, false);
}

installSoundListShortcuts();

// ==================== 勾选框拖选 ====================
// 按住左键在勾选框上往下拖 = 批量选中（像资源管理器）。按住时是没勾 -> 这一拖全是「选中」；
// 按住时已勾 -> 这一拖全是「取消」。行的 draggable（拖文件出去）会在 mousedown 里被挡掉。
let checkboxDrag = null;          // { anchorIndex, currentIndex, mode, before:Set, moved }
let suppressRowClickUntil = 0;    // 拖完松手会补一个 click，别让它把选区打回单选
let dragFrame = 0;

function rowIndexOfSoundId(id) {
    if (!Array.isArray(lastRenderedSounds)) return -1;
    return lastRenderedSounds.findIndex((s) => s && String(s.id) === String(id));
}

function applyCheckboxDragRange(currentIndex) {
    if (!checkboxDrag || currentIndex < 0) return;
    const { anchorIndex, mode, before } = checkboxDrag;
    const from = Math.min(anchorIndex, currentIndex);
    const to = Math.max(anchorIndex, currentIndex);
    selectedSounds.clear();
    before.forEach((id) => selectedSounds.add(id));
    for (let i = from; i <= to; i += 1) {
        const item = lastRenderedSounds[i];
        if (!item || item.id === undefined || item.id === null) continue;
        if (mode) selectedSounds.add(item.id);
        else selectedSounds.delete(item.id);
    }
    checkboxDrag.currentIndex = currentIndex;
    // 一帧一次就够：鼠标移动事件比屏幕刷新快，逐次重排 200 行会卡
    if (dragFrame) return;
    dragFrame = requestAnimationFrame(() => {
        dragFrame = 0;
        refreshSelectionUI();
    });
}

function installCheckboxDragSelection() {
    const list = document.getElementById('soundList');
    if (!list || list.dataset.dragSelectReady === '1') return;
    list.dataset.dragSelectReady = '1';

    // 勾选框自己管状态，别让浏览器再toggle一次
    list.addEventListener('click', (event) => {
        if (event.target.closest && event.target.closest('.sound-checkbox')) event.preventDefault();
    }, true);

    list.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return;
        // Shift 连选时浏览器会顺手拉一段 DOM 选区（文字后面一层蓝底），先清掉
        try { window.getSelection()?.removeAllRanges(); } catch (_e) { /* 忽略 */ }
        const checkbox = event.target.closest && event.target.closest('.sound-checkbox');
        if (!checkbox) return;
        const row = checkbox.closest('.sound-row');
        const index = rowIndexOfSoundId(row && row.dataset.id);
        if (index < 0) return;
        event.preventDefault();   // 挡掉原生勾选 + 整行拖拽
        const shiftRange = event.shiftKey && lastCheckedIndex >= 0 && lastCheckedIndex !== index;
        checkboxDrag = {
            anchorIndex: shiftRange ? lastCheckedIndex : index,
            currentIndex: index,
            mode: shiftRange ? true : !selectedSounds.has(row.dataset.id),
            before: new Set(selectedSounds),
            moved: shiftRange,
        };
        applyCheckboxDragRange(index);
        lastCheckedIndex = index;
        refreshSelectionUI();   // 立刻同步，别等 rAF（否则随后的 click 会读到过期的 checked）
    });

    list.addEventListener('mousemove', (event) => {
        if (!checkboxDrag) return;
        // 鼠标可能已经滑出勾选框，按「指针下面那一行」算就行
        const hit = document.elementFromPoint(event.clientX, event.clientY);
        const row = hit && hit.closest && hit.closest('.sound-row');
        if (row) {
            const index = rowIndexOfSoundId(row.dataset.id);
            if (index >= 0) {
                if (index !== checkboxDrag.anchorIndex) checkboxDrag.moved = true;
                if (index !== checkboxDrag.currentIndex) applyCheckboxDragRange(index);
            }
        }
        // 拖到列表上下边缘时自动滚
        const rect = list.getBoundingClientRect();
        const edge = 28;
        if (event.clientY > rect.bottom - edge) list.scrollTop += 14;
        else if (event.clientY < rect.top + edge) list.scrollTop -= 14;
    });

    document.addEventListener('mouseup', () => {
        if (!checkboxDrag) return;
        const moved = checkboxDrag.moved;
        lastCheckedIndex = checkboxDrag.currentIndex;
        checkboxDrag = null;
        if (moved) suppressRowClickUntil = Date.now() + 300;
        refreshSelectionUI();
    });

    // 拖选松手后浏览器只补一个 click 给行，会把整批打回单选 —— 捕获阶段吞掉它
    document.addEventListener('click', (event) => {
        if (Date.now() >= suppressRowClickUntil) return;
        const onCheckbox = event.target.closest && event.target.closest('.sound-checkbox');
        if (onCheckbox) return;
        event.stopPropagation();
        event.preventDefault();
    }, true);
}

installCheckboxDragSelection();
