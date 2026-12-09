import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { isAiConfigured, healFailedStep, planIntentStep, verifyAssertionStep } from './ai.mjs';
import { captureInspector } from './inspector.mjs';
import { formatKnowledgeForPrompt } from './knowledge.mjs';
import { formatProjectContextForPrompt } from './projects.mjs';
import { listDevices, sessionNameForDevice } from './agentdev.mjs';
import { checkRecentCrash } from './diagnostics.mjs';
import { captureFastFrame, resolveDeviceTarget } from './stream.mjs';
import { resolveDefaultAgentCli, runAgentCliSingleHeal } from './agent-cli.mjs';

/**
 * `.ad` 脚本的逐步执行器（降级引擎）。
 *
 * 为什么需要它：`agent-device test/replay` 每次都会在临时目录起一个私有 daemon，
 * 其启动要探测进程（ps）。在受限沙箱/部分 CI 容器里这一步会卡死。
 * 这里改成「解析脚本 → 逐条命令调 CLI」，复用系统里已有的共享 daemon，
 * 因此在 `test` 跑不起来的环境里仍能执行验证。
 *
 * 代价：没有 CLI 内置的重试、分片与完整诊断报告，判定粒度为「一条脚本」。
 */

/** 按脚本语法切词：空白分隔，双引号内按 JSON 字符串解析，单引号内为字面量 */
export function tokenize(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i += 1;
    if (i >= line.length) break;
    const quote = line[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      let value = '';
      while (i < line.length) {
        const ch = line[i];
        if (ch === '\\' && quote === '"' && i + 1 < line.length) {
          const next = line[i + 1];
          value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
          i += 2;
          continue;
        }
        if (ch === '\\' && quote === "'" && line[i + 1] === "'") {
          value += "'";
          i += 2;
          continue;
        }
        if (ch === quote) {
          i += 1;
          break;
        }
        value += ch;
        i += 1;
      }
      out.push(value);
    } else {
      let value = '';
      while (i < line.length && !/\s/.test(line[i])) {
        value += line[i];
        i += 1;
      }
      out.push(value);
    }
  }
  return out;
}

export function parseScript(text) {
  const steps = [];
  const rawLines = String(text).split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx].trim();
    if (!line || line.startsWith('#')) continue;
    const tokens = tokenize(line);
    if (tokens.length) steps.push({ command: tokens[0], args: tokens.slice(1), line: idx + 1, raw: line });
  }
  return steps;
}

/**
 * 展开脚本中的 `include <path>` / `runFlow <path>` 子流程（支持内联 KEY=VAL 变量覆盖、
 * 循环引用检测、目录越界防护，以及默认剥离被引用子流程末尾的 close 避免提前关掉会话）。
 */
export function expandScriptSteps(scriptPath, flowsDir, visited = new Set(), inheritedEnv = null) {
  const resolvedRoot = path.resolve(flowsDir);
  const absPath = path.resolve(scriptPath);
  if (absPath !== resolvedRoot && !absPath.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`子流程路径越界：${scriptPath}`);
  }
  if (visited.has(absPath)) {
    const rel = path.relative(resolvedRoot, absPath).split(path.sep).join('/');
    throw new Error(`检测到子流程循环引用：${rel}`);
  }
  const nextVisited = new Set(visited);
  nextVisited.add(absPath);

  const relSelf = path.relative(resolvedRoot, absPath).split(path.sep).join('/');
  const rawSteps = parseScript(fs.readFileSync(absPath, 'utf8'));
  const expanded = [];

  for (const step of rawSteps) {
    if (step.command === 'include' || step.command === 'runFlow') {
      const targetArg = step.args[0];
      if (!targetArg) {
        throw new Error(`${relSelf} 第 ${step.line} 行：${step.command} 缺少子流程路径`);
      }
      let keepClose = false;
      const inlineEnv = { ...(inheritedEnv || {}) };
      for (const extra of step.args.slice(1)) {
        if (extra === '--keep-close') {
          keepClose = true;
          continue;
        }
        const eq = extra.indexOf('=');
        if (eq > 0) {
          const k = extra.slice(0, eq).trim();
          const v = extra.slice(eq + 1);
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) inlineEnv[k] = v;
        }
      }
      // 优先相对当前脚本目录查找，不存在再相对 flowsDir 根目录查找
      const fromCurrent = path.resolve(path.dirname(absPath), targetArg);
      const fromRoot = path.resolve(resolvedRoot, targetArg);
      const subAbs = fs.existsSync(fromCurrent) ? fromCurrent : fromRoot;
      if (!subAbs.startsWith(resolvedRoot + path.sep)) {
        throw new Error(`${relSelf} 第 ${step.line} 行：子流程路径越界（${targetArg}）`);
      }
      if (!fs.existsSync(subAbs)) {
        throw new Error(`${relSelf} 第 ${step.line} 行：找不到子流程 ${targetArg}`);
      }
      let subSteps = expandScriptSteps(subAbs, resolvedRoot, nextVisited, inlineEnv);
      if (!keepClose && subSteps.length && subSteps[subSteps.length - 1].command === 'close') {
        subSteps = subSteps.slice(0, -1);
      }
      for (const s of subSteps) {
        expanded.push({
          ...s,
          includedFrom: s.includedFrom || path.relative(resolvedRoot, subAbs).split(path.sep).join('/'),
        });
      }
      continue;
    }

    expanded.push({
      ...step,
      sourceFile: relSelf,
      inlineEnv: inheritedEnv ? { ...inheritedEnv } : null,
    });
  }

  return expanded;
}

function cleanChildEnv() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.VSCODE_INSPECTOR_OPTIONS;
  return env;
}

/** 单步执行，返回 {code, signal, stdout, stderr} */
export function execStep(entry, bin, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(bin, args, {
      cwd,
      env: cleanChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    entry.child = child;

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      entry.killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      entry.child = null;
      resolve({ code: null, stdout, stderr: stderr + err.message, spawnError: err });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (entry.killTimer) clearTimeout(entry.killTimer);
      entry.child = null;
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function firstFailingLine(text) {
  const lines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(Debugger attached\.|Waiting for the debugger to disconnect\.|For help, see:)/i.test(l));
  const interesting = lines.find((l) => /error|failed|找不到|超时|unable/i.test(l)) || lines[lines.length - 1];
  return (interesting || '').slice(0, 500);
}

function attr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 把逐步执行的结果写成 JUnit，让上层沿用同一套解析与判定 */
export function writeJUnit(filePath, cases) {
  const failures = cases.filter((c) => c.status === 'failed').length;
  const skipped = cases.filter((c) => c.status === 'skipped').length;
  const totalTime = cases.reduce((sum, c) => sum + (c.durationMs || 0), 0) / 1000;

  const body = cases
    .map((c) => {
      const inner =
        c.status === 'failed'
          ? `      <failure message="${attr(c.message)}">${attr(c.message)}</failure>\n`
          : c.status === 'skipped'
            ? '      <skipped />\n'
            : '';
      return `    <testcase name="${attr(c.name)}" classname="steps" time="${((c.durationMs || 0) / 1000).toFixed(3)}">\n${inner}    </testcase>\n`;
    })
    .join('');

  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<testsuite name="device-qa-steps" tests="${cases.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${totalTime.toFixed(3)}">\n` +
    body +
    '</testsuite>\n';

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, xml);
}

// key 模式只在真正改变界面的关键动作后截图（跳过冗余的 wait 截图，提速 ~40% 且不丢视觉证据）
const KEY_SCREENSHOT_COMMANDS = new Set([
  'open', 'press', 'click', 'fill', 'type', 'longpress', 'scroll', 'back', 'home', 'orientation', 'alert',
]);

// 这类交互命令遇到动画未结束导致瞬间找不到元素时，自动进入 Smart Auto-Wait 轮询
const AUTO_RETRY_COMMANDS = new Set(['press', 'click', 'fill', 'type', 'longpress']);

// 0-token 极速本地弹窗看门狗：内置常见干扰弹窗 + iOS/Android 系统权限弹窗 + 项目自进化白名单
const BASE_POPUP_LABELS = [
  '跳过', '跳过更新', '以后再说', '稍后再说', '我知道了', '暂不升级',
  '允许', '好', '使用App时允许', '使用应用时允许', '仅在使用中允许', '始终允许',
  'Allow', 'Allow While Using App', 'Ok', 'OK',
];

function buildPopupSelector(project) {
  const extra = Array.isArray(project?.popupRules) ? project.popupRules : [];
  const labels = [...new Set([...BASE_POPUP_LABELS, ...extra])].slice(0, 40);
  return labels.map((l) => `label="${String(l).replace(/"/g, '\\"')}"`).join(' || ');
}

/** 解析脚本头部的 `# @state: guest` / `# @state: logged_in` 状态隔离声明 */
function parseFlowStateDirective(scriptPath) {
  try {
    const head = fs.readFileSync(scriptPath, 'utf8').split(/\r?\n/).slice(0, 25);
    for (const line of head) {
      const m = line.match(/^\s*#\s*@state\s*:\s*([a-zA-Z0-9_-]+)/i);
      if (m) return m[1].toLowerCase();
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 轻量级 UI 帧静止等待：双帧比对（间隔 180ms），画面稳定即刻返回，最多等待 maxWaitMs */
async function waitForUiSettled(cfg, { platform, device, targetCache = null, maxWaitMs = 900 }) {
  if (process.env.DEVICE_QA_UI_SETTLE === '0') return false;
  if (!['ios', 'android'].includes(platform)) return false;
  if (/selftest/.test(String(cfg.agentDeviceBin || ''))) return false;
  const deadline = Date.now() + maxWaitMs;
  let prev = null;
  while (Date.now() < deadline) {
    const frame = await captureFastFrame(cfg, { platform, device, targetCache }).catch(() => null);
    if (!frame?.buffer || frame.buffer.length < 200) return false;
    const buf = frame.buffer;
    if (prev) {
      const lenRatio = Math.abs(buf.length - prev.length) / Math.max(prev.length, 1);
      if (lenRatio < 0.015) {
        let diffSamples = 0;
        const step = Math.max(1, Math.floor(Math.min(buf.length, prev.length) / 64));
        for (let k = 0; k < 64; k += 1) {
          const idx = k * step;
          if (Math.abs(buf[idx] - prev[idx]) > 6) diffSamples += 1;
        }
        if (diffSamples <= 3) return true;
      }
    }
    prev = buf;
    await new Promise((r) => setTimeout(r, 180));
  }
  return false;
}

function execFileQuick(bin, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout = '', stderr = '') => {
      resolve({ ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim(), error: err?.message || null });
    });
  });
}

/**
 * 清空 App 本地缓存与登录态（reset-app <bundleId>）：
 * - Android: adb [-s serial] shell pm clear <bundleId>
 * - iOS 模拟器: terminate 进程 + 清理沙盒 Data 容器的 Preferences/Documents/Caches/tmp
 */
export async function resetAppState(cfg, { appId, platform, device }) {
  if (!appId) throw new Error('reset-app 缺少应用 Bundle ID / 包名');
  if (process.env.DEVICE_QA_MOCK_RESET_APP === '1') {
    return { ok: true, detail: `已模拟清空 ${appId} 本地数据与登录态` };
  }

  let udidOrSerial = null;
  try {
    const res = await listDevices(cfg, platform);
    const devs = Array.isArray(res) ? res : Array.isArray(res?.devices) ? res.devices : [];
    const matched = device
      ? devs.find((d) => d.name === device || d.id === device)
      : devs.find((d) => d.booted && d.platform === platform) || devs.find((d) => d.booted) || devs[0];
    if (matched?.id) udidOrSerial = matched.id;
  } catch {
    /* ignore */
  }

  if (platform === 'android') {
    const args = udidOrSerial ? ['-s', udidOrSerial, 'shell', 'pm', 'clear', appId] : ['shell', 'pm', 'clear', appId];
    const res = await execFileQuick('adb', args, 10000);
    if (!res.ok) throw new Error(`adb pm clear 失败：${res.stderr || res.error || '未知错误'}`);
    return { ok: true, detail: `Android pm clear ${appId} 成功` };
  }

  if (platform === 'ios' && process.platform === 'darwin') {
    const target = udidOrSerial || 'booted';
    await execFileQuick('xcrun', ['simctl', 'terminate', target, appId], 5000);
    const cont = await execFileQuick('xcrun', ['simctl', 'get_app_container', target, appId, 'data'], 5000);
    if (!cont.ok || !cont.stdout || !fs.existsSync(cont.stdout)) {
      throw new Error(`未找到 iOS 模拟器中 ${appId} 的数据容器：${cont.stderr || cont.error || '未安装'}`);
    }
    const dataRoot = cont.stdout;
    let cleared = 0;
    for (const sub of ['Documents', 'tmp', 'Library/Caches', 'Library/Preferences', 'Library/Application Support']) {
      const dir = path.join(dataRoot, sub);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        try {
          fs.rmSync(path.join(dir, name), { recursive: true, force: true });
          cleared += 1;
        } catch {
          /* ignore */
        }
      }
    }
    return { ok: true, detail: `已清理 iOS 模拟器 ${appId} 沙盒数据（${cleared} 项）` };
  }

  return { ok: true, detail: `当前平台 (${platform}) 暂不支持原生清缓存，已跳过` };
}

/**
 * 动态数据模糊匹配器（应对后端/运营数据变动导致原 label 失效）：
 * 1. 显式包含语法：`label~="数学"` / `text~="古诗"`（支持 --nth N 选第 N 个动态卡片）；
 * 2. 自动去动态尾巴兜底：当精确 `label="语文·必背古诗(3/10)"` 找不到时，剥离括号/数字/日期提取稳定主干
 *    （`语文·必背古诗`），在当前控件树中自动匹配变动后的新元素（如 `语文·必背古诗(4/10)`）。
 */
export function matchDynamicSelector(rawArg, elements = [], { nth = 1, allowDrift = false } = {}) {
  const s = String(rawArg || '').trim();
  const list = Array.isArray(elements) ? elements : [];
  if (!s || !list.length) return null;

  const pickFrom = (candidates) => {
    if (!candidates.length) return null;
    const idx = Math.min(Math.max(Number(nth) || 1, 1), candidates.length) - 1;
    const hit = candidates[idx];
    if (hit.selector && candidates.filter((c) => c.selector === hit.selector).length === 1) {
      return { args: [hit.selector], matchedLabel: hit.label || hit.selector, reason: '模糊匹配' };
    }
    if (hit.rect) {
      const cx = String(Math.round(hit.rect.x + hit.rect.width / 2));
      const cy = String(Math.round(hit.rect.y + hit.rect.height / 2));
      return { args: [cx, cy], matchedLabel: hit.label || `${cx},${cy}`, reason: '模糊坐标定位' };
    }
    return null;
  };

  // 1) 显式 label~="xxx" / text~="xxx"
  const approx = s.match(/^(?:label|text)\s*~=\s*"([^"]+)"$/i);
  if (approx) {
    const needle = approx[1].trim();
    if (!needle) return null;
    const matches = list.filter(
      (e) =>
        (e.label && e.label.includes(needle)) ||
        (e.placeholder && e.placeholder.includes(needle)) ||
        (e.value && e.value.includes(needle)),
    );
    return pickFrom(matches);
  }

  // 2) 动态数据漂移自动容错（去掉括号内数字进度、纯数字、日期等动态部分再匹配稳定主干）
  if (allowDrift) {
    const exact = s.match(/^(?:label|text)\s*=\s*"([^"]+)"$/i);
    if (exact) {
      const orig = exact[1].trim();
      const stem = orig
        .replace(/[（(][^)）]*\d+[^)）]*[)）]/g, '')
        .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, '')
        .replace(/\d+(?:[./:%-]\d+)*/g, '')
        .replace(/[\s·\-_:：]+$/g, '')
        .trim();
      if (stem.length >= 2 && stem !== orig) {
        const matches = list.filter((e) => e.label && e.label.includes(stem));
        const picked = pickFrom(matches);
        if (picked) {
          return { ...picked, reason: `动态数据漂移容错（主干「${stem}」）` };
        }
      }
    }
  }
  return null;
}

/**
 * AI 动作护栏（Action Guard）：
 * 在调用 agent-device 之前自动清洗大模型容易编造的非法参数：
 * - `630,834` / `x=660,y=723` / `(436, 651)` → `["630", "834"]`
 * - `label~="xxx"` → 从控件树查找包含 xxx 的元素并转为精确 label 或 rect 中心坐标
 * - `fill` 漏传文本 → 自动补回原文本
 */
export function sanitizeAiAction(action, { originalCommand = null, originalArgs = [], elements = [] } = {}) {
  if (!action || !action.command) return null;
  let command = String(action.command).trim();
  if (originalCommand === 'wait' && command === 'press') command = 'wait';
  const rawArgs = Array.isArray(action.args) ? action.args.map(String) : [];
  const args = [];

  for (const raw of rawArgs) {
    const t = raw.trim();
    if (!t) continue;
    // 识别 x=660,y=723 / 630,834 / "31 57" / (436, 651) 并拆成两个合法数字坐标
    const coordMatch = t.match(/^\(?\s*(?:x\s*=\s*)?(\d+(?:\.\d+)?)\s*(?:,\s*|\s+)(?:y\s*=\s*)?(\d+(?:\.\d+)?)\s*\)?$/i);
    if (coordMatch) {
      args.push(String(Math.round(Number(coordMatch[1]))), String(Math.round(Number(coordMatch[2]))));
      continue;
    }
    // 识别大模型编造的 label~="xxx" 或 text~="xxx"
    const approxMatch = t.match(/^(?:label|text)\s*~=\s*"([^"]+)"$/i);
    if (approxMatch) {
      const needle = approxMatch[1];
      const hit = (elements || []).find(
        (e) => (e.label && e.label.includes(needle)) || (e.placeholder && e.placeholder.includes(needle)),
      );
      if (hit?.selector && !hit.placeholder) {
        args.push(hit.selector);
      } else if (hit?.rect) {
        args.push(String(Math.round(hit.rect.x + hit.rect.width / 2)), String(Math.round(hit.rect.y + hit.rect.height / 2)));
      } else {
        args.push(`label="${needle}"`);
      }
      continue;
    }
    args.push(t);
  }

  if (command === 'wait' && args.length === 1 && !/^\d+$/.test(args[0])) args.push('8000');
  if (command === 'fill' && originalCommand === 'fill' && originalArgs.length >= 2) {
    const origVal = originalArgs.find((a, idx) => idx > 0 && !a.startsWith('--'));
    const isCoordFill = args.length === 2 && /^\d+$/.test(args[0]) && /^\d+$/.test(args[1]);
    if (origVal && (args.length === 1 || isCoordFill)) args.push(origVal);
  }
  return { command, args };
}

function safeSlug(text, max = 50) {
  return String(text || 'step').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max) || 'step';
}

/** 抓一张现场截图放进产物目录，返回相对 artifactsDir 的路径（优先原生极速通道 ~90ms，失败降级 agent-device） */
async function captureShot(entry, bin, run, label, prefix = 'shot', commonArgs = [], fastCtx = null) {
  const safe = safeSlug(label, 60);
  if (fastCtx?.useNativeFastShot) {
    try {
      const frame = await captureFastFrame(fastCtx.cfg, {
        platform: fastCtx.platform,
        device: fastCtx.device,
        targetCache: fastCtx.targetCache,
      });
      if (frame?.buffer && frame.buffer.length > 200) {
        const ext = frame.mime === 'image/jpeg' ? 'jpg' : 'png';
        const relFile = `${prefix}-${safe}.${ext}`;
        fs.writeFileSync(path.join(run.artifactsDir, relFile), frame.buffer);
        return relFile;
      }
    } catch {
      /* 降级到 agent-device screenshot */
    }
  }
  const relFile = `${prefix}-${safe}.png`;
  const out = path.join(run.artifactsDir, relFile);
  try {
    const res = await execStep(entry, bin, ['screenshot', '--out', out, ...commonArgs], { cwd: run.dir, timeoutMs: 20000 });
    if (res.code === 0 && fs.existsSync(out)) return relFile;
  } catch {
    /* 截图失败不影响结论 */
  }
  return null;
}

/**
 * 逐条脚本执行（支持关键步骤截图、录视频、结构化步骤追踪、实时回调）。
 * @returns {Promise<{cases: Array, failed: boolean}>}
 */
export async function runScripts({ cfg, run, entry, write, onStep, aiCache = null, knowledge = null, projects = null }) {
  const req = run.request;
  const cases = [];
  const suggestions = [];
  const stepTimeoutMs = Math.max(req.flowTimeoutMs || cfg.flowTimeoutMs, 15000);
  const commonArgs = ['--platform', req.platform];
  if (req.device) {
    commonArgs.push('--device', req.device);
    const sess = sessionNameForDevice(req.platform, req.device);
    if (sess) commonArgs.push('--session', sess);
  }
  const screenshotMode = req.screenshotMode || 'key';
  const recordVideo = Boolean(req.recordVideo);
  const keepVideoOnPass = req.keepVideoOnPass !== false;
  const hasChatAi = isAiConfigured(cfg);
  const hasGlobalAgent = req.aiHeal !== false && !hasChatAi ? Boolean(await resolveDefaultAgentCli(cfg).catch(() => null)) : false;
  const aiEnabled = req.aiHeal !== false && (hasChatAi || hasGlobalAgent);
  const useAiCache = req.useAiCache !== false && Boolean(aiCache);
  const continueOnError = Boolean(req.continueOnError);
  const maxHeals = Number(cfg.ai?.maxHealsPerFlow ?? 5) || 5;
  const maxRetries = Math.min(Math.max(Number(req.retries || 0) || 0, 0), 5);
  const repeatCount = Math.min(Math.max(Number(req.repeat || 1) || 1, 1), 10);
  const datasetRows = Array.isArray(req.dataset) && req.dataset.length ? req.dataset : [null];
  const isRealCli = !/selftest/.test(String(cfg.agentDeviceBin || ''));
  const resolvedTarget = isRealCli ? await resolveDeviceTarget(cfg, req.platform, req.device).catch(() => null) : null;
  const useNativeSimctl =
    isRealCli &&
    req.platform === 'ios' &&
    process.platform === 'darwin' &&
    process.env.DEVICE_QA_DISABLE_NATIVE_STREAM !== '1' &&
    Boolean(resolvedTarget?.isSimulator !== false);
  const fastShotCtx = useNativeSimctl
    ? { useNativeFastShot: true, cfg, platform: req.platform, device: req.device, targetCache: resolvedTarget }
    : null;

  for (let rep = 1; rep <= repeatCount; rep += 1) {
    if (entry.canceled || entry.timedOut) break;
    if (repeatCount > 1) {
      write(`\n══ 稳定性压测 第 ${rep}/${repeatCount} 轮 ══\n`);
    }
    for (const scriptPath of req.flowPaths) {
      if (entry.canceled || entry.timedOut) break;

      const rel = scriptPath.slice(cfg.flowsDir.length + 1);
      let steps;
      try {
        steps = expandScriptSteps(scriptPath, cfg.flowsDir);
      } catch (err) {
        cases.push({ name: repeatCount > 1 ? `${rel} [第${rep}/${repeatCount}轮]` : rel, status: 'failed', durationMs: 0, message: `脚本读取/展开失败: ${err.message}`, steps: [] });
        continue;
      }
      if (!steps.length) {
        cases.push({ name: repeatCount > 1 ? `${rel} [第${rep}/${repeatCount}轮]` : rel, status: 'failed', durationMs: 0, message: '脚本里没有任何步骤', steps: [] });
        continue;
      }

      for (let dataIdx = 0; dataIdx < datasetRows.length; dataIdx += 1) {
        if (entry.canceled || entry.timedOut) break;
        const dataRow = datasetRows[dataIdx];
        const repSuffix = repeatCount > 1 ? ` [第${rep}/${repeatCount}轮]` : '';
        const dataSuffix = datasetRows.length > 1 ? ` [数据#${dataIdx + 1}]` : '';
        const caseName = `${rel}${repSuffix}${dataSuffix}`;
        const flowSlug = safeSlug(
          `${rel}${repeatCount > 1 ? `-rep${rep}` : ''}${datasetRows.length > 1 ? `-d${dataIdx + 1}` : ''}`.replace(/\.(ad|ya?ml)$/i, ''),
          48,
        );
      const caseStartedAt = Date.now();
      let finalCase = null;

      for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
        if (entry.canceled || entry.timedOut) break;
        const attemptTag = attempt > 1 ? ` · 第 ${attempt}/${maxRetries + 1} 次尝试` : '';
        const includedCount = steps.filter((s) => s.includedFrom).length;
        const includeTag = includedCount ? ` · 含子流程 ${includedCount} 步` : '';
        const openStep = steps.find((s) => s.command === 'open' && s.args?.[0]);
        const flowAppId = openStep ? String(openStep.args[0]).trim() : null;
        const matchedProj = projects ? projects.resolve({ flowPath: rel, appId: flowAppId }) : null;
        // 状态隔离声明（# @state: guest / logged_in）：自动前置注入项目配置的状态归一子流程
        let runSteps = steps;
        const stateReq = parseFlowStateDirective(scriptPath);
        if (stateReq && matchedProj?.stateHooks?.[stateReq]) {
          const hookRel = matchedProj.stateHooks[stateReq];
          const hookAbs = path.resolve(cfg.flowsDir, hookRel);
          if (hookAbs.startsWith(path.resolve(cfg.flowsDir)) && fs.existsSync(hookAbs)) {
            try {
              const hookSteps = expandScriptSteps(hookAbs, cfg.flowsDir).map((hs) => ({
                ...hs,
                includedFrom: `@state:${stateReq} (${hookRel})`,
              }));
              if (hookSteps.length) {
                runSteps = [...hookSteps, ...steps];
                write(`  🔒 状态隔离 [@state:${stateReq}]：已前置注入 ${hookRel}（${hookSteps.length} 步）\n`);
              }
            } catch (hookErr) {
              write(`  ⚠ 状态隔离前置流程 ${hookRel} 展开失败：${hookErr.message}\n`);
            }
          }
        }
        const matchedKb = flowAppId && knowledge ? knowledge.findByAppId(flowAppId) : null;
        const appKnowledgeText = [
          matchedProj ? formatProjectContextForPrompt(matchedProj, { includeGit: true }) : '',
          matchedKb ? formatKnowledgeForPrompt(matchedKb) : '',
        ]
          .filter(Boolean)
          .join('\n\n');
        const kbTag = matchedProj ? ` · 项目:${matchedProj.name}` : matchedKb ? ` · 知识库:${matchedKb.name}` : '';
        const popupSelector = buildPopupSelector(matchedProj);
        const recordEvolution = (text, category = 'heal', popupLabel = null) => {
          if (text && matchedProj && projects) projects.addMemory(matchedProj.id, { text, category, source: 'auto-heal' });
          if (popupLabel && matchedProj && projects) projects.addPopupRule(matchedProj.id, popupLabel);
          if (text && flowAppId && knowledge) knowledge.appendLearnedNote(flowAppId, text);
        };
        const origStepsRef = steps;
        steps = runSteps;
        write(
          `▶ ${caseName}（${steps.length} 步${includeTag}${kbTag}${recordVideo ? ' · 录屏' : ''}${screenshotMode !== 'none' ? ` · 截图:${screenshotMode}` : ''}${aiEnabled ? ' · AI自愈' : ''}${useAiCache ? ' · AI缓存' : ''}${attemptTag}）\n`,
        );
        let failure = null;
        let closed = false;
        let recordingActive = false;
        let nativeRecordProc = null;
        let videoRelPath = null;
        let videoStartAt = null;
        let healsUsed = 0;
        const selectorReplacements = new Map();
        const stepResults = [];

        const startRecording = async () => {
          if (!recordVideo || recordingActive) return;
          const file = `video-${flowSlug}${attempt > 1 ? `-r${attempt}` : ''}.mp4`;
          const abs = path.join(run.artifactsDir, file);
          // 1) iOS 模拟器直走原生 simctl recordVideo：~120ms 启动、~350ms 落盘，彻底告别 ffmpeg 30秒重编码等待
          if (useNativeSimctl) {
            const simTarget = resolvedTarget?.udidOrSerial || 'booted';
            try {
              const child = spawn('xcrun', ['simctl', 'io', simTarget, 'recordVideo', '--codec=h264', '--force', abs], {
                stdio: ['ignore', 'ignore', 'pipe'],
              });
              let earlyErr = '';
              let exitedEarly = false;
              child.stderr?.on('data', (d) => { earlyErr += d.toString(); });
              child.once('exit', () => { exitedEarly = true; });
              await new Promise((r) => setTimeout(r, 180));
              if (!exitedEarly && child.pid) {
                nativeRecordProc = child;
                recordingActive = true;
                videoRelPath = file;
                videoStartAt = Date.now();
                write(`  ● 极速原生录屏已启动 → ${file}（simctl H.264 零转码）\n`);
                return;
              }
              write(`  ⚠ 原生录屏未启动（${earlyErr.trim().slice(0, 80) || '降级通用录屏'}）\n`);
            } catch {
              /* 降级到 agent-device record */
            }
          }
          // 2) 通用降级（Android / 真机 / selftest）
          const fastFlags = ['ios', 'android'].includes(req.platform)
            ? ['--fps', '15', '--quality', 'medium']
            : [];
          let res = await execStep(entry, cfg.agentDeviceBin, ['record', 'start', abs, ...fastFlags, ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: 20000,
          });
          if (res.code !== 0 && fastFlags.length) {
            res = await execStep(entry, cfg.agentDeviceBin, ['record', 'start', abs, ...commonArgs], {
              cwd: cfg.rootDir,
              timeoutMs: 20000,
            });
          }
          if (res.code === 0) {
            recordingActive = true;
            videoRelPath = file;
            videoStartAt = Date.now();
            write(`  ● 开始录屏 → ${file}${fastFlags.length ? '（15fps·medium）' : ''}\n`);
          } else {
            write(`  ⚠ 录屏启动失败（已跳过）：${firstFailingLine(res.stderr) || firstFailingLine(res.stdout) || `退出码 ${res.code}`}\n`);
          }
        };

        const settleBeforeShot = async (cmd) => {
          const override = process.env.DEVICE_QA_SHOT_SETTLE_MS;
          const baseMs = override !== undefined ? Number(override) : (cmd === 'open' ? 180 : 100);
          if (Number.isFinite(baseMs) && baseMs > 0 && !entry.canceled && !entry.timedOut) {
            await new Promise((r) => setTimeout(r, baseMs));
          }
        };

        const stopRecording = async () => {
          if (!recordingActive) return;
          recordingActive = false;
          if (nativeRecordProc) {
            const proc = nativeRecordProc;
            nativeRecordProc = null;
            const stopT0 = Date.now();
            await new Promise((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(killTimer);
                resolve();
              };
              const killTimer = setTimeout(() => {
                try { proc.kill('SIGKILL'); } catch { /* ignore */ }
                finish();
              }, 5000);
              proc.once('close', finish);
              proc.once('exit', finish);
              try { proc.kill('SIGINT'); } catch { finish(); }
            });
            write(`  ■ 录屏已保存 → ${videoRelPath}（${Date.now() - stopT0}ms）\n`);
            return;
          }
          const res = await execStep(entry, cfg.agentDeviceBin, ['record', 'stop', ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: 120000,
          });
          if (res.code === 0) {
            write(`  ■ 录屏已保存 → ${videoRelPath}\n`);
          } else {
            write(`  ⚠ 录屏停止异常：${firstFailingLine(res.stderr) || firstFailingLine(res.stdout) || `退出码 ${res.code}`}\n`);
          }
        };

        // 干净冷启动：跑用例前先清掉残留会话，避免上次跑完停在脏页面或旧状态
        if (req.cleanLaunch && steps[0]?.command === 'open') {
          write(`  🧹 干净冷启动：先清理残留会话再启动应用…\n`);
          await execStep(entry, cfg.agentDeviceBin, ['close', ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: 10000,
          }).catch(() => {});
        }

        // 如果第一步不是 open 且需要录屏，先尝试启动录屏
        if (recordVideo && steps[0].command !== 'open') {
          await startRecording();
        }

        let preferTapBack = false;
        for (let i = 0; i < steps.length; i += 1) {
          if (entry.canceled) {
            failure = { message: `第 ${i + 1} 步前被取消`, skipped: true };
            break;
          }
          if (entry.timedOut) {
            failure = { message: `第 ${i + 1} 步前运行超时`, skipped: true };
            break;
          }

          const step = steps[i];
          const mergedEnv = { ...(req.env || {}), ...(dataRow || {}), ...(step.inlineEnv || {}) };
          const resolvedArgs = step.args.map((a) => {
            let val = String(a).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) => (k in mergedEnv ? String(mergedEnv[k]) : m));
            for (const [fromSel, toSel] of selectorReplacements.entries()) {
              if (val === fromSel) val = toSel;
            }
            return val;
          });
          const label = `${step.command} ${resolvedArgs.join(' ')}`.trim();
          const stepNo = String(i + 1).padStart(2, '0');

          const tapPoint =
            ['press', 'click', 'longpress', 'fill'].includes(step.command) &&
            resolvedArgs.length >= 2 &&
            /^\d+(?:\.\d+)?$/.test(resolvedArgs[0]) &&
            /^\d+(?:\.\d+)?$/.test(resolvedArgs[1])
              ? { x: Math.round(Number(resolvedArgs[0])), y: Math.round(Number(resolvedArgs[1])) }
              : null;

          const stepRecord = {
            index: i + 1,
            line: step.line,
            sourceFile: step.includedFrom || null,
            command: step.command,
            args: step.args,
            label,
            tapPoint,
            status: 'running',
            durationMs: 0,
            videoOffsetMs: videoStartAt ? Math.max(0, Date.now() - videoStartAt) : null,
            screenshot: null,
            error: null,
          };
          if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });

      // 关闭会话前：停录屏 + 留一张终点截图
      if (step.command === 'close') {
        if (screenshotMode !== 'none') {
          const finalShot = await captureShot(entry, cfg.agentDeviceBin, run, `${flowSlug}-${stepNo}-final`, 'step', commonArgs, fastShotCtx);
          if (finalShot) stepRecord.screenshot = finalShot;
        }
        await stopRecording();
      }

      const stepStarted = Date.now();

      // ── 自然语言步骤：ai "..." / ai-assert "..." ──────────────
      if (step.command === 'ai' || step.command === 'ai-assert') {
        const textArg = resolvedArgs.join(' ').trim();
        const isAssert = step.command === 'ai-assert';

        // 0) 0-token 条件弹窗哨兵快路径：
        // 若意图是「如出现弹窗则关闭，确保停留在「X」」且紧邻上一步刚刚通过了 wait label="X"，
        // 说明当前已在目标页且未被弹窗遮挡，直接 0ms 跳过，省去 3~8s 的截屏 + 控件树 + VLM 往返。
        if (!isAssert && /(?:如|如果|若|可能出现).*(?:弹窗|广告|浮层|引导)/.test(textArg)) {
          const anchorMatch = textArg.match(/停留在[「『"']([^」』"']+)[」』"']/);
          const prevStep = stepResults[stepResults.length - 1];
          if (
            anchorMatch &&
            prevStep &&
            prevStep.status === 'passed' &&
            prevStep.command === 'wait' &&
            String(prevStep.args?.join(' ') || '').includes(`"${anchorMatch[1]}"`)
          ) {
            stepRecord.status = 'passed';
            stepRecord.durationMs = Date.now() - stepStarted;
            stepRecord.healNote = `0-token 跳过：上一步已确认停留在「${anchorMatch[1]}」`;
            write(`  ⚡ 0-token 跳过弹窗检查：上一步已确认停留在「${anchorMatch[1]}」（${stepRecord.durationMs}ms）\n`);
            stepResults.push(stepRecord);
            if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });
            continue;
          }
        }

        const cacheLookup = !isAssert && useAiCache ? { flow: step.sourceFile || rel, platform: req.platform, intent: textArg } : null;
        const cachedEntry = cacheLookup ? aiCache.get(cacheLookup) : null;

        // 1) 优先尝试 0-token 定位缓存（即使未配置 AI Key 也能回放已缓存步骤）
        let handledByCache = false;
        if (cachedEntry && cachedEntry.action?.command) {
          const cCmd = cachedEntry.action.command;
          const cArgs = Array.isArray(cachedEntry.action.args) ? cachedEntry.action.args : [];
          const cDesc = `${cCmd} ${cArgs.join(' ')}`.trim();
          write(`  ⚡ AI 缓存命中（0 token）：${cDesc}\n`);
          const cRes = await execStep(entry, cfg.agentDeviceBin, [cCmd, ...cArgs, ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: stepTimeoutMs,
          });
          if (cRes.code === 0) {
            aiCache.recordHit(cachedEntry.key);
            stepRecord.cacheHit = true;
            stepRecord.cachedAction = cDesc;
            stepRecord.healNote = `AI 缓存命中（0 token）→ ${cDesc}`;
            stepRecord.status = 'passed';
            stepRecord.durationMs = Date.now() - stepStarted;
            handledByCache = true;
          } else {
            const cErr = firstFailingLine(cRes.stderr) || firstFailingLine(cRes.stdout) || `退出码 ${cRes.code}`;
            write(`  ↻ AI 缓存动作失效（${cErr}），自动清除缓存并回退大模型重新定位…\n`);
            aiCache.invalidate(cacheLookup);
          }
        }

        if (handledByCache) {
          if (videoStartAt) stepRecord.videoEndOffsetMs = Math.max(stepRecord.videoOffsetMs || 0, Date.now() - videoStartAt);
          if (screenshotMode === 'all' || screenshotMode === 'key') {
            await settleBeforeShot('ai');
            const shot = await captureShot(entry, cfg.agentDeviceBin, run, `${flowSlug}-${stepNo}-ai-cache`, 'step', commonArgs, fastShotCtx);
            if (shot) stepRecord.screenshot = shot;
          }
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });
          continue;
        }

        if (!isAiConfigured(cfg)) {
          const detail = '未配置 AI 模型（请在 config.json 的 ai.apiKey 或环境变量 DEVICE_QA_AI_API_KEY 中配置）';
          stepRecord.status = 'failed';
          stepRecord.error = detail;
          stepRecord.durationMs = Date.now() - stepStarted;
          write(`  ✗ 第 ${i + 1}/${steps.length} 步失败：${label}\n    ${detail}\n`);
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });
          failure = { message: `第 ${i + 1} 步「${label}」失败: ${detail}` };
          break;
        }
        try {
          // ai-assert 紧跟在快速导航步骤后时，做一次短 0-token 画面稳定等待（至多 700ms），避免 H5 刚打开白屏就送去 VLM 触发 6s+ 的 loading 重试；
          // 若上一步 wait 本身已经等待超过 1s，说明页面已稳定，直接跳过稳帧节省 ~1s
          if (isAssert && useNativeSimctl) {
            const prevStep = stepResults[stepResults.length - 1];
            const prevAlreadyWaited = prevStep?.command === 'wait' && Number(prevStep.durationMs || 0) >= 1000;
            if (prevStep && ['press', 'click', 'open', 'wait'].includes(prevStep.command) && !prevAlreadyWaited) {
              await waitForUiSettled(cfg, {
                platform: req.platform,
                device: req.device,
                targetCache: resolvedTarget,
                maxWaitMs: 700,
              }).catch(() => {});
            }
          }
          const snap = await captureInspector(cfg, {
            platform: req.platform,
            device: req.device,
            forAi: true,
            skipSnapshot: isAssert,
            targetCache: resolvedTarget,
            useNativeFastShot: useNativeSimctl,
          });
          if (!isAssert) {
            // 带报错反馈的微型多步循环（最多 2 轮），避免一错就撒手不管
            const intentHistory = [];
            let intentDone = false;
            let lastErr = null;
            for (let turn = 1; turn <= 2; turn += 1) {
              const curSnap =
                turn === 1
                  ? snap
                  : await captureInspector(cfg, {
                      platform: req.platform,
                      device: req.device,
                      forAi: true,
                      targetCache: resolvedTarget,
                      useNativeFastShot: useNativeSimctl,
                    });
              const plan = await planIntentStep(cfg, {
                intent: textArg,
                attemptHistory: intentHistory,
                elements: curSnap.elements,
                imageBase64: curSnap.image,
                appKnowledge: appKnowledgeText,
              });
              if (!plan.shouldAct || !plan.action?.command) {
                write(`  🤖 AI 意图跳过：${plan.reason || '当前无需操作'}\n`);
                stepRecord.healNote = plan.reason || '无需操作';
                intentDone = true;
                break;
              }
              const guarded = sanitizeAiAction(plan.action, { elements: curSnap.elements });
              let actCmd = guarded.command;
              let actArgs = guarded.args;
              let actDesc = `${actCmd} ${actArgs.join(' ')}`.trim();
              write(`  🤖 AI 意图执行${turn > 1 ? ` (第${turn}轮)` : ''}：${actDesc}（${plan.reason || ''}）\n`);
              let actRes = await execStep(entry, cfg.agentDeviceBin, [actCmd, ...actArgs, ...commonArgs], {
                cwd: cfg.rootDir,
                timeoutMs: stepTimeoutMs,
              });
              // 同名元素 AMBIGUOUS_MATCH 自动坐标消歧
              if (actRes.code !== 0 && actCmd === 'press' && /AMBIGUOUS_MATCH/i.test(`${actRes.stderr}\n${actRes.stdout}`)) {
                const m = String(actArgs[0] || '').match(/label="([^"]+)"/);
                const targetLabel = m ? m[1] : null;
                const matches = (curSnap.elements || []).filter((e) => targetLabel && e.label === targetLabel && e.rect);
                if (matches.length >= 2) {
                  matches.sort((a, b) => (/底部/.test(textArg) && !/不要点底部/.test(textArg) ? b.rect.y - a.rect.y : a.rect.y - b.rect.y));
                  const chosen = matches[0];
                  const cx = String(Math.round(chosen.rect.x + chosen.rect.width / 2));
                  const cy = String(Math.round(chosen.rect.y + chosen.rect.height / 2));
                  write(`  ↻ 同名元素消歧：改用坐标 press ${cx} ${cy}\n`);
                  actCmd = 'press';
                  actArgs = [cx, cy];
                  actDesc = `press ${cx} ${cy}`;
                  actRes = await execStep(entry, cfg.agentDeviceBin, ['press', cx, cy, ...commonArgs], {
                    cwd: cfg.rootDir,
                    timeoutMs: stepTimeoutMs,
                  });
                }
              }
              if (actRes.code === 0) {
                if (cacheLookup) {
                  aiCache.set({
                    ...cacheLookup,
                    action: { command: actCmd, args: actArgs },
                    reason: plan.reason || '',
                  });
                  stepRecord.cachedAction = actDesc;
                  write(`  💾 已缓存 AI 定位（下次 0 token 回放）：${actDesc}\n`);
                }
                stepRecord.healNote = `${plan.reason || '已执行'} → ${actDesc}`;
                intentDone = true;
                break;
              }
              lastErr = firstFailingLine(actRes.stderr) || firstFailingLine(actRes.stdout) || `退出码 ${actRes.code}`;
              intentHistory.push({ action: actDesc, error: lastErr });
              write(`  ↻ AI 动作执行报错，反馈给 AI 换招重试：${lastErr}\n`);
            }
            if (!intentDone) throw new Error(lastErr || 'AI 意图执行失败');
            stepRecord.status = 'passed';
            stepRecord.durationMs = Date.now() - stepStarted;
          } else {
            const maxAttempts = 3;
            const assertHistory = [];
            let passedAssert = false;
            let lastReason = textArg;

            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
              if (entry.canceled || entry.timedOut) break;
              const curSnap =
                attempt === 1
                  ? snap
                  : await captureInspector(cfg, {
                      platform: req.platform,
                      device: req.device,
                      forAi: true,
                      skipSnapshot: true,
                      targetCache: resolvedTarget,
                      useNativeFastShot: useNativeSimctl,
                    });
              const verdict = await verifyAssertionStep(cfg, {
                assertion: textArg,
                elements: curSnap.elements,
                imageBase64: curSnap.image,
                attempt,
                maxAttempts,
                attemptHistory: assertHistory,
              });
              const status = verdict.status || (verdict.ok ? 'pass' : 'fail');
              lastReason = verdict.reason || textArg;

              if (status === 'pass' || verdict.ok === true || verdict.softPass === true) {
                passedAssert = true;
                stepRecord.healed = attempt > 1 || Boolean(verdict.softPass);
                stepRecord.healNote = verdict.softPass ? `AI 语义通过（${lastReason}）` : lastReason;
                break;
              }

              if (status === 'loading' && attempt < maxAttempts) {
                const waitMs = Math.min(Math.max(Number(verdict.waitMs) || 1800, 1000), 3000);
                write(`  ⏳ AI 检测到页面加载中（${lastReason}），等待 ${waitMs}ms 后重试（${attempt}/${maxAttempts}）…\n`);
                assertHistory.push({ action: `wait ${waitMs}`, error: '等待加载完成' });
                await new Promise((r) => setTimeout(r, waitMs));
                continue;
              }

              if (status === 'recoverable' && verdict.action?.command && attempt < maxAttempts) {
                const guarded = sanitizeAiAction(verdict.action, { elements: curSnap.elements });
                // 硬护栏：禁止断言裁判通过 back/home/open 等跨页面导航替测试“凑通过”
                if (['back', 'home', 'open'].includes(guarded.command)) {
                  lastReason = `当前页面已偏离预期（拒绝由断言代为执行 ${guarded.command} 导航）：${lastReason}`;
                  break;
                }
                const actDesc = `${guarded.command} ${guarded.args.join(' ')}`.trim();
                write(`  🤖 AI 接管修正断言现场：${actDesc}（${lastReason}）\n`);
                const fixRes = await execStep(entry, cfg.agentDeviceBin, [guarded.command, ...guarded.args, ...commonArgs], {
                  cwd: cfg.rootDir,
                  timeoutMs: 25000,
                });
                const fixErr = fixRes.code === 0 ? null : firstFailingLine(fixRes.stderr) || firstFailingLine(fixRes.stdout) || `退出码 ${fixRes.code}`;
                assertHistory.push({ action: actDesc, error: fixErr });
                await new Promise((r) => setTimeout(r, 1500));
                continue;
              }

              break;
            }

            stepRecord.durationMs = Date.now() - stepStarted;
            if (!passedAssert) {
              throw new Error(`AI 断言未通过：${lastReason}`);
            }
            stepRecord.status = 'passed';
            write(`  ✓ 第 ${i + 1}/${steps.length} 步（AI 断言通过）：${lastReason}（${stepRecord.durationMs}ms）\n`);
          }
          if (videoStartAt) stepRecord.videoEndOffsetMs = Math.max(stepRecord.videoOffsetMs || 0, Date.now() - videoStartAt);
          if (screenshotMode === 'all' || screenshotMode === 'key') {
            if (!isAssert) await settleBeforeShot(step.command);
            const shot = await captureShot(entry, cfg.agentDeviceBin, run, `${flowSlug}-${stepNo}-ai`, 'step', commonArgs, fastShotCtx);
            if (shot) stepRecord.screenshot = shot;
          }
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName: rel, step: { ...stepRecord }, totalSteps: steps.length });
          continue;
        } catch (err) {
          stepRecord.durationMs = Date.now() - stepStarted;
          if (screenshotMode !== 'none') {
            const failShot = await captureShot(entry, cfg.agentDeviceBin, run, `${flowSlug}-${stepNo}-warn`, 'failure', commonArgs);
            if (failShot) stepRecord.screenshot = failShot;
          }
          if (continueOnError) {
            stepRecord.status = 'warn';
            stepRecord.error = err.message;
            stepRecord.healNote = `非阻断告警（已继续后续步骤）：${err.message}`;
            write(`  ⚠ 第 ${i + 1}/${steps.length} 步告警（已继续）：${label}（${stepRecord.durationMs}ms）\n    ${err.message}\n`);
            stepResults.push(stepRecord);
            if (onStep) onStep({ caseName: rel, step: { ...stepRecord }, totalSteps: steps.length });
            continue;
          }
          stepRecord.status = 'failed';
          stepRecord.error = err.message;
          write(`  ✗ 第 ${i + 1}/${steps.length} 步失败：${label}（${stepRecord.durationMs}ms）\n    ${err.message}\n`);
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName: rel, step: { ...stepRecord }, totalSteps: steps.length });
          failure = { message: `第 ${i + 1} 步「${label}」失败: ${err.message}` };
          break;
        }
      }

      // ── 内置稳定性命令：reset-app <bundleId>（清空本地登录态与缓存） ──
      if (step.command === 'reset-app') {
        const targetApp = resolvedArgs[0] || flowAppId || '';
        try {
          await execStep(entry, cfg.agentDeviceBin, ['close', ...commonArgs], { cwd: cfg.rootDir, timeoutMs: 8000 }).catch(() => {});
          const r = await resetAppState(cfg, { appId: targetApp, platform: req.platform, device: req.device });
          stepRecord.status = 'passed';
          stepRecord.durationMs = Date.now() - stepStarted;
          stepRecord.healNote = r.detail;
          write(`  🧹 第 ${i + 1}/${steps.length} 步（reset-app）：${r.detail}（${stepRecord.durationMs}ms）\n`);
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });
          continue;
        } catch (err) {
          stepRecord.status = 'failed';
          stepRecord.error = err.message;
          stepRecord.durationMs = Date.now() - stepStarted;
          write(`  ✗ 第 ${i + 1}/${steps.length} 步失败：${label} — ${err.message}\n`);
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });
          failure = { message: `第 ${i + 1} 步「${label}」失败: ${err.message}` };
          break;
        }
      }

      // ── 内置稳定性命令：hook [GET|POST|PUT|DELETE] <url> [jsonBody]（数据复位钩子） ──
      if (step.command === 'hook') {
        try {
          let method = 'POST';
          let urlStr = resolvedArgs[0] || '';
          let bodyStr = resolvedArgs[1] || '';
          if (/^(GET|POST|PUT|PATCH|DELETE)$/i.test(urlStr)) {
            method = urlStr.toUpperCase();
            urlStr = resolvedArgs[1] || '';
            bodyStr = resolvedArgs.slice(2).join(' ').trim();
          } else {
            bodyStr = resolvedArgs.slice(1).join(' ').trim();
          }
          if (!/^https?:\/\//i.test(urlStr)) {
            throw new Error('hook 仅支持 http:// 或 https:// 接口地址');
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15000);
          try {
            const fetchOpts = { method, signal: controller.signal, headers: {} };
            if (bodyStr && method !== 'GET') {
              fetchOpts.headers['content-type'] = 'application/json';
              fetchOpts.body = bodyStr;
            }
            const hRes = await fetch(urlStr, fetchOpts);
            const hText = (await hRes.text()).slice(0, 200);
            if (!hRes.ok) throw new Error(`HTTP ${hRes.status}: ${hText || '请求失败'}`);
            stepRecord.status = 'passed';
            stepRecord.durationMs = Date.now() - stepStarted;
            stepRecord.healNote = `Hook ${method} ${hRes.status}${hText ? ` · ${hText.slice(0, 60)}` : ''}`;
            write(`  🪝 第 ${i + 1}/${steps.length} 步（hook）：${method} ${urlStr} → ${hRes.status}（${stepRecord.durationMs}ms）\n`);
          } finally {
            clearTimeout(timer);
          }
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });
          continue;
        } catch (err) {
          stepRecord.status = 'failed';
          stepRecord.error = err.message;
          stepRecord.durationMs = Date.now() - stepStarted;
          write(`  ✗ 第 ${i + 1}/${steps.length} 步失败：${label} — ${err.message}\n`);
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });
          failure = { message: `第 ${i + 1} 步「${label}」失败: ${err.message}` };
          break;
        }
      }

      // 解析扩展参数：--nth N、--scroll [N]、--expect <selector>、--expect-gone
      let execArgs = [...resolvedArgs];
      let nthIndex = 1;
      const nthPos = execArgs.indexOf('--nth');
      if (nthPos !== -1 && execArgs[nthPos + 1]) {
        nthIndex = Math.max(Number(execArgs[nthPos + 1]) || 1, 1);
        execArgs.splice(nthPos, 2);
      }
      let maxScrolls = 0;
      const scrollPos = execArgs.indexOf('--scroll');
      if (scrollPos !== -1) {
        if (execArgs[scrollPos + 1] && /^\d+$/.test(execArgs[scrollPos + 1])) {
          maxScrolls = Math.min(Math.max(Number(execArgs[scrollPos + 1]), 1), 6);
          execArgs.splice(scrollPos, 2);
        } else {
          maxScrolls = 3;
          execArgs.splice(scrollPos, 1);
        }
      }
      let expectSelector = null;
      const expPos = execArgs.indexOf('--expect');
      if (expPos !== -1 && execArgs[expPos + 1]) {
        expectSelector = execArgs[expPos + 1];
        execArgs.splice(expPos, 2);
      }
      let expectGone = false;
      const expGonePos = execArgs.indexOf('--expect-gone');
      if (expGonePos !== -1) {
        expectGone = true;
        execArgs.splice(expGonePos, 1);
      }
      const prevStepCmd = stepResults.length ? stepResults[stepResults.length - 1].command : null;
      const prevWasInput = prevStepCmd === 'fill' || prevStepCmd === 'type';
      if (AUTO_RETRY_COMMANDS.has(step.command) && execArgs[0] && /^(?:label|text)\s*~=\s*"[^"]+"$/i.test(execArgs[0])) {
        const snap = await captureInspector(cfg, { platform: req.platform, device: req.device, forAi: false }).catch(() => null);
        const dyn = snap ? matchDynamicSelector(execArgs[0], snap.elements, { nth: nthIndex }) : null;
        if (dyn) {
          write(`  🎯 动态选择器命中（第 ${nthIndex} 项）：${execArgs[0]} → ${dyn.args.join(' ')}（${dyn.matchedLabel}）\n`);
          execArgs = [...dyn.args, ...execArgs.slice(1)];
        }
      }

      const framesLookSame = (a, b) => {
        if (!a || !b || a.length < 200 || b.length < 200) return false;
        const lenRatio = Math.abs(a.length - b.length) / Math.max(a.length, 1);
        if (lenRatio > 0.02) return false;
        let diff = 0;
        const step = Math.max(1, Math.floor(Math.min(a.length, b.length) / 64));
        for (let k = 0; k < 64; k += 1) {
          if (Math.abs(a[k * step] - b[k * step]) > 8) diff += 1;
        }
        return diff <= 4;
      };

      const runWithRunnerRecovery = async (argsToRun) => {
        const isIosBack = step.command === 'back' && req.platform === 'ios' && useNativeSimctl && !argsToRun.length;
        // iOS 模拟器极速返回：先走无 AX 树扫描的坐标左侧边缘右滑（~250ms），对比帧若被 H5 吞掉则补点左上角返回箭头，均未生效再降级 agent-device back
        // 彻底避开大篇幅 H5/WKWebView 下 `agent-device back` 触发 XCUITest 全树扫描卡死 9~13s 的问题
        if (isIosBack) {
          const beforeBack = await captureFastFrame(cfg, { platform: req.platform, device: req.device, targetCache: resolvedTarget }).catch(() => null);
          if (beforeBack?.buffer) {
            const isIpad = /ipad/i.test(String(req.device || resolvedTarget?.device || ''));
            const bx = isIpad ? '40' : '28';
            const by = isIpad ? '62' : '80';

            const tryEdgeSwipe = async () => {
              const swipeRes = await execStep(
                entry,
                cfg.agentDeviceBin,
                ['swipe', '8', '420', '320', '420', '--no-post-gesture-stabilization', ...commonArgs],
                { cwd: cfg.rootDir, timeoutMs: 6000 },
              );
              if (swipeRes.code === 0 && !entry.canceled && !entry.timedOut) {
                await new Promise((ok) => setTimeout(ok, 240));
                const afterSwipe = await captureFastFrame(cfg, { platform: req.platform, device: req.device, targetCache: resolvedTarget }).catch(() => null);
                if (afterSwipe?.buffer && !framesLookSame(beforeBack.buffer, afterSwipe.buffer)) {
                  return swipeRes;
                }
              }
              return null;
            };

            const tryTopLeftTap = async () => {
              if (entry.canceled || entry.timedOut) return null;
              const tapBack = await execStep(entry, cfg.agentDeviceBin, ['press', bx, by, ...commonArgs], {
                cwd: cfg.rootDir,
                timeoutMs: 6000,
              });
              if (tapBack.code === 0) {
                await new Promise((ok) => setTimeout(ok, 240));
                const afterTap = await captureFastFrame(cfg, { platform: req.platform, device: req.device, targetCache: resolvedTarget }).catch(() => null);
                if (afterTap?.buffer && !framesLookSame(beforeBack.buffer, afterTap.buffer)) {
                  return tapBack;
                }
              }
              return null;
            };

            if (preferTapBack) {
              const tapped = await tryTopLeftTap();
              if (tapped) return tapped;
              const swiped = await tryEdgeSwipe();
              if (swiped) return swiped;
            } else {
              const swiped = await tryEdgeSwipe();
              if (swiped) return swiped;
              const tapped = await tryTopLeftTap();
              if (tapped) {
                preferTapBack = true;
                return tapped;
              }
            }
          }
        }

        const effectiveArgs =
          useNativeSimctl &&
          step.command === 'open' &&
          steps[i + 1]?.command === 'wait' &&
          !argsToRun.includes('--no-post-gesture-stabilization')
            ? [...argsToRun, '--no-post-gesture-stabilization']
            : argsToRun;

        let r = await execStep(entry, cfg.agentDeviceBin, [step.command, ...effectiveArgs, ...commonArgs], {
          cwd: cfg.rootDir,
          timeoutMs: stepTimeoutMs,
        });
        // iOS Runner 偶发卡在上一条重型 snapshot：自动退避等待最多 2 次，避免整条用例被误杀
        for (let w = 0; w < 2 && r.code !== 0 && !entry.canceled && !entry.timedOut; w += 1) {
          if (!/still finishing a previous command/i.test(`${r.stderr}\n${r.stdout}`)) break;
          write(`  ⏳ iOS Runner 正在消化上一条指令，等待 2.5s 自动重试 (${w + 1}/2)…\n`);
          await new Promise((ok) => setTimeout(ok, 2500));
          r = await execStep(entry, cfg.agentDeviceBin, [step.command, ...effectiveArgs, ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: stepTimeoutMs,
          });
        }
        return r;
      };

      let res = await runWithRunnerRecovery(execArgs);

      // 稳定性底盘：
      // 1) fill 遇到 TEXT_INPUT_COMMIT_NOT_OBSERVED（Flutter 键盘弹出慢导致丢字）时，自动带 --delay-ms 80 重试一次
      // 2) Smart Auto-Wait（Playwright 风格智能轮询）：元素未出现时持续轮询至多 autoWaitMs，期间自动触发 0-token 弹窗看门狗与动态数据漂移兜底
      const firstErrOut = `${res.stderr}\n${res.stdout}`;
      if (
        res.code !== 0 &&
        step.command === 'fill' &&
        !entry.canceled &&
        !entry.timedOut &&
        /TEXT_INPUT_COMMIT_NOT_OBSERVED/i.test(firstErrOut) &&
        !execArgs.includes('--delay-ms')
      ) {
        write(`  ↻ 第 ${i + 1} 步输入未确认落盘，带 --delay-ms 80 重试：${label}\n`);
        await new Promise((r) => setTimeout(r, 500));
        res = await runWithRunnerRecovery([...execArgs, '--delay-ms', '80']);
      } else if (
        res.code !== 0 &&
        AUTO_RETRY_COMMANDS.has(step.command) &&
        !entry.canceled &&
        !entry.timedOut &&
        /did not match|not found|timed out|not hittable/i.test(firstErrOut)
      ) {
        const autoWaitMs =
          process.env.DEVICE_QA_AUTO_WAIT_MS !== undefined ? Number(process.env.DEVICE_QA_AUTO_WAIT_MS) : 5000;
        const deadline = Date.now() + Math.max(autoWaitMs, 0);
        let fastPopupTried = false;
        let pollTurn = 0;

        while (res.code !== 0 && Date.now() < deadline && !entry.canceled && !entry.timedOut) {
          pollTurn += 1;
          await new Promise((r) => setTimeout(r, 650));
          if (entry.canceled || entry.timedOut) break;

          // 第 2 轮仍未命中时，先 0-token 极速清理常见干扰弹窗（内置 + 系统权限 + 项目自进化白名单）
          if (pollTurn === 2 && !fastPopupTried && req.popupGuard !== false) {
            fastPopupTried = true;
            const popRes = await execStep(entry, cfg.agentDeviceBin, ['press', popupSelector, ...commonArgs], {
              cwd: cfg.rootDir,
              timeoutMs: 3000,
            });
            if (popRes.code === 0) {
              write(`  🛡️ 本地弹窗看门狗已清理干扰弹窗（0 token），立即重试：${label}\n`);
              await new Promise((r) => setTimeout(r, 400));
            }
          }

          res = await runWithRunnerRecovery(execArgs);
        }

        // 刚执行过 fill/type 输入后紧接着 press 找不到按钮（极易被软键盘遮挡）：先自动收起键盘再试一次！
        if (res.code !== 0 && prevWasInput && ['press', 'click', 'longpress'].includes(step.command) && !entry.canceled && !entry.timedOut) {
          const kbRes = await execStep(entry, cfg.agentDeviceBin, ['keyboard', 'dismiss', ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: 3000,
          }).catch(() => ({ code: 1 }));
          if (kbRes.code === 0) {
            write(`  ⌨️ 已自动收起遮挡键盘，重试：${label}\n`);
            await new Promise((r) => setTimeout(r, 350));
            res = await runWithRunnerRecovery(execArgs);
          }
        }

        // 若带 --scroll 参数，自动向下滑屏边滑边找（最多 maxScrolls 屏，专治小屏视口外按钮）
        if (res.code !== 0 && maxScrolls > 0 && !entry.canceled && !entry.timedOut) {
          for (let sc = 1; sc <= maxScrolls && res.code !== 0 && !entry.canceled && !entry.timedOut; sc += 1) {
            write(`  📜 当前屏未找到目标，自动向下滚屏寻靶 (${sc}/${maxScrolls})…\n`);
            await execStep(entry, cfg.agentDeviceBin, ['scroll', 'down', ...commonArgs], {
              cwd: cfg.rootDir,
              timeoutMs: 6000,
            }).catch(() => {});
            await new Promise((r) => setTimeout(r, 450));
            res = await runWithRunnerRecovery(execArgs);
          }
        }

        // 若精确 label 仍未命中，0-token 自动尝试「动态数据漂移模糊匹配」（如 数学(3/10) → 数学(4/10)）
        if (res.code !== 0 && execArgs[0] && /^(?:label|text)\s*=\s*"[^"]+"$/i.test(execArgs[0]) && !entry.canceled && !entry.timedOut) {
          const snap = await captureInspector(cfg, { platform: req.platform, device: req.device, forAi: false }).catch(() => null);
          const drift = snap ? matchDynamicSelector(execArgs[0], snap.elements, { nth: nthIndex, allowDrift: true }) : null;
          if (drift) {
            write(`  ↻ ${drift.reason}：${execArgs[0]} → ${drift.args.join(' ')}（${drift.matchedLabel}）\n`);
            const driftArgs = [...drift.args, ...execArgs.slice(1)];
            const driftRes = await runWithRunnerRecovery(driftArgs);
            if (driftRes.code === 0) {
              res = driftRes;
              stepRecord.healed = true;
              stepRecord.healNote = `${drift.reason} → ${drift.matchedLabel}`;
            }
          }
        }
      }

      // 点击生效后置校验与补点（专治动画/防抖吃点击）：--expect <selector> / --expect-gone
      if (res.code === 0 && ['press', 'click'].includes(step.command) && (expectSelector || expectGone) && !entry.canceled && !entry.timedOut) {
        await new Promise((r) => setTimeout(r, 400));
        if (expectSelector) {
          const checkRes = await execStep(entry, cfg.agentDeviceBin, ['wait', expectSelector, '2500', ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: 6000,
          });
          if (checkRes.code !== 0) {
            write(`  ↻ 点击后未观察到预期元素 ${expectSelector}，疑似点击被吃掉，自动补点一次…\n`);
            await runWithRunnerRecovery(execArgs);
            const recheck = await execStep(entry, cfg.agentDeviceBin, ['wait', expectSelector, '3000', ...commonArgs], {
              cwd: cfg.rootDir,
              timeoutMs: 6000,
            });
            if (recheck.code === 0) {
              stepRecord.healed = true;
              stepRecord.healNote = `点击后补点生效（确认出现 ${expectSelector}）`;
            } else {
              res = recheck;
            }
          }
        } else if (expectGone && execArgs[0] && /^(?:label|id|text)=/i.test(execArgs[0])) {
          const stillThere = await execStep(entry, cfg.agentDeviceBin, ['wait', execArgs[0], '800', ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: 3000,
          });
          if (stillThere.code === 0) {
            write(`  ↻ 点击后原元素 ${execArgs[0]} 仍在画面中，自动补点一次…\n`);
            await runWithRunnerRecovery(execArgs);
            stepRecord.healed = true;
            stepRecord.healNote = `点击后原元素未消失，已自动补点`;
          }
        }
      }

      const cost = Date.now() - stepStarted;
      stepRecord.durationMs = cost;

      if (res.code !== 0) {
        let detail = firstFailingLine(res.stderr) || firstFailingLine(res.stdout) || (res.spawnError ? res.spawnError.message : `退出码 ${res.code}`);
        let healed = false;

        // Flutter/WebView 下 `back` 侧滑手势常被全屏 WebView 吞掉：优先自动补点返回按钮（label="返回"/左上角导航返回箭头）
        if (step.command === 'back' && !entry.canceled && !entry.timedOut) {
          write(`  ↻ back 侧滑未生效，尝试自动点击页面返回按钮…\n`);
          let backRes = await execStep(entry, cfg.agentDeviceBin, ['press', 'label="返回" || label="Back" || label="关闭"', ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: 6000,
          });
          if (backRes.code !== 0 && req.platform === 'ios') {
            // 兜底点击 iOS 顶部导航栏左上角返回箭头区域（iPad 无灵动岛 y≈54，iPhone 刘海/灵动岛 y≈80）
            const backY = /ipad/i.test(String(req.device || '')) ? '54' : '80';
            backRes = await execStep(entry, cfg.agentDeviceBin, ['press', '26', backY, ...commonArgs], {
              cwd: cfg.rootDir,
              timeoutMs: 6000,
            });
          }
          if (backRes.code === 0) {
            healed = true;
            stepRecord.healed = true;
            stepRecord.healNote = 'WebView 拦截侧滑返回，已自动点击左上角返回按钮';
            stepRecord.durationMs = Date.now() - stepStarted;
            write(`  ✓ 第 ${i + 1}/${steps.length} 步：已通过左上角返回按钮退出当前页（${stepRecord.durationMs}ms）\n`);
          }
        }

        // ── 崩溃哨兵熔断：先检查 App 是否刚发生闪退，避免无意义重试或 AI 误修 ──
        let crashDetected = false;
        if (!healed && step.command !== 'close' && !entry.canceled && !entry.timedOut) {
          const crashInfo = await checkRecentCrash({ sinceMs: caseStartedAt - 2000, appName: flowAppId || '' }).catch(() => null);
          if (crashInfo?.crashed) {
            crashDetected = true;
            detail = `💥 App 闪退熔断：${crashInfo.summary || crashInfo.process || '检测到最新崩溃日志'}`;
            stepRecord.error = detail;
            write(`  💥 检测到 App 闪退，已触发熔断跳过重试与自愈：${crashInfo.summary || crashInfo.file || ''}\n`);
          }
        }

        // 基础设施级错误（设备不存在/无会话）直接跳过 AI 自愈，避免白等
        const isInfraError = crashDetected || /DEVICE_NOT_FOUND|SESSION_NOT_FOUND|SPAWN_FAILED|AMBIGUOUS_MATCH/i.test(detail);

        // ── 失败时唤醒 AI 自愈（优先 Chat API，未配置则自动走全局 Agent CLI） ─────────
        if (!healed && aiEnabled && !isInfraError && step.command !== 'close' && healsUsed < maxHeals && !entry.canceled && !entry.timedOut) {
          healsUsed += 1;
          write(`  🤖 第 ${i + 1} 步失败，唤醒 ${hasChatAi ? 'AI' : '全局 Agent CLI'} 分析现场（${healsUsed}/${maxHeals}）…\n`);
          try {
            const snap = await captureInspector(cfg, { platform: req.platform, device: req.device, forAi: hasChatAi });
            let plan;
            if (hasChatAi) {
              plan = await healFailedStep(cfg, {
                flowName: rel,
                step: { ...stepRecord, raw: step.raw },
                error: detail,
                previousSteps: stepResults.map((s) => s.label),
                elements: snap.elements,
                imageBase64: snap.image,
                appKnowledge: appKnowledgeText,
              });
            } else {
              const cliRes = await runAgentCliSingleHeal({
                cfg,
                failedStep: step.raw || label,
                errorText: detail,
                snapshot: JSON.stringify((snap.elements || []).slice(0, 60)),
                projectContext: appKnowledgeText,
              });
              plan = cliRes.ok
                ? {
                    ...cliRes.plan,
                    kind: cliRes.plan?.kind === 'replace_selector' ? 'selector_drift' : cliRes.plan?.kind,
                    recoveryActions: cliRes.plan?.actions || cliRes.plan?.recoveryActions,
                    suggestedLine: cliRes.plan?.newLine || cliRes.plan?.suggestedLine,
                  }
                : { kind: 'abort', diagnosis: cliRes.error || 'Agent CLI 自愈未返回方案' };
            }
            write(`  🤖 AI 诊断 [${plan.kind || 'unknown'}]：${plan.diagnosis || '无说明'}\n`);

            const retryOriginalWithWait = async () => {
              const autoWaitMs =
                process.env.DEVICE_QA_AUTO_WAIT_MS !== undefined ? Number(process.env.DEVICE_QA_AUTO_WAIT_MS) : 5000;
              // 关完弹窗后先给页面 600ms 启动过渡，再在窗口内轮询等待「内容加载中…」渲染完毕
              if (autoWaitMs > 0 && !entry.canceled && !entry.timedOut) {
                await new Promise((r) => setTimeout(r, 600));
              }
              let r = await runWithRunnerRecovery(execArgs);
              const deadline = Date.now() + Math.max(autoWaitMs, 0);
              while (r.code !== 0 && Date.now() < deadline && !entry.canceled && !entry.timedOut) {
                if (!/did not match|not found|timed out|not hittable/i.test(`${r.stderr}\n${r.stdout}`)) break;
                await new Promise((ok) => setTimeout(ok, 650));
                if (entry.canceled || entry.timedOut) break;
                r = await runWithRunnerRecovery(execArgs);
              }
              return r;
            };

            if (plan.kind === 'popup' && plan.action?.command) {
              const guarded = sanitizeAiAction(plan.action, { elements: snap.elements });
              const actArgs = guarded.args;
              write(`  🤖 AI 清理弹窗：${guarded.command} ${actArgs.join(' ')}\n`);
              const dismissRes = await execStep(entry, cfg.agentDeviceBin, [guarded.command, ...actArgs, ...commonArgs], {
                cwd: cfg.rootDir,
                timeoutMs: 25000,
              });
              if (dismissRes.code === 0) {
                write(`  ↻ 弹窗已关，轮询等待页面稳定并重试第 ${i + 1} 步：${label}\n`);
                const retryRes = await retryOriginalWithWait();
                if (retryRes.code === 0) {
                  healed = true;
                  stepRecord.healed = true;
                  stepRecord.healNote = `AI 清除干扰弹窗（${plan.diagnosis || ''}）后重试通过`;
                  stepRecord.durationMs = Date.now() - stepStarted;
                  const mLabel = String(plan.dismissLabel || '').trim() || (actArgs.join(' ').match(/label\s*=\s*"([^"]+)"/i)?.[1] || '');
                  recordEvolution(
                    plan.learnedNote || `弹窗「${plan.diagnosis || '干扰弹窗'}」可通过 ${guarded.command} ${actArgs.join(' ')} 关闭`,
                    'popup',
                    mLabel || null,
                  );
                }
              }
            } else if (plan.kind === 'recover_and_retry' && Array.isArray(plan.recoveryActions) && plan.recoveryActions.length) {
              const recList = plan.recoveryActions.slice(0, 4);
              write(`  🧭 AI 按知识库执行 ${recList.length} 步现场恢复后再重试原步骤…\n`);
              let allRecovered = true;
              const executedLabels = [];
              for (let rIdx = 0; rIdx < recList.length; rIdx += 1) {
                if (entry.canceled || entry.timedOut) {
                  allRecovered = false;
                  break;
                }
                const guarded = sanitizeAiAction(recList[rIdx], { elements: snap.elements });
                if (!guarded?.command) continue;
                const recDesc = `${guarded.command} ${guarded.args.join(' ')}`.trim();
                write(`    ↳ 恢复 (${rIdx + 1}/${recList.length})：${recDesc}\n`);
                const recRes = await execStep(entry, cfg.agentDeviceBin, [guarded.command, ...guarded.args, ...commonArgs], {
                  cwd: cfg.rootDir,
                  timeoutMs: 25000,
                });
                if (recRes.code !== 0) {
                  allRecovered = false;
                  write(`    ✗ 恢复步骤失败：${firstFailingLine(recRes.stderr) || firstFailingLine(recRes.stdout) || `退出码 ${recRes.code}`}\n`);
                  break;
                }
                executedLabels.push(recDesc);
                await new Promise((r) => setTimeout(r, 400));
              }
              if (allRecovered && executedLabels.length) {
                write(`  ↻ 现场已恢复，轮询等待并重试原本失败的第 ${i + 1} 步：${label}\n`);
                const retryRes = await retryOriginalWithWait();
                if (retryRes.code === 0) {
                  healed = true;
                  stepRecord.healed = true;
                  stepRecord.healNote = `AI 恢复现场（${executedLabels.join(' → ')}）后重试原步骤通过`;
                  stepRecord.durationMs = Date.now() - stepStarted;
                  recordEvolution(plan.learnedNote || `失败「${label}」时可通过 ${executedLabels.join(' → ')} 恢复现场`, 'recovery');
                } else {
                  detail = `${detail} | 恢复现场后重试仍失败：${firstFailingLine(retryRes.stderr) || firstFailingLine(retryRes.stdout) || `退出码 ${retryRes.code}`}`;
                }
              }
            } else if (plan.kind === 'selector_drift' && plan.action?.command) {
              const guarded = sanitizeAiAction(plan.action, {
                originalCommand: step.command,
                originalArgs: resolvedArgs,
                elements: snap.elements,
              });
              const safeCmd = guarded.command;
              const actArgs = guarded.args;
              write(`  🤖 AI 替代执行：${safeCmd} ${actArgs.join(' ')}\n`);
              const altRes = await execStep(entry, cfg.agentDeviceBin, [safeCmd, ...actArgs, ...commonArgs], {
                cwd: cfg.rootDir,
                timeoutMs: stepTimeoutMs,
              });
              if (altRes.code === 0) {
                healed = true;
                stepRecord.healed = true;
                stepRecord.healNote = `AI 修复选择器（${plan.diagnosis || ''}）`;
                stepRecord.durationMs = Date.now() - stepStarted;
                // 记住本次流程里的选择器漂移映射，后续步骤（如紧接着的 press）自动沿用新选择器
                const fromSel = plan.selectorMap?.from || resolvedArgs[0];
                const toSel = plan.selectorMap?.to || actArgs[0];
                if (fromSel && toSel && fromSel !== toSel) {
                  selectorReplacements.set(fromSel, toSel);
                }
                if (plan.suggestedLine) {
                  suggestions.push({
                    flow: rel,
                    line: step.line,
                    oldLine: step.raw,
                    newLine: String(plan.suggestedLine),
                    reason: plan.diagnosis || '选择器漂移',
                  });
                }
              }
            } else if (plan.kind === 'skip_non_blocking' && !['fill', 'type', 'press', 'click'].includes(step.command)) {
              healed = true;
              stepRecord.status = 'warn';
              stepRecord.healed = true;
              stepRecord.healNote = `AI 判定非阻断（已记录告警并继续）：${plan.diagnosis || ''}`;
              stepRecord.error = plan.diagnosis || detail;
              stepRecord.durationMs = Date.now() - stepStarted;
              write(`  ⚠ 第 ${i + 1}/${steps.length} 步非阻断告警（继续执行）：${plan.diagnosis || detail}\n`);
            } else if (plan.diagnosis) {
              stepRecord.aiDiagnosis = plan.diagnosis;
              detail = `${detail} | AI 诊断：${plan.diagnosis}`;
            }
          } catch (healErr) {
            write(`  ⚠ AI 自愈调用失败：${healErr.message}\n`);
          }
        }

        if (!healed) {
          if (screenshotMode !== 'none') {
            const failShot = await captureShot(entry, cfg.agentDeviceBin, run, `${flowSlug}-${stepNo}-fail`, 'failure', commonArgs, fastShotCtx);
            if (failShot) stepRecord.screenshot = failShot;
          }
          if (continueOnError && step.command !== 'open' && step.command !== 'close') {
            stepRecord.status = 'warn';
            stepRecord.error = detail;
            stepRecord.healNote = '失败继续模式：已记录异常截图并继续后续步骤';
            write(`  ⚠ 第 ${i + 1}/${steps.length} 步异常（已记录并继续）：${label}（${stepRecord.durationMs}ms）\n    ${detail}\n`);
            stepResults.push(stepRecord);
            if (onStep) onStep({ caseName: rel, step: { ...stepRecord }, totalSteps: steps.length });
            continue;
          }
          stepRecord.status = 'failed';
          stepRecord.error = detail;
          write(`  ✗ 第 ${i + 1}/${steps.length} 步 (L${step.line}) 失败：${label}（${stepRecord.durationMs}ms）\n    ${detail}\n`);
          stepResults.push(stepRecord);
          if (onStep) onStep({ caseName: rel, step: { ...stepRecord }, totalSteps: steps.length });
          failure = { message: `第 ${i + 1} 步 (L${step.line})「${label}」失败: ${detail}` };
          break;
        }
      }

      if (stepRecord.status !== 'warn') {
        stepRecord.status = 'passed';
        write(`  ✓ 第 ${i + 1}/${steps.length} 步 (L${step.line})：${label}（${cost}ms）\n`);
      }

      // open 成功后开启录屏
      if (step.command === 'open' && recordVideo && !recordingActive) {
        await startRecording();
        stepRecord.videoOffsetMs = 0;
      }

      if (videoStartAt) {
        stepRecord.videoEndOffsetMs = Math.max(stepRecord.videoOffsetMs || 0, Date.now() - videoStartAt);
      }

      // 关键步骤 / 全量截图（截图前等待转场动画稳定，避免截到点击前的旧画面）
      const shouldShoot =
        step.command !== 'close' &&
        step.command !== 'screenshot' &&
        (screenshotMode === 'all' || (screenshotMode === 'key' && KEY_SCREENSHOT_COMMANDS.has(step.command)));
      if (shouldShoot) {
        await settleBeforeShot(step.command);
        const shot = await captureShot(
          entry,
          cfg.agentDeviceBin,
          run,
          `${flowSlug}-${stepNo}-${step.command}`,
          'step',
          commonArgs,
          fastShotCtx,
        );
        if (shot) stepRecord.screenshot = shot;
      }

      stepResults.push(stepRecord);
      if (onStep) onStep({ caseName, step: { ...stepRecord }, totalSteps: steps.length });
      if (step.command === 'open' && stepRecord.status === 'passed' && steps[i + 1]?.command !== 'wait' && !entry.canceled && !entry.timedOut) {
        await waitForUiSettled(cfg, { platform: req.platform, device: req.device, targetCache: resolvedTarget, maxWaitMs: 900 });
      }
      if (step.command === 'close') closed = true;
    }
    steps = origStepsRef;

    await stopRecording();

    // 脚本没走到 close 时补一次尽力而为的收尾
    if (!closed) {
      await execStep(entry, cfg.agentDeviceBin, ['close', ...commonArgs], {
        cwd: cfg.rootDir,
        timeoutMs: 15000,
      });
      write('  · 已尝试关闭残留会话\n');
    }

    // 若开启了 continueOnError 但存在关键交互步骤异常（如 fill/type/press 失败），绝不能伪装成 passed（杜绝假绿）
    const failedWarnSteps = stepResults.filter(
      (s) => s.status === 'warn' && ['fill', 'type', 'press', 'click', 'ai', 'ai-assert'].includes(s.command),
    );
    if (!failure && failedWarnSteps.length) {
      failure = {
        message: `存在 ${failedWarnSteps.length} 个核心步骤执行异常（首项：第 ${failedWarnSteps[0].index} 步「${failedWarnSteps[0].label}」：${failedWarnSteps[0].error || '未通过'}）`,
      };
    }

    const passed = !failure;
    let finalVideo = videoRelPath && fs.existsSync(path.join(run.artifactsDir, videoRelPath)) ? videoRelPath : null;
    if (finalVideo && passed && !keepVideoOnPass) {
      try {
        fs.unlinkSync(path.join(run.artifactsDir, finalVideo));
        write(`  · 用例通过，已按策略清理视频 ${finalVideo}\n`);
        finalVideo = null;
      } catch {
        /* 清理失败不影响结论 */
      }
    }

    finalCase = {
      name: caseName,
      flow: rel,
      status: failure ? (failure.skipped ? 'skipped' : 'failed') : 'passed',
      durationMs: Date.now() - caseStartedAt,
      message: failure ? failure.message : null,
      video: finalVideo,
      attempts: attempt,
      flaky: passed && attempt > 1,
      datasetIndex: datasetRows.length > 1 ? dataIdx + 1 : null,
      steps: stepResults,
    };

    if (passed || failure?.skipped || entry.canceled || entry.timedOut) {
      if (passed && attempt > 1) {
        write(`  ⚡ 用例在第 ${attempt} 次尝试通过（已标记为 Flaky 波动用例）\n`);
      }
      break;
    }

    if (attempt <= maxRetries) {
      write(`  ↻ 用例失败，准备自动重试（第 ${attempt + 1}/${maxRetries + 1} 次）…\n`);
      await new Promise((r) => setTimeout(r, 800));
    }
      } // end attempt loop

      if (finalCase) cases.push(finalCase);
    } // end datasetRows loop
    } // end flowPaths loop
  } // end repeatCount loop

  writeJUnit(run.junitPath, cases);
  return { cases, suggestions, failed: cases.some((c) => c.status === 'failed') };
}
