import {
  $, state, esc, fmtMs, fmtTime, dayKey, dayLabel, fmtClock,
  badge, notice, toast, api, jsonReq, copyText, isQiFxEnabled, switchRightTab, nav,
  uiConfirm, uiPrompt,
} from "./core.js";
import { openFlow, openRepairModal, renderGutter, saveFlow, updateExecutionBeam } from "./editor.js";
import { loadStats } from "./views.js";
import { openAgentCliModal } from "./agent-cli.js";

/* ══ 提交运行 & 运行列表 & 运行详情（视频+胶片+实时日志） ═══════════ */
export function collectRunOptions() {
  return {
    projectId: state.currentProjectId || null,
    platform: $('optPlatform').value,
    engine: $('optEngine').value,
    device: $('deviceSelect').value || null,
    profileId: $('optProfile')?.value || null,
    screenshotMode: $('optScreenshots').value,
    aiHeal: $('optAiHeal').checked,
    continueOnError: $('optContinueOnError').checked,
    cleanLaunch: $('optCleanLaunch') ? $('optCleanLaunch').checked : true,
    recordVideo: $('optRecordVideo').checked,
    keepVideoOnPass: $('optKeepVideo').checked,
    retries: Number($('optRetries').value) || 0,
  };
}

export async function runFlows(flows, label, extraOpts = {}) {
  if (!flows.length) return;
  if (state.current && state.dirty && flows.includes(state.current)) await saveFlow();
  state.lineStatus.clear();
  renderGutter();
  try {
    const data = await api('/api/runs', jsonReq('POST', {
      flows,
      label: label || null,
      trigger: 'manual',
      ...collectRunOptions(),
      ...extraOpts,
    }));
    toast(`已提交运行 ${data.run.id}`);
    switchRightTab('result');
    await loadRuns();
    showRun(data.run.id);
  } catch (err) {
    $('editorStatus').innerHTML = notice('fail', '提交运行失败：' + err.message);
  }
}


export function updateRunSelectionUI() {
  // 清理已不存在的选中项
  const validIds = new Set(state.runs.filter((r) => !['running', 'queued'].includes(r.status)).map((r) => r.id));
  for (const id of [...state.selectedRuns]) {
    if (!validIds.has(id)) state.selectedRuns.delete(id);
  }
  const n = state.selectedRuns.size;
  const delBtn = $('deleteSelectedRunsBtn');
  if (delBtn) {
    delBtn.textContent = `删选中(${n})`;
    delBtn.disabled = n === 0;
  }
  const clearBtn = $('clearAllRunsBtn');
  if (clearBtn) clearBtn.disabled = validIds.size === 0;
}

export function clearViewingRunIfDeleted(deletedIds) {
  if (state.viewingRunId && deletedIds.includes(state.viewingRunId)) {
    state.viewingRunId = null;
    $('runDetailBox').classList.add('hidden');
    $('runDetailBox').innerHTML = '';
    $('runDetailEmpty').classList.remove('hidden');
  }
}

export async function deleteSingleRun(id) {
  if (!(await uiConfirm(`确定删除运行记录 ${id}？（含日志与截图/视频产物）`, { title: '🗑 删除运行记录' }))) return;
  try {
    await api(`/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.selectedRuns.delete(id);
    clearViewingRunIfDeleted([id]);
    toast('已删除运行记录');
    loadRuns();
    loadStats();
  } catch (err) {
    toast('删除失败：' + err.message);
  }
}

export async function deleteSelectedRuns() {
  const ids = [...state.selectedRuns];
  if (!ids.length) return;
  if (!(await uiConfirm(`确定删除选中的 ${ids.length} 条运行记录？`, { title: '🗑 批量删除运行记录' }))) return;
  try {
    const res = await api('/api/runs/batch-delete', jsonReq('POST', { ids }));
    for (const id of res.deleted || []) state.selectedRuns.delete(id);
    clearViewingRunIfDeleted(res.deleted || []);
    toast(`已删除 ${(res.deleted || []).length} 条记录`);
    loadRuns();
    loadStats();
  } catch (err) {
    toast('批量删除失败：' + err.message);
  }
}

export async function clearAllRuns() {
  const activeProj = state.currentProjectId
    ? (state.projects || []).find((p) => p.id === state.currentProjectId)
    : null;
  const scopeLabel = activeProj ? `项目「${activeProj.name}」的` : '全部';
  if (!(await uiConfirm(`确定清空${scopeLabel}已结束运行记录（含日志、截图和录屏）？`, { title: '🗑 清空运行记录', okText: '确认清空' }))) return;
  try {
    const qs = state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : '';
    const res = await api('/api/runs' + qs, { method: 'DELETE' });
    state.selectedRuns.clear();
    clearViewingRunIfDeleted(res.deleted || []);
    toast(`已清空 ${(res.deleted || []).length} 条记录`);
    loadRuns();
    loadStats();
  } catch (err) {
    toast('清空失败：' + err.message);
  }
}

export async function loadRuns() {
  try {
    const statusFilter = $('runFilterStatus').value;
    const params = new URLSearchParams({ limit: '100' });
    if (statusFilter) params.set('status', statusFilter);
    if (state.currentProjectId) params.set('projectId', state.currentProjectId);
    const data = await api('/api/runs?' + params.toString());
    state.runs = data.runs || [];

    if (data.runner) {
      const busy = data.runner.running;
      state.activeRunId = data.runner.active || null;
      $('stateDot').className = `dot ${busy ? 'busy' : 'on'}`;
      $('runnerLine').textContent = busy
        ? `运行中 ${data.runner.active.slice(-8)}${data.runner.queued.length ? ` · 排队 ${data.runner.queued.length}` : ''}`
        : `空闲${data.runner.queued.length ? ` · 排队 ${data.runner.queued.length}` : ''}`;
      $('headerCancelBtn').classList.toggle('hidden', !busy);
    }

    updateRunSelectionUI();

    const box = $('runList');
    if (!state.runs.length) {
      box.innerHTML = '<div class="empty-state small">暂无运行记录</div>';
      return;
    }

    // 按天分组（保持倒序）
    const groups = new Map();
    for (const r of state.runs) {
      const k = dayKey(r.createdAt);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }

    box.innerHTML = '';
    for (const [dateKey, items] of groups.entries()) {
      const grp = document.createElement('div');
      grp.className = 'run-day-group';

      const deletableIds = items.filter((r) => !['running', 'queued'].includes(r.status)).map((r) => r.id);
      const allDaySelected = deletableIds.length > 0 && deletableIds.every((id) => state.selectedRuns.has(id));

      const head = document.createElement('div');
      head.className = 'run-day-head';
      const lbl = document.createElement('label');
      const dayCb = document.createElement('input');
      dayCb.type = 'checkbox';
      dayCb.checked = allDaySelected;
      dayCb.disabled = deletableIds.length === 0;
      dayCb.onchange = () => {
        if (dayCb.checked) deletableIds.forEach((id) => state.selectedRuns.add(id));
        else deletableIds.forEach((id) => state.selectedRuns.delete(id));
        loadRuns();
      };
      lbl.append(dayCb, document.createTextNode(`${dayLabel(dateKey)} (${items.length})`));
      head.appendChild(lbl);
      grp.appendChild(head);

      for (const r of items) {
        const isActive = r.status === 'running' || r.status === 'queued';
        const el = document.createElement('div');
        el.className = `run-item${state.viewingRunId === r.id ? ' active' : ''}`;

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.disabled = isActive;
        cb.checked = state.selectedRuns.has(r.id);
        cb.onclick = (ev) => {
          ev.stopPropagation();
          if (cb.checked) state.selectedRuns.add(r.id);
          else state.selectedRuns.delete(r.id);
          updateRunSelectionUI();
        };

        const trig = r.request?.trigger || 'manual';
        const trigLabel = trig === 'schedule' ? '定时' : trig === 'watch' ? '监听' : trig === 'mcp' ? 'MCP' : '手动';
        const actorName = r.triggeredBy || r.request?.triggeredBy || '';
        const actorPart = actorName && actorName !== 'local' ? ` · 👤 ${esc(actorName)}` : '';
        const title = r.request?.label || (r.request?.flows || []).map((f) => f.split('/').pop()).join(', ');

        const main = document.createElement('div');
        main.style.cssText = 'flex:1; min-width:0; display:flex; align-items:center; gap:7px';
        main.innerHTML = `
          ${badge(r.status)}
          <div style="flex:1; min-width:0">
            <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550">${esc(title)}</div>
            <div class="small muted">${esc(trigLabel)}${actorPart} · ${fmtClock(r.createdAt)} · ${fmtMs(r.durationMs)}</div>
          </div>`;

        el.append(cb, main);

        if (!isActive) {
          const delBtn = document.createElement('button');
          delBtn.className = 'run-del-btn';
          delBtn.textContent = '✕';
          delBtn.title = '删除这条记录';
          delBtn.onclick = (ev) => {
            ev.stopPropagation();
            deleteSingleRun(r.id);
          };
          el.appendChild(delBtn);
        }

        el.onclick = () => {
          showRun(r.id);
          switchRightTab('result');
        };
        grp.appendChild(el);
      }
      box.appendChild(grp);
    }
  } catch {
    /* ignore */
  }
}

/* ══ 炫酷终端日志渲染 + 胜利粒子 ══════════════════════════════════ */
let rawLogBuffer = '';
let rawLogRunId = null;
let currentLogFilter = 'all';

export function classifyLogLine(line) {
  const t = line.trim();
  if (!t) return 'dim';
  if (t.startsWith('▶')) return 'head';
  if (t.includes('🤖')) return 'ai';
  if (t.includes('⏳') || t.includes('↻')) return 'wait';
  if (t.includes('● 开始录屏') || t.includes('■ 录屏')) return 'rec';
  if (t.startsWith('✗') || /\bError\b|\bfailed\b/i.test(t)) return 'fail';
  if (t.startsWith('⚠')) return 'warn';
  if (t.startsWith('✓')) return 'pass';
  if (t.startsWith('·')) return 'dim';
  return '';
}

export function makeLogLineEl(line) {
  const cls = classifyLogLine(line);
  const div = document.createElement('div');
  div.className = `log-line ${cls}`;
  div.dataset.cls = cls;
  div.textContent = line;
  if (currentLogFilter === 'ai' && cls !== 'ai' && cls !== 'wait' && cls !== 'head') div.classList.add('hidden');
  if (currentLogFilter === 'issue' && cls !== 'fail' && cls !== 'warn' && cls !== 'head') div.classList.add('hidden');
  return div;
}

export function renderStyledLog(text, isLive = false, runId = state.viewingRunId) {
  const logEl = $('liveRunLog');
  if (!logEl) return;
  const incoming = text || '';
  // 同一条运行中任务：避免磁盘流尚未刷盘导致 /log 覆盖掉 SSE 已经推出来的更长日志
  if (isLive && runId && runId === rawLogRunId && rawLogBuffer.length > incoming.length) {
    /* 保留更完整的内存缓冲 */
  } else {
    rawLogBuffer = incoming;
    rawLogRunId = runId;
  }
  logEl.innerHTML = '';
  const lines = rawLogBuffer.split(/\r?\n/);
  if (!rawLogBuffer.trim()) {
    const empty = document.createElement('div');
    empty.className = 'log-line dim';
    empty.textContent = isLive ? '等待步骤输出…' : '（暂无输出）';
    logEl.appendChild(empty);
  } else {
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      if (line === '') continue;
      frag.appendChild(makeLogLineEl(line));
    }
    logEl.appendChild(frag);
  }
  if (isLive) {
    const cur = document.createElement('span');
    cur.id = 'liveLogCursor';
    cur.className = 'log-cursor';
    logEl.appendChild(cur);
  }
  logEl.scrollTop = logEl.scrollHeight;
}

export function appendStyledLogChunk(chunk) {
  const logEl = $('liveRunLog');
  if (!logEl || !chunk) return;
  rawLogBuffer += chunk;
  const cursor = $('liveLogCursor');
  if (logEl.children.length === 1 && logEl.firstElementChild?.textContent?.includes('等待步骤输出')) {
    logEl.innerHTML = '';
  }
  const lines = String(chunk).split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const el = makeLogLineEl(line);
    if (cursor && cursor.parentNode === logEl) logEl.insertBefore(el, cursor);
    else logEl.appendChild(el);
  }
  logEl.scrollTop = logEl.scrollHeight;
}

export function spawnPassCelebration() {
  if (!isQiFxEnabled()) return;
  const anchor = $('runDetailBox')?.getBoundingClientRect();
  const cx = anchor ? anchor.left + anchor.width * 0.45 : window.innerWidth * 0.75;
  const cy = anchor ? anchor.top + 36 : 120;
  const colors = ['#fbbf24', '#34d399', '#60a5fa', '#a78bfa', '#f472b6', '#fde047'];
  for (let i = 0; i < 20; i += 1) {
    const p = document.createElement('div');
    p.className = 'qi-confetti';
    p.style.left = `${cx}px`;
    p.style.top = `${cy}px`;
    p.style.background = colors[i % colors.length];
    document.body.appendChild(p);
    const angle = (Math.PI * 2 * i) / 20 + (Math.random() - 0.5) * 0.3;
    const dist = 55 + Math.random() * 85;
    const tx = Math.cos(angle) * dist;
    const ty = Math.sin(angle) * dist - 20;
    const rot = (Math.random() - 0.5) * 540;
    const a = p.animate(
      [
        { transform: 'translate(0,0) rotate(0deg) scale(1)', opacity: 1 },
        { transform: `translate(${tx}px, ${ty + 35}px) rotate(${rot}deg) scale(0.4)`, opacity: 0 },
      ],
      { duration: 750 + Math.random() * 350, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'forwards' },
    );
    a.onfinish = () => p.remove();
  }
}

export async function showRun(id) {
  state.viewingRunId = id;
  $('runDetailEmpty').classList.add('hidden');
  const box = $('runDetailBox');
  box.classList.remove('hidden');
  box.innerHTML = '<div class="small muted">加载运行详情…</div>';

  try {
    const { run } = await api('/api/runs/' + encodeURIComponent(id));
    renderRunDetail(run);
    // 拉最新日志
    const logRes = await fetch(`/api/runs/${encodeURIComponent(id)}/log?tail=65536`);
    const isLive = run.status === 'running' || run.status === 'queued';
    renderStyledLog(logRes.ok ? await logRes.text() : '', isLive, id);
  } catch (err) {
    box.innerHTML = notice('fail', err.message);
  }
}

export function renderRunDetail(run) {
  const box = $('runDetailBox');
  const s = run.summary || {};
  const isLive = run.status === 'running' || run.status === 'queued';
  const videos = (run.urls?.artifacts || []).filter((a) => /\.(mp4|webm)$/i.test(a.path));
  const images = (run.urls?.artifacts || []).filter((a) => /\.(png|jpe?g|webp)$/i.test(a.path));

  // 构建步骤胶片与灯箱列表
  const filmItems = [];
  for (const c of run.cases || []) {
    for (const st of c.steps || []) {
      if (st.screenshot) {
        const art = images.find((a) => a.path === st.screenshot || a.path.endsWith('/' + st.screenshot));
        if (art) {
          filmItems.push({
            url: art.url,
            caption: `#${st.index} ${st.label} (${fmtMs(st.durationMs)})`,
            step: st,
            caseName: c.name,
          });
        }
      }
    }
  }
  // 如果 test 引擎没有 steps 字段，直接展示所有截图产物
  if (!filmItems.length && images.length) {
    for (const img of images) {
      filmItems.push({ url: img.url, caption: img.path, step: null, caseName: '' });
    }
  }
  state.lightboxItems = filmItems;

  const html = [];
  html.push(`
    <div class="row between">
      <div class="row gap-xs">
        ${badge(run.status)}
        <span class="mono small muted">${esc(run.id)}</span>
      </div>
      <span class="small muted">${esc(run.engine)} · ${fmtMs(run.durationMs)}</span>
    </div>
    <div class="row" style="flex-wrap:wrap; gap:5px">
      ${isLive ? `<button class="danger mini" id="detailCancelBtn">停止运行</button>` : ''}
      <button class="ghost mini" id="detailRerunBtn">重跑</button>
      ${s.failed > 0 ? `<button class="ghost mini" id="detailRerunFailBtn">仅重跑失败</button>` : ''}
      ${!isLive ? `<button class="mini" id="detailAiRepairBtn" title="让 AI 复盘本次运行的报错与自愈记录，生成整份修复脚本">🤖 AI 复盘修脚本</button>` : ''}
      <button class="ghost mini" id="detailCopyDebugBtn">复制 AI 排障包</button>
      <a class="ghost mini" style="text-decoration:none;display:inline-flex;align-items:center" href="/api/runs/${encodeURIComponent(run.id)}/report.html?download=1">导出离线报告</a>
      <button class="ghost mini" id="detailShareBtn">分享链接</button>
      <a class="small" style="margin-left:auto;color:var(--accent);text-decoration:none" target="_blank" href="/api/runs/${encodeURIComponent(run.id)}/junit">JUnit</a>
    </div>
  `);

  if (run.error) {
    html.push(notice('fail', `${run.error.code || ''} ${run.error.message || ''}`, run.error.hint));
  }

  // AI 自愈脚本修复建议
  if (Array.isArray(run.suggestions) && run.suggestions.length) {
    html.push('<div class="pane-title">🤖 AI 脚本修复建议</div><div id="aiSuggestionsBox" class="stack"></div>');
  }

  // 内嵌视频播放器
  if (videos.length) {
    const v = videos[0];
    html.push(`
      <div class="video-card">
        <video id="runVideoPlayer" controls preload="metadata" src="${esc(v.url)}"></video>
        <div id="runVideoHud" style="padding:6px 10px;background:#0b1220;color:#e2e8f0;font-size:11.5px;border-top:1px solid #1e293b;display:flex;align-items:center;gap:8px">
          <span style="background:#2563eb;color:#fff;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:700;flex-shrink:0">当前步骤</span>
          <span id="runVideoHudText" class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">播放视频时实时同步当前执行指令</span>
        </div>
        <div class="video-bar">
          <span class="mono">${esc(v.path)}</span>
          <a style="color:#93c5fd;text-decoration:none" href="${esc(v.url)}?download=1">下载视频</a>
        </div>
      </div>
    `);
  }

  // 用例概览
  html.push(`<div class="small muted">用例 ${s.total || 0} 个（通过 ${s.passed || 0} / 失败 ${s.failed || 0} / 跳过 ${s.skipped || 0}）</div>`);
  for (const c of run.cases || []) {
    const flakyTag = c.flaky ? `<span class="badge queued" title="重试后通过">FLAKY ×${c.attempts}</span>` : '';
    html.push(`
      <div class="item-card" style="padding:7px 9px">
        <div class="row between">
          <span class="mono small" style="font-weight:600">${esc(c.name)}</span>
          <div class="row gap-xs">${flakyTag}<span class="small muted">${fmtMs(c.durationMs)}</span>${badge(c.status)}</div>
        </div>
        ${c.message ? `<div class="small" style="color:var(--fail)">${esc(c.message.slice(0, 260))}</div>` : ''}
      </div>
    `);
  }

  // 关键步骤截图胶片条
  if (filmItems.length) {
    html.push(`<div class="pane-title" style="margin-top:4px">关键步骤截图（${filmItems.length}）</div>`);
    html.push('<div class="filmstrip" id="filmstripGrid"></div>');
  }

  // 炫酷彩色终端日志
  html.push(`
    <div class="log-shell" style="margin-top:4px">
      <div class="log-header">
        <div class="row gap-xs">
          <span class="log-dots"><i></i><i></i><i></i></span>
          <strong style="color:#e2e8f0">执行日志</strong>
          <span id="liveStepProgressText" class="mono">${isLive ? '● 实时流式' : '已完成'}</span>
        </div>
        <div class="row gap-xs">
          <button class="log-filter-btn ${currentLogFilter === 'all' ? 'active' : ''}" data-lfilter="all">全部</button>
          <button class="log-filter-btn ${currentLogFilter === 'ai' ? 'active' : ''}" data-lfilter="ai">🤖 AI</button>
          <button class="log-filter-btn ${currentLogFilter === 'issue' ? 'active' : ''}" data-lfilter="issue">异常</button>
          <button class="log-filter-btn" id="copyLogBtn" title="复制完整日志">复制</button>
          <button class="log-filter-btn" id="expandLogBtn" title="放大/还原日志高度">⤢</button>
        </div>
      </div>
      <div class="log-progress"><div class="log-progress-bar" id="liveStepProgressBar" style="width:${isLive ? '8%' : '100%'}"></div></div>
      <div class="log-box" id="liveRunLog"></div>
    </div>
  `);

  box.innerHTML = html.join('');

  // 填充 AI 修复建议卡片
  const sugBox = $('aiSuggestionsBox');
  if (sugBox && Array.isArray(run.suggestions)) {
    for (const sug of run.suggestions) {
      const card = document.createElement('div');
      card.className = 'item-card';
      card.innerHTML = `
        <div class="row between">
          <span class="mono small"><strong>${esc(sug.flow)}</strong> : L${sug.line}</span>
          <button class="mini" data-apply>一键应用修复</button>
        </div>
        <div class="small muted">${esc(sug.reason || '选择器已自动替换')}</div>
        <div class="mono small" style="color:var(--fail)">- ${esc(sug.oldLine)}</div>
        <div class="mono small" style="color:var(--pass)">+ ${esc(sug.newLine)}</div>
      `;
      card.querySelector('[data-apply]').onclick = async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          await api('/api/flows/apply-patch', jsonReq('POST', { flow: sug.flow, line: sug.line, newLine: sug.newLine }));
          btn.textContent = '已应用 ✓';
          toast(`已更新 ${sug.flow} 第 ${sug.line} 行`);
          if (state.current === sug.flow) openFlow(sug.flow);
        } catch (err) {
          btn.disabled = false;
          toast('应用失败：' + err.message);
        }
      };
      sugBox.appendChild(card);
    }
  }

  // 填充胶片卡片
  const grid = $('filmstripGrid');
  if (grid) {
    filmItems.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = `step-card${item.step?.status === 'failed' ? ' failed' : item.step?.status === 'warn' ? ' warn' : ''}`;
      const img = document.createElement('img');
      img.className = 'step-thumb';
      img.src = item.url;
      img.alt = item.caption;
      img.onclick = () => openLightbox(idx);

      const meta = document.createElement('div');
      meta.className = 'step-meta';
      const headRow = document.createElement('div');
      headRow.className = 'row between';
      headRow.innerHTML = `<span class="small muted">${item.step ? `#${item.step.index} · ${fmtMs(item.step.durationMs)}` : esc(item.caption)}</span>`;
      if (item.step && item.step.videoOffsetMs != null && videos.length) {
        const jump = document.createElement('button');
        jump.className = 'link-btn small';
        jump.textContent = `▶ ${fmtMs(item.step.videoOffsetMs)}`;
        jump.title = '跳转到视频对应时间点';
        jump.onclick = () => {
          const vp = $('runVideoPlayer');
          if (vp) {
            vp.currentTime = item.step.videoOffsetMs / 1000;
            vp.play().catch(() => {});
          }
        };
        headRow.appendChild(jump);
      }
      meta.appendChild(headRow);
      if (item.step) {
        const cmd = document.createElement('div');
        cmd.className = 'step-cmd';
        cmd.textContent = item.step.label;
        meta.appendChild(cmd);
        if (item.step.healed || item.step.healNote) {
          const note = document.createElement('div');
          note.className = 'small';
          note.style.color = 'var(--accent)';
          note.textContent = `🤖 ${item.step.healNote || 'AI 已自愈'}`;
          meta.appendChild(note);
        }
      }
      card.append(img, meta);
      grid.appendChild(card);
    });
  }

  // 视频播放与步骤时间轴实时同步字幕
  const videoEl = $('runVideoPlayer');
  const hudText = $('runVideoHudText');
  if (videoEl && hudText) {
    const timeline = [];
    for (const c of run.cases || []) {
      for (const st of c.steps || []) {
        if (st.videoOffsetMs != null) {
          timeline.push({
            index: st.index,
            label: st.label,
            healNote: st.healNote || '',
            startMs: st.videoOffsetMs,
            endMs: st.videoEndOffsetMs != null ? st.videoEndOffsetMs : st.videoOffsetMs + (st.durationMs || 800),
          });
        }
      }
    }
    if (timeline.length) {
      const syncHud = () => {
        const ms = videoEl.currentTime * 1000;
        let active = null;
        for (let i = 0; i < timeline.length; i += 1) {
          const t = timeline[i];
          const nextStart = i + 1 < timeline.length ? timeline[i + 1].startMs : Math.max(t.endMs, t.startMs + 2000);
          if (ms >= t.startMs && ms < nextStart) {
            active = t;
            break;
          }
        }
        if (!active && ms >= timeline[timeline.length - 1].startMs) active = timeline[timeline.length - 1];
        if (active) {
          hudText.textContent = `#${active.index} · ${active.label}${active.healNote ? `（${active.healNote}）` : ''}`;
        }
      };
      videoEl.addEventListener('timeupdate', syncHud);
      videoEl.addEventListener('seeked', syncHud);
    }
  }

  // 按钮绑定
  $('detailCancelBtn')?.addEventListener('click', () => cancelRun(run.id));
  $('detailRerunBtn')?.addEventListener('click', () => rerunById(run.id, false));
  $('detailRerunFailBtn')?.addEventListener('click', () => rerunById(run.id, true));
  $('detailAiRepairBtn')?.addEventListener('click', () => {
    const flowPath = run.request?.flows?.[0] || state.current || '';
    const allSteps = (run.cases || []).flatMap((c) => c.steps || []).concat(run.steps || []);
    const failLines = allSteps
      .filter((s) => s.status === 'failed' || s.status === 'warn' || s.status === 'warning')
      .slice(-5)
      .map((s) => `- 第 #${s.index} 步${s.line ? ` (L${s.line})` : ''} [${s.command || s.cmd || s.label}]: ${s.error || s.detail || '失败'}`)
      .join('\n');
    const summary = run.failureSummary || run.error || failLines || '请查看本次运行日志定位失败原因';
    const goal = [
      `请复盘并修复失败脚本：${flowPath || '当前脚本'}（运行 ID：${run.id}）`,
      `失败现场摘要：\n${summary}`,
      '执行顺序（严格遵守）：\n1. 先通读完整 .ad 脚本与失败日志，静态梳理脚本本身有没有写错、漏等待、状态假设错误或硬编码坐标；\n2. 对照项目源码与近期 Git 变更确认根因（区分脚本问题 vs App 真 Bug）；\n3. 先改好脚本并自检无误，最后再调用 device-qa MCP 实跑验证通过，并用 [MEMORY] 沉淀经验。',
    ].join('\n\n');
    openAgentCliModal({ defaultMode: 'heal', goal, autoStart: true });
  });
  $('detailCopyDebugBtn')?.addEventListener('click', async () => {
    try {
      const bundle = await api(`/api/runs/${encodeURIComponent(run.id)}/debug-bundle`);
      await navigator.clipboard.writeText(bundle.markdown);
      toast('已复制 AI 排障上下文到剪贴板');
    } catch (err) {
      toast('复制失败：' + err.message);
    }
  });
  $('detailShareBtn')?.addEventListener('click', async () => {
    const isLocal = /^(127\.0\.0\.1|localhost)$/i.test(location.hostname);
    const origin = isLocal && state.lanBaseUrl ? state.lanBaseUrl : location.origin;
    const shareUrl = `${origin}/#run/${encodeURIComponent(run.id)}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      toast(`已复制局域网报告链接：${shareUrl}`);
    } catch {
      await uiPrompt('复制报告链接：', shareUrl, { title: '🔗 分享报告链接', okText: '关闭' });
    }
  });
  document.querySelectorAll('[data-lfilter]').forEach((btn) => {
    btn.onclick = () => {
      currentLogFilter = btn.dataset.lfilter;
      document.querySelectorAll('[data-lfilter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderStyledLog(rawLogBuffer, isLive);
    };
  });
  $('copyLogBtn')?.addEventListener('click', () => copyText(rawLogBuffer, '已复制执行日志'));
  $('expandLogBtn')?.addEventListener('click', () => $('liveRunLog')?.classList.toggle('expanded'));
}

export async function cancelRun(id) {
  try {
    await api(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    toast('已请求取消运行');
    loadRuns();
  } catch (err) {
    toast('取消失败：' + err.message);
  }
}

export async function rerunById(id, onlyFailed) {
  try {
    const data = await api(`/api/runs/${encodeURIComponent(id)}/rerun`, jsonReq('POST', { onlyFailed }));
    toast(`已提交重跑 ${data.run.id}`);
    await loadRuns();
    showRun(data.run.id);
  } catch (err) {
    toast('重跑失败：' + err.message);
  }
}


/* ══ 截图灯箱 ═════════════════════════════════════════════════════ */
export function openLightbox(idx) {
  if (!state.lightboxItems.length) return;
  state.lightboxIndex = (idx + state.lightboxItems.length) % state.lightboxItems.length;
  const item = state.lightboxItems[state.lightboxIndex];
  $('lightboxImg').src = item.url;
  $('lightboxCaption').textContent = `[${state.lightboxIndex + 1}/${state.lightboxItems.length}] ${item.caption}`;
  $('lightbox').classList.remove('hidden');
}
export function closeLightbox() {
  $('lightbox').classList.add('hidden');
}
$('lbPrev').onclick = () => openLightbox(state.lightboxIndex - 1);
$('lbNext').onclick = () => openLightbox(state.lightboxIndex + 1);
$('lbClose').onclick = closeLightbox;
$('lightboxBg').onclick = closeLightbox;
document.addEventListener('keydown', (e) => {
  if ($('lightbox').classList.contains('hidden')) return;
  if (e.key === 'Escape') closeLightbox();
  if (e.key === 'ArrowLeft') openLightbox(state.lightboxIndex - 1);
  if (e.key === 'ArrowRight') openLightbox(state.lightboxIndex + 1);
});

