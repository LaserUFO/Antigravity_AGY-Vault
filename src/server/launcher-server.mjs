// Antigravity Sidecar Launcher HTTP Server (`src/server/launcher-server.mjs`).

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createByokSwitcher } from '../core/byok-switcher.mjs';
import {
  dispatchRestartJob,
  getAntigravityStatusAsync,
  launchStandaloneFromSidecar,
  openFolderInExplorer,
  probeRunningConsole,
  readLastRestartStatus,
  setNativePluginEnabled,
  toggleInstalledPluginNative,
} from '../core/host-process.mjs';
import { getFullVaultState } from '../core/vault-store.mjs';
import { PLUGIN_ID, PLUGIN_VERSION, SIDECAR_URI } from '../shared/constants.mjs';
import {
  resolveAntigravityConfigDir,
  resolveControlDir,
  resolveConvBackupsDir,
  resolvePluginsDir,
  resolveSidecarDataDir,
  resolveVaultDir,
} from '../shared/paths.mjs';
import {
  createInjectHandler,
  injectBootIntoHtml,
  isAllowedHostHeader,
  isAllowedOriginHeader,
  readJsonBody,
  safeCompareTokens,
  sendHtml,
  sendJson,
} from './http-utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const DEFAULT_HTML_PATH = join(REPO_ROOT, 'sidecars', 'launcher_pane', 'index.html');

const PRELOAD_SHIM_JS = `(function() {
  var params = new URLSearchParams(window.location.search);
  var boot = window.__VAULT_BOOT__ || {};
  var token = boot.token || params.get('token') || '';
  window.addEventListener('message', function(event) {
    if (!event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'theme-change') {
      var vars = (event.data.payload && event.data.payload.cssVariables) || {};
      Object.keys(vars).forEach(function(k) {
        document.documentElement.style.setProperty(k, vars[k]);
      });
      var theme = event.data.payload && event.data.payload.theme;
      if (theme) {
        document.documentElement.setAttribute('data-theme', theme);
        var meta = document.querySelector('meta[name="color-scheme"]');
        if (meta && (theme === 'light' || theme === 'dark')) {
          meta.content = theme;
        }
      }
      window.dispatchEvent(new CustomEvent('agy-vault-theme', { detail: event.data.payload || {} }));
    }
  });
  var baseFetch = (window.sidecar && typeof window.sidecar.fetch === 'function')
    ? window.sidecar.fetch.bind(window.sidecar)
    : window.fetch.bind(window);
  function secureFetch(url, options) {
    var init = Object.assign({}, options || {});
    var headers = new Headers(init.headers || {});
    if (token) headers.set('X-Sidecar-Token', token);
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    init.headers = headers;
    return baseFetch(url, init);
  }
  window.__VAULT_FETCH__ = secureFetch;
})();`;

export async function createLauncherServer(options = {}) {
  const controlDir = resolveControlDir(options.controlDir || '');
  const configDir = resolveAntigravityConfigDir(options.configDir || '');
  const pluginsDir = options.pluginsDir ? resolve(options.pluginsDir) : '';
  const vaultDir = options.vaultDir ? resolve(options.vaultDir) : '';
  const htmlPath = options.htmlPath ? resolve(options.htmlPath) : DEFAULT_HTML_PATH;
  const generatedSideToken = options.sideToken || randomBytes(32).toString('hex');
  const hostEnvToken = String(
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
      process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ||
      process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ||
      process.env.ANTIGRAVITY_SIDECAR_TOKEN ||
      '',
  ).trim();
  const validTokens = [generatedSideToken, hostEnvToken].filter(Boolean);
  const isValidToken = (candidate) =>
    Boolean(candidate) && validTokens.some((expected) => safeCompareTokens(candidate, expected));
  const sideToken = hostEnvToken || generatedSideToken;

  const hostOps = {
    getAntigravityStatus: options.hostOps?.getAntigravityStatus || (() => getAntigravityStatusAsync({ controlDir })),
    probeRunningConsole: options.hostOps?.probeRunningConsole || (() => probeRunningConsole(controlDir)),
    launchStandaloneFromSidecar:
      options.hostOps?.launchStandaloneFromSidecar ||
      ((opts) => launchStandaloneFromSidecar({ controlDir, pluginRoot: REPO_ROOT, ...opts })),
    openFolderInExplorer: options.hostOps?.openFolderInExplorer || openFolderInExplorer,
    readLastRestartStatus: options.hostOps?.readLastRestartStatus || (() => readLastRestartStatus(controlDir)),
    setNativePluginEnabled: options.hostOps?.setNativePluginEnabled || setNativePluginEnabled,
    dispatchRestartJob:
      options.hostOps?.dispatchRestartJob ||
      ((opts) => dispatchRestartJob({ controlDir, vaultDir, configDir, pluginsDir, pluginRoot: REPO_ROOT, ...opts })),
  };

  const byokSwitcher =
    options.byokSwitcher ||
    createByokSwitcher({
      controlDir,
      vaultDir,
      credStore: options.credStore || null,
    });
  const shouldCaptureBoot =
    options.captureBoot === true ||
    (options.captureBoot !== false && (options.listen !== false || Boolean(options.credStore || options.byokSwitcher)));
  const bootCapturePromise = shouldCaptureBoot ? byokSwitcher.captureBootSnapshot().catch(() => null) : Promise.resolve(null);

  let byokStateCache = null;
  let byokStateCacheAt = 0;
  let nativeToggleDirtyAtMs = 0;
  const BYOK_CACHE_TTL_MS = 1500;
  function invalidateByokCache() {
    byokStateCache = null;
    byokStateCacheAt = 0;
  }
  async function readByokState(forceFresh = false) {
    await bootCapturePromise;
    const now = Date.now();
    if (!forceFresh && byokStateCache && now - byokStateCacheAt < BYOK_CACHE_TTL_MS) {
      return byokStateCache;
    }
    const state = await byokSwitcher.getState();
    byokStateCache = state;
    byokStateCacheAt = Date.now();
    return state;
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (!isAllowedHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host' });
      return;
    }

    if (!isAllowedOriginHeader(req.headers.origin)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const rawHtml = existsSync(htmlPath)
        ? readFileSync(htmlPath, 'utf8')
        : '<!doctype html><html><body><h1>AGY Vault Launcher Missing Build</h1></body></html>';
      const reqQueryToken = String(url.searchParams.get('token') || '').trim();
      const reqHeaderToken =
        typeof req.headers['x-sidecar-token'] === 'string' ? req.headers['x-sidecar-token'].trim() : '';
      const verifiedReqToken = [reqQueryToken, reqHeaderToken].find((tk) => isValidToken(tk)) || '';
      const bootToken = verifiedReqToken || hostEnvToken || generatedSideToken;
      sendHtml(res, injectBootIntoHtml(rawHtml, { token: bootToken, mode: 'launcher' }, { preloadToken: bootToken }));
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      const buf = Buffer.from(PRELOAD_SHIM_JS, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': String(buf.length),
      });
      res.end(buf);
      return;
    }

    if (req.method === 'GET' && (pathname === '/api/health' || pathname === '/healthz')) {
      sendJson(res, 200, { ok: true, plugin: PLUGIN_ID, version: PLUGIN_VERSION, sidecarUri: SIDECAR_URI });
      return;
    }

    const reqToken = String(req.headers['x-sidecar-token'] || url.searchParams.get('token') || '').trim();
    if (!isValidToken(reqToken)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid X-Sidecar-Token' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/overview') {
      const state = getFullVaultState({ controlDir, configDir, pluginsDir, vaultDir });
      const hostStatus = await Promise.resolve(hostOps.getAntigravityStatus());
      const runningConsole = await hostOps.probeRunningConsole();
      sendJson(res, 200, {
        ok: true,
        summary: state.summary,
        paths: state.paths,
        slots: state.slots.map((s) => ({
          slotKey: s.slotKey,
          pluginName: s.pluginName,
          displayName: s.displayName,
          isSelf: s.isSelf,
          activeCount: s.activeCount,
          offlineVariantCount: s.offlineVariantCount,
          hasConflict: s.hasConflict,
          conflictSeverity: s.conflictSeverity,
          primaryActive: s.primaryActive
            ? {
                dir: s.primaryActive.dir,
                version: s.primaryActive.version,
                hostEnabled: s.primaryActive.hostEnabled,
                origin: s.primaryActive.origin,
                badges: s.primaryActive.capabilities?.badges || [],
                sidecarUri: s.primaryActive.sidecarPane?.uri || '',
                customizationUri: s.primaryActive.customizationUri,
              }
            : null,
        })),
        hostStatus,
        lastRestart: hostOps.readLastRestartStatus(),
        nativePendingRestart: (() => {
          if (!nativeToggleDirtyAtMs || !hostStatus?.running) return false;
          const lr = hostOps.readLastRestartStatus();
          if (lr?.phase === 'done' && lr?.ok && lr?.completedAt && Date.parse(lr.completedAt) > nativeToggleDirtyAtMs) {
            nativeToggleDirtyAtMs = 0;
            return false;
          }
          return true;
        })(),
        consoleRunning: Boolean(runningConsole),
        consoleUrl: runningConsole ? `${runningConsole.origin}/?token=${encodeURIComponent(runningConsole.token)}` : '',
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/byok/state') {
      const forceFresh = url.searchParams.get('fresh') === '1';
      const [state, hostStatus] = await Promise.all([
        readByokState(forceFresh),
        Promise.resolve(hostOps.getAntigravityStatus()),
      ]);
      sendJson(res, 200, {
        ok: true,
        version: PLUGIN_VERSION,
        state,
        lastRestart: hostOps.readLastRestartStatus(),
        hostStatus: {
          running: Boolean(hostStatus?.running),
          exeFound: Boolean(hostStatus?.exePath),
        },
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/byok/capture') {
      const body = await readJsonBody(req);
      invalidateByokCache();
      const out = await byokSwitcher.captureActiveKey({
        label: typeof body.label === 'string' ? body.label : '',
        note: typeof body.note === 'string' ? body.note : '',
      });
      byokStateCache = out.state;
      byokStateCacheAt = Date.now();
      sendJson(res, 200, out);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/byok/switch') {
      const body = await readJsonBody(req);
      invalidateByokCache();
      const out = await byokSwitcher.switchTarget({
        mode: typeof body.mode === 'string' ? body.mode : '',
        slotId: typeof body.slotId === 'string' ? body.slotId : '',
      });
      byokStateCache = out.state;
      byokStateCacheAt = Date.now();
      sendJson(res, 200, out);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/byok/switch-and-restart') {
      const body = await readJsonBody(req);
      invalidateByokCache();
      const mode = typeof body.mode === 'string' ? body.mode : '';
      const slotId = typeof body.slotId === 'string' ? body.slotId : '';
      const kind = mode === 'restart_only' ? 'restart_only' : 'byok_switch';
      const out = await hostOps.dispatchRestartJob({
        kind,
        payload: kind === 'byok_switch' ? { mode, slotId } : {},
        switcher: byokSwitcher,
      });
      sendJson(res, 200, out);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/plugins/native-toggle') {
      const body = await readJsonBody(req);
      const out = await toggleInstalledPluginNative({
        dir: body.dir,
        enabled: body.enabled,
        configDir,
        pluginsDir,
        toggleFn: hostOps.setNativePluginEnabled,
      });
      if (out.statusCode === 200) nativeToggleDirtyAtMs = Date.now();
      sendJson(res, out.statusCode, out.payload);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/launch-console') {
      const body = await readJsonBody(req);
      const out = await hostOps.launchStandaloneFromSidecar({
        exitAntigravity: Boolean(body.exitAntigravity),
        ...(typeof body.tab === 'string' && body.tab.trim() ? { tab: body.tab.trim() } : {}),
      });
      sendJson(res, 200, out);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/open-dir') {
      const body = await readJsonBody(req);
      const target =
        body.target === 'plugins'
          ? resolvePluginsDir(configDir, pluginsDir)
          : body.target === 'vault'
            ? resolveVaultDir(controlDir, vaultDir)
            : body.target === 'sidecar_data'
              ? resolveSidecarDataDir()
              : body.target === 'conv_backups'
                ? resolveConvBackupsDir()
                : controlDir;
      sendJson(res, 200, hostOps.openFolderInExplorer(target));
      return;
    }

    sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${pathname}` });
  }

  let server = null;
  let actualPort = 0;
  let origin = 'http://127.0.0.1:0';

  if (options.listen !== false) {
    const envPort = parseInt(
      process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.ANTIGRAVITY_SIDECAR_PORT || process.env.PORT || '',
      10,
    );
    const listenPort = options.port !== undefined ? Number(options.port) : Number.isFinite(envPort) ? envPort : 0;
    server = createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      });
    });
    await new Promise((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(listenPort, '127.0.0.1', resolvePromise);
    });
    const addr = server.address();
    actualPort = addr && typeof addr === 'object' ? addr.port : listenPort;
    origin = `http://127.0.0.1:${actualPort}`;
  }

  return {
    server,
    port: actualPort,
    origin,
    sideToken,
    inject: createInjectHandler(handleRequest),
    async close() {
      if (server) {
        server.closeAllConnections?.();
        await new Promise((r) => server.close(() => r()));
        server = null;
      }
    },
  };
}
