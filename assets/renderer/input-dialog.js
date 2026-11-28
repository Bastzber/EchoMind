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

    // 默认使用 default 工程（工程切换 UI 已删，这里只保证状态是 default）
    currentProject = appState.set('currentProject', { id: 'default', name: '默认工程' });
    // 顶栏的「当前工程」标签已随工程功能一起移除，元素可能不存在
    const nameEl = document.getElementById('currentProjectName');
    if (nameEl) nameEl.textContent = currentProject.name;
    return false;
}

