import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from './fs-utils.mjs';

/**
 * 告警通知中心（notifications.json）：
 * 支持飞书 / 钉钉 / 企业微信 / Slack / 自定义 Webhook；
 * 支持策略：always（每次）/ on_failure（仅失败）/ on_flip（状态翻转才报，防刷屏）。
 */
export function createNotifier(cfg) {
  const filePath = path.join(path.dirname(cfg.runsDir), 'notifications.json');
  let channels = [];
  const lastStatusByFlowKey = new Map();

  function load() {
    if (!fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed.channels)) channels = parsed.channels;
    } catch {
      /* ignore */
    }
  }

  function save() {
    writeJsonAtomic(filePath, { channels });
  }

  function list({ projectId = null, includeGlobal = true } = {}) {
    if (!projectId) return channels;
    return channels.filter((c) => c.projectId === projectId || (includeGlobal && !c.projectId));
  }

  function create(raw = {}) {
    const url = String(raw.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      throw Object.assign(new Error('Webhook URL 必须以 http:// 或 https:// 开头'), { status: 400, code: 'BAD_URL' });
    }
    const kind = ['feishu', 'dingtalk', 'wecom', 'slack', 'webhook'].includes(raw.kind) ? raw.kind : 'webhook';
    const policy = ['always', 'on_failure', 'on_flip'].includes(raw.policy) ? raw.policy : 'on_failure';
    const item = {
      id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
      projectId: raw.projectId ? String(raw.projectId).trim() : null,
      name: String(raw.name || `${kind.toUpperCase()} 通知`).slice(0, 60),
      kind,
      url,
      policy,
      enabled: raw.enabled !== false,
      createdAt: new Date().toISOString(),
    };
    channels.push(item);
    save();
    return item;
  }

  function remove(id) {
    const idx = channels.findIndex((c) => c.id === id);
    if (idx === -1) throw Object.assign(new Error(`通知通道 ${id} 不存在`), { status: 404, code: 'NOT_FOUND' });
    channels.splice(idx, 1);
    save();
    return { deleted: true, id };
  }

  function buildPayload(kind, run, baseUrl) {
    const ok = run.status === 'passed';
    const icon = ok ? '✅' : '❌';
    const flows = (run.request?.flows || []).join(', ');
    const s = run.summary || {};
    const reportUrl = `${baseUrl}/#run/${encodeURIComponent(run.id)}`;
    const summaryText =
      `${icon} device-qa 运行${ok ? '通过' : '失败'} [${run.status}]\n` +
      `用例：${flows}\n` +
      `结果：通过 ${s.passed || 0} / 失败 ${s.failed || 0} / 总计 ${s.total || 0}（耗时 ${run.durationMs ?? 0}ms）\n` +
      (run.error?.message ? `原因：${run.error.message}\n` : '') +
      `报告：${reportUrl}`;

    if (kind === 'feishu') {
      return { msg_type: 'text', content: { text: summaryText } };
    }
    if (kind === 'dingtalk') {
      return { msgtype: 'text', text: { content: summaryText } };
    }
    if (kind === 'wecom') {
      return { msgtype: 'text', text: { content: summaryText } };
    }
    if (kind === 'slack') {
      return { text: summaryText };
    }
    return { event: `run:${run.status}`, reportUrl, run };
  }

  async function postJson(url, body, retries = 1) {
    let last = { ok: false, error: 'UNKNOWN' };
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cfg.callbackTimeoutMs || 5000);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        last = { ok: res.ok, status: res.status, attempts: attempt + 1 };
        if (res.ok || (res.status >= 400 && res.status < 500)) return last;
      } catch (err) {
        last = { ok: false, error: err.message, attempts: attempt + 1 };
      } finally {
        clearTimeout(timer);
      }
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }
    return last;
  }

  async function onRunFinished(run) {
    if (!channels.length) return;
    const flowKey = (run.request?.flows || []).slice().sort().join(',');
    const prevStatus = lastStatusByFlowKey.get(flowKey);
    lastStatusByFlowKey.set(flowKey, run.status);

    const runProjectId = run.projectId || run.request?.projectId || null;
    const baseUrl = cfg.host === '0.0.0.0' && cfg.lanBaseUrl ? cfg.lanBaseUrl : `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.port}`;
    let dirty = false;
    for (const ch of channels) {
      if (!ch.enabled) continue;
      if (ch.projectId && ch.projectId !== runProjectId) continue;
      if (ch.policy === 'on_failure' && run.status === 'passed') continue;
      if (ch.policy === 'on_flip' && prevStatus === run.status) continue;
      if (ch.policy === 'on_flip' && !prevStatus && run.status === 'passed') continue;
      const result = await postJson(ch.url, buildPayload(ch.kind, run, baseUrl));
      ch.lastSentAt = new Date().toISOString();
      ch.lastOk = Boolean(result.ok);
      ch.lastStatus = result.status ?? null;
      ch.lastError = result.ok ? null : (result.error || `HTTP ${result.status}`);
      dirty = true;
    }
    if (dirty) {
      try {
        save();
      } catch {
        /* ignore */
      }
    }
  }

  async function testChannel(id) {
    const ch = channels.find((c) => c.id === id);
    if (!ch) throw Object.assign(new Error(`通知通道 ${id} 不存在`), { status: 404, code: 'NOT_FOUND' });
    const baseUrl = cfg.host === '0.0.0.0' && cfg.lanBaseUrl ? cfg.lanBaseUrl : `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.port}`;
    const fakeRun = {
      id: 'test-ping',
      status: 'passed',
      durationMs: 1200,
      request: { flows: ['smoke/ping.ad'] },
      summary: { total: 1, passed: 1, failed: 0 },
    };
    return postJson(ch.url, buildPayload(ch.kind, fakeRun, baseUrl));
  }

  load();
  return { list, create, remove, onRunFinished, testChannel };
}
