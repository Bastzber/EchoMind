/* input-dialog.js —— 通用输入弹窗
 * 从 index.html 原样搬出的完整顶层函数。
 */
function showInputModal(title, placeholder, callback) {
    const modal = document.getElementById('inputModal');
    const titleEl = document.getElementById('inputModalTitle');
    const inputEl = document.getElementById('inputModalField');

    titleEl.textContent = title;
    inputEl.placeholder = placeholder;
    inputEl.value = '';
    inputModalCallback = callback;

    modal.classList.remove('hidden');
    modal.classList.add('flex');

    // 聚焦输入框
    setTimeout(() => inputEl.focus(), 100);
}

function hideInputModal() {
    const modal = document.getElementById('inputModal');
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    inputModalCallback = null;
}

function confirmInputModal() {
    const inputEl = document.getElementById('inputModalField');
    const value = inputEl.value.trim();
    if (inputModalCallback) {
        inputModalCallback(value);
    }
    hideInputModal();
}

async function switchProject(projectId, projectName, options = {}) {
    const { silent = false, persist = true } = options;
    try {
        if (!silent) {
            showNotification(`正在切换到工程 "${projectName}"...`, 'info');
        }

        const result = await rendererProjects.switch(projectId);

        if (result && result.success) {
            const resolvedProjectName = result.project_name || projectName;

            // 更新当前工程信息
            currentProject = appState.set('currentProject', {
                id: projectId,
                name: resolvedProjectName
            });
            syncActiveProject();
            rendererAudio.clearPlaybackSourceCache();

            // 更新UI显示
            const projectNameEl = document.getElementById('currentProjectName');
    if (projectNameEl) projectNameEl.textContent = resolvedProjectName;

            // 清空当前数据
            soundData = [];
            userFolders = [];
            importedFolderData = [];
            folderMappings = {};
            currentSound = null;
            isPlaying = false;
            playbackProgress = 0;
            selectionStart = null;
            selectionEnd = null;
            cancelActiveWaveformRequest();
            waveformLoadRequestId += 1;
            stopPlaybackAnimation();
            if (audioPlayer) {
                audioPlayer.pause();
                audioPlayer.removeAttribute('src');
                audioPlayer.load();
            }

            // 重新加载该工程的文件和文件夹
            await loadFilesFromDatabase();
            await loadUserFolders();

            // 刷新UI
            renderFolderTree();
            updateCategoryData();
            renderSoundList();
            updatePlaybackUI();
            drawMainWaveform();
            await refreshProjectIndexStatus();

            if (!silent) {
                showNotification(`已切换到工程 "${resolvedProjectName}"`, 'success');
            }

            // 保存到本地存储
            if (persist) {
                localStorage.setItem('soundmind_current_project', JSON.stringify(currentProject));
            }

            return true;
        } else {
            if (!silent) {
                showNotification('切换工程失败: ' + (result.detail || '未知错误'), 'error');
            }
            return false;
        }
    } catch (error) {
        console.error('切换工程失败:', error);
        if (!silent) {
            showNotification('切换工程失败: ' + error.message, 'error');
        }
        return false;
    }
}

async function loadCurrentProject() {
    // 尝试从本地存储加载
    const saved = localStorage.getItem('soundmind_current_project');
    if (saved) {
        try {
            const savedProject = JSON.parse(saved);
            // 'default' 是历史遗留的兜底值，不是真工程。
            // 以前它会被当成本地缓存加载成功 → 所有请求打到空工程，
            // 界面看着正常、数据全是 0。遇到它直接当作「没有缓存」。
            if (!savedProject || !savedProject.id || savedProject.id === 'default') {
                localStorage.removeItem('soundmind_current_project');
                throw new Error('saved project is the legacy default placeholder');
            }
            // 验证工程是否存在
            const project = await rendererProjects.get(savedProject.id);
            const projectName = project.name || savedProject.name || '默认工程';
            const switched = await switchProject(savedProject.id, projectName, { silent: true });
            if (switched) {
                return true;
            }
        } catch (error) {
            console.error('加载保存的工程失败:', error);
        }
        localStorage.removeItem('soundmind_current_project');
    }

    // 兜底：问后端「最近使用的工程」，采纳它，别再臆想一个 'default' 空工程。
    // 采纳而不切（不调 /switch）：冷启动不该顺带触发一次后端工程切换。
    try {
        const recent = await rendererProjects.list(true);
        const first = (recent && recent.projects ? recent.projects : [])[0] || null;
        if (first && first.id) {
            currentProject = appState.set('currentProject', {
                id: String(first.id),
                name: String(first.name || '工程')
            });
            syncActiveProject();
            const nameEl = document.getElementById('currentProjectName');
            if (nameEl) nameEl.textContent = currentProject.name;
            return true;
        }
    } catch (error) {
        console.error('读取最近工程失败:', error);
    }

    // 一个工程都没有（全新装）：保持空 id，请求里不带 project_id，后端会用它的默认工程
    currentProject = appState.set('currentProject', { id: '', name: '' });
    syncActiveProject();
    const nameEl = document.getElementById('currentProjectName');
    if (nameEl) nameEl.textContent = '';
    return false;
}

