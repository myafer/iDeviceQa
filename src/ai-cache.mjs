import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeFileAtomic } from './fs-utils.mjs';

/**
 * 自然语言步骤定位缓存（AI Step Cache / Freeze）：
 * 首次执行 `ai "<意图>"` 成功时，把 AI 规划出的确定性动作（command + args）落盘缓存；
 * 下次重跑默认 0 token 直接命中缓存执行，仅在缓存动作执行失败时自动失效并回退给大模型重新定位。
 */
export function makeAiCacheKey({ flow, platform, intent }) {
  const normFlow = String(flow || '').trim();
  const normPlatform = String(platform || 'ios').trim().toLowerCase();
  const normIntent = String(intent || '').trim().replace(/\s+/g, ' ');
  return crypto.createHash('sha1').update(`${normFlow}|${normPlatform}|${normIntent}`).digest('hex').slice(0, 16);
}

export function formatActionLine(action) {
  if (!action || !action.command) return '';
  const fmtArg = (a) => {
    const s = String(a);
    if (!s) return '""';
    // 含双引号且不含单引号的选择器（如 label="登录"）用单引号包裹，更贴合 .ad 写法
    if (s.includes('"') && !s.includes("'")) return `'${s}'`;
    if (/[\s"'=]/.test(s)) return JSON.stringify(s);
    return s;
  };
  return [action.command, ...(action.args || []).map(fmtArg)].join(' ').trim();
}

/** 判断动作是否包含硬编码像素坐标（跨设备必挂，禁止进入缓存与固化） */
export function isCoordinateAction(action) {
  if (!action || !action.command) return false;
  const cmd = String(action.command).toLowerCase();
  const args = Array.isArray(action.args) ? action.args.map(String) : [];
  if (['press', 'click', 'fill', 'longpress'].includes(cmd)) {
    if (args.length >= 2 && /^\d+(?:\.\d+)?$/.test(args[0]) && /^\d+(?:\.\d+)?$/.test(args[1])) return true;
  }
  if (cmd === 'swipe' && args.length >= 4 && args.slice(0, 4).every((a) => /^\d+(?:\.\d+)?$/.test(a))) {
    return true;
  }
  return false;
}

/** 条件判断类意图（如“如有弹窗则关闭，没有就什么都不做”）依赖实时画面，不适合盲目缓存重放 */
function isConditionalIntent(intent) {
  const s = String(intent || '').trim();
  return /^(?:如|如果|若|当)/.test(s) || /(?:没有就什么都不做|没有则跳过|如果有|如当前有|若出现)/.test(s);
}

export function createAiStepCache(dataDir) {
  const filePath = path.join(dataDir, 'ai-step-cache.json');
  let entries = {};

  function load() {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const raw = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : parsed;
          let pruned = false;
          const clean = {};
          for (const [k, v] of Object.entries(raw)) {
            if (!v || isCoordinateAction(v.action) || isConditionalIntent(v.intent)) {
              pruned = true;
              continue;
            }
            clean[k] = v;
          }
          entries = clean;
          if (pruned) save();
        }
      }
    } catch {
      entries = {};
    }
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileAtomic(filePath, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries }, null, 2));
    } catch {
      /* 缓存落盘失败不阻断测试执行 */
    }
  }

  load();

  function get({ flow, platform, intent }) {
    if (isConditionalIntent(intent)) return null;
    const key = makeAiCacheKey({ flow, platform, intent });
    const rec = entries[key] || null;
    if (rec && isCoordinateAction(rec.action)) {
      delete entries[key];
      save();
      return null;
    }
    return rec;
  }

  function set({ flow, platform, intent, action, reason = '' }) {
    if (!action || !action.command) return null;
    // 严格禁止缓存硬编码像素坐标和条件判断类意图，确保 0-token 缓存 100% 跨设备安全
    if (isCoordinateAction(action) || isConditionalIntent(intent)) return null;
    const key = makeAiCacheKey({ flow, platform, intent });
    const prev = entries[key];
    const record = {
      key,
      flow: String(flow || ''),
      platform: String(platform || 'ios'),
      intent: String(intent || '').trim(),
      action: {
        command: String(action.command),
        args: Array.isArray(action.args) ? action.args.map(String) : [],
      },
      line: formatActionLine(action),
      reason: String(reason || ''),
      hits: prev ? prev.hits || 0 : 0,
      createdAt: prev?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    entries[key] = record;
    save();
    return record;
  }

  function recordHit(key) {
    const rec = entries[key];
    if (!rec) return;
    rec.hits = (rec.hits || 0) + 1;
    rec.lastHitAt = new Date().toISOString();
    save();
  }

  function invalidate({ flow, platform, intent }) {
    const key = makeAiCacheKey({ flow, platform, intent });
    if (entries[key]) {
      delete entries[key];
      save();
      return true;
    }
    return false;
  }

  function list(flowFilter = null) {
    const all = Object.values(entries);
    const filtered = flowFilter ? all.filter((e) => e.flow === flowFilter) : all;
    return filtered.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  function clear(flowFilter = null) {
    let removed = 0;
    if (!flowFilter) {
      removed = Object.keys(entries).length;
      entries = {};
    } else {
      for (const [k, v] of Object.entries(entries)) {
        if (v.flow === flowFilter) {
          delete entries[k];
          removed += 1;
        }
      }
    }
    save();
    return { removed };
  }

  function removeByKey(key) {
    if (entries[key]) {
      delete entries[key];
      save();
      return true;
    }
    return false;
  }

  return { filePath, get, set, recordHit, invalidate, list, clear, removeByKey };
}
