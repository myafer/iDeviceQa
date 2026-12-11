import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { listDevices, listFlows, runCli } from './agentdev.mjs';
import { resolveEngine } from './environment.mjs';
import { isAiConfigured } from './ai.mjs';
import { dirSizeBytes } from './fs-utils.mjs';
import { validateScript } from './server.mjs';

const args = new Set(process.argv.slice(2));
const lintOnly = args.has('--lint-flows');
const cfg = loadConfig();

function ok(msg) {
  console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
}
function warn(msg) {
  console.log(`  \x1b[33m!\x1b[0m ${msg}`);
}
function fail(msg) {
  console.log(`  \x1b[31m✗\x1b[0m ${msg}`);
}

async function runLintFlows() {
  console.log(`\n[device-qa] 校验流程脚本目录: ${cfg.flowsDir}`);
  const flows = listFlows(cfg);
  if (!flows.length) {
    warn('未发现任何流程脚本');
    return 0;
  }
  let errorCount = 0;
  let warnCount = 0;
  for (const flow of flows) {
    const content = fs.readFileSync(flow.absolutePath, 'utf8');
    const res = validateScript(content, { filePath: flow.path });
    if (res.ok) {
      ok(`${flow.path} (${res.stepCount} 步${res.warnings.length ? `, ${res.warnings.length} 警告` : ''})`);
      for (const w of res.warnings) {
        warn(`    ${w}`);
        warnCount += 1;
      }
    } else {
      fail(`${flow.path}`);
      for (const e of res.errors) fail(`    ${e}`);
      errorCount += 1;
    }
  }
  console.log(`\n共校验 ${flows.length} 个脚本：${flows.length - errorCount} 通过，${errorCount} 失败，${warnCount} 警告。`);
  return errorCount > 0 ? 1 : 0;
}

async function runDoctor() {
  console.log('\n[device-qa] 生产环境自检 (doctor)\n');
  let failures = 0;

  // 1) Node 版本
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) ok(`Node.js ${process.versions.node}`);
  else {
    fail(`Node.js ${process.versions.node}（需要 >= 20）`);
    failures += 1;
  }

  // 2) 配置与安全检查
  if (cfg.host === '0.0.0.0' && !cfg.token) {
    warn('已开启局域网监听 (host=0.0.0.0) 但未设置 token，建议生产环境配置 DEVICE_QA_TOKEN');
  } else {
    ok(`监听地址 ${cfg.host}:${cfg.port}${cfg.token ? '（已启用 Bearer 鉴权）' : '（仅本机）'}`);
  }
  if (fs.existsSync(cfg.localConfigFile)) {
    ok(`已加载本地私密覆盖配置 ${path.basename(cfg.localConfigFile)}`);
  }

  // 3) 目录与磁盘占用
  try {
    fs.mkdirSync(cfg.runsDir, { recursive: true });
    fs.accessSync(cfg.runsDir, fs.constants.W_OK);
    const mb = Math.round((dirSizeBytes(cfg.runsDir) / 1024 / 1024) * 10) / 10;
    ok(`运行目录可写：${cfg.runsDir}（当前占用 ${mb} MB / 配额 ${cfg.maxRunsDiskMB || '不限'} MB）`);
  } catch (err) {
    fail(`运行目录不可写：${err.message}`);
    failures += 1;
  }

  // 4) agent-device CLI 与引擎
  const ver = await runCli(cfg.agentDeviceBin, ['--version'], { timeoutMs: 5000 });
  if (ver.code === 0 && !ver.error) {
    ok(`CLI 可用：${cfg.agentDeviceBin} (${(ver.stdout || '').trim().split('\n')[0]})`);
  } else {
    fail(`CLI 不可用：${cfg.agentDeviceBin} (${ver.error?.message || ver.stderr || `exit ${ver.code}`})`);
    failures += 1;
  }
  const eng = resolveEngine(cfg.engine);
  ok(`执行引擎：${eng.engine}${eng.note ? `（${eng.note}）` : ''}`);

  // 5) 设备探测
  try {
    const devRes = await listDevices(cfg, { maxAgeMs: 0 });
    const booted = (devRes.devices || []).filter((d) => d.booted);
    if (booted.length) {
      ok(`已就绪设备 (${booted.length})：${booted.map((d) => `${d.name}[${d.platform}]`).join(', ')}`);
    } else {
      warn(`未发现已启动的设备（共检测到 ${(devRes.devices || []).length} 台）`);
    }
  } catch (err) {
    warn(`设备枚举失败：${err.message}`);
  }

  // 6) AI 配置
  if (isAiConfigured(cfg)) {
    ok(`AI 已配置：${cfg.ai.model} @ ${cfg.ai.baseUrl}（maxHealsPerFlow=${cfg.ai.maxHealsPerFlow}）`);
  } else {
    warn('AI 未配置（如需 AI 自愈与 ai/ai-assert，请配置 ai.apiKey 或 OPENAI_API_KEY）');
  }

  // 7) 流程脚本静态校验
  const lintExit = await runLintFlows();
  if (lintExit !== 0) failures += 1;

  console.log('');
  process.exit(failures > 0 ? 1 : 0);
}

if (lintOnly) {
  runLintFlows().then((code) => process.exit(code));
} else {
  runDoctor();
}
