// Vault Store: Hard-Switch Same-Name Plugin Engine, Lock-Safe Moves, Diff, Bundles & Profiles (`src/core/vault-store.mjs`).

import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { classifyActivationRequirement } from '../shared/activation.mjs';
import {
  LOCK_ERROR_CODES,
  MOVE_FALLBACK_CODES,
  PLUGIN_ID,
  RETIRED_BINARY_RE,
} from '../shared/constants.mjs';
import { acquireMutex, withLockRetrySync, writeJsonAtomic } from '../shared/fs-lock.mjs';
import { parseJsonc, sanitizeNativePluginManifest } from '../shared/jsonc.mjs';
import {
  assertSafeSegment,
  loadSettings,
  normalizeSlotKey,
  resolveAntigravityConfigDir,
  resolveControlDir,
  resolvePluginsDir,
  resolveVaultDir,
  samePluginName,
} from '../shared/paths.mjs';
import { extractArchiveAuto, locatePluginBundleRoot, packDirectoryToTarGz } from './archive.mjs';
import { scanLocalConflicts } from './conflicts.mjs';
import {
  computeDirFingerprint,
  inspectSinglePluginDir,
  isDirectorySymlinkOrJunction,
  readPluginReadmeExcerpt,
  scanActivePlugins,
  scanAgyMarketParkedReadOnly,
} from './scanner.mjs';

export function removeSymlinkOrJunctionOnly(linkPath) {
  try {
    unlinkSync(linkPath);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EISDIR') {
      rmdirSync(linkPath);
    } else {
      throw err;
    }
  }
}

export function safeRemoveDirBestEffort(dirPath) {
  if (!dirPath) return false;
  try {
    if (existsSync(dirPath)) {
      const lst = lstatSync(dirPath);
      if (lst.isSymbolicLink()) {
        removeSymlinkOrJunctionOnly(dirPath);
        return true;
      }
    }
    rmSync(dirPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 70 });
    return true;
  } catch {
    return false;
  }
}

function readRetiredList(controlDir) {
  const file = join(controlDir, 'retired-binaries.json');
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writeRetiredList(controlDir, list) {
  const file = join(controlDir, 'retired-binaries.json');
  if (list.length === 0) {
    rmSync(file, { force: true });
    return;
  }
  writeJsonAtomic(file, [...new Set(list)]);
}

function isRetiredRemnantTree(dirPath, retiredSet) {
  let lst;
  try {
    lst = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (!lst.isDirectory() || lst.isSymbolicLink()) return false;
  for (const name of readdirSync(dirPath)) {
    const sub = join(dirPath, name);
    const subLst = lstatSync(sub);
    if (subLst.isDirectory()) {
      if (!isRetiredRemnantTree(sub, retiredSet)) return false;
    } else if (!(subLst.isFile() && RETIRED_BINARY_RE.test(name) && retiredSet.has(resolve(sub)))) {
      return false;
    }
  }
  return true;
}

export function cleanupLockedDir(targetDir, controlDir, { nowMs = Date.now(), unlinkFn = unlinkSync, renameFn = renameSync } = {}) {
  const retired = [];
  if (!existsSync(targetDir)) return retired;

  for (const priorityRel of ['plugin.json', 'hooks.json', 'mcp_config.json']) {
    const p = join(targetDir, priorityRel);
    if (!existsSync(p)) continue;
    try {
      unlinkFn(p);
    } catch (err) {
      if (LOCK_ERROR_CODES.has(err?.code)) {
        const retiredPath = `${p}.old.${nowMs}`;
        try {
          renameFn(p, retiredPath);
          retired.push(retiredPath);
        } catch {
          /* ignore */
        }
      }
    }
  }

  function walk(curDir) {
    let entries;
    try {
      entries = readdirSync(curDir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(curDir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        try {
          removeSymlinkOrJunctionOnly(full);
        } catch {
          /* ignore */
        }
        continue;
      }
      if (lst.isDirectory()) {
        walk(full);
        try {
          if (readdirSync(full).length === 0) rmSync(full, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        continue;
      }
      if (RETIRED_BINARY_RE.test(name)) continue;
      try {
        unlinkFn(full);
      } catch (err) {
        if (LOCK_ERROR_CODES.has(err?.code) && existsSync(full)) {
          const retiredPath = `${full}.old.${nowMs}`;
          try {
            renameFn(full, retiredPath);
            retired.push(retiredPath);
          } catch {
            /* locked completely */
          }
        }
      }
    }
  }

  walk(targetDir);
  if (retired.length > 0) {
    const merged = [...readRetiredList(controlDir), ...retired];
    writeRetiredList(controlDir, merged);
  }
  try {
    if (existsSync(targetDir) && readdirSync(targetDir).length === 0) {
      rmSync(targetDir, { recursive: true, force: true });
    }
  } catch {
    /* root handle held */
  }
  return retired;
}

export function sweepRetiredBinaries(controlDir, pluginsDir = '') {
  const list = readRetiredList(controlDir);
  if (list.length === 0) return { removed: 0, remaining: 0 };

  const absPlugins = pluginsDir ? resolve(pluginsDir) : '';
  const remaining = [];
  let removed = 0;

  for (const oldPath of list) {
    const abs = resolve(oldPath);
    if (!existsSync(abs)) {
      removed += 1;
      continue;
    }
    try {
      unlinkSync(abs);
      removed += 1;
      if (absPlugins && abs.startsWith(absPlugins)) {
        let cur = dirname(abs);
        while (cur !== absPlugins && cur.startsWith(absPlugins)) {
          if (existsSync(join(cur, 'plugin.json'))) break;
          if (readdirSync(cur).length === 0) rmdirSync(cur);
          else break;
          cur = dirname(cur);
        }
      }
    } catch {
      remaining.push(oldPath);
    }
  }

  writeRetiredList(controlDir, remaining);
  return { removed, remaining: remaining.length };
}

function copyTreeClean(srcDir, dstDir, { excludeGit = false } = {}) {
  mkdirSync(dstDir, { recursive: true });
  cpSync(srcDir, dstDir, {
    recursive: true,
    dereference: true,
    filter: (p) => {
      const name = basename(p);
      if (RETIRED_BINARY_RE.test(name)) return false;
      if (excludeGit && name === '.git') return false;
      return true;
    },
  });
}

function countRegularFiles(dirPath) {
  let count = 0;
  function walk(cur) {
    for (const name of readdirSync(cur)) {
      if (RETIRED_BINARY_RE.test(name)) continue;
      const full = join(cur, name);
      const lst = lstatSync(full);
      if (lst.isDirectory()) walk(full);
      else if (lst.isFile()) count += 1;
    }
  }
  if (existsSync(dirPath)) walk(dirPath);
  return count;
}

export function moveDirLockSafe(srcDir, dstDir, controlDir, { isSymlink = false, realPath = '' } = {}) {
  const absSrc = resolve(srcDir);
  const absDst = resolve(dstDir);
  mkdirSync(dirname(absDst), { recursive: true });

  const retiredSet = new Set(readRetiredList(controlDir).map((p) => resolve(p)));
  const dstExists = Boolean(lstatSync(absDst, { throwIfNoEntry: false }));
  if (dstExists && !isRetiredRemnantTree(absDst, retiredSet)) {
    throw new Error(`ERR_TARGET_DIR_EXISTS: 目标目录已存在 "${absDst}"`);
  }

  if (isSymlink) {
    const sourceReal = realPath || absSrc;
    const siblingStage = join(dirname(absDst), `.vault-stage-${randomUUID()}`);
    try {
      copyTreeClean(sourceReal, siblingStage);
      if (dstExists) copyTreeClean(siblingStage, absDst);
      else withLockRetrySync(() => renameSync(siblingStage, absDst));
    } finally {
      safeRemoveDirBestEffort(siblingStage);
    }
    removeSymlinkOrJunctionOnly(absSrc);
    return { movedByCopy: true, retiredBinaries: [], locked: false };
  }

  if (!dstExists) {
    try {
      withLockRetrySync(() => renameSync(absSrc, absDst));
      return { movedByCopy: false, retiredBinaries: [], locked: false };
    } catch (err) {
      if (!MOVE_FALLBACK_CODES.has(err?.code)) throw err;
    }
  }

  // Copy to sibling staging dir on destination volume -> atomic rename/copy -> lock-safe clean source
  const expectedFiles = countRegularFiles(absSrc);
  const siblingStage = join(dirname(absDst), `.vault-stage-${randomUUID()}`);
  try {
    copyTreeClean(absSrc, siblingStage);
    const copiedFiles = countRegularFiles(siblingStage);
    if (copiedFiles < expectedFiles) {
      throw new Error(`ERR_COPY_INCOMPLETE: 复制校验失败 (${copiedFiles}/${expectedFiles})`);
    }
    if (dstExists) {
      copyTreeClean(siblingStage, absDst);
    } else {
      withLockRetrySync(() => renameSync(siblingStage, absDst));
    }
  } catch (err) {
    safeRemoveDirBestEffort(siblingStage);
    throw err;
  }
  safeRemoveDirBestEffort(siblingStage);

  let retiredBinaries = [];
  let locked = false;
  try {
    rmSync(absSrc, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
  } catch (rmErr) {
    if (!LOCK_ERROR_CODES.has(rmErr?.code)) throw rmErr;
    locked = true;
    retiredBinaries = cleanupLockedDir(absSrc, controlDir);
  }
  return { movedByCopy: true, retiredBinaries, locked };
}

function getJournalPath(controlDir) {
  return join(resolve(controlDir), 'journal', 'pending-op.json');
}

export function inspectPendingJournal(controlDir = resolveControlDir()) {
  const jp = getJournalPath(controlDir);
  if (!existsSync(jp)) return null;
  try {
    return JSON.parse(readFileSync(jp, 'utf8'));
  } catch {
    return { corrupted: true, path: jp };
  }
}

export function recoverPendingJournal({
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  sweepRetiredBinaries(resolvedControlDir, pluginsDir);

  // Prune any orphaned active trackers whose plugins/<activeDir> no longer exists on disk
  let prunedTrackers = 0;
  const vaultBySlot = listAllVaultVariants(vaultDir);
  for (const variants of vaultBySlot.values()) {
    for (const v of variants) {
      if (v.state === 'active' && !v.hasPayload) {
        const activeOnDisk = Boolean(v.activeDir && existsSync(join(pluginsDir, v.activeDir, 'plugin.json')));
        if (!activeOnDisk) {
          safeRemoveDirBestEffort(v.variantPath);
          prunedTrackers += 1;
        }
      }
    }
  }

  const jp = getJournalPath(resolvedControlDir);
  if (!existsSync(jp)) {
    return { recovered: prunedTrackers > 0, prunedTrackers, restoredVariantId: '', reason: prunedTrackers > 0 ? 'pruned-orphans' : 'none' };
  }

  const journal = inspectPendingJournal(resolvedControlDir);
  rmSync(jp, { force: true });

  let restoredVariantId = '';
  if (journal && !journal.corrupted && journal.op === 'switch-variant' && journal.slotKey) {
    const activeScan = scanActivePlugins({ configDir: resolvedConfigDir, pluginsDir });
    const hasActive = activeScan.installed.some((p) => p.slotKey === journal.slotKey);
    if (!hasActive && Array.isArray(journal.parkedVariantIds)) {
      const candidates = listAllVaultVariants(vaultDir).get(journal.slotKey) || [];
      for (const vid of journal.parkedVariantIds) {
        const match = candidates.find((v) => v.variantId === vid && v.hasPayload);
        if (match) {
          const preferredRestoreDir = Array.isArray(journal.activeDirs) ? journal.activeDirs[0] || '' : '';
          switchVariant({
            slotKey: journal.slotKey,
            variantId: vid,
            targetDir: preferredRestoreDir,
            controlDir: resolvedControlDir,
            configDir: resolvedConfigDir,
            pluginsDir,
            vaultDir,
          });
          restoredVariantId = vid;
          break;
        }
      }
    }
  }

  return { recovered: true, prunedTrackers, restoredVariantId, clearedJournal: journal };
}

function generateVariantId(rawTag = '') {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const tag = String(rawTag || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const rand = randomUUID().slice(0, 6);
  return tag ? `${ts}-${tag}-${rand}` : `${ts}-${rand}`;
}

function slotDir(vaultDir, slotKey) {
  return join(vaultDir, 'slots', assertSafeSegment(slotKey, 'ERR_INVALID_SLOT'));
}

function variantDir(vaultDir, slotKey, variantId) {
  return join(slotDir(vaultDir, slotKey), assertSafeSegment(variantId, 'ERR_INVALID_VARIANT'));
}

function readVariantMeta(vDir) {
  const metaPath = join(vDir, 'variant.meta.json');
  if (!existsSync(metaPath)) return null;
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function writeVariantMeta(vDir, meta) {
  writeJsonAtomic(join(vDir, 'variant.meta.json'), meta);
}

function buildMetaFromPluginDir(pluginDir, {
  variantId,
  slotKey,
  originalDir,
  state,
  label = '',
  note = '',
  source = 'local-park',
  activeDir = '',
  createdAt = new Date().toISOString(),
  lastActivatedAt = null,
}) {
  const scanned = inspectSinglePluginDir(pluginDir, originalDir || slotKey);
  if (!scanned) {
    throw new Error(`ERR_INVALID_PLUGIN: 缺少有效的 plugin.json (${pluginDir})`);
  }
  const fp = computeDirFingerprint(pluginDir, { exactSha256: true });
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    variantId,
    slotKey,
    pluginName: scanned.name,
    displayName: scanned.displayName,
    version: scanned.version,
    description: scanned.description,
    author: scanned.author,
    repository: scanned.repository,
    originalDir: originalDir || slotKey,
    activeDir: activeDir || '',
    state, // 'active' | 'parked' | 'snapshot'
    label: label || `${scanned.displayName} v${scanned.version}`,
    note,
    source,
    origin: scanned.origin,
    capabilities: scanned.capabilities,
    skills: scanned.skills.map((s) => s.name),
    agents: scanned.agents,
    mcpServerKeys: scanned.mcpServerKeys,
    fingerprint: fp.sha256,
    fileCount: fp.fileCount,
    totalBytes: fp.totalBytes,
    createdAt,
    updatedAt: now,
    lastActivatedAt,
  };
}

function listAllVaultVariants(vaultDir) {
  const slotsRoot = join(vaultDir, 'slots');
  const bySlot = new Map();
  if (!existsSync(slotsRoot)) return bySlot;

  for (const slotKey of readdirSync(slotsRoot).sort()) {
    if (slotKey.startsWith('.')) continue;
    const sPath = join(slotsRoot, slotKey);
    if (!statSync(sPath).isDirectory()) continue;
    const variants = [];
    for (const vId of readdirSync(sPath).sort()) {
      if (vId.startsWith('.')) continue;
      const vPath = join(sPath, vId);
      if (!statSync(vPath).isDirectory()) continue;
      const meta = readVariantMeta(vPath);
      if (!meta) continue;
      const payloadDir = join(vPath, 'payload');
      const hasPayload = existsSync(join(payloadDir, 'plugin.json'));
      variants.push({
        ...meta,
        slotKey,
        variantId: vId,
        variantPath: vPath,
        payloadDir,
        hasPayload,
      });
    }
    variants.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
    if (variants.length > 0) bySlot.set(slotKey, variants);
  }
  return bySlot;
}

export function listProfiles(vaultDir) {
  const profilesDir = join(vaultDir, 'profiles');
  if (!existsSync(profilesDir)) return [];
  const list = [];
  for (const f of readdirSync(profilesDir).sort()) {
    if (!f.endsWith('.json')) continue;
    try {
      const p = JSON.parse(readFileSync(join(profilesDir, f), 'utf8'));
      if (p && p.id) list.push(p);
    } catch {
      /* ignore */
    }
  }
  return list.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
}

export function getFullVaultState({
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const settings = loadSettings(resolvedControlDir);
  const resolvedVaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const activeScan = scanActivePlugins({ configDir, pluginsDir });
  const vaultBySlot = listAllVaultVariants(resolvedVaultDir);
  const conflicts = scanLocalConflicts({ scanResult: activeScan, configDir: activeScan.configDir, pluginsDir: activeScan.pluginsDir });
  const profiles = listProfiles(resolvedVaultDir);
  const agyMarketParked = scanAgyMarketParkedReadOnly();
  const retiredList = readRetiredList(resolvedControlDir);
  const pendingJournal = inspectPendingJournal(resolvedControlDir);

  const activeBySlot = new Map();
  for (const act of activeScan.installed) {
    if (!activeBySlot.has(act.slotKey)) activeBySlot.set(act.slotKey, []);
    activeBySlot.get(act.slotKey).push(act);
  }

  const allSlotKeys = new Set([...activeBySlot.keys(), ...vaultBySlot.keys()]);
  const slots = [];

  for (const slotKey of [...allSlotKeys].sort()) {
    const activeInstances = activeBySlot.get(slotKey) || [];
    const variants = vaultBySlot.get(slotKey) || [];
    const primaryActive = activeInstances[0] || null;
    const primaryVariant = variants[0] || null;
    const isSelf = activeInstances.some((a) => a.isSelf) || samePluginName(slotKey, PLUGIN_ID);

    // Match active tracking record if present
    const trackedActiveVariant = primaryActive
      ? variants.find((v) => v.state === 'active' && v.activeDir === primaryActive.dir) || null
      : null;

    const offlineVariants = variants.filter((v) => v.hasPayload && v.state !== 'active');
    const displayName = primaryActive?.displayName || primaryVariant?.displayName || slotKey;
    const pluginName = primaryActive?.name || primaryVariant?.pluginName || slotKey;
    const slotConflictItems = conflicts.items.filter((c) => {
      if (c.id === `duplicate-plugin-name:${slotKey}`) return true;
      return activeInstances.some((act) => (c.paths || []).some((p) => p === act.path || p.startsWith(`${act.path}\\`) || p.startsWith(`${act.path}/`)));
    });

    slots.push({
      slotKey,
      pluginName,
      displayName,
      isSelf,
      activeCount: activeInstances.length,
      hasDuplicateActiveConflict: activeInstances.length > 1,
      activeInstances,
      primaryActive,
      trackedActiveVariantId: trackedActiveVariant?.variantId || '',
      variants: variants.map((v) => {
        const isOrphanActive =
          v.state === 'active' &&
          !v.hasPayload &&
          (!v.activeDir || !existsSync(join(activeScan.pluginsDir, v.activeDir, 'plugin.json')));
        return {
          variantId: v.variantId,
          slotKey: v.slotKey,
          pluginName: v.pluginName,
          displayName: v.displayName,
          version: v.version,
          description: v.description,
          author: v.author,
          repository: v.repository,
          originalDir: v.originalDir,
          activeDir: v.activeDir,
          state: v.state,
          hasPayload: v.hasPayload,
          isOrphanActive,
          label: v.label,
          note: v.note,
          source: v.source,
          origin: v.origin,
          capabilities: v.capabilities,
          skills: v.skills,
          agents: v.agents,
          mcpServerKeys: v.mcpServerKeys,
          fingerprint: v.fingerprint,
          fileCount: v.fileCount,
          totalBytes: v.totalBytes,
          createdAt: v.createdAt,
          updatedAt: v.updatedAt,
          lastActivatedAt: v.lastActivatedAt,
        };
      }),
      offlineVariantCount: offlineVariants.length,
      totalVariants: variants.length,
      hasConflict: slotConflictItems.length > 0,
      conflictSeverity: slotConflictItems.some((c) => c.severity === 'critical')
        ? 'critical'
        : slotConflictItems.some((c) => c.severity === 'warning')
          ? 'warning'
          : slotConflictItems.length > 0
            ? 'info'
            : '',
    });
  }

  slots.sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? 1 : -1;
    if (a.hasDuplicateActiveConflict !== b.hasDuplicateActiveConflict) return a.hasDuplicateActiveConflict ? -1 : 1;
    const multiA = a.offlineVariantCount > 0 ? 1 : 0;
    const multiB = b.offlineVariantCount > 0 ? 1 : 0;
    if (multiA !== multiB) return multiB - multiA;
    if ((a.activeCount > 0) !== (b.activeCount > 0)) return a.activeCount > 0 ? -1 : 1;
    return String(a.displayName).localeCompare(String(b.displayName));
  });

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    paths: {
      controlDir: resolvedControlDir,
      vaultDir: resolvedVaultDir,
      configDir: activeScan.configDir,
      pluginsDir: activeScan.pluginsDir,
      agyMarketDisabledDir: agyMarketParked.disabledDir,
    },
    settings,
    summary: {
      totalSlots: slots.length,
      activePlugins: activeScan.installed.length,
      multiVariantSlots: slots.filter((s) => s.offlineVariantCount > 0 && s.activeCount > 0).length,
      offlineVariantsTotal: slots.reduce((acc, s) => acc + s.offlineVariantCount, 0),
      conflictsCritical: conflicts.summary.critical,
      conflictsWarning: conflicts.summary.warning,
      conflictsTotal: conflicts.summary.total,
      retiredBinariesCount: retiredList.length,
      profilesCount: profiles.length,
    },
    slots,
    conflicts,
    profiles,
    agyMarketParked: agyMarketParked.items,
    retiredBinariesCount: retiredList.length,
    pendingJournal,
  };
}

function withVaultLock(controlDir, fn) {
  const lockPath = join(resolve(controlDir), 'vault.lock');
  const release = acquireMutex(lockPath);
  try {
    return fn();
  } finally {
    release();
  }
}

function parkSingleActiveDirInternal({
  activeDirName,
  label = '',
  note = '',
  source = 'park',
  controlDir,
  configDir,
  pluginsDir,
  vaultDir,
}) {
  const safeDir = assertSafeSegment(activeDirName, 'ERR_INVALID_PLUGIN_DIR');
  const activePath = join(pluginsDir, safeDir);
  if (!existsSync(join(activePath, 'plugin.json'))) {
    throw new Error(`ERR_PLUGIN_NOT_FOUND: 插件目录不存在 "${safeDir}"`);
  }
  const linkInfo = isDirectorySymlinkOrJunction(pluginsDir, safeDir);
  const inspected = inspectSinglePluginDir(activePath, safeDir, {
    isSymlink: linkInfo.isSymlink,
    realPath: linkInfo.realPath,
  });
  if (!inspected) {
    throw new Error(`ERR_INVALID_PLUGIN: 无法解析 plugin.json (${safeDir})`);
  }
  if (inspected.isSelf) {
    throw new Error('ERR_CANNOT_PARK_SELF: agy-vault 自身不能移入离线停用库，仅支持只读快照备份或导出。');
  }

  const slotKey = inspected.slotKey;
  const sPath = slotDir(vaultDir, slotKey);
  mkdirSync(sPath, { recursive: true });

  const fp = computeDirFingerprint(activePath, { exactSha256: true });
  const existingVariants = listAllVaultVariants(vaultDir).get(slotKey) || [];
  const matchingActiveTracker = existingVariants.find(
    (v) => v.state === 'active' && !v.hasPayload && v.activeDir === safeDir,
  );

  // If the tracked active variant exists and wasn't modified locally (or has same fingerprint), park back into its own variant slot
  if (matchingActiveTracker && matchingActiveTracker.fingerprint === fp.sha256) {
    const moveRes = moveDirLockSafe(activePath, matchingActiveTracker.payloadDir, controlDir, linkInfo);
    const updatedMeta = buildMetaFromPluginDir(matchingActiveTracker.payloadDir, {
      variantId: matchingActiveTracker.variantId,
      slotKey,
      originalDir: matchingActiveTracker.originalDir || safeDir,
      state: 'parked',
      label: label || matchingActiveTracker.label,
      note: note || matchingActiveTracker.note,
      source: matchingActiveTracker.source || source,
      activeDir: '',
      createdAt: matchingActiveTracker.createdAt,
      lastActivatedAt: matchingActiveTracker.lastActivatedAt,
    });
    writeVariantMeta(matchingActiveTracker.variantPath, updatedMeta);
    return { variant: updatedMeta, moveRes };
  }

  // Otherwise create a brand new parked variant (preserving any local edits safely!)
  if (matchingActiveTracker) {
    // Convert stale tracker into a retired marker or remove tracker without payload
    safeRemoveDirBestEffort(matchingActiveTracker.variantPath);
  }

  const variantId = generateVariantId(`v${inspected.version || '0'}`);
  const vPath = variantDir(vaultDir, slotKey, variantId);
  const payloadDir = join(vPath, 'payload');
  mkdirSync(vPath, { recursive: true });

  const moveRes = moveDirLockSafe(activePath, payloadDir, controlDir, linkInfo);
  const autoLabel =
    label ||
    (matchingActiveTracker
      ? `${inspected.displayName} v${inspected.version} (本地修改备份)`
      : `${inspected.displayName} v${inspected.version} (${safeDir})`);

  const meta = buildMetaFromPluginDir(payloadDir, {
    variantId,
    slotKey,
    originalDir: safeDir,
    state: 'parked',
    label: autoLabel,
    note,
    source: matchingActiveTracker ? 'local-modified-backup' : source,
    activeDir: '',
  });
  writeVariantMeta(vPath, meta);
  return { variant: meta, moveRes };
}

export function parkPlugin({
  dir,
  label = '',
  note = '',
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  return withVaultLock(resolvedControlDir, () => {
    sweepRetiredBinaries(resolvedControlDir, pluginsDir);
    const { variant, moveRes } = parkSingleActiveDirInternal({
      activeDirName: dir,
      label,
      note,
      source: 'manual-park',
      controlDir: resolvedControlDir,
      configDir: resolvedConfigDir,
      pluginsDir,
      vaultDir,
    });
    const activation = classifyActivationRequirement(variant.capabilities, {
      action: 'park',
      retiredBinaries: moveRes.retiredBinaries,
      lockedOnDisable: moveRes.locked,
    });
    return { ok: true, variant, moveRes, activation };
  });
}

export function snapshotPlugin({
  dir,
  label = '',
  note = '',
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const safeDir = assertSafeSegment(dir, 'ERR_INVALID_PLUGIN_DIR');

  return withVaultLock(resolvedControlDir, () => {
    const activePath = join(pluginsDir, safeDir);
    if (!existsSync(join(activePath, 'plugin.json'))) {
      throw new Error(`ERR_PLUGIN_NOT_FOUND: 插件目录不存在 "${safeDir}"`);
    }
    const inspected = inspectSinglePluginDir(activePath, safeDir);
    const variantId = generateVariantId(`snap-v${inspected.version || '0'}`);
    const vPath = variantDir(vaultDir, inspected.slotKey, variantId);
    const payloadDir = join(vPath, 'payload');
    copyTreeClean(activePath, payloadDir);

    const meta = buildMetaFromPluginDir(payloadDir, {
      variantId,
      slotKey: inspected.slotKey,
      originalDir: safeDir,
      state: 'snapshot',
      label: label || `${inspected.displayName} v${inspected.version} (快照)`,
      note,
      source: 'snapshot',
      activeDir: '',
    });
    writeVariantMeta(vPath, meta);
    return { ok: true, variant: meta };
  });
}

export function switchVariant({
  slotKey: rawSlotKey,
  variantId,
  targetDir = '',
  keepDirName = true,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const slotKey = normalizeSlotKey(rawSlotKey);
  const safeVariantId = assertSafeSegment(variantId, 'ERR_INVALID_VARIANT');

  if (samePluginName(slotKey, PLUGIN_ID)) {
    throw new Error('ERR_CANNOT_SWITCH_SELF: 不支持对 agy-vault 自身执行目录切换。');
  }

  return withVaultLock(resolvedControlDir, () => {
    sweepRetiredBinaries(resolvedControlDir, pluginsDir);
    mkdirSync(pluginsDir, { recursive: true });

    const vPath = variantDir(vaultDir, slotKey, safeVariantId);
    const targetMeta = readVariantMeta(vPath);
    if (!targetMeta) {
      throw new Error(`ERR_VARIANT_NOT_FOUND: 找不到目标变体 ${slotKey}/${safeVariantId}`);
    }

    const activeScan = scanActivePlugins({ configDir: resolvedConfigDir, pluginsDir });
    const currentActives = activeScan.installed.filter((p) => p.slotKey === slotKey);

    // If target is already the sole active variant in plugins/, nothing to swap
    if (
      targetMeta.state === 'active' &&
      currentActives.length === 1 &&
      currentActives[0].dir === targetMeta.activeDir
    ) {
      return {
        ok: true,
        alreadyActive: true,
        activeDir: currentActives[0].dir,
        variant: targetMeta,
        parkedVariants: [],
        retiredBinaries: [],
        activation: currentActives[0].activation,
      };
    }

    const payloadDir = join(vPath, 'payload');
    if (!existsSync(join(payloadDir, 'plugin.json'))) {
      throw new Error(`ERR_VARIANT_PAYLOAD_MISSING: 变体 ${safeVariantId} 缺少离线文件 payload`);
    }

    const preferredDir =
      (targetDir && assertSafeSegment(targetDir, 'ERR_INVALID_TARGET_DIR')) ||
      (keepDirName && currentActives[0]?.dir) ||
      targetMeta.originalDir ||
      slotKey;
    const destPath = join(pluginsDir, preferredDir);

    // Pre-validate destination directory before parking current active instances
    const activeDirSet = new Set(
      currentActives.map((a) => (process.platform === 'win32' ? a.dir.toLowerCase() : a.dir)),
    );
    const preferredKey = process.platform === 'win32' ? preferredDir.toLowerCase() : preferredDir;
    const retiredSetPre = new Set(readRetiredList(resolvedControlDir).map((p) => resolve(p)));
    const destExistsPre = Boolean(lstatSync(destPath, { throwIfNoEntry: false }));
    if (destExistsPre && !activeDirSet.has(preferredKey) && !isRetiredRemnantTree(destPath, retiredSetPre)) {
      throw new Error(`ERR_TARGET_DIR_EXISTS: 目标激活目录 "${preferredDir}" 已被其他插件或目录占用`);
    }

    const jp = getJournalPath(resolvedControlDir);
    const startedAt = new Date().toISOString();
    writeJsonAtomic(jp, {
      op: 'switch-variant',
      slotKey,
      variantId: safeVariantId,
      preferredDir,
      activeDirs: currentActives.map((a) => a.dir),
      parkedVariantIds: [],
      phase: 'parking',
      startedAt,
    });

    const parkedVariants = [];
    const retiredBinaries = [];
    let hadLocks = false;

    for (const act of currentActives) {
      const res = parkSingleActiveDirInternal({
        activeDirName: act.dir,
        source: 'switch-auto-park',
        controlDir: resolvedControlDir,
        configDir: resolvedConfigDir,
        pluginsDir,
        vaultDir,
      });
      parkedVariants.push(res.variant);
      if (res.moveRes.retiredBinaries.length > 0) retiredBinaries.push(...res.moveRes.retiredBinaries);
      if (res.moveRes.locked) hadLocks = true;
    }

    writeJsonAtomic(jp, {
      op: 'switch-variant',
      slotKey,
      variantId: safeVariantId,
      preferredDir,
      activeDirs: currentActives.map((a) => a.dir),
      parkedVariantIds: parkedVariants.map((v) => v.variantId),
      phase: 'activating',
      startedAt,
    });

    let activateMoveRes = { retiredBinaries: [], locked: false };
    let activatedVariantMeta;

    try {
      if (targetMeta.state === 'snapshot') {
        // Snapshot remains preserved in Vault; copy to active plugins/ and record an active tracker
        const siblingStage = join(pluginsDir, `.vault-stage-${randomUUID()}`);
        try {
          copyTreeClean(payloadDir, siblingStage);
          const retiredSet = new Set(readRetiredList(resolvedControlDir).map((p) => resolve(p)));
          const dstExists = Boolean(lstatSync(destPath, { throwIfNoEntry: false }));
          if (dstExists) {
            if (!isRetiredRemnantTree(destPath, retiredSet)) {
              throw new Error(`ERR_TARGET_DIR_EXISTS: 目标激活目录 "${preferredDir}" 已被占用`);
            }
            copyTreeClean(siblingStage, destPath);
          } else {
            withLockRetrySync(() => renameSync(siblingStage, destPath));
          }
        } finally {
          safeRemoveDirBestEffort(siblingStage);
        }

        const activeTrackerId = generateVariantId(`active-v${targetMeta.version || '0'}`);
        const activeTrackerPath = variantDir(vaultDir, slotKey, activeTrackerId);
        mkdirSync(activeTrackerPath, { recursive: true });
        activatedVariantMeta = buildMetaFromPluginDir(destPath, {
          variantId: activeTrackerId,
          slotKey,
          originalDir: preferredDir,
          state: 'active',
          label: targetMeta.label.replace(/\s*\(快照\)$/, ''),
          note: targetMeta.note,
          source: `snapshot:${safeVariantId}`,
          activeDir: preferredDir,
          lastActivatedAt: new Date().toISOString(),
        });
        writeVariantMeta(activeTrackerPath, activatedVariantMeta);
      } else {
        // Hard-move parked variant payload -> plugins/<preferredDir>
        activateMoveRes = moveDirLockSafe(payloadDir, destPath, resolvedControlDir);
        if (activateMoveRes.retiredBinaries.length > 0) retiredBinaries.push(...activateMoveRes.retiredBinaries);
        if (activateMoveRes.locked) hadLocks = true;

        activatedVariantMeta = buildMetaFromPluginDir(destPath, {
          variantId: safeVariantId,
          slotKey,
          originalDir: targetMeta.originalDir || preferredDir,
          state: 'active',
          label: targetMeta.label,
          note: targetMeta.note,
          source: targetMeta.source,
          activeDir: preferredDir,
          createdAt: targetMeta.createdAt,
          lastActivatedAt: new Date().toISOString(),
        });
        writeVariantMeta(vPath, activatedVariantMeta);
      }
    } catch (actErr) {
      // Best-effort rollback of first parked variant back to its original active directory
      let rolledBack = false;
      if (parkedVariants.length > 0 && currentActives.length > 0) {
        const prevVar = parkedVariants[0];
        const prevDirName = currentActives[0].dir;
        const prevVariantPath = variantDir(vaultDir, slotKey, prevVar.variantId);
        const prevPayloadDir = join(prevVariantPath, 'payload');
        const rollbackDest = join(pluginsDir, prevDirName);
        const rollbackRetiredSet = new Set(readRetiredList(resolvedControlDir).map((p) => resolve(p)));
        const dstOccupied = Boolean(lstatSync(rollbackDest, { throwIfNoEntry: false }));
        if (
          existsSync(join(prevPayloadDir, 'plugin.json')) &&
          (!dstOccupied || isRetiredRemnantTree(rollbackDest, rollbackRetiredSet))
        ) {
          try {
            moveDirLockSafe(prevPayloadDir, rollbackDest, resolvedControlDir);
            const restoredMeta = buildMetaFromPluginDir(rollbackDest, {
              variantId: prevVar.variantId,
              slotKey,
              originalDir: prevVar.originalDir || prevDirName,
              state: 'active',
              label: prevVar.label,
              note: prevVar.note,
              source: prevVar.source,
              activeDir: prevDirName,
              createdAt: prevVar.createdAt,
              lastActivatedAt: new Date().toISOString(),
            });
            writeVariantMeta(prevVariantPath, restoredMeta);
            rolledBack = true;
          } catch (rbErr) {
            writeJsonAtomic(jp, {
              op: 'switch-variant',
              slotKey,
              variantId: safeVariantId,
              preferredDir,
              activeDirs: currentActives.map((a) => a.dir),
              parkedVariantIds: parkedVariants.map((v) => v.variantId),
              phase: 'rollback-failed',
              error: rbErr?.message || String(rbErr),
              startedAt,
            });
          }
        }
      }
      if (rolledBack) rmSync(jp, { force: true });
      throw actErr;
    }

    rmSync(jp, { force: true });

    const activation = classifyActivationRequirement(activatedVariantMeta.capabilities, {
      action: 'switch',
      retiredBinaries,
      lockedOnDisable: hadLocks,
    });

    return {
      ok: true,
      alreadyActive: false,
      slotKey,
      activeDir: preferredDir,
      variant: activatedVariantMeta,
      parkedVariants,
      retiredBinaries: [...new Set(retiredBinaries)],
      activation,
    };
  });
}

function importPreparedDirInternal({
  bundleRootDir,
  suggestedDirName,
  label = '',
  note = '',
  source = 'import',
  activateNow = false,
  controlDir,
  configDir,
  pluginsDir,
  vaultDir,
}) {
  const manifestPath = join(bundleRootDir, 'plugin.json');
  const dotManifestPath = join(bundleRootDir, '.antigravity-plugin', 'plugin.json');
  let rawManifest = null;
  if (existsSync(manifestPath)) {
    rawManifest = parseJsonc(readFileSync(manifestPath, 'utf8'));
  } else if (existsSync(dotManifestPath)) {
    rawManifest = parseJsonc(readFileSync(dotManifestPath, 'utf8'));
  } else {
    throw new Error('ERR_MISSING_PLUGIN_MANIFEST: 未找到 plugin.json');
  }

  const pluginName = String(rawManifest?.name || suggestedDirName || 'imported-plugin').trim();
  const slotKey = normalizeSlotKey(pluginName);
  const originalDir = assertSafeSegment(suggestedDirName || slotKey, 'ERR_INVALID_DIR');
  const variantId = generateVariantId(`import-v${rawManifest?.version || '0'}`);
  const vPath = variantDir(vaultDir, slotKey, variantId);
  const payloadDir = join(vPath, 'payload');

  copyTreeClean(bundleRootDir, payloadDir, { excludeGit: true });
  if (!existsSync(join(payloadDir, 'plugin.json')) && existsSync(join(payloadDir, '.antigravity-plugin', 'plugin.json'))) {
    const clean = sanitizeNativePluginManifest(rawManifest);
    delete clean.disabled;
    writeJsonAtomic(join(payloadDir, 'plugin.json'), clean);
  }

  const meta = buildMetaFromPluginDir(payloadDir, {
    variantId,
    slotKey,
    originalDir,
    state: 'parked',
    label: label || `${rawManifest?.displayName || rawManifest?.display_name || pluginName} v${rawManifest?.version || '0.0.0'}`,
    note,
    source,
    activeDir: '',
  });
  writeVariantMeta(vPath, meta);
  return { slotKey, variantId, meta };
}

export function importPluginFromFolder({
  sourcePath,
  label = '',
  note = '',
  activateNow = false,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const absSource = resolve(String(sourcePath || '').trim());
  if (!absSource || !existsSync(absSource) || !statSync(absSource).isDirectory()) {
    throw new Error(`ERR_INVALID_SOURCE_FOLDER: 文件夹不存在 "${sourcePath}"`);
  }
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  const imported = withVaultLock(resolvedControlDir, () =>
    importPreparedDirInternal({
      bundleRootDir: absSource,
      suggestedDirName: basename(absSource),
      label,
      note,
      source: 'folder-import',
      controlDir: resolvedControlDir,
      configDir: resolvedConfigDir,
      pluginsDir,
      vaultDir,
    }),
  );

  if (activateNow && !samePluginName(imported.slotKey, PLUGIN_ID)) {
    const switched = switchVariant({
      slotKey: imported.slotKey,
      variantId: imported.variantId,
      controlDir: resolvedControlDir,
      configDir: resolvedConfigDir,
      pluginsDir,
      vaultDir,
    });
    return { ok: true, imported: imported.meta, switched };
  }
  return { ok: true, imported: imported.meta, switched: null };
}

export function importPluginFromArchive({
  archivePath,
  originalFilename = '',
  label = '',
  note = '',
  activateNow = false,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  const stagingParent = join(resolvedControlDir, 'staging');
  mkdirSync(stagingParent, { recursive: true });
  const stageDir = mkdtempSync(join(stagingParent, 'archive-'));

  let imported;
  try {
    extractArchiveAuto(archivePath, stageDir, originalFilename || archivePath);
    const bundleRoot = locatePluginBundleRoot(stageDir);
    const fallbackDir = basename(originalFilename || archivePath)
      .replace(/\.(?:tar\.gz|tgz|zip)$/i, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-');

    imported = withVaultLock(resolvedControlDir, () =>
      importPreparedDirInternal({
        bundleRootDir: bundleRoot,
        suggestedDirName: basename(bundleRoot) !== basename(stageDir) ? basename(bundleRoot) : fallbackDir,
        label,
        note,
        source: 'archive-import',
        controlDir: resolvedControlDir,
        configDir: resolvedConfigDir,
        pluginsDir,
        vaultDir,
      }),
    );
  } finally {
    safeRemoveDirBestEffort(stageDir);
  }

  if (activateNow && !samePluginName(imported.slotKey, PLUGIN_ID)) {
    const switched = switchVariant({
      slotKey: imported.slotKey,
      variantId: imported.variantId,
      controlDir: resolvedControlDir,
      configDir: resolvedConfigDir,
      pluginsDir,
      vaultDir,
    });
    return { ok: true, imported: imported.meta, switched };
  }
  return { ok: true, imported: imported.meta, switched: null };
}

export function importFromAgyMarketParked({
  dir,
  agyMarketDisabledDir = '',
  activateNow = false,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const safeDir = assertSafeSegment(dir, 'ERR_INVALID_PLUGIN_DIR');
  const parkedScan = scanAgyMarketParkedReadOnly(agyMarketDisabledDir);
  const match = parkedScan.items.find((x) => x.dir === safeDir);
  if (!match) {
    throw new Error(`ERR_NOT_FOUND: agy-market 停用库中未找到 "${safeDir}"`);
  }
  return importPluginFromFolder({
    sourcePath: match.path,
    label: `${match.displayName} v${match.version} (从 agy-market 导入)`,
    activateNow,
    controlDir,
    configDir,
    pluginsDir: explicitPluginsDir,
    vaultDir: explicitVaultDir,
  });
}

export function exportVariantToTarGz({
  slotKey: rawSlotKey,
  variantId = '',
  activeDir = '',
  outDir = '',
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const slotKey = normalizeSlotKey(rawSlotKey);

  let sourceDir = '';
  let rootPrefix = slotKey;
  let ver = '0.0.0';

  if (activeDir) {
    const safeDir = assertSafeSegment(activeDir, 'ERR_INVALID_PLUGIN_DIR');
    sourceDir = join(pluginsDir, safeDir);
    rootPrefix = safeDir;
    const scanned = inspectSinglePluginDir(sourceDir, safeDir);
    if (!scanned) throw new Error(`ERR_PLUGIN_NOT_FOUND: 找不到激活插件 "${safeDir}"`);
    ver = scanned.version || ver;
  } else {
    const safeVar = assertSafeSegment(variantId, 'ERR_INVALID_VARIANT');
    const vPath = variantDir(vaultDir, slotKey, safeVar);
    const meta = readVariantMeta(vPath);
    if (!meta) throw new Error(`ERR_VARIANT_NOT_FOUND: 找不到变体 ${slotKey}/${safeVar}`);
    if (meta.state === 'active' && meta.activeDir && existsSync(join(pluginsDir, meta.activeDir, 'plugin.json'))) {
      sourceDir = join(pluginsDir, meta.activeDir);
      rootPrefix = meta.activeDir;
    } else {
      sourceDir = join(vPath, 'payload');
      rootPrefix = meta.originalDir || slotKey;
    }
    ver = meta.version || ver;
  }

  const destFolder = outDir ? resolve(outDir) : join(vaultDir, 'archives');
  mkdirSync(destFolder, { recursive: true });
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const filename = `${rootPrefix}-v${ver}-${ts}.tar.gz`;
  const outFile = join(destFolder, filename);
  const packed = packDirectoryToTarGz(sourceDir, outFile, { rootPrefix });
  writeFileSync(`${outFile}.sha256`, `${packed.sha256}  ${filename}\n`, 'utf8');
  return { ok: true, filename, ...packed };
}

export function batchBackupActivePlugins({
  mode = 'snapshot', // 'snapshot' | 'archive'
  includeSelf = false,
  label = '',
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  const active = scanActivePlugins({ configDir: resolvedConfigDir, pluginsDir }).installed.filter(
    (p) => includeSelf || !p.isSelf,
  );

  if (mode === 'snapshot') {
    const results = [];
    for (const p of active) {
      const snap = snapshotPlugin({
        dir: p.dir,
        label: label ? `${p.displayName} (${label})` : '',
        controlDir: resolvedControlDir,
        configDir: resolvedConfigDir,
        pluginsDir,
        vaultDir,
      });
      results.push(snap.variant);
    }
    return { ok: true, mode: 'snapshot', count: results.length, variants: results };
  }

  // Full offline archive bundle
  const stagingParent = join(resolvedControlDir, 'staging');
  mkdirSync(stagingParent, { recursive: true });
  const bundleStage = mkdtempSync(join(stagingParent, 'full-backup-'));
  try {
    const manifestEntries = [];
    for (const p of active) {
      const dst = join(bundleStage, 'plugins', p.dir);
      copyTreeClean(p.path, dst, { excludeGit: true });
      const fp = computeDirFingerprint(dst, { exactSha256: true });
      manifestEntries.push({
        dir: p.dir,
        slotKey: p.slotKey,
        name: p.name,
        displayName: p.displayName,
        version: p.version,
        sha256: fp.sha256,
        fileCount: fp.fileCount,
      });
    }
    writeJsonAtomic(join(bundleStage, 'backup-manifest.json'), {
      schemaVersion: 1,
      tool: PLUGIN_ID,
      createdAt: new Date().toISOString(),
      label: label || 'Full Plugins Backup',
      plugins: manifestEntries,
    });
    const archivesDir = join(vaultDir, 'archives');
    mkdirSync(archivesDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const filename = `agy-vault-full-backup-${ts}.tar.gz`;
    const outFile = join(archivesDir, filename);
    const packed = packDirectoryToTarGz(bundleStage, outFile);
    writeFileSync(`${outFile}.sha256`, `${packed.sha256}  ${filename}\n`, 'utf8');
    return { ok: true, mode: 'archive', count: manifestEntries.length, filename, plugins: manifestEntries, ...packed };
  } finally {
    safeRemoveDirBestEffort(bundleStage);
  }
}

export function importFullBackupBundle({
  archivePath,
  restoreActive = false,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  const stagingParent = join(resolvedControlDir, 'staging');
  mkdirSync(stagingParent, { recursive: true });
  const stageDir = mkdtempSync(join(stagingParent, 'restore-bundle-'));

  try {
    extractArchiveAuto(archivePath, stageDir, archivePath);
    const manifestPath = join(stageDir, 'backup-manifest.json');
    const pluginsRoot = join(stageDir, 'plugins');
    if (!existsSync(manifestPath) || !existsSync(pluginsRoot)) {
      throw new Error('ERR_INVALID_BACKUP_BUNDLE: 不是有效的 AGY Vault 全量备份包（缺少 backup-manifest.json）');
    }
    const bundleMeta = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const imported = [];
    const switched = [];

    for (const dirName of readdirSync(pluginsRoot).sort()) {
      const pDir = join(pluginsRoot, dirName);
      if (!statSync(pDir).isDirectory() || !existsSync(join(pDir, 'plugin.json'))) continue;
      const res = withVaultLock(resolvedControlDir, () =>
        importPreparedDirInternal({
          bundleRootDir: pDir,
          suggestedDirName: dirName,
          label: `${dirName} (备份包导入)`,
          source: 'full-backup-restore',
          controlDir: resolvedControlDir,
          configDir: resolvedConfigDir,
          pluginsDir,
          vaultDir,
        }),
      );
      imported.push(res.meta);
      if (restoreActive && !samePluginName(res.slotKey, PLUGIN_ID)) {
        const sw = switchVariant({
          slotKey: res.slotKey,
          variantId: res.variantId,
          targetDir: dirName,
          controlDir: resolvedControlDir,
          configDir: resolvedConfigDir,
          pluginsDir,
          vaultDir,
        });
        switched.push(sw);
      }
    }

    return { ok: true, bundleMeta, importedCount: imported.length, imported, switched };
  } finally {
    safeRemoveDirBestEffort(stageDir);
  }
}

export function updateVariantMeta({
  slotKey: rawSlotKey,
  variantId,
  label,
  note,
  originalDir,
  controlDir = resolveControlDir(),
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const slotKey = normalizeSlotKey(rawSlotKey);
  const safeVar = assertSafeSegment(variantId, 'ERR_INVALID_VARIANT');

  return withVaultLock(resolvedControlDir, () => {
    const vPath = variantDir(vaultDir, slotKey, safeVar);
    const meta = readVariantMeta(vPath);
    if (!meta) throw new Error(`ERR_VARIANT_NOT_FOUND: 找不到变体 ${slotKey}/${safeVar}`);
    const next = {
      ...meta,
      ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}),
      ...(typeof note === 'string' ? { note } : {}),
      ...(typeof originalDir === 'string' && originalDir.trim()
        ? { originalDir: assertSafeSegment(originalDir.trim(), 'ERR_INVALID_DIR') }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    writeVariantMeta(vPath, next);
    return { ok: true, variant: next };
  });
}

export function deleteVariant({
  slotKey: rawSlotKey,
  variantId,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const slotKey = normalizeSlotKey(rawSlotKey);
  const safeVar = assertSafeSegment(variantId, 'ERR_INVALID_VARIANT');

  return withVaultLock(resolvedControlDir, () => {
    const vPath = variantDir(vaultDir, slotKey, safeVar);
    const meta = readVariantMeta(vPath);
    if (!meta) throw new Error(`ERR_VARIANT_NOT_FOUND: 找不到变体 ${slotKey}/${safeVar}`);
    const activeOnDisk = Boolean(meta.activeDir && existsSync(join(pluginsDir, meta.activeDir, 'plugin.json')));
    if (meta.state === 'active' && activeOnDisk) {
      throw new Error('ERR_CANNOT_DELETE_ACTIVE_TRACKER: 请先将该激活插件移入离线库后再删除。');
    }
    safeRemoveDirBestEffort(vPath);
    const sPath = slotDir(vaultDir, slotKey);
    if (existsSync(sPath) && readdirSync(sPath).length === 0) {
      rmSync(sPath, { recursive: true, force: true });
    }
    return { ok: true, slotKey, variantId: safeVar };
  });
}

function listRelativeFileHashes(rootDir) {
  const map = new Map();
  function walk(cur, prefix) {
    for (const name of readdirSync(cur).sort()) {
      if (RETIRED_BINARY_RE.test(name)) continue;
      const full = join(cur, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) walk(full, rel);
      else if (lst.isFile()) {
        const buf = readFileSync(full);
        map.set(rel, {
          size: lst.size,
          sha256: createHash('sha256').update(buf).digest('hex'),
        });
      }
    }
  }
  if (existsSync(rootDir)) walk(rootDir, '');
  return map;
}

function resolveDiffTarget({ slotKey, ref, vaultDir, pluginsDir }) {
  if (typeof ref === 'string' && ref.startsWith('active:')) {
    const dirName = assertSafeSegment(ref.slice(7), 'ERR_INVALID_PLUGIN_DIR');
    const dirPath = join(pluginsDir, dirName);
    const scanned = inspectSinglePluginDir(dirPath, dirName);
    if (!scanned) throw new Error(`ERR_PLUGIN_NOT_FOUND: 找不到激活目录 "${dirName}"`);
    return { ref, label: `当前激活 (${dirName})`, dirPath, inspected: scanned };
  }
  const safeVar = assertSafeSegment(ref, 'ERR_INVALID_VARIANT');
  const vPath = variantDir(vaultDir, slotKey, safeVar);
  const meta = readVariantMeta(vPath);
  if (!meta) throw new Error(`ERR_VARIANT_NOT_FOUND: 找不到变体 ${slotKey}/${safeVar}`);
  const dirPath =
    meta.state === 'active' && meta.activeDir && existsSync(join(pluginsDir, meta.activeDir, 'plugin.json'))
      ? join(pluginsDir, meta.activeDir)
      : join(vPath, 'payload');
  const scanned = inspectSinglePluginDir(dirPath, meta.originalDir || slotKey);
  return { ref, label: meta.label || safeVar, dirPath, inspected: scanned, meta };
}

export function diffVariants({
  slotKey: rawSlotKey,
  leftRef,
  rightRef,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const slotKey = normalizeSlotKey(rawSlotKey);

  const left = resolveDiffTarget({ slotKey, ref: leftRef, vaultDir, pluginsDir });
  const right = resolveDiffTarget({ slotKey, ref: rightRef, vaultDir, pluginsDir });

  const leftFiles = listRelativeFileHashes(left.dirPath);
  const rightFiles = listRelativeFileHashes(right.dirPath);

  const added = [];
  const removed = [];
  const modified = [];
  let unchangedCount = 0;

  for (const [rel, rInfo] of rightFiles.entries()) {
    if (!leftFiles.has(rel)) {
      added.push({ path: rel, size: rInfo.size });
    } else if (leftFiles.get(rel).sha256 !== rInfo.sha256) {
      modified.push({ path: rel, leftSize: leftFiles.get(rel).size, rightSize: rInfo.size });
    } else {
      unchangedCount += 1;
    }
  }
  for (const [rel, lInfo] of leftFiles.entries()) {
    if (!rightFiles.has(rel)) {
      removed.push({ path: rel, size: lInfo.size });
    }
  }

  return {
    ok: true,
    slotKey,
    left: {
      ref: left.ref,
      label: left.label,
      version: left.inspected?.version || '',
      author: left.inspected?.author || '',
      description: left.inspected?.description || '',
      badges: left.inspected?.capabilities?.badges || [],
      skills: left.inspected?.skills?.map((s) => s.name) || [],
      mcpServerKeys: left.inspected?.mcpServerKeys || [],
    },
    right: {
      ref: right.ref,
      label: right.label,
      version: right.inspected?.version || '',
      author: right.inspected?.author || '',
      description: right.inspected?.description || '',
      badges: right.inspected?.capabilities?.badges || [],
      skills: right.inspected?.skills?.map((s) => s.name) || [],
      mcpServerKeys: right.inspected?.mcpServerKeys || [],
    },
    files: {
      added,
      removed,
      modified,
      unchangedCount,
    },
  };
}

function rewriteScopedInternalLinks(pluginDir, oldName, newName) {
  const rewrittenFiles = [];
  const oldEscaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sidecarRe = new RegExp(`sidecar://${oldEscaped}/`, 'g');
  const customRe = new RegExp(`customization://${oldEscaped}(?![a-zA-Z0-9_-])`, 'g');

  function walk(cur) {
    for (const entry of readdirSync(cur)) {
      const full = join(cur, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (entry === 'node_modules' || entry === '.git') continue;
        walk(full);
      } else if (st.isFile() && /\.md$/i.test(entry)) {
        const orig = readFileSync(full, 'utf8');
        const next = orig.replace(sidecarRe, `sidecar://${newName}/`).replace(customRe, `customization://${newName}`);
        if (next !== orig) {
          writeFileSync(full, next, 'utf8');
          rewrittenFiles.push(relative(pluginDir, full));
        }
      }
    }
  }
  walk(pluginDir);
  return rewrittenFiles;
}

export function fixConflict({
  type,
  targetDir,
  suggestedDir = '',
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const safeTarget = assertSafeSegment(targetDir, 'ERR_INVALID_PLUGIN_DIR');
  if (samePluginName(safeTarget, PLUGIN_ID)) {
    throw new Error('ERR_CANNOT_MODIFY_SELF: 不能对 agy-vault 自身执行冲突修改。');
  }
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  if (type === 'park-duplicate') {
    return parkPlugin({
      dir: safeTarget,
      label: `冲突自动移入 (${safeTarget})`,
      controlDir: resolvedControlDir,
      configDir: resolvedConfigDir,
      pluginsDir,
      vaultDir,
    });
  }

  return withVaultLock(resolvedControlDir, () => {
    const srcPath = join(pluginsDir, safeTarget);
    const linkInfo = isDirectorySymlinkOrJunction(pluginsDir, safeTarget);

    if (type === 'materialize-symlink') {
      if (!linkInfo.lstat) throw new Error(`ERR_PLUGIN_NOT_FOUND: 插件不存在 "${safeTarget}"`);
      if (!linkInfo.isSymlink) {
        return { ok: true, type, targetDir: safeTarget, materialized: false };
      }
      const stage = mkdtempSync(join(pluginsDir, '.vault-mat-'));
      try {
        copyTreeClean(linkInfo.realPath || srcPath, stage);
        removeSymlinkOrJunctionOnly(srcPath);
        withLockRetrySync(() => renameSync(stage, srcPath));
      } catch (err) {
        safeRemoveDirBestEffort(stage);
        throw err;
      }
      return { ok: true, type, targetDir: safeTarget, materialized: true };
    }

    if (type === 'isolate-rename') {
      if (!existsSync(join(srcPath, 'plugin.json'))) {
        throw new Error(`ERR_PLUGIN_NOT_FOUND: 插件不存在 "${safeTarget}"`);
      }
      const manifestPath = join(srcPath, 'plugin.json');
      const rawManifest = parseJsonc(readFileSync(manifestPath, 'utf8'));
      const oldName = String(rawManifest.name || safeTarget).trim();
      const newDir = suggestedDir
        ? assertSafeSegment(suggestedDir, 'ERR_INVALID_SUGGESTED_DIR')
        : `local--${normalizeSlotKey(oldName)}`;
      if (samePluginName(newDir, PLUGIN_ID)) {
        throw new Error('ERR_INVALID_SUGGESTED_DIR: 目标目录不能为 agy-vault');
      }
      const dstPath = join(pluginsDir, newDir);
      if (existsSync(dstPath)) {
        throw new Error(`ERR_TARGET_DIR_EXISTS: 目标目录 "${newDir}" 已存在`);
      }

      moveDirLockSafe(srcPath, dstPath, resolvedControlDir, linkInfo);
      const baseDisplay = String(rawManifest.displayName || rawManifest.display_name || oldName).trim();
      const distinctDisplay = baseDisplay.includes(newDir) ? baseDisplay : `${baseDisplay} (${newDir})`;
      const nextManifest = sanitizeNativePluginManifest({
        ...rawManifest,
        name: newDir,
        displayName: distinctDisplay,
      });
      writeJsonAtomic(join(dstPath, 'plugin.json'), nextManifest);
      const rewrittenFiles = rewriteScopedInternalLinks(dstPath, oldName, newDir);

      // Remove any orphaned active tracker under the old slot key so it does not linger
      const oldSlotKey = normalizeSlotKey(oldName);
      const oldVariants = listAllVaultVariants(vaultDir).get(oldSlotKey) || [];
      for (const v of oldVariants) {
        if (v.state === 'active' && !v.hasPayload && v.activeDir === safeTarget) {
          safeRemoveDirBestEffort(v.variantPath);
        }
      }

      return { ok: true, type, targetDir: safeTarget, newDir, rewrittenFiles };
    }

    throw new Error(`ERR_UNSUPPORTED_FIX_TYPE: 不支持的修复类型 "${type}"`);
  });
}

export function saveProfile({
  name,
  description = '',
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('ERR_INVALID_PROFILE_NAME: 请输入预设名称');
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  const state = getFullVaultState({
    controlDir: resolvedControlDir,
    configDir: resolvedConfigDir,
    pluginsDir,
    vaultDir,
  });

  const entries = [];
  for (const slot of state.slots) {
    if (slot.isSelf || !slot.primaryActive) continue;
    const act = slot.primaryActive;
    const fp = computeDirFingerprint(act.path, { exactSha256: true });
    let matchedVariantId = slot.trackedActiveVariantId || '';
    if (!matchedVariantId) {
      const byFp = slot.variants.find((v) => v.fingerprint === fp.sha256);
      if (byFp) matchedVariantId = byFp.variantId;
    }
    if (!matchedVariantId) {
      // Ensure a snapshot exists so the profile can always restore this exact version later!
      const snap = snapshotPlugin({
        dir: act.dir,
        label: `${act.displayName} v${act.version} (预设快照:${cleanName})`,
        controlDir: resolvedControlDir,
        configDir: resolvedConfigDir,
        pluginsDir,
        vaultDir,
      });
      matchedVariantId = snap.variant.variantId;
    }
    entries.push({
      slotKey: slot.slotKey,
      activeDir: act.dir,
      displayName: act.displayName,
      version: act.version,
      variantId: matchedVariantId,
      fingerprint: fp.sha256,
    });
  }

  const id = generateVariantId(cleanName);
  const profile = {
    id,
    name: cleanName,
    description: String(description || '').trim(),
    entries,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(join(vaultDir, 'profiles', `${id}.json`), profile);
  return { ok: true, profile };
}

export function applyProfile({
  profileId,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const safeId = assertSafeSegment(profileId, 'ERR_INVALID_PROFILE');
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);

  const pPath = join(vaultDir, 'profiles', `${safeId}.json`);
  if (!existsSync(pPath)) throw new Error(`ERR_PROFILE_NOT_FOUND: 预设 "${safeId}" 不存在`);
  const profile = JSON.parse(readFileSync(pPath, 'utf8'));

  const targetSlots = new Map();
  for (const e of profile.entries || []) targetSlots.set(e.slotKey, e);

  // 1. Park active plugins that are NOT in the target profile
  const currentActive = scanActivePlugins({ configDir: resolvedConfigDir, pluginsDir }).installed;
  const parked = [];
  for (const act of currentActive) {
    if (act.isSelf) continue;
    if (!targetSlots.has(act.slotKey)) {
      const res = parkPlugin({
        dir: act.dir,
        controlDir: resolvedControlDir,
        configDir: resolvedConfigDir,
        pluginsDir,
        vaultDir,
      });
      parked.push(res.variant);
    }
  }

  // 2. Switch/activate every entry in the target profile
  const activated = [];
  const missing = [];
  const vaultBySlot = listAllVaultVariants(vaultDir);
  for (const entry of profile.entries || []) {
    const slotVariants = vaultBySlot.get(entry.slotKey) || [];
    const exactVar =
      slotVariants.find((v) => v.variantId === entry.variantId) ||
      slotVariants.find((v) => v.fingerprint === entry.fingerprint && v.hasPayload) ||
      slotVariants.find((v) => v.state === 'active') ||
      null;
    if (!exactVar) {
      missing.push(entry);
      continue;
    }
    const sw = switchVariant({
      slotKey: entry.slotKey,
      variantId: exactVar.variantId,
      targetDir: entry.activeDir,
      controlDir: resolvedControlDir,
      configDir: resolvedConfigDir,
      pluginsDir,
      vaultDir,
    });
    activated.push(sw);
  }

  return { ok: true, profile, parked, activated, missing };
}

export function deleteProfile({
  profileId,
  controlDir = resolveControlDir(),
  vaultDir: explicitVaultDir = '',
} = {}) {
  const safeId = assertSafeSegment(profileId, 'ERR_INVALID_PROFILE');
  const resolvedControlDir = resolveControlDir(controlDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const pPath = join(vaultDir, 'profiles', `${safeId}.json`);
  if (!existsSync(pPath)) throw new Error(`ERR_PROFILE_NOT_FOUND: 预设 "${safeId}" 不存在`);
  rmSync(pPath, { force: true });
  return { ok: true, profileId: safeId };
}

export function getVariantReadme({
  slotKey: rawSlotKey,
  variantId = '',
  activeDir = '',
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir: explicitPluginsDir = '',
  vaultDir: explicitVaultDir = '',
} = {}) {
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const pluginsDir = resolvePluginsDir(resolvedConfigDir, explicitPluginsDir);
  const vaultDir = resolveVaultDir(resolvedControlDir, explicitVaultDir);
  const slotKey = normalizeSlotKey(rawSlotKey);

  let targetDir = '';
  if (activeDir) {
    targetDir = join(pluginsDir, assertSafeSegment(activeDir, 'ERR_INVALID_PLUGIN_DIR'));
  } else if (variantId) {
    const vPath = variantDir(vaultDir, slotKey, assertSafeSegment(variantId, 'ERR_INVALID_VARIANT'));
    const meta = readVariantMeta(vPath);
    targetDir =
      meta?.state === 'active' && meta.activeDir && existsSync(join(pluginsDir, meta.activeDir, 'plugin.json'))
        ? join(pluginsDir, meta.activeDir)
        : join(vPath, 'payload');
  }
  return targetDir ? readPluginReadmeExcerpt(targetDir) : { filename: '', content: '' };
}
