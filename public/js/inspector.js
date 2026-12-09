import { $, state, esc, fmtMs, fmtTime, notice, toast, api, jsonReq } from "./core.js";
import { insertSnippet, detectAppIdFromEditor } from "./editor.js";

/* ══ 工作台中栏主角模式：📱 投屏（默认）/ 📝 源码 / ⊞ 分屏 ══════════ */
let centerMode = 'mirror';
let mirrorPaused = false;
let mirrorInteractMode = 'live'; // 'live' | 'pick' | 'record'

function buildStreamUrl(override = null) {
  const plat = override?.platform || $('optPlatform')?.value || 'ios';
  const dev = override?.device !== undefined ? (override.device || '') : ($('deviceSelect')?.value || '');
  const fps = $('liveMirrorFps')?.value || '6';
  const qs = new URLSearchParams({ platform: plat, fps, t: String(Date.now()) });
  if (dev) qs.set('device', dev);
  const titleEl = $('liveMirrorTitle');
  if (titleEl) {
    titleEl.textContent = dev ? `设备实时画面 · ${dev} (${plat})` : `设备实时画面 · 自动 (${plat})`;
  }
  return `/api/device/stream?${qs.toString()}`;
}

export function startLiveMirrorStream(override = null) {
  if (centerMode === 'code' || mirrorPaused || mirrorInteractMode !== 'live') return;
  const img = $('liveMirrorImg');
  const empty = $('liveMirrorEmpty');
  const dot = $('liveMirrorDot');
  if (!img) return;
  img.onload = () => {
    img.classList.remove('hidden');
    empty?.classList.add('hidden');
    dot?.classList.remove('paused');
  };
  img.onerror = () => {
    dot?.classList.add('paused');
    if (empty) {
      empty.textContent = '暂时无法获取设备画面（请确认设备已启动后点 ▶ 重试）';
      empty.classList.remove('hidden');
    }
  };
  img.src = buildStreamUrl(override);
}

export function stopLiveMirrorStream() {
  const img = $('liveMirrorImg');
  const dot = $('liveMirrorDot');
  if (img) img.removeAttribute('src');
  dot?.classList.add('paused');
}

export function setCenterViewMode(mode, { persist = true } = {}) {
  const next = ['mirror', 'code', 'split'].includes(mode) ? mode : 'mirror';
  centerMode = next;
  const stage = $('centerStage');
  if (stage) {
    stage.classList.remove('mode-mirror', 'mode-code', 'mode-split');
    stage.classList.add(`mode-${next}`);
  }
  const showCodeTools = next !== 'mirror';
  $('saveBtn')?.classList.toggle('hidden', !showCodeTools);
  $('validateBtn')?.classList.toggle('hidden', !showCodeTools);
  $('runCursorBtn')?.classList.toggle('hidden', !showCodeTools);
  $('centerViewSeg')?.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.cmode === next);
  });
  if (persist) {
    try { localStorage.setItem('device-qa:center-mode', next); } catch { /* ignore */ }
  }
  if (next === 'code') {
    stopLiveMirrorStream();
  } else {
    mirrorPaused = false;
    if ($('liveMirrorPauseBtn')) $('liveMirrorPauseBtn').textContent = '⏸';
    startLiveMirrorStream();
  }
}

export function updateLiveMirrorStep(text) {
  const hud = $('liveMirrorStepHud');
  if (hud && text) hud.textContent = text;
}

export function initLiveMirror() {
  $('centerViewSeg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cmode]');
    if (!btn) return;
    setCenterViewMode(btn.dataset.cmode);
  });
  $('liveMirrorPauseBtn')?.addEventListener('click', () => {
    mirrorPaused = !mirrorPaused;
    $('liveMirrorPauseBtn').textContent = mirrorPaused ? '▶' : '⏸';
    if (mirrorPaused) stopLiveMirrorStream();
    else startLiveMirrorStream();
  });
  $('liveMirrorFps')?.addEventListener('change', () => {
    if (centerMode !== 'code' && !mirrorPaused) startLiveMirrorStream();
  });

  // 默认直接展示「📱 投屏」主角模式（代码退居二线，按需点「📝 源码」查看）
  let saved = null;
  try { saved = localStorage.getItem('device-qa:center-mode'); } catch { /* ignore */ }
  setCenterViewMode(saved || 'mirror', { persist: false });
}

/* ══ 实时画面 Inspector & 点按录制 ════════════════════════════════ */
export async function captureScreen() {
  const stage = $('inspectorStage');
  $('captureScreenBtn').disabled = true;
  $('inspectorMeta').textContent = '正在抓取设备画面与控件树…';
  try {
    const data = await api('/api/inspector/capture', jsonReq('POST', {
      platform: $('optPlatform').value,
      device: $('deviceSelect').value || null,
    }));
    state.inspectorData = data;
    renderInspector(data);
  } catch (err) {
    stage.innerHTML = `<div class="empty-state">${notice('fail', err.message)}</div>`;
    $('inspectorMeta').textContent = '';
  } finally {
    $('captureScreenBtn').disabled = false;
  }
}

export function renderInspector(data) {
  const stage = $('inspectorStage');
  if (!data.ok || !data.image) {
    stage.innerHTML = `<div class="empty-state">${notice('fail', data.screenshotError || '未能抓取到设备画面')}</div>`;
    $('inspectorMeta').textContent = '';
    return;
  }

  stage.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'screen-wrap';
  const img = document.createElement('img');
  img.src = data.image;
  wrap.appendChild(img);

  let tooltip = $('inspectorTooltip');
  if (!tooltip) {
    tooltip = document.createElement('div');
    tooltip.id = 'inspectorTooltip';
    tooltip.className = 'el-tooltip hidden';
    document.body.appendChild(tooltip);
  }
  tooltip.classList.add('hidden');

  const drawBoxes = () => {
    if (!img.clientWidth || !img.clientHeight) {
      requestAnimationFrame(drawBoxes);
      return;
    }
    wrap.querySelectorAll('.el-box').forEach((n) => n.remove());
    const coordW = data.viewport?.width || data.imageSize?.width || img.naturalWidth || 1;
    const coordH = data.viewport?.height || data.imageSize?.height || img.naturalHeight || 1;
    const scaleX = img.clientWidth / coordW;
    const scaleY = img.clientHeight / coordH;

    const describeRegion = (px, py) => {
      const rx = px / Math.max(coordW, 1);
      const ry = py / Math.max(coordH, 1);
      const v = ry < 0.28 ? '顶部' : ry > 0.72 ? '底部' : '中部';
      const h = rx < 0.33 ? '左侧' : rx > 0.67 ? '右侧' : '居中';
      return `${v}${h}`;
    };

    // 点在无无障碍标签区域时：真机仍可点，但写入脚本自动转为跨设备 ai 语义步骤，严禁写死像素坐标
    img.onclick = async (ev) => {
      const rect = img.getBoundingClientRect();
      const x = Math.round((ev.clientX - rect.left) / scaleX);
      const y = Math.round((ev.clientY - rect.top) / scaleY);
      const region = describeRegion(x, y);
      const snippet = `ai "点击画面${region}的目标按钮"`;
      if (state.inspectorMode === 'pick') {
        insertSnippet(snippet);
        toast(`无语义控件，已插入跨设备语义步骤（不写死坐标）：${snippet}`);
      } else {
        toast(`录制执行（画面${region}）…`);
        try {
          const res = await api('/api/inspector/action', jsonReq('POST', {
            command: 'press',
            args: [String(x), String(y)],
            platform: $('optPlatform').value,
            device: $('deviceSelect').value || null,
          }));
          if (res.ok) {
            insertSnippet(snippet);
            toast(`已执行并录制为跨设备语义步骤（${fmtMs(res.durationMs)}）`);
            setTimeout(captureScreen, 500);
          } else {
            toast('执行失败：' + res.error);
          }
        } catch (err) {
          toast('执行失败：' + err.message);
        }
      }
    };

    const pickOrRecordElement = async (el) => {
      tooltip.classList.add('hidden');
      const sel = el.selector;
      const cx = Math.round(el.rect.x + el.rect.width / 2);
      const cy = Math.round(el.rect.y + el.rect.height / 2);
      const pickAction = $('pickActionSelect').value;
      const descText = el.label || el.text || el.role || `${describeRegion(cx, cy)}控件`;
      const snippet = sel
        ? pickAction === 'wait'
          ? `wait '${sel}' 15000`
          : pickAction === 'both'
            ? `wait '${sel}' 15000\npress '${sel}'`
            : `press '${sel}'`
        : `ai "点击${String(descText).replace(/"/g, '')}"`;

      if (state.inspectorMode === 'pick') {
        insertSnippet(snippet);
        toast(`已插入 ${snippet.split('\n')[0]}`);
      } else {
        toast(`录制执行：${sel ? `press '${sel}'` : descText} …`);
        try {
          const res = await api('/api/inspector/action', jsonReq('POST', {
            command: 'press',
            args: sel ? [sel] : [String(cx), String(cy)],
            platform: $('optPlatform').value,
            device: $('deviceSelect').value || null,
          }));
          if (res.ok) {
            insertSnippet(snippet);
            toast(`已执行并录制（${fmtMs(res.durationMs)}）`);
            setTimeout(captureScreen, 500);
          } else {
            toast('录制执行失败：' + res.error);
          }
        } catch (err) {
          toast('执行失败：' + err.message);
        }
      }
    };

    for (const el of data.elements || []) {
      const box = document.createElement('div');
      box.className = 'el-box';
      box.style.left = `${el.rect.x * scaleX}px`;
      box.style.top = `${el.rect.y * scaleY}px`;
      box.style.width = `${Math.max(el.rect.width * scaleX, 8)}px`;
      box.style.height = `${Math.max(el.rect.height * scaleY, 8)}px`;
      if (!el.selector) box.style.borderStyle = 'dashed';

      box.onmouseenter = (ev) => {
        const cx = Math.round(el.rect.x + el.rect.width / 2);
        const cy = Math.round(el.rect.y + el.rect.height / 2);
        tooltip.textContent = `${el.selector || `坐标(${cx},${cy})`} · ${el.type}`;
        tooltip.style.left = `${ev.clientX + 12}px`;
        tooltip.style.top = `${ev.clientY + 12}px`;
        tooltip.classList.remove('hidden');
      };
      box.onmousemove = (ev) => {
        tooltip.style.left = `${ev.clientX + 12}px`;
        tooltip.style.top = `${ev.clientY + 12}px`;
      };
      box.onmouseleave = () => tooltip.classList.add('hidden');
      box.onclick = (ev) => {
        ev.stopPropagation();
        pickOrRecordElement(el);
      };
      wrap.appendChild(box);
    }

    // 在画面下方列出识别到的带选择器元素，弹窗元素重叠时可直接点列表拾取
    const metaEl = $('inspectorMeta');
    const labeled = (data.elements || []).filter((e) => e.selector);
    metaEl.innerHTML =
      `<div>抓取于 ${fmtTime(data.capturedAt)} · 识别到 ${(data.elements || []).length} 个元素（可点空白处按坐标点击）` +
      (data.snapshotError ? ' · 未检测到活跃 App 会话，先执行 open' : '') +
      `</div>`;
    if (labeled.length) {
      const chipsWrap = document.createElement('div');
      chipsWrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;max-height:96px;overflow:auto';
      for (const el of labeled) {
        const c = document.createElement('span');
        c.className = 'chip';
        c.textContent = el.label || el.id;
        c.title = `${el.selector} (${el.type})`;
        c.onclick = () => pickOrRecordElement(el);
        chipsWrap.appendChild(c);
      }
      metaEl.appendChild(chipsWrap);
    }
  };

  img.onload = drawBoxes;
  if (img.complete) drawBoxes();
  stage.appendChild(wrap);
}

export function setMirrorInteractMode(mode = 'live') {
  mirrorInteractMode = ['live', 'pick', 'record'].includes(mode) ? mode : 'live';
  const isInspect = mirrorInteractMode !== 'live';
  if (isInspect) state.inspectorMode = mirrorInteractMode;

  $('mirrorInteractSeg')?.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mmode === mirrorInteractMode);
  });
  $('mirrorLiveControls')?.classList.toggle('hidden', isInspect);
  $('mirrorInspectControls')?.classList.toggle('hidden', !isInspect);
  $('mirrorInspectQuickBar')?.classList.toggle('hidden', !isInspect);
  $('inspectorStage')?.classList.toggle('hidden', !isInspect);
  $('inspectorMeta')?.classList.toggle('hidden', !isInspect);
  $('liveMirrorStepHud')?.classList.toggle('hidden', isInspect);

  if (isInspect) {
    stopLiveMirrorStream();
    $('liveMirrorImg')?.classList.add('hidden');
    $('liveMirrorEmpty')?.classList.add('hidden');
    captureScreen();
  } else {
    startLiveMirrorStream();
  }
}

$('mirrorInteractSeg')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  const mode = btn.dataset.mmode;
  setMirrorInteractMode(mode);
  if (mode === 'record') toast('已切换到「⏺ 录制」：点击画面元素会真机执行并写入跨设备语义脚本');
  else if (mode === 'pick') toast('已切换到「🎯 拾取」：点击画面元素直接插入脚本');
});

export async function runQuickCommand(cmdText) {
  const line = String(cmdText || '').trim();
  if (!line) return;
  toast(`执行 ${line} …`);
  try {
    const res = await api('/api/inspector/action', jsonReq('POST', {
      line,
      platform: $('optPlatform').value,
      device: $('deviceSelect').value || null,
    }));
    if (res.ok) {
      if (state.inspectorMode === 'record') insertSnippet(line);
      toast(`执行成功（${fmtMs(res.durationMs)}）`);
      setTimeout(captureScreen, 400);
    } else {
      toast(`执行失败：${res.error}`);
    }
  } catch (err) {
    toast('执行出错：' + err.message);
  }
}

