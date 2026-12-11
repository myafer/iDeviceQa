/**
 * 端到端自测：用伪 agent-device 桩驱动整个服务，覆盖
 * 配置加载 → 队列 → 执行 → JUnit 解析 → 产物服务 → 取消 → 失败路径。
 * 不依赖真实设备，也不受 macOS 沙箱对 `ps` 的限制影响。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = 45991;
const base = `http://127.0.0.1:${port}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-qa-selftest-'));
const shim = path.join(rootDir, 'selftest/bin/agent-device');

fs.chmodSync(shim, 0o755);

const configPath = path.join(tmpDir, 'config.json');
fs.writeFileSync(
  configPath,
  JSON.stringify(
    {
      port,
      host: '127.0.0.1',
      token: null,
      agentDeviceBin: shim,
      engine: 'test',
      flowsDir: path.join(rootDir, 'selftest/fixtures/flows'),
      runsDir: path.join(tmpDir, 'runs'),
      maxRuns: 20,
      defaultTimeoutMs: 60000,
      flowTimeoutMs: 30000,
      retries: 0,
      platform: 'ios',
      device: null,
    },
    null,
    2,
  ),
);

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failures.push(name);
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function requestAt(baseUrl, pathname, options = {}) {
  const res = await fetch(baseUrl + pathname, options);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body, text, headers: res.headers };
}

async function request(pathname, options = {}) {
  return requestAt(base, pathname, options);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`等待超时：${label}`);
}

async function waitForRun(id, statuses, timeoutMs = 20000) {
  return waitFor(
    async () => {
      const { body } = await request(`/api/runs/${id}`);
      const run = body?.run;
      if (run && statuses.includes(run.status)) return run;
      if (run && ['passed', 'failed', 'error', 'canceled'].includes(run.status)) {
        throw new Error(`运行 ${id} 提前结束，状态 ${run.status}`);
      }
      return null;
    },
    { timeoutMs, label: `运行 ${id} 进入 ${statuses.join('/')}` },
  );
}

const server = spawn(process.execPath, [path.join(rootDir, 'src/index.mjs')], {
  // 钉住 ps 探测结果，让「test 引擎」的断言不随宿主环境变化
  env: {
    ...process.env,
    DEVICE_QA_CONFIG: configPath,
    DEVICE_QA_FORCE_PS_PROBE: 'ok',
    DEVICE_QA_SHOT_SETTLE_MS: '0',
    DEVICE_QA_AUTO_WAIT_MS: '0',
    DEVICE_QA_MOCK_RESET_APP: '1',
    DEVICE_QA_DISABLE_CRASH_PROBE: '1',
    DEVICE_QA_DISABLE_NATIVE_STREAM: '1',
    FAKE_POPUP_STATE_FILE: path.join(tmpDir, 'popup.state'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => process.stdout.write(`  \x1b[90m| ${d.toString().trimEnd()}\x1b[0m\n`));
server.stderr.on('data', (d) => process.stderr.write(`  \x1b[31m| ${d.toString().trimEnd()}\x1b[0m\n`));

async function shutdown() {
  if (!server.killed) server.kill('SIGTERM');
  await sleep(300);
}

try {
  console.log('\n启动服务…');
  await waitFor(async () => {
    try {
      const { status } = await request('/healthz');
      return status === 200;
    } catch {
      return false;
    }
  }, { label: '服务健康检查', timeoutMs: 15000 });

  console.log('\n基础接口');
  const health = await request('/healthz');
  check('GET /healthz 返回 ok', health.body?.ok === true, JSON.stringify(health.body));
  check('healthz 带 runner 快照', Boolean(health.body?.runner));

  const meta = await request('/api/meta');
  check('GET /api/meta 读到配置', meta.body?.platform === 'ios' && meta.body?.authRequired === false, JSON.stringify(meta.body));
  check('显式配置时引擎不被改写', meta.body?.engine === 'test', String(meta.body?.engine));

  const flows = await request('/api/flows');
  const flowPaths = (flows.body?.flows || []).map((f) => f.path);
  check('GET /api/flows 列出 3 个脚本', flows.body?.flows?.length === 3, flowPaths.join(','));
  check('流程分组正确（root）', flowPaths.every((p) => !p.includes('/')));

  const devices = await request('/api/devices');
  check('GET /api/devices 返回 3 台', devices.body?.devices?.length === 3, JSON.stringify(devices.body?.error));
  check('设备含 simulator 且已启动', devices.body?.devices?.[0]?.kind === 'simulator' && devices.body.devices[0].booted === true);

  console.log('\n用例编辑（页面写用例）');
  const crudPath = 'crud-test.ad';
  const put = await request('/api/flows/' + crudPath, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: "open com.apple.Preferences\nwait 'label=\"Settings\"' 8000\nclose\n" }),
  });
  check('PUT 新建用例成功', put.status === 200, String(put.status));
  check('保存时回带校验结果', put.body?.validation?.stepCount === 3, JSON.stringify(put.body?.validation));
  const got = await request('/api/flows/' + crudPath);
  check('GET 读回用例内容', got.body?.content?.includes('Preferences'), String(got.body?.content));
  const listed = await request('/api/flows');
  check('列表里出现新用例', (listed.body?.flows || []).some((f) => f.path === crudPath));

  const badSyntax = await request('/api/flows/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: "open com.apple.Preferences\npress 'label=\"x\"' --settle\nteleport foo\n" }),
  });
  check('校验能挡住 --settle', (badSyntax.body?.errors || []).some((e) => e.includes('--settle')), JSON.stringify(badSyntax.body?.errors));
  check('校验能挡住未知命令', (badSyntax.body?.errors || []).some((e) => e.includes('teleport')), JSON.stringify(badSyntax.body?.errors));
  check('缺 close 时给警告', (badSyntax.body?.warnings || []).some((w) => w.includes('close')), JSON.stringify(badSyntax.body?.warnings));
  const warnCoord = await request('/api/flows/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'open com.example.app\npress 423 815\nclose\n' }),
  });
  check('校验能对硬编码像素坐标给出跨设备告警', (warnCoord.body?.warnings || []).some((w) => w.includes('硬编码像素坐标')));

  const badExt = await request('/api/flows/evil.sh', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'rm -rf /' }),
  });
  check('拒绝写非用例扩展名', badExt.status === 400, String(badExt.status));

  const del = await request('/api/flows/' + crudPath, { method: 'DELETE' });
  check('DELETE 删掉用例', del.body?.deleted === true, String(del.status));
  const afterDel = await request('/api/flows/' + crudPath);
  check('删除后再读 404', afterDel.status === 404, String(afterDel.status));

  console.log('\n通过路径');
  const created = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['pass.ad'], platform: 'ios', label: 'selftest-pass' }),
  });
  check('POST /api/runs 返回 202', created.status === 202, String(created.status));
  const passId = created.body?.run?.id;
  check('运行 ID 已生成', Boolean(passId));

  const passRun = await waitForRun(passId, ['passed'], 25000);
  check('通过运行状态为 passed', passRun.status === 'passed', passRun.status);
  check('JUnit 解析出 1 个用例', passRun.summary.total === 1, JSON.stringify(passRun.summary));
  check('用例结果为 passed', passRun.cases?.[0]?.status === 'passed', JSON.stringify(passRun.cases));
  check('用例耗时已解析', passRun.cases?.[0]?.durationMs === 420, String(passRun.cases?.[0]?.durationMs));
  check('记录了 durationMs', typeof passRun.durationMs === 'number' && passRun.durationMs >= 0);
  check('产物已收集', passRun.urls.artifacts.length >= 2, JSON.stringify(passRun.urls.artifacts));

  const artifactUrl = passRun.urls.artifacts.find((a) => a.path.endsWith('.png'))?.url;
  const artifact = await fetch(base + artifactUrl);
  check('产物可下载', artifact.status === 200, String(artifact.status));
  check('产物 MIME 为 image/png', artifact.headers.get('content-type') === 'image/png');

  const junit = await request(`/api/runs/${passId}/junit`);
  check('GET junit 返回 XML', junit.status === 200 && junit.text.includes('<testcase'));

  const log = await request(`/api/runs/${passId}/log`);
  check('GET log 返回 CLI 输出', log.status === 200 && log.text.includes('[fake]'));

  console.log('\n失败路径');
  const failed = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['fail.ad'], platform: 'ios' }),
  });
  const failRun = await waitForRun(failed.body?.run?.id, ['failed'], 25000);
  check('失败运行状态为 failed', failRun.status === 'failed', failRun.status);
  check('失败用例计数正确', failRun.summary.failed === 1, JSON.stringify(failRun.summary));
  check('失败原因已提取', Boolean(failRun.error?.message) || Boolean(failRun.cases?.[0]?.message), JSON.stringify(failRun.error));

  const missing = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['nope.ad'] }),
  });
  check('不存在的流程返回 404', missing.status === 404, String(missing.status));

  const empty = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  check('缺少 flows 返回 400', empty.status === 400, String(empty.status));

  const badPlatform = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['pass.ad'], platform: 'windows' }),
  });
  check('非法平台返回 400', badPlatform.status === 400, String(badPlatform.status));

  const escape = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['../config.json'] }),
  });
  check('流程路径越界被拒绝', escape.status === 400 || escape.status === 404, String(escape.status));

  console.log('\nsteps 引擎');
  const stepsRun = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['pass.ad'], engine: 'steps', platform: 'ios' }),
  });
  check('steps 引擎接受提交', stepsRun.status === 202, String(stepsRun.status));
  const stepsDone = await waitForRun(stepsRun.body?.run?.id, ['passed'], 25000);
  check('steps 引擎运行通过', stepsDone.status === 'passed', stepsDone.status);
  check('steps 引擎写出 JUnit', stepsDone.summary.total === 1, JSON.stringify(stepsDone.summary));
  check('steps 引擎记录命令形态', stepsDone.command?.includes('(steps)'), JSON.stringify(stepsDone.command));
  const stepsLog = await request(`/api/runs/${stepsDone.id}/log`);
  check('steps 引擎逐步输出到日志', stepsLog.text.includes('第 1/'), stepsLog.text.slice(0, 120));
  const badEngine = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['pass.ad'], engine: 'magic' }),
  });
  check('非法引擎返回 400', badEngine.status === 400, String(badEngine.status));

  console.log('\n队列与取消');
  const queued = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['slow.ad'] }),
  });
  const slowId = queued.body?.run?.id;
  const second = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['pass.ad'] }),
  });
  check('第二个请求进入排队', second.body?.run?.status === 'queued', second.body?.run?.status);

  await waitForRun(slowId, ['running'], 8000);
  const canceled = await request(`/api/runs/${slowId}/cancel`, { method: 'POST' });
  check('取消接口接受请求', canceled.status === 200, String(canceled.status));
  const canceledRun = await waitForRun(slowId, ['canceled'], 12000);
  check('运行状态变为 canceled', canceledRun.status === 'canceled', canceledRun.status);

  const secondRun = await waitForRun(second.body?.run?.id, ['passed'], 25000);
  check('取消后排队的运行继续执行', secondRun.status === 'passed', secondRun.status);

  console.log('\n记录持久化');
  // 被拒绝的请求（缺 flows / 非法平台 / 路径越界 / 流程不存在）不应留下运行记录
  const list = await request('/api/runs?limit=10');
  check('GET /api/runs 只列出 5 次有效运行', list.body?.runs?.length === 5, String(list.body?.runs?.length));
  check('运行记录按时间倒序', list.body?.runs?.[0]?.id === second.body?.run?.id, JSON.stringify(list.body?.runs?.map((r) => r.id)));
  const runFiles = fs.readdirSync(path.join(tmpDir, 'runs'));
  check('每次运行各有目录', runFiles.length === 5, runFiles.join(','));
  check('run.json 已落盘', fs.existsSync(path.join(tmpDir, 'runs', passId, 'run.json')));

  console.log('\nV1+V2 新能力（关键步骤截图、录屏、统计、定时/监听、实时画面与单步）');
  const recSubmit = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      flows: ['pass.ad'],
      engine: 'steps',
      platform: 'ios',
      screenshotMode: 'key',
      recordVideo: true,
      keepVideoOnPass: true,
    }),
  });
  const recRun = await waitForRun(recSubmit.body?.run?.id, ['passed'], 25000);
  check('关键步骤截图已生成', recRun.urls.artifacts.some((a) => a.path.startsWith('step-') && a.path.endsWith('.png')), JSON.stringify(recRun.urls.artifacts));
  check('steps 引擎记录结构化步骤', Array.isArray(recRun.cases?.[0]?.steps) && recRun.cases[0].steps.length > 0, JSON.stringify(recRun.cases));
  check('steps 引擎录屏产物已生成', recRun.urls.artifacts.some((a) => a.path.endsWith('.mp4')), JSON.stringify(recRun.urls.artifacts));

  const videoArt = recRun.urls.artifacts.find((a) => a.path.endsWith('.mp4'));
  const rangeRes = await fetch(base + videoArt.url, { headers: { Range: 'bytes=0-3' } });
  check('视频产物支持 Range 206 跳转播放', rangeRes.status === 206, String(rangeRes.status));

  const debugBundle = await request(`/api/runs/${recRun.id}/debug-bundle`);
  check('GET debug-bundle 返回排障 Markdown', debugBundle.status === 200 && debugBundle.body?.markdown?.includes(recRun.id));

  const statsRes = await request('/api/stats');
  check('GET /api/stats 返回统计与趋势', statsRes.status === 200 && statsRes.body?.totalRuns >= 6 && Array.isArray(statsRes.body?.trend));

  const rerunRes = await request(`/api/runs/${failRun.id}/rerun`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ onlyFailed: true }),
  });
  check('POST rerun 仅重跑失败用例成功', rerunRes.status === 202 && Boolean(rerunRes.body?.run?.id), String(rerunRes.status));
  await waitForRun(rerunRes.body?.run?.id, ['failed'], 25000);

  const schedCreate = await request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '冒烟巡检', type: 'interval', everyMinutes: 30, flows: ['pass.ad'], recordVideo: true }),
  });
  check('POST /api/schedules 创建定时任务', schedCreate.status === 201 && Boolean(schedCreate.body?.schedule?.id), String(schedCreate.status));
  const schedId = schedCreate.body?.schedule?.id;
  const schedTrig = await request(`/api/schedules/${schedId}/trigger`, { method: 'POST' });
  check('POST /api/schedules/:id/trigger 立即触发', schedTrig.status === 202 && Boolean(schedTrig.body?.run?.id));
  await waitForRun(schedTrig.body?.run?.id, ['passed'], 25000);
  const schedDel = await request(`/api/schedules/${schedId}`, { method: 'DELETE' });
  check('DELETE /api/schedules/:id 删除成功', schedDel.status === 200 && schedDel.body?.deleted === true);

  const watchCreate = await request('/api/watches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'flows', name: '脚本保存监听', enabled: false }),
  });
  check('POST /api/watches 创建监听规则', watchCreate.status === 201 && Boolean(watchCreate.body?.watch?.id));
  await request(`/api/watches/${watchCreate.body?.watch?.id}`, { method: 'DELETE' });

  const inspectCap = await request('/api/inspector/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platform: 'ios' }),
  });
  check('POST /api/inspector/capture 返回截屏与控件树', inspectCap.status === 200 && inspectCap.body?.ok === true && inspectCap.body?.elements?.length === 2);

  const inspectAct = await request('/api/inspector/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ line: 'press \'label="学习"\'', platform: 'ios' }),
  });
  check('POST /api/inspector/action 单步执行成功', inspectAct.status === 200 && inspectAct.body?.ok === true);

  const frameRes = await fetch(base + '/api/device/frame?platform=ios');
  const frameBuf = Buffer.from(await frameRes.arrayBuffer());
  check(
    'GET /api/device/frame 返回实时画面帧（PNG/JPEG）',
    frameRes.status === 200 && /image\/(png|jpeg)/.test(frameRes.headers.get('content-type') || '') && frameBuf.length > 64,
  );

  const streamAbort = new AbortController();
  const streamRes = await fetch(base + '/api/device/stream?platform=ios&fps=5', { signal: streamAbort.signal });
  const streamCt = streamRes.headers.get('content-type') || '';
  const reader = streamRes.body.getReader();
  const firstChunk = await reader.read();
  streamAbort.abort();
  check(
    'GET /api/device/stream 返回 MJPEG multipart 实时投屏流',
    streamRes.status === 200 && streamCt.includes('multipart/x-mixed-replace') && (firstChunk.value?.length || 0) > 20,
  );

  const cssRes = await fetch(base + '/app.css');
  const jsRes = await fetch(base + '/app.js');
  const modRes = await Promise.all(
    ['/js/core.js', '/js/flows.js', '/js/editor.js', '/js/runs.js', '/js/inspector.js', '/js/views.js', '/js/explore.js', '/js/agent-cli.js', '/js/projects.js'].map((p) => fetch(base + p)),
  );
  check(
    '静态资源 /app.css、/app.js 与全部前端 ES 模块正常提供',
    cssRes.status === 200 &&
      jsRes.status === 200 &&
      modRes.every((r) => r.status === 200 && (r.headers.get('content-type') || '').includes('javascript')),
  );

  console.log('\nAI 自愈（弹窗挡路自动清理并重试）+ 自然语言步骤 + 闭环探索 + 定位缓存 + 语义 Diff');
  let aiIntentCalls = 0;
  const mockAiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const payload = JSON.parse(raw || '{}');
      const userMsg = JSON.stringify(payload.messages || []);
      let reply;
      if (userMsg.includes('比对截图：')) {
        reply = {
          verdict: 'pass',
          summary: '仅状态栏时间变化，无真实 UI 回归',
          noiseItems: ['顶部状态栏时间变化'],
          realChanges: [],
        };
      } else if (userMsg.includes('已执行历史轨迹：')) {
        if (userMsg.includes('[成功] press')) {
          reply = {
            status: 'done',
            thought: '已成功进入学习页面，目标完成',
            action: null,
            assertHint: '当前已进入学习页',
          };
        } else {
          reply = {
            status: 'act',
            thought: '点击学习按钮进入学习页',
            action: { command: 'press', args: ['label="学习"'] },
            finding: userMsg.includes('盲测找茬')
              ? { title: '顶部标题栏文字在大字号下轻微截断', severity: 'major', actual: '右侧文字被截断', expected: '完整显示标题' }
              : null,
            assertHint: null,
          };
        }
      } else if (userMsg.includes('断言条件')) {
        reply = { ok: true, reason: '学习首页已展示' };
      } else if (userMsg.includes('原始脚本：')) {
        reply = {
          summary: '补充 --delay-ms 80 与弹窗兜底',
          changes: ['优化输入稳定性'],
          fixedScript: 'open com.example.app\nwait \'label="学习"\' 15000\nclose\n',
        };
      } else if (userMsg.includes('测试目标：')) {
        reply = { suggestedName: 'smoke/ai-gen.ad', script: 'open com.example.app\nwait \'label="学习"\' 15000\nclose\n', notes: 'AI 自动生成' };
      } else if (userMsg.includes('意图：')) {
        aiIntentCalls += 1;
        if (userMsg.includes('点击学习入口')) {
          reply = { shouldAct: true, reason: '找到学习入口并点击', action: { command: 'press', args: ['label="学习"'] } };
        } else {
          reply = { shouldAct: false, reason: '当前无弹窗需要关闭', action: null };
        }
      } else {
        reply = {
          kind: 'popup',
          diagnosis: '检测到版本更新弹窗挡住了学习页',
          action: { command: 'press', args: ['label="跳过更新"'] },
          retryOriginal: true,
          suggestedLine: null,
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  await new Promise((r) => mockAiServer.listen(0, '127.0.0.1', r));
  const aiPort = mockAiServer.address().port;

  try {
    const aiCfgRes = await request('/api/ai/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: `http://127.0.0.1:${aiPort}/v1`, model: 'mock-vision', apiKey: 'sk-test', enabled: true }),
    });
    check('PUT /api/ai/config 保存 AI 配置', aiCfgRes.status === 200 && aiCfgRes.body?.ai?.configured === true);

    const popupFlow = 'ai-heal-test.ad';
    await request('/api/flows/' + popupFlow, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: 'open com.example.app\nwait \'label="学习"\' 5000\nai "如果有广告弹窗就关掉"\nai-assert "已进入学习页"\nclose\n',
      }),
    });
    fs.writeFileSync(path.join(tmpDir, 'popup.state'), 'blocked');

    const healSubmit = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flows: [popupFlow], engine: 'steps', platform: 'ios', aiHeal: true }),
    });
    const healRun = await waitForRun(healSubmit.body?.run?.id, ['passed'], 25000);
    check('弹窗挡路时 AI 自愈清理并重试通过', healRun.status === 'passed', healRun.status);
    check('步骤记录标记了 AI 自愈', (healRun.cases?.[0]?.steps || []).some((s) => s.healed === true));

    const genRes = await request('/api/ai/generate-flow', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: '打开应用进入学习页', platform: 'ios' }),
    });
    check('POST /api/ai/generate-flow 生成脚本', genRes.status === 200 && genRes.body?.script?.includes('open'));

    const repairRes = await request(`/api/runs/${healRun.id}/ai-repair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: popupFlow }),
    });
    check('POST /api/runs/:id/ai-repair 复盘生成修复脚本', repairRes.status === 200 && repairRes.body?.fixedScript?.includes('open') && repairRes.body?.validation?.ok === true);

    const { sanitizeAiAction, matchDynamicSelector } = await import(path.join(rootDir, 'src/steps.mjs'));
    const dyn1 = matchDynamicSelector(
      'label~="课程"',
      [
        { label: '七年级数学课程', selector: 'label="七年级数学课程"', rect: { x: 10, y: 100, width: 200, height: 50 } },
        { label: '七年级语文课程', selector: 'label="七年级语文课程"', rect: { x: 10, y: 180, width: 200, height: 50 } },
      ],
      { nth: 2 },
    );
    check('matchDynamicSelector 支持 label~= 包含匹配 + --nth 选第 2 项', dyn1?.args?.[0] === 'label="七年级语文课程"');
    const dyn2 = matchDynamicSelector(
      'label="语文·必背古诗(3/10)"',
      [{ label: '语文·必背古诗(4/10)', selector: 'label="语文·必背古诗(4/10)"', rect: { x: 10, y: 100, width: 200, height: 50 } }],
      { allowDrift: true },
    );
    check('matchDynamicSelector 0-token 自动容错动态数据漂移 (3/10) → (4/10)', dyn2?.args?.[0] === 'label="语文·必背古诗(4/10)"');

    const repeatSub = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flows: ['pass.ad'], engine: 'steps', platform: 'ios', repeat: 3, cleanLaunch: true }),
    });
    const repeatRun = await waitForRun(repeatSub.body?.run?.id, ['passed'], 20000);
    check(
      'POST /api/runs repeat=3 稳定性连跑压测产出 3 轮结果',
      repeatRun.status === 'passed' && repeatRun.cases?.length === 3 && repeatRun.cases[2].name.includes('[第3/3轮]'),
    );

    // reset-app + HTTP hook 数据复位 + --scroll + --expect 端到端测试
    let hookCalled = false;
    const hookServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        hookCalled = req.method === 'POST' && body.includes('qa01');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"reset":true}');
      });
    });
    await new Promise((r) => hookServer.listen(0, '127.0.0.1', r));
    const hookPort = hookServer.address().port;
    const hookFlow = 'stability-hook-test.ad';
    try {
      await request('/api/flows/' + hookFlow, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content:
            `hook POST http://127.0.0.1:${hookPort}/reset '{"account":"\${ACC}"}'\n` +
            `reset-app com.example.app\n` +
            `open com.example.app\n` +
            `press 'label="学习"' --scroll 2 --expect 'label="学习"'\n` +
            `close\n`,
        }),
      });
      const hookRunSub = await request('/api/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flows: [hookFlow], engine: 'steps', platform: 'ios', env: { ACC: 'qa01' } }),
      });
      const hookRun = await waitForRun(hookRunSub.body?.run?.id, ['passed'], 20000);
      check(
        'reset-app + HTTP hook 数据复位 + --scroll/--expect 端到端通过',
        hookRun.status === 'passed' && hookCalled === true,
        `status=${hookRun.status} hookCalled=${hookCalled}`,
      );
      await request('/api/flows/' + hookFlow, { method: 'DELETE' });
    } finally {
      hookServer.close();
    }
    const g1 = sanitizeAiAction({ command: 'press', args: ['x=660,y=723'] });
    check('Action Guard 清洗 x=660,y=723 → ["660","723"]', g1.args[0] === '660' && g1.args[1] === '723');
    const g1b = sanitizeAiAction({ command: 'press', args: ['31 57'] });
    check('Action Guard 清洗空格坐标 "31 57" → ["31","57"]', g1b.args[0] === '31' && g1b.args[1] === '57');
    const g2 = sanitizeAiAction(
      { command: 'fill', args: ['label~="验证码"'] },
      { originalCommand: 'fill', originalArgs: ['label="请输入验证码"', '123456'], elements: [{ placeholder: '请输入验证码', rect: { x: 100, y: 200, width: 200, height: 40 } }] },
    );
    check('Action Guard 转换 label~= 并补回 fill 文本', g2.args[0] === '200' && g2.args[1] === '220' && g2.args[2] === '123456');

    const reportHtml = await request(`/api/runs/${healRun.id}/report.html`);
    check('GET report.html 导出离线 HTML 报告', reportHtml.status === 200 && reportHtml.text.includes('device-qa 离线测试报告'));
    check(
      '离线报告不泄露本机原始文件路径',
      !reportHtml.text.includes('原始文件：') && !reportHtml.text.includes(tmpDir),
    );
    check(
      '离线报告包含横向页面流转图（Screen Flow Map）',
      reportHtml.text.includes('Screen Flow Map') && reportHtml.text.includes('flow-map'),
    );

    // 单元测试：1x 逻辑点推断 + 0-token 无障碍审计 + 闪退日志哨兵
    const { inferLogicalSize } = await import(path.join(rootDir, 'src/inspector.mjs'));
    const lpIphone = inferLogicalSize({ platform: 'ios', device: 'test-iphone-16', imageSize: { width: 1290, height: 2796 }, viewport: null });
    check('inferLogicalSize 正确推算 iPhone @3x → 430x932 逻辑点', lpIphone?.width === 430 && lpIphone?.height === 932);

    const { auditAccessibility, checkRecentCrash } = await import(path.join(rootDir, 'src/diagnostics.mjs'));
    const a11yRes = auditAccessibility(
      [
        { type: 'Button', label: '', hittable: true, rect: { x: 40, y: 120, width: 24, height: 24 } },
        { type: 'Button', label: '确定', hittable: true, rect: { x: 100, y: 200, width: 120, height: 48 } },
      ],
      { platform: 'ios', viewport: { width: 430, height: 932 } },
    );
    check(
      'auditAccessibility 0-token 检出无名控件与过小触控热区 (<44pt)',
      !a11yRes.ok && a11yRes.unnamed.length === 1 && a11yRes.smallTargets.length === 1,
    );

    const fakeCrashDir = path.join(tmpDir, 'crashes');
    fs.mkdirSync(fakeCrashDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeCrashDir, 'demoapp-2026-12-04.ips'),
      JSON.stringify({ app_name: 'demoapp', bundleID: 'com.example.app', bug_type: '309' }) + '\n',
    );
    const crashRes = await checkRecentCrash({ platform: 'ios', appId: 'com.example.app', sinceMs: Date.now() - 5000, crashDir: fakeCrashDir });
    check('checkRecentCrash 哨兵捕获最新 .ips 崩溃报告', crashRes.crashed === true && crashRes.crashFile === 'demoapp-2026-12-04.ips');

    // 跨设备语义化固化测试（彻底消灭探索固化脚本中的硬编码死坐标）
    const { portableScriptLine } = await import(path.join(rootDir, 'src/explore.mjs'));
    const p1 = portableScriptLine({
      command: 'press',
      args: ['120', '220'],
      intent: '点击学习按钮',
      elements: [{ selector: 'label="学习"', rect: { x: 100, y: 200, width: 80, height: 40 } }],
    });
    check('portableScriptLine 坐标命中唯一控件时自动升级为语义选择器', p1 === 'press \'label="学习"\'');
    const p2 = portableScriptLine({
      command: 'fill',
      args: ['556', '376', '13800138000'],
      intent: '在手机号输入框输入 13800138000',
      elements: [],
    });
    check('portableScriptLine 无控件树时转为跨设备 ai 语义步骤而非死坐标', p2.startsWith('ai ') && !p2.includes('556'));

    // 应用知识库 CRUD + 按 Bundle ID 匹配（含通配）
    const kbCreate = await request('/api/knowledge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '示例应用',
        appIds: ['com.example.*', 'com.example.app.prod'],
        navigation: '底部 Tab：学习 / 我的',
        popups: '更新弹窗点跳过',
        recoveryRules: '误入直播间按返回并切到我的',
      }),
    });
    const kbId = kbCreate.body?.item?.id;
    const kbLookup = await request('/api/knowledge?appId=' + encodeURIComponent('com.example.app'));
    check(
      'POST/GET /api/knowledge 应用知识库创建并支持 Bundle ID 通配匹配',
      kbCreate.status === 201 && kbLookup.status === 200 && kbLookup.body?.item?.id === kbId,
    );
    await request(`/api/knowledge/${kbId}`, { method: 'DELETE' });

    // 本机 AI Agent CLI 探测接口（含 qodercli 与模型下拉目录）+ 默认模型持久化 + 项目自我进化记忆
    const cliProvs = await request('/api/agent-cli/providers');
    check(
      'GET /api/agent-cli/providers 探测本机 AI CLI 并返回模型选择目录',
      cliProvs.status === 200 &&
        Array.isArray(cliProvs.body?.providers) &&
        cliProvs.body.providers.length === 4 &&
        cliProvs.body.providers.every((p) => Array.isArray(p.models) && p.models.length >= 2),
    );

    const projCreate = await request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '示例应用',
        appIds: ['com.example.app'],
        flowDir: 'demo-app-test',
        repoPath: rootDir,
        gitUrl: 'git@github.com:org/demo-app.git',
        navigation: '底部 Tab：学习 / 我的',
      }),
    });
    const projId = projCreate.body?.project?.id;
    const projMem = await request(`/api/projects/${projId}/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '领取新人礼弹窗可点左上角关闭按钮跳过', category: 'popup', source: 'claude' }),
    });
    const projMemDup = await request(`/api/projects/${projId}/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '领取新人礼弹窗可点左上角关闭按钮跳过', category: 'popup', source: 'claude' }),
    });
    const projPopupAdd = await request(`/api/projects/${projId}/popup-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: '下次再说' }),
    });
    const projCompact = await request(`/api/projects/${projId}/compact-memories`, { method: 'POST' });
    const projRead = await request(`/api/projects/${projId}`);
    check(
      'POST/GET /api/projects 创建项目、写入记忆命中加权、0-token 弹窗规则与提纯合并',
      projCreate.status === 201 &&
        projMem.status === 201 &&
        projMemDup.status === 201 &&
        projPopupAdd.status === 201 &&
        projCompact.status === 200 &&
        (projRead.body?.project?.memories || []).length === 1 &&
        Number(projRead.body?.project?.memories?.[0]?.hits) === 2 &&
        (projRead.body?.project?.popupRules || []).includes('下次再说') &&
        projRead.body?.project?.repoPath === rootDir,
    );
    const lineStatsRes = await request('/api/stats/lines?flow=pass.ad');
    check('GET /api/stats/lines 返回行级稳定性画像', lineStatsRes.status === 200 && typeof lineStatsRes.body?.lines === 'object');

    // 项目维度隔离：运行记录 / 统计 / 定时任务 / 环境预设 / 按项目清空
    const projRunSub = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flows: ['pass.ad'], projectId: projId, platform: 'ios' }),
    });
    const projRunId = projRunSub.body?.run?.id;
    const projRunDone = projRunId ? await waitForRun(projRunId, ['passed', 'failed', 'error']) : null;
    const projRunsList = await request(`/api/runs?projectId=${encodeURIComponent(projId)}`);
    const otherRunsList = await request('/api/runs?projectId=proj-nonexistent');
    const projStatsRes = await request(`/api/stats?projectId=${encodeURIComponent(projId)}`);
    const projListWithStats = await request('/api/projects');
    const projEntry = (projListWithStats.body?.projects || []).find((p) => p.id === projId);
    check(
      '运行记录与统计支持按 projectId 维度隔离（含项目卡片 runStats）',
      projRunDone?.status === 'passed' &&
        projRunDone?.projectId === projId &&
        (projRunsList.body?.runs || []).some((r) => r.id === projRunId) &&
        (otherRunsList.body?.runs || []).length === 0 &&
        Number(projStatsRes.body?.totalRuns || 0) >= 1 &&
        Number(projEntry?.runStats?.totalRuns || 0) >= 1,
    );
    const projSchedCreate = await request('/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '项目巡检', flows: ['pass.ad'], everyMinutes: 30, projectId: projId }),
    });
    const projSchedId = projSchedCreate.body?.schedule?.id;
    const projSchedHit = await request(`/api/schedules?projectId=${encodeURIComponent(projId)}`);
    const projSchedMiss = await request('/api/schedules?projectId=proj-nonexistent');
    check(
      '定时任务支持按 projectId 维度隔离',
      projSchedCreate.status === 201 &&
        (projSchedHit.body?.schedules || []).some((s) => s.id === projSchedId) &&
        !(projSchedMiss.body?.schedules || []).some((s) => s.id === projSchedId),
    );
    if (projSchedId) await request(`/api/schedules/${projSchedId}`, { method: 'DELETE' });
    const projClearRes = await request(`/api/runs?projectId=${encodeURIComponent(projId)}`, { method: 'DELETE' });
    const projRunsAfterClear = await request(`/api/runs?projectId=${encodeURIComponent(projId)}`);
    const allRunsAfterProjClear = await request('/api/runs');
    check(
      'DELETE /api/runs?projectId=... 只清空当前项目记录，不影响其他运行',
      projClearRes.status === 200 &&
        (projClearRes.body?.deleted || []).includes(projRunId) &&
        (projRunsAfterClear.body?.runs || []).length === 0 &&
        (allRunsAfterProjClear.body?.runs || []).length >= 1,
    );

    await request(`/api/projects/${projId}`, { method: 'DELETE' });
    fs.rmSync(path.join(rootDir, 'selftest/fixtures/flows', 'demo-app-test'), { recursive: true, force: true });
    const cliCfgSave = await request('/api/agent-cli/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        defaultProvider: 'qodercli',
        defaultModels: { qodercli: 'ultimate', claude: 'claude-sonnet-4-6' },
        runtimeMode: 'agent',
      }),
    });
    const cliCfgRead = await request('/api/agent-cli/config');
    check(
      'PUT/GET /api/agent-cli/config 持久化默认 CLI、默认模型与 runtimeMode',
      cliCfgSave.status === 200 &&
        cliCfgRead.body?.config?.defaultProvider === 'qodercli' &&
        cliCfgRead.body?.config?.defaultModels?.qodercli === 'ultimate' &&
        cliCfgRead.body?.config?.defaultModels?.claude === 'claude-sonnet-4-6' &&
        cliCfgRead.body?.config?.runtimeMode === 'agent',
    );
    await request('/api/agent-cli/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runtimeMode: 'auto' }),
    });
    const { buildAgentTaskPrompt, createPersistentAgentSession } = await import(path.join(rootDir, 'src/agent-cli.mjs'));
    // 用 mock claude stream-json 可执行文件验证常驻 Agent 会话单进程多轮复用 + 优雅关闭
    const mockClaudeBin = path.join(tmpDir, 'mock-claude-stream.mjs');
    fs.writeFileSync(
      mockClaudeBin,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turn = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  turn += 1;
  const payload = turn === 1
    ? { done: false, reason: '点击首页', action: { command: 'press', args: ['label="首页"'] } }
    : { pass: true, loading: false, reason: '断言通过 (turn 2)' };
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(payload) }) + '\\n');
});
`,
      'utf8',
    );
    fs.chmodSync(mockClaudeBin, 0o755);
    const persistSess = createPersistentAgentSession({
      cfg: { rootDir },
      resolvedCli: { provider: 'claude', name: 'MockClaude', bin: mockClaudeBin, model: '' },
      flowName: 'persist-test.ad',
    });
    const persIntent = await persistSess.planIntent({ intent: '点击首页', elements: [] });
    const persAssert = await persistSess.verifyAssertion({ assertion: '已进入首页', elements: [] });
    const stBeforeClose = persistSess.getStats();
    persistSess.close();
    const stAfterClose = persistSess.getStats();
    check(
      'createPersistentAgentSession 单进程常驻完成多轮 planIntent + verifyAssertion 并随用例结束关闭',
      persIntent.shouldAct === true &&
        persIntent.action?.command === 'press' &&
        persAssert.ok === true &&
        persAssert.status === 'pass' &&
        stBeforeClose.turns === 2 &&
        stBeforeClose.alive === true &&
        stAfterClose.alive === false,
    );
    const cliPrompt = buildAgentTaskPrompt({
      cfg: { flowsDir: path.join(rootDir, 'flows'), port: 4599 },
      goal: '跑通登录页',
      appId: 'com.example.app',
      mode: 'explore',
      platform: 'ios',
      project: {
        name: 'DemoApp',
        flowDir: 'demo-app',
        repoPath: '/tmp/demo-app-repo',
        memories: [{ category: 'popup', text: '首次打开有青少年弹窗，点我知道了' }],
      },
    });
    check(
      'buildAgentTaskPrompt 注入 MCP 指引、项目代码路径与进化记忆',
      cliPrompt.includes('device-qa MCP') &&
        cliPrompt.includes('严禁写死单一设备') &&
        cliPrompt.includes('/tmp/demo-app-repo') &&
        cliPrompt.includes('青少年弹窗') &&
        cliPrompt.includes('[MEMORY]'),
    );

    // ── 设备池、占用锁与多用户脚本调用 ─────────────────────────
    const poolRes = await request('/api/devices/pool');
    check(
      'GET /api/devices/pool 返回宿主机信息、汇总与设备列表',
      poolRes.status === 200 &&
        Boolean(poolRes.body?.host?.hostname) &&
        typeof poolRes.body?.summary?.total === 'number' &&
        Array.isArray(poolRes.body?.devices),
    );
    const aliceCreate = await request('/api/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'alice', role: 'member' }),
    });
    const aliceToken = aliceCreate.body?.user?.token;
    const aliceId = aliceCreate.body?.user?.id;
    check(
      'POST /api/users 创建团队成员并生成专属 API Token',
      aliceCreate.status === 201 && Boolean(aliceId) && String(aliceToken || '').startsWith('dqa_'),
    );
    const meAsAlice = await request('/api/me', {
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    check(
      '专属 Bearer Token 自动解析为对应多用户身份',
      meAsAlice.status === 200 && meAsAlice.body?.actor?.name === 'alice' && meAsAlice.body?.actor?.via === 'token',
    );
    const leaseAlice = await request('/api/devices/lease', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ device: 'iPhone 16 Pro', platform: 'ios', ttlMinutes: 15, note: '回归调试' }),
    });
    check(
      'POST /api/devices/lease 成功锁定设备并记录占用人',
      leaseAlice.status === 200 && leaseAlice.body?.lease?.owner === 'alice' && leaseAlice.body?.lease?.remainingSec > 0,
    );
    const bobBlockedRun = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-qa-user': 'bob' },
      body: JSON.stringify({ flows: ['pass.ad'], platform: 'ios', device: 'iPhone 16 Pro' }),
    });
    check(
      '他人向已被锁定调试的设备提交脚本返回 409 DEVICE_LOCKED',
      bobBlockedRun.status === 409 && bobBlockedRun.body?.error === 'DEVICE_LOCKED',
    );
    const aliceOwnRun = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ flows: ['pass.ad'], platform: 'ios', device: 'iPhone 16 Pro' }),
    });
    check(
      '占用者本人可通过专属 Token 向已锁定设备提交脚本并记录 triggeredBy',
      aliceOwnRun.status === 202 && aliceOwnRun.body?.run?.triggeredBy === 'alice',
    );
    const aliceUnleasedRun = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ flows: ['pass.ad'], platform: 'ios', device: 'iPad Pro 13-inch' }),
    });
    check(
      '已占用设备的用户向未占用的其他设备提交脚本返回 409 DEVICE_NOT_LEASED',
      aliceUnleasedRun.status === 409 && aliceUnleasedRun.body?.error === 'DEVICE_NOT_LEASED',
    );
    const leaseAlice2 = await request('/api/devices/lease', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ device: 'iPad Pro 13-inch', platform: 'ios', ttlMinutes: 15 }),
    });
    const aliceSecondRun = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ flows: ['pass.ad'], platform: 'ios', device: 'iPad Pro 13-inch' }),
    });
    check(
      '同一用户可同时占用多台设备，并向全部已占用设备提交脚本',
      leaseAlice2.status === 200 && aliceSecondRun.status === 202 && aliceSecondRun.body?.run?.triggeredBy === 'alice',
    );
    await request('/api/devices/lease', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ device: 'iPad Pro 13-inch' }),
    });
    const releaseAlice = await request('/api/devices/lease', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ device: 'iPhone 16 Pro' }),
    });
    check('DELETE /api/devices/lease 释放设备占用成功', releaseAlice.status === 200 && releaseAlice.body?.released === true);
    if (aliceId) await request(`/api/users/${aliceId}`, { method: 'DELETE' });

    // 盲测找茬模式（Bug Hunt + Persona + 结构化 findings）
    const bugHuntRes = await request('/api/ai/explore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        goal: '大字号下检查学习页是否存在截断或遮挡',
        appId: 'com.example.app',
        mode: 'bughunt',
        personaId: 'senior',
        platform: 'ios',
        maxSteps: 5,
      }),
    });
    check(
      '盲测找茬模式（bughunt + persona）产出结构化 findings 与 Markdown 缺陷报告',
      bugHuntRes.status === 200 &&
        bugHuntRes.body?.mode === 'bughunt' &&
        (bugHuntRes.body?.findings || []).length >= 1 &&
        String(bugHuntRes.body?.findingsMarkdown || '').includes('AI 盲测缺陷报告'),
      JSON.stringify(bugHuntRes.body?.findings?.length),
    );

    // 1) 闭环探索 → 轨迹固化
    const exploreRes = await request('/api/ai/explore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: '打开应用并进入学习页', appId: 'com.example.app', platform: 'ios', maxSteps: 5 }),
    });
    check(
      'POST /api/ai/explore 闭环探索并固化确定性 .ad 脚本',
      exploreRes.status === 200 &&
        exploreRes.body?.status === 'done' &&
        exploreRes.body?.script?.includes('open com.example.app') &&
        exploreRes.body?.script?.includes('press \'label="学习"\'') &&
        exploreRes.body?.script?.includes('ai-assert "当前已进入学习页"') &&
        exploreRes.body?.validation?.ok === true,
      JSON.stringify(exploreRes.body?.status),
    );

    const hintsRes = await request('/api/ai/explore/app-hints');
    check('GET /api/ai/explore/app-hints 返回常用 App ID 推荐', hintsRes.status === 200 && Array.isArray(hintsRes.body?.appIds));

    const asyncExpStart = await request('/api/ai/explore/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: '异步探索学习页', appId: 'com.example.app', platform: 'ios', maxSteps: 5 }),
    });
    const asyncExpDone = await waitFor(
      async () => {
        const r = await request(`/api/ai/explore/${encodeURIComponent(asyncExpStart.body?.sessionId || '')}`);
        return r.body?.state && r.body.state !== 'running' ? r.body : null;
      },
      { timeoutMs: 15000, label: '异步探索完成' },
    );
    check(
      'POST /api/ai/explore/start 异步流式探索完成并产出脚本',
      asyncExpStart.status === 202 && asyncExpDone?.state === 'done' && asyncExpDone?.result?.script?.includes('press \'label="学习"\''),
      JSON.stringify(asyncExpDone?.state),
    );

    // 2) AI 定位缓存（首次调模型 + 写缓存；第二次 0-token 命中；支持一键固化）
    const cacheFlow = 'ai-cache-test.ad';
    await request('/api/flows/' + cacheFlow, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'open com.example.app\nai "点击学习入口"\nclose\n' }),
    });
    const beforeCalls = aiIntentCalls;
    const cacheRun1Sub = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flows: [cacheFlow], engine: 'steps', platform: 'ios' }),
    });
    const cacheRun1 = await waitForRun(cacheRun1Sub.body?.run?.id, ['passed'], 20000);
    const afterRun1Calls = aiIntentCalls;
    const cacheRun2Sub = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flows: [cacheFlow], engine: 'steps', platform: 'ios' }),
    });
    const cacheRun2 = await waitForRun(cacheRun2Sub.body?.run?.id, ['passed'], 20000);
    const afterRun2Calls = aiIntentCalls;
    check(
      'AI 定位缓存二次运行 0-token 命中（不再调大模型）',
      cacheRun1.status === 'passed' &&
        cacheRun2.status === 'passed' &&
        afterRun1Calls === beforeCalls + 1 &&
        afterRun2Calls === afterRun1Calls &&
        (cacheRun2.cases?.[0]?.steps || []).some((s) => s.cacheHit === true),
      `calls=${beforeCalls}->${afterRun1Calls}->${afterRun2Calls}`,
    );

    const cacheList = await request('/api/ai/cache?flow=' + encodeURIComponent(cacheFlow));
    check('GET /api/ai/cache 返回缓存条目与命中次数', cacheList.status === 200 && cacheList.body?.count >= 1 && cacheList.body?.totalHits >= 1);

    const freezeRes = await request('/api/flows/freeze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: cacheFlow, platform: 'ios', apply: true }),
    });
    check(
      'POST /api/flows/freeze 一键固化 ai 步骤为确定性指令',
      freezeRes.status === 200 &&
        freezeRes.body?.replacedCount === 1 &&
        freezeRes.body?.content?.includes('press \'label="学习"\''),
    );
    await request('/api/flows/' + cacheFlow, { method: 'DELETE' });

    // 3) 子流程复用（include）+ 数据驱动（dataset）
    const subFlow = 'common-open.ad';
    const mainFlow = 'include-main.ad';
    await request('/api/flows/' + subFlow, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'open ${APP_ID}\nclose\n' }),
    });
    await request('/api/flows/' + mainFlow, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'include common-open.ad APP_ID=com.example.app\npress \'label="${TAB}"\'\nclose\n' }),
    });
    const incRunSub = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        flows: [mainFlow],
        engine: 'steps',
        platform: 'ios',
        dataset: [{ TAB: '学习' }, { TAB: '学习' }],
      }),
    });
    const incRun = await waitForRun(incRunSub.body?.run?.id, ['passed'], 20000);
    check(
      'include 子流程展开 + dataset 数据驱动双组执行通过',
      incRun.status === 'passed' &&
        incRun.cases?.length === 2 &&
        incRun.cases[0].name.includes('[数据#1]') &&
        incRun.cases[1].name.includes('[数据#2]'),
      `cases=${incRun.cases?.length}`,
    );
    await request('/api/flows/' + mainFlow, { method: 'DELETE' });
    await request('/api/flows/' + subFlow, { method: 'DELETE' });

    // 4) 视觉 Diff 语义抗噪判定
    const imgA = (cacheRun1.urls?.artifacts || []).find((a) => /\.png$/i.test(a.path));
    const imgB = (cacheRun2.urls?.artifacts || []).find((a) => /\.png$/i.test(a.path));
    const semDiff = await request('/api/diff/semantic', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        runIdA: cacheRun1.id,
        pathA: imgA?.path,
        runIdB: cacheRun2.id,
        pathB: imgB?.path,
        diffPercent: '0.42',
        ignoreRegions: ['顶部状态栏(6%)'],
      }),
    });
    check(
      'POST /api/diff/semantic 视觉语义判定过滤动态噪声',
      semDiff.status === 200 && semDiff.body?.verdict === 'pass' && (semDiff.body?.noiseItems || []).length > 0,
      JSON.stringify(semDiff.body),
    );

    await request('/api/flows/' + popupFlow, { method: 'DELETE' });

    // 5) 自然语言脚本模式（.md 保存、校验、直译+AI意图+AI断言端到端运行、编译转 .ad）
    console.log('\n自然语言用例模式 (.md / .nl)');
    const nlFlow = 'natural-login.md';
    const nlContent = [
      '# 登录与首页验收',
      '应用: com.example.demo',
      '',
      '1. 打开应用 com.example.demo',
      '2. 等待 100ms',
      '- 向下滚动页面',
      '- 如果出现活动弹窗就关闭它',
      '- 验证：首页核心内容已正常展示',
      '- 关闭应用',
    ].join('\n');
    const nlPut = await request('/api/flows/' + nlFlow, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: nlContent }),
    });
    check(
      'PUT /api/flows/natural-login.md 保存并识别为自然语言模式',
      nlPut.status === 200 &&
        nlPut.body?.validation?.ok === true &&
        nlPut.body?.validation?.mode === 'natural' &&
        nlPut.body?.validation?.stepCount === 6 &&
        nlPut.body?.validation?.naturalSummary?.direct === 4 &&
        nlPut.body?.validation?.naturalSummary?.intent === 1 &&
        nlPut.body?.validation?.naturalSummary?.assert === 1,
      JSON.stringify(nlPut.body?.validation),
    );
    const nlList = await request('/api/flows');
    check(
      'GET /api/flows 包含自然语言用例并标记 mode=natural',
      (nlList.body?.flows || []).some((f) => f.path === nlFlow && f.mode === 'natural'),
    );
    const nlRunSubmit = await request('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flows: [nlFlow], engine: 'steps', screenshotMode: 'none', recordVideo: false }),
    });
    check('POST /api/runs 提交自然语言用例成功', nlRunSubmit.status === 202 && Boolean(nlRunSubmit.body?.run?.id));
    const nlRunDone = await waitForRun(nlRunSubmit.body.run.id, ['passed'], 20000);
    check(
      '自然语言用例端到端运行通过（直译 + AI意图 + AI断言）',
      nlRunDone.status === 'passed' && nlRunDone.summary?.passed === 1,
      JSON.stringify(nlRunDone.summary),
    );
    const nlCompile = await request('/api/flows/compile-natural', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow: nlFlow, save: true, targetPath: 'natural-login.ad' }),
    });
    check(
      'POST /api/flows/compile-natural 一键转换为确定性 .ad 并复用 AI 缓存',
      nlCompile.status === 200 &&
        nlCompile.body?.savedPath === 'natural-login.ad' &&
        nlCompile.body?.validation?.ok === true &&
        String(nlCompile.body?.script || '').includes('open com.example.demo') &&
        String(nlCompile.body?.script || '').includes('ai-assert'),
      JSON.stringify(nlCompile.body),
    );
    await request('/api/flows/' + nlFlow, { method: 'DELETE' });
    await request('/api/flows/natural-login.ad', { method: 'DELETE' });
  } finally {
    mockAiServer.close();
  }

  console.log('\n多设备矩阵并行 + 环境预设 + 告警通知');
  const profCreate = await request('/api/profiles', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '测试环境', vars: { ACCOUNT: 'qa01', PASSWORD: 'super-secret-value' } }),
  });
  check('POST /api/profiles 创建预设且密码脱敏', profCreate.status === 201 && profCreate.body?.profile?.vars?.PASSWORD === '••••••');
  const profId = profCreate.body?.profile?.id;

  const ntfCreate = await request('/api/notifications', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '飞书测试群', kind: 'feishu', url: 'http://127.0.0.1:9/hook', policy: 'on_failure', enabled: false }),
  });
  check('POST /api/notifications 创建通知通道', ntfCreate.status === 201 && Boolean(ntfCreate.body?.channel?.id));
  await request(`/api/notifications/${ntfCreate.body?.channel?.id}`, { method: 'DELETE' });

  const matrixRes = await request('/api/runs/matrix', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flows: ['pass.ad'], devices: ['fake-sim', 'fake-real'], platform: 'ios', profileId: profId }),
  });
  check('POST /api/runs/matrix 提交 2 台设备并行运行', matrixRes.status === 202 && matrixRes.body?.runs?.length === 2);
  for (const mr of matrixRes.body?.runs || []) {
    await waitForRun(mr.id, ['passed'], 25000);
  }
  await request(`/api/profiles/${profId}`, { method: 'DELETE' });

  console.log('\nMCP Server (stdio JSON-RPC)');
  const mcpProc = spawn(process.execPath, [path.join(rootDir, 'src/mcp.mjs')], {
    env: { ...process.env, DEVICE_QA_CONFIG: configPath, DEVICE_QA_FORCE_PS_PROBE: 'ok' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    let mcpBuf = '';
    const mcpResponses = new Map();
    mcpProc.stdout.on('data', (d) => {
      mcpBuf += d.toString();
      const lines = mcpBuf.split('\n');
      mcpBuf = lines.pop() || '';
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const msg = JSON.parse(l);
          if (msg.id !== undefined) mcpResponses.set(msg.id, msg);
        } catch { /* ignore */ }
      }
    });
    const mcpCall = async (id, method, params = {}) => {
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return waitFor(() => mcpResponses.get(id) || null, { timeoutMs: 10000, intervalMs: 50, label: `MCP ${method}` });
    };
    const initRes = await mcpCall(1, 'initialize', { protocolVersion: '2024-11-05' });
    check('MCP initialize 握手成功', initRes.result?.serverInfo?.name === 'device-qa');
    const toolsRes = await mcpCall(2, 'tools/list');
    check('MCP tools/list 返回 7 个工具', toolsRes.result?.tools?.length === 7, String(toolsRes.result?.tools?.length));
    const listFlowsRes = await mcpCall(3, 'tools/call', { name: 'qa_list_flows', arguments: {} });
    check('MCP qa_list_flows 正常返回', listFlowsRes.result?.isError === false && listFlowsRes.result?.content?.[0]?.text?.includes('pass.ad'));
    const inspectMcpRes = await mcpCall(4, 'tools/call', { name: 'qa_inspect', arguments: { platform: 'ios' } });
    check('MCP qa_inspect 返回截图与控件树', inspectMcpRes.result?.isError === false && inspectMcpRes.result?.content?.[0]?.text?.includes('elements'));
  } finally {
    mcpProc.kill('SIGTERM');
  }

  console.log('\nStreamable HTTP MCP (/mcp & /api/mcp/info)');
  const mcpInfo = await request('/api/mcp/info');
  check('GET /api/mcp/info 返回接入配置与工具列表', mcpInfo.status === 200 && mcpInfo.body?.tools?.length === 7 && mcpInfo.body?.httpUrl?.endsWith('/mcp'));
  const httpMcpInit = await request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  check('POST /mcp initialize 握手成功', httpMcpInit.status === 200 && httpMcpInit.body?.result?.serverInfo?.name === 'device-qa');
  const httpMcpTools = await request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  check('POST /mcp tools/list 返回 7 个工具', httpMcpTools.status === 200 && httpMcpTools.body?.result?.tools?.length === 7);

  console.log('\n运行记录删除（单个 / 批量 / 清空全部）');
  const beforeDel = await request('/api/runs?limit=50');
  const allIds = (beforeDel.body?.runs || []).map((r) => r.id);
  check('删除前存在多条运行记录', allIds.length >= 4, String(allIds.length));

  const singleId = allIds[0];
  const singleDel = await request(`/api/runs/${encodeURIComponent(singleId)}`, { method: 'DELETE' });
  check('DELETE /api/runs/:id 单个删除成功', singleDel.status === 200 && singleDel.body?.deleted === true);
  check('单个删除后目录已清理', !fs.existsSync(path.join(tmpDir, 'runs', singleId)));

  const batchIds = allIds.slice(1, 3);
  const batchDel = await request('/api/runs/batch-delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: batchIds }),
  });
  check('POST /api/runs/batch-delete 批量删除成功', batchDel.status === 200 && batchDel.body?.deleted?.length === 2);

  const clearRes = await request('/api/runs', { method: 'DELETE' });
  check('DELETE /api/runs 清空全部成功', clearRes.status === 200 && (clearRes.body?.deleted?.length || 0) >= 1);
  const afterClear = await request('/api/runs?limit=50');
  check('清空后运行记录列表为空', (afterClear.body?.runs || []).length === 0, String(afterClear.body?.runs?.length));

  console.log('\n生产级加固（/readyz、安全头、密钥落盘脱敏、外部编辑器白名单）');
  const readyRes = await fetch(base + '/readyz');
  const readyBody = await readyRes.json();
  check('GET /readyz 就绪探针返回 200', readyRes.status === 200 && readyBody?.ok === true, String(readyRes.status));
  check('响应含 X-Request-Id 与安全头', Boolean(readyRes.headers.get('x-request-id')) && readyRes.headers.get('x-content-type-options') === 'nosniff' && readyRes.headers.get('x-frame-options') === 'SAMEORIGIN');
  check('/readyz 返回资源与目录检查', readyBody?.checks?.runsDirWritable === true && typeof readyBody?.resources?.rssMB === 'number');

  const badEditor = await request('/api/flows/open-external', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'pass.ad', editor: 'evil-app' }),
  });
  check('open-external 拒绝非白名单编辑器', badEditor.status === 400 && badEditor.body?.error === 'BAD_EDITOR', String(badEditor.status));

  const secSubmit = await request('/api/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      flows: ['pass.ad'],
      engine: 'steps',
      env: { USERNAME: 'qa_user', PASSWORD: 'SuperSecretPassword123', API_TOKEN: 'tok_live_999' },
      secretValues: ['SuperSecretPassword123'],
    }),
  });
  const secRun = await waitForRun(secSubmit.body?.run?.id, ['passed'], 25000);
  check('API 返回中敏感环境变量已脱敏', secRun.request?.env?.PASSWORD === '***' && secRun.request?.env?.API_TOKEN === '***' && secRun.request?.env?.USERNAME === 'qa_user');
  check('API 返回中不包含 secretValues 明文', !('secretValues' in (secRun.request || {})));
  const secRunDir = path.join(tmpDir, 'runs', secRun.id);
  const diskRunJson = fs.readFileSync(path.join(secRunDir, 'run.json'), 'utf8');
  check('磁盘 run.json 中不残留明文密钥', !diskRunJson.includes('SuperSecretPassword123') && !diskRunJson.includes('tok_live_999'));
  const tmpLeftovers = fs.readdirSync(secRunDir).filter((f) => f.endsWith('.tmp'));
  check('原子写入无残留 .tmp 文件', tmpLeftovers.length === 0, tmpLeftovers.join(','));

  console.log('\n引擎降级（模拟 ps 不可用的环境）');
  const fallbackPort = 45992;
  const fallbackBase = `http://127.0.0.1:${fallbackPort}`;
  const fallbackConfig = path.join(tmpDir, 'config-fallback.json');
  fs.writeFileSync(
    fallbackConfig,
    JSON.stringify(
      {
        port: fallbackPort,
        host: '127.0.0.1',
        agentDeviceBin: shim,
        engine: 'auto',
        flowsDir: path.join(rootDir, 'selftest/fixtures/flows'),
        runsDir: path.join(tmpDir, 'runs2'),
        maxRuns: 10,
        flowTimeoutMs: 30000,
        platform: 'ios',
      },
      null,
      2,
    ),
  );
  const fallbackServer = spawn(process.execPath, [path.join(rootDir, 'src/index.mjs')], {
    env: { ...process.env, DEVICE_QA_CONFIG: fallbackConfig, DEVICE_QA_FORCE_PS_PROBE: 'fail' },
    stdio: 'ignore',
  });
  try {
    await waitFor(
      async () => {
        try {
          const { status } = await requestAt(fallbackBase, '/healthz');
          return status === 200;
        } catch {
          return false;
        }
      },
      { label: '降级实例启动', timeoutMs: 15000 },
    );

    const meta2 = await requestAt(fallbackBase, '/api/meta');
    check('auto 在 ps 不可用时降到 steps', meta2.body?.engine === 'steps', String(meta2.body?.engine));
    check('降级原因出现在 meta', Boolean(meta2.body?.engineNote), String(meta2.body?.engineNote));

    const forcedTest = await requestAt(fallbackBase, '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flows: ['pass.ad'], engine: 'test' }),
    });
    check('显式请求 test 时被降级而不是白等', forcedTest.body?.run?.engine === 'steps', JSON.stringify(forcedTest.body?.run?.engine));
    check('保留了原始请求引擎', forcedTest.body?.run?.request?.engineRequested === 'test');
    check('降级原因写进运行记录', Boolean(forcedTest.body?.run?.engineNote), String(forcedTest.body?.run?.engineNote));
  } finally {
    fallbackServer.kill('SIGTERM');
    await sleep(200);
  }
} catch (err) {
  failures.push(err.message);
  console.log(`\n\x1b[31m自测中断：${err.message}\x1b[0m`);
} finally {
  await shutdown();
}

console.log(`\n结果：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  console.log(`\n现场保留在 ${tmpDir}`);
  process.exit(1);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('自测全部通过 ✓');
process.exit(0);
