import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * 零成本诊断工具集（0 token）：
 * 1. auditAccessibility：基于控件树静态审计无障碍无名控件 & 过小触控热区（iOS < 44pt / Android < 48dp）
 * 2. checkRecentCrash：扫描 macOS DiagnosticReports 最新 .ips 崩溃报告 + 模拟器进程存活检查
 */

const INTERACTIVE_TYPE_RE = /button|link|switch|cell|tab|field|textinput|checkbox|radio|slider|toggle|clickable/i;
const IGNORE_TYPE_RE = /application|window|scrollbar|keyboard|statusbar|navigationbar|tabbar/i;

export function auditAccessibility(elements = [], { platform = 'ios', viewport = null } = {}) {
  if (!Array.isArray(elements) || !elements.length) {
    return { ok: true, unnamed: [], smallTargets: [], summary: null };
  }

  const minTarget = platform === 'android' ? 48 : 44;
  const unit = platform === 'android' ? 'dp' : 'pt';
  const vpW = viewport?.width || 0;
  const vpH = viewport?.height || 0;
  const unnamed = [];
  const smallTargets = [];
  const seen = new Set();

  for (const el of elements) {
    if (!el || !el.rect) continue;
    const type = String(el.type || '');
    if (IGNORE_TYPE_RE.test(type)) continue;
    const isInteractive = el.hittable === true || INTERACTIVE_TYPE_RE.test(type);
    if (!isInteractive) continue;

    const { x, y, width, height } = el.rect;
    if (width <= 0 || height <= 0) continue;
    // 跳过覆盖超过 40% 屏幕的整页大容器
    if (vpW > 0 && vpH > 0 && width * height > vpW * vpH * 0.4) continue;

    const cx = Math.round(x + width / 2);
    const cy = Math.round(y + height / 2);
    const dedupeKey = `${cx},${cy},${Math.round(width)}x${Math.round(height)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const name = String(el.label || el.placeholder || el.value || '').trim();
    if (!name && INTERACTIVE_TYPE_RE.test(type)) {
      unnamed.push({ type, x: cx, y: cy, width: Math.round(width), height: Math.round(height) });
    }

    // 跳过贴着屏幕边缘可能被滚动列表裁切的控件
    const clippedAtEdge =
      (vpW > 0 && (x <= 1 || x + width >= vpW - 1)) ||
      (vpH > 0 && (y <= 1 || y + height >= vpH - 1));
    if (!clippedAtEdge && Math.min(width, height) < minTarget && Math.min(width, height) >= 4) {
      smallTargets.push({
        name: name.slice(0, 28),
        type,
        width: Math.round(width),
        height: Math.round(height),
        x: cx,
        y: cy,
      });
    }
  }

  const parts = [];
  if (unnamed.length) {
    const sample = unnamed
      .slice(0, 3)
      .map((u) => `(${u.x},${u.y})`)
      .join(' ');
    parts.push(`${unnamed.length} 个可点击控件缺少无障碍名称 ${sample}${unnamed.length > 3 ? ` 等` : ''}`);
  }
  if (smallTargets.length) {
    const sample = smallTargets
      .slice(0, 3)
      .map((s) => `${s.name ? `"${s.name}" ` : ''}${s.width}x${s.height}${unit}@(${s.x},${s.y})`)
      .join('、');
    parts.push(`${smallTargets.length} 个触控热区小于 ${minTarget}${unit}：${sample}${smallTargets.length > 3 ? ' 等' : ''}`);
  }

  return {
    ok: parts.length === 0,
    unnamed: unnamed.slice(0, 12),
    smallTargets: smallTargets.slice(0, 12),
    summary: parts.length ? `无障碍/触控审计：${parts.join('；')}` : null,
  };
}

function execQuick(bin, args, timeoutMs = 2500) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout = '') => {
      resolve({ ok: !err, stdout: String(stdout || '') });
    });
  });
}

/**
 * 闪退哨兵（Crash Sentinel）：
 * 1. 扫描 macOS ~/Library/Logs/DiagnosticReports/*.ips 在 sinceMs 之后新生成的崩溃报告；
 * 2. 若在 iOS 模拟器且指定了 appId，可选检查进程是否已异常退出。
 */
export async function checkRecentCrash({ platform = 'ios', appId = '', udid = '', sinceMs = Date.now() - 60000, crashDir = null, skipProcessProbe = false } = {}) {
  const result = { crashed: false, reason: null, crashFile: null, excerpt: null };
  const appToken = String(appId || '')
    .split('.')
    .pop()
    ?.toLowerCase();

  // 1) 扫描 .ips 崩溃报告（仅限 macOS 或显式传入测试目录）
  const reportDir = crashDir || (process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Logs/DiagnosticReports') : null);
  if (reportDir && fs.existsSync(reportDir)) {
    try {
      const files = fs
        .readdirSync(reportDir)
        .filter((f) => /\.(ips|crash)$/i.test(f))
        .map((f) => {
          const full = path.join(reportDir, f);
          const stat = fs.statSync(full);
          return { name: f, full, mtimeMs: stat.mtimeMs };
        })
        .filter((f) => f.mtimeMs >= sinceMs)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      // 安全防误杀：真实系统目录下必须提供 appToken 精确匹配，绝不拿无关系统进程（Spotlight/Siri 等）的 .ips 误判 App 闪退
      const matched = appToken
        ? files.find((f) => f.name.toLowerCase().includes(appToken))
        : crashDir
          ? files[0]
          : null;

      if (matched) {
        let excerpt = '';
        let bundleMatches = !appId || !appToken;
        try {
          const raw = fs.readFileSync(matched.full, 'utf8').slice(0, 2000);
          const firstLine = raw.split('\n')[0] || '';
          try {
            const hdr = JSON.parse(firstLine);
            excerpt = [hdr.app_name, hdr.bundleID, hdr.bug_type ? `bug_type=${hdr.bug_type}` : ''].filter(Boolean).join(' · ');
            if (appId && hdr.bundleID) {
              bundleMatches = hdr.bundleID.toLowerCase() === appId.toLowerCase();
            } else {
              bundleMatches = true;
            }
          } catch {
            excerpt = raw.split('\n').slice(0, 4).join(' ').slice(0, 180);
            bundleMatches = true;
          }
        } catch {
          bundleMatches = true;
        }
        if (bundleMatches) {
          result.crashed = true;
          result.crashFile = matched.name;
          result.excerpt = excerpt || matched.name;
          result.reason = `检测到系统新生成崩溃日志 ${matched.name}${excerpt ? `（${excerpt}）` : ''}`;
          return result;
        }
      }
    } catch {
      /* 权限不足或目录不可读时静默跳过 */
    }
  }

  // 2) 若在 iOS 模拟器且未禁用检查，仅针对精确的目标模拟器 UDID 验证进程存活
  //    绝不对多台同时开机的模拟器盲查 `booted`（否则跑 iPad 时会查到 iPhone 进程列表导致 100% 误杀！）
  if (!skipProcessProbe && platform === 'ios' && appId && process.platform === 'darwin' && !crashDir && process.env.DEVICE_QA_DISABLE_CRASH_PROBE !== '1') {
    const targetSim = String(udid || '').trim();
    if (targetSim) {
      const res = await execQuick('xcrun', ['simctl', 'spawn', targetSim, 'launchctl', 'list'], 2000);
      if (res.ok && res.stdout && !res.stdout.includes(appId)) {
        result.crashed = true;
        result.reason = `目标应用 ${appId} 进程已不在模拟器 (${targetSim.slice(0, 8)}) 中运行（疑似闪退或被关闭）`;
      }
    }
  }

  return result;
}
