import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { bus, publish } from './bus.mjs';
import { listDevices, listFlows, listFlowFolders, invalidateDeviceCache, runCli } from './agentdev.mjs';
import { getProjectGitContext } from './projects.mjs';
import { parseScript, isNaturalScript, compileNaturalToAd } from './steps.mjs';
import { captureInspector, runInspectorAction } from './inspector.mjs';
import { captureFastFrame, handleDeviceMjpegStream } from './stream.mjs';
import { isAiConfigured, generateFlowScript, repairFlowFromRun, compareScreenshotsSemantically } from './ai.mjs';
import { runGoalExploration, createExploreManager } from './explore.mjs';
import { detectAgentClis, createAgentCliManager, createAgentCliConfig } from './agent-cli.mjs';
import { formatActionLine } from './ai-cache.mjs';
import { renderOfflineHtmlReport } from './report.mjs';
import { createMcpHandler, MCP_TOOLS } from './mcp-core.mjs';
import { createDevicePool } from './devices-pool.mjs';
import { writeFileAtomic, writeJsonAtomic } from './fs-utils.mjs';

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'no-referrer',
};

function safeFilename(name) {
  return String(name || 'file').replace(/["\r\n\\]/g, '_');
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function isLoopbackRemote(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

const WRITABLE_EXT = new Set(['.ad', '.yaml', '.yml', '.md', '.nl']);

const KNOWN_COMMANDS = new Set([
  'open', 'install', 'install-from-source', 'devices', 'apps', 'boot', 'close', 'screenshot',
  'record', 'logs', 'network', 'perf', 'trace', 'replay', 'test', 'batch', 'session', 'alert',
  'keyboard', 'clipboard', 'settings', 'gesture', 'press', 'click', 'fill', 'longpress', 'hover',
  'scroll', 'back', 'snapshot', 'wait', 'is', 'get', 'find', 'type', 'appstate', 'app-switcher',
  'home', 'lock-screen', 'orientation', 'shake', 'hardware-button', 'action-button', 'push',
  'telephony', 'tv-remote', 'focus', 'fold', 'trigger-app-event', 'uninstall', 'reinstall', 'shutdown',
  'ai', 'ai-assert', 'include', 'runFlow', 'reset-app', 'hook',
]);

/** 页面保存/校验时给即时反馈，避免「写完了跑起来才发现语法不对」 */
export function validateScript(content, options = {}) {
  const errors = [];
  const warnings = [];
  const lineErrors = [];
  const filePath = options.filePath || null;
  const natural = isNaturalScript(content, filePath);
  let steps = [];
  try {
    steps = parseScript(content, { filePath, defaultAppId: options.defaultAppId || null });
  } catch (err) {
    errors.push(`解析失败: ${err.message}`);
  }

  let directCount = 0;
  let intentCount = 0;
  let assertCount = 0;

  steps.forEach((step, i) => {
    const stepNo = i + 1;
    const lineNo = step.line || stepNo;
    if (natural) {
      if (step.command === 'ai') intentCount += 1;
      else if (step.command === 'ai-assert') assertCount += 1;
      else directCount += 1;
    }
    if (!KNOWN_COMMANDS.has(step.command)) {
      const msg = `第 ${lineNo} 行：未知命令 \`${step.command}\``;
      errors.push(msg);
      lineErrors.push({ line: lineNo, message: msg });
    }
    if (step.args.includes('--settle')) {
      const msg = `第 ${lineNo} 行：脚本里不能写 --settle（它只用于 CLI 交互）`;
      errors.push(msg);
      lineErrors.push({ line: lineNo, message: msg });
    }
    // 禁止/告警硬编码像素坐标：不同设备分辨率不同，写死坐标换机型必挂
    if (
      ['press', 'click', 'fill', 'longpress'].includes(step.command) &&
      step.args.length >= 2 &&
      /^\d+$/.test(String(step.args[0])) &&
      /^\d+$/.test(String(step.args[1]))
    ) {
      warnings.push(
        `第 ${lineNo} 行包含硬编码像素坐标 (${step.args[0]} ${step.args[1]})，换机型/iPad 易失效，请改用 label="..." / id="..." 或 ai "..." 语义定位`,
      );
    }
    if (
      step.command === 'swipe' &&
      step.args.length >= 4 &&
      step.args.slice(0, 4).every((a) => /^\d+$/.test(String(a)))
    ) {
      warnings.push(`第 ${lineNo} 行 swipe 使用了固定像素坐标，建议改用 scroll down/up/left/right 跨设备滚动`);
    }
  });

  if (!steps.length) errors.push(natural ? '自然语言用例里还没有可执行步骤' : '脚本是空的');
  if (!natural) {
    if (steps.length && steps[steps.length - 1].command !== 'close') {
      warnings.push('最后一步不是 close，会话可能继续占着设备');
    }
    if (steps.length && !['open', 'include', 'runFlow', 'reset-app', 'hook'].includes(steps[0].command)) {
      warnings.push('第一步不是 open（或 include/runFlow/reset-app/hook），流程通常会因为找不到 App 界面而失败');
    }
  } else if (steps.length && !steps.some((s) => ['open', 'include', 'runFlow', 'reset-app', 'hook'].includes(s.command))) {
    warnings.push('未显式指定目标应用（可在顶部写 `应用: com.example.app` 或第 1 步写 `打开应用 com.example.app`，若已在当前项目配置 App ID 运行时也会自动识别）');
  }

  return {
    ok: errors.length === 0,
    mode: natural ? 'natural' : 'script',
    stepCount: steps.length,
    naturalSummary: natural ? { direct: directCount, intent: intentCount, assert: assertCount } : null,
    steps: steps.map((s, i) => ({
      index: i + 1,
      line: s.line || i + 1,
      command: s.command,
      args: s.args,
      naturalKind: s.naturalKind || null,
    })),
    errors,
    lineErrors,
    warnings,
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.ndjson': 'application/x-ndjson; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.trace': 'application/octet-stream',
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  if (!res.headersSent) {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
  }
  res.end(payload);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function pipeSafeStream(stream, res) {
  stream.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'STREAM_ERROR', message: err.message });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

function serveFile(res, filePath, { download = false, req = null } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return sendJson(res, 404, { error: 'NOT_FOUND', message: '文件不存在' });
  }
  if (!stat.isFile()) return sendJson(res, 404, { error: 'NOT_FOUND', message: '不是文件' });

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  const range = req?.headers?.range;
  if (range && !download) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.writeHead(206, {
          ...SECURITY_HEADERS,
          'content-type': contentType,
          'content-range': `bytes ${start}-${end}/${stat.size}`,
          'accept-ranges': 'bytes',
          'content-length': end - start + 1,
          'cache-control': 'no-store',
        });
        return pipeSafeStream(fs.createReadStream(filePath, { start, end }), res);
      }
    }
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': stat.size,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'content-disposition': download ? `attachment; filename="${safeFilename(path.basename(filePath))}"` : 'inline',
  });
  pipeSafeStream(fs.createReadStream(filePath), res);
}

function tailFile(res, filePath, maxBytes) {
  if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'NOT_FOUND', message: '日志尚未生成' });
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return sendJson(res, 404, { error: 'NOT_FOUND', message: '日志不可读' });
  }
  const start = Math.max(0, stat.size - maxBytes);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-log-truncated': start > 0 ? 'true' : 'false',
  });
  pipeSafeStream(fs.createReadStream(filePath, { start }), res);
}

/** 把相对路径安全地解析到 base 目录内 */
function safeJoin(base, relative) {
  const target = path.resolve(base, relative);
  const normalizedBase = path.resolve(base) + path.sep;
  if (target !== path.resolve(base) && !target.startsWith(normalizedBase)) return null;
  return target;
}

export function createServer({ cfg, store, runner, automation, profiles, notifier, aiCache = null, knowledge = null, projects = null, devicePool = null }) {
  const pool = devicePool || createDevicePool({ dataDir: cfg.runsDir });
  const startedAt = new Date();
  const mcp = createMcpHandler({ cfg, store, runner });
  const exploreMgr = createExploreManager();
  const agentCliMgr = createAgentCliManager();
  const agentCliCfg = createAgentCliConfig(cfg.runsDir);
  let cliProbeCache = { checkedAt: 0, ok: true, detail: null };

  async function probeCliCached() {
    const now = Date.now();
    if (now - cliProbeCache.checkedAt < 30000) return cliProbeCache;
    try {
      const res = await runCli(cfg.agentDeviceBin, ['--version'], { timeoutMs: 4000 });
      const ok = res.code === 0 && !res.error;
      cliProbeCache = {
        checkedAt: now,
        ok,
        detail: ok ? (res.stdout || '').trim().split('\n')[0] || 'ok' : (res.error?.message || res.stderr || `exit ${res.code}`).trim(),
      };
    } catch (err) {
      cliProbeCache = { checkedAt: now, ok: false, detail: err.message };
    }
    return cliProbeCache;
  }

  const sseClients = new Set();
  const onBusEvent = (event) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of [...sseClients]) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  bus.on('event', onBusEvent);

  function authorized(req, url, { allowQueryToken = false } = {}) {
    const header = req.headers.authorization || '';
    let token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token && allowQueryToken && url) {
      token = (url.searchParams.get('token') || '').trim();
    }
    if (token) {
      const matchedUser = pool.matchUserToken(token);
      if (matchedUser) {
        req.qaUser = matchedUser;
        return true;
      }
      if (cfg.token && timingSafeTokenEqual(token, cfg.token)) {
        return true;
      }
      // 提供了无效 Token 且开启了全局鉴权时拒绝
      if (cfg.token) return false;
      return true;
    }
    if (!cfg.token) return true;
    return false;
  }

  const server = http.createServer(async (req, res) => {
    const reqId = crypto.randomBytes(4).toString('hex');
    const reqStart = Date.now();
    res.setHeader('x-request-id', reqId);

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type,authorization,mcp-session-id,mcp-protocol-version',
        'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
      });
      return res.end();
    }

    // ── Streamable HTTP MCP 入口（/mcp） ────────────────────────
    if (pathname === '/mcp') {
      if (!authorized(req)) {
        return sendJson(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的 Bearer token' });
      }
      if (req.method === 'GET') {
        return sendJson(res, 200, {
          name: 'device-qa',
          transport: 'streamable-http',
          endpoint: '/mcp',
          tools: MCP_TOOLS.map((t) => t.name),
        });
      }
      if (req.method === 'DELETE') {
        res.writeHead(204);
        return res.end();
      }
      if (req.method === 'POST') {
        try {
          const payload = await readBody(req, 4 * 1024 * 1024);
          const sessionId = req.headers['mcp-session-id'] || 'device-qa-http';
          if (Array.isArray(payload)) {
            const responses = [];
            for (const item of payload) {
              const r = await mcp.handleRpc(item);
              if (r) responses.push(r);
            }
            if (!responses.length) {
              res.writeHead(202, { 'mcp-session-id': sessionId });
              return res.end();
            }
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'mcp-session-id': sessionId,
              'cache-control': 'no-store',
            });
            return res.end(JSON.stringify(responses));
          }
          const reply = await mcp.handleRpc(payload);
          if (!reply) {
            res.writeHead(202, { 'mcp-session-id': sessionId });
            return res.end();
          }
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'mcp-session-id': sessionId,
            'cache-control': 'no-store',
          });
          return res.end(JSON.stringify(reply));
        } catch (err) {
          return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } });
        }
      }
    }

    // ── 静态看板与资源 ──────────────────────────────────────────
    if (req.method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/healthz' && pathname !== '/mcp') {
      const relStatic = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const staticTarget = safeJoin(cfg.publicDir, relStatic);
      if (staticTarget && fs.existsSync(staticTarget) && fs.statSync(staticTarget).isFile()) {
        return serveFile(res, staticTarget);
      }
      if (pathname === '/' || pathname === '/index.html') {
        return serveFile(res, path.join(cfg.publicDir, 'index.html'));
      }
    }

    if (pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true,
        service: 'device-qa',
        version: '0.1.0',
        startedAt: startedAt.toISOString(),
        uptimeMs: Date.now() - startedAt.getTime(),
        runner: runner.snapshot(),
      });
    }

    if (pathname === '/readyz') {
      let runsWritable = false;
      let flowsReadable = false;
      try {
        fs.accessSync(cfg.runsDir, fs.constants.W_OK);
        runsWritable = true;
      } catch {
        runsWritable = false;
      }
      try {
        fs.accessSync(cfg.flowsDir, fs.constants.R_OK);
        flowsReadable = true;
      } catch {
        flowsReadable = false;
      }
      const cli = await probeCliCached();
      const mem = process.memoryUsage();
      const runsDiskBytes = store.diskUsageBytes ? store.diskUsageBytes() : 0;
      const ready = runsWritable && flowsReadable;
      return sendJson(res, ready ? 200 : 503, {
        ok: ready,
        service: 'device-qa',
        uptimeMs: Date.now() - startedAt.getTime(),
        checks: {
          runsDirWritable: runsWritable,
          flowsDirReadable: flowsReadable,
          agentDeviceCli: cli,
        },
        resources: {
          rssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
          heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
          runsDiskMB: Math.round((runsDiskBytes / 1024 / 1024) * 10) / 10,
          maxRunsDiskMB: cfg.maxRunsDiskMB ?? 0,
          sseClients: sseClients.size,
        },
        runner: runner.snapshot(),
      });
    }

    const allowQueryToken =
      req.method === 'GET' &&
      (pathname === '/api/events' ||
        /^\/api\/runs\/[^/]+\/(artifacts\/.+|report\.html)$/.test(pathname));
    if (!authorized(req, url, { allowQueryToken })) {
      return sendJson(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的 Bearer token' });
    }

    try {
      // ── 元信息 ────────────────────────────────────────────────
      if (req.method === 'GET' && pathname === '/api/meta') {
        return sendJson(res, 200, {
          service: 'device-qa',
          platform: cfg.platform,
          engine: cfg.engine,
          engineNote: cfg.engineNote || null,
          device: cfg.device,
          agentDeviceBin: cfg.agentDeviceBin,
          flowsDir: path.relative(cfg.rootDir, cfg.flowsDir) || '.',
          flowsDirAbs: cfg.flowsDir,
          host: cfg.host,
          lanIp: cfg.lanIp || null,
          lanBaseUrl: cfg.host === '0.0.0.0' && cfg.lanIp ? `http://${cfg.lanIp}:${cfg.port}` : null,
          maxRuns: cfg.maxRuns,
          defaultTimeoutMs: cfg.defaultTimeoutMs,
          flowTimeoutMs: cfg.flowTimeoutMs,
          retries: cfg.retries,
          authRequired: Boolean(cfg.token),
          ai: {
            configured: isAiConfigured(cfg),
            enabled: Boolean(cfg.ai?.enabled),
            baseUrl: cfg.ai?.baseUrl || '',
            model: cfg.ai?.model || '',
            maxHealsPerFlow: cfg.ai?.maxHealsPerFlow ?? 2,
          },
          runner: runner.snapshot(),
        });
      }

      if (req.method === 'PUT' && pathname === '/api/ai/config') {
        const body = await readBody(req);
        cfg.ai = cfg.ai || {};
        if (typeof body.enabled === 'boolean') cfg.ai.enabled = body.enabled;
        if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) cfg.ai.baseUrl = body.baseUrl.trim();
        if (typeof body.model === 'string' && body.model.trim()) cfg.ai.model = body.model.trim();
        if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
          cfg.ai.apiKey = body.apiKey.trim();
          if (body.enabled === undefined) cfg.ai.enabled = true;
        }
        if (body.maxHealsPerFlow !== undefined) {
          cfg.ai.maxHealsPerFlow = Math.min(Math.max(Number(body.maxHealsPerFlow) || 2, 1), 10);
        }
        // 同步写回 config.local.json（优先）或 config.json（原子写入）
        try {
          const persistFile =
            cfg.localConfigFile && fs.existsSync(cfg.localConfigFile)
              ? cfg.localConfigFile
              : cfg.configFile && fs.existsSync(cfg.configFile)
                ? cfg.configFile
                : null;
          if (persistFile) {
            const disk = JSON.parse(fs.readFileSync(persistFile, 'utf8'));
            disk.ai = { ...(disk.ai || {}), ...cfg.ai };
            writeJsonAtomic(persistFile, disk);
          }
        } catch {
          /* 写盘失败不影响内存生效 */
        }
        return sendJson(res, 200, {
          ok: true,
          ai: {
            configured: isAiConfigured(cfg),
            enabled: Boolean(cfg.ai.enabled),
            baseUrl: cfg.ai.baseUrl,
            model: cfg.ai.model,
            maxHealsPerFlow: cfg.ai.maxHealsPerFlow,
          },
        });
      }

      if (req.method === 'POST' && pathname === '/api/ai/generate-flow') {
        if (!isAiConfigured(cfg)) {
          return sendJson(res, 400, { error: 'AI_NOT_CONFIGURED', message: '请先在「自动运行 → AI 自愈配置」中填写 API Key' });
        }
        const body = await readBody(req);
        const goal = String(body.goal || '').trim();
        if (!goal) return sendJson(res, 400, { error: 'GOAL_REQUIRED', message: '请填写测试目标描述' });
        let snap = { elements: [], image: null };
        if (body.useCurrentScreen !== false) {
          try {
            snap = await captureInspector(cfg, { platform: body.platform, device: body.device });
          } catch {
            /* 抓屏失败仍可纯文本生成 */
          }
        }
        const result = await generateFlowScript(cfg, {
          goal,
          appId: body.appId ? String(body.appId).trim() : '',
          elements: snap.elements || [],
          imageBase64: snap.image || null,
        });
        return sendJson(res, 200, {
          ...result,
          validation: validateScript(String(result.script || '')),
        });
      }

      // ── 闭环探索 → 轨迹固化（同步 + 异步 SSE 直播 + 中止） ────────
      if (req.method === 'GET' && pathname === '/api/ai/explore/app-hints') {
        const hints = new Set();
        try {
          for (const f of listFlows(cfg)) {
            const abs = safeJoin(cfg.flowsDir, f.path);
            if (!abs || !fs.existsSync(abs)) continue;
            const txt = fs.readFileSync(abs, 'utf8');
            for (const m of txt.matchAll(/^\s*open\s+([^\s'"]+)/gm)) {
              if (m[1] && !m[1].startsWith('$')) hints.add(m[1]);
            }
          }
        } catch {
          /* ignore */
        }
        return sendJson(res, 200, { appIds: [...hints].slice(0, 20) });
      }

      if (req.method === 'POST' && pathname === '/api/ai/explore/start') {
        if (!isAiConfigured(cfg)) {
          return sendJson(res, 400, { error: 'AI_NOT_CONFIGURED', message: '请先在「自动运行 → AI 自愈配置」中填写 API Key' });
        }
        const body = await readBody(req);
        const goal = String(body.goal || '').trim();
        if (!goal) return sendJson(res, 400, { error: 'GOAL_REQUIRED', message: '请填写探索目标描述' });
        const started = exploreMgr.start({
          cfg,
          params: {
            goal,
            appId: body.appId ? String(body.appId).trim() : '',
            mode: body.mode === 'bughunt' ? 'bughunt' : 'script',
            personaId: body.personaId ? String(body.personaId) : 'standard',
            knowledge,
            platform: body.platform || cfg.platform,
            device: body.device || cfg.device || null,
            maxSteps: body.maxSteps !== undefined ? Number(body.maxSteps) : 0,
            includeAssert: body.includeAssert !== false,
            resumeHistory: Array.isArray(body.resumeHistory) ? body.resumeHistory : null,
            resumeScriptLines: Array.isArray(body.resumeScriptLines) ? body.resumeScriptLines : null,
            guidance: body.guidance ? String(body.guidance).trim() : '',
          },
          onEvent: (ev) => {
            if (ev.type === 'done' && ev.result) {
              ev.result.validation = validateScript(String(ev.result.script || ''));
            }
            publish('explore:event', ev);
          },
        });
        return sendJson(res, 202, started);
      }

      const expStopMatch = pathname.match(/^\/api\/ai\/explore\/([^/]+)\/stop$/);
      if (expStopMatch && req.method === 'POST') {
        return sendJson(res, 200, exploreMgr.stop(decodeURIComponent(expStopMatch[1])));
      }

      const expGetMatch = pathname.match(/^\/api\/ai\/explore\/([^/]+)$/);
      if (expGetMatch && req.method === 'GET') {
        const info = exploreMgr.get(decodeURIComponent(expGetMatch[1]));
        if (!info) return sendJson(res, 404, { error: 'EXPLORE_NOT_FOUND', message: '探索会话不存在或已过期' });
        return sendJson(res, 200, info);
      }

      if (req.method === 'POST' && pathname === '/api/ai/explore') {
        if (!isAiConfigured(cfg)) {
          return sendJson(res, 400, { error: 'AI_NOT_CONFIGURED', message: '请先在「自动运行 → AI 自愈配置」中填写 API Key' });
        }
        const body = await readBody(req);
        const goal = String(body.goal || '').trim();
        if (!goal) return sendJson(res, 400, { error: 'GOAL_REQUIRED', message: '请填写探索目标描述' });
        const result = await runGoalExploration({
          cfg,
          goal,
          appId: body.appId ? String(body.appId).trim() : '',
          mode: body.mode === 'bughunt' ? 'bughunt' : 'script',
          personaId: body.personaId ? String(body.personaId) : 'standard',
          knowledge,
          platform: body.platform || cfg.platform,
          device: body.device || cfg.device || null,
          maxSteps: body.maxSteps !== undefined ? Number(body.maxSteps) : 10,
          includeAssert: body.includeAssert !== false,
        });
        return sendJson(res, 200, {
          ...result,
          validation: validateScript(String(result.script || '')),
        });
      }

      // ── AI 步骤定位缓存（0-token 回放缓存管理 & 一键固化） ─────────
      if (aiCache && pathname === '/api/ai/cache') {
        if (req.method === 'GET') {
          const flowFilter = url.searchParams.get('flow') || null;
          const entries = aiCache.list(flowFilter);
          return sendJson(res, 200, {
            entries,
            count: entries.length,
            totalHits: entries.reduce((sum, e) => sum + (e.hits || 0), 0),
          });
        }
        if (req.method === 'DELETE') {
          const flowFilter = url.searchParams.get('flow') || null;
          const key = url.searchParams.get('key') || null;
          if (key) {
            const removed = aiCache.removeByKey(key) ? 1 : 0;
            return sendJson(res, 200, { ok: true, removed });
          }
          return sendJson(res, 200, { ok: true, ...aiCache.clear(flowFilter) });
        }
      }

      if (aiCache && req.method === 'POST' && pathname === '/api/flows/freeze') {
        const body = await readBody(req);
        const rel = String(body.flow || '').trim();
        const platform = String(body.platform || cfg.platform || 'ios');
        if (!rel) return sendJson(res, 400, { error: 'FLOW_REQUIRED', message: '缺少 flow 路径' });
        const target = safeJoin(cfg.flowsDir, rel);
        if (!target || !fs.existsSync(target)) {
          return sendJson(res, 404, { error: 'FLOW_NOT_FOUND', message: `找不到用例 ${rel}` });
        }
        const rawLines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
        const replaced = [];
        const outLines = [];
        for (let idx = 0; idx < rawLines.length; idx += 1) {
          const rawLine = rawLines[idx];
          const trimmed = rawLine.trim();
          if (trimmed && !trimmed.startsWith('#')) {
            const parsed = parseScript(trimmed)[0];
            if (parsed && parsed.command === 'ai') {
              const intent = parsed.args.join(' ').trim();
              const cached = aiCache.get({ flow: rel, platform, intent });
              if (cached && cached.action?.command) {
                const deterministicLine = cached.line || formatActionLine(cached.action);
                outLines.push(`# frozen from: ${trimmed}`);
                outLines.push(deterministicLine);
                replaced.push({ line: idx + 1, intent, action: deterministicLine });
                continue;
              }
            }
          }
          outLines.push(rawLine);
        }
        const nextContent = outLines.join('\n');
        if (body.apply !== false && replaced.length) {
          writeFileAtomic(target, nextContent);
        }
        return sendJson(res, 200, {
          ok: true,
          flow: rel,
          replacedCount: replaced.length,
          replaced,
          content: nextContent,
          validation: validateScript(nextContent),
        });
      }

      // ── 视觉 Diff 语义级抗噪判定（AI 区分真实 UI 回归 vs 动态噪声） ─
      if (req.method === 'POST' && pathname === '/api/diff/semantic') {
        if (!isAiConfigured(cfg)) {
          return sendJson(res, 400, { error: 'AI_NOT_CONFIGURED', message: '请先在「自动运行 → AI 自愈配置」中填写 API Key' });
        }
        const body = await readBody(req);
        const runA = store.get(String(body.runIdA || ''));
        const runB = store.get(String(body.runIdB || ''));
        if (!runA || !runB) {
          return sendJson(res, 404, { error: 'RUN_NOT_FOUND', message: '找不到对应的运行记录' });
        }
        const fileA = safeJoin(runA.artifactsDir, String(body.pathA || ''));
        const fileB = safeJoin(runB.artifactsDir, String(body.pathB || ''));
        if (!fileA || !fileB || !fs.existsSync(fileA) || !fs.existsSync(fileB)) {
          return sendJson(res, 404, { error: 'ARTIFACT_NOT_FOUND', message: '找不到对应的截图产物' });
        }
        const toDataUrl = (filePath) => {
          const ext = path.extname(filePath).toLowerCase();
          const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
          return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
        };
        const result = await compareScreenshotsSemantically(cfg, {
          imageABase64: toDataUrl(fileA),
          imageBBase64: toDataUrl(fileB),
          label: `${body.pathA} vs ${body.pathB}`,
          diffPercent: body.diffPercent ?? null,
          ignoreRegions: Array.isArray(body.ignoreRegions) ? body.ignoreRegions : [],
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      // ── 本机 AI Agent CLI 调度（Claude Code / Codex / Qoder CLI / Gemini · 原生支持 Skills & MCP） ─
      if (req.method === 'GET' && pathname === '/api/agent-cli/providers') {
        const refresh = url.searchParams.get('refresh') === '1';
        const providers = await detectAgentClis(cfg, { refresh });
        return sendJson(res, 200, { providers, config: agentCliCfg.get() });
      }
      if (pathname === '/api/agent-cli/config') {
        if (req.method === 'GET') return sendJson(res, 200, { config: agentCliCfg.get() });
        if (req.method === 'PUT') {
          const body = await readBody(req);
          return sendJson(res, 200, { ok: true, config: agentCliCfg.update(body) });
        }
      }
      if (req.method === 'GET' && pathname === '/api/agent-cli/sessions') {
        return sendJson(res, 200, { sessions: agentCliMgr.list() });
      }
      if (req.method === 'POST' && pathname === '/api/agent-cli/run') {
        const body = await readBody(req);
        const savedCfg = agentCliCfg.get();
        const provider = String(body.provider || savedCfg.defaultProvider || 'claude').trim().toLowerCase();
        const model = body.model !== undefined && String(body.model).trim() !== ''
          ? String(body.model).trim()
          : savedCfg.defaultModels?.[provider] || '';
        const started = agentCliMgr.start({
          cfg,
          provider,
          goal: body.goal || '',
          appId: body.appId ? String(body.appId).trim() : '',
          projectId: body.projectId ? String(body.projectId).trim() : null,
          projects,
          mode: body.mode || 'explore',
          platform: body.platform || cfg.platform,
          device: body.device || cfg.device || null,
          cwd: body.cwd ? String(body.cwd).trim() : null,
          model,
          extraContext: body.extraContext ? String(body.extraContext) : '',
          knowledge,
          onEvent: (ev) => publish('agentcli:event', ev),
        });
        return sendJson(res, 202, started);
      }
      const cliStopMatch = pathname.match(/^\/api\/agent-cli\/([^/]+)\/stop$/);
      if (cliStopMatch && req.method === 'POST') {
        return sendJson(res, 200, agentCliMgr.stop(decodeURIComponent(cliStopMatch[1])));
      }
      const cliGetMatch = pathname.match(/^\/api\/agent-cli\/([^/]+)$/);
      if (cliGetMatch && req.method === 'GET') {
        const info = agentCliMgr.get(decodeURIComponent(cliGetMatch[1]));
        if (!info) return sendJson(res, 404, { error: 'SESSION_NOT_FOUND', message: 'Agent CLI 会话不存在或已过期' });
        return sendJson(res, 200, info);
      }

      // ── 项目管理与自我进化记忆库（Projects & Self-Evolving Memory） ─
      if (projects && pathname === '/api/projects') {
        if (req.method === 'GET') {
          const list = projects.list().map((p) => {
            const pRuns = store.list(cfg.maxRuns, { projectId: p.id, projects });
            const finished = pRuns.filter((r) => ['passed', 'failed', 'error'].includes(r.status));
            const passed = finished.filter((r) => r.status === 'passed').length;
            const latest = pRuns[0] || null;
            return {
              ...p,
              runStats: {
                totalRuns: pRuns.length,
                finishedRuns: finished.length,
                passedRuns: passed,
                passRate: finished.length ? Math.round((passed / finished.length) * 100) : null,
                lastStatus: latest?.status || null,
                lastRunAt: latest?.finishedAt || latest?.createdAt || null,
              },
            };
          });
          return sendJson(res, 200, { projects: list });
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 201, { project: projects.create(body) });
        }
      }
      const projMemDelMatch = projects && pathname.match(/^\/api\/projects\/([^/]+)\/memories\/([^/]+)$/);
      if (projMemDelMatch && req.method === 'DELETE') {
        return sendJson(res, 200, projects.removeMemory(decodeURIComponent(projMemDelMatch[1]), decodeURIComponent(projMemDelMatch[2])));
      }
      const projMemAddMatch = projects && pathname.match(/^\/api\/projects\/([^/]+)\/memories$/);
      if (projMemAddMatch && req.method === 'POST') {
        const body = await readBody(req);
        const updated = projects.addMemory(decodeURIComponent(projMemAddMatch[1]), body);
        return updated ? sendJson(res, 201, { project: updated }) : sendJson(res, 404, { error: 'PROJECT_NOT_FOUND', message: '项目不存在或记忆为空' });
      }
      const projPopupMatch = projects && pathname.match(/^\/api\/projects\/([^/]+)\/popup-rules$/);
      if (projPopupMatch) {
        const pid = decodeURIComponent(projPopupMatch[1]);
        const body = await readBody(req);
        if (req.method === 'POST') {
          const updated = projects.addPopupRule(pid, body.label);
          return updated ? sendJson(res, 201, { project: updated }) : sendJson(res, 404, { error: 'PROJECT_NOT_FOUND', message: '项目不存在或规则为空' });
        }
        if (req.method === 'DELETE') {
          return sendJson(res, 200, projects.removePopupRule(pid, body.label));
        }
      }
      const projCompactMatch = projects && pathname.match(/^\/api\/projects\/([^/]+)\/compact-memories$/);
      if (projCompactMatch && req.method === 'POST') {
        return sendJson(res, 200, projects.compactMemories(decodeURIComponent(projCompactMatch[1])));
      }
      const projGitMatch = projects && pathname.match(/^\/api\/projects\/([^/]+)\/git-context$/);
      if (projGitMatch && req.method === 'GET') {
        const proj = projects.get(decodeURIComponent(projGitMatch[1]));
        if (!proj) return sendJson(res, 404, { error: 'PROJECT_NOT_FOUND', message: '项目不存在' });
        return sendJson(res, 200, { git: getProjectGitContext(proj.repoPath) });
      }
      const projMatch = projects && pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projMatch) {
        const pid = decodeURIComponent(projMatch[1]);
        if (req.method === 'GET') {
          const project = projects.get(pid);
          return project ? sendJson(res, 200, { project }) : sendJson(res, 404, { error: 'PROJECT_NOT_FOUND', message: '项目不存在' });
        }
        if (req.method === 'PUT') {
          const body = await readBody(req);
          return sendJson(res, 200, { project: projects.update(pid, body) });
        }
        if (req.method === 'DELETE') {
          return sendJson(res, 200, projects.remove(pid));
        }
      }

      // ── 应用知识库（按应用名 / Bundle ID 组管理，供 AI 自愈恢复现场与探索使用） ─
      if (knowledge && pathname === '/api/knowledge') {
        if (req.method === 'GET') {
          const appId = url.searchParams.get('appId');
          if (appId) {
            return sendJson(res, 200, { item: knowledge.findByAppId(appId) });
          }
          return sendJson(res, 200, { items: knowledge.list() });
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 201, { item: knowledge.create(body) });
        }
      }
      const kbMatch = knowledge && pathname.match(/^\/api\/knowledge\/([^/]+)$/);
      if (kbMatch) {
        const kbId = decodeURIComponent(kbMatch[1]);
        if (req.method === 'GET') {
          const item = knowledge.get(kbId);
          return item ? sendJson(res, 200, { item }) : sendJson(res, 404, { error: 'KB_NOT_FOUND', message: '知识库条目不存在' });
        }
        if (req.method === 'PUT') {
          const body = await readBody(req);
          return sendJson(res, 200, { item: knowledge.update(kbId, body) });
        }
        if (req.method === 'DELETE') {
          return sendJson(res, 200, knowledge.remove(kbId));
        }
      }

      // ── 环境预设（Profiles） ────────────────────────────────────
      if (profiles && pathname === '/api/profiles') {
        if (req.method === 'GET') {
          const projectId = url.searchParams.get('projectId') || null;
          return sendJson(res, 200, { profiles: profiles.list({ projectId }) });
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 201, { profile: profiles.create(body) });
        }
      }
      const profMatch = profiles && pathname.match(/^\/api\/profiles\/([^/]+)$/);
      if (profMatch && req.method === 'DELETE') {
        return sendJson(res, 200, profiles.remove(decodeURIComponent(profMatch[1])));
      }

      // ── 告警通知通道（飞书/钉钉/企微/Slack/Webhook） ─────────────
      if (notifier && pathname === '/api/notifications') {
        if (req.method === 'GET') {
          const projectId = url.searchParams.get('projectId') || null;
          return sendJson(res, 200, { channels: notifier.list({ projectId }) });
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 201, { channel: notifier.create(body) });
        }
      }
      const ntfMatch = notifier && pathname.match(/^\/api\/notifications\/([^/]+)(\/test)?$/);
      if (ntfMatch) {
        const nid = decodeURIComponent(ntfMatch[1]);
        if (req.method === 'POST' && ntfMatch[2]) {
          const result = await notifier.testChannel(nid);
          return sendJson(res, 200, result);
        }
        if (req.method === 'DELETE' && !ntfMatch[2]) {
          return sendJson(res, 200, notifier.remove(nid));
        }
      }

      if (req.method === 'POST' && pathname === '/api/flows/apply-patch') {
        const body = await readBody(req);
        const rel = String(body.flow || '').trim();
        const lineNo = Number(body.line);
        const newLine = String(body.newLine || '');
        const target = safeJoin(cfg.flowsDir, rel);
        if (!target || !fs.existsSync(target)) {
          return sendJson(res, 404, { error: 'FLOW_NOT_FOUND', message: `用例 ${rel} 不存在` });
        }
        const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
        if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > lines.length) {
          return sendJson(res, 400, { error: 'BAD_LINE', message: `行号 ${lineNo} 越界` });
        }
        lines[lineNo - 1] = newLine;
        const nextContent = lines.join('\n');
        writeFileAtomic(target, nextContent);
        return sendJson(res, 200, { ok: true, flow: rel, line: lineNo, content: nextContent, validation: validateScript(nextContent) });
      }

      // ── 极速设备实时投屏流（MJPEG）与单帧抓屏 ───────────────────
      if (req.method === 'GET' && pathname === '/api/device/stream') {
        const platform = url.searchParams.get('platform') || cfg.platform || 'ios';
        const device = url.searchParams.get('device') || cfg.device || null;
        const fps = Number(url.searchParams.get('fps')) || 6;
        return handleDeviceMjpegStream(req, res, {
          cfg,
          platform,
          device,
          fps,
          isRunActive: () => Boolean(runner.snapshot()?.running),
        });
      }
      if (req.method === 'GET' && pathname === '/api/device/frame') {
        const platform = url.searchParams.get('platform') || cfg.platform || 'ios';
        const device = url.searchParams.get('device') || cfg.device || null;
        const frame = await captureFastFrame(cfg, { platform, device });
        if (!frame) return sendJson(res, 503, { error: 'FRAME_UNAVAILABLE', message: '无法抓取当前设备画面' });
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'content-type': frame.mime,
          'content-length': frame.buffer.length,
          'cache-control': 'no-store',
          'x-frame-source': frame.source,
        });
        res.end(frame.buffer);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/devices') {
        if (url.searchParams.get('refresh') === '1') invalidateDeviceCache();
        const result = await listDevices(cfg, { maxAgeMs: url.searchParams.get('refresh') === '1' ? 0 : 15000 });
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && pathname === '/api/me') {
        return sendJson(res, 200, { actor: pool.resolveActor(req) });
      }

      if (req.method === 'GET' && pathname === '/api/devices/pool') {
        if (url.searchParams.get('refresh') === '1') invalidateDeviceCache();
        const result = await listDevices(cfg, { maxAgeMs: url.searchParams.get('refresh') === '1' ? 0 : 10000 });
        const rawDevices = Array.isArray(result?.devices) ? result.devices : [];
        const runnerSlots = typeof runner.detailedSlots === 'function' ? runner.detailedSlots() : [];
        const recentRuns = store.list(200);
        const snapshot = pool.buildPoolSnapshot({ cfg, rawDevices, runnerSlots, recentRuns });
        return sendJson(res, 200, {
          ...snapshot,
          actor: pool.resolveActor(req),
          deviceError: result?.error || null,
        });
      }

      if (req.method === 'POST' && pathname === '/api/devices/lease') {
        const body = await readBody(req);
        const actor = pool.resolveActor(req, body);
        const lease = pool.acquireLease({
          device: body.device,
          platform: body.platform || null,
          actor,
          ttlMinutes: body.ttlMinutes,
          note: body.note || '',
          force: Boolean(body.force),
        });
        return sendJson(res, 200, { lease, actor });
      }

      if (req.method === 'DELETE' && pathname === '/api/devices/lease') {
        const body = await readBody(req).catch(() => ({}));
        const device = body.device || url.searchParams.get('device') || '';
        const force = Boolean(body.force || url.searchParams.get('force') === '1');
        const actor = pool.resolveActor(req, body);
        const result = pool.releaseLease({ device, actor, force });
        return sendJson(res, 200, { ...result, actor });
      }

      if (req.method === 'GET' && pathname === '/api/users') {
        return sendJson(res, 200, {
          users: pool.listUsers({ includeToken: false }),
          actor: pool.resolveActor(req),
          lanBaseUrl: cfg.lanBaseUrl || `http://127.0.0.1:${cfg.port}`,
        });
      }

      if (req.method === 'POST' && pathname === '/api/users') {
        const body = await readBody(req);
        const created = pool.createUser({ name: body.name, role: body.role });
        return sendJson(res, 201, { user: created });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/users/')) {
        const id = decodeURIComponent(pathname.slice('/api/users/'.length));
        const deleted = pool.deleteUser(id);
        if (!deleted) return sendJson(res, 404, { error: 'USER_NOT_FOUND', message: '用户不存在' });
        return sendJson(res, 200, { deleted: true, id });
      }

      if (req.method === 'GET' && pathname === '/api/flows') {
        return sendJson(res, 200, { flows: listFlows(cfg), folders: listFlowFolders(cfg) });
      }

      if (req.method === 'GET' && pathname === '/api/stats') {
        const projectId = url.searchParams.get('projectId') || null;
        return sendJson(res, 200, store.stats({ projectId, projects }));
      }

      if (req.method === 'GET' && pathname === '/api/stats/lines') {
        const flow = url.searchParams.get('flow') || '';
        return sendJson(res, 200, { flow, lines: store.flowLineStats(flow) });
      }

      if (req.method === 'POST' && pathname === '/api/flows/apply-patch') {
        const body = await readBody(req);
        const rel = String(body.flow || '').trim();
        const lineNo = Number(body.line || 0);
        const newLine = String(body.newLine || '').trim();
        const abs = safeJoin(cfg.flowsDir, rel);
        if (!abs || !fs.existsSync(abs) || !lineNo || !newLine) {
          return sendJson(res, 400, { error: 'BAD_PATCH', message: '缺少有效的脚本路径、行号或替换内容' });
        }
        const raw = fs.readFileSync(abs, 'utf8');
        const arr = raw.split(/\r?\n/);
        if (lineNo < 1 || lineNo > arr.length) {
          return sendJson(res, 400, { error: 'LINE_OUT_OF_RANGE', message: `行号 ${lineNo} 超出脚本范围` });
        }
        const oldLine = arr[lineNo - 1];
        arr[lineNo - 1] = newLine;
        writeFileAtomic(abs, arr.join('\n'));
        return sendJson(res, 200, { patched: true, flow: rel, line: lineNo, oldLine, newLine });
      }

      if (req.method === 'GET' && pathname === '/api/mcp/info') {
        const host = cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host;
        const httpUrl = `http://${host}:${cfg.port}/mcp`;
        const stdioPath = path.join(cfg.rootDir, 'src', 'mcp.mjs');
        const skillPath = path.join(cfg.rootDir, 'SKILL.md');
        const skillContent = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, 'utf8') : '';
        return sendJson(res, 200, {
          httpUrl,
          stdioPath,
          skillPath,
          skillContent,
          tools: MCP_TOOLS,
        });
      }

      // ── 自然语言用例一键编译/固化为确定性 .ad 脚本 ────────────────
      if (req.method === 'POST' && pathname === '/api/flows/compile-natural') {
        const body = await readBody(req, 2 * 1024 * 1024);
        const rel = String(body.flow || '').trim();
        const platform = String(body.platform || cfg.platform || 'ios');
        let content = typeof body.content === 'string' ? body.content : null;
        if (content === null && rel) {
          const srcAbs = safeJoin(cfg.flowsDir, rel);
          if (!srcAbs || !fs.existsSync(srcAbs)) {
            return sendJson(res, 404, { error: 'FLOW_NOT_FOUND', message: `找不到用例 ${rel}` });
          }
          content = fs.readFileSync(srcAbs, 'utf8');
        }
        if (content === null) {
          return sendJson(res, 400, { error: 'CONTENT_REQUIRED', message: '缺少自然语言用例内容或 flow 路径' });
        }
        const matchedProj = projects && rel ? projects.resolve({ flowPath: rel }) : null;
        const compiled = compileNaturalToAd(content, {
          defaultAppId: body.defaultAppId || matchedProj?.appIds?.[0] || null,
          aiCache,
          flow: rel || null,
          platform,
          formatActionLine,
        });
        let savedPath = null;
        if (body.save && (body.targetPath || rel)) {
          const outRel = String(body.targetPath || rel.replace(/\.(md|nl)$/i, '.ad')).trim();
          const finalRel = /\.ad$/i.test(outRel) ? outRel : `${outRel}.ad`;
          const dstAbs = safeJoin(cfg.flowsDir, finalRel);
          if (!dstAbs) return sendJson(res, 400, { error: 'BAD_PATH', message: '目标路径非法' });
          writeFileAtomic(dstAbs, compiled.script);
          savedPath = finalRel;
        }
        return sendJson(res, 200, {
          ok: true,
          ...compiled,
          savedPath,
          validation: validateScript(compiled.script, { filePath: savedPath || 'compiled.ad' }),
        });
      }

      // ── 用例编辑（页面直接写测试用例） ─────────────────────────
      if (req.method === 'POST' && pathname === '/api/flows/validate') {
        const body = await readBody(req);
        return sendJson(
          res,
          200,
          validateScript(String(body.content || ''), {
            filePath: body.path || body.filePath || null,
            defaultAppId: body.defaultAppId || null,
          }),
        );
      }

      if (req.method === 'POST' && pathname === '/api/flows/rename') {
        const body = await readBody(req);
        const fromRel = String(body.from || '').trim();
        const toRel = String(body.to || '').trim();
        const fromAbs = safeJoin(cfg.flowsDir, fromRel);
        const toAbs = safeJoin(cfg.flowsDir, toRel);
        if (!fromAbs || !toAbs) return sendJson(res, 400, { error: 'BAD_PATH', message: '非法用例路径' });
        if (!WRITABLE_EXT.has(path.extname(toAbs).toLowerCase())) {
          return sendJson(res, 400, { error: 'BAD_EXT', message: `只允许 ${[...WRITABLE_EXT].join(' / ')} 扩展名` });
        }
        if (!fs.existsSync(fromAbs)) return sendJson(res, 404, { error: 'FLOW_NOT_FOUND', message: `用例 ${fromRel} 不存在` });
        if (fs.existsSync(toAbs)) return sendJson(res, 409, { error: 'ALREADY_EXISTS', message: `目标用例 ${toRel} 已存在` });
        fs.mkdirSync(path.dirname(toAbs), { recursive: true });
        fs.renameSync(fromAbs, toAbs);
        return sendJson(res, 200, { renamed: true, from: fromRel, to: toRel });
      }

      if (req.method === 'POST' && pathname === '/api/flows/mkdir') {
        const body = await readBody(req);
        const rel = String(body.path || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (!rel || rel === 'root' || rel.includes('..')) {
          return sendJson(res, 400, { error: 'BAD_FOLDER', message: '文件夹名称不合法' });
        }
        const abs = safeJoin(cfg.flowsDir, rel);
        if (!abs || abs === cfg.flowsDir) {
          return sendJson(res, 400, { error: 'BAD_PATH', message: '非法文件夹路径' });
        }
        fs.mkdirSync(abs, { recursive: true });
        return sendJson(res, 201, { created: true, path: rel, folders: listFlowFolders(cfg) });
      }

      if (req.method === 'POST' && pathname === '/api/flows/rename-folder') {
        const body = await readBody(req);
        const fromRel = String(body.from || '').trim().replace(/^\/+|\/+$/g, '');
        const toRel = String(body.to || '').trim().replace(/^\/+|\/+$/g, '');
        if (!fromRel || !toRel || fromRel === 'root' || toRel === 'root') {
          return sendJson(res, 400, { error: 'BAD_FOLDER', message: '文件夹名称不能为空或为 root' });
        }
        const fromAbs = safeJoin(cfg.flowsDir, fromRel);
        const toAbs = safeJoin(cfg.flowsDir, toRel);
        if (!fromAbs || !toAbs || fromAbs === cfg.flowsDir || toAbs === cfg.flowsDir) {
          return sendJson(res, 400, { error: 'BAD_PATH', message: '非法文件夹路径' });
        }
        if (!fs.existsSync(fromAbs) || !fs.statSync(fromAbs).isDirectory()) {
          return sendJson(res, 404, { error: 'FOLDER_NOT_FOUND', message: `文件夹 ${fromRel} 不存在` });
        }
        if (toAbs.startsWith(fromAbs + path.sep)) {
          return sendJson(res, 400, { error: 'BAD_PATH', message: '不能把文件夹移动到自身内部' });
        }
        if (fs.existsSync(toAbs)) {
          return sendJson(res, 409, { error: 'ALREADY_EXISTS', message: `目标文件夹 ${toRel} 已存在` });
        }
        fs.mkdirSync(path.dirname(toAbs), { recursive: true });
        fs.renameSync(fromAbs, toAbs);
        return sendJson(res, 200, { renamed: true, from: fromRel, to: toRel });
      }

      if (req.method === 'POST' && pathname === '/api/flows/delete-folder') {
        const body = await readBody(req);
        const rel = String(body.path || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (!rel || rel === 'root' || rel.includes('..')) {
          return sendJson(res, 400, { error: 'BAD_FOLDER', message: '非法文件夹名称' });
        }
        const abs = safeJoin(cfg.flowsDir, rel);
        if (!abs || abs === cfg.flowsDir) {
          return sendJson(res, 400, { error: 'BAD_PATH', message: '非法文件夹路径' });
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
          return sendJson(res, 404, { error: 'FOLDER_NOT_FOUND', message: `文件夹 ${rel} 不存在` });
        }
        fs.rmSync(abs, { recursive: true, force: true });
        return sendJson(res, 200, { deleted: true, path: rel, folders: listFlowFolders(cfg) });
      }

      if (req.method === 'POST' && pathname === '/api/flows/open-external') {
        if (!isLoopbackRemote(req)) {
          return sendJson(res, 403, { error: 'LOOPBACK_ONLY', message: '外部编辑器打开仅允许本机访问' });
        }
        const body = await readBody(req);
        const rel = String(body.path || '').trim();
        const editor = String(body.editor || 'system').trim().toLowerCase();
        const appMap = {
          cursor: 'Cursor',
          vscode: 'Visual Studio Code',
          antigravity: 'Antigravity',
          zed: 'Zed',
          trae: 'Trae',
          sublime: 'Sublime Text',
        };
        if (editor !== 'system' && editor !== 'finder' && !(editor in appMap)) {
          return sendJson(res, 400, { error: 'BAD_EDITOR', message: `不支持的外部编辑器: ${editor}` });
        }
        const target = rel ? safeJoin(cfg.flowsDir, rel) : cfg.flowsDir;
        if (!target || !fs.existsSync(target)) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: `文件不存在: ${rel}` });
        }
        let cmd = 'open';
        let cmdArgs = [target];
        if (process.platform === 'darwin') {
          if (editor === 'finder') cmdArgs = ['-R', target];
          else if (editor === 'system') cmdArgs = [target];
          else cmdArgs = ['-a', appMap[editor], target];
        } else {
          cmd = editor === 'vscode' ? 'code' : editor === 'cursor' ? 'cursor' : 'xdg-open';
          cmdArgs = [target];
        }
        const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' });
        child.unref();
        return sendJson(res, 200, { ok: true, path: target, editor });
      }

      if (req.method === 'POST' && pathname === '/api/flows/duplicate') {
        const body = await readBody(req);
        const fromRel = String(body.from || '').trim();
        const toRel = String(body.to || '').trim();
        const fromAbs = safeJoin(cfg.flowsDir, fromRel);
        const toAbs = safeJoin(cfg.flowsDir, toRel);
        if (!fromAbs || !toAbs) return sendJson(res, 400, { error: 'BAD_PATH', message: '非法用例路径' });
        if (!WRITABLE_EXT.has(path.extname(toAbs).toLowerCase())) {
          return sendJson(res, 400, { error: 'BAD_EXT', message: `只允许 ${[...WRITABLE_EXT].join(' / ')} 扩展名` });
        }
        if (!fs.existsSync(fromAbs)) return sendJson(res, 404, { error: 'FLOW_NOT_FOUND', message: `用例 ${fromRel} 不存在` });
        if (fs.existsSync(toAbs)) return sendJson(res, 409, { error: 'ALREADY_EXISTS', message: `目标用例 ${toRel} 已存在` });
        fs.mkdirSync(path.dirname(toAbs), { recursive: true });
        fs.copyFileSync(fromAbs, toAbs);
        return sendJson(res, 200, { duplicated: true, from: fromRel, to: toRel });
      }

      // ── 实时画面 Inspector & 单步交互 ──────────────────────────
      if (req.method === 'POST' && pathname === '/api/inspector/capture') {
        const body = await readBody(req);
        const result = await captureInspector(cfg, body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/inspector/action') {
        const body = await readBody(req);
        const result = await runInspectorAction(cfg, body);
        return sendJson(res, 200, result);
      }

      // ── 自动运行：定时任务 & 监听模式 ───────────────────────────
      if (automation && pathname === '/api/schedules') {
        if (req.method === 'GET') {
          const projectId = url.searchParams.get('projectId') || null;
          return sendJson(res, 200, { schedules: automation.listSchedules({ projectId }) });
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 201, { schedule: automation.createSchedule(body) });
        }
      }
      const schedMatch = automation && pathname.match(/^\/api\/schedules\/([^/]+)(\/trigger)?$/);
      if (schedMatch) {
        const sid = decodeURIComponent(schedMatch[1]);
        const isTrigger = Boolean(schedMatch[2]);
        if (req.method === 'POST' && isTrigger) {
          const { schedule, run } = automation.triggerSchedule(sid);
          return sendJson(res, 202, { schedule, run: store.publicView(run) });
        }
        if (req.method === 'PUT' && !isTrigger) {
          const body = await readBody(req);
          return sendJson(res, 200, { schedule: automation.updateSchedule(sid, body) });
        }
        if (req.method === 'DELETE' && !isTrigger) {
          return sendJson(res, 200, automation.deleteSchedule(sid));
        }
      }

      if (automation && pathname === '/api/watches') {
        if (req.method === 'GET') {
          const projectId = url.searchParams.get('projectId') || null;
          return sendJson(res, 200, { watches: automation.listWatches({ projectId }) });
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 201, { watch: automation.createWatch(body) });
        }
      }
      const watchMatch = automation && pathname.match(/^\/api\/watches\/([^/]+)(\/toggle)?$/);
      if (watchMatch) {
        const wid = decodeURIComponent(watchMatch[1]);
        const isToggle = Boolean(watchMatch[2]);
        if (req.method === 'POST' && isToggle) {
          const body = await readBody(req);
          return sendJson(res, 200, { watch: automation.toggleWatch(wid, body.enabled) });
        }
        if (req.method === 'DELETE' && !isToggle) {
          return sendJson(res, 200, automation.deleteWatch(wid));
        }
      }

      const flowMatch = pathname.match(/^\/api\/flows\/(.+)$/);
      if (flowMatch) {
        const rel = decodeURIComponent(flowMatch[1]);
        const target = safeJoin(cfg.flowsDir, rel);
        if (!target) return sendJson(res, 400, { error: 'BAD_PATH', message: '非法用例路径' });
        const ext = path.extname(target).toLowerCase();

        if (req.method === 'GET') {
          if (!fs.existsSync(target)) return sendJson(res, 404, { error: 'FLOW_NOT_FOUND', message: `用例 ${rel} 不存在` });
          return sendJson(res, 200, { path: rel, content: fs.readFileSync(target, 'utf8') });
        }

        if (req.method === 'PUT') {
          if (!WRITABLE_EXT.has(ext)) {
            return sendJson(res, 400, { error: 'BAD_EXT', message: `只允许写 ${[...WRITABLE_EXT].join(' / ')} 文件` });
          }
          const body = await readBody(req, 2 * 1024 * 1024);
          if (typeof body.content !== 'string') {
            return sendJson(res, 400, { error: 'CONTENT_REQUIRED', message: '缺少 content' });
          }
          writeFileAtomic(target, body.content);
          return sendJson(res, 200, {
            path: rel,
            size: fs.statSync(target).size,
            validation: validateScript(body.content, { filePath: rel }),
          });
        }

        if (req.method === 'DELETE') {
          if (!fs.existsSync(target)) return sendJson(res, 404, { error: 'FLOW_NOT_FOUND', message: `用例 ${rel} 不存在` });
          if (!fs.statSync(target).isFile()) return sendJson(res, 400, { error: 'NOT_A_FILE', message: '不是文件' });
          fs.unlinkSync(target);
          return sendJson(res, 200, { deleted: true, path: rel });
        }
      }


      // ── 运行 ──────────────────────────────────────────────────
      if (req.method === 'POST' && pathname === '/api/runs') {
        const body = await readBody(req);
        const actor = pool.resolveActor(req, body);
        body.triggeredBy = actor.name;
        body._actor = actor;
        if (profiles && body.profileId) {
          const resolved = profiles.resolve(body.profileId);
          body.env = { ...resolved.env, ...(body.env || {}) };
          body.secretValues = [...(body.secretValues || []), ...resolved.secretValues];
        }
        const run = runner.submit(body);
        return sendJson(res, 202, { run: store.publicView(run) });
      }

      if (req.method === 'POST' && pathname === '/api/runs/matrix') {
        const body = await readBody(req);
        const actor = pool.resolveActor(req, body);
        body.triggeredBy = actor.name;
        body._actor = actor;
        if (profiles && body.profileId) {
          const resolved = profiles.resolve(body.profileId);
          body.env = { ...resolved.env, ...(body.env || {}) };
          body.secretValues = [...(body.secretValues || []), ...resolved.secretValues];
        }
        const runs = runner.submitMatrix(body);
        return sendJson(res, 202, { runs: runs.map((r) => store.publicView(r)) });
      }

      if (req.method === 'GET' && pathname === '/api/runs') {
        const limit = Math.min(Number(url.searchParams.get('limit')) || 40, 200);
        const status = url.searchParams.get('status');
        const projectId = url.searchParams.get('projectId') || null;
        let runs = store.list(limit * 2, { projectId, projects });
        if (status) runs = runs.filter((r) => r.status === status);
        return sendJson(res, 200, {
          runs: runs.slice(0, limit).map((r) => store.publicView(r)),
          runner: runner.snapshot(),
        });
      }

      if (req.method === 'DELETE' && pathname === '/api/runs') {
        const projectId = url.searchParams.get('projectId') || null;
        const result = store.clearAll({ projectId, projects });
        if (result.deleted.length) publish('run:deleted', { all: !projectId, projectId, ids: result.deleted });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/runs/batch-delete') {
        const body = await readBody(req);
        const ids = Array.isArray(body.ids) ? body.ids : [];
        if (!ids.length) return sendJson(res, 400, { error: 'IDS_REQUIRED', message: '请选择要删除的运行记录' });
        const result = store.deleteMany(ids);
        if (result.deleted.length) publish('run:deleted', { ids: result.deleted });
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write('retry: 3000\n\n');
        sseClients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        req.on('close', () => {
          clearInterval(ping);
          sseClients.delete(res);
        });
        return;
      }

      const runMatch = pathname.match(/^\/api\/runs\/([^/]+)(\/.*)?$/);
      if (runMatch) {
        const id = decodeURIComponent(runMatch[1]);
        const rest = runMatch[2] || '';
        const run = store.get(id);
        if (!run) return sendJson(res, 404, { error: 'RUN_NOT_FOUND', message: `运行 ${id} 不存在` });

        if (req.method === 'GET' && rest === '') {
          return sendJson(res, 200, { run: store.publicView(run) });
        }

        if (req.method === 'DELETE' && rest === '') {
          const result = store.delete(id);
          if (result.active) return sendJson(res, 409, { error: 'RUN_ACTIVE', message: '运行中或排队中的记录不能删除，请先取消' });
          publish('run:deleted', { ids: [id] });
          return sendJson(res, 200, { deleted: true, id });
        }

        if (req.method === 'POST' && rest === '/cancel') {
          const result = runner.cancel(id);
          if (!result) return sendJson(res, 409, { error: 'NOT_CANCELABLE', message: '该运行已结束' });
          return sendJson(res, 200, { run: store.publicView(store.get(id)) });
        }

        if (req.method === 'POST' && rest === '/rerun') {
          const body = await readBody(req);
          const nextRun = runner.rerun(id, { onlyFailed: Boolean(body.onlyFailed) });
          return sendJson(res, 202, { run: store.publicView(nextRun) });
        }

        if (req.method === 'POST' && rest === '/ai-repair') {
          if (!isAiConfigured(cfg)) {
            return sendJson(res, 400, { error: 'AI_NOT_CONFIGURED', message: '请先在「自动运行 → AI 自愈配置」填写 API Key' });
          }
          const body = await readBody(req);
          const flowPath = String(body.flow || run.request?.flows?.[0] || '').trim();
          const target = safeJoin(cfg.flowsDir, flowPath);
          if (!target || !fs.existsSync(target)) {
            return sendJson(res, 404, { error: 'FLOW_NOT_FOUND', message: `用例 ${flowPath} 不存在` });
          }
          const scriptContent = fs.readFileSync(target, 'utf8');
          const matchedCase = (run.cases || []).find((c) => c.name === flowPath || flowPath.endsWith(c.name)) || run.cases?.[0];
          const logTail = fs.existsSync(run.stdoutPath) ? fs.readFileSync(run.stdoutPath, 'utf8').slice(-4000) : '';
          const result = await repairFlowFromRun(cfg, {
            flowPath,
            scriptContent,
            steps: matchedCase?.steps || [],
            logTail,
          });
          const fixedScript = String(result.fixedScript || '');
          return sendJson(res, 200, {
            flow: flowPath,
            summary: result.summary || 'AI 已生成修复方案',
            changes: Array.isArray(result.changes) ? result.changes : [],
            originalScript: scriptContent,
            fixedScript,
            validation: validateScript(fixedScript),
          });
        }

        if (req.method === 'GET' && rest === '/debug-bundle') {
          const pub = store.publicView(run);
          const logText = fs.existsSync(run.stdoutPath) ? fs.readFileSync(run.stdoutPath, 'utf8').slice(-8000) : '';
          const lines = [
            `# device-qa 排障上下文 · ${pub.id}`,
            `- 状态：${pub.status} | 引擎：${pub.engine} | 平台：${pub.platform} | 设备：${pub.device || 'auto'} | 耗时：${pub.durationMs ?? 0}ms`,
            `- 用例：${(pub.request?.flows || []).join(', ')}`,
          ];
          if (pub.error) lines.push(`- 错误：${pub.error.code || ''} ${pub.error.message || ''}`);
          for (const c of pub.cases || []) {
            lines.push(`\n## 用例 ${c.name} (${c.status})`);
            if (c.message) lines.push(`失败原因：${c.message}`);
            if (Array.isArray(c.steps) && c.steps.length) {
              for (const s of c.steps) {
                lines.push(`- [${s.status === 'passed' ? '✓' : '✗'}] L${s.line || s.index} \`${s.label}\` (${s.durationMs}ms)${s.error ? ` — ${s.error}` : ''}`);
              }
            }
          }
          if (pub.urls?.artifacts?.length) {
            lines.push('\n## 产物路径');
            for (const a of pub.urls.artifacts) lines.push(`- ${path.join(run.artifactsDir, a.path)}`);
          }
          if (logText) {
            lines.push('\n## 最近日志\n```\n' + logText.trim() + '\n```');
          }
          return sendJson(res, 200, { runId: pub.id, markdown: lines.join('\n') });
        }

        if (req.method === 'GET' && rest === '/log') {
          const stream = url.searchParams.get('stream') === 'stderr' ? run.stderrPath : run.stdoutPath;
          const maxBytes = Math.min(Number(url.searchParams.get('tail')) || 64 * 1024, 4 * 1024 * 1024);
          return tailFile(res, stream, maxBytes);
        }

        if (req.method === 'GET' && rest === '/junit') {
          if (!fs.existsSync(run.junitPath)) {
            return sendJson(res, 404, { error: 'NOT_FOUND', message: 'JUnit 报告尚未生成' });
          }
          return serveFile(res, run.junitPath, { req });
        }

        if (req.method === 'GET' && rest === '/report.html') {
          const reqHost = req.headers.host || '';
          const isLoopback = /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(reqHost);
          const baseUrl = isLoopback && cfg.host === '0.0.0.0' && cfg.lanIp
            ? `http://${cfg.lanIp}:${cfg.port}`
            : `http://${reqHost || `127.0.0.1:${cfg.port}`}`;
          const html = renderOfflineHtmlReport(run, store.publicView(run), { baseUrl });
          const dl = url.searchParams.get('download') === '1';
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-disposition': dl ? `attachment; filename="device-qa-report-${run.id}.html"` : 'inline',
          });
          return res.end(html);
        }

        const artifactMatch = rest.match(/^\/artifacts\/(.+)$/);
        if (req.method === 'GET' && artifactMatch) {
          const rel = decodeURIComponent(artifactMatch[1]);
          const target = safeJoin(run.artifactsDir, rel);
          if (!target) return sendJson(res, 400, { error: 'BAD_PATH', message: '非法产物路径' });
          return serveFile(res, target, { download: url.searchParams.get('download') === '1', req });
        }

        return sendJson(res, 404, { error: 'NOT_FOUND', message: `未知子路径 ${rest}` });
      }

      return sendJson(res, 404, { error: 'NOT_FOUND', message: `未知路由 ${req.method} ${pathname}` });
    } catch (err) {
      const status = err.status || 500;
      const elapsedMs = Date.now() - reqStart;
      if (status >= 500) {
        console.error(`[device-qa] req=${reqId} ${req.method} ${pathname} ${status} (${elapsedMs}ms)`, err);
      }
      return sendJson(res, status, {
        error: err.code || 'INTERNAL_ERROR',
        message: err.message || '服务内部错误',
        requestId: reqId,
      });
    }
  });

  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.requestTimeout = 300_000;

  server.on('close', () => {
    bus.off('event', onBusEvent);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    sseClients.clear();
  });

  return server;
}
