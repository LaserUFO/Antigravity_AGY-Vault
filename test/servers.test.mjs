import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { packDirectoryToTarGz } from '../src/core/archive.mjs';
import {
  buildWindowsExplorerFrontPsScript,
  ensureLauncherScripts,
  findNodeExecutable,
  sanitizeConsoleTab,
  splitLaunchArgs,
} from '../src/core/host-process.mjs';
import { encodeFields } from '../src/core/protobuf-wire.mjs';
import { DEFAULT_ANTIGRAVITY_LAUNCH_ARGS, loadSettings, saveSettings } from '../src/shared/paths.mjs';
import { createConsoleServer } from '../src/server/console-server.mjs';
import { createLauncherServer } from '../src/server/launcher-server.mjs';

function makeLocalMockCredStore(initialEntries = {}) {
  const map = new Map();
  const toMeta = (targetName, rec) => {
    if (!rec) return { exists: false, targetName, userName: '', type: 1, persist: 0, byteLength: 0, last2: '', sha256: '', sha256Prefix: '', deleted: false };
    const sha = createHash('sha256').update(rec.blob).digest('hex');
    const txt = rec.blob.toString('utf8').trim();
    return { exists: true, targetName, userName: rec.userName || 'gemini_api_key', type: 1, persist: 2, byteLength: rec.blob.length, last2: txt.slice(-2), sha256: sha, sha256Prefix: sha.slice(0, 12), deleted: false };
  };
  for (const [k, v] of Object.entries(initialEntries)) {
    map.set(k, { blob: Buffer.from(String(v), 'utf8'), userName: 'gemini_api_key' });
  }
  return {
    isSupported: () => true,
    async inspectAll() {
      const slots = [];
      for (const [k, v] of map.entries()) if (k.startsWith('agy-vault.byok.slot:')) slots.push(toMeta(k, v));
      return { active: toMeta('antigravity.byok:gemini_api_key', map.get('antigravity.byok:gemini_api_key')), slots };
    },
    async inspectTarget(t) { return toMeta(t, map.get(t)); },
    async copyTarget(s, d, { userName = '' } = {}) {
      const src = map.get(s);
      if (!src) throw new Error('ERR_CRED_NOT_FOUND');
      map.set(d, { blob: Buffer.from(src.blob), userName: userName || src.userName });
      return toMeta(d, map.get(d));
    },
    async writeSecret(t, secret, { userName = 'gemini_api_key' } = {}) {
      map.set(t, { blob: Buffer.from(String(secret), 'utf8'), userName });
      return toMeta(t, map.get(t));
    },
    async deleteTarget(t) {
      const deleted = map.delete(t);
      return { ...toMeta(t, null), deleted };
    },
  };
}

function makePlugin(dir, name, version = '1.0.0') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name, version }), 'utf8');
  writeFileSync(join(dir, 'main.js'), `// ${name} ${version}`, 'utf8');
}

test('launcher & console servers enforce CSRF, Origin guard, and handle full API lifecycle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-srv-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    makePlugin(join(pluginsDir, 'demo-a'), 'demo', '1.0.0');

    let launchedFlag = null;
    let hostRunning = true;

    const launcher = await createLauncherServer({
      listen: false,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      sideToken: 'test-side-token',
      hostOps: {
        getAntigravityStatus: () => ({ running: hostRunning, totalCount: hostRunning ? 2 : 0 }),
        probeRunningConsole: async () => null,
        launchStandaloneFromSidecar: async ({ exitAntigravity }) => {
          launchedFlag = exitAntigravity;
          return { ok: true, consoleUrl: 'http://127.0.0.1:9999/?token=abc', exitingAntigravity: exitAntigravity };
        },
        openFolderInExplorer: (p) => ({ ok: true, path: p }),
      },
    });

    // Unauthorized without token
    const unauth = await launcher.inject({ method: 'GET', url: '/api/overview' });
    assert.equal(unauth.statusCode, 401);

    // Forbidden Origin
    const badOrigin = await launcher.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { origin: 'https://evil.example.com', 'x-sidecar-token': 'test-side-token' },
    });
    assert.equal(badOrigin.statusCode, 403);

    // Valid overview & launch
    const ov = await launcher.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { 'x-sidecar-token': 'test-side-token' },
    });
    assert.equal(ov.statusCode, 200);
    assert.equal(ov.json().summary.activePlugins, 1);

    const launchRes = await launcher.inject({
      method: 'POST',
      url: '/api/launch-console',
      headers: { 'x-sidecar-token': 'test-side-token' },
      body: { exitAntigravity: true },
    });
    assert.equal(launchRes.statusCode, 200);
    assert.equal(launchedFlag, true);

    // Standalone Console Server tests
    const consoleSrv = await createConsoleServer({
      listen: false,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      token: 'test-vault-token',
      hostOps: {
        getAntigravityStatus: () => ({ running: hostRunning, totalCount: hostRunning ? 2 : 0 }),
        stopAntigravity: async () => {
          hostRunning = false;
          return { ok: true, stopped: true };
        },
        startAntigravity: () => {
          hostRunning = true;
          return { ok: true };
        },
        openUrlInBrowser: () => {},
        openFolderInExplorer: (p) => ({ ok: true, path: p }),
        pickFolderNativeWindows: () => ({ ok: true, cancelled: true, path: '' }),
        createDesktopShortcut: () => ({ ok: true, shortcutPath: 'mock.lnk' }),
      },
    });

    // Unauth check
    const cUnauth = await consoleSrv.inject({ method: 'GET', url: '/api/state' });
    assert.equal(cUnauth.statusCode, 401);

    // Upload a second same-name .tar.gz variant and switch with exitAntigravityFirst=true
    const v2Src = join(root, 'demo-v2-src');
    makePlugin(v2Src, 'demo', '2.0.0');
    const packed = packDirectoryToTarGz(v2Src, join(root, 'demo-v2.tar.gz'));

    const upRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/vault/import/archive',
      headers: {
        'x-vault-token': 'test-vault-token',
        'content-type': 'application/octet-stream',
        'x-filename': encodeURIComponent('demo-v2.tar.gz'),
        'x-label': encodeURIComponent('v2 Fork'),
        'x-activate-now': 'false',
      },
      body: packed.buffer,
    });
    assert.equal(upRes.statusCode, 200);
    const varId = upRes.json().imported.variantId;

    const swRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/vault/switch',
      headers: { 'x-vault-token': 'test-vault-token' },
      body: { slotKey: 'demo', variantId: varId, exitAntigravityFirst: true },
    });
    assert.equal(swRes.statusCode, 200);
    assert.equal(hostRunning, false);
    assert.ok(readFileSync(join(pluginsDir, 'demo-a', 'main.js'), 'utf8').includes('2.0.0'));

    await launcher.close();
    await consoleSrv.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('launcher never echoes unverified query token and accepts ANTIGRAVITY_SIDECAR_UI_TOKEN', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-tok-'));
  const prevUiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    makePlugin(join(pluginsDir, 'demo-a'), 'demo', '1.0.0');

    delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    const launcher = await createLauncherServer({
      listen: false,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      hostOps: {
        getAntigravityStatus: () => ({ running: true, totalCount: 1 }),
        probeRunningConsole: async () => null,
      },
    });

    // Simulate Antigravity opening GET /?token=foreign-host-token
    const pageRes = await launcher.inject({ method: 'GET', url: '/?token=foreign-host-token' });
    assert.equal(pageRes.statusCode, 200);
    const bootMatch = /window\.__VAULT_BOOT__=(\{.*?\});/.exec(pageRes.text);
    assert.ok(bootMatch, 'Boot payload script must be injected');
    const bootObj = JSON.parse(bootMatch[1]);
    assert.notEqual(bootObj.token, 'foreign-host-token');

    // Calling /api/overview with the server-injected boot token must succeed (never 401)
    const okRes = await launcher.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { 'x-sidecar-token': bootObj.token },
    });
    assert.equal(okRes.statusCode, 200);

    // /healthz endpoint also responds 200
    const hz = await launcher.inject({ method: 'GET', url: '/healthz' });
    assert.equal(hz.statusCode, 200);
    await launcher.close();

    // When ANTIGRAVITY_SIDECAR_UI_TOKEN is provided by host env, it is accepted
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'host-env-secret-123';
    const launcherEnv = await createLauncherServer({
      listen: false,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      hostOps: {
        getAntigravityStatus: () => ({ running: true, totalCount: 1 }),
        probeRunningConsole: async () => null,
      },
    });
    const envRes = await launcherEnv.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { 'x-sidecar-token': 'host-env-secret-123' },
    });
    assert.equal(envRes.statusCode, 200);
    await launcherEnv.close();
  } finally {
    if (prevUiToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevUiToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test('servers reject non-local Host, gate console HTML by token, validate vaultDir, and auto-idle exit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-sec2-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    makePlugin(join(pluginsDir, 'demo-a'), 'demo', '1.0.0');

    let shutdownCalled = false;
    const consoleSrv = await createConsoleServer({
      listen: true,
      port: 0,
      antigravityDir: join(root, 'antigravity'),
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      token: 'console-secret-xyz',
      idleShutdownMs: 120,
      onShutdown: () => {
        shutdownCalled = true;
      },
      hostOps: {
        getAntigravityStatus: async () => ({ running: false, totalCount: 0 }),
      },
    });

    // Reject non-local Host header (DNS rebinding guard)
    const badHost = await consoleSrv.inject({
      method: 'GET',
      url: '/?token=console-secret-xyz',
      headers: { host: 'evil.example.com:8080' },
    });
    assert.equal(badHost.statusCode, 403);

    // Reject GET / without token and ensure secret token is NOT leaked in HTML
    const noTokPage = await consoleSrv.inject({ method: 'GET', url: '/' });
    assert.equal(noTokPage.statusCode, 401);
    assert.equal(noTokPage.text.includes('console-secret-xyz'), false);

    // Valid token renders console page with injected boot script
    const okPage = await consoleSrv.inject({ method: 'GET', url: '/?token=console-secret-xyz' });
    assert.equal(okPage.statusCode, 200);
    assert.ok(okPage.text.includes('window.__VAULT_BOOT__='));

    // Reject setting vaultDir inside pluginsDir
    const badSettings = await consoleSrv.inject({
      method: 'POST',
      url: '/api/settings',
      headers: { 'x-vault-token': 'console-secret-xyz' },
      body: { vaultDir: join(pluginsDir, 'nested-vault') },
    });
    assert.equal(badSettings.statusCode, 400);
    assert.ok(badSettings.json().error.includes('ERR_INVALID_VAULT_DIR'));

    // Reject setting vaultDir inside Antigravity plugin_data (subject to language_server GC)
    const badPluginDataSettings = await consoleSrv.inject({
      method: 'POST',
      url: '/api/settings',
      headers: { 'x-vault-token': 'console-secret-xyz' },
      body: { vaultDir: join(root, 'antigravity', 'plugin_data', 'agy-vault', 'vault') },
    });
    assert.equal(badPluginDataSettings.statusCode, 400);
    assert.ok(badPluginDataSettings.json().error.includes('ERR_INVALID_VAULT_DIR'));
    assert.ok(badPluginDataSettings.json().error.includes('plugin_data'));

    // Wait briefly for idleShutdownMs (0 SSE clients connected)
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(shutdownCalled, true);

    await consoleSrv.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findNodeExecutable and ensureLauncherScripts use real node binary instead of Antigravity.exe', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-node-'));
  try {
    const info = findNodeExecutable();
    assert.equal(info.isElectronFallback, false);
    assert.match(basename(info.exePath).toLowerCase(), /^node(?:\.exe)?$/);

    const out = ensureLauncherScripts({ controlDir: root, pluginRoot: process.cwd() });
    assert.equal(out.isElectronFallback, false);
    const vbs = readFileSync(out.vbsPath, 'utf8');
    assert.ok(vbs.includes(out.nodeExe));
    assert.equal(/antigravity\.exe/i.test(vbs), false);

    // Verify default CDP debugging launch args & persistence
    const defs = loadSettings(root);
    assert.equal(defs.antigravityLaunchArgs, DEFAULT_ANTIGRAVITY_LAUNCH_ARGS);
    assert.deepEqual(splitLaunchArgs(defs.antigravityLaunchArgs), [
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
    ]);
    const cleared = saveSettings(root, { antigravityLaunchArgs: '' });
    assert.equal(cleared.antigravityLaunchArgs, '');
    assert.equal(loadSettings(root).antigravityLaunchArgs, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('console server memory routes enforce auth and launcher forwards deep-link tab', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-mem-srv-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    makePlugin(join(pluginsDir, 'demo-a'), 'demo', '1.0.0');

    let launchedTab = '';
    const launcher = await createLauncherServer({
      listen: false,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      sideToken: 'mem-side-tok',
      hostOps: {
        getAntigravityStatus: () => ({ running: true, totalCount: 1 }),
        probeRunningConsole: async () => null,
        launchStandaloneFromSidecar: async ({ tab }) => {
          launchedTab = tab || '';
          return { ok: true, consoleUrl: `http://127.0.0.1:9999/?token=abc#${launchedTab}` };
        },
      },
    });
    const launchMem = await launcher.inject({
      method: 'POST',
      url: '/api/launch-console',
      headers: { 'x-sidecar-token': 'mem-side-tok' },
      body: { exitAntigravity: false, tab: 'memory' },
    });
    assert.equal(launchMem.statusCode, 200);
    assert.equal(launchedTab, 'memory');
    await launcher.close();

    const mockReport = {
      capturedAt: new Date().toISOString(),
      elapsedMs: 12,
      hostRunning: true,
      osMemory: { totalBytes: 1024, freeBytes: 512, usedBytes: 512 },
      summary: { processCount: 1, totalPrivateBytes: 100, totalWorkingSetBytes: 200, killableOrphanCount: 1 },
      categories: [],
      plugins: [],
      killableOrphans: [{ pid: 7777, name: 'Antigravity.exe', ownerLabel: 'demo', privateBytes: 50, workingSetBytes: 90, reason: 'dead' }],
      processes: [],
      sidecarDataFolders: [],
      advisories: [],
    };
    const consoleSrv = await createConsoleServer({
      listen: false,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      token: 'mem-console-tok',
      hostOps: {
        getAntigravityStatus: async () => ({ running: true, totalCount: 1 }),
      },
      memoryOps: {
        analyze: async () => ({ ok: true, mode: 'live', report: mockReport, delta: null }),
        killOrphans: async ({ pids, allKillable }) => ({
          ok: true,
          killedPids: allKillable ? [7777] : pids,
          skippedPids: [],
          freedPrivateBytes: 50,
          freedWorkingSetBytes: 90,
          analysis: { ok: true, mode: 'live', report: { ...mockReport, killableOrphans: [] }, delta: null },
        }),
        cleanSidecarData: async ({ folders }) => ({
          ok: true,
          removed: folders.map((f) => ({ folder: f, bytes: 128, fileCount: 1 })),
          skipped: [],
          totalFreedBytes: 128,
          analysis: { ok: true, mode: 'live', report: mockReport, delta: null },
        }),
      },
    });

    const unauth = await consoleSrv.inject({ method: 'GET', url: '/api/memory/analyze' });
    assert.equal(unauth.statusCode, 401);

    const analyzeRes = await consoleSrv.inject({
      method: 'GET',
      url: '/api/memory/analyze',
      headers: { 'x-vault-token': 'mem-console-tok' },
    });
    assert.equal(analyzeRes.statusCode, 200);
    assert.equal(analyzeRes.json().report.killableOrphans[0].pid, 7777);

    const killRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/memory/kill-orphans',
      headers: { 'x-vault-token': 'mem-console-tok' },
      body: { allKillable: true },
    });
    assert.equal(killRes.statusCode, 200);
    assert.deepEqual(killRes.json().killedPids, [7777]);

    const cleanRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/memory/clean-sidecar-data',
      headers: { 'x-vault-token': 'mem-console-tok' },
      body: { folders: ['old-cache'] },
    });
    assert.equal(cleanRes.statusCode, 200);
    assert.equal(cleanRes.json().totalFreedBytes, 128);

    await consoleSrv.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('open-folder routes resolve sidecar_data and buildWindowsExplorerFrontPsScript escapes paths safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-dir-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    makePlugin(join(pluginsDir, 'demo-a'), 'demo', '1.0.0');

    let openedLauncherPath = '';
    const launcher = await createLauncherServer({
      listen: false,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      sideToken: 'dir-side-tok',
      hostOps: {
        getAntigravityStatus: () => ({ running: true, totalCount: 1 }),
        probeRunningConsole: async () => null,
        openFolderInExplorer: (p) => {
          openedLauncherPath = p;
          return { ok: true, path: p };
        },
      },
    });
    const lRes = await launcher.inject({
      method: 'POST',
      url: '/api/open-dir',
      headers: { 'x-sidecar-token': 'dir-side-tok' },
      body: { target: 'sidecar_data' },
    });
    assert.equal(lRes.statusCode, 200);
    assert.ok(openedLauncherPath.toLowerCase().endsWith('sidecar_data'));
    await launcher.close();

    let openedConsolePath = '';
    const consoleSrv = await createConsoleServer({
      listen: false,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
      token: 'dir-con-tok',
      hostOps: {
        getAntigravityStatus: async () => ({ running: false, totalCount: 0 }),
        openFolderInExplorer: (p) => {
          openedConsolePath = p;
          return { ok: true, path: p };
        },
      },
    });
    const cRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/system/open-folder',
      headers: { 'x-vault-token': 'dir-con-tok' },
      body: { target: 'sidecar_data' },
    });
    assert.equal(cRes.statusCode, 200);
    assert.ok(openedConsolePath.toLowerCase().endsWith('sidecar_data'));
    await consoleSrv.close();

    const ps = buildWindowsExplorerFrontPsScript(join(root, "dir'with quote"));
    assert.ok(ps.includes("dir''with quote"));
    assert.ok(ps.includes('SetForegroundWindow'));
    assert.ok(ps.includes('SwitchToThisWindow'));
    assert.ok(ps.includes('$hwndCounts[$existingHwnd] -eq 1'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('console server conversation routes enforce auth, host-running 409, plan/execute/rollback/delete, and deep-link tab', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-conv-srv-'));
  try {
    const antigravityDir = join(root, 'antigravity');
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    const convBackupDir = join(root, 'conv-backups');
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(join(antigravityDir, 'conversations'), { recursive: true });
    makePlugin(join(pluginsDir, 'demo-a'), 'demo', '1.0.0');

    writeFileSync(
      join(configDir, 'projects', 'proj-beta.json'),
      JSON.stringify({ id: 'proj-beta', name: 'Beta Project', projectResources: { folders: ['C:\\beta'] } }),
      'utf8',
    );

    const cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const meta = encodeFields([
      { fieldNo: 6, wireType: 2, value: Buffer.from(cid, 'utf8') },
      { fieldNo: 18, wireType: 2, value: Buffer.from('outside-of-project', 'utf8') },
    ]);
    const summary = encodeFields([
      { fieldNo: 1, wireType: 2, value: Buffer.from('Route Test Chat', 'utf8') },
      { fieldNo: 2, wireType: 0, value: 4n },
      { fieldNo: 17, wireType: 2, value: meta },
    ]);

    const sdb = new DatabaseSync(join(antigravityDir, 'conversation_summaries.db'));
    sdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "", source text NOT NULL DEFAULT "", project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL, group_id text NOT NULL DEFAULT "", raw_summary blob
      );
    `);
    sdb.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, project_id, last_user_input_time, raw_summary)
       VALUES (?, 'Route Test Chat', 'hi', 4, '2026-12-03T10:00:00Z', '', 'outside-of-project', '2026-12-03T10:00:00Z', ?)`,
    ).run(cid, summary);
    sdb.close();

    const cdb = new DatabaseSync(join(antigravityDir, 'conversations', `${cid}.db`));
    cdb.exec(`
      CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
      CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main" PRIMARY KEY, data blob);
    `);
    cdb.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-a', cid);
    cdb.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(meta);
    cdb.close();

    assert.equal(sanitizeConsoleTab('conversations'), '#conversations');

    let hostRunning = true;
    let openedFolder = '';
    const consoleSrv = await createConsoleServer({
      listen: false,
      antigravityDir,
      configDir,
      pluginsDir,
      controlDir,
      vaultDir,
      convBackupDir,
      token: 'conv-tok-123',
      hostOps: {
        getAntigravityStatus: async () => ({ running: hostRunning, cliRunning: false, totalCount: hostRunning ? 1 : 0 }),
        stopAntigravity: async () => {
          hostRunning = false;
          return { ok: true, stopped: true };
        },
        openFolderInExplorer: (p) => {
          openedFolder = p;
          return { ok: true, path: p };
        },
      },
    });

    const unauth = await consoleSrv.inject({ method: 'GET', url: '/api/conversations/state' });
    assert.equal(unauth.statusCode, 401);

    const stRes = await consoleSrv.inject({
      method: 'GET',
      url: '/api/conversations/state',
      headers: { 'x-vault-token': 'conv-tok-123' },
    });
    assert.equal(stRes.statusCode, 200);
    assert.equal(stRes.json().summary.outsideCount, 1);

    const inspRes = await consoleSrv.inject({
      method: 'GET',
      url: `/api/conversations/inspect?id=${cid}`,
      headers: { 'x-vault-token': 'conv-tok-123' },
    });
    assert.equal(inspRes.statusCode, 200);
    assert.equal(inspRes.json().summaryDb.projectId, 'outside-of-project');

    const planRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/conversations/plan',
      headers: { 'x-vault-token': 'conv-tok-123' },
      body: { conversationIds: [cid], targetProjectId: 'proj-beta', workspaceMode: 'project-default' },
    });
    assert.equal(planRes.statusCode, 200);
    assert.equal(planRes.json().dryRun, true);

    const blockedRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/conversations/execute',
      headers: { 'x-vault-token': 'conv-tok-123' },
      body: { conversationIds: [cid], targetProjectId: 'proj-beta' },
    });
    assert.equal(blockedRes.statusCode, 409);
    assert.equal(blockedRes.json().code, 'ERR_HOST_RUNNING');

    const execRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/conversations/execute',
      headers: { 'x-vault-token': 'conv-tok-123' },
      body: { conversationIds: [cid], targetProjectId: 'proj-beta', exitAntigravityFirst: true },
    });
    assert.equal(execRes.statusCode, 200);
    const execJson = execRes.json();
    assert.equal(execJson.convState.conversations[0].projectId, 'proj-beta');

    const rbRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/conversations/rollback',
      headers: { 'x-vault-token': 'conv-tok-123' },
      body: { backupId: execJson.backupId },
    });
    assert.equal(rbRes.statusCode, 200);
    assert.equal(rbRes.json().convState.conversations[0].projectId, 'outside-of-project');

    const delRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/conversations/backups/delete',
      headers: { 'x-vault-token': 'conv-tok-123' },
      body: { backupId: execJson.backupId },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().convState.backups.length, 0);

    const openRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/system/open-folder',
      headers: { 'x-vault-token': 'conv-tok-123' },
      body: { target: 'conv_backups' },
    });
    assert.equal(openRes.statusCode, 200);
    assert.equal(openedFolder, convBackupDir);

    await consoleSrv.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('launcher & console servers expose BYOK CRUD, switch-and-restart, plugin switch-and-restart, and #byok deep link', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-byok-srv-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    makePlugin(join(pluginsDir, 'demo-a'), 'demo', '1.0.0');

    assert.equal(sanitizeConsoleTab('byok'), '#byok');
    assert.equal(sanitizeConsoleTab('doctor'), '#doctor');

    const mockCredStore = makeLocalMockCredStore({
      'antigravity.byok:gemini_api_key': 'TEST_SERVER_DUMMY_ACTIVE_KEY_000000000XY',
    });

    const dispatchedJobs = [];
    const mockDispatch = async (opts) => {
      if (typeof opts.validatePluginSwitch === 'function') {
        await opts.validatePluginSwitch(opts.payload);
      }
      if (typeof opts.validatePluginPark === 'function') {
        await opts.validatePluginPark(opts.payload);
      }
      dispatchedJobs.push(opts);
      return { ok: true, jobId: `job-${dispatchedJobs.length}`, kind: opts.kind, status: 'restarting' };
    };

    const launcher = await createLauncherServer({
      listen: false,
      configDir,
      pluginsDir,
      controlDir,
      vaultDir,
      sideToken: 'side-byok-tok',
      credStore: mockCredStore,
      captureBoot: true,
      hostOps: {
        getAntigravityStatus: async () => ({ running: true, totalCount: 2, exePath: 'C:\\Antigravity.exe' }),
        probeRunningConsole: async () => null,
        dispatchRestartJob: mockDispatch,
        launchStandaloneFromSidecar: async ({ tab }) => ({ ok: true, tab }),
      },
    });

    // Unauthenticated BYOK state rejected
    assert.equal((await launcher.inject({ method: 'GET', url: '/api/byok/state' })).statusCode, 401);

    const lState = await launcher.inject({
      method: 'GET',
      url: '/api/byok/state',
      headers: { 'x-sidecar-token': 'side-byok-tok' },
    });
    assert.equal(lState.statusCode, 200);
    assert.equal(lState.json().state.activeMode, 'api_key');
    assert.equal(lState.json().state.isUnmanagedActive, true);

    const lCap = await launcher.inject({
      method: 'POST',
      url: '/api/byok/capture',
      headers: { 'x-sidecar-token': 'side-byok-tok' },
      body: { label: '主用 Key' },
    });
    assert.equal(lCap.statusCode, 200);
    assert.equal(lCap.json().state.slotCount, 1);

    const lRestart = await launcher.inject({
      method: 'POST',
      url: '/api/byok/switch-and-restart',
      headers: { 'x-sidecar-token': 'side-byok-tok' },
      body: { mode: 'account' },
    });
    assert.equal(lRestart.statusCode, 200);
    assert.equal(dispatchedJobs.at(-1).kind, 'byok_switch');
    assert.equal(dispatchedJobs.at(-1).payload.mode, 'account');

    const lOpenByok = await launcher.inject({
      method: 'POST',
      url: '/api/launch-console',
      headers: { 'x-sidecar-token': 'side-byok-tok' },
      body: { exitAntigravity: false, tab: 'byok' },
    });
    assert.equal(lOpenByok.statusCode, 200);
    assert.equal(lOpenByok.json().tab, 'byok');

    // Console server tests
    const consoleSrv = await createConsoleServer({
      listen: false,
      configDir,
      pluginsDir,
      controlDir,
      vaultDir,
      token: 'con-byok-tok',
      credStore: mockCredStore,
      captureBoot: true,
      hostOps: {
        getAntigravityStatus: async () => ({ running: true, totalCount: 2, exePath: 'C:\\Antigravity.exe' }),
        dispatchRestartJob: mockDispatch,
      },
    });

    const addRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/byok/slots/add',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { label: '备用 Key', apiKey: 'TEST_SERVER_DUMMY_SECOND_KEY_000000000ZZ', note: '测试' },
    });
    assert.equal(addRes.statusCode, 200);
    const secondSlotId = addRes.json().slotId;
    assert.equal(addRes.json().state.slotCount, 2);

    const renRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/byok/slots/rename',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { slotId: secondSlotId, label: '备用测试 Key', note: '免费额度' },
    });
    assert.equal(renRes.statusCode, 200);

    const swOnly = await consoleSrv.inject({
      method: 'POST',
      url: '/api/byok/switch',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { mode: 'account' },
    });
    assert.equal(swOnly.statusCode, 200);
    assert.equal(swOnly.json().state.activeMode, 'account');
    assert.equal(swOnly.json().state.pendingRestart, true);

    const delRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/byok/slots/delete',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { slotId: secondSlotId },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().state.slotCount, 1);

    // Plugin switch-and-restart pre-flight validation: snapshot demo first so an offline variant exists
    const snapRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/vault/snapshot',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { dir: 'demo-a', label: 'Demo Snap' },
    });
    assert.equal(snapRes.statusCode, 200);
    const snapVariantId = snapRes.json().variant.variantId;

    // Missing variant rejected before dispatch
    const badPlug = await consoleSrv.inject({
      method: 'POST',
      url: '/api/vault/switch-and-restart',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { slotKey: 'demo', variantId: 'nonexistent-var' },
    });
    assert.equal(badPlug.statusCode, 400);

    // Valid plugin variant dispatches plugin_switch restart job
    const okPlug = await consoleSrv.inject({
      method: 'POST',
      url: '/api/vault/switch-and-restart',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { slotKey: 'demo', variantId: snapVariantId },
    });
    assert.equal(okPlug.statusCode, 200);
    assert.equal(dispatchedJobs.at(-1).kind, 'plugin_switch');
    assert.equal(dispatchedJobs.at(-1).payload.slotKey, 'demo');
    assert.equal(dispatchedJobs.at(-1).payload.variantId, snapVariantId);

    // Park-and-restart pre-flight rejects unknown dir and dispatches valid dir
    const badPark = await consoleSrv.inject({
      method: 'POST',
      url: '/api/vault/park-and-restart',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { dir: 'nonexistent-dir' },
    });
    assert.equal(badPark.statusCode, 400);

    const okPark = await consoleSrv.inject({
      method: 'POST',
      url: '/api/vault/park-and-restart',
      headers: { 'x-vault-token': 'con-byok-tok' },
      body: { dir: 'demo-a' },
    });
    assert.equal(okPark.statusCode, 200);
    assert.equal(dispatchedJobs.at(-1).kind, 'plugin_park');
    assert.equal(dispatchedJobs.at(-1).payload.dir, 'demo-a');

    await launcher.close();
    await consoleSrv.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('console server /api/plugins/native-toggle enforces self-guard, single-dir validation, and fast response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-native-toggle-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    mkdirSync(join(pluginsDir, 'demo-plug'), { recursive: true });
    mkdirSync(join(pluginsDir, 'agy-vault'), { recursive: true });
    writeFileSync(join(pluginsDir, 'demo-plug', 'plugin.json'), JSON.stringify({ name: 'demo-plug', version: '1.0.0' }));
    writeFileSync(join(pluginsDir, 'agy-vault', 'plugin.json'), JSON.stringify({ name: 'agy-vault', version: '1.2.1' }));
    const cfgPath = join(configDir, 'config.json');
    writeFileSync(cfgPath, JSON.stringify({ plugins: { 'demo-plug': { enabled: true }, 'agy-vault': { enabled: true } } }));

    const toggleCalls = [];
    let hostStatusCalls = 0;
    const mockToggle = async ({ dirName, enabled }) => {
      toggleCalls.push({ dirName, enabled });
      const cur = JSON.parse(readFileSync(cfgPath, 'utf8'));
      cur.plugins[dirName] = { ...(cur.plugins[dirName] || {}), enabled };
      writeFileSync(cfgPath, JSON.stringify(cur));
      return { ok: true, dir: dirName, enabled };
    };

    const consoleSrv = await createConsoleServer({
      listen: false,
      configDir,
      pluginsDir,
      controlDir,
      vaultDir,
      token: 'con-nt-tok',
      hostOps: {
        getAntigravityStatus: async () => {
          hostStatusCalls += 1;
          return { running: false, totalCount: 0, exePath: '' };
        },
        setNativePluginEnabled: mockToggle,
      },
    });

    const badParam = await consoleSrv.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      headers: { 'x-vault-token': 'con-nt-tok' },
      body: { dir: 'demo-plug', enabled: 'false' },
    });
    assert.equal(badParam.statusCode, 400);

    const traversal = await consoleSrv.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      headers: { 'x-vault-token': 'con-nt-tok' },
      body: { dir: '../escape', enabled: false },
    });
    assert.equal(traversal.statusCode, 400);

    const notFound = await consoleSrv.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      headers: { 'x-vault-token': 'con-nt-tok' },
      body: { dir: 'does-not-exist', enabled: false },
    });
    assert.equal(notFound.statusCode, 404);

    const selfBlock = await consoleSrv.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      headers: { 'x-vault-token': 'con-nt-tok' },
      body: { dir: 'agy-vault', enabled: false },
    });
    assert.equal(selfBlock.statusCode, 400);
    assert.match(selfBlock.json().error, /ERR_SELF_DISABLE_BLOCKED/);

    const disRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      headers: { 'x-vault-token': 'con-nt-tok' },
      body: { dir: 'demo-plug', enabled: false },
    });
    assert.equal(disRes.statusCode, 200);
    assert.equal(disRes.json().enabled, false);
    assert.equal(hostStatusCalls, 0);

    const enRes = await consoleSrv.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      headers: { 'x-vault-token': 'con-nt-tok' },
      body: { dir: 'demo-plug', enabled: true },
    });
    assert.equal(enRes.statusCode, 200);
    assert.equal(enRes.json().enabled, true);
    assert.equal(hostStatusCalls, 0);

    // Launcher server fast toggle + nativePendingRestart flag
    let launcherHostCalls = 0;
    const launcher = await createLauncherServer({
      listen: false,
      configDir,
      pluginsDir,
      controlDir,
      vaultDir,
      sideToken: 'side-nt-tok',
      hostOps: {
        getAntigravityStatus: async () => {
          launcherHostCalls += 1;
          return { running: true, totalCount: 1, exePath: 'C:\\Antigravity.exe' };
        },
        probeRunningConsole: async () => null,
        setNativePluginEnabled: mockToggle,
      },
    });

    const lUnauth = await launcher.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      body: { dir: 'demo-plug', enabled: false },
    });
    assert.equal(lUnauth.statusCode, 401);

    const lSelfBlock = await launcher.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      headers: { 'x-sidecar-token': 'side-nt-tok' },
      body: { dir: 'agy-vault', enabled: false },
    });
    assert.equal(lSelfBlock.statusCode, 400);

    const lToggle = await launcher.inject({
      method: 'POST',
      url: '/api/plugins/native-toggle',
      headers: { 'x-sidecar-token': 'side-nt-tok' },
      body: { dir: 'demo-plug', enabled: false },
    });
    assert.equal(lToggle.statusCode, 200);
    assert.equal(lToggle.json().enabled, false);
    assert.equal(launcherHostCalls, 0);

    const lOverview = await launcher.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { 'x-sidecar-token': 'side-nt-tok' },
    });
    assert.equal(lOverview.statusCode, 200);
    assert.equal(lOverview.json().nativePendingRestart, true);

    assert.deepEqual(toggleCalls, [
      { dirName: 'demo-plug', enabled: false },
      { dirName: 'demo-plug', enabled: true },
      { dirName: 'demo-plug', enabled: false },
    ]);

    await launcher.close();
    await consoleSrv.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
