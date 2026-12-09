import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileAtomic } from './fs-utils.mjs';

/**
 * 项目维度管理与自我进化记忆库（Projects & Self-Evolving Memory）：
 * - 每个项目绑定：名称、Bundle ID 组、脚本子目录（flowDir）、本地代码路径（repoPath）、Git 地址（gitUrl）
 * - 每个项目拥有独立的自我进化记忆（memories）：每次运行自愈、闭环探索或 Agent CLI 任务完成后自动沉淀经验，
 *   后续写脚本、探索与自愈都会自动注入该项目记忆与代码仓库路径，越用越稳、越用越准。
 */

function normalizeAppIds(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[\n,;，]+/);
  return [...new Set(list.map((s) => String(s || '').trim()).filter(Boolean))];
}

function sanitizeFlowDir(raw, fallbackName = '') {
  const clean = String(raw || fallbackName || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.\./g, '');
  return clean;
}

function matchAppIdPattern(pattern, appId) {
  const p = String(pattern || '').trim().toLowerCase();
  const a = String(appId || '').trim().toLowerCase();
  if (!p || !a) return false;
  if (p === a) return true;
  if (p.endsWith('*')) return a.startsWith(p.slice(0, -1));
  return false;
}

function normalizePopupRules(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[\n,;，、]+/);
  return [...new Set(list.map((s) => String(s || '').trim()).filter((s) => s.length >= 1 && s.length <= 40))].slice(0, 50);
}

function normalizeStateHooks(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const val = String(v || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (key && val) out[key] = val;
  }
  return out;
}

function normalizeMemKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s，。、“”"'`：:；;！!？?（）()【】\[\]-]+/g, '')
    .slice(0, 80);
}

const gitCtxCache = new Map();

/** 读取项目本地源码仓库最近 commit 与未提交变更，供 Agent 区分「真 Bug」与「业务改版」 */
export function getProjectGitContext(repoPath) {
  const dir = String(repoPath || '').trim();
  if (!dir || !fs.existsSync(dir)) return null;
  const cached = gitCtxCache.get(dir);
  if (cached && Date.now() - cached.ts < 30_000) return cached.data;
  try {
    const runGit = (args) =>
      execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    const recentCommits = runGit(['log', '-n', '5', '--oneline']);
    const statusShort = runGit(['status', '--short']).split('\n').filter(Boolean).slice(0, 15).join('\n');
    const diffStat = runGit(['diff', '--stat', 'HEAD~3..HEAD']).split('\n').filter(Boolean).slice(-12).join('\n');
    const summary = [
      branch ? `当前分支：${branch}` : '',
      recentCommits ? `最近提交：\n${recentCommits}` : '',
      statusShort ? `工作区未提交修改：\n${statusShort}` : '',
      diffStat ? `近 3 次提交变更文件：\n${diffStat}` : '',
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 1200);
    const data = { branch, recentCommits, statusShort, diffStat, summary };
    gitCtxCache.set(dir, { ts: Date.now(), data });
    return data;
  } catch {
    return null;
  }
}

export function formatProjectContextForPrompt(project, { includeGit = false } = {}) {
  if (!project) return '';
  const parts = [];
  parts.push(`项目：${project.name}`);
  if (project.appIds?.length) parts.push(`关联 Bundle ID：${project.appIds.join(', ')}`);
  if (project.flowDir) parts.push(`项目脚本目录：${project.flowDir}/`);
  if (project.repoPath) parts.push(`本地源码参考路径：${project.repoPath}（可读取页面路由、文案、accessibilityLabel 与接口定义）`);
  if (project.gitUrl) parts.push(`Git 仓库地址：${project.gitUrl}`);
  if (project.navigation) parts.push(`【页面与导航结构】\n${project.navigation}`);
  if (project.popups) parts.push(`【已知弹窗与关闭方式】\n${project.popups}`);
  if (Array.isArray(project.popupRules) && project.popupRules.length) {
    parts.push(`【已沉淀 0-token 弹窗自动关闭白名单】\n${project.popupRules.join(' / ')}`);
  }
  if (project.recoveryRules) parts.push(`【现场恢复 SOP】\n${project.recoveryRules}`);
  if (project.quirks) parts.push(`【已知坑点与输入规范】\n${project.quirks}`);
  if (Array.isArray(project.memories) && project.memories.length) {
    // 优先注入高命中次数 + 最近沉淀的记忆
    const ranked = [...project.memories]
      .sort((a, b) => (Number(b.hits || 1) - Number(a.hits || 1)) || String(b.lastHitAt || b.at || '').localeCompare(String(a.lastHitAt || a.at || '')))
      .slice(0, 18);
    parts.push(
      `【项目自我进化记忆（按命中频率与新鲜度排序，优先参考）】\n${ranked
        .map((m) => `- [${m.category || 'exp'}${Number(m.hits || 1) > 1 ? ` ×${m.hits}` : ''}] ${m.text}`)
        .join('\n')}`,
    );
  }
  if (includeGit && project.repoPath) {
    const git = getProjectGitContext(project.repoPath);
    if (git?.summary) {
      parts.push(`【项目源码近期 Git 变更（区分真 Bug 与文案/路由改版）】\n${git.summary}`);
    }
  }
  return parts.join('\n\n').slice(0, 5000);
}

export function createProjectStore(dataDir, flowsDir = null) {
  const filePath = path.join(dataDir, 'projects.json');
  let items = [];

  function load() {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed)) items = parsed;
        else if (Array.isArray(parsed?.items)) items = parsed.items;
      }
    } catch {
      items = [];
    }
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileAtomic(filePath, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), items }, null, 2));
    } catch {
      /* ignore */
    }
  }

  load();

  function list() {
    return items.map((x) => ({
      ...x,
      memoryCount: Array.isArray(x.memories) ? x.memories.length : 0,
    }));
  }

  function get(id) {
    return items.find((x) => x.id === id) || null;
  }

  function findByAppId(appId) {
    if (!appId) return null;
    const exact = items.find((x) => (x.appIds || []).some((p) => String(p).toLowerCase() === String(appId).toLowerCase()));
    if (exact) return exact;
    return items.find((x) => (x.appIds || []).some((p) => matchAppIdPattern(p, appId))) || null;
  }

  function findByFlowPath(relFlowPath) {
    const norm = String(relFlowPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm) return null;
    // 优先匹配最长 flowDir 前缀
    const candidates = items
      .filter((x) => x.flowDir && (norm === x.flowDir || norm.startsWith(`${x.flowDir}/`)))
      .sort((a, b) => b.flowDir.length - a.flowDir.length);
    return candidates[0] || null;
  }

  function create(raw = {}) {
    const name = String(raw.name || '').trim();
    if (!name) throw Object.assign(new Error('请填写项目名称'), { status: 400, code: 'NAME_REQUIRED' });
    const flowDir = sanitizeFlowDir(raw.flowDir, name);
    const now = new Date().toISOString();
    const rec = {
      id: `proj-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      name,
      appIds: normalizeAppIds(raw.appIds),
      flowDir,
      repoPath: String(raw.repoPath || '').trim(),
      gitUrl: String(raw.gitUrl || '').trim(),
      navigation: String(raw.navigation || '').trim(),
      popups: String(raw.popups || '').trim(),
      popupRules: normalizePopupRules(raw.popupRules),
      stateHooks: normalizeStateHooks(raw.stateHooks),
      recoveryRules: String(raw.recoveryRules || '').trim(),
      quirks: String(raw.quirks || '').trim(),
      memories: Array.isArray(raw.memories) ? raw.memories.slice(-40) : [],
      createdAt: now,
      updatedAt: now,
    };
    if (flowsDir && flowDir) {
      try {
        fs.mkdirSync(path.join(flowsDir, flowDir), { recursive: true });
      } catch {
        /* ignore */
      }
    }
    items.unshift(rec);
    save();
    return rec;
  }

  function update(id, raw = {}) {
    const rec = items.find((x) => x.id === id);
    if (!rec) throw Object.assign(new Error('项目不存在'), { status: 404, code: 'PROJECT_NOT_FOUND' });
    if (raw.name !== undefined) {
      const n = String(raw.name || '').trim();
      if (!n) throw Object.assign(new Error('项目名称不能为空'), { status: 400, code: 'NAME_REQUIRED' });
      rec.name = n;
    }
    if (raw.appIds !== undefined) rec.appIds = normalizeAppIds(raw.appIds);
    if (raw.flowDir !== undefined) rec.flowDir = sanitizeFlowDir(raw.flowDir, rec.name);
    if (raw.repoPath !== undefined) rec.repoPath = String(raw.repoPath || '').trim();
    if (raw.gitUrl !== undefined) rec.gitUrl = String(raw.gitUrl || '').trim();
    if (raw.navigation !== undefined) rec.navigation = String(raw.navigation || '').trim();
    if (raw.popups !== undefined) rec.popups = String(raw.popups || '').trim();
    if (raw.popupRules !== undefined) rec.popupRules = normalizePopupRules(raw.popupRules);
    if (raw.stateHooks !== undefined) rec.stateHooks = normalizeStateHooks(raw.stateHooks);
    if (raw.recoveryRules !== undefined) rec.recoveryRules = String(raw.recoveryRules || '').trim();
    if (raw.quirks !== undefined) rec.quirks = String(raw.quirks || '').trim();
    rec.updatedAt = new Date().toISOString();
    if (flowsDir && rec.flowDir) {
      try {
        fs.mkdirSync(path.join(flowsDir, rec.flowDir), { recursive: true });
      } catch {
        /* ignore */
      }
    }
    save();
    return rec;
  }

  function remove(id) {
    const idx = items.findIndex((x) => x.id === id);
    if (idx === -1) return { deleted: false };
    items.splice(idx, 1);
    save();
    return { deleted: true, id };
  }

  /** 向项目沉淀一条自我进化记忆（语义去重 + 命中加权 + 智能淘汰低价值旧条目） */
  function addMemory(projectId, { text, category = 'exp', source = 'auto' } = {}) {
    const rec = get(projectId);
    const clean = String(text || '').trim().slice(0, 260);
    if (!rec || !clean) return null;
    if (!Array.isArray(rec.memories)) rec.memories = [];
    const now = new Date().toISOString();
    const key = normalizeMemKey(clean);
    const existing = rec.memories.find((m) => m.text === clean || (key.length >= 10 && normalizeMemKey(m.text) === key));
    if (existing) {
      existing.hits = Number(existing.hits || 1) + 1;
      existing.lastHitAt = now;
      if (clean.length > existing.text.length) existing.text = clean;
      rec.updatedAt = now;
      save();
      return rec;
    }
    rec.memories.push({
      id: `mem-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      category: String(category || 'exp').slice(0, 24),
      text: clean,
      source: String(source || 'auto').slice(0, 32),
      hits: 1,
      at: now,
      lastHitAt: now,
    });
    if (rec.memories.length > 40) {
      // 淘汰最低命中 + 最老的条目，永不淘汰高频核心经验
      rec.memories.sort((a, b) => (Number(b.hits || 1) - Number(a.hits || 1)) || String(b.lastHitAt || b.at || '').localeCompare(String(a.lastHitAt || a.at || '')));
      rec.memories = rec.memories.slice(0, 40);
    }
    rec.updatedAt = now;
    save();
    return rec;
  }

  /** 提纯合并项目记忆：合并近似重复项、累计命中次数并按权重排序 */
  function compactMemories(projectId) {
    const rec = get(projectId);
    if (!rec || !Array.isArray(rec.memories)) return { before: 0, after: 0, project: rec };
    const before = rec.memories.length;
    const merged = [];
    for (const m of rec.memories) {
      const k = normalizeMemKey(m.text);
      const hit = merged.find((x) => {
        const xk = normalizeMemKey(x.text);
        return xk === k || (k.length >= 12 && (xk.includes(k) || k.includes(xk)));
      });
      if (hit) {
        hit.hits = Number(hit.hits || 1) + Number(m.hits || 1);
        if (String(m.text || '').length > String(hit.text || '').length) hit.text = m.text;
        if (String(m.lastHitAt || m.at || '') > String(hit.lastHitAt || hit.at || '')) {
          hit.lastHitAt = m.lastHitAt || m.at;
        }
      } else {
        merged.push({ ...m, hits: Number(m.hits || 1) });
      }
    }
    merged.sort((a, b) => (Number(b.hits || 1) - Number(a.hits || 1)) || String(b.lastHitAt || b.at || '').localeCompare(String(a.lastHitAt || a.at || '')));
    rec.memories = merged.slice(0, 30);
    rec.updatedAt = new Date().toISOString();
    save();
    return { before, after: rec.memories.length, project: rec };
  }

  /** 自动沉淀 0-token 弹窗关闭文案规则（去重） */
  function addPopupRule(projectId, label) {
    const rec = get(projectId);
    const clean = String(label || '').trim().replace(/^["']|["']$/g, '').slice(0, 40);
    if (!rec || !clean) return null;
    if (!Array.isArray(rec.popupRules)) rec.popupRules = [];
    if (!rec.popupRules.includes(clean)) {
      rec.popupRules.push(clean);
      if (rec.popupRules.length > 50) rec.popupRules = rec.popupRules.slice(-50);
      rec.updatedAt = new Date().toISOString();
      save();
    }
    return rec;
  }

  function removePopupRule(projectId, label) {
    const rec = get(projectId);
    if (!rec || !Array.isArray(rec.popupRules)) return { deleted: false };
    const before = rec.popupRules.length;
    rec.popupRules = rec.popupRules.filter((x) => x !== label);
    if (rec.popupRules.length !== before) {
      rec.updatedAt = new Date().toISOString();
      save();
      return { deleted: true, project: rec };
    }
    return { deleted: false, project: rec };
  }

  function removeMemory(projectId, memId) {
    const rec = get(projectId);
    if (!rec || !Array.isArray(rec.memories)) return { deleted: false };
    const before = rec.memories.length;
    rec.memories = rec.memories.filter((m) => m.id !== memId);
    if (rec.memories.length !== before) {
      rec.updatedAt = new Date().toISOString();
      save();
      return { deleted: true };
    }
    return { deleted: false };
  }

  /** 按 projectId / flowPath / appId 自动解析对应项目 */
  function resolve({ projectId = null, flowPath = null, appId = null } = {}) {
    if (projectId) {
      const byId = get(projectId);
      if (byId) return byId;
    }
    if (flowPath) {
      const byFlow = findByFlowPath(flowPath);
      if (byFlow) return byFlow;
    }
    if (appId) {
      const byApp = findByAppId(appId);
      if (byApp) return byApp;
    }
    return null;
  }

  return {
    filePath,
    list,
    get,
    findByAppId,
    findByFlowPath,
    resolve,
    create,
    update,
    remove,
    addMemory,
    removeMemory,
    compactMemories,
    addPopupRule,
    removePopupRule,
  };
}
