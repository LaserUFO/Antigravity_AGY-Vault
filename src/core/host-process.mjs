// Antigravity Process Controller, Windows Launcher, Desktop Shortcut & Native Picker (`src/core/host-process.mjs`).

import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PLUGIN_ID, PLUGIN_VERSION } from '../shared/constants.mjs';
import { writeJsonAtomic } from '../shared/fs-lock.mjs';
import { parseJsonc } from '../shared/jsonc.mjs';
import {
  loadSettings,
  resolveControlDir,
  resolvePluginsDir,
  resolveRuntimeDir,
  samePluginName,
} from '../shared/paths.mjs';

const execFileAsync = promisify(execFile);
const lsPidOwnershipCache = new Map();

export function findNodeExecutable() {
  const execBase = basename(process.execPath || '').toLowerCase();
  if (execBase === 'node.exe' || execBase === 'node') {
    return { exePath: process.execPath, isElectronFallback: false };
  }

  const candidates = [];
  if (process.env.AGY_VAULT_NODE_EXE) candidates.push(resolve(process.env.AGY_VAULT_NODE_EXE));

  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['node.exe'], { encoding: 'utf8', timeout: 2500, windowsHide: true });
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    } catch {
      /* ignore */
    }
    if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'nodejs', 'node.exe'));
    if (process.env['ProgramFiles(x86)']) candidates.push(join(process.env['ProgramFiles(x86)'], 'nodejs', 'node.exe'));
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'));
    if (process.env.NVM_SYMLINK) candidates.push(join(process.env.NVM_SYMLINK, 'node.exe'));
  } else {
    try {
      const out = execFileSync('which', ['node'], { encoding: 'utf8', timeout: 2500 });
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    } catch {
      /* ignore */
    }
    candidates.push('/usr/local/bin/node', '/usr/bin/node');
  }

  for (const c of candidates) {
    if (c && existsSync(c)) {
      const b = basename(c).toLowerCase();
      if (b === 'node.exe' || b === 'node') {
        return { exePath: resolve(c), isElectronFallback: false };
      }
    }
  }

  return { exePath: process.execPath, isElectronFallback: true };
}

function buildNodeSpawnEnv(isElectronFallback) {
  const env = { ...process.env };
  if (isElectronFallback) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseTasklistPids(stdout, exeRegex) {
  const pids = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = exeRegex.exec(line.trim());
    if (m) pids.push(Number(m[1]));
  }
  return pids;
}

async function filterAntigravityOwnedLsPids(candidatePids) {
  if (!Array.isArray(candidatePids) || candidatePids.length === 0) return [];
  const activeSet = new Set(candidatePids);
  for (const cachedPid of lsPidOwnershipCache.keys()) {
    if (!activeSet.has(cachedPid)) lsPidOwnershipCache.delete(cachedPid);
  }

  const uncached = candidatePids.filter((pid) => !lsPidOwnershipCache.has(pid));
  if (uncached.length > 0) {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name='language_server.exe'\" | ForEach-Object { \"$($_.ProcessId)|$($_.ExecutablePath)\" }",
        ],
        { encoding: 'utf8', timeout: 4000, windowsHide: true },
      );
      const seenPaths = new Map();
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const idx = line.indexOf('|');
        if (idx === -1) continue;
        const pid = Number(line.slice(0, idx).trim());
        const exePath = line.slice(idx + 1).trim().toLowerCase();
        if (Number.isInteger(pid) && pid > 0) {
          seenPaths.set(pid, exePath.includes('antigravity'));
        }
      }
      for (const pid of uncached) {
        if (seenPaths.has(pid)) {
          lsPidOwnershipCache.set(pid, seenPaths.get(pid));
        }
      }
    } catch {
      return candidatePids;
    }
  }

  return candidatePids.filter((pid) => lsPidOwnershipCache.get(pid) === true);
}

export function findAntigravityExecutable(configuredPath = '') {
  const candidates = [];
  if (configuredPath) candidates.push(resolve(configuredPath));
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe'));
    }
    if (process.env.ProgramFiles) {
      candidates.push(join(process.env.ProgramFiles, 'Antigravity', 'Antigravity.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents/MacOS/Electron');
  } else {
    candidates.push('/usr/bin/antigravity', '/usr/local/bin/antigravity');
  }

  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return '';
}

let cachedAgyCliExe = '';

function isSafePluginDirName(dir) {
  return Boolean(dir) && !dir.startsWith('-') && dir !== '.' && dir !== '..' && !/[\\/\x00-\x1f\x7f]/.test(dir);
}

export function findAgyCliExecutable({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedAgyCliExe && existsSync(cachedAgyCliExe)) {
    return cachedAgyCliExe;
  }
  const isWin = process.platform === 'win32';
  const candidates = [
    process.env.AGY_CLI_EXE ? resolve(process.env.AGY_CLI_EXE) : '',
    ...(isWin
      ? [
          process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '',
          process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'bin', 'agy.exe') : '',
          process.env.USERPROFILE ? join(process.env.USERPROFILE, '.local', 'bin', 'agy.exe') : '',
        ]
      : [
          '/usr/local/bin/agy',
          '/usr/bin/agy',
          process.env.HOME ? join(process.env.HOME, '.local', 'bin', 'agy') : '',
        ]),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) {
      cachedAgyCliExe = resolve(c);
      return cachedAgyCliExe;
    }
  }
  try {
    const out = execFileSync(isWin ? 'where.exe' : 'which', [isWin ? 'agy.exe' : 'agy'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
    });
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && existsSync(trimmed)) {
        cachedAgyCliExe = resolve(trimmed);
        return cachedAgyCliExe;
      }
    }
  } catch {
    /* ignore */
  }
  return '';
}

export async function setNativePluginEnabled({ dirName = '', enabled } = {}) {
  const cleanDir = String(dirName || '').trim();
  if (!isSafePluginDirName(cleanDir)) {
    throw new Error('ERR_INVALID_PLUGIN_DIR: 非法的插件目录名');
  }
  if (typeof enabled !== 'boolean') {
    throw new Error('ERR_INVALID_ENABLED_FLAG: enabled 必须为布尔值');
  }

  const agyExe = findAgyCliExecutable();
  if (!agyExe) {
    throw new Error('ERR_AGY_CLI_NOT_FOUND: 未找到 agy CLI，请确认已安装 Antigravity CLI 并加入 PATH');
  }

  const subcmd = enabled ? 'enable' : 'disable';
  try {
    await execFileAsync(agyExe, ['plugin', subcmd, cleanDir], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    return { ok: true, dir: cleanDir, enabled };
  } catch (err) {
    const detail = String(err?.stderr || err?.stdout || err?.message || '未知错误').trim();
    throw new Error(`ERR_NATIVE_TOGGLE_FAILED: 执行 agy plugin ${subcmd} ${cleanDir} 失败：${detail}`);
  }
}

export async function toggleInstalledPluginNative({
  dir = '',
  enabled,
  configDir = '',
  pluginsDir = '',
  toggleFn = setNativePluginEnabled,
} = {}) {
  const cleanDir = String(dir || '').trim();
  if (!isSafePluginDirName(cleanDir) || typeof enabled !== 'boolean') {
    return {
      statusCode: 400,
      payload: { ok: false, error: 'ERR_INVALID_PARAMS: 需提供有效插件目录 dir 与布尔值 enabled' },
    };
  }
  const manifestPath = join(resolve(resolvePluginsDir(configDir, pluginsDir), cleanDir), 'plugin.json');
  if (!existsSync(manifestPath)) {
    return {
      statusCode: 404,
      payload: { ok: false, error: `ERR_PLUGIN_NOT_FOUND: 未在已安装目录中找到插件「${cleanDir}」` },
    };
  }
  let manifest = {};
  try {
    manifest = parseJsonc(readFileSync(manifestPath, 'utf8')) || {};
  } catch {
    manifest = {};
  }
  const manifestName = String(manifest.name || cleanDir).trim() || cleanDir;
  const isSelf = samePluginName(cleanDir, PLUGIN_ID) || samePluginName(manifestName, PLUGIN_ID);
  if (isSelf && !enabled) {
    return {
      statusCode: 400,
      payload: { ok: false, error: 'ERR_SELF_DISABLE_BLOCKED: 不能原生禁用 AGY Vault 自身' },
    };
  }
  await toggleFn({ dirName: cleanDir, enabled });
  return {
    statusCode: 200,
    payload: {
      ok: true,
      dir: cleanDir,
      enabled,
      manifestDisabledWarning: Boolean(enabled && manifest.disabled === true),
    },
  };
}

export function getAntigravityStatus({ controlDir = resolveControlDir() } = {}) {
  const settings = loadSettings(controlDir);
  const exePath = findAntigravityExecutable(settings.antigravityExePath);

  if (process.platform !== 'win32') {
    return {
      running: false,
      antigravityPids: [],
      languageServerPids: [],
      agyCliPids: [],
      cliRunning: false,
      totalCount: 0,
      exePath,
      platform: process.platform,
    };
  }

  const antigravityPids = [];
  const languageServerPids = [];
  const agyCliPids = [];

  try {
    const out = execFileSync(
      'tasklist',
      ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq Antigravity.exe'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    );
    for (const line of out.split(/\r?\n/)) {
      const m = /^"Antigravity\.exe","(\d+)"/i.exec(line.trim());
      if (m) antigravityPids.push(Number(m[1]));
    }
  } catch {
    /* ignore */
  }

  try {
    const out = execFileSync(
      'tasklist',
      ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq language_server.exe'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    );
    for (const line of out.split(/\r?\n/)) {
      const m = /^"language_server\.exe","(\d+)"/i.exec(line.trim());
      if (m) languageServerPids.push(Number(m[1]));
    }
  } catch {
    /* ignore */
  }

  try {
    const out = execFileSync(
      'tasklist',
      ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq agy.exe'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    );
    for (const line of out.split(/\r?\n/)) {
      const m = /^"agy\.exe","(\d+)"/i.exec(line.trim());
      if (m) agyCliPids.push(Number(m[1]));
    }
  } catch {
    /* ignore */
  }

  return {
    running: antigravityPids.length > 0 || languageServerPids.length > 0,
    antigravityPids,
    languageServerPids,
    agyCliPids,
    cliRunning: agyCliPids.length > 0,
    totalCount: antigravityPids.length + languageServerPids.length,
    exePath,
    platform: process.platform,
  };
}

export async function getAntigravityStatusAsync({ controlDir = resolveControlDir() } = {}) {
  const settings = loadSettings(controlDir);
  const exePath = findAntigravityExecutable(settings.antigravityExePath);

  if (process.platform !== 'win32') {
    return {
      running: false,
      antigravityPids: [],
      languageServerPids: [],
      agyCliPids: [],
      cliRunning: false,
      totalCount: 0,
      exePath,
      platform: process.platform,
    };
  }

  const [agyRes, lsRes, cliRes] = await Promise.allSettled([
    execFileAsync(
      'tasklist',
      ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq Antigravity.exe'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    ),
    execFileAsync(
      'tasklist',
      ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq language_server.exe'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    ),
    execFileAsync(
      'tasklist',
      ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq agy.exe'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    ),
  ]);

  let antigravityPids =
    agyRes.status === 'fulfilled'
      ? parseTasklistPids(agyRes.value.stdout, /^"Antigravity\.exe","(\d+)"/i)
      : [];
  let selfHostedInAntigravity = false;
  if (antigravityPids.includes(process.pid)) {
    selfHostedInAntigravity = true;
    antigravityPids = antigravityPids.filter((pid) => pid !== process.pid);
  }
  const rawLsPids =
    lsRes.status === 'fulfilled'
      ? parseTasklistPids(lsRes.value.stdout, /^"language_server\.exe","(\d+)"/i)
      : [];

  const languageServerPids =
    rawLsPids.length > 0 ? await filterAntigravityOwnedLsPids(rawLsPids) : [];
  const agyCliPids =
    cliRes.status === 'fulfilled'
      ? parseTasklistPids(cliRes.value.stdout, /^"agy\.exe","(\d+)"/i)
      : [];

  return {
    running: antigravityPids.length > 0 || languageServerPids.length > 0,
    antigravityPids,
    languageServerPids,
    agyCliPids,
    cliRunning: agyCliPids.length > 0,
    totalCount: antigravityPids.length + languageServerPids.length,
    exePath,
    platform: process.platform,
    selfHostedInAntigravity,
  };
}

export async function stopAntigravity({ graceMs = 2500, timeoutMs = 9000, controlDir = resolveControlDir() } = {}) {
  if (process.platform !== 'win32') {
    return { ok: true, stopped: true, status: await getAntigravityStatusAsync({ controlDir }) };
  }

  const before = await getAntigravityStatusAsync({ controlDir });
  if (!before.running) {
    return { ok: true, alreadyStopped: true, stopped: true, status: before };
  }

  // Step 1: Polite termination first so Chromium flushes state cleanly
  try {
    if (before.selfHostedInAntigravity) {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe'" | Where-Object { $_.ProcessId -ne ${process.pid} -and $_.CommandLine -notlike '*standalone-main.mjs*' -and $_.CommandLine -notlike '*restart-worker.mjs*' } | ForEach-Object { try { (Get-Process -Id $_.ProcessId -ErrorAction Stop).CloseMainWindow() | Out-Null } catch {} }`,
        ],
        { timeout: 3500, windowsHide: true },
      );
    } else {
      await execFileAsync('taskkill', ['/IM', 'Antigravity.exe'], { timeout: 3000, windowsHide: true });
    }
  } catch {
    /* ignore */
  }

  const graceEnd = Date.now() + graceMs;
  while (Date.now() < graceEnd) {
    await delay(300);
    const cur = await getAntigravityStatusAsync({ controlDir });
    if (!cur.running) {
      await delay(400);
      return { ok: true, graceful: true, stopped: true, status: await getAntigravityStatusAsync({ controlDir }) };
    }
  }

  // Step 2: Force terminate remaining Antigravity.exe and Antigravity-owned language_server.exe (never self-killing)
  try {
    const curBeforeForce = await getAntigravityStatusAsync({ controlDir });
    if (curBeforeForce.selfHostedInAntigravity || before.selfHostedInAntigravity) {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe'" | Where-Object { $_.ProcessId -ne ${process.pid} -and $_.CommandLine -notlike '*standalone-main.mjs*' -and $_.CommandLine -notlike '*restart-worker.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ],
        { timeout: 4500, windowsHide: true },
      );
    } else {
      await execFileAsync('taskkill', ['/F', '/T', '/IM', 'Antigravity.exe'], { timeout: 4000, windowsHide: true });
    }
  } catch {
    /* ignore */
  }
  try {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-Process -Name language_server -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*antigravity*' } | Stop-Process -Force -ErrorAction SilentlyContinue",
      ],
      { timeout: 4000, windowsHide: true },
    );
  } catch {
    /* ignore */
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await delay(350);
    const cur = await getAntigravityStatusAsync({ controlDir });
    if (!cur.running) {
      await delay(500);
      return { ok: true, forced: true, stopped: true, status: await getAntigravityStatusAsync({ controlDir }) };
    }
  }

  const finalStatus = await getAntigravityStatusAsync({ controlDir });
  return {
    ok: !finalStatus.running,
    stopped: !finalStatus.running,
    status: finalStatus,
    ...(finalStatus.running ? { error: 'ERR_STOP_TIMEOUT: 部分 Antigravity 进程尚未退出' } : {}),
  };
}

export function splitLaunchArgs(rawArgs = '') {
  const input = String(rawArgs || '').trim();
  if (!input) return [];
  const args = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(input)) !== null) {
    args.push(m[1] ?? m[2] ?? m[3]);
  }
  return args;
}

export function startAntigravity({ exePath = '', launchArgs, controlDir = resolveControlDir() } = {}) {
  const settings = loadSettings(controlDir);
  const resolvedExe = findAntigravityExecutable(exePath || settings.antigravityExePath);
  if (!resolvedExe) {
    throw new Error('ERR_EXE_NOT_FOUND: 未找到 Antigravity.exe，请在设置中指定可执行文件路径。');
  }
  const rawArgs = typeof launchArgs === 'string' ? launchArgs : settings.antigravityLaunchArgs;
  const args = Array.isArray(launchArgs) ? launchArgs.map(String) : splitLaunchArgs(rawArgs);
  const spawnEnv = { ...process.env };
  delete spawnEnv.ELECTRON_RUN_AS_NODE;

  const child = spawn(resolvedExe, args, {
    cwd: dirname(resolvedExe),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env: spawnEnv,
  });
  child.unref();
  return { ok: true, exePath: resolvedExe, args, pid: child.pid || 0 };
}

export function getConsoleRuntimeFile(controlDir = resolveControlDir()) {
  return join(resolveControlDir(controlDir), 'runtime', 'server.json');
}

export function getPendingExitFile(controlDir = resolveControlDir()) {
  return join(resolveControlDir(controlDir), 'runtime', 'pending-exit.json');
}

export function getPendingTabFile(controlDir = resolveControlDir()) {
  return join(resolveControlDir(controlDir), 'runtime', 'pending-open-tab.json');
}

const ALLOWED_CONSOLE_TABS = new Set(['slots', 'import', 'profiles', 'memory', 'conversations', 'byok', 'doctor']);

export function getLastRestartStatusPath(controlDir = resolveControlDir()) {
  return join(resolveRuntimeDir(controlDir), 'last-restart-status.json');
}

export function getPendingRestartJobPath(controlDir = resolveControlDir()) {
  return join(resolveRuntimeDir(controlDir), 'pending-restart-job.json');
}

export function readLastRestartStatus(controlDir = resolveControlDir()) {
  const file = getLastRestartStatusPath(controlDir);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeLastRestartStatus(controlDir = resolveControlDir(), statusObj) {
  writeJsonAtomic(getLastRestartStatusPath(controlDir), statusObj);
}

export async function dispatchRestartJob({
  controlDir = resolveControlDir(),
  vaultDir = '',
  configDir = '',
  pluginsDir = '',
  pluginRoot,
  kind = 'restart_only',
  payload = {},
  switcher = null,
  validatePluginSwitch = null,
  validatePluginPark = null,
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('ERR_PLATFORM_UNSUPPORTED: 自动重启执行器目前仅支持 Windows 平台');
  }
  const allowedKinds = new Set(['byok_switch', 'plugin_switch', 'plugin_park', 'restart_only']);
  if (!allowedKinds.has(kind)) {
    throw new Error(`ERR_INVALID_JOB_KIND: 不支持的重启任务类型 "${kind}"`);
  }

  const settings = loadSettings(controlDir);
  const exePath = findAntigravityExecutable(settings.antigravityExePath);
  if (!exePath) {
    throw new Error('ERR_EXE_NOT_FOUND: 未找到 Antigravity.exe，无法自动重启');
  }

  let autoArchivedSlot = null;
  const cleanPayload = { ...(payload && typeof payload === 'object' ? payload : {}) };

  if (kind === 'byok_switch') {
    const mode = String(cleanPayload.mode || '');
    const slotId = String(cleanPayload.slotId || '');
    if (mode !== 'account' && mode !== 'api_key') {
      throw new Error('ERR_INVALID_MODE: BYOK 切换 mode 必须为 account 或 api_key');
    }
    if (switcher) {
      const preState = await switcher.getState();
      if (mode === 'api_key') {
        const targetSlot = (preState.slots || []).find((s) => s.slotId === slotId);
        if (!targetSlot) {
          throw new Error(`ERR_SLOT_NOT_FOUND: 未找到目标 API Key 槽位 "${slotId}"`);
        }
      }
      const backup = await switcher.ensureActiveBackedUp();
      autoArchivedSlot = backup.autoArchivedSlot || null;
    }
  } else if (kind === 'plugin_switch') {
    const slotKey = String(cleanPayload.slotKey || '').trim().toLowerCase();
    const variantId = String(cleanPayload.variantId || '').trim();
    if (!slotKey || !variantId) {
      throw new Error('ERR_INVALID_PLUGIN_SWITCH: 缺少 slotKey 或 variantId');
    }
    if (slotKey === PLUGIN_ID) {
      throw new Error('ERR_SELF_SWITCH_BLOCKED: 不能通过自动重启切换 AGY Vault 自身');
    }
    if (typeof validatePluginSwitch === 'function') {
      const info = await Promise.resolve(validatePluginSwitch({ slotKey, variantId }));
      if (info?.pluginDisplayName) cleanPayload.pluginDisplayName = info.pluginDisplayName;
      if (info?.variantLabel) cleanPayload.variantLabel = info.variantLabel;
      if (info?.variantVersion) cleanPayload.variantVersion = info.variantVersion;
    }
  } else if (kind === 'plugin_park') {
    const dir = String(cleanPayload.dir || '').trim();
    if (!dir) {
      throw new Error('ERR_INVALID_PLUGIN_PARK: 缺少插件目录名 dir');
    }
    if (dir.toLowerCase() === PLUGIN_ID) {
      throw new Error('ERR_SELF_PARK_BLOCKED: 不能通过自动重启停用 AGY Vault 自身');
    }
    if (typeof validatePluginPark === 'function') {
      const info = await Promise.resolve(validatePluginPark({ dir }));
      if (info?.pluginDisplayName) cleanPayload.pluginDisplayName = info.pluginDisplayName;
    }
  }

  const runtimeDir = resolveRuntimeDir(controlDir);
  mkdirSync(runtimeDir, { recursive: true });

  const jobId = randomUUID();
  const jobPath = getPendingRestartJobPath(controlDir);
  writeJsonAtomic(jobPath, {
    jobId,
    kind,
    payload: cleanPayload,
    controlDir: resolve(controlDir),
    vaultDir: vaultDir ? resolve(vaultDir) : '',
    configDir: configDir ? resolve(configDir) : '',
    pluginsDir: pluginsDir ? resolve(pluginsDir) : '',
    exePath,
    launchArgs: settings.antigravityLaunchArgs,
    delayMs: 750,
    requestedAt: new Date().toISOString(),
  });

  const workerEntry = resolve(pluginRoot, 'src', 'server', 'restart-worker.mjs');
  const nodeInfo = findNodeExecutable();
  const vbsPath = join(runtimeDir, 'run-restart-worker.vbs');
  const vbsLines = ['Set WshShell = CreateObject("WScript.Shell")'];
  if (nodeInfo.isElectronFallback) {
    vbsLines.push('WshShell.Environment("Process")("ELECTRON_RUN_AS_NODE") = "1"');
  }
  vbsLines.push(`WshShell.Run """${nodeInfo.exePath}"" ""${workerEntry}"" ""--job=${jobPath}""", 0, False`, '');
  writeFileSync(vbsPath, vbsLines.join('\r\n'), 'utf8');

  // Launch via explorer.exe so the worker runs in WinSta0\Default outside Antigravity's process tree.
  const child = spawn('explorer.exe', [vbsPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  let fallbackTriggered = false;
  const deadline = Date.now() + 4500;
  const fallbackAt = Date.now() + 2200;

  while (Date.now() < deadline) {
    await delay(200);
    const st = readLastRestartStatus(controlDir);
    if (st && st.jobId === jobId) {
      return {
        ok: true,
        jobId,
        kind,
        mode: cleanPayload.mode || (kind === 'restart_only' ? 'restart_only' : ''),
        slotId: cleanPayload.slotId || null,
        slotKey: cleanPayload.slotKey || null,
        variantId: cleanPayload.variantId || null,
        dir: cleanPayload.dir || null,
        autoArchivedSlot,
        workerPid: st.pid || 0,
        status: 'restarting',
      };
    }
    if (!fallbackTriggered && Date.now() > fallbackAt) {
      fallbackTriggered = true;
      const direct = spawn(nodeInfo.exePath, [workerEntry, `--job=${jobPath}`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: buildNodeSpawnEnv(nodeInfo.isElectronFallback),
      });
      direct.unref();
    }
  }

  throw new Error('ERR_RESTART_WORKER_TIMEOUT: 未能启动后台重启执行器，请重试或改为手动退出后切换');
}

export function sanitizeConsoleTab(tab = '') {
  const clean = String(tab || '').trim().toLowerCase().replace(/^#/, '');
  return ALLOWED_CONSOLE_TABS.has(clean) ? `#${clean}` : '';
}

export async function probeRunningConsole(controlDir = resolveControlDir()) {
  const file = getConsoleRuntimeFile(controlDir);
  if (!existsSync(file)) return null;
  try {
    const info = JSON.parse(readFileSync(file, 'utf8'));
    if (!info?.origin || !info?.token) return null;
    const res = await fetch(`${info.origin}/api/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.ok) return null;
    return {
      ...info,
      version: data.version || '',
      pid: data.pid || info.pid || 0,
    };
  } catch {
    return null;
  }
}

export function openUrlInBrowser(url) {
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${url}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.unref();
    return;
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
  child.unref();
}

export function ensureLauncherScripts({ controlDir = resolveControlDir(), pluginRoot } = {}) {
  const dir = resolveControlDir(controlDir);
  mkdirSync(dir, { recursive: true });
  const absEntry = resolve(pluginRoot, 'src', 'server', 'standalone-main.mjs');
  const nodeInfo = findNodeExecutable();
  const nodeExe = nodeInfo.exePath;

  const vbsPath = join(dir, 'launch-vault.vbs');
  const vbsLines = ['Set WshShell = CreateObject("WScript.Shell")'];
  if (nodeInfo.isElectronFallback) {
    vbsLines.push('WshShell.Environment("Process")("ELECTRON_RUN_AS_NODE") = "1"');
  }
  vbsLines.push(`WshShell.Run """${nodeExe}"" ""${absEntry}"" --open-browser", 0, False`, '');
  writeFileSync(vbsPath, vbsLines.join('\r\n'), 'utf8');

  const cmdPath = join(dir, '打开AGY-Vault维护台.cmd');
  const cmdContent = [
    '@echo off',
    'chcp 65001 >nul',
    `wscript.exe //nologo "${vbsPath}"`,
    'exit /b 0',
    '',
  ].join('\r\n');
  writeFileSync(cmdPath, cmdContent, 'utf8');

  return { vbsPath, cmdPath, nodeExe, isElectronFallback: nodeInfo.isElectronFallback };
}

export function createDesktopShortcut({ controlDir = resolveControlDir(), pluginRoot } = {}) {
  const { vbsPath } = ensureLauncherScripts({ controlDir, pluginRoot });
  if (process.platform !== 'win32') {
    throw new Error('ERR_PLATFORM_UNSUPPORTED: 仅支持在 Windows 上创建桌面快捷方式');
  }
  const psScript = `
$ws = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = $ws.CreateShortcut((Join-Path $desktop 'AGY Vault 维护台.lnk'))
$lnk.TargetPath = 'wscript.exe'
$lnk.Arguments = '//nologo "${vbsPath.replace(/'/g, "''")}"'
$lnk.WorkingDirectory = '${resolve(controlDir).replace(/'/g, "''")}'
$lnk.Description = 'AGY Vault - Antigravity 离线插件维护台'
$lnk.Save()
Write-Output $lnk.FullName
`.trim();
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { encoding: 'utf8', timeout: 8000, windowsHide: true },
  );
  return { ok: true, shortcutPath: out.trim() };
}

export async function launchStandaloneFromSidecar({
  controlDir = resolveControlDir(),
  pluginRoot,
  exitAntigravity = false,
  tab = '',
} = {}) {
  const dir = resolveControlDir(controlDir);
  const { vbsPath, nodeExe, isElectronFallback } = ensureLauncherScripts({ controlDir: dir, pluginRoot });
  const tabHash = sanitizeConsoleTab(tab);

  let existing = await probeRunningConsole(dir);
  if (existing && existing.version && existing.version !== PLUGIN_VERSION) {
    await fetch(`${existing.origin}/api/server/shutdown`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vault-Token': existing.token,
      },
      body: '{}',
      signal: AbortSignal.timeout(1500),
    }).catch(() => {});
    await delay(350);
    rmSync(getConsoleRuntimeFile(dir), { force: true });
    existing = null;
  }

  if (existing) {
    const consoleUrl = `${existing.origin}/?token=${encodeURIComponent(existing.token)}${tabHash}`;
    if (exitAntigravity) {
      await fetch(`${existing.origin}/api/host/focus-and-exit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vault-Token': existing.token,
        },
        body: JSON.stringify({ openBrowser: true, tab: tabHash ? tabHash.slice(1) : '' }),
      }).catch(() => {});
    } else {
      openUrlInBrowser(consoleUrl);
    }
    return { ok: true, consoleUrl, alreadyRunning: true, exitingAntigravity: Boolean(exitAntigravity) };
  }

  const pendingFile = getPendingExitFile(dir);
  if (exitAntigravity) {
    writeJsonAtomic(pendingFile, { requestedAt: new Date().toISOString(), delayMs: 1400 });
  } else {
    rmSync(pendingFile, { force: true });
  }

  const pendingTabFile = getPendingTabFile(dir);
  if (tabHash) {
    writeJsonAtomic(pendingTabFile, { tab: tabHash.slice(1) });
  } else {
    rmSync(pendingTabFile, { force: true });
  }

  // Launch via explorer.exe -> launch-vault.vbs so it runs detached outside Antigravity's process tree
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [vbsPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
  } else {
    const absEntry = resolve(pluginRoot, 'src', 'server', 'standalone-main.mjs');
    const child = spawn(nodeExe, [absEntry, '--open-browser'], {
      detached: true,
      stdio: 'ignore',
      env: buildNodeSpawnEnv(isElectronFallback),
    });
    child.unref();
  }

  let fallbackTriggered = false;
  const deadline = Date.now() + 6000;
  const fallbackAt = Date.now() + 2400;

  while (Date.now() < deadline) {
    await delay(250);
    const ready = await probeRunningConsole(dir);
    if (ready) {
      return {
        ok: true,
        consoleUrl: `${ready.origin}/?token=${encodeURIComponent(ready.token)}${tabHash}`,
        alreadyRunning: false,
        exitingAntigravity: Boolean(exitAntigravity),
      };
    }
    if (!fallbackTriggered && Date.now() > fallbackAt) {
      fallbackTriggered = true;
      const absEntry = resolve(pluginRoot, 'src', 'server', 'standalone-main.mjs');
      const child = spawn(nodeExe, [absEntry, '--open-browser'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: buildNodeSpawnEnv(isElectronFallback),
      });
      child.unref();
    }
  }

  throw new Error('ERR_LAUNCH_TIMEOUT: 启动独立维护台超时，请双击打开目录中的「打开AGY-Vault维护台.cmd」。');
}

export function buildWindowsExplorerFrontPsScript(dirPath) {
  const escaped = String(resolve(dirPath)).replace(/'/g, "''");
  return `
$target = '${escaped}'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AgyVaultFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  public static void BringToFront(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return;
    if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
    else ShowWindow(hwnd, 5);
    IntPtr fg = GetForegroundWindow();
    uint dummy;
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
    uint curThread = GetCurrentThreadId();
    uint targetThread = GetWindowThreadProcessId(hwnd, out dummy);
    if (fgThread != 0 && fgThread != curThread) AttachThreadInput(curThread, fgThread, true);
    if (targetThread != 0 && targetThread != curThread) AttachThreadInput(curThread, targetThread, true);
    SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
    SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
    SwitchToThisWindow(hwnd, true);
    if (targetThread != 0 && targetThread != curThread) AttachThreadInput(curThread, targetThread, false);
    if (fgThread != 0 && fgThread != curThread) AttachThreadInput(curThread, fgThread, false);
  }
}
"@
$normPath = [System.IO.Path]::GetFullPath($target).TrimEnd('\\')
$targetUri = ([Uri]($normPath + '\\')).AbsoluteUri.TrimEnd('/').ToLowerInvariant()
$shell = $null
try { $shell = New-Object -ComObject Shell.Application } catch {}
$beforeHwnds = New-Object System.Collections.Generic.HashSet[int64]
$hwndCounts = @{}
$existingHwnd = [int64]0
if ($shell) {
  foreach ($w in $shell.Windows()) {
    try {
      $h = [int64]$w.HWND
      if ($h -ne 0) {
        [void]$beforeHwnds.Add($h)
        if ($hwndCounts.ContainsKey($h)) { $hwndCounts[$h] += 1 } else { $hwndCounts[$h] = 1 }
      }
      $loc = [string]$w.LocationURL
      if ($loc -and $loc.TrimEnd('/').ToLowerInvariant() -eq $targetUri) {
        $existingHwnd = $h
      }
    } catch {}
  }
}
if ($existingHwnd -ne 0 -and $hwndCounts[$existingHwnd] -eq 1) {
  [AgyVaultFg]::BringToFront([IntPtr]$existingHwnd)
  exit 0
}
Start-Process -FilePath 'explorer.exe' -ArgumentList @($normPath)
$foundHwnd = $existingHwnd
if ($foundHwnd -eq 0 -or $hwndCounts[$foundHwnd] -ne 1) {
  $foundHwnd = [int64]0
  $deadline = [DateTime]::UtcNow.AddMilliseconds(2200)
  while ([DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 120
    if ($shell) {
      foreach ($w in $shell.Windows()) {
        try {
          $h = [int64]$w.HWND
          $loc = [string]$w.LocationURL
          $locNorm = if ($loc) { $loc.TrimEnd('/').ToLowerInvariant() } else { '' }
          if ($locNorm -eq $targetUri -or (-not $beforeHwnds.Contains($h) -and $h -ne 0)) {
            $foundHwnd = $h
            break
          }
        } catch {}
      }
      if ($foundHwnd -ne 0) { break }
    }
  }
}
if ($foundHwnd -eq 0 -and $existingHwnd -ne 0) {
  $foundHwnd = $existingHwnd
}
if ($foundHwnd -eq 0) {
  $leaf = [System.IO.Path]::GetFileName($normPath)
  if ($leaf) {
    $p = Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like "*$leaf*" } | Select-Object -First 1
    if ($p) { $foundHwnd = [int64]$p.MainWindowHandle }
  }
}
if ($foundHwnd -ne 0) {
  [AgyVaultFg]::BringToFront([IntPtr]$foundHwnd)
}
`.trim();
}

function launchExplorerFallback(target) {
  const child = spawn('explorer.exe', [target], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
}

export function openFolderInExplorer(dirPath) {
  const target = resolve(String(dirPath || '').trim());
  if (!existsSync(target)) {
    mkdirSync(target, { recursive: true });
  }
  if (process.platform === 'win32') {
    const psScript = buildWindowsExplorerFrontPsScript(target);
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    // Note: powershell.exe exits silently with code 0 without executing if spawned with detached: true + stdio: 'ignore' on Windows.
    let settled = false;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { detached: false, stdio: 'ignore', windowsHide: true },
    );
    child.once('error', () => {
      if (settled) return;
      settled = true;
      launchExplorerFallback(target);
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        launchExplorerFallback(target);
      }
    });
    child.unref();
  } else {
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(opener, [target], { detached: true, stdio: 'ignore' });
    child.unref();
  }
  return { ok: true, path: target };
}

export async function pickFolderNativeWindows({ title = '选择文件夹', initialDir = '' } = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, cancelled: true, path: '', error: '仅支持 Windows 原生文件夹选择器' };
  }
  const safeTitle = String(title || '选择文件夹').replace(/'/g, "''");
  const safeInit = initialDir && existsSync(initialDir) ? resolve(initialDir).replace(/'/g, "''") : '';
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'Manual'
$owner.Size = New-Object System.Drawing.Size(1,1)
$owner.Location = New-Object System.Drawing.Point(-32000,-32000)
$owner.ShowInTaskbar = $false
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '${safeTitle}'
$dlg.UseDescriptionForTitle = $true
${safeInit ? `$dlg.SelectedPath = '${safeInit}'` : ''}
try {
  $res = $dlg.ShowDialog($owner)
  if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $dlg.SelectedPath
  }
} finally {
  $dlg.Dispose()
  $owner.Dispose()
}
`.trim();

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
    { encoding: 'utf8', timeout: 120_000 },
  );
  const out = String(stdout || '').trim();
  if (!out) return { ok: true, cancelled: true, path: '' };
  return { ok: true, cancelled: false, path: out };
}
