// Multi-Slot Gemini API Key (BYOK) & Account Quota Switcher Engine (`src/core/byok-switcher.mjs`).
// Stores zero plaintext secrets on disk: credentials stay strictly inside Windows Credential Manager,
// while non-secret slot labels/notes persist in `<vaultDir>/byok-meta.json` (immune to plugin_data GC).

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BYOK_ACTIVE_CRED_PERSIST,
  BYOK_ACTIVE_CRED_TARGET,
  BYOK_ACTIVE_CRED_USER,
  BYOK_MAX_KEY_LEN,
  BYOK_MAX_LABEL_LEN,
  BYOK_MIN_KEY_LEN,
} from '../shared/constants.mjs';
import { withAsyncMutex, writeJsonAtomic } from '../shared/fs-lock.mjs';
import {
  resolveByokMetaPath,
  resolveControlDir,
  resolveRuntimeDir,
} from '../shared/paths.mjs';
import { createWinCredStore, isValidSlotId, slotIdToTarget, targetToSlotId } from './wincred.mjs';

const META_SCHEMA_VERSION = 1;

function nowIso() {
  return new Date().toISOString();
}

export function sanitizeLabel(raw, fallback = '') {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, BYOK_MAX_LABEL_LEN);
}

export function validateApiKeyInput(rawKey) {
  if (typeof rawKey !== 'string') {
    throw new Error('ERR_INVALID_KEY: API Key 必须为字符串');
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new Error('ERR_EMPTY_KEY: 请输入有效的 Gemini API Key');
  }
  if (trimmed.length < BYOK_MIN_KEY_LEN || trimmed.length > BYOK_MAX_KEY_LEN) {
    throw new Error(`ERR_INVALID_KEY_LENGTH: API Key 长度异常（需在 ${BYOK_MIN_KEY_LEN}-${BYOK_MAX_KEY_LEN} 字符之间）`);
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('ERR_INVALID_KEY_CHARS: API Key 不应包含空格或换行符');
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 33 || code > 126) {
      throw new Error('ERR_INVALID_KEY_CHARS: API Key 只能包含可见 ASCII 字符');
    }
  }
  return trimmed;
}

export function generateSlotId(label = '', existingIds = new Set()) {
  const asciiSlug = String(label || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 22);
  const base = asciiSlug && /^[a-z0-9]/.test(asciiSlug) ? asciiSlug : 'key';
  for (let i = 0; i < 16; i++) {
    const suffix = randomBytes(3).toString('hex');
    const candidate = `${base}-${suffix}`.slice(0, 48);
    if (isValidSlotId(candidate) && !existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `key-${randomBytes(6).toString('hex')}`;
}

function defaultMeta() {
  return {
    schemaVersion: META_SCHEMA_VERSION,
    slots: {},
    lastSwitchedMode: '',
    lastSwitchedSlotId: '',
    lastSwitchedAt: '',
  };
}

export function parseByokMetaObject(parsed) {
  if (!parsed || typeof parsed !== 'object') return defaultMeta();
  const rawSlots = parsed.slots && typeof parsed.slots === 'object' ? parsed.slots : {};
  const slots = {};
  for (const [id, entry] of Object.entries(rawSlots)) {
    if (!isValidSlotId(id) || !entry || typeof entry !== 'object') continue;
    slots[id] = {
      slotId: id,
      label: sanitizeLabel(entry.label, `API Key (${id})`),
      note: sanitizeLabel(entry.note || '', ''),
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : '',
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
      lastActivatedAt: typeof entry.lastActivatedAt === 'string' ? entry.lastActivatedAt : '',
    };
  }
  return {
    schemaVersion: META_SCHEMA_VERSION,
    slots,
    lastSwitchedMode: parsed.lastSwitchedMode === 'api_key' || parsed.lastSwitchedMode === 'account' ? parsed.lastSwitchedMode : '',
    lastSwitchedSlotId: typeof parsed.lastSwitchedSlotId === 'string' ? parsed.lastSwitchedSlotId : '',
    lastSwitchedAt: typeof parsed.lastSwitchedAt === 'string' ? parsed.lastSwitchedAt : '',
  };
}

export function loadByokMeta({ controlDir = resolveControlDir(), vaultDir = '' } = {}) {
  const path = resolveByokMetaPath({ controlDir, vaultDir });
  if (!existsSync(path)) return defaultMeta();
  try {
    return parseByokMetaObject(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return defaultMeta();
  }
}

export function saveByokMeta({ controlDir = resolveControlDir(), vaultDir = '' } = {}, meta) {
  const path = resolveByokMetaPath({ controlDir, vaultDir });
  writeJsonAtomic(path, {
    schemaVersion: META_SCHEMA_VERSION,
    slots: meta.slots || {},
    lastSwitchedMode: meta.lastSwitchedMode || '',
    lastSwitchedSlotId: meta.lastSwitchedSlotId || '',
    lastSwitchedAt: meta.lastSwitchedAt || '',
  });
}

function maskFromLast2(last2) {
  return last2 ? `•••${last2}` : '•••';
}

function buildPublicState({ credAll, meta, bootSnapshot = null, metaPath = '' }) {
  const activeRaw = credAll.active || { exists: false };
  const liveCreds = Array.isArray(credAll.slots) ? credAll.slots : [];

  const liveBySlotId = new Map();
  const slotBySha = new Map();
  for (const cred of liveCreds) {
    const slotId = targetToSlotId(cred.targetName);
    if (!slotId || !cred.exists) continue;
    liveBySlotId.set(slotId, cred);
    if (cred.sha256 && !slotBySha.has(cred.sha256)) {
      slotBySha.set(cred.sha256, slotId);
    }
  }

  const matchedSlotId = activeRaw.exists && activeRaw.sha256 ? slotBySha.get(activeRaw.sha256) || null : null;
  const activeMode = activeRaw.exists ? 'api_key' : 'account';
  const isUnmanagedActive = Boolean(activeRaw.exists && !matchedSlotId);

  const slots = [];
  for (const [slotId, cred] of liveBySlotId.entries()) {
    const m = meta.slots[slotId] || {};
    const label = sanitizeLabel(m.label, `Gemini Key (${maskFromLast2(cred.last2)})`);
    slots.push({
      slotId,
      label,
      note: sanitizeLabel(m.note || '', ''),
      last2: cred.last2 || '',
      masked: maskFromLast2(cred.last2),
      byteLength: cred.byteLength || 0,
      sha256Prefix: cred.sha256Prefix || '',
      isActive: Boolean(matchedSlotId && matchedSlotId === slotId),
      createdAt: m.createdAt || '',
      updatedAt: m.updatedAt || '',
      lastActivatedAt: m.lastActivatedAt || '',
    });
  }

  slots.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    const ta = a.lastActivatedAt || a.createdAt || '';
    const tb = b.lastActivatedAt || b.createdAt || '';
    if (ta !== tb) return tb.localeCompare(ta);
    return a.label.localeCompare(b.label, 'zh-CN');
  });

  const activeCredPublic = activeRaw.exists
    ? {
        exists: true,
        targetName: BYOK_ACTIVE_CRED_TARGET,
        last2: activeRaw.last2 || '',
        masked: maskFromLast2(activeRaw.last2),
        byteLength: activeRaw.byteLength || 0,
        sha256Prefix: activeRaw.sha256Prefix || '',
        matchedSlotId,
        isUnmanaged: isUnmanagedActive,
      }
    : {
        exists: false,
        targetName: BYOK_ACTIVE_CRED_TARGET,
        last2: '',
        masked: '',
        byteLength: 0,
        sha256Prefix: '',
        matchedSlotId: null,
        isUnmanaged: false,
      };

  let pendingRestart = false;
  let bootMode = null;
  if (bootSnapshot) {
    bootMode = bootSnapshot.exists ? 'api_key' : 'account';
    const curExists = Boolean(activeRaw.exists);
    const curPrefix = activeRaw.exists ? String(activeRaw.sha256Prefix || '') : '';
    pendingRestart = curExists !== Boolean(bootSnapshot.exists) || curPrefix !== String(bootSnapshot.sha256Prefix || '');
  }

  return {
    supported: true,
    activeMode,
    activeSlotId: matchedSlotId,
    isUnmanagedActive,
    activeCredential: activeCredPublic,
    slots,
    slotCount: slots.length,
    pendingRestart,
    bootMode,
    bootMasked: bootSnapshot?.exists ? maskFromLast2(bootSnapshot.last2 || '') : '',
    lastSwitchedMode: meta.lastSwitchedMode || '',
    lastSwitchedSlotId: meta.lastSwitchedSlotId || '',
    lastSwitchedAt: meta.lastSwitchedAt || '',
    metaPath,
  };
}

export function createByokSwitcher({
  controlDir = resolveControlDir(),
  vaultDir = '',
  credStore = null,
  bootSnapshot = null,
} = {}) {
  const store = credStore || createWinCredStore({ controlDir });
  const metaOpts = { controlDir, vaultDir };
  const lockPath = join(resolveRuntimeDir(controlDir), 'byok.lock');
  let runtimeBootSnapshot = bootSnapshot;

  function withByokLock(fn) {
    return withAsyncMutex(lockPath, fn);
  }

  function assertSupported() {
    if (!store.isSupported()) {
      throw new Error('ERR_PLATFORM_UNSUPPORTED: 当前仅支持 Windows 凭据管理器');
    }
  }

  async function captureBootSnapshot() {
    if (!store.isSupported()) return null;
    try {
      const active = await store.inspectTarget(BYOK_ACTIVE_CRED_TARGET);
      runtimeBootSnapshot = {
        exists: Boolean(active.exists),
        sha256Prefix: active.exists ? String(active.sha256Prefix || '') : '',
        last2: active.exists ? String(active.last2 || '') : '',
        capturedAt: nowIso(),
      };
      return runtimeBootSnapshot;
    } catch {
      return null;
    }
  }

  async function inspectWithMetaSync() {
    assertSupported();
    const credAll = await store.inspectAll();
    const meta = loadByokMeta(metaOpts);
    const liveIds = new Set();
    for (const c of credAll.slots || []) {
      const id = targetToSlotId(c.targetName);
      if (id && c.exists) liveIds.add(id);
    }
    let metaDirty = false;
    for (const id of Object.keys(meta.slots)) {
      if (!liveIds.has(id)) {
        delete meta.slots[id];
        metaDirty = true;
      }
    }
    if (metaDirty) {
      saveByokMeta(metaOpts, meta);
    }
    return { credAll, meta };
  }

  async function getState() {
    const metaPath = resolveByokMetaPath(metaOpts);
    if (!store.isSupported()) {
      return {
        supported: false,
        error: '当前仅支持 Windows 凭据管理器',
        activeMode: 'unknown',
        activeSlotId: null,
        isUnmanagedActive: false,
        activeCredential: { exists: false, matchedSlotId: null, isUnmanaged: false },
        slots: [],
        slotCount: 0,
        pendingRestart: false,
        bootMode: null,
        bootMasked: '',
        metaPath,
      };
    }
    const { credAll, meta } = await inspectWithMetaSync();
    return buildPublicState({ credAll, meta, bootSnapshot: runtimeBootSnapshot, metaPath });
  }

  async function ensureActiveBackedUpInternal({ credAll, meta, preferredLabel = '' }) {
    const active = credAll.active;
    if (!active || !active.exists) {
      return { matchedSlotId: null, autoArchivedSlot: null, credAll };
    }
    const existingIds = new Set();
    for (const c of credAll.slots || []) {
      const id = targetToSlotId(c.targetName);
      if (!id || !c.exists) continue;
      existingIds.add(id);
      if (c.sha256 && c.sha256 === active.sha256) {
        return { matchedSlotId: id, autoArchivedSlot: null, credAll };
      }
    }

    const fallbackLabel = `自动归档 Key (${maskFromLast2(active.last2)})`;
    const label = sanitizeLabel(preferredLabel, fallbackLabel);
    const newSlotId = generateSlotId(preferredLabel ? label : 'captured', existingIds);
    const dstTarget = slotIdToTarget(newSlotId);

    const copied = await store.copyTarget(BYOK_ACTIVE_CRED_TARGET, dstTarget, {
      userName: newSlotId,
      persist: BYOK_ACTIVE_CRED_PERSIST,
    });
    if (!copied.exists || !copied.sha256 || copied.sha256 !== active.sha256) {
      throw new Error('ERR_BACKUP_VERIFY_FAILED: 归档当前激活 Key 校验失败，已中止切换以防丢失密钥');
    }

    const ts = nowIso();
    meta.slots[newSlotId] = {
      slotId: newSlotId,
      label,
      note: preferredLabel ? '' : '切换前自动捕获保存',
      createdAt: ts,
      updatedAt: ts,
      lastActivatedAt: ts,
    };
    saveByokMeta(metaOpts, meta);

    const refreshed = await store.inspectAll();
    return {
      matchedSlotId: newSlotId,
      autoArchivedSlot: {
        slotId: newSlotId,
        label,
        masked: maskFromLast2(copied.last2),
      },
      credAll: refreshed,
    };
  }

  async function ensureActiveBackedUp({ preferredLabel = '' } = {}) {
    assertSupported();
    const metaPath = resolveByokMetaPath(metaOpts);
    return withByokLock(async () => {
      const { credAll, meta } = await inspectWithMetaSync();
      const res = await ensureActiveBackedUpInternal({ credAll, meta, preferredLabel });
      return {
        ok: true,
        matchedSlotId: res.matchedSlotId,
        autoArchivedSlot: res.autoArchivedSlot,
        state: buildPublicState({ credAll: res.credAll, meta, bootSnapshot: runtimeBootSnapshot, metaPath }),
      };
    });
  }

  async function captureActiveKey({ label = '', note = '' } = {}) {
    assertSupported();
    const metaPath = resolveByokMetaPath(metaOpts);
    return withByokLock(async () => {
      const { credAll, meta } = await inspectWithMetaSync();
      if (!credAll.active?.exists) {
        throw new Error('ERR_NO_ACTIVE_KEY: 当前未激活任何 Gemini API Key，无需归档');
      }
      const existingMatch = (credAll.slots || []).find(
        (c) => c.exists && c.sha256 && c.sha256 === credAll.active.sha256,
      );
      if (existingMatch) {
        const matchedId = targetToSlotId(existingMatch.targetName);
        if (matchedId && label.trim()) {
          const ts = nowIso();
          meta.slots[matchedId] = {
            ...(meta.slots[matchedId] || { slotId: matchedId, createdAt: ts }),
            label: sanitizeLabel(label, meta.slots[matchedId]?.label || matchedId),
            note: note !== undefined ? sanitizeLabel(note, '') : meta.slots[matchedId]?.note || '',
            updatedAt: ts,
          };
          saveByokMeta(metaOpts, meta);
        }
        return {
          ok: true,
          alreadyArchived: true,
          slotId: matchedId,
          state: buildPublicState({ credAll, meta, bootSnapshot: runtimeBootSnapshot, metaPath }),
        };
      }

      const backupRes = await ensureActiveBackedUpInternal({
        credAll,
        meta,
        preferredLabel: sanitizeLabel(label, `已绑定 Key (${maskFromLast2(credAll.active.last2)})`),
      });
      if (note && backupRes.matchedSlotId && meta.slots[backupRes.matchedSlotId]) {
        meta.slots[backupRes.matchedSlotId].note = sanitizeLabel(note, '');
        saveByokMeta(metaOpts, meta);
      }
      return {
        ok: true,
        alreadyArchived: false,
        slotId: backupRes.matchedSlotId,
        slot: backupRes.autoArchivedSlot,
        state: buildPublicState({ credAll: backupRes.credAll, meta, bootSnapshot: runtimeBootSnapshot, metaPath }),
      };
    });
  }

  async function addSlot({ label = '', apiKey = '', note = '', activate = false } = {}) {
    assertSupported();
    const cleanKey = validateApiKeyInput(apiKey);
    const incomingSha = createHash('sha256').update(Buffer.from(cleanKey, 'utf8')).digest('hex');
    const metaPath = resolveByokMetaPath(metaOpts);

    return withByokLock(async () => {
      let { credAll, meta } = await inspectWithMetaSync();

      const existingIds = new Set();
      for (const c of credAll.slots || []) {
        const id = targetToSlotId(c.targetName);
        if (!id || !c.exists) continue;
        existingIds.add(id);
        if (c.sha256 && c.sha256 === incomingSha) {
          const dupLabel = meta.slots[id]?.label || id;
          throw new Error(`ERR_DUPLICATE_KEY: 该 API Key 已存在于槽位「${dupLabel}」中`);
        }
      }

      const fallbackLabel = `Gemini Key #${existingIds.size + 1}`;
      const cleanLabel = sanitizeLabel(label, fallbackLabel);
      const slotId = generateSlotId(cleanLabel, existingIds);
      const target = slotIdToTarget(slotId);

      const written = await store.writeSecret(target, cleanKey, {
        userName: slotId,
        persist: BYOK_ACTIVE_CRED_PERSIST,
      });

      const ts = nowIso();
      meta.slots[slotId] = {
        slotId,
        label: cleanLabel,
        note: sanitizeLabel(note, ''),
        createdAt: ts,
        updatedAt: ts,
        lastActivatedAt: activate ? ts : '',
      };
      saveByokMeta(metaOpts, meta);

      let autoArchivedSlot = null;
      if (activate) {
        credAll = await store.inspectAll();
        const backupRes = await ensureActiveBackedUpInternal({ credAll, meta });
        autoArchivedSlot = backupRes.autoArchivedSlot;
        await store.copyTarget(target, BYOK_ACTIVE_CRED_TARGET, {
          userName: BYOK_ACTIVE_CRED_USER,
          persist: BYOK_ACTIVE_CRED_PERSIST,
        });
        meta.lastSwitchedMode = 'api_key';
        meta.lastSwitchedSlotId = slotId;
        meta.lastSwitchedAt = nowIso();
        meta.slots[slotId].lastActivatedAt = meta.lastSwitchedAt;
        saveByokMeta(metaOpts, meta);
      }

      const refreshed = await store.inspectAll();
      return {
        ok: true,
        slotId,
        masked: maskFromLast2(written.last2),
        autoArchivedSlot,
        state: buildPublicState({ credAll: refreshed, meta, bootSnapshot: runtimeBootSnapshot, metaPath }),
      };
    });
  }

  async function renameSlot({ slotId = '', label = '', note } = {}) {
    assertSupported();
    if (!isValidSlotId(slotId)) {
      throw new Error('ERR_INVALID_SLOT_ID: 无效的槽位 ID');
    }
    const cleanLabel = sanitizeLabel(label, '');
    if (!cleanLabel) {
      throw new Error('ERR_EMPTY_LABEL: 槽位备注名称不能为空');
    }
    const metaPath = resolveByokMetaPath(metaOpts);

    return withByokLock(async () => {
      const { credAll, meta } = await inspectWithMetaSync();
      const target = slotIdToTarget(slotId);
      const exists = (credAll.slots || []).some((c) => c.exists && c.targetName === target);
      if (!exists) {
        throw new Error(`ERR_SLOT_NOT_FOUND: 未找到槽位 "${slotId}"`);
      }
      const ts = nowIso();
      const prev = meta.slots[slotId] || { slotId, createdAt: ts, lastActivatedAt: '' };
      meta.slots[slotId] = {
        ...prev,
        label: cleanLabel,
        note: note !== undefined ? sanitizeLabel(note, '') : prev.note || '',
        updatedAt: ts,
      };
      saveByokMeta(metaOpts, meta);
      return {
        ok: true,
        slotId,
        state: buildPublicState({ credAll, meta, bootSnapshot: runtimeBootSnapshot, metaPath }),
      };
    });
  }

  async function deleteSlot({ slotId = '' } = {}) {
    assertSupported();
    if (!isValidSlotId(slotId)) {
      throw new Error('ERR_INVALID_SLOT_ID: 无效的槽位 ID');
    }
    const metaPath = resolveByokMetaPath(metaOpts);

    return withByokLock(async () => {
      const { credAll, meta } = await inspectWithMetaSync();
      const target = slotIdToTarget(slotId);
      const slotCred = (credAll.slots || []).find((c) => c.exists && c.targetName === target);
      if (!slotCred && !meta.slots[slotId]) {
        throw new Error(`ERR_SLOT_NOT_FOUND: 未找到槽位 "${slotId}"`);
      }

      const wasActiveMatch = Boolean(
        slotCred && credAll.active?.exists && credAll.active.sha256 && credAll.active.sha256 === slotCred.sha256,
      );

      await store.deleteTarget(target);
      delete meta.slots[slotId];
      if (meta.lastSwitchedSlotId === slotId) {
        meta.lastSwitchedSlotId = '';
      }
      saveByokMeta(metaOpts, meta);

      const refreshed = await store.inspectAll();
      return {
        ok: true,
        slotId,
        wasActiveMatch,
        state: buildPublicState({ credAll: refreshed, meta, bootSnapshot: runtimeBootSnapshot, metaPath }),
      };
    });
  }

  async function switchTarget({ mode = '', slotId = '' } = {}) {
    assertSupported();
    if (mode !== 'account' && mode !== 'api_key') {
      throw new Error('ERR_INVALID_MODE: mode 必须为 "account" 或 "api_key"');
    }
    const metaPath = resolveByokMetaPath(metaOpts);

    return withByokLock(async () => {
      let { credAll, meta } = await inspectWithMetaSync();
      let autoArchivedSlot = null;

      if (mode === 'account') {
        if (credAll.active?.exists) {
          const backupRes = await ensureActiveBackedUpInternal({ credAll, meta });
          autoArchivedSlot = backupRes.autoArchivedSlot;
          credAll = backupRes.credAll;

          const backupTarget = slotIdToTarget(backupRes.matchedSlotId);
          const verifiedBackup = await store.inspectTarget(backupTarget);
          if (!verifiedBackup.exists || !verifiedBackup.sha256 || verifiedBackup.sha256 !== credAll.active.sha256) {
            throw new Error('ERR_BACKUP_VERIFY_FAILED: 暂存槽位校验未通过，已中止删除当前激活 Key');
          }

          await store.deleteTarget(BYOK_ACTIVE_CRED_TARGET);
        }

        meta.lastSwitchedMode = 'account';
        meta.lastSwitchedSlotId = '';
        meta.lastSwitchedAt = nowIso();
        saveByokMeta(metaOpts, meta);

        const refreshed = await store.inspectAll();
        return {
          ok: true,
          mode: 'account',
          slotId: null,
          autoArchivedSlot,
          state: buildPublicState({ credAll: refreshed, meta, bootSnapshot: runtimeBootSnapshot, metaPath }),
        };
      }

      if (!isValidSlotId(slotId)) {
        throw new Error('ERR_INVALID_SLOT_ID: 请选择要启用的 API Key 槽位');
      }
      const srcTarget = slotIdToTarget(slotId);
      const targetCred = (credAll.slots || []).find((c) => c.exists && c.targetName === srcTarget);
      if (!targetCred) {
        throw new Error(`ERR_SLOT_NOT_FOUND: 凭据库中不存在槽位 "${slotId}"`);
      }

      if (credAll.active?.exists && credAll.active.sha256 !== targetCred.sha256) {
        const backupRes = await ensureActiveBackedUpInternal({ credAll, meta });
        autoArchivedSlot = backupRes.autoArchivedSlot;
        credAll = backupRes.credAll;
      }

      if (!credAll.active?.exists || credAll.active.sha256 !== targetCred.sha256) {
        await store.copyTarget(srcTarget, BYOK_ACTIVE_CRED_TARGET, {
          userName: BYOK_ACTIVE_CRED_USER,
          persist: BYOK_ACTIVE_CRED_PERSIST,
        });
      }

      const ts = nowIso();
      meta.lastSwitchedMode = 'api_key';
      meta.lastSwitchedSlotId = slotId;
      meta.lastSwitchedAt = ts;
      if (meta.slots[slotId]) {
        meta.slots[slotId].lastActivatedAt = ts;
        meta.slots[slotId].updatedAt = ts;
      } else {
        meta.slots[slotId] = {
          slotId,
          label: `Gemini Key (${maskFromLast2(targetCred.last2)})`,
          note: '',
          createdAt: ts,
          updatedAt: ts,
          lastActivatedAt: ts,
        };
      }
      saveByokMeta(metaOpts, meta);

      const refreshed = await store.inspectAll();
      return {
        ok: true,
        mode: 'api_key',
        slotId,
        autoArchivedSlot,
        state: buildPublicState({ credAll: refreshed, meta, bootSnapshot: runtimeBootSnapshot, metaPath }),
      };
    });
  }

  return {
    captureBootSnapshot,
    getState,
    ensureActiveBackedUp,
    captureActiveKey,
    addSlot,
    renameSlot,
    deleteSlot,
    switchTarget,
  };
}
