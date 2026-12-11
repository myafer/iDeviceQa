import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli, extractJson, resolveAutoDevice, resolveDevicePlatform, sessionNameForDevice } from './agentdev.mjs';
import { tokenize, parseNaturalLine, isNaturalFlowPath } from './steps.mjs';
import { isAiConfigured, planIntentStep, verifyAssertionStep } from './ai.mjs';
import { captureFastFrame } from './stream.mjs';

function cleanStderr(text) {
  return String(text || '')
    .split('\n')
    .filter((l) => !/^(Debugger attached\.|Waiting for the debugger to disconnect\.|For help, see:)/i.test(l.trim()))
    .join('\n')
    .trim();
}

/**
 * 解析 agent-device snapshot -i --json 里的可交互元素，归一化成前端叠加框需要的格式。
 * 同时从 Application/Window 根节点推断逻辑像素 viewport（避免 Retina 3x 截屏坐标缩放错位）。
 */
function normalizeSnapshot(snapJson) {
  const data = snapJson?.data ?? snapJson ?? {};
  const rawNodes = data.nodes || data.elements || data.tree || [];
  const list = Array.isArray(rawNodes) ? rawNodes : [];
  const out = [];
  let inferredViewport = null;

  const explicitVp = data.viewport || snapJson?.viewport || null;
  if (explicitVp && typeof explicitVp.width === 'number' && typeof explicitVp.height === 'number') {
    inferredViewport = { width: explicitVp.width, height: explicitVp.height };
  }

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const rect = node.rect || node.frame || node.bounds || null;
    const label = node.label ?? node.text ?? node.name ?? node.title ?? '';
    const identifier = node.identifier ?? node.id ?? node.resourceId ?? '';
    const role = node.type ?? node.role ?? node.className ?? '';
    const kind = node.kind ?? '';
    const value = node.value ?? '';
    const placeholder = node.placeholder ?? node.placeholderValue ?? node.hint ?? '';

    const hasRect = rect && typeof rect.width === 'number' && typeof rect.height === 'number' && rect.width > 0 && rect.height > 0;
    const isRootContainer = kind === 'application' || role === 'Application' || role === 'Window' || (node.depth === 0 && node.hittable === false);

    if (hasRect && isRootContainer && !inferredViewport) {
      inferredViewport = { width: Number(rect.width), height: Number(rect.height) };
    }

    // 保留所有非根容器、带有效 label/id 或可交互的节点（Flutter 弹窗里很多按钮/文字 hittable 为 false 或不是原生 Button）
    if (hasRect && !isRootContainer) {
      let selector = null;
      if (label) selector = `label="${String(label).replace(/"/g, '\\"')}"`;
      else if (identifier) selector = `id="${String(identifier).replace(/"/g, '\\"')}"`;
      if (selector || node.hittable === true) {
        out.push({
          ref: node.ref || null,
          label: String(label || ''),
          id: String(identifier || ''),
          type: String(role || ''),
          value: String(value || ''),
          placeholder: String(placeholder || ''),
          hittable: node.hittable !== false,
          selector,
          rect: {
            x: Number(rect.x) || 0,
            y: Number(rect.y) || 0,
            width: Number(rect.width) || 0,
            height: Number(rect.height) || 0,
          },
        });
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };

  for (const n of list) visit(n);

  // 按面积从大到小排序，保证小按钮始终叠加在大容器之上，不被遮挡
  out.sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);

  return { elements: out, viewport: inferredViewport };
}

/** 从 PNG buffer 头部读出宽高（IHDR chunk） */
function readPngSize(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// 记住每台设备的 1x 逻辑点宽高，供纯视觉模式（skipSnapshot=true）精确对齐坐标
const logicalViewportMemo = new Map();

/** 推断设备的 1x 逻辑点尺寸（iOS points / Android dp），让送给 AI 的图与 press X Y 1:1 对齐 */
export function inferLogicalSize({ platform, device, imageSize, viewport }) {
  const key = `${platform || 'ios'}:${device || '__auto__'}`;
  if (viewport && viewport.width >= 280 && viewport.height >= 280) {
    const clean = { width: Math.round(viewport.width), height: Math.round(viewport.height) };
    logicalViewportMemo.set(key, clean);
    return clean;
  }
  if (logicalViewportMemo.has(key)) {
    return logicalViewportMemo.get(key);
  }
  if (imageSize && imageSize.width > 0 && imageSize.height > 0) {
    const { width, height } = imageSize;
    if (platform === 'ios') {
      const aspect = Math.max(width, height) / Math.max(Math.min(width, height), 1);
      // iPad 通常 @2x（纵横比 < 1.6），现代 iPhone 通常 @3x（宽 >= 1000）
      const scale = aspect < 1.6 || width < 1000 ? 2 : 3;
      return { width: Math.round(width / scale), height: Math.round(height / scale) };
    }
    // Android input tap 默认使用物理像素，若超宽则等比缩放并保留原尺寸
    return { width, height };
  }
  return null;
}

/**
 * 在 macOS 上用内置 sips 把截图精确缩放到 1x 逻辑点尺寸（JPEG ~40KB）：
 * 既让多模态 AI 推理提速 2~3 倍，又让模型看到的图像像素坐标 = press X Y 的直接逻辑坐标！
 */
async function compressForAi(pngPath, targetSize = null) {
  if (process.platform !== 'darwin') return null;
  const jpgPath = pngPath.replace(/\.png$/i, '.jpg');
  try {
    const resizeArgs =
      targetSize && targetSize.width >= 200 && targetSize.height >= 200 && targetSize.width <= 1600 && targetSize.height <= 1600
        ? ['-z', String(Math.round(targetSize.height)), String(Math.round(targetSize.width))]
        : ['-Z', '768'];
    const res = await runCli(
      'sips',
      [...resizeArgs, '-s', 'format', 'jpeg', '-s', 'formatOptions', '76', pngPath, '--out', jpgPath],
      { timeoutMs: 5000 },
    );
    if (res.code === 0 && fs.existsSync(jpgPath)) {
      const buf = fs.readFileSync(jpgPath);
      fs.unlinkSync(jpgPath);
      return `data:image/jpeg;base64,${buf.toString('base64')}`;
    }
  } catch {
    /* 压缩失败则降级原 PNG */
  } finally {
    try {
      if (fs.existsSync(jpgPath)) fs.unlinkSync(jpgPath);
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * 抓取当前设备画面 + 控件树（并行执行 screenshot + snapshot，提速近一倍）。
 * 传 forAi=true 时会自动压缩图片尺寸，大幅降低多模态 AI 延迟。
 */
export async function captureInspector(
  cfg,
  { platform, device, forAi = false, skipSnapshot = false, targetCache = null, useNativeFastShot = false } = {},
) {
  const plat = targetCache
    ? String(platform || cfg.platform || 'ios')
    : device
      ? await resolveDevicePlatform(cfg, device, String(platform || cfg.platform || 'ios'))
      : String(platform || cfg.platform || 'ios');
  const resolvedDevice = device || targetCache?.device || (await resolveAutoDevice(cfg, plat));
  const commonArgs = ['--platform', plat];
  if (resolvedDevice) {
    commonArgs.push('--device', String(resolvedDevice));
    const sess = sessionNameForDevice(plat, resolvedDevice);
    if (sess) commonArgs.push('--session', sess);
  }

  const tmpFile = path.join(os.tmpdir(), `device-qa-inspect-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.png`);
  let imageBase64 = null;
  let imageSize = null;
  let screenshotError = null;
  let elements = [];
  let viewport = null;
  let snapshotError = null;

  try {
    // 优先使用原生极速截屏通道（iOS simctl ~100ms，不抢占 XCUITest Runner 队列），失败再降级 agent-device screenshot
    const shotPromise = (async () => {
      if (useNativeFastShot) {
        try {
          const frame = await captureFastFrame(cfg, { platform: plat, device: resolvedDevice, targetCache });
          if (frame?.buffer && frame.buffer.length > 200) {
            fs.writeFileSync(tmpFile, frame.buffer);
            return { code: 0, stdout: '', stderr: '' };
          }
        } catch {
          /* 降级到 agent-device screenshot */
        }
      }
      return runCli(cfg.agentDeviceBin, ['screenshot', '--out', tmpFile, ...commonArgs], {
        cwd: cfg.rootDir,
        timeoutMs: 25000,
      });
    })();
    const snapPromise = skipSnapshot
      ? Promise.resolve(null)
      : runCli(cfg.agentDeviceBin, ['snapshot', '--json', ...commonArgs], {
          cwd: cfg.rootDir,
          timeoutMs: 25000,
        });
    const [shotRes, snapRes] = await Promise.all([shotPromise, snapPromise]);

    if (snapRes) {
      if (snapRes.code === 0) {
        const parsed = extractJson(snapRes.stdout);
        if (parsed) {
          const normalized = normalizeSnapshot(parsed);
          elements = normalized.elements;
          viewport = normalized.viewport;
        }
      } else {
        snapshotError = cleanStderr(snapRes.stderr) || snapRes.stdout.trim() || null;
      }
    }

    if (shotRes.code === 0 && fs.existsSync(tmpFile)) {
      const buf = fs.readFileSync(tmpFile);
      imageSize = readPngSize(buf);
      const logicalSize = inferLogicalSize({ platform: plat, device: resolvedDevice, imageSize, viewport });
      if (forAi && buf.length > 40 * 1024) {
        imageBase64 = (await compressForAi(tmpFile, plat === 'ios' ? logicalSize : null)) || `data:image/png;base64,${buf.toString('base64')}`;
      } else {
        imageBase64 = `data:image/png;base64,${buf.toString('base64')}`;
      }
      if (!viewport && logicalSize) viewport = logicalSize;
    } else {
      screenshotError = cleanStderr(shotRes.stderr) || shotRes.stdout.trim() || `截图失败（退出码 ${shotRes.code}）`;
    }
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
  }

  return {
    ok: Boolean(imageBase64),
    capturedAt: new Date().toISOString(),
    image: imageBase64,
    imageSize,
    viewport,
    elements,
    screenshotError,
    snapshotError,
  };
}

/**
 * 执行单条交互命令或脚本单行（用于单步调试、录制回放、快捷设备操作）。
 * 支持 ai / ai-assert 单步调试；若因 SESSION_NOT_FOUND 失败且传入了 appId，会自动先 open 再重试一次。
 */
export async function runInspectorAction(cfg, { platform, device, line, command, args = [], appId = null, flow = null, mode = null, timeoutMs = 45000 } = {}) {
  const plat = device
    ? await resolveDevicePlatform(cfg, device, String(platform || cfg.platform || 'ios'))
    : String(platform || cfg.platform || 'ios');
  const resolvedDevice = device || (await resolveAutoDevice(cfg, plat));
  const commonArgs = ['--platform', plat];
  if (resolvedDevice) {
    commonArgs.push('--device', String(resolvedDevice));
    const sess = sessionNameForDevice(plat, resolvedDevice);
    if (sess) commonArgs.push('--session', sess);
  }

  let cmd = command;
  let cmdArgs = Array.isArray(args) ? args.map(String) : [];

  if (line && typeof line === 'string') {
    const trimmed = line.trim();
    const isNatural = mode === 'natural' || isNaturalFlowPath(flow);
    if (isNatural) {
      const parsed = parseNaturalLine(trimmed, 1, { defaultAppId: appId });
      if (!parsed) {
        return { ok: true, skipped: true, durationMs: 0, stdout: '（标题、注释、元数据或空行，已跳过）', stderr: '' };
      }
      cmd = parsed.command;
      cmdArgs = parsed.args;
    } else {
      if (!trimmed || trimmed.startsWith('#')) {
        return { ok: true, skipped: true, durationMs: 0, stdout: '（注释或空行，已跳过）', stderr: '' };
      }
      const tokens = tokenize(trimmed);
      if (!tokens.length) return { ok: true, skipped: true, durationMs: 0, stdout: '', stderr: '' };
      cmd = tokens[0];
      cmdArgs = tokens.slice(1);
    }
  }

  if (!cmd) {
    throw Object.assign(new Error('缺少要执行的命令或脚本行'), { status: 400, code: 'COMMAND_REQUIRED' });
  }

  const started = Date.now();

  // 支持单步调试 ai / ai-assert 行
  if (cmd === 'ai' || cmd === 'ai-assert') {
    if (!isAiConfigured(cfg)) {
      return { ok: false, command: cmd, args: cmdArgs, durationMs: 0, stdout: '', stderr: '', error: '未配置 AI 模型，请先在「自动运行 → AI 自愈配置」填入 API Key' };
    }
    const textArg = cmdArgs.join(' ').trim();
    const snap = await captureInspector(cfg, { platform: plat, device: resolvedDevice });
    if (cmd === 'ai') {
      const plan = await planIntentStep(cfg, { intent: textArg, elements: snap.elements, imageBase64: snap.image });
      if (plan.shouldAct && plan.action?.command) {
        const actArgs = Array.isArray(plan.action.args) ? plan.action.args.map(String) : [];
        const actRes = await runCli(cfg.agentDeviceBin, [plan.action.command, ...actArgs, ...commonArgs], {
          cwd: cfg.rootDir,
          timeoutMs: 30000,
        });
        const errText = cleanStderr(actRes.stderr) || actRes.stdout.trim();
        return {
          ok: actRes.code === 0,
          command: cmd,
          args: cmdArgs,
          durationMs: Date.now() - started,
          stdout: `🤖 ${plan.reason || ''} → ${plan.action.command} ${actArgs.join(' ')}`.trim(),
          stderr: cleanStderr(actRes.stderr),
          error: actRes.code === 0 ? null : errText,
        };
      }
      return {
        ok: true,
        command: cmd,
        args: cmdArgs,
        durationMs: Date.now() - started,
        stdout: `🤖 无需操作：${plan.reason || '当前已满足条件'}`,
        stderr: '',
        error: null,
      };
    }
    const verdict = await verifyAssertionStep(cfg, { assertion: textArg, elements: snap.elements, imageBase64: snap.image });
    const ok = verdict.status === 'pass' || verdict.ok === true || verdict.softPass === true;
    return {
      ok,
      command: cmd,
      args: cmdArgs,
      durationMs: Date.now() - started,
      stdout: `🤖 [${verdict.status || (ok ? 'pass' : 'fail')}] ${verdict.reason || ''}`,
      stderr: '',
      error: ok ? null : verdict.reason || 'AI 断言未通过',
    };
  }

  const execOnce = () =>
    runCli(cfg.agentDeviceBin, [cmd, ...cmdArgs, ...commonArgs], {
      cwd: cfg.rootDir,
      timeoutMs: Math.min(Math.max(Number(timeoutMs) || 45000, 5000), 180000),
    });

  let res = await execOnce();
  let autoOpened = false;

  // 如果没有活跃会话且知道当前脚本的 App ID，自动先 open 建立会话后重试一次
  const combinedErr = `${res.stderr}\n${res.stdout}`;
  if (res.code !== 0 && cmd !== 'open' && cmd !== 'close' && /SESSION_NOT_FOUND|No active session/i.test(combinedErr) && appId) {
    const openRes = await runCli(cfg.agentDeviceBin, ['open', String(appId), ...commonArgs], {
      cwd: cfg.rootDir,
      timeoutMs: 30000,
    });
    if (openRes.code === 0) {
      autoOpened = true;
      res = await execOnce();
    }
  }

  const durationMs = Date.now() - started;
  const stderr = cleanStderr(res.stderr);
  const stdout = res.stdout.trim();
  let error = res.code === 0 ? null : stderr || stdout || `退出码 ${res.code}`;
  if (error && /SESSION_NOT_FOUND|No active session/i.test(error)) {
    error = '当前没有活跃会话，请先单步执行第 1 行 open <app> 建立会话后再单步调试';
  }

  return {
    ok: res.code === 0,
    command: cmd,
    args: cmdArgs,
    code: res.code,
    autoOpened,
    durationMs,
    stdout: autoOpened ? `（已自动 open ${appId} 建立会话）\n${stdout}`.trim() : stdout,
    stderr,
    error,
  };
}
