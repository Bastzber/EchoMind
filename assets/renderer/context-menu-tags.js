/* context-menu-tags.js —— 标签弹窗、改标签、复制/粘贴标签（copiedTags 在 context-menu.js 声明）
 * 从 context-menu.js 按功能拆出，全局语义不变（都是 defer 载入的普通脚本）。
 */

// ---- 标签操作 ----
function parseTagsInput(raw) {
    return (raw || '').split(/[,，、;；]/).map(t => t.trim()).filter(Boolean);
}

function showTagModal(sound) {
    document.getElementById('tagPickerOverlay')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'tagPickerOverlay';
    overlay.className = 'fixed inset-0 z-[320] flex items-center justify-center';
    overlay.style.backgroundColor = 'rgba(0,0,0,0.55)';

    const panel = document.createElement('div');
    panel.className = 'rounded-lg shadow-2xl p-5 w-[560px] max-h-[80vh] flex flex-col gap-3';
    panel.style.backgroundColor = 'var(--bg-secondary)';
    panel.style.border = '1px solid var(--border-color)';

    const title = document.createElement('div');
    title.className = 'flex items-center justify-between';
    title.innerHTML = '<div>'
        + '<div class="text-base font-semibold">标签</div>'
        + '<div class="mt-0.5"><span class="help-dot" data-help="选预设词，或直接输入自己的分类；输入的分类会自动进左侧「我的标签」。">?</span></div>'
        + '</div>';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'p-1 rounded hover:bg-white/10';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => overlay.remove());
    title.appendChild(closeBtn);
    panel.appendChild(title);

    const current = new Set((sound.tags || []).map(t => String(t)));
    const chosen = new Set(current);

    // 把「我的标签」里已有的也回填进来：一个入口就要看到全部，
    // 否则保存时会用空的自定义标签覆盖掉原来那批。
    const fileUuidForLoad = sound.fileId || sound.file_uuid || '';
    if (fileUuidForLoad && window.rendererApi) {
        window.rendererApi.get(withProjectId('/api/v1/files/' + encodeURIComponent(fileUuidForLoad) + '/user-tags'))
            .then((data) => {
                const names = Array.isArray(data?.names) ? data.names : [];
                if (!names.length) return;
                names.forEach((n) => chosen.add(String(n)));
                const presetSet = new Set(Object.values(TAG_PRESETS || {}).flat());
                const customOnly = names.filter((n) => !presetSet.has(String(n)));
                if (customOnly.length && input) input.value = customOnly.join(', ');
            })
            .catch(() => {});
    }

    // 预设标签（类型/场景/特性各 7 个）
    Object.entries(TAG_PRESETS).forEach(([group, names]) => {
        const label = document.createElement('div');
        label.className = 'text-[11px] opacity-50 mt-1';
        label.textContent = group;
        panel.appendChild(label);

        const row = document.createElement('div');
        row.className = 'flex flex-wrap gap-1.5';
        names.forEach((name) => {
            const chip = document.createElement('button');
            chip.className = 'px-2 py-1 rounded text-xs border transition-colors';
            chip.textContent = name;
            const paint = () => {
                const on = chosen.has(name);
                chip.style.borderColor = on ? 'var(--accent-color, #6b8afd)' : 'var(--border-color)';
                chip.style.backgroundColor = on ? 'rgba(107,138,253,0.18)' : 'transparent';
                chip.style.opacity = on ? '1' : '0.75';
            };
            chip.addEventListener('click', () => {
                if (chosen.has(name)) chosen.delete(name); else chosen.add(name);
                paint();
            });
            paint();
            row.appendChild(chip);
        });
        panel.appendChild(row);
    });

    const input = document.createElement('input');
    input.className = 'w-full px-2 py-1.5 rounded text-sm outline-none';
    input.style.backgroundColor = 'var(--bg-tertiary)';
    input.style.border = '1px solid var(--border-color)';
    input.placeholder = '还可以自己输入，用逗号分隔多个';
    panel.appendChild(input);

    // 自己输入的标签进左侧哪一组：以前固定 attr，左侧「场景」分组永远没有新标签
    const layerRow = document.createElement('div');
    layerRow.className = 'flex items-center gap-2 mt-1';
    const layerLabel = document.createElement('span');
    layerLabel.className = 'text-[11px] opacity-50 whitespace-nowrap';
    layerLabel.textContent = '新标签归到';
    const layerSelect = document.createElement('select');
    layerSelect.id = 'tagLayerSelect';
    layerSelect.className = 'px-2 py-0.5 rounded text-[11px]';
    layerSelect.style.cssText = 'background:var(--bg-tertiary);border:1px solid var(--border-color);color:var(--text-primary)';
    layerSelect.innerHTML = [
        '<option value="attr">属性（可多选，如 空灵 / 温暖）</option>',
        '<option value="scene">场景（互斥，如 片头 / 追逐）</option>',
    ].join('');
    layerRow.appendChild(layerLabel);
    layerRow.appendChild(layerSelect);
    panel.appendChild(layerRow);

    const footer = document.createElement('div');
    footer.className = 'flex items-center justify-between mt-1';
    const hint = document.createElement('span');
    hint.className = 'text-[11px] opacity-50';
    hint.textContent = '预设词来自系统词表；自己输入的会进左侧「我的标签」';
    const actions = document.createElement('div');
    actions.className = 'flex gap-2';
    const cancel = document.createElement('button');
    cancel.className = 'px-3 py-1.5 rounded text-sm border';
    cancel.style.borderColor = 'var(--border-color)';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => overlay.remove());
    const save = document.createElement('button');
    save.className = 'px-3 py-1.5 rounded text-sm font-medium';
    save.style.backgroundColor = 'var(--accent-color, #6b8afd)';
    save.style.color = '#fff';
    save.textContent = '保存';
    save.addEventListener('click', async () => {
        const extra = parseTagsInput(input.value);
        extra.forEach(t => chosen.add(t));
        const all = Array.from(chosen);
        overlay.remove();

        // 一个入口、两套存储，按「是不是预设词」自动分流：
        //   预设词（环境/紧张/循环…）→ files.tags，音效自带的系统标签
        //   自己输入的 → tags/file_tags，左侧「我的标签」树
        const presetSet = new Set(Object.values(TAG_PRESETS || {}).flat());
        const systemTags = all.filter(t => presetSet.has(t));
        const customTags = all.filter(t => !presetSet.has(t));
        const customLayer = layerSelect.value === 'scene' ? 'scene' : 'attr';

        // 一次请求搞定两批：后端按路径反查 uuid，自己写 tags/file_tags。
        // 之前分成两个请求、第二个依赖 sound.fileId，列表里拿不到 uuid 时
        // 会静默跳过，用户看到「保存成功」但库里什么都没有（11-02 实测）。
        try {
            const result = await window.electronAPI.backendAPI.updateFileTags(
                sound.filePath,
                systemTags,
                { custom: customTags, customLayer },
            );
            const written = Number(result?.custom_written || 0);
            sound.tags = systemTags;

            // 第一优先：立刻给反馈（后端实测 0.4~0.6 秒返回）。
            showNotification(
                `已保存 ${systemTags.length} 个系统标签`
                + (customTags.length ? `，${written} 个进了「我的标签」` : ''),
                'success',
            );

            // 再后台刷新列表和左侧树：loadTagStats 要拉 /api/v1/db/tags
            //（全库标签聚合，实测 2.2 秒），不能让它卡住提示。
            renderSoundList();
            if (typeof rememberEvent === 'function') rememberEvent('usage', sound, '改标签');
            // 左侧树用轻量刷新（只读 tags 表，毫秒级）；全库标签统计放到后面，
            // 它要按文件聚合 6.5 万条，实测 2.2 秒，不该挡着用户看新标签。
            if (typeof refreshTagTree === 'function') {
                await refreshTagTree();
            }
            if (typeof loadTagStats === 'function') {
                setTimeout(() => { loadTagStats().catch(() => {}); }, 1200);
            }
        } catch (err) {
            showNotification('保存标签失败: ' + (err.message || err), 'error');
        }
    });
    actions.appendChild(cancel);
    actions.appendChild(save);
    footer.appendChild(hint);
    footer.appendChild(actions);
    panel.appendChild(footer);

    overlay.appendChild(panel);
    overlay.addEventListener('click', (event) => { if (event.target === overlay) overlay.remove(); });
    document.body.appendChild(overlay);
    lucide.createIcons();
    input.focus();
}

async function setSoundTags(sound, tags, options = {}) {
    if (!window.electronAPI || !window.electronAPI.backendAPI) {
        if (!options.silent) showNotification('后端不可用', 'error');
        throw new Error('后端不可用');
    }
    try {
        await window.electronAPI.backendAPI.updateFileTags(sound.filePath, tags);
        sound.tags = tags;
        // 列表的数据源是分页加载的 soundData，sound 有时不是里面同一个引用，
        // 只改 sound 再重绘会看不到变化。按 id 把 soundData 里那条也覆盖掉。
        try {
            if (Array.isArray(soundData)) {
                const hit = soundData.find((item) => item && item.id === sound.id);
                if (hit && hit !== sound) hit.tags = [...tags];
            }
        } catch (_e) { /* 忽略 */ }
        // 只更新这一行，不整表重绘（补4）
        const updatedInPlace = (typeof updateSoundRowTags === 'function') && updateSoundRowTags(sound);
        if (!updatedInPlace) renderSoundList();
        renderCategoryTree();
        if (typeof rememberEvent === 'function') rememberEvent('usage', sound, '改标签');
        if (!options.silent) showNotification(`已保存 ${tags.length} 个标签`, 'success');
    } catch (err) {
        if (options.silent) throw err;
        showNotification('保存标签失败: ' + (err.message || err), 'error');
    }
}

async function pasteTagsToSounds(ids) {
    if (!copiedTags || copiedTags.length === 0) return;
    const targets = soundData.filter(s => ids.includes(s.id));
    if (targets.length === 0) return;
    try {
        if (targets.length === 1) {
            await window.electronAPI.backendAPI.updateFileTags(targets[0].filePath, copiedTags);
        } else {
            await window.electronAPI.backendAPI.batchSetTags(targets.map(t => t.filePath), copiedTags);
        }
        targets.forEach(t => { t.tags = [...copiedTags]; });
        let allInPlace = true;
        targets.forEach((t) => {
            const ok = (typeof updateSoundRowTags === 'function') && updateSoundRowTags(t);
            if (!ok) allInPlace = false;
        });
        if (!allInPlace) renderSoundList();
        renderCategoryTree();
        showNotification(`已粘贴标签到 ${targets.length} 个文件`, 'success');
    } catch (err) {
        showNotification('粘贴标签失败: ' + (err.message || err), 'error');
    }
}

// ---- 添加到我的标签（只加不删） ----
// 左侧「我的标签」= tags/file_tags 里的用户标签（origin=user），和音效自带的
// 6 维系统标签是两套。这里只往 file_tags 里加，不清原有的。
function myTagIndex() {
    const layered = window.__tagLayers || { scene: [], attr: [] };
    const index = new Map();
    [...(layered.scene || []), ...(layered.attr || [])].forEach((tag) => {
        if (tag && tag.id) index.set(String(tag.id), tag);
    });
    return index;
}

async function fetchSoundMyTags(sound) {
    try {
        const res = await rendererApi.get(withProjectId('/api/v1/files/' + encodeURIComponent(sound.id) + '/user-tags'));
        return { names: (res && res.names) || [], ids: (res && res.ids) || [] };
    } catch (_e) {
        return { names: [], ids: [] };
    }
}

async function addSoundsToMyTags(sounds, picked) {
    const adds = (picked || []).filter(Boolean);
    const list = (sounds || []).filter(Boolean);
    if (!adds.length || !list.length) return { ok: 0, failed: 0 };
    const index = myTagIndex();
    const layerOf = (tagId) => {
        const tag = index.get(String(tagId));
        return tag ? (tag.layer || 'attr') : '';
    };
    const pickedScene = adds.find((tag) => (tag.layer || layerOf(tag.id)) === 'scene') || null;
    let ok = 0;
    let failed = 0;
    for (const sound of list) {
        try {
            const current = await fetchSoundMyTags(sound);
            let ids = current.ids.slice();
            // 场景层互斥：换了场景就把旧的替换掉；属性层只加不减
            if (pickedScene) ids = ids.filter((tagId) => layerOf(tagId) !== 'scene');
            const merged = Array.from(new Set(ids.concat(adds.map((tag) => String(tag.id)))));
            // 用 tag_ids 而不是 names：传名字会把这些标签的来源改成 user，
            // 顺带把文件身上的 AI 标签全搬进左栏「我的标签」
            await rendererApi.post(
                withProjectId('/api/v1/files/' + encodeURIComponent(sound.id) + '/tags'),
                { tag_ids: merged },
                { timeoutMs: 30000 }
            );
            ok += 1;
        } catch (error) {
            failed += 1;
            console.warn('[MyTags] 添加失败:', sound && sound.name, error);
        }
    }
    return { ok, failed };
}

function showAddToMyTagsPicker(sounds) {
    const list = (sounds || []).filter(Boolean);
    if (!list.length) return;
    const layered = window.__tagLayers || { scene: [], attr: [] };
    const sceneTags = layered.scene || [];
    const attrTags = layered.attr || [];

    document.getElementById('addToMyTagPicker')?.remove();
    const box = document.createElement('div');
    box.id = 'addToMyTagPicker';
    box.className = 'fixed z-[320] rounded-lg shadow-xl p-3 w-[340px] max-h-[70vh] overflow-y-auto';
    box.style.background = 'var(--bg-secondary)';
    box.style.border = '1px solid var(--border-color)';
    box.style.left = Math.round(window.innerWidth / 2 - 170) + 'px';
    box.style.top = '120px';

    const head = document.createElement('div');
    head.className = 'mb-1';
    head.innerHTML = '<div class="text-sm font-medium">添加到我的标签</div>'
        + '<div class="text-[11px] opacity-50 mt-0.5">给 ' + list.length + ' 个音效挂上左侧栏的分类。只加不删，原来的标签都留着。</div>';
    box.appendChild(head);

    if (!sceneTags.length && !attrTags.length) {
        const empty = document.createElement('div');
        empty.className = 'text-xs opacity-60 py-3';
        empty.textContent = '左侧「我的标签」还没有标签，先在左边标签栏新建一个。';
        box.appendChild(empty);
        const onlyClose = document.createElement('button');
        onlyClose.className = 'w-full px-3 py-1.5 rounded-md text-xs mt-1';
        onlyClose.style.background = 'var(--bg-tertiary)';
        onlyClose.textContent = '知道了';
        onlyClose.addEventListener('click', () => box.remove());
        box.appendChild(onlyClose);
        document.body.appendChild(box);
        return;
    }

    if (list.length === 1) {
        const current = document.createElement('div');
        current.className = 'text-[11px] opacity-45 mb-1';
        current.textContent = '正在读取当前标签…';
        box.appendChild(current);
        void fetchSoundMyTags(list[0]).then((res) => {
            current.textContent = '当前挂着：' + (res.names.length ? res.names.join('、') : '（没有标签）');
        });
    }

    const section = (title, tags, multiple) => tags.map((tag) => {
        const label = document.createElement('label');
        label.className = 'flex items-center gap-2 px-1 py-1 rounded hover:bg-white/5 cursor-pointer text-xs';
        const input = document.createElement('input');
        input.type = multiple ? 'checkbox' : 'radio';
        input.name = multiple ? 'my-attr' : 'my-scene';
        input.value = String(tag.id);
        const span = document.createElement('span');
        span.textContent = tag.name;
        label.append(input, span);
        box.appendChild(label);
        return { input, tag };
    });

    if (sceneTags.length) {
        const caption = document.createElement('div');
        caption.className = 'text-[11px] uppercase tracking-wider opacity-50 mt-2 mb-1';
        caption.textContent = '场景（单选，会替换原场景）';
        box.appendChild(caption);
    }
    const sceneInputs = section('场景', sceneTags, false);
    if (attrTags.length) {
        const caption = document.createElement('div');
        caption.className = 'text-[11px] uppercase tracking-wider opacity-50 mt-2 mb-1';
        caption.textContent = '属性（可多选）';
        box.appendChild(caption);
    }
    const attrInputs = section('属性', attrTags, true);

    const actions = document.createElement('div');
    actions.className = 'flex justify-end gap-2 mt-3';
    const cancel = document.createElement('button');
    cancel.className = 'px-3 py-1.5 rounded-md text-xs';
    cancel.style.background = 'var(--bg-tertiary)';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => box.remove());

    const ok = document.createElement('button');
    ok.className = 'px-3 py-1.5 rounded-md text-xs text-white';
    ok.style.background = '#8b5cf6';
    ok.textContent = '添加';
    ok.addEventListener('click', async () => {
        const picked = [];
        sceneInputs.concat(attrInputs).forEach((item) => {
            if (item.input.checked) picked.push(item.tag);
        });
        if (!picked.length) {
            showNotification('先勾一个标签', 'info');
            return;
        }
        box.remove();
        const result = await addSoundsToMyTags(list, picked);
        if (typeof refreshTagTree === 'function') await refreshTagTree();
        if (result.ok) {
            showNotification('已把「' + picked.map((tag) => tag.name).join('、') + '」加到 '
                + result.ok + ' 个音效的我的标签' + (result.failed ? '，' + result.failed + ' 个失败' : ''),
                result.failed ? 'warning' : 'success');
        } else {
            showNotification('添加失败，看控制台日志', 'error');
        }
    });

    actions.append(cancel, ok);
    box.appendChild(actions);
    document.body.appendChild(box);
}
