import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function getLanIp() {
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        return info.address;
      }
    }
  }
  return null;
}

export const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const DEFAULTS = {
  port: 4599,
  host: '127.0.0.1',
  token: null,
  agentDeviceBin: 'agent-device',
  flowsDir: 'flows',
  runsDir: 'runs',
  engine: 'auto',
  maxRuns: 100,
  maxRunsDiskMB: 2048,
  defaultTimeoutMs: 900000,
  flowTimeoutMs: 120000,
  retries: 0,
  platform: 'ios',
  device: null,
  callbackTimeoutMs: 5000,
  ai: {
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    apiKey: null,
    model: 'gpt-4o-mini',
    maxHealsPerFlow: 5,
    timeoutMs: 30000,
  },
};

function readJsonFile(file) {
  if (!file || !fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`配置文件解析失败 (${file}): ${err.message}`);
  }
}

export function loadConfig() {
  const mainFile = process.env.DEVICE_QA_CONFIG || path.join(rootDir, 'config.json');
  const localFile = path.join(path.dirname(mainFile), 'config.local.json');
  const fromFile = readJsonFile(mainFile);
  const fromLocal = readJsonFile(localFile);
  const merged = {
    ...DEFAULTS,
    ...fromFile,
    ...fromLocal,
    ai: { ...DEFAULTS.ai, ...(fromFile.ai || {}), ...(fromLocal.ai || {}) },
  };
  const cfg = merged;

  if (process.env.DEVICE_QA_PORT) cfg.port = Number(process.env.DEVICE_QA_PORT);
  if (process.env.DEVICE_QA_HOST) cfg.host = process.env.DEVICE_QA_HOST;
  if (process.env.DEVICE_QA_TOKEN) cfg.token = process.env.DEVICE_QA_TOKEN;
  if (process.env.DEVICE_QA_MAX_RUNS) cfg.maxRuns = Number(process.env.DEVICE_QA_MAX_RUNS);
  if (process.env.DEVICE_QA_MAX_RUNS_DISK_MB) cfg.maxRunsDiskMB = Number(process.env.DEVICE_QA_MAX_RUNS_DISK_MB);
  if (process.env.AGENT_DEVICE_BIN) cfg.agentDeviceBin = process.env.AGENT_DEVICE_BIN;
  if (process.env.DEVICE_QA_AI_BASE_URL) cfg.ai.baseUrl = process.env.DEVICE_QA_AI_BASE_URL;
  if (process.env.DEVICE_QA_AI_MODEL) cfg.ai.model = process.env.DEVICE_QA_AI_MODEL;
  if (process.env.DEVICE_QA_AI_API_KEY || process.env.OPENAI_API_KEY) {
    cfg.ai.apiKey = process.env.DEVICE_QA_AI_API_KEY || process.env.OPENAI_API_KEY;
    cfg.ai.enabled = true;
  }
  const explicitDisable = fromLocal.ai?.enabled === false || (fromLocal.ai?.enabled === undefined && fromFile.ai?.enabled === false);
  if (cfg.ai.apiKey && !explicitDisable) {
    cfg.ai.enabled = true;
  }
  cfg.configFile = mainFile;
  cfg.localConfigFile = localFile;

  cfg.rootDir = rootDir;
  cfg.flowsDir = path.resolve(rootDir, cfg.flowsDir);
  cfg.runsDir = path.resolve(rootDir, cfg.runsDir);
  cfg.publicDir = path.resolve(rootDir, 'public');
  cfg.lanIp = getLanIp();
  cfg.lanBaseUrl = cfg.lanIp ? `http://${cfg.lanIp}:${cfg.port}` : `http://127.0.0.1:${cfg.port}`;

  if (!Number.isFinite(cfg.port) || cfg.port <= 0) {
    throw new Error(`端口配置无效: ${cfg.port}`);
  }
  return cfg;
}
