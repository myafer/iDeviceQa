import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listDevices, listFlows, invalidateDeviceCache } from './agentdev.mjs';
import { captureInspector, runInspectorAction } from './inspector.mjs';
import { parseScript } from './steps.mjs';

export const MCP_TOOLS = [
  {
    name: 'qa_list_devices',
    description: '列出本机可用的 iOS / Android 模拟器与真机状态（名称、平台、是否已启动）。',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: '是否跳过缓存强制刷新' },
      },
    },
  },
  {
    name: 'qa_list_flows',
    description: '列出 flows/ 目录下所有 .ad/.yaml/.md/.nl 测试用例（含自然语言用例）及其近期通过率统计。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'qa_read_flow',
    description: '读取指定用例脚本内容（相对 flows/ 的路径，如 smoke/agent-check.ad）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '用例相对路径，如 smoke/agent-check.ad' },
      },
      required: ['path'],
    },
  },
  {
    name: 'qa_save_flow',
    description: '新建或更新指定 .ad（脚本模式）或 .md/.nl（自然语言模式）用例，自动返回语法校验结果。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '用例相对路径，如 smoke/agent-check.ad 或 smoke/login.md' },
        content: { type: 'string', description: '完整的脚本或自然语言用例内容' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'qa_run_flow',
    description: '运行一个或多个 .ad 用例并等待结束，返回结构化步骤结果、失败原因、截图/录屏绝对路径以及 AI 自愈建议。',
    inputSchema: {
      type: 'object',
      properties: {
        flows: {
          type: 'array',
          items: { type: 'string' },
          description: '用例路径或目录数组，如 ["smoke/agent-check.ad"]',
        },
        platform: { type: 'string', enum: ['ios', 'android', 'macos', 'web'], description: '默认 ios' },
        device: { type: 'string', description: '目标设备名称，省略则自动选择已启动设备' },
        engine: { type: 'string', enum: ['steps', 'auto', 'test'], description: '默认 steps（支持关键截图、录屏与 AI 自愈）' },
        screenshotMode: { type: 'string', enum: ['key', 'all', 'failure', 'none'], description: '默认 key' },
        recordVideo: { type: 'boolean', description: '是否录屏，默认 false' },
        aiHeal: { type: 'boolean', description: '失败时是否启用内置 AI 自愈，默认 true' },
        continueOnError: { type: 'boolean', description: '非阻断步骤异常时是否记录告警并继续后续步骤，默认 false' },
      },
      required: ['flows'],
    },
  },
  {
    name: 'qa_inspect',
    description: '抓取当前设备实时屏幕截图（保存为 PNG 路径）并获取交互控件树（label/id/type/rect），用于排查弹窗、定位元素或验收 UI。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['ios', 'android', 'macos', 'web'] },
        device: { type: 'string' },
      },
    },
  },
  {
    name: 'qa_act',
    description: '在设备上执行单条 agent-device 命令（如 open、press、fill、scroll、back、home、close），用于现场关闭弹窗、探索交互路径或清理残留会话。',
    inputSchema: {
      type: 'object',
      properties: {
        line: { type: 'string', description: '完整的一行 .ad 命令，如 press \'label="稍后再说"\' 或 open com.example.app' },
        platform: { type: 'string', enum: ['ios', 'android', 'macos', 'web'] },
        device: { type: 'string' },
      },
      required: ['line'],
    },
  },
];

function safeJoin(base, rel) {
  const target = path.resolve(base, rel);
  const norm = path.resolve(base) + path.sep;
  if (target !== path.resolve(base) && !target.startsWith(norm)) return null;
  return target;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 传输无关的 MCP JSON-RPC 2.0 处理器（同时供 stdio 和 Streamable HTTP `/mcp` 复用）。
 */
export function createMcpHandler({ cfg, store, runner }) {
  async function waitForRunDone(runId, timeoutMs = 300000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const run = store.get(runId);
      if (run && !['queued', 'running'].includes(run.status)) return run;
      await sleep(300);
    }
    throw new Error(`等待运行 ${runId} 超时`);
  }

  async function callTool(name, args = {}) {
    if (name === 'qa_list_devices') {
      if (args.refresh) invalidateDeviceCache();
      return listDevices(cfg, { maxAgeMs: args.refresh ? 0 : 15000 });
    }

    if (name === 'qa_list_flows') {
      const flows = listFlows(cfg);
      const stats = store.stats();
      const byName = new Map(stats.flows.map((f) => [f.name, f]));
      return {
        flows: flows.map((f) => ({
          ...f,
          stats: byName.get(f.path) || null,
        })),
      };
    }

    if (name === 'qa_read_flow') {
      const target = safeJoin(cfg.flowsDir, String(args.path || ''));
      if (!target || !fs.existsSync(target)) throw new Error(`用例不存在: ${args.path}`);
      return { path: args.path, content: fs.readFileSync(target, 'utf8') };
    }

    if (name === 'qa_save_flow') {
      const rel = String(args.path || '').trim();
      const target = safeJoin(cfg.flowsDir, rel);
      if (!target || !/\.(ad|ya?ml|md|nl)$/i.test(target)) throw new Error(`非法用例路径: ${rel}`);
      const content = String(args.content ?? '');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      const steps = parseScript(content, { filePath: target });
      return { saved: true, path: rel, stepCount: steps.length };
    }

    if (name === 'qa_run_flow') {
      const submitted = runner.submit({
        flows: args.flows,
        platform: args.platform || cfg.platform || 'ios',
        device: args.device || cfg.device || null,
        engine: args.engine || 'steps',
        screenshotMode: args.screenshotMode || 'key',
        recordVideo: Boolean(args.recordVideo),
        aiHeal: args.aiHeal !== false,
        continueOnError: Boolean(args.continueOnError),
        trigger: 'mcp',
        label: `MCP · ${(args.flows || []).join(',')}`,
      });
      const finished = await waitForRunDone(submitted.id);
      const pub = store.publicView(finished);
      const artifacts = (finished.artifacts || []).map((a) => ({
        path: a.path,
        absolutePath: path.join(finished.artifactsDir, a.path),
      }));
      return {
        id: pub.id,
        status: pub.status,
        durationMs: pub.durationMs,
        summary: pub.summary,
        error: pub.error,
        cases: pub.cases,
        suggestions: pub.suggestions || [],
        artifacts,
      };
    }

    if (name === 'qa_inspect') {
      const snap = await captureInspector(cfg, { platform: args.platform, device: args.device });
      let screenshotPath = null;
      if (snap.image && snap.image.startsWith('data:image/png;base64,')) {
        const b64 = snap.image.slice('data:image/png;base64,'.length);
        screenshotPath = path.join(os.tmpdir(), `device-qa-mcp-inspect-${Date.now()}.png`);
        fs.writeFileSync(screenshotPath, Buffer.from(b64, 'base64'));
      }
      return {
        ok: snap.ok,
        capturedAt: snap.capturedAt,
        screenshotPath,
        viewport: snap.viewport,
        imageSize: snap.imageSize,
        elements: snap.elements,
        screenshotError: snap.screenshotError,
        snapshotError: snap.snapshotError,
      };
    }

    if (name === 'qa_act') {
      return runInspectorAction(cfg, {
        line: String(args.line || ''),
        platform: args.platform,
        device: args.device,
      });
    }

    throw new Error(`未知工具: ${name}`);
  }

  /** 处理单条 JSON-RPC 请求；通知消息返回 null */
  async function handleRpc(req) {
    if (!req || typeof req !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = req;
    if (method === 'notifications/initialized' || (method && method.startsWith('notifications/') && id === undefined)) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'device-qa', version: '0.2.0' },
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }
      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const result = await callTool(toolName, toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        };
      }
      if (id !== undefined) {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
      }
      return null;
    } catch (err) {
      if (id === undefined) return null;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${err.message}` }],
          isError: true,
        },
      };
    }
  }

  return { handleRpc };
}
