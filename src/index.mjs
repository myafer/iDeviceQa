import fs from 'node:fs';
import { loadConfig } from './config.mjs';
import { resolveEngine } from './environment.mjs';
import { RunStore } from './store.mjs';
import { createRunner } from './runner.mjs';
import { createAutomation } from './automation.mjs';
import { createProfileStore } from './profiles.mjs';
import { createNotifier } from './notify.mjs';
import { createAiStepCache } from './ai-cache.mjs';
import { createKnowledgeStore } from './knowledge.mjs';
import { createProjectStore } from './projects.mjs';
import { createDevicePool } from './devices-pool.mjs';
import { createServer } from './server.mjs';

const cfg = loadConfig();

// engine = auto 时按环境选：ps 可用走官方 test 引擎，否则降级到 steps
const configuredEngine = cfg.engine;
const resolved = resolveEngine(configuredEngine);
cfg.engine = resolved.engine;
cfg.engineNote = resolved.note;

fs.mkdirSync(cfg.runsDir, { recursive: true });

const store = new RunStore(cfg);
const profiles = createProfileStore(cfg);
const notifier = createNotifier(cfg);
const aiCache = createAiStepCache(cfg.runsDir);
const knowledge = createKnowledgeStore(cfg.runsDir);
const projects = createProjectStore(cfg.runsDir, cfg.flowsDir);
const devicePool = createDevicePool({ dataDir: cfg.runsDir });
const runner = createRunner({
  cfg,
  store,
  aiCache,
  knowledge,
  projects,
  devicePool,
  onFinished: (run) => notifier.onRunFinished(store.publicView(run)),
});
const automation = createAutomation({ cfg, runner });
const server = createServer({ cfg, store, runner, automation, profiles, notifier, aiCache, knowledge, projects, devicePool });

server.listen(cfg.port, cfg.host, () => {
  const localHost = cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host;
  const base = `http://${localHost}:${cfg.port}`;
  console.log('');
  console.log('  iDeviceQa · 基于 agent-device 的自动化测试服务');
  console.log(`  本机看板  ${base}`);
  if (cfg.host === '0.0.0.0' && cfg.lanIp) {
    console.log(`  局域网    http://${cfg.lanIp}:${cfg.port}`);
    console.log(`  MCP(LAN)  http://${cfg.lanIp}:${cfg.port}/mcp`);
  }
  console.log(`  MCP(HTTP) ${base}/mcp`);
  console.log(`  健康检查  ${base}/healthz · ${base}/readyz`);
  console.log(`  流程目录  ${cfg.flowsDir}`);
  console.log(`  运行记录  ${cfg.runsDir}（最多 ${cfg.maxRuns} 条 / ${cfg.maxRunsDiskMB || '不限'}MB）`);
  console.log(`  CLI       ${cfg.agentDeviceBin}`);
  console.log(`  引擎      ${cfg.engine}${configuredEngine === 'auto' ? '（自动选择）' : '（配置固定）'}`);
  if (cfg.engineNote) console.log(`  ⚠ ${cfg.engineNote}`);
  if (cfg.token) console.log('  鉴权      已开启（Authorization: Bearer ***）');
  console.log('');
});

process.on('unhandledRejection', (reason) => {
  console.error('[device-qa] 未捕获 Promise 拒绝:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[device-qa] 未捕获异常:', err);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[device-qa] 收到 ${signal}，开始优雅停机…`);
  automation.stopAll();
  const canceledIds = runner.cancelAll();
  if (canceledIds.length) {
    console.log(`[device-qa] 已终止 ${canceledIds.length} 个活动/排队运行: ${canceledIds.join(', ')}`);
  }
  const forceTimer = setTimeout(() => {
    console.warn('[device-qa] 优雅停机超时，强制退出');
    process.exit(0);
  }, 4000);
  forceTimer.unref();
  server.closeAllConnections?.();
  server.close(() => {
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown(signal));
}
