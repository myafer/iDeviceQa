import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic, dirSizeBytes } from './fs-utils.mjs';

const SENSITIVE_KEY_RE = /pass|pwd|secret|token|key|auth/i;

function sanitizeRequest(req) {
  if (!req || typeof req !== 'object') return req;
  const { flowPaths, secretValues, ...rest } = req;
  if (rest.env && typeof rest.env === 'object') {
    const secVals = new Set((Array.isArray(secretValues) ? secretValues : []).filter((s) => s && s.length >= 2));
    const safeEnv = {};
    for (const [k, v] of Object.entries(rest.env)) {
      const strVal = String(v);
      safeEnv[k] = SENSITIVE_KEY_RE.test(k) || secVals.has(strVal) ? '***' : strVal;
    }
    rest.env = safeEnv;
  }
  return rest;
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
  );
}

/**
 * 运行记录的持久化。每次运行一个目录：
 *   runs/<runId>/run.json     元数据
 *   runs/<runId>/stdout.log   CLI 标准输出
 *   runs/<runId>/stderr.log   CLI 标准错误
 *   runs/<runId>/junit.xml    JUnit 报告
 *   runs/<runId>/artifacts/   agent-device 产出的截图/视频/trace
 */
export class RunStore {
  constructor(cfg) {
    this.cfg = cfg;
    this.runs = new Map();
    this.seq = 0;
    fs.mkdirSync(cfg.runsDir, { recursive: true });
    this.#load();
  }

  #load() {
    const entries = fs
      .readdirSync(this.cfg.runsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    for (const name of entries) {
      const metaPath = path.join(this.cfg.runsDir, name, 'run.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const run = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const dir = path.join(this.cfg.runsDir, name);
        run.dir = dir;
        run.artifactsDir = path.join(dir, 'artifacts');
        run.junitPath = path.join(dir, 'junit.xml');
        run.stdoutPath = path.join(dir, 'stdout.log');
        run.stderrPath = path.join(dir, 'stderr.log');
        // 上次进程被杀时残留的 running/queued 状态需要纠正
        if (run.status === 'running' || run.status === 'queued') {
          run.status = 'error';
          run.error = { code: 'INTERRUPTED', message: '服务重启，上次运行中断' };
          run.finishedAt = run.finishedAt || new Date().toISOString();
        }
        this.runs.set(run.id, run);
      } catch {
        /* 忽略损坏的记录 */
      }
    }
    this.#trim();
  }

  trim() {
    this.#trim();
  }

  diskUsageBytes() {
    return dirSizeBytes(this.cfg.runsDir);
  }

  #trim() {
    const all = [...this.runs.values()].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    const isFinished = (r) => r.status !== 'running' && r.status !== 'queued';

    // 1) 数量上限裁剪（跳过正在运行或排队的记录）
    for (const run of all.slice(this.cfg.maxRuns)) {
      if (!isFinished(run)) continue;
      this.runs.delete(run.id);
      try {
        fs.rmSync(run.dir, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响服务 */
      }
    }

    // 2) 磁盘配额裁剪（至少保留最近 3 条已结束记录，避免视频撑爆磁盘）
    const maxBytes = Number(this.cfg.maxRunsDiskMB) > 0 ? Number(this.cfg.maxRunsDiskMB) * 1024 * 1024 : 0;
    if (maxBytes > 0) {
      let total = dirSizeBytes(this.cfg.runsDir);
      if (total > maxBytes) {
        const finishedOldestFirst = [...this.runs.values()]
          .filter(isFinished)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
        const keepAtLeast = 3;
        while (total > maxBytes && finishedOldestFirst.length > keepAtLeast) {
          const victim = finishedOldestFirst.shift();
          const victimSize = dirSizeBytes(victim.dir);
          this.runs.delete(victim.id);
          try {
            fs.rmSync(victim.dir, { recursive: true, force: true });
            total = Math.max(0, total - victimSize);
          } catch {
            /* 清理失败不影响服务 */
          }
        }
      }
    }
  }

  create(request) {
    this.seq += 1;
    const id = `${stamp()}-${String(this.seq).padStart(3, '0')}`;
    const dir = path.join(this.cfg.runsDir, id);
    const artifactsDir = path.join(dir, 'artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });

    const run = {
      id,
      projectId: request.projectId || null,
      triggeredBy: request.triggeredBy || null,
      dir,
      artifactsDir,
      junitPath: path.join(dir, 'junit.xml'),
      stdoutPath: path.join(dir, 'stdout.log'),
      stderrPath: path.join(dir, 'stderr.log'),
      status: 'queued',
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      request,
      command: null,
      platform: request.platform,
      engine: request.engine,
      engineNote: request.engineNote || null,
      device: request.device || null,
      exitCode: null,
      signal: null,
      summary: { total: 0, passed: 0, failed: 0, skipped: 0 },
      cases: [],
      artifacts: [],
      error: null,
    };
    this.runs.set(id, run);
    this.save(run);
    return run;
  }

  save(run) {
    const metaPath = path.join(run.dir, 'run.json');
    const { dir, artifactsDir, junitPath, stdoutPath, stderrPath, ...meta } = run;
    const safeMeta = {
      ...meta,
      request: sanitizeRequest(meta.request),
    };
    writeJsonAtomic(metaPath, safeMeta);
  }

  get(id) {
    return this.runs.get(id) || null;
  }

  matchesProject(run, projectId, projects = null) {
    if (!projectId) return true;
    const explicit = run?.projectId || run?.request?.projectId || null;
    if (explicit) return explicit === projectId;
    if (projects && Array.isArray(run?.request?.flows)) {
      for (const f of run.request.flows) {
        const matched = projects.resolve({ flowPath: f });
        if (matched?.id === projectId) return true;
      }
    }
    return false;
  }

  list(limit = 40, { projectId = null, projects = null } = {}) {
    let items = [...this.runs.values()];
    if (projectId) {
      items = items.filter((r) => this.matchesProject(r, projectId, projects));
    }
    return items
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, limit);
  }

  delete(id) {
    const run = this.runs.get(id);
    if (!run) return { found: false };
    if (run.status === 'running' || run.status === 'queued') {
      return { found: true, active: true };
    }
    this.runs.delete(id);
    try {
      fs.rmSync(run.dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响内存状态 */
    }
    return { found: true, deleted: true, id };
  }

  deleteMany(ids = []) {
    const deleted = [];
    const skippedActive = [];
    for (const rawId of ids) {
      const id = String(rawId);
      const res = this.delete(id);
      if (res.deleted) deleted.push(id);
      else if (res.active) skippedActive.push(id);
    }
    return { deleted, skippedActive };
  }

  clearAll({ projectId = null, projects = null } = {}) {
    if (!projectId) return this.deleteMany([...this.runs.keys()]);
    const ids = [...this.runs.values()]
      .filter((r) => this.matchesProject(r, projectId, projects))
      .map((r) => r.id);
    return this.deleteMany(ids);
  }

  /** 聚合历史运行统计（供看板、用例状态点与 Flaky 检测使用；支持按项目维度过滤） */
  stats({ projectId = null, projects = null } = {}) {
    const all = this.list(this.cfg.maxRuns, { projectId, projects });
    const finished = all.filter((r) => ['passed', 'failed', 'error'].includes(r.status));
    const passedRuns = finished.filter((r) => r.status === 'passed').length;
    const avgDurationMs = finished.length
      ? Math.round(finished.reduce((sum, r) => sum + (r.durationMs || 0), 0) / finished.length)
      : 0;

    // 按用例聚合
    const flowMap = new Map();
    // 从旧到新遍历以便记录最近状态序列
    for (const run of [...finished].reverse()) {
      for (const c of run.cases || []) {
        const key = c.name;
        if (!flowMap.has(key)) {
          flowMap.set(key, {
            name: key,
            total: 0,
            passed: 0,
            failed: 0,
            avgDurationMs: 0,
            _durSum: 0,
            lastStatus: null,
            lastRunId: null,
            lastAt: null,
            recent: [],
          });
        }
        const entry = flowMap.get(key);
        entry.total += 1;
        if (c.status === 'passed') entry.passed += 1;
        else if (c.status === 'failed') entry.failed += 1;
        entry._durSum += c.durationMs || 0;
        entry.lastStatus = c.status;
        entry.lastRunId = run.id;
        entry.lastAt = run.finishedAt || run.createdAt;
        entry.recent.push(c.status);
        if (entry.recent.length > 10) entry.recent.shift();
      }
    }

    const flows = [...flowMap.values()].map((f) => {
      const passRate = f.total ? Math.round((f.passed / f.total) * 100) : 0;
      let transitions = 0;
      for (let i = 1; i < f.recent.length; i += 1) {
        if (f.recent[i] !== f.recent[i - 1]) transitions += 1;
      }
      return {
        name: f.name,
        total: f.total,
        passed: f.passed,
        failed: f.failed,
        passRate,
        avgDurationMs: f.total ? Math.round(f._durSum / f.total) : 0,
        lastStatus: f.lastStatus,
        lastRunId: f.lastRunId,
        lastAt: f.lastAt,
        recent: f.recent,
        flaky: transitions >= 2 && f.passed > 0 && f.failed > 0,
        flakyScore: transitions,
      };
    });

    const trend = finished
      .slice(0, 20)
      .reverse()
      .map((r) => ({
        id: r.id,
        status: r.status,
        durationMs: r.durationMs || 0,
        createdAt: r.createdAt,
        passed: r.summary?.passed || 0,
        failed: r.summary?.failed || 0,
        total: r.summary?.total || 0,
      }));

    return {
      totalRuns: all.length,
      finishedRuns: finished.length,
      passedRuns,
      failedRuns: finished.length - passedRuns,
      passRate: finished.length ? Math.round((passedRuns / finished.length) * 100) : 0,
      avgDurationMs,
      flakyCount: flows.filter((f) => f.flaky).length,
      flows,
      trend,
    };
  }

  /** 行级稳定性画像：聚合某脚本每一行的历史通过/失败/自愈次数与平均耗时 */
  flowLineStats(flowPath) {
    const target = String(flowPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!target) return {};
    const lines = {};
    const recentRuns = this.list().slice(0, 60);
    for (const r of recentRuns) {
      for (const c of r.cases || []) {
        const baseName = String(c.name || '').replace(/\s*\[(?:第\d+\/\d+轮|数据#\d+)\]/g, '').trim();
        if (baseName !== target) continue;
        for (const s of c.steps || []) {
          const ln = Number(s.line);
          if (!ln || ln < 1) continue;
          if (!lines[ln]) lines[ln] = { line: ln, total: 0, passed: 0, failed: 0, healed: 0, _durSum: 0 };
          const rec = lines[ln];
          rec.total += 1;
          if (s.status === 'failed' || s.status === 'warn') rec.failed += 1;
          else rec.passed += 1;
          if (s.healed && s.command !== 'ai' && s.command !== 'ai-assert') rec.healed += 1;
          rec._durSum += Number(s.durationMs || 0);
        }
      }
    }
    for (const rec of Object.values(lines)) {
      rec.failRate = rec.total ? Math.round((rec.failed / rec.total) * 100) : 0;
      rec.avgMs = rec.total ? Math.round(rec._durSum / rec.total) : 0;
      delete rec._durSum;
    }
    return lines;
  }

  /** 对外输出时剥掉内部绝对路径与敏感字段，附带可访问的产物 URL */
  publicView(run) {
    if (!run) return null;
    const { dir, artifactsDir, junitPath, stdoutPath, stderrPath, ...meta } = run;
    return {
      ...meta,
      request: sanitizeRequest(meta.request),
      urls: {
        self: `/api/runs/${run.id}`,
        log: `/api/runs/${run.id}/log`,
        junit: `/api/runs/${run.id}/junit`,
        artifacts: run.artifacts.map((a) => ({
          path: a.path,
          size: a.size,
          url: `/api/runs/${run.id}/artifacts/${a.path}`,
        })),
      },
    };
  }
}
