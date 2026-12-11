import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publish } from './bus.mjs';
import { writeJsonAtomic } from './fs-utils.mjs';

const DEFAULT_LEASE_MINUTES = 30;
const MAX_LEASE_MINUTES = 480;

function normalizeDeviceKey(device) {
  return String(device || '').trim().toLowerCase();
}

function sanitizeUserName(raw) {
  const s = String(raw || '').trim().replace(/[\r\n\t]/g, ' ').slice(0, 48);
  return s || '';
}

function generateUserToken() {
  return `dqa_${crypto.randomBytes(18).toString('hex')}`;
}

function maskToken(token) {
  if (!token || token.length < 10) return '***';
  return `${token.slice(0, 8)}…${token.slice(-4)}`;
}

/**
 * 设备池租借锁 + 多用户身份与 API Token 存储
 * - leases（内存态，含 TTL 自动过期与 SSE 广播）
 * - users（持久化到 dataDir/users.json，支持多用户专属 Token 与脚本调用鉴权）
 */
export function createDevicePool({ dataDir }) {
  const usersFile = path.join(dataDir, 'users.json');
  /** @type {Map<string, { device: string, platform: string|null, owner: string, ownerId: string|null, note: string, acquiredAt: string, expiresAt: string, expiresAtMs: number }>} */
  const leases = new Map();
  /** @type {Array<{ id: string, name: string, role: string, token: string, createdAt: string, lastUsedAt: string|null }>} */
  let users = [];

  function loadUsers() {
    try {
      if (!fs.existsSync(usersFile)) return;
      const parsed = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.users) ? parsed.users : [];
      users = list
        .filter((u) => u && u.id && u.name && u.token)
        .map((u) => ({
          id: String(u.id),
          name: String(u.name),
          role: u.role === 'admin' ? 'admin' : 'member',
          token: String(u.token),
          createdAt: u.createdAt || new Date().toISOString(),
          lastUsedAt: u.lastUsedAt || null,
        }));
    } catch {
      users = [];
    }
  }

  function saveUsers() {
    try {
      writeJsonAtomic(usersFile, { version: 1, updatedAt: new Date().toISOString(), users });
    } catch {
      /* ignore */
    }
  }

  loadUsers();

  function pruneExpiredLeases() {
    const now = Date.now();
    let changed = false;
    for (const [k, lease] of leases.entries()) {
      if (lease.expiresAtMs <= now) {
        leases.delete(k);
        changed = true;
        publish('device:lease', { action: 'expired', device: lease.device, owner: lease.owner });
      }
    }
    return changed;
  }

  function listUsers({ includeToken = false } = {}) {
    return users.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.role,
      tokenPreview: maskToken(u.token),
      ...(includeToken ? { token: u.token } : {}),
      createdAt: u.createdAt,
      lastUsedAt: u.lastUsedAt,
    }));
  }

  function createUser({ name, role = 'member' } = {}) {
    const cleanName = sanitizeUserName(name);
    if (!cleanName) {
      const err = new Error('用户名不能为空');
      err.status = 400;
      err.code = 'USER_NAME_REQUIRED';
      throw err;
    }
    if (users.some((u) => u.name.toLowerCase() === cleanName.toLowerCase())) {
      const err = new Error(`用户「${cleanName}」已存在`);
      err.status = 409;
      err.code = 'USER_EXISTS';
      throw err;
    }
    const rec = {
      id: `usr-${crypto.randomBytes(4).toString('hex')}`,
      name: cleanName,
      role: role === 'admin' ? 'admin' : 'member',
      token: generateUserToken(),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };
    users.push(rec);
    saveUsers();
    return {
      ...rec,
      tokenPreview: maskToken(rec.token),
    };
  }

  function deleteUser(id) {
    const idx = users.findIndex((u) => u.id === id);
    if (idx < 0) return false;
    users.splice(idx, 1);
    saveUsers();
    return true;
  }

  function matchUserToken(providedToken) {
    if (!providedToken || typeof providedToken !== 'string') return null;
    const providedHash = crypto.createHash('sha256').update(providedToken).digest();
    for (const u of users) {
      const expectedHash = crypto.createHash('sha256').update(u.token).digest();
      if (crypto.timingSafeEqual(providedHash, expectedHash)) {
        u.lastUsedAt = new Date().toISOString();
        saveUsers();
        return u;
      }
    }
    return null;
  }

  /**
   * 解析当前请求的用户身份：
   * 1. 若已通过专属 User Token 认证，则以该用户为准
   * 2. 否则读取 X-QA-User 请求头或 body.user / body.triggeredBy
   * 3. 均未提供则回退为 local
   */
  function resolveActor(req, body = null) {
    if (req?.qaUser) {
      return {
        id: req.qaUser.id,
        name: req.qaUser.name,
        role: req.qaUser.role,
        via: 'token',
      };
    }
    const headerUser = sanitizeUserName(req?.headers?.['x-qa-user']);
    const bodyUser = sanitizeUserName(body?.user || body?.owner || body?.triggeredBy);
    const name = headerUser || bodyUser || 'local';
    const matched = users.find((u) => u.name.toLowerCase() === name.toLowerCase());
    return {
      id: matched?.id || null,
      name,
      role: matched?.role || 'member',
      via: headerUser ? 'header' : bodyUser ? 'body' : 'default',
    };
  }

  function getLease(device) {
    pruneExpiredLeases();
    const key = normalizeDeviceKey(device);
    if (!key) return null;
    const l = leases.get(key);
    if (!l) return null;
    return {
      device: l.device,
      platform: l.platform,
      owner: l.owner,
      ownerId: l.ownerId,
      note: l.note,
      acquiredAt: l.acquiredAt,
      expiresAt: l.expiresAt,
      remainingSec: Math.max(0, Math.round((l.expiresAtMs - Date.now()) / 1000)),
    };
  }

  function listLeases() {
    pruneExpiredLeases();
    return [...leases.values()].map((l) => ({
      device: l.device,
      platform: l.platform,
      owner: l.owner,
      ownerId: l.ownerId,
      note: l.note,
      acquiredAt: l.acquiredAt,
      expiresAt: l.expiresAt,
      remainingSec: Math.max(0, Math.round((l.expiresAtMs - Date.now()) / 1000)),
    }));
  }

  function acquireLease({ device, platform = null, actor, ttlMinutes = DEFAULT_LEASE_MINUTES, note = '', force = false }) {
    pruneExpiredLeases();
    const cleanDevice = String(device || '').trim();
    if (!cleanDevice) {
      const err = new Error('缺少目标设备名称 (device)');
      err.status = 400;
      err.code = 'DEVICE_REQUIRED';
      throw err;
    }
    const owner = sanitizeUserName(actor?.name) || 'local';
    const key = normalizeDeviceKey(cleanDevice);
    const existing = leases.get(key);
    if (existing && existing.owner.toLowerCase() !== owner.toLowerCase() && !force && actor?.role !== 'admin') {
      const remainMin = Math.max(1, Math.ceil((existing.expiresAtMs - Date.now()) / 60000));
      const err = new Error(`设备「${cleanDevice}」当前正被 ${existing.owner} 占用调试（约剩 ${remainMin} 分钟）`);
      err.status = 409;
      err.code = 'DEVICE_LOCKED';
      err.lease = getLease(cleanDevice);
      throw err;
    }
    const mins = Math.min(Math.max(Number(ttlMinutes) || DEFAULT_LEASE_MINUTES, 1), MAX_LEASE_MINUTES);
    const nowMs = Date.now();
    const expiresAtMs = nowMs + mins * 60_000;
    const rec = {
      device: cleanDevice,
      platform: platform ? String(platform) : existing?.platform || null,
      owner,
      ownerId: actor?.id || null,
      note: String(note || '').trim().slice(0, 120),
      acquiredAt: existing && existing.owner.toLowerCase() === owner.toLowerCase()
        ? existing.acquiredAt
        : new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
    leases.set(key, rec);
    const view = getLease(cleanDevice);
    publish('device:lease', { action: 'acquired', lease: view });
    return view;
  }

  function releaseLease({ device, actor, force = false }) {
    pruneExpiredLeases();
    const cleanDevice = String(device || '').trim();
    const key = normalizeDeviceKey(cleanDevice);
    const existing = leases.get(key);
    if (!existing) return { released: false, device: cleanDevice };
    const owner = sanitizeUserName(actor?.name) || 'local';
    if (existing.owner.toLowerCase() !== owner.toLowerCase() && !force && actor?.role !== 'admin') {
      const err = new Error(`设备「${cleanDevice}」由 ${existing.owner} 占用，仅占用者或管理员可释放（可传 force=true 强制释放）`);
      err.status = 403;
      err.code = 'LEASE_FORBIDDEN';
      throw err;
    }
    leases.delete(key);
    publish('device:lease', { action: 'released', device: existing.device, by: owner });
    return { released: true, device: existing.device };
  }

  function listLeasesByOwner(ownerName) {
    pruneExpiredLeases();
    const clean = sanitizeUserName(ownerName).toLowerCase();
    if (!clean) return [];
    return listLeases().filter((l) => l.owner.toLowerCase() === clean);
  }

  /** 提交脚本到指定设备前检查占用约束：
   *  1) 若设备被他人锁定，拒绝 (409 DEVICE_LOCKED)
   *  2) 若当前用户已占用 ≥1 台设备，则只能操作自己已占用的设备 (409 DEVICE_NOT_LEASED)
   */
  function checkSubmitAllowed(device, actor, { force = false } = {}) {
    if (force || actor?.role === 'admin') return;
    const requester = sanitizeUserName(actor?.name) || 'local';
    const myLeases = listLeasesByOwner(requester);

    if (!device) {
      if (myLeases.length > 0) {
        const names = myLeases.map((l) => l.device).join(' / ');
        const err = new Error(`你当前已占用设备「${names}」，请明确指定其中一台已占用设备运行（不能自动随机分配其他设备）`);
        err.status = 409;
        err.code = 'DEVICE_NOT_LEASED';
        throw err;
      }
      return;
    }

    const lease = getLease(device);
    if (lease && lease.owner.toLowerCase() !== requester.toLowerCase()) {
      const remainMin = Math.max(1, Math.ceil(lease.remainingSec / 60));
      const err = new Error(`设备「${device}」当前被 ${lease.owner} 锁定调试中（约剩 ${remainMin} 分钟），请换一台空闲设备、等待释放或传 force: true`);
      err.status = 409;
      err.code = 'DEVICE_LOCKED';
      err.lease = lease;
      throw err;
    }

    if (myLeases.length > 0 && !lease) {
      const names = myLeases.map((l) => l.device).join(' / ');
      const err = new Error(`你当前已占用「${names}」，只能向已占用的设备提交任务；如需使用「${device}」，请先在设备池占用它`);
      err.status = 409;
      err.code = 'DEVICE_NOT_LEASED';
      throw err;
    }
  }

  function hostSummary(cfg) {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    return {
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpus: os.cpus()?.length || 0,
      cpuModel: os.cpus()?.[0]?.model || '',
      memoryTotalMB: Math.round(totalMem / 1024 / 1024),
      memoryUsedMB: Math.round(usedMem / 1024 / 1024),
      memoryUsedPct: totalMem ? Math.round((usedMem / totalMem) * 100) : 0,
      uptimeSec: Math.round(process.uptime()),
      nodeVersion: process.version,
      lanBaseUrl: cfg.lanBaseUrl || `http://127.0.0.1:${cfg.port}`,
      port: cfg.port,
      authEnabled: Boolean(cfg.token || users.length > 0),
    };
  }

  /**
   * 聚合设备池完整视图：设备详情 + 实时运行/排队 + 租借锁 + 历史统计
   */
  function buildPoolSnapshot({ cfg, rawDevices = [], runnerSlots = [], recentRuns = [] }) {
    pruneExpiredLeases();

    // 按设备名建立运行槽位索引
    const activeByDev = new Map();
    const queueByDev = new Map();
    for (const slot of runnerSlots) {
      const activeDev = slot.active?.device;
      if (activeDev) {
        activeByDev.set(normalizeDeviceKey(activeDev), slot.active);
      }
      for (const q of slot.queue || []) {
        const qDev = q.device || slot.device;
        if (!qDev) continue;
        const k = normalizeDeviceKey(qDev);
        if (!queueByDev.has(k)) queueByDev.set(k, []);
        queueByDev.get(k).push(q);
      }
    }

    // 按设备统计历史运行数与通过率
    const statsByDev = new Map();
    for (const run of recentRuns) {
      const dev = run.device || run.request?.device;
      if (!dev) continue;
      const k = normalizeDeviceKey(dev);
      if (!statsByDev.has(k)) {
        statsByDev.set(k, { total: 0, passed: 0, failed: 0, lastRunAt: null, lastStatus: null, lastTriggeredBy: null });
      }
      const st = statsByDev.get(k);
      st.total += 1;
      if (run.status === 'passed') st.passed += 1;
      else if (run.status === 'failed') st.failed += 1;
      if (!st.lastRunAt || (run.createdAt && run.createdAt > st.lastRunAt)) {
        st.lastRunAt = run.createdAt || null;
        st.lastStatus = run.status || null;
        st.lastTriggeredBy = run.triggeredBy || run.request?.triggeredBy || null;
      }
    }

    const devices = rawDevices.map((d) => {
      const name = d.name || d.id || d.udid || d.serial || 'Unknown';
      const key = normalizeDeviceKey(name);
      const active = activeByDev.get(key) || null;
      const queue = queueByDev.get(key) || [];
      const lease = getLease(name);
      const history = statsByDev.get(key) || {
        total: 0,
        passed: 0,
        failed: 0,
        lastRunAt: null,
        lastStatus: null,
        lastTriggeredBy: null,
      };
      const passRate = history.total ? Math.round((history.passed / history.total) * 100) : null;

      let occupancy = 'idle';
      if (active) occupancy = 'running';
      else if (lease) occupancy = 'leased';

      return {
        name,
        id: d.id || d.udid || d.serial || null,
        platform: d.platform || 'ios',
        kind: d.kind || (d.simulator ? 'simulator' : 'device'),
        state: d.state || (d.booted ? 'Booted' : 'Unknown'),
        booted: Boolean(d.booted || String(d.state || '').toLowerCase() === 'booted' || String(d.state || '').toLowerCase() === 'device'),
        osVersion: d.osVersion || d.runtime || d.version || null,
        model: d.model || null,
        connection: d.connection || (d.kind === 'simulator' || d.simulator ? 'local-sim' : 'usb/wifi'),
        occupancy,
        lease,
        activeRun: active,
        queue,
        queueLength: queue.length,
        history: { ...history, passRate },
      };
    });

    const summary = {
      total: devices.length,
      booted: devices.filter((d) => d.booted).length,
      idle: devices.filter((d) => d.booted && d.occupancy === 'idle').length,
      running: devices.filter((d) => d.occupancy === 'running').length,
      leased: devices.filter((d) => d.occupancy === 'leased').length,
      queuedTasks: devices.reduce((acc, d) => acc + d.queueLength, 0),
    };

    return {
      host: hostSummary(cfg),
      summary,
      devices,
      leases: listLeases(),
      usersCount: users.length,
    };
  }

  return {
    listUsers,
    createUser,
    deleteUser,
    matchUserToken,
    resolveActor,
    getLease,
    listLeases,
    acquireLease,
    releaseLease,
    checkSubmitAllowed,
    buildPoolSnapshot,
  };
}
