import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 为指定平台+设备生成独立的 agent-device --session 名称，避免多设备矩阵并行或切设备时会话冲突 */
export function sessionNameForDevice(platform, device) {
  if (!device) return null;
  const slug = String(device)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return slug ? `qa-${String(platform || 'ios').toLowerCase()}-${slug}` : null;
}

function cleanChildEnv(extra) {
  const env = { ...process.env, ...(extra || {}) };
  // 从 IDE 调试终端启动服务时，避免把 --inspect / NODE_OPTIONS 传给 agent-device 子进程导致卡顿和刷屏 "Debugger attached."
  delete env.NODE_OPTIONS;
  delete env.VSCODE_INSPECTOR_OPTIONS;
  return env;
}

/** 跑一次 agent-device CLI，收集完整输出 */
export function runCli(bin, args, { cwd, timeoutMs = 60000, env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawn(bin, args, {
      cwd,
      env: cleanChildEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(err.message), timedOut, spawnError: err });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

/** 从混有日志的 stdout 里抠出最后一个 JSON 对象 */
export function extractJson(text) {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* 继续尝试 */
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
}

const deviceCache = { at: 0, value: null };

export async function listDevices(cfg, { maxAgeMs = 15000 } = {}) {
  if (deviceCache.value && Date.now() - deviceCache.at < maxAgeMs) return deviceCache.value;

  const bin = cfg.agentDeviceBin;
  const res = await runCli(bin, ['devices', '--json'], { cwd: cfg.rootDir, timeoutMs: 45000 });
  const json = extractJson(res.stdout);
  const devices = json?.data?.devices || json?.devices || [];
  const value = {
    ok: Boolean(devices.length),
    devices,
    checkedAt: new Date().toISOString(),
    error: json?.error || (res.code ? { message: res.stderr.trim() || `退出码 ${res.code}` } : null),
  };
  deviceCache.value = value;
  deviceCache.at = Date.now();
  return value;
}

export function invalidateDeviceCache() {
  deviceCache.at = 0;
  deviceCache.value = null;
}

/** 当未显式指定设备且本机同时启动了多台模拟器时，自动挑第一台匹配平台的已启动设备，避免 AMBIGUOUS_MATCH */
export async function resolveAutoDevice(cfg, platform) {
  try {
    const res = await listDevices(cfg, { maxAgeMs: 15000 });
    const list = res.devices || [];
    const plat = platform ? String(platform).toLowerCase() : null;
    const booted = list.filter((d) => d.booted && (!plat || String(d.platform || '').toLowerCase() === plat));
    if (booted.length >= 1) return booted[0].name;
  } catch {
    /* 探测失败则交由 CLI 自行处理 */
  }
  return null;
}

/** 根据设备名反查其真实平台（避免选了 Android 真机却仍传 --platform ios 导致 DEVICE_NOT_FOUND） */
export async function resolveDevicePlatform(cfg, deviceName, fallbackPlatform) {
  if (!deviceName) return fallbackPlatform;
  try {
    const res = await listDevices(cfg, { maxAgeMs: 15000 });
    const match = (res.devices || []).find((d) => d.name === deviceName || d.id === deviceName);
    if (match?.platform) return String(match.platform).toLowerCase();
  } catch {
    /* ignore */
  }
  return fallbackPlatform;
}

const FLOW_EXTS = new Set(['.ad', '.yaml', '.yml', '.md', '.nl']);

/** 递归收集流程文件 */
export function collectFlows(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFlows(full));
    } else if (FLOW_EXTS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

export function listFlowFolders(cfg) {
  const root = cfg.flowsDir;
  if (!fs.existsSync(root)) return [];
  const out = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      out.push(rel);
      walk(full);
    }
  }
  walk(root);
  return out.sort((a, b) => a.localeCompare(b));
}

export function listFlows(cfg) {
  const root = cfg.flowsDir;
  return collectFlows(root)
    .map((full) => {
      const rel = path.relative(root, full);
      const parts = rel.split(path.sep);
      return {
        path: rel.split(path.sep).join('/'),
        absolutePath: full,
        name: path.basename(rel, path.extname(rel)),
        ext: path.extname(rel).toLowerCase(),
        mode: ['.md', '.nl'].includes(path.extname(rel).toLowerCase()) ? 'natural' : 'script',
        group: parts.length > 1 ? parts[0] : 'root',
        size: fs.statSync(full).size,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 把请求里的 flows 展开成绝对路径列表。
 * 支持：单个文件、目录（递归收集）、目录内通配（如 `smoke/*`）。
 */
export function resolveFlows(cfg, items) {
  const root = cfg.flowsDir;
  const resolved = [];

  for (const item of items) {
    const clean = String(item).trim();
    if (!clean) continue;

    const absolute = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(root, clean);
    if (!absolute.startsWith(root)) {
      const err = new Error(`流程路径越界: ${clean}`);
      err.code = 'FLOW_OUT_OF_SCOPE';
      throw err;
    }

    if (clean.includes('*')) {
      const dir = path.dirname(absolute);
      const pattern = path.basename(absolute);
      const re = new RegExp(`^${pattern.split('*').map(escapeRe).join('.*')}$`);
      const matched = collectFlows(dir)
        .filter((f) => re.test(path.basename(f)))
        .sort();
      resolved.push(...matched);
      continue;
    }

    if (!fs.existsSync(absolute)) {
      const err = new Error(`流程不存在: ${clean}`);
      err.code = 'FLOW_NOT_FOUND';
      throw err;
    }

    const stat = fs.statSync(absolute);
    if (stat.isDirectory()) {
      const found = collectFlows(absolute).sort();
      if (!found.length) {
        const err = new Error(`目录下没有流程脚本: ${clean}`);
        err.code = 'FLOW_NOT_FOUND';
        throw err;
      }
      resolved.push(...found);
    } else {
      resolved.push(absolute);
    }
  }

  return [...new Set(resolved)];
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 递归列出目录下所有文件（相对路径 + 大小） */
export function walkFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else if (entry.isFile()) {
      out.push({
        path: path.relative(base, full).split(path.sep).join('/'),
        size: fs.statSync(full).size,
      });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
