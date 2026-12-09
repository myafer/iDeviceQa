import { $, esc, api, jsonReq, toast, fmtMs, uiConfirm } from './core.js';
import { loadFlows } from './flows.js';
import { openFlow } from './editor.js';

let activeSessionId = null;
let running = false;
let lastExploreHistory = [];
let lastScriptLines = [];
let lastFindings = [];
let lastFindingsMarkdown = '';

function setRunningUI(isRunning) {
  running = isRunning;
  $('exploreStartBtn').disabled = isRunning;
  $('exploreStopBtn').classList.toggle('hidden', !isRunning);
  if (isRunning) {
    $('exploreResumeBtn').classList.add('hidden');
    $('exploreResumeBar').classList.add('hidden');
  }
  $('exploreGoalInput').disabled = isRunning;
  $('exploreAppIdInput').disabled = isRunning;
  $('exploreModeSelect').disabled = isRunning;
  $('explorePersonaSelect').disabled = isRunning;
  $('exploreMaxSteps').disabled = isRunning;
}

function renderFindingsList() {
  const wrap = $('exploreFindingsWrap');
  const list = $('exploreFindingsList');
  if (!wrap || !list) return;
  wrap.classList.toggle('hidden', lastFindings.length === 0);
  $('exploreFindingsTitle').textContent = `🐛 发现的缺陷与隐患 (${lastFindings.length})`;
  const sevCls = { blocker: 'failed', major: 'failed', minor: 'queued', cosmetic: 'canceled' };
  list.innerHTML = lastFindings
    .map(
      (f) => `<div style="padding:6px 8px;border-radius:7px;border:1px solid var(--border);background:var(--panel);font-size:12px">
        <div class="row between" style="margin-bottom:2px">
          <div class="row gap-xs"><span class="badge ${sevCls[f.severity] || 'queued'}">${esc(f.severity)}</span><strong>${esc(f.title)}</strong></div>
          ${f.step ? `<span class="small muted">#${f.step}</span>` : ''}
        </div>
        ${f.actual ? `<div class="small muted">实际：${esc(f.actual)}</div>` : ''}
        ${f.expected ? `<div class="small muted">预期：${esc(f.expected)}</div>` : ''}
      </div>`,
    )
    .join('');
}

function setResumeUI(canResume) {
  $('exploreResumeBtn').classList.toggle('hidden', !canResume);
  $('exploreResumeBar').classList.toggle('hidden', !canResume);
}

function appendTimelineItem(item) {
  const box = $('exploreTimeline');
  if (box.dataset.empty === '1') {
    box.innerHTML = '';
    box.dataset.empty = '0';
  }
  const el = document.createElement('div');
  el.style.cssText = `padding:7px 9px;border-radius:8px;border:1px solid ${item.ok ? 'var(--border)' : 'rgba(239,68,68,.45)'};background:var(--panel);font-size:12px`;
  const icon = item.command === 'done' ? '🎉' : item.ok ? '✅' : '❌';
  el.innerHTML = `
    <div class="row between" style="margin-bottom:3px">
      <span class="mono" style="font-weight:600">${icon} #${item.step} · ${esc(item.line)}</span>
      <span class="small muted">${fmtMs(item.durationMs)}</span>
    </div>
    ${item.thought ? `<div class="small muted">💭 ${esc(item.thought)}</div>` : ''}
    ${item.error ? `<div class="small" style="color:var(--fail);margin-top:2px">⚠ ${esc(item.error)}</div>` : ''}
  `;
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
}

export async function openExploreModal() {
  $('exploreModal').classList.remove('hidden');
  // 自动填充已有用例里用过的 App Bundle ID 建议
  try {
    const res = await api('/api/ai/explore/app-hints');
    const dl = $('exploreAppHints');
    dl.innerHTML = '';
    for (const id of res.appIds || []) {
      const opt = document.createElement('option');
      opt.value = id;
      dl.appendChild(opt);
    }
  } catch {
    /* ignore */
  }
  setTimeout(() => $('exploreGoalInput').focus(), 40);
}

export async function closeExploreModal() {
  if (running && activeSessionId) {
    if (!(await uiConfirm('探索正在进行中，关闭将同时停止探索，确定吗？', { title: '⚠️ 停止探索', okText: '停止并关闭', danger: true }))) return;
    stopExplore();
  }
  $('exploreModal').classList.add('hidden');
}

async function startExplore({ resume = false } = {}) {
  const goal = $('exploreGoalInput').value.trim();
  if (!goal) {
    toast('请先填写测试目标');
    $('exploreGoalInput').focus();
    return;
  }
  const appId = $('exploreAppIdInput').value.trim();
  const mode = $('exploreModeSelect')?.value || 'script';
  const personaId = $('explorePersonaSelect')?.value || 'standard';
  const maxSteps = Number($('exploreMaxSteps').value) || 0;
  const includeAssert = $('exploreIncludeAssert').checked;
  const guidance = resume ? $('exploreGuidanceInput').value.trim() : '';

  if (!resume) {
    lastExploreHistory = [];
    lastScriptLines = [];
    lastFindings = [];
    lastFindingsMarkdown = '';
    renderFindingsList();
    const tl = $('exploreTimeline');
    tl.innerHTML = '<div class="small muted">正在连接设备启动探索…</div>';
    tl.dataset.empty = '1';
    $('exploreLiveImg').classList.add('hidden');
    $('exploreLiveEmpty').classList.remove('hidden');
    $('exploreScreenMeta').textContent = '抓屏中…';
    $('exploreScriptBox').value = `# 闭环探索自动固化脚本\n# 目标：${goal}\n`;
    $('exploreSaveBtn').disabled = true;
    $('exploreCopyBtn').disabled = true;
  } else {
    $('exploreGuidanceInput').value = '';
    if (guidance) {
      appendTimelineItem({
        step: lastExploreHistory.length + 1,
        line: `# 补充指引：${guidance}`,
        command: 'guidance',
        thought: '已注入用户补充指引，继续从当前真机画面探索…',
        ok: true,
        durationMs: 0,
      });
    }
  }

  $('exploreLiveStatus').textContent = resume ? '接着当前画面继续探索…' : '启动中…';
  $('exploreStatusBadge').textContent = '探索进行中（可随时点停止）';
  setRunningUI(true);

  try {
    const res = await api('/api/ai/explore/start', jsonReq('POST', {
      goal,
      appId,
      mode,
      personaId,
      platform: $('optPlatform').value,
      device: $('deviceSelect').value || null,
      maxSteps,
      includeAssert,
      resumeHistory: resume ? lastExploreHistory : null,
      resumeScriptLines: resume ? lastScriptLines : null,
      guidance,
    }));
    activeSessionId = res.sessionId;
  } catch (err) {
    setRunningUI(false);
    setResumeUI(resume && lastExploreHistory.length > 0);
    $('exploreStatusBadge').textContent = '启动失败';
    $('exploreLiveStatus').textContent = err.message;
    toast('启动探索失败：' + err.message);
  }
}

async function stopExplore() {
  if (!activeSessionId) return;
  const stoppingId = activeSessionId;
  $('exploreLiveStatus').textContent = '正在停止并保留当前现场…';
  try {
    await api(`/api/ai/explore/${encodeURIComponent(stoppingId)}/stop`, jsonReq('POST', {}));
  } catch {
    /* ignore */
  }
  // 若底层子进程卡在重型抓屏里迟迟未回 done，2.5s 后自动解锁 UI 并亮起「继续探索」
  setTimeout(() => {
    if (running && activeSessionId === stoppingId) {
      setRunningUI(false);
      activeSessionId = null;
      $('exploreStatusBadge').textContent = '已停止（已保留现场，可继续探索）';
      $('exploreLiveStatus').textContent = '■ 已暂停（可继续探索）';
      setResumeUI(true);
    }
  }, 2500);
}

export function handleExploreEvent(ev) {
  if (!ev || (activeSessionId && ev.sessionId !== activeSessionId)) return;

  if (ev.type === 'status') {
    $('exploreLiveStatus').textContent = ev.message || '';
  } else if (ev.type === 'screen') {
    if (ev.image) {
      $('exploreLiveImg').src = ev.image;
      $('exploreLiveImg').classList.remove('hidden');
      $('exploreLiveEmpty').classList.add('hidden');
    }
    const stepText = ev.maxSteps ? `第 ${ev.stepIndex}/${ev.maxSteps} 步` : `第 ${ev.stepIndex} 步`;
    const vpText = ev.viewport?.width ? ` · ${ev.viewport.width}×${ev.viewport.height}pt` : '';
    $('exploreScreenMeta').textContent = `${stepText}${vpText} · ${ev.elementCount ?? 0} 控件`;
  } else if (ev.type === 'finding' && ev.finding) {
    lastFindings.push(ev.finding);
    renderFindingsList();
  } else if (ev.type === 'step' && ev.item) {
    appendTimelineItem(ev.item);
    lastExploreHistory.push(ev.item);
    if (Array.isArray(ev.scriptLines)) {
      lastScriptLines = [...ev.scriptLines];
      $('exploreScriptBox').value = `${ev.scriptLines.join('\n')}\n`;
      $('exploreSaveBtn').disabled = false;
      $('exploreCopyBtn').disabled = false;
    }
  } else if (ev.type === 'done' && ev.result) {
    setRunningUI(false);
    activeSessionId = null;
    const r = ev.result;
    lastExploreHistory = Array.isArray(r.steps) ? r.steps : lastExploreHistory;
    lastScriptLines = Array.isArray(r.scriptLines) ? r.scriptLines : lastScriptLines;
    if (Array.isArray(r.findings)) {
      lastFindings = r.findings;
      renderFindingsList();
    }
    lastFindingsMarkdown = r.findingsMarkdown || '';
    $('exploreScriptBox').value = r.script || '';
    $('exploreSavePath').value = r.suggestedName || `explore/ai-${Date.now().toString(36)}.ad`;
    $('exploreStatusBadge').textContent = r.notes || '探索完成';
    $('exploreLiveStatus').textContent = r.status === 'done' ? '🎉 目标已达成' : r.status === 'canceled' ? '■ 已暂停（可继续探索）' : `⏸ 已暂停 (${r.status})`;
    $('exploreSaveBtn').disabled = !String(r.script || '').trim();
    $('exploreCopyBtn').disabled = !String(r.script || '').trim();
    setResumeUI(r.status !== 'done');
    toast(`🧭 ${r.notes || '探索完成'}`);
  } else if (ev.type === 'error') {
    setRunningUI(false);
    activeSessionId = null;
    setResumeUI(true);
    $('exploreStatusBadge').textContent = '探索出错（已保留现场，可继续探索）';
    $('exploreLiveStatus').textContent = ev.message || '未知错误';
    toast('探索出错：' + (ev.message || '未知错误'));
  }
}

// 绑定弹窗内所有交互
$('exploreStartBtn').onclick = () => startExplore({ resume: false });
$('exploreResumeBtn').onclick = () => startExplore({ resume: true });
$('exploreResumeBarBtn').onclick = () => startExplore({ resume: true });
$('exploreGuidanceInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !running) startExplore({ resume: true });
});
$('exploreStopBtn').onclick = stopExplore;
$('exploreCloseBtn').onclick = closeExploreModal;
$('exploreModalBg').onclick = closeExploreModal;
$('exploreGoalInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !running) startExplore();
});
$('explorePresets').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-preset]');
  if (!btn || running) return;
  $('exploreGoalInput').value = btn.dataset.preset;
  $('exploreGoalInput').focus();
});
$('exploreCopyBtn').onclick = async () => {
  const txt = $('exploreScriptBox').value;
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    toast('已复制固化脚本到剪贴板');
  } catch {
    toast('复制失败，请手动全选复制');
  }
};
$('exploreCopyFindingsBtn')?.addEventListener('click', async () => {
  const md =
    lastFindingsMarkdown ||
    lastFindings.map((f, i) => `${i + 1}. [${f.severity}] ${f.title}\n- 实际：${f.actual}\n- 预期：${f.expected}`).join('\n\n');
  if (!md) return toast('暂无缺陷报告可复制');
  try {
    await navigator.clipboard.writeText(md);
    toast('🐛 已复制 Markdown 缺陷报告到剪贴板');
  } catch {
    toast('复制失败');
  }
});
$('exploreSaveBtn').onclick = async () => {
  const content = $('exploreScriptBox').value.trim();
  if (!content) return toast('脚本为空');
  let p = $('exploreSavePath').value.trim() || `explore/ai-${Date.now().toString(36)}.ad`;
  if (!/\.(ad|ya?ml)$/i.test(p)) p += '.ad';
  try {
    await api('/api/flows/' + encodeURIComponent(p), jsonReq('PUT', { content: `${content}\n` }));
    await loadFlows();
    await openFlow(p);
    $('exploreModal').classList.add('hidden');
    toast(`🧭 已保存并打开 ${p}`);
  } catch (err) {
    toast('保存失败：' + err.message);
  }
};
