import {
  $, state, esc, toast, api, jsonReq, applyTheme,
  updateExternalEditorBtnLabel, switchRightTab, nav, uiConfirm, uiPrompt,
} from "./js/core.js";
import {
  loadFlows, renderFlowTree, showContextMenu, buildFileContextMenuItems, startInlineCreate,
} from "./js/flows.js";
import {
  openFlow, renderChips, renderGutter, saveFlow, validateNow,
  runSingleLine, spawnQiTransferEffect, updateExecutionBeam, clearExecutionBeam,
} from "./js/editor.js";
import {
  collectRunOptions, runFlows, loadRuns, showRun, cancelRun,
  updateRunSelectionUI, clearViewingRunIfDeleted, deleteSelectedRuns, clearAllRuns,
  appendStyledLogChunk, spawnPassCelebration,
} from "./js/runs.js";
import {
  captureScreen, runQuickCommand, initLiveMirror,
  startLiveMirrorStream, stopLiveMirrorStream, updateLiveMirrorStep, setMirrorInteractMode,
} from "./js/inspector.js";
import {
  loadAutomation, loadDiffSelectors, loadStats, loadProfiles,
  loadNotifications, loadMcpInfo, applySavedRunPrefs, loadSettingsView,
} from "./js/views.js";
import { openExploreModal, handleExploreEvent } from "./js/explore.js";
import { openAgentCliModal, handleAgentCliEvent, loadAgentCliProvidersUI } from "./js/agent-cli.js";
import { initProjectsUI, loadProjects, getActiveProject } from "./js/projects.js";
import { initDevicesViewUI, loadDevicePool } from "./js/devices-view.js";

/* ══ 导航与子标签切换 ═════════════════════════════════════════════ */
function switchView(name) {
  document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  if (name === 'devices') loadDevicePool(false);
  if (name === 'automation') loadAutomation();
  if (name === 'diff') loadDiffSelectors();
  if (name === 'stats') loadStats();
  if (name === 'settings') {
    loadSettingsView();
    loadAgentCliProvidersUI();
    loadMcpInfo();
  }
  if (name === 'workbench') startLiveMirrorStream();
  else stopLiveMirrorStream();
  requestAnimationFrame(updateExecutionBeam);
}

$('mainNav').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-tab');
  if (btn) switchView(btn.dataset.view);
});
$('settingsTopBtn')?.addEventListener('click', () => switchView('settings'));
$('rightTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.sub-tab');
  if (btn) switchRightTab(btn.dataset.rtab);
});

/* ══ 元信息 & 设备 ════════════════════════════════════════════════ */
async function loadMeta() {
  try {
    const meta = await api('/api/meta');
    state.flowsDirAbs = meta.flowsDirAbs || '';
    state.lanBaseUrl = meta.lanBaseUrl || null;
    $('optPlatform').value = meta.platform || 'ios';
    $('engineLine').textContent = `引擎 ${meta.engine} · ${meta.flowsDir}`;
    if (meta.ai && $('aiBaseUrl')) {
      $('aiBaseUrl').value = meta.ai.baseUrl || '';
      $('aiModel').value = meta.ai.model || '';
      $('aiMaxHeals').value = meta.ai.maxHealsPerFlow ?? 2;
      $('aiEnabled').checked = meta.ai.enabled !== false;
      const st = $('aiConfigStatus');
      if (st) {
        st.className = `badge ${meta.ai.configured ? 'passed' : 'canceled'}`;
        st.textContent = meta.ai.configured ? `已启用 · ${meta.ai.model}` : '未配置 Key';
      }
    }
  } catch {
    /* ignore */
  }
}

async function loadDevices(refresh = false) {
  try {
    let devices = [];
    let me = (localStorage.getItem('device_qa_user_name') || 'local').trim().toLowerCase();
    try {
      const pool = await api(`/api/devices/pool${refresh ? '?refresh=1' : ''}`);
      devices = (pool.devices || []).filter((d) => d.booted);
      if (pool.actor?.name) me = pool.actor.name.toLowerCase();
    } catch {
      const data = await api(`/api/devices${refresh ? '?refresh=1' : ''}`);
      devices = (data.devices || []).filter((d) => d.booted);
    }

    const myLeased = devices.filter((d) => d.lease && d.lease.owner.toLowerCase() === me);
    const available = myLeased.length > 0
      ? myLeased
      : devices.filter((d) => !d.lease || d.lease.owner.toLowerCase() === me);

    state.devices = available;
    state.myLeasedDevices = myLeased;

    const sel = $('deviceSelect');
    const saved = sel.value || localStorage.getItem('device_qa_last_device') || '';
    sel.innerHTML = '';

    if (myLeased.length > 0) {
      sel.title = `你当前已占用 ${myLeased.length} 台设备，仅可选择已占用设备（去「设备池」可增减或释放）`;
      for (const d of myLeased) {
        const opt = document.createElement('option');
        opt.value = d.name;
        opt.textContent = `🔒 [${d.platform}] ${d.name}${d.model && d.model !== d.name ? ` · ${d.model}` : ''}`;
        sel.appendChild(opt);
      }
      if (saved && myLeased.some((d) => d.name === saved)) {
        sel.value = saved;
      } else {
        sel.value = myLeased[0].name;
        localStorage.setItem('device_qa_last_device', sel.value);
      }
      syncPlatformWithSelectedDevice();
    } else {
      sel.title = '选择目标设备（去「设备池」可占用专属设备）';
      sel.innerHTML = '<option value="">设备：自动选择</option>';
      for (const d of available) {
        const opt = document.createElement('option');
        opt.value = d.name;
        opt.textContent = `[${d.platform}] ${d.name}${d.model && d.model !== d.name ? ` · ${d.model}` : ''}`;
        sel.appendChild(opt);
      }
      if (saved && available.some((d) => d.name === saved)) {
        sel.value = saved;
        syncPlatformWithSelectedDevice();
      }
    }
    startLiveMirrorStream();
  } catch {
    /* ignore */
  }
}

function syncPlatformWithSelectedDevice() {
  const devName = $('deviceSelect')?.value;
  if (!devName) return;
  const dev = (state.devices || []).find((d) => d.name === devName);
  if (dev?.platform && $('optPlatform')) {
    $('optPlatform').value = dev.platform;
  }
}

$('deviceSelect').addEventListener('change', () => {
  localStorage.setItem('device_qa_last_device', $('deviceSelect').value || '');
  syncPlatformWithSelectedDevice();
});


nav.switchView = switchView;
nav.loadMeta = loadMeta;
nav.loadDevices = loadDevices;

/* ══ SSE 实时事件流 ═══════════════════════════════════════════════ */
function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (evt) => {
    let data;
    try {
      data = JSON.parse(evt.data);
    } catch {
      return;
    }
    const { type, payload } = data;
    if (type === 'run:log' && payload?.runId === state.viewingRunId) {
      appendStyledLogChunk(payload.text);
      return;
    }
    if (type === 'run:step') {
      const flowName = payload.caseName;
      if (flowName) {
        if (!state.liveStepByFlow.has(flowName)) state.liveStepByFlow.set(flowName, new Map());
        if (payload.step?.line) {
          state.liveStepByFlow.get(flowName).set(payload.step.line, {
            status: payload.step.status,
            durationMs: payload.step.durationMs,
          });
        }
        const flowChanged = state.runningFlowPath !== flowName;
        state.runningFlowPath = flowName;
        if (payload.step?.line) state.runningLineNo = payload.step.line;
        if (flowChanged) renderFlowTree();
        updateExecutionBeam();
      }
      if (payload?.runId === state.viewingRunId && payload.step?.index && payload.totalSteps) {
        const pct = Math.min(100, Math.round((payload.step.index / payload.totalSteps) * 100));
        const bar = $('liveStepProgressBar');
        const txt = $('liveStepProgressText');
        if (bar) bar.style.width = `${pct}%`;
        if (txt) txt.textContent = `● 第 ${payload.step.index}/${payload.totalSteps} 步 (${pct}%)`;
      }
      if (flowName === state.current && payload.step?.line) {
        state.lineStatus.set(payload.step.line, {
          status: payload.step.status,
          durationMs: payload.step.durationMs,
        });
        renderGutter();
        if (payload.step.status === 'running') {
          spawnQiTransferEffect(payload.step.line, payload.step.label);
          updateLiveMirrorStep(`▶ 第 ${payload.step.index}/${payload.totalSteps || '?'} 步 · ${payload.step.label}`);
        } else if (payload.step.status === 'passed') {
          updateLiveMirrorStep(`✓ 第 ${payload.step.index}/${payload.totalSteps || '?'} 步 · ${payload.step.label}`);
        } else if (payload.step.status === 'failed') {
          updateLiveMirrorStep(`✗ 第 ${payload.step.index} 步失败 · ${payload.step.label}`);
        }
      } else if (payload?.runId === state.viewingRunId && payload.step?.status === 'running') {
        spawnQiTransferEffect(payload.step.line || 1, payload.step.label);
        updateLiveMirrorStep(`▶ 第 ${payload.step.index || ''} 步 · ${payload.step.label}`);
      }
      return;
    }
    if (type === 'explore:event') {
      handleExploreEvent(payload);
      return;
    }
    if (type === 'agentcli:event') {
      handleAgentCliEvent(payload);
      return;
    }
    if (type === 'device:lease') {
      loadDevices(false);
      if ($('view-devices')?.classList.contains('active')) loadDevicePool(false);
      return;
    }
    if (type === 'automation:updated') {
      loadAutomation();
      return;
    }
    if (type && type.startsWith('run:')) {
      if ($('view-devices')?.classList.contains('active')) loadDevicePool(false);
      if (type === 'run:started' && payload?.request?.flows?.[0]) {
        state.runningFlowPath = payload.request.flows[0];
        state.runningLineNo = 1;
        state.liveStepByFlow.delete(state.runningFlowPath);
        renderFlowTree();
        updateExecutionBeam();
        if (payload.device || payload.platform) {
          startLiveMirrorStream({
            platform: payload.platform || payload.request?.platform,
            device: payload.device || payload.request?.device || '',
          });
        }
      } else if (['run:passed', 'run:failed', 'run:error', 'run:canceled'].includes(type)) {
        state.runningFlowPath = null;
        state.runningLineNo = null;
        clearExecutionBeam();
        renderFlowTree();
      }
      loadRuns();
      loadStats();
      if (['run:passed', 'run:failed', 'run:error', 'run:canceled', 'run:deleted'].includes(type)) {
        loadProjects();
      }
      if (payload?.id && payload.id === state.viewingRunId) {
        if (type !== 'run:started' || !$('liveRunLog')) {
          showRun(payload.id);
        }
        if (type === 'run:passed') spawnPassCelebration();
      }
    }
  };
}

/* ══ 按钮事件绑定 ═════════════════════════════════════════════════ */
$('flowSearch').oninput = renderFlowTree;
$('selectAllFlowsBtn').onclick = () => {
  if (state.selectedFlows.size === state.flows.length) state.selectedFlows.clear();
  else state.flows.forEach((f) => state.selectedFlows.add(f.path));
  renderFlowTree();
};
$('runSelectedBtn').onclick = () => runFlows([...state.selectedFlows], `批量 (${state.selectedFlows.size})`);
$('runBtn').onclick = () => {
  if (!state.current) return toast('请先选择一个用例');
  runFlows([state.current]);
};
$('repeatRunBtn')?.addEventListener('click', () => {
  if (!state.current) return toast('请先选择一个用例');
  runFlows([state.current], `稳定性压测×3 · ${state.current.split('/').pop()}`, { repeat: 3 });
});
$('runCursorBtn').onclick = () => {
  const el = $('code');
  const lineNo = el.value.slice(0, el.selectionStart || 0).split('\n').length;
  runSingleLine(lineNo);
};
$('saveBtn').onclick = saveFlow;
$('validateBtn').onclick = () => validateNow(false);

$('newFlowBtn').onclick = () => startInlineCreate(null, 'file');

$('moreFlowBtn')?.addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (!state.current) return toast('请先选择一个用例');
  const r = ev.currentTarget.getBoundingClientRect();
  showContextMenu(r.left, r.bottom + 4, buildFileContextMenuItems(state.current));
});
$('currentPath')?.addEventListener('contextmenu', (ev) => {
  if (!state.current) return;
  ev.preventDefault();
  showContextMenu(ev.clientX, ev.clientY, buildFileContextMenuItems(state.current));
});


$('refreshDevicesBtn').onclick = () => loadDevices(true);
$('quickCloseBtn').onclick = () => runQuickCommand('close');
$('headerCancelBtn').onclick = () => state.activeRunId && cancelRun(state.activeRunId);
$('refreshRunsBtn').onclick = loadRuns;
$('runFilterStatus').onchange = loadRuns;
$('selectAllRunsBtn').onclick = () => {
  const deletable = state.runs.filter((r) => !['running', 'queued'].includes(r.status)).map((r) => r.id);
  if (deletable.length && deletable.every((id) => state.selectedRuns.has(id))) {
    state.selectedRuns.clear();
  } else {
    deletable.forEach((id) => state.selectedRuns.add(id));
  }
  loadRuns();
};
$('deleteSelectedRunsBtn').onclick = deleteSelectedRuns;
$('clearAllRunsBtn').onclick = clearAllRuns;
$('captureScreenBtn').onclick = captureScreen;
$('quickCmdRunBtn').onclick = () => runQuickCommand($('quickCmdInput').value);
$('quickCmdInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runQuickCommand($('quickCmdInput').value);
});
document.querySelectorAll('[data-qcmd]').forEach((b) => {
  b.onclick = () => runQuickCommand(b.dataset.qcmd);
});

$('agentCliBtn').onclick = () => openAgentCliModal({ defaultMode: 'free' });
$('aiExploreBtn').onclick = () => openAgentCliModal({ defaultMode: 'explore' });

$('freezeAiBtn').onclick = async () => {
  if (!state.current) return toast('请先选择一个用例');
  if (state.dirty) await saveFlow();
  try {
    const res = await api('/api/flows/freeze', jsonReq('POST', {
      flow: state.current,
      platform: $('optPlatform').value,
      apply: true,
    }));
    if (!res.replacedCount) {
      return toast('当前用例暂无已命中缓存的 ai "..." 步骤（先运行一次即可自动缓存）');
    }
    await openFlow(state.current);
    toast(`⚡ 已将 ${res.replacedCount} 条 ai 步骤固化为 0-token 确定性指令`);
  } catch (err) {
    toast('固化失败：' + err.message);
  }
};

$('compileNaturalBtn')?.addEventListener('click', async () => {
  if (!state.current) return toast('请先选择一个自然语言用例');
  if (state.dirty) await saveFlow();
  const defaultOut = state.current.replace(/\.(md|nl)$/i, '.ad');
  const targetPath = await uiPrompt('转换后的 .ad 脚本保存路径（已命中 AI 缓存的步骤将自动固化为确定性指令）：', defaultOut, {
    title: '📜 转换为确定性 .ad 脚本',
    selectBasename: true,
  });
  if (!targetPath) return;
  try {
    const res = await api('/api/flows/compile-natural', jsonReq('POST', {
      flow: state.current,
      platform: $('optPlatform').value,
      save: true,
      targetPath,
    }));
    await loadFlows();
    if (res.savedPath) await openFlow(res.savedPath);
    toast(`📜 已转换生成 ${res.savedPath || targetPath}（共 ${res.stepCount} 步${res.frozenCount ? `，含 ${res.frozenCount} 步缓存固化` : ''}）`);
  } catch (err) {
    toast('转换失败：' + err.message);
  }
});

$('aiGenFlowBtn').onclick = () => openAgentCliModal({ defaultMode: 'explore' });

$('matrixRunBtn').onclick = async () => {
  if (!state.current) return toast('请先选择一个用例');
  if (state.dirty) await saveFlow();
  const booted = (state.devices || []).filter((d) => d.booted && d.platform === $('optPlatform').value);
  if (booted.length < 2) {
    return toast(`当前平台仅检测到 ${booted.length} 台已启动设备，至少需要 2 台才能矩阵并行跑`);
  }
  const names = booted.map((d) => d.name);
  if (!(await uiConfirm(`即将在 ${names.length} 台设备上并行运行 ${state.current}：\n${names.join(' / ')}`, { title: '⚡ 多设备并行矩阵跑', okText: '开始并行运行' }))) return;
  try {
    const res = await api('/api/runs/matrix', jsonReq('POST', {
      flows: [state.current],
      devices: names,
      ...collectRunOptions(),
    }));
    toast(`已提交 ${res.runs.length} 台设备并行矩阵运行`);
    switchRightTab('history');
    loadRuns();
  } catch (err) {
    toast('矩阵运行失败：' + err.message);
  }
};

function checkHashRoute() {
  const m = location.hash.match(/^#run\/(.+)$/);
  if (m) {
    switchView('workbench');
    switchRightTab('result');
    showRun(decodeURIComponent(m[1]));
  }
}
window.addEventListener('hashchange', checkHashRoute);

nav.onProjectChange = () => {
  state.selectedRuns.clear();
  state.viewingRunId = null;
  $('runDetailBox')?.classList.add('hidden');
  if ($('runDetailBox')) $('runDetailBox').innerHTML = '';
  $('runDetailEmpty')?.classList.remove('hidden');
  loadRuns().then(() => loadDiffSelectors());
  loadStats();
  loadAutomation();
  loadProfiles();
  loadNotifications();
};

function initWorkbenchResizers() {
  const grid = document.querySelector('.workbench-grid');
  const leftHandle = $('resizerLeft');
  const rightHandle = $('resizerRight');
  if (!grid || !leftHandle || !rightHandle) return;

  const savedLeft = Number(localStorage.getItem('device_qa_wb_left'));
  const savedRight = Number(localStorage.getItem('device_qa_wb_right'));
  if (savedLeft >= 160 && savedLeft <= 600) grid.style.setProperty('--wb-left', `${savedLeft}px`);
  if (savedRight >= 260 && savedRight <= 1100) grid.style.setProperty('--wb-right', `${savedRight}px`);

  const bindDrag = (handle, side) => {
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      handle.classList.add('dragging');
      document.body.classList.add('resizing-panes');
      const rect = grid.getBoundingClientRect();

      const onMove = (ev) => {
        if (side === 'left') {
          const maxLeft = Math.min(540, rect.width - 560);
          const next = Math.round(Math.max(170, Math.min(maxLeft, ev.clientX - rect.left)));
          grid.style.setProperty('--wb-left', `${next}px`);
          localStorage.setItem('device_qa_wb_left', String(next));
        } else {
          const maxRight = Math.max(320, rect.width - 480);
          const next = Math.round(Math.max(260, Math.min(maxRight, rect.right - ev.clientX)));
          grid.style.setProperty('--wb-right', `${next}px`);
          localStorage.setItem('device_qa_wb_right', String(next));
        }
        requestAnimationFrame(updateExecutionBeam);
      };

      const onUp = () => {
        handle.classList.remove('dragging');
        document.body.classList.remove('resizing-panes');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    handle.addEventListener('dblclick', () => {
      if (side === 'left') {
        grid.style.removeProperty('--wb-left');
        localStorage.removeItem('device_qa_wb_left');
      } else {
        grid.style.removeProperty('--wb-right');
        localStorage.removeItem('device_qa_wb_right');
      }
      requestAnimationFrame(updateExecutionBeam);
    });
  };

  bindDrag(leftHandle, 'left');
  bindDrag(rightHandle, 'right');
}

/* ══ 初始化 ═══════════════════════════════════════════════════════ */
applyTheme();
initWorkbenchResizers();
applySavedRunPrefs();
updateExternalEditorBtnLabel();
renderChips();
renderGutter();
loadMeta();
loadDevices();
initDevicesViewUI();
loadDevicePool(false);
initProjectsUI();
loadProjects().finally(() => {
  loadFlows().catch(() => {});
  loadRuns();
  loadStats();
  loadAutomation();
  loadProfiles();
  loadNotifications();
});
$('optPlatform')?.addEventListener('change', () => startLiveMirrorStream());
$('deviceSelect')?.addEventListener('change', () => startLiveMirrorStream());
$('toggleMoreOptsBtn')?.addEventListener('click', () => {
  const box = $('runOptionsMore');
  if (!box) return;
  const open = box.classList.toggle('hidden');
  $('toggleMoreOptsBtn').classList.toggle('active', !open);
});
$('advRunMenuBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  $('advRunMenu')?.classList.toggle('hidden');
});
document.addEventListener('click', () => {
  $('advRunMenu')?.classList.add('hidden');
});
loadAgentCliProvidersUI();
initLiveMirror();
connectEvents();
checkHashRoute();
setInterval(loadRuns, 6000);
