const boot = window.__VAULT_BOOT__ || {};
const params = new URLSearchParams(window.location.search);
const TOKEN = params.get('token') || boot.token || '';

const BADGE_LABELS = {
  'declarative-only': '声明式技能',
  'global-rules': '常驻规则',
  'sidecar-ui': '侧边栏',
  'mcp-stdio': '本地 MCP',
  'mcp-remote': '远程 MCP',
  'lifecycle-hooks': '钩子',
  'host-enhancement': '宿主增强',
};

let appState = null;
let activeTab = 'slots';
let currentFilter = 'all';
let currentSearch = '';
let serverStopped = false;
let sseSource = null;
let statusPollTimer = null;
let memoryAnalysis = null;
let memoryLoading = false;
let pinnedMemoryBaseline = null;
let showDisabledInMemoryTable = false;
let convState = null;
let convLoading = false;
let convScope = 'outside';
let convProjectFilter = '';
let convSearch = '';
const convSelectedIds = new Set();
let convLastInspectJson = '';
let convWorkspaceDirty = false;
let byokData = null;
let byokLoading = false;
let byokPendingSwitchIntent = null;
let byokLabelMode = null; // { kind: 'capture' } | { kind: 'rename', slotId }
let lastRestartToastJobId = '';
let nativeTogglePendingRestart = false;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (TOKEN) headers.set('X-Vault-Token', TOKEN);
  if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, { ...options, headers });
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.code = data.code || '';
      err.status = res.status;
      throw err;
    }
    return data;
  }
  if (!res.ok) throw new Error(`请求失败 (${res.status})`);
  return res;
}

// Theme toggle following dark-mode-toggle guidance
function applyThemeSelection(val) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (val === 'light' || val === 'dark') {
    meta.content = val;
    try { localStorage.setItem('color-scheme', val); } catch (_) {}
  } else {
    meta.content = 'light dark';
    try { localStorage.removeItem('color-scheme'); } catch (_) {}
  }
}

const themeSelect = document.getElementById('themeSelect');
try {
  const savedTheme = localStorage.getItem('color-scheme');
  if (savedTheme === 'light' || savedTheme === 'dark') themeSelect.value = savedTheme;
} catch (_) {}
themeSelect.addEventListener('change', () => applyThemeSelection(themeSelect.value));
window.addEventListener('storage', (e) => {
  if (e.key === 'color-scheme') {
    const val = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'system';
    themeSelect.value = val;
    applyThemeSelection(val);
  }
});

// Fallback light-dismiss for browsers without closedby attribute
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

function openModal(dlg) {
  if (!dlg.open) dlg.showModal();
}

// Accessible popover="manual" Toast Notifications (top-layer stack floats above open <dialog>s)
function showToast(message, kind = 'ok', durationMs = 4500) {
  const region = document.getElementById('toastRegion');
  const live = document.getElementById('toastLive');
  live.textContent = message;
  if (typeof document.ariaNotify === 'function') {
    try { document.ariaNotify(message); } catch (_) {}
  }

  const card = document.createElement('div');
  card.className = `toast-card ${kind}`;

  const msgEl = document.createElement('span');
  msgEl.textContent = message;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn-ghost btn-sm';
  closeBtn.textContent = '关闭';

  card.append(msgEl, closeBtn);
  region.appendChild(card);

  try {
    if (region.matches(':popover-open')) region.hidePopover?.();
    region.showPopover?.();
  } catch (_) {}

  const dismiss = () => {
    card.remove();
    if (region.children.length === 0) {
      try { region.hidePopover?.(); } catch (_) {}
    }
  };
  closeBtn.addEventListener('click', dismiss);

  if (durationMs > 0) {
    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (card.contains(document.activeElement)) return;
        dismiss();
      }, durationMs);
    };
    card.addEventListener('focusin', () => clearTimeout(timer));
    card.addEventListener('focusout', arm);
    arm();
  }
}

function askConfirm({
  title,
  message,
  okLabel = '确认',
  okClass = 'btn-primary',
  altLabel = '',
  altClass = 'btn-warn',
  extraLabel = '',
  extraClass = 'btn-control',
}) {
  const dlg = document.getElementById('confirmDialog');
  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmMessage').textContent = message;
  const okBtn = document.getElementById('confirmOkBtn');
  okBtn.textContent = okLabel;
  okBtn.className = okClass;
  const altBtn = document.getElementById('confirmAltBtn');
  altBtn.hidden = !altLabel;
  if (altLabel) {
    altBtn.textContent = altLabel;
    altBtn.className = altClass;
  }
  const extraBtn = document.getElementById('confirmExtraBtn');
  if (extraBtn) {
    extraBtn.hidden = !extraLabel;
    if (extraLabel) {
      extraBtn.textContent = extraLabel;
      extraBtn.className = extraClass;
    }
  }

  return new Promise((resolvePromise) => {
    const onClose = () => {
      const val = dlg.returnValue || 'cancel';
      dlg.returnValue = '';
      dlg.removeEventListener('close', onClose);
      resolvePromise(val);
    };
    dlg.addEventListener('close', onClose);
    openModal(dlg);
  });
}

// Tabs
function activateTab(target) {
  const validBtn = document.querySelector(`.tab-btn[data-tab="${CSS.escape(target)}"]`);
  if (!validBtn) return;
  activeTab = target;
  for (const b of document.querySelectorAll('.tab-btn')) {
    const isSel = b === validBtn;
    b.classList.toggle('active', isSel);
    b.setAttribute('aria-selected', isSel ? 'true' : 'false');
  }
  validBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  for (const p of document.querySelectorAll('.tab-panel')) {
    const show = p.id === `tab-${target}`;
    p.hidden = !show;
    p.classList.toggle('active', show);
  }
  if (target === 'memory' && !memoryAnalysis && !memoryLoading) {
    loadMemoryAnalysis();
  }
  if (target === 'conversations' && !convState && !convLoading) {
    loadConversationsState();
  }
  if (target === 'byok' && !byokData && !byokLoading) {
    loadByokState({ forceFresh: true });
  }
}

for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => activateTab(btn.dataset.tab));
}

// Filters (scoped strictly to Tab 1 Slots)
for (const pill of document.querySelectorAll('#tab-slots .filter-pill')) {
  pill.addEventListener('click', () => {
    currentFilter = pill.dataset.filter;
    for (const p of document.querySelectorAll('#tab-slots .filter-pill')) p.classList.toggle('active', p === pill);
    renderSlots();
  });
}
document.getElementById('slotSearch').addEventListener('input', (e) => {
  currentSearch = e.target.value.trim().toLowerCase();
  renderSlots();
});

function renderHostStatus() {
  if (!appState) return;
  const hs = appState.hostStatus || {};
  const pill = document.getElementById('hostStatusPill');
  const pillText = document.getElementById('hostStatusText');
  const toggleBtn = document.getElementById('hostToggleBtn');
  const cancelExitBtn = document.getElementById('cancelExitBtn');

  if (hs.running) {
    if (pillText) pillText.textContent = `运行中 · ${hs.totalCount} 进程`;
    pill.className = 'host-pill running';
    toggleBtn.textContent = '退出客户端';
    toggleBtn.className = 'btn-danger-soft btn-sm';
  } else {
    if (pillText) pillText.textContent = '已退出 · 无文件锁';
    pill.className = 'host-pill stopped';
    toggleBtn.textContent = '启动客户端';
    toggleBtn.className = 'btn-primary btn-sm';
  }

  if (!hs.running && nativeTogglePendingRestart) {
    nativeTogglePendingRestart = false;
  }
  const slotsPendingEl = document.getElementById('slotsPendingRestartBanner');
  if (slotsPendingEl) slotsPendingEl.hidden = !nativeTogglePendingRestart;

  cancelExitBtn.hidden = !(appState.exitState && appState.exitState.pending);
  renderConvHostNotice();
}

function renderSlots() {
  const container = document.getElementById('slotsContainer');
  if (!appState) return;

  const filtered = (appState.slots || []).filter((slot) => {
    if (currentFilter === 'multi' && !(slot.offlineVariantCount > 0)) return false;
    if (currentFilter === 'active' && slot.activeCount === 0) return false;
    if (currentFilter === 'offline' && slot.activeCount > 0) return false;
    if (currentFilter === 'conflict' && !slot.hasConflict) return false;
    if (currentSearch) {
      const hay = [
        slot.displayName,
        slot.pluginName,
        slot.slotKey,
        ...(slot.activeInstances || []).flatMap((a) => [a.dir, ...(a.skills || []).map((s) => s.name), ...(a.mcpServerKeys || [])]),
        ...(slot.variants || []).flatMap((v) => [v.label, v.version, v.note]),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(currentSearch)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    container.innerHTML = '<div class="panel-card">没有匹配的插件槽位。</div>';
    return;
  }

  container.innerHTML = filtered
    .map((slot) => {
      const act = slot.primaryActive;
      const isHostDisabled = Boolean(slot.activeCount === 1 && act && !act.hostEnabled);
      const isInactive = slot.activeCount === 0 || isHostDisabled;
      const statusDotCls = slot.activeCount > 1 ? 'danger' : slot.activeCount === 1 && !isHostDisabled ? 'ok' : '';
      const statusText =
        slot.activeCount > 1
          ? `同名冲突 (${slot.activeCount})`
          : isHostDisabled
            ? '已禁用'
            : slot.activeCount === 1
              ? `已激活 · ${act.dir}`
              : '仅离线';
      const statusTitle = isHostDisabled ? `原生已禁用 · 目录: ${act.dir}` : '';

      const badges = [];
      if (act && !act.hostEnabled && !isHostDisabled) badges.push('<span class="badge warn">原生已禁用</span>');
      if (slot.offlineVariantCount > 0) badges.push(`<span class="badge accent">${slot.offlineVariantCount} 离线变体</span>`);
      if (slot.isSelf) badges.push('<span class="badge">维护台自身</span>');

      const caps = act?.capabilities || slot.variants[0]?.capabilities || {};
      for (const b of caps.badges || []) {
        let lbl = BADGE_LABELS[b] || b;
        if (b === 'global-rules' && caps.rulesEstimatedTokens) lbl += ` ~${caps.rulesEstimatedTokens} tok`;
        badges.push(`<span class="badge">${esc(lbl)}</span>`);
      }

      const offlineVariants = slot.variants.filter((v) => v.hasPayload && v.state !== 'active');
      const variantsHtml =
        offlineVariants.length > 0
          ? `<div class="variants-strip">
              ${offlineVariants
                .map(
                  (v) => `<div class="variant-row">
                    <div class="variant-info">
                      <div class="variant-label" title="${esc(v.label)}">${esc(v.label)}</div>
                      <div class="variant-sub">v${esc(v.version)} · ${v.state === 'snapshot' ? '快照' : '停泊'} · ${v.fileCount} 文件 (${fmtBytes(v.totalBytes)})</div>
                    </div>
                    <button type="button" class="btn-primary btn-sm" data-action="switch" data-slot="${esc(slot.slotKey)}" data-variant="${esc(v.variantId)}" ${slot.isSelf ? 'disabled' : ''}>切换</button>
                  </div>`,
                )
                .join('')}
            </div>`
          : '';

      const cardClasses = ['slot-card'];
      if (slot.hasConflict) cardClasses.push('has-conflict');
      if (isInactive) cardClasses.push('is-inactive');

      return `
        <article class="${cardClasses.join(' ')}">
          <div class="slot-card-top">
            <div style="min-width:0;flex:1;">
              <div class="slot-title-row">
                <h3 class="slot-title" title="${esc(slot.displayName)}">${esc(slot.displayName)}</h3>
              </div>
              <div class="slot-sub">${esc(slot.slotKey)}${act ? ` · v${esc(act.version)}` : ''}</div>
            </div>
            <span class="status-chip"${statusTitle ? ` title="${esc(statusTitle)}"` : ''}><span class="dot ${statusDotCls}" aria-hidden="true"></span>${esc(statusText)}</span>
          </div>
          ${badges.length ? `<div class="badge-row">${badges.join('')}</div>` : ''}
          ${variantsHtml}
          <div class="slot-actions">
            ${
              act && !slot.isSelf
                ? isHostDisabled
                  ? `<button type="button" class="btn-primary btn-sm" data-action="native-toggle" data-dir="${esc(act.dir)}" data-enabled="true" title="调用 agy plugin enable 恢复原生启用">启用</button>`
                  : `<button type="button" class="btn-control btn-sm" data-action="native-toggle" data-dir="${esc(act.dir)}" data-enabled="false" title="调用 agy plugin disable 原生禁用（保留目录，无需移入离线库）">禁用</button>`
                : ''
            }
            ${act ? `<button type="button" class="btn-control btn-sm" data-action="snapshot" data-dir="${esc(act.dir)}">快照</button>` : ''}
            ${act && !slot.isSelf ? `<button type="button" class="btn-control btn-sm" data-action="park" data-dir="${esc(act.dir)}" title="停用并将插件目录移入离线备份库">停用入库</button>` : ''}
            ${slot.variants.length >= 2 || (act && slot.variants.length >= 1) ? `<button type="button" class="btn-ghost btn-sm" data-action="diff" data-slot="${esc(slot.slotKey)}">对比</button>` : ''}
            <button type="button" class="btn-ghost btn-sm" data-action="detail" data-slot="${esc(slot.slotKey)}">管理</button>
          </div>
        </article>
      `;
    })
    .join('');
}

function renderOtherTabs() {
  if (!appState) return;
  document.getElementById('tabCountSlots').textContent = String(appState.slots.length);
  document.getElementById('tabCountProfiles').textContent = String(appState.profiles.length);
  document.getElementById('tabCountConflicts').textContent = String(appState.conflicts.summary.total);

  const bannerEl = document.getElementById('vaultPathBanner');
  if (bannerEl) {
    bannerEl.textContent = `v${appState.version || '1.2.2'}`;
    bannerEl.title = `插件目录: ${appState.paths.pluginsDir}\n离线备份库: ${appState.paths.vaultDir}`;
  }
  const pathsSumEl = document.getElementById('settingsPathsSummary');
  if (pathsSumEl) {
    pathsSumEl.textContent = `插件目录: ${appState.paths.pluginsDir} | 备份库: ${appState.paths.vaultDir}`;
  }

  // AGY Market parked list
  const amEl = document.getElementById('agyMarketParkedList');
  const amItems = appState.agyMarketParked || [];
  amEl.innerHTML =
    amItems.length === 0
      ? '<div class="mini-item"><span>未发现 agy-market 停用库中的插件。</span></div>'
      : amItems
          .map(
            (p) => `<div class="mini-item">
              <div><strong>${esc(p.displayName)}</strong> (v${esc(p.version)})<div class="variant-sub">目录: ${esc(p.dir)}</div></div>
              <button type="button" class="btn-secondary btn-sm" data-action="import-agymarket" data-dir="${esc(p.dir)}">导入到 AGY Vault</button>
            </div>`,
          )
          .join('');

  // Profiles
  const profEl = document.getElementById('profilesList');
  profEl.innerHTML =
    appState.profiles.length === 0
      ? '<div class="profile-item"><span>暂无保存的场景预设。点击右上角可将当前已激活的插件组合保存为预设。</span></div>'
      : appState.profiles
          .map(
            (pr) => `<div class="profile-item">
              <div>
                <strong>${esc(pr.name)}</strong> <span class="badge">${(pr.entries || []).length} 个插件</span>
                <div class="variant-sub">${esc(pr.description || '无备注')} · 创建于 ${esc(new Date(pr.createdAt).toLocaleString())}</div>
              </div>
              <div class="input-row">
                <button type="button" class="btn-primary btn-sm" data-action="apply-profile" data-profile="${esc(pr.id)}">一键应用预设</button>
                <button type="button" class="btn-ghost btn-sm" data-action="delete-profile" data-profile="${esc(pr.id)}">删除</button>
              </div>
            </div>`,
          )
          .join('');

  // Conflicts & Journal
  const jAlert = document.getElementById('journalAlert');
  if (appState.pendingJournal) {
    jAlert.hidden = false;
    jAlert.innerHTML = `<span>检测到未完成的切换日志 (${esc(appState.pendingJournal.op || 'unknown')})</span><button type="button" class="btn-warn btn-sm" id="clearJournalBtn">清理恢复</button>`;
    document.getElementById('clearJournalBtn').addEventListener('click', async () => {
      const res = await apiFetch('/api/doctor/recover-journal', { method: 'POST', body: '{}' });
      appState = res.state;
      renderAll();
      showToast('已清理未完成事务日志');
    });
  } else {
    jAlert.hidden = true;
  }

  const confEl = document.getElementById('conflictsList');
  const items = appState.conflicts?.items || [];
  confEl.innerHTML =
    items.length === 0
      ? '<div class="conflict-item info"><span>🎉 未发现本地插件冲突或 Windows 符号链接隐患。</span></div>'
      : items
          .map(
            (c) => `<div class="conflict-item ${esc(c.severity)}">
              <div>
                <strong>${esc(c.titleZh)}</strong>
                <div class="variant-sub">${esc(c.summaryZh)}</div>
                <div class="variant-sub">${esc(c.detailZh)}</div>
              </div>
              <div class="input-row">
                ${(c.fixActions || [])
                  .map(
                    (fa) => `<button type="button" class="btn-secondary btn-sm" data-action="fix-conflict" data-type="${esc(fa.type)}" data-target="${esc(fa.targetDir)}" data-suggested="${esc(fa.suggestedDir || '')}">${esc(fa.labelZh)}</button>`,
                  )
                  .join('')}
              </div>
            </div>`,
          )
          .join('');

  // Settings
  document.getElementById('settingVaultDir').value = appState.settings.vaultDir || '';
  document.getElementById('settingExePath').value = appState.settings.antigravityExePath || '';
  document.getElementById('settingLaunchArgs').value = appState.settings.antigravityLaunchArgs ?? '';
  document.getElementById('settingKeepDirName').checked = Boolean(appState.settings.keepDirOnSameNameSwitch);
  document.getElementById('settingExcludeSelf').checked = Boolean(appState.settings.excludeSelfFromBatchBackup);
}

function renderAll() {
  renderHostStatus();
  renderSlots();
  renderOtherTabs();
  checkLastRestartToast(appState?.lastRestart);
}

async function refreshState() {
  try {
    appState = await apiFetch('/api/state');
    renderAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleSwitch(slotKey, variantId) {
  const slot = appState.slots.find((s) => s.slotKey === slotKey);
  const targetVar = slot?.variants.find((v) => v.variantId === variantId);
  if (!slot || !targetVar) return;

  const isRunning = Boolean(appState.hostStatus?.running);
  const choice = await askConfirm({
    title: `硬切换插件「${slot.displayName}」`,
    message: isRunning
      ? `目标变体：${targetVar.label} (v${targetVar.version})（原激活副本会自动备份至离线库）。\n\n⚠️ Antigravity 正在运行，需先关闭以释放文件锁（正在运行的 AI 任务会被中止）。`
      : `将把离线变体「${targetVar.label} (v${targetVar.version})」硬切换为激活状态，原激活副本自动移入离线库。`,
    okLabel: isRunning ? '切换并自动重启 (推荐)' : '立即硬切换',
    okClass: 'btn-primary',
    altLabel: isRunning ? '仅退出后切换' : '硬切换并启动 Antigravity',
    altClass: isRunning ? 'btn-warn' : 'btn-control',
  });
  if (choice === 'cancel') return;

  try {
    if (isRunning && choice === 'confirm') {
      const res = await apiFetch('/api/vault/switch-and-restart', {
        method: 'POST',
        body: JSON.stringify({
          slotKey,
          variantId,
          keepDirName: appState.settings.keepDirOnSameNameSwitch,
        }),
      });
      showToast(`已启动重启执行器：即将关闭 Antigravity、切换「${slot.displayName}」并自动重启...`, 'warn', 7000);
      pollRestartJobCompletion(res.jobId);
      return;
    }

    const res = await apiFetch('/api/vault/switch', {
      method: 'POST',
      body: JSON.stringify({
        slotKey,
        variantId,
        keepDirName: appState.settings.keepDirOnSameNameSwitch,
        exitAntigravityFirst: isRunning,
      }),
    });
    appState = res.state;
    renderAll();

    if (!isRunning && choice === 'alt') {
      const startRes = await apiFetch('/api/host/start', { method: 'POST', body: '{}' });
      appState.hostStatus = startRes.hostStatus;
      renderHostStatus();
      showToast(`硬切换完成并已启动 Antigravity！${res.activation?.badgeZh || ''}`, 'ok', 6500);
    } else {
      showToast(`切换成功！${res.activation?.badgeZh || ''}：${res.activation?.reasonZh || ''}`, 'ok', 6500);
    }
  } catch (err) {
    showToast(err.message, 'error', 7000);
  }
}

function openEditVariantModal(variant) {
  const dlg = document.getElementById('editVariantDialog');
  document.getElementById('editVariantLabel').value = variant?.label || '';
  document.getElementById('editVariantNote').value = variant?.note || '';
  document.getElementById('editVariantDir').value = variant?.originalDir || '';
  return new Promise((resolvePromise) => {
    const onClose = () => {
      const val = dlg.returnValue || 'cancel';
      dlg.returnValue = '';
      dlg.removeEventListener('close', onClose);
      if (val !== 'save') {
        resolvePromise(null);
        return;
      }
      resolvePromise({
        label: document.getElementById('editVariantLabel').value.trim(),
        note: document.getElementById('editVariantNote').value,
        originalDir: document.getElementById('editVariantDir').value.trim(),
      });
    };
    dlg.addEventListener('close', onClose);
    openModal(dlg);
  });
}

function renderSlotDetail(slotKey) {
  const slot = appState.slots.find((s) => s.slotKey === slotKey);
  if (!slot) return null;
  document.getElementById('detailTitle').textContent = `${slot.displayName} (${slot.slotKey})`;
  const body = document.getElementById('detailBody');

  const activeHtml = (slot.activeInstances || [])
    .map(
      (a) => `<div class="variant-row">
        <div class="variant-info">
          <div class="variant-label">当前激活目录: ${esc(a.dir)} (v${esc(a.version)})${a.hostEnabled === false ? ' <span class="badge warn">已禁用</span>' : ''}</div>
          <div class="variant-sub">路径: ${esc(a.path)} · ${a.stats.fileCount} 文件 (${fmtBytes(a.stats.totalBytes)})</div>
        </div>
        <div class="input-row">
          ${
            !slot.isSelf
              ? `<button type="button" class="${a.hostEnabled === false ? 'btn-primary' : 'btn-control'} btn-sm" data-action="native-toggle" data-dir="${esc(a.dir)}" data-enabled="${a.hostEnabled === false ? 'true' : 'false'}" data-slot-detail="${esc(slot.slotKey)}">${a.hostEnabled === false ? '原生启用' : '原生禁用'}</button>`
              : ''
          }
          <a class="btn-secondary btn-sm" href="/api/vault/export/variant?slotKey=${encodeURIComponent(slot.slotKey)}&activeDir=${encodeURIComponent(a.dir)}&token=${encodeURIComponent(TOKEN)}">导出 .tar.gz</a>
        </div>
      </div>`,
    )
    .join('');

  const variantsHtml = (slot.variants || [])
    .map((v) => {
      const stateBadge = v.isOrphanActive
        ? '<span class="badge warn">残留追踪(磁盘已无目录)</span>'
        : `<span class="badge">${esc(v.state)}</span>`;
      const canDelete = v.state !== 'active' || v.isOrphanActive;
      return `<div class="variant-row">
        <div class="variant-info">
          <div class="variant-label">${esc(v.label)} ${stateBadge}</div>
          <div class="variant-sub">v${esc(v.version)} · ID: ${esc(v.variantId)} · 原目录: ${esc(v.originalDir)} · ${esc(v.note || '无备注')}</div>
        </div>
        <div class="input-row">
          <button type="button" class="btn-ghost btn-sm" data-detail-rename="${esc(v.variantId)}">改标签/备注</button>
          ${v.hasPayload ? `<a class="btn-secondary btn-sm" href="/api/vault/export/variant?slotKey=${encodeURIComponent(slot.slotKey)}&variantId=${encodeURIComponent(v.variantId)}&token=${encodeURIComponent(TOKEN)}">导出</a>` : ''}
          ${canDelete ? `<button type="button" class="btn-danger btn-sm" data-detail-delete="${esc(v.variantId)}">删除</button>` : ''}
        </div>
      </div>`;
    })
    .join('');

  body.innerHTML = `
    <div>
      <strong>激活实例</strong>
      <div class="variants-strip" style="margin-top:6px">${activeHtml || '<span class="variant-sub">无当前激活实例</span>'}</div>
    </div>
    <div>
      <strong>离线库记录与变体</strong>
      <div class="variants-strip" style="margin-top:6px">${variantsHtml || '<span class="variant-sub">尚无离线备份变体，可点击「快照备份」或「停用」保存。</span>'}</div>
    </div>
    <div id="detailReadmeContainer"></div>
  `;

  // Load README
  const firstRef = slot.primaryActive
    ? `activeDir=${encodeURIComponent(slot.primaryActive.dir)}`
    : slot.variants[0]
      ? `variantId=${encodeURIComponent(slot.variants[0].variantId)}`
      : '';
  if (firstRef) {
    apiFetch(`/api/vault/readme?slotKey=${encodeURIComponent(slot.slotKey)}&${firstRef}`)
      .then((r) => {
        const container = document.getElementById('detailReadmeContainer');
        if (r.content && container) {
          container.innerHTML = `<strong>${esc(r.filename)}</strong><pre class="readme-box">${esc(r.content)}</pre>`;
        }
      })
      .catch(() => {});
  }

  return slot;
}

function openSlotDetail(slotKey) {
  const slot = renderSlotDetail(slotKey);
  if (!slot) return;
  const dlg = document.getElementById('detailDialog');
  const body = document.getElementById('detailBody');

  body.onclick = async (e) => {
    const curSlot = appState.slots.find((s) => s.slotKey === slotKey);
    if (!curSlot) return;

    const delBtn = e.target.closest('[data-detail-delete]');
    if (delBtn) {
      const vid = delBtn.dataset.detailDelete;
      dlg.close('');
      const ans = await askConfirm({
        title: '确认删除离线变体',
        message: `将永久删除离线变体 ${vid} 及其备份文件，此操作不可撤销。`,
        okLabel: '永久删除',
        okClass: 'btn-danger',
      });
      if (ans !== 'confirm') return;
      try {
        const res = await apiFetch('/api/vault/variant/delete', {
          method: 'POST',
          body: JSON.stringify({ slotKey: curSlot.slotKey, variantId: vid }),
        });
        appState = res.state;
        renderAll();
        showToast('已删除离线变体');
      } catch (err) {
        showToast(err.message, 'error', 7000);
      }
      return;
    }

    const renBtn = e.target.closest('[data-detail-rename]');
    if (renBtn) {
      const vid = renBtn.dataset.detailRename;
      const cur = curSlot.variants.find((x) => x.variantId === vid);
      const edited = await openEditVariantModal(cur);
      if (!edited) return;
      try {
        const res = await apiFetch('/api/vault/variant/update', {
          method: 'POST',
          body: JSON.stringify({
            slotKey: curSlot.slotKey,
            variantId: vid,
            label: edited.label,
            note: edited.note,
            originalDir: edited.originalDir,
          }),
        });
        appState = res.state;
        renderAll();
        renderSlotDetail(curSlot.slotKey);
        showToast('变体信息已更新');
      } catch (err) {
        showToast(err.message, 'error', 7000);
      }
    }
  };

  openModal(dlg);
}

function openDiffModal(slotKey) {
  const slot = appState.slots.find((s) => s.slotKey === slotKey);
  if (!slot) return;
  const refs = [];
  for (const a of slot.activeInstances || []) {
    refs.push({ ref: `active:${a.dir}`, label: `当前激活 (${a.dir} v${a.version})` });
  }
  for (const v of slot.variants || []) {
    if (v.hasPayload) refs.push({ ref: v.variantId, label: `${v.label} (${v.state} v${v.version})` });
  }
  if (refs.length < 2) {
    showToast('至少需要 2 个可用版本/变体才能对比差异', 'warn');
    return;
  }

  const dlg = document.getElementById('diffDialog');
  const ctrls = document.getElementById('diffControls');
  const optsHtml = refs.map((r) => `<option value="${esc(r.ref)}">${esc(r.label)}</option>`).join('');
  ctrls.innerHTML = `
    <select id="diffLeft">${optsHtml}</select>
    <span>对比</span>
    <select id="diffRight">${optsHtml}</select>
    <button id="runDiffBtn" type="button" class="btn-primary btn-sm">执行对比</button>
  `;
  document.getElementById('diffRight').selectedIndex = 1;

  const runDiff = async () => {
    const out = await apiFetch('/api/vault/diff', {
      method: 'POST',
      body: JSON.stringify({
        slotKey,
        leftRef: document.getElementById('diffLeft').value,
        rightRef: document.getElementById('diffRight').value,
      }),
    });
    const resEl = document.getElementById('diffResult');
    resEl.innerHTML = `
      <div class="diff-group">
        <strong>元数据对比：</strong>
        <div>左侧: ${esc(out.left.label)} (v${esc(out.left.version)}) | 右侧: ${esc(out.right.label)} (v${esc(out.right.version)})</div>
        <div>未变更文件数: ${out.files.unchangedCount} | 新增: ${out.files.added.length} | 删除: ${out.files.removed.length} | 修改: ${out.files.modified.length}</div>
      </div>
      ${out.files.modified.length ? `<div class="diff-group"><strong>修改的文件 (${out.files.modified.length})</strong><ul>${out.files.modified.map((f) => `<li><code>${esc(f.path)}</code> (${fmtBytes(f.leftSize)} → ${fmtBytes(f.rightSize)})</li>`).join('')}</ul></div>` : ''}
      ${out.files.added.length ? `<div class="diff-group"><strong>右侧新增 (${out.files.added.length})</strong><ul>${out.files.added.map((f) => `<li><code>${esc(f.path)}</code> (${fmtBytes(f.size)})</li>`).join('')}</ul></div>` : ''}
      ${out.files.removed.length ? `<div class="diff-group"><strong>右侧缺失 (${out.files.removed.length})</strong><ul>${out.files.removed.map((f) => `<li><code>${esc(f.path)}</code> (${fmtBytes(f.size)})</li>`).join('')}</ul></div>` : ''}
    `;
  };
  document.getElementById('runDiffBtn').addEventListener('click', runDiff);
  openModal(dlg);
  runDiff().catch((e) => showToast(e.message, 'error'));
}

document.getElementById('detailCloseBtn').addEventListener('click', () => document.getElementById('detailDialog').close(''));
document.getElementById('diffCloseBtn').addEventListener('click', () => document.getElementById('diffDialog').close(''));

// Event delegation for slots, profiles, conflicts, agy-market parked
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  try {
    if (action === 'switch') {
      await handleSwitch(btn.dataset.slot, btn.dataset.variant);
    } else if (action === 'native-toggle') {
      const dir = btn.dataset.dir || '';
      const enabled = btn.dataset.enabled === 'true';
      if (!dir) return;
      btn.disabled = true;
      try {
        const res = await apiFetch('/api/plugins/native-toggle', {
          method: 'POST',
          body: JSON.stringify({ dir, enabled }),
        });
        for (const slot of appState?.slots || []) {
          if (slot.primaryActive?.dir === dir) {
            slot.primaryActive.hostEnabled = enabled;
          }
          for (const inst of slot.activeInstances || []) {
            if (inst.dir === dir) inst.hostEnabled = enabled;
          }
        }
        if (appState?.hostStatus?.running) {
          nativeTogglePendingRestart = true;
          const banner = document.getElementById('slotsPendingRestartBanner');
          if (banner) banner.hidden = false;
        }
        renderSlots();
        const detailSlot = btn.dataset.slotDetail;
        if (detailSlot && document.getElementById('detailDialog')?.open) {
          renderSlotDetail(detailSlot);
        }
        if (res.manifestDisabledWarning) {
          showToast(`已调用 agy plugin enable ${dir}，但该插件 plugin.json 中仍声明 disabled: true`, 'warn', 6500);
        } else {
          const verb = enabled ? '已写入原生启用' : '已写入原生禁用';
          const hint = appState?.hostStatus?.running ? '，重启 Antigravity 后生效' : '';
          showToast(`${verb}「${dir}」${hint}`, 'ok', 3500);
        }
      } finally {
        btn.disabled = false;
      }
    } else if (action === 'snapshot') {
      const res = await apiFetch('/api/vault/snapshot', {
        method: 'POST',
        body: JSON.stringify({ dir: btn.dataset.dir }),
      });
      appState = res.state;
      renderAll();
      showToast(`已保存快照：${res.variant.label}`);
    } else if (action === 'park') {
      const isRunning = Boolean(appState.hostStatus?.running);
      const ans = await askConfirm({
        title: `停用插件「${btn.dataset.dir}」`,
        message: isRunning
          ? '将把该插件移入离线备份库（保留全部本地改动，随时可切回）。\n\n⚠️ Antigravity 正在运行，需先关闭以释放文件锁（正在运行的 AI 任务会被中止）。'
          : '将把该插件目录从 plugins/ 移入离线备份库（保留全部本地改动，随时可切回）。',
        okLabel: isRunning ? '停用并自动重启 (推荐)' : '立即停用入库',
        okClass: 'btn-primary',
        altLabel: isRunning ? '仅退出后停用' : '停用并启动 Antigravity',
        altClass: isRunning ? 'btn-warn' : 'btn-control',
      });
      if (ans === 'cancel') return;
      if (isRunning && ans === 'confirm') {
        const res = await apiFetch('/api/vault/park-and-restart', {
          method: 'POST',
          body: JSON.stringify({ dir: btn.dataset.dir }),
        });
        showToast(`已启动重启执行器：即将关闭 Antigravity、停用「${btn.dataset.dir}」并自动重启...`, 'warn', 7000);
        pollRestartJobCompletion(res.jobId);
        return;
      }
      const res = await apiFetch('/api/vault/park', {
        method: 'POST',
        body: JSON.stringify({ dir: btn.dataset.dir, exitAntigravityFirst: isRunning }),
      });
      appState = res.state;
      renderAll();
      if (!isRunning && ans === 'alt') {
        const startRes = await apiFetch('/api/host/start', { method: 'POST', body: '{}' });
        appState.hostStatus = startRes.hostStatus;
        renderHostStatus();
        showToast(`已停用 ${btn.dataset.dir} 并启动 Antigravity`, 'ok');
      } else {
        showToast(`已将 ${btn.dataset.dir} 移入离线备份库`);
      }
      if (memoryAnalysis) loadMemoryAnalysis({ silent: true });
    } else if (action === 'goto-slot') {
      currentFilter = 'all';
      for (const p of document.querySelectorAll('.filter-pill')) p.classList.toggle('active', p.dataset.filter === 'all');
      const searchEl = document.getElementById('slotSearch');
      searchEl.value = btn.dataset.slot || '';
      currentSearch = searchEl.value.trim().toLowerCase();
      renderSlots();
      activateTab('slots');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (action === 'kill-orphan-pid') {
      const pid = Number(btn.dataset.pid);
      if (!Number.isInteger(pid) || pid <= 0) return;
      const ans = await askConfirm({
        title: `结束僵尸进程 PID ${pid}？`,
        message: `归属：${btn.dataset.owner || '残留进程'}\n${btn.dataset.reason || '原父进程已退出'}\n\n仅终止此已确认孤立的僵尸进程，不会影响当前运行中的 Antigravity 主窗口。`,
        okLabel: '确认结束进程',
        okClass: 'btn-danger',
      });
      if (ans !== 'confirm') return;
      const res = await apiFetch('/api/memory/kill-orphans', {
        method: 'POST',
        body: JSON.stringify({ pids: [pid] }),
      });
      if (res.state) {
        appState = res.state;
        renderAll();
      }
      memoryAnalysis = res.analysis;
      renderMemoryTab();
      showToast(
        res.killedPids?.length
          ? `已结束 ${res.killedPids.length} 个僵尸进程，释放 ${((res.freedPrivateBytes || 0) / 1048576).toFixed(1)} MB 私有内存`
          : '进程已提前退出或未通过实时孤儿校验',
      );
    } else if (action === 'detail') {
      openSlotDetail(btn.dataset.slot);
    } else if (action === 'diff') {
      openDiffModal(btn.dataset.slot);
    } else if (action === 'import-agymarket') {
      const res = await apiFetch('/api/vault/import/agy-market-parked', {
        method: 'POST',
        body: JSON.stringify({ dir: btn.dataset.dir }),
      });
      appState = res.state;
      renderAll();
      showToast(`已从 agy-market 停用库导入 ${btn.dataset.dir}`);
    } else if (action === 'apply-profile') {
      const isRunning = Boolean(appState.hostStatus?.running);
      const ans = await askConfirm({
        title: '应用插件预设',
        message: isRunning
          ? '不在该预设中的已激活插件将被移入离线备份库，预设中的插件版本将被硬切换激活。\n\n⚠️ 检测到 Antigravity 正在运行：若选择「先退出 Antigravity 再应用」，运行中的 AI 模型任务将被强制中断。'
          : '不在该预设中的已激活插件将被移入离线备份库，预设中的插件版本将被硬切换激活。',
        okLabel: '直接应用',
        altLabel: isRunning ? '先退出 Antigravity 再应用' : '',
      });
      if (ans === 'cancel') return;
      const res = await apiFetch('/api/profiles/apply', {
        method: 'POST',
        body: JSON.stringify({ profileId: btn.dataset.profile, exitAntigravityFirst: ans === 'alt' }),
      });
      appState = res.state;
      renderAll();
      showToast(`已应用预设（激活 ${res.activated.length} 个，停泊 ${res.parked.length} 个）`);
    } else if (action === 'delete-profile') {
      const res = await apiFetch('/api/profiles/delete', {
        method: 'POST',
        body: JSON.stringify({ profileId: btn.dataset.profile }),
      });
      appState = res.state;
      renderAll();
      showToast('已删除预设');
    } else if (action === 'fix-conflict') {
      const isRunning = Boolean(appState.hostStatus?.running);
      let exitFirst = false;
      if (isRunning) {
        const ans = await askConfirm({
          title: '修复本地插件冲突',
          message:
            '该操作将对 plugins/ 目录中的插件执行重命名或移动。\n⚠️ 检测到 Antigravity 正在运行，可能存在文件占用锁；若选择「先退出 Antigravity 再修复」，运行中的 AI 模型任务将被中止。',
          okLabel: '直接修复',
          altLabel: '先退出 Antigravity 再修复 (推荐)',
        });
        if (ans === 'cancel') return;
        exitFirst = ans === 'alt';
      }
      const res = await apiFetch('/api/conflicts/fix', {
        method: 'POST',
        body: JSON.stringify({
          type: btn.dataset.type,
          targetDir: btn.dataset.target,
          suggestedDir: btn.dataset.suggested,
          exitAntigravityFirst: exitFirst,
        }),
      });
      appState = res.state;
      renderAll();
      showToast('冲突修复已完成');
    }
  } catch (err) {
    showToast(err.message, 'error', 7000);
  }
});

// Topbar Host Controls
document.getElementById('refreshAllBtn').addEventListener('click', () => {
  refreshState();
  if (activeTab === 'conversations') loadConversationsState({ notify: true });
  else if (activeTab === 'memory') loadMemoryAnalysis({ notify: true });
  else if (activeTab === 'byok') loadByokState({ forceFresh: true, notify: true });
});
document.getElementById('cancelExitBtn').addEventListener('click', async () => {
  await apiFetch('/api/host/cancel-exit', { method: 'POST', body: '{}' });
  showToast('已取消自动退出 Antigravity');
  refreshState();
});
document.getElementById('hostToggleBtn').addEventListener('click', async () => {
  try {
    if (appState?.hostStatus?.running) {
      const ans = await askConfirm({
        title: '确认退出 Antigravity 客户端？',
        message:
          '⚠️ 如果 Antigravity 中仍有 AI 模型正在执行任务、编辑代码或运行终端命令，立即退出会强制中断任务并可能导致未保存会话或中间修改受损。\n\n请确认所有进行中的任务已完成后再继续。',
        okLabel: '确认退出 Antigravity',
        okClass: 'btn-danger',
      });
      if (ans !== 'confirm') return;
      const res = await apiFetch('/api/host/exit', { method: 'POST', body: '{}' });
      appState = res.state;
      renderAll();
      showToast('Antigravity 已安全退出，文件锁已释放');
    } else {
      const res = await apiFetch('/api/host/start', { method: 'POST', body: '{}' });
      appState.hostStatus = res.hostStatus;
      renderHostStatus();
      const usedArgs = Array.isArray(res.args) && res.args.length ? `（参数: ${res.args.join(' ')}）` : '';
      showToast(`已启动 Antigravity 客户端${usedArgs}`);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('shutdownServerBtn').addEventListener('click', async () => {
  const ans = await askConfirm({
    title: '退出 AGY Vault 后台服务？',
    message: '关闭后本维护台页面将停止响应，释放本地监听端口与文件句柄。\n\n（说明：即使不手动点击此按钮，当所有维护台标签页关闭后约 45 秒，后台服务也会自动退出。）',
    okLabel: '立即退出后台服务',
    okClass: 'btn-warn',
  });
  if (ans !== 'confirm') return;
  try {
    serverStopped = true;
    if (statusPollTimer) {
      clearInterval(statusPollTimer);
      statusPollTimer = null;
    }
    if (sseSource) {
      sseSource.close();
      sseSource = null;
    }
    await apiFetch('/api/server/shutdown', { method: 'POST', body: '{}' });
    document.getElementById('shutdownNotice').hidden = false;
    document.getElementById('shutdownServerBtn').disabled = true;
    showToast('AGY Vault 后台服务已退出，您可以关闭此页面');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Archive upload & dropzone
async function confirmActivateIfRunning(activateNow, actionDesc) {
  if (!activateNow || !appState?.hostStatus?.running) {
    return { proceed: true, exitFirst: false };
  }
  const ans = await askConfirm({
    title: `${actionDesc}并立即硬切换激活`,
    message:
      '您勾选了“立即硬切换激活”，此操作会修改 plugins/ 中的活跃目录。\n⚠️ 检测到 Antigravity 正在运行：如果选择「先退出 Antigravity 再执行」，运行中的 AI 模型任务将被强制中止。',
    okLabel: '直接导入并尝试切换',
    altLabel: '先退出 Antigravity 再执行 (推荐)',
  });
  if (ans === 'cancel') return { proceed: false, exitFirst: false };
  return { proceed: true, exitFirst: ans === 'alt' };
}

async function uploadArchiveFile(file) {
  if (!file) return;
  try {
    const label = document.getElementById('importLabelInput').value.trim();
    const activateNow = document.getElementById('importActivateCheck').checked;
    const gate = await confirmActivateIfRunning(activateNow, '导入压缩包');
    if (!gate.proceed) return;

    const buf = await file.arrayBuffer();
    const res = await apiFetch('/api/vault/import/archive', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name),
        'X-Label': encodeURIComponent(label),
        'X-Activate-Now': String(activateNow),
        'X-Exit-Antigravity-First': String(gate.exitFirst),
      },
      body: buf,
    });
    appState = res.state;
    renderAll();
    showToast(`成功导入变体：${res.imported.label}`);
  } catch (err) {
    showToast(err.message, 'error', 7000);
  }
}

const dropzone = document.getElementById('archiveDropzone');
const archiveInput = document.getElementById('archiveFileInput');
document.getElementById('pickArchiveBtn').addEventListener('click', () => archiveInput.click());
archiveInput.addEventListener('change', async () => {
  const file = archiveInput.files[0];
  try {
    await uploadArchiveFile(file);
  } finally {
    archiveInput.value = '';
  }
});
dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  if (e.dataTransfer?.files?.[0]) uploadArchiveFile(e.dataTransfer.files[0]);
});

document.getElementById('browsePluginFolderBtn').addEventListener('click', async () => {
  try {
    const res = await apiFetch('/api/system/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ title: '选择包含 plugin.json 的插件文件夹' }),
    });
    if (!res.cancelled && res.path) document.getElementById('folderPathInput').value = res.path;
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('importFolderBtn').addEventListener('click', async () => {
  const sourcePath = document.getElementById('folderPathInput').value.trim();
  if (!sourcePath) return showToast('请先输入或浏览插件文件夹路径', 'warn');
  try {
    const activateNow = document.getElementById('importActivateCheck').checked;
    const gate = await confirmActivateIfRunning(activateNow, '导入文件夹');
    if (!gate.proceed) return;

    const res = await apiFetch('/api/vault/import/folder', {
      method: 'POST',
      body: JSON.stringify({
        sourcePath,
        label: document.getElementById('importLabelInput').value.trim(),
        activateNow,
        exitAntigravityFirst: gate.exitFirst,
      }),
    });
    appState = res.state;
    renderAll();
    showToast(`文件夹导入成功：${res.imported.label}`);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Batch backup & restore
async function runBatchBackup(mode) {
  try {
    const res = await apiFetch('/api/vault/backup/all', {
      method: 'POST',
      body: JSON.stringify({ mode, includeSelf: !appState?.settings?.excludeSelfFromBatchBackup }),
    });
    appState = res.state;
    renderAll();
    showToast(
      mode === 'archive'
        ? `已生成全量备份包：${res.filename} (${res.count} 个插件)`
        : `已完成 ${res.count} 个激活插件快照备份`,
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
}
document.getElementById('quickSnapshotAllBtn').addEventListener('click', () => runBatchBackup('snapshot'));
document.getElementById('batchSnapshotBtn').addEventListener('click', () => runBatchBackup('snapshot'));
document.getElementById('batchArchiveBtn').addEventListener('click', () => runBatchBackup('archive'));
document.getElementById('openArchivesDirBtn').addEventListener('click', () =>
  apiFetch('/api/system/open-folder', { method: 'POST', body: JSON.stringify({ target: 'archives' }) }).catch((e) => showToast(e.message, 'error')),
);

const restoreInput = document.getElementById('restoreBundleInput');
document.getElementById('pickRestoreBundleBtn').addEventListener('click', () => restoreInput.click());
restoreInput.addEventListener('change', async () => {
  const file = restoreInput.files[0];
  if (!file) return;
  try {
    const restoreActive = document.getElementById('restoreActivateCheck').checked;
    const gate = await confirmActivateIfRunning(restoreActive, '恢复全量备份包');
    if (!gate.proceed) return;

    const buf = await file.arrayBuffer();
    const res = await apiFetch('/api/vault/restore/bundle', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Restore-Active': String(restoreActive),
        'X-Exit-Antigravity-First': String(gate.exitFirst),
      },
      body: buf,
    });
    appState = res.state;
    renderAll();
    showToast(`全量备份恢复完成：共导入 ${res.importedCount} 个插件`);
  } catch (err) {
    showToast(err.message, 'error', 7000);
  } finally {
    restoreInput.value = '';
  }
});

// Profiles modal
document.getElementById('openSaveProfileBtn').addEventListener('click', () => {
  const dlg = document.getElementById('profileDialog');
  document.getElementById('profileNameInput').value = '';
  document.getElementById('profileDescInput').value = '';
  const onClose = async () => {
    const val = dlg.returnValue;
    dlg.returnValue = '';
    dlg.removeEventListener('close', onClose);
    if (val !== 'save') return;
    const name = document.getElementById('profileNameInput').value.trim();
    if (!name) return;
    try {
      const res = await apiFetch('/api/profiles/save', {
        method: 'POST',
        body: JSON.stringify({ name, description: document.getElementById('profileDescInput').value.trim() }),
      });
      appState = res.state;
      renderAll();
      showToast(`已保存预设「${name}」`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  };
  dlg.addEventListener('close', onClose);
  openModal(dlg);
});

// Doctor & Settings
document.getElementById('sweepRetiredBtn').addEventListener('click', async () => {
  const res = await apiFetch('/api/doctor/sweep', { method: 'POST', body: '{}' });
  appState = res.state;
  renderAll();
  showToast(`已清理 ${res.removed} 个退避文件，剩余 ${res.remaining} 个`);
});

document.getElementById('browseVaultDirBtn').addEventListener('click', async () => {
  try {
    const res = await apiFetch('/api/system/pick-folder', {
      method: 'POST',
      body: JSON.stringify({
        title: '选择离线备份库目录 (Vault)',
        initialDir: document.getElementById('settingVaultDir').value.trim(),
      }),
    });
    if (!res.cancelled && res.path) document.getElementById('settingVaultDir').value = res.path;
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('saveSettingsBtn').addEventListener('click', async () => {
  try {
    const nextVaultDir = document.getElementById('settingVaultDir').value.trim();
    const prevVaultDir = appState?.settings?.vaultDir || '';
    let migrateExisting = false;
    if (nextVaultDir && prevVaultDir && nextVaultDir.toLowerCase() !== prevVaultDir.toLowerCase()) {
      const ans = await askConfirm({
        title: '更改离线备份库目录',
        message: `您更改了离线备份库目录：\n旧目录: ${prevVaultDir}\n新目录: ${nextVaultDir}\n\n是否把旧目录中的已有离线变体、预设和压缩包迁移到新目录？`,
        okLabel: '迁移已有备份并保存',
        altLabel: '仅切换目录（不迁移旧数据）',
      });
      if (ans === 'cancel') return;
      migrateExisting = ans === 'confirm';
    }

    const res = await apiFetch('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        vaultDir: nextVaultDir,
        migrateExisting,
        antigravityExePath: document.getElementById('settingExePath').value.trim(),
        antigravityLaunchArgs: document.getElementById('settingLaunchArgs').value.trim(),
        keepDirOnSameNameSwitch: document.getElementById('settingKeepDirName').checked,
        excludeSelfFromBatchBackup: document.getElementById('settingExcludeSelf').checked,
      }),
    });
    appState = res.state;
    renderAll();
    showToast(res.migratedVault ? '设置已保存，旧备份已迁移至新目录' : '设置已保存');
  } catch (err) {
    showToast(err.message, 'error', 7000);
  }
});

document.getElementById('openPluginsDirBtn').addEventListener('click', () =>
  apiFetch('/api/system/open-folder', { method: 'POST', body: JSON.stringify({ target: 'plugins' }) }).catch((e) => showToast(e.message, 'error')),
);
document.getElementById('openVaultDirBtn').addEventListener('click', () =>
  apiFetch('/api/system/open-folder', { method: 'POST', body: JSON.stringify({ target: 'vault' }) }).catch((e) => showToast(e.message, 'error')),
);
document.getElementById('openSidecarDataSettingBtn')?.addEventListener('click', () =>
  apiFetch('/api/system/open-folder', { method: 'POST', body: JSON.stringify({ target: 'sidecar_data' }) }).catch((e) => showToast(e.message, 'error')),
);
document.getElementById('openControlDirBtn')?.addEventListener('click', () =>
  apiFetch('/api/system/open-folder', { method: 'POST', body: JSON.stringify({ target: 'control' }) }).catch((e) => showToast(e.message, 'error')),
);
document.getElementById('createShortcutBtn').addEventListener('click', async () => {
  try {
    const res = await apiFetch('/api/system/create-shortcut', { method: 'POST', body: '{}' });
    showToast(`已创建桌面快捷方式：${res.shortcutPath}`);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Connect SSE heartbeat so backend knows browser tabs are active & shuts down automatically when closed
function connectLifecycleSse() {
  if (!TOKEN || serverStopped || typeof EventSource === 'undefined') return;
  try {
    sseSource = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
  } catch (_) {}
}
window.addEventListener('pagehide', () => {
  if (sseSource) {
    try { sseSource.close(); } catch (_) {}
  }
  if (TOKEN && !serverStopped && navigator.sendBeacon) {
    try {
      navigator.sendBeacon(`/api/client/leaving?token=${encodeURIComponent(TOKEN)}`, '');
    } catch (_) {}
  }
});

// Poll Antigravity process status every 3s
let consecutivePollFailures = 0;
statusPollTimer = setInterval(async () => {
  if (!appState || serverStopped) return;
  try {
    const res = await apiFetch('/api/host/status');
    consecutivePollFailures = 0;
    document.getElementById('shutdownNotice').hidden = true;
    appState.hostStatus = res.hostStatus;
    appState.exitState = res.exitState;
    renderHostStatus();
  } catch (_) {
    consecutivePollFailures += 1;
    if (consecutivePollFailures >= 2) {
      document.getElementById('shutdownNotice').hidden = false;
    }
  }
}, 3000);

// Tab 5: Memory & Load Profiler (Dashboard Aesthetic)
const CAT_COLORS = {
  language_server_active: '#85a8ff',
  electron_gpu: '#a78bfa',
  electron_renderer: '#5aa6b5',
  plugin_sidecar_mcp_active: '#8bb19b',
  orphan_sidecar_mcp: '#e99b9b',
  orphan_ls_cli: '#d7b079',
  electron_main_and_util: '#777c84',
};

const RISK_BADGE_MAP = {
  'heavy-ram': { label: '高占用', cls: 'danger' },
  'orphan-leak': { label: '含僵尸进程', cls: 'danger' },
  'worker-burst': { label: '动态子进程池', cls: 'warn' },
  'cdp-amplifier': { label: 'CDP 放大风险', cls: 'warn' },
  'high-token': { label: '高 Token', cls: 'accent' },
};

const SIDECAR_STATUS_BADGES = {
  active: { label: '已启用插件', cls: 'ok' },
  disabled_installed: { label: '原生已禁用', cls: 'warn' },
  builtin: { label: '内置插件', cls: 'ok' },
  parked_in_vault: { label: 'Vault 已保护', cls: 'accent' },
  protected_market_disabled: { label: 'AGY Market 已保护', cls: 'accent' },
  orphaned_recent: { label: '60s 内写入', cls: 'warn' },
  orphaned_uninstalled: { label: '可清理残留', cls: 'danger' },
};

function fmtMb(bytes) {
  return `${(Number(bytes || 0) / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtMbOrGb(bytes) {
  const mb = Number(bytes || 0) / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB (${mb.toFixed(0)} MB)`;
  return `${mb.toFixed(1)} MB`;
}

function fmtDeltaHtml(deltaBytes) {
  const mb = Number(deltaBytes || 0) / (1024 * 1024);
  if (Math.abs(mb) < 0.1) return '<span class="mem-delta-flat">Δ 0.0 MB</span>';
  const sign = mb > 0 ? '+' : '';
  const cls = mb > 0 ? 'mem-delta-up' : 'mem-delta-down';
  return `<span class="${cls}">Δ ${sign}${mb.toFixed(1)} MB</span>`;
}

function computeClientSideDelta(curReport, baseReport) {
  if (!curReport || !baseReport) return null;
  const curMs = Date.parse(curReport.capturedAt || '');
  const baseMs = Date.parse(baseReport.capturedAt || '');
  const elapsedSec = Number.isFinite(curMs) && Number.isFinite(baseMs) ? Math.max(0, Math.round((curMs - baseMs) / 1000)) : 0;
  const basePluginMap = new Map((baseReport.plugins || []).map((p) => [p.pluginKey.toLowerCase(), p]));
  const pluginDeltas = {};
  for (const plg of curReport.plugins || []) {
    const prev = basePluginMap.get(plg.pluginKey.toLowerCase()) || { totalPrivateBytes: 0, totalWorkingSetBytes: 0 };
    pluginDeltas[plg.pluginKey] = {
      privateDeltaBytes: plg.totalPrivateBytes - prev.totalPrivateBytes,
      workingSetDeltaBytes: plg.totalWorkingSetBytes - prev.totalWorkingSetBytes,
    };
  }
  return {
    baselineCapturedAt: baseReport.capturedAt,
    elapsedSec,
    totalPrivateDeltaBytes:
      (curReport.summary?.totalPrivateBytes || 0) - (baseReport.summary?.totalPrivateBytes || 0),
    totalWorkingSetDeltaBytes:
      (curReport.summary?.totalWorkingSetBytes || 0) - (baseReport.summary?.totalWorkingSetBytes || 0),
    pluginDeltas,
  };
}

function renderMemoryTab() {
  const bannerEl = document.getElementById('memMetaBanner');
  const offlineBanner = document.getElementById('memOfflineBanner');
  const kpiGrid = document.getElementById('memKpiGrid');
  const advList = document.getElementById('memAdvisoryList');
  const orphanCard = document.getElementById('memOrphanCard');
  const orphanList = document.getElementById('memOrphansList');
  const orphanBadge = document.getElementById('tabCountOrphans');
  const barEl = document.getElementById('memBreakdownBar');
  const legendEl = document.getElementById('memBreakdownLegend');
  const catGrid = document.getElementById('memCategoryRows');
  const rawCountEl = document.getElementById('memRawProcCount');
  const rawTbody = document.getElementById('memRawProcTbody');
  const pluginTbody = document.getElementById('memPluginTbody');
  const sidecarCleanList = document.getElementById('memSidecarCleanableList');
  const sidecarProtDetails = document.getElementById('memSidecarProtectedDetails');
  const sidecarProtCount = document.getElementById('memSidecarProtectedCount');
  const sidecarProtList = document.getElementById('memSidecarProtectedList');
  const cleanBtn = document.getElementById('memCleanSidecarBtn');
  const clearBaseBtn = document.getElementById('memClearBaselineBtn');

  if (!memoryAnalysis || !memoryAnalysis.report) return;
  const isOfflinePlayback = memoryAnalysis.mode === 'offline' && memoryAnalysis.lastLiveSnapshot;
  const staticReport = memoryAnalysis.report;
  const displayReport = isOfflinePlayback ? memoryAnalysis.lastLiveSnapshot : staticReport;
  const s = displayReport.summary || {};
  const osMem = staticReport.osMemory || displayReport.osMemory || {};

  const activeBaseline = !isOfflinePlayback ? pinnedMemoryBaseline : null;
  const activeDelta = activeBaseline
    ? computeClientSideDelta(displayReport, activeBaseline)
    : !isOfflinePlayback
      ? memoryAnalysis.delta
      : null;
  clearBaseBtn.hidden = !pinnedMemoryBaseline;

  const selfInfo = staticReport.selfConsoleProcess
    ? ` · 已排除维护台自身 (${fmtMb(staticReport.selfConsoleProcess.privateBytes)})`
    : '';
  const deltaDesc = activeDelta
    ? ` · 对比${activeBaseline ? '已锁定基线' : '上次采样'} (${new Date(activeDelta.baselineCapturedAt).toLocaleTimeString()})`
    : '';
  bannerEl.textContent = `采样时间: ${new Date(staticReport.capturedAt).toLocaleString()} (耗时 ${staticReport.elapsedMs} ms)${selfInfo}${deltaDesc}`;

  if (memoryAnalysis.mode === 'offline') {
    offlineBanner.hidden = false;
    offlineBanner.innerHTML = isOfflinePlayback
      ? `<span>Antigravity 当前未运行：基于 <strong>${esc(new Date(displayReport.capturedAt).toLocaleString())}</strong> 的最后一次运行态快照回放，可在此直接停用内存大户后再启动客户端。</span>`
      : '<span>Antigravity 当前未运行且暂无历史快照：展示静态 Token 预算与 sidecar_data 磁盘残留。</span>';
  } else {
    offlineBanner.hidden = true;
  }

  const killableCount = isOfflinePlayback ? 0 : staticReport.summary?.killableOrphanCount || 0;
  orphanBadge.textContent = String(killableCount);
  orphanBadge.hidden = killableCount === 0;

  // 1. KPI Cards
  const osUsedPct =
    osMem.totalBytes > 0 ? `${((osMem.usedBytes / osMem.totalBytes) * 100).toFixed(1)}%` : '-';
  const activePluginNum =
    Number.isFinite(s.pluginActivePluginCount)
      ? s.pluginActivePluginCount
      : (displayReport.plugins || []).filter((p) => p.activeProcessCount > 0).length;
  const sidecarStaleSub =
    (staticReport.summary?.staleSidecarDataBytes || 0) > 0
      ? `可清 ${fmtBytes(staticReport.summary?.staleSidecarDataBytes)}`
      : (staticReport.summary?.staleSidecarDataCount || 0) > 0
        ? `空残留 ${staticReport.summary?.staleSidecarDataCount} 项`
        : '无残留';
  kpiGrid.innerHTML = `
    <article class="mem-kpi-card">
      <div class="mem-kpi-label">宿主进程树 (${s.processCount || 0})</div>
      <div class="mem-kpi-value">${fmtMbOrGb(s.totalPrivateBytes)}</div>
      <div class="mem-kpi-sub">WS ${fmtMbOrGb(s.totalWorkingSetBytes)}${activeDelta ? ` · ${fmtDeltaHtml(activeDelta.totalPrivateDeltaBytes)}` : ''}</div>
    </article>
    <article class="mem-kpi-card">
      <div class="mem-kpi-label">运行中插件 (${activePluginNum} · ${s.pluginActiveCount || 0} 进程)</div>
      <div class="mem-kpi-value">${fmtMbOrGb(s.pluginActivePrivateBytes)}</div>
      <div class="mem-kpi-sub">WS ${fmtMbOrGb(s.pluginActiveWorkingSetBytes)} · 含子进程池</div>
    </article>
    <article class="mem-kpi-card ${killableCount > 0 ? 'is-warn' : ''}">
      <div class="mem-kpi-label">孤儿 / 僵尸进程</div>
      <div class="mem-kpi-value">${isOfflinePlayback ? '已退出' : `${killableCount} 个`}</div>
      <div class="mem-kpi-sub">${isOfflinePlayback ? '回放模式下不查杀' : `可释 ${fmtMb(s.killablePrivateBytes)} Private`}</div>
    </article>
    <article class="mem-kpi-card">
      <div class="mem-kpi-label">已启用静态 Token · 缓存</div>
      <div class="mem-kpi-value">~${staticReport.summary?.totalStaticTokens || 0} tok</div>
      <div class="mem-kpi-sub">缓存 ${fmtBytes(staticReport.summary?.totalSidecarDataBytes)} · ${sidecarStaleSub} · RAM ${osUsedPct}</div>
    </article>
  `;

  // 2. Advisories
  const advisories = staticReport.advisories?.length ? staticReport.advisories : displayReport.advisories || [];
  advList.innerHTML = advisories
    .map(
      (a) => `<div class="conflict-item ${esc(a.severity)}">
        <div>
          <strong>${esc(a.title)}</strong>
          <div class="variant-sub">${esc(a.detail)}</div>
        </div>
      </div>`,
    )
    .join('');

  // 3. Orphan Processes Card
  const killableOrphans = isOfflinePlayback ? [] : staticReport.killableOrphans || [];
  if (killableOrphans.length > 0) {
    orphanCard.hidden = false;
    orphanList.innerHTML = killableOrphans
      .map(
        (o) => `<div class="conflict-item critical">
          <div>
            <strong>PID ${o.pid} · ${esc(o.name)}</strong> <span class="badge">${esc(o.ownerLabel)}</span>
            <div class="variant-sub">${esc(o.reason)} · Private ${fmtMb(o.privateBytes)} / WS ${fmtMb(o.workingSetBytes)}</div>
          </div>
          <button type="button" class="btn-danger btn-sm" data-action="kill-orphan-pid" data-pid="${o.pid}" data-owner="${esc(o.ownerLabel)}" data-reason="${esc(o.reason)}">结束此僵尸进程</button>
        </div>`,
      )
      .join('');
  } else {
    orphanCard.hidden = true;
    orphanList.innerHTML = '';
  }

  // 4. Stacked Breakdown Bar + Category Grid + Raw Processes
  const cats = displayReport.categories || [];
  const totalPriv = Math.max(1, displayReport.summary?.totalPrivateBytes || 0);
  barEl.innerHTML = cats
    .filter((c) => c.privateBytes > 0)
    .map((c) => {
      const pct = ((c.privateBytes / totalPriv) * 100).toFixed(2);
      return `<div class="mem-bar-seg" style="width:${pct}%;background:${CAT_COLORS[c.id] || '#64748b'}" title="${esc(c.label)}: ${fmtMb(c.privateBytes)} (${pct}%)"></div>`;
    })
    .join('');
  legendEl.innerHTML = cats
    .filter((c) => c.count > 0)
    .map(
      (c) => `<span class="mem-legend-item"><span class="mem-dot" style="background:${CAT_COLORS[c.id] || '#64748b'}"></span>${esc(c.label)} (${((c.privateBytes / totalPriv) * 100).toFixed(1)}%)</span>`,
    )
    .join('');
  catGrid.innerHTML = cats
    .map(
      (c) => `<div class="mem-cat-card ${c.isOrphan && c.count > 0 ? 'orphan' : ''}">
        <div class="mem-cat-title"><span>${esc(c.label)}</span><span>${c.count} 进程</span></div>
        <div class="mem-cat-nums">Private ${fmtMb(c.privateBytes)} · WS ${fmtMb(c.workingSetBytes)} · CPU ${c.cpuSec.toFixed(1)}s</div>
      </div>`,
    )
    .join('');

  const rawProcs = displayReport.processes || [];
  rawCountEl.textContent = String(rawProcs.length);
  rawTbody.innerHTML =
    rawProcs.length === 0
      ? '<tr><td colspan="7">当前暂无运行中的 Antigravity 进程。</td></tr>'
      : rawProcs
          .map(
            (p) => `<tr>
              <td class="mem-num">${p.pid}</td>
              <td><strong>${esc(p.name)}</strong><div class="variant-sub mem-cmd-cell" title="${esc(p.cmd)}">${esc(p.ownerLabel || p.pluginDir || '')} · ${esc(p.cmd || '<无命令行>')}</div></td>
              <td>${esc(p.category)}</td>
              <td class="mem-num">${fmtMb(p.privateBytes)}</td>
              <td class="mem-num">${fmtMb(p.workingSetBytes)}</td>
              <td class="mem-num">${Number(p.cpuSec || 0).toFixed(1)}s</td>
              <td class="mem-num">${p.ports?.length ? p.ports.join(', ') : '-'}</td>
            </tr>`,
          )
          .join('');

  // 5. Plugin Table (merge static disk/tokens from live scan with displayReport RAM if offline playback)
  const livePluginByKey = new Map((staticReport.plugins || []).map((p) => [p.pluginKey.toLowerCase(), p]));
  const combinedPlugins = isOfflinePlayback
    ? (displayReport.plugins || []).map((p) => {
        const curStatic = livePluginByKey.get(p.pluginKey.toLowerCase());
        return curStatic
          ? {
              ...p,
              isInstalled: curStatic.isInstalled,
              hostEnabled: curStatic.hostEnabled,
              canParkInVault: curStatic.canParkInVault,
              sidecarDataBytes: curStatic.sidecarDataBytes,
              sidecarDataFileCount: curStatic.sidecarDataFileCount,
              totalStaticTokens: curStatic.totalStaticTokens,
              riskFlags: p.riskFlags || curStatic.riskFlags || [],
            }
          : p;
      })
    : staticReport.plugins || [];

  const zeroLoadDisabledCount = combinedPlugins.filter(
    (p) => p.isInstalled && p.hostEnabled === false && (p.activeProcessCount || 0) + (p.orphanProcessCount || 0) === 0,
  ).length;
  const showDisabledWrap = document.getElementById('memShowDisabledWrap');
  const showDisabledChk = document.getElementById('memShowDisabledChk');
  const showDisabledLabel = document.getElementById('memShowDisabledLabel');
  if (showDisabledWrap) showDisabledWrap.hidden = zeroLoadDisabledCount === 0;
  if (showDisabledChk) showDisabledChk.checked = showDisabledInMemoryTable;
  if (showDisabledLabel) showDisabledLabel.textContent = `显示原生已禁用插件 (${zeroLoadDisabledCount})`;

  const visiblePlugins = combinedPlugins.filter((p) => {
    const procTotal = (p.activeProcessCount || 0) + (p.orphanProcessCount || 0);
    if (!showDisabledInMemoryTable && p.isInstalled && p.hostEnabled === false && procTotal === 0) return false;
    return true;
  });

  const pluginDeltas = activeDelta?.pluginDeltas || {};
  pluginTbody.innerHTML =
    visiblePlugins.length === 0
      ? '<tr><td colspan="8">未检测到已启用插件或活跃插件进程。</td></tr>'
      : visiblePlugins
          .map((p) => {
            const totalProcs = (p.activeProcessCount || 0) + (p.orphanProcessCount || 0);
            const totalCpu = (p.processes || []).reduce((acc, pr) => acc + Number(pr.cpuSec || 0), 0);
            const pDelta = pluginDeltas[p.pluginKey];
            const flagsHtml = (p.riskFlags || [])
              .map((f) => {
                const meta = RISK_BADGE_MAP[f];
                return meta ? `<span class="badge ${meta.cls}">${meta.label}</span>` : '';
              })
              .join('');
            const originTag = [
              p.origin === 'builtin-mcp' ? '<span class="badge">宿主内置 MCP</span>' : '',
              p.origin === 'user-mcp' ? '<span class="badge">用户全局 MCP</span>' : '',
              p.origin === 'unattributed' ? '<span class="badge warn">未归属进程</span>' : '',
              p.isBuiltin && p.origin !== 'builtin-mcp' ? '<span class="badge">内置插件</span>' : '',
              p.isSelf ? '<span class="badge">维护台自身</span>' : '',
              p.isInstalled && p.hostEnabled === false ? '<span class="badge warn">原生已禁用</span>' : '',
            ].join('');
            const procsDetail =
              p.processes && p.processes.length > 0
                ? `<details class="mem-proc-details">
                    <summary>进程明细 (${p.processes.length}) · 归属: ${esc((p.attributionMethods || []).join(', ') || '-')}</summary>
                    <ul class="mem-proc-sublist">
                      ${p.processes
                        .map(
                          (pr) => `<li>PID ${pr.pid} (${esc(pr.name)}${pr.isWorkerChild ? ' · 子进程' : ''}${pr.isActive ? '' : ' · 孤儿'}) · Priv ${fmtMb(pr.privateBytes)} / WS ${fmtMb(pr.workingSetBytes)} · CPU ${Number(pr.cpuSec || 0).toFixed(1)}s${pr.ports?.length ? ` · Port ${pr.ports.join(',')}` : ''}</li>`,
                        )
                        .join('')}
                    </ul>
                  </details>`
                : '';

            const actions = [];
            if (!p.isBuiltin && p.origin !== 'unattributed' && p.origin !== 'builtin-mcp' && p.origin !== 'user-mcp') {
              actions.push(`<button type="button" class="btn-ghost btn-sm" data-action="goto-slot" data-slot="${esc(p.slotKey)}">槽位</button>`);
            }
            if (p.canParkInVault) {
              actions.push(`<button type="button" class="btn-secondary btn-sm" data-action="park" data-dir="${esc(p.dir)}">停用入库</button>`);
            }

            return `<tr>
              <td data-label="插件名称" data-value="${esc(p.displayName)}">
                <strong>${esc(p.displayName)}</strong>
                <div class="variant-sub">${esc(p.subLabel || p.dir)}${p.version ? ` · v${esc(p.version)}` : ''}${p.listeningPorts?.length ? ` · 端口 ${p.listeningPorts.join(', ')}` : ''}</div>
                <div class="badge-row">${originTag}${flagsHtml}</div>
                ${procsDetail}
              </td>
              <td data-label="活跃进程" class="mem-num" data-value="${totalProcs}">${p.activeProcessCount}${p.orphanProcessCount ? ` (+${p.orphanProcessCount} 孤儿)` : ''}</td>
              <td data-label="Private 私有内存" class="mem-num" data-value="${p.totalPrivateBytes}">
                <div class="mem-cell-stack">
                  <strong>${fmtMb(p.totalPrivateBytes)}</strong>
                  ${pDelta ? `<div>${fmtDeltaHtml(pDelta.privateDeltaBytes)}</div>` : ''}
                </div>
              </td>
              <td data-label="Working Set" class="mem-num" data-value="${p.totalWorkingSetBytes}">${fmtMb(p.totalWorkingSetBytes)}</td>
              <td data-label="CPU 耗时" class="mem-num" data-value="${totalCpu.toFixed(1)}">${totalCpu.toFixed(1)}s</td>
              <td data-label="静态 Token 估算" class="mem-num" data-value="${p.totalStaticTokens}"><div class="mem-cell-stack"><span>~${p.totalStaticTokens} tok</span><span class="variant-sub">${p.skillCount} 技能</span></div></td>
              <td data-label="sidecar_data" class="mem-num" data-value="${p.sidecarDataBytes}"><div class="mem-cell-stack"><span>${fmtBytes(p.sidecarDataBytes)}</span><span class="variant-sub">${p.sidecarDataFileCount} 文件</span></div></td>
              <td data-label="操作"><div class="input-row">${actions.join('') || '<span class="variant-sub">-</span>'}</div></td>
            </tr>`;
          })
          .join('');

  // Re-apply active header sort if user previously chose a non-default sort column
  const sortedTh = document.querySelector('#memPluginTable thead th[aria-sort]');
  if (sortedTh) {
    const dir = sortedTh.getAttribute('aria-sort');
    const colBtn = sortedTh.querySelector('button');
    if (colBtn && (sortedTh.cellIndex !== 2 || dir !== 'descending')) {
      sortPluginTableByHeader(colBtn, dir);
    }
  }

  // 6. sidecar_data Inventory (surface cleanable items upfront, tuck protected folders into <details>)
  const scFolders = staticReport.sidecarDataFolders || [];
  const cleanableFolders = scFolders.filter((f) => f.cleanable);
  const protectedFolders = scFolders.filter((f) => !f.cleanable);

  sidecarCleanList.innerHTML =
    cleanableFolders.length === 0
      ? '<div class="mini-item"><span class="variant-sub">未发现已卸载插件的遗留缓存目录。</span></div>'
      : cleanableFolders
          .map((f) => {
            const st = SIDECAR_STATUS_BADGES[f.status] || { label: f.status, cls: '' };
            const emptyTag = f.totalBytes === 0 && f.fileCount === 0 ? '<span class="badge">空目录</span>' : '';
            return `<div class="conflict-item warning">
              <label class="checkbox-row" style="flex:1;min-width:220px;">
                <input type="checkbox" class="mem-sidecar-chk" value="${esc(f.folder)}" data-bytes="${f.totalBytes}">
                <span>
                  <strong>${esc(f.folder)}</strong>
                  <span class="badge ${st.cls}">${esc(st.label)}</span>
                  ${emptyTag}
                  <div class="variant-sub">${fmtBytes(f.totalBytes)} (${f.fileCount} 文件) · ${esc(f.reason)}</div>
                </span>
              </label>
            </div>`;
          })
          .join('');

  if (protectedFolders.length > 0) {
    sidecarProtDetails.hidden = false;
    sidecarProtCount.textContent = String(protectedFolders.length);
    sidecarProtList.innerHTML = protectedFolders
      .map((f) => {
        const st = SIDECAR_STATUS_BADGES[f.status] || { label: f.status, cls: '' };
        return `<div class="conflict-item info">
          <div>
            <strong>${esc(f.folder)}</strong>
            <span class="badge ${st.cls}">${esc(st.label)}</span>
            <div class="variant-sub">${fmtBytes(f.totalBytes)} (${f.fileCount} 文件) · ${esc(f.reason)}</div>
          </div>
        </div>`;
      })
      .join('');
  } else {
    sidecarProtDetails.hidden = true;
    sidecarProtList.innerHTML = '';
  }

  const updateCleanBtnState = () => {
    const checked = document.querySelectorAll('.mem-sidecar-chk:checked').length;
    cleanBtn.disabled = checked === 0;
    cleanBtn.textContent = checked > 0 ? `清理选中 (${checked})` : '清理选中';
  };
  for (const chk of document.querySelectorAll('.mem-sidecar-chk')) {
    chk.addEventListener('change', updateCleanBtnState);
  }
  updateCleanBtnState();
}

const memSortCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
function sortPluginTableByHeader(button, forcedDirection = '') {
  const table = document.getElementById('memPluginTable');
  const tbody = document.getElementById('memPluginTbody');
  const statusEl = document.getElementById('memSortStatus');
  const th = button.closest('th');
  if (!table || !tbody || !th) return;

  const direction = forcedDirection || (th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending');
  for (const header of table.tHead.rows[0].cells) header.removeAttribute('aria-sort');
  th.setAttribute('aria-sort', direction);

  const index = th.cellIndex;
  const type = th.dataset.type || 'text';
  const factor = direction === 'ascending' ? 1 : -1;
  const rows = [...tbody.rows];
  if (rows.length <= 1 && rows[0]?.cells.length === 1) return;

  const values = new Map(
    rows.map((row) => [row, row.cells[index]?.dataset.value ?? row.cells[index]?.textContent.trim() ?? '']),
  );
  rows.sort((a, b) => {
    const va = values.get(a);
    const vb = values.get(b);
    return factor * (type === 'number' ? Number(va) - Number(vb) : memSortCollator.compare(va, vb));
  });

  const reorder = () => {
    for (const row of rows) {
      if (typeof tbody.moveBefore === 'function') tbody.moveBefore(row, null);
      else tbody.appendChild(row);
    }
  };
  if (typeof table.startViewTransition === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    try {
      table.startViewTransition(reorder);
    } catch (_) {
      reorder();
    }
  } else {
    reorder();
  }
  if (statusEl) {
    statusEl.textContent = `已按 ${button.textContent.trim()} ${direction === 'ascending' ? '升序' : '降序'}排列，共 ${rows.length} 项`;
  }
}

const memPluginTableEl = document.getElementById('memPluginTable');
if (memPluginTableEl) {
  memPluginTableEl.addEventListener('command', (event) => {
    if (event.command === '--sort' && event.source) sortPluginTableByHeader(event.source);
  });
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    for (const btn of memPluginTableEl.tHead.querySelectorAll('button[command="--sort"]')) {
      btn.addEventListener('click', () => sortPluginTableByHeader(btn));
    }
  }
}

async function loadMemoryAnalysis({ silent = false, notify = false } = {}) {
  const btns = [...document.querySelectorAll('[data-mem-refresh]')];
  if (memoryLoading) return;
  memoryLoading = true;
  for (const btn of btns) btn.disabled = true;
  if (!silent && !memoryAnalysis) {
    document.getElementById('memMetaBanner').textContent = '正在执行本机进程树、监听端口与插件归属采样（约 1-2 秒）...';
  }
  try {
    memoryAnalysis = await apiFetch('/api/memory/analyze');
    renderMemoryTab();
    if (notify) {
      const s = memoryAnalysis?.report?.summary;
      showToast(
        s ? `已更新实时采样：${s.pluginActivePluginCount ?? 0} 个运行中插件 · 总计 ${fmtMb(s.totalPrivateBytes)}` : '已完成重新采样',
      );
    }
  } catch (err) {
    if (!silent) showToast(`内存分析失败：${err.message}`, 'error', 6000);
  } finally {
    memoryLoading = false;
    for (const btn of btns) btn.disabled = false;
  }
}

document.getElementById('memShowDisabledChk')?.addEventListener('change', (e) => {
  showDisabledInMemoryTable = Boolean(e.target.checked);
  renderMemoryTab();
});
for (const btn of document.querySelectorAll('[data-mem-refresh]')) {
  btn.addEventListener('click', () => loadMemoryAnalysis({ notify: true }));
}
document.getElementById('memPinBaselineBtn').addEventListener('click', () => {
  if (!memoryAnalysis?.report || memoryAnalysis.mode === 'offline') {
    showToast('当前未获取到运行态采样结果，无法设为对比基线', 'warn');
    return;
  }
  pinnedMemoryBaseline = memoryAnalysis.report;
  renderMemoryTab();
  showToast('已将当前采样锁定为对比基线，后续刷新将自动计算 ΔMB 增减量');
});
document.getElementById('memClearBaselineBtn').addEventListener('click', () => {
  pinnedMemoryBaseline = null;
  renderMemoryTab();
  showToast('已清除锁定基线，恢复与上一次实时采样的对比');
});
document.getElementById('memOpenSidecarDataBtn').addEventListener('click', () =>
  apiFetch('/api/system/open-folder', { method: 'POST', body: JSON.stringify({ target: 'sidecar_data' }) }).catch((e) => showToast(e.message, 'error')),
);

document.getElementById('memKillAllOrphansBtn').addEventListener('click', async () => {
  const list = memoryAnalysis?.report?.killableOrphans || [];
  if (list.length === 0) return;
  const totalPriv = list.reduce((s, o) => s + o.privateBytes, 0);
  const ans = await askConfirm({
    title: `一键结束全部 ${list.length} 个僵尸/孤儿进程？`,
    message: `PID 列表：${list.map((o) => `${o.pid}(${o.name})`).join('、')}\n预计释放私有内存：${fmtMb(totalPriv)}\n\n所有目标均已验证原父进程退出且不属于当前运行中的 Antigravity 主窗口。`,
    okLabel: '确认清理僵尸进程',
    okClass: 'btn-danger',
  });
  if (ans !== 'confirm') return;
  try {
    const res = await apiFetch('/api/memory/kill-orphans', {
      method: 'POST',
      body: JSON.stringify({ allKillable: true }),
    });
    if (res.state) {
      appState = res.state;
      renderAll();
    }
    memoryAnalysis = res.analysis;
    renderMemoryTab();
    showToast(`已清理 ${res.killedPids?.length || 0} 个僵尸进程，释放 ${fmtMb(res.freedPrivateBytes || 0)} 私有内存`);
  } catch (err) {
    showToast(err.message, 'error', 7000);
  }
});

document.getElementById('memCleanSidecarBtn').addEventListener('click', async () => {
  const chks = [...document.querySelectorAll('.mem-sidecar-chk:checked')];
  if (chks.length === 0) return;
  const folders = chks.map((c) => c.value);
  const totalBytes = chks.reduce((s, c) => s + Number(c.dataset.bytes || 0), 0);
  const ans = await askConfirm({
    title: `清理 ${folders.length} 个卸载残留缓存目录？`,
    message: `将永久删除 sidecar_data/ 下以下已卸载插件的遗留数据（预计释放 ${fmtBytes(totalBytes)}）：\n\n${folders.join('\n')}\n\n注：已停泊在 AGY Vault 离线库中的插件目录受保护，不会被包含在此操作中。`,
    okLabel: '确认删除残留缓存',
    okClass: 'btn-warn',
  });
  if (ans !== 'confirm') return;
  try {
    const res = await apiFetch('/api/memory/clean-sidecar-data', {
      method: 'POST',
      body: JSON.stringify({ folders }),
    });
    memoryAnalysis = res.analysis;
    renderMemoryTab();
    showToast(`已清理 ${res.removed?.length || 0} 个残留缓存目录，释放 ${fmtBytes(res.totalFreedBytes || 0)} 磁盘空间`);
  } catch (err) {
    showToast(err.message, 'error', 7000);
  }
});

// Tab 6: Offline Conversation-to-Project Migration
const CONV_STATUS_BADGES = {
  applied: { label: '已应用', cls: 'ok' },
  restored: { label: '已回滚', cls: 'accent' },
  rolled_back_on_error: { label: '异常已自动回滚', cls: 'warn' },
  rollback_failed: { label: '回滚异常', cls: 'danger' },
  in_progress: { label: '进行中', cls: 'warn' },
};

function fmtConvTime(isoStr) {
  if (!isoStr) return '-';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(0, 16).replace('T', ' ');
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderConvHostNotice() {
  const el = document.getElementById('convHostNotice');
  if (!el) return;
  const hs = appState?.hostStatus || convState?.hostStatus;
  if (!hs) {
    el.hidden = true;
    return;
  }
  const hasDesktop = Boolean(hs.running);
  const hasCli = Boolean(hs.cliRunning || (hs.agyCliPids && hs.agyCliPids.length > 0));
  if (!hasDesktop && !hasCli) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  if (hasDesktop && hasCli) {
    el.innerHTML =
      '<span>检测到 <strong>Antigravity 客户端</strong> 与 <strong>agy CLI</strong> 正在运行：当前可只读浏览、检视与 Dry-Run 预览；写入前需先退出客户端并关闭 CLI 终端。</span>';
  } else if (hasCli) {
    el.innerHTML =
      '<span>检测到 <strong>agy.exe CLI</strong> 正在运行：请先关闭 CLI 终端后再执行写入或回滚，以免并发读写 SQLite 数据库。</span>';
  } else {
    el.innerHTML =
      '<span>Antigravity 客户端运行中（当前可只读浏览、检视与 Dry-Run 预览）；执行迁移或回滚时会自动提示安全退出客户端。</span>';
  }
}

function getVisibleConversations() {
  const list = convState?.conversations || [];
  return list.filter((c) => {
    if (convScope === 'outside' && c.projectId !== 'outside-of-project') return false;
    if (convScope === 'sync' && !c.needsWorkspaceSync) return false;
    if (convProjectFilter && c.projectId !== convProjectFilter) return false;
    if (convSearch) {
      const hay = `${c.conversationId}\n${c.title}\n${c.projectId}\n${c.projectName}\n${(c.workspaceUris || []).join(' ')}`.toLowerCase();
      if (!hay.includes(convSearch)) return false;
    }
    return true;
  });
}

function updateConvSelectionUi() {
  const badge = document.getElementById('convSelectedBadge');
  if (badge) badge.textContent = `已选 ${convSelectedIds.size} 条`;

  const visible = getVisibleConversations();
  const master = document.getElementById('convSelectAllChk');
  if (master) {
    if (visible.length === 0) {
      master.checked = false;
      master.indeterminate = false;
    } else {
      const selectedVis = visible.filter((c) => convSelectedIds.has(c.conversationId)).length;
      master.checked = selectedVis === visible.length;
      master.indeterminate = selectedVis > 0 && selectedVis < visible.length;
    }
  }
}

function syncConvWorkspaceFromProject({ force = false } = {}) {
  const sel = document.getElementById('convTargetProjectSelect');
  const modeSel = document.getElementById('convWorkspaceModeSelect');
  const ta = document.getElementById('convWorkspaceUrisInput');
  if (!sel || !modeSel || !ta) return;

  const mode = modeSel.value;
  ta.classList.toggle('is-muted', mode === 'keep-existing');
  ta.placeholder =
    mode === 'keep-existing'
      ? '当前策略为“保留各对话原有工作区”，此栏内容不会覆盖原工作区'
      : '例如：C:\\Projects\\my-app 或 file:///C:/Projects/my-app';

  if (force || (!convWorkspaceDirty && (mode === 'project-default' || mode === 'merge-existing-first'))) {
    const proj = (convState?.projects || []).find((p) => p.id === sel.value);
    ta.value = (proj?.workspaceUris || []).join('\n');
    if (force) convWorkspaceDirty = false;
  }
}

function renderConvProjectSelectors() {
  const targetSel = document.getElementById('convTargetProjectSelect');
  const filterSel = document.getElementById('convProjectFilter');
  const projects = convState?.projects || [];

  if (targetSel) {
    const prevTarget = targetSel.value;
    const opts = [];
    for (const p of projects) {
      const tag = p.kind === 'user' ? '' : p.kind === 'cli-default' ? ' [CLI默认]' : ' [Sidecar]';
      opts.push(`<option value="${esc(p.id)}">${esc(p.name)}${esc(tag)} (${esc(p.id)})</option>`);
    }
    opts.push('<option value="outside-of-project">无项目 (outside-of-project)</option>');
    targetSel.innerHTML = opts.join('');
    if (prevTarget && [...targetSel.options].some((o) => o.value === prevTarget)) {
      targetSel.value = prevTarget;
    }
    syncConvWorkspaceFromProject({ force: !prevTarget });
  }

  if (filterSel) {
    const prevFilter = convProjectFilter;
    const opts = ['<option value="">全部项目</option>'];
    opts.push('<option value="outside-of-project">无项目 (outside-of-project)</option>');
    for (const p of projects) {
      const tag = p.kind === 'user' ? '' : p.kind === 'cli-default' ? ' [CLI]' : ' [Sidecar]';
      opts.push(`<option value="${esc(p.id)}">${esc(p.name)}${esc(tag)}</option>`);
    }
    filterSel.innerHTML = opts.join('');
    if (prevFilter && [...filterSel.options].some((o) => o.value === prevFilter)) {
      filterSel.value = prevFilter;
    } else {
      convProjectFilter = '';
      filterSel.value = '';
    }
  }
}

function renderConvTable() {
  const tbody = document.getElementById('convTableBody');
  const summaryEl = document.getElementById('convListSummary');
  if (!tbody) return;
  if (!convState) return;

  const all = convState.conversations || [];
  const visible = getVisibleConversations();
  if (summaryEl) {
    summaryEl.textContent = `当前显示 ${visible.length} / ${all.length} 条主对话（点击行可快速勾选，支持批量操作）。`;
  }

  if (visible.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="conv-empty-cell">当前筛选条件下没有匹配的对话记录。</td></tr>';
    updateConvSelectionUi();
    return;
  }

  tbody.innerHTML = visible
    .map((c) => {
      const checked = convSelectedIds.has(c.conversationId);
      const isOut = c.projectId === 'outside-of-project';
      const title = c.title || '(无标题对话)';
      const wsCount = (c.plainWorkspaceUris || c.workspaceUris || []).length;
      const childCount = (c.childIds || []).length;
      const projBadgeCls = isOut ? 'warn' : c.projectKind === 'user' ? 'ok' : '';
      const subBadges = [];
      if (childCount > 0) subBadges.push(`<span class="badge">+${childCount} 子对话</span>`);
      if (wsCount > 0) subBadges.push(`<span class="badge">${wsCount} 目录</span>`);
      if (c.needsWorkspaceSync) subBadges.push('<span class="badge warn">待同步目录</span>');
      if (!c.protoConsistent) subBadges.push('<span class="badge danger">Proto不一致</span>');

      return `<tr class="${checked ? 'is-selected' : ''}" data-conv-row="${esc(c.conversationId)}">
        <td class="col-check" data-label="选择"><input type="checkbox" class="conv-row-chk" data-id="${esc(c.conversationId)}" ${checked ? 'checked' : ''} aria-label="选择 ${esc(title)}"></td>
        <th scope="row" class="conv-title-cell">
          <div class="conv-title-main" title="${esc(title)}">${esc(title)}</div>
          <div class="conv-meta-sub">
            <span class="conv-mono" title="${esc(c.conversationId)}">${esc(c.conversationId)}</span>
            ${subBadges.join('')}
          </div>
        </th>
        <td data-label="当前项目"><span class="badge conv-proj-badge ${projBadgeCls}" title="${esc(c.projectName)} (${esc(c.projectId)})">${esc(c.projectName)}</span></td>
        <td data-label="步数" class="mem-num">${c.stepCount}</td>
        <td data-label="最后更新" class="mem-num">${esc(fmtConvTime(c.lastModifiedTime))}</td>
        <td data-label="操作" class="col-act"><button type="button" class="btn-ghost btn-sm" data-conv-inspect="${esc(c.conversationId)}">检视</button></td>
      </tr>`;
    })
    .join('');

  updateConvSelectionUi();
}

function renderConvBackups() {
  const container = document.getElementById('convBackupsContainer');
  const countBadge = document.getElementById('convBackupCountBadge');
  if (!container) return;

  const backups = convState?.backups || [];
  if (countBadge) countBadge.textContent = String(backups.length);

  if (backups.length === 0) {
    container.innerHTML =
      '<div class="mini-item"><span>暂无迁移快照。首次执行离线迁移时将自动生成 Gzip 压缩快照。</span></div>';
    return;
  }

  container.innerHTML = `
    <div tabindex="0" role="region" aria-label="对话迁移快照列表" class="table-wrapper" style="max-block-size:300px;">
      <table class="conv-backup-table">
        <thead>
          <tr>
            <th scope="col">快照 ID</th>
            <th scope="col">状态</th>
            <th scope="col">目标项目</th>
            <th scope="col">数量 / 体积</th>
            <th scope="col">创建时间</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          ${backups
            .map((b) => {
              const st = CONV_STATUS_BADGES[b.status] || { label: b.status || '未知', cls: '' };
              const sizeText = b.totalStoredBytes ? fmtBytes(b.totalStoredBytes) : '-';
              const gzTag = b.compressed ? ' <span class="badge">Gzip</span>' : '';
              return `<tr>
                <th scope="row"><code class="conv-mono">${esc(b.backupId)}</code></th>
                <td data-label="状态"><span class="badge ${st.cls}">${esc(st.label)}</span></td>
                <td data-label="目标项目">${esc(b.targetProject?.name || b.targetProject?.id || '-')}</td>
                <td data-label="数量 / 体积" class="mem-num">${(b.items || []).length} 条 · ${esc(sizeText)}${gzTag}</td>
                <td data-label="创建时间" class="mem-num">${esc(fmtConvTime(b.createdAt))}</td>
                <td data-label="操作">
                  <div class="input-row">
                    <button type="button" class="btn-control btn-sm" data-conv-rollback="${esc(b.backupId)}">回滚</button>
                    <button type="button" class="btn-ghost btn-sm" data-conv-delete-backup="${esc(b.backupId)}">删除</button>
                  </div>
                </td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderConversationsTab() {
  if (!convState) return;
  const unavailEl = document.getElementById('convUnavailableBanner');
  const metaEl = document.getElementById('convMetaBanner');
  const tabBadge = document.getElementById('tabCountConvOutside');
  const sum = convState.summary || {};

  if (tabBadge) {
    const outCnt = Number(sum.outsideCount || 0);
    tabBadge.hidden = outCnt <= 0;
    tabBadge.textContent = String(outCnt);
  }

  if (convState.available === false) {
    if (unavailEl) {
      unavailEl.hidden = false;
      unavailEl.innerHTML = `<span>${esc(convState.error || '当前运行环境不支持内置 node:sqlite。')}</span>`;
    }
  } else if (unavailEl) {
    unavailEl.hidden = true;
  }

  if (metaEl) {
    const syncPart = sum.needsSyncCount > 0 ? ` · ${sum.needsSyncCount} 条待同步目录` : '';
    metaEl.textContent = `共 ${sum.totalCount ?? 0} 条主对话 · ${sum.outsideCount ?? 0} 条无项目${syncPart} · 快照 ${sum.backupCount ?? 0} 份`;
  }

  // Prune any selected IDs that no longer exist
  const validSet = new Set((convState.conversations || []).map((c) => c.conversationId));
  for (const id of [...convSelectedIds]) {
    if (!validSet.has(id)) convSelectedIds.delete(id);
  }

  if (convState.hostStatus && appState) {
    appState.hostStatus = convState.hostStatus;
    renderHostStatus();
  } else {
    renderConvHostNotice();
  }

  renderConvProjectSelectors();
  renderConvTable();
  renderConvBackups();
}

async function loadConversationsState({ notify = false } = {}) {
  if (convLoading) return;
  convLoading = true;
  const btn = document.getElementById('convRefreshBtn');
  if (btn) btn.disabled = true;
  try {
    convState = await apiFetch('/api/conversations/state');
    renderConversationsTab();
    if (notify) {
      const s = convState.summary || {};
      showToast(`已刷新对话列表：共 ${s.totalCount ?? 0} 条（${s.outsideCount ?? 0} 条无项目）`);
    }
  } catch (err) {
    showToast(`加载对话列表失败：${err.message}`, 'error', 6000);
  } finally {
    convLoading = false;
    if (btn) btn.disabled = false;
  }
}

function collectConvMigrateParams() {
  const conversationIds = [...convSelectedIds];
  if (conversationIds.length === 0) {
    throw new Error('请先在左侧列表勾选至少一条对话');
  }
  const targetProjectId = document.getElementById('convTargetProjectSelect').value;
  if (!targetProjectId) {
    throw new Error('请先选择目标项目');
  }
  const workspaceMode = document.getElementById('convWorkspaceModeSelect').value;
  const rawWs = document.getElementById('convWorkspaceUrisInput').value;

  const payload = { conversationIds, targetProjectId, workspaceMode, includeChildren: true };
  if (workspaceMode === 'custom' || (workspaceMode !== 'keep-existing' && (convWorkspaceDirty || rawWs.trim() !== ''))) {
    payload.workspaceUris = rawWs;
  }
  return payload;
}

const convPlanDialog = document.getElementById('convPlanDialog');
document.getElementById('convPlanCloseBtn')?.addEventListener('click', () => convPlanDialog.close('cancel'));
convPlanDialog?.addEventListener('close', async () => {
  const val = convPlanDialog.returnValue;
  convPlanDialog.returnValue = '';
  if (val === 'confirm') {
    await executeConvMigration(false);
  }
});

const convInspectDialog = document.getElementById('convInspectDialog');
document.getElementById('convInspectCloseBtn')?.addEventListener('click', () => convInspectDialog.close('cancel'));
document.getElementById('convInspectCopyBtn')?.addEventListener('click', async () => {
  if (!convLastInspectJson) return;
  try {
    await navigator.clipboard.writeText(convLastInspectJson);
    showToast('已复制检视结果 JSON 到剪贴板');
  } catch {
    showToast('复制失败，请手动选中展开的 JSON 文本复制', 'warn');
  }
});

async function openConvPlanPreview() {
  try {
    const payload = collectConvMigrateParams();
    const plan = await apiFetch('/api/conversations/plan', { method: 'POST', body: JSON.stringify(payload) });
    const warnHtml = (plan.warnings || []).length
      ? `<div class="inline-alert" style="margin-bottom:4px;"><div>${plan.warnings.map((w) => `<div>${esc(w)}</div>`).join('')}</div></div>`
      : '';
    const projNameById = new Map((convState?.projects || []).map((p) => [p.id, p.name]));
    const fmtProjLabel = (pid) => {
      if (!pid) return '(空)';
      if (pid === 'outside-of-project') return '无项目';
      return projNameById.get(pid) || pid;
    };
    const rowsHtml = (plan.items || [])
      .map((item) => {
        const wsText = (item.after.workspaceUris || []).join(', ') || '(无工作区)';
        const dbTag = item.convDb.exists
          ? item.convDb.changedBlob
            ? '<span class="badge accent">更新 blob</span>'
            : '<span class="badge">无变化</span>'
          : '<span class="badge warn">无 .db</span>';
        const childTag = item.isChild ? ' <span class="badge">子对话</span>' : '';
        const noSumTag = item.hasSummaryRow ? '' : ' <span class="badge warn">仅子库 .db</span>';
        const beforeLabel = fmtProjLabel(item.before.projectId);
        const afterLabel = item.after.projectId === plan.targetProject.id ? plan.targetProject.name : fmtProjLabel(item.after.projectId);
        return `<tr>
          <th scope="row">
            <div class="conv-title-main">${esc(item.title || '(无标题)')}${childTag}${noSumTag}</div>
            <div class="conv-mono">${esc(item.conversationId)}</div>
          </th>
          <td data-label="原项目"><span class="badge" title="${esc(item.before.projectId || '')}">${esc(beforeLabel)}</span></td>
          <td data-label="新项目 / 工作区">
            <span class="badge ok" title="${esc(item.after.projectId)}">${esc(afterLabel)}</span>
            <div class="conv-mono" style="margin-top:2px;word-break:break-all;">${esc(wsText)}</div>
          </td>
          <td data-label="conversations/*.db">${dbTag}</td>
        </tr>`;
      })
      .join('');

    document.getElementById('convPlanBody').innerHTML = `
      ${warnHtml}
      <div class="conv-inspect-grid">
        <div class="conv-inspect-kv"><div class="k">目标项目</div><div class="v">${esc(plan.targetProject.name)} <span class="conv-mono">(${esc(plan.targetProject.id)})</span></div></div>
        <div class="conv-inspect-kv"><div class="k">工作区策略</div><div class="v">${esc(plan.workspaceMode)}</div></div>
        <div class="conv-inspect-kv"><div class="k">影响主 / 子对话总数</div><div class="v">${plan.totalCount} 条 · hub.pb 命中 ${plan.hubSummariesProto?.matchedIds?.length || 0} 条</div></div>
      </div>
      <div tabindex="0" role="region" aria-label="迁移差异明细" class="table-wrapper" style="max-block-size:44vh;">
        <table class="conv-backup-table">
          <thead>
            <tr>
              <th scope="col">对话</th>
              <th scope="col">原项目</th>
              <th scope="col">目标项目 / 工作区</th>
              <th scope="col">独立 .db</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
    openModal(convPlanDialog);
  } catch (err) {
    showToast(err.message, 'error', 6500);
  }
}

async function executeConvMigration(exitAntigravityFirst) {
  const execBtn = document.getElementById('convExecuteBtn');
  if (execBtn) execBtn.disabled = true;
  try {
    const payload = { ...collectConvMigrateParams(), exitAntigravityFirst };
    const res = await apiFetch('/api/conversations/execute', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (res.convState) {
      convState = res.convState;
      convSelectedIds.clear();
      renderConversationsTab();
    } else {
      convSelectedIds.clear();
      await loadConversationsState();
    }
    const pruneHint = res.prunedBackupIds?.length ? `，自动清理 ${res.prunedBackupIds.length} 份旧快照` : '';
    showToast(`迁移完成：已更新并校验 ${res.migratedCount} 条对话（快照 ${res.backupId}${pruneHint}）`, 'ok', 6000);
  } catch (err) {
    if (err.code === 'ERR_HOST_RUNNING' && !exitAntigravityFirst) {
      const hs = appState?.hostStatus || convState?.hostStatus || {};
      if (!hs.running && (hs.cliRunning || (hs.agyCliPids && hs.agyCliPids.length > 0))) {
        showToast('检测到 agy.exe CLI 仍在运行，请先关闭 CLI 终端后再重试迁移。', 'warn', 7000);
        return;
      }
      const ans = await askConfirm({
        title: '检测到 Antigravity 正在运行',
        message: `${err.message}\n\n是否立即退出 Antigravity 客户端并继续执行离线迁移？`,
        okLabel: '退出客户端并迁移',
        okClass: 'btn-danger',
      });
      if (ans === 'confirm') {
        await executeConvMigration(true);
      }
      return;
    }
    showToast(err.message, 'error', 7000);
  } finally {
    if (execBtn) execBtn.disabled = false;
  }
}

async function executeConvRollback(backupId, exitAntigravityFirst) {
  try {
    const res = await apiFetch('/api/conversations/rollback', {
      method: 'POST',
      body: JSON.stringify({ backupId, exitAntigravityFirst }),
    });
    if (res.convState) {
      convState = res.convState;
      renderConversationsTab();
    } else {
      await loadConversationsState();
    }
    showToast(`已回滚快照 ${backupId}（恢复 ${res.restoredFiles?.length || 0} 个文件）`, 'ok', 6000);
  } catch (err) {
    if (err.code === 'ERR_HOST_RUNNING' && !exitAntigravityFirst) {
      const hs = appState?.hostStatus || convState?.hostStatus || {};
      if (!hs.running && (hs.cliRunning || (hs.agyCliPids && hs.agyCliPids.length > 0))) {
        showToast('检测到 agy.exe CLI 仍在运行，请先关闭 CLI 终端后再执行回滚。', 'warn', 7000);
        return;
      }
      const ans = await askConfirm({
        title: '检测到 Antigravity 正在运行',
        message: `${err.message}\n\n是否立即退出 Antigravity 客户端并执行快照回滚？`,
        okLabel: '退出客户端并回滚',
        okClass: 'btn-danger',
      });
      if (ans === 'confirm') {
        await executeConvRollback(backupId, true);
      }
      return;
    }
    showToast(err.message, 'error', 7000);
  }
}

async function openConvInspectModal(cid) {
  const bodyEl = document.getElementById('convInspectBody');
  const titleEl = document.getElementById('convInspectTitle');
  if (!bodyEl || !convInspectDialog) return;
  if (titleEl) titleEl.textContent = `对话结构检视 · ${cid}`;
  bodyEl.innerHTML = '<div class="mini-item"><span>正在只读解析 SQLite 与 Protobuf 字段...</span></div>';
  convLastInspectJson = '';
  openModal(convInspectDialog);
  try {
    const data = await apiFetch(`/api/conversations/inspect?id=${encodeURIComponent(cid)}`);
    convLastInspectJson = JSON.stringify(data, null, 2);
    const sumProject = data.summaryDb?.projectId || '(无摘要行)';
    const rawProject = data.summaryDb?.rawSummary?.metadata?.projectId || '-';
    const convProject = data.conversationDb?.metadataBlob?.projectId || '-';
    const hubProject = data.hubSummariesEntry?.found
      ? data.hubSummariesEntry.info?.metadata?.projectId || '(已命中)'
      : '未命中';
    const wsList = data.summaryDb?.workspaceUris || data.conversationDb?.metadataBlob?.field7WorkspaceUris || [];

    bodyEl.innerHTML = `
      <div class="conv-inspect-grid">
        <div class="conv-inspect-kv"><div class="k">summaryDb.project_id</div><div class="v">${esc(sumProject)}</div></div>
        <div class="conv-inspect-kv"><div class="k">raw_summary (field17.18)</div><div class="v">${esc(rawProject)}</div></div>
        <div class="conv-inspect-kv"><div class="k">conversations/*.db (field18)</div><div class="v">${esc(convProject)}</div></div>
        <div class="conv-inspect-kv"><div class="k">agyhub_summaries_proto.pb</div><div class="v">${esc(hubProject)}</div></div>
        <div class="conv-inspect-kv"><div class="k">FTS 索引行 / 子代理数</div><div class="v">${data.ftsRowsCount ?? 0} 行 · ${(data.childrenIds || []).length} 子对话</div></div>
        <div class="conv-inspect-kv"><div class="k">独立 .db 体积</div><div class="v">${data.conversationDb?.exists ? fmtBytes(data.conversationDb.sizeBytes) : '缺失'}</div></div>
      </div>
      <div class="diff-group">
        <strong>工作区 URI (${wsList.length})</strong>
        <div class="conv-mono" style="margin-top:4px;word-break:break-all;">${wsList.length ? wsList.map((u) => esc(u)).join('<br>') : '(空)'}</div>
      </div>
      <details class="mem-details-box" open>
        <summary>原始结构明细 JSON</summary>
        <div class="mem-details-body">
          <pre class="readme-box" style="max-height:38vh;">${esc(convLastInspectJson)}</pre>
        </div>
      </details>
    `;
  } catch (err) {
    bodyEl.innerHTML = `<div class="inline-alert"><span>解析失败：${esc(err.message)}</span></div>`;
  }
}

// Conversations tab event bindings
for (const pill of document.querySelectorAll('#tab-conversations [data-conv-scope]')) {
  pill.addEventListener('click', () => {
    convScope = pill.dataset.convScope;
    for (const p of document.querySelectorAll('#tab-conversations [data-conv-scope]')) {
      p.classList.toggle('active', p === pill);
    }
    if (convScope === 'outside') {
      convProjectFilter = '';
      const filterSel = document.getElementById('convProjectFilter');
      if (filterSel) filterSel.value = '';
    }
    renderConvTable();
  });
}

document.getElementById('convSearchInput')?.addEventListener('input', (e) => {
  convSearch = e.target.value.trim().toLowerCase();
  renderConvTable();
});
document.getElementById('convProjectFilter')?.addEventListener('change', (e) => {
  convProjectFilter = e.target.value;
  if (convProjectFilter && convScope === 'outside' && convProjectFilter !== 'outside-of-project') {
    convScope = 'all';
    for (const p of document.querySelectorAll('#tab-conversations [data-conv-scope]')) {
      p.classList.toggle('active', p.dataset.convScope === 'all');
    }
  }
  renderConvTable();
});
document.getElementById('convSelectAllChk')?.addEventListener('change', (e) => {
  const visible = getVisibleConversations();
  if (e.target.checked) {
    for (const c of visible) convSelectedIds.add(c.conversationId);
  } else {
    for (const c of visible) convSelectedIds.delete(c.conversationId);
  }
  renderConvTable();
});
document.getElementById('convSelectVisibleBtn')?.addEventListener('click', () => {
  for (const c of getVisibleConversations()) convSelectedIds.add(c.conversationId);
  renderConvTable();
});
document.getElementById('convClearSelBtn')?.addEventListener('click', () => {
  convSelectedIds.clear();
  renderConvTable();
});
document.getElementById('convTableBody')?.addEventListener('change', (e) => {
  const chk = e.target.closest('.conv-row-chk');
  if (!chk) return;
  const id = chk.dataset.id;
  if (chk.checked) convSelectedIds.add(id);
  else convSelectedIds.delete(id);
  chk.closest('tr')?.classList.toggle('is-selected', chk.checked);
  updateConvSelectionUi();
});
document.getElementById('convTableBody')?.addEventListener('click', (e) => {
  const inspectBtn = e.target.closest('[data-conv-inspect]');
  if (inspectBtn) {
    openConvInspectModal(inspectBtn.dataset.convInspect);
    return;
  }
  if (e.target.closest('input, button, a')) return;
  const row = e.target.closest('tr[data-conv-row]');
  if (!row) return;
  const id = row.dataset.convRow;
  const chk = row.querySelector('.conv-row-chk');
  if (!chk) return;
  chk.checked = !chk.checked;
  if (chk.checked) convSelectedIds.add(id);
  else convSelectedIds.delete(id);
  row.classList.toggle('is-selected', chk.checked);
  updateConvSelectionUi();
});
document.getElementById('convTargetProjectSelect')?.addEventListener('change', () => {
  convWorkspaceDirty = false;
  syncConvWorkspaceFromProject({ force: true });
});
document.getElementById('convWorkspaceModeSelect')?.addEventListener('change', () => {
  syncConvWorkspaceFromProject({ force: false });
});
document.getElementById('convWorkspaceUrisInput')?.addEventListener('input', () => {
  convWorkspaceDirty = true;
});
document.getElementById('convResetWsBtn')?.addEventListener('click', () => {
  convWorkspaceDirty = false;
  syncConvWorkspaceFromProject({ force: true });
});
document.getElementById('convPickFolderBtn')?.addEventListener('click', async () => {
  try {
    const out = await apiFetch('/api/system/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ title: '选择要绑定的工作区文件夹' }),
    });
    if (!out.cancelled && out.path) {
      const ta = document.getElementById('convWorkspaceUrisInput');
      const existing = ta.value.trim();
      ta.value = existing ? `${existing}\n${out.path}` : out.path;
      convWorkspaceDirty = true;
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
});
document.getElementById('convDryRunBtn')?.addEventListener('click', openConvPlanPreview);
document.getElementById('convExecuteBtn')?.addEventListener('click', () => executeConvMigration(false));
document.getElementById('convRefreshBtn')?.addEventListener('click', () => loadConversationsState({ notify: true }));
for (const btnId of ['convOpenBackupsBtn', 'convOpenBackupsCardBtn']) {
  document.getElementById(btnId)?.addEventListener('click', () =>
    apiFetch('/api/system/open-folder', { method: 'POST', body: JSON.stringify({ target: 'conv_backups' }) }).catch((e) =>
      showToast(e.message, 'error'),
    ),
  );
}
document.getElementById('convBackupsContainer')?.addEventListener('click', async (e) => {
  const rbBtn = e.target.closest('[data-conv-rollback]');
  if (rbBtn) {
    const bid = rbBtn.dataset.convRollback;
    const ans = await askConfirm({
      title: '确认回滚迁移快照？',
      message: `将从快照 ${bid} 校验 SHA-256 并覆盖恢复原始 SQLite 与 Protobuf 文件。\n请确认当前 Antigravity 已退出（如运行中将提示先退出）。`,
      okLabel: '确认覆盖并回滚',
      okClass: 'btn-danger',
    });
    if (ans === 'confirm') await executeConvRollback(bid, false);
    return;
  }
  const delBtn = e.target.closest('[data-conv-delete-backup]');
  if (delBtn) {
    const bid = delBtn.dataset.convDeleteBackup;
    const ans = await askConfirm({
      title: '删除此迁移快照？',
      message: `将永久删除快照 ${bid}（不影响当前已生效的对话数据库，但删除后无法回滚到该节点）。`,
      okLabel: '确认删除快照',
      okClass: 'btn-warn',
    });
    if (ans !== 'confirm') return;
    try {
      const res = await apiFetch('/api/conversations/backups/delete', {
        method: 'POST',
        body: JSON.stringify({ backupId: bid }),
      });
      if (res.convState) {
        convState = res.convState;
        renderConversationsTab();
      } else {
        await loadConversationsState();
      }
      showToast(`已删除快照 ${bid}`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
});

// ================= Tab 6: BYOK Gemini API Key & Account Quota Switcher =================
function fmtRestartSummary(lr) {
  if (!lr || !lr.jobId) return '暂无记录';
  const time = lr.completedAt ? fmtConvTime(lr.completedAt) : lr.startedAt ? fmtConvTime(lr.startedAt) : '';
  const statusLabel = lr.phase === 'done' ? (lr.ok ? '成功' : `失败 (${lr.error || '未知错误'})`) : `进行中 (${lr.phase || 'running'})`;
  if (lr.kind === 'plugin_switch') {
    const p = lr.switchedPluginName || lr.slotKey || '插件';
    const v = lr.switchedVariantLabel || lr.variantId || '';
    return `[插件切换] ${p} → ${v} · ${statusLabel}${time ? ` · ${time}` : ''}`;
  }
  if (lr.kind === 'plugin_park') {
    const p = lr.switchedPluginName || lr.dir || '插件';
    return `[停用插件] ${p} → 离线库 · ${statusLabel}${time ? ` · ${time}` : ''}`;
  }
  if (lr.mode === 'account') {
    return `[BYOK] 切回账户额度 · ${statusLabel}${time ? ` · ${time}` : ''}`;
  }
  if (lr.mode === 'api_key') {
    const target = lr.switchedLabel ? `${lr.switchedLabel} (${lr.switchedMasked || '•••'})` : lr.slotId || 'API Key';
    return `[BYOK] 启用 ${target} · ${statusLabel}${time ? ` · ${time}` : ''}`;
  }
  return `[客户端重启] ${statusLabel}${time ? ` · ${time}` : ''}`;
}

function checkLastRestartToast(lastRestart) {
  if (!lastRestart || !lastRestart.jobId || lastRestart.jobId === lastRestartToastJobId) return;
  if (lastRestart.phase !== 'done' || !lastRestart.completedAt) return;
  const ageMs = Date.now() - Date.parse(lastRestart.completedAt);
  if (!Number.isFinite(ageMs) || ageMs > 10 * 60 * 1000) return;

  lastRestartToastJobId = lastRestart.jobId;
  if (lastRestart.ok) {
    nativeTogglePendingRestart = false;
    const slotsPendingEl = document.getElementById('slotsPendingRestartBanner');
    if (slotsPendingEl) slotsPendingEl.hidden = true;
    if (lastRestart.kind === 'plugin_switch') {
      const pName = lastRestart.switchedPluginName || lastRestart.slotKey || '插件';
      const vLbl = lastRestart.switchedVariantLabel || lastRestart.variantId || '';
      showToast(`重启完成：已切换「${pName}」→ ${vLbl}`, 'ok', 6500);
    } else if (lastRestart.kind === 'plugin_park') {
      const pName = lastRestart.switchedPluginName || lastRestart.dir || '插件';
      showToast(`重启完成：已停用「${pName}」并移入离线库`, 'ok', 6500);
    } else if (lastRestart.mode === 'account') {
      showToast('无头重启完成：已切回「账户额度（Google 订阅）」模式', 'ok', 6500);
    } else if (lastRestart.mode === 'api_key') {
      const target = lastRestart.switchedLabel
        ? `${lastRestart.switchedLabel} (${lastRestart.switchedMasked || '•••'})`
        : '指定 API Key';
      showToast(`无头重启完成：已启用「${target}」`, 'ok', 6500);
    } else {
      showToast('Antigravity 重启完成', 'ok', 5000);
    }
  } else {
    showToast(`上次无头重启失败：${lastRestart.error || '未知错误'}`, 'error', 7500);
  }
}

function pollRestartJobCompletion(jobId) {
  if (!jobId) return;
  let attempts = 0;
  const maxAttempts = 20;
  const tick = async () => {
    if (serverStopped || attempts >= maxAttempts) return;
    attempts += 1;
    try {
      const st = await apiFetch('/api/state');
      appState = st;
      renderAll();
      const lr = st?.lastRestart;
      if (lr && lr.jobId === jobId && lr.phase === 'done') {
        if (activeTab === 'byok' || byokData) {
          loadByokState({ forceFresh: true });
        }
        return;
      }
    } catch {
      /* ignore transient poll error */
    }
    setTimeout(tick, 1200);
  };
  setTimeout(tick, 1500);
}

function setByokControlsDisabled(disabled) {
  for (const id of [
    'byokAddSlotBtn',
    'byokRefreshBtn',
    'byokRestartNowBtn',
    'byokCaptureActiveBtn',
    'byokSwitchAccountRestartBtn',
    'byokSwitchAccountOnlyBtn',
  ]) {
    const el = document.getElementById(id);
    if (el) el.disabled = disabled;
  }
  const list = document.getElementById('byokSlotsList');
  if (list) {
    for (const btn of list.querySelectorAll('button')) btn.disabled = disabled;
  }
}

function openByokRestartDialog({ mode, slotId = '', title, desc, allowCredOnly = true }) {
  byokPendingSwitchIntent = { mode, slotId };
  document.getElementById('byokRestartTitle').textContent = title;
  document.getElementById('byokRestartDesc').textContent = desc;
  document.getElementById('byokRestartCredOnlyBtn').hidden = !allowCredOnly;
  const dlg = document.getElementById('byokRestartDialog');
  dlg.returnValue = '';
  openModal(dlg);
}

function renderByokTab() {
  if (!byokData) return;
  const state = byokData.state;
  if (!state) return;

  const metaBanner = document.getElementById('byokMetaBanner');
  const unavailBanner = document.getElementById('byokUnavailableBanner');
  const pendBanner = document.getElementById('byokPendingBanner');
  const unmBanner = document.getElementById('byokUnmanagedBanner');
  const unmText = document.getElementById('byokUnmanagedText');
  const tabBadge = document.getElementById('tabBadgeByok');
  const effBadge = document.getElementById('byokEffectiveBadge');
  const accRow = document.getElementById('byokAccountRow');
  const accDot = document.getElementById('byokAccountDot');
  const accActiveBadge = document.getElementById('byokAccountActiveBadge');
  const accActions = document.getElementById('byokAccountActions');
  const countBadge = document.getElementById('byokSlotCountBadge');
  const listEl = document.getElementById('byokSlotsList');
  const metaPathEl = document.getElementById('byokMetaPathText');
  const lastRestartEl = document.getElementById('byokLastRestartText');

  if (metaPathEl) metaPathEl.textContent = state.metaPath || '-';
  if (lastRestartEl) lastRestartEl.textContent = fmtRestartSummary(byokData.lastRestart || appState?.lastRestart);

  if (!state.supported) {
    if (tabBadge) tabBadge.hidden = true;
    if (unavailBanner) {
      unavailBanner.hidden = false;
      unavailBanner.innerHTML = `<span>${esc(state.error || '当前平台暂不支持 Windows 凭据管理器。')}</span>`;
    }
    if (pendBanner) pendBanner.hidden = true;
    if (unmBanner) unmBanner.hidden = true;
    if (effBadge) {
      effBadge.textContent = '不可用';
      effBadge.className = 'badge warn';
    }
    if (listEl) listEl.innerHTML = `<div class="mini-item"><span>${esc(state.error || '暂不支持')}</span></div>`;
    return;
  }

  if (unavailBanner) unavailBanner.hidden = true;
  const isAccount = state.activeMode === 'account';
  const activeSlot = (state.slots || []).find((s) => s.slotId === state.activeSlotId) || null;

  if (metaBanner) {
    const curLabel = isAccount
      ? '账户额度'
      : activeSlot
        ? activeSlot.label
        : `未归档 Key (${state.activeCredential?.masked || '•••'})`;
    metaBanner.textContent = `当前：${curLabel} · 已存 ${state.slotCount || 0} 个 Key`;
  }

  if (state.pendingRestart) {
    effBadge.textContent = '待重启生效';
    effBadge.className = 'badge warn';
    if (pendBanner) pendBanner.hidden = false;
    if (tabBadge) tabBadge.hidden = false;
  } else {
    effBadge.textContent = '已生效';
    effBadge.className = 'badge ok';
    if (pendBanner) pendBanner.hidden = true;
    if (tabBadge) tabBadge.hidden = true;
  }

  if (state.isUnmanagedActive) {
    const mask = state.activeCredential?.masked || '•••';
    if (unmText) unmText.textContent = `当前激活 Key (${mask}) 尚未归档为命名槽位。`;
    if (unmBanner) unmBanner.hidden = false;
  } else if (unmBanner) {
    unmBanner.hidden = true;
  }

  accRow.classList.toggle('is-active', isAccount);
  accDot.className = isAccount ? 'byok-dot' : 'byok-dot offline';
  accActiveBadge.hidden = !isAccount;
  accActions.hidden = isAccount;

  countBadge.textContent = String(state.slotCount || 0);
  const slots = state.slots || [];
  if (slots.length === 0) {
    listEl.innerHTML = `<div class="mini-item"><span>${
      state.isUnmanagedActive
        ? '暂无槽位，可归档当前 Key 或点击「新增 API Key」。'
        : '暂无槽位，点击右上角「新增 API Key」添加。'
    }</span></div>`;
  } else {
    listEl.innerHTML = slots
      .map((slot) => {
        const activeTag = slot.isActive ? '<span class="badge ok">当前</span>' : '';
        const showMask = slot.masked && !slot.label.includes(slot.masked);
        const maskHtml = showMask ? `<span class="byok-mask">${esc(slot.masked)}</span>` : '';
        const notePart = slot.note ? `${esc(slot.note)} · ` : '';
        const lastActPart = slot.lastActivatedAt ? ` · 最近启用 ${esc(fmtConvTime(slot.lastActivatedAt))}` : '';
        const metaLine = `${notePart}指纹 ${esc(slot.sha256Prefix || '-')}${lastActPart}`;
        const switchBtns = slot.isActive
          ? ''
          : `<button type="button" class="btn-primary btn-sm" data-byok-switch-restart="${esc(slot.slotId)}">切换并重启</button>
             <button type="button" class="btn-ghost btn-sm" data-byok-switch-only="${esc(slot.slotId)}">仅切凭据</button>`;
        return `<div class="byok-slot-row${slot.isActive ? ' is-active' : ''}">
          <div class="byok-slot-left">
            <span class="byok-dot ${slot.isActive ? 'accent' : 'offline'}" aria-hidden="true"></span>
            <div class="byok-slot-meta">
              <div class="byok-slot-head">
                <strong>${esc(slot.label)}</strong>
                ${maskHtml}
                ${activeTag}
              </div>
              <span class="variant-sub">${metaLine}</span>
            </div>
          </div>
          <div class="input-row">
            ${switchBtns}
            <button type="button" class="btn-control btn-sm" data-byok-rename="${esc(slot.slotId)}">编辑</button>
            <button type="button" class="btn-danger-soft btn-sm" data-byok-delete="${esc(slot.slotId)}">删除</button>
          </div>
        </div>`;
      })
      .join('');
  }

  checkLastRestartToast(byokData.lastRestart);
}

async function loadByokState({ forceFresh = false, notify = false } = {}) {
  if (byokLoading) return;
  byokLoading = true;
  const refreshBtn = document.getElementById('byokRefreshBtn');
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const q = forceFresh ? '?fresh=1' : '';
    byokData = await apiFetch(`/api/byok/state${q}`);
    renderByokTab();
    if (notify) {
      showToast(`已刷新凭据状态：共 ${byokData?.state?.slotCount ?? 0} 个 API Key 槽位`);
    }
  } catch (err) {
    showToast(`读取 BYOK 凭据状态失败：${err.message}`, 'error', 6500);
  } finally {
    byokLoading = false;
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

async function executeByokSwitchConsole(mode, slotId, withRestart) {
  setByokControlsDisabled(true);
  try {
    if (withRestart) {
      const res = await apiFetch('/api/byok/switch-and-restart', {
        method: 'POST',
        body: JSON.stringify({ mode, slotId }),
      });
      showToast('已启动无头重启执行器：Antigravity 即将关闭、切换凭据并自动重新打开...', 'warn', 7000);
      pollRestartJobCompletion(res.jobId);
      return;
    }
    const res = await apiFetch('/api/byok/switch', {
      method: 'POST',
      body: JSON.stringify({ mode, slotId }),
    });
    byokData = { ...(byokData || {}), state: res.state };
    renderByokTab();
    const archivedMsg = res.autoArchivedSlot ? `（已自动归档「${res.autoArchivedSlot.label}」）` : '';
    showToast(`凭据已切换${archivedMsg}，重启 Antigravity 后生效`, 'ok', 6000);
  } catch (err) {
    showToast(`BYOK 操作失败：${err.message}`, 'error', 7000);
  } finally {
    setByokControlsDisabled(false);
  }
}

function setFieldInvalid(el, errorEl, msg) {
  el.setAttribute('aria-invalid', 'true');
  const ids = (el.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter((id) => id && id !== errorEl.id);
  ids.push(errorEl.id);
  el.setAttribute('aria-describedby', ids.join(' '));
  errorEl.textContent = msg;
  errorEl.hidden = false;
  el.focus();
}

function clearFieldInvalid(el, errorEl) {
  el.setAttribute('aria-invalid', 'false');
  const ids = (el.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter((id) => id && id !== errorEl.id);
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
  else el.removeAttribute('aria-describedby');
  errorEl.hidden = true;
  errorEl.textContent = '';
}

const byokAddSlotDialog = document.getElementById('byokAddSlotDialog');
const byokAddSlotForm = document.getElementById('byokAddSlotForm');
const byokSlotLabelInput = document.getElementById('byokSlotLabelInput');
const byokSlotKeyInput = document.getElementById('byokSlotKeyInput');
const byokSlotNoteInput = document.getElementById('byokSlotNoteInput');
const byokSlotActivateCheck = document.getElementById('byokSlotActivateCheck');
const byokAddSlotError = document.getElementById('byokAddSlotError');
const byokToggleKeyVisBtn = document.getElementById('byokToggleKeyVisBtn');

function resetByokAddForm() {
  byokAddSlotForm?.reset();
  if (byokSlotKeyInput) byokSlotKeyInput.type = 'password';
  byokToggleKeyVisBtn?.setAttribute('aria-pressed', 'false');
  byokToggleKeyVisBtn?.setAttribute('aria-label', '显示 API Key');
  if (byokSlotLabelInput && byokAddSlotError) clearFieldInvalid(byokSlotLabelInput, byokAddSlotError);
  if (byokSlotKeyInput && byokAddSlotError) clearFieldInvalid(byokSlotKeyInput, byokAddSlotError);
}

document.getElementById('byokAddSlotBtn')?.addEventListener('click', () => {
  resetByokAddForm();
  openModal(byokAddSlotDialog);
  byokSlotLabelInput?.focus();
});
document.getElementById('byokAddSlotCloseBtn')?.addEventListener('click', () => byokAddSlotDialog.close('cancel'));
document.getElementById('byokAddSlotCancelBtn')?.addEventListener('click', () => byokAddSlotDialog.close('cancel'));
byokToggleKeyVisBtn?.addEventListener('click', () => {
  const showing = byokSlotKeyInput.type === 'text';
  byokSlotKeyInput.type = showing ? 'password' : 'text';
  byokToggleKeyVisBtn.setAttribute('aria-pressed', String(!showing));
  byokToggleKeyVisBtn.setAttribute('aria-label', showing ? '显示 API Key' : '隐藏 API Key');
});
byokSlotLabelInput?.addEventListener('input', () => clearFieldInvalid(byokSlotLabelInput, byokAddSlotError));
byokSlotKeyInput?.addEventListener('input', () => clearFieldInvalid(byokSlotKeyInput, byokAddSlotError));

byokAddSlotForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const label = byokSlotLabelInput.value.trim();
  const apiKey = byokSlotKeyInput.value.trim();
  const note = byokSlotNoteInput.value.trim();
  const activateAndRestart = byokSlotActivateCheck.checked;

  if (!label) {
    setFieldInvalid(byokSlotLabelInput, byokAddSlotError, '请填写槽位名称。');
    return;
  }
  if (!apiKey || apiKey.length < 10 || /\s/.test(apiKey)) {
    setFieldInvalid(byokSlotKeyInput, byokAddSlotError, '请输入有效的 Gemini API Key（至少 10 个可见字符，不含空格）。');
    return;
  }

  const submitBtn = document.getElementById('byokAddSlotSubmitBtn');
  submitBtn.disabled = true;
  byokAddSlotError.hidden = true;
  try {
    const res = await apiFetch('/api/byok/slots/add', {
      method: 'POST',
      body: JSON.stringify({ label, apiKey, note, activate: false }),
    });
    byokSlotKeyInput.value = '';
    byokAddSlotDialog.close('saved');
    byokData = { ...(byokData || {}), state: res.state };
    renderByokTab();
    if (activateAndRestart && res.slotId) {
      openByokRestartDialog({
        mode: 'api_key',
        slotId: res.slotId,
        title: `已保存「${label}」，确认立即切换并重启？`,
        desc: `新槽位已安全存入 Windows 凭据管理器（${res.masked}）。`,
        allowCredOnly: true,
      });
    } else {
      showToast(`已保存 API Key 槽位「${label}」(${res.masked})`, 'ok');
    }
  } catch (err) {
    byokAddSlotError.textContent = err.message;
    byokAddSlotError.hidden = false;
  } finally {
    submitBtn.disabled = false;
  }
});

const byokLabelDialog = document.getElementById('byokLabelDialog');
const byokLabelForm = document.getElementById('byokLabelForm');
const byokEditLabelInput = document.getElementById('byokEditLabelInput');
const byokEditNoteInput = document.getElementById('byokEditNoteInput');
const byokLabelError = document.getElementById('byokLabelError');

function openByokCaptureDialog() {
  const mask = byokData?.state?.activeCredential?.masked || '•••';
  byokLabelMode = { kind: 'capture' };
  document.getElementById('byokLabelDialogTitle').textContent = `归档当前激活的 Key (${mask})`;
  byokEditLabelInput.value = '主用 Key';
  byokEditNoteInput.value = '';
  clearFieldInvalid(byokEditLabelInput, byokLabelError);
  openModal(byokLabelDialog);
  byokEditLabelInput.focus();
  byokEditLabelInput.select();
}

function openByokRenameDialog(slot) {
  byokLabelMode = { kind: 'rename', slotId: slot.slotId };
  document.getElementById('byokLabelDialogTitle').textContent = `编辑槽位 (${slot.masked})`;
  byokEditLabelInput.value = slot.label || '';
  byokEditNoteInput.value = slot.note || '';
  clearFieldInvalid(byokEditLabelInput, byokLabelError);
  openModal(byokLabelDialog);
  byokEditLabelInput.focus();
  byokEditLabelInput.select();
}

document.getElementById('byokCaptureActiveBtn')?.addEventListener('click', openByokCaptureDialog);
document.getElementById('byokLabelCloseBtn')?.addEventListener('click', () => byokLabelDialog.close('cancel'));
document.getElementById('byokLabelCancelBtn')?.addEventListener('click', () => byokLabelDialog.close('cancel'));
byokEditLabelInput?.addEventListener('input', () => clearFieldInvalid(byokEditLabelInput, byokLabelError));

byokLabelForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!byokLabelMode) return;
  const label = byokEditLabelInput.value.trim();
  const note = byokEditNoteInput.value.trim();
  if (!label) {
    setFieldInvalid(byokEditLabelInput, byokLabelError, '槽位名称不能为空。');
    return;
  }
  const submitBtn = document.getElementById('byokLabelSubmitBtn');
  submitBtn.disabled = true;
  byokLabelError.hidden = true;
  try {
    if (byokLabelMode.kind === 'capture') {
      const res = await apiFetch('/api/byok/capture', {
        method: 'POST',
        body: JSON.stringify({ label, note }),
      });
      byokLabelDialog.close('saved');
      byokData = { ...(byokData || {}), state: res.state };
      renderByokTab();
      showToast(`已将当前激活 Key 归档为「${label}」`, 'ok');
    } else {
      const res = await apiFetch('/api/byok/slots/rename', {
        method: 'POST',
        body: JSON.stringify({ slotId: byokLabelMode.slotId, label, note }),
      });
      byokLabelDialog.close('saved');
      byokData = { ...(byokData || {}), state: res.state };
      renderByokTab();
      showToast(`已更新槽位「${label}」`, 'ok');
    }
  } catch (err) {
    byokLabelError.textContent = err.message;
    byokLabelError.hidden = false;
  } finally {
    submitBtn.disabled = false;
  }
});

document.getElementById('byokRestartDialog')?.addEventListener('close', () => {
  const dlg = document.getElementById('byokRestartDialog');
  const action = dlg.returnValue;
  dlg.returnValue = '';
  const intent = byokPendingSwitchIntent;
  byokPendingSwitchIntent = null;
  if (!intent || !action || action === 'cancel') return;
  if (action === 'restart') void executeByokSwitchConsole(intent.mode, intent.slotId, true);
  else if (action === 'cred_only') void executeByokSwitchConsole(intent.mode, intent.slotId, false);
});

document.getElementById('byokRefreshBtn')?.addEventListener('click', () => loadByokState({ forceFresh: true, notify: true }));
document.getElementById('slotsRestartNowBtn')?.addEventListener('click', () => {
  openByokRestartDialog({
    mode: 'restart_only',
    title: '立即重启 Antigravity 使插件启停生效？',
    desc: '原生插件配置已写入 config.json，将关闭并重新拉起 Antigravity 以应用全部变更。',
    allowCredOnly: false,
  });
});
document.getElementById('byokRestartNowBtn')?.addEventListener('click', () => {
  openByokRestartDialog({
    mode: 'restart_only',
    title: '立即重启 Antigravity 使新模式生效？',
    desc: 'Windows 凭据已更新，立即关闭并重新启动 Antigravity 以应用当前路由模式。',
    allowCredOnly: false,
  });
});
document.getElementById('byokSwitchAccountRestartBtn')?.addEventListener('click', () => {
  const note = byokData?.state?.isUnmanagedActive
    ? '当前未归档的 Key 会在切换前自动安全归档，不会丢失。'
    : '已归档的 Key 槽位会被保留，随时可以一键切回。';
  openByokRestartDialog({
    mode: 'account',
    title: '切回「账户额度」并重启？',
    desc: `目标模式：Google 订阅账户额度。${note}`,
    allowCredOnly: true,
  });
});
document.getElementById('byokSwitchAccountOnlyBtn')?.addEventListener('click', () => {
  void executeByokSwitchConsole('account', '', false);
});

document.getElementById('byokSlotsList')?.addEventListener('click', async (e) => {
  const swRestart = e.target.closest('[data-byok-switch-restart]');
  if (swRestart) {
    const slot = (byokData?.state?.slots || []).find((s) => s.slotId === swRestart.dataset.byokSwitchRestart);
    if (!slot) return;
    openByokRestartDialog({
      mode: 'api_key',
      slotId: slot.slotId,
      title: `切换为「${slot.label}」(${slot.masked}) 并重启？`,
      desc: `目标模式：Gemini API Key「${slot.label}」(${slot.masked})。`,
      allowCredOnly: true,
    });
    return;
  }
  const swOnly = e.target.closest('[data-byok-switch-only]');
  if (swOnly) {
    await executeByokSwitchConsole('api_key', swOnly.dataset.byokSwitchOnly, false);
    return;
  }
  const renBtn = e.target.closest('[data-byok-rename]');
  if (renBtn) {
    const slot = (byokData?.state?.slots || []).find((s) => s.slotId === renBtn.dataset.byokRename);
    if (slot) openByokRenameDialog(slot);
    return;
  }
  const delBtn = e.target.closest('[data-byok-delete]');
  if (delBtn) {
    const slot = (byokData?.state?.slots || []).find((s) => s.slotId === delBtn.dataset.byokDelete);
    if (!slot) return;
    const ans = await askConfirm({
      title: `确认删除 Key 槽位「${slot.label}」？`,
      message: slot.isActive
        ? `将从凭据库删除槽位「${slot.label}」(${slot.masked})。注意：当前正在生效的 Antigravity 激活位不会受影响，但删除后无法从列表一键恢复该备份。`
        : `确认从 Windows 凭据管理器永久删除槽位「${slot.label}」(${slot.masked})？`,
      okLabel: '确认删除',
      okClass: 'btn-danger',
    });
    if (ans !== 'confirm') return;
    setByokControlsDisabled(true);
    try {
      const res = await apiFetch('/api/byok/slots/delete', {
        method: 'POST',
        body: JSON.stringify({ slotId: slot.slotId }),
      });
      byokData = { ...(byokData || {}), state: res.state };
      renderByokTab();
      showToast(`已删除槽位「${slot.label}」`);
    } catch (err) {
      showToast(`删除失败：${err.message}`, 'error', 7000);
    } finally {
      setByokControlsDisabled(false);
    }
  }
});

if (!CSS.supports('container-type', 'scroll-state')) {
  const bar = document.querySelector('.topbar');
  let lastY = window.scrollY;
  window.addEventListener(
    'scroll',
    () => {
      const y = Math.max(0, Math.min(window.scrollY, document.documentElement.scrollHeight - window.innerHeight));
      if (y === lastY) return;
      if (bar) bar.classList.toggle('is-hidden', y > lastY && y > bar.offsetHeight);
      lastY = y;
    },
    { passive: true },
  );
}

function applyHashTab() {
  const hashTab = String(window.location.hash || '').replace(/^#/, '').toLowerCase();
  if (hashTab) activateTab(hashTab);
}
window.addEventListener('hashchange', applyHashTab);

connectLifecycleSse();
refreshState();
applyHashTab();
