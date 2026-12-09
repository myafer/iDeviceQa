/**
 * 零依赖 AI 自愈与自然语言意图引擎（兼容 OpenAI Chat Completions 接口：
 * 支持 OpenAI / Gemini OpenAI-compat / DeepSeek / OpenRouter / 本地 Ollama 等）。
 */

export function isAiConfigured(cfg) {
  const ai = cfg?.ai;
  return Boolean(ai && ai.enabled !== false && ai.baseUrl && ai.model && ai.apiKey);
}

function summarizeElements(elements = []) {
  return elements
    .slice(0, 60)
    .map((e, i) => {
      const parts = [`#${i + 1}`, e.type || 'Element'];
      if (e.selector) parts.push(e.selector);
      if (e.placeholder) parts.push(`placeholder="${String(e.placeholder).slice(0, 40)}"`);
      if (e.value) parts.push(`value="${String(e.value).slice(0, 40)}"`);
      if (e.rect) parts.push(`rect(${Math.round(e.rect.x)},${Math.round(e.rect.y)},${Math.round(e.rect.width)}x${Math.round(e.rect.height)})`);
      return parts.join(' ');
    })
    .join('\n');
}

function extractJsonObject(text) {
  if (!text) return null;
  const cleaned = String(text)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const s = cleaned.indexOf('{');
    const e = cleaned.lastIndexOf('}');
    if (s !== -1 && e > s) {
      try {
        return JSON.parse(cleaned.slice(s, e + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callChatJson(cfg, { system, prompt, imageBase64, imagesBase64 = null }) {
  const ai = cfg.ai;
  const endpoint = `${String(ai.baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const imgs = Array.isArray(imagesBase64) ? imagesBase64.filter(Boolean) : imageBase64 ? [imageBase64] : [];
  const userContent = imgs.length
    ? [
        { type: 'text', text: prompt },
        ...imgs.map((url) => ({ type: 'image_url', image_url: { url } })),
      ]
    : prompt;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ai.timeoutMs || 30000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ai.apiKey}`,
      },
      body: JSON.stringify({
        model: ai.model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userContent },
        ],
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`AI 接口返回 HTTP ${res.status}: ${text.slice(0, 240)}`);
    }
    const data = JSON.parse(text);
    const content = data?.choices?.[0]?.message?.content || '';
    const parsed = extractJsonObject(content);
    if (!parsed) throw new Error(`AI 返回内容不是合法 JSON: ${content.slice(0, 200)}`);
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 失败自愈：分析当前截图与控件树，判断是干扰弹窗、选择器漂移还是真实 Bug。
 */
export async function healFailedStep(
  cfg,
  { flowName, step, error, previousSteps = [], attemptHistory = [], elements = [], imageBase64 = null, appKnowledge = '' },
) {
  const system =
    '你是移动端自动化测试自愈与现场恢复引擎（底层工具为 agent-device）。' +
    '当测试脚本某一步失败时，你会收到当前屏幕截图、可交互控件列表，以及该应用专属知识库（若已配置）。' +
    '请严格只输出一个 JSON 对象，不要包含多余解释，格式如下：\n' +
    '{\n' +
    '  "kind": "popup" | "recover_and_retry" | "selector_drift" | "skip_non_blocking" | "app_bug" | "give_up",\n' +
    '  "diagnosis": "简短中文原因说明",\n' +
    '  "action": { "command": "wait|press|back|scroll|fill", "args": ["label=\\"...\\""] } 或 null,\n' +
    '  "recoveryActions": [{ "command": "back|press|scroll|wait", "args": ["..."] }] 或 null,\n' +
    '  "retryOriginal": true 或 false,\n' +
    '  "learnedNote": "可选：本次学到的可复用经验（简短一句话），否则 null",\n' +
    '  "selectorMap": { "from": "原选择器如 label=\\"隐私政策\\"", "to": "新选择器如 label=\\"用户隐私政策\\"" } 或 null,\n' +
    '  "suggestedLine": "若属于选择器漂移，给出建议替换的完整 .ad 行，否则 null"\n' +
    '}\n' +
    '规则：\n' +
    '0. 【严格语法约束】agent-device 只支持精确匹配 label="..."、id="..." 或逻辑坐标 press x y / fill x y "文本"（x 和 y 必须是两个独立参数）；绝对禁止编造 label~=、contains()、XPath 或 CSS 选择器！若原步骤是 fill 且输入框只有 placeholder 没有 label，请从控件树 rect 计算中心坐标返回 { "command": "fill", "args": ["<x>", "<y>", "<原输入文本>"] }（绝不能丢掉输入文本！）。\n' +
    '1. 若看到版本更新弹窗、活动广告、权限提示、新手引导等遮挡主流程：kind="popup"，给出关闭它的 action，retryOriginal=true。\n' +
    '2. 【现场恢复后重试】如果因为误点广告进入了别的页面、或前置登录态不对（例如测登录时发现当前已登录），且你能结合应用知识库在 1~4 步内把界面恢复回原失败步骤所需的正确页面：请返回 kind="recover_and_retry"，把恢复动作按顺序放进 recoveryActions（最多 4 步），系统会先执行这些恢复动作，再重新执行原本失败的那一步！\n' +
    '3. 若目标元素存在但文案微调（如“隐私政策”变成“用户隐私政策”）：kind="selector_drift"，action.command 必须与原失败步骤保持一致，同时填写 selectorMap 与 suggestedLine，retryOriginal=false。\n' +
    '4. 【严禁滥用 skip_non_blocking】对于 fill / type / press 等核心业务操作，如果页面不对、输入框不存在，绝对禁止返回 skip_non_blocking 蒙混过关！要么用 recover_and_retry 恢复现场再重试，要么返回 kind="give_up" 如实报错。\n' +
    '5. 只有出现彻底白屏崩溃、闪退回桌面或完全卡死无法继续时，返回 kind="app_bug"。';

  const prompt = [
    appKnowledge ? `【应用专属知识库（请严格参考其中的导航与恢复 SOP）】\n${appKnowledge}` : '',
    `用例：${flowName}`,
    `已完成步骤：\n${previousSteps.slice(-5).map((s) => `  - ${s}`).join('\n') || '  （无）'}`,
    `失败步骤（第 ${step.line || step.index} 行）：${step.label}`,
    `报错信息：${error}`,
    attemptHistory.length
      ? `【重要】本步已经尝试过但失败的动作（严禁重复相同动作，必须换招）：\n${attemptHistory.map((a, idx) => `  ${idx + 1}. ${a.action} → 失败：${a.error}`).join('\n')}`
      : '',
    `当前屏幕可交互控件：\n${summarizeElements(elements) || '（无控件树，请根据截图判断）'}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return callChatJson(cfg, { system, prompt, imageBase64 });
}

/**
 * 自然语言意图步骤：`ai "如果有更新弹窗就关掉"`（支持多轮报错反馈）
 */
export async function planIntentStep(cfg, { intent, attemptHistory = [], elements = [], imageBase64 = null, appKnowledge = '' }) {
  const system =
    '你是移动端自动化测试执行器（agent-device）。根据用户的自然语言意图、当前截图和交互控件列表，决定下一步动作。\n' +
    '语法约束：\n' +
    '1. 只允许使用精确 label="..."、id="..." 或逻辑坐标（如 press 200 400、fill 200 400 "123456"），严禁编造 label~= 或正则！\n' +
    '2. 【防 AMBIGUOUS_MATCH】如果控件列表里有多个同名元素（例如弹窗内和页面底部都有 label="《用户服务协议》"），绝不能返回 press label="..."，必须直接计算目标元素 rect 的中心整数坐标返回 { "command": "press", "args": ["<centerX>", "<centerY>"] }！\n' +
    '严格只输出一个 JSON 对象：\n' +
    '{\n' +
    '  "shouldAct": true 或 false,\n' +
    '  "reason": "简短中文说明",\n' +
    '  "action": { "command": "press|back|fill|scroll|wait", "args": ["label=\\"...\\""] } 或 null\n' +
    '}\n' +
    '如果当前页面已经满足意图（例如没有需要关闭的弹窗），请返回 shouldAct=false, action=null。';

  const prompt = [
    appKnowledge ? `【应用专属知识库】\n${appKnowledge}` : '',
    `意图：${intent}`,
    attemptHistory.length
      ? `【重要】本步已经尝试过但失败的动作（请根据报错换一种写法，例如同名冲突改用 rect 中心坐标 press x y）：\n${attemptHistory.map((a, idx) => `  ${idx + 1}. ${a.action} → 失败：${a.error}`).join('\n')}`
      : '',
    `当前屏幕可交互控件：\n${summarizeElements(elements) || '（无控件树）'}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return callChatJson(cfg, { system, prompt, imageBase64 });
}

/**
 * 自然语言断言步骤：`ai-assert "当前已进入首页且列表有数据"`
 * 支持四态判定：pass（通过）/ loading（页面仍在加载中，可等待重试）/ recoverable（有弹窗或需轻操作可修正）/ fail（真正失败）
 */
export async function verifyAssertionStep(
  cfg,
  { assertion, elements = [], imageBase64 = null, attempt = 1, maxAttempts = 3, attemptHistory = [] },
) {
  const system =
    '你是移动端自动化测试智能视觉断言引擎。根据当前截图与控件树判断断言是否成立。\n' +
    '重要原则：\n' +
    '1. 按【语义】判断，不要死抠字面完全一致！例如标题为“示例应用_用户隐私政策_v2”完全符合“页面标题为隐私政策”。\n' +
    '2. iOS 模拟器打开 H5/PDF 网页时，中文显示成方块或问号（□/?）属于模拟器字体限制，不是页面故障！只要页面已打开且有正文排版/滚动内容，请设 status="pass", ok=true, softPass=true 并在 reason 里备注即可。\n' +
    '3. 如果页面明显处于加载中（有 loading 转圈、骨架屏、WebView 刚打开白屏加载中），且当前还未到最后一次重试，请返回 status="loading" 并给出 waitMs（如 3000）。\n' +
    '4. 【裁判严禁替球员踢球】status="recoverable" 仅允许用于关闭遮挡当前页面的临时广告/系统弹窗！绝对禁止执行 back、点击底部 Tab、跳转页面等跨页面导航来帮测试“凑通过”！如果当前根本不在断言预期的页面（例如误入了直播间、停留在首页而未进入目标页），必须直接返回 status="fail", ok=false 如实报错！\n' +
    '5. 页面已加载完毕且不符合断言或页面跑偏时，返回 status="fail", ok=false。\n' +
    '严格只输出一个 JSON 对象：\n' +
    '{\n' +
    '  "status": "pass" | "loading" | "recoverable" | "fail",\n' +
    '  "ok": true 或 false,\n' +
    '  "reason": "简短中文判定依据",\n' +
    '  "waitMs": 3000,\n' +
    '  "action": { "command": "press|scroll|back|wait", "args": ["..."] } 或 null,\n' +
    '  "softPass": false\n' +
    '}\n' +
    '若核心目标已达成、仅有细微文案/排版差异，请设 status="pass", ok=true, softPass=true 并在 reason 里说明差异。';

  const prompt = [
    `断言条件：${assertion}`,
    `当前第 ${attempt}/${maxAttempts} 次检查`,
    attemptHistory.length
      ? `前序已尝试的修正动作（不要重复相同无效动作）：\n${attemptHistory.map((a, idx) => `  ${idx + 1}. ${a.action} → ${a.error || '已执行'}`).join('\n')}`
      : '',
    `当前屏幕可交互控件：\n${summarizeElements(elements) || '（无控件树，请根据截图判断）'}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return callChatJson(cfg, { system, prompt, imageBase64 });
}

/**
 * 跑后复盘：根据整份 .ad 脚本 + 本次运行的失败/告警/自愈记录，生成一次性修复后的完整脚本
 */
export async function repairFlowFromRun(cfg, { flowPath, scriptContent, steps = [], logTail = '' }) {
  const system =
    '你是资深移动端自动化测试工程师（agent-device .ad 语法）。\n' +
    '用户刚刚跑完一条 .ad 脚本，部分步骤出现了失败、告警或依赖 AI 临时自愈。请基于完整脚本和本次真实执行轨迹，输出一份更稳、更快、跨设备（iPhone/iPad）通用的修复版完整脚本。\n' +
    '严格只输出一个 JSON 对象：\n' +
    '{\n' +
    '  "summary": "一句话中文总结本次修复核心",\n' +
    '  "changes": ["改动点1", "改动点2"],\n' +
    '  "fixedScript": "完整的修复后多行 .ad 脚本"\n' +
    '}\n' +
    '规则：\n' +
    '1. 绝不要使用 --settle、label~= 或正则选择器；\n' +
    '2. 输入框容易丢字时加 --delay-ms 80；\n' +
    '3. 尽量不要写死单一屏幕尺寸的坐标，同名冲突处改用 ai "..." 语义描述；\n' +
    '4. 保留原有注释和整体业务意图，末尾保留 close。';

  const issueLines = steps
    .filter((s) => s.status !== 'passed' || s.healed)
    .map((s) => `- L${s.line || s.index} [${s.status}${s.healed ? '+healed' : ''}] \`${s.label}\` (${s.durationMs}ms)${s.healNote ? ` | 备注: ${s.healNote}` : ''}${s.error ? ` | 错误: ${s.error}` : ''}`)
    .join('\n');

  const prompt = [
    `用例路径：${flowPath}`,
    `原始脚本：\n\`\`\`\n${scriptContent}\n\`\`\``,
    `本次运行的异常与自愈步骤：\n${issueLines || '（无）'}`,
    logTail ? `运行日志尾部：\n\`\`\`\n${logTail.slice(-3500)}\n\`\`\`` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return callChatJson(cfg, { system, prompt });
}

/**
 * 根据自然语言目标 + 当前屏幕控件树生成可直接运行的 .ad 测试脚本
 */
export async function generateFlowScript(cfg, { goal, appId = '', elements = [], imageBase64 = null }) {
  const system =
    '你是移动端自动化测试脚本生成器（agent-device .ad 语法）。' +
    '请根据用户的测试目标、可选 App Bundle ID 以及当前屏幕截图/控件树，生成一段简洁、稳定、可直接运行的 .ad 脚本。' +
    '严格只输出一个 JSON 对象：\n' +
    '{ "suggestedName": "smoke/xxx.ad", "script": "完整多行 .ad 脚本", "notes": "简短中文说明" }\n' +
    '语法规则：\n' +
    '1. 一行一条命令：open <bundleId>、wait \'label="..."\' 15000、press \'label="..."\'、fill \'label="..."\' "文本"、scroll down --until \'label="..."\'、ai "关掉可能出现的更新或活动弹窗"、ai-assert "断言内容"、screenshot、close。\n' +
    '2. 绝不要使用 --settle。\n' +
    '3. 优先使用控件列表里真实存在的 label，末尾加 close。';

  const prompt = [
    `测试目标：${goal}`,
    appId ? `目标 App ID：${appId}` : '',
    `当前屏幕可交互控件：\n${summarizeElements(elements) || '（未抓到当前屏幕控件，请按通用流程并用 ai 步骤兜底）'}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return callChatJson(cfg, { system, prompt, imageBase64 });
}

/**
 * 闭环探索决策器（Observe → Act → Observe）：
 * 支持两种模式：
 * - mode='script'（默认）：按目标走通流程并固化确定性 .ad 脚本
 * - mode='bughunt'：盲测找茬模式，扮演指定 Persona 深度寻找 UI 遮挡/文字截断/断流/白屏/无障碍缺陷并输出结构化 finding
 */
export async function planExploreStep(
  cfg,
  {
    goal,
    appId = '',
    mode = 'script',
    persona = null,
    viewport = null,
    a11ySummary = null,
    appKnowledge = '',
    history = [],
    elements = [],
    imageBase64 = null,
    stepIndex = 1,
    maxSteps = 12,
  },
) {
  const isBugHunt = mode === 'bughunt';
  const personaLine = persona
    ? `你正在扮演用户画像：${persona.name}（${persona.profile}）。请严格以该用户的视角、耐心和关注点来体验和挑刺。\n`
    : '';
  const coordHint =
    viewport && viewport.width && viewport.height
      ? `【重要坐标对齐】当前截图已 1:1 缩放到 ${viewport.width}x${viewport.height} 逻辑点，你在图上看到的像素坐标就是 press x y 的直接坐标（x 范围 0~${viewport.width}，y 范围 0~${viewport.height}），无需任何乘除换算！\n`
      : '';

  const system =
    '你是移动端自动化测试自主探索 Agent（底层工具 agent-device）。' +
    personaLine +
    coordHint +
    (isBugHunt
      ? '你的核心任务是【盲测找茬】：像真实用户一样系统性地探索页面与功能，主动发现白屏、崩溃、按钮点不动、文字截断/溢出、元素被键盘或导航栏遮挡、深色模式对比度不足、报错提示不友好等问题。\n'
      : '你的任务是根据用户的测试目标，观察当前屏幕截图与可交互控件树，一步步在真机上操作完成目标。\n') +
    '严格只输出一个 JSON 对象：\n' +
    '{\n' +
    '  "status": "act" | "done" | "stuck",\n' +
    '  "thought": "简短中文思考（当前看到了什么、为什么要执行这一步或为什么已完成）",\n' +
    '  "intent": "跨设备可复用的简洁中文动作意图（例如：点击底部「我的」标签 / 在手机号输入框输入 13800138000 / 关闭首页弹窗），每次 status=act 必填",\n' +
    '  "action": { "command": "press|fill|scroll|back|wait|open", "args": ["label=\\"...\\""] } 或 null,\n' +
    '  "actions": [{ "command": "fill|press", "args": ["..."], "intent": "..." }] 或 null,\n' +
    '  "finding": { "title": "简短缺陷标题", "severity": "blocker|major|minor|cosmetic", "actual": "实际表现", "expected": "预期表现" } 或 null,\n' +
    '  "assertHint": "当 status=done 时，可选给出一句最终视觉验收断言（如：当前已进入首页且显示用户昵称），否则 null"\n' +
    '}\n' +
    '实战铁律：\n' +
    '0. 【同页批处理提速】如果当前同一页面上需要连续做 2~3 个确定动作（例如填手机号 → 填验证码 → 点登录，或勾选协议 → 点登录），请直接放到 actions 数组里一次返回（最多 3 步），避免反复截屏等待！涉及页面跳转的只需返回单个 action。\n' +
    '1. 【优先语义选择器，尽量少用坐标】只要控件列表里有唯一 label="..." 或 id="..."，action 必须优先使用 label="..." / id="..."！只有在无控件树或同名元素冲突时才退而使用逻辑坐标 press x y / fill x y "文本"（x 和 y 必须是两个独立参数！），绝不能编造 label~= 或 XPath！\n' +
    '2. 若列表中有多个同名控件，直接用 rect 中心整数坐标 press x y 避免 AMBIGUOUS_MATCH。\n' +
    '3. 【卡住即发现】如果某按钮点不动、表单异常报错或页面断流，请立刻在 finding 中记录该问题，然后尝试换一条路径或换一个输入继续探索，不要轻易放弃！\n' +
    '4. 【设置项验证原则】不要一改设置就断言没生效，很多 App 需返回上级再重新进入才会读取新设置。\n' +
    '5. 若当前画面出现明显 UI 截断、元素重叠遮挡、白屏/错误页、乱码或无障碍问题，请填写 finding 字段（没有问题时设为 null，同类问题不要重复报）。\n' +
    '6. 若目标已经达成（或盲测已覆盖完主要入口），立即返回 status="done"，不要多余操作。';

  const historyText = history.length
    ? history
        .slice(-10)
        .map(
          (h, idx) =>
            `  ${idx + 1}. [${h.ok ? '成功' : '失败'}] ${h.line}${h.thought ? ` — ${h.thought}` : ''}${h.error ? `（错误: ${h.error}）` : ''}`,
        )
        .join('\n')
    : '  （尚未执行任何操作）';

  const prompt = [
    appKnowledge ? `【应用专属知识库（请参考其中的页面结构、弹窗与操作规范）】\n${appKnowledge}` : '',
    `探索模式：${isBugHunt ? '盲测找茬（Bug Hunt）' : '目标走通并固化脚本'}`,
    `测试目标：${goal}`,
    appId ? `目标 App ID：${appId}` : '',
    maxSteps > 0 ? `当前进度：第 ${stepIndex}/${maxSteps} 步` : `当前进度：第 ${stepIndex} 步（不限步数，达成目标即返回 done）`,
    a11ySummary ? `【自动静态审计】${a11ySummary}` : '',
    `已执行历史轨迹：\n${historyText}`,
    `当前屏幕可交互控件：\n${summarizeElements(elements) || '（无控件树，请直接根据 1:1 逻辑点截图报坐标 press x y）'}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return callChatJson(cfg, { system, prompt, imageBase64 });
}

/**
 * 视觉 Diff 语义级判定：同时对比基准图(A)与当前图(B)，过滤时间/电量/信号/轮播等动态噪声，
 * 判断是否属于真实 UI 回归。
 */
export async function compareScreenshotsSemantically(
  cfg,
  { imageABase64, imageBBase64, label = '', diffPercent = null, ignoreRegions = [] },
) {
  const system =
    '你是移动端 UI 视觉回归评审专家。你会收到同一测试步骤的两张截图（第一张为基准图 Before，第二张为本次运行图 After）。' +
    '请忽略移动端常见动态噪声（如顶部状态栏时间/电量/信号/Wi-Fi、系统指示条、动态广告轮播图、实时时间戳、轻微字体抗锯齿），' +
    '判断是否发生了真实 UI 回归（例如：布局错位、元素遮挡/重叠、按钮消失、白屏/报错页、主题错乱、关键文案缺失）。\n' +
    '严格只输出一个 JSON 对象：\n' +
    '{\n' +
    '  "verdict": "pass" | "warn" | "regression",\n' +
    '  "summary": "一句话中文结论",\n' +
    '  "noiseItems": ["识别为动态噪声的差异，例如：状态栏时间变化"],\n' +
    '  "realChanges": ["识别为真实 UI 变更或回归的点，若无则为空数组"]\n' +
    '}\n' +
    '规则：\n' +
    '- 只有动态噪声或几乎无差异：verdict="pass"；\n' +
    '- 有轻微非破坏性样式/文案微调：verdict="warn"；\n' +
    '- 有明显布局崩坏、元素缺失、错位、白屏或错误页：verdict="regression"。';

  const prompt = [
    label ? `比对截图：${label}` : '',
    diffPercent !== null && diffPercent !== undefined ? `抗噪后像素差异率：${diffPercent}%` : '',
    ignoreRegions?.length ? `已配置忽略遮罩区域：${ignoreRegions.join(', ')}` : '',
    '请对比图 1（Before 基准）与图 2（After 当前）并输出 JSON 判定结论。',
  ]
    .filter(Boolean)
    .join('\n');

  return callChatJson(cfg, { system, prompt, imagesBase64: [imageABase64, imageBBase64] });
}
