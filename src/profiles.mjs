import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from './fs-utils.mjs';

/**
 * 环境变量预设管理（profiles.json）：
 * 支持维护多套测试环境/账号（如 dev / staging / prod），敏感字段自动脱敏并在日志中打码。
 */
export function createProfileStore(cfg) {
  const filePath = path.join(path.dirname(cfg.runsDir), 'profiles.json');
  let profiles = [];

  function load() {
    if (!fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed.profiles)) profiles = parsed.profiles;
    } catch {
      /* ignore */
    }
  }

  function save() {
    writeJsonAtomic(filePath, { profiles });
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      /* Windows 或受限 FS 忽略 chmod */
    }
  }

  function publicProfile(p) {
    const maskedVars = {};
    const secSet = new Set(p.secrets || []);
    for (const [k, v] of Object.entries(p.vars || {})) {
      maskedVars[k] = secSet.has(k) ? '••••••' : v;
    }
    return {
      id: p.id,
      projectId: p.projectId || null,
      name: p.name,
      vars: maskedVars,
      secrets: p.secrets || [],
      createdAt: p.createdAt,
    };
  }

  function list({ projectId = null, includeGlobal = true } = {}) {
    let items = profiles;
    if (projectId) {
      items = profiles.filter((p) => p.projectId === projectId || (includeGlobal && !p.projectId));
    }
    return items.map(publicProfile);
  }

  function create(raw = {}) {
    const name = String(raw.name || '').trim();
    if (!name) throw Object.assign(new Error('预设名称不能为空'), { status: 400, code: 'NAME_REQUIRED' });
    const vars = {};
    if (raw.vars && typeof raw.vars === 'object') {
      for (const [k, v] of Object.entries(raw.vars)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) vars[k] = String(v);
      }
    }
    const secrets = Array.isArray(raw.secrets)
      ? raw.secrets.map(String).filter((k) => k in vars)
      : Object.keys(vars).filter((k) => /pass|pwd|secret|token|key/i.test(k));

    const item = {
      id: `prof-${crypto.randomBytes(4).toString('hex')}`,
      projectId: raw.projectId ? String(raw.projectId).trim() : null,
      name: name.slice(0, 60),
      vars,
      secrets,
      createdAt: new Date().toISOString(),
    };
    profiles.push(item);
    save();
    return publicProfile(item);
  }

  function remove(id) {
    const idx = profiles.findIndex((p) => p.id === id);
    if (idx === -1) throw Object.assign(new Error(`预设 ${id} 不存在`), { status: 404, code: 'NOT_FOUND' });
    profiles.splice(idx, 1);
    save();
    return { deleted: true, id };
  }

  /** 提交运行时解析 profileId，返回 { env, secretValues } */
  function resolve(profileId) {
    if (!profileId) return { env: {}, secretValues: [] };
    const p = profiles.find((x) => x.id === profileId);
    if (!p) return { env: {}, secretValues: [] };
    const secSet = new Set(p.secrets || []);
    const secretValues = Object.entries(p.vars || {})
      .filter(([k, v]) => secSet.has(k) && v)
      .map(([, v]) => v);
    return { env: { ...(p.vars || {}) }, secretValues };
  }

  load();
  return { list, create, remove, resolve };
}
