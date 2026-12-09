import { spawnSync } from 'node:child_process';

let cache = null;

/**
 * 探测当前环境能否让子进程列出进程（`ps`）。
 *
 * 为什么关心这个：`agent-device test/replay` 每次运行都会在临时目录里起一个
 * 私有 daemon，其启动流程要用 `ps` 探测已有 daemon。在受限沙箱、部分容器或
 * 权限被收紧的 CI 里这一步会卡死 60s 后报 daemon_startup_failed。
 * 所以启动时探测一次，据此选默认引擎，避免用户第一次点运行就吃到这个坑。
 */
export function probeProcessAccess({ maxAgeMs = 60000 } = {}) {
  // 自测/特殊环境可以钉住探测结果，避免测试结论随宿主环境漂移
  const forced = process.env.DEVICE_QA_FORCE_PS_PROBE;
  if (forced === 'ok') return { ok: true, detail: 'ps 可用（强制）' };
  if (forced === 'fail') return { ok: false, detail: '调用 ps 失败（EPERM，强制）' };

  if (cache && Date.now() - cache.at < maxAgeMs) return cache.value;

  const res = spawnSync('ps', ['-A'], { timeout: 3000, stdio: 'ignore' });
  let value;
  if (res.error) {
    const code = res.error.code || 'UNKNOWN';
    value = {
      ok: false,
      detail:
        code === 'ENOENT'
          ? '系统里找不到 ps 命令'
          : `调用 ps 失败（${code}${res.error.message ? `: ${res.error.message}` : ''}）`,
    };
  } else if (res.status !== 0) {
    value = { ok: false, detail: `ps 退出码 ${res.status}${res.signal ? `，信号 ${res.signal}` : ''}` };
  } else {
    value = { ok: true, detail: 'ps 可用' };
  }

  cache = { at: Date.now(), value };
  return value;
}

export function invalidateProcessProbe() {
  cache = null;
}

/**
 * 解析实际使用的执行引擎。
 * engine = auto（默认）时按环境探测结果选择；显式指定则尊重配置。
 */
export function resolveEngine(configured) {
  if (configured && configured !== 'auto') {
    if (configured === 'test') {
      const probe = probeProcessAccess();
      if (!probe.ok) {
        return {
          engine: 'test',
          note: `已按配置固定使用 test 引擎，但当前环境 ${probe.detail}，运行很可能以 daemon_startup_failed 结束。`,
        };
      }
    }
    return { engine: configured, note: null };
  }

  const probe = probeProcessAccess();
  if (probe.ok) {
    return { engine: 'test', note: null };
  }
  return {
    engine: 'steps',
    note: `当前环境 ${probe.detail}，test 引擎的私有 daemon 起不来，已自动改用 steps 引擎（逐步执行，复用共享 daemon）。`,
  };
}
