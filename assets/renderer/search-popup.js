/* search-popup.js —— 全局搜索小窗的逻辑
 *
 * 这个页面跑在独立的 BrowserWindow 里，和主窗口不共享 JS 环境，
 * 所以它自己拿 token、自己调后端，不能引用主窗口的任何函数。
 *
 * 波形：吃后端 peaks_json 的 2000 点（跟主窗口同一个数据源），前端不解码音频。
 * 拖拽：两条管线，主进程负责落文件和起 OLE 拖拽。
 *   clip —— 拖波形条：按选区（或整条）裁成 WAV，名字 <原名>_<起>-<止>.wav
 *   copy —— 拖列表行：原格式原名拷一份，绝不把库里的源路径甩给外部软件
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const queryEl = $('query');
  const listEl = $('list');
  const emptyEl = $('empty');
  const hintEl = $('hint');
  const waveCanvas = $('waveCanvas');
  const waveEmpty = $('waveEmpty');
  const dragLane = $('dragLane');
  const dragStrip = $('dragStrip');
  const dragTextEl = $('dragText');
  const closeBtn = $('closeBtn');
  const thumbSizeBtn = $('thumbSizeBtn');

  let results = [];
  let activeIndex = 0;
  let seq = 0;              // 每次输入 +1，丢弃慢回来的旧请求
  let debounceTimer = null;
  let audioEl = null;
  let rafId = 0;
  let loadedPath = '';   // 当前 audioEl 里装的是哪条文件

  // 当前选中项的波形
  let peaks = null;
  let peaksItemId = '';
  let peaksToken = 0;
  const peaksCache = new Map();   // fileId → peaks[]

  // 选区（单位：秒）。只给导出用，不影响播放。
  let selection = null;           // { a, b }

  // 拖拽预生成状态
  let clipPrep = { key: '', file: null, pending: null, error: null };
  let copyPrep = { key: '', file: null, pending: null, error: null };

  // 拖影：这条音频自己的波形缩略图（不是软件 logo）
  // 拖影档位：对齐 PR 的 4 级轨道高度。
  // 蓝条上直接滚滚轮换档（不用按 Ctrl），底栏那个按钮点一下也换、右键回最小。
  // 换过就写盘，下次开同一个工程还是这个尺寸。
  const SIZE_LABELS = { min: '最小', small: '小', medium: '中', large: '大' };
  let dragSize = { key: 'min', width: 96, height: 28 };

  function paintThumbSize() {
    if (!thumbSizeBtn) return;
    const label = SIZE_LABELS[dragSize.key] || '最小';
    thumbSizeBtn.textContent = '缩略图 · ' + label;
    thumbSizeBtn.title = '当前 ' + dragSize.width + '×' + dragSize.height
      + ' · 点一下换下一档 · 右键回最小 · 蓝条上直接滚轮也能换';
  }

  async function applyDragSize(key, hintPrefix) {
    try {
      const saved = await globalSearch.setDragSize?.(key);
      if (!saved || !saved.width) return null;
      dragSize = {
        key: saved.key,
        width: saved.width,
        height: saved.height,
        order: saved.order || dragSize.order
      };
      paintThumbSize();
      if (hintPrefix) setHint(hintPrefix + saved.width + '×' + saved.height);
      return saved;
    } catch (_error) {
      return null;
    }
  }

  // 必须等 globalSearch 这些常量初始化完才能读（早期直接调的写法会撞 TDZ，
  // 报错被 catch 吞掉，结果就是「磁盘上明明是大的，底栏却显示最小」）。
  async function loadDragSize() {
    try {
      const s = await globalSearch.getDragSize?.();
      if (s && s.width && s.height) dragSize = s;
    } catch (_error) { /* 拿不到就用默认值 */ }
    paintThumbSize();
  }

  function dragThumb(data, filePathOrName) {
    const wf = window.SoundBotRenderer && window.SoundBotRenderer.waveform;
    if (!wf || !wf.makeDragThumbnail) return '';
    const name = String(filePathOrName || '').split(/[\\/]/).pop() || '';
    try {
      return wf.makeDragThumbnail(data, {
        filename: name,
        width: dragSize.width,
        height: dragSize.height
      });
    } catch (_error) { return ''; }
  }

  const api = window.electronAPI || {};
  const globalSearch = api.globalSearch || {};
  const backendAPI = api.backendAPI || {};

  // ---------- 后端调用 ----------
  // 端口不能写死：8000 被占时主进程会漂到 8001+，写死就永远连不上。
  // 运行时配置里有 apiBase（和主窗口同一个来源）和当前工程 id。
  let apiBase = 'http://127.0.0.1:8000';
  let projectId = '';
  async function loadRuntimeConfig() {
    try {
      const cfg = await api.runtime?.getConfig?.();
      if (cfg && cfg.apiBase) apiBase = String(cfg.apiBase).replace(/\/+$/, '');
      if (cfg && cfg.projectId) projectId = String(cfg.projectId);
    } catch (_error) { /* 拿不到就退回默认端口，至少还能试 */ }
  }
  // 第一次搜索必须等配置到位，否则端口漂移时第一条永远失败
  let runtimeReady = loadRuntimeConfig();

  // 主进程注入了 token 头，这里只管发请求
  async function backendPost(path, body) {
    const res = await fetch(apiBase + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error('HTTP ' + res.status + ' ' + text.slice(0, 120));
    }
    return res.json();
  }

  function buildPayload(query) {
    const payload = {
      query,
      top_k: 60,
      threshold: 0.25,
      page: 1,
      page_size: 40,
      fast: true
    };
    // 跟着主窗口的工程走。空 id 就不传（后端用它的当前工程），
    // 千万别写死 'default' —— 那是空工程，搜出来永远是 0 条。
    if (projectId) payload.project_id = projectId;
    return payload;
  }

  // ---------- 渲染 ----------
  function formatDuration(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    if (s < 60) return s.toFixed(1) + ' 秒';
    const m = Math.floor(s / 60);
    const rest = Math.round(s % 60);
    return m + ':' + String(rest).padStart(2, '0');
  }

  // 卡片的迷你波形：直接吃 batch 接口灌进 peaksCache 的峰值，降采样到画布宽度
  function drawCardWave(canvas, id, active) {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const data = peaksCache.get(id);
    const middle = h / 2;
    if (!data || !data.length) {
      ctx.strokeStyle = '#2a2a31';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, middle + 0.5);
      ctx.lineTo(w, middle + 0.5);
      ctx.stroke();
      return;
    }
    const stride = Math.max(1, Math.floor(data.length / Math.max(1, w)));
    ctx.strokeStyle = active ? '#8fa6ff' : '#54546a';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x < w; x += 1) {
      const i = Math.min(data.length - 1, x * stride);
      const amp = Math.pow(Math.max(0, Math.min(1, Number(data[i]) || 0)), 0.55) * (middle - 1);
      ctx.moveTo(x + 0.5, middle - amp);
      ctx.lineTo(x + 0.5, middle + amp);
    }
    ctx.stroke();
  }

  function render() {
    listEl.innerHTML = '';
    if (!results.length) {
      listEl.classList.add('hidden');
      emptyEl.classList.remove('hidden');
      emptyEl.textContent = queryEl.value.trim()
        ? '没找到匹配的音效'
        : '输入关键词开始搜索';
      paintWave();
      return;
    }
    listEl.classList.remove('hidden');
    listEl.classList.add('cards');
    emptyEl.classList.add('hidden');

    results.forEach((item, index) => {
      const card = document.createElement('div');
      card.className = 'card' + (index === activeIndex ? ' active' : '');
      card.dataset.index = String(index);
      // 整张卡片可拖（位移超过阈值才算拖，原地松手仍是播放）
      card.draggable = true;

      const top = document.createElement('div');
      top.className = 'top';
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = item.filename || '(未命名)';
      name.title = item.path || item.filename || '';
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = item.duration > 0 ? formatDuration(item.duration) : '';
      top.appendChild(name);
      top.appendChild(meta);
      card.appendChild(top);

      const canvas = document.createElement('canvas');
      card.appendChild(canvas);

      // 一句话描述（库里没填就退回到格式，别留一行空白）
      const desc = document.createElement('div');
      desc.className = 'desc';
      const info = metaMap.get(item.id);
      const text = (info && info.desc) || (item.format ? String(item.format).toUpperCase() : '');
      desc.textContent = text;
      desc.title = text;
      card.appendChild(desc);

      // 悬停什么都不改（底色交给 CSS 的 :hover）。
      // 选中只认点击和方向键 —— 鼠标划过就换选中、换波形，手一抖波形就跑了。
      card.addEventListener('click', (event) => {
        // 点下去就是「选中 + 试听」。active 必须同步，
        // 否则空格暂停时会去操作上一条（音频在放 A、activeIndex 还停在 B）。
        setActive(index);
        if (event.ctrlKey || event.metaKey) openInApp(item);
        else playItem(item);
      });

      card.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        gestureDragged = false;
        if (activeIndex !== index) setActive(index);
        prepareCopy(item);
      });
      card.addEventListener('dragstart', (event) => {
        if (copyPrep.file) {
          deliverAndDrag(event, copyPrep.file, item, null, peaksCache.get(item.id) || peaks);
          return;
        }
        event.preventDefault();
        setHint(copyPrep.error ? ('副本准备失败：' + copyPrep.error) : '副本还在准备…');
      });

      listEl.appendChild(card);
      drawCardWave(canvas, item.id, index === activeIndex);
    });

    paintWave();
    scrollActiveIntoView();
  }

  function setHint(text) {
    hintEl.textContent = text;
  }

  function setActive(index) {
    activeIndex = index;
    paintActive();
    const item = results[activeIndex];
    if (item) {
      // 选中就预生成，省得用户抓着拖的时候还在等裁切
      prepareCopy(item);
      scheduleClipPrep();
      loadPeaks(item);
    }
  }

  function paintActive() {
    const cards = listEl.querySelectorAll('.card');
    cards.forEach((card, index) => {
      const on = index === activeIndex;
      card.classList.toggle('active', on);
      const canvas = card.querySelector('canvas');
      if (canvas) drawCardWave(canvas, results[index] ? results[index].id : '', on);
    });
    scrollActiveIntoView();
  }

  function scrollActiveIntoView() {
    const row = listEl.querySelector('.card.active');
    if (!row) return;
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < listEl.scrollTop) listEl.scrollTop = top - 4;
    else if (bottom > listEl.scrollTop + listEl.clientHeight) {
      listEl.scrollTop = bottom - listEl.clientHeight + 4;
    }
  }

  // ---------- 搜索 ----------
  // 搜索接口只回文件名/时长，卡片要用的「一句话描述」和迷你波形得再补两次批量请求
  const metaMap = new Map();   // fileId → { desc, tags }

  async function enrichResults(items) {
    const ids = items.map((it) => it.id).filter(Boolean);
    if (!ids.length) return;
    try {
      const meta = await backendPost('/api/v1/files/meta', { ids });
      (meta && meta.items ? meta.items : []).forEach((row) => {
        metaMap.set(row.id, {
          desc: String(row.ai_description || '').trim(),
          tags: Array.isArray(row.tags) ? row.tags : []
        });
      });
    } catch (_error) { /* 描述拿不到就用格式兜底 */ }
    try {
      const batchBody = { file_ids: ids };
      if (projectId) batchBody.project_id = projectId;
      const batch = await backendPost('/api/v1/waveforms/batch', batchBody);
      (batch && batch.items ? batch.items : []).forEach((row) => {
        if (row && row.ok && Array.isArray(row.peaks) && row.peaks.length) {
          peaksCache.set(row.file_id, row.peaks);
        }
      });
    } catch (_error) { /* 波形拿不到就画平线 */ }
    render();
  }

  function normalizeResults(payload) {
    const items = (payload && payload.results) || [];
    return items.map((r) => {
      const file = r.audio_file || {};
      return {
        id: file.id || file.file_uuid || '',
        filename: file.filename || '',
        path: file.path || '',
        duration: Number(file.duration) || 0,
        format: file.format || '',
        score: r.score || 0
      };
    });
  }

  async function runSearch(rawQuery) {
    const query = String(rawQuery || '').trim();
    if (!query) {
      results = [];
      activeIndex = 0;
      render();
      setHint('');
      return;
    }

    await runtimeReady;
    const mySeq = ++seq;
    setHint('搜索中…');
    try {
      const data = await backendPost('/api/v1/search', buildPayload(query));
      if (mySeq !== seq) return;   // 又输新词了，丢弃这次
      results = normalizeResults(data);
      activeIndex = 0;
      setHint(results.length ? results.length + ' 条' : '');
      render();
      if (results[0]) setActive(0);
      // 卡片上的描述和迷你波形随后补上（异步，不挡搜索）
      enrichResults(results);
    } catch (error) {
      if (mySeq !== seq) return;
      results = [];
      activeIndex = 0;
      setHint('搜索失败');
      render();
      emptyEl.textContent = '搜索失败：' + (error.message || error);
    }
  }

  function scheduleSearch() {
    clearTimeout(debounceTimer);
    const value = queryEl.value;
    // 输入停顿 130ms 再发，连打一串字只发一次
    debounceTimer = setTimeout(() => runSearch(value), 130);
  }

  // ---------- 波形数据 ----------
  async function fetchPeaks(item) {
    if (!item || !item.id) return null;
    if (peaksCache.has(item.id)) return peaksCache.get(item.id);
    let payload = null;
    try {
      if (backendAPI.getWaveformById) {
        payload = await backendAPI.getWaveformById(item.id, projectId || undefined);
      }
    } catch (_error) {
      payload = null;
    }
    if ((!payload || !Array.isArray(payload.peaks)) && item.id) {
      try {
        const qs = projectId ? ('?project_id=' + encodeURIComponent(projectId)) : '';
        const res = await fetch(apiBase + '/api/v1/files/' +
          encodeURIComponent(item.id) + '/waveform' + qs);
        if (res.ok) payload = await res.json();
      } catch (_error) { /* 拿不到就画空 */ }
    }
    const data = payload && Array.isArray(payload.peaks) ? payload.peaks : null;
    if (data && data.length) peaksCache.set(item.id, data);
    return data;
  }

  async function loadPeaks(item) {
    if (!item || !item.id) { peaks = null; peaksItemId = ''; paintWave(); return; }
    if (item.id === peaksItemId) { paintWave(); return; }
    peaksItemId = item.id;
    peaks = peaksCache.get(item.id) || null;
    paintWave();
    if (peaks) return;
    const myToken = ++peaksToken;
    const data = await fetchPeaks(item);
    if (myToken !== peaksToken) return;
    if (peaksItemId !== item.id) return;
    peaks = data;
    paintWave();
  }

  // ---------- 波形绘制 ----------
  function currentDuration() {
    if (audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0) return audioEl.duration;
    const item = results[activeIndex];
    return (item && item.duration) || 0;
  }

  function paintWave() {
    const rect = waveCanvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = 40;
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));
    if (waveCanvas.width !== pixelWidth || waveCanvas.height !== pixelHeight) {
      waveCanvas.width = pixelWidth;
      waveCanvas.height = pixelHeight;
    }
    const ctx = waveCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const duration = currentDuration();
    const data = peaks && peaks.length ? peaks : null;

    // 选区（先算几何，波形画完再压暗外面 —— 提亮里面在 40px 高的带子上立不住）
    const sel = selection && duration > 0
      ? {
          a: Math.max(0, Math.min(1, Math.min(selection.a, selection.b) / duration)) * width,
          b: Math.max(0, Math.min(1, Math.max(selection.a, selection.b) / duration)) * width
        }
      : null;

    const middle = height / 2;
    if (!data) {
      ctx.strokeStyle = '#2a2a31';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, middle + 0.5);
      ctx.lineTo(width, middle + 0.5);
      ctx.stroke();
    } else {
      // pow(x,0.55) 压动态范围，跟主窗口一个观感
      ctx.strokeStyle = '#6b8afd';
      ctx.lineWidth = 1;
      ctx.globalAlpha = 0.95;
      ctx.beginPath();
      const n = data.length;
      for (let i = 0; i < n; i += 1) {
        const value = Math.max(0, Math.min(1, Number(data[i]) || 0));
        const amplitude = Math.pow(value, 0.55) * (middle - 1.5);
        const x = (i / Math.max(n - 1, 1)) * width;
        ctx.moveTo(x, middle - amplitude);
        ctx.lineTo(x, middle + amplitude);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // 选区：照抄主窗口 waveform.js:218-266 那套
    // 0.2 蓝铺底 + 2px 蓝竖边 + 上下三角旗（小窗波形只有 40 高，三角从 6×8 缩到 5×6）
    if (sel) {
      const xa = Math.min(sel.a, sel.b);
      const xb = Math.max(sel.a, sel.b);
      const flag = 6;
      const flagW = 5;
      ctx.save();
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = '#3b82f6';
      ctx.fillRect(xa, 0, Math.max(1, xb - xa), height);
      for (const boundary of [xa, xb]) {
        ctx.globalAlpha = 0.8;
        ctx.strokeStyle = '#3b82f6';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(boundary, 0);
        ctx.lineTo(boundary, height);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#3b82f6';
        const dir = boundary === xa ? 1 : -1;
        ctx.beginPath();
        ctx.moveTo(boundary, 0);
        ctx.lineTo(boundary + dir * flagW, 0);
        ctx.lineTo(boundary, flag);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(boundary, height);
        ctx.lineTo(boundary + dir * flagW, height);
        ctx.lineTo(boundary, height - flag);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // 播放头
    if (audioEl && duration > 0 && audioEl.src) {
      const ratio = Math.max(0, Math.min(1, audioEl.currentTime / duration));
      const x = ratio * width;
      ctx.strokeStyle = '#f2f2f4';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, height);
      ctx.stroke();
    }

    waveEmpty.classList.toggle('hidden', Boolean(data));
    paintStrip(duration);
  }

  // 只有框出来的那一段能拖。
  // 「整条」永远走列表行（拖原件副本），波形区不提供整条导出 —— 两套东西混在一个手柄上，
  // 用户会以为自己拖的是选区、实际拿到整条。
  function selectionRange() {
    if (!selection) return null;
    const a = Math.min(selection.a, selection.b);
    const b = Math.max(selection.a, selection.b);
    if (!(b > a)) return null;
    return { start: a, end: b };
  }

  function clipKey(item, range) {
    return item.path + '|' + range.start.toFixed(2) + '|' + range.end.toFixed(2);
  }

  // 条子只铺在选区那一段上（主软件 #dragHandle 的做法：left/width 按选区比例算），
  // 不是整条横贯。宽到放得下就把范围拼进去，窄了写「拖拽导出」，溢出裁掉。
  function paintStrip() {
    const item = results[activeIndex];
    const range = selectionRange();
    const duration = currentDuration();
    dragStrip.classList.remove('busy', 'failed');

    // 没框选区 = 这条手柄不出现、也不可拖（整条去列表里拖）
    if (!item || !range || !(duration > 0)) {
      dragStrip.classList.add('hidden');
      dragStrip.setAttribute('draggable', 'false');
      return;
    }

    const laneWidth = (waveCanvas.getBoundingClientRect().width || dragLane.clientWidth || 0);
    const a = Math.max(0, Math.min(1, range.start / duration));
    const b = Math.max(0, Math.min(1, range.end / duration));
    const left = a * laneWidth;
    const rawWidth = Math.max(0, (b - a) * laneWidth);
    const width = Math.min(Math.max(rawWidth, 16), Math.max(16, laneWidth - left));
    dragStrip.style.left = Math.round(left) + 'px';
    dragStrip.style.width = Math.round(width) + 'px';
    dragStrip.classList.remove('hidden');
    dragStrip.setAttribute('draggable', 'true');

    const span = Math.max(0, range.end - range.start);
    const rangeLabel = range.start.toFixed(2) + '–' + range.end.toFixed(2) + 's / ' + span.toFixed(2) + 's';
    const full = '拖拽导出 · ' + rangeLabel;
    dragStrip.title = full;

    // 190px 以上才拼范围，再窄就只留动作名
    const roomy = width >= 190;
    if (clipPrep.pending) {
      dragStrip.classList.add('busy');
      dragTextEl.textContent = roomy ? ('裁切中… ' + rangeLabel) : '裁切中…';
    } else if (clipPrep.error) {
      dragStrip.classList.add('failed');
      dragTextEl.textContent = '裁切失败';
    } else {
      dragTextEl.textContent = roomy ? full : '拖拽导出';
    }
  }

  // ---------- 拖拽预生成 ----------
  function prepareCopy(item) {
    if (!item || !item.path) return null;
    if (copyPrep.key === item.path && (copyPrep.file || copyPrep.pending)) return copyPrep.pending;
    copyPrep = { key: item.path, file: null, pending: null, error: null };
    if (!globalSearch.prepareCopyDrag) return null;
    copyPrep.pending = globalSearch.prepareCopyDrag({ path: item.path })
      .then((res) => {
        if (res && res.ok && res.file) copyPrep.file = res.file;
        else copyPrep.error = (res && res.error) || '复制失败';
        return copyPrep.file;
      })
      .catch((error) => {
        copyPrep.error = error && error.message ? error.message : String(error);
        return null;
      })
      .finally(() => { copyPrep.pending = null; });
    return copyPrep.pending;
  }

  let clipPrepTimer = null;
  function scheduleClipPrep() {
    clearTimeout(clipPrepTimer);
    clipPrepTimer = setTimeout(() => {
      const item = results[activeIndex];
      if (item && selectionRange()) prepareClip(item);
    }, 200);
  }

  function resetClipPrep() {
    clipPrep = { key: '', file: null, pending: null, error: null };
  }

  function prepareClip(item) {
    const target = item || results[activeIndex];
    if (!target || !target.path) return null;
    const range = selectionRange();
    if (!range) { resetClipPrep(); paintStrip(); return null; }
    const key = clipKey(target, range);
    if (clipPrep.key === key && (clipPrep.file || clipPrep.pending)) return clipPrep.pending;
    clipPrep = { key, file: null, pending: null, error: null };
    paintStrip();
    if (!globalSearch.prepareClipDrag) return null;
    clipPrep.pending = globalSearch.prepareClipDrag({
      path: target.path,
      filename: target.filename,
      start: range.start,
      end: range.end
    })
      .then((res) => {
        if (res && res.ok && res.file) clipPrep.file = res.file;
        else clipPrep.error = (res && res.error) || '裁切失败';
        return clipPrep.file;
      })
      .catch((error) => {
        clipPrep.error = error && error.message ? error.message : String(error);
        return null;
      })
      .finally(() => { clipPrep.pending = null; paintStrip(); });
    return clipPrep.pending;
  }

  // ---------- 播放 ----------
  function ensureAudio() {
    if (!audioEl) {
      audioEl = new Audio();
      audioEl.addEventListener('ended', () => {
        audioEl.currentTime = 0;
        drawHeadStop();
      });
      audioEl.addEventListener('loadedmetadata', () => paintWave());
    }
    return audioEl;
  }

  function tickHead() {
    paintWave();
    if (audioEl && !audioEl.paused && !audioEl.ended) {
      rafId = requestAnimationFrame(tickHead);
    } else {
      rafId = 0;
    }
  }

  function drawHeadStop() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    paintWave();
  }

  async function playItem(item) {
    if (!item || !item.path) return;
    try {
      const el = ensureAudio();
      const url = 'soundmind-audio://local/' + encodeURIComponent(item.path);
      if (loadedPath !== item.path) {
        el.src = url;
        loadedPath = item.path;
        // 换条了，选区作废：那是上一条的时间轴上的框
        selection = null;
        resetClipPrep();
        paintStrip();
      } else {
        // 同一条再点 = 从头再听一遍（换行才归零，暂停不归零）
        try { el.currentTime = 0; } catch (_error) { /* 忽略 */ }
      }
      await el.play();
      setHint('▶ ' + (item.filename || ''));
      if (!rafId) rafId = requestAnimationFrame(tickHead);
    } catch (error) {
      setHint('播放失败：' + (error.message || error));
    }
  }

  async function openInApp(item) {
    if (!item || !item.path) return;
    setHint('正在打开…');
    try {
      await globalSearch.openInMainWindow?.({
        filePath: item.path,
        fileId: item.id
      });
      globalSearch.hide?.();
    } catch (error) {
      setHint('打开失败：' + (error.message || error));
    }
  }

  function clearAll() {
    queryEl.value = '';
    results = [];
    activeIndex = 0;
    seq++;
    selection = null;
    peaks = null;
    peaksItemId = '';
    clipPrep = { key: '', file: null, pending: null, error: null };
    copyPrep = { key: '', file: null, pending: null, error: null };
    loadedPath = '';
    if (audioEl) {
      try { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load(); } catch (_error) { /* 忽略 */ }
    }
    drawHeadStop();
    setHint('');
    render();
    queryEl.focus();
  }

  // ---------- 波形上的交互：点=定位，横向拖=选区 ----------
  let dragSelect = null;

  function ratioFromEvent(event) {
    const rect = waveCanvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
    return rect.width > 0 ? x / rect.width : 0;
  }

  waveCanvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const item = results[activeIndex];
    const duration = currentDuration();
    if (!item || !duration) return;
    waveCanvas.setPointerCapture?.(event.pointerId);
    dragSelect = { anchor: ratioFromEvent(event) * duration, moved: false, duration };
  });

  waveCanvas.addEventListener('pointermove', (event) => {
    if (!dragSelect) return;
    const duration = dragSelect.duration;
    const cur = ratioFromEvent(event) * duration;
    const minSpan = Math.min(0.05, duration / 10);
    if (!dragSelect.moved && Math.abs(cur - dragSelect.anchor) < minSpan) return;
    dragSelect.moved = true;
    let a = Math.min(dragSelect.anchor, cur);
    let b = Math.max(dragSelect.anchor, cur);
    if (b - a < minSpan) b = Math.min(duration, a + minSpan);
    selection = { a, b };
    paintWave();
    scheduleClipPrep();
  });

  waveCanvas.addEventListener('pointerup', (event) => {
    if (!dragSelect) return;
    const moved = dragSelect.moved;
    dragSelect = null;
    if (moved) { scheduleClipPrep(); return; }
    // 没拖动 = 点定位
    const item = results[activeIndex];
    if (!item) return;
    const duration = currentDuration();
    if (!duration) return;
    const target = ratioFromEvent(event) * duration;
    // 点在选区里 = 只是在这段里找位置，选区留着；点到外面 = 我要重新框，顺手清干净
    if (selection) {
      const lo = Math.min(selection.a, selection.b);
      const hi = Math.max(selection.a, selection.b);
      if (target < lo || target > hi) { selection = null; resetClipPrep(); }
    }
    const el = ensureAudio();
    const url = 'soundmind-audio://local/' + encodeURIComponent(item.path);
    if (loadedPath !== item.path) {
      el.src = url;
      loadedPath = item.path;
      el.addEventListener('loadedmetadata', () => {
        try { el.currentTime = Math.min(target, (el.duration || duration) - 0.01); } catch (_e) { /* 忽略 */ }
        paintWave();
      }, { once: true });
      el.play().catch(() => {});
    } else {
      try { el.currentTime = Math.min(target, duration - 0.01); } catch (_e) { /* 忽略 */ }
      if (el.paused) el.play().catch(() => {});
    }
    if (!rafId) rafId = requestAnimationFrame(tickHead);
    paintWave();
    scheduleClipPrep();
  });

  waveCanvas.addEventListener('dblclick', () => {
    selection = null;
    resetClipPrep();
    paintWave();
    paintStrip();
  });

  // 蓝条上直接滚滚轮：换缩略图档位，立刻写盘（下次开工程还是这个）
  // 连滚几下必须排队走 —— 每个事件都要读到上一个的结果，否则三步并成一档。
  function dragSizeOrder() {
    return (dragSize && dragSize.order && dragSize.order.length)
      ? dragSize.order
      : ['min', 'small', 'medium', 'large'];
  }

  let wheelChain = Promise.resolve();
  async function cycleDragSize(step, wrap) {
    const order = dragSizeOrder();
    const current = order.indexOf(dragSize.key);
    const base = current < 0 ? 0 : current;
    let nextIndex = base + step;
    if (wrap) nextIndex = (nextIndex + order.length) % order.length;
    else nextIndex = Math.max(0, Math.min(order.length - 1, nextIndex));
    const nextKey = order[nextIndex];
    if (!nextKey || nextKey === dragSize.key) return;
    await applyDragSize(nextKey, '缩略图 ');
  }

  dragStrip.addEventListener('wheel', (event) => {
    event.preventDefault();
    const step = event.deltaY > 0 ? 1 : -1;
    wheelChain = wheelChain.then(() => cycleDragSize(step, false)).catch(() => {});
  }, { passive: false });

  // 底栏按钮上滚轮也换档（鼠标停在那颗按钮上滚就行，不用按任何键）
  thumbSizeBtn?.addEventListener('wheel', (event) => {
    event.preventDefault();
    const step = event.deltaY > 0 ? 1 : -1;
    wheelChain = wheelChain.then(() => cycleDragSize(step, false)).catch(() => {});
  }, { passive: false });

  // 底栏按钮：点一下循环换档（到头回最小），右键直接回最小
  thumbSizeBtn?.addEventListener('click', () => {
    wheelChain = wheelChain.then(() => cycleDragSize(1, true)).catch(() => {});
  });
  thumbSizeBtn?.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    wheelChain = wheelChain.then(() => applyDragSize('min', '缩略图 ')).catch(() => {});
  });

  // ---------- 投递（D03）：dragstart 才 commit 到工程目录 ----------
  // 暂存文件留在系统临时区；没拖走就 discard，工程目录里不会长出没人要的片段。
  let gestureDragged = false;
  async function deliverAndDrag(event, stagedPath, item, range, peaksData) {
    event.preventDefault();
    gestureDragged = true;
    if (!stagedPath) { setHint('还没有可拖的文件'); return; }
    let finalPath = stagedPath;
    try {
      const res = await api.delivery?.commit?.({
        stagedPath,
        sourcePath: item && item.path,
        fileId: item && item.id,
        start: range ? range.start : null,
        end: range ? range.end : null,
        label: item && item.filename
      });
      if (res && res.ok && res.file) {
        finalPath = res.file;
        if (res.kind === 'temp') setHint('没检测到剪辑工程，已落临时区');
        else if (res.kind === 'manual') setHint('已落手动目录');
        else setHint('▶ ' + (item && item.filename || ''));
      } else if (res && res.error) {
        setHint('投递失败（先拖临时文件）：' + res.error);
      }
    } catch (error) {
      setHint('投递失败（先拖临时文件）：' + (error.message || error));
    }
    api.startDrag?.(finalPath, dragThumb(peaksData, finalPath));
  }

  // ---------- 拖拽条：唯一往外甩裁切件的入口 ----------
  dragStrip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    gestureDragged = false;
    const item = results[activeIndex];
    if (item) prepareClip(item);
  });

  dragStrip.addEventListener('dragstart', (event) => {
    const item = results[activeIndex];
    const range = selectionRange();
    if (!item || !range) { event.preventDefault(); return; }
    // 关键：必须确认手里这份文件就是「当前这一段」。
    // 只判断 clipPrep.file 有没有值，会在刚框完、防抖还没跑完的时候
    // 把上一份（甚至是别的范围）的文件拖出去 —— 名字对、内容错。
    const expected = clipKey(item, range);
    if (clipPrep.key === expected && clipPrep.file) {
      deliverAndDrag(event, clipPrep.file, item, range, peaks);
      return;
    }
    event.preventDefault();
    prepareClip(item);
    setHint(clipPrep.error ? ('裁切失败：' + clipPrep.error) : '这段还在裁切，再拖一次…');
  });

  // 按了卡片或蓝条、松手却没拖出去 → 把暂存删掉。
  // 以前 pointerdown 就先落盘，点一下就多一个文件；现在只留到拖拽那一刻。
  window.addEventListener('pointerup', () => {
    if (gestureDragged) { gestureDragged = false; return; }
    const staged = [clipPrep.file, copyPrep.file].filter(Boolean);
    if (!staged.length) return;
    staged.forEach((p) => { api.delivery?.discard?.(p); });
    clipPrep = { key: '', file: null, pending: null, error: null };
    copyPrep = { key: '', file: null, pending: null, error: null };
    paintStrip();
  });

  // 空格：播放 / 暂停切换。
  // 焦点在输入框里的时候不抢 —— 「door slam」这种带空格的关键词还得能打。
  function togglePlay() {
    const item = results[activeIndex];
    if (!item || !item.path) return;
    const el = ensureAudio();
    if (loadedPath !== item.path) { playItem(item); return; }
    if (!el.paused && !el.ended) {
      el.pause();
      drawHeadStop();
      setHint('⏸ ' + (item.filename || ''));
      return;
    }
    el.play().then(() => {
      setHint('▶ ' + (item.filename || ''));
      if (!rafId) rafId = requestAnimationFrame(tickHead);
    }).catch((error) => setHint('播放失败：' + (error.message || error)));
  }

  // ---------- 关闭 ----------
  closeBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (audioEl) { try { audioEl.pause(); } catch (_error) { /* 忽略 */ } }
    globalSearch.hide?.();
  });

  // ---------- 键盘 ----------
  document.addEventListener('keydown', (event) => {
    const typing = document.activeElement === queryEl;
    if ((event.key === ' ' || event.key === 'Spacebar' || event.code === 'Space') && !typing) {
      event.preventDefault();
      togglePlay();
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      // 钉住的窗口，Esc 只清空，不关窗（关窗交给热键）
      clearAll();
      return;
    }

    // 两列卡片：左右挪一格，上下挪一行
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      if (!results.length) return;
      const step = event.key === 'ArrowDown' ? 2 : 1;
      setActive((activeIndex + step) % results.length);
      return;
    }

    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!results.length) return;
      const step = event.key === 'ArrowUp' ? 2 : 1;
      setActive((activeIndex - step + results.length) % results.length);
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      const item = results[activeIndex];
      if (!item) return;
      if (event.ctrlKey || event.metaKey) openInApp(item);
      else playItem(item);
    }
  });

  queryEl.addEventListener('input', () => {
    activeIndex = 0;
    selection = null;
    scheduleSearch();
  });

  // 每次被唤起时清空，从干净状态开始
  if (globalSearch.onOpened) {
    globalSearch.onOpened(() => {
      clearAll();
      // 可能在设置页里改过档位、也可能切换了工程，每次唤起都重读
      loadDragSize();
      runtimeReady = loadRuntimeConfig();
      runtimeReady.then(() => { if (results.length) runSearch(queryEl.value); });
    });
  }

  // 页面加载好先聚焦，免得用户按了快捷键还要再点一下输入框
  window.addEventListener('DOMContentLoaded', () => {
    queryEl.focus();
    render();
    loadDragSize();
  });
  // 脚本是在 DOM 末尾引入的，DOMContentLoaded 可能已经错过
  if (document.readyState !== 'loading') loadDragSize();

  // 让主进程知道这个页面活着，热键唤起时可以安全地发事件
  try { globalSearch.ready?.(); } catch (_error) { /* 忽略 */ }

  window.addEventListener('resize', () => paintWave());

  window.addEventListener('error', (event) => {
    console.error('[SearchPopup] 未捕获错误:', event.message);
  });
})();
