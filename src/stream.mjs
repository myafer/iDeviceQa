import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { listDevices, resolveDevicePlatform } from './agentdev.mjs';

/**
 * 极速设备实时投屏流（MJPEG multipart/x-mixed-replace）：
 * - iOS 模拟器直走 `xcrun simctl io <udid|booted> screenshot --type=jpeg -`（纯内存管道，零磁盘 I/O，可达 5~10 FPS）
 * - Android 真机/模拟器直走 `adb [-s serial] exec-out screencap -p`（纯内存管道，4~6 FPS）
 * - 以上通路不可用时自动降级到 `agent-device screenshot`
 */

function spawnBuffer(bin, args, { timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });

    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok && total > 64 ? Buffer.concat(chunks, total) : null);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      done(false);
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      chunks.push(d);
      total += d.length;
    });
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
}

export async function resolveDeviceTarget(cfg, platform, device) {
  const plat = device
    ? await resolveDevicePlatform(cfg, device, String(platform || cfg.platform || 'ios'))
    : String(platform || cfg.platform || 'ios');

  let udidOrSerial = null;
  let isSimulator = true;
  try {
    const res = await listDevices(cfg, plat);
    const devices = Array.isArray(res) ? res : Array.isArray(res?.devices) ? res.devices : [];
    const matched = device
      ? devices.find((d) => d.name === device || d.id === device)
      : devices.find((d) => d.booted && d.platform === plat) || devices.find((d) => d.booted) || devices[0];
    if (matched) {
      udidOrSerial = matched.id || null;
      isSimulator = matched.kind !== 'device';
    }
  } catch {
    /* ignore */
  }
  return { platform: plat, device: device || null, udidOrSerial, isSimulator };
}

/** 抓取单帧画面（优先原生零磁盘管道，失败则降级 agent-device） */
export async function captureFastFrame(cfg, { platform, device, targetCache = null } = {}) {
  const target = targetCache || (await resolveDeviceTarget(cfg, platform, device));

  // 1) iOS 模拟器极速原生 JPEG 管道（~80-150ms/帧）
  if (target.platform === 'ios' && target.isSimulator && process.platform === 'darwin' && process.env.DEVICE_QA_DISABLE_NATIVE_STREAM !== '1') {
    const simTarget = target.udidOrSerial || 'booted';
    const buf = await spawnBuffer('xcrun', ['simctl', 'io', simTarget, 'screenshot', '--type=jpeg', '-'], { timeoutMs: 3500 });
    if (buf && buf[0] === 0xff && buf[1] === 0xd8) {
      return { buffer: buf, mime: 'image/jpeg', source: 'simctl' };
    }
  }

  // 2) Android 极速原生 PNG 管道（~180ms/帧）
  if (target.platform === 'android' && process.env.DEVICE_QA_DISABLE_NATIVE_STREAM !== '1') {
    const adbArgs = target.udidOrSerial ? ['-s', target.udidOrSerial, 'exec-out', 'screencap', '-p'] : ['exec-out', 'screencap', '-p'];
    const buf = await spawnBuffer('adb', adbArgs, { timeoutMs: 3500 });
    if (buf && buf[0] === 0x89 && buf[1] === 0x50) {
      return { buffer: buf, mime: 'image/png', source: 'adb' };
    }
  }

  // 3) 通用降级：agent-device screenshot
  const tmpFile = path.join(os.tmpdir(), `device-qa-stream-${Date.now()}-${Math.random().toString(16).slice(2, 7)}.png`);
  const cliArgs = ['screenshot', '--out', tmpFile, '--platform', target.platform];
  if (target.device) cliArgs.push('--device', target.device);
  try {
    await new Promise((resolve) => {
      const child = spawn(cfg.agentDeviceBin, cliArgs, { cwd: cfg.rootDir, stdio: 'ignore' });
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        resolve();
      }, 6000);
      child.on('error', () => { clearTimeout(timer); resolve(); });
      child.on('close', () => { clearTimeout(timer); resolve(); });
    });
    if (fs.existsSync(tmpFile)) {
      const buf = fs.readFileSync(tmpFile);
      if (buf.length > 64) return { buffer: buf, mime: 'image/png', source: 'agent-device' };
    }
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** 处理 HTTP MJPEG 实时流（GET /api/device/stream?platform=ios&device=...&fps=6） */
export async function handleDeviceMjpegStream(req, res, { cfg, platform, device, fps = 5, isRunActive = null }) {
  const targetFps = Math.min(Math.max(Number(fps) || 5, 1), 8);
  const idleIntervalMs = Math.round(1000 / targetFps);
  const boundary = 'deviceqaframe';

  res.writeHead(200, {
    'content-type': `multipart/x-mixed-replace; boundary=${boundary}`,
    'cache-control': 'no-store, no-cache, must-revalidate',
    connection: 'keep-alive',
    pragma: 'no-cache',
  });

  let closed = false;
  req.on('close', () => {
    closed = true;
  });
  res.on('error', () => {
    closed = true;
  });

  const targetCache = await resolveDeviceTarget(cfg, platform, device);
  let consecutiveMiss = 0;

  while (!closed) {
    const t0 = Date.now();
    const frame = await captureFastFrame(cfg, { platform, device, targetCache });
    if (closed) break;

    if (frame?.buffer) {
      consecutiveMiss = 0;
      try {
        res.write(
          `--${boundary}\r\n` +
            `Content-Type: ${frame.mime}\r\n` +
            `Content-Length: ${frame.buffer.length}\r\n` +
            `X-Frame-Source: ${frame.source}\r\n\r\n`,
        );
        res.write(frame.buffer);
        res.write('\r\n');
      } catch {
        closed = true;
        break;
      }
    } else {
      consecutiveMiss += 1;
      if (consecutiveMiss >= 12) break;
    }

    const elapsed = Date.now() - t0;
    // 用例执行期间自动降频到 ~1.4 FPS，避免高频 simctl 截屏与 XCUITest/录屏争抢 CoreSimulator 拖慢用例
    const effectiveInterval = isRunActive && isRunActive() ? Math.max(idleIntervalMs, 700) : idleIntervalMs;
    const waitMs = Math.max(frame ? effectiveInterval - elapsed : 600, 40);
    await new Promise((r) => setTimeout(r, waitMs));
  }

  try {
    if (!res.writableEnded) res.end();
  } catch {
    /* ignore */
  }
}
