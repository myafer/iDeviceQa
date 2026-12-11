import {
  $, state, esc, toast, api, jsonReq, fmtTime, nav, uiConfirm,
  getCurrentUserName, setCurrentUserName, getCurrentUserToken, setCurrentUserToken,
} from './core.js';
import { runFlows, showRun } from './runs.js';
import { startLiveMirrorStream } from './inspector.js';

let poolData = null;
let usersData = [];
let snippetLang = 'curl';
let latestCreatedToken = null;
let initialized = false;

function fmtRemaining(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function updateUserIdentityBtn() {
  const btn = $('userIdentityBtn');
  if (!btn) return;
  const name = getCurrentUserName();
  const hasToken = Boolean(getCurrentUserToken());
  btn.textContent = `👤 ${name || 'local'}${hasToken ? ' 🔑' : ''}`;
  btn.title = name
    ? `当前操作者：${name}${hasToken ? '（已配置专属 Token）' : ''}，点击切换`
    : '点击设置当前用户名或专属 API Token（多用户协作标识）';
}

function openUserIdentityModal() {
  $('identityNameInput').value = getCurrentUserName();
  $('identityTokenInput').value = getCurrentUserToken();
  $('userIdentityModal')?.classList.remove('hidden');
  $('identityNameInput')?.focus();
}

function closeUserIdentityModal() {
  $('userIdentityModal')?.classList.add('hidden');
}

function occupancyBadge(d) {
  if (d.occupancy === 'running') {
    return '<span class="badge running">🔵 运行中</span>';
  }
  if (d.occupancy === 'leased') {
    return '<span class="badge queued">🟠 调试占用</span>';
  }
  if (!d.booted) {
    return '<span class="badge canceled">⚪ 离线 / 未启动</span>';
  }
  return '<span class="badge passed">🟢 空闲可用</span>';
}

function renderHostAndKpis(data) {
  const h = data.host || {};
  const s = data.summary || {};
  const info = $('deviceHostInfo');
  if (info) {
    const parts = [
      `宿主机 ${h.hostname || 'localhost'} (${h.platform || ''}/${h.arch || ''})`,
      `CPU ${h.cpus || 0} 核`,
      `内存 ${h.memoryUsedMB || 0}/${h.memoryTotalMB || 0} MB (${h.memoryUsedPct || 0}%)`,
      `Node ${h.nodeVersion || ''}`,
      `已运行 ${fmtUptime(h.uptimeSec)}`,
      `接入地址 ${h.lanBaseUrl || location.origin}`,
    ];
    info.textContent = parts.join(' · ');
  }

  const countPill = $('devicePoolCount');
  if (countPill) {
    countPill.textContent = String(s.booted ?? s.total ?? 0);
  }

  const kpis = $('devicePoolKpis');
  if (kpis) {
    kpis.innerHTML = [
      { label: '⚡ 在线设备', val: String(s.booted || 0), sub: '已自动隐藏未启动设备' },
      { label: '🟢 空闲可用', val: String(s.idle || 0), sub: '可立即运行或锁定调试' },
      { label: '🔵 脚本运行中', val: String(s.running || 0), sub: `排队中任务：${s.queuedTasks || 0}` },
      { label: '🟠 手动调试占用', val: String(s.leased || 0), sub: '防止多人抢占同一台真机' },
      { label: '👥 团队成员', val: String(data.usersCount || 0), sub: `当前身份：${data.actor?.name || getCurrentUserName() || 'local'}` },
    ]
      .map(
        (k) => `<div class="kpi">
          <div class="kpi-label">${esc(k.label)}</div>
          <div class="kpi-val">${esc(k.val)}</div>
          <div class="kpi-sub">${esc(k.sub)}</div>
        </div>`,
      )
      .join('');
  }
}

function renderDeviceCards() {
  const grid = $('devicePoolGrid');
  if (!grid || !poolData) return;

  const platFilter = $('devicePoolFilterPlatform')?.value || '';
  const stateFilter = $('devicePoolFilterState')?.value || '';
  const q = ($('devicePoolSearch')?.value || '').trim().toLowerCase();

  let list = (poolData.devices || []).filter((d) => d.booted);
  if (platFilter) list = list.filter((d) => d.platform === platFilter);
  if (stateFilter === 'idle') list = list.filter((d) => d.occupancy === 'idle');
  if (stateFilter === 'busy') list = list.filter((d) => d.occupancy === 'running' || d.occupancy === 'leased');
  if (q) {
    list = list.filter((d) =>
      [d.name, d.id, d.model, d.osVersion, d.lease?.owner, d.activeRun?.triggeredBy]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q)),
    );
  }

  if (!list.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1; padding:32px 16px">
      <div class="empty-icon">📱</div>
      <div>${poolData.deviceError ? `设备探测失败：${esc(poolData.deviceError)}` : '没有匹配的设备'}</div>
      <div class="small muted">请连接 USB / WiFi 真机或启动模拟器后点击「↻ 刷新设备」</div>
    </div>`;
    return;
  }

  const me = (poolData.actor?.name || getCurrentUserName() || 'local').toLowerCase();
  const myLeaseCount = (poolData.devices || []).filter(
    (x) => x.booted && x.lease && x.lease.owner.toLowerCase() === me,
  ).length;

  grid.innerHTML = list
    .map((d) => {
      const cardCls = d.occupancy === 'running' ? 'is-running' : d.occupancy === 'leased' ? 'is-leased' : '';
      const kindLabel = d.kind === 'simulator' ? '模拟器' : d.kind === 'emulator' ? 'Android 模拟器' : '真机';
      const passRateTxt = d.history?.total ? `${d.history.passRate}% (${d.history.passed}/${d.history.total})` : '暂无记录';

      let statusHtml = '';
      if (d.activeRun) {
        const flowTxt = (d.activeRun.flows || []).join(', ') || d.activeRun.label || d.activeRun.runId;
        statusHtml += `<div class="device-status-box">
          <div class="row between">
            <strong>🔵 正在执行脚本</strong>
            <span class="small muted">👤 ${esc(d.activeRun.triggeredBy || 'local')}</span>
          </div>
          <div class="mono small" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap" title="${esc(flowTxt)}">${esc(flowTxt)}</div>
          <div class="row between small muted">
            <span>开始于 ${esc(fmtTime(d.activeRun.startedAt))}</span>
            <button class="link-btn small" data-dev-viewrun="${esc(d.activeRun.runId)}">查看日志 →</button>
          </div>
          ${
            d.queueLength > 0
              ? `<div class="small muted" style="border-top:1px dashed var(--border); padding-top:4px; margin-top:2px">⏳ 队列等待 (${d.queueLength})：${d.queue
                  .map((qItem) => `${esc(qItem.triggeredBy || 'local')} (${esc(qItem.flows?.[0] || qItem.runId)})`)
                  .join('、')}</div>`
              : ''
          }
        </div>`;
      }
      if (d.lease) {
        const isMine = d.lease.owner.toLowerCase() === me;
        statusHtml += `<div class="device-status-box">
          <div class="row between">
            <strong>🟠 ${isMine ? '由你锁定调试中' : `被 ${esc(d.lease.owner)} 锁定调试`}</strong>
            <span class="small muted">剩余 ${esc(fmtRemaining(d.lease.remainingSec))}</span>
          </div>
          ${d.lease.note ? `<div class="small muted">备注：${esc(d.lease.note)}</div>` : ''}
        </div>`;
      }
      if (!d.activeRun && !d.lease) {
        statusHtml = `<div class="device-status-box">
          <div class="small muted">${d.booted ? '🟢 当前空闲，支持单人锁定调试或多用户并发脚本排队' : '⚪ 设备未启动或离线'}</div>
        </div>`;
      }

      const isMyLease = d.lease && d.lease.owner.toLowerCase() === me;
      const isOtherLease = d.lease && !isMyLease;
      const canOperate = d.booted && !isOtherLease && (myLeaseCount === 0 || isMyLease);
      const disabledTip = isOtherLease
        ? `当前被 ${d.lease.owner} 占用中`
        : myLeaseCount > 0 && !isMyLease
          ? '你已占用其他设备，需先占用本设备才能操作'
          : '';
      const leaseBtnHtml = d.lease
        ? `<button class="ghost mini" data-dev-release="${esc(d.name)}" data-dev-force="${isMyLease ? '0' : '1'}">${isMyLease ? '🔓 释放占用' : '⚡ 强制释放'}</button>`
        : `<button class="ghost mini" data-dev-lease="${esc(d.name)}" data-dev-plat="${esc(d.platform)}" ${d.booted ? '' : 'disabled'}>🔒 占用调试</button>`;

      return `<article class="device-card ${cardCls}">
        <div class="device-card-head">
          <div style="min-width:0">
            <div class="device-card-title">${esc(d.name)}</div>
            <div class="row gap-xs small muted" style="margin-top:3px">
              <span class="badge">${esc(d.platform.toUpperCase())}</span>
              <span>${esc(kindLabel)}</span>
              ${d.osVersion ? `<span>· ${esc(d.osVersion)}</span>` : ''}
            </div>
          </div>
          ${occupancyBadge(d)}
        </div>

        <div class="device-meta-grid">
          <div class="device-meta-item">
            <span class="k">设备 ID / UDID</span>
            <span class="v mono" title="${esc(d.id || '—')}">${esc(d.id || '—')}</span>
          </div>
          <div class="device-meta-item">
            <span class="k">系统状态 / 连接</span>
            <span class="v">${esc(d.state || '—')} · ${esc(d.connection || '—')}</span>
          </div>
          <div class="device-meta-item">
            <span class="k">历史通过率</span>
            <span class="v">${esc(passRateTxt)}</span>
          </div>
          <div class="device-meta-item">
            <span class="k">最近一次调用</span>
            <span class="v">${d.history?.lastRunAt ? `${esc(fmtTime(d.history.lastRunAt))}${d.history.lastTriggeredBy ? ` · ${esc(d.history.lastTriggeredBy)}` : ''}` : '—'}</span>
          </div>
        </div>

        ${statusHtml}

        <div class="device-card-actions">
          ${leaseBtnHtml}
          <button class="ghost mini" data-dev-workbench="${esc(d.name)}" data-dev-plat="${esc(d.platform)}" ${canOperate ? '' : 'disabled'} title="${esc(disabledTip)}">📱 去工作台</button>
          <button class="mini" data-dev-run="${esc(d.name)}" data-dev-plat="${esc(d.platform)}" ${canOperate ? '' : 'disabled'} title="${esc(disabledTip)}">▶ 跑当前脚本</button>
        </div>
      </article>`;
    })
    .join('');
}

function renderUsers() {
  const box = $('userList');
  if (!box) return;
  if (!usersData.length) {
    box.innerHTML = '<div class="small muted">尚未创建团队成员。未配置全局 Token 时，外部脚本也可直接通过请求头 <code>X-QA-User: 你的名字</code> 标识身份。</div>';
    return;
  }
  box.innerHTML = usersData
    .map(
      (u) => `<div class="user-row">
        <div style="min-width:0">
          <div class="row gap-xs">
            <strong>👤 ${esc(u.name)}</strong>
            <span class="badge ${u.role === 'admin' ? 'running' : ''}">${u.role === 'admin' ? '管理员' : '成员'}</span>
            <span class="mono small muted">${esc(u.tokenPreview)}</span>
          </div>
          <div class="small muted">创建于 ${esc(fmtTime(u.createdAt))}${u.lastUsedAt ? ` · 最近调用 ${esc(fmtTime(u.lastUsedAt))}` : ''}</div>
        </div>
        <div class="row gap-xs">
          <button class="ghost mini" data-use-user="${esc(u.name)}">设为当前身份</button>
          <button class="danger mini" data-del-user="${esc(u.id)}" data-del-name="${esc(u.name)}">删除</button>
        </div>
      </div>`,
    )
    .join('');
}

function populateSnippetSelectors() {
  const devSel = $('snippetDeviceSelect');
  if (devSel && poolData) {
    const prev = devSel.value;
    devSel.innerHTML = '<option value="">自动分配空闲设备</option>';
    for (const d of (poolData.devices || []).filter((x) => x.booted)) {
      const opt = document.createElement('option');
      opt.value = d.name;
      opt.textContent = `[${d.platform}] ${d.name}`;
      devSel.appendChild(opt);
    }
    if (prev) devSel.value = prev;
  }

  const flowSel = $('snippetFlowSelect');
  if (flowSel) {
    const prev = flowSel.value || state.current || '';
    const flows = state.flows || [];
    if (flows.length) {
      flowSel.innerHTML = flows.map((f) => `<option value="${esc(f.path)}">${esc(f.path)}</option>`).join('');
      if (prev && flows.some((f) => f.path === prev)) flowSel.value = prev;
    }
  }
}

function renderRemoteSnippet() {
  const pre = $('remoteSnippetBox');
  if (!pre) return;
  const baseUrl = poolData?.host?.lanBaseUrl || state.lanBaseUrl || location.origin;
  const dev = $('snippetDeviceSelect')?.value || '';
  const flow = $('snippetFlowSelect')?.value || 'examples/demo.ad';
  const userName = getCurrentUserName() || usersData[0]?.name || 'alice';
  const token = latestCreatedToken || getCurrentUserToken() || '<你的专属_API_TOKEN>';
  const payload = {
    flows: [flow],
    platform: (poolData?.devices || []).find((d) => d.name === dev)?.platform || 'ios',
    ...(dev ? { device: dev } : {}),
  };

  let code = '';
  if (snippetLang === 'curl') {
    code = `# 1. 提交脚本到指定设备（多用户调用不同设备自动并行，同设备自动排队）
curl -sS -X POST "${baseUrl}/api/runs" \\
  -H "Content-Type: application/json" \\
  -H "X-QA-User: ${userName}" \\
  -H "Authorization: Bearer ${token}" \\
  -d '${JSON.stringify(payload)}'

# 2. 查看所有设备实时占用状态
curl -sS "${baseUrl}/api/devices/pool" -H "Authorization: Bearer ${token}"`;
  } else if (snippetLang === 'node') {
    code = `const res = await fetch('${baseUrl}/api/runs', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-qa-user': '${userName}',
    authorization: 'Bearer ${token}',
  },
  body: JSON.stringify(${JSON.stringify(payload, null, 2)}),
});
const { run } = await res.json();
console.log('Submitted run:', run.id, 'status:', run.status);`;
  } else {
    code = `import requests

resp = requests.post(
    "${baseUrl}/api/runs",
    headers={
        "X-QA-User": "${userName}",
        "Authorization": "Bearer ${token}",
    },
    json=${JSON.stringify(payload, null, 4)},
)
resp.raise_for_status()
print("Submitted run:", resp.json()["run"]["id"])`;
  }
  pre.textContent = code;
}

export async function loadDevicePool(refresh = false) {
  try {
    const [poolRes, usersRes] = await Promise.all([
      api(`/api/devices/pool${refresh ? '?refresh=1' : ''}`),
      api('/api/users').catch(() => ({ users: [] })),
    ]);
    poolData = poolRes;
    usersData = usersRes.users || [];
    renderHostAndKpis(poolData);
    renderDeviceCards();
    renderUsers();
    populateSnippetSelectors();
    renderRemoteSnippet();
  } catch (err) {
    toast(`加载设备池失败：${err.message}`);
  }
}

export function initDevicesViewUI() {
  if (initialized) return;
  initialized = true;

  updateUserIdentityBtn();

  $('userIdentityBtn')?.addEventListener('click', openUserIdentityModal);
  $('userIdentityCloseBtn')?.addEventListener('click', closeUserIdentityModal);
  $('userIdentityModalBg')?.addEventListener('click', closeUserIdentityModal);

  $('userIdentityForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    setCurrentUserName($('identityNameInput').value);
    setCurrentUserToken($('identityTokenInput').value);
    updateUserIdentityBtn();
    closeUserIdentityModal();
    toast(`✅ 当前操作者已切换为 ${getCurrentUserName() || 'local'}`);
    nav.loadDevices?.(false);
    if ($('view-devices')?.classList.contains('active')) loadDevicePool(false);
  });

  $('identityClearBtn')?.addEventListener('click', () => {
    setCurrentUserName('');
    setCurrentUserToken('');
    updateUserIdentityBtn();
    closeUserIdentityModal();
    toast('已恢复默认身份 (local)');
    nav.loadDevices?.(false);
    if ($('view-devices')?.classList.contains('active')) loadDevicePool(false);
  });

  $('devicePoolRefreshBtn')?.addEventListener('click', () => loadDevicePool(true));
  $('devicePoolFilterPlatform')?.addEventListener('change', renderDeviceCards);
  $('devicePoolFilterState')?.addEventListener('change', renderDeviceCards);
  $('devicePoolSearch')?.addEventListener('input', renderDeviceCards);

  $('devicePoolGrid')?.addEventListener('click', async (e) => {
    const leaseBtn = e.target.closest('[data-dev-lease]');
    if (leaseBtn) {
      const device = leaseBtn.dataset.devLease;
      const platform = leaseBtn.dataset.devPlat;
      const note = window.prompt(`占用「${device}」调试（默认 30 分钟），可填备注（可选）：`, '') ?? null;
      if (note === null) return;
      try {
        await api('/api/devices/lease', jsonReq('POST', { device, platform, ttlMinutes: 30, note }));
        toast(`🔒 已锁定「${device}」（30 分钟）`);
        nav.loadDevices?.(false);
        loadDevicePool(false);
      } catch (err) {
        toast(`占用失败：${err.message}`);
      }
      return;
    }

    const relBtn = e.target.closest('[data-dev-release]');
    if (relBtn) {
      const device = relBtn.dataset.devRelease;
      const force = relBtn.dataset.devForce === '1';
      if (force) {
        const ok = await uiConfirm('该设备当前由其他成员锁定，强制释放后他人可能会失去独占保护。', {
          title: `强制释放「${device}」？`,
          okText: '强制释放',
          danger: true,
        });
        if (!ok) return;
      }
      try {
        await api('/api/devices/lease', jsonReq('DELETE', { device, force }));
        toast(`🔓 已释放「${device}」`);
        nav.loadDevices?.(false);
        loadDevicePool(false);
      } catch (err) {
        toast(`释放失败：${err.message}`);
      }
      return;
    }

    const wbBtn = e.target.closest('[data-dev-workbench]');
    if (wbBtn) {
      const device = wbBtn.dataset.devWorkbench;
      const platform = wbBtn.dataset.devPlat;
      if ($('optPlatform') && platform) $('optPlatform').value = platform;
      if ($('deviceSelect')) {
        $('deviceSelect').value = device;
        localStorage.setItem('device_qa_last_device', device);
      }
      nav.switchView?.('workbench');
      startLiveMirrorStream({ platform, device });
      toast(`已切换到「${device}」实时投屏`);
      return;
    }

    const runBtn = e.target.closest('[data-dev-run]');
    if (runBtn) {
      const device = runBtn.dataset.devRun;
      const platform = runBtn.dataset.devPlat;
      const flow = state.current || $('snippetFlowSelect')?.value || state.flows?.[0]?.path;
      if (!flow) {
        toast('请先在工作台选择或创建一个 .ad 脚本');
        return;
      }
      try {
        await runFlows([flow], { device, platform, label: `${flow} [${device}]` });
        toast(`▶ 已派发「${flow}」到「${device}」`);
        loadDevicePool(false);
      } catch (err) {
        toast(`派发失败：${err.message}`);
      }
      return;
    }

    const viewRunBtn = e.target.closest('[data-dev-viewrun]');
    if (viewRunBtn) {
      const runId = viewRunBtn.dataset.devViewrun;
      nav.switchView?.('workbench');
      showRun(runId);
    }
  });

  $('createUserForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('newUserName').value.trim();
    const role = $('newUserRole').value;
    if (!name) return;
    try {
      const res = await api('/api/users', jsonReq('POST', { name, role }));
      const u = res.user;
      latestCreatedToken = u.token;
      $('newUserName').value = '';
      const banner = $('newUserTokenBanner');
      if (banner) {
        banner.className = 'notice ok';
        banner.innerHTML = `<span>🔑</span><div style="flex:1; min-width:0">
          <div>已创建成员 <strong>${esc(u.name)}</strong>，专属 API Token（仅此时明文展示，请妥善复制）：</div>
          <div class="row gap-xs" style="margin-top:6px">
            <code class="mono" style="user-select:all; word-break:break-all">${esc(u.token)}</code>
            <button type="button" class="ghost mini" id="copyNewTokenBtn">复制 Token</button>
          </div>
        </div>`;
        $('copyNewTokenBtn')?.addEventListener('click', () => {
          navigator.clipboard?.writeText(u.token).then(() => toast('已复制专属 API Token'));
        });
      }
      loadDevicePool(false);
    } catch (err) {
      toast(`创建失败：${err.message}`);
    }
  });

  $('userList')?.addEventListener('click', async (e) => {
    const useBtn = e.target.closest('[data-use-user]');
    if (useBtn) {
      setCurrentUserName(useBtn.dataset.useUser);
      updateUserIdentityBtn();
      nav.loadDevices?.(false);
      renderDeviceCards();
      renderRemoteSnippet();
      toast(`✅ 当前操作者已切换为 ${useBtn.dataset.useUser}`);
      return;
    }
    const delBtn = e.target.closest('[data-del-user]');
    if (delBtn) {
      const ok = await uiConfirm('删除后该成员的专属 API Token 将立即失效。', {
        title: `删除成员「${delBtn.dataset.delName}」？`,
        okText: '确认删除',
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/api/users/${encodeURIComponent(delBtn.dataset.delUser)}`, { method: 'DELETE' });
        toast(`已删除成员「${delBtn.dataset.delName}」`);
        loadDevicePool(false);
      } catch (err) {
        toast(`删除失败：${err.message}`);
      }
    }
  });

  $('remoteSnippetLangSeg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    snippetLang = btn.dataset.lang || 'curl';
    document.querySelectorAll('#remoteSnippetLangSeg .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderRemoteSnippet();
  });

  $('snippetDeviceSelect')?.addEventListener('change', renderRemoteSnippet);
  $('snippetFlowSelect')?.addEventListener('change', renderRemoteSnippet);

  $('copyRemoteSnippetBtn')?.addEventListener('click', () => {
    const txt = $('remoteSnippetBox')?.textContent || '';
    if (!txt) return;
    navigator.clipboard?.writeText(txt).then(() => toast('✅ 已复制远程调用代码'));
  });
}
