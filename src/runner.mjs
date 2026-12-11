import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseJUnit } from './junit.mjs';
import { resolveFlows, walkFiles, extractJson, resolveAutoDevice, resolveDevicePlatform } from './agentdev.mjs';
import { runScripts } from './steps.mjs';
import { probeProcessAccess } from './environment.mjs';
import { publish } from './bus.mjs';

const MAX_RETRIES = 5;
const ENGINES = new Set(['test', 'steps']);
const SCREENSHOT_MODES = new Set(['key', 'all', 'failure', 'none']);

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/** 按设备维度并行调度：同一台设备严格串行，不同设备（如 iPhone + iPad）可并发执行 */
export function createRunner({ cfg, store, aiCache = null, knowledge = null, projects = null, devicePool = null, onFinished = null }) {
  /** @type {Map<string, { active: any, queue: any[] }>} */
  const workers = new Map();

  function slotKeyOf(req) {
    return `${req.platform}:${req.device || '__auto__'}`;
  }

  function getSlot(key) {
    if (!workers.has(key)) workers.set(key, { active: null, queue: [] });
    return workers.get(key);
  }

  function maskSecrets(text, secretValues) {
    if (!text || !secretValues?.length) return text;
    let out = text;
    for (const sec of secretValues) {
      if (sec && sec.length >= 2) out = out.split(sec).join('***');
    }
    return out;
  }

  function submit(raw = {}) {
    const items = Array.isArray(raw.flows) ? raw.flows : raw.flow ? [raw.flow] : [];
    if (!items.length) throw httpError(400, 'FLOWS_REQUIRED', '缺少 flows（要跑哪些流程脚本）');

    let flowPaths;
    try {
      flowPaths = resolveFlows(cfg, items);
    } catch (err) {
      throw httpError(err.code === 'FLOW_NOT_FOUND' ? 404 : 400, err.code || 'FLOW_INVALID', err.message);
    }
    if (!flowPaths.length) throw httpError(404, 'FLOW_NOT_FOUND', '没有匹配到任何流程脚本');

    const platform = String(raw.platform || cfg.platform || 'ios');
    if (!['ios', 'android', 'macos', 'web', 'tv'].includes(platform)) {
      throw httpError(400, 'PLATFORM_INVALID', `不支持的平台: ${platform}`);
    }

    // 引擎：auto = 交给服务按环境决定；客户端页面可能是旧的，所以这里还要再兜一层：
    // 显式要 test 但当前环境跑不了私有 daemon 时，降级 steps 并记录原因，不让用户白等 60s 才失败。
    const engineRequested = String(raw.engine || 'auto');
    if (engineRequested !== 'auto' && !ENGINES.has(engineRequested)) {
      throw httpError(400, 'ENGINE_INVALID', `不支持的执行引擎: ${engineRequested}（可用 auto / test / steps）`);
    }
    let engine = engineRequested === 'auto' ? cfg.engine : engineRequested;
    let engineNote = null;
    if (engine === 'test') {
      const probe = probeProcessAccess();
      if (!probe.ok) {
        engineNote = `请求的 test 引擎在当前环境不可用（${probe.detail}），已自动改用 steps 引擎`;
        engine = 'steps';
      }
    }

    const retries = Math.min(Math.max(Number(raw.retries ?? cfg.retries ?? 0) || 0, 0), MAX_RETRIES);
    const env = {};
    if (raw.env && typeof raw.env === 'object') {
      for (const [k, v] of Object.entries(raw.env)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v);
      }
    }

    const screenshotMode = raw.screenshotMode ? String(raw.screenshotMode) : 'key';
    if (!SCREENSHOT_MODES.has(screenshotMode)) {
      throw httpError(400, 'SCREENSHOT_MODE_INVALID', `不支持的截图策略: ${screenshotMode}（可用 key / all / failure / none）`);
    }

    const dataset = [];
    if (Array.isArray(raw.dataset)) {
      for (const row of raw.dataset.slice(0, 50)) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const cleanRow = {};
        for (const [k, v] of Object.entries(row)) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) cleanRow[k] = String(v ?? '');
        }
        if (Object.keys(cleanRow).length) dataset.push(cleanRow);
      }
    }

    const relFlows = flowPaths.map((p) => path.relative(cfg.flowsDir, p).split(path.sep).join('/'));
    let projectId = raw.projectId ? String(raw.projectId).trim() : null;
    if (!projectId && projects) {
      for (const f of relFlows) {
        const matched = projects.resolve({ flowPath: f });
        if (matched?.id) {
          projectId = matched.id;
          break;
        }
      }
    }

    const triggeredBy = raw.triggeredBy ? String(raw.triggeredBy).trim().slice(0, 48)
      : raw.user ? String(raw.user).trim().slice(0, 48)
      : null;
    const targetDevice = raw.device ? String(raw.device) : cfg.device || null;

    if (devicePool) {
      devicePool.checkSubmitAllowed(targetDevice, raw._actor || { name: triggeredBy || 'local' }, { force: Boolean(raw.force) });
    }

    const request = {
      projectId,
      triggeredBy,
      label: raw.label ? String(raw.label).slice(0, 120) : null,
      trigger: raw.trigger ? String(raw.trigger).slice(0, 32) : 'manual',
      meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : null,
      flows: relFlows,
      platform,
      engine,
      engineRequested,
      engineNote,
      device: targetDevice,
      retries,
      repeat: Math.min(Math.max(Number(raw.repeat ?? 1) || 1, 1), 10),
      cleanLaunch: raw.cleanLaunch !== false,
      popupGuard: raw.popupGuard !== false,
      screenshotMode,
      aiHeal: raw.aiHeal !== false,
      useAiCache: raw.useAiCache !== false,
      continueOnError: Boolean(raw.continueOnError),
      recordVideo: Boolean(raw.recordVideo),
      keepVideoOnPass: raw.keepVideoOnPass !== false,
      flowTimeoutMs: Number(raw.flowTimeoutMs ?? cfg.flowTimeoutMs) || null,
      timeoutMs: Number(raw.timeoutMs ?? cfg.defaultTimeoutMs) || null,
      env,
      dataset: dataset.length ? dataset : null,
      secretValues: Array.isArray(raw.secretValues) ? raw.secretValues.filter(Boolean).map(String) : [],
      callbackUrl: raw.callbackUrl ? String(raw.callbackUrl) : null,
    };
    request.flowPaths = flowPaths;

    const run = store.create(request);
    const key = slotKeyOf(request);
    const slot = getSlot(key);
    slot.queue.push(run);
    publish('run:queued', store.publicView(run));
    pump(key);
    return run;
  }

  function submitMatrix(raw = {}) {
    const devices = Array.isArray(raw.devices) ? raw.devices.filter(Boolean).map(String) : [];
    if (!devices.length) throw httpError(400, 'DEVICES_REQUIRED', '矩阵运行至少需要指定一台设备');
    const matrixId = `mx-${Date.now().toString(36)}`;
    return devices.map((dev) =>
      submit({
        ...raw,
        device: dev,
        label: raw.label ? `${raw.label} [${dev}]` : `矩阵 · ${dev}`,
        meta: { ...(raw.meta || {}), matrixId, matrixDevices: devices },
      }),
    );
  }

  function pump(key) {
    const slot = workers.get(key);
    if (!slot || slot.active || !slot.queue.length) return;
    const run = slot.queue.shift();
    execute(key, slot, run);
  }

  function testArgs(req) {
    const args = ['test', ...req.flowPaths, '--json', '--artifacts-dir', req._artifactsDir];
    args.push('--reporter', `junit:${req._junitPath}`);
    args.push('--platform', req.platform);
    if (req.device) args.push('--device', req.device);
    if (req.retries) args.push('--retries', String(req.retries));
    if (req.recordVideo) args.push('--record-video');
    if (req.flowTimeoutMs) args.push('--timeout', String(req.flowTimeoutMs));
    for (const [k, v] of Object.entries(req.env)) args.push('-e', `${k}=${v}`);
    return args;
  }

  async function execute(slotKey, slot, run) {
    const req = run.request;
    const hasNaturalFlow = Array.isArray(req.flowPaths) && req.flowPaths.some((p) => /\.(md|nl)$/i.test(String(p)));
    const engine = hasNaturalFlow && req.engine === 'test' ? 'steps' : req.engine;

    // 未显式指定设备时自动挑第一台已启动设备；显式指定设备时自动对齐其真实平台（如 Android 真机）
    if (!req.device) {
      const autoDev = await resolveAutoDevice(cfg, req.platform);
      if (autoDev) {
        req.device = autoDev;
        run.device = autoDev;
      }
    } else {
      const realPlat = await resolveDevicePlatform(cfg, req.device, req.platform);
      if (realPlat && realPlat !== req.platform) {
        req.platform = realPlat;
        run.platform = realPlat;
      }
    }

    run.status = 'running';
    run.startedAt = new Date().toISOString();
    run.command =
      engine === 'test'
        ? [cfg.agentDeviceBin, ...testArgs({ ...req, _artifactsDir: run.artifactsDir, _junitPath: run.junitPath })]
        : [cfg.agentDeviceBin, '(steps)', ...req.flowPaths, '--platform', req.platform, ...(req.device ? ['--device', req.device] : [])];
    store.save(run);
    publish('run:started', store.publicView(run));

    const stdoutStream = fs.createWriteStream(run.stdoutPath, { flags: 'w' });
    const stderrStream = fs.createWriteStream(run.stderrPath, { flags: 'w' });

    const entry = { run, child: null, canceled: false, timedOut: false, killTimer: null, stdout: '' };
    entry.stop = () => {
      entry.canceled = true;
      if (entry.child) {
        entry.child.kill('SIGTERM');
        entry.killTimer = setTimeout(() => {
          if (entry.child) entry.child.kill('SIGKILL');
        }, 6000);
      }
    };
    slot.active = entry;

    const watchdog = setTimeout(() => {
      entry.timedOut = true;
      entry.stop();
    }, req.timeoutMs || cfg.defaultTimeoutMs);

    const done = (result) => {
      clearTimeout(watchdog);
      stdoutStream.end();
      stderrStream.end();
      finish(slotKey, slot, run, result);
    };

    if (engine === 'steps') {
      runScripts({
        cfg,
        run,
        entry,
        aiCache,
        knowledge,
        projects,
        write: (text) => {
          const safeText = maskSecrets(text, req.secretValues);
          entry.stdout += safeText;
          stdoutStream.write(safeText);
          publish('run:log', { runId: run.id, stream: 'stdout', text: safeText });
        },
        onStep: (payload) => {
          publish('run:step', { runId: run.id, ...payload });
        },
      })
        .then((result) =>
          done({
            code: result.failed ? 1 : 0,
            signal: null,
            stdout: entry.stdout,
            stepCases: result.cases,
            suggestions: result.suggestions || [],
            canceled: entry.canceled,
            timedOut: entry.timedOut,
          }),
        )
        .catch((err) =>
          done({
            code: null,
            stdout: entry.stdout,
            internalError: err,
            canceled: entry.canceled,
            timedOut: entry.timedOut,
          }),
        );
      return;
    }

    let child;
    try {
      child = spawn(cfg.agentDeviceBin, testArgs({ ...req, _artifactsDir: run.artifactsDir, _junitPath: run.junitPath }), {
        cwd: cfg.rootDir,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      done({ code: null, spawnError: err });
      return;
    }
    entry.child = child;

    child.stdout.on('data', (chunk) => {
      const text = maskSecrets(chunk.toString(), req.secretValues);
      entry.stdout = (entry.stdout + text).slice(-4 * 1024 * 1024);
      stdoutStream.write(text);
      publish('run:log', { runId: run.id, stream: 'stdout', text });
    });
    child.stderr.on('data', (chunk) => {
      const text = maskSecrets(chunk.toString(), req.secretValues);
      stderrStream.write(text);
      publish('run:log', { runId: run.id, stream: 'stderr', text });
    });

    child.on('error', (err) => done({ code: null, spawnError: err, stdout: entry.stdout }));
    child.on('close', (code, signal) =>
      done({
        code,
        signal,
        stdout: entry.stdout,
        canceled: entry.canceled,
        timedOut: entry.timedOut,
      }),
    );
  }

  function finish(slotKey, slot, run, { code = null, signal = null, stdout = '', stepCases = null, suggestions = [], spawnError, internalError, canceled, timedOut }) {
    const req = run.request;
    run.exitCode = code;
    run.signal = signal;
    run.finishedAt = new Date().toISOString();
    run.durationMs = run.startedAt ? Date.now() - new Date(run.startedAt).getTime() : null;
    run.suggestions = Array.isArray(suggestions) ? suggestions : [];

    const json = extractJson(stdout);
    const jsonError = json?.error || null;

    // 用例结果优先取 JUnit —— 它是 CLI 的稳定对外契约，两个引擎都会产出
    let cases = [];
    if (fs.existsSync(run.junitPath)) {
      try {
        cases = parseJUnit(fs.readFileSync(run.junitPath, 'utf8')).cases;
      } catch (err) {
        run.error = { code: 'JUNIT_PARSE_FAILED', message: err.message };
      }
    }
    if (!cases.length) cases = casesFromJson(json);

    // 合并 steps 引擎产出的结构化步骤与视频信息
    if (Array.isArray(stepCases) && stepCases.length) {
      const byName = new Map(stepCases.map((c) => [c.name, c]));
      cases = cases.map((c) => {
        const extra = byName.get(c.name);
        return extra ? { ...c, steps: extra.steps || [], video: extra.video || null } : c;
      });
    }

    run.cases = cases;
    run.summary = {
      total: cases.length,
      passed: cases.filter((c) => c.status === 'passed').length,
      failed: cases.filter((c) => c.status === 'failed').length,
      skipped: cases.filter((c) => c.status === 'skipped').length,
    };
    run.artifacts = walkFiles(run.artifactsDir);

    if (canceled) {
      run.status = 'canceled';
      if (run.summary.skipped === 0 && run.summary.failed === 0) {
        run.error = { code: 'CANCELED', message: '运行被取消' };
      }
    } else if (timedOut) {
      run.status = 'error';
      run.error = { code: 'RUN_TIMEOUT', message: `运行超时（${req.timeoutMs}ms），已终止` };
    } else if (internalError) {
      run.status = 'error';
      run.error = { code: 'ENGINE_ERROR', message: internalError.message || String(internalError) };
    } else if (spawnError) {
      run.status = 'error';
      run.error = {
        code: 'SPAWN_FAILED',
        message: `无法启动 ${cfg.agentDeviceBin}: ${spawnError.message}`,
        hint: '确认 agent-device 在 PATH 中，或用 AGENT_DEVICE_BIN 指定绝对路径',
      };
    } else if (run.summary.failed > 0) {
      run.status = 'failed';
      if (jsonError) run.error = normalizeJsonError(jsonError);
      else {
        const firstFail = run.cases.find((c) => c.status === 'failed');
        run.error = { code: 'CASE_FAILED', message: firstFail?.message || `${run.summary.failed} 个用例失败` };
      }
    } else if (code !== null && code !== 0) {
      run.status = 'failed';
      run.error = jsonError ? normalizeJsonError(jsonError) : { code: 'NON_ZERO_EXIT', message: `CLI 退出码 ${code}` };
    } else {
      run.status = 'passed';
    }

    store.save(run);
    store.trim?.();
    publish(`run:${run.status}`, store.publicView(run));

    slot.active = null;
    if (req.callbackUrl) notify(req.callbackUrl, run);
    if (onFinished) {
      try {
        onFinished(run);
      } catch {
        /* 通知回调失败不影响队列 */
      }
    }
    setImmediate(() => pump(slotKey));
  }

  function normalizeJsonError(error) {
    const normalized = {
      code: error.code || 'COMMAND_FAILED',
      message: error.message || '命令执行失败',
      hint: error.hint || null,
    };
    if (error.details?.kind === 'daemon_startup_failed') {
      normalized.code = 'DAEMON_STARTUP_FAILED';
      normalized.hint =
        'test 引擎会起一个私有 daemon，其启动需要探测进程（ps）。' +
        '受限沙箱里会卡死——请改在普通终端启动本服务，或把请求里的 engine 改成 steps。';
    }
    return normalized;
  }

  function casesFromJson(json) {
    const data = json?.data ?? {};
    const list = data.tests || data.results || data.entries || data.scripts || data.runs || data.suite?.tests || [];
    if (!Array.isArray(list)) return [];
    return list.map((item, index) => {
      const name = item.name || item.script || item.file || item.path || item.title || `#${index + 1}`;
      let status = item.status;
      if (!status) {
        if (item.success === true || item.passed === true) status = 'passed';
        else if (item.success === false || item.failed === true) status = 'failed';
        else status = 'unknown';
      }
      return {
        name: String(name),
        className: item.className || null,
        file: item.file || null,
        status: status === 'pass' ? 'passed' : status,
        durationMs: Number(item.durationMs ?? (item.duration ? item.duration * 1000 : 0)) || 0,
        message: item.failureMessage || item.message || null,
      };
    });
  }

  async function notify(url, run) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.callbackTimeoutMs);
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(store.publicView(run)),
        signal: controller.signal,
      });
    } catch {
      /* webhook 失败不影响运行结果 */
    } finally {
      clearTimeout(timer);
    }
  }

  function cancel(id) {
    for (const slot of workers.values()) {
      const queuedIndex = slot.queue.findIndex((r) => r.id === id);
      if (queuedIndex !== -1) {
        const [run] = slot.queue.splice(queuedIndex, 1);
        run.status = 'canceled';
        run.finishedAt = new Date().toISOString();
        run.error = { code: 'CANCELED', message: '排队中被取消' };
        store.save(run);
        publish('run:canceled', store.publicView(run));
        return run;
      }
      if (slot.active && slot.active.run.id === id) {
        slot.active.stop();
        return slot.active.run;
      }
    }
    return null;
  }

  function rerun(id, { onlyFailed = false } = {}) {
    const prev = store.get(id);
    if (!prev) throw httpError(404, 'RUN_NOT_FOUND', `运行 ${id} 不存在`);
    const prevReq = prev.request || {};
    let flows = prevReq.flows || [];
    if (onlyFailed) {
      const failedNames = new Set((prev.cases || []).filter((c) => c.status === 'failed').map((c) => c.name));
      const matched = flows.filter((f) => failedNames.has(f) || failedNames.has(path.basename(f)));
      flows = matched.length ? matched : [...failedNames];
      if (!flows.length) throw httpError(400, 'NO_FAILED_CASES', '该次运行没有失败用例可重跑');
    }
    return submit({
      ...prevReq,
      flows,
      label: prevReq.label ? `${prevReq.label} (重跑)` : `重跑 ${id.slice(-8)}`,
      trigger: 'manual',
      meta: { ...(prevReq.meta || {}), parentRunId: id, onlyFailed },
    });
  }

  function cancelAll() {
    const ids = [];
    for (const slot of workers.values()) {
      while (slot.queue.length) {
        const run = slot.queue.shift();
        run.status = 'canceled';
        run.finishedAt = new Date().toISOString();
        run.error = { code: 'SHUTDOWN', message: '服务关闭，排队运行已取消' };
        store.save(run);
        publish('run:canceled', store.publicView(run));
        ids.push(run.id);
      }
      if (slot.active) {
        ids.push(slot.active.run.id);
        slot.active.stop();
      }
    }
    return ids;
  }

  function snapshot() {
    const activeList = [];
    const queued = [];
    for (const slot of workers.values()) {
      if (slot.active) activeList.push(slot.active.run.id);
      for (const r of slot.queue) queued.push(r.id);
    }
    return {
      active: activeList[0] || null,
      activeList,
      queued,
      running: activeList.length > 0,
    };
  }

  function detailedSlots() {
    const out = [];
    for (const [slotKey, slot] of workers.entries()) {
      const colonIdx = slotKey.indexOf(':');
      const slotPlatform = colonIdx >= 0 ? slotKey.slice(0, colonIdx) : null;
      const slotDevice = colonIdx >= 0 ? slotKey.slice(colonIdx + 1) : slotKey;
      const activeRun = slot.active?.run || null;
      out.push({
        slotKey,
        platform: slotPlatform,
        device: slotDevice === '__auto__' ? null : slotDevice,
        active: activeRun
          ? {
              runId: activeRun.id,
              device: activeRun.device || activeRun.request?.device || null,
              platform: activeRun.platform || activeRun.request?.platform || slotPlatform,
              flows: activeRun.request?.flows || [],
              label: activeRun.request?.label || null,
              triggeredBy: activeRun.triggeredBy || activeRun.request?.triggeredBy || 'local',
              startedAt: activeRun.startedAt || activeRun.createdAt,
              projectId: activeRun.projectId || null,
            }
          : null,
        queue: slot.queue.map((r) => ({
          runId: r.id,
          device: r.device || r.request?.device || null,
          platform: r.platform || r.request?.platform || slotPlatform,
          flows: r.request?.flows || [],
          label: r.request?.label || null,
          triggeredBy: r.triggeredBy || r.request?.triggeredBy || 'local',
          createdAt: r.createdAt,
          projectId: r.projectId || null,
        })),
      });
    }
    return out;
  }

  return { submit, submitMatrix, cancel, cancelAll, rerun, snapshot, detailedSlots };
}
