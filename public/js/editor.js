import {
  $, state, CHIPS, NATURAL_CHIPS, isNaturalFlowPath, esc, fmtMs, notice, toast, api, jsonReq,
  isQiFxEnabled, switchRightTab, uiConfirm,
} from "./core.js";
import { loadFlows, renderFlowTree } from "./flows.js";
import { captureScreen } from "./inspector.js";

function isCurrentNatural() {
  return isNaturalFlowPath(state.current, $('code')?.value || '');
}

function syncFlowModeUi() {
  const natural = isCurrentNatural();
  const badgeEl = $('flowModeBadge');
  if (badgeEl) {
    badgeEl.classList.toggle('hidden', !state.current);
    badgeEl.textContent = natural ? '💬 自然语言' : '📜 脚本';
    badgeEl.title = natural
      ? '自然语言模式：直接用中文/英文步骤运行，自动直译确定性动作 + AI 意图/断言'
      : '脚本模式：.ad 确定性指令脚本';
  }
  $('compileNaturalBtn')?.classList.toggle('hidden', !natural);
  const codeEl = $('code');
  if (codeEl) {
    codeEl.placeholder = natural
      ? '# 自然语言测试用例（直接用中文/英文写步骤即可运行）\n应用: com.example.app\n\n1. 打开应用 com.example.app\n2. 点击底部「我的」\n3. 验证：页面显示用户头像和「设置」入口\n4. 关闭应用'
      : 'open com.example.app\n# 支持 # 注释（⌘/ 切换注释）\nwait \'label="首页"\' 20000\npress \'label="我的"\'\nclose';
  }
  renderChips();
}

export function closeEditor() {
  state.current = null;
  state.dirty = false;
  state.lineErrors.clear();
  state.lineStatus.clear();
  $('currentPath').textContent = '未选择用例';
  $('code').value = '';
  syncFlowModeUi();
  renderGutter();
  $('editorStatus').innerHTML = '';
  renderFlowTree();
}

export async function openFlow(flowPath) {
  if (state.dirty && !(await uiConfirm('当前用例有未保存修改，确定切换？', { title: '未保存修改', okText: '丢弃并切换', danger: true }))) return;
  const data = await api('/api/flows/' + encodeURIComponent(flowPath));
  state.current = flowPath;
  state.dirty = false;
  // 切换回来时恢复该脚本正在执行中的实时行状态，特效不断档
  const savedSteps = state.liveStepByFlow.get(flowPath);
  state.lineStatus = savedSteps ? new Map(savedSteps) : new Map();
  $('currentPath').textContent = flowPath;
  $('code').value = data.content;
  state.lineStats = {};
  syncFlowModeUi();
  renderFlowTree();
  await validateNow(true);
  renderGutter();
  updateExecutionBeam();
  api(`/api/stats/lines?flow=${encodeURIComponent(flowPath)}`)
    .then((res) => {
      if (state.current === flowPath) {
        state.lineStats = res.lines || {};
        renderGutter();
      }
    })
    .catch(() => {});
}

/* ══ 实时 .ad 语法高亮（零依赖透明双层渲染） ═══════════════════════ */
export function highlightAdLine(line) {
  if (!line) return '';
  if (/^\s*#/.test(line)) return `<span class="tok-comment">${esc(line)}</span>`;

  const m = line.match(/^(\s*)(\S+)([\s\S]*)$/);
  if (!m) return esc(line);
  const [, indent, cmd, rest] = m;
  const cmdCls =
    cmd === 'ai' || cmd === 'ai-assert'
      ? 'tok-ai'
      : ['include', 'runFlow', 'reset-app', 'hook'].includes(cmd)
        ? 'tok-var'
        : 'tok-cmd';
  let out = esc(indent) + `<span class="${cmdCls}">${esc(cmd)}</span>`;

  // 高亮剩余部分：单/双引号字符串、--flag、||、数字
  const tokenRe = /('(?:\\.|[^'])*'|"(?:\\.|[^"])*"|--[A-Za-z0-9-]+|\|\||\b\d+\b)/g;
  let last = 0;
  let match;
  while ((match = tokenRe.exec(rest)) !== null) {
    if (match.index > last) out += esc(rest.slice(last, match.index));
    const tok = match[0];
    if (tok.startsWith("'") || tok.startsWith('"')) {
      out += `<span class="tok-str">${esc(tok)}</span>`;
    } else if (tok.startsWith('--')) {
      out += `<span class="tok-flag">${esc(tok)}</span>`;
    } else if (tok === '||') {
      out += `<span class="tok-op">${esc(tok)}</span>`;
    } else {
      out += `<span class="tok-num">${esc(tok)}</span>`;
    }
    last = tokenRe.lastIndex;
  }
  if (last < rest.length) out += esc(rest.slice(last));
  return out;
}

function isNaturalNonStepLine(raw) {
  if (!raw) return true;
  if (raw.startsWith('#') || raw.startsWith('>') || raw.startsWith('```') || /^[-*_]{3,}$/.test(raw)) return true;
  const clean = raw
    .replace(/^[-*•]\s*\[[ xX]\]\s*/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/^(?:(?:步骤|Step)\s*)?\d+\s*[.、:：)\]]\s*/i, '')
    .trim();
  if (!clean) return true;
  if (/^(?:\*\*)?(?:应用|App|APP|appId|包名|Bundle\s*ID|标签|Tags?|说明|描述|备注|前置条件|前提)(?:\*\*)?\s*[:：]/i.test(clean)) return true;
  return false;
}

export function highlightNaturalLine(line) {
  if (!line) return '';
  const trimmed = line.trim();
  if (trimmed.startsWith('#') || trimmed.startsWith('>') || trimmed.startsWith('```') || /^[-*_]{3,}$/.test(trimmed)) {
    return `<span class="tok-comment">${esc(line)}</span>`;
  }
  const clean = trimmed
    .replace(/^[-*•]\s*\[[ xX]\]\s*/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/^(?:(?:步骤|Step)\s*)?\d+\s*[.、:：)\]]\s*/i, '')
    .trim();
  if (/^(?:\*\*)?(?:应用|App|APP|appId|包名|Bundle\s*ID|标签|Tags?|说明|描述|备注|前置条件|前提)(?:\*\*)?\s*[:：]/i.test(clean)) {
    return `<span class="tok-var">${esc(line)}</span>`;
  }
  if (/^(?:\*\*)?(?:断言|验证|检查|校验|预期|期望|确保|确认|assert|verify|expect|check)/i.test(clean)) {
    return `<span class="tok-ai">${esc(line)}</span>`;
  }
  if (/^(?:打开|启动|关闭|退出|等待|等|休眠|向下|向上|向左|向右|往下|往上|上滑|下拉|返回|回到桌面|截图|open|close|wait|scroll|back|home)\b/i.test(clean)) {
    return `<span class="tok-cmd">${esc(line)}</span>`;
  }
  return `<span class="tok-str">${esc(line)}</span>`;
}

export function renderCodeHighlight() {
  const hl = $('codeHighlight');
  const code = $('code');
  if (!hl || !code) return;
  const lines = code.value.split('\n');
  const natural = isCurrentNatural();
  hl.innerHTML = lines.map(natural ? highlightNaturalLine : highlightAdLine).join('\n') + '\n';
  hl.scrollTop = code.scrollTop;
  hl.scrollLeft = code.scrollLeft;
}

/* ══ 交互式编辑器 & 单步调试 ══════════════════════════════════════ */
export function renderGutter() {
  renderCodeHighlight();
  const lines = $('code').value.split('\n');
  const gutter = $('gutter');
  const natural = isCurrentNatural();
  gutter.innerHTML = '';
  let stepNo = 0;
  let inCodeBlock = false;
  for (let i = 0; i < Math.max(lines.length, 1); i += 1) {
    const lineNo = i + 1;
    const raw = (lines[i] || '').trim();
    if (natural && raw.startsWith('```')) inCodeBlock = !inCodeBlock;
    const isStep = natural
      ? !inCodeBlock && !isNaturalNonStepLine(raw)
      : Boolean(raw && !raw.startsWith('#'));
    if (isStep) stepNo += 1;
    const curStep = isStep ? stepNo : null;
    const row = document.createElement('div');
    const st = state.lineStatus.get(lineNo);
    const hasErr = state.lineErrors.has(lineNo);
    row.className = `gutter-line${hasErr ? ' err' : st ? ` ${st.status}` : ''}`;
    if (hasErr) row.title = state.lineErrors.get(lineNo);

    if (isStep) {
      const play = document.createElement('button');
      play.className = 'step-play';
      play.textContent = '▶';
      play.title = `单步执行第 ${curStep} 步（第 ${lineNo} 行）`;
      play.onclick = () => runSingleLine(lineNo, raw);
      row.appendChild(play);
    }

    if (st) {
      const tag = document.createElement('span');
      tag.className = 'step-tag';
      tag.textContent = st.status === 'running' ? '…' : st.status === 'passed' ? fmtMs(st.durationMs) : '✕';
      row.appendChild(tag);
    } else if (isStep) {
      const ls = state.lineStats?.[lineNo];
      const idx = document.createElement('span');
      idx.className = 'step-idx';
      if (ls && ls.total >= 2 && (ls.failRate >= 25 || ls.healed >= 2)) {
        idx.textContent = `⚠#${curStep}`;
        idx.style.color = ls.failRate >= 50 ? 'var(--fail)' : '#d97706';
        idx.title = `行级稳定性告警：历史 ${ls.total} 次运行，失败率 ${ls.failRate}%，自愈 ${ls.healed} 次，平均耗时 ${fmtMs(ls.avgMs)}`;
      } else {
        idx.textContent = `#${curStep}`;
        if (ls && ls.total > 0) {
          idx.title = `历史 ${ls.total} 次运行，通过率 ${100 - ls.failRate}%，平均 ${fmtMs(ls.avgMs)}`;
        }
      }
      idx.title = `第 ${curStep} 步`;
      row.appendChild(idx);
    }

    const num = document.createElement('span');
    num.className = 'line-no';
    num.textContent = String(lineNo);
    row.appendChild(num);
    gutter.appendChild(row);
  }
  gutter.scrollTop = $('code').scrollTop;
}

export function detectAppIdFromEditor() {
  const txt = $('code').value || '';
  const m = txt.match(/^\s*open\s+([^\s'"]+)/m);
  if (m) return m[1];
  const nl = txt.match(/(?:应用|App|APP|appId|包名|打开应用|启动)\s*[:：]?\s*`?([A-Za-z][A-Za-z0-9_.-]*\.[A-Za-z0-9_.-]+)`?/i);
  return nl ? nl[1] : null;
}

/* ══ 动态能量连线：左侧执行中脚本 → 中间代码区当前行 ═════════════ */
export function ensureBeamSvg() {
  let svg = $('qiLinkOverlay');
  if (!svg) {
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'qiLinkOverlay';
    svg.innerHTML = `
      <defs>
        <linearGradient id="qiBeamGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#f59e0b" />
          <stop offset="50%" stop-color="#fde047" />
          <stop offset="100%" stop-color="#3b82f6" />
        </linearGradient>
      </defs>
      <path class="qi-beam-glow" id="qiBeamGlow" />
      <path class="qi-beam-core" id="qiBeamCore" />
      <circle id="qiBeamDotA" r="4" fill="#fbbf24" />
      <circle id="qiBeamDotB" r="4.5" fill="#3b82f6" />
    `;
    document.body.appendChild(svg);
  }
  return svg;
}

export function clearExecutionBeam() {
  const svg = $('qiLinkOverlay');
  if (svg) svg.style.display = 'none';
}

export function updateExecutionBeam() {
  if (!isQiFxEnabled() || !state.runningFlowPath || !$('view-workbench')?.classList.contains('active')) {
    clearExecutionBeam();
    return;
  }
  const flowEl = [...document.querySelectorAll('.flow-item')].find((el) => el.dataset.flowPath === state.runningFlowPath);
  const codeEl = $('code');
  const gutterEl = $('gutter');
  if (!flowEl || !codeEl) {
    clearExecutionBeam();
    return;
  }
  const fRect = flowEl.getBoundingClientRect();
  const cRect = (gutterEl || codeEl).getBoundingClientRect();
  const listRect = $('flowList')?.getBoundingClientRect();
  if (!fRect.width || !cRect.width) {
    clearExecutionBeam();
    return;
  }

  // 起点：左侧正在执行脚本条目的右边缘中点（钳位在列表可视区域内）
  const x1 = fRect.right - 2;
  const rawY1 = fRect.top + fRect.height / 2;
  const y1 = listRect ? Math.min(Math.max(rawY1, listRect.top + 8), listRect.bottom - 8) : rawY1;

  // 终点：如果中间正在看这个脚本，连到当前执行行；否则连到代码区顶部标题栏左侧
  let x2 = cRect.left + 2;
  let y2 = cRect.top + 22;
  if (state.current === state.runningFlowPath && state.runningLineNo) {
    const lineHeight = 22;
    const relY = 10 + (Math.max(1, state.runningLineNo) - 1) * lineHeight - codeEl.scrollTop + lineHeight / 2;
    y2 = cRect.top + Math.min(Math.max(relY, 14), cRect.height - 14);
  }

  const dx = Math.max(24, Math.abs(x2 - x1) * 0.55);
  const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;

  const svg = ensureBeamSvg();
  svg.style.display = 'block';
  $('qiBeamGlow').setAttribute('d', d);
  $('qiBeamCore').setAttribute('d', d);
  $('qiBeamDotA').setAttribute('cx', String(x1));
  $('qiBeamDotA').setAttribute('cy', String(y1));
  $('qiBeamDotB').setAttribute('cx', String(x2));
  $('qiBeamDotB').setAttribute('cy', String(y2));
}

window.addEventListener('resize', updateExecutionBeam);
$('flowList')?.addEventListener('scroll', updateExecutionBeam);


export function spawnQiTransferEffect(lineNo, text) {
  if (!isQiFxEnabled() || !text) return;
  const codeEl = $('code');
  const gutterEl = $('gutter');
  const resultTabBtn = document.querySelector('.sub-tab[data-rtab="result"]');
  let targetEl = $('liveRunLog') || $('runDetailBox') || $('rtab-result');
  if (!targetEl || !targetEl.getBoundingClientRect().width) {
    targetEl = resultTabBtn;
  }
  if (!codeEl || !targetEl) return;

  const codeRect = codeEl.getBoundingClientRect();
  const targetRect = targetEl.getBoundingClientRect();
  if (!codeRect.width || !targetRect.width) return;

  // 计算脚本该行在屏幕上的起点坐标
  const lineHeight = 22;
  const relY = 10 + (Math.max(1, lineNo) - 1) * lineHeight - codeEl.scrollTop + lineHeight / 2;
  const clampedY = Math.min(Math.max(relY, 16), codeRect.height - 16);
  const startX = codeRect.left + Math.min(180, codeRect.width * 0.45);
  const startY = codeRect.top + clampedY;

  // 终点：执行日志底部区域
  const endX = targetRect.left + Math.min(120, targetRect.width * 0.35);
  const endY = targetRect.top + Math.min(targetRect.height - 24, Math.max(28, targetRect.height * 0.65));

  // 1. 左侧行号金光闪烁
  const gRow = gutterEl?.children?.[lineNo - 1];
  if (gRow) {
    gRow.classList.add('qi-cast');
    setTimeout(() => gRow.classList.remove('qi-cast'), 700);
  }

  // 2. 黄金脚本胶囊沿抛物线飞入日志
  const pill = document.createElement('div');
  pill.className = 'qi-fly-pill';
  pill.textContent = `✦ ${String(text).slice(0, 48)}`;
  pill.style.left = `${startX}px`;
  pill.style.top = `${startY}px`;
  document.body.appendChild(pill);

  const dx = endX - startX;
  const dy = endY - startY;
  const arcY = Math.min(dy * 0.5 - 64, -48);

  const anim = pill.animate(
    [
      { transform: 'translate(-20%, -50%) scale(0.85)', opacity: 0 },
      { transform: `translate(${dx * 0.18}px, ${arcY * 0.55}px) scale(1.06)`, opacity: 1, offset: 0.22 },
      { transform: `translate(${dx * 0.58}px, ${arcY}px) scale(1.0)`, opacity: 0.98, offset: 0.58 },
      { transform: `translate(${dx}px, ${dy}px) scale(0.72)`, opacity: 0.15 },
    ],
    { duration: 680, easing: 'cubic-bezier(0.22, 0.8, 0.32, 1)', fill: 'forwards' },
  );
  anim.onfinish = () => {
    pill.remove();
    const logEl = $('liveRunLog');
    if (logEl) {
      logEl.classList.remove('qi-impact');
      void logEl.offsetWidth;
      logEl.classList.add('qi-impact');
    }
  };

  // 3. 伴随金色灵气粒子尾迹
  for (let i = 0; i < 7; i += 1) {
    const spark = document.createElement('div');
    spark.className = 'qi-spark';
    const jitterX = (Math.random() - 0.5) * 26;
    const jitterY = (Math.random() - 0.5) * 24;
    spark.style.left = `${startX + jitterX}px`;
    spark.style.top = `${startY + jitterY}px`;
    document.body.appendChild(spark);
    const delay = i * 48;
    const sAnim = spark.animate(
      [
        { transform: 'translate(0, 0) scale(1.1)', opacity: 0.95 },
        { transform: `translate(${dx * 0.55 + jitterX}px, ${arcY + jitterY * 1.4}px) scale(0.8)`, opacity: 0.85, offset: 0.55 },
        { transform: `translate(${dx + jitterX * 0.5}px, ${dy + jitterY * 0.5}px) scale(0.15)`, opacity: 0 },
      ],
      { duration: 640 + i * 25, delay, easing: 'cubic-bezier(0.25, 0.75, 0.35, 1)', fill: 'forwards' },
    );
    sAnim.onfinish = () => spark.remove();
  }
}

export async function runSingleLine(lineNo, rawText) {
  const line = rawText ?? ($('code').value.split('\n')[lineNo - 1] || '').trim();
  if (!line || line.startsWith('#')) {
    toast('当前行是空行或注释');
    return;
  }
  state.lineStatus.set(lineNo, { status: 'running', durationMs: 0 });
  renderGutter();
  spawnQiTransferEffect(lineNo, line);
  $('editorStatus').innerHTML = notice('warn', `单步执行第 ${lineNo} 行：${line} …`);
  try {
    const res = await api('/api/inspector/action', jsonReq('POST', {
      line,
      flow: state.current || null,
      mode: isCurrentNatural() ? 'natural' : 'script',
      appId: detectAppIdFromEditor(),
      platform: $('optPlatform').value,
      device: $('deviceSelect').value || null,
    }));
    state.lineStatus.set(lineNo, { status: res.ok ? 'passed' : 'failed', durationMs: res.durationMs });
    renderGutter();
    $('editorStatus').innerHTML = res.ok
      ? notice('ok', `第 ${lineNo} 行执行成功（${fmtMs(res.durationMs)}）`, res.stdout.slice(0, 200))
      : notice('fail', `第 ${lineNo} 行失败（${fmtMs(res.durationMs)}）`, res.error);
    // 如果右侧正开着实时画面，自动刷新
    if ($('rtab-inspector').classList.contains('active')) captureScreen();
  } catch (err) {
    state.lineStatus.set(lineNo, { status: 'failed', durationMs: 0 });
    renderGutter();
    $('editorStatus').innerHTML = notice('fail', `单步执行出错：${err.message}`);
  }
}

$('code').addEventListener('input', () => {
  state.dirty = true;
  $('currentPath').textContent = (state.current || '未命名') + ' •';
  renderGutter();
});
$('code').addEventListener('scroll', () => {
  $('gutter').scrollTop = $('code').scrollTop;
  const hl = $('codeHighlight');
  if (hl) {
    hl.scrollTop = $('code').scrollTop;
    hl.scrollLeft = $('code').scrollLeft;
  }
  updateExecutionBeam();
});
$('code').addEventListener('keydown', (e) => {
  const el = e.target;
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = el.selectionStart, t = el.selectionEnd;
    el.value = el.value.slice(0, s) + '  ' + el.value.slice(t);
    el.selectionStart = el.selectionEnd = s + 2;
    state.dirty = true;
    renderGutter();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 's') {
    e.preventDefault();
    saveFlow();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === '/') {
    e.preventDefault();
    const val = el.value;
    const s = el.selectionStart;
    const lineStart = val.lastIndexOf('\n', s - 1) + 1;
    const lineEndIdx = val.indexOf('\n', s);
    const lineEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
    const line = val.slice(lineStart, lineEnd);
    const next = /^\s*#\s?/.test(line) ? line.replace(/^(\s*)#\s?/, '$1') : `# ${line}`;
    el.value = val.slice(0, lineStart) + next + val.slice(lineEnd);
    el.selectionStart = el.selectionEnd = lineStart + next.length;
    state.dirty = true;
    renderGutter();
  }
});

export function renderChips() {
  const list = isCurrentNatural() ? NATURAL_CHIPS : CHIPS;
  $('chips').innerHTML = '';
  for (const c of list) {
    const b = document.createElement('span');
    b.className = 'chip';
    b.textContent = c.label;
    b.onclick = () => insertSnippet(c.insert);
    $('chips').appendChild(b);
  }
}

export function insertSnippet(text) {
  const el = $('code');
  const s = el.selectionStart ?? el.value.length;
  const e = el.selectionEnd ?? el.value.length;
  const before = el.value.slice(0, s);
  const snippet = (before && !before.endsWith('\n') ? '\n' : '') + text;
  el.value = el.value.slice(0, s) + snippet + el.value.slice(e);
  const caret = s + snippet.length;
  el.focus();
  const quote = el.value.indexOf('""', s);
  el.selectionStart = el.selectionEnd = quote > -1 && quote < caret + 2 ? quote + 1 : caret;
  state.dirty = true;
  $('currentPath').textContent = (state.current || '未命名') + ' •';
  renderGutter();
}

export async function saveFlow() {
  if (!state.current) {
    $('editorStatus').innerHTML = notice('fail', '请先选择或新建一个用例');
    return;
  }
  try {
    const data = await api('/api/flows/' + encodeURIComponent(state.current), jsonReq('PUT', { content: $('code').value }));
    state.dirty = false;
    $('currentPath').textContent = state.current;
    renderValidation(data.validation);
    loadFlows();
    toast('已保存 ' + state.current);
  } catch (err) {
    $('editorStatus').innerHTML = notice('fail', '保存失败：' + err.message);
  }
}

export async function validateNow(silent) {
  try {
    const data = await api('/api/flows/validate', jsonReq('POST', {
      content: $('code').value,
      path: state.current || null,
      defaultAppId: detectAppIdFromEditor(),
    }));
    renderValidation(data);
  } catch (err) {
    if (!silent) $('editorStatus').innerHTML = notice('fail', '校验失败：' + err.message);
  }
}

export function renderValidation(v) {
  state.lineErrors.clear();
  for (const le of v?.lineErrors || []) {
    state.lineErrors.set(le.line, le.message);
  }
  renderGutter();
  const parts = [];
  if (v?.errors?.length) parts.push(notice('fail', v.errors.join('；')));
  if (v?.warnings?.length) parts.push(notice('warn', v.warnings.join('；')));
  if (!parts.length && v) {
    if (v.mode === 'natural' && v.naturalSummary) {
      const s = v.naturalSummary;
      parts.push(
        notice(
          'ok',
          `💬 自然语言模式 · 共 ${v.stepCount} 步（确定性直译 ${s.direct} 步 · AI 意图 ${s.intent} 步 · AI 断言 ${s.assert} 步）`,
        ),
      );
    } else {
      parts.push(notice('ok', `${v.stepCount} 步，语法通过（支持 # 注释与单步执行）`));
    }
  }
  $('editorStatus').innerHTML = parts.join('<div style="height:6px"></div>');
}


/* ══ AI 一键复盘修脚本弹窗 ════════════════════════════════════════ */
let pendingRepair = null;

export function openRepairModal(data) {
  pendingRepair = data;
  $('repairModalTitle').textContent = `🤖 AI 复盘修复 · ${data.flow}`;
  $('repairSummary').innerHTML = notice('ok', data.summary || 'AI 已生成修复方案');
  $('repairChanges').innerHTML = (data.changes || []).map((c) => `<li>${esc(c)}</li>`).join('');
  const v = data.validation;
  $('repairValidation').innerHTML = v?.ok
    ? notice('ok', `语法校验通过（共 ${v.stepCount} 步）`)
    : notice('warn', `校验提示：${[...(v?.errors || []), ...(v?.warnings || [])].join('；')}`);

  // 逐行高亮新增/改动行
  const origSet = new Set(String(data.originalScript || '').split(/\r?\n/).map((l) => l.trim()));
  const fixedLines = String(data.fixedScript || '').split(/\r?\n/);
  const diffBox = $('repairDiffBox');
  diffBox.innerHTML = '';
  for (const line of fixedLines) {
    const div = document.createElement('div');
    const isNew = line.trim() && !origSet.has(line.trim());
    div.className = `log-line ${isNew ? 'pass' : ''}`;
    div.textContent = (isNew ? '+ ' : '  ') + line;
    diffBox.appendChild(div);
  }
  $('repairModal').classList.remove('hidden');
}

export function closeRepairModal() {
  $('repairModal')?.classList.add('hidden');
  pendingRepair = null;
}

$('closeRepairBtn')?.addEventListener('click', closeRepairModal);
$('repairModalBg')?.addEventListener('click', closeRepairModal);
$('applyRepairBtn')?.addEventListener('click', async () => {
  if (!pendingRepair) return;
  const { flow, fixedScript } = pendingRepair;
  try {
    await api('/api/flows/' + encodeURIComponent(flow), jsonReq('PUT', { content: fixedScript }));
    closeRepairModal();
    toast(`已应用 AI 修复到 ${flow}`);
    await loadFlows();
    if (state.current === flow) openFlow(flow);
  } catch (err) {
    toast('应用失败：' + err.message);
  }
});
