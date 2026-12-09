import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { formatKnowledgeForPrompt } from './knowledge.mjs';
import { formatProjectContextForPrompt } from './projects.mjs';
import { writeFileAtomic } from './fs-utils.mjs';

/**
 * 本机 AI Agent CLI 调度中心（支持 Claude Code / Codex CLI / Qoder CLI / Gemini CLI）：
 * - 自动探测本机已安装的 Agent CLI 与版本，并提供各 CLI 可直接下拉选择的模型目录
 * - 支持持久化每个 CLI 的默认模型与首选默认 CLI
 * - 自动挂载 device-qa 自身的 MCP Server（stdio），并注入项目源码路径、应用知识库与项目自我进化记忆
 * - 任务结束自动提取 [MEMORY] 经验沉淀回项目记忆库，越跑越稳越快
 */

export const BUILTIN_PROVIDERS = [
  {
    id: 'claude',
    name: 'Claude Code',
    bin: 'claude',
    desc: '原生支持 --mcp-config、Skills、长上下文与流式 JSON 输出',
    models: [
      { id: '', label: '默认（跟随 Claude Code 配置）' },
      { id: 'sonnet', label: 'Claude Sonnet（均衡推荐）' },
      { id: 'opus', label: 'Claude Opus（复杂排障最强）' },
      { id: 'haiku', label: 'Claude Haiku（极速轻量）' },
      { id: 'claude-sonnet-4-6', label: 'claude-sonnet-4-6' },
      { id: 'claude-opus-4-6', label: 'claude-opus-4-6' },
    ],
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    bin: 'codex',
    desc: 'OpenAI Codex CLI，支持非交互 exec 模式与 MCP 挂载',
    models: [
      { id: '', label: '默认（跟随 Codex 配置）' },
      { id: 'gpt-5.3-codex', label: 'gpt-5.3-codex（推荐）' },
      { id: 'gpt-5.2-codex', label: 'gpt-5.2-codex' },
      { id: 'gpt-5.1-codex-mini', label: 'gpt-5.1-codex-mini（极速）' },
      { id: 'o3', label: 'o3（深度推理）' },
    ],
  },
  {
    id: 'qodercli',
    name: 'Qoder CLI',
    bin: 'qodercli',
    desc: 'Qoder CLI，原生支持 --mcp-config、Skills、Plugins、Subagents 与流式 JSON',
    models: [
      { id: '', label: '默认（跟随 Qoder 配置）' },
      { id: 'auto', label: 'auto（智能路由推荐）' },
      { id: 'ultimate', label: 'ultimate（最强模型）' },
      { id: 'efficient', label: 'efficient（高效均衡）' },
      { id: 'lite', label: 'lite（极速轻量）' },
    ],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    bin: 'gemini',
    desc: 'Google Gemini CLI，支持 --yolo 自主执行与 MCP',
    models: [
      { id: '', label: '默认（跟随 Gemini CLI 配置）' },
      { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro（推荐）' },
      { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash（极速）' },
    ],
  },
];

export function createAgentCliConfig(dataDir) {
  const filePath = path.join(dataDir, 'agent-cli-config.json');
  let state = { defaultProvider: '', defaultModels: {} };

  function load() {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          state = {
            defaultProvider: String(parsed.defaultProvider || '').trim(),
            defaultModels: parsed.defaultModels && typeof parsed.defaultModels === 'object' ? { ...parsed.defaultModels } : {},
          };
        }
      }
    } catch {
      state = { defaultProvider: '', defaultModels: {} };
    }
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileAtomic(filePath, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), ...state }, null, 2));
    } catch {
      /* ignore */
    }
  }

  load();

  function get() {
    return {
      defaultProvider: state.defaultProvider || '',
      defaultModels: { ...state.defaultModels },
    };
  }

  function update(patch = {}) {
    if (patch.defaultProvider !== undefined) {
      const p = String(patch.defaultProvider || '').trim().toLowerCase();
      if (p && !BUILTIN_PROVIDERS.some((x) => x.id === p)) {
        throw Object.assign(new Error(`不支持的默认 CLI：${p}`), { status: 400, code: 'PROVIDER_INVALID' });
      }
      state.defaultProvider = p;
    }
    if (patch.defaultModels && typeof patch.defaultModels === 'object') {
      for (const [k, v] of Object.entries(patch.defaultModels)) {
        if (!BUILTIN_PROVIDERS.some((x) => x.id === k)) continue;
        const m = String(v || '').trim();
        if (m) state.defaultModels[k] = m;
        else delete state.defaultModels[k];
      }
    }
    save();
    return get();
  }

  return { filePath, get, update };
}

let probeCache = { ts: 0, providers: null };

function execProbe(bin, args = ['--version'], timeoutMs = 3000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout = '', stderr = '') => {
      if (err) return resolve({ available: false, version: null });
      const line = String(stdout || stderr || '').trim().split('\n')[0] || 'installed';
      resolve({ available: true, version: line.slice(0, 80) });
    });
  });
}

export async function detectAgentClis(cfg, { refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && probeCache.providers && now - probeCache.ts < 60000) {
    return probeCache.providers;
  }
  const overrides = cfg?.agentCli?.bins || {};
  const results = await Promise.all(
    BUILTIN_PROVIDERS.map(async (p) => {
      const bin = overrides[p.id] || p.bin;
      const probe = await execProbe(bin, ['--version']);
      return {
        id: p.id,
        name: p.name,
        bin,
        desc: p.desc,
        models: p.models || [],
        available: probe.available,
        version: probe.version,
      };
    }),
  );
  probeCache = { ts: now, providers: results };
  return results;
}

export function buildAgentTaskPrompt({
  cfg,
  goal,
  appId = '',
  mode = 'explore',
  platform = 'ios',
  device = null,
  project = null,
  knowledge = null,
  extraContext = '',
}) {
  const effectiveAppId = appId || project?.appIds?.[0] || '';
  const projectText = project ? formatProjectContextForPrompt(project, { includeGit: true }) : '';
  const matchedKb = effectiveAppId && knowledge ? knowledge.findByAppId(String(effectiveAppId).trim()) : null;
  const kbText = matchedKb ? formatKnowledgeForPrompt(matchedKb) : '';
  const targetFlowDir = project?.flowDir ? path.join(cfg.flowsDir, project.flowDir) : cfg.flowsDir;

  const modeDirectives = {
    explore: [
      '【任务模式：自主探索并固化跨设备 .ad 测试脚本（速战速决原则）】',
      '1. 直接通过已挂载的 device-qa MCP 工具（qa_inspect / qa_run_flow）或 agent-device CLI 操作真机完成目标，禁止无意义翻阅大量无关文件；',
      '2. 若配置了项目本地源码路径，仅按需精准 grep 关键页面文案/路由/accessibilityLabel 辅助定位；',
      `3. 探索走通后，在项目脚本目录（${targetFlowDir}）写出干净、跨设备可复用的 .ad 脚本（优先 label="..." / id="..." / label~="..."，无唯一选择器用 ai "..."，严禁写死单一设备像素坐标！），末尾加 ai-assert 与 close；`,
      '4. 总结末尾请用 1~3 行 `[MEMORY] <可复用的新经验>` 记录本次学到的弹窗关闭法、页面入口或稳定性坑点，若有可 0-token 自动关闭的弹窗按钮请再写一行 `[POPUP] <按钮文案>`，系统会自动沉淀进项目记忆库与弹窗白名单！',
    ].join('\n'),
    bughunt: [
      '【任务模式：盲测找茬与缺陷报告】',
      '1. 像挑剔的新用户一样快速覆盖目标功能与边界场景，重点检查闪退、白屏、按钮无响应、文字截断/重叠、弹窗挡路与空状态；',
      '2. 卡住本身就是发现，先记录再绕过继续；输出结构化 Markdown 缺陷报告，并用 `[MEMORY] ...` 沉淀项目新坑点。',
    ].join('\n'),
    heal: [
      '【任务模式：先审阅梳理脚本 → 再修复 → 最后真机验证（严禁一上来就盲目重跑）】',
      '1. 【第一步 · 静态通读脚本与失败日志】先完整读取目标 .ad 脚本全文和本次失败日志/报错行，逐行梳理检查脚本本身有无问题：语法/参数错误、硬编码像素坐标、脆弱索引（如 platform_view[0]）、缺少等待/弹窗处理、前置状态假设（游客态/登录态）或逻辑顺序错误；',
      '2. 【第二步 · 对照源码与进化记忆定根因】结合项目源码（repoPath）和近期 Git 变更核对文案/路由/控件属性，明确区分「脚本过时/写错」还是「App 真实 Bug」；若是 App 真 Bug，直接指出根因，绝不允许跳过核心步骤或弱化断言假通过；',
      '3. 【第三步 · 静态修复脚本】确认是脚本问题后，直接修改并优化对应 .ad 脚本（保证跨设备通用、无硬编码坐标）；',
      '4. 【第四步 · 实跑验收并沉淀经验】脚本改完检查无误后，再调用 device-qa MCP 实跑验证通过，并在末尾用 `[MEMORY] ...`（如有新弹窗再加 `[POPUP] <按钮文案>`）沉淀经验。',
    ].join('\n'),
    free: '【任务模式：自由 Agent 任务】请充分利用本机已挂载的 device-qa MCP、Skills、项目源码与项目记忆高效完成目标；如有可复用经验，末尾用 `[MEMORY] ...` 输出以便沉淀。',
  };

  return [
    modeDirectives[mode] || modeDirectives.free,
    `【测试目标】\n${goal}`,
    `【运行环境】\n- 平台：${platform}\n- 设备：${device || '自动选择已启动设备'}\n- 目标 App ID：${effectiveAppId || '当前屏幕 / 未指定'}\n- 脚本保存目录：${targetFlowDir}\n- 服务地址：http://127.0.0.1:${cfg.port}（MCP HTTP: http://127.0.0.1:${cfg.port}/mcp）`,
    projectText ? `【项目上下文与自我进化记忆（优先参考）】\n${projectText}` : '',
    kbText ? `【补充应用知识库】\n${kbText}` : '',
    extraContext ? `【补充上下文】\n${extraContext}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function buildMcpConfigFile(cfg) {
  const tmpFile = path.join(os.tmpdir(), `device-qa-mcp-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.json`);
  const mcpScript = path.join(cfg.rootDir, 'src/mcp.mjs');
  const config = {
    mcpServers: {
      'device-qa': {
        command: process.execPath,
        args: [mcpScript],
        env: {
          DEVICE_QA_URL: `http://127.0.0.1:${cfg.port}`,
          ...(cfg.token ? { DEVICE_QA_TOKEN: cfg.token } : {}),
        },
      },
    },
  };
  fs.writeFileSync(tmpFile, JSON.stringify(config, null, 2));
  return tmpFile;
}

/** 解析 Claude Code `--output-format stream-json` 的单行事件，转成可读日志 */
function parseClaudeStreamLine(line) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      const chunks = [];
      for (const block of obj.message.content) {
        if (block.type === 'text' && block.text) {
          chunks.push({ kind: 'text', text: block.text });
        } else if (block.type === 'tool_use') {
          const inputPreview = JSON.stringify(block.input || {}).slice(0, 140);
          chunks.push({ kind: 'tool', text: `🔧 调用工具 ${block.name}(${inputPreview})` });
        }
      }
      return chunks.length ? chunks : null;
    }
    if (obj.type === 'result') {
      const cost = obj.total_cost_usd != null ? ` · $${Number(obj.total_cost_usd).toFixed(4)}` : '';
      const dur = obj.duration_ms != null ? ` · ${(obj.duration_ms / 1000).toFixed(1)}s` : '';
      return [{ kind: 'result', text: `✅ 完成${dur}${cost}${obj.result ? `\n${String(obj.result).slice(0, 800)}` : ''}` }];
    }
    return [];
  } catch {
    return null;
  }
}

export function createAgentCliManager() {
  /** @type {Map<string, any>} */
  const sessions = new Map();

  function start({
    cfg,
    provider = 'claude',
    goal = '',
    appId = '',
    projectId = null,
    projects = null,
    mode = 'explore',
    platform = null,
    device = null,
    cwd = null,
    model = '',
    extraContext = '',
    knowledge = null,
    onEvent = null,
  }) {
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw Object.assign(new Error('请填写任务目标'), { status: 400, code: 'GOAL_REQUIRED' });

    const provId = String(provider || 'claude').trim().toLowerCase();
    const overrides = cfg?.agentCli?.bins || {};
    const binMap = {
      claude: overrides.claude || 'claude',
      codex: overrides.codex || 'codex',
      qodercli: overrides.qodercli || 'qodercli',
      gemini: overrides.gemini || 'gemini',
    };
    const bin = binMap[provId];
    if (!bin) throw Object.assign(new Error(`不支持的 AI CLI：${provId}`), { status: 400, code: 'PROVIDER_INVALID' });

    const resolvedPlatform = String(platform || cfg.platform || 'ios');
    const resolvedDevice = device || cfg.device || null;
    const project = projects ? projects.resolve({ projectId, appId }) : null;
    const effectiveAppId = appId || project?.appIds?.[0] || '';
    const projectRepoDir = project?.repoPath && fs.existsSync(project.repoPath) ? project.repoPath : null;
    const workDir = cwd && fs.existsSync(cwd) ? cwd : cfg.rootDir;
    const fullPrompt = buildAgentTaskPrompt({
      cfg,
      goal: cleanGoal,
      appId: effectiveAppId,
      mode,
      platform: resolvedPlatform,
      device: resolvedDevice,
      project,
      knowledge,
      extraContext,
    });

    const id = `cli-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const usesStreamJson = provId === 'claude' || provId === 'qodercli';
    const mcpConfigPath = usesStreamJson ? buildMcpConfigFile(cfg) : null;
    const mcpScript = path.join(cfg.rootDir, 'src/mcp.mjs');

    let args = [];
    let stdinPrompt = null;
    if (provId === 'claude') {
      args = [
        '-p',
        fullPrompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
        '--mcp-config',
        mcpConfigPath,
      ];
      if (projectRepoDir && projectRepoDir !== workDir) args.push('--add-dir', projectRepoDir);
      if (model) args.push('--model', String(model));
    } else if (provId === 'qodercli') {
      args = [
        '-p',
        fullPrompt,
        '--output-format',
        'stream-json',
        '--dangerously-skip-permissions',
        '--mcp-config',
        mcpConfigPath,
      ];
      if (projectRepoDir && projectRepoDir !== workDir) args.push('--add-dir', projectRepoDir);
      if (model) args.push('--model', String(model));
    } else if (provId === 'codex') {
      args = [
        'exec',
        '--full-auto',
        '--skip-git-repo-check',
        '-c',
        `mcp_servers.device_qa.command=${JSON.stringify(process.execPath)}`,
        '-c',
        `mcp_servers.device_qa.args=${JSON.stringify([mcpScript])}`,
        '-c',
        `mcp_servers.device_qa.env.DEVICE_QA_URL=${JSON.stringify(`http://127.0.0.1:${cfg.port}`)}`,
      ];
      if (model) args.push('-c', `model=${JSON.stringify(String(model))}`);
      args.push('-');
      stdinPrompt = fullPrompt;
    } else if (provId === 'gemini') {
      args = ['-p', fullPrompt, '--yolo'];
      if (model) args.push('-m', String(model));
    }

    const emit = (type, data = {}) => {
      if (typeof onEvent === 'function') {
        try {
          onEvent({ sessionId: id, provider: provId, type, ts: Date.now(), ...data });
        } catch {
          /* ignore */
        }
      }
    };

    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.VSCODE_INSPECTOR_OPTIONS;
    env.DEVICE_QA_URL = `http://127.0.0.1:${cfg.port}`;

    const child = spawn(bin, args, {
      cwd: workDir,
      env,
      stdio: [stdinPrompt !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (stdinPrompt !== null && child.stdin) {
      child.stdin.write(stdinPrompt);
      child.stdin.end();
    }

    const session = {
      id,
      provider: provId,
      bin,
      goal: cleanGoal,
      mode,
      appId,
      cwd: workDir,
      state: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      output: '',
      child,
      mcpConfigPath,
    };
    sessions.set(id, session);

    emit('start', { goal: cleanGoal, mode, appId, bin, cwd: workDir });

    let lineBuf = '';
    const pushChunk = (kind, text) => {
      if (!text) return;
      const piece = text.endsWith('\n') ? text : `${text}\n`;
      session.output += piece;
      if (session.output.length > 120000) session.output = session.output.slice(-100000);
      emit('log', { kind, text: piece });
    };

    child.stdout.on('data', (buf) => {
      const str = buf.toString();
      if (usesStreamJson) {
        lineBuf += str;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() || '';
        for (const l of lines) {
          const parsed = parseClaudeStreamLine(l);
          if (parsed === null) {
            if (l.trim()) pushChunk('stdout', l);
          } else {
            for (const c of parsed) pushChunk(c.kind, c.text);
          }
        }
      } else {
        pushChunk('stdout', str);
      }
    });

    child.stderr.on('data', (buf) => {
      pushChunk('stderr', buf.toString());
    });

    const cleanup = () => {
      if (mcpConfigPath) {
        try {
          if (fs.existsSync(mcpConfigPath)) fs.unlinkSync(mcpConfigPath);
        } catch {
          /* ignore */
        }
      }
    };

    child.on('error', (err) => {
      cleanup();
      session.state = 'error';
      session.finishedAt = new Date().toISOString();
      pushChunk('stderr', `启动 ${bin} 失败：${err.message}`);
      emit('done', { state: 'error', exitCode: null, error: err.message });
    });

    child.on('close', (code, signal) => {
      cleanup();
      if (lineBuf.trim() && usesStreamJson) {
        const parsed = parseClaudeStreamLine(lineBuf);
        if (parsed) {
          for (const c of parsed) pushChunk(c.kind, c.text);
        } else {
          pushChunk('stdout', lineBuf);
        }
      }
      session.exitCode = code;
      session.finishedAt = new Date().toISOString();
      if (session.state === 'running') {
        session.state = signal ? 'canceled' : code === 0 ? 'done' : 'failed';
      }
      // 自动从 Agent CLI 输出中提取 [MEMORY] 与 [POPUP] 行沉淀到项目进化记忆库与 0-token 弹窗白名单
      let learnedCount = 0;
      if (project && projects && session.output) {
        const isValidNote = (s) =>
          s &&
          s.length >= 6 &&
          s.length <= 240 &&
          !/^[.,:;{}\[\]"]/.test(s) &&
          !/"(?:usage|signature|input_tokens|cache_creation|server_tool_use)"/.test(s) &&
          !/<可复用的新经验>|<按钮文案>/.test(s);
        for (const m of session.output.matchAll(/(?:^|\n)\s*\[MEMORY\]\s*([^\n]+)/g)) {
          const note = String(m[1] || '').trim();
          if (isValidNote(note)) {
            projects.addMemory(project.id, { text: note, category: mode || 'agent', source: provId });
            learnedCount += 1;
          }
        }
        for (const m of session.output.matchAll(/(?:^|\n)\s*\[POPUP\]\s*([^\n]+)/g)) {
          const label = String(m[1] || '').trim();
          if (label && label.length <= 32 && !/<按钮文案>/.test(label)) {
            projects.addPopupRule(project.id, label);
            learnedCount += 1;
          }
        }
      }
      emit('done', { state: session.state, exitCode: code, signal, learnedCount, projectId: project?.id || null });
      setTimeout(() => sessions.delete(id), 30 * 60 * 1000).unref();
    });

    return {
      sessionId: id,
      provider: provId,
      state: 'running',
      startedAt: session.startedAt,
    };
  }

  function stop(id) {
    const s = sessions.get(id);
    if (!s) return { found: false };
    s.state = 'canceled';
    try {
      s.child.kill('SIGTERM');
      setTimeout(() => {
        try {
          s.child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, 3000).unref();
    } catch {
      /* ignore */
    }
    return { found: true, sessionId: id, state: 'canceled' };
  }

  function get(id) {
    const s = sessions.get(id);
    if (!s) return null;
    return {
      sessionId: s.id,
      provider: s.provider,
      goal: s.goal,
      mode: s.mode,
      appId: s.appId,
      cwd: s.cwd,
      state: s.state,
      exitCode: s.exitCode,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      output: s.output,
    };
  }

  function list() {
    return [...sessions.values()]
      .map((s) => ({
        sessionId: s.id,
        provider: s.provider,
        goal: s.goal,
        mode: s.mode,
        state: s.state,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
      }))
      .reverse();
  }

  return { start, stop, get, list };
}

/** 检测是否已配置或本机存在可用的全局 Agent CLI（用于运行时自愈，无需旧 OpenAI API Key） */
export async function resolveDefaultAgentCli(cfg) {
  const providers = await listAgentCliProviders(cfg);
  const defId = cfg?.agentCli?.defaultProvider || '';
  const chosen =
    (defId && providers.find((p) => p.id === defId && p.available)) ||
    providers.find((p) => p.available) ||
    null;
  if (!chosen) return null;
  const model = cfg?.agentCli?.defaultModels?.[chosen.id] || '';
  return { provider: chosen.id, bin: chosen.bin, model };
}

/**
 * 单步运行时自愈（直接调用全局 Agent CLI，无需旧 Chat API Key）：
 * 给 Agent 当前失败命令、报错与控件树，要求只输出严格 JSON 恢复方案。
 */
export async function runAgentCliSingleHeal({
  cfg,
  failedStep,
  errorText,
  snapshot = '',
  projectContext = '',
  timeoutMs = 40000,
}) {
  const resolved = await resolveDefaultAgentCli(cfg);
  if (!resolved) return { ok: false, error: '未检测到可用的本机 Agent CLI' };
  const { provider, bin, model } = resolved;

  const prompt = [
    '你是移动端自动化测试运行时自愈引擎。只返回严格 JSON（不要 Markdown 代码块、不要多余解释）。',
    `失败步骤：${failedStep}`,
    `报错信息：${String(errorText || '').slice(0, 600)}`,
    projectContext ? `项目上下文与进化记忆：\n${projectContext.slice(0, 2000)}` : '',
    snapshot ? `当前屏幕控件树：\n${String(snapshot).slice(0, 4500)}` : '（当前无控件树）',
    '请判断根因并返回以下 JSON 结构之一：',
    '{"kind":"popup","diagnosis":"弹窗原因","dismissLabel":"弹窗关闭按钮文案","action":{"command":"press","args":["label=\\"稍后再说\\""]},"learnedNote":"一句话经验"}',
    '{"kind":"replace_selector","diagnosis":"按钮文案改版或漂移","newLine":"press \'label=\\"新按钮文案\\"\'","action":{"command":"press","args":["label=\\"新按钮文案\\""]},"learnedNote":"一句话经验"}',
    '{"kind":"recover_and_retry","diagnosis":"页面状态偏差","actions":[{"command":"press","args":["label=\\"返回\\""]}],"learnedNote":"一句话经验"}',
    '{"kind":"abort","diagnosis":"真实业务 Bug 或无法安全恢复的原因"}',
    '严禁跳过核心业务步骤，严禁编造不存在的控件。',
  ]
    .filter(Boolean)
    .join('\n\n');

  let args = [];
  let stdinPayload = null;
  if (provider === 'claude') {
    args = ['-p', prompt, '--output-format', 'text', '--max-turns', '1'];
    if (model) args.push('--model', model);
  } else if (provider === 'codex') {
    args = ['exec', '--skip-git-repo-check', '-'];
    if (model) args.splice(1, 0, '-m', model);
    stdinPayload = prompt;
  } else if (provider === 'qodercli') {
    args = ['-p', prompt, '--output-format', 'text'];
    if (model) args.push('--model', model);
  } else {
    args = ['-p', prompt];
    if (model) args.push('--model', model);
  }

  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const child = spawn(bin, args, {
      cwd: cfg.rootDir,
      env: process.env,
      stdio: [stdinPayload != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      finish({ ok: false, error: `Agent CLI 自愈超时 (${timeoutMs}ms)` });
    }, timeoutMs);
    if (stdinPayload != null) {
      try {
        child.stdin.write(stdinPayload);
        child.stdin.end();
      } catch {
        /* ignore */
      }
    }
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.on('error', (err) => finish({ ok: false, error: err.message }));
    child.on('close', () => {
      const m = stdout.match(/\{[\s\S]*\}/);
      if (!m) return finish({ ok: false, error: 'Agent CLI 未返回有效 JSON 方案' });
      try {
        const plan = JSON.parse(m[0]);
        return finish({ ok: true, plan, provider, model });
      } catch (err) {
        return finish({ ok: false, error: `解析 Agent 自愈 JSON 失败: ${err.message}` });
      }
    });
  });
}
