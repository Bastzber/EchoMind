/**
 * SoundBot - AI 音效管理器
 * Copyright (C) 2026 Nagisa_Huckrick (胡杨)
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

// Electron 20+ sandboxes renderer processes by default. Sandboxed preload
// scripts only have a small, polyfilled `require` surface, so this file must
// stay self-contained and only import Electron's renderer APIs. In
// particular, requiring local JSON/CommonJS files here prevents the entire
// contextBridge from being installed in packaged builds.
const { contextBridge, ipcRenderer } = require('electron');

const BACKEND_ERROR_SENTINEL = '__soundbotBackendError';

function createRendererError(payload = {}) {
  const error = new Error(payload.message || payload.error || '请求失败');
  error.code = payload.code || 'REQUEST_FAILED';
  error.retryable = Boolean(payload.retryable);
  error.details = payload.details && typeof payload.details === 'object'
    ? payload.details
    : (payload.detail && typeof payload.detail === 'object' ? payload.detail : {});
  error.detail = error.details;
  error.status = Number.isInteger(payload.status) ? payload.status : null;
  error.action = payload.action || null;
  error.url = payload.url || null;
  return error;
}

async function invokeBackend(action, data) {
  const result = await ipcRenderer.invoke('backend-api', action, data);
  if (result?.[BACKEND_ERROR_SENTINEL]) {
    throw createRendererError(result.error);
  }
  return result;
}

async function invokeSecret(action, payload) {
  const result = await ipcRenderer.invoke('secure-secret', action, payload);
  if (result?.success === false) {
    throw createRendererError(result);
  }
  return result;
}

async function invokeAIConfig(action, payload) {
  const result = await ipcRenderer.invoke('ai-config', action, payload);
  if (result?.success === false) {
    throw createRendererError(result);
  }
  return result;
}

// 安全地暴露 API 给前端
contextBridge.exposeInMainWorld('electronAPI', {
  // 窗口控制
  windowControl: {
    minimize: () => ipcRenderer.invoke('window-control', 'minimize'),
    maximize: () => ipcRenderer.invoke('window-control', 'maximize'),
    close: () => ipcRenderer.invoke('window-control', 'close'),
    isMaximized: () => ipcRenderer.invoke('window-control', 'isMaximized')
  },

  // 文件导入（专门为导入按钮设计）
  fileImport: {
    // The main process owns the canonical capability manifest. Returning it
    // over IPC avoids duplicating the table or loading local modules here.
    getCapabilities: () => ipcRenderer.invoke('audio-capabilities'),
    // 打开音频文件选择对话框
    selectAudioFiles: (options = {}) => ipcRenderer.invoke('file-import', 'select-audio', options),
    // 打开文件夹选择对话框
    selectFolder: (options = {}) => ipcRenderer.invoke('file-import', 'select-folder', options),
    // 处理拖放的文件
    handleDropFiles: (files) => ipcRenderer.invoke('file-import', 'handle-drop', files),
    // 获取文件信息
    getFileInfo: (filePath) => ipcRenderer.invoke('file-import', 'get-info', filePath),
    // 验证文件类型
    validateFileType: (filePath) => ipcRenderer.invoke('file-import', 'validate-type', filePath),
    // 在资源管理器中定位文件
    revealInExplorer: (filePath) => ipcRenderer.invoke('file-import', 'reveal-in-explorer', filePath),
      trashFiles: (paths) => ipcRenderer.invoke('file-import', 'trash-files', { paths }),
    openFolder: (dir) => ipcRenderer.invoke('file-import', 'open-folder', { dir }),
      loadMascot: () => ipcRenderer.invoke('file-import', 'mascot-load'),
      pickMascot: () => ipcRenderer.invoke('file-import', 'mascot-pick'),
    // 复制文件到系统剪贴板
    copyFileToClipboard: (filePath) => ipcRenderer.invoke('file-import', 'copy-file-clipboard', filePath),
    // 磁盘重命名文件（含数据库同步）
    renameFileOnDisk: (oldPath, newName) => ipcRenderer.invoke('file-import', 'rename-on-disk', { oldPath, newName })
  },

  // 匿名使用统计（设置里可关）
  telemetry: {
    get: () => ipcRenderer.invoke('telemetry-get'),
    set: (enabled) => ipcRenderer.invoke('telemetry-set', enabled)
  },

  // 检查更新（更新信息走 Gitee，下载走百度网盘）
  updates: {
    check: () => ipcRenderer.invoke('check-update'),
    version: () => ipcRenderer.invoke('app-version'),
    openExternal: (url) => ipcRenderer.invoke('open-external', url),
    // 增量更新
    pickLocal: () => ipcRenderer.invoke('updater-pick'),
    inspect: (zipPath) => ipcRenderer.invoke('updater-inspect', zipPath),
    apply: (zipPath) => ipcRenderer.invoke('updater-apply', zipPath),
    restart: () => ipcRenderer.invoke('updater-restart'),
    download: (url, options) => ipcRenderer.invoke('updater-download', url, options || {}),
    onProgress: (callback) => {
      const handler = (event, payload) => callback(payload);
      ipcRenderer.on('updater-progress', handler);
      return () => ipcRenderer.removeListener('updater-progress', handler);
    }
  },

  // 库目录监视（审计 L03）：源文件被外部删/改名/移动后通知界面刷新
  library: {
    onFilesChanged: (callback) => {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on('library-files-changed', handler);
      return () => ipcRenderer.removeListener('library-files-changed', handler);
    }
  },

  // 渲染进程崩溃自动重载后的恢复通知（审计 R01）
  recovery: {
    onRendererRecovered: (callback) => {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on('renderer-recovered', handler);
      return () => ipcRenderer.removeListener('renderer-recovered', handler);
    }
  },

  // 崩溃记录（本地聚类；只有用户点按钮才把报告复制出去，绝不自动上传）
  crashes: {
    summary: () => ipcRenderer.invoke('crash-report:summary'),
    list: () => ipcRenderer.invoke('crash-report:list'),
    text: () => ipcRenderer.invoke('crash-report:text'),
    clear: () => ipcRenderer.invoke('crash-report:clear'),
    submit: () => ipcRenderer.invoke('crash-report:submit'),
  },

  // 诊断包（把日志 + 库状态 + 环境打成 zip，用户手动发给我们）
  diagnostics: {
    export: () => ipcRenderer.invoke('diagnostics-bundle'),
    reveal: (filePath) => ipcRenderer.invoke('file-import', 'reveal-in-explorer', filePath),
  },

  // 菜单事件监听
  onMenuEvent: (callback) => {
    ipcRenderer.on('menu-new-project', (event, ...args) => callback(event, 'menu-new-project', ...args));
    ipcRenderer.on('menu-import-file', (event, ...args) => callback(event, 'menu-import-file', ...args));
    ipcRenderer.on('menu-import-folder', (event, ...args) => callback(event, 'menu-import-folder', ...args));
  },

  // 独立浮动面板（跨屏窗口）
  floatPanel: {
    open: (payload) => ipcRenderer.invoke('float-panel-open', payload),
    close: (id) => ipcRenderer.invoke('float-panel-close', id),
    dock: (id) => ipcRenderer.invoke('float-panel-dock', id),
    onDocked: (callback) => {
      ipcRenderer.on('float-panel-docked', (_event, id) => callback(id));
    },
    // 当前窗口是否为独立浮动面板；返回面板 id 或 null
    floatId: () => new URLSearchParams(window.location.search).get('float'),
    // 主窗口：把当前选中音效推给所有浮窗
    broadcastSound: (sound) => ipcRenderer.invoke('float-panel-broadcast-sound', sound),
    // 浮窗：接收主窗口推送的音效
    onSoundChanged: (callback) => {
      ipcRenderer.on('float-sound-changed', (_event, sound) => callback(sound));
    },
    // 主窗口：收到"浮窗已打开，请推送当前音效"请求
    onRequestCurrent: (callback) => {
      ipcRenderer.on('float-request-current-sound', (_event, id) => callback(id));
    }
  },

  // 后端就绪事件监听
  // 窗口正在拖动/缩放（渲染层据此暂停 backdrop-filter，拖动才跟手）
  onWindowMoving: (callback) => {
    const handler = (_event, moving) => {
      try { callback(Boolean(moving)); } catch (_e) { /* 渲染层异常不连累主进程 */ }
    };
    ipcRenderer.on('window-moving', handler);
    return () => ipcRenderer.removeListener('window-moving', handler);
  },
  onBackendReady: (callback) => {
    ipcRenderer.on('backend-ready', callback);
  },

  // 音频生成配置（直接读写本地文件，不依赖后端是否繁忙）
  sfxConfig: {
    get: () => ipcRenderer.invoke('sfx-config-get'),
    save: (payload) => ipcRenderer.invoke('sfx-config-save', payload)
  },

  // 描述包导出/导入
  descriptions: {
    exportPack: (payload) => ipcRenderer.invoke('descriptions-export', payload),
    importPack: () => ipcRenderer.invoke('descriptions-import')
  },

  // 拖拽导入：区分文件夹/文件
  classifyPaths: (paths) => ipcRenderer.invoke('classify-paths', paths),

  // 窗口行为设置（关闭按钮：托盘 / 任务栏 / 退出）
  windowPrefs: {
    get: () => ipcRenderer.invoke('window-prefs-get'),
    set: (prefs) => ipcRenderer.invoke('window-prefs-set', prefs)
  },

  // 写文本文件（导出 CSV 等）
  files: {
    writeText: (filePath, content) => ipcRenderer.invoke('file-write-text', { filePath, content })
  },

  // 对话框
  dialogs: {
    showMessageBox: (options) => ipcRenderer.invoke('dialog-message', options),
    showOpenDialog: (options) => ipcRenderer.invoke('dialog-open', options),
    showSaveDialog: (options) => ipcRenderer.invoke('dialog-save', options)
  },

  // 原生拖拽导出（用于拖拽文件到 DAW）
  // iconDataUrl：这条音频的波形缩略图（png dataURL），拖起来的拖影就是它
  startDrag: (filePath, iconDataUrl) => ipcRenderer.invoke('start-drag', { filePath, iconDataUrl }),

  // 后端 API（与 FastAPI 服务通信；失败时 Promise 会 reject，并保留结构化错误字段）
  backendAPI: {
        // 健康检查
        healthCheck: () => invokeBackend('health'),

        // 仅扫描文件不建索引（用于没有模型的情况）
        scanOnly: (folderPath, recursive = true) =>
          invokeBackend('scan-only', { folderPath, recursive }),

        // 异步导入文件夹（带进度推送）
        importFolderAsync: (folderPath, recursive = true, clientId = 'default', projectId, skipExisting = false) =>
          invokeBackend('import-async', { folderPath, recursive, clientId, projectId, skipExisting }),

        // 将文件路径交给后端导入任务；不再通过 IPC 搬运整文件字节数组
        importFiles: (filePaths, clientId = 'default', projectId) =>
          invokeBackend('import-files', { filePaths, clientId, projectId }),

        // 语义搜索音频（支持分页）
        searchAudio: (query, topK = 400, threshold = 0.15, page = 1, pageSize = 50, projectId) =>
          invokeBackend('search', { query, topK, threshold, page, page_size: pageSize, projectId }),

        // 获取索引状态
        getIndexStatus: () => invokeBackend('index-status'),

        // 获取已索引的文件列表
        getIndexedFiles: () => invokeBackend('indexed-files'),

        // 从 SQLite 获取所有文件（启动时加载）
        getAllDbFiles: () => invokeBackend('db-files'),

        // 获取单个文件详情
        getDbFile: (path) => invokeBackend('db-file', path),

        // 更新文件标签
        updateFileTags: (path, tags, options = {}) => invokeBackend('db-file-tags', {
            path, tags,
            custom: options.custom || [],
            // 新标签归到 scene（场景）/ attr（属性），以前固定 attr，场景组永远是空的
            customLayer: options.customLayer || 'attr',
        }),

        // 获取全部标签及计数（标签管理面板）
        getTags: () => invokeBackend('db-tags'),

        // 批量设置标签（多选文件）
        batchSetTags: (paths, tags) => invokeBackend('db-tags-batch', { paths, tags }),

        // 全局重命名标签
        renameTag: (old, newTag) => invokeBackend('db-tag-rename', { old, new: newTag }),

        // 全局删除标签
        deleteTag: (tag) => invokeBackend('db-tag-delete', tag),

        // 重新分析单个素材（波形/音频向量/文本向量）
        reanalyzeFile: (path) => invokeBackend('db-file-reanalyze', path),

        // 从数据库删除文件
        deleteDbFile: (path) => invokeBackend('db-file-delete', path),

        // 获取数据库统计
        getDbStats: () => invokeBackend('db-stats'),

        // 获取音频文件 URL
        getAudioUrl: (filePath) => invokeBackend('audio-url', filePath),

        // 启动后端服务
        startServer: () => invokeBackend('start-server'),

        // 停止后端服务
        stopServer: () => invokeBackend('stop-server'),

        // 获取音频波形数据
        getWaveform: (filePath, requestId = null) =>
          invokeBackend('waveform', { filePath, requestId }),

        // 数据库文件优先使用稳定 file_id，避免路径编码和工程歧义。
        // projectId 不给就留空：主进程会省略该参数，后端按自己的当前工程处理。
        // 这里千万别再兜 'default' —— 那会去查一个空工程，波形一律 404。
        getWaveformById: (fileId, projectId, requestId = null) =>
          invokeBackend('waveform-by-id', { fileId, projectId, requestId }),

        // Abort a renderer-owned in-flight backend request (used by waveform selection).
        cancelRequest: (requestId) => ipcRenderer.invoke('backend-api-cancel', requestId),

        // 批量获取可见列表项波形（projectId 同样不兜 default）
        getWaveformsBatch: (fileIds, projectId) =>
          invokeBackend('waveforms-batch', { fileIds, projectId }),

        // 裁切音频片段
        exportClip: (filePath, start, end, tempFile = true) => invokeBackend('export-clip', { filePath, start, end, tempFile }),

        // 音频淡入淡出
        applyFade: (filePath, fadeIn, fadeOut) => invokeBackend('audio-fade', { filePath, fadeIn, fadeOut }),

        // 获取临时文件目录
        getTempDir: () => invokeBackend('get-temp-dir'),

        // 设置临时文件目录
        setTempDir: (tempDir) => invokeBackend('set-temp-dir', { tempDir }),

        // 获取磁盘空间信息
        getDiskSpace: () => invokeBackend('disk-space'),

        // 清理临时裁切文件
        clearTempClips: () => invokeBackend('clear-temp-clips')
    },

  // OS-backed encrypted secrets. Legacy plaintext is migrated by Electron
  // before the backend starts; stored plaintext is never exposed here.
  secrets: {
    isAvailable: () => invokeSecret('status'),
    set: (key, value) => invokeSecret('set', { key, value }),
    has: (key) => invokeSecret('has', { key }),
    // Backward-compatible alias; returns existence only, never plaintext.
    get: (key) => invokeSecret('has', { key }),
    delete: (key) => invokeSecret('delete', { key })
  },

  aiConfig: {
    get: () => invokeAIConfig('get'),
    save: (config) => invokeAIConfig('save', config),
    test: (config) => invokeAIConfig('test', config),
    hydrate: () => invokeAIConfig('hydrate')
  },

  backendStatus: {
    waitUntilReady: (timeoutMs = 240000) => ipcRenderer.invoke('wait-backend-ready', timeoutMs),
    openLogs: () => ipcRenderer.invoke('open-log-directory')
  },

  runtime: {
    getConfig: () => ipcRenderer.invoke('get-runtime-config')
  },

  // 工程切换时告诉主进程一声（全局搜索小窗靠它拿当前工程）
  setActiveProject: (projectId) => ipcRenderer.send('set-active-project', projectId || ''),

  // 投递：把拖出去的片段落进当前剪辑工程的音频目录
  delivery: {
    detect: () => ipcRenderer.invoke('delivery:detect'),
    commit: (payload) => ipcRenderer.invoke('delivery:commit', payload),
    discard: (stagedPath) => ipcRenderer.invoke('delivery:discard', stagedPath),
    status: () => ipcRenderer.invoke('delivery:status'),
    setManualDir: (dir) => ipcRenderer.invoke('delivery:set-manual-dir', dir),
    pickManualDir: () => ipcRenderer.invoke('delivery:pick-manual-dir'),
  },

  // 平台信息
  platform: process.platform,

  // 获取应用路径
  getAppPath: () => ipcRenderer.invoke('get-app-path'),

  // 检查完全磁盘访问权限（macOS）
  checkFullDiskAccess: () => ipcRenderer.invoke('check-full-disk-access'),

  // 打开隐私设置（macOS）
  openPrivacySettings: () => ipcRenderer.invoke('open-privacy-settings'),

  // Keep the renderer surface deliberately small; unsupported and unused IPC
  // contracts were removed in v0.2.0.
  // 全局搜索：系统级热键 + 独立小窗
  globalSearch: {
    getState: () => ipcRenderer.invoke('global-search:get-state'),
    setAccelerator: (accelerator) =>
      ipcRenderer.invoke('global-search:set-accelerator', accelerator),
    resetAccelerator: () => ipcRenderer.invoke('global-search:reset-accelerator'),
    // 拖影尺寸（缩略图按这个档位画；渲染层启动时问一次）
    getDragSize: () => ipcRenderer.invoke('global-search:get-drag-size'),
    setDragSize: (key) => ipcRenderer.invoke('global-search:set-drag-size', key),
    show: () => ipcRenderer.invoke('global-search:show'),
    hide: () => ipcRenderer.invoke('global-search:hide'),
    // 小窗里按 Ctrl+Enter：把这条音效交给主窗口选中
    openInMainWindow: (payload) =>
      ipcRenderer.invoke('global-search:open-in-main', payload),
    // 拖拽导出两条管线（主进程负责落地文件 + 起 OLE 拖拽）
    // clip：波形条拖出去，按选区裁一段 WAV；copy：列表行拖出去，原格式原样拷一份
    prepareClipDrag: (payload) => ipcRenderer.invoke('global-search:prepare-clip', payload),
    prepareCopyDrag: (payload) => ipcRenderer.invoke('global-search:prepare-copy', payload),
    ready: () => ipcRenderer.send('global-search:popup-ready'),
    onOpened: (callback) => {
      const listener = () => { try { callback(); } catch (_e) { /* 忽略 */ } };
      ipcRenderer.on('global-search:opened', listener);
      return () => ipcRenderer.removeListener('global-search:opened', listener);
    },
    // 主窗口用：小窗里 Ctrl+Enter 请求选中某条音效
    onSelectFile: (callback) => {
      const listener = (_event, payload) => {
        try { callback(payload || {}); } catch (_e) { /* 忽略 */ }
      };
      ipcRenderer.on('global-search:select-file', listener);
      return () => ipcRenderer.removeListener('global-search:select-file', listener);
    }
  },

});

// Main uses this one-way handshake as a packaged-runtime assertion that the
// whole bridge was installed. A syntax-only check cannot catch preload sandbox
// violations.
ipcRenderer.send('renderer-bridge-ready', { version: 1 });
