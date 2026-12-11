import {
  $, state, esc, toast, api, jsonReq, copyText,
  getExternalEditorDisplayName, openInExternalEditor, absPathForFlow,
  uiConfirm, uiPrompt,
} from "./core.js";
import { openFlow, closeEditor, updateExecutionBeam } from "./editor.js";
import { runFlows } from "./runs.js";

const COLLAPSED_KEY = 'device_qa_tree_collapsed';
let collapsedDirs = new Set();
try {
  const saved = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]');
  if (Array.isArray(saved)) collapsedDirs = new Set(saved);
} catch {
  /* ignore */
}

function saveCollapsed() {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedDirs]));
  } catch {
    /* ignore */
  }
}

/** 当前在树中聚焦的条目：{ kind: 'file'|'folder', path: string } */
let focusedNode = null;
/** 当前正在树中内联新建的状态：{ parentDir: string, kind: 'file'|'folder' } */
let inlineCreateState = null;

function getActiveProj() {
  return state.currentProjectId
    ? (state.projects || []).find((p) => p.id === state.currentProjectId) || null
    : null;
}

function getActiveBaseDir() {
  const p = getActiveProj();
  return p?.flowDir ? p.flowDir.replace(/^\/+|\/+$/g, '') : '';
}

function getDefaultTargetDir() {
  if (focusedNode?.kind === 'folder' && focusedNode.path) return focusedNode.path;
  if (focusedNode?.kind === 'file' && focusedNode.path.includes('/')) {
    return focusedNode.path.slice(0, focusedNode.path.lastIndexOf('/'));
  }
  return getActiveBaseDir();
}

export async function moveOrRenameFlow(fromPath, defaultTarget) {
  const to = await uiPrompt('修改文件名或移动目录（支持 .ad / .md / .nl）：', defaultTarget || fromPath, {
    title: '✎ 重命名 / 移动用例',
    selectBasename: true,
  });
  if (!to || to === fromPath) return;
  const origExt = (fromPath.match(/\.(ad|ya?ml|md|nl)$/i)?.[0]) || '.ad';
  const normalized = /\.(ad|ya?ml|md|nl)$/i.test(to) ? to : `${to}${origExt}`;
  try {
    await api('/api/flows/rename', jsonReq('POST', { from: fromPath, to: normalized }));
    if (state.current === fromPath) {
      state.current = normalized;
      $('currentPath').textContent = normalized;
    }
    if (state.selectedFlows.has(fromPath)) {
      state.selectedFlows.delete(fromPath);
      state.selectedFlows.add(normalized);
    }
    await loadFlows();
    toast(`已移动/重命名为 ${normalized}`);
  } catch (err) {
    toast('重命名/移动失败：' + err.message);
  }
}

export function startInlineCreate(parentDir = null, kind = 'file') {
  const targetDir = (parentDir !== null && parentDir !== undefined ? parentDir : getDefaultTargetDir()).replace(/^\/+|\/+$/g, '');
  if (targetDir) {
    collapsedDirs.delete(targetDir);
    saveCollapsed();
  }
  inlineCreateState = { parentDir: targetDir, kind };
  renderFlowTree();
}

export async function createFolder(parentDir = null) {
  startInlineCreate(parentDir, 'folder');
}

export async function renameFolder(fromFolder) {
  const baseName = fromFolder.split('/').pop() || fromFolder;
  const parent = fromFolder.includes('/') ? fromFolder.slice(0, fromFolder.lastIndexOf('/')) : '';
  const to = await uiPrompt(`重命名文件夹 "${baseName}" 为：`, baseName, { title: '✎ 重命名文件夹' });
  if (!to || to.trim() === baseName) return;
  const cleanName = to.trim().replace(/^\/+|\/+$/g, '');
  const cleanTo = parent ? `${parent}/${cleanName}` : cleanName;
  try {
    await api('/api/flows/rename-folder', jsonReq('POST', { from: fromFolder, to: cleanTo }));
    if (state.current && state.current.startsWith(fromFolder + '/')) {
      state.current = cleanTo + state.current.slice(fromFolder.length);
      $('currentPath').textContent = state.current;
    }
    await loadFlows();
    toast(`文件夹已重命名为 ${cleanTo}`);
  } catch (err) {
    toast('重命名文件夹失败：' + err.message);
  }
}

export async function deleteFolder(folderPath) {
  const count = (state.flows || []).filter((f) => f.path.startsWith(`${folderPath}/`)).length;
  const msg = count
    ? `确定删除文件夹「${folderPath}」及其中的 ${count} 个用例吗？`
    : `确定删除空文件夹「${folderPath}」吗？`;
  if (!(await uiConfirm(msg, { title: '🗑 删除文件夹' }))) return;
  try {
    await api('/api/flows/delete-folder', jsonReq('POST', { path: folderPath }));
    if (state.current && state.current.startsWith(`${folderPath}/`)) closeEditor();
    if (focusedNode?.path === folderPath) focusedNode = null;
    await loadFlows();
    toast(`已删除文件夹 ${folderPath}`);
  } catch (err) {
    toast('删除文件夹失败：' + err.message);
  }
}

export async function deleteFlowFile(flowPath) {
  if (!(await uiConfirm(`确定删除用例 ${flowPath}？`, { title: '🗑 删除用例' }))) return;
  try {
    await api('/api/flows/' + encodeURIComponent(flowPath), { method: 'DELETE' });
    if (state.current === flowPath) closeEditor();
    state.selectedFlows.delete(flowPath);
    if (focusedNode?.path === flowPath) focusedNode = null;
    await loadFlows();
    toast('已删除');
  } catch (err) {
    toast('删除失败：' + err.message);
  }
}

export function hideContextMenu() {
  document.querySelector('.ctx-menu')?.remove();
}
document.addEventListener('click', hideContextMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideContextMenu(); });

export function showContextMenu(x, y, items) {
  hideContextMenu();
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  for (const it of items) {
    if (it === '---') {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      menu.appendChild(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.className = `ctx-item${it.danger ? ' danger' : ''}`;
    btn.innerHTML = `<span>${esc(it.label)}</span>${it.shortcut ? `<span class="ctx-key">${esc(it.shortcut)}</span>` : ''}`;
    btn.onclick = (ev) => {
      ev.stopPropagation();
      hideContextMenu();
      it.action();
    };
    menu.appendChild(btn);
  }
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;
}

export function buildFileContextMenuItems(flowPath) {
  const edName = getExternalEditorDisplayName();
  return [
    { label: '运行此用例', shortcut: '▶', action: () => runFlows([flowPath]) },
    '---',
    { label: `用 ${edName} 打开`, action: () => openInExternalEditor(flowPath) },
    { label: 'Reveal in Finder', shortcut: '⌥⌘R', action: () => openInExternalEditor(flowPath, 'finder') },
    '---',
    { label: '复制路径', shortcut: '⌥⌘C', action: () => copyText(absPathForFlow(flowPath), '已复制绝对路径') },
    { label: '复制相对路径', shortcut: '⇧⌥⌘C', action: () => copyText(flowPath, '已复制相对路径') },
    '---',
    { label: '重命名 / 移动…', shortcut: 'Enter', action: () => moveOrRenameFlow(flowPath) },
    {
      label: '创建副本…',
      action: async () => {
        const to = await uiPrompt('复制为新路径：', flowPath.replace(/(\.\w+)$/, '-copy$1'), {
          title: '📄 创建用例副本',
          selectBasename: true,
        });
        if (!to) return;
        await api('/api/flows/duplicate', jsonReq('POST', { from: flowPath, to }));
        await loadFlows();
        openFlow(to);
      },
    },
    '---',
    { label: '删除', shortcut: '⌘⌫', danger: true, action: () => deleteFlowFile(flowPath) },
  ];
}

/** 双击 / Enter 原地内联重命名输入框 */
export function startInlineRename(targetEl, initialText, onCommit) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-rename-input';
  input.value = initialText;
  let done = false;

  const finish = async (save) => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (save && next && next !== initialText) {
      await onCommit(next);
    } else {
      renderFlowTree();
    }
  };

  input.onclick = (e) => e.stopPropagation();
  input.ondblclick = (e) => e.stopPropagation();
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  };
  input.onblur = () => finish(true);

  targetEl.replaceWith(input);
  input.focus();
  const dotIdx = initialText.lastIndexOf('.');
  input.setSelectionRange(0, dotIdx > 0 ? dotIdx : initialText.length);
}

/** 构建递归目录树节点 */
function buildNestedTree(flows, folders, baseDir) {
  const root = { name: '', path: baseDir, folders: new Map(), files: [] };
  const prefix = baseDir ? `${baseDir}/` : '';

  const ensureFolder = (relSubPath) => {
    const parts = relSubPath.split('/').filter(Boolean);
    let node = root;
    let acc = baseDir;
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (!node.folders.has(part)) {
        node.folders.set(part, { name: part, path: acc, folders: new Map(), files: [] });
      }
      node = node.folders.get(part);
    }
    return node;
  };

  for (const dir of folders || []) {
    const clean = dir.replace(/^\/+|\/+$/g, '');
    if (!clean) continue;
    if (prefix) {
      if (!clean.startsWith(prefix)) continue;
      const sub = clean.slice(prefix.length);
      if (sub) ensureFolder(sub);
    } else {
      ensureFolder(clean);
    }
  }

  for (const f of flows) {
    const rel = prefix ? f.path.slice(prefix.length) : f.path;
    const slash = rel.lastIndexOf('/');
    const parentNode = slash === -1 ? root : ensureFolder(rel.slice(0, slash));
    parentNode.files.push(f);
  }
  return root;
}

function collectNodeFiles(node) {
  const out = [...node.files];
  for (const sub of node.folders.values()) out.push(...collectNodeFiles(sub));
  return out;
}

async function moveEntryToFolder(payload, targetDir) {
  try {
    const data = JSON.parse(payload);
    if (data.kind === 'folder') {
      const fromFolder = data.path;
      const folderName = fromFolder.split('/').pop();
      const toFolder = targetDir ? `${targetDir}/${folderName}` : folderName;
      if (toFolder === fromFolder || toFolder.startsWith(`${fromFolder}/`)) return;
      await api('/api/flows/rename-folder', jsonReq('POST', { from: fromFolder, to: toFolder }));
      if (state.current && state.current.startsWith(`${fromFolder}/`)) {
        state.current = toFolder + state.current.slice(fromFolder.length);
        $('currentPath').textContent = state.current;
      }
      await loadFlows();
      toast(`已移动文件夹到 ${toFolder}`);
      return;
    }
    const fromPath = data.path;
    const baseName = fromPath.split('/').pop();
    const targetPath = targetDir ? `${targetDir}/${baseName}` : baseName;
    if (targetPath === fromPath) return;
    await api('/api/flows/rename', jsonReq('POST', { from: fromPath, to: targetPath }));
    if (state.current === fromPath) {
      state.current = targetPath;
      $('currentPath').textContent = targetPath;
    }
    await loadFlows();
    toast(`已移动到 ${targetPath}`);
  } catch (err) {
    toast('移动失败：' + err.message);
  }
}

function renderInlineCreateRow(parentDir, kind, depth) {
  const row = document.createElement('div');
  row.className = 'tree-inline-row';
  row.style.paddingLeft = `${8 + depth * 14}px`;

  const icon = document.createElement('span');
  icon.textContent = kind === 'folder' ? '📁' : kind === 'natural' ? '💬' : '📄';
  icon.style.fontSize = '12px';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-rename-input';
  input.placeholder =
    kind === 'folder'
      ? '文件夹名（支持 a/b）…'
      : kind === 'natural'
        ? '自然语言用例名（如 登录验收.md）…'
        : '用例名（如 login.ad 或 验收.md）…';
  let done = false;

  const finish = async (save) => {
    if (done) return;
    done = true;
    inlineCreateState = null;
    const raw = input.value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!save || !raw) {
      renderFlowTree();
      return;
    }
    try {
      if (kind === 'folder') {
        const target = parentDir ? `${parentDir}/${raw}` : raw;
        await api('/api/flows/mkdir', jsonReq('POST', { path: target }));
        focusedNode = { kind: 'folder', path: target };
        await loadFlows();
        toast(`📁 已创建文件夹 ${raw}`);
      } else {
        const isNatural = kind === 'natural' || /\.(md|nl)$/i.test(raw);
        const fileName = /\.(ad|ya?ml|md|nl)$/i.test(raw) ? raw : `${raw}${isNatural ? '.md' : '.ad'}`;
        const target = parentDir ? `${parentDir}/${fileName}` : fileName;
        const activeProj = getActiveProj();
        const defaultApp = activeProj?.appIds?.[0] || 'com.example.app';
        const template = isNatural
          ? `# ${fileName.replace(/\.(md|nl)$/i, '')}\n应用: ${defaultApp}\n\n1. 打开应用 ${defaultApp}\n2. 等待 2 秒\n3. 如果出现活动弹窗或权限提示就关闭它\n4. 验证：首页内容正常展示且无异常弹窗\n5. 关闭应用\n`
          : `open ${defaultApp}\nwait 'label="学习"' 20000\nclose\n`;
        await api('/api/flows/' + encodeURIComponent(target), jsonReq('PUT', {
          content: template,
        }));
        focusedNode = { kind: 'file', path: target };
        await loadFlows();
        openFlow(target);
        toast(`${isNatural ? '💬' : '📄'} 已创建用例 ${fileName}`);
      }
    } catch (err) {
      toast('创建失败：' + err.message);
      renderFlowTree();
    }
  };

  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  };
  input.onblur = () => finish(true);

  row.append(icon, input);
  setTimeout(() => input.focus(), 10);
  return row;
}

/* ══ VS Code 级递归文件树（支持内联新建/重命名、折叠、拖拽、键盘导航） ═ */
export function renderFlowTree() {
  const q = ($('flowSearch')?.value || '').trim().toLowerCase();
  const activeProj = getActiveProj();
  const baseDir = getActiveBaseDir();
  const dirPrefix = baseDir ? `${baseDir}/` : '';

  const filtered = (state.flows || []).filter((f) => {
    if (dirPrefix && !f.path.startsWith(dirPrefix)) return false;
    return !q || f.path.toLowerCase().includes(q);
  });

  const statsByFlow = new Map();
  for (const sf of state.stats?.flows || []) {
    const rawName = String(sf.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (rawName) statsByFlow.set(rawName, sf);
    const baseKey = rawName.replace(/\s+\[(?:第\d+\/\d+轮|数据#\d+)\].*$/, '');
    if (baseKey && !statsByFlow.has(baseKey)) statsByFlow.set(baseKey, sf);
  }

  const visibleFolders = q ? [] : (state.flowFolders || []);
  const tree = buildNestedTree(filtered, visibleFolders, baseDir);

  const box = $('flowList');
  if (!box) return;
  box.tabIndex = 0;

  // 允许拖拽到树空白处移动到当前项目根目录
  box.ondragover = (ev) => {
    if (ev.target === box) {
      ev.preventDefault();
      box.classList.add('root-drag-over');
    }
  };
  box.ondragleave = () => box.classList.remove('root-drag-over');
  box.ondrop = async (ev) => {
    if (ev.target !== box) return;
    ev.preventDefault();
    box.classList.remove('root-drag-over');
    const payload = ev.dataTransfer.getData('application/x-device-qa-node') || ev.dataTransfer.getData('text/plain');
    if (payload) await moveEntryToFolder(payload.startsWith('{') ? payload : JSON.stringify({ kind: 'file', path: payload }), baseDir);
  };
  box.oncontextmenu = (ev) => {
    if (ev.target !== box) return;
    ev.preventDefault();
    showContextMenu(ev.clientX, ev.clientY, [
      { label: '📄 新建用例', action: () => startInlineCreate(baseDir, 'file') },
      { label: '📁 新建文件夹', action: () => startInlineCreate(baseDir, 'folder') },
      '---',
      { label: `用 ${getExternalEditorDisplayName()} 打开目录`, action: () => openInExternalEditor(baseDir) },
      { label: 'Reveal in Finder', shortcut: '⌥⌘R', action: () => openInExternalEditor(baseDir, 'finder') },
    ]);
  };

  const hasContent = tree.folders.size > 0 || tree.files.length > 0 || inlineCreateState;
  if (!hasContent) {
    box.innerHTML = '<div class="empty-state small">暂无用例，点击上方「＋ 新建」或「📁+」开始</div>';
  } else {
    box.innerHTML = '';

    const renderFileRow = (f, depth) => {
      const normPath = String(f.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const st = statsByFlow.get(normPath) || statsByFlow.get(f.name);
      const isExecuting = state.runningFlowPath === f.path;
      const dotCls = isExecuting
        ? 'busy'
        : !st
          ? ''
          : st.lastStatus === 'failed'
            ? 'bad'
            : st.lastStatus === 'passed'
              ? (st.flaky || st.passRate < 80 ? 'warn' : 'on')
              : st.passRate === 100
                ? 'on'
                : st.passRate >= 50
                  ? 'warn'
                  : 'bad';
      const item = document.createElement('div');
      const isFocused = focusedNode?.kind === 'file' && focusedNode.path === f.path;
      item.className = `flow-item${state.current === f.path ? ' active' : ''}${isExecuting ? ' executing' : ''}${isFocused ? ' focused' : ''}`;
      item.style.paddingLeft = `${10 + depth * 14}px`;
      item.dataset.nodeKind = 'file';
      item.dataset.nodePath = f.path;
      item.dataset.flowPath = f.path;
      item.title = `${f.path}（双击或按 Enter 重命名，拖拽移动目录）`;
      item.draggable = true;
      item.ondragstart = (ev) => {
        const data = JSON.stringify({ kind: 'file', path: f.path });
        ev.dataTransfer.setData('application/x-device-qa-node', data);
        ev.dataTransfer.setData('text/plain', f.path);
        ev.dataTransfer.effectAllowed = 'move';
      };

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = state.selectedFlows.has(f.path);
      cb.onclick = (ev) => {
        ev.stopPropagation();
        if (cb.checked) state.selectedFlows.add(f.path);
        else state.selectedFlows.delete(f.path);
        updateBatchBtn();
      };

      const dot = document.createElement('span');
      dot.className = `dot ${dotCls}`;
      dot.title = isExecuting
        ? '执行中'
        : !st
          ? '尚未运行'
          : `最近：${st.lastStatus === 'passed' ? '通过' : st.lastStatus === 'failed' ? '失败' : st.lastStatus || '未知'} · 历史通过率 ${st.passRate}%（${st.passed}/${st.total}）`;

      const isNat = /\.(md|nl)$/i.test(f.path);
      const nameEl = document.createElement('span');
      nameEl.className = 'name';
      const displayName = f.path.split('/').pop() || f.path;
      nameEl.textContent = isNat ? `💬 ${displayName}` : `📜 ${displayName}`;
      nameEl.ondblclick = (ev) => {
        ev.stopPropagation();
        const parent = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
        startInlineRename(nameEl, displayName, async (nextName) => {
          const origExt = (f.path.match(/\.(ad|ya?ml|md|nl)$/i)?.[0]) || '.ad';
          const clean = /\.(ad|ya?ml|md|nl)$/i.test(nextName) ? nextName : `${nextName}${origExt}`;
          const targetPath = parent ? `${parent}/${clean}` : clean;
          try {
            await api('/api/flows/rename', jsonReq('POST', { from: f.path, to: targetPath }));
            if (state.current === f.path) {
              state.current = targetPath;
              $('currentPath').textContent = targetPath;
            }
            focusedNode = { kind: 'file', path: targetPath };
            await loadFlows();
            toast(`已重命名为 ${clean}`);
          } catch (err) {
            toast('重命名失败：' + err.message);
            renderFlowTree();
          }
        });
      };

      const hoverActs = document.createElement('span');
      hoverActs.className = 'tree-hover-acts';

      const runOneBtn = document.createElement('button');
      runOneBtn.className = 'tree-act-btn';
      runOneBtn.textContent = '▶';
      runOneBtn.title = '运行此用例';
      runOneBtn.onclick = (ev) => { ev.stopPropagation(); runFlows([f.path]); };

      const delBtn = document.createElement('button');
      delBtn.className = 'tree-act-btn danger';
      delBtn.textContent = '🗑';
      delBtn.title = '删除用例';
      delBtn.onclick = (ev) => { ev.stopPropagation(); deleteFlowFile(f.path); };

      hoverActs.append(runOneBtn, delBtn);
      item.append(cb, dot, nameEl);

      if (isExecuting) {
        const tag = document.createElement('span');
        tag.className = 'flow-exec-tag';
        tag.textContent = '⚡执行中';
        item.appendChild(tag);
      } else if (st && st.total > 0) {
        const rate = document.createElement('span');
        rate.className = 'rate';
        rate.textContent = `${st.passRate}%`;
        item.appendChild(rate);
      }
      item.appendChild(hoverActs);

      item.onclick = () => {
        focusedNode = { kind: 'file', path: f.path };
        openFlow(f.path);
      };
      item.oncontextmenu = (ev) => {
        ev.preventDefault();
        focusedNode = { kind: 'file', path: f.path };
        showContextMenu(ev.clientX, ev.clientY, buildFileContextMenuItems(f.path));
      };
      return item;
    };

    const renderNode = (node, depth, container) => {
      // 如果正在这个目录内联新建，先渲染内联输入框
      if (inlineCreateState && inlineCreateState.parentDir === node.path) {
        container.appendChild(renderInlineCreateRow(node.path, inlineCreateState.kind, depth));
      }

      // 先渲染子文件夹（按名称排序，VS Code 风格）
      const sortedFolders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const sub of sortedFolders) {
        const isCollapsed = !q && collapsedDirs.has(sub.path);
        const allSubFiles = collectNodeFiles(sub);
        const isFocused = focusedNode?.kind === 'folder' && focusedNode.path === sub.path;

        const row = document.createElement('div');
        row.className = `tree-folder-row${isFocused ? ' focused' : ''}`;
        row.style.paddingLeft = `${6 + depth * 14}px`;
        row.dataset.nodeKind = 'folder';
        row.dataset.nodePath = sub.path;
        row.draggable = true;
        row.ondragstart = (ev) => {
          const data = JSON.stringify({ kind: 'folder', path: sub.path });
          ev.dataTransfer.setData('application/x-device-qa-node', data);
          ev.dataTransfer.effectAllowed = 'move';
        };
        row.ondragover = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          row.classList.add('drag-over');
        };
        row.ondragleave = () => row.classList.remove('drag-over');
        row.ondrop = async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          row.classList.remove('drag-over');
          const payload = ev.dataTransfer.getData('application/x-device-qa-node') || ev.dataTransfer.getData('text/plain');
          if (payload) await moveEntryToFolder(payload.startsWith('{') ? payload : JSON.stringify({ kind: 'file', path: payload }), sub.path);
        };

        const chev = document.createElement('span');
        chev.className = `tree-chevron${isCollapsed ? '' : ' open'}`;
        chev.textContent = '▸';

        const icon = document.createElement('span');
        icon.textContent = isCollapsed ? '📁' : '📂';
        icon.style.fontSize = '12px';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'tree-folder-name';
        nameSpan.textContent = sub.name;
        nameSpan.ondblclick = (ev) => {
          ev.stopPropagation();
          const parent = sub.path.includes('/') ? sub.path.slice(0, sub.path.lastIndexOf('/')) : '';
          startInlineRename(nameSpan, sub.name, async (nextName) => {
            const clean = nextName.replace(/^\/+|\/+$/g, '');
            const toPath = parent ? `${parent}/${clean}` : clean;
            try {
              await api('/api/flows/rename-folder', jsonReq('POST', { from: sub.path, to: toPath }));
              if (state.current && state.current.startsWith(`${sub.path}/`)) {
                state.current = toPath + state.current.slice(sub.path.length);
                $('currentPath').textContent = state.current;
              }
              focusedNode = { kind: 'folder', path: toPath };
              await loadFlows();
              toast(`文件夹已重命名为 ${clean}`);
            } catch (err) {
              toast('重命名文件夹失败：' + err.message);
              renderFlowTree();
            }
          });
        };

        const countSpan = document.createElement('span');
        countSpan.className = 'tree-folder-count';
        countSpan.textContent = String(allSubFiles.length);

        const acts = document.createElement('span');
        acts.className = 'tree-hover-acts';

        const addFileBtn = document.createElement('button');
        addFileBtn.className = 'tree-act-btn';
        addFileBtn.textContent = '📄+';
        addFileBtn.title = '在此文件夹新建用例';
        addFileBtn.onclick = (ev) => { ev.stopPropagation(); startInlineCreate(sub.path, 'file'); };

        const addDirBtn = document.createElement('button');
        addDirBtn.className = 'tree-act-btn';
        addDirBtn.textContent = '📁+';
        addDirBtn.title = '在此文件夹新建子目录';
        addDirBtn.onclick = (ev) => { ev.stopPropagation(); startInlineCreate(sub.path, 'folder'); };

        const runBtn = document.createElement('button');
        runBtn.className = 'tree-act-btn';
        runBtn.textContent = '▶';
        runBtn.title = `运行「${sub.name}」下全部 ${allSubFiles.length} 个用例`;
        runBtn.onclick = (ev) => {
          ev.stopPropagation();
          if (!allSubFiles.length) return toast('该文件夹下暂无用例');
          runFlows(allSubFiles.map((x) => x.path), `组 · ${sub.name}`);
        };

        const delDirBtn = document.createElement('button');
        delDirBtn.className = 'tree-act-btn danger';
        delDirBtn.textContent = '🗑';
        delDirBtn.title = '删除文件夹';
        delDirBtn.onclick = (ev) => { ev.stopPropagation(); deleteFolder(sub.path); };

        acts.append(addFileBtn, addDirBtn, runBtn, delDirBtn);
        row.append(chev, icon, nameSpan, countSpan, acts);

        row.onclick = () => {
          focusedNode = { kind: 'folder', path: sub.path };
          if (collapsedDirs.has(sub.path)) collapsedDirs.delete(sub.path);
          else collapsedDirs.add(sub.path);
          saveCollapsed();
          renderFlowTree();
        };
        row.oncontextmenu = (ev) => {
          ev.preventDefault();
          focusedNode = { kind: 'folder', path: sub.path };
          showContextMenu(ev.clientX, ev.clientY, [
            { label: '📄 新建用例', action: () => startInlineCreate(sub.path, 'file') },
            { label: '📁 新建子文件夹', action: () => startInlineCreate(sub.path, 'folder') },
            '---',
            { label: `▶ 运行全部 (${allSubFiles.length})`, action: () => allSubFiles.length ? runFlows(allSubFiles.map((x) => x.path), `组 · ${sub.name}`) : toast('该文件夹下暂无用例') },
            '---',
            { label: `用 ${getExternalEditorDisplayName()} 打开`, action: () => openInExternalEditor(sub.path) },
            { label: 'Reveal in Finder', shortcut: '⌥⌘R', action: () => openInExternalEditor(sub.path, 'finder') },
            { label: '复制文件夹路径', shortcut: '⌥⌘C', action: () => copyText(absPathForFlow(sub.path), '已复制文件夹路径') },
            '---',
            { label: '重命名…', shortcut: 'Enter', action: () => renameFolder(sub.path) },
            { label: '删除文件夹', shortcut: '⌘⌫', danger: true, action: () => deleteFolder(sub.path) },
          ]);
        };

        container.appendChild(row);

        if (!isCollapsed) {
          const childWrap = document.createElement('div');
          childWrap.className = 'tree-children';
          renderNode(sub, depth + 1, childWrap);
          container.appendChild(childWrap);
        }
      }

      // 再渲染当前层级的文件
      const sortedFiles = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
      for (const f of sortedFiles) {
        container.appendChild(renderFileRow(f, depth));
      }
    };

    renderNode(tree, 0, box);
  }

  $('flowHint').textContent = `${filtered.length} 个用例 · ⌘P 快速跳转 · 拖拽移动`;
  updateBatchBtn();
  requestAnimationFrame(updateExecutionBeam);
}

/* ══ 键盘导航（VS Code Explorer 快捷键：↑↓←→ / Enter / Space / ⌘⌫） ═ */
function initTreeKeyboardNav() {
  const box = $('flowList');
  if (!box || box.dataset.kbBound) return;
  box.dataset.kbBound = '1';
  box.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    const rows = [...box.querySelectorAll('[data-node-path]')];
    if (!rows.length) return;
    let idx = focusedNode ? rows.findIndex((r) => r.dataset.nodePath === focusedNode.path && r.dataset.nodeKind === focusedNode.kind) : -1;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = rows[Math.min(rows.length - 1, idx + 1)];
      if (next) {
        focusedNode = { kind: next.dataset.nodeKind, path: next.dataset.nodePath };
        renderFlowTree();
        box.querySelector(`[data-node-path="${CSS.escape(focusedNode.path)}"]`)?.scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = rows[Math.max(0, idx <= 0 ? 0 : idx - 1)];
      if (prev) {
        focusedNode = { kind: prev.dataset.nodeKind, path: prev.dataset.nodePath };
        renderFlowTree();
        box.querySelector(`[data-node-path="${CSS.escape(focusedNode.path)}"]`)?.scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'ArrowRight' && focusedNode?.kind === 'folder') {
      e.preventDefault();
      collapsedDirs.delete(focusedNode.path);
      saveCollapsed();
      renderFlowTree();
    } else if (e.key === 'ArrowLeft' && focusedNode?.kind === 'folder') {
      e.preventDefault();
      collapsedDirs.add(focusedNode.path);
      saveCollapsed();
      renderFlowTree();
    } else if (e.key === ' ' && focusedNode?.kind === 'file') {
      e.preventDefault();
      openFlow(focusedNode.path);
    } else if (e.key === 'Enter' && focusedNode) {
      e.preventDefault();
      const el = box.querySelector(`[data-node-path="${CSS.escape(focusedNode.path)}"]`);
      const nameTarget = el?.querySelector(focusedNode.kind === 'folder' ? '.tree-folder-name' : '.name');
      nameTarget?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    } else if ((e.metaKey || e.ctrlKey) && e.key === 'Backspace' && focusedNode) {
      e.preventDefault();
      if (focusedNode.kind === 'folder') deleteFolder(focusedNode.path);
      else deleteFlowFile(focusedNode.path);
    }
  });
}

/* ══ VS Code Quick Open (⌘P 快速模糊跳转用例) ═════════════════════ */
export function openQuickOpen() {
  document.querySelector('.quick-open-backdrop')?.remove();
  const backdrop = document.createElement('div');
  backdrop.className = 'quick-open-backdrop';
  const box = document.createElement('div');
  box.className = 'quick-open-box';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'quick-open-input';
  input.placeholder = '输入用例名快速打开（↑↓ 选择，Enter 打开，Esc 关闭）…';
  const list = document.createElement('div');
  list.className = 'quick-open-list';
  box.append(input, list);
  backdrop.appendChild(box);
  document.body.appendChild(backdrop);

  let activeIdx = 0;
  let matches = [];
  const close = () => backdrop.remove();

  const render = () => {
    const q = input.value.trim().toLowerCase();
    matches = (state.flows || []).filter((f) => !q || f.path.toLowerCase().includes(q)).slice(0, 30);
    if (activeIdx >= matches.length) activeIdx = Math.max(0, matches.length - 1);
    list.innerHTML = '';
    if (!matches.length) {
      list.innerHTML = '<div class="small muted" style="padding:12px; text-align:center">没有匹配的用例</div>';
      return;
    }
    matches.forEach((f, i) => {
      const row = document.createElement('div');
      row.className = `quick-open-item${i === activeIdx ? ' active' : ''}`;
      const base = f.path.split('/').pop();
      const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
      row.innerHTML = `<span>${/\.(md|nl)$/i.test(f.path) ? '💬' : '📜'} ${esc(base)}</span><span class="quick-open-path">${esc(dir)}</span>`;
      row.onclick = () => {
        close();
        focusedNode = { kind: 'file', path: f.path };
        openFlow(f.path);
      };
      list.appendChild(row);
    });
  };

  input.oninput = () => { activeIdx = 0; render(); };
  input.onkeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); activeIdx = Math.min(matches.length - 1, activeIdx + 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); activeIdx = Math.max(0, activeIdx - 1); render(); }
    else if (e.key === 'Enter' && matches[activeIdx]) {
      e.preventDefault();
      const target = matches[activeIdx];
      close();
      focusedNode = { kind: 'file', path: target.path };
      openFlow(target.path);
    }
  };
  backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
  render();
  setTimeout(() => input.focus(), 10);
}

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
    e.preventDefault();
    openQuickOpen();
  }
});

export function updateBatchBtn() {
  const n = state.selectedFlows.size;
  const btn = $('runSelectedBtn');
  if (!btn) return;
  btn.textContent = `运行选中 (${n})`;
  btn.disabled = n === 0;
}

export async function loadFlows() {
  const data = await api('/api/flows');
  state.flows = data.flows || [];
  state.flowFolders = data.folders || [];
  initTreeKeyboardNav();
  renderFlowTree();
  if (state.current && !state.flows.some((f) => f.path === state.current)) closeEditor();
}

$('newFolderBtn')?.addEventListener('click', () => startInlineCreate(null, 'folder'));
$('newNaturalFlowBtn')?.addEventListener('click', () => startInlineCreate(null, 'natural'));
