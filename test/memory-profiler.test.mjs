import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  analyzeMemoryLive,
  analyzeMemorySnapshot,
  cleanVerifiedStaleSidecarData,
  collectSidecarDataInventory,
  computeMemoryDelta,
  killVerifiedOrphanProcesses,
  parseNetstatListeningPorts,
  parseSidecarLogHints,
} from '../src/core/memory-profiler.mjs';
import { scanActivePlugins, scanBuiltinPlugins } from '../src/core/scanner.mjs';
import { parkPlugin } from '../src/core/vault-store.mjs';

function makePlugin(dir, name, version = '1.0.0', extra = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name, displayName: extra.displayName || name, version }), 'utf8');
  if (extra.skillDesc) {
    const skDir = join(dir, 'skills', 'demo_skill');
    mkdirSync(skDir, { recursive: true });
    writeFileSync(
      join(skDir, 'SKILL.md'),
      `---\nname: demo-skill\ndescription: |\n  ${extra.skillDesc}\n---\n# Demo\n`,
      'utf8',
    );
  }
  const sidecarList = Array.isArray(extra.sidecars) ? extra.sidecars : extra.sidecar ? [extra.sidecar] : [];
  for (const sc of sidecarList) {
    const scDir = join(dir, 'sidecars', sc.folder);
    mkdirSync(scDir, { recursive: true });
    writeFileSync(join(scDir, 'sidecar.json'), JSON.stringify(sc.manifest), 'utf8');
  }
  if (extra.mcp) {
    writeFileSync(join(dir, 'mcp_config.json'), JSON.stringify(extra.mcp), 'utf8');
  }
  if (extra.cdpFile) {
    writeFileSync(
      join(dir, 'helper.mjs'),
      `export const cdpKey = "webSocketDebuggerUrl";\n`,
      'utf8',
    );
  }
}

test('parseNetstatListeningPorts and parseSidecarLogHints extract IPv4/IPv6 ports and PID hints', () => {
  const netstatOut = `
  TCP    127.0.0.1:53347        0.0.0.0:0              LISTENING       45024
  TCP    [::1]:61282            [::]:0                 LISTENING       16772
  TCP    127.0.0.1:50000        127.0.0.1:51000        ESTABLISHED     45024
  TCP    0.0.0.0:61289          0.0.0.0:0              LISTENING       35988
`;
  const portMap = parseNetstatListeningPorts(netstatOut);
  assert.deepEqual(portMap.get(45024), [53347]);
  assert.deepEqual(portMap.get(16772), [61282]);
  assert.deepEqual(portMap.get(35988), [61289]);

  const logOut = [
    '=== sidecar "antigravity-thinking-translator/translator" started at 2026-12-01T20:04:44+08:00 ===',
    '[antigravity-thinking-translator] panel=http://127.0.0.1:63264 bridge=http://127.0.0.1:62533 pid=34308',
    '=== sidecar "agy-market/market_pane" started at 2026-12-01T20:01:57+08:00 ===',
    '[agy-market/market_pane] listening on http://127.0.0.1:53347 (pid=45024)',
  ].join('\n');
  const hints = parseSidecarLogHints(logOut, 'antigravity-thinking-translator', 'translator');
  assert.equal(hints.startEvents.length, 2);
  assert.equal(hints.byPid.some((x) => x.pid === 34308), true);
  assert.equal(hints.byPort.some((x) => x.port === 62533), true);
  assert.equal(hints.byPort.some((x) => x.port === 53347), true);
});

test('analyzeMemorySnapshot, delta, offline playback, and verified cleanup enforce strict attribution & safety', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-mem-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const builtinDir = join(root, 'builtin');
    const controlDir = join(root, 'control');
    const vaultDir = join(controlDir, 'vault');
    const sidecarDataDir = join(root, 'sidecar_data');

    makePlugin(join(pluginsDir, 'agy-vault'), 'agy-vault', '1.0.4', {
      sidecar: { folder: 'launcher_pane', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
    });
    makePlugin(join(pluginsDir, 'antigravity-thinking-translator'), 'antigravity-thinking-translator', '1.2.0', {
      cdpFile: true,
      sidecar: { folder: 'translator', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
    });
    makePlugin(join(pluginsDir, 'structural-biology'), 'structural-biology', '1.0.0', {
      sidecar: { folder: 'biomolecular_structure_viewer', manifest: { command: 'node', args: ['dist/server.cjs'], has_web_ui: true } },
      mcp: { mcpServers: { viewer: { command: 'agy-node', args: ['sidecars/biomolecular_structure_viewer/dist/mcp_entry.cjs'] } } },
    });
    makePlugin(join(pluginsDir, 'chem-skills'), 'chemistry', '1.0.0', {
      skillDesc: 'Computes RDKit molecular properties and descriptors across reaction schemes.',
    });
    makePlugin(join(pluginsDir, 'parked-plugin'), 'parked-plugin', '1.0.0');
    makePlugin(join(builtinDir, 'swarm'), 'swarm', '1.0.0', {
      sidecar: { folder: 'swarm_board', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
    });

    // Park one plugin into AGY Vault so its sidecar_data MUST stay protected
    parkPlugin({ dir: 'parked-plugin', configDir, pluginsDir, controlDir, vaultDir });

    mkdirSync(join(sidecarDataDir, 'antigravity-thinking-translator', 'translator', 'logs'), { recursive: true });
    writeFileSync(
      join(sidecarDataDir, 'antigravity-thinking-translator', 'translator', 'logs', 'sidecar.log'),
      '=== sidecar "antigravity-thinking-translator/translator" started at 2026-12-01T20:04:44+08:00 ===\n[translator] panel=http://127.0.0.1:61282 bridge=http://127.0.0.1:61332 pid=3001\n',
      'utf8',
    );
    mkdirSync(join(sidecarDataDir, 'swarm', 'swarm_board', 'logs'), { recursive: true });
    writeFileSync(
      join(sidecarDataDir, 'swarm', 'swarm_board', 'logs', 'sidecar.log'),
      '=== sidecar "swarm/swarm_board" started at 2026-12-01T20:01:57+08:00 ===\n[sidecar] listening on 127.0.0.1:61289\n',
      'utf8',
    );
    mkdirSync(join(sidecarDataDir, 'structural-biology', 'biomolecular_structure_viewer', 'logs'), { recursive: true });
    const bioStartIso = '2026-12-01T20:01:58+08:00';
    writeFileSync(
      join(sidecarDataDir, 'structural-biology', 'biomolecular_structure_viewer', 'logs', 'sidecar.log'),
      `=== sidecar "structural-biology/biomolecular_structure_viewer" started at ${bioStartIso} ===\n`,
      'utf8',
    );
    mkdirSync(join(sidecarDataDir, 'parked-plugin', 'panel', 'data'), { recursive: true });
    writeFileSync(join(sidecarDataDir, 'parked-plugin', 'panel', 'data', 'prefs.json'), '{"ok":true}', 'utf8');

    const staleDir = join(sidecarDataDir, 'removed-plugin-old');
    mkdirSync(join(staleDir, 'panel', 'data'), { recursive: true });
    const staleFile = join(staleDir, 'panel', 'data', 'cache.bin');
    writeFileSync(staleFile, Buffer.alloc(4096, 65));
    const oldTime = new Date(Date.now() - 3600_000);
    utimesSync(staleFile, oldTime, oldTime);
    utimesSync(staleDir, oldTime, oldTime);

    const translatorStartMs = Date.parse('2026-12-01T20:04:44+08:00') + 400;
    const swarmStartMs = Date.parse('2026-12-01T20:01:57+08:00') + 300;
    const activeScan = scanActivePlugins({ configDir, pluginsDir });
    const builtinScan = scanBuiltinPlugins({ builtinPluginsDir: builtinDir, configDir });
    const sidecarInventory = collectSidecarDataInventory(sidecarDataDir);
    const bioStartMs = Date.parse(bioStartIso) + 500;
    const MB = 1024 * 1024;

    const baseProcesses = [
      // Self AGY Vault console + sampler PowerShell child (MUST BE EXCLUDED)
      { pid: 9000, ppid: 1, name: 'node.exe', exe: 'node.exe', cmd: 'node.exe ".../agy-vault/src/server/standalone-main.mjs"', privateBytes: 50 * MB, workingSetBytes: 70 * MB, cpuSec: 1.2, startedMs: translatorStartMs },
      { pid: 9001, ppid: 9000, name: 'powershell.exe', exe: 'powershell.exe', cmd: 'powershell.exe Get-CimInstance Win32_Process', privateBytes: 40 * MB, workingSetBytes: 60 * MB, cpuSec: 0.4, startedMs: translatorStartMs },

      // Active Antigravity Host
      { pid: 100, ppid: 10, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --remote-debugging-port=0', privateBytes: 120 * MB, workingSetBytes: 200 * MB, cpuSec: 10, startedMs: swarmStartMs },
      { pid: 101, ppid: 100, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --type=gpu-process', privateBytes: 500 * MB, workingSetBytes: 540 * MB, cpuSec: 8, startedMs: swarmStartMs },
      { pid: 102, ppid: 100, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --type=renderer', privateBytes: 300 * MB, workingSetBytes: 420 * MB, cpuSec: 55, startedMs: swarmStartMs },
      { pid: 200, ppid: 100, name: 'language_server.exe', exe: 'C:\\Programs\\antigravity\\resources\\bin\\language_server.exe', cmd: 'language_server.exe --standalone --override_ide_name antigravity', privateBytes: 600 * MB, workingSetBytes: 620 * MB, cpuSec: 30, startedMs: swarmStartMs },

      // Translator active Sidecar + spawned agy.exe worker pool child (Tier 1A PID match + child rollup)
      { pid: 3000, ppid: 200, name: 'cmd.exe', exe: 'cmd.exe', cmd: 'cmd.exe /c ""agy-node.cmd" --import=file:///.../sidecar_sdk/register_loader.js main.mjs"', privateBytes: 4 * MB, workingSetBytes: 9 * MB, cpuSec: 0.1, startedMs: translatorStartMs },
      { pid: 3001, ppid: 3000, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js main.mjs', privateBytes: 80 * MB, workingSetBytes: 120 * MB, cpuSec: 4, startedMs: translatorStartMs },
      { pid: 3002, ppid: 3001, name: 'agy.exe', exe: 'agy.exe', cmd: 'agy.exe agentapi translate', privateBytes: 160 * MB, workingSetBytes: 190 * MB, cpuSec: 7, startedMs: translatorStartMs + 500 },

      // Swarm active Sidecar (Tier 1B Port match: port 61289 -> swarm)
      { pid: 4001, ppid: 200, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js main.mjs', privateBytes: 42 * MB, workingSetBytes: 110 * MB, cpuSec: 1.5, startedMs: swarmStartMs },

      // Structural Biology Sidecar (Tier 2A script match) + MCP stdio (Tier 2A MCP cmdline match)
      { pid: 5001, ppid: 200, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js dist/server.cjs', privateBytes: 70 * MB, workingSetBytes: 115 * MB, cpuSec: 2, startedMs: bioStartMs },
      { pid: 5002, ppid: 200, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" sidecars/biomolecular_structure_viewer/dist/mcp_entry.cjs', privateBytes: 65 * MB, workingSetBytes: 105 * MB, cpuSec: 1.8, startedMs: bioStartMs },

      // Orphaned Sidecar (parent PID 8888 is dead) & Orphaned agentapi CLI (parent PID 7777 is dead)
      { pid: 6001, ppid: 8888, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js main.mjs', privateBytes: 75 * MB, workingSetBytes: 120 * MB, cpuSec: 3, startedMs: 1000 },
      { pid: 6002, ppid: 7777, name: 'language_server.exe', exe: 'C:\\Programs\\antigravity\\resources\\bin\\language_server.exe', cmd: 'language_server.exe agentapi get-conversation-metadata', privateBytes: 60 * MB, workingSetBytes: 88 * MB, cpuSec: 2, startedMs: 1000 },
    ];

    const listeningPortsByPid = new Map([
      [3001, [61282, 61332]],
      [4001, [61289]],
    ]);

    const snap = analyzeMemorySnapshot({
      capturedAt: '2026-12-02T14:40:00.000Z',
      osMemory: { totalBytes: 64 * 1024 * MB, freeBytes: 40 * 1024 * MB },
      processes: baseProcesses,
      listeningPortsByPid,
      sidecarInventory,
      activePlugins: activeScan.installed,
      builtinPlugins: builtinScan.installed,
      vaultSlotKeys: ['parked-plugin'],
      vaultOriginalDirs: ['parked-plugin'],
      selfPid: 9000,
    });

    assert.equal(snap.hostRunning, true);
    assert.equal(snap.selfConsoleProcess?.pid, 9000);
    // Self 9000 and its child 9001 must NOT be in host processes
    assert.equal(snap.processes.some((p) => p.pid === 9000 || p.pid === 9001), false);

    // Translator includes cmd (4 MB) + server (80 MB) + agy.exe worker (160 MB) = 244 MB Private
    const translator = snap.plugins.find((p) => p.pluginKey === 'antigravity-thinking-translator');
    assert.ok(translator);
    assert.equal(translator.activeProcessCount, 3);
    assert.equal(translator.activePrivateBytes, 244 * MB);
    assert.ok(translator.riskFlags.includes('worker-burst'));
    assert.ok(translator.riskFlags.includes('cdp-amplifier'));

    // Builtin swarm attributed via port 61289
    const swarm = snap.plugins.find((p) => p.pluginKey === 'swarm');
    assert.ok(swarm);
    assert.equal(swarm.isBuiltin, true);
    assert.equal(swarm.activeProcessCount, 1);
    assert.equal(swarm.attributionMethods.includes('port-log-match'), true);

    // Structural Biology combines Sidecar + MCP stdio = 135 MB Private
    const bio = snap.plugins.find((p) => p.pluginKey === 'structural-biology');
    assert.ok(bio);
    assert.equal(bio.activeProcessCount, 2);
    assert.equal(bio.activePrivateBytes, 135 * MB);

    // Chemistry skill description contributes static tokens
    const chem = snap.plugins.find((p) => p.dir === 'chem-skills');
    assert.ok(chem && chem.totalStaticTokens > 10);

    // Killable orphans strictly contain 6001 and 6002 (NOT active 3001/4001/100/200)
    const killablePids = snap.killableOrphans.map((o) => o.pid).sort();
    assert.deepEqual(killablePids, [6001, 6002]);

    // sidecar_data safety classification
    const parkedSc = snap.sidecarDataFolders.find((f) => f.folder === 'parked-plugin');
    const staleSc = snap.sidecarDataFolders.find((f) => f.folder === 'removed-plugin-old');
    assert.equal(parkedSc?.status, 'parked_in_vault');
    assert.equal(parkedSc?.cleanable, false);
    assert.equal(staleSc?.status, 'orphaned_uninstalled');
    assert.equal(staleSc?.cleanable, true);

    // Live cycle + delta + killVerifiedOrphanProcesses safety filter + offline playback preservation
    let liveList = baseProcesses;
    const collectFn = () => ({
      supported: true,
      platform: 'win32',
      osMemory: { totalBytes: 64 * 1024 * MB, freeBytes: 40 * 1024 * MB },
      processes: liveList,
      listeningPortsByPid,
    });

    const firstLive = await analyzeMemoryLive({
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      builtinPluginsDir: builtinDir,
      sidecarDataDir,
      selfPid: 9000,
      collectTelemetryFn: collectFn,
    });
    assert.equal(firstLive.mode, 'live');
    assert.equal(firstLive.delta, null);

    // Refuse killing non-orphan active PID 3001, only kill verified 6001
    const killedPidsLog = [];
    const killRes = await killVerifiedOrphanProcesses({
      pids: [3001, 6001, 9000],
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      builtinPluginsDir: builtinDir,
      sidecarDataDir,
      selfPid: 9000,
      collectTelemetryFn: collectFn,
      killPidFn: async (pid) => {
        killedPidsLog.push(pid);
        liveList = liveList.filter((p) => p.pid !== pid);
        return true;
      },
    });
    assert.deepEqual(killedPidsLog, [6001]);
    assert.deepEqual(killRes.killedPids, [6001]);
    assert.equal(killRes.skippedPids.includes(3001), true);
    assert.equal(killRes.skippedPids.includes(9000), true);
    assert.ok(killRes.analysis.delta && killRes.analysis.delta.totalPrivateDeltaBytes < 0);

    // Reject cleaning vault-parked sidecar_data, delete verified stale folder
    await assert.rejects(
      cleanVerifiedStaleSidecarData({
        folders: ['../escape'],
        controlDir,
        configDir,
        pluginsDir,
        vaultDir,
        builtinPluginsDir: builtinDir,
        sidecarDataDir,
        selfPid: 9000,
        collectTelemetryFn: collectFn,
      }),
      /ERR_INVALID_SIDECAR_FOLDER/,
    );
    const cleanRes = await cleanVerifiedStaleSidecarData({
      folders: ['parked-plugin', 'removed-plugin-old'],
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      builtinPluginsDir: builtinDir,
      sidecarDataDir,
      selfPid: 9000,
      collectTelemetryFn: collectFn,
    });
    assert.equal(cleanRes.removed.length, 1);
    assert.equal(cleanRes.removed[0].folder, 'removed-plugin-old');
    assert.equal(cleanRes.skipped.length, 1);
    assert.equal(cleanRes.skipped[0].folder, 'parked-plugin');
    assert.equal(existsSync(join(sidecarDataDir, 'parked-plugin')), true);
    assert.equal(existsSync(staleDir), false);

    // Offline mode preserves lastLiveSnapshot instead of overwriting with empty processes
    liveList = [];
    const offlineRes = await analyzeMemoryLive({
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      builtinPluginsDir: builtinDir,
      sidecarDataDir,
      selfPid: 9000,
      collectTelemetryFn: collectFn,
    });
    assert.equal(offlineRes.mode, 'offline');
    assert.ok(offlineRes.lastLiveSnapshot);
    assert.equal(offlineRes.lastLiveSnapshot.hostRunning, true);

    const manualDelta = computeMemoryDelta(
      { ...snap, capturedAt: '2026-12-02T14:50:00.000Z', summary: { ...snap.summary, totalPrivateBytes: snap.summary.totalPrivateBytes + 10 * MB } },
      snap,
    );
    assert.equal(manualDelta.elapsedSec, 600);
    assert.equal(manualDelta.totalPrivateDeltaBytes, 10 * MB);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('memory profiler prevents recycled PID hijacking, interactive shell capture, disabled token inflation, and empty sidecar advisories', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-mem-fix-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const sidecarDataDir = join(root, 'sidecar_data');
    mkdirSync(pluginsDir, { recursive: true });

    // Disabled plugin (hostEnabled: false) with skills & stale morning sidecar logs/data
    makePlugin(join(pluginsDir, 'agy-market'), 'agy-market', '2.0.2', {
      skillDesc: 'Install and browse plugins from Antigravity market catalog.',
      sidecar: { folder: 'market_pane', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
    });
    makePlugin(join(pluginsDir, 'enabled-plug'), 'enabled-plug', '1.0.0', {
      skillDesc: 'Enabled helper skill description for static token budgeting.',
      sidecar: { folder: 'panel', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
    });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ plugins: { 'agy-market': { enabled: false }, 'enabled-plug': { enabled: true } } }, null, 2),
      'utf8',
    );

    const morningMs = Date.parse('2026-12-02T10:20:00+08:00');
    const nightMs = Date.parse('2026-12-02T23:20:00+08:00');

    // Old restarted log block inside agy-market contains PID 15412 + newer dead block PID 19152
    mkdirSync(join(sidecarDataDir, 'agy-market', 'market_pane', 'logs'), { recursive: true });
    writeFileSync(
      join(sidecarDataDir, 'agy-market', 'market_pane', 'logs', 'sidecar.log'),
      [
        '=== sidecar "agy-market/market_pane" started at 2026-12-02T10:15:00+08:00 ===',
        '[agy-market/market_pane] listening on http://127.0.0.1:51001 (pid=15412)',
        '=== sidecar "agy-market/market_pane" started at 2026-12-02T10:20:00+08:00 ===',
        '[agy-market/market_pane] listening on http://127.0.0.1:51002 (pid=19152)',
      ].join('\n'),
      'utf8',
    );

    // Non-empty data for disabled agy-market, PLUS empty 0-file orphaned leftover folder
    mkdirSync(join(sidecarDataDir, 'agy-market', 'market_pane', 'data'), { recursive: true });
    writeFileSync(join(sidecarDataDir, 'agy-market', 'market_pane', 'data', 'prefs.json'), '{"locale":"zh"}', 'utf8');
    const emptyOrphan = join(sidecarDataDir, 'old-removed-empty');
    mkdirSync(join(emptyOrphan, 'data'), { recursive: true });
    const oldDate = new Date(Date.now() - 3600_000);
    utimesSync(join(emptyOrphan, 'data'), oldDate, oldDate);
    utimesSync(emptyOrphan, oldDate, oldDate);

    const activeScan = scanActivePlugins({ configDir, pluginsDir });
    const sidecarInventory = collectSidecarDataInventory(sidecarDataDir);
    // Older block PID 15412 must NOT even be indexed; only latest block PID 19152
    assert.equal(sidecarInventory.hints.byPid.has(15412), false);
    assert.equal(sidecarInventory.hints.byPid.has(19152), true);

    const MB = 1024 * 1024;
    const processes = [
      { pid: 100, ppid: 1, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe"', privateBytes: 120 * MB, workingSetBytes: 200 * MB, cpuSec: 5, startedMs: nightMs },
      { pid: 200, ppid: 100, name: 'language_server.exe', exe: 'C:\\Programs\\antigravity\\resources\\bin\\language_server.exe', cmd: 'language_server.exe --standalone --override_ide_name antigravity', privateBytes: 600 * MB, workingSetBytes: 620 * MB, cpuSec: 20, startedMs: nightMs },
      // AI agent shell touching a plugin folder and spawning headless Edge whose child PID happens to collide with 19152!
      {
        pid: 22856,
        ppid: 200,
        name: 'powershell.exe',
        exe: 'powershell.exe',
        cmd: 'powershell.exe -Command "Set-Location C:\\Users\\alice\\.gemini\\config\\plugins\\enabled-plug\\"',
        privateBytes: 60 * MB,
        workingSetBytes: 80 * MB,
        cpuSec: 0.4,
        startedMs: nightMs,
      },
      {
        pid: 19152,
        ppid: 22856,
        name: 'msedge.exe',
        exe: 'msedge.exe',
        cmd: '"msedge.exe" --headless=new http://127.0.0.1:59558/modal',
        privateBytes: 900 * MB,
        workingSetBytes: 1400 * MB,
        cpuSec: 15,
        startedMs: nightMs + 500, // 13 hours after morningMs!
      },
    ];

    const snap = analyzeMemorySnapshot({
      osMemory: { totalBytes: 64 * 1024 * MB, freeBytes: 40 * 1024 * MB },
      processes,
      listeningPortsByPid: new Map([[19152, [51002]]]),
      sidecarInventory,
      activePlugins: activeScan.installed,
      builtinPlugins: [],
      selfPid: 99999,
      nowMs: Date.now(),
    });

    // Disabled agy-market MUST have 0 processes and NOT hijack Edge/PowerShell (nor count into static tokens)
    const marketRow = snap.plugins.find((p) => p.dir === 'agy-market');
    const enabledRow = snap.plugins.find((p) => p.dir === 'enabled-plug');
    assert.ok(marketRow);
    assert.equal(marketRow.hostEnabled, false);
    assert.equal(marketRow.activeProcessCount, 0);
    assert.equal(marketRow.totalPrivateBytes, 0);
    assert.equal(snap.summary.pluginActivePluginCount, 0);
    assert.equal(snap.summary.totalStaticTokens, enabledRow.totalStaticTokens);
    assert.equal(snap.summary.disabledPluginCount, 1);

    // Disabled plugin sidecar_data must be protected as disabled_installed, not active
    const marketSc = snap.sidecarDataFolders.find((f) => f.folder === 'agy-market');
    assert.equal(marketSc?.status, 'disabled_installed');
    assert.equal(marketSc?.cleanable, false);

    // Empty leftover folder is still cleanable, but must NOT trigger a 0.00 MB top-level advisory
    const emptySc = snap.sidecarDataFolders.find((f) => f.folder === 'old-removed-empty');
    assert.equal(emptySc?.status, 'orphaned_uninstalled');
    assert.equal(emptySc?.cleanable, true);
    assert.equal(snap.advisories.some((a) => a.id === 'stale-sidecar-data'), false);
    assert.ok(morningMs < nightMs);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('memory profiler attributes multi-sidecar plugins sharing dist/server.cjs or generic main.mjs alongside MCP servers', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-mem-multi-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const sidecarDataDir = join(root, 'sidecar_data');
    mkdirSync(pluginsDir, { recursive: true });

    // Case 1: Single plugin with two sidecars sharing `dist/server.cjs` + two MCP servers (e.g. scientific-literature)
    makePlugin(join(pluginsDir, 'scientific-literature'), 'scientific-literature', '1.1.0', {
      sidecars: [
        { folder: 'citations_viewer', manifest: { command: 'node', args: ['dist/server.cjs'], has_web_ui: true } },
        { folder: 'curated_dataset_viewer', manifest: { command: 'node', args: ['dist/server.cjs'], has_web_ui: true } },
      ],
      mcp: {
        mcpServers: {
          citations_viewer_mcp: { command: 'node', args: ['sidecars/citations_viewer/dist/mcp_entry.cjs'] },
          dataset_viewer: { command: 'node', args: ['sidecars/curated_dataset_viewer/dist/mcp_entry.cjs'] },
        },
      },
    });

    // Case 2: Single plugin with two generic `main.mjs` sidecars + MCP (start-time fallback must not be blocked by MCP)
    makePlugin(join(pluginsDir, 'multi-generic'), 'multi-generic', '1.0.0', {
      sidecars: [
        { folder: 'pane_a', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
        { folder: 'pane_b', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
      ],
      mcp: {
        mcpServers: {
          multi_mcp: { command: 'node', args: ['mcp/multi_generic_entry.mjs'] },
        },
      },
    });

    const tSciIso = '2026-12-11T22:40:10+08:00';
    const tMultiIso = '2026-12-11T22:40:40+08:00';
    for (const [plg, sc, iso] of [
      ['scientific-literature', 'citations_viewer', tSciIso],
      ['scientific-literature', 'curated_dataset_viewer', tSciIso],
      ['multi-generic', 'pane_a', tMultiIso],
      ['multi-generic', 'pane_b', tMultiIso],
    ]) {
      mkdirSync(join(sidecarDataDir, plg, sc, 'logs'), { recursive: true });
      writeFileSync(
        join(sidecarDataDir, plg, sc, 'logs', 'sidecar.log'),
        `=== sidecar "${plg}/${sc}" started at ${iso} ===\n=== sidecar "${plg}/${sc}" runs unsandboxed ===\n`,
        'utf8',
      );
    }

    const sciMs = Date.parse(tSciIso) + 200;
    const multiMs = Date.parse(tMultiIso) + 200;
    const activeScan = scanActivePlugins({ configDir, pluginsDir });
    const sidecarInventory = collectSidecarDataInventory(sidecarDataDir);
    const MB = 1024 * 1024;

    const processes = [
      { pid: 100, ppid: 1, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe"', privateBytes: 100 * MB, workingSetBytes: 180 * MB, cpuSec: 5, startedMs: sciMs },
      { pid: 200, ppid: 100, name: 'language_server.exe', exe: 'C:\\Programs\\antigravity\\resources\\bin\\language_server.exe', cmd: 'language_server.exe --standalone --override_ide_name antigravity', privateBytes: 500 * MB, workingSetBytes: 550 * MB, cpuSec: 12, startedMs: sciMs },

      // Scientific Literature: 2 MCPs + 2 cmd.exe->Antigravity.exe (dist/server.cjs)
      { pid: 3001, ppid: 200, name: 'node.exe', exe: 'node.exe', cmd: 'node sidecars/citations_viewer/dist/mcp_entry.cjs', privateBytes: 20 * MB, workingSetBytes: 50 * MB, cpuSec: 0.1, startedMs: sciMs },
      { pid: 3002, ppid: 200, name: 'node.exe', exe: 'node.exe', cmd: 'node sidecars/curated_dataset_viewer/dist/mcp_entry.cjs', privateBytes: 22 * MB, workingSetBytes: 52 * MB, cpuSec: 0.1, startedMs: sciMs },
      { pid: 47500, ppid: 200, name: 'cmd.exe', exe: 'cmd.exe', cmd: 'cmd.exe /c ""agy-node.cmd" --import=file:///.../sidecar_sdk/register_loader.js dist/server.cjs"', privateBytes: 5 * MB, workingSetBytes: 9 * MB, cpuSec: 0.1, startedMs: sciMs },
      { pid: 55448, ppid: 47500, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js dist/server.cjs', privateBytes: 33 * MB, workingSetBytes: 104 * MB, cpuSec: 0.3, startedMs: sciMs },
      { pid: 15204, ppid: 200, name: 'cmd.exe', exe: 'cmd.exe', cmd: 'cmd.exe /c ""agy-node.cmd" --import=file:///.../sidecar_sdk/register_loader.js dist/server.cjs"', privateBytes: 5 * MB, workingSetBytes: 9 * MB, cpuSec: 0.1, startedMs: sciMs },
      { pid: 48824, ppid: 15204, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js dist/server.cjs', privateBytes: 33 * MB, workingSetBytes: 104 * MB, cpuSec: 0.4, startedMs: sciMs },

      // Multi Generic: 1 MCP + 2 main.mjs sidecars
      { pid: 4001, ppid: 200, name: 'node.exe', exe: 'node.exe', cmd: 'node mcp/multi_generic_entry.mjs', privateBytes: 18 * MB, workingSetBytes: 40 * MB, cpuSec: 0.2, startedMs: multiMs },
      { pid: 4002, ppid: 200, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js main.mjs', privateBytes: 30 * MB, workingSetBytes: 80 * MB, cpuSec: 0.2, startedMs: multiMs },
      { pid: 4003, ppid: 200, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js main.mjs', privateBytes: 31 * MB, workingSetBytes: 82 * MB, cpuSec: 0.2, startedMs: multiMs },
    ];

    const snap = analyzeMemorySnapshot({
      osMemory: { totalBytes: 64 * 1024 * MB, freeBytes: 40 * 1024 * MB },
      processes,
      listeningPortsByPid: new Map([
        [55448, [63369]],
        [48824, [63375]],
        [4002, [63401]],
        [4003, [63402]],
      ]),
      sidecarInventory,
      activePlugins: activeScan.installed,
      builtinPlugins: [],
      selfPid: 99999,
      nowMs: Date.now(),
    });

    assert.equal(snap.plugins.some((p) => p.origin === 'unattributed'), false);
    const sciRow = snap.plugins.find((p) => p.dir === 'scientific-literature');
    assert.ok(sciRow);
    assert.equal(sciRow.activeProcessCount, 6);
    assert.equal(sciRow.activePrivateBytes, 118 * MB);
    assert.deepEqual(sciRow.listeningPorts, [63369, 63375]);

    const multiRow = snap.plugins.find((p) => p.dir === 'multi-generic');
    assert.ok(multiRow);
    assert.equal(multiRow.activeProcessCount, 3);
    assert.equal(multiRow.activePrivateBytes, 79 * MB);
    assert.deepEqual(multiRow.listeningPorts, [63401, 63402]);

    // Case 3: Full absolute plugin path to an MCP living inside `sidecars/<sc>/...` must not consume sidecar quota
    const fullPathMcpProcs = processes.map((p) =>
      p.pid === 4001
        ? {
            ...p,
            cmd: 'node C:/Users/alice/.gemini/config/plugins/multi-generic/sidecars/pane_a/mcp_generic_entry.mjs',
          }
        : p,
    );
    makePlugin(join(pluginsDir, 'multi-generic'), 'multi-generic', '1.0.0', {
      sidecars: [
        { folder: 'pane_a', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
        { folder: 'pane_b', manifest: { command: 'node', args: ['main.mjs'], has_web_ui: true } },
      ],
      mcp: {
        mcpServers: {
          multi_mcp: { command: 'node', args: ['sidecars/pane_a/mcp_generic_entry.mjs'] },
        },
      },
    });
    const activeScan2 = scanActivePlugins({ configDir, pluginsDir });
    const snapFullMcp = analyzeMemorySnapshot({
      osMemory: { totalBytes: 64 * 1024 * MB, freeBytes: 40 * 1024 * MB },
      processes: fullPathMcpProcs,
      listeningPortsByPid: new Map([
        [55448, [63369]],
        [48824, [63375]],
        [4002, [63401]],
        [4003, [63402]],
      ]),
      sidecarInventory,
      activePlugins: activeScan2.installed,
      builtinPlugins: [],
      selfPid: 99999,
      nowMs: Date.now(),
    });
    assert.equal(snapFullMcp.plugins.some((p) => p.origin === 'unattributed'), false);
    const multiRow2 = snapFullMcp.plugins.find((p) => p.dir === 'multi-generic');
    assert.equal(multiRow2.activeProcessCount, 3);
    assert.deepEqual(multiRow2.listeningPorts, [63401, 63402]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('memory profiler attributes host-bundled MCP (app.asar.unpacked) and user global mcp_config.json without polluting sidecar_data', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-mem-bundled-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const sidecarDataDir = join(root, 'sidecar_data');
    mkdirSync(pluginsDir, { recursive: true });
    mkdirSync(sidecarDataDir, { recursive: true });

    writeFileSync(
      join(configDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          custom_fs: {
            command: 'node',
            args: ['C:\\Tools\\custom-fs-mcp\\dist\\entry.js', '--stdio'],
            env: { SUPER_SECRET_TOKEN: 'TEST_NEVER_EXPOSED_TOKEN' },
          },
          remote_only: {
            serverUrl: 'https://example.invalid/mcp',
          },
        },
      }),
      'utf8',
    );

    const activeScan = scanActivePlugins({ configDir, pluginsDir });
    assert.equal(activeScan.userMcpServerDefs.length, 1);
    assert.equal(activeScan.userMcpServerDefs[0].key, 'custom_fs');
    assert.equal('env' in activeScan.userMcpServerDefs[0], false);

    const nowMs = Date.now();
    const MB = 1024 * 1024;
    const processes = [
      { pid: 100, ppid: 1, name: 'Antigravity.exe', exe: 'Antigravity.exe', cmd: '"Antigravity.exe"', privateBytes: 100 * MB, workingSetBytes: 180 * MB, cpuSec: 5, startedMs: nowMs - 5000 },
      { pid: 200, ppid: 100, name: 'language_server.exe', exe: 'C:\\Programs\\antigravity\\resources\\bin\\language_server.exe', cmd: 'language_server.exe --standalone --override_ide_name antigravity', privateBytes: 500 * MB, workingSetBytes: 550 * MB, cpuSec: 12, startedMs: nowMs - 4000 },

      // Host-bundled chrome-devtools-mcp launched by language_server via agy-node.cmd
      {
        pid: 16980,
        ppid: 200,
        name: 'cmd.exe',
        exe: 'cmd.exe',
        cmd: 'C:\\WINDOWS\\system32\\cmd.exe /c ""C:\\Users\\alice\\AppData\\Roaming\\Antigravity\\bin\\agy-node.cmd" C:\\Users\\alice\\AppData\\Local\\Programs\\antigravity\\resources\\app.asar.unpacked\\node_modules\\chrome-devtools-mcp\\build\\src\\bin\\chrome-devtools-mcp.js --no-usage-statistics --autoConnect"',
        privateBytes: 5 * MB,
        workingSetBytes: 7 * MB,
        cpuSec: 0.1,
        startedMs: nowMs - 3000,
      },
      {
        pid: 45396,
        ppid: 16980,
        name: 'Antigravity.exe',
        exe: 'Antigravity.exe',
        cmd: '"C:\\Users\\alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe"  C:\\Users\\alice\\AppData\\Local\\Programs\\antigravity\\resources\\app.asar.unpacked\\node_modules\\chrome-devtools-mcp\\build\\src\\bin\\chrome-devtools-mcp.js --no-usage-statistics --autoConnect',
        privateBytes: 96 * MB,
        workingSetBytes: 110 * MB,
        cpuSec: 0.8,
        startedMs: nowMs - 3000,
      },

      // User-configured global stdio MCP server
      {
        pid: 51001,
        ppid: 200,
        name: 'node.exe',
        exe: 'node.exe',
        cmd: 'node C:\\Tools\\custom-fs-mcp\\dist\\entry.js --stdio',
        privateBytes: 24 * MB,
        workingSetBytes: 42 * MB,
        cpuSec: 0.3,
        startedMs: nowMs - 2500,
      },

      // Truly unknown agy-node sidecar with no metadata -> readable fallback label
      {
        pid: 62001,
        ppid: 200,
        name: 'Antigravity.exe',
        exe: 'Antigravity.exe',
        cmd: '"Antigravity.exe" --import=file:///.../sidecar_sdk/register_loader.js unknown_mystery_entry.mjs',
        privateBytes: 15 * MB,
        workingSetBytes: 25 * MB,
        cpuSec: 0.1,
        startedMs: nowMs - 2000,
      },
    ];

    const snap = analyzeMemorySnapshot({
      osMemory: { totalBytes: 64 * 1024 * MB, freeBytes: 40 * 1024 * MB },
      processes,
      listeningPortsByPid: new Map(),
      sidecarInventory: collectSidecarDataInventory(sidecarDataDir),
      activePlugins: activeScan.installed,
      builtinPlugins: [],
      userMcpServers: activeScan.userMcpServerDefs,
      selfPid: 99999,
      nowMs,
    });

    const devtoolsRow = snap.plugins.find((p) => p.origin === 'builtin-mcp');
    assert.ok(devtoolsRow);
    assert.equal(devtoolsRow.displayName, 'Chrome DevTools MCP');
    assert.equal(devtoolsRow.dir, 'chrome-devtools-mcp');
    assert.equal(devtoolsRow.subLabel, 'app.asar.unpacked/node_modules/chrome-devtools-mcp');
    assert.equal(devtoolsRow.isBuiltin, true);
    assert.equal(devtoolsRow.canParkInVault, false);
    assert.equal(devtoolsRow.activeProcessCount, 2);
    assert.equal(devtoolsRow.activePrivateBytes, 101 * MB);
    assert.deepEqual(devtoolsRow.attributionMethods, ['host-bundled-mcp']);

    const userMcpRow = snap.plugins.find((p) => p.origin === 'user-mcp');
    assert.ok(userMcpRow);
    assert.equal(userMcpRow.displayName, 'custom_fs');
    assert.equal(userMcpRow.subLabel, 'mcp_config.json · custom_fs');
    assert.equal(userMcpRow.canParkInVault, false);
    assert.equal(userMcpRow.activeProcessCount, 1);
    assert.deepEqual(userMcpRow.attributionMethods, ['user-mcp-cmdline']);

    const unknownRow = snap.plugins.find((p) => p.origin === 'unattributed');
    assert.ok(unknownRow);
    assert.equal(unknownRow.displayName, '未归属进程 (PID 62001)');
    assert.equal(JSON.stringify(snap).includes('TEST_NEVER_EXPOSED_TOKEN'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
