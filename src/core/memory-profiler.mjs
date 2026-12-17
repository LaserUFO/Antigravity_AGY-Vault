// Read-only Antigravity Memory & Plugin Resource Profiler + Verified Orphan/Cache Cleanup (`src/core/memory-profiler.mjs`).

import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, totalmem, freemem } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { writeJsonAtomic } from '../shared/fs-lock.mjs';
import {
  assertSafeSegment,
  normalizeSlotKey,
  resolveAntigravityConfigDir,
  resolveBuiltinPluginsDir,
  resolveControlDir,
  resolveLastMemoryReportPath,
  resolvePluginsDir,
  resolveSidecarDataDir,
} from '../shared/paths.mjs';
import { scanActivePlugins, scanBuiltinPlugins } from './scanner.mjs';
import { getFullVaultState } from './vault-store.mjs';

const execFileAsync = promisify(execFile);

const MAX_LOG_TAIL_BYTES = 64 * 1024;
const MAX_HINT_JSON_BYTES = 16 * 1024;
const RECENT_WRITE_GUARD_MS = 60 * 1000;
const START_TIME_MATCH_WINDOW_MS = 15 * 1000;
const HINT_START_VERIFY_WINDOW_MS = 90 * 1000;
const GENERIC_ENTRY_SCRIPTS = new Set(['main.mjs', 'main.js', 'index.mjs', 'index.js', 'server.mjs', 'server.js']);
const GENERIC_MCP_ARG_TOKENS = new Set([
  ...GENERIC_ENTRY_SCRIPTS,
  'run',
  'start',
  'serve',
  'stdio',
  'mcp',
  'node',
  'npx',
  'uv',
  'uvx',
  'python',
  'python3',
  'cmd',
  'cmd.exe',
  '/c',
  'yes',
  'y',
]);
const GENERIC_MCP_COMMANDS = new Set([
  'node',
  'node.exe',
  'npx',
  'npx.cmd',
  'npm',
  'npm.cmd',
  'uv',
  'uv.exe',
  'uvx',
  'uvx.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'bash',
  'sh',
]);
const ACRONYM_WORDS = new Set(['mcp', 'cdp', 'api', 'sdk', 'cli', 'ui', 'ai', 'ide', 'dom', 'url', 'http', 'https', 'sql', 'pdf', 'svg']);
const NON_SIDECAR_HOST_EXES = new Set([
  'msedge.exe',
  'chrome.exe',
  'firefox.exe',
  'powershell.exe',
  'pwsh.exe',
  'conhost.exe',
  'cmd.exe',
  'wscript.exe',
  'cscript.exe',
  'explorer.exe',
]);
const INTERACTIVE_TOOL_EXES = new Set(['powershell.exe', 'pwsh.exe', 'wt.exe', 'bash.exe', 'sh.exe', 'zsh.exe', 'wscript.exe', 'cscript.exe', 'msedge.exe', 'chrome.exe', 'conhost.exe']);

export const MEMORY_CATEGORIES = Object.freeze([
  { id: 'language_server_active', label: '活跃 language_server.exe', isOrphan: false },
  { id: 'electron_gpu', label: 'Electron GPU 进程', isOrphan: false },
  { id: 'electron_renderer', label: 'Electron 渲染进程', isOrphan: false },
  { id: 'plugin_sidecar_mcp_active', label: '活跃插件 Sidecar / 本地 MCP', isOrphan: false },
  { id: 'orphan_sidecar_mcp', label: '残留僵尸 / 孤儿 Sidecar', isOrphan: true },
  { id: 'orphan_ls_cli', label: '残留孤儿 language_server CLI', isOrphan: true },
  { id: 'electron_main_and_util', label: 'Electron 主进程与工具进程', isOrphan: false },
]);

function normLowerPath(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase();
}

function formatBundledDisplayName(pkgName) {
  const raw = String(pkgName || '').trim();
  if (!raw) return '宿主内置组件';
  if (raw.startsWith('@')) return raw;
  return raw
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => {
      const low = w.toLowerCase();
      if (ACRONYM_WORDS.has(low)) return low.toUpperCase();
      if (low === 'devtools') return 'DevTools';
      return low.charAt(0).toUpperCase() + low.slice(1);
    })
    .join(' ');
}

function detectHostBundledComponent(lowerCmd) {
  if (!lowerCmd) return null;
  if (!lowerCmd.includes('antigravity') && !lowerCmd.includes('agy-node.cmd')) return null;
  const nmMatch = /\/resources\/(app\.asar\.unpacked|app)\/node_modules\/((?:@[^/\s"']+\/)?[^/\s"']+)/i.exec(lowerCmd);
  if (nmMatch) {
    const baseDir = nmMatch[1];
    const pkg = nmMatch[2];
    return {
      kind: 'builtin-mcp',
      key: `__host_bundled:${pkg}`,
      pkgName: pkg,
      displayName: formatBundledDisplayName(pkg),
      subLabel: `${baseDir}/node_modules/${pkg}`,
    };
  }
  const resMatch = /\/resources\/(app\.asar\.unpacked|app)\/([^/\s"']+)/i.exec(lowerCmd);
  if (resMatch && resMatch[2] !== 'node_modules') {
    const baseDir = resMatch[1];
    const entry = resMatch[2];
    return {
      kind: 'builtin-mcp',
      key: `__host_bundled:${entry}`,
      pkgName: entry,
      displayName: formatBundledDisplayName(entry.replace(/\.[a-z0-9]+$/i, '')),
      subLabel: `${baseDir}/${entry}`,
    };
  }
  return null;
}

function readTailText(filePath, maxBytes = MAX_LOG_TAIL_BYTES) {
  let fd = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return '';
    const size = st.size;
    const readLen = Math.min(size, maxBytes);
    const startPos = Math.max(0, size - readLen);
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, startPos);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (startPos > 0) {
      const nl = text.indexOf('\n');
      if (nl !== -1 && nl < 400) text = text.slice(nl + 1);
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function walkDirStats(rootDir) {
  let totalBytes = 0;
  let fileCount = 0;
  let latestMtimeMs = 0;

  function walk(cur) {
    let entries;
    try {
      entries = readdirSync(cur);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(cur, entry);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile()) {
        fileCount += 1;
        totalBytes += lst.size;
        if (lst.mtimeMs > latestMtimeMs) latestMtimeMs = lst.mtimeMs;
      }
    }
  }

  walk(rootDir);
  return { totalBytes, fileCount, latestMtimeMs };
}

export function parseNetstatListeningPorts(stdout) {
  const byPid = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const proto = parts[0].toUpperCase();
    if (proto !== 'TCP') continue;
    const state = parts[3].toUpperCase();
    if (state !== 'LISTENING') continue;
    const pid = Number(parts[4]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const localAddr = parts[1];
    const colonIdx = localAddr.lastIndexOf(':');
    if (colonIdx === -1) continue;
    const port = Number(localAddr.slice(colonIdx + 1));
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (!byPid.has(pid)) byPid.set(pid, new Set());
    byPid.get(pid).add(port);
  }
  const result = new Map();
  for (const [pid, ports] of byPid.entries()) {
    result.set(pid, [...ports].sort((a, b) => a - b));
  }
  return result;
}

export function parseSidecarLogHints(logText, pluginDir, sidecarFolder) {
  const byPid = [];
  const byPort = [];
  const startEvents = [];
  const headerRe = /^===\s*sidecar\s+"([^"/]+)\/([^"]+)"\s+started at\s+([^\s=]+)\s*===/i;
  const listenRe = /listening on\s+(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0|\[::\]):(\d+)/i;
  const kvPortRe = /\b(?:panel|bridge|origin|url)=https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/gi;
  const pidRe = /(?:\(\s*pid=(\d+)\s*\)|\bpid=(\d+)\b)/i;

  let currentStartedMs = 0;
  let currentBlockIdx = -1;

  for (const rawLine of String(logText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const hm = headerRe.exec(line);
    if (hm) {
      const startedMs = Date.parse(hm[3]);
      if (Number.isFinite(startedMs) && startedMs > 0) {
        currentStartedMs = startedMs;
        currentBlockIdx = startEvents.length;
        startEvents.push({
          startedMs,
          pluginDir,
          loggedPluginDir: hm[1],
          sidecarFolder: hm[2] || sidecarFolder,
        });
      }
      continue;
    }

    const pm = pidRe.exec(line);
    const pid = pm ? Number(pm[1] || pm[2]) : 0;
    if (Number.isInteger(pid) && pid > 0) {
      byPid.push({ pid, pluginDir, sidecarFolder, startedMs: currentStartedMs, blockIdx: currentBlockIdx });
    }

    const lm = listenRe.exec(line);
    if (lm) {
      const port = Number(lm[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        byPort.push({ port, pluginDir, sidecarFolder, startedMs: currentStartedMs, blockIdx: currentBlockIdx });
      }
    }

    kvPortRe.lastIndex = 0;
    let km;
    while ((km = kvPortRe.exec(line)) !== null) {
      const port = Number(km[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        byPort.push({ port, pluginDir, sidecarFolder, startedMs: currentStartedMs, blockIdx: currentBlockIdx });
      }
    }
  }

  return { byPid, byPort, startEvents };
}

function pushHintEntry(map, key, entry) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(entry);
}

function parseHintStartedMs(parsed, fallbackMtimeMs = 0) {
  if (typeof parsed?.startedAt === 'number' && Number.isFinite(parsed.startedAt) && parsed.startedAt > 0) {
    return parsed.startedAt;
  }
  if (typeof parsed?.startedAt === 'string' && parsed.startedAt.trim()) {
    const t = Date.parse(parsed.startedAt);
    if (Number.isFinite(t) && t > 0) return t;
  }
  return Number.isFinite(fallbackMtimeMs) && fallbackMtimeMs > 0 ? fallbackMtimeMs : 0;
}

function extractHintsFromDataJson(parsed, pluginDir, sidecarFolder, byPidMap, byPortMap, fallbackMtimeMs = 0) {
  if (!parsed || typeof parsed !== 'object') return;
  const startedMs = parseHintStartedMs(parsed, fallbackMtimeMs);
  const pidCandidates = [parsed.pid, parsed.ownerPid, parsed.serverPid];
  for (const cand of pidCandidates) {
    const pid = Number(cand);
    if (Number.isInteger(pid) && pid > 0) {
      pushHintEntry(byPidMap, pid, { pluginDir, sidecarFolder, source: 'data-json', startedMs });
    }
  }
  const portCandidates = [parsed.port, parsed.bridgePort, parsed.panelPort];
  for (const cand of portCandidates) {
    const port = Number(cand);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      pushHintEntry(byPortMap, port, { pluginDir, sidecarFolder, source: 'data-json', startedMs });
    }
  }
  const urlCandidates = [parsed.origin, parsed.url, parsed.panelUrl, parsed.bridgeUrl];
  for (const u of urlCandidates) {
    if (typeof u !== 'string') continue;
    const m = /:(\d{2,5})\b/.exec(u);
    if (m) {
      const port = Number(m[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        pushHintEntry(byPortMap, port, { pluginDir, sidecarFolder, source: 'data-json', startedMs });
      }
    }
  }
}

export function collectSidecarDataInventory(sidecarDataDir = resolveSidecarDataDir()) {
  const rootDir = resolve(sidecarDataDir);
  const folders = [];
  const byPid = new Map();
  const byPort = new Map();
  const startEvents = [];

  if (!existsSync(rootDir)) {
    return {
      sidecarDataDir: rootDir,
      folders,
      hints: { byPid, byPort, startEvents },
    };
  }

  let topEntries = [];
  try {
    topEntries = readdirSync(rootDir).sort();
  } catch {
    topEntries = [];
  }

  for (const folder of topEntries) {
    if (!folder || folder.startsWith('.')) continue;
    const fullFolder = join(rootDir, folder);
    let lst;
    try {
      lst = lstatSync(fullFolder);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) continue;

    const stats = walkDirStats(fullFolder);
    let subdirs = [];
    try {
      subdirs = readdirSync(fullFolder).filter((sub) => {
        try {
          const st = lstatSync(join(fullFolder, sub));
          return !st.isSymbolicLink() && st.isDirectory();
        } catch {
          return false;
        }
      });
    } catch {
      subdirs = [];
    }

    let hasAgyMarketDisabledPlugins = false;
    const disabledCheck = join(fullFolder, 'market_pane', 'data', 'disabled-plugins');
    if (existsSync(disabledCheck)) {
      try {
        const disabledEntries = readdirSync(disabledCheck).filter((n) => !n.startsWith('.'));
        if (disabledEntries.length > 0) hasAgyMarketDisabledPlugins = true;
      } catch {
        /* ignore */
      }
    }

    for (const scFolder of subdirs) {
      const scPath = join(fullFolder, scFolder);
      const logPath = join(scPath, 'logs', 'sidecar.log');
      let latestLogStartedMs = 0;
      if (existsSync(logPath)) {
        let logMtimeMs = 0;
        try {
          logMtimeMs = statSync(logPath).mtimeMs || 0;
        } catch {
          logMtimeMs = 0;
        }
        const parsedLog = parseSidecarLogHints(readTailText(logPath), folder, scFolder);
        const latestBlockIdx = parsedLog.startEvents.length - 1;
        latestLogStartedMs =
          latestBlockIdx >= 0 ? Number(parsedLog.startEvents[latestBlockIdx]?.startedMs || 0) : logMtimeMs;

        // Only index PID/Port hints from the latest startup block to prevent recycled dead PID collisions.
        for (const h of parsedLog.byPid) {
          if (latestBlockIdx >= 0 && h.blockIdx !== latestBlockIdx) continue;
          pushHintEntry(byPid, h.pid, {
            pluginDir: h.pluginDir,
            sidecarFolder: h.sidecarFolder,
            source: 'sidecar-log',
            startedMs: h.startedMs || latestLogStartedMs || logMtimeMs,
          });
        }
        for (const h of parsedLog.byPort) {
          if (latestBlockIdx >= 0 && h.blockIdx !== latestBlockIdx) continue;
          pushHintEntry(byPort, h.port, {
            pluginDir: h.pluginDir,
            sidecarFolder: h.sidecarFolder,
            source: 'sidecar-log',
            startedMs: h.startedMs || latestLogStartedMs || logMtimeMs,
          });
        }
        for (const ev of parsedLog.startEvents) startEvents.push(ev);
      }

      const dataDir = join(scPath, 'data');
      for (const jsonName of ['active-sidecar.json', 'server_info.json', 'owner.json', 'runtime.json']) {
        const jf = join(dataDir, jsonName);
        if (!existsSync(jf)) continue;
        try {
          const st = statSync(jf);
          if (!st.isFile() || st.size > MAX_HINT_JSON_BYTES) continue;
          extractHintsFromDataJson(JSON.parse(readFileSync(jf, 'utf8')), folder, scFolder, byPid, byPort, st.mtimeMs);
        } catch {
          /* ignore */
        }
      }
    }

    folders.push({
      folder,
      path: fullFolder,
      totalBytes: stats.totalBytes,
      fileCount: stats.fileCount,
      latestMtimeMs: stats.latestMtimeMs || lst.mtimeMs || 0,
      subdirs,
      hasAgyMarketDisabledPlugins,
    });
  }

  return {
    sidecarDataDir: rootDir,
    folders,
    hints: { byPid, byPort, startEvents },
  };
}

export async function collectWindowsProcessTelemetry() {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      platform: process.platform,
      osMemory: { totalBytes: totalmem(), freeBytes: freemem() },
      processes: [],
      listeningPortsByPid: new Map(),
      error: '实时进程内存分析目前仅支持 Windows 宿主环境',
    };
  }

  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$os = Get-CimInstance Win32_OperatingSystem
$perf = @{}
Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $perf[[int]$_.Id] = $_ }
$procs = @(Get-CimInstance Win32_Process | ForEach-Object {
  $id = [int]$_.ProcessId
  $gp = $perf[$id]
  $started = 0
  if ($_.CreationDate) {
    try { $started = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } catch {}
  }
  $cpuVal = 0.0
  if ($gp -and $null -ne $gp.CPU) { $cpuVal = [math]::Round([double]$gp.CPU, 2) }
  [PSCustomObject]@{
    pid = $id
    ppid = [int]$_.ParentProcessId
    name = [string]$_.Name
    exe = [string]$_.ExecutablePath
    cmd = [string]$_.CommandLine
    ws = if ($gp) { [int64]$gp.WorkingSet64 } else { [int64]0 }
    priv = if ($gp) { [int64]$gp.PrivateMemorySize64 } else { [int64]0 }
    cpu = $cpuVal
    startedMs = [int64]$started
  }
})
$totalBytes = ([int64]$os.TotalVisibleMemorySize) * 1024
$freeBytes = ([int64]$os.FreePhysicalMemory) * 1024
@{ os = @{ totalBytes = $totalBytes; freeBytes = $freeBytes }; procs = $procs } | ConvertTo-Json -Compress -Depth 4
`.trim();

  const [netstatRes, psRes] = await Promise.all([
    execFileAsync('netstat.exe', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    }).catch(() => ({ stdout: '' })),
    execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        encoding: 'utf8',
        timeout: 12000,
        maxBuffer: 24 * 1024 * 1024,
        windowsHide: true,
      },
    ),
  ]);

  const parsed = JSON.parse(String(psRes.stdout || '').trim() || '{}');
  const rawProcs = Array.isArray(parsed.procs) ? parsed.procs : parsed.procs ? [parsed.procs] : [];
  const processes = rawProcs
    .map((p) => ({
      pid: Number(p.pid || 0),
      ppid: Number(p.ppid || 0),
      name: String(p.name || ''),
      exe: String(p.exe || ''),
      cmd: String(p.cmd || ''),
      workingSetBytes: Number(p.ws || 0),
      privateBytes: Number(p.priv || 0),
      cpuSec: Number(p.cpu || 0),
      startedMs: Number(p.startedMs || 0),
    }))
    .filter((p) => Number.isInteger(p.pid) && p.pid > 0);

  return {
    supported: true,
    platform: 'win32',
    osMemory: {
      totalBytes: Number(parsed?.os?.totalBytes || totalmem()),
      freeBytes: Number(parsed?.os?.freeBytes || freemem()),
    },
    processes,
    listeningPortsByPid: parseNetstatListeningPorts(netstatRes.stdout),
  };
}

function buildKnownPluginMatcher(allKnownPlugins, userMcpServers = []) {
  const mcpNeedles = [];
  const uniqueSidecarNeedles = [];
  const userMcpNeedles = [];
  // Count distinct owning plugins (not individual sidecars) so multi-sidecar plugins sharing e.g. `dist/server.cjs` still match uniquely.
  const sidecarArgPlugins = new Map();

  for (const plg of allKnownPlugins) {
    const ownerKey = String(plg.dir || '').toLowerCase();
    for (const sc of plg.sidecarEntries || []) {
      for (const rawArg of sc.args || []) {
        const normArg = normLowerPath(rawArg).trim();
        if (!normArg || normArg.startsWith('-') || GENERIC_ENTRY_SCRIPTS.has(normArg)) continue;
        if (!sidecarArgPlugins.has(normArg)) sidecarArgPlugins.set(normArg, new Set());
        sidecarArgPlugins.get(normArg).add(ownerKey);
      }
    }
  }

  for (const plg of allKnownPlugins) {
    for (const mcp of plg.mcpServerDefs || []) {
      if (!mcp.isStdio) continue;
      for (const rawArg of mcp.args || []) {
        const normArg = normLowerPath(rawArg).trim();
        if (!normArg || normArg.startsWith('-')) continue;
        mcpNeedles.push({ needle: normArg, pluginDir: plg.dir, serverKey: mcp.key });
      }
    }
    const foldersByArg = new Map();
    for (const sc of plg.sidecarEntries || []) {
      for (const rawArg of sc.args || []) {
        const normArg = normLowerPath(rawArg).trim();
        if (!normArg || normArg.startsWith('-') || GENERIC_ENTRY_SCRIPTS.has(normArg)) continue;
        if (sidecarArgPlugins.get(normArg)?.size !== 1) continue;
        if (!foldersByArg.has(normArg)) foldersByArg.set(normArg, new Set());
        if (sc.sidecarFolder) foldersByArg.get(normArg).add(sc.sidecarFolder);
      }
    }
    for (const [normArg, scFolders] of foldersByArg.entries()) {
      uniqueSidecarNeedles.push({
        needle: normArg,
        pluginDir: plg.dir,
        sidecarFolder: scFolders.size === 1 ? [...scFolders][0] : '',
      });
    }
  }

  for (const mcp of userMcpServers || []) {
    if (!mcp?.isStdio || !mcp?.key) continue;
    let added = false;
    for (const rawArg of mcp.args || []) {
      const normArg = normLowerPath(rawArg).trim();
      if (!normArg || normArg.startsWith('-') || GENERIC_MCP_ARG_TOKENS.has(normArg)) continue;
      if (normArg.length < 3 && !normArg.includes('/') && !normArg.includes('.')) continue;
      userMcpNeedles.push({ needle: normArg, serverKey: mcp.key });
      added = true;
    }
    if (!added && mcp.command) {
      const normCmd = normLowerPath(mcp.command).trim();
      const baseCmd = normCmd.split('/').pop() || normCmd;
      if (normCmd && !GENERIC_MCP_COMMANDS.has(baseCmd)) {
        userMcpNeedles.push({ needle: normCmd, serverKey: mcp.key });
      }
    }
  }

  return { mcpNeedles, uniqueSidecarNeedles, userMcpNeedles };
}

function isInteractiveToolProcess(procOrCmd, explicitName = '') {
  const procName = String(
    typeof procOrCmd === 'object' && procOrCmd !== null ? procOrCmd.name || '' : explicitName || '',
  ).toLowerCase();
  const lowerCmd = normLowerPath(typeof procOrCmd === 'object' && procOrCmd !== null ? procOrCmd.cmd || '' : procOrCmd);

  if (procName && INTERACTIVE_TOOL_EXES.has(procName)) {
    return true;
  }
  if (!lowerCmd) return false;
  if (
    /(?:^|[/\\"\s])(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|wscript(?:\.exe)?|cscript(?:\.exe)?|bash(?:\.exe)?|sh(?:\.exe)?|wt(?:\.exe)?)(?:["\s]|$)/i.test(
      lowerCmd,
    ) &&
    (/(?:^|\s)-(?:command|encodedcommand|enc|e|c)\b/i.test(lowerCmd) || !procName)
  ) {
    return true;
  }
  if (/\bnode(?:\.exe)?["\s]+(?:--input-type=module\s+-|--eval\b|-e\b)/i.test(lowerCmd)) {
    return true;
  }
  if (procName === 'cmd.exe' && !/agy-node\.cmd|register_loader\.js|sidecar_sdk/i.test(lowerCmd)) {
    if (/\b(?:powershell|pwsh|bash|msedge|chrome)\b/i.test(lowerCmd)) return true;
  }
  return false;
}

function isSidecarOrMcpCommand(procOrCmd, matcher) {
  const lower = normLowerPath(typeof procOrCmd === 'object' && procOrCmd !== null ? procOrCmd.cmd || '' : procOrCmd);
  if (!lower) return false;
  if (isInteractiveToolProcess(procOrCmd)) return false;
  if (/sidecar_sdk|register_loader\.js|agy-node\.cmd|\bmcp_entry\b/i.test(lower)) return true;
  for (const item of matcher.mcpNeedles) {
    if (lower.includes(item.needle)) return true;
  }
  for (const item of matcher.uniqueSidecarNeedles) {
    if (lower.includes(item.needle)) return true;
  }
  for (const item of matcher.userMcpNeedles || []) {
    if (lower.includes(item.needle)) return true;
  }
  if (detectHostBundledComponent(lower)) return true;
  if (/\/\.gemini\/(?:config\/plugins|antigravity\/builtin\/plugins)\//i.test(lower)) return true;
  return false;
}

function isSidecarRuntimeProc(proc) {
  const name = String(proc?.name || '').toLowerCase();
  if (!name) return true;
  if (NON_SIDECAR_HOST_EXES.has(name) && name !== 'antigravity.exe') return false;
  return !isInteractiveToolProcess(proc);
}

function selectBestHintForProc(rawHintOrList, proc, pluginLookupByDir, pluginLookupBySlot) {
  const candidates = Array.isArray(rawHintOrList) ? rawHintOrList : rawHintOrList ? [rawHintOrList] : [];
  let best = null;
  for (const h of candidates) {
    if (!h?.pluginDir) continue;
    const hintStarted = Number(h.startedMs || 0);
    const procStarted = Number(proc?.startedMs || 0);
    if (hintStarted > 0 && procStarted > 0 && Math.abs(hintStarted - procStarted) > HINT_START_VERIFY_WINDOW_MS) {
      continue;
    }
    const canonical = resolveCanonicalPluginDir(h.pluginDir, pluginLookupByDir, pluginLookupBySlot);
    const plgMeta =
      pluginLookupByDir.get(canonical.toLowerCase()) || pluginLookupBySlot.get(canonical.toLowerCase()) || null;
    const enabledRank = plgMeta ? (plgMeta.hostEnabled === false ? 0 : 2) : 1;
    const timeDiff = hintStarted > 0 && procStarted > 0 ? Math.abs(hintStarted - procStarted) : Number.MAX_SAFE_INTEGER / 2;
    if (!best || enabledRank > best.enabledRank || (enabledRank === best.enabledRank && timeDiff < best.timeDiff)) {
      best = { canonical, hint: h, enabledRank, timeDiff };
    }
  }
  return best;
}

function collectSubtree(startPid, childrenByPpid, selfSubtreePids) {
  const out = [];
  const seen = new Set();
  const queue = [startPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (seen.has(cur) || selfSubtreePids.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    for (const ch of childrenByPpid.get(cur) || []) {
      if (!seen.has(ch.pid) && !selfSubtreePids.has(ch.pid)) queue.push(ch.pid);
    }
  }
  return out;
}

function hasAncestorIn(pid, targetSet, procByPid, maxDepth = 8) {
  let cur = procByPid.get(pid);
  const visited = new Set([pid]);
  for (let i = 0; i < maxDepth && cur; i += 1) {
    if (targetSet.has(cur.ppid)) return true;
    if (visited.has(cur.ppid)) break;
    visited.add(cur.ppid);
    cur = procByPid.get(cur.ppid);
  }
  return false;
}

function resolveCanonicalPluginDir(rawPluginDir, pluginLookupByDir, pluginLookupBySlot) {
  if (!rawPluginDir) return '';
  const low = String(rawPluginDir).toLowerCase();
  if (pluginLookupByDir.has(low)) return pluginLookupByDir.get(low).dir;
  try {
    const slot = normalizeSlotKey(rawPluginDir);
    if (pluginLookupBySlot.has(slot)) return pluginLookupBySlot.get(slot).dir;
  } catch {
    /* ignore */
  }
  return rawPluginDir;
}

export function analyzeMemorySnapshot({
  capturedAt = new Date().toISOString(),
  elapsedMs = 0,
  platform = process.platform,
  supported = true,
  osMemory = { totalBytes: 0, freeBytes: 0 },
  processes = [],
  listeningPortsByPid = new Map(),
  sidecarInventory = { sidecarDataDir: '', folders: [], hints: { byPid: new Map(), byPort: new Map(), startEvents: [] } },
  activePlugins = [],
  builtinPlugins = [],
  userMcpServers = [],
  vaultSlotKeys = [],
  vaultOriginalDirs = [],
  selfPid = process.pid,
  nowMs = Date.now(),
} = {}) {
  const procByPid = new Map();
  const childrenByPpid = new Map();
  for (const proc of processes) {
    procByPid.set(proc.pid, proc);
    if (!childrenByPpid.has(proc.ppid)) childrenByPpid.set(proc.ppid, []);
    childrenByPpid.get(proc.ppid).push(proc);
  }

  const allKnownPlugins = [...activePlugins, ...builtinPlugins];
  const pluginLookupByDir = new Map();
  const pluginLookupBySlot = new Map();
  for (const plg of allKnownPlugins) {
    pluginLookupByDir.set(String(plg.dir || '').toLowerCase(), plg);
    pluginLookupBySlot.set(String(plg.slotKey || '').toLowerCase(), plg);
  }

  // 1. Identify and strictly exclude AGY Vault console & its sampler children
  const selfConsolePids = new Set();
  for (const proc of processes) {
    const lowerCmd = normLowerPath(proc.cmd);
    if (
      proc.pid === selfPid ||
      (lowerCmd.includes('standalone-main.mjs') && lowerCmd.includes('agy-vault')) ||
      (lowerCmd.includes('launch-vault.vbs') && lowerCmd.includes('agy-vault'))
    ) {
      selfConsolePids.add(proc.pid);
    }
  }
  const selfSubtreePids = new Set();
  for (const spid of selfConsolePids) {
    const q = [spid];
    while (q.length > 0) {
      const cur = q.shift();
      if (selfSubtreePids.has(cur)) continue;
      selfSubtreePids.add(cur);
      for (const ch of childrenByPpid.get(cur) || []) q.push(ch.pid);
    }
  }
  const selfProc = procByPid.get(selfPid) || processes.find((p) => selfConsolePids.has(p.pid)) || null;

  const matcher = buildKnownPluginMatcher(allKnownPlugins, userMcpServers);
  const hints = sidecarInventory?.hints || { byPid: new Map(), byPort: new Map(), startEvents: [] };

  // 2. Identify main Electron host processes and active language_server.exe
  const mainElectronPids = new Set();
  for (const proc of processes) {
    if (selfSubtreePids.has(proc.pid)) continue;
    const lowerName = proc.name.toLowerCase();
    const lowerCmd = normLowerPath(proc.cmd);
    if (
      lowerName === 'antigravity.exe' &&
      !/--type=/.test(lowerCmd) &&
      !isSidecarOrMcpCommand(proc, matcher) &&
      !lowerCmd.includes('standalone-main.mjs')
    ) {
      mainElectronPids.add(proc.pid);
    }
  }

  const activeLsPids = new Set();
  for (const proc of processes) {
    if (selfSubtreePids.has(proc.pid)) continue;
    const lowerName = proc.name.toLowerCase();
    const lowerExe = normLowerPath(proc.exe);
    const lowerCmd = normLowerPath(proc.cmd);
    if (lowerName !== 'language_server.exe') continue;
    if (!lowerExe.includes('antigravity') && !lowerCmd.includes('antigravity')) continue;
    if (lowerCmd.includes('agentapi')) continue;
    const parentAlive = procByPid.has(proc.ppid);
    if (hasAncestorIn(proc.pid, mainElectronPids, procByPid) || (parentAlive && mainElectronPids.size > 0 && /--standalone|--subclient_type/i.test(lowerCmd))) {
      activeLsPids.add(proc.pid);
    }
  }

  // 3. Find all plugin Sidecar / MCP group roots
  const pluginGroupRoots = [];
  const claimedInPluginGroups = new Set();
  const candidateRoots = [];
  for (const proc of processes) {
    if (selfSubtreePids.has(proc.pid)) continue;
    if (!isSidecarOrMcpCommand(proc, matcher)) continue;
    if (mainElectronPids.has(proc.pid) || activeLsPids.has(proc.pid)) continue;
    candidateRoots.push(proc);
  }
  const candidatePidSet = new Set(candidateRoots.map((p) => p.pid));
  for (const proc of candidateRoots) {
    if (hasAncestorIn(proc.pid, candidatePidSet, procByPid, 6)) continue;
    pluginGroupRoots.push(proc);
  }

  const pluginGroups = [];
  for (const root of pluginGroupRoots) {
    const memberPids = collectSubtree(root.pid, childrenByPpid, selfSubtreePids);
    const members = memberPids.map((id) => procByPid.get(id)).filter(Boolean);
    for (const m of members) claimedInPluginGroups.add(m.pid);

    const serverProc =
      members.find((m) => m.name.toLowerCase() !== 'cmd.exe' && m.name.toLowerCase() !== 'conhost.exe') || root;
    const isActive =
      hasAncestorIn(root.pid, activeLsPids, procByPid) ||
      hasAncestorIn(root.pid, mainElectronPids, procByPid);
    const parentDead = !procByPid.has(root.ppid);
    const containsCriticalHost = members.some((m) => mainElectronPids.has(m.pid) || activeLsPids.has(m.pid));
    const killable = !isActive && parentDead && !containsCriticalHost;

    let privateBytes = 0;
    let workingSetBytes = 0;
    let cpuSec = 0;
    const portSet = new Set();
    for (const m of members) {
      privateBytes += m.privateBytes;
      workingSetBytes += m.workingSetBytes;
      cpuSec += m.cpuSec;
      for (const pt of listeningPortsByPid.get(m.pid) || []) portSet.add(pt);
    }

    pluginGroups.push({
      rootPid: root.pid,
      serverPid: serverProc.pid,
      ppid: root.ppid,
      startedMs: serverProc.startedMs || root.startedMs || 0,
      isActive,
      isOrphan: !isActive,
      killable,
      reason: isActive
        ? '活跃挂载在当前 Antigravity 会话下'
        : parentDead
          ? `原父进程 (PID ${root.ppid}) 已退出，当前实例成为残留孤儿进程`
          : '未关联到当前活跃主窗口或 Language Server',
      members,
      listeningPorts: [...portSet].sort((a, b) => a - b),
      privateBytes,
      workingSetBytes,
      cpuSec: Math.round(cpuSec * 10) / 10,
      attribution: null,
    });
  }

  // 4. Three-tier plugin attribution (Pass 1: PID / Port / Cmdline)
  const claimedSidecarKeys = new Set();
  const claimedSidecarCounts = new Map();
  const markSidecarClaimed = (pluginDir, sidecarFolder = '') => {
    const pluginKey = String(pluginDir || '').toLowerCase();
    if (!pluginKey) return;
    claimedSidecarCounts.set(pluginKey, (claimedSidecarCounts.get(pluginKey) || 0) + 1);
    if (sidecarFolder) claimedSidecarKeys.add(`${pluginKey}::${String(sidecarFolder).toLowerCase()}`);
  };
  for (const grp of pluginGroups) {
    const orderedMembers = [grp.members.find((m) => m.pid === grp.serverPid), ...grp.members].filter(Boolean);
    const runtimeMembers = orderedMembers.filter((m) => isSidecarRuntimeProc(m));
    let hit = null;

    // Tier 1A: PID match from sidecar.log or runtime JSON (time-verified, sidecar runtime processes only)
    for (const m of runtimeMembers) {
      const rawHint = hints.byPid instanceof Map ? hints.byPid.get(m.pid) : null;
      const picked = selectBestHintForProc(rawHint, m, pluginLookupByDir, pluginLookupBySlot);
      if (picked) {
        hit = {
          pluginDir: picked.canonical,
          sidecarFolder: picked.hint.sidecarFolder || '',
          confidence: 'high',
          method: 'sidecar-log-pid',
        };
        break;
      }
    }

    // Tier 1B: Listening port match from sidecar.log or runtime JSON (time-verified against owning runtime proc)
    if (!hit) {
      for (const m of runtimeMembers) {
        const memberPorts = listeningPortsByPid.get(m.pid) || [];
        for (const port of memberPorts) {
          const rawHint = hints.byPort instanceof Map ? hints.byPort.get(port) : null;
          const picked = selectBestHintForProc(rawHint, m, pluginLookupByDir, pluginLookupBySlot);
          if (picked) {
            hit = {
              pluginDir: picked.canonical,
              sidecarFolder: picked.hint.sidecarFolder || '',
              confidence: 'high',
              method: 'port-log-match',
            };
            break;
          }
        }
        if (hit) break;
      }
    }

    // Tier 2A: CommandLine path or unique MCP/Sidecar entrypoint match
    if (!hit) {
      for (const m of orderedMembers) {
        const lowerCmd = normLowerPath(m.cmd);
        const dirMatch = /\/\.gemini\/(?:config\/plugins|antigravity\/builtin\/plugins)\/([^/\s"']+)/i.exec(lowerCmd);
        if (dirMatch) {
          const canonical = resolveCanonicalPluginDir(dirMatch[1], pluginLookupByDir, pluginLookupBySlot);
          const canonicalLower = canonical.toLowerCase();
          const matchedMcp = orderedMembers.some((proc) => {
            const procCmd = normLowerPath(proc.cmd);
            return matcher.mcpNeedles.some((mn) => mn.pluginDir.toLowerCase() === canonicalLower && procCmd.includes(mn.needle));
          });
          if (matchedMcp) {
            hit = { pluginDir: canonical, sidecarFolder: '', confidence: 'high', method: 'mcp-cmdline-match' };
          } else {
            const scFolderMatch = /\/sidecars\/([^/\s"']+)\//i.exec(lowerCmd);
            hit = {
              pluginDir: canonical,
              sidecarFolder: scFolderMatch ? scFolderMatch[1] : '',
              confidence: 'high',
              method: 'cmdline-path-match',
            };
          }
          break;
        }
        for (const mn of matcher.mcpNeedles) {
          if (lowerCmd.includes(mn.needle)) {
            hit = { pluginDir: mn.pluginDir, sidecarFolder: '', confidence: 'high', method: 'mcp-cmdline-match' };
            break;
          }
        }
        if (hit) break;
        for (const sn of matcher.uniqueSidecarNeedles) {
          if (lowerCmd.includes(sn.needle)) {
            hit = { pluginDir: sn.pluginDir, sidecarFolder: sn.sidecarFolder, confidence: 'high', method: 'sidecar-script-match' };
            break;
          }
        }
        if (hit) break;
        const bundled = detectHostBundledComponent(lowerCmd);
        if (bundled) {
          hit = {
            pluginDir: bundled.key,
            sidecarFolder: '',
            confidence: 'high',
            method: 'host-bundled-mcp',
            virtualMeta: bundled,
          };
          break;
        }
        for (const um of matcher.userMcpNeedles || []) {
          if (lowerCmd.includes(um.needle)) {
            hit = {
              pluginDir: `__user_mcp:${um.serverKey}`,
              sidecarFolder: '',
              confidence: 'high',
              method: 'user-mcp-cmdline',
              virtualMeta: {
                kind: 'user-mcp',
                key: `__user_mcp:${um.serverKey}`,
                pkgName: um.serverKey,
                displayName: um.serverKey,
                subLabel: `mcp_config.json · ${um.serverKey}`,
              },
            };
            break;
          }
        }
        if (hit) break;
      }
    }

    if (hit) {
      grp.attribution = hit;
      const isSidecarHit =
        hit.method !== 'mcp-cmdline-match' &&
        hit.method !== 'host-bundled-mcp' &&
        hit.method !== 'user-mcp-cmdline' &&
        (hit.method !== 'cmdline-path-match' ||
          orderedMembers.some((m) => /sidecar_sdk|register_loader\.js|agy-node\.cmd|\/sidecars\//i.test(normLowerPath(m.cmd))));
      if (grp.isActive && hit.pluginDir && isSidecarHit) {
        markSidecarClaimed(hit.pluginDir, hit.sidecarFolder);
      }
    }
  }

  // Pass 2 (Tier 2B): Start-time window correlation for remaining unmatched groups
  const startEvents = Array.isArray(hints.startEvents) ? hints.startEvents : [];
  for (const grp of pluginGroups) {
    if (grp.attribution || !grp.startedMs) continue;
    let bestEv = null;
    let bestDiff = Infinity;
    for (const ev of startEvents) {
      if (!ev?.startedMs || !ev?.pluginDir) continue;
      const diff = Math.abs(ev.startedMs - grp.startedMs);
      if (diff > START_TIME_MATCH_WINDOW_MS) continue;
      const canonical = resolveCanonicalPluginDir(ev.pluginDir, pluginLookupByDir, pluginLookupBySlot);
      const canonicalKey = canonical.toLowerCase();
      const plgMeta = pluginLookupByDir.get(canonicalKey) || pluginLookupBySlot.get(canonicalKey) || null;
      if (plgMeta && plgMeta.hostEnabled === false) continue;
      const expectedSidecarCount = Math.max(1, plgMeta?.sidecarEntries?.length || 1);
      if (grp.isActive) {
        if (ev.sidecarFolder && claimedSidecarKeys.has(`${canonicalKey}::${String(ev.sidecarFolder).toLowerCase()}`)) {
          continue;
        }
        if ((claimedSidecarCounts.get(canonicalKey) || 0) >= expectedSidecarCount) continue;
      }
      if (diff < bestDiff) {
        bestDiff = diff;
        bestEv = { canonical, ev };
      }
    }
    if (bestEv) {
      grp.attribution = {
        pluginDir: bestEv.canonical,
        sidecarFolder: bestEv.ev.sidecarFolder || '',
        confidence: 'medium',
        method: 'start-time-match',
      };
      if (grp.isActive) markSidecarClaimed(bestEv.canonical, bestEv.ev.sidecarFolder || '');
    } else {
      grp.attribution = {
        pluginDir: `__unattributed_${grp.serverPid}`,
        sidecarFolder: '',
        confidence: 'low',
        method: 'unattributed',
        virtualMeta: {
          kind: 'unattributed',
          key: `__unattributed_${grp.serverPid}`,
          pkgName: `PID ${grp.serverPid}`,
          displayName: `未归属进程 (PID ${grp.serverPid})`,
          subLabel: `PID ${grp.serverPid}`,
        },
      };
    }
  }

  // 5. Classify remaining Antigravity host processes (LS active/orphan, GPU, Renderer, Main/Util)
  const classifiedRows = [];
  const killableOrphans = [];
  const seenClassifiedPids = new Set(claimedInPluginGroups);

  for (const grp of pluginGroups) {
    const catId = grp.isActive ? 'plugin_sidecar_mcp_active' : 'orphan_sidecar_mcp';
    const plgMeta =
      pluginLookupByDir.get(grp.attribution.pluginDir.toLowerCase()) ||
      pluginLookupBySlot.get(grp.attribution.pluginDir.toLowerCase()) ||
      null;
    const ownerLabel = plgMeta?.displayName || grp.attribution.virtualMeta?.displayName || grp.attribution.pluginDir;
    for (const m of grp.members) {
      classifiedRows.push({
        pid: m.pid,
        ppid: m.ppid,
        name: m.name,
        category: catId,
        pluginDir: grp.attribution.pluginDir,
        ownerLabel,
        role: m.pid === grp.serverPid ? 'server' : m.name.toLowerCase() === 'cmd.exe' ? 'shell' : 'child',
        privateBytes: m.privateBytes,
        workingSetBytes: m.workingSetBytes,
        cpuSec: m.cpuSec,
        startedMs: m.startedMs,
        ports: listeningPortsByPid.get(m.pid) || [],
        killable: grp.killable,
        cmd: m.cmd,
      });
    }
    if (grp.killable) {
      for (const m of grp.members) {
        killableOrphans.push({
          pid: m.pid,
          ppid: m.ppid,
          name: m.name,
          category: 'orphan_sidecar_mcp',
          pluginDir: grp.attribution.pluginDir,
          ownerLabel,
          privateBytes: m.privateBytes,
          workingSetBytes: m.workingSetBytes,
          startedMs: m.startedMs,
          reason: grp.reason,
        });
      }
    }
  }

  // Active LS + its conhost children
  for (const lsPid of activeLsPids) {
    if (seenClassifiedPids.has(lsPid)) continue;
    const lsProc = procByPid.get(lsPid);
    if (!lsProc) continue;
    seenClassifiedPids.add(lsPid);
    classifiedRows.push({
      pid: lsProc.pid,
      ppid: lsProc.ppid,
      name: lsProc.name,
      category: 'language_server_active',
      ownerLabel: 'Antigravity Language Server',
      role: 'ls',
      privateBytes: lsProc.privateBytes,
      workingSetBytes: lsProc.workingSetBytes,
      cpuSec: lsProc.cpuSec,
      startedMs: lsProc.startedMs,
      ports: listeningPortsByPid.get(lsProc.pid) || [],
      killable: false,
      cmd: lsProc.cmd,
    });
    for (const ch of childrenByPpid.get(lsPid) || []) {
      if (selfSubtreePids.has(ch.pid) || seenClassifiedPids.has(ch.pid)) continue;
      if (ch.name.toLowerCase() === 'conhost.exe') {
        seenClassifiedPids.add(ch.pid);
        classifiedRows.push({
          pid: ch.pid,
          ppid: ch.ppid,
          name: ch.name,
          category: 'language_server_active',
          ownerLabel: 'Antigravity Language Server (conhost)',
          role: 'conhost',
          privateBytes: ch.privateBytes,
          workingSetBytes: ch.workingSetBytes,
          cpuSec: ch.cpuSec,
          startedMs: ch.startedMs,
          ports: [],
          killable: false,
          cmd: ch.cmd,
        });
      }
    }
  }

  // Orphan language_server.exe (agentapi or dead parent) + direct conhost
  for (const proc of processes) {
    if (selfSubtreePids.has(proc.pid) || seenClassifiedPids.has(proc.pid)) continue;
    if (proc.name.toLowerCase() !== 'language_server.exe') continue;
    const lowerExe = normLowerPath(proc.exe);
    const lowerCmd = normLowerPath(proc.cmd);
    if (!lowerExe.includes('antigravity') && !lowerCmd.includes('antigravity')) continue;
    seenClassifiedPids.add(proc.pid);
    const parentDead = !procByPid.has(proc.ppid);
    const isOrphanKillable = parentDead && (lowerCmd.includes('agentapi') || mainElectronPids.size === 0);
    const reason = lowerCmd.includes('agentapi')
      ? `遗留的 language_server agentapi CLI 进程（原父进程 PID ${proc.ppid} 已退出）`
      : `孤立的 language_server.exe（原父进程 PID ${proc.ppid} 已退出）`;

    classifiedRows.push({
      pid: proc.pid,
      ppid: proc.ppid,
      name: proc.name,
      category: 'orphan_ls_cli',
      ownerLabel: lowerCmd.includes('agentapi') ? 'language_server agentapi (孤儿)' : 'language_server (孤儿)',
      role: 'orphan-ls',
      privateBytes: proc.privateBytes,
      workingSetBytes: proc.workingSetBytes,
      cpuSec: proc.cpuSec,
      startedMs: proc.startedMs,
      ports: listeningPortsByPid.get(proc.pid) || [],
      killable: isOrphanKillable,
      cmd: proc.cmd,
    });
    if (isOrphanKillable) {
      killableOrphans.push({
        pid: proc.pid,
        ppid: proc.ppid,
        name: proc.name,
        category: 'orphan_ls_cli',
        pluginDir: '',
        ownerLabel: lowerCmd.includes('agentapi') ? 'language_server agentapi' : 'language_server',
        privateBytes: proc.privateBytes,
        workingSetBytes: proc.workingSetBytes,
        startedMs: proc.startedMs,
        reason,
      });
    }

    for (const ch of childrenByPpid.get(proc.pid) || []) {
      if (selfSubtreePids.has(ch.pid) || seenClassifiedPids.has(ch.pid)) continue;
      if (ch.name.toLowerCase() === 'conhost.exe') {
        seenClassifiedPids.add(ch.pid);
        classifiedRows.push({
          pid: ch.pid,
          ppid: ch.ppid,
          name: ch.name,
          category: 'orphan_ls_cli',
          ownerLabel: 'language_server conhost (孤儿)',
          role: 'conhost',
          privateBytes: ch.privateBytes,
          workingSetBytes: ch.workingSetBytes,
          cpuSec: ch.cpuSec,
          startedMs: ch.startedMs,
          ports: [],
          killable: isOrphanKillable,
          cmd: ch.cmd,
        });
        if (isOrphanKillable) {
          killableOrphans.push({
            pid: ch.pid,
            ppid: ch.ppid,
            name: ch.name,
            category: 'orphan_ls_cli',
            pluginDir: '',
            ownerLabel: 'language_server conhost',
            privateBytes: ch.privateBytes,
            workingSetBytes: ch.workingSetBytes,
            startedMs: ch.startedMs,
            reason,
          });
        }
      }
    }
  }

  // Remaining Antigravity.exe (main, gpu, renderer, utility)
  const rendererRows = [];
  for (const proc of processes) {
    if (selfSubtreePids.has(proc.pid) || seenClassifiedPids.has(proc.pid)) continue;
    if (proc.name.toLowerCase() !== 'antigravity.exe') continue;
    seenClassifiedPids.add(proc.pid);
    const lowerCmd = normLowerPath(proc.cmd);
    const hostAlive = mainElectronPids.has(proc.pid) || hasAncestorIn(proc.pid, mainElectronPids, procByPid);

    if (/--type=gpu-process/i.test(lowerCmd)) {
      classifiedRows.push({
        pid: proc.pid,
        ppid: proc.ppid,
        name: proc.name,
        category: 'electron_gpu',
        ownerLabel: hostAlive ? 'Electron GPU 进程' : 'Electron GPU (孤儿)',
        role: 'gpu',
        privateBytes: proc.privateBytes,
        workingSetBytes: proc.workingSetBytes,
        cpuSec: proc.cpuSec,
        startedMs: proc.startedMs,
        ports: [],
        killable: false,
        cmd: proc.cmd,
      });
    } else if (/--type=renderer/i.test(lowerCmd)) {
      const isWebview = /--webview-tag|\bguest\b/i.test(lowerCmd);
      const row = {
        pid: proc.pid,
        ppid: proc.ppid,
        name: proc.name,
        category: 'electron_renderer',
        ownerLabel: isWebview ? 'Sidecar / Webview 渲染器' : '主窗口 / 视图渲染器',
        role: isWebview ? 'webview-renderer' : 'renderer',
        privateBytes: proc.privateBytes,
        workingSetBytes: proc.workingSetBytes,
        cpuSec: proc.cpuSec,
        startedMs: proc.startedMs,
        ports: [],
        killable: false,
        cmd: proc.cmd,
      };
      classifiedRows.push(row);
      rendererRows.push(row);
    } else {
      classifiedRows.push({
        pid: proc.pid,
        ppid: proc.ppid,
        name: proc.name,
        category: 'electron_main_and_util',
        ownerLabel: mainElectronPids.has(proc.pid) ? 'Antigravity 主进程' : 'Electron 工具 / 崩溃处理进程',
        role: mainElectronPids.has(proc.pid) ? 'main' : 'utility',
        privateBytes: proc.privateBytes,
        workingSetBytes: proc.workingSetBytes,
        cpuSec: proc.cpuSec,
        startedMs: proc.startedMs,
        ports: listeningPortsByPid.get(proc.pid) || [],
        killable: false,
        cmd: proc.cmd,
      });
    }
  }

  // 6. Aggregate categories & host totals
  const categoryMap = new Map(
    MEMORY_CATEGORIES.map((c) => [
      c.id,
      { id: c.id, label: c.label, isOrphan: c.isOrphan, count: 0, privateBytes: 0, workingSetBytes: 0, cpuSec: 0 },
    ]),
  );
  let totalPrivateBytes = 0;
  let totalWorkingSetBytes = 0;
  let totalCpuSec = 0;
  let orphanProcessCount = 0;
  let orphanPrivateBytes = 0;
  let orphanWorkingSetBytes = 0;

  for (const r of classifiedRows) {
    totalPrivateBytes += r.privateBytes;
    totalWorkingSetBytes += r.workingSetBytes;
    totalCpuSec += r.cpuSec;
    const cat = categoryMap.get(r.category);
    if (cat) {
      cat.count += 1;
      cat.privateBytes += r.privateBytes;
      cat.workingSetBytes += r.workingSetBytes;
      cat.cpuSec = Math.round((cat.cpuSec + r.cpuSec) * 10) / 10;
      if (cat.isOrphan) {
        orphanProcessCount += 1;
        orphanPrivateBytes += r.privateBytes;
        orphanWorkingSetBytes += r.workingSetBytes;
      }
    }
  }

  // 7. Classify sidecar_data folders & associate per-plugin cache sizes
  const activeKeySet = new Set();
  const disabledInstalledKeySet = new Set();
  const builtinKeySet = new Set();
  const vaultKeySet = new Set();
  const addPluginKeys = (plg, targetSet) => {
    if (plg.dir) targetSet.add(plg.dir.toLowerCase());
    if (plg.name) targetSet.add(plg.name.toLowerCase());
    if (plg.slotKey) targetSet.add(plg.slotKey.toLowerCase());
    for (const sc of plg.sidecarEntries || []) {
      if (sc.sidecarFolder) targetSet.add(sc.sidecarFolder.toLowerCase());
    }
  };
  for (const plg of activePlugins) {
    addPluginKeys(plg, plg.hostEnabled === false ? disabledInstalledKeySet : activeKeySet);
  }
  for (const plg of builtinPlugins) {
    addPluginKeys(plg, builtinKeySet);
  }
  for (const sk of vaultSlotKeys || []) {
    if (sk) vaultKeySet.add(String(sk).toLowerCase());
  }
  for (const od of vaultOriginalDirs || []) {
    if (od) vaultKeySet.add(String(od).toLowerCase());
  }
  for (const grp of pluginGroups) {
    if (grp.attribution?.pluginDir && !grp.attribution.pluginDir.startsWith('__')) {
      const k = grp.attribution.pluginDir.toLowerCase();
      if (!disabledInstalledKeySet.has(k)) activeKeySet.add(k);
    }
  }

  const sidecarDataFolders = [];
  const sidecarFolderByKey = new Map();
  let staleSidecarDataBytes = 0;
  let staleSidecarDataCount = 0;
  let staleSidecarDataNonEmptyCount = 0;

  for (const item of sidecarInventory?.folders || []) {
    const low = item.folder.toLowerCase();
    let status = 'orphaned_uninstalled';
    let cleanable = false;
    let reason = '对应插件已不在当前启用列表或 Vault 离线库中，属于卸载遗留缓存。';

    if (builtinKeySet.has(low)) {
      status = 'builtin';
      reason = '内置插件运行数据目录';
    } else if (activeKeySet.has(low)) {
      status = 'active';
      reason = '当前已启用插件的运行数据目录';
    } else if (disabledInstalledKeySet.has(low)) {
      status = 'disabled_installed';
      reason = '该插件当前在 Antigravity 中原生已禁用（已保护其数据，防止重新启用后配置丢失）';
    } else if (vaultKeySet.has(low)) {
      status = 'parked_in_vault';
      reason = '该插件已停泊在 AGY Vault 离线库中，保留其数据以防恢复后配置丢失';
    } else if (item.hasAgyMarketDisabledPlugins) {
      status = 'protected_market_disabled';
      reason = '包含 AGY Market 停用插件目录，已保护禁止误删';
    } else if (nowMs - Number(item.latestMtimeMs || 0) < RECENT_WRITE_GUARD_MS) {
      status = 'orphaned_recent';
      reason = '60 秒内仍有写入活动，暂不允许删除';
    } else {
      status = 'orphaned_uninstalled';
      cleanable = true;
      staleSidecarDataBytes += item.totalBytes;
      staleSidecarDataCount += 1;
      if (item.totalBytes > 0 || item.fileCount > 0) staleSidecarDataNonEmptyCount += 1;
      if (item.totalBytes === 0 && item.fileCount === 0) {
        reason = '对应插件已卸载，当前仅剩空壳目录（0 文件 / 0 B），可按需移除。';
      }
    }

    const entry = {
      ...item,
      status,
      cleanable,
      reason,
    };
    sidecarDataFolders.push(entry);
    sidecarFolderByKey.set(low, entry);
  }
  sidecarDataFolders.sort((a, b) => b.totalBytes - a.totalBytes);

  // 8. Build combined per-plugin rows
  const pluginEntryMap = new Map();
  function ensurePluginRow(pluginKey, plgMeta = null, virtualMeta = null) {
    const low = pluginKey.toLowerCase();
    if (pluginEntryMap.has(low)) return pluginEntryMap.get(low);
    const sidecarFolderEntry = plgMeta
      ? sidecarFolderByKey.get(low) ||
        (plgMeta?.slotKey ? sidecarFolderByKey.get(plgMeta.slotKey.toLowerCase()) : null) ||
        null
      : null;
    const rulesTokens = plgMeta?.capabilities?.rulesEstimatedTokens || 0;
    const skillMetaTokens = plgMeta?.capabilities?.skillsMetaEstimatedTokens || 0;
    const enhancementKinds = plgMeta?.capabilities?.hostEnhancementKind || [];
    const hasCdpEnhancement = enhancementKinds.includes('cdp');
    const hasAsarEnhancement = enhancementKinds.includes('app-asar');
    const vKind = !plgMeta && virtualMeta?.kind ? virtualMeta.kind : '';

    const row = {
      pluginKey,
      dir: plgMeta?.dir || virtualMeta?.pkgName || pluginKey,
      slotKey: plgMeta?.slotKey || virtualMeta?.pkgName || pluginKey,
      displayName: plgMeta?.displayName || virtualMeta?.displayName || pluginKey,
      subLabel: !plgMeta && virtualMeta?.subLabel ? virtualMeta.subLabel : '',
      version: plgMeta?.version || '',
      origin: plgMeta?.origin || vKind || 'unattributed',
      isBuiltin: Boolean(plgMeta?.isBuiltin || vKind === 'builtin-mcp'),
      isSelf: Boolean(plgMeta?.isSelf),
      isInstalled: Boolean(plgMeta && !plgMeta.isBuiltin),
      hostEnabled: plgMeta ? Boolean(plgMeta.hostEnabled) : vKind === 'builtin-mcp' || vKind === 'user-mcp',
      canParkInVault: Boolean(plgMeta && !plgMeta.isBuiltin && !plgMeta.isSelf),
      badges: plgMeta?.capabilities?.badges || [],
      hasCdpEnhancement,
      hasAsarEnhancement,
      activeProcessCount: 0,
      activePrivateBytes: 0,
      activeWorkingSetBytes: 0,
      activeCpuSec: 0,
      orphanProcessCount: 0,
      orphanPrivateBytes: 0,
      orphanWorkingSetBytes: 0,
      totalPrivateBytes: 0,
      totalWorkingSetBytes: 0,
      listeningPorts: [],
      attributionMethods: [],
      processes: [],
      skillCount: plgMeta?.skills?.length || 0,
      rulesEstimatedTokens: rulesTokens,
      skillsMetaEstimatedTokens: skillMetaTokens,
      totalStaticTokens: rulesTokens + skillMetaTokens,
      diskBytes: plgMeta?.stats?.totalBytes || 0,
      sidecarDataBytes: sidecarFolderEntry?.totalBytes || 0,
      sidecarDataFileCount: sidecarFolderEntry?.fileCount || 0,
      riskFlags: [],
    };
    pluginEntryMap.set(low, row);
    return row;
  }

  for (const plg of allKnownPlugins) {
    ensurePluginRow(plg.dir, plg);
  }

  for (const grp of pluginGroups) {
    const key = grp.attribution.pluginDir;
    const plgMeta =
      pluginLookupByDir.get(key.toLowerCase()) || pluginLookupBySlot.get(key.toLowerCase()) || null;
    const row = ensurePluginRow(plgMeta?.dir || key, plgMeta, grp.attribution.virtualMeta || null);
    if (grp.attribution.method && !row.attributionMethods.includes(grp.attribution.method)) {
      row.attributionMethods.push(grp.attribution.method);
    }
    for (const pt of grp.listeningPorts) {
      if (!row.listeningPorts.includes(pt)) row.listeningPorts.push(pt);
    }
    if (grp.isActive) {
      row.activeProcessCount += grp.members.length;
      row.activePrivateBytes += grp.privateBytes;
      row.activeWorkingSetBytes += grp.workingSetBytes;
      row.activeCpuSec = Math.round((row.activeCpuSec + grp.cpuSec) * 10) / 10;
    } else {
      row.orphanProcessCount += grp.members.length;
      row.orphanPrivateBytes += grp.privateBytes;
      row.orphanWorkingSetBytes += grp.workingSetBytes;
    }
    row.totalPrivateBytes = row.activePrivateBytes + row.orphanPrivateBytes;
    row.totalWorkingSetBytes = row.activeWorkingSetBytes + row.orphanWorkingSetBytes;

    for (const m of grp.members) {
      row.processes.push({
        pid: m.pid,
        ppid: m.ppid,
        name: m.name,
        isActive: grp.isActive,
        killable: grp.killable,
        isWorkerChild: m.pid !== grp.serverPid && m.name.toLowerCase() !== 'cmd.exe' && m.name.toLowerCase() !== 'conhost.exe',
        privateBytes: m.privateBytes,
        workingSetBytes: m.workingSetBytes,
        cpuSec: m.cpuSec,
        ports: listeningPortsByPid.get(m.pid) || [],
        method: grp.attribution.method,
        confidence: grp.attribution.confidence,
        cmd: m.cmd,
      });
    }
  }

  const plugins = [...pluginEntryMap.values()];
  for (const row of plugins) {
    row.listeningPorts.sort((a, b) => a - b);
    if (row.activePrivateBytes >= 150 * 1024 * 1024 || row.activeWorkingSetBytes >= 220 * 1024 * 1024) {
      row.riskFlags.push('heavy-ram');
    }
    if (row.orphanProcessCount > 0) {
      row.riskFlags.push('orphan-leak');
    }
    if (row.processes.some((p) => p.isWorkerChild)) {
      row.riskFlags.push('worker-burst');
    }
    if (row.hasCdpEnhancement && (row.isBuiltin || row.hostEnabled || row.activeProcessCount > 0)) {
      row.riskFlags.push('cdp-amplifier');
    }
    if (row.hostEnabled !== false && row.totalStaticTokens >= 1500) {
      row.riskFlags.push('high-token');
    }
  }

  plugins.sort((a, b) => {
    if (b.totalPrivateBytes !== a.totalPrivateBytes) return b.totalPrivateBytes - a.totalPrivateBytes;
    const aEnabled = a.hostEnabled !== false ? 1 : 0;
    const bEnabled = b.hostEnabled !== false ? 1 : 0;
    if (bEnabled !== aEnabled) return bEnabled - aEnabled;
    if (b.totalStaticTokens !== a.totalStaticTokens) return b.totalStaticTokens - a.totalStaticTokens;
    return a.displayName.localeCompare(b.displayName, 'zh-CN');
  });

  // 9. Advisories & host renderer insights
  const cdpActivePlugins = plugins.filter((p) => p.hasCdpEnhancement && (p.hostEnabled || p.activeProcessCount > 0));
  const disabledRunningPlugins = plugins.filter(
    (p) => p.isInstalled && p.hostEnabled === false && (p.activeProcessCount > 0 || p.orphanProcessCount > 0),
  );
  const rendererMaxCpuSec = rendererRows.reduce((max, r) => Math.max(max, r.cpuSec), 0);
  const advisories = [];

  if (killableOrphans.length > 0) {
    const killPriv = killableOrphans.reduce((acc, o) => acc + o.privateBytes, 0);
    const killWs = killableOrphans.reduce((acc, o) => acc + o.workingSetBytes, 0);
    advisories.push({
      id: 'orphan-processes',
      severity: 'critical',
      title: `发现 ${killableOrphans.length} 个已确认父进程退出的僵尸/孤儿进程`,
      detail: `共白白占用 ${(killPriv / (1024 * 1024)).toFixed(1)} MB 私有内存（Working Set ${(killWs / (1024 * 1024)).toFixed(1)} MB），可在下方安全一键清理而不影响当前主窗口。`,
    });
  }

  if (disabledRunningPlugins.length > 0) {
    advisories.push({
      id: 'disabled-plugin-processes',
      severity: 'warning',
      title: `检测到 ${disabledRunningPlugins.length} 个原生已禁用插件仍有关联进程`,
      detail: `${disabledRunningPlugins.map((p) => p.displayName).join('、')} 在 config.json 中为禁用状态，但仍观察到运行时或孤儿进程，建议核查进程明细或考虑彻底停用入库。`,
    });
  }

  if (cdpActivePlugins.length >= 2) {
    advisories.push({
      id: 'cdp-competition',
      severity: 'warning',
      title: `检测到 ${cdpActivePlugins.length} 个 CDP 宿主增强插件同时启用`,
      detail: `${cdpActivePlugins.map((p) => p.displayName).join('、')} 均向主渲染窗口注入脚本/监听 DOM，可能间接推高共享主渲染器与 GPU 进程开销（无法按字节切分，仅做风险提示；当前渲染器最高累计 CPU ${rendererMaxCpuSec.toFixed(1)}s）。`,
    });
  } else if (cdpActivePlugins.length === 1) {
    advisories.push({
      id: 'cdp-boundary',
      severity: 'info',
      title: `插件「${cdpActivePlugins[0].displayName}」启用了 CDP 宿主注入`,
      detail: `若长时间对话后出现主窗口 Renderer/GPU 进程膨胀，需结合该插件的 DOM 观察与轮询策略一并排查（当前渲染器最高累计 CPU ${rendererMaxCpuSec.toFixed(1)}s）。`,
    });
  }

  if (staleSidecarDataBytes > 0 || staleSidecarDataNonEmptyCount > 0) {
    const sizeText =
      staleSidecarDataBytes >= 1024 * 1024
        ? `${(staleSidecarDataBytes / (1024 * 1024)).toFixed(2)} MB`
        : `${Math.max(1, Math.round(staleSidecarDataBytes / 1024))} KB`;
    advisories.push({
      id: 'stale-sidecar-data',
      severity: 'info',
      title: `发现 ${staleSidecarDataCount} 个已卸载插件遗留的 sidecar_data 缓存目录`,
      detail: `合计占用 ${sizeText} 磁盘空间，已排除所有已启用/原生禁用/内置插件及 AGY Vault 离线库关联目录，可按需清理。`,
    });
  }

  const killablePrivateBytes = killableOrphans.reduce((s, o) => s + o.privateBytes, 0);
  const killableWorkingSetBytes = killableOrphans.reduce((s, o) => s + o.workingSetBytes, 0);
  const pluginActiveCat = categoryMap.get('plugin_sidecar_mcp_active');
  const pluginActivePluginCount = plugins.filter((p) => p.activeProcessCount > 0).length;
  const disabledPluginCount = plugins.filter((p) => p.isInstalled && p.hostEnabled === false).length;
  const totalStaticTokens = plugins
    .filter((p) => p.hostEnabled !== false)
    .reduce((s, p) => s + p.totalStaticTokens, 0);
  const totalSidecarDataBytes = sidecarDataFolders.reduce((s, f) => s + f.totalBytes, 0);

  return {
    capturedAt,
    elapsedMs,
    platform,
    supported,
    hostRunning: mainElectronPids.size > 0 || activeLsPids.size > 0,
    osMemory: {
      totalBytes: Number(osMemory.totalBytes || 0),
      freeBytes: Number(osMemory.freeBytes || 0),
      usedBytes: Math.max(0, Number(osMemory.totalBytes || 0) - Number(osMemory.freeBytes || 0)),
    },
    summary: {
      processCount: classifiedRows.length,
      totalPrivateBytes,
      totalWorkingSetBytes,
      totalCpuSec: Math.round(totalCpuSec * 10) / 10,
      pluginActiveCount: pluginActiveCat?.count || 0,
      pluginActivePluginCount,
      pluginActivePrivateBytes: pluginActiveCat?.privateBytes || 0,
      pluginActiveWorkingSetBytes: pluginActiveCat?.workingSetBytes || 0,
      orphanProcessCount,
      orphanPrivateBytes,
      orphanWorkingSetBytes,
      killableOrphanCount: killableOrphans.length,
      killablePrivateBytes,
      killableWorkingSetBytes,
      disabledPluginCount,
      totalStaticTokens,
      totalSidecarDataBytes,
      staleSidecarDataCount,
      staleSidecarDataNonEmptyCount,
      staleSidecarDataBytes,
      rendererCount: rendererRows.length,
      rendererMaxCpuSec,
    },
    selfConsoleProcess: selfProc
      ? {
          pid: selfProc.pid,
          privateBytes: selfProc.privateBytes,
          workingSetBytes: selfProc.workingSetBytes,
          cpuSec: selfProc.cpuSec,
        }
      : null,
    categories: MEMORY_CATEGORIES.map((c) => categoryMap.get(c.id)),
    plugins,
    killableOrphans,
    processes: classifiedRows.sort((a, b) => b.privateBytes - a.privateBytes),
    sidecarDataFolders,
    advisories,
  };
}

export function computeMemoryDelta(currentReport, baselineReport) {
  if (!currentReport || !baselineReport) return null;
  const curMs = Date.parse(currentReport.capturedAt || '');
  const baseMs = Date.parse(baselineReport.capturedAt || '');
  const elapsedSec = Number.isFinite(curMs) && Number.isFinite(baseMs) ? Math.max(0, Math.round((curMs - baseMs) / 1000)) : 0;

  const baseCatMap = new Map((baselineReport.categories || []).map((c) => [c.id, c]));
  const categoryDeltas = {};
  for (const cat of currentReport.categories || []) {
    const prev = baseCatMap.get(cat.id) || { privateBytes: 0, workingSetBytes: 0, count: 0 };
    categoryDeltas[cat.id] = {
      privateDeltaBytes: cat.privateBytes - prev.privateBytes,
      workingSetDeltaBytes: cat.workingSetBytes - prev.workingSetBytes,
      countDelta: cat.count - prev.count,
    };
  }

  const basePluginMap = new Map((baselineReport.plugins || []).map((p) => [p.pluginKey.toLowerCase(), p]));
  const pluginDeltas = {};
  for (const plg of currentReport.plugins || []) {
    const prev = basePluginMap.get(plg.pluginKey.toLowerCase()) || {
      totalPrivateBytes: 0,
      totalWorkingSetBytes: 0,
      activeProcessCount: 0,
    };
    pluginDeltas[plg.pluginKey] = {
      privateDeltaBytes: plg.totalPrivateBytes - prev.totalPrivateBytes,
      workingSetDeltaBytes: plg.totalWorkingSetBytes - prev.totalWorkingSetBytes,
      countDelta: plg.activeProcessCount + plg.orphanProcessCount - (prev.activeProcessCount + (prev.orphanProcessCount || 0)),
    };
  }

  return {
    baselineCapturedAt: baselineReport.capturedAt,
    elapsedSec,
    totalPrivateDeltaBytes:
      (currentReport.summary?.totalPrivateBytes || 0) - (baselineReport.summary?.totalPrivateBytes || 0),
    totalWorkingSetDeltaBytes:
      (currentReport.summary?.totalWorkingSetBytes || 0) - (baselineReport.summary?.totalWorkingSetBytes || 0),
    processCountDelta:
      (currentReport.summary?.processCount || 0) - (baselineReport.summary?.processCount || 0),
    categoryDeltas,
    pluginDeltas,
  };
}

export function loadLastMemoryReport(controlDir = resolveControlDir()) {
  const file = resolveLastMemoryReportPath(controlDir);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveLastMemoryReport(controlDir = resolveControlDir(), report) {
  if (!report || typeof report !== 'object') return;
  const file = resolveLastMemoryReportPath(controlDir);
  mkdirSync(join(resolveControlDir(controlDir), 'runtime'), { recursive: true });
  writeJsonAtomic(file, report);
}

export async function analyzeMemoryLive({
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir = '',
  vaultDir = '',
  builtinPluginsDir = '',
  sidecarDataDir = '',
  selfPid = process.pid,
  collectTelemetryFn = collectWindowsProcessTelemetry,
} = {}) {
  const startedAt = Date.now();
  const resolvedControl = resolveControlDir(controlDir);
  const resolvedConfig = resolveAntigravityConfigDir(configDir);
  const resolvedPlugins = resolvePluginsDir(resolvedConfig, pluginsDir);
  const resolvedBuiltin = resolveBuiltinPluginsDir(builtinPluginsDir);
  const resolvedSidecarData = resolveSidecarDataDir(sidecarDataDir);

  const [telemetry, vaultState, builtinScan, activeScan] = await Promise.all([
    Promise.resolve(collectTelemetryFn()),
    Promise.resolve(
      getFullVaultState({
        controlDir: resolvedControl,
        configDir: resolvedConfig,
        pluginsDir: resolvedPlugins,
        vaultDir: vaultDir || undefined,
      }),
    ),
    Promise.resolve(scanBuiltinPlugins({ builtinPluginsDir: resolvedBuiltin, configDir: resolvedConfig })),
    Promise.resolve(scanActivePlugins({ configDir: resolvedConfig, pluginsDir: resolvedPlugins })),
  ]);

  const sidecarInventory = collectSidecarDataInventory(resolvedSidecarData);
  const vaultSlotKeys = (vaultState.slots || []).map((s) => s.slotKey).filter(Boolean);
  const vaultOriginalDirs = [];
  for (const s of vaultState.slots || []) {
    for (const v of s.variants || []) {
      if (v.originalDir) vaultOriginalDirs.push(v.originalDir);
    }
  }

  const report = analyzeMemorySnapshot({
    capturedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    platform: telemetry.platform || process.platform,
    supported: telemetry.supported !== false,
    osMemory: telemetry.osMemory || { totalBytes: totalmem(), freeBytes: freemem() },
    processes: telemetry.processes || [],
    listeningPortsByPid: telemetry.listeningPortsByPid || new Map(),
    sidecarInventory,
    activePlugins: activeScan.installed || [],
    builtinPlugins: builtinScan.installed || [],
    userMcpServers: activeScan.userMcpServerDefs || [],
    vaultSlotKeys,
    vaultOriginalDirs,
    selfPid,
  });

  const priorLive = loadLastMemoryReport(resolvedControl);
  if (report.hostRunning) {
    const delta = priorLive ? computeMemoryDelta(report, priorLive) : null;
    saveLastMemoryReport(resolvedControl, report);
    return {
      ok: true,
      mode: 'live',
      report,
      delta,
      lastLiveSnapshot: null,
    };
  }

  return {
    ok: true,
    mode: 'offline',
    report,
    delta: null,
    lastLiveSnapshot: priorLive,
  };
}

export async function killVerifiedOrphanProcesses({
  pids = [],
  allKillable = false,
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir = '',
  vaultDir = '',
  builtinPluginsDir = '',
  sidecarDataDir = '',
  selfPid = process.pid,
  collectTelemetryFn = collectWindowsProcessTelemetry,
  killPidFn = null,
} = {}) {
  const before = await analyzeMemoryLive({
    controlDir,
    configDir,
    pluginsDir,
    vaultDir,
    builtinPluginsDir,
    sidecarDataDir,
    selfPid,
    collectTelemetryFn,
  });

  const killableMap = new Map(
    (before.report?.killableOrphans || []).map((o) => [o.pid, o]),
  );
  const requestedPids = allKillable
    ? [...killableMap.keys()]
    : [...new Set((Array.isArray(pids) ? pids : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))];

  const killedPids = [];
  const skippedPids = [];
  let freedPrivateBytes = 0;
  let freedWorkingSetBytes = 0;

  for (const pid of requestedPids) {
    if (pid === selfPid || pid === process.pid || !killableMap.has(pid)) {
      skippedPids.push(pid);
      continue;
    }
    const info = killableMap.get(pid);
    let killed = false;
    if (typeof killPidFn === 'function') {
      killed = Boolean(await killPidFn(pid));
    } else if (process.platform === 'win32') {
      try {
        await execFileAsync('taskkill.exe', ['/F', '/PID', String(pid)], {
          encoding: 'utf8',
          timeout: 4000,
          windowsHide: true,
        });
        killed = true;
      } catch {
        killed = false;
      }
    }
    if (killed) {
      killedPids.push(pid);
      freedPrivateBytes += info.privateBytes;
      freedWorkingSetBytes += info.workingSetBytes;
    } else {
      skippedPids.push(pid);
    }
  }

  if (killedPids.length > 0 && !killPidFn) {
    await new Promise((r) => setTimeout(r, 350));
  }

  const after = await analyzeMemoryLive({
    controlDir,
    configDir,
    pluginsDir,
    vaultDir,
    builtinPluginsDir,
    sidecarDataDir,
    selfPid,
    collectTelemetryFn,
  });

  return {
    ok: true,
    killedPids,
    skippedPids,
    freedPrivateBytes,
    freedWorkingSetBytes,
    analysis: after,
  };
}

export async function cleanVerifiedStaleSidecarData({
  folders = [],
  controlDir = resolveControlDir(),
  configDir = resolveAntigravityConfigDir(),
  pluginsDir = '',
  vaultDir = '',
  builtinPluginsDir = '',
  sidecarDataDir = '',
  selfPid = process.pid,
  collectTelemetryFn = collectWindowsProcessTelemetry,
} = {}) {
  const safeRequested = (Array.isArray(folders) ? folders : []).map((f) =>
    assertSafeSegment(f, 'ERR_INVALID_SIDECAR_FOLDER'),
  );
  const resolvedSidecarData = resolveSidecarDataDir(sidecarDataDir);
  const before = await analyzeMemoryLive({
    controlDir,
    configDir,
    pluginsDir,
    vaultDir,
    builtinPluginsDir,
    sidecarDataDir: resolvedSidecarData,
    selfPid,
    collectTelemetryFn,
  });

  const cleanableMap = new Map(
    (before.report?.sidecarDataFolders || [])
      .filter((f) => f.status === 'orphaned_uninstalled' && f.cleanable === true)
      .map((f) => [f.folder.toLowerCase(), f]),
  );

  const removed = [];
  const skipped = [];
  let totalFreedBytes = 0;

  for (const folder of [...new Set(safeRequested)]) {
    const verified = cleanableMap.get(folder.toLowerCase());
    if (!verified) {
      skipped.push({ folder, reason: '未通过清理安全校验（可能仍被活跃/内置插件或 AGY Vault 离线库引用）' });
      continue;
    }
    const targetPath = join(resolvedSidecarData, verified.folder);
    try {
      const lst = lstatSync(targetPath);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        skipped.push({ folder: verified.folder, reason: '目标不是普通目录或为符号链接，已跳过' });
        continue;
      }
      rmSync(targetPath, { recursive: true, force: true });
      removed.push({ folder: verified.folder, bytes: verified.totalBytes, fileCount: verified.fileCount });
      totalFreedBytes += verified.totalBytes;
    } catch (err) {
      skipped.push({ folder: verified.folder, reason: err?.message || '删除失败' });
    }
  }

  const after = await analyzeMemoryLive({
    controlDir,
    configDir,
    pluginsDir,
    vaultDir,
    builtinPluginsDir,
    sidecarDataDir: resolvedSidecarData,
    selfPid,
    collectTelemetryFn,
  });

  return {
    ok: true,
    removed,
    skipped,
    totalFreedBytes,
    analysis: after,
  };
}
