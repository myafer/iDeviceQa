import {
  $, state, esc, fmtMs, fmtTime, badge, notice, toast, api, jsonReq, copyText,
  getExternalEditor, updateExternalEditorBtnLabel, openInExternalEditor,
  isQiFxEnabled, switchRightTab, nav, uiAlert, uiConfirm, uiPrompt,
} from "./core.js";
import { openFlow, closeEditor } from "./editor.js";
import { loadFlows, renderFlowTree } from "./flows.js";
import { showRun, loadRuns } from "./runs.js";

/* ══ 自动运行视图（Schedules & Watch Mode） ═══════════════════════ */
export async function loadAutomation() {
  try {
    const pqs = state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : '';
    const [sData, wData] = await Promise.all([api('/api/schedules' + pqs), api('/api/watches' + pqs)]);
    const schedules = sData.schedules || [];
    const watches = wData.watches || [];
    const activeCount = schedules.filter((s) => s.enabled).length + watches.filter((w) => w.enabled).length;
    $('autoCount').textContent = String(activeCount);

    const sBox = $('scheduleList');
    sBox.innerHTML = schedules.length ? '' : '<div class="small muted">还没有定时任务</div>';
    for (const s of schedules) {
      const card = document.createElement('div');
      card.className = 'item-card';
      const ruleText = s.type === 'daily' ? `每天 ${s.timeOfDay}` : `每 ${s.everyMinutes} 分钟`;
      card.innerHTML = `
        <div class="row between">
          <strong>${esc(s.name)}</strong>
          <div class="row gap-xs">
            <span class="badge ${s.enabled ? 'passed' : 'canceled'}">${s.enabled ? '已启用' : '已暂停'}</span>
            <button class="ghost mini" data-act="trigger">立即跑</button>
            <button class="ghost mini" data-act="toggle">${s.enabled ? '暂停' : '启用'}</button>
            <button class="danger mini" data-act="del">删除</button>
          </div>
        </div>
        <div class="small muted">${esc(ruleText)} · 用例：${esc(s.flows.join(', '))} · 截图:${esc(s.screenshotMode)}${s.recordVideo ? ' · 录屏' : ''}</div>
        <div class="small muted">下次：${fmtTime(s.nextRunAt)} · 上次：${fmtTime(s.lastRunAt)}</div>
      `;
      card.querySelector('[data-act="trigger"]').onclick = async () => {
        const res = await api(`/api/schedules/${encodeURIComponent(s.id)}/trigger`, { method: 'POST' });
        toast('已触发定时任务 ' + res.run.id);
        loadRuns();
      };
      card.querySelector('[data-act="toggle"]').onclick = async () => {
        await api(`/api/schedules/${encodeURIComponent(s.id)}`, jsonReq('PUT', { enabled: !s.enabled }));
        loadAutomation();
      };
      card.querySelector('[data-act="del"]').onclick = async () => {
        await api(`/api/schedules/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
        loadAutomation();
      };
      sBox.appendChild(card);
    }

    const wBox = $('watchList');
    wBox.innerHTML = watches.length ? '' : '<div class="small muted">还没有监听规则</div>';
    for (const w of watches) {
      const card = document.createElement('div');
      card.className = 'item-card';
      card.innerHTML = `
        <div class="row between">
          <strong>${esc(w.name)}</strong>
          <div class="row gap-xs">
            <span class="badge ${w.enabled ? 'passed' : 'canceled'}">${w.enabled ? '监听中' : '已暂停'}</span>
            <button class="ghost mini" data-act="toggle">${w.enabled ? '暂停' : '启用'}</button>
            <button class="danger mini" data-act="del">删除</button>
          </div>
        </div>
        <div class="small muted">${w.kind === 'flows' ? '监听 flows/ 脚本保存' : `监听构建包：${esc(w.targetPath)}`}${w.autoInstall ? ' · 自动重装' : ''}</div>
        <div class="small muted">上次触发：${fmtTime(w.lastTriggeredAt)}</div>
      `;
      card.querySelector('[data-act="toggle"]').onclick = async () => {
        await api(`/api/watches/${encodeURIComponent(w.id)}/toggle`, jsonReq('POST', { enabled: !w.enabled }));
        loadAutomation();
      };
      card.querySelector('[data-act="del"]').onclick = async () => {
        await api(`/api/watches/${encodeURIComponent(w.id)}`, { method: 'DELETE' });
        loadAutomation();
      };
      wBox.appendChild(card);
    }
  } catch {
    /* ignore */
  }
}

$('schedType').onchange = () => {
  const isDaily = $('schedType').value === 'daily';
  $('schedEveryWrap').classList.toggle('hidden', isDaily);
  $('schedTimeWrap').classList.toggle('hidden', !isDaily);
};

$('watchKind').onchange = () => {
  const isBuild = $('watchKind').value === 'build';
  $('watchPathWrap').classList.toggle('hidden', !isBuild);
  $('watchFlowsWrap').classList.toggle('hidden', !isBuild);
  $('watchAutoInstall').classList.toggle('hidden', !isBuild);
  $('watchAutoInstallLbl').classList.toggle('hidden', !isBuild);
};

$('scheduleForm').onsubmit = async (e) => {
  e.preventDefault();
  const flows = $('schedFlows').value.split(',').map((s) => s.trim()).filter(Boolean);
  if (!flows.length) return toast('请填写用例或目录，如 smoke');
  try {
    await api('/api/schedules', jsonReq('POST', {
      projectId: state.currentProjectId || null,
      name: $('schedName').value.trim() || undefined,
      type: $('schedType').value,
      everyMinutes: Number($('schedEvery').value) || 60,
      timeOfDay: $('schedTime').value.trim() || '09:00',
      flows,
      platform: $('optPlatform').value,
      device: $('deviceSelect').value || null,
      screenshotMode: $('schedShot').value,
      recordVideo: $('schedVideo').checked,
      keepVideoOnPass: $('schedKeepVideo').checked,
    }));
    toast('已添加定时任务');
    $('schedName').value = '';
    loadAutomation();
  } catch (err) {
    toast('添加失败：' + err.message);
  }
};

$('watchForm').onsubmit = async (e) => {
  e.preventDefault();
  const kind = $('watchKind').value;
  const flows = $('watchFlows').value.split(',').map((s) => s.trim()).filter(Boolean);
  try {
    await api('/api/watches', jsonReq('POST', {
      projectId: state.currentProjectId || null,
      kind,
      name: $('watchName').value.trim() || undefined,
      targetPath: kind === 'build' ? $('watchTargetPath').value.trim() : null,
      autoInstall: $('watchAutoInstall').checked,
      flows,
      platform: $('optPlatform').value,
      device: $('deviceSelect').value || null,
      recordVideo: $('watchVideo').checked,
    }));
    toast('已添加监听规则');
    $('watchName').value = '';
    loadAutomation();
  } catch (err) {
    toast('添加失败：' + err.message);
  }
};

if ($('aiConfigForm')) {
  $('aiConfigForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/ai/config', jsonReq('PUT', {
        baseUrl: $('aiBaseUrl').value.trim(),
        model: $('aiModel').value.trim(),
        apiKey: $('aiApiKey').value.trim() || undefined,
        maxHealsPerFlow: Number($('aiMaxHeals').value) || 2,
        enabled: $('aiEnabled').checked,
      }));
      $('aiApiKey').value = '';
      toast('AI 配置已保存');
      nav.loadMeta();
    } catch (err) {
      toast('保存失败：' + err.message);
    }
  };
}

/* ══ 应用知识库（按 Bundle ID 组） ═══════════════════════════════ */
export async function loadKnowledge() {
  const list = $('kbList');
  if (!list) return;
  try {
    const data = await api('/api/knowledge');
    const items = data.items || [];
    if ($('kbCountBadge')) $('kbCountBadge').textContent = `${items.length} 个应用`;
    if (!items.length) {
      list.innerHTML = '<div class="small muted">暂无应用知识库，填写上方表单即可为指定 Bundle ID 注入导航地图与现场恢复 SOP</div>';
      return;
    }
    list.innerHTML = '';
    for (const kb of items) {
      const card = document.createElement('div');
      card.className = 'item-card';
      const learnedHtml = (kb.learnedNotes || []).length
        ? `<div class="small" style="color:var(--accent)">🧠 自动沉淀 (${kb.learnedNotes.length})：${kb.learnedNotes
            .slice(-3)
            .map((n) => esc(n.text))
            .join('；')}</div>`
        : '';
      card.innerHTML = `
        <div class="row between">
          <div>
            <strong>${esc(kb.name)}</strong>
            <span class="mono small muted" style="margin-left:8px">${esc((kb.appIds || []).join(', '))}</span>
          </div>
          <div class="row gap-xs">
            <button class="ghost mini" data-kb-edit="${esc(kb.id)}">编辑</button>
            <button class="danger mini" data-kb-del="${esc(kb.id)}">删除</button>
          </div>
        </div>
        ${kb.navigation ? `<div class="small muted">导航：${esc(kb.navigation)}</div>` : ''}
        ${kb.popups ? `<div class="small muted">弹窗：${esc(kb.popups)}</div>` : ''}
        ${kb.recoveryRules ? `<div class="small muted">恢复 SOP：${esc(kb.recoveryRules)}</div>` : ''}
        ${kb.quirks ? `<div class="small muted">坑点：${esc(kb.quirks)}</div>` : ''}
        ${learnedHtml}
      `;
      card.querySelector('[data-kb-edit]').onclick = () => {
        $('kbEditId').value = kb.id;
        $('kbName').value = kb.name || '';
        $('kbAppIds').value = (kb.appIds || []).join(', ');
        $('kbNavigation').value = kb.navigation || '';
        $('kbPopups').value = kb.popups || '';
        $('kbRecovery').value = kb.recoveryRules || '';
        $('kbQuirks').value = kb.quirks || '';
        $('kbSubmitBtn').textContent = '💾 更新知识库';
        $('kbCancelEditBtn').classList.remove('hidden');
        $('kbName').focus();
      };
      card.querySelector('[data-kb-del]').onclick = async () => {
        if (!(await uiConfirm(`确定删除应用知识库「${kb.name}」吗？`, { title: '🗑 删除知识库' }))) return;
        await api(`/api/knowledge/${encodeURIComponent(kb.id)}`, { method: 'DELETE' });
        toast('已删除知识库');
        loadKnowledge();
      };
      list.appendChild(card);
    }
  } catch {
    /* ignore */
  }
}

function resetKbForm() {
  if (!$('kbForm')) return;
  $('kbEditId').value = '';
  $('kbForm').reset();
  $('kbSubmitBtn').textContent = '＋ 保存应用知识库';
  $('kbCancelEditBtn')?.classList.add('hidden');
}

$('kbCancelEditBtn')?.addEventListener('click', resetKbForm);
$('kbForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const editId = $('kbEditId').value.trim();
  const payload = {
    name: $('kbName').value.trim(),
    appIds: $('kbAppIds').value.trim(),
    navigation: $('kbNavigation').value.trim(),
    popups: $('kbPopups').value.trim(),
    recoveryRules: $('kbRecovery').value.trim(),
    quirks: $('kbQuirks').value.trim(),
  };
  try {
    if (editId) {
      await api(`/api/knowledge/${encodeURIComponent(editId)}`, jsonReq('PUT', payload));
      toast('已更新应用知识库');
    } else {
      await api('/api/knowledge', jsonReq('POST', payload));
      toast('已添加应用知识库');
    }
    resetKbForm();
    loadKnowledge();
  } catch (err) {
    toast('保存失败：' + err.message);
  }
});

function activeProjectLabel() {
  const p = state.currentProjectId
    ? (state.projects || []).find((x) => x.id === state.currentProjectId)
    : null;
  return p ? `📁 ${p.name}` : '📁 全部项目';
}

/* ══ 视觉对比视图（Before / After Diff） ══════════════════════════ */
export async function loadDiffSelectors() {
  if ($('diffProjectBadge')) $('diffProjectBadge').textContent = activeProjectLabel();
  let runs = [];
  try {
    const params = new URLSearchParams({ limit: '100' });
    if (state.currentProjectId) params.set('projectId', state.currentProjectId);
    const data = await api('/api/runs?' + params.toString());
    runs = data.runs || [];
  } catch {
    runs = state.runs || [];
  }
  const withImgs = runs.filter((r) => (r.urls?.artifacts || []).some((a) => /\.(png|jpe?g|webp)$/i.test(a.path)));
  const fill = (sel, idx) => {
    sel.innerHTML = withImgs.length ? '' : '<option value="">（当前项目暂无带截图的运行）</option>';
    for (const r of withImgs) {
      const opt = document.createElement('option');
      opt.value = r.id;
      opt.textContent = `${r.id.slice(-8)} · ${r.status} · ${(r.request?.flows || []).map((f) => f.split('/').pop()).join(',')}`;
      sel.appendChild(opt);
    }
    if (withImgs[idx]) sel.value = withImgs[idx].id;
  };
  fill($('diffRunA'), Math.min(1, withImgs.length - 1));
  fill($('diffRunB'), 0);
  renderDiffStage();
}

export async function renderDiffStage() {
  const idA = $('diffRunA').value;
  const idB = $('diffRunB').value;
  const stage = $('diffStage');
  if (!idA || !idB) {
    stage.innerHTML = '<div class="empty-state">需要至少两次带截图的运行记录才能对比</div>';
    return;
  }
  stage.innerHTML = '<div class="small muted">加载截图中…</div>';
  try {
    const [aData, bData] = await Promise.all([api(`/api/runs/${encodeURIComponent(idA)}`), api(`/api/runs/${encodeURIComponent(idB)}`)]);
    const imgsA = (aData.run.urls?.artifacts || []).filter((a) => /\.(png|jpe?g|webp)$/i.test(a.path));
    const imgsB = (bData.run.urls?.artifacts || []).filter((a) => /\.(png|jpe?g|webp)$/i.test(a.path));
    const count = Math.max(imgsA.length, imgsB.length);
    if (!count) {
      stage.innerHTML = '<div class="empty-state">这两次运行没有截图产物</div>';
      return;
    }
    const maskTop = $('diffMaskTop')?.checked !== false;
    const maskBottom = $('diffMaskBottom')?.checked !== false;
    const ignoreRegions = [];
    if (maskTop) ignoreRegions.push('顶部状态栏(6%)');
    if (maskBottom) ignoreRegions.push('底部指示条(4%)');

    stage.innerHTML = '';
    for (let i = 0; i < count; i += 1) {
      const a = imgsA[i];
      const b = imgsB[i];
      const pair = document.createElement('div');
      pair.className = 'diff-pair';
      const title = `${a?.path || '—'}  vs  ${b?.path || '—'}`;
      const head = document.createElement('div');
      head.className = 'row between';
      head.style.marginBottom = '8px';
      head.innerHTML = `<div class="mono small muted">${esc(title)}</div>`;
      pair.appendChild(head);
      if (!a || !b) {
        pair.innerHTML += `<div class="small muted">仅一侧存在截图</div>`;
        stage.appendChild(pair);
        continue;
      }

      let computedPct = null;
      const aiBtn = document.createElement('button');
      aiBtn.className = 'ghost mini';
      aiBtn.textContent = '🤖 AI 语义判定';
      const semanticBox = document.createElement('div');
      semanticBox.className = 'small';
      semanticBox.style.marginTop = '8px';
      aiBtn.onclick = async () => {
        aiBtn.disabled = true;
        aiBtn.textContent = '🤖 判定中…';
        try {
          const res = await api('/api/diff/semantic', jsonReq('POST', {
            runIdA: idA,
            pathA: a.path,
            runIdB: idB,
            pathB: b.path,
            diffPercent: computedPct,
            ignoreRegions,
          }));
          const v = res.verdict || 'warn';
          const badgeCls = v === 'pass' ? 'passed' : v === 'regression' ? 'failed' : 'queued';
          const badgeText = v === 'pass' ? '无回归（仅动态噪声）' : v === 'regression' ? '发现 UI 回归' : '轻微样式微调';
          const noiseHtml = (res.noiseItems || []).length
            ? `<div class="muted">已忽略动态噪声：${res.noiseItems.map(esc).join('；')}</div>`
            : '';
          const changeHtml = (res.realChanges || []).length
            ? `<div>真实变更：${res.realChanges.map(esc).join('；')}</div>`
            : '';
          semanticBox.innerHTML = `<div style="padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--panel-2)">
            <div class="row gap-xs" style="margin-bottom:4px"><span class="badge ${badgeCls}">${badgeText}</span><strong>${esc(res.summary || '')}</strong></div>
            ${noiseHtml}${changeHtml}
          </div>`;
        } catch (err) {
          semanticBox.innerHTML = notice('fail', err.message);
        } finally {
          aiBtn.disabled = false;
          aiBtn.textContent = '🤖 AI 语义判定';
        }
      };
      head.appendChild(aiBtn);

      if (state.diffMode === 'slider') {
        const box = document.createElement('div');
        box.className = 'diff-slider-box';
        box.innerHTML = `<img src="${esc(a.url)}" /><div class="diff-after-clip" style="width:50%"><img src="${esc(b.url)}" /></div>`;
        const range = document.createElement('input');
        range.type = 'range';
        range.className = 'diff-range';
        range.min = 0;
        range.max = 100;
        range.value = 50;
        range.oninput = () => {
          box.querySelector('.diff-after-clip').style.width = `${range.value}%`;
        };
        pair.append(box, range, semanticBox);
      } else {
        const row = document.createElement('div');
        row.className = 'diff-canvas-row';
        const imgA = new Image();
        const imgB = new Image();
        const canvas = document.createElement('canvas');
        const info = document.createElement('div');
        info.className = 'small muted';
        info.textContent = '计算抗噪像素差异…';
        imgA.src = a.url;
        imgB.src = b.url;
        row.append(imgA, imgB, canvas);
        pair.append(info, row, semanticBox);

        Promise.all([
          new Promise((r) => { imgA.onload = r; imgA.onerror = r; }),
          new Promise((r) => { imgB.onload = r; imgB.onerror = r; }),
        ]).then(() => {
          const w = Math.min(imgA.naturalWidth || 1, imgB.naturalWidth || 1);
          const h = Math.min(imgA.naturalHeight || 1, imgB.naturalHeight || 1);
          const topCut = maskTop ? Math.round(h * 0.06) : 0;
          const bottomCut = maskBottom ? h - Math.round(h * 0.04) : h;
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          const c1 = document.createElement('canvas');
          const c2 = document.createElement('canvas');
          c1.width = c2.width = w;
          c1.height = c2.height = h;
          c1.getContext('2d').drawImage(imgA, 0, 0, w, h);
          c2.getContext('2d').drawImage(imgB, 0, 0, w, h);
          const d1 = c1.getContext('2d').getImageData(0, 0, w, h).data;
          const d2 = c2.getContext('2d').getImageData(0, 0, w, h).data;
          const out = ctx.createImageData(w, h);
          let diffPixels = 0;
          let activePixels = 0;
          for (let y = 0; y < h; y += 1) {
            const masked = y < topCut || y >= bottomCut;
            for (let x = 0; x < w; x += 1) {
              const p = (y * w + x) * 4;
              if (masked) {
                // 蓝灰半透明遮罩标记已忽略的动态区域
                out.data[p] = Math.round(d2[p] * 0.25 + 45);
                out.data[p + 1] = Math.round(d2[p + 1] * 0.25 + 75);
                out.data[p + 2] = Math.round(d2[p + 2] * 0.25 + 125);
                out.data[p + 3] = 255;
                continue;
              }
              activePixels += 1;
              const delta = Math.abs(d1[p] - d2[p]) + Math.abs(d1[p + 1] - d2[p + 1]) + Math.abs(d1[p + 2] - d2[p + 2]);
              if (delta > 36) {
                diffPixels += 1;
                out.data[p] = 239;
                out.data[p + 1] = 68;
                out.data[p + 2] = 68;
                out.data[p + 3] = 255;
              } else {
                out.data[p] = d2[p] * 0.35;
                out.data[p + 1] = d2[p + 1] * 0.35;
                out.data[p + 2] = d2[p + 2] * 0.35;
                out.data[p + 3] = 255;
              }
            }
          }
          ctx.putImageData(out, 0, 0);
          computedPct = ((diffPixels / Math.max(activePixels, 1)) * 100).toFixed(2);
          const maskNote = ignoreRegions.length ? ` · 已忽略 ${ignoreRegions.join(' + ')}` : '';
          info.textContent = `抗噪像素差异率：${computedPct}%（红点为变化区域${maskNote}）`;
        });
      }
      stage.appendChild(pair);
    }
  } catch (err) {
    stage.innerHTML = notice('fail', err.message);
  }
}

$('diffRunA').onchange = renderDiffStage;
$('diffRunB').onchange = renderDiffStage;
if ($('diffMaskTop')) $('diffMaskTop').onchange = renderDiffStage;
if ($('diffMaskBottom')) $('diffMaskBottom').onchange = renderDiffStage;
$('diffModeSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  state.diffMode = btn.dataset.dmode;
  $('diffModeSeg').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
  renderDiffStage();
});

/* ══ 统计看板视图（Stats & Flaky） ════════════════════════════════ */
export async function loadStats() {
  if ($('statsProjectBadge')) $('statsProjectBadge').textContent = activeProjectLabel();
  try {
    const pqs = state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : '';
    const st = await api('/api/stats' + pqs);
    state.stats = st;
    renderFlowTree();

    $('statsKpis').innerHTML = `
      <div class="kpi"><div class="label">历史运行总数</div><div class="val">${st.totalRuns}</div></div>
      <div class="kpi"><div class="label">整体通过率</div><div class="val" style="color:${st.passRate >= 80 ? 'var(--pass)' : 'var(--fail)'}">${st.passRate}%</div></div>
      <div class="kpi"><div class="label">平均耗时</div><div class="val">${fmtMs(st.avgDurationMs)}</div></div>
      <div class="kpi"><div class="label">Flaky 不稳定用例</div><div class="val" style="color:${st.flakyCount ? 'var(--warn)' : 'var(--pass)'}">${st.flakyCount}</div></div>
    `;

    // SVG 柱状趋势图
    const trend = st.trend || [];
    if (!trend.length) {
      $('statsTrend').innerHTML = '<div class="small muted">暂无已完成运行</div>';
    } else {
      const maxDur = Math.max(...trend.map((t) => t.durationMs || 1000), 1000);
      const bars = trend
        .map((t, i) => {
          const h = Math.max(Math.round(((t.durationMs || 500) / maxDur) * 90), 8);
          const color = t.status === 'passed' ? '#10b981' : '#ef4444';
          return `<g transform="translate(${i * 34 + 10}, 0)">
            <rect x="0" y="${100 - h}" width="22" height="${h}" rx="4" fill="${color}">
              <title>${esc(t.id)} · ${esc(t.status)} · ${fmtMs(t.durationMs)}</title>
            </rect>
          </g>`;
        })
        .join('');
      $('statsTrend').innerHTML = `<svg width="100%" height="112" viewBox="0 0 ${Math.max(trend.length * 34 + 20, 300)} 112" preserveAspectRatio="xMinYMid meet">${bars}</svg>`;
    }

    const flows = st.flows || [];
    if (!flows.length) {
      $('statsFlows').innerHTML = '<div class="small muted">暂无用例统计</div>';
    } else {
      $('statsFlows').innerHTML = `
        <table class="table">
          <thead><tr><th>用例</th><th>最近状态</th><th>近 10 次轨迹</th><th>通过率</th><th>平均耗时</th><th>稳定性</th></tr></thead>
          <tbody>
            ${flows
              .map(
                (f) => `<tr>
                  <td class="mono">${esc(f.name)}</td>
                  <td>${badge(f.lastStatus || 'skipped')}</td>
                  <td><span class="spark">${f.recent.map((r) => `<i class="${esc(r)}" title="${esc(r)}"></i>`).join('')}</span></td>
                  <td>${f.passRate}% (${f.passed}/${f.total})</td>
                  <td>${fmtMs(f.avgDurationMs)}</td>
                  <td>${f.flaky ? '<span class="badge fail">Flaky</span>' : '<span class="badge passed">稳定</span>'}</td>
                </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      `;
    }
  } catch {
    /* ignore */
  }
}

/* ══ 设置页（外部编辑器 + 默认运行偏好） ═════════════════════════ */
export function applySavedRunPrefs() {
  try {
    const raw = localStorage.getItem('device_qa_run_prefs');
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.screenshotMode && $('optScreenshots')) $('optScreenshots').value = p.screenshotMode;
    if (p.engine && $('optEngine')) $('optEngine').value = p.engine;
    if (typeof p.recordVideo === 'boolean' && $('optRecordVideo')) $('optRecordVideo').checked = p.recordVideo;
    if (typeof p.aiHeal === 'boolean' && $('optAiHeal')) $('optAiHeal').checked = p.aiHeal;
    if (typeof p.continueOnError === 'boolean' && $('optContinueOnError')) $('optContinueOnError').checked = p.continueOnError;
  } catch { /* ignore */ }
}

export function loadSettingsView() {
  const ed = localStorage.getItem('device_qa_ext_editor') || 'cursor';
  const customEd = localStorage.getItem('device_qa_ext_editor_custom') || '';
  if ($('settingsEditorSelect')) $('settingsEditorSelect').value = ed;
  if ($('settingsCustomEditor')) $('settingsCustomEditor').value = customEd;
  $('settingsCustomEditorWrap')?.classList.toggle('hidden', ed !== 'custom');

  try {
    const p = JSON.parse(localStorage.getItem('device_qa_run_prefs') || '{}');
    if ($('prefScreenshots')) $('prefScreenshots').value = p.screenshotMode || $('optScreenshots')?.value || 'key';
    if ($('prefEngine')) $('prefEngine').value = p.engine || $('optEngine')?.value || 'steps';
    if ($('prefRecordVideo')) $('prefRecordVideo').checked = p.recordVideo ?? $('optRecordVideo')?.checked ?? true;
    if ($('prefAiHeal')) $('prefAiHeal').checked = p.aiHeal ?? $('optAiHeal')?.checked ?? true;
    if ($('prefContinueOnError')) $('prefContinueOnError').checked = p.continueOnError ?? $('optContinueOnError')?.checked ?? true;
    if ($('prefQiFx')) $('prefQiFx').checked = isQiFxEnabled();
  } catch { /* ignore */ }
}

$('settingsEditorSelect')?.addEventListener('change', () => {
  $('settingsCustomEditorWrap')?.classList.toggle('hidden', $('settingsEditorSelect').value !== 'custom');
});

$('saveEditorSettingsBtn')?.addEventListener('click', () => {
  const ed = $('settingsEditorSelect').value;
  localStorage.setItem('device_qa_ext_editor', ed);
  if (ed === 'custom') {
    localStorage.setItem('device_qa_ext_editor_custom', $('settingsCustomEditor').value.trim());
  }
  updateExternalEditorBtnLabel();
  toast('默认外部编辑器已保存');
});

$('testOpenFlowsDirBtn')?.addEventListener('click', () => {
  const ed = $('settingsEditorSelect').value;
  localStorage.setItem('device_qa_ext_editor', ed);
  if (ed === 'custom') {
    localStorage.setItem('device_qa_ext_editor_custom', $('settingsCustomEditor').value.trim());
  }
  updateExternalEditorBtnLabel();
  openInExternalEditor('');
});

$('saveRunPrefsBtn')?.addEventListener('click', () => {
  const prefs = {
    screenshotMode: $('prefScreenshots').value,
    engine: $('prefEngine').value,
    recordVideo: $('prefRecordVideo').checked,
    aiHeal: $('prefAiHeal').checked,
    continueOnError: $('prefContinueOnError').checked,
  };
  localStorage.setItem('device_qa_run_prefs', JSON.stringify(prefs));
  if ($('prefQiFx')) localStorage.setItem('device_qa_qi_fx', $('prefQiFx').checked ? '1' : '0');
  applySavedRunPrefs();
  toast('默认运行偏好已保存并生效');
});

if ($('dupFlowBtn')) $('dupFlowBtn').onclick = async () => {
  if (!state.current) return;
  const suggested = state.current.replace(/(\.\w+)$/, '-copy$1');
  const to = await uiPrompt('复制为新路径：', suggested, { title: '📄 创建用例副本', selectBasename: true });
  if (!to) return;
  try {
    await api('/api/flows/duplicate', jsonReq('POST', { from: state.current, to }));
    await loadFlows();
    openFlow(to);
    toast('已复制为 ' + to);
  } catch (err) {
    await uiAlert('复制失败：' + err.message, { title: '❌ 复制失败' });
  }
};

if ($('deleteBtn')) $('deleteBtn').onclick = async () => {
  if (!state.current) return;
  if (!(await uiConfirm(`确定删除用例 ${state.current}？`, { title: '🗑 删除用例' }))) return;
  try {
    await api('/api/flows/' + encodeURIComponent(state.current), { method: 'DELETE' });
    state.dirty = false;
    closeEditor();
    loadFlows();
    toast('已删除');
  } catch (err) {
    await uiAlert('删除失败：' + err.message, { title: '❌ 删除失败' });
  }
};

/* ══ 环境预设 & 告警通知 ══════════════════════════════════════════ */
export async function loadProfiles() {
  try {
    const pqs = state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : '';
    const { profiles } = await api('/api/profiles' + pqs);
    const sel = $('optProfile');
    if (sel) {
      const prev = sel.value;
      sel.innerHTML = '<option value="">无预设</option>';
      for (const p of profiles || []) {
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = p.name;
        sel.appendChild(o);
      }
      if (prev) sel.value = prev;
    }
    const list = $('profileList');
    if (!list) return;
    list.innerHTML = profiles?.length ? '' : '<div class="small muted">还没有环境预设</div>';
    for (const p of profiles || []) {
      const card = document.createElement('div');
      card.className = 'item-card';
      const kv = Object.entries(p.vars || {}).map(([k, v]) => `${k}=${v}`).join(' · ');
      card.innerHTML = `
        <div class="row between">
          <strong>${esc(p.name)}</strong>
          <button class="danger mini" data-del>删除</button>
        </div>
        <div class="mono small muted">${esc(kv || '（空变量）')}</div>
      `;
      card.querySelector('[data-del]').onclick = async () => {
        await api(`/api/profiles/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
        loadProfiles();
      };
      list.appendChild(card);
    }
  } catch { /* ignore */ }
}

export async function loadNotifications() {
  try {
    const pqs = state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : '';
    const { channels } = await api('/api/notifications' + pqs);
    const list = $('notifyList');
    if (!list) return;
    list.innerHTML = channels?.length ? '' : '<div class="small muted">还没有通知通道</div>';
    const policyMap = { on_failure: '仅失败', on_flip: '状态翻转', always: '每次运行' };
    for (const ch of channels || []) {
      const card = document.createElement('div');
      card.className = 'item-card';
      card.innerHTML = `
        <div class="row between">
          <strong>${esc(ch.name)} <span class="badge tag">${esc(ch.kind)}</span></strong>
          <div class="row gap-xs">
            <button class="ghost mini" data-test>测试推送</button>
            <button class="danger mini" data-del>删除</button>
          </div>
        </div>
        <div class="small muted">策略：${esc(policyMap[ch.policy] || ch.policy)} · ${esc(ch.url.slice(0, 48))}…</div>
      `;
      card.querySelector('[data-test]').onclick = async () => {
        const res = await api(`/api/notifications/${encodeURIComponent(ch.id)}/test`, { method: 'POST' });
        toast(res.ok ? '测试消息发送成功 ✓' : `发送失败：${res.error || res.status}`);
      };
      card.querySelector('[data-del]').onclick = async () => {
        await api(`/api/notifications/${encodeURIComponent(ch.id)}`, { method: 'DELETE' });
        loadNotifications();
      };
      list.appendChild(card);
    }
  } catch { /* ignore */ }
}

$('profileForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('profName').value.trim();
  const vars = {};
  for (const line of $('profVars').value.split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k) vars[k] = v;
    }
  }
  try {
    await api('/api/profiles', jsonReq('POST', { name, vars, projectId: state.currentProjectId || null }));
    $('profName').value = '';
    $('profVars').value = '';
    toast('环境预设已添加');
    loadProfiles();
  } catch (err) {
    toast('添加失败：' + err.message);
  }
});

$('notifyForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/notifications', jsonReq('POST', {
      projectId: state.currentProjectId || null,
      name: $('ntfName').value.trim() || undefined,
      kind: $('ntfKind').value,
      url: $('ntfUrl').value.trim(),
      policy: $('ntfPolicy').value,
    }));
    $('ntfName').value = '';
    $('ntfUrl').value = '';
    toast('通知通道已添加');
    loadNotifications();
  } catch (err) {
    toast('添加失败：' + err.message);
  }
});

/* ══ MCP 接入视图 ═════════════════════════════════════════════════ */
let mcpCache = null;
export async function loadMcpInfo() {
  try {
    const info = await api('/api/mcp/info');
    mcpCache = info;
    const httpUrl = info.httpUrl || `${location.origin}/mcp`;
    const httpJson = JSON.stringify({ mcpServers: { 'device-qa': { url: httpUrl } } }, null, 2);
    const stdioJson = JSON.stringify({ mcpServers: { 'device-qa': { command: 'node', args: [info.stdioPath] } } }, null, 2);
    const claudeCmd = `claude mcp add --transport http device-qa ${httpUrl}`;

    $('mcpHttpUrlText').textContent = httpUrl;
    $('mcpHttpSnippet').textContent = httpJson;
    $('mcpClaudeCmd').textContent = claudeCmd;
    $('mcpStdioPathText').textContent = info.stdioPath;
    $('mcpStdioSnippet').textContent = stdioJson;
    $('mcpSkillPathText').textContent = info.skillPath;

    $('copyMcpHttpBtn').onclick = () => copyText(httpJson, '已复制 HTTP MCP 配置');
    $('copyClaudeCmdBtn').onclick = () => copyText(claudeCmd, '已复制 Claude Code 接入命令');
    $('copyMcpStdioBtn').onclick = () => copyText(stdioJson, '已复制 Stdio MCP 配置');
    $('copySkillBtn').onclick = () => copyText(info.skillContent || '', '已复制 SKILL.md 内容');

    $('mcpToolsList').innerHTML = `
      <table class="table">
        <thead><tr><th style="width:180px">工具名</th><th>功能说明</th></tr></thead>
        <tbody>
          ${(info.tools || []).map((t) => `<tr><td class="mono"><strong>${esc(t.name)}</strong></td><td>${esc(t.description)}</td></tr>`).join('')}
        </tbody>
      </table>
    `;
  } catch (err) {
    toast('加载 MCP 信息失败：' + err.message);
  }
}

$('testMcpBtn')?.addEventListener('click', async () => {
  try {
    const res = await api('/mcp', jsonReq('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
    const count = res?.result?.tools?.length || 0;
    $('mcpHttpBadge').className = 'badge passed';
    $('mcpHttpBadge').textContent = `HTTP 正常 · ${count} 个工具`;
    toast(`HTTP MCP 握手成功，返回 ${count} 个工具 ✓`);
  } catch (err) {
    $('mcpHttpBadge').className = 'badge failed';
    $('mcpHttpBadge').textContent = '连接失败';
    toast('测试失败：' + err.message);
  }
});
