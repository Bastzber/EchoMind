/* context-menu-files.js —— 文件操作：资源管理器、重命名、复制路径、重新分析
 * 从 context-menu.js 按功能拆出，全局语义不变（都是 defer 载入的普通脚本）。
 */

// ---- 文件操作（Billfish 式）----
function openInExplorer(sound) {
    if (!window.electronAPI || !window.electronAPI.fileImport || !window.electronAPI.fileImport.revealInExplorer) {
        showNotification('打开资源管理器功能不可用', 'error');
        return;
    }
    window.electronAPI.fileImport.revealInExplorer(sound.filePath).then((r) => {
        if (r && r.fallback === 'opened-dir') {
            showNotification('文件已改名或移动，已打开所在目录', 'info', 3500);
            return;
        }
        if (r && !r.success) showNotification(r.error || '无法定位文件', 'error');
    }).catch((err) => showNotification('打开失败: ' + (err.message || err), 'error'));
}

function renameSoundFile(sound) {
    const extMatch = (sound.name || '').match(/(\.[^.]+)$/);
    const hint = sound.name || '';
    showInputModal('重命名文件（含扩展名）', hint, (newName) => {
        if (!newName || newName === sound.name) return;
        const oldPath = sound.filePath;
        const newPath = oldPath.replace(/[^\\/]+$/, newName);
        if (!window.electronAPI || !window.electronAPI.fileImport || !window.electronAPI.fileImport.renameFileOnDisk) {
            showNotification('重命名功能不可用', 'error');
            return;
        }
        window.electronAPI.fileImport.renameFileOnDisk(oldPath, newName).then((r) => {
            if (r && r.success) {
                sound.name = newName;
                sound.filePath = newPath;
                // 列表的数据源是分页加载的 soundData，sound 有时不是里面同一个引用，
                // 只改 sound 再重绘会看不到变化。按 id 把 soundData 里那条也覆盖掉。
                try {
                    if (Array.isArray(soundData)) {
                        const hit = soundData.find((item) => item && item.id === sound.id);
                        if (hit && hit !== sound) {
                            hit.name = newName;
                            hit.filePath = newPath;
                        }
                    }
                } catch (_e) { /* 忽略 */ }
                if (typeof syncSoundToList === 'function') {
                    syncSoundToList(sound, { name: newName, filePath: newPath });
                } else {
                    renderSoundList();
                    renderCategoryTree();
                }
                showNotification('文件已重命名', 'success');
            } else {
                showNotification((r && r.error) || '重命名失败', 'error');
            }
        }).catch((err) => showNotification('重命名失败: ' + (err.message || err), 'error'));
    });
    const inputEl = document.getElementById('inputModalField');
    if (inputEl) inputEl.value = sound.name;
}

function copySoundFile(sound) {
    if (!window.electronAPI || !window.electronAPI.fileImport || !window.electronAPI.fileImport.copyFileToClipboard) {
        showNotification('复制文件功能不可用', 'error');
        return;
    }
    window.electronAPI.fileImport.copyFileToClipboard(sound.filePath).then((r) => {
        if (r && r.success) {
            if (r.method === 'fallback') {
                showNotification('已复制文件（兼容模式）', 'info');
            } else {
                showNotification('文件已复制到剪贴板，可到资源管理器粘贴', 'success');
            }
        } else {
            showNotification((r && r.error) || '复制失败', 'error');
        }
    }).catch((err) => showNotification('复制失败: ' + (err.message || err), 'error'));
}

// B22：重新分析拆成四个粒度，只动该动的部分
async function reanalyzeSound(sound, scope) {
    const mode = scope || 'all';
    const label = {
        description: '重新生成描述',
        audio: '重算音频向量',
        tags: '重新生成标签',
        all: '全部重新分析',
    }[mode] || '重新分析';
    try {
        const res = await rendererApi.post(
            '/api/v1/db/file/' + encodeURIComponent(sound.filePath)
            + '/reanalyze?scope=' + encodeURIComponent(mode),
            {},
            { timeoutMs: 180000 }
        );
        showNotification(`已提交${label}：「${sound.name}」`, 'info');
        return res;
    } catch (error) {
        showNotification(label + '失败: ' + (error?.message || error), 'error');
    }
}
