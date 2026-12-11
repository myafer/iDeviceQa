import { $, esc, api, jsonReq, toast, nav, uiConfirm } from './core.js';
import { loadFlows } from './flows.js';
import { getActiveProject, loadProjects } from './projects.js';

let activeCliSessionId = null;
let cliRunning = false;
let cliConfig = { defaultProvider: '', defaultModels: {} };
let cliProviders = [];
let cliStartedAtMs = 0;
let cliElapsedTimer = null;
let cliTaskMeta = { providerName: '', model: '', goal: '' };
let cliLastOutcome = null; // null | { state: 'done'|'failed'|'canceled', summary: string }

function fmtElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function isModalHidden() {
  return $('agentCliModal')?.classList.contains('hidden');
}

function updateFloatingDock() {
  const dock = $('agentCliDock');
  if (!dock) return;
  const hiddenModal = isModalHidden();

  if (cliRunning && hiddenModal) {
    dock.classList.remove('hidden', 'is-done', 'is-failed');
    dock.classList.add('is-running');
    const elapsed = cliStartedAtMs ? fmtElapsed(Date.now() - cliStartedAtMs) : '00:00';
    $('agentCliDockTitle').textContent = `⚡ Agent 后台运行中 · ${cliTaskMeta.providerName || 'CLI'} (${elapsed})`;
    $('agentCliDockSub').textContent = cliTaskMeta.goal || '正在执行任务，可自由操作其他页面';
    $('agentCliDockExpandBtn').textContent = '展开';
    $('agentCliDockStopBtn')?.classList.remove('hidden');
    $('agentCliDockDismissBtn')?.classList.add('hidden');
    return;
  }

  if (!cliRunning && cliLastOutcome && hiddenModal) {
    dock.classList.remove('hidden', 'is-running', 'is-done', 'is-failed');
    dock.classList.add(cliLastOutcome.state === 'done' ? 'is-done' : cliLastOutcome.state === 'failed' ? 'is-failed' : 'is-done');
    $('agentCliDockTitle').textContent = cliLastOutcome.title;
    $('agentCliDockSub').textContent = cliLastOutcome.sub;
    $('agentCliDockExpandBtn').textContent = '查看日志';
    $('agentCliDockStopBtn')?.classList.add('hidden');
    $('agentCliDockDismissBtn')?.classList.remove('hidden');
    return;
  }

  dock.classList.add('hidden');
}

function setCliRunningUI(isRunning) {
  cliRunning = isRunning;
  if ($('agentCliStartBtn')) $('agentCliStartBtn').disabled = isRunning;
  $('agentCliStopBtn')?.classList.toggle('hidden', !isRunning);
  $('agentCliMinimizeBtn')?.classList.toggle('hidden', !isRunning);
  if ($('agentCliModeSelect')) $('agentCliModeSelect').disabled = isRunning;
  if ($('agentCliGoal')) $('agentCliGoal').disabled = isRunning;
  if (isRunning) {
    cliStartedAtMs = Date.now();
    cliLastOutcome = null;
    clearInterval(cliElapsedTimer);
    cliElapsedTimer = setInterval(updateFloatingDock, 1000);
  } else {
    clearInterval(cliElapsedTimer);
    cliElapsedTimer = null;
  }
  updateFloatingDock();
}

function getGlobalAgentSelection() {
  const preferred =
    (cliConfig.defaultProvider && cliProviders.find((p) => p.id === cliConfig.defaultProvider && p.available)) ||
    cliProviders.find((p) => p.available) ||
    cliProviders[0] ||
    { id: cliConfig.defaultProvider || 'claude', name: cliConfig.defaultProvider || 'Claude Code' };
  const model = cliConfig.defaultModels?.[preferred.id] || '';
  return { provider: preferred.id, providerName: preferred.name, model };
}

function populateSelectModels(sel, providerId, selectedModel = '') {
  if (!sel) return;
  const prov = cliProviders.find((p) => p.id === providerId);
  const models = prov?.models || [{ id: '', label: '默认（跟随 CLI 配置）' }];
  sel.innerHTML = '';
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label || m.id || '默认';
    sel.appendChild(opt);
  }
  const target = selectedModel ?? '';
  if (target && !models.some((m) => m.id === target)) {
    const customOpt = document.createElement('option');
    customOpt.value = target;
    customOpt.textContent = `${target}（已保存）`;
    sel.appendChild(customOpt);
  }
  sel.value = target;
}

function syncWorkbenchAndSettingsAgentUI() {
  const { provider, providerName, model } = getGlobalAgentSelection();
  const labelText = `⚡ 全局 Agent：${providerName}${model ? ` · ${model}` : ' · 默认模型'}`;

  const pill = $('workbenchAgentPill');
  if (pill) pill.textContent = `${labelText} ⚙`;

  const modalLabel = $('agentCliActiveGlobalLabel');
  if (modalLabel) modalLabel.textContent = labelText;

  const setProv = $('settingsAgentProvider');
  if (setProv) {
    if (cliProviders.length) {
      setProv.innerHTML = '';
      for (const p of cliProviders) {
        const opt = document.createElement('option');
        opt.value = p.id;
        const ver = p.version ? ` (${p.version.slice(0, 24)})` : ' (未安装)';
        opt.textContent = `${p.available ? '✅' : '⚪'} ${p.name}${ver}`;
        opt.disabled = !p.available && p.id !== provider;
        setProv.appendChild(opt);
      }
    }
    setProv.value = provider;
    populateSelectModels($('settingsAgentModel'), provider, cliConfig.defaultModels?.[provider] || '');
  }
  const rtSel = $('settingsAgentRuntimeMode');
  if (rtSel) {
    rtSel.value = cliConfig.runtimeMode || 'auto';
  }
}

export async function loadAgentCliProvidersUI() {
  try {
    const provRes = await api('/api/agent-cli/providers');
    cliProviders = provRes.providers || [];
    cliConfig = provRes.config || { defaultProvider: '', defaultModels: {} };
    syncWorkbenchAndSettingsAgentUI();
  } catch {
    /* ignore */
  }
}

function appendCliLog(kind, text) {
  const pre = $('agentCliLog');
  if (!pre) return;
  const span = document.createElement('span');
  if (kind === 'tool') span.style.color = '#60a5fa';
  else if (kind === 'stderr') span.style.color = '#f87171';
  else if (kind === 'result') span.style.color = '#34d399';
  else span.style.color = '#e2e8f0';
  span.textContent = text;
  pre.appendChild(span);
  pre.scrollTop = pre.scrollHeight;
}

export async function openAgentCliModal({ defaultMode = null, goal = null, autoStart = false } = {}) {
  $('agentCliModal').classList.remove('hidden');
  if (!cliRunning) cliLastOutcome = null;
  updateFloatingDock();
  const activeProj = getActiveProject();
  if (activeProj && !cliRunning) {
    if (activeProj.appIds?.[0]) $('agentCliAppId').value = activeProj.appIds[0];
    if (activeProj.repoPath) $('agentCliCwd').value = activeProj.repoPath;
    if ($('agentCliProjHint')) {
      $('agentCliProjHint').textContent = `📁 项目：${activeProj.name}（${activeProj.memoryCount || 0} 条记忆${activeProj.repoPath ? ' · 已关联源码' : ''}）`;
    }
  } else if ($('agentCliProjHint')) {
    $('agentCliProjHint').textContent = '未选择项目（顶栏可切换项目以注入源码与进化记忆）';
  }
  if (defaultMode && !cliRunning && $('agentCliModeSelect')) {
    $('agentCliModeSelect').value = defaultMode;
  }
  if (goal && !cliRunning && $('agentCliGoal')) {
    $('agentCliGoal').value = goal;
  }

  try {
    const [provRes, hintsRes] = await Promise.all([
      api('/api/agent-cli/providers'),
      api('/api/ai/explore/app-hints').catch(() => ({ appIds: [] })),
    ]);
    cliProviders = provRes.providers || [];
    cliConfig = provRes.config || { defaultProvider: '', defaultModels: {} };
    syncWorkbenchAndSettingsAgentUI();

    const dl = $('exploreAppHints');
    if (dl && (hintsRes.appIds || []).length && !dl.children.length) {
      for (const id of hintsRes.appIds) {
        const opt = document.createElement('option');
        opt.value = id;
        dl.appendChild(opt);
      }
    }
  } catch {
    /* ignore */
  }

  if (autoStart && !cliRunning && $('agentCliGoal')?.value.trim()) {
    startAgentCli();
  } else {
    setTimeout(() => $('agentCliGoal')?.focus(), 40);
  }
}

export function minimizeAgentCliToBackground() {
  $('agentCliModal')?.classList.add('hidden');
  updateFloatingDock();
  if (cliRunning) {
    toast('⚡ Agent CLI 已转入后台运行，可在右下角随时查看进度');
  }
}

export async function closeAgentCliModal() {
  if (cliRunning && activeCliSessionId) {
    // 运行中关闭窗口默认转入后台继续跑，不打断任务（如需中止可点「停止」）
    minimizeAgentCliToBackground();
    return;
  }
  $('agentCliModal').classList.add('hidden');
  updateFloatingDock();
}

async function startAgentCli() {
  const goal = $('agentCliGoal').value.trim();
  if (!goal) {
    toast('请先填写任务指令');
    $('agentCliGoal').focus();
    return;
  }
  if (!cliProviders.length) await loadAgentCliProvidersUI();
  const { provider, providerName, model } = getGlobalAgentSelection();
  const mode = $('agentCliModeSelect').value;
  const activeProj = getActiveProject();
  const appId = $('agentCliAppId').value.trim() || activeProj?.appIds?.[0] || '';
  const cwd = $('agentCliCwd').value.trim();

  cliTaskMeta = { providerName, model, goal };
  $('agentCliLog').innerHTML = '';
  appendCliLog(
    'tool',
    `⚡ 正在拉起全局 Agent：${providerName}${model ? ` (${model})` : ''} · 已挂载 device-qa MCP${activeProj ? ` + 项目「${activeProj.name}」记忆与源码` : ''}\n`,
  );
  $('agentCliStatusBadge').textContent = `运行中（${providerName}${model ? ` · ${model}` : ''}）…`;
  setCliRunningUI(true);

  try {
    const res = await api('/api/agent-cli/run', jsonReq('POST', {
      provider,
      mode,
      goal,
      appId,
      projectId: activeProj?.id || null,
      cwd: cwd || null,
      model,
      platform: $('optPlatform').value,
      device: $('deviceSelect').value || null,
    }));
    activeCliSessionId = res.sessionId;
  } catch (err) {
    setCliRunningUI(false);
    $('agentCliStatusBadge').textContent = '启动失败';
    appendCliLog('stderr', `启动失败：${err.message}\n`);
    toast('启动 Agent CLI 失败：' + err.message);
  }
}

async function stopAgentCli() {
  if (!activeCliSessionId) return;
  try {
    await api(`/api/agent-cli/${encodeURIComponent(activeCliSessionId)}/stop`, jsonReq('POST', {}));
    appendCliLog('stderr', '\n■ 已发送中止信号…\n');
  } catch {
    /* ignore */
  }
}

export function handleAgentCliEvent(ev) {
  if (!ev || (activeCliSessionId && ev.sessionId !== activeCliSessionId)) return;
  if (ev.type === 'log') {
    appendCliLog(ev.kind || 'stdout', ev.text || '');
  } else if (ev.type === 'done') {
    const ok = ev.state === 'done';
    const memNote = ev.learnedCount ? ` · 🧠 沉淀 ${ev.learnedCount} 条新记忆` : '';
    const statusText = ok
      ? `✅ 任务完成（退出码 ${ev.exitCode ?? 0}${memNote}）`
      : ev.state === 'canceled'
        ? '■ 已手动中止'
        : `❌ 异常结束（退出码 ${ev.exitCode ?? '?'}）`;
    cliLastOutcome = {
      state: ok ? 'done' : ev.state === 'canceled' ? 'canceled' : 'failed',
      title: ok
        ? `✅ Agent 任务已完成${memNote}`
        : ev.state === 'canceled'
          ? '■ Agent 任务已中止'
          : `❌ Agent 任务异常结束（退出码 ${ev.exitCode ?? '?'}）`,
      sub: `${cliTaskMeta.providerName || 'Agent'} · ${cliTaskMeta.goal || '点击查看完整日志'}`,
    };
    activeCliSessionId = null;
    setCliRunningUI(false);
    $('agentCliStatusBadge').textContent = statusText;
    if (ok) {
      loadFlows();
      if (ev.learnedCount) loadProjects();
      toast(`⚡ Agent CLI 任务完成${memNote}`);
    } else if (isModalHidden()) {
      toast(cliLastOutcome.title);
    }
  }
}

$('agentCliStartBtn')?.addEventListener('click', startAgentCli);
$('agentCliStopBtn')?.addEventListener('click', stopAgentCli);
$('agentCliMinimizeBtn')?.addEventListener('click', minimizeAgentCliToBackground);
$('agentCliCloseBtn')?.addEventListener('click', closeAgentCliModal);
$('agentCliModalBg')?.addEventListener('click', closeAgentCliModal);
$('agentCliDockOpenArea')?.addEventListener('click', () => openAgentCliModal());
$('agentCliDockExpandBtn')?.addEventListener('click', () => openAgentCliModal());
$('agentCliDockStopBtn')?.addEventListener('click', stopAgentCli);
$('agentCliDockDismissBtn')?.addEventListener('click', () => {
  cliLastOutcome = null;
  updateFloatingDock();
});
$('agentCliGotoSettingsBtn')?.addEventListener('click', () => {
  $('agentCliModal')?.classList.add('hidden');
  nav.switchView?.('settings');
});
$('workbenchAgentPill')?.addEventListener('click', () => nav.switchView?.('settings'));
$('settingsOpenAgentCliBtn')?.addEventListener('click', () => openAgentCliModal());
$('settingsAgentProvider')?.addEventListener('change', () => {
  const prov = $('settingsAgentProvider').value;
  populateSelectModels($('settingsAgentModel'), prov, cliConfig.defaultModels?.[prov] || '');
});
$('saveSettingsAgentBtn')?.addEventListener('click', async () => {
  const provider = $('settingsAgentProvider').value;
  const model = $('settingsAgentModel').value;
  const runtimeMode = $('settingsAgentRuntimeMode')?.value || 'auto';
  try {
    const res = await api('/api/agent-cli/config', jsonReq('PUT', {
      defaultProvider: provider,
      defaultModels: { [provider]: model },
      runtimeMode,
    }));
    cliConfig = res.config || cliConfig;
    syncWorkbenchAndSettingsAgentUI();
    const modeLabel = runtimeMode === 'agent' ? ' · 常驻 Agent 运行时' : runtimeMode === 'api' ? ' · 仅视觉 API' : ' · 自动切换';
    toast(`💾 全局默认 Agent 已保存：${provider}${model ? `（${model}）` : '（默认模型）'}${modeLabel}`);
  } catch (err) {
    toast('保存失败：' + err.message);
  }
});
$('agentCliClearLogBtn')?.addEventListener('click', () => {
  cliTaskMeta = { providerName, model, goal };
  $('agentCliLog').innerHTML = '';
});
$('agentCliGoal')?.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !cliRunning) startAgentCli();
});
