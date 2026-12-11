// ── 公共状态、工具函数、HTTP 封装与主题 ───────────────────────────
export const nav = { switchView: () => {}, loadMeta: () => {} };

export const $ = (id) => document.getElementById(id);

export const state = {
  flows: [],
  projects: [],
  currentProjectId: localStorage.getItem('device_qa_project') || '',
  selectedFlows: new Set(),
  selectedRuns: new Set(),
  current: null,
  dirty: false,
  lineErrors: new Map(),     // lineNo -> message
  lineStatus: new Map(),     // lineNo -> { status, durationMs }
  liveStepByFlow: new Map(), // flowPath -> Map<lineNo, { status, durationMs }>
  runningFlowPath: null,
  runningLineNo: null,
  activeRunId: null,
  viewingRunId: null,
  runs: [],
  stats: null,
  inspectorMode: 'pick',     // 'pick' | 'record'
  inspectorData: null,
  diffMode: 'slider',        // 'slider' | 'pixel'
  lightboxItems: [],
  lightboxIndex: 0,
};

export const CHIPS = [
  { label: 'open', insert: 'open com.example.app' },
  { label: 'wait', insert: "wait 'label=\"\"' 15000" },
  { label: 'press', insert: "press 'label=\"\"'" },
  { label: 'fill', insert: 'fill \'label=""\' ""' },
  { label: 'scroll until', insert: "scroll down --until 'label=\"\"'" },
  { label: 'screenshot', insert: 'screenshot' },
  { label: 'back', insert: 'back' },
  { label: '备选选择器', insert: "'label=\"\" || label=\"\"'" },
  { label: '🤖 ai弹窗', insert: 'ai "如果有更新弹窗、活动浮层或权限框就关掉它"' },
  { label: '🤖 ai-assert', insert: 'ai-assert "当前页面已正常展示内容"' },
  { label: 'close', insert: 'close' },
];

export const NATURAL_CHIPS = [
  { label: '📱 打开应用', insert: '打开应用 com.example.app' },
  { label: '⏱ 等待 2 秒', insert: '等待 2 秒' },
  { label: '👆 点击按钮', insert: '点击「」按钮' },
  { label: '⌨️ 输入文本', insert: '在「」输入框输入 ""' },
  { label: '📜 向下滚动', insert: '向下滚动页面' },
  { label: '🚫 关弹窗', insert: '如果出现活动弹窗、更新提示或权限框就关闭它' },
  { label: '✅ 断言验证', insert: '验证：页面正常展示核心内容且无报错弹窗' },
  { label: '↩ 返回', insert: '返回上一页' },
  { label: '⏹ 关闭应用', insert: '关闭应用' },
];

export function isNaturalFlowPath(flowPath, content = '') {
  if (flowPath && /\.(md|nl)$/i.test(String(flowPath))) return true;
  if (content) {
    const head = String(content).split(/\r?\n/).slice(0, 12);
    if (head.some((l) => /^\s*#?\s*@?mode\s*[:=]\s*(natural|nl|markdown)\b/i.test(l))) return true;
  }
  return false;
}

export function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

export function fmtMs(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`;
}

export function fmtTime(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch {
    return iso;
  }
}

export function badge(s) {
  return `<span class="badge ${esc(s)}">${esc(s)}</span>`;
}

export function notice(kind, text, detail) {
  const icon = kind === 'ok' ? '✓' : kind === 'warn' ? '⚠' : '✕';
  return `<div class="notice ${kind}"><span>${icon}</span><span>${esc(text)}${detail ? `<br><span class="mono small">${esc(detail)}</span>` : ''}</span></div>`;
}

let toastTimer = null;
export function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

export function getCurrentUserName() {
  return (localStorage.getItem('device_qa_user_name') || '').trim();
}

export function setCurrentUserName(name) {
  const clean = String(name || '').trim().slice(0, 48);
  if (clean) localStorage.setItem('device_qa_user_name', clean);
  else localStorage.removeItem('device_qa_user_name');
  return clean;
}

export function getCurrentUserToken() {
  return (localStorage.getItem('device_qa_user_token') || '').trim();
}

export function setCurrentUserToken(token) {
  const clean = String(token || '').trim();
  if (clean) localStorage.setItem('device_qa_user_token', clean);
  else localStorage.removeItem('device_qa_user_token');
  return clean;
}

export async function api(pathname, options = {}) {
  const headers = new Headers(options.headers || {});
  const userName = getCurrentUserName();
  const userToken = getCurrentUserToken();
  if (userName && !headers.has('x-qa-user')) headers.set('x-qa-user', userName);
  if (userToken && !headers.has('authorization')) headers.set('authorization', `Bearer ${userToken}`);
  const res = await fetch(pathname, { ...options, headers });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  if (!res.ok) throw new Error((body && (body.message || body.error)) || `HTTP ${res.status}`);
  return body;
}
export const jsonReq = (method, body) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});


export function switchRightTab(name) {
  document.querySelectorAll('.sub-tab').forEach((b) => b.classList.toggle('active', b.dataset.rtab === name));
  document.querySelectorAll('.rtab-panel').forEach((p) => p.classList.toggle('active', p.id === `rtab-${name}`));
}

export function getExternalEditor() {
  const saved = localStorage.getItem('device_qa_ext_editor') || 'cursor';
  if (saved === 'custom') {
    return localStorage.getItem('device_qa_ext_editor_custom') || 'system';
  }
  return saved;
}

export function getExternalEditorDisplayName() {
  const ed = getExternalEditor();
  const names = { cursor: 'Cursor', vscode: 'VS Code', antigravity: 'Antigravity', zed: 'Zed', trae: 'Trae', sublime: 'Sublime Text', finder: 'Finder', system: '默认应用' };
  return names[ed] || ed;
}

export function updateExternalEditorBtnLabel() {
  const btn = $('moreFlowBtn');
  if (btn) btn.title = `更多操作（当前外部编辑器：${getExternalEditorDisplayName()}）`;
}

export async function openInExternalEditor(relPath, overrideEditor) {
  const editor = overrideEditor || getExternalEditor();
  try {
    await api('/api/flows/open-external', jsonReq('POST', { path: relPath || '', editor }));
    toast(editor === 'finder' ? `已在 Finder 中显示 ${relPath || 'flows/'}` : `已用 ${editor} 打开 ${relPath || 'flows/'}`);
  } catch (err) {
    toast('外部打开失败：' + err.message);
  }
}

export function absPathForFlow(relPath) {
  const found = state.flows.find((f) => f.path === relPath);
  if (found?.absolutePath) return found.absolutePath;
  if (state.flowsDirAbs) return relPath ? `${state.flowsDirAbs}/${relPath}` : state.flowsDirAbs;
  return relPath || '';
}

/* ══ 「传功」黄金飞入特效：脚本行 → 抛物线金光飞入右侧执行日志 ══ */
export function isQiFxEnabled() {
  return localStorage.getItem('device_qa_qi_fx') !== '0';
}

export function dayKey(iso) {
  const d = iso ? new Date(iso) : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function dayLabel(key) {
  const today = dayKey(new Date().toISOString());
  const yest = dayKey(new Date(Date.now() - 86400000).toISOString());
  if (key === today) return `今天 · ${key}`;
  if (key === yest) return `昨天 · ${key}`;
  return key;
}

export function fmtClock(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* ══ 自定义应用内对话框（全面替代浏览器原生 alert/confirm/prompt） ═ */
function openUiDialog({ title = '提示', message = '', mode = 'alert', defaultValue = '', placeholder = '', okText = '确定', cancelText = '取消', danger = false, selectBasename = false } = {}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'ui-dialog-backdrop';

    const card = document.createElement('div');
    card.className = 'ui-dialog-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');

    const titleEl = document.createElement('div');
    titleEl.className = 'ui-dialog-title';
    titleEl.textContent = title;
    card.appendChild(titleEl);

    if (message) {
      const msgEl = document.createElement('div');
      msgEl.className = 'ui-dialog-msg';
      msgEl.textContent = message;
      card.appendChild(msgEl);
    }

    let inputEl = null;
    if (mode === 'prompt') {
      inputEl = document.createElement('input');
      inputEl.type = 'text';
      inputEl.className = 'ui-dialog-input';
      inputEl.value = defaultValue ?? '';
      if (placeholder) inputEl.placeholder = placeholder;
      card.appendChild(inputEl);
    }

    const actions = document.createElement('div');
    actions.className = 'ui-dialog-actions';

    let settled = false;
    const close = (val) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      resolve(val);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(mode === 'confirm' ? false : mode === 'prompt' ? null : undefined);
      } else if (e.key === 'Enter' && (mode !== 'prompt' || document.activeElement === inputEl)) {
        e.preventDefault();
        e.stopPropagation();
        close(mode === 'confirm' ? true : mode === 'prompt' ? inputEl.value : undefined);
      }
    };
    document.addEventListener('keydown', onKey, true);

    if (mode !== 'alert') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'ghost';
      cancelBtn.textContent = cancelText;
      cancelBtn.onclick = () => close(mode === 'confirm' ? false : null);
      actions.appendChild(cancelBtn);
    }

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    if (danger) okBtn.className = 'danger';
    okBtn.textContent = okText;
    okBtn.onclick = () => close(mode === 'confirm' ? true : mode === 'prompt' ? inputEl.value : undefined);
    actions.appendChild(okBtn);

    card.appendChild(actions);
    backdrop.appendChild(card);
    backdrop.onclick = (e) => {
      if (e.target === backdrop) close(mode === 'confirm' ? false : mode === 'prompt' ? null : undefined);
    };
    document.body.appendChild(backdrop);

    setTimeout(() => {
      if (inputEl) {
        inputEl.focus();
        if (selectBasename) {
          const val = inputEl.value;
          const slash = val.lastIndexOf('/');
          const dot = val.lastIndexOf('.');
          inputEl.setSelectionRange(slash + 1, dot > slash ? dot : val.length);
        } else {
          inputEl.select();
        }
      } else {
        okBtn.focus();
      }
    }, 10);
  });
}

export function uiAlert(message, opts = {}) {
  return openUiDialog({ title: opts.title || '⚠️ 提示', message, mode: 'alert', okText: opts.okText || '知道了' });
}

export function uiConfirm(message, opts = {}) {
  const isDanger = opts.danger ?? /删除|清空|中止|停止/.test(String(message || ''));
  return openUiDialog({
    title: opts.title || (isDanger ? '⚠️ 确认操作' : '确认'),
    message,
    mode: 'confirm',
    okText: opts.okText || (isDanger ? '确认删除' : '确定'),
    cancelText: opts.cancelText || '取消',
    danger: isDanger,
  });
}

export function uiPrompt(message, defaultValue = '', opts = {}) {
  return openUiDialog({
    title: opts.title || '输入',
    message,
    mode: 'prompt',
    defaultValue,
    placeholder: opts.placeholder || '',
    okText: opts.okText || '确定',
    cancelText: opts.cancelText || '取消',
    selectBasename: opts.selectBasename ?? false,
  });
}

export async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg || '已复制到剪贴板');
  } catch {
    await uiPrompt('浏览器未授予剪贴板权限，请手动复制：', text, { title: '📋 复制内容', okText: '关闭' });
  }
}

/* ══ 主题切换（浅色 / 深色 / 跟随系统） ═══════════════════════════ */
const mediaDark = window.matchMedia?.('(prefers-color-scheme: dark)');

export function applyTheme(mode) {
  const pref = mode || localStorage.getItem('device_qa_theme') || 'system';
  const resolved = pref === 'system' ? (mediaDark?.matches ? 'dark' : 'light') : pref;
  document.documentElement.dataset.theme = resolved;
  const btn = $('themeToggleBtn');
  if (btn) {
    btn.textContent = pref === 'dark' ? '🌙' : pref === 'light' ? '☀️' : '💻';
    btn.title = `当前主题：${pref === 'dark' ? '深色' : pref === 'light' ? '浅色' : '跟随系统'}（点击切换）`;
  }
  if ($('prefTheme')) $('prefTheme').value = pref;
}

mediaDark?.addEventListener?.('change', () => {
  if ((localStorage.getItem('device_qa_theme') || 'system') === 'system') applyTheme('system');
});

$('themeToggleBtn')?.addEventListener('click', () => {
  const cur = localStorage.getItem('device_qa_theme') || 'system';
  const next = cur === 'system' ? 'dark' : cur === 'dark' ? 'light' : 'system';
  localStorage.setItem('device_qa_theme', next);
  applyTheme(next);
  toast(`已切换主题：${next === 'dark' ? '深色模式' : next === 'light' ? '浅色模式' : '跟随系统'}`);
});

$('prefTheme')?.addEventListener('change', () => {
  const next = $('prefTheme').value;
  localStorage.setItem('device_qa_theme', next);
  applyTheme(next);
});
