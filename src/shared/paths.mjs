// Filesystem path helpers, settings persistence, and junction-safe main-module detection (`src/shared/paths.mjs`).

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLUGIN_ID } from './constants.mjs';

export function assertSafeSegment(raw, errPrefix = 'ERR_INVALID_SEGMENT') {
  const safe = String(raw || '').trim();
  if (
    !safe ||
    safe === '.' ||
    safe === '..' ||
    safe.includes('/') ||
    safe.includes('\\') ||
    safe.includes('..') ||
    /[\x00-\x1f<>:"|?*]/.test(safe)
  ) {
    throw new Error(`${errPrefix}: Invalid path segment "${raw}"`);
  }
  return safe;
}

export function normalizeSlotKey(rawName) {
  const raw = String(rawName || '').trim().toLowerCase();
  const cleaned = raw.replace(/[\x00-\x1f<>:"/\\|?*]+/g, '-').replace(/^\.+|\.+$/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`ERR_INVALID_SLOT_KEY: Invalid plugin name "${rawName}"`);
  }
  return cleaned;
}

export function samePluginName(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

export function resolveAntigravityConfigDir(explicitConfigDir = '') {
  if (explicitConfigDir) return resolve(explicitConfigDir);
  if (process.env.ANTIGRAVITY_CONFIG_DIR) return resolve(process.env.ANTIGRAVITY_CONFIG_DIR);
  return join(homedir(), '.gemini', 'config');
}

export function resolvePluginsDir(explicitConfigDir = '', explicitPluginsDir = '') {
  if (explicitPluginsDir) return resolve(explicitPluginsDir);
  return join(resolveAntigravityConfigDir(explicitConfigDir), 'plugins');
}

export function resolveProjectsDir(explicitConfigDir = '') {
  return join(resolveAntigravityConfigDir(explicitConfigDir), 'projects');
}

export function resolvePluginsBackupRootDir(explicitDir = '') {
  if (explicitDir) return resolve(explicitDir);
  if (process.env.AGY_PLUGINS_BACKUP_DIR) return resolve(process.env.AGY_PLUGINS_BACKUP_DIR);
  return join(homedir(), '.gemini', 'plugins_backup');
}

export function resolveAntigravityRootDir(explicitRoot = '') {
  if (explicitRoot) return resolve(explicitRoot);
  if (process.env.ANTIGRAVITY_HOME_DIR) return resolve(process.env.ANTIGRAVITY_HOME_DIR);
  return join(homedir(), '.gemini', 'antigravity');
}

export function resolveAntigravityPluginDataDir(explicitRoot = '') {
  return join(resolveAntigravityRootDir(explicitRoot), 'plugin_data');
}

export function resolveControlDir(explicitControlDir = '') {
  if (explicitControlDir) return resolve(explicitControlDir);
  if (process.env.AGY_VAULT_DATA_DIR) return resolve(process.env.AGY_VAULT_DATA_DIR);
  return join(resolveAntigravityPluginDataDir(), PLUGIN_ID);
}

export function resolveDefaultVaultDir() {
  if (process.env.AGY_VAULT_BACKUP_DIR) return resolve(process.env.AGY_VAULT_BACKUP_DIR);
  return join(resolvePluginsBackupRootDir(), PLUGIN_ID);
}

export function resolveConvBackupsDir(explicitDir = '') {
  if (explicitDir) return resolve(explicitDir);
  if (process.env.AGY_CONV_BACKUP_DIR) return resolve(process.env.AGY_CONV_BACKUP_DIR);
  return join(resolvePluginsBackupRootDir(), 'agy-conv-migrator');
}

export function resolveLegacyControlDirs() {
  return [
    join(resolveAntigravityRootDir(), PLUGIN_ID),
  ];
}

export function resolveSidecarDataDir(explicitDir = '') {
  if (explicitDir) return resolve(explicitDir);
  return join(resolveAntigravityRootDir(), 'sidecar_data');
}

export function resolveBuiltinPluginsDir(explicitDir = '') {
  if (explicitDir) return resolve(explicitDir);
  return join(resolveAntigravityRootDir(), 'builtin', 'plugins');
}

export function resolveRuntimeDir(controlDir = resolveControlDir()) {
  return join(resolveControlDir(controlDir), 'runtime');
}

export function resolveLastMemoryReportPath(controlDir = resolveControlDir()) {
  return join(resolveRuntimeDir(controlDir), 'last-memory-report.json');
}

export function resolveByokMetaPath({ controlDir = resolveControlDir(), vaultDir = '' } = {}) {
  return join(resolveVaultDir(controlDir, vaultDir), 'byok-meta.json');
}

export function resolveLegacyByokMetaPaths() {
  return [
    join(resolveAntigravityPluginDataDir(), 'agy-byok-switcher', 'byok-meta.json'),
    join(resolveControlDir(), 'byok-meta.json'),
  ];
}

export function resolveAgyMarketDisabledDir() {
  if (process.env.AGY_MARKET_DATA_DIR) {
    return join(resolve(process.env.AGY_MARKET_DATA_DIR), 'disabled-plugins');
  }
  const home = homedir();
  const primary = join(home, '.gemini', 'antigravity', 'sidecar_data', 'agy-market', 'market_pane', 'data', 'disabled-plugins');
  if (existsSync(primary)) return primary;
  return join(home, '.gemini', 'sidecar_data', 'agy-market', 'market_pane', 'data', 'disabled-plugins');
}

export const DEFAULT_ANTIGRAVITY_LAUNCH_ARGS =
  '--remote-' + 'debugging-port=0 --remote-' + 'debugging-address=127.0.0.1';

export function defaultSettings() {
  return {
    vaultDir: resolveDefaultVaultDir(),
    language: 'zh',
    antigravityExePath: '',
    antigravityLaunchArgs: DEFAULT_ANTIGRAVITY_LAUNCH_ARGS,
    keepDirOnSameNameSwitch: true,
    excludeSelfFromBatchBackup: true,
  };
}

export function loadSettings(controlDir = resolveControlDir()) {
  const dir = resolve(controlDir);
  const defaults = defaultSettings();
  const settingsPath = join(dir, 'settings.json');
  if (!existsSync(settingsPath)) return defaults;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return defaults;
    return {
      vaultDir: typeof parsed.vaultDir === 'string' && parsed.vaultDir.trim() ? resolve(parsed.vaultDir.trim()) : defaults.vaultDir,
      language: parsed.language === 'en' ? 'en' : 'zh',
      antigravityExePath: typeof parsed.antigravityExePath === 'string' ? parsed.antigravityExePath.trim() : '',
      antigravityLaunchArgs:
        typeof parsed.antigravityLaunchArgs === 'string'
          ? parsed.antigravityLaunchArgs.trim()
          : defaults.antigravityLaunchArgs,
      keepDirOnSameNameSwitch: parsed.keepDirOnSameNameSwitch !== false,
      excludeSelfFromBatchBackup: parsed.excludeSelfFromBatchBackup !== false,
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(controlDir = resolveControlDir(), patch = {}) {
  const dir = resolve(controlDir);
  mkdirSync(dir, { recursive: true });
  const current = loadSettings(dir);
  const next = {
    ...current,
    ...(typeof patch.vaultDir === 'string' && patch.vaultDir.trim() ? { vaultDir: resolve(patch.vaultDir.trim()) } : {}),
    ...(patch.language === 'zh' || patch.language === 'en' ? { language: patch.language } : {}),
    ...(typeof patch.antigravityExePath === 'string' ? { antigravityExePath: patch.antigravityExePath.trim() } : {}),
    ...(typeof patch.antigravityLaunchArgs === 'string'
      ? { antigravityLaunchArgs: patch.antigravityLaunchArgs.trim() }
      : {}),
    ...(typeof patch.keepDirOnSameNameSwitch === 'boolean' ? { keepDirOnSameNameSwitch: patch.keepDirOnSameNameSwitch } : {}),
    ...(typeof patch.excludeSelfFromBatchBackup === 'boolean' ? { excludeSelfFromBatchBackup: patch.excludeSelfFromBatchBackup } : {}),
  };
  const settingsPath = join(dir, 'settings.json');
  const tmpPath = `${settingsPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, settingsPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
  return next;
}

export function resolveVaultDir(controlDir = resolveControlDir(), explicitVaultDir = '') {
  if (explicitVaultDir) return resolve(explicitVaultDir);
  return loadSettings(controlDir).vaultDir;
}

export function fileUriToLocalPath(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

export function toPlainWorkspaceUri(rawInput) {
  let uri = String(rawInput || '').trim();
  if (!uri) return '';
  if (uri.startsWith('file://')) {
    try {
      const localPath = fileURLToPath(uri);
      uri = pathToFileURL(resolve(localPath)).href;
    } catch {
      /* keep raw */
    }
  } else {
    uri = pathToFileURL(resolve(uri)).href;
  }
  uri = uri.replace(/^file:\/\/\/([A-Za-z])(?::|%3A)(\/|$)/, (_m, d, tail) => `file:///${d.toLowerCase()}:${tail || '/'}`);
  if (!/^file:\/\/\/[a-z]:\/$/.test(uri) && uri !== 'file:///') {
    uri = uri.replace(/\/+$/, '');
  }
  return uri;
}

export function toEncodedWorkspaceUri(rawInput) {
  const plain = toPlainWorkspaceUri(rawInput);
  if (!plain) return '';
  return plain.replace(/^file:\/\/\/([a-z]):(\/|$)/, (_m, d, tail) => `file:///${d}%3A${tail || '/'}`);
}

export function workspaceUriBasename(rawInput) {
  const plain = toPlainWorkspaceUri(rawInput);
  if (!plain) return '';
  const local = fileUriToLocalPath(plain);
  if (local) return basename(local) || local;
  try {
    const u = new URL(plain);
    const parts = u.pathname.split('/').filter(Boolean);
    return parts.at(-1) || '';
  } catch {
    return '';
  }
}

export function normalizeWorkspaceUri(rawInput) {
  return toPlainWorkspaceUri(rawInput);
}

export function normalizeWorkspaceUris(list = []) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : [list]) {
    const uri = toPlainWorkspaceUri(item);
    if (!uri) continue;
    const key = process.platform === 'win32' ? uri.toLowerCase() : uri;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(uri);
    }
  }
  return out;
}

export function isMainModule(metaUrl, argv1 = process.argv[1], { realpathFn = realpathSync, platform = process.platform } = {}) {
  if (!metaUrl || !argv1) return false;
  try {
    const resolvedArgv = resolve(argv1);
    if (metaUrl === pathToFileURL(resolvedArgv).href) return true;
    const metaPath = fileURLToPath(metaUrl);
    const norm = (p) => {
      const r = resolve(p);
      return platform === 'win32' ? r.toLowerCase() : r;
    };
    if (norm(metaPath) === norm(resolvedArgv)) return true;
    const toReal = (p) => {
      try {
        return typeof realpathFn.native === 'function' ? realpathFn.native(p) : realpathFn(p);
      } catch {
        return p;
      }
    };
    const realArgv = toReal(resolvedArgv);
    if (metaUrl === pathToFileURL(realArgv).href) return true;
    return norm(toReal(metaPath)) === norm(realArgv);
  } catch {
    return false;
  }
}
