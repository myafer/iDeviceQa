import fs from 'node:fs';
import path from 'node:path';

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function fmtMs(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`;
}

function inlineImage(artifactsDir, relPath) {
  if (!relPath) return null;
  const abs = path.join(artifactsDir, relPath);
  if (!fs.existsSync(abs)) return null;
  try {
    const buf = fs.readFileSync(abs);
    const ext = path.extname(relPath).toLowerCase().slice(1) || 'png';
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * 导出单文件离线 HTML 测试报告：
 * - 所有关键步骤截图 base64 内联，支持点击灯箱放大 + 左右方向键切换
 * - 支持录屏播放（≤25MB 直接 base64 内联离线播放；>25MB 关联服务/本地路径播放，并支持点击步骤跳转视频时间点）
 */
export function renderOfflineHtmlReport(run, publicRun, { baseUrl = 'http://127.0.0.1:4599' } = {}) {
  const s = publicRun.summary || {};
  const rawLogText = fs.existsSync(run.stdoutPath) ? fs.readFileSync(run.stdoutPath, 'utf8').slice(-65536) : '';
  // 脱敏离线报告日志里的本机绝对路径（避免把 /Users/xxx/... 泄露给外部阅读者）
  const logText = rawLogText
    .replace(/(?:\/Users|\/home)\/[^/\s"'`]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, '~');

  // 构建步骤时间轴（用于视频播放时实时同步显示“当前正在做什么操作”）
  const timeline = [];
  for (const c of publicRun.cases || []) {
    for (const st of c.steps || []) {
      if (st.videoOffsetMs != null) {
        timeline.push({
          caseName: c.name,
          index: st.index,
          label: st.label,
          status: st.status,
          healNote: st.healNote || '',
          startMs: st.videoOffsetMs,
          endMs: st.videoEndOffsetMs != null ? st.videoEndOffsetMs : st.videoOffsetMs + (st.durationMs || 800),
        });
      }
    }
  }

  // 同时检查 publicRun.urls.artifacts 和磁盘 artifactsDir，避免漏掉任何 mp4/webm/mov 录屏
  const artifactVideos = (publicRun.urls?.artifacts || []).filter((a) => /\.(mp4|webm|mov)$/i.test(a.path));
  let diskVideos = [];
  if (!artifactVideos.length && run.artifactsDir && fs.existsSync(run.artifactsDir)) {
    try {
      diskVideos = fs
        .readdirSync(run.artifactsDir)
        .filter((f) => /\.(mp4|webm|mov)$/i.test(f))
        .map((f) => ({ path: f, url: `/api/runs/${encodeURIComponent(publicRun.id)}/artifacts/${encodeURIComponent(f)}` }));
    } catch {
      /* ignore */
    }
  }
  const videos = artifactVideos.length ? artifactVideos : diskVideos;
  let videoSection = '';
  const hasVideo = videos.length > 0;
  if (hasVideo) {
    const v = videos[0];
    const absVideo = path.join(run.artifactsDir, v.path);
    const sizeBytes = fs.existsSync(absVideo) ? fs.statSync(absVideo).size : 0;
    const sizeMB = (sizeBytes / (1024 * 1024)).toFixed(1);
    // 默认把 ≤150MB 的录屏直接 base64 内置进单文件 HTML，双击离线即可直接播放
    const MAX_INLINE_BYTES = 150 * 1024 * 1024;
    let videoSrc = `${baseUrl}${v.url}`;
    let modeNote = `在线流式播放（${sizeMB} MB，超过 150MB 未内联）`;
    if (sizeBytes > 0 && sizeBytes <= MAX_INLINE_BYTES) {
      const ext = path.extname(v.path).toLowerCase().slice(1);
      const mime = ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : 'video/mp4';
      videoSrc = `data:${mime};base64,${fs.readFileSync(absVideo).toString('base64')}`;
      modeNote = `已内置到离线 HTML（${sizeMB} MB，断网可播）`;
    }
    videoSection = `
      <section class="card">
        <div class="card-head">
          <strong>录屏回放 · <span class="mono">${esc(v.path)}</span></strong>
          <span class="muted">${esc(modeNote)}</span>
        </div>
        <div style="background:#000">
          <video id="reportVideo" controls playsinline preload="auto" style="width:100%;max-height:480px;display:block" src="${esc(videoSrc)}"></video>
        </div>
        <div id="videoActionHud" class="video-hud">
          <span class="hud-tag">同步字幕</span>
          <span id="videoActionText" class="mono">点击播放或下方任意步骤时间点，实时同步当前操作指令</span>
        </div>
      </section>`;
  }

  // 构建横向页面流转地图（Screen Flow Map）数据
  const flowNodes = [];
  for (const c of publicRun.cases || []) {
    for (const st of c.steps || []) {
      const dataUrl = st.screenshot ? inlineImage(run.artifactsDir, st.screenshot) : null;
      if (!dataUrl) continue;
      flowNodes.push({
        index: st.index,
        label: st.label,
        status: st.status,
        durationMs: st.durationMs,
        tapPoint: st.tapPoint || null,
        dataUrl,
      });
    }
  }
  const screenMapSection =
    flowNodes.length >= 2
      ? `
      <section class="card">
        <div class="card-head">
          <strong>🗺 页面流转图（Screen Flow Map · ${flowNodes.length} 帧）</strong>
          <span class="muted">从左到右按执行顺序浏览页面跳转路径，点击任意帧可放大查看</span>
        </div>
        <div class="flow-map">
          ${flowNodes
            .map(
              (n, idx) => `
            <div class="flow-node ${esc(n.status)}" onclick="openLb(${idx})">
              <div class="flow-img-wrap">
                <img src="${n.dataUrl}" alt="${esc(n.label)}" />
                ${
                  n.tapPoint
                    ? `<span class="tap-dot" title="点击坐标 (${n.tapPoint.x}, ${n.tapPoint.y})" style="left:${Math.min(Math.max((n.tapPoint.x / 430) * 100, 4), 96).toFixed(1)}%;top:${Math.min(Math.max((n.tapPoint.y / 932) * 100, 4), 96).toFixed(1)}%"></span>`
                    : ''
                }
              </div>
              <div class="flow-meta">
                <span class="badge ${esc(n.status)}">#${n.index}</span>
                <span class="mono flow-cmd">${esc(n.label)}</span>
              </div>
            </div>
            ${idx < flowNodes.length - 1 ? '<div class="flow-arrow">→</div>' : ''}`,
            )
            .join('')}
        </div>
      </section>`
      : '';

  let imgIdx = 0;
  const caseHtml = (publicRun.cases || [])
    .map((c) => {
      const stepsHtml = (c.steps || [])
        .map((st) => {
          const dataUrl = st.screenshot ? inlineImage(run.artifactsDir, st.screenshot) : null;
          const curIdx = dataUrl ? imgIdx++ : -1;
          const jumpBtn =
            hasVideo && st.videoOffsetMs != null
              ? `<button class="jump-btn" onclick="seekVideo(${st.videoOffsetMs / 1000})">▶ ${fmtMs(st.videoOffsetMs)}</button>`
              : '';
          return `
            <div class="step ${esc(st.status)}" data-step-index="${st.index}" data-start-ms="${st.videoOffsetMs != null ? st.videoOffsetMs : ''}">
              ${
                dataUrl
                  ? `<img class="zoomable" data-idx="${curIdx}" data-cap="#${st.index} ${esc(st.label)} (${fmtMs(st.durationMs)})" src="${dataUrl}" alt="${esc(st.label)}" onclick="openLb(${curIdx})" />`
                  : '<div class="no-img">无截图</div>'
              }
              <div class="step-info">
                <div class="row">
                  <strong>#${st.index}</strong>
                  <span>${fmtMs(st.durationMs)}</span>
                  ${jumpBtn}
                  <span class="badge ${esc(st.status)}">${esc(st.status)}</span>
                </div>
                <div class="mono">${esc(st.label)}</div>
                ${st.healNote ? `<div class="heal">🤖 ${esc(st.healNote)}</div>` : ''}
                ${st.error ? `<div class="err">${esc(st.error)}</div>` : ''}
              </div>
            </div>`;
        })
        .join('');
      return `
        <section class="card">
          <div class="card-head">
            <span class="mono"><strong>${esc(c.name)}</strong></span>
            <div><span class="muted">${fmtMs(c.durationMs)}</span> <span class="badge ${esc(c.status)}">${esc(c.status)}</span></div>
          </div>
          ${c.message ? `<div class="alert">${esc(c.message)}</div>` : ''}
          ${stepsHtml ? `<div class="grid">${stepsHtml}</div>` : ''}
        </section>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>device-qa 测试报告 · ${esc(publicRun.id)}</title>
<style>
  body { margin:0; padding:24px; background:#f3f5f8; color:#0f172a; font:13.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
  .wrap { max-width:1120px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
  .hero { background:#fff; border:1px solid #e2e8f0; border-radius:12px; padding:18px 20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; }
  h1 { margin:0 0 4px; font-size:18px; }
  .muted { color:#64748b; font-size:12px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px; word-break:break-all; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:10.5px; font-weight:700; text-transform:uppercase; }
  .badge.passed { background:#ecfdf5; color:#059669; }
  .badge.warn { background:#fffbeb; color:#b45309; }
  .badge.failed, .badge.error { background:#fef2f2; color:#dc2626; }
  .badge.canceled, .badge.skipped { background:#e2e8f0; color:#475569; }
  .card { background:#fff; border:1px solid #e2e8f0; border-radius:12px; overflow:hidden; }
  .card-head { padding:12px 16px; border-bottom:1px solid #e2e8f0; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
  .alert { margin:12px 16px 0; padding:10px 12px; border-radius:8px; background:#fef2f2; color:#dc2626; font-size:12.5px; }
  .grid { padding:16px; display:grid; grid-template-columns:repeat(auto-fill, minmax(230px, 1fr)); gap:12px; }
  .step { border:1px solid #e2e8f0; border-radius:9px; overflow:hidden; background:#f8fafc; transition:box-shadow .18s, border-color .18s; }
  .step.active-playing { border-color:#2563eb; box-shadow:0 0 0 3px rgba(37,99,235,.22); }
  .flow-map { padding:14px 16px; display:flex; align-items:center; gap:8px; overflow-x:auto; background:#f8fafc; }
  .flow-node { flex:0 0 148px; border:1px solid #e2e8f0; border-radius:10px; overflow:hidden; background:#fff; cursor:pointer; transition:transform .15s, border-color .15s; }
  .flow-node:hover { transform:translateY(-2px); border-color:#2563eb; }
  .flow-node.failed { border-color:#fca5a5; }
  .flow-img-wrap { position:relative; width:100%; height:220px; background:#0f172a; }
  .flow-img-wrap img { width:100%; height:100%; object-fit:contain; display:block; }
  .tap-dot { position:absolute; width:18px; height:18px; border-radius:50%; border:2.5px solid #ef4444; background:rgba(239,68,68,.28); transform:translate(-50%,-50%); pointer-events:none; box-shadow:0 0 0 4px rgba(239,68,68,.18); }
  .flow-meta { padding:6px 8px; display:flex; align-items:center; gap:5px; }
  .flow-cmd { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:10.5px; color:#334155; }
  .flow-arrow { color:#94a3b8; font-size:16px; font-weight:700; flex-shrink:0; }
  .video-hud { display:flex; align-items:center; gap:10px; padding:10px 16px; background:#0f172a; color:#f8fafc; border-top:1px solid #1e293b; flex-wrap:wrap; }
  .hud-tag { background:#2563eb; color:#fff; font-size:11px; font-weight:700; padding:2px 8px; border-radius:999px; flex-shrink:0; }
  .step.failed { border-color:#fca5a5; background:#fffafa; }
  .step.warn { border-color:#fcd34d; background:#fffdf5; }
  .step img { width:100%; height:220px; object-fit:contain; background:#0f172a; display:block; cursor:zoom-in; }
  .no-img { height:80px; display:grid; place-items:center; color:#94a3b8; font-size:12px; background:#f1f5f9; }
  .step-info { padding:8px 10px; display:flex; flex-direction:column; gap:4px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap; }
  .jump-btn { border:none; background:#eff6ff; color:#2563eb; border-radius:5px; padding:1px 6px; font-size:11px; cursor:pointer; }
  .jump-btn:hover { background:#dbeafe; }
  .heal { color:#2563eb; font-size:11.5px; }
  .err { color:#dc2626; font-size:11.5px; }
  pre { margin:0; padding:14px 16px; background:#0f172a; color:#e2e8f0; font-family:ui-monospace,Menlo,monospace; font-size:11.5px; overflow:auto; max-height:360px; white-space:pre-wrap; word-break:break-word; }
  .lb { position:fixed; inset:0; background:rgba(15,23,42,.85); display:none; align-items:center; justify-content:center; z-index:999; padding:24px; }
  .lb.open { display:flex; }
  .lb-box { background:#fff; border-radius:12px; max-width:94vw; max-height:94vh; display:flex; flex-direction:column; overflow:hidden; }
  .lb-head { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 14px; border-bottom:1px solid #e2e8f0; }
  .lb-head button { border:1px solid #cbd5e1; background:#fff; border-radius:6px; padding:4px 10px; cursor:pointer; font-size:12px; }
  .lb-body { background:#0f172a; padding:12px; display:grid; place-items:center; overflow:auto; }
  .lb-body img { max-width:88vw; max-height:80vh; object-fit:contain; }
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div>
      <h1>device-qa 离线测试报告 <span class="badge ${esc(publicRun.status)}">${esc(publicRun.status)}</span></h1>
      <div class="muted">运行 ID：${esc(publicRun.id)} · 平台：${esc(publicRun.platform)} · 设备：${esc(publicRun.device || 'auto')} · 引擎：${esc(publicRun.engine)} · 耗时：${fmtMs(publicRun.durationMs)}</div>
    </div>
    <div class="muted">通过 <strong>${s.passed || 0}</strong> / 失败 <strong>${s.failed || 0}</strong> / 总计 <strong>${s.total || 0}</strong></div>
  </div>
  ${publicRun.error ? `<div class="alert">${esc(publicRun.error.code || '')} ${esc(publicRun.error.message || '')}</div>` : ''}
  ${videoSection}
  ${screenMapSection}
  ${caseHtml}
  <section class="card">
    <div class="card-head"><strong>完整执行日志</strong></div>
    <pre>${esc(logText || '（无输出）')}</pre>
  </section>
</div>

<div class="lb" id="lb" onclick="if(event.target===this)closeLb()">
  <div class="lb-box">
    <div class="lb-head">
      <span id="lbCap" class="mono"></span>
      <div style="display:flex;gap:6px">
        <button onclick="openLb(cur-1)">← 上一张</button>
        <button onclick="openLb(cur+1)">下一张 →</button>
        <button onclick="closeLb()">关闭 (Esc)</button>
      </div>
    </div>
    <div class="lb-body"><img id="lbImg" alt="zoom" /></div>
  </div>
</div>

<script>
const imgs = [...document.querySelectorAll('img.zoomable')];
const timeline = ${JSON.stringify(timeline).replace(/<\//g, '<\\/')};
let cur = 0;
function openLb(idx) {
  if (!imgs.length) return;
  cur = (idx + imgs.length) % imgs.length;
  document.getElementById('lbImg').src = imgs[cur].src;
  document.getElementById('lbCap').textContent = '[' + (cur + 1) + '/' + imgs.length + '] ' + (imgs[cur].dataset.cap || '');
  document.getElementById('lb').classList.add('open');
}
function closeLb() { document.getElementById('lb').classList.remove('open'); }
function seekVideo(sec) {
  const v = document.getElementById('reportVideo');
  if (v) { v.currentTime = sec; v.play().catch(()=>{}); v.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
}
(function bindVideoSync() {
  const v = document.getElementById('reportVideo');
  const hud = document.getElementById('videoActionText');
  if (!v || !hud || !timeline.length) return;
  const stepCards = [...document.querySelectorAll('.step[data-step-index]')];
  let lastIdx = -1;
  const sync = () => {
    const ms = v.currentTime * 1000;
    let active = null;
    for (let i = 0; i < timeline.length; i += 1) {
      const t = timeline[i];
      const nextStart = i + 1 < timeline.length ? timeline[i + 1].startMs : Math.max(t.endMs, t.startMs + 2000);
      if (ms >= t.startMs && ms < nextStart) {
        active = t;
        break;
      }
    }
    if (!active && ms >= timeline[timeline.length - 1].startMs) active = timeline[timeline.length - 1];
    if (!active) return;
    if (active.index !== lastIdx) {
      lastIdx = active.index;
      hud.textContent = '第 ' + active.index + ' 步 · ' + active.label + (active.healNote ? '  (' + active.healNote + ')' : '');
      stepCards.forEach((el) => el.classList.toggle('active-playing', Number(el.dataset.stepIndex) === active.index));
    }
  };
  v.addEventListener('timeupdate', sync);
  v.addEventListener('seeked', sync);
})();
document.addEventListener('keydown', (e) => {
  if (!document.getElementById('lb').classList.contains('open')) return;
  if (e.key === 'Escape') closeLb();
  if (e.key === 'ArrowLeft') openLb(cur - 1);
  if (e.key === 'ArrowRight') openLb(cur + 1);
});
</script>
</body>
</html>`;
}
