import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeFileAtomic } from './fs-utils.mjs';

/**
 * 应用知识库（按应用名 / Bundle ID 组管理）：
 * 为 AI 自愈、现场恢复、探索与断言提供业务记忆（导航地图、常见弹窗、恢复 SOP、避坑规则与自学习经验），
 * 支持一套知识库关联多个 Bundle ID（如 iOS + Android 包名或 dev/prod 变体，支持前缀通配如 com.example.*）。
 */

function normalizeAppIds(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[\n,;，]+/);
  return [...new Set(list.map((s) => String(s || '').trim()).filter(Boolean))];
}

function matchAppIdPattern(pattern, appId) {
  const p = String(pattern || '').trim().toLowerCase();
  const a = String(appId || '').trim().toLowerCase();
  if (!p || !a) return false;
  if (p === a) return true;
  if (p.endsWith('*')) {
    return a.startsWith(p.slice(0, -1));
  }
  return false;
}

export function formatKnowledgeForPrompt(kb) {
  if (!kb) return '';
  const sections = [];
  sections.push(`应用：${kb.name}（Bundle ID：${(kb.appIds || []).join(', ')}）`);
  if (kb.navigation) sections.push(`【页面与导航结构】\n${kb.navigation}`);
  if (kb.popups) sections.push(`【常见弹窗与关闭方式】\n${kb.popups}`);
  if (kb.recoveryRules) sections.push(`【现场恢复 SOP（先恢复再重试原步骤）】\n${kb.recoveryRules}`);
  if (kb.quirks) sections.push(`【已知坑点与输入规范】\n${kb.quirks}`);
  if (Array.isArray(kb.learnedNotes) && kb.learnedNotes.length) {
    sections.push(
      `【历史自动沉淀经验】\n${kb.learnedNotes
        .slice(-8)
        .map((n) => `- ${n.text}`)
        .join('\n')}`,
    );
  }
  return sections.join('\n\n').slice(0, 3200);
}

export function createKnowledgeStore(dataDir) {
  const filePath = path.join(dataDir, 'app-knowledge.json');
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
    return items.map((x) => ({ ...x }));
  }

  function get(id) {
    return items.find((x) => x.id === id) || null;
  }

  function findByAppId(appId) {
    if (!appId) return null;
    // 优先精确匹配，其次前缀通配匹配
    const exact = items.find((x) => (x.appIds || []).some((p) => String(p).toLowerCase() === String(appId).toLowerCase()));
    if (exact) return exact;
    return items.find((x) => (x.appIds || []).some((p) => matchAppIdPattern(p, appId))) || null;
  }

  function create(raw = {}) {
    const name = String(raw.name || '').trim();
    const appIds = normalizeAppIds(raw.appIds);
    if (!name) throw Object.assign(new Error('请填写应用名称'), { status: 400, code: 'NAME_REQUIRED' });
    if (!appIds.length) throw Object.assign(new Error('至少需要一个 Bundle ID / 包名'), { status: 400, code: 'APP_ID_REQUIRED' });

    const now = new Date().toISOString();
    const rec = {
      id: `kb-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      name,
      appIds,
      navigation: String(raw.navigation || '').trim(),
      popups: String(raw.popups || '').trim(),
      recoveryRules: String(raw.recoveryRules || '').trim(),
      quirks: String(raw.quirks || '').trim(),
      learnedNotes: Array.isArray(raw.learnedNotes) ? raw.learnedNotes.slice(-20) : [],
      createdAt: now,
      updatedAt: now,
    };
    items.unshift(rec);
    save();
    return rec;
  }

  function update(id, raw = {}) {
    const rec = items.find((x) => x.id === id);
    if (!rec) throw Object.assign(new Error('知识库条目不存在'), { status: 404, code: 'KB_NOT_FOUND' });
    if (raw.name !== undefined) {
      const n = String(raw.name || '').trim();
      if (!n) throw Object.assign(new Error('应用名称不能为空'), { status: 400, code: 'NAME_REQUIRED' });
      rec.name = n;
    }
    if (raw.appIds !== undefined) {
      const ids = normalizeAppIds(raw.appIds);
      if (!ids.length) throw Object.assign(new Error('至少需要一个 Bundle ID'), { status: 400, code: 'APP_ID_REQUIRED' });
      rec.appIds = ids;
    }
    if (raw.navigation !== undefined) rec.navigation = String(raw.navigation || '').trim();
    if (raw.popups !== undefined) rec.popups = String(raw.popups || '').trim();
    if (raw.recoveryRules !== undefined) rec.recoveryRules = String(raw.recoveryRules || '').trim();
    if (raw.quirks !== undefined) rec.quirks = String(raw.quirks || '').trim();
    if (Array.isArray(raw.learnedNotes)) rec.learnedNotes = raw.learnedNotes.slice(-20);
    rec.updatedAt = new Date().toISOString();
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

  /** 自愈或探索成功后，自动把新学到的经验沉淀到对应 App 的知识库中（去重，最多保留 20 条） */
  function appendLearnedNote(appId, text) {
    const clean = String(text || '').trim().slice(0, 220);
    if (!appId || !clean) return null;
    const rec = findByAppId(appId);
    if (!rec) return null;
    if (!Array.isArray(rec.learnedNotes)) rec.learnedNotes = [];
    if (rec.learnedNotes.some((n) => n.text === clean)) return rec;
    rec.learnedNotes.push({ text: clean, at: new Date().toISOString() });
    if (rec.learnedNotes.length > 20) rec.learnedNotes = rec.learnedNotes.slice(-20);
    rec.updatedAt = new Date().toISOString();
    save();
    return rec;
  }

  return { filePath, list, get, findByAppId, create, update, remove, appendLearnedNote };
}
