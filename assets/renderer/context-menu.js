/* context-menu.js —— 右键菜单本体：条目、定位、文件夹归属、批量删除
 * 从 context-menu.js 按功能拆出，全局语义不变（都是 defer 载入的普通脚本）。
 */

// ==================== 右键菜单：文件操作 + 标签 ====================
let copiedTags = null; // 剪贴板中的标签集合（JSON 数组）

function closeSoundContextMenu() {
    const menu = document.getElementById('soundContextMenu');
    if (menu && menu.parentNode) menu.parentNode.removeChild(menu);
}

// 分组小标题：跟原型的 V1 版一致（10.5px、字距拉开、低对比）
function makeMenuGroupTitle(text) {
    const title = document.createElement('div');
    title.textContent = text;
    title.style.cssText = 'font-size:10.5px;letter-spacing:.1em;color:#6b7280;padding:9px 10px 4px';
    return title;
}

// hint：右侧灰色小字（只写「说明」，不写快捷键——这些动作还没绑键）
function makeMenuItem(label, icon, action, { danger = false, disabled = false, hint = '' } = {}) {
    const item = document.createElement('button');
    item.className = 'w-full text-left flex items-center gap-2.5 rounded-md transition-colors'
        + (disabled ? ' opacity-35 cursor-default' : ' hover:bg-white/5');
    item.style.cssText = 'height:30px;padding:0 10px' + (danger ? ';color:#f87171' : '');
    item.innerHTML = '<i data-lucide="' + icon + '" class="w-3.5 h-3.5 shrink-0"'
        + ' style="color:' + (danger ? '#b45454' : '#8b93a7') + '"></i>'
        + '<span class="flex-1 truncate text-[13px]">' + label + '</span>'
        + (hint ? '<span class="text-[10.5px] opacity-40 shrink-0 ml-2">' + hint + '</span>' : '');
    if (!disabled) item.addEventListener('click', (e) => { e.stopPropagation(); closeSoundContextMenu(); action(); });
    return item;
}


async function batchDeleteSounds(targets, deleteSource) {
    const list = (targets || []).filter(Boolean);
    if (!list.length) {
        // 以前这里直接 return：勾了行、点了菜单、什么都没发生（审计 G04）
        console.warn('[Delete] 目标为空，已中止');
        if (typeof showNotification === 'function') {
            showNotification('没有可删除的条目，请重新选一下（列表可能刚刷新过）', 'warning', 6000);
        }
        return;
    }
    const names = list.map(item => item.name).filter(Boolean);
    // 审计 F13：点「删除源文件并移除」什么都不发生、也没有提示。
    // 全程留痕，哪一步断了一眼能看出来（控制台 + 主进程日志都有）。
    console.info('[Delete] 开始：' + list.length + ' 条，deleteSource=' + !!deleteSource,
        list.slice(0, 3).map(i => (i.path || i.filePath || '').split(/[\\/]/).pop()));
    let pick;
    try {
        pick = await appConfirm({
        title: deleteSource
            ? '删除 ' + list.length + ' 个音效的源文件（' + list.length + ' 条）'
            : '从软件中移除 ' + list.length + ' 条记录？',
        body: deleteSource
            ? '这些文件会送进回收站，库里的记录一并移除。列表里没选的不会动。'
            : '磁盘上的文件会保留，只是从库里移除记录。下次导入还能找回来。',
        list: deleteSource ? names : null,
        note: deleteSource ? '回收站清空之后不可恢复。' : '',
        help: deleteSource
            ? '「仅移除记录」：只把这条从库里去掉，硬盘上的音频文件原样保留，以后还能重新导入。&#10;&#10;「删除 N 个文件」：把源文件送进回收站，库里的记录一起删掉；回收站清空之后就真没了。&#10;&#10;拿不准就选「仅移除记录」。'
            : '只删库里的记录，硬盘上的音频文件原样保留，以后还能重新导入。',
        danger: !!deleteSource,
        buttons: deleteSource
            ? [
                { id: 'records', label: '仅移除记录', kind: 'ghost-danger' },
                { id: 'source', label: '删除 ' + list.length + ' 个文件', kind: 'danger' },
            ]
            : [{ id: 'records', label: '移除记录', kind: 'primary', default: true }],
        });
    } catch (error) {
        // 确认框本身崩了（卡片渲染异常等）：降级成系统确认，别让整个动作静默消失
        console.error('[Delete] 确认框异常，降级为系统确认:', error);
        const ok = window.confirm((deleteSource ? '删除源文件并移除 ' : '从软件中移除 ') + list.length + ' 条记录？');
        if (!ok) return;
        pick = deleteSource ? 'source' : 'records';
    }
    console.info('[Delete] 用户选择:', pick);
    if (pick === 'cancel') return;
    const deleteSources = pick === 'source' || (pick !== 'records' && deleteSource);

    const paths = list.map(item => item.filePath || item.path).filter(Boolean);
    showNotification('正在处理 ' + paths.length + ' 个…', 'info');
    try {
        if (deleteSources) {
            const trashApi = window.electronAPI?.fileImport?.trashFiles;
            if (typeof trashApi !== 'function') {
                console.error('[Delete] trashFiles 接口不可用（preload 没挂上？）');
                showNotification('回收站接口不可用，已中止（记录没动）', 'error', 8000);
                return;
            }
            const trashed = await trashApi(paths);
            // IPC 返回 undefined 也当失败：以前 undefined 会当成「没有失败项」继续删记录，
            // 结果是文件还在、记录没了，还提示成功。
            if (!trashed || typeof trashed !== 'object') {
                console.error('[Delete] trashFiles 返回异常:', trashed);
                showNotification('回收站接口没有返回结果，已中止（记录没动）', 'error', 8000);
                return;
            }
            console.info('[Delete] 回收站结果: ok=' + (trashed.ok || []).length + ' failed=' + (trashed.failed || []).length);
            const failed = trashed.failed || [];
            if (failed.length) {
                // 源文件没进回收站就不能删记录：以前照样调后端删库，
                // 表现是「文件还在、记录没了」，还显示成功。
                console.warn('[Delete] 部分文件未能送回收站:', failed.slice(0, 5));
                const reasons = failed.slice(0, 3).map((item) => {
                    const name = (item.path || item.file || '').split(/[\\/]/).pop() || item.path;
                    return name + '（' + (item.reason || item.error || '文件不存在或没有权限') + '）';
                }).join('；');
                showNotification(
                    '有 ' + failed.length + ' 个源文件没能删除，记录已保留：' + reasons
                    + (failed.length > 3 ? ' 等' : ''),
                    'error'
                );
                await loadFilesFromDatabase({ reset: true });
                return;
            }
        }
        const result = await rendererApi.post('/api/v1/db/files/delete', { paths, delete_source: deleteSources },
            { timeoutMs: 600000 });
        selectedSounds.clear();
        lastCheckedIndex = -1;
        await loadFilesFromDatabase({ reset: true });
        showNotification(
            '已' + (deleteSources ? '删除源文件并' : '') + '移除 ' + (result?.removed ?? paths.length) + ' 条记录'
            + (result?.failed ? '，失败 ' + result.failed : ''),
            result?.failed ? 'warning' : 'success'
        );
    } catch (error) {
        showNotification('删除失败: ' + (error?.message || error), 'error');
    }
}

function showSoundContextMenu(event, sound) {
    closeSoundContextMenu();
    const menu = document.createElement('div');
    menu.id = 'soundContextMenu';
    menu.className = 'fixed z-[200] rounded-xl shadow-xl';
    menu.style.width = '290px';
    menu.style.padding = '6px';
    // 16 项 + 5 个分组标题接近 640px 高：窗口矮的时候要能滚，别顶到屏幕外
    menu.style.maxHeight = 'calc(100vh - 24px)';
    menu.style.overflowY = 'auto';
    menu.style.backgroundColor = 'var(--bg-secondary)';
    menu.style.border = '1px solid var(--border-color)';
    // 先隐藏挂载、量出真实尺寸再定位：菜单项数量会变，写死 340px 会在
    // 靠下的行上溢出屏幕（看起来像被截断）。
    menu.style.left = '0px';
    menu.style.top = '0px';
    menu.style.visibility = 'hidden';

    const multi = selectedSounds.size > 0 && selectedSounds.has(sound.id);
    // 勾选的条目要在「当前渲染的列表」里找，而不是只在分页的 soundData 里找。
    // 审计 G04：搜索结果 / 标签筛选 / 声音克隆分类里的行被勾选时，它不在 soundData 里，
    // 过滤结果空集 → batchDeleteSounds 第一行就 return，右键「删除源文件并移除」毫无反应。
    const targetsForAction = () => {
        if (!(selectedSounds.size > 0 && selectedSounds.has(sound.id))) return [sound];
        const pools = [lastRenderedSounds, soundData].filter((arr) => Array.isArray(arr) && arr.length);
        for (const pool of pools) {
            const picked = pool.filter((item) => selectedSounds.has(item.id));
            if (picked.length) return picked;
        }
        // 全都没有（列表刚刷新/被过滤掉）：回落到右键的那一条，别静默什么都不做
        return [sound];
    };

    // ---- 查找 ----
    menu.appendChild(makeMenuGroupTitle('查找'));
    menu.appendChild(makeMenuItem('找相似', 'search', () => findSimilarForSound(sound)));

    // ---- 标签 ----
    // 一个入口。底层仍是两套存储（预设词走 files.tags，自定义走 tags/file_tags），
    // 但用户不用知道——弹窗里选/输入的都是「标签」，保存时按是不是预设词自动分流。
    menu.appendChild(makeMenuGroupTitle('标签'));
    menu.appendChild(makeMenuItem('编辑标签…', 'tag', () => showTagModal(sound)));
    // 另一条路：只往左侧「我的标签」（tags/file_tags）里加已有分类，不动系统标签
    menu.appendChild(makeMenuItem('添加到我的标签…', 'bookmark-plus', () => showAddToMyTagsPicker(targetsForAction())));
    menu.appendChild(makeMenuItem('复制标签', 'copy', () => {
        copiedTags = [...(sound.tags || [])];
        showNotification('已复制 ' + copiedTags.length + ' 个标签', 'success');
    }));
    menu.appendChild(makeMenuItem('粘贴标签' + (copiedTags && copiedTags.length ? ' (' + copiedTags.length + '个)' : ''), 'clipboard',
        () => pasteTagsToSounds(multi ? [...selectedSounds] : [sound.id]),
        { disabled: !(copiedTags && copiedTags.length) }));
    menu.appendChild(makeMenuItem('标签管理', 'tags', () => showTagManagerModal()));
    // 批量给多条挂同一个标签（左侧栏那套的复用入口，单条不需要它）
    if (selectedSounds.size > 1) {
        menu.appendChild(makeMenuItem('批量设置标签…', 'tags', () => showTagPicker([...selectedSounds])));
    }

    // ---- 文件 ----
    menu.appendChild(makeMenuGroupTitle('文件'));
    menu.appendChild(makeMenuItem('转码为 WAV / MP3…', 'repeat', () => showTranscodeModal(targetsForAction())));
    // 磁盘上真移动：听完待归类的音效，直接归到对应分类文件夹
    menu.appendChild(makeMenuItem('移动到文件夹…', 'folder-input', () => {
        if (typeof showMoveToFolderDialog === 'function') {
            showMoveToFolderDialog(targetsForAction());
        } else {
            showNotification('移动功能没加载，请重启软件', 'error');
        }
    }));
    // 添加到自定义文件夹（常用 / 收藏 等）
    if (Array.isArray(userFolders) && userFolders.length > 0) {
        menu.appendChild(makeMenuItem('添加到文件夹…', 'folder-plus', () => {
            showAddToUserFolderMenu((selectedSounds.size > 0 && selectedSounds.has(sound.id)) ? [...selectedSounds] : [sound]);
        }));
    }
    // 正在「我的文件夹」视图里：给一条直接移出的入口（单选 / 多选都行）
    if (activeUserFolder && activeUserFolder.sounds === allSearchResults) {
        const removeTargets = (multi && selectedSounds.has(sound.id))
            ? resolveSoundsForIds([...selectedSounds])
            : [sound];
        if (removeTargets.length) {
            menu.appendChild(makeMenuItem(
                '从「' + activeUserFolder.name + '」移出' + (removeTargets.length > 1 ? ' (' + removeTargets.length + ')' : ''),
                'folder-minus',
                async () => {
                    const pickOut = await appConfirm({
                        title: '从「' + activeUserFolder.name + '」移出 ' + removeTargets.length + ' 个音效？',
                        icon: 'folder-minus',
                        body: '只是把它们从这个文件夹移出，音效还在库里。',
                        impact: [
                            { label: '会影响', value: '这些音效不再属于这个文件夹' },
                            { label: '磁盘文件', value: '不动' },
                            { label: '能恢复吗', value: '可以再放回来' },
                        ],
                        buttons: [{ id: 'out', label: '移出', kind: 'primary', default: true }],
                    });
                    if (pickOut === 'cancel') return;
                    removeSoundsFromUserFolder(activeUserFolder, removeTargets);
                }
            ));
        }
    }
    menu.appendChild(makeMenuItem('在资源管理器中打开', 'folder-open', () => openInExplorer(sound)));
    // 多选时给「批量重命名」，单选还是原来的单文件重命名
    if (multi && selectedSounds.size > 1) {
        const batchSounds = resolveSoundsForIds([...selectedSounds]);
        if (batchSounds.length > 1) {
            menu.appendChild(makeMenuItem('批量重命名… (' + batchSounds.length + ')', 'files',
                () => showBatchRenameModal(batchSounds)));
        }
    }
    menu.appendChild(makeMenuItem('重命名', 'edit-3', () => renameSoundFile(sound), { hint: 'F2' }));
    // 图标用 clipboard-copy：lucide 没有 file-copy，之前那一项是空的（用户点名要补）
    menu.appendChild(makeMenuItem('复制文件', 'clipboard-copy', () => copySoundFile(sound), { hint: 'Ctrl+C' }));

    // ---- 重新分析 ----
    // 原来那三个长括号标签会在 208px 里被截成「（只重算文本向…」，现在说明挪到右侧小字
    menu.appendChild(makeMenuGroupTitle('重新分析'));
    menu.appendChild(makeMenuItem('重新分析 · 描述', 'file-text', () => reanalyzeSound(sound, 'description'), { hint: '只重算文本向量' }));
    menu.appendChild(makeMenuItem('重新分析 · 音频', 'audio-waveform', () => reanalyzeSound(sound, 'audio'), { hint: '不动描述和标签' }));
    menu.appendChild(makeMenuItem('重新分析 · 全部', 'refresh-cw', () => reanalyzeSound(sound, 'all'), { hint: '描述 + 音频 + 文本' }));

    // ---- 移除 ----
    menu.appendChild(makeMenuGroupTitle('移除'));
    menu.appendChild(makeMenuItem('仅从软件中移除', 'trash-2',
        () => batchDeleteSounds(targetsForAction(), false), { danger: true, hint: 'Del · 只删记录' }));
    menu.appendChild(makeMenuItem('删除源文件并移除', 'trash-2',
        () => batchDeleteSounds(targetsForAction(), true), { danger: true, hint: 'Shift+Del · 回收站' }));

    // 点空白处 / 滚轮 / 窗口失焦 / Esc 都要能关掉。
    // 用 pointerdown 的**捕获阶段**：列表行、波形、播放器很多地方在 click 里
    // stopPropagation()，冒泡阶段挂在 document 上的 click 监听根本收不到，
    // 菜单就永远关不掉（用户 11-01 13:0x 反馈的就是这个）。
    const openedAt = Date.now();
    const teardown = () => {
        closeSoundContextMenu();
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('wheel', onWheel, true);
        window.removeEventListener('blur', teardown);
        window.removeEventListener('resize', teardown);
    };
    const onPointerDown = (e) => {
        if (Date.now() - openedAt < 80) return;      // 别把「打开它的那一下」当关闭
        if (menu.contains(e.target)) return;         // 点菜单内部：交给菜单项自己处理
        teardown();
    };
    const onKeyDown = (e) => { if (e.key === 'Escape') teardown(); };
    const onWheel = (e) => {
        if (menu.contains(e.target)) return;
        teardown();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('wheel', onWheel, { capture: true, passive: true });
    window.addEventListener('blur', teardown);
    window.addEventListener('resize', teardown);
    document.body.appendChild(menu);
    placeMenuWithinViewport(menu, event);
    menu.style.visibility = 'visible';
    lucide.createIcons();
}

// 让弹出菜单完整落在窗口内：下方放不下就往上翻，右侧放不下就向左翻
function placeMenuWithinViewport(menu, event) {
    const gap = 8;
    const rect = menu.getBoundingClientRect();
    const w = rect.width || 208;
    const h = rect.height || 300;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = event.clientX;
    if (left + w + gap > vw) left = Math.max(gap, vw - w - gap);

    let top = event.clientY;
    if (top + h + gap > vh) {
        // 优先往上翻（在鼠标上方展开），上方也不够就贴底
        top = event.clientY - h;
        if (top < gap) top = Math.max(gap, vh - h - gap);
    }
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
}

// 把选中的音效加入某个用户文件夹（常用/收藏等）
function showAddToUserFolderMenu(sounds) {
    closeSoundContextMenu();
    document.getElementById('addToFolderMenu')?.remove();
    const menu = document.createElement('div');
    menu.id = 'addToFolderMenu';
    menu.className = 'fixed z-[210] rounded-lg shadow-xl py-1 w-52 max-h-80 overflow-y-auto';
    menu.style.backgroundColor = 'var(--bg-secondary)';
    menu.style.border = '1px solid var(--border-color)';
    menu.style.left = Math.round(window.innerWidth / 2 - 110) + 'px';
    menu.style.top = '160px';

    const head = document.createElement('div');
    head.className = 'px-3 py-2 text-xs opacity-60 border-b';
    head.style.borderColor = 'var(--border-color)';
    head.textContent = `添加 ${sounds.length} 个音效到…`;
    menu.appendChild(head);

    userFolders.forEach((folder) => {
        const item = document.createElement('button');
        item.className = 'w-full px-3 py-2 text-sm text-left hover:bg-white/5 flex items-center gap-2';
        item.innerHTML = `<span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${folder.color || '#3b82f6'}"></span>
            <span class="truncate">${escapeHtml(folder.name)}</span>`;
        item.addEventListener('click', async () => {
            menu.remove();
            try {
                const paths = sounds.map(s => s.filePath || s.path).filter(Boolean);
                const result = await rendererApi.post(
                    `/api/v1/projects/${encodeURIComponent(currentProject?.id || 'default')}`
                    + `/folders/${encodeURIComponent(folder.id)}/files`,
                    { paths }
                );
                showNotification(
                    `已添加 ${result?.added ?? 0} 个到「${folder.name}」`,
                    (result?.added ?? 0) > 0 ? 'success' : 'info'
                );
                await loadUserFolders();
                renderFolderTree();
            } catch (error) {
                showNotification('添加失败: ' + error.message, 'error');
            }
        });
        menu.appendChild(item);
    });

    const cancel = document.createElement('button');
    cancel.className = 'w-full px-3 py-2 text-sm text-left hover:bg-white/5 opacity-70 border-t mt-1';
    cancel.style.borderColor = 'var(--border-color)';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => menu.remove());
    menu.appendChild(cancel);

    document.body.appendChild(menu);
    // 同上：捕获阶段，避免被内层的 stopPropagation 挡住
    const openedAt = Date.now();
    const close = (e) => {
        if (Date.now() - openedAt < 80) return;
        if (e && menu.contains(e.target)) return;
        menu.remove();
        document.removeEventListener('pointerdown', close, true);
        document.removeEventListener('keydown', onKey, true);
    };
    const onKey = (e) => { if (e.key === 'Escape') { menu.remove(); document.removeEventListener('pointerdown', close, true); document.removeEventListener('keydown', onKey, true); } };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('keydown', onKey, true);
}
