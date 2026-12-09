import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { publish } from './bus.mjs';
import { runCli } from './agentdev.mjs';
import { writeJsonAtomic } from './fs-utils.mjs';

function makeId(prefix) {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

function nextDailyTime(timeOfDay, weekdays, from = new Date()) {
  const [hStr, mStr] = String(timeOfDay || '09:00').split(':');
  const hour = Math.min(Math.max(Number(hStr) || 0, 0), 23);
  const minute = Math.min(Math.max(Number(mStr) || 0, 0), 59);
  const allowed = Array.isArray(weekdays) && weekdays.length ? new Set(weekdays.map(Number)) : null;

  for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
    const candidate = new Date(from.getTime());
    candidate.setDate(candidate.getDate() + dayOffset);
    candidate.setHours(hour, minute, 0, 0);
    if (candidate.getTime() <= from.getTime()) continue;
    if (allowed && !allowed.has(candidate.getDay())) continue;
    return candidate.toISOString();
  }
  return new Date(from.getTime() + 24 * 3600 * 1000).toISOString();
}

function computeNextRunAt(sched, now = new Date()) {
  if (!sched.enabled) return null;
  if (sched.type === 'daily') {
    return nextDailyTime(sched.timeOfDay, sched.weekdays, now);
  }
  const everyMs = Math.max(Number(sched.everyMinutes) || 60, 1) * 60 * 1000;
  return new Date(now.getTime() + everyMs).toISOString();
}

/**
 * 自动运行引擎：
 * 1. 定时巡检（interval / daily），持久化到 runsDir 同级的 automation.json
 * 2. 监听模式（监听 flows 改动或本地构建包改动，防抖自动触发测试）
 */
export function createAutomation({ cfg, runner }) {
  const statePath = path.join(path.dirname(cfg.runsDir), 'automation.json');
  const state = { schedules: [], watches: [] };
  const activeWatchers = new Map();
  const debounceTimers = new Map();

  function load() {
    if (!fs.existsSync(statePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (Array.isArray(parsed.schedules)) state.schedules = parsed.schedules;
      if (Array.isArray(parsed.watches)) state.watches = parsed.watches;
    } catch {
      /* 忽略损坏配置 */
    }
  }

  function save() {
    try {
      writeJsonAtomic(statePath, state);
    } catch {
      /* 忽略写盘错误 */
    }
    publish('automation:updated', { schedules: state.schedules, watches: state.watches });
  }

  // ── 定时任务 ──────────────────────────────────────────────────
  function listSchedules({ projectId = null } = {}) {
    if (!projectId) return state.schedules;
    return state.schedules.filter((s) => s.projectId === projectId);
  }

  function createSchedule(raw = {}) {
    const flows = Array.isArray(raw.flows) && raw.flows.length ? raw.flows.map(String) : [];
    if (!flows.length) throw Object.assign(new Error('至少选择一个用例或目录'), { status: 400, code: 'FLOWS_REQUIRED' });
    const type = raw.type === 'daily' ? 'daily' : 'interval';
    const sched = {
      id: makeId('sched'),
      projectId: raw.projectId ? String(raw.projectId).trim() : null,
      name: String(raw.name || (type === 'daily' ? `每日 ${raw.timeOfDay || '09:00'}` : `每 ${raw.everyMinutes || 60} 分钟`)).slice(0, 80),
      enabled: raw.enabled !== false,
      type,
      everyMinutes: type === 'interval' ? Math.max(Number(raw.everyMinutes) || 60, 1) : null,
      timeOfDay: type === 'daily' ? String(raw.timeOfDay || '09:00') : null,
      weekdays: type === 'daily' && Array.isArray(raw.weekdays) ? raw.weekdays.map(Number) : null,
      flows,
      platform: String(raw.platform || cfg.platform || 'ios'),
      device: raw.device ? String(raw.device) : null,
      engine: raw.engine ? String(raw.engine) : 'auto',
      screenshotMode: raw.screenshotMode ? String(raw.screenshotMode) : 'key',
      recordVideo: Boolean(raw.recordVideo),
      keepVideoOnPass: raw.keepVideoOnPass !== false,
      retries: Number(raw.retries) || 0,
      lastRunAt: null,
      lastRunId: null,
      nextRunAt: null,
      createdAt: new Date().toISOString(),
    };
    sched.nextRunAt = computeNextRunAt(sched);
    state.schedules.push(sched);
    save();
    return sched;
  }

  function updateSchedule(id, patch = {}) {
    const sched = state.schedules.find((s) => s.id === id);
    if (!sched) throw Object.assign(new Error(`定时任务 ${id} 不存在`), { status: 404, code: 'NOT_FOUND' });
    const fields = ['name', 'enabled', 'type', 'everyMinutes', 'timeOfDay', 'weekdays', 'flows', 'platform', 'device', 'engine', 'screenshotMode', 'recordVideo', 'keepVideoOnPass', 'retries'];
    for (const k of fields) {
      if (patch[k] !== undefined) sched[k] = patch[k];
    }
    sched.nextRunAt = computeNextRunAt(sched);
    save();
    return sched;
  }

  function deleteSchedule(id) {
    const idx = state.schedules.findIndex((s) => s.id === id);
    if (idx === -1) throw Object.assign(new Error(`定时任务 ${id} 不存在`), { status: 404, code: 'NOT_FOUND' });
    state.schedules.splice(idx, 1);
    save();
    return { deleted: true, id };
  }

  function triggerSchedule(id) {
    const sched = state.schedules.find((s) => s.id === id);
    if (!sched) throw Object.assign(new Error(`定时任务 ${id} 不存在`), { status: 404, code: 'NOT_FOUND' });
    const run = runner.submit({
      projectId: sched.projectId || null,
      label: `定时 · ${sched.name}`,
      trigger: 'schedule',
      meta: { scheduleId: sched.id, scheduleName: sched.name },
      flows: sched.flows,
      platform: sched.platform,
      device: sched.device,
      engine: sched.engine,
      screenshotMode: sched.screenshotMode,
      recordVideo: sched.recordVideo,
      keepVideoOnPass: sched.keepVideoOnPass,
      retries: sched.retries,
    });
    sched.lastRunAt = new Date().toISOString();
    sched.lastRunId = run.id;
    sched.nextRunAt = computeNextRunAt(sched);
    save();
    return { schedule: sched, run };
  }

  // 每 15 秒扫一次到期的定时任务
  const tickTimer = setInterval(() => {
    const now = Date.now();
    for (const sched of state.schedules) {
      if (!sched.enabled || !sched.nextRunAt) continue;
      if (new Date(sched.nextRunAt).getTime() <= now) {
        try {
          triggerSchedule(sched.id);
        } catch {
          sched.nextRunAt = computeNextRunAt(sched);
          save();
        }
      }
    }
  }, 15000);
  tickTimer.unref?.();

  // ── 监听模式（Watch） ──────────────────────────────────────────
  function stopFsWatcher(id) {
    const w = activeWatchers.get(id);
    if (w) {
      try {
        w.close();
      } catch {
        /* ignore */
      }
      activeWatchers.delete(id);
    }
    const t = debounceTimers.get(id);
    if (t) {
      clearTimeout(t);
      debounceTimers.delete(id);
    }
  }

  async function fireWatch(watch, changedFile) {
    try {
      if (watch.kind === 'build' && watch.autoInstall && watch.targetPath && fs.existsSync(watch.targetPath)) {
        const installArgs = ['install', watch.targetPath, '--platform', watch.platform || cfg.platform || 'ios'];
        if (watch.device) installArgs.push('--device', watch.device);
        await runCli(cfg.agentDeviceBin, installArgs, { cwd: cfg.rootDir, timeoutMs: 120000 });
      }
      const flows = watch.kind === 'flows' && changedFile ? [changedFile] : watch.flows;
      if (!flows || !flows.length) return;
      const run = runner.submit({
        projectId: watch.projectId || null,
        label: `监听 · ${watch.name}`,
        trigger: 'watch',
        meta: { watchId: watch.id, watchKind: watch.kind, changedFile: changedFile || watch.targetPath },
        flows,
        platform: watch.platform || cfg.platform || 'ios',
        device: watch.device || null,
        engine: watch.engine || 'auto',
        screenshotMode: watch.screenshotMode || 'key',
        recordVideo: Boolean(watch.recordVideo),
        keepVideoOnPass: watch.keepVideoOnPass !== false,
      });
      watch.lastTriggeredAt = new Date().toISOString();
      watch.lastRunId = run.id;
      save();
    } catch {
      /* 防抖触发失败不崩溃 */
    }
  }

  function startFsWatcher(watch) {
    stopFsWatcher(watch.id);
    if (!watch.enabled) return;
    const target = watch.kind === 'flows' ? cfg.flowsDir : watch.targetPath;
    if (!target || !fs.existsSync(target)) return;
    try {
      const watcher = fs.watch(target, { recursive: watch.kind === 'flows' }, (_event, filename) => {
        if (watch.kind === 'flows') {
          if (!filename || !/\.(ad|ya?ml)$/i.test(filename)) return;
        }
        const prev = debounceTimers.get(watch.id);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
          debounceTimers.delete(watch.id);
          const rel = filename ? String(filename).split(path.sep).join('/') : null;
          fireWatch(watch, rel);
        }, Math.max(Number(watch.debounceMs) || 1200, 300));
        debounceTimers.set(watch.id, timer);
      });
      watcher.on('error', () => stopFsWatcher(watch.id));
      activeWatchers.set(watch.id, watcher);
    } catch {
      /* 目标不支持递归 watch 时静默跳过 */
    }
  }

  function listWatches({ projectId = null } = {}) {
    if (!projectId) return state.watches;
    return state.watches.filter((w) => w.projectId === projectId);
  }

  function createWatch(raw = {}) {
    const kind = raw.kind === 'build' ? 'build' : 'flows';
    if (kind === 'build' && !raw.targetPath) {
      throw Object.assign(new Error('构建监听需要填写本地包路径（.app / .apk 或目录）'), { status: 400, code: 'TARGET_REQUIRED' });
    }
    const flows = Array.isArray(raw.flows) ? raw.flows.map(String).filter(Boolean) : [];
    if (kind === 'build' && !flows.length) {
      throw Object.assign(new Error('至少选择一个变更后要自动跑的用例或目录'), { status: 400, code: 'FLOWS_REQUIRED' });
    }
    const watch = {
      id: makeId('watch'),
      projectId: raw.projectId ? String(raw.projectId).trim() : null,
      name: String(raw.name || (kind === 'flows' ? '脚本保存自动跑' : `构建包监听 · ${path.basename(raw.targetPath)}`)).slice(0, 80),
      kind,
      enabled: raw.enabled !== false,
      targetPath: kind === 'build' ? String(raw.targetPath) : null,
      autoInstall: kind === 'build' ? Boolean(raw.autoInstall) : false,
      flows,
      platform: String(raw.platform || cfg.platform || 'ios'),
      device: raw.device ? String(raw.device) : null,
      engine: raw.engine ? String(raw.engine) : 'auto',
      screenshotMode: raw.screenshotMode ? String(raw.screenshotMode) : 'key',
      recordVideo: Boolean(raw.recordVideo),
      keepVideoOnPass: raw.keepVideoOnPass !== false,
      debounceMs: Math.max(Number(raw.debounceMs) || 1200, 300),
      lastTriggeredAt: null,
      lastRunId: null,
      createdAt: new Date().toISOString(),
    };
    state.watches.push(watch);
    startFsWatcher(watch);
    save();
    return watch;
  }

  function toggleWatch(id, enabled) {
    const watch = state.watches.find((w) => w.id === id);
    if (!watch) throw Object.assign(new Error(`监听规则 ${id} 不存在`), { status: 404, code: 'NOT_FOUND' });
    watch.enabled = enabled === undefined ? !watch.enabled : Boolean(enabled);
    if (watch.enabled) startFsWatcher(watch);
    else stopFsWatcher(watch.id);
    save();
    return watch;
  }

  function deleteWatch(id) {
    const idx = state.watches.findIndex((w) => w.id === id);
    if (idx === -1) throw Object.assign(new Error(`监听规则 ${id} 不存在`), { status: 404, code: 'NOT_FOUND' });
    stopFsWatcher(id);
    state.watches.splice(idx, 1);
    save();
    return { deleted: true, id };
  }

  function stopAll() {
    clearInterval(tickTimer);
    for (const id of [...activeWatchers.keys()]) stopFsWatcher(id);
  }

  load();
  for (const w of state.watches) {
    if (w.enabled) startFsWatcher(w);
  }

  return {
    listSchedules,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    triggerSchedule,
    listWatches,
    createWatch,
    toggleWatch,
    deleteWatch,
    stopAll,
  };
}
