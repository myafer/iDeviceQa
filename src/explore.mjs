import crypto from 'node:crypto';
import { isAiConfigured, planExploreStep } from './ai.mjs';
import { captureInspector, inferLogicalSize } from './inspector.mjs';
import { captureFastFrame } from './stream.mjs';
import { execStep, sanitizeAiAction } from './steps.mjs';
import { formatActionLine } from './ai-cache.mjs';
import { auditAccessibility, checkRecentCrash } from './diagnostics.mjs';
import { formatKnowledgeForPrompt } from './knowledge.mjs';

export const EXPLORE_PERSONAS = {
  standard: {
    id: 'standard',
    name: '标准新用户',
    profile: '第一次打开 App 的普通用户，按直觉寻找核心功能，遇到文案不清、按钮没反应或异常弹窗会立刻反馈',
  },
  impatient: {
    id: 'impatient',
    name: '极速跳过党（21岁学生）',
    profile: '不看长说明、点击很快、跳过一切可选引导，专门暴露动画未完成、连点防抖不足与状态不同步 Bug',
  },
  senior: {
    id: 'senior',
    name: '大字号长辈（68岁）',
    profile: '视力偏弱、缺乏耐心，特别关注按钮太小点不准、文字被截断重叠、深色/浅色对比度不清、术语难懂',
  },
  layout_critic: {
    id: 'layout_critic',
    name: 'UI/布局挑刺专家',
    profile: '专门检查边缘遮挡（刘海/导航栏/键盘挡按钮）、文本溢出、空状态缺省页、无障碍缺失与主题配色异常',
  },
};

function buildFindingsMarkdown({ goal, persona, findings = [], steps = [] }) {
  const sevIcon = { blocker: '🔴 Blocker', major: '🟠 Major', minor: '🟡 Minor', cosmetic: '⚪ Cosmetic' };
  const lines = [
    `# AI 盲测缺陷报告`,
    ``,
    `- **探索目标**：${goal}`,
    persona ? `- **测试画像**：${persona.name}（${persona.profile}）` : '',
    `- **发现问题**：${findings.length} 个 · **执行步数**：${steps.length} 步`,
    ``,
  ].filter(Boolean);

  if (!findings.length) {
    lines.push(`> 未发现明显阻断性或视觉缺陷。`);
  } else {
    findings.forEach((f, idx) => {
      lines.push(`## ${idx + 1}. [${sevIcon[f.severity] || f.severity}] ${f.title}`);
      if (f.step) lines.push(`- **发现于步骤**：第 #${f.step} 步（\`${f.stepLine || ''}\`）`);
      if (f.actual) lines.push(`- **实际表现**：${f.actual}`);
      if (f.expected) lines.push(`- **预期表现**：${f.expected}`);
      lines.push('');
    });
  }

  const okSteps = steps.filter((s) => s.ok && s.command !== 'done' && s.command !== 'guidance');
  if (okSteps.length) {
    lines.push(`## 复现轨迹`);
    okSteps.forEach((s, i) => lines.push(`${i + 1}. \`${s.line}\`${s.thought ? ` — ${s.thought}` : ''}`));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * 将探索时执行的单步动作转换为「跨设备可移植」的 .ad 脚本行（彻底消灭硬编码死坐标）：
 * 1. 若动作本身就是语义选择器（label="..." / id="..."）或非坐标命令（open/wait/back/scroll），直接保留；
 * 2. 若动作是坐标点击/输入（press x y / fill x y "text"）：
 *    a) 先反查当前控件树，如果该坐标命中唯一带 label/id 的控件，自动升级为语义选择器；
 *    b) 否则转为跨设备通用的自然语言语义步骤 `ai "..."`（避免换一台屏幕尺寸不同的设备全挂）。
 */
export function portableScriptLine({ command, args = [], intent = '', thought = '', elements = [] }) {
  const isCoordCmd = ['press', 'click', 'longpress', 'fill'].includes(command);
  const isCoordArgs =
    isCoordCmd &&
    args.length >= 2 &&
    /^\d+(?:\.\d+)?$/.test(String(args[0])) &&
    /^\d+(?:\.\d+)?$/.test(String(args[1]));

  if (!isCoordArgs) {
    return formatActionLine({ command, args });
  }

  const x = Number(args[0]);
  const y = Number(args[1]);
  const extraArgs = args.slice(2);

  // 1) 反查控件树：找包含 (x, y) 且面积最小的带唯一 selector 的控件
  const hits = (elements || [])
    .filter(
      (e) =>
        e?.selector &&
        e.rect &&
        x >= e.rect.x - 4 &&
        x <= e.rect.x + e.rect.width + 4 &&
        y >= e.rect.y - 4 &&
        y <= e.rect.y + e.rect.height + 4,
    )
    .sort((a, b) => a.rect.width * a.rect.height - b.rect.width * b.rect.height);

  if (hits.length) {
    const chosen = hits[0];
    const sameSelectorCount = (elements || []).filter((e) => e?.selector === chosen.selector).length;
    if (sameSelectorCount === 1) {
      return formatActionLine({ command, args: [chosen.selector, ...extraArgs] });
    }
  }

  // 2) 无唯一控件选择器时，固化为跨设备语义步骤 ai "..."（绝不写死单一设备的像素坐标）
  let desc = String(intent || '').trim();
  if (!desc) {
    const cleanThought = String(thought || '')
      .replace(/^[^，。；]*?(?:需要|先|再|尝试|准备)?/, '')
      .trim();
    if (command === 'fill' && extraArgs[0]) {
      desc = `在对应输入框中输入 "${extraArgs[0]}"`;
    } else {
      desc = cleanThought ? cleanThought.slice(0, 48) : `执行页面操作（原参考位置 ${Math.round(x)},${Math.round(y)}）`;
    }
  } else if (command === 'fill' && extraArgs[0] && !desc.includes(extraArgs[0])) {
    desc = `${desc}（输入 "${extraArgs[0]}"）`;
  }
  return `ai ${JSON.stringify(desc)}`;
}

function slugNameFromGoal(goal) {
  const ascii = String(goal || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = ascii || `explore-${Date.now().toString(36).slice(-4)}`;
  return `explore/${suffix}.ad`;
}

/** 计算当前屏幕状态指纹（基于可见控件树结构，忽略纯坐标微抖；无控件树时退化为截图哈希） */
function computeScreenFingerprint(elements = [], imageBase64 = null) {
  if (Array.isArray(elements) && elements.length) {
    const sig = elements
      .slice(0, 80)
      .map((e) => `${e.type || ''}|${e.label || ''}|${e.value || ''}|${e.placeholder || ''}`)
      .join('\n');
    return crypto.createHash('sha1').update(sig).digest('hex').slice(0, 12);
  }
  if (imageBase64) {
    return crypto.createHash('sha1').update(String(imageBase64)).digest('hex').slice(0, 12);
  }
  return null;
}

/** 检测动作序列是否进入 A→B→A→B 或 A→A→A 绕圈死循环 */
function detectActionCycle(recentActions) {
  const n = recentActions.length;
  // 1) 连续 3 次在同一页面做完全相同的动作
  if (n >= 3) {
    const a = recentActions[n - 1];
    const b = recentActions[n - 2];
    const c = recentActions[n - 3];
    if (a.key === b.key && b.key === c.key) {
      return `在同一画面连续 3 次重复执行「${a.line}」`;
    }
  }
  // 2) 周期为 2 的来回横跳：A → B → A → B
  if (n >= 4) {
    const p1 = recentActions[n - 4];
    const p2 = recentActions[n - 3];
    const p3 = recentActions[n - 2];
    const p4 = recentActions[n - 1];
    if (p1.key === p3.key && p2.key === p4.key && p1.key !== p2.key) {
      return `在「${p1.line}」与「${p2.line}」之间来回往复绕圈`;
    }
  }
  // 3) 周期为 3 的绕圈：A → B → C → A → B → C
  if (n >= 6) {
    if (
      recentActions[n - 6].key === recentActions[n - 3].key &&
      recentActions[n - 5].key === recentActions[n - 2].key &&
      recentActions[n - 4].key === recentActions[n - 1].key
    ) {
      return `在 3 步动作序列中循环绕圈（${recentActions[n - 3].line} → ${recentActions[n - 2].line} → ${recentActions[n - 1].line}）`;
    }
  }
  return null;
}

/**
 * 闭环探索 → 轨迹固化引擎（Goal-based Exploratory Agent → Deterministic .ad Script）：
 * - 支持 onEvent 实时回调（用于 SSE 直播画面、思考过程与单步执行状态）
 * - 支持 AbortSignal 随时手动停止，并把已走通的步骤固化为脚本
 * - 支持 AMBIGUOUS_MATCH 同名元素自动坐标消歧
 */
export async function runGoalExploration({
  cfg,
  goal,
  appId = '',
  mode = 'script',
  personaId = 'standard',
  knowledge = null,
  platform = null,
  device = null,
  maxSteps = 0,
  includeAssert = true,
  resumeHistory = null,
  resumeScriptLines = null,
  guidance = '',
  signal = null,
  onEvent = null,
}) {
  if (!isAiConfigured(cfg)) {
    throw new Error('未配置 AI 模型（请先配置 API Key）');
  }
  const cleanGoal = String(goal || '').trim();
  if (!cleanGoal) throw new Error('请填写探索目标');

  const emit = (type, data = {}) => {
    if (typeof onEvent === 'function') {
      try {
        onEvent({ type, ts: Date.now(), ...data });
      } catch {
        /* 回调异常不影响探索主流程 */
      }
    }
  };

  const isAborted = () => Boolean(signal && signal.aborted);

  const resolvedPlatform = String(platform || cfg.platform || 'ios');
  const resolvedDevice = device || cfg.device || null;
  // maxSteps <= 0 表示真正不限步数（Infinity），靠屏幕指纹停滞 + 绕圈环检测 + 连续失败检测智能防死循环
  const requestedMax = Number(maxSteps);
  const unlimited = !Number.isFinite(requestedMax) || requestedMax <= 0;
  const limit = unlimited ? Infinity : Math.max(requestedMax, 1);
  const commonArgs = ['--platform', resolvedPlatform];
  if (resolvedDevice) commonArgs.push('--device', resolvedDevice);

  const entry = { child: null, killTimer: null };
  if (signal) {
    signal.addEventListener(
      'abort',
      () => {
        if (entry.child) {
          try {
            entry.child.kill('SIGTERM');
          } catch {
            /* ignore */
          }
        }
      },
      { once: true },
    );
  }

  const isResume = Array.isArray(resumeHistory) && resumeHistory.length > 0;
  const history = isResume ? resumeHistory.map((h) => ({ ...h })) : [];
  const scriptLines =
    Array.isArray(resumeScriptLines) && resumeScriptLines.length
      ? resumeScriptLines.filter((l) => String(l).trim() !== 'close')
      : [`# 闭环探索自动固化脚本`, `# 目标：${cleanGoal}`];
  const cleanGuidance = String(guidance || '').trim();
  if (cleanGuidance) {
    history.push({
      step: history.length + 1,
      line: `# 用户补充指引：${cleanGuidance}`,
      command: 'guidance',
      args: [],
      thought: cleanGuidance,
      ok: true,
      durationMs: 0,
      error: null,
    });
  }

  let opened = false;
  let finalStatus = 'max_steps';
  let summary = '';
  let assertHint = null;
  let consecutiveFailures = 0;
  let lastScreenFp = null;
  let stagnantCount = 0;
  let skipSnapshotMode = false;
  const recentActions = [];
  const findings = [];
  const findingKeys = new Set();
  const exploreStartedMs = Date.now();
  const resolvedMode = mode === 'bughunt' ? 'bughunt' : 'script';
  const persona = EXPLORE_PERSONAS[personaId] || EXPLORE_PERSONAS.standard;
  const matchedKb = appId && knowledge ? knowledge.findByAppId(String(appId).trim()) : null;
  const appKnowledgeText = matchedKb ? formatKnowledgeForPrompt(matchedKb) : '';

  const pushFinding = (rawFinding, stepNum = null, stepLine = '') => {
    if (!rawFinding || !rawFinding.title) return;
    const key = String(rawFinding.title).trim().toLowerCase();
    if (findingKeys.has(key)) return;
    findingKeys.add(key);
    const sev = ['blocker', 'major', 'minor', 'cosmetic'].includes(rawFinding.severity)
      ? rawFinding.severity
      : 'minor';
    const f = {
      id: `f-${findings.length + 1}`,
      title: String(rawFinding.title).trim(),
      severity: sev,
      actual: String(rawFinding.actual || '').trim(),
      expected: String(rawFinding.expected || '').trim(),
      step: stepNum,
      stepLine,
    };
    findings.push(f);
    emit('finding', { finding: f, total: findings.length });
  };

  emit('start', {
    goal: cleanGoal,
    appId: String(appId || '').trim(),
    maxSteps: unlimited ? 0 : limit,
    unlimited,
    isResume,
    platform: resolvedPlatform,
    device: resolvedDevice,
  });

  // 仅首次启动且指定了 App ID 时自动 open；续跑时保留当前真机现场不重启 App
  if (!isResume && appId && String(appId).trim() && !isAborted()) {
    const cleanApp = String(appId).trim();
    const t0 = Date.now();
    emit('status', { message: `正在启动应用 ${cleanApp}…`, stepIndex: 0, maxSteps: limit });
    const res = await execStep(entry, cfg.agentDeviceBin, ['open', cleanApp, ...commonArgs], {
      cwd: cfg.rootDir,
      timeoutMs: 30000,
    });
    const ok = res.code === 0;
    const line = `open ${cleanApp}`;
    const rec = {
      step: history.length + 1,
      line,
      command: 'open',
      args: [cleanApp],
      thought: `启动目标应用 ${cleanApp}`,
      ok,
      durationMs: Date.now() - t0,
      error: ok ? null : (res.stderr || res.stdout || `退出码 ${res.code}`).trim().slice(0, 240),
    };
    history.push(rec);
    emit('step', { item: rec, scriptLines: [...scriptLines, ...(ok ? [line] : [])] });
    if (ok) {
      opened = true;
      scriptLines.push(line);
      const settle = process.env.DEVICE_QA_SHOT_SETTLE_MS !== undefined ? Number(process.env.DEVICE_QA_SHOT_SETTLE_MS) : 900;
      if (settle > 0 && !isAborted()) await new Promise((r) => setTimeout(r, settle));
    } else {
      finalStatus = 'stuck';
      summary = `启动应用 ${cleanApp} 失败：${rec.error}`;
    }
  }

  if (finalStatus !== 'stuck') {
    for (let stepIdx = 1; stepIdx <= limit; stepIdx += 1) {
      if (isAborted()) {
        finalStatus = 'canceled';
        summary = '已手动停止探索，已将此前成功动作固化为脚本';
        break;
      }

      const stepLabel = unlimited ? `第 ${stepIdx} 步` : `第 ${stepIdx}/${limit} 步`;
      const t0 = Date.now();
      emit('status', {
        message: `${stepLabel}：正在抓取设备画面${skipSnapshotMode ? '（极速纯视觉模式）' : '与控件树'}…`,
        stepIndex: stepIdx,
        maxSteps: unlimited ? 0 : limit,
      });
      let snap;
      try {
        const capStart = Date.now();
        if (skipSnapshotMode) {
          // 极速纯视觉模式：直走 100ms 内存管道抓帧，比拉起 agent-device CLI 快 10 倍！
          const fast = await captureFastFrame(cfg, { platform: resolvedPlatform, device: resolvedDevice });
          if (fast?.buffer) {
            const logical = inferLogicalSize({ platform: resolvedPlatform, device: resolvedDevice, imageSize: null, viewport: null });
            snap = {
              ok: true,
              image: `data:${fast.mime};base64,${fast.buffer.toString('base64')}`,
              elements: [],
              viewport: logical,
            };
          }
        }
        if (!snap) {
          snap = await captureInspector(cfg, {
            platform: resolvedPlatform,
            device: resolvedDevice,
            forAi: true,
            skipSnapshot: skipSnapshotMode,
          });
        }
        const capMs = Date.now() - capStart;
        // Flutter/重动画页面 snapshot 耗时极长且易卡死 iOS Runner：一旦超过 4s 或无控件树，自动切极速纯视觉模式
        if (!skipSnapshotMode && (capMs > 4000 || !(snap.elements || []).length)) {
          skipSnapshotMode = true;
        }
      } catch (err) {
        if (!skipSnapshotMode) {
          // 首次抓控件树失败时自动降级纯截屏再试一次，不直接中断探索
          skipSnapshotMode = true;
          try {
            snap = await captureInspector(cfg, {
              platform: resolvedPlatform,
              device: resolvedDevice,
              forAi: true,
              skipSnapshot: true,
            });
          } catch (err2) {
            finalStatus = 'stuck';
            summary = `抓取当前屏幕失败：${err2.message}`;
            break;
          }
        } else {
          finalStatus = 'stuck';
          summary = `抓取当前屏幕失败：${err.message}`;
          break;
        }
      }

      if (isAborted()) {
        finalStatus = 'canceled';
        summary = '已手动停止探索，已将此前成功动作固化为脚本';
        break;
      }

      const screenFp = computeScreenFingerprint(snap.elements || [], snap.image || null);
      if (screenFp && lastScreenFp && screenFp === lastScreenFp) {
        stagnantCount += 1;
      } else {
        stagnantCount = 0;
      }
      lastScreenFp = screenFp;

      if (stagnantCount >= 4) {
        finalStatus = 'stuck';
        summary = '检测到画面已连续 4 步无任何变化（疑似原地踏步或按钮无响应），已自动暂停，可手动操作或填写补充指引后点「继续探索」';
        const rec = {
          step: history.length + 1,
          line: '# 停滞保护触发',
          command: 'stuck',
          args: [],
          thought: summary,
          ok: false,
          durationMs: Date.now() - t0,
          error: summary,
        };
        history.push(rec);
        emit('step', { item: rec, scriptLines: [...scriptLines] });
        break;
      }

      // 零成本无障碍 & 触控热区静态审计（0 token）
      const a11y = auditAccessibility(snap.elements || [], { platform: resolvedPlatform, viewport: snap.viewport });
      if (!a11y.ok && a11y.summary && resolvedMode === 'bughunt') {
        pushFinding(
          {
            title: a11y.smallTargets.length ? '存在过小触控热区控件' : '存在缺少无障碍名称的可点击控件',
            severity: 'minor',
            actual: a11y.summary,
            expected: resolvedPlatform === 'android' ? '可点击控件应有明确语义标签且热区 ≥ 48dp' : '可点击控件应有明确语义标签且热区 ≥ 44pt',
          },
          history.length + 1,
          '静态审计',
        );
      }

      // 零成本闪退哨兵（仅检查 .ips 日志目录 < 2ms；仅在连续报错时才额外跑 simctl 进程探测，避免拖慢每步）
      if (opened && appId) {
        const crash = await checkRecentCrash({
          platform: resolvedPlatform,
          appId: String(appId).trim(),
          sinceMs: exploreStartedMs,
          skipProcessProbe: consecutiveFailures === 0,
        });
        if (crash.crashed) {
          pushFinding(
            {
              title: '应用疑似发生闪退崩溃',
              severity: 'blocker',
              actual: crash.reason,
              expected: '应用应保持稳定运行不闪退',
            },
            history.length + 1,
            history[history.length - 1]?.line || 'open',
          );
          finalStatus = 'stuck';
          summary = `🔴 闪退哨兵触发：${crash.reason}`;
          const crashRec = {
            step: history.length + 1,
            line: '# 检测到应用闪退',
            command: 'stuck',
            args: [],
            thought: summary,
            ok: false,
            durationMs: Date.now() - t0,
            error: crash.reason,
          };
          history.push(crashRec);
          emit('step', { item: crashRec, scriptLines: [...scriptLines] });
          break;
        }
      }

      emit('screen', {
        stepIndex: stepIdx,
        maxSteps: unlimited ? 0 : limit,
        image: snap.image || null,
        viewport: snap.viewport || null,
        a11ySummary: a11y.summary || null,
        elementCount: (snap.elements || []).length,
      });
      emit('status', { message: `${stepLabel}：AI 正在分析画面并决策下一步…`, stepIndex: stepIdx, maxSteps: unlimited ? 0 : limit });

      const plan = await planExploreStep(cfg, {
        goal: cleanGoal,
        appId: String(appId || '').trim(),
        mode: resolvedMode,
        persona,
        viewport: snap.viewport || null,
        a11ySummary: a11y.summary || null,
        appKnowledge: appKnowledgeText,
        history,
        elements: snap.elements || [],
        imageBase64: snap.image || null,
        stepIndex: stepIdx,
        maxSteps: unlimited ? 0 : limit,
      });

      if (plan.finding && plan.finding.title) {
        pushFinding(plan.finding, history.length + 1, plan.action?.command ? formatActionLine(plan.action) : '当前画面');
      }

      if (isAborted()) {
        finalStatus = 'canceled';
        summary = '已手动停止探索，已将此前成功动作固化为脚本';
        break;
      }

      const status = String(plan.status || '').toLowerCase();
      const thought = String(plan.thought || '').trim();

      if (status === 'done') {
        finalStatus = 'done';
        summary = thought || '已达成探索目标';
        if (includeAssert && plan.assertHint && String(plan.assertHint).trim()) {
          assertHint = String(plan.assertHint).trim();
        }
        const rec = {
          step: history.length + 1,
          line: assertHint ? `ai-assert ${JSON.stringify(assertHint)}` : '# 目标已达成',
          command: 'done',
          args: [],
          thought: summary,
          ok: true,
          durationMs: Date.now() - t0,
          error: null,
        };
        history.push(rec);
        emit('step', { item: rec, scriptLines: [...scriptLines] });
        break;
      }

      if (status === 'stuck' || !plan.action?.command) {
        finalStatus = 'stuck';
        summary = thought || 'Agent 判定当前流程受阻，无法继续探索';
        const rec = {
          step: history.length + 1,
          line: '# 探索受阻',
          command: 'stuck',
          args: [],
          thought: summary,
          ok: false,
          durationMs: Date.now() - t0,
          error: summary,
        };
        history.push(rec);
        emit('step', { item: rec, scriptLines: [...scriptLines] });
        break;
      }

      const guarded = sanitizeAiAction(plan.action, { elements: snap.elements || [] });
      let actCmd = guarded.command;
      let actArgs = guarded.args;
      let line = formatActionLine({ command: actCmd, args: actArgs });

      emit('status', { message: `${stepLabel}：执行 ${line}`, stepIndex: stepIdx, maxSteps: unlimited ? 0 : limit });
      let actRes = await execStep(entry, cfg.agentDeviceBin, [actCmd, ...actArgs, ...commonArgs], {
        cwd: cfg.rootDir,
        timeoutMs: 25000,
      });

      // iOS Runner 偶发仍在消化上一条重型 snapshot：等待 3s 后自动重试一次，不白白算失败
      if (actRes.code !== 0 && !isAborted() && /still finishing a previous command/i.test(`${actRes.stderr}\n${actRes.stdout}`)) {
        skipSnapshotMode = true;
        emit('status', { message: `${stepLabel}：等待 iOS Runner 空闲后自动重试 ${line}…`, stepIndex: stepIdx, maxSteps: unlimited ? 0 : limit });
        await new Promise((r) => setTimeout(r, 3000));
        actRes = await execStep(entry, cfg.agentDeviceBin, [actCmd, ...actArgs, ...commonArgs], {
          cwd: cfg.rootDir,
          timeoutMs: 25000,
        });
      }

      // 同名元素 AMBIGUOUS_MATCH 自动坐标消歧
      if (actRes.code !== 0 && actCmd === 'press' && /AMBIGUOUS_MATCH/i.test(`${actRes.stderr}\n${actRes.stdout}`)) {
        const m = String(actArgs[0] || '').match(/label="([^"]+)"/);
        const targetLabel = m ? m[1] : null;
        const matches = (snap.elements || []).filter((e) => targetLabel && e.label === targetLabel && e.rect);
        if (matches.length >= 2) {
          matches.sort((a, b) => a.rect.y - b.rect.y);
          const chosen = matches[0];
          const cx = String(Math.round(chosen.rect.x + chosen.rect.width / 2));
          const cy = String(Math.round(chosen.rect.y + chosen.rect.height / 2));
          actCmd = 'press';
          actArgs = [cx, cy];
          line = `press ${cx} ${cy}`;
          actRes = await execStep(entry, cfg.agentDeviceBin, ['press', cx, cy, ...commonArgs], {
            cwd: cfg.rootDir,
            timeoutMs: 25000,
          });
        }
      }

      const ok = actRes.code === 0;
      const errText = ok ? null : (actRes.stderr || actRes.stdout || `退出码 ${actRes.code}`).trim().slice(0, 260);
      const portableLine = ok
        ? portableScriptLine({
            command: actCmd,
            args: actArgs,
            intent: plan.intent || '',
            thought,
            elements: snap.elements || [],
          })
        : line;
      const rec = {
        step: history.length + 1,
        line,
        portableLine,
        command: actCmd,
        args: actArgs,
        thought,
        ok,
        durationMs: Date.now() - t0,
        error: errText,
      };
      history.push(rec);

      if (ok) {
        consecutiveFailures = 0;
        if (actCmd === 'open') opened = true;
        scriptLines.push(portableLine);
      } else {
        consecutiveFailures += 1;
      }
      emit('step', { item: rec, scriptLines: [...scriptLines] });

      recentActions.push({ key: `${screenFp || ''}:${line}`, line });
      const cycleReason = detectActionCycle(recentActions);
      if (cycleReason) {
        finalStatus = 'stuck';
        summary = `检测到绕圈死循环（${cycleReason}），已自动暂停；可填写补充指引调整方向后点「继续探索」`;
        const loopRec = {
          step: history.length + 1,
          line: '# 死循环保护触发',
          command: 'stuck',
          args: [],
          thought: summary,
          ok: false,
          durationMs: 0,
          error: summary,
        };
        history.push(loopRec);
        emit('step', { item: loopRec, scriptLines: [...scriptLines] });
        break;
      }

      if (consecutiveFailures >= 4) {
        finalStatus = 'stuck';
        summary = '连续 4 步执行失败，已暂停探索（可手动调整真机画面或填写补充指引后点「继续探索」）';
        break;
      }

      if (ok && !isAborted()) {
        const settle = process.env.DEVICE_QA_SHOT_SETTLE_MS !== undefined ? Number(process.env.DEVICE_QA_SHOT_SETTLE_MS) : 700;
        if (settle > 0) await new Promise((r) => setTimeout(r, settle));
      }
    }
  }

  if (finalStatus === 'max_steps') {
    summary = unlimited
      ? `已达到单轮安全上限（${limit} 步），可点击「继续探索」接着当前画面往下跑`
      : `已执行满 ${limit} 步，可点击「继续探索」接着当前画面往下跑`;
  }

  if (assertHint) {
    scriptLines.push(`ai-assert ${JSON.stringify(assertHint)}`);
  }

  // 仅当目标彻底完成（done）且本次探索自己 open 过 App 时收尾关闭；
  // 达到步数上限 / 手动停止 / 卡住时保留当前真机现场，方便用户点「继续探索」无缝续跑！
  if (finalStatus === 'done' && opened) {
    try {
      await execStep(entry, cfg.agentDeviceBin, ['close', ...commonArgs], {
        cwd: cfg.rootDir,
        timeoutMs: 12000,
      });
    } catch {
      /* 收尾失败不影响脚本导出 */
    }
  }
  const exportLines = [...scriptLines];
  if (!exportLines.some((l) => l.trim() === 'close')) {
    exportLines.push('close');
  }

  const successSteps = history.filter((h) => h.ok && h.command !== 'done' && h.command !== 'guidance').length;
  const findingsMarkdown = buildFindingsMarkdown({ goal: cleanGoal, persona, findings, steps: history });
  const result = {
    ok: finalStatus === 'done' || successSteps > 0,
    goal: cleanGoal,
    mode: resolvedMode,
    persona,
    status: finalStatus,
    canResume: finalStatus !== 'done',
    summary,
    suggestedName: slugNameFromGoal(cleanGoal),
    script: `${exportLines.join('\n')}\n`,
    scriptLines,
    steps: history,
    findings,
    findingsMarkdown,
    notes: `${summary}（共固化 ${successSteps} 条有效动作${findings.length ? ` · 发现 ${findings.length} 个问题` : ''}）`,
  };
  emit('done', { result });
  return result;
}

/** 管理异步探索会话，支持前端启动 + SSE 实时直播 + 随时取消 */
export function createExploreManager() {
  /** @type {Map<string, { id: string, controller: AbortController, state: string, result: any, error: string|null }>} */
  const sessions = new Map();

  function start({ cfg, params, onEvent }) {
    const id = `exp-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const controller = new AbortController();
    const session = { id, controller, state: 'running', result: null, error: null };
    sessions.set(id, session);

    runGoalExploration({
      cfg,
      ...params,
      signal: controller.signal,
      onEvent: (ev) => onEvent({ sessionId: id, ...ev }),
    })
      .then((res) => {
        session.state = res.status || 'done';
        session.result = res;
      })
      .catch((err) => {
        session.state = 'error';
        session.error = err.message;
        onEvent({ sessionId: id, type: 'error', message: err.message });
      })
      .finally(() => {
        setTimeout(() => sessions.delete(id), 10 * 60 * 1000).unref();
      });

    return { sessionId: id, state: 'running' };
  }

  function stop(id) {
    const s = sessions.get(id);
    if (!s) return { found: false };
    s.controller.abort();
    return { found: true, sessionId: id, state: 'stopping' };
  }

  function get(id) {
    const s = sessions.get(id);
    if (!s) return null;
    return { sessionId: s.id, state: s.state, result: s.result, error: s.error };
  }

  return { start, stop, get };
}
