const boot = window.__VAULT_BOOT__ || {};
const apiFetch =
  window.__VAULT_FETCH__ ||
  ((url, opts = {}) => {
    const headers = new Headers(opts.headers || {});
    if (boot.token) headers.set('X-Sidecar-Token', boot.token);
    if (opts.body && typeof opts.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(url, { ...opts, headers });
  });

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let byokData = null;
let byokBusy = false;
let pendingByokIntent = null;
let lastRestartShownId = '';
let launcherHostRunning = true;
let pluginPendingRestart = false;

function showBanner(msg, kind = 'ok') {
  const el = document.getElementById('actionBanner');
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'banner';
    return;
  }
  el.hidden = false;
  el.className = `banner ${kind}`;
  el.textContent = msg;
}

function renderLastRestartNotice(lastRestart) {
  if (!lastRestart || !lastRestart.jobId || lastRestart.jobId === lastRestartShownId) return;
  if (lastRestart.phase !== 'done' || !lastRestart.completedAt) return;
  const ageMs = Date.now() - Date.parse(lastRestart.completedAt);
  if (!Number.isFinite(ageMs) || ageMs > 10 * 60 * 1000) return;

  lastRestartShownId = lastRestart.jobId;
  if (lastRestart.ok) {
    if (lastRestart.kind === 'plugin_switch') {
      const pName = lastRestart.switchedPluginName || lastRestart.slotKey || '插件';
      const vLbl = lastRestart.switchedVariantLabel || lastRestart.variantId || '';
      showBanner(`已完成重启并切换「${pName}」→ ${vLbl}。`, 'ok');
    } else if (lastRestart.kind === 'plugin_park') {
      const pName = lastRestart.switchedPluginName || lastRestart.dir || '插件';
      showBanner(`已完成重启并停用「${pName}」。`, 'ok');
    } else if (lastRestart.mode === 'account') {
      showBanner('已完成重启并切换为「账户额度」模式。', 'ok');
    } else if (lastRestart.mode === 'api_key') {
      const target = lastRestart.switchedLabel
        ? `${lastRestart.switchedLabel} (${lastRestart.switchedMasked || '•••'})`
        : '指定 API Key';
      showBanner(`已完成重启并启用「${target}」。`, 'ok');
    } else {
      showBanner('Antigravity 已重启完成。', 'ok');
    }
  } else {
    showBanner(`上次重启切换失败：${lastRestart.error || '未知错误'}`, 'error');
  }
}

if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dlg) => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dlg of document.querySelectorAll('dialog[closedby="any"]')) {
    let downOut = false;
    dlg.addEventListener('pointerdown', (e) => { downOut = outside(e, dlg); });
    dlg.addEventListener('pointerup', (e) => { if (downOut && outside(e, dlg)) dlg.close(''); });
  }
}

function askExitConfirmation() {
  const dlg = document.getElementById('exitConfirmDialog');
  return new Promise((resolvePromise) => {
    const onClose = () => {
      const val = dlg.returnValue || 'cancel';
      dlg.returnValue = '';
      dlg.removeEventListener('close', onClose);
      resolvePromise(val);
    };
    dlg.addEventListener('close', onClose);
    if (!dlg.open) dlg.showModal();
  });
}

async function loadOverview() {
  const listEl = document.getElementById('slotList');
  try {
    const res = await apiFetch('/api/overview');
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '加载失败');

    document.getElementById('statActive').textContent = String(data.summary.activePlugins);
    document.getElementById('statOffline').textContent = String(data.summary.offlineVariantsTotal);
    document.getElementById('statMulti').textContent = String(data.summary.multiVariantSlots);
    document.getElementById('statConflicts').textContent = String(data.summary.conflictsTotal);
    document.getElementById('statConflictBox').classList.toggle('has-alert', data.summary.conflictsTotal > 0);

    const statusChip = document.getElementById('consoleStatusChip');
    const dot = document.getElementById('consoleDot');
    const btnOnlyLabel = document.getElementById('launchOnlyLabel');
    if (statusChip) statusChip.hidden = !data.consoleRunning;
    if (dot) dot.classList.toggle('live', Boolean(data.consoleRunning));
    if (btnOnlyLabel) {
      btnOnlyLabel.textContent = data.consoleRunning ? '聚焦已运行的维护台' : '打开网页维护台';
    }

    launcherHostRunning = Boolean(data.hostStatus?.running);
    pluginPendingRestart = Boolean(data.nativePendingRestart);
    const plugPendEl = document.getElementById('pluginPendingRow');
    if (plugPendEl) plugPendEl.hidden = !pluginPendingRestart;

    if (!data.slots || data.slots.length === 0) {
      listEl.innerHTML = '<div class="empty-msg">未发现本地插件或离线变体</div>';
      return;
    }

    listEl.innerHTML = data.slots
      .map((slot) => {
        const act = slot.primaryActive;
        const isSingleActive = slot.activeCount === 1 && Boolean(act);
        const isHostDisabled = Boolean(isSingleActive && act.hostEnabled === false);
        const isInactive = !act || isHostDisabled;
        const verLabel = act?.version ? `v${esc(act.version)}` : '';
        const ver = !act ? '仅离线' : isHostDisabled ? '已禁用' : verLabel;
        const dotCls = slot.activeCount > 1 ? 'conflict' : isInactive ? 'offline' : slot.hasConflict ? 'conflict' : '';
        const tags = [];
        if (slot.hasConflict) tags.push('<span class="mini-tag danger">冲突</span>');
        if (slot.offlineVariantCount > 0) tags.push(`<span class="mini-tag accent">+${slot.offlineVariantCount} 变体</span>`);
        tags.push(`<span class="mini-tag" data-slot-ver="${esc(verLabel)}">${ver}</span>`);
        if (isSingleActive && !slot.isSelf) {
          const nextEnabled = isHostDisabled ? 'true' : 'false';
          const toggleLabel = `${isHostDisabled ? '原生启用' : '原生禁用'} ${slot.displayName}`;
          tags.push(
            `<button type="button" class="mini-switch" role="switch" aria-checked="${isHostDisabled ? 'false' : 'true'}" aria-label="${esc(toggleLabel)}" title="${esc(toggleLabel)}" data-native-toggle="${esc(act.dir)}" data-next-enabled="${nextEnabled}" data-has-conflict="${slot.hasConflict ? '1' : '0'}" data-display-name="${esc(slot.displayName)}"></button>`,
          );
        }
        const subTitle = act?.dir ? `目录: ${act.dir}${isHostDisabled ? ' (已禁用)' : ''}` : `槽位: ${slot.slotKey}`;
        return `
          <div class="slot-item${isInactive ? ' is-inactive' : ''}" title="${esc(`${slot.displayName} (${subTitle})`)}">
            <span class="slot-main">
              <span class="slot-dot ${dotCls}" aria-hidden="true"></span>
              <span class="slot-name">${esc(slot.displayName)}</span>
            </span>
            <span class="slot-right">${tags.join('')}</span>
          </div>
        `;
      })
      .join('');
    renderLastRestartNotice(data.lastRestart);
  } catch (err) {
    listEl.innerHTML = `<div class="empty-msg">${esc(err.message)}</div>`;
  }
}

function setByokBusy(next) {
  byokBusy = next;
  const ids = ['byokRestartNowBtn', 'pluginRestartNowBtn', 'byokCaptureQuickBtn', 'refreshBtn'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.disabled = next;
  }
  const list = document.getElementById('byokQuickList');
  if (list) {
    for (const btn of list.querySelectorAll('button')) btn.disabled = next;
  }
}

function openByokConfirm({ mode, slotId = '', title, desc, allowCredOnly = true }) {
  pendingByokIntent = { mode, slotId };
  document.getElementById('byokConfirmTitle').textContent = title;
  document.getElementById('byokConfirmDesc').textContent = desc;
  document.getElementById('byokConfirmCredOnlyBtn').hidden = !allowCredOnly;
  const dlg = document.getElementById('byokConfirmDialog');
  dlg.returnValue = '';
  if (!dlg.open) dlg.showModal();
}

function renderByokWidget(payload) {
  byokData = payload;
  const state = payload?.state;
  const badge = document.getElementById('byokEffBadge');
  const pendRow = document.getElementById('byokPendingRow');
  const unmRow = document.getElementById('byokUnmanagedRow');
  const unmText = document.getElementById('byokUnmanagedText');
  const listEl = document.getElementById('byokQuickList');
  if (!state || !listEl) return;

  if (!state.supported) {
    badge.textContent = '不可用';
    badge.className = 'byok-badge warn';
    pendRow.hidden = true;
    unmRow.hidden = true;
    listEl.innerHTML = `<div class="empty-msg">${esc(state.error || '当前仅支持 Windows 凭据管理器')}</div>`;
    return;
  }

  const isAccount = state.activeMode === 'account';

  if (state.pendingRestart) {
    badge.textContent = '待重启';
    badge.className = 'byok-badge warn';
    pendRow.hidden = false;
  } else {
    badge.textContent = '已生效';
    badge.className = 'byok-badge ok';
    pendRow.hidden = true;
  }

  if (state.isUnmanagedActive) {
    const mask = state.activeCredential?.masked || '•••';
    unmText.textContent = `未归档 Key (${mask})`;
    unmRow.hidden = false;
  } else {
    unmRow.hidden = true;
  }

  listEl.replaceChildren();

  // Row 1: Account quota
  const accRow = document.createElement('div');
  accRow.className = `byok-row${isAccount ? ' is-active' : ''}`;
  accRow.innerHTML = `
    <div class="byok-row-main">
      <span class="slot-dot ${isAccount ? '' : 'offline'}" aria-hidden="true"></span>
      <span class="byok-row-name" title="Google 订阅账户额度">账户额度（Google 订阅）</span>
    </div>
  `;
  if (isAccount) {
    const pill = document.createElement('span');
    pill.className = 'byok-pill-ok';
    pill.textContent = '当前';
    accRow.appendChild(pill);
  } else {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-primary btn-xs';
    btn.textContent = '切换并重启';
    btn.disabled = byokBusy;
    btn.addEventListener('click', () => {
      const note = state.isUnmanagedActive ? '原未归档 Key 会自动归档保护。' : '已归档槽位将保留。';
      openByokConfirm({
        mode: 'account',
        title: '切回「账户额度」并重启？',
        desc: `目标模式：Google 订阅账户额度。${note}`,
        allowCredOnly: true,
      });
    });
    accRow.appendChild(btn);
  }
  listEl.appendChild(accRow);

  // Saved API Key slots
  const slots = state.slots || [];
  if (slots.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'empty-msg';
    hint.style.padding = '8px 6px';
    hint.textContent = '暂无 Key 槽位，点右上角「管理」新增';
    listEl.appendChild(hint);
  } else {
    for (const slot of slots) {
      const row = document.createElement('div');
      row.className = `byok-row${slot.isActive ? ' is-active' : ''}`;
      const main = document.createElement('div');
      main.className = 'byok-row-main';
      const sDot = document.createElement('span');
      sDot.className = `slot-dot ${slot.isActive ? 'accent' : 'offline'}`;
      sDot.setAttribute('aria-hidden', 'true');
      const nameEl = document.createElement('span');
      nameEl.className = 'byok-row-name';
      nameEl.textContent = slot.label;
      nameEl.title = slot.note ? `${slot.label} · ${slot.note}` : slot.label;
      main.append(sDot, nameEl);
      if (slot.masked && !slot.label.includes(slot.masked)) {
        const maskEl = document.createElement('span');
        maskEl.className = 'byok-row-mask';
        maskEl.textContent = slot.masked;
        main.appendChild(maskEl);
      }
      row.appendChild(main);

      if (slot.isActive) {
        const pill = document.createElement('span');
        pill.className = 'byok-pill-ok';
        pill.textContent = '当前';
        row.appendChild(pill);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-primary btn-xs';
        btn.textContent = '切换并重启';
        btn.disabled = byokBusy;
        btn.addEventListener('click', () => {
          openByokConfirm({
            mode: 'api_key',
            slotId: slot.slotId,
            title: `切换为「${slot.label}」(${slot.masked}) 并重启？`,
            desc: `目标模式：Gemini API Key「${slot.label}」(${slot.masked})。`,
            allowCredOnly: true,
          });
        });
        row.appendChild(btn);
      }
      listEl.appendChild(row);
    }
  }

  renderLastRestartNotice(payload.lastRestart);
}

async function loadByokQuickState(forceFresh = false) {
  try {
    const q = forceFresh ? '?fresh=1' : '';
    const res = await apiFetch(`/api/byok/state${q}`);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '读取凭据状态失败');
    renderByokWidget(data);
  } catch (err) {
    const listEl = document.getElementById('byokQuickList');
    if (listEl) listEl.innerHTML = `<div class="empty-msg">${esc(err.message)}</div>`;
  }
}

async function executeByokSwitch(mode, slotId, withRestart) {
  setByokBusy(true);
  try {
    if (withRestart) {
      showBanner('正在启动独立重启执行器，Antigravity 即将关闭并自动重新打开...', 'warn');
      const res = await apiFetch('/api/byok/switch-and-restart', {
        method: 'POST',
        body: JSON.stringify({ mode, slotId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '启动重启执行器失败');
      showBanner('重启任务已接管，请稍候 Antigravity 自动重新启动...', 'ok');
      return;
    }
    const res = await apiFetch('/api/byok/switch', {
      method: 'POST',
      body: JSON.stringify({ mode, slotId }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '切换凭据失败');
    renderByokWidget({ ...(byokData || {}), state: data.state });
    const archivedMsg = data.autoArchivedSlot ? `（已自动归档「${data.autoArchivedSlot.label}」）` : '';
    showBanner(`凭据已切换${archivedMsg}，请重启 Antigravity 生效。`, 'ok');
  } catch (err) {
    showBanner(`切换失败：${err.message}`, 'error');
  } finally {
    setByokBusy(false);
  }
}

async function launchConsole(exitAntigravity, tab = '') {
  const btnExit = document.getElementById('launchExitBtn');
  const btnOnly = document.getElementById('launchOnlyBtn');
  const btnMem = document.getElementById('openMemoryBtn');
  const btnConv = document.getElementById('openConvBtn');
  btnExit.disabled = true;
  btnOnly.disabled = true;
  if (btnMem) btnMem.disabled = true;
  if (btnConv) btnConv.disabled = true;
  showBanner(
    exitAntigravity
      ? '正在打开维护台并安全退出 Antigravity...'
      : tab === 'memory'
        ? '正在打开内存与负载分析页面...'
        : tab === 'conversations'
          ? '正在打开离线对话迁移页面...'
          : tab === 'byok'
            ? '正在打开额度与 API Key 管理页面...'
            : '正在浏览器中打开网页维护台...',
    'ok',
  );
  try {
    const res = await apiFetch('/api/launch-console', {
      method: 'POST',
      body: JSON.stringify({ exitAntigravity, ...(tab ? { tab } : {}) }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '启动维护台失败');
    showBanner(
      exitAntigravity ? '已打开维护台，Antigravity 正在退出...' : '已在浏览器中打开独立维护台',
      'ok',
    );
    loadOverview();
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    btnExit.disabled = false;
    btnOnly.disabled = false;
    if (btnMem) btnMem.disabled = false;
    if (btnConv) btnConv.disabled = false;
  }
}

document.getElementById('launchExitBtn').addEventListener('click', async () => {
  const choice = await askExitConfirmation();
  if (choice === 'exit') await launchConsole(true);
  else if (choice === 'only') await launchConsole(false);
});
document.getElementById('launchOnlyBtn').addEventListener('click', () => launchConsole(false));
document.getElementById('openConvBtn')?.addEventListener('click', () => launchConsole(false, 'conversations'));
document.getElementById('openMemoryBtn')?.addEventListener('click', () => launchConsole(false, 'memory'));
document.getElementById('openByokTabBtn')?.addEventListener('click', () => launchConsole(false, 'byok'));
document.getElementById('refreshBtn').addEventListener('click', () => {
  showBanner('');
  loadOverview();
  loadByokQuickState(true);
});

document.getElementById('pluginRestartNowBtn')?.addEventListener('click', () => {
  openByokConfirm({
    mode: 'restart_only',
    title: '立即重启 Antigravity 使插件启停生效？',
    desc: '原生插件配置已写入，将关闭并重新拉起 Antigravity 以应用全部启停变更。',
    allowCredOnly: false,
  });
});

document.getElementById('slotList')?.addEventListener('click', async (e) => {
  const sw = e.target.closest('[data-native-toggle]');
  if (!sw || sw.disabled) return;
  const dir = sw.dataset.nativeToggle || '';
  const enabled = sw.dataset.nextEnabled === 'true';
  if (!dir) return;
  sw.disabled = true;
  try {
    const res = await apiFetch('/api/plugins/native-toggle', {
      method: 'POST',
      body: JSON.stringify({ dir, enabled }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '切换失败');

    // Instant in-place DOM update (zero full-overview reload stall)
    const row = sw.closest('.slot-item');
    const hasConflict = sw.dataset.hasConflict === '1';
    const displayName = sw.dataset.displayName || dir;
    sw.setAttribute('aria-checked', enabled ? 'true' : 'false');
    sw.dataset.nextEnabled = enabled ? 'false' : 'true';
    const nextLbl = `${enabled ? '原生禁用' : '原生启用'} ${displayName}`;
    sw.setAttribute('aria-label', nextLbl);
    sw.title = nextLbl;
    if (row) {
      row.classList.toggle('is-inactive', !enabled);
      row.title = `${displayName} (目录: ${dir}${enabled ? '' : ' (已禁用)'})`;
      const dotEl = row.querySelector('.slot-dot');
      if (dotEl) {
        dotEl.className = `slot-dot ${!enabled ? 'offline' : hasConflict ? 'conflict' : ''}`;
      }
      const verEl = row.querySelector('[data-slot-ver]');
      if (verEl) {
        verEl.textContent = enabled ? verEl.dataset.slotVer || '' : '已禁用';
      }
    }
    if (launcherHostRunning) {
      pluginPendingRestart = true;
      const pendEl = document.getElementById('pluginPendingRow');
      if (pendEl) pendEl.hidden = false;
    }
    if (data.manifestDisabledWarning) {
      showBanner(`已启用「${dir}」，但 plugin.json 仍含 disabled: true。`, 'warn');
    } else {
      const hint = launcherHostRunning ? '，重启后生效' : '';
      showBanner(`${enabled ? '已写入原生启用' : '已写入原生禁用'}「${dir}」${hint}。`, 'ok');
    }
  } catch (err) {
    showBanner(`切换失败：${err.message}`, 'error');
  } finally {
    sw.disabled = false;
  }
});

document.getElementById('byokRestartNowBtn')?.addEventListener('click', () => {
  openByokConfirm({
    mode: 'restart_only',
    title: '立即重启 Antigravity 使新模式生效？',
    desc: '凭据已更新，立即关闭并重新启动 Antigravity 以应用当前路由模式。',
    allowCredOnly: false,
  });
});

document.getElementById('byokCaptureQuickBtn')?.addEventListener('click', async () => {
  setByokBusy(true);
  try {
    const res = await apiFetch('/api/byok/capture', { method: 'POST', body: '{}' });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '归档失败');
    renderByokWidget({ ...(byokData || {}), state: data.state });
    showBanner('已将当前激活 Key 安全归档为命名槽位。', 'ok');
  } catch (err) {
    showBanner(`归档失败：${err.message}`, 'error');
  } finally {
    setByokBusy(false);
  }
});

document.getElementById('byokConfirmDialog')?.addEventListener('close', () => {
  const dlg = document.getElementById('byokConfirmDialog');
  const action = dlg.returnValue;
  dlg.returnValue = '';
  const intent = pendingByokIntent;
  pendingByokIntent = null;
  if (!intent || !action || action === 'cancel') return;
  if (action === 'restart') void executeByokSwitch(intent.mode, intent.slotId, true);
  else if (action === 'cred_only') void executeByokSwitch(intent.mode, intent.slotId, false);
});

async function openDirTarget(target) {
  try {
    await apiFetch('/api/open-dir', { method: 'POST', body: JSON.stringify({ target }) });
  } catch (err) {
    showBanner(err.message, 'error');
  }
}
document.getElementById('openVaultDirBtn')?.addEventListener('click', () => openDirTarget('vault'));
document.getElementById('openSidecarDirBtn')?.addEventListener('click', () => openDirTarget('sidecar_data'));

loadOverview();
loadByokQuickState(true);
