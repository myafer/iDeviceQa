#!/usr/bin/env node
/**
 * device-qa 零依赖 MCP Server（stdio JSON-RPC 2.0 入口）。
 * 若已启动 HTTP 服务，也可以直接通过 Streamable HTTP 挂载：http://127.0.0.1:4599/mcp
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { loadConfig } from './config.mjs';
import { resolveEngine } from './environment.mjs';
import { RunStore } from './store.mjs';
import { createRunner } from './runner.mjs';
import { createMcpHandler } from './mcp-core.mjs';

const cfg = loadConfig();
const resolved = resolveEngine(cfg.engine);
cfg.engine = resolved.engine;
cfg.engineNote = resolved.note;
fs.mkdirSync(cfg.runsDir, { recursive: true });

const store = new RunStore(cfg);
const runner = createRunner({ cfg, store });
const mcp = createMcpHandler({ cfg, store, runner });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const res = await mcp.handleRpc(req);
  if (res) process.stdout.write(JSON.stringify(res) + '\n');
});
