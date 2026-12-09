import { $, state, esc, api, jsonReq, toast, fmtTime, uiConfirm, nav } from './core.js';
import { loadFlows, renderFlowTree } from './flows.js';

let editingProjectId = null;
let viewingMemoryProjectId = null;

export function getActiveProject() {
  if (!state.currentProjectId) return null;
  return (state.projects || []).find((p) => p.id === state.currentProjectId) || null;
}

export function renderSidebarProjectSummary() {
  const active = getActiveProject();
  const titleEl = $('sidebarProjectTitle');
  const metaEl = $('sidebarProjectMeta');
  const memBtn = $('sidebarProjectMemBtn');
  if (titleEl) {
    titleEl.textContent = active ? `📁 ${active.name}` : '📁 全部项目';
  }
  if (metaEl) {
    if (active) {
      const bits = [];
      if (active.appIds?.[0]) bits.push(active.appIds[0]);
      if (active.repoPath) bits.push('🔗 已关联源码');
      metaEl.textContent = bits.join(' · ') || '已绑定项目维度';
      metaEl.title = active.repoPath ? `源码路径：${active.repoPath}` : '';
    } else {
      metaEl.textContent = `共 ${(state.projects || []).length} 个项目 · 点击顶栏切换`;
      metaEl.title = '';
    }
  }
  if (memBtn) {
    memBtn.textContent = active ? `🧠 记忆(${active.memoryCount || 0})` : '📁 项目';
  }
}

export function updateProjectPickerBtn() {
  const btn = $('projectPickerBtn');
  if (!btn) return;
  const active = getActiveProject();
  btn.textContent = active ? `📁 ${active.name} ▾` : '📁 全部项目 ▾';
}

export function openProjectsListModal() {
  $('projectsListModal')?.classList.remove('hidden');
  loadProjects();
}

export function closeProjectsListModal() {
  $('projectsListModal')?.classList.add('hidden');
}

export async function loadProjects() {
  try {
    const res = await api('/api/projects');
    state.projects = res.projects || [];
    const savedRaw = (() => {
      try {
        return localStorage.getItem('device_qa_project');
      } catch {
        return null;
      }
    })();
    if (savedRaw === null && state.projects.length > 0 && !state.currentProjectId) {
      state.currentProjectId = state.projects[0].id;
    } else if (state.currentProjectId && !state.projects.some((p) => p.id === state.currentProjectId)) {
      state.currentProjectId = state.projects[0]?.id || '';
    }
    updateProjectPickerBtn();
    renderSidebarProjectSummary();
    renderFlowTree();
    renderProjectsPage();
  } catch {
    /* ignore */
  }
}

export function selectProject(projectId) {
  state.currentProjectId = projectId || '';
  if (state.currentProjectId) viewingMemoryProjectId = state.currentProjectId;
  try {
    localStorage.setItem('device_qa_project', state.currentProjectId);
  } catch {
    /* ignore */
  }
  updateProjectPickerBtn();
  renderSidebarProjectSummary();
  renderFlowTree();
  renderProjectsPage();
  nav.onProjectChange?.(state.currentProjectId);
}

function closeProjectModal() {
  $('projectModal')?.classList.add('hidden');
}

export function openCreateProjectModal() {
  editingProjectId = null;
  $('projForm')?.reset();
  if ($('projFormTitle')) $('projFormTitle').textContent = '＋ 新建项目';
  if ($('projSubmitBtn')) $('projSubmitBtn').textContent = '＋ 创建项目';
  $('projectModal')?.classList.remove('hidden');
  setTimeout(() => $('projName')?.focus(), 20);
}

export function openEditProjectModal(p) {
  editingProjectId = p.id;
  $('projName').value = p.name || '';
  $('projAppIds').value = (p.appIds || []).join(', ');
  $('projFlowDir').value = p.flowDir || '';
  $('projRepoPath').value = p.repoPath || '';
  $('projGitUrl').value = p.gitUrl || '';
  $('projNavigation').value = p.navigation || '';
  $('projPopups').value = p.popups || '';
  if ($('projPopupRules')) $('projPopupRules').value = (p.popupRules || []).join(', ');
  if ($('projStateGuest')) $('projStateGuest').value = p.stateHooks?.guest || '';
  if ($('projStateLoggedIn')) $('projStateLoggedIn').value = p.stateHooks?.logged_in || '';
  $('projRecovery').value = p.recoveryRules || '';
  $('projQuirks').value = p.quirks || '';
  if ($('projFormTitle')) $('projFormTitle').textContent = `✎ 修改项目：${p.name}`;
  if ($('projSubmitBtn')) $('projSubmitBtn').textContent = '💾 保存修改';
  $('projectModal')?.classList.remove('hidden');
  setTimeout(() => $('projName')?.focus(), 20);
}

function renderProjectMemories(proj) {
  const box = $('projMemoriesList');
  const addRow = $('projMemoryAddRow');
  const compactBtn = $('projCompactMemBtn');
  const titleEl = $('projMemPanelTitle');
  if (!box) return;
  if (!proj) {
    if (titleEl) titleEl.textContent = '项目经验与记忆';
    box.innerHTML = '<div class="small muted">点击左侧任意项目卡片即可选中并查看它的经验记忆。</div>';
    addRow?.classList.add('hidden');
    compactBtn?.classList.add('hidden');
    return;
  }
  if (titleEl) titleEl.textContent = `经验与记忆 · ${proj.name}`;
  addRow?.classList.remove('hidden');
  const mems = proj.memories || [];
  compactBtn?.classList.toggle('hidden', mems.length < 2);
  if (!mems.length) {
    box.innerHTML = '<div class="small muted">暂无进化记忆。后续跑脚本自愈或用 Agent 探索时，新经验会自动沉淀到这里，也可以下方手动补充。</div>';
    return;
  }
  box.innerHTML = '';
  for (const m of [...mems].reverse()) {
    const row = document.createElement('div');
    row.className = 'item-card';
    row.style.padding = '7px 9px';
    const hitsTag = Number(m.hits || 1) > 1 ? `<span class="badge passed" title="命中/复现次数">×${m.hits}</span>` : '';
    row.innerHTML = `
      <div class="row between">
        <div class="row gap-xs">
          <span class="badge tag">${esc(m.category || 'exp')}</span>
          ${hitsTag}
          <span class="small muted">${esc(m.source || 'auto')} · ${fmtTime(m.lastHitAt || m.at)}</span>
        </div>
        <button class="ghost mini" data-del-mem="${esc(m.id)}">✕</button>
      </div>
      <div class="small" style="margin-top:4px">${esc(m.text)}</div>
    `;
    row.querySelector('[data-del-mem]').onclick = async () => {
      await api(`/api/projects/${encodeURIComponent(proj.id)}/memories/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
      await loadProjects();
    };
    box.appendChild(row);
  }
}

export function renderProjectsPage() {
  const list = $('projList');
  if (!list) return;
  const allCard = $('projAllOptionCard');
  if (allCard) {
    const isAll = !state.currentProjectId;
    allCard.style.borderColor = isAll ? 'var(--accent)' : '';
    allCard.style.boxShadow = isAll ? '0 0 0 1px var(--accent)' : '';
  }
  const projects = state.projects || [];
  if (!projects.length) {
    list.innerHTML = '<div class="empty-state"><div>还没有项目</div><div class="small muted">点击右上角「＋ 新建项目」创建第一个项目</div></div>';
    viewingMemoryProjectId = null;
    renderProjectMemories(null);
    return;
  }

  if (!viewingMemoryProjectId || !projects.some((p) => p.id === viewingMemoryProjectId)) {
    viewingMemoryProjectId = getActiveProject()?.id || projects[0].id;
  }

  list.innerHTML = '';
  for (const p of projects) {
    const card = document.createElement('div');
    card.className = 'item-card';
    card.style.padding = '11px 13px';
    card.style.cursor = 'pointer';
    const isActive = p.id === state.currentProjectId;
    const isSelected = isActive || (!state.currentProjectId && p.id === viewingMemoryProjectId);
    if (isSelected) {
      card.style.borderColor = 'var(--accent)';
      card.style.boxShadow = '0 0 0 1px var(--accent)';
    }
    const flowCount = (state.flows || []).filter((f) => p.flowDir && f.path.startsWith(`${p.flowDir}/`)).length;
    const rs = p.runStats || {};
    const runBadge = rs.totalRuns
      ? `<span class="badge ${rs.lastStatus === 'passed' ? 'passed' : rs.lastStatus === 'failed' || rs.lastStatus === 'error' ? 'failed' : 'tag'}">${rs.totalRuns} 次运行${rs.passRate !== null && rs.passRate !== undefined ? ` · ${rs.passRate}%` : ''}</span>`
      : '';
    card.innerHTML = `
      <div class="row between" style="flex-wrap:nowrap; gap:8px; align-items:center">
        <div class="row gap-xs" style="min-width:0; overflow:hidden">
          <strong style="font-size:14px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis" title="${esc(p.name)}">📁 ${esc(p.name)}</strong>
          ${isActive ? '<span class="badge passed" style="flex-shrink:0">当前</span>' : ''}
        </div>
        <div class="row gap-xs" style="flex-shrink:0">
          <button class="mini" data-enter="${esc(p.id)}">进入</button>
          <button class="ghost mini" data-edit="${esc(p.id)}" title="修改项目">✎</button>
          <button class="danger mini" data-del="${esc(p.id)}" title="删除项目">🗑</button>
        </div>
      </div>
      <div class="row gap-xs" style="flex-wrap:wrap; margin-top:6px">
        <span class="badge tag">${flowCount} 个脚本</span>
        ${runBadge}
        <span class="mono small muted">${esc(p.flowDir ? `flows/${p.flowDir}/` : '根目录')}</span>
      </div>
      <div class="stack" style="gap:3px; margin-top:5px">
        ${p.appIds?.length ? `<div class="mono small muted">Bundle ID：${esc(p.appIds.join(', '))}</div>` : ''}
        ${p.repoPath ? `<div class="mono small muted">源码路径：${esc(p.repoPath)}</div>` : ''}
        ${p.gitUrl ? `<div class="mono small muted">Git 地址：${esc(p.gitUrl)}</div>` : ''}
        ${p.popupRules?.length ? `<div class="small muted">🛡 0-token 弹窗白名单：${esc(p.popupRules.join(' / '))}</div>` : ''}
      </div>
    `;
    card.onclick = (e) => {
      if (e.target.closest('button')) return;
      viewingMemoryProjectId = p.id;
      if (state.currentProjectId !== p.id) {
        selectProject(p.id);
        toast(`已切换到项目「${p.name}」`);
      } else {
        renderProjectsPage();
      }
    };
    card.ondblclick = (e) => {
      if (e.target.closest('button')) return;
      viewingMemoryProjectId = p.id;
      selectProject(p.id);
      closeProjectsListModal();
      nav.switchView?.('workbench');
    };
    card.querySelector('[data-enter]').onclick = () => {
      viewingMemoryProjectId = p.id;
      selectProject(p.id);
      closeProjectsListModal();
      nav.switchView?.('workbench');
      toast(`已切换到项目「${p.name}」`);
    };
    card.querySelector('[data-edit]').onclick = () => openEditProjectModal(p);
    card.querySelector('[data-del]').onclick = async () => {
      if (!(await uiConfirm(`确定删除项目「${p.name}」的配置与记忆吗？（磁盘上的 .ad 脚本文件会保留）`, { title: '🗑 删除项目' }))) return;
      await api(`/api/projects/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      if (state.currentProjectId === p.id) selectProject('');
      if (viewingMemoryProjectId === p.id) viewingMemoryProjectId = null;
      await loadProjects();
      toast(`已删除项目「${p.name}」`);
    };
    list.appendChild(card);
  }

  const memProj = projects.find((p) => p.id === viewingMemoryProjectId) || null;
  renderProjectMemories(memProj);
}

export function openProjectModal() {
  openCreateProjectModal();
}

export function initProjectsUI() {
  $('projectPickerBtn')?.addEventListener('click', openProjectsListModal);
  $('projectsListModalCloseBtn')?.addEventListener('click', closeProjectsListModal);
  $('projectsListModalBg')?.addEventListener('click', closeProjectsListModal);
  $('projAllOptionCard')?.addEventListener('click', () => {
    selectProject('');
    closeProjectsListModal();
    toast('已切换到「全部项目」');
  });
  $('sidebarProjectMemBtn')?.addEventListener('click', () => {
    viewingMemoryProjectId = getActiveProject()?.id || null;
    openProjectsListModal();
  });
  $('projPageNewBtn')?.addEventListener('click', openCreateProjectModal);
  $('projectModalCloseBtn')?.addEventListener('click', closeProjectModal);
  $('projectModalBg')?.addEventListener('click', closeProjectModal);
  $('projCancelEditBtn')?.addEventListener('click', closeProjectModal);

  $('projCompactMemBtn')?.addEventListener('click', async () => {
    const targetId = viewingMemoryProjectId;
    if (!targetId) return;
    try {
      const res = await api(`/api/projects/${encodeURIComponent(targetId)}/compact-memories`, jsonReq('POST', {}));
      await loadProjects();
      toast(`🧹 记忆提纯完成：${res.before} 条 → ${res.after} 条（已按命中率排序）`);
    } catch (err) {
      toast('提纯失败：' + err.message);
    }
  });

  $('projForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      name: $('projName').value.trim(),
      appIds: $('projAppIds').value.trim(),
      flowDir: $('projFlowDir').value.trim(),
      repoPath: $('projRepoPath').value.trim(),
      gitUrl: $('projGitUrl').value.trim(),
      navigation: $('projNavigation').value.trim(),
      popups: $('projPopups').value.trim(),
      popupRules: $('projPopupRules')?.value.trim() || '',
      stateHooks: {
        guest: $('projStateGuest')?.value.trim() || '',
        logged_in: $('projStateLoggedIn')?.value.trim() || '',
      },
      recoveryRules: $('projRecovery').value.trim(),
      quirks: $('projQuirks').value.trim(),
    };
    try {
      let saved;
      if (editingProjectId) {
        const res = await api(`/api/projects/${encodeURIComponent(editingProjectId)}`, jsonReq('PUT', payload));
        saved = res.project;
        toast(`💾 已更新项目「${saved.name}」`);
      } else {
        const res = await api('/api/projects', jsonReq('POST', payload));
        saved = res.project;
        selectProject(saved.id);
        toast(`✅ 已创建项目「${saved.name}」`);
      }
      viewingMemoryProjectId = saved?.id || viewingMemoryProjectId;
      closeProjectModal();
      await loadProjects();
      await loadFlows();
    } catch (err) {
      toast('保存项目失败：' + err.message);
    }
  });

  $('projAddMemoryBtn')?.addEventListener('click', async () => {
    const targetId = viewingMemoryProjectId;
    if (!targetId) return;
    const text = $('projMemoryInput').value.trim();
    if (!text) return;
    try {
      await api(`/api/projects/${encodeURIComponent(targetId)}/memories`, jsonReq('POST', {
        text,
        category: 'manual',
        source: 'user',
      }));
      $('projMemoryInput').value = '';
      await loadProjects();
      toast('🧠 已写入项目记忆');
    } catch (err) {
      toast('添加记忆失败：' + err.message);
    }
  });
}
