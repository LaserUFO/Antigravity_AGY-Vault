// Standalone Offline Maintenance Console HTTP Server (`src/server/console-server.mjs`).

import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createByokSwitcher } from '../core/byok-switcher.mjs';
import {
  deleteBackup,
  executeMigration,
  inspectConversation,
  isSqliteAvailable,
  listBackups,
  listConversations,
  listProjects,
  normalizeWorkspaceInputList,
  planMigration,
  rollbackBackup,
} from '../core/conversation-migrator.mjs';
import {
  createDesktopShortcut,
  dispatchRestartJob,
  getAntigravityStatusAsync,
  getConsoleRuntimeFile,
  openFolderInExplorer,
  openUrlInBrowser,
  pickFolderNativeWindows,
  readLastRestartStatus,
  sanitizeConsoleTab,
  setNativePluginEnabled,
  startAntigravity,
  stopAntigravity,
  toggleInstalledPluginNative,
} from '../core/host-process.mjs';
import {
  analyzeMemoryLive,
  cleanVerifiedStaleSidecarData,
  killVerifiedOrphanProcesses,
} from '../core/memory-profiler.mjs';
import {
  applyProfile,
  batchBackupActivePlugins,
  deleteProfile,
  deleteVariant,
  diffVariants,
  exportVariantToTarGz,
  fixConflict,
  getFullVaultState,
  getVariantReadme,
  importFromAgyMarketParked,
  importFullBackupBundle,
  importPluginFromArchive,
  importPluginFromFolder,
  parkPlugin,
  recoverPendingJournal,
  safeRemoveDirBestEffort,
  saveProfile,
  snapshotPlugin,
  sweepRetiredBinaries,
  switchVariant,
  updateVariantMeta,
} from '../core/vault-store.mjs';
import { OUTSIDE_PROJECT_ID, PLUGIN_ID, PLUGIN_VERSION } from '../shared/constants.mjs';
import { writeJsonAtomic } from '../shared/fs-lock.mjs';
import {
  loadSettings,
  resolveAntigravityConfigDir,
  resolveAntigravityPluginDataDir,
  resolveAntigravityRootDir,
  resolveControlDir,
  resolveConvBackupsDir,
  resolvePluginsDir,
  resolveSidecarDataDir,
  resolveVaultDir,
  saveSettings,
} from '../shared/paths.mjs';
import {
  createInjectHandler,
  injectBootIntoHtml,
  isAllowedHostHeader,
  isAllowedOriginHeader,
  readBinaryBody,
  readJsonBody,
  safeCompareTokens,
  sendHtml,
  sendJson,
} from './http-utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const DEFAULT_HTML_PATH = join(REPO_ROOT, 'src', 'ui', 'console', 'dist.html');

function sendUnauthorizedHtml(res) {
  const body = Buffer.from(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>AGY Vault · 需要令牌验证</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:20px;line-height:1.6;color:#1f2937}code{background:#eef2f7;padding:2px 6px;border-radius:4px}</style></head><body><h1>需要身份令牌才能打开 AGY Vault 维护台</h1><p>为防止本机跨站或非授权进程访问，直接访问根路径且未携带有效会话令牌时已被拒绝。</p><p>请通过 Antigravity 侧边栏中的 <strong>AGY Vault</strong> 面板，或双击 <code>打开AGY-Vault维护台.cmd</code> 打开维护台。</p></body></html>`,
    'utf8',
  );
  res.writeHead(401, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

export async function createConsoleServer(options = {}) {
  const controlDir = resolveControlDir(options.controlDir || '');
  const configDir = resolveAntigravityConfigDir(options.configDir || '');
  const antigravityDir = resolveAntigravityRootDir(options.antigravityDir || '');
  const convBackupDir = resolveConvBackupsDir(options.convBackupDir || '');
  const pluginsDir = options.pluginsDir ? resolve(options.pluginsDir) : '';
  const explicitVaultDir = options.vaultDir ? resolve(options.vaultDir) : '';
  const htmlPath = options.htmlPath ? resolve(options.htmlPath) : DEFAULT_HTML_PATH;
  const token = options.token || randomBytes(24).toString('hex');

  let exitCancelled = false;
  let exitPending = false;
  let exitInProgress = false;

  const sseClients = new Set();
  let hasEverConnected = false;
  let lastActivityAt = Date.now();
  let inFlightRequests = 0;
  let shuttingDown = false;
  let idleTimer = null;
  let heartbeatTimer = null;

  const idleShutdownMs =
    Number.isFinite(Number(options.idleShutdownMs)) && Number(options.idleShutdownMs) > 0
      ? Number(options.idleShutdownMs)
      : 0;
  const unconnectedGraceMs =
    Number.isFinite(Number(options.unconnectedGraceMs)) && Number(options.unconnectedGraceMs) > 0
      ? Number(options.unconnectedGraceMs)
      : idleShutdownMs;

  const hostOps = {
    getAntigravityStatus: options.hostOps?.getAntigravityStatus || (() => getAntigravityStatusAsync({ controlDir })),
    stopAntigravity: options.hostOps?.stopAntigravity || ((opts) => stopAntigravity({ controlDir, ...opts })),
    startAntigravity: options.hostOps?.startAntigravity || ((opts) => startAntigravity({ controlDir, ...opts })),
    openUrlInBrowser: options.hostOps?.openUrlInBrowser || openUrlInBrowser,
    openFolderInExplorer: options.hostOps?.openFolderInExplorer || openFolderInExplorer,
    pickFolderNativeWindows: options.hostOps?.pickFolderNativeWindows || pickFolderNativeWindows,
    createDesktopShortcut:
      options.hostOps?.createDesktopShortcut || (() => createDesktopShortcut({ controlDir, pluginRoot: REPO_ROOT })),
    readLastRestartStatus: options.hostOps?.readLastRestartStatus || (() => readLastRestartStatus(controlDir)),
    setNativePluginEnabled: options.hostOps?.setNativePluginEnabled || setNativePluginEnabled,
    dispatchRestartJob:
      options.hostOps?.dispatchRestartJob ||
      ((opts) =>
        dispatchRestartJob({
          controlDir,
          vaultDir: explicitVaultDir || '',
          configDir,
          pluginsDir,
          pluginRoot: REPO_ROOT,
          ...opts,
        })),
  };

  const byokSwitcher =
    options.byokSwitcher ||
    createByokSwitcher({
      controlDir,
      vaultDir: explicitVaultDir || '',
      credStore: options.credStore || null,
    });
  const shouldCaptureByokBoot =
    options.captureBoot === true ||
    (options.captureBoot !== false && (options.listen !== false || Boolean(options.credStore || options.byokSwitcher)));
  let byokBootCapturedAtMs = 0;
  const byokBootPromise = shouldCaptureByokBoot
    ? byokSwitcher
        .captureBootSnapshot()
        .then((snap) => {
          byokBootCapturedAtMs = Date.now();
          return snap;
        })
        .catch(() => null)
    : Promise.resolve(null);

  let byokStateCache = null;
  let byokStateCacheAt = 0;
  const BYOK_CACHE_TTL_MS = 1500;
  function invalidateByokCache() {
    byokStateCache = null;
    byokStateCacheAt = 0;
  }
  async function readByokState(forceFresh = false) {
    await byokBootPromise;
    const lastRestart = hostOps.readLastRestartStatus();
    if (
      shouldCaptureByokBoot &&
      lastRestart?.phase === 'done' &&
      lastRestart?.ok &&
      lastRestart?.completedAt &&
      Date.parse(lastRestart.completedAt) > byokBootCapturedAtMs
    ) {
      await byokSwitcher.captureBootSnapshot().catch(() => null);
      byokBootCapturedAtMs = Date.now();
      invalidateByokCache();
    }
    const now = Date.now();
    if (!forceFresh && byokStateCache && now - byokStateCacheAt < BYOK_CACHE_TTL_MS) {
      return byokStateCache;
    }
    const state = await byokSwitcher.getState();
    byokStateCache = state;
    byokStateCacheAt = Date.now();
    return state;
  }

  const memoryOps = {
    analyze:
      options.memoryOps?.analyze ||
      (() =>
        analyzeMemoryLive({
          controlDir,
          configDir,
          pluginsDir,
          vaultDir: explicitVaultDir || undefined,
        })),
    killOrphans:
      options.memoryOps?.killOrphans ||
      ((opts) =>
        killVerifiedOrphanProcesses({
          ...opts,
          controlDir,
          configDir,
          pluginsDir,
          vaultDir: explicitVaultDir || undefined,
        })),
    cleanSidecarData:
      options.memoryOps?.cleanSidecarData ||
      ((opts) =>
        cleanVerifiedStaleSidecarData({
          ...opts,
          controlDir,
          configDir,
          pluginsDir,
          vaultDir: explicitVaultDir || undefined,
        })),
  };

  const convOps = {
    getState:
      options.convOps?.getState ||
      (async ({ includeSidecar = true, includeCliDefault = true, includeChildren = false } = {}) => {
        const hostStatus = await Promise.resolve(hostOps.getAntigravityStatus());
        const available = isSqliteAvailable();
        if (!available) {
          return {
            ok: true,
            available: false,
            error: `当前 Node.js (${process.version}) 不支持内置 node:sqlite，需要 Node.js >= 22.5.0。`,
            paths: { antigravityDir, configDir, convBackupDir },
            hostStatus,
            projects: [],
            conversations: [],
            backups: listBackups({ backupRootDir: convBackupDir }),
            summary: { totalCount: 0, outsideCount: 0, needsSyncCount: 0, backupCount: 0 },
          };
        }
        const projects = listProjects({ configDir, includeSidecar, includeCliDefault });
        const conversations = listConversations({ antigravityDir, configDir, includeChildren });
        const backups = listBackups({ backupRootDir: convBackupDir });
        return {
          ok: true,
          available: true,
          paths: { antigravityDir, configDir, convBackupDir },
          hostStatus,
          projects,
          conversations,
          backups,
          summary: {
            totalCount: conversations.length,
            outsideCount: conversations.filter((c) => c.projectId === OUTSIDE_PROJECT_ID).length,
            needsSyncCount: conversations.filter((c) => c.needsWorkspaceSync).length,
            backupCount: backups.length,
          },
        };
      }),
    inspect:
      options.convOps?.inspect ||
      ((cid) => inspectConversation({ antigravityDir, conversationId: cid })),
    plan:
      options.convOps?.plan ||
      ((opts) => planMigration({ antigravityDir, configDir, ...opts })),
    execute:
      options.convOps?.execute ||
      ((opts) =>
        executeMigration({
          antigravityDir,
          configDir,
          backupRootDir: convBackupDir,
          controlDir,
          hostOps,
          ...opts,
        })),
    rollback:
      options.convOps?.rollback ||
      ((opts) =>
        rollbackBackup({
          antigravityDir,
          backupRootDir: convBackupDir,
          controlDir,
          hostOps,
          ...opts,
        })),
    deleteBackup:
      options.convOps?.deleteBackup ||
      ((backupId) => deleteBackup({ backupId, backupRootDir: convBackupDir, controlDir })),
  };

  async function buildFullPayload() {
    const state = getFullVaultState({
      controlDir,
      configDir,
      pluginsDir,
      vaultDir: explicitVaultDir || undefined,
    });
    const hostStatus = await Promise.resolve(hostOps.getAntigravityStatus());
    return {
      ...state,
      version: PLUGIN_VERSION,
      hostStatus,
      lastRestart: hostOps.readLastRestartStatus(),
      exitState: { pending: exitPending, inProgress: exitInProgress },
    };
  }

  function triggerAsyncExit(delayMs = 1300) {
    if (exitInProgress) return;
    exitCancelled = false;
    exitPending = true;
    const timer = setTimeout(async () => {
      if (exitCancelled) {
        exitPending = false;
        return;
      }
      exitPending = false;
      exitInProgress = true;
      try {
        await hostOps.stopAntigravity();
      } finally {
        exitInProgress = false;
      }
    }, Math.max(200, delayMs));
    timer.unref?.();
  }

  async function handleRequest(req, res) {
    inFlightRequests += 1;
    lastActivityAt = Date.now();
    try {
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
        const pageToken = String(url.searchParams.get('token') || req.headers['x-vault-token'] || '').trim();
        if (!safeCompareTokens(pageToken, token)) {
          sendUnauthorizedHtml(res);
          return;
        }
        const rawHtml = existsSync(htmlPath)
          ? readFileSync(htmlPath, 'utf8')
          : '<!doctype html><html><body><h1>AGY Vault Console Missing Build</h1></body></html>';
        sendHtml(res, injectBootIntoHtml(rawHtml, { token, mode: 'console' }));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          plugin: PLUGIN_ID,
          version: PLUGIN_VERSION,
          mode: 'standalone',
          pid: process.pid,
        });
        return;
      }

      const reqToken = req.headers['x-vault-token'] || url.searchParams.get('token') || '';
      if (!safeCompareTokens(reqToken, token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid X-Vault-Token' });
        return;
      }

      const activeVaultDir = explicitVaultDir || loadSettings(controlDir).vaultDir;
      const storeOpts = { controlDir, configDir, pluginsDir, vaultDir: activeVaultDir };

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
        });
        res.write(': connected\n\n');
        hasEverConnected = true;
        lastActivityAt = Date.now();
        sseClients.add(res);
        const cleanup = () => {
          sseClients.delete(res);
          lastActivityAt = Date.now();
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, await buildFullPayload());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/host/status') {
        sendJson(res, 200, {
          ok: true,
          hostStatus: await Promise.resolve(hostOps.getAntigravityStatus()),
          exitState: { pending: exitPending, inProgress: exitInProgress },
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/memory/analyze') {
        sendJson(res, 200, await Promise.resolve(memoryOps.analyze()));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/conversations/state') {
        const includeChildren = url.searchParams.get('includeChildren') === 'true';
        const includeSidecar = url.searchParams.get('includeSidecar') !== 'false';
        const includeCliDefault = url.searchParams.get('includeCliDefault') !== 'false';
        const out = await Promise.resolve(
          convOps.getState({ includeSidecar, includeCliDefault, includeChildren }),
        );
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/conversations/inspect') {
        const cid = url.searchParams.get('id') || '';
        const info = await Promise.resolve(convOps.inspect(cid));
        sendJson(res, 200, { ok: true, ...info });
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
          hostStatus,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/vault/readme') {
        const out = getVariantReadme({
          slotKey: url.searchParams.get('slotKey') || '',
          variantId: url.searchParams.get('variantId') || '',
          activeDir: url.searchParams.get('activeDir') || '',
          ...storeOpts,
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/vault/export/variant') {
        mkdirSync(join(controlDir, 'staging'), { recursive: true });
        const staging = mkdtempSync(join(controlDir, 'staging', 'export-'));
        try {
          const resPack = exportVariantToTarGz({
            slotKey: url.searchParams.get('slotKey') || '',
            variantId: url.searchParams.get('variantId') || '',
            activeDir: url.searchParams.get('activeDir') || '',
            outDir: staging,
            ...storeOpts,
          });
          const buf = resPack.buffer || readFileSync(resPack.tarGzPath);
          res.writeHead(200, {
            'Content-Type': 'application/gzip',
            'Content-Disposition': `attachment; filename="${resPack.filename}"`,
            'X-Archive-Sha256': resPack.sha256,
            'Content-Length': String(buf.length),
          });
          res.end(buf);
        } finally {
          safeRemoveDirBestEffort(staging);
        }
        return;
      }

      if (req.method === 'POST') {
        if (pathname === '/api/client/leaving') {
          lastActivityAt = Date.now();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/api/vault/import/archive') {
          const rawBuf = await readBinaryBody(req);
          if (!rawBuf.length) {
            sendJson(res, 400, { ok: false, error: 'ERR_EMPTY_UPLOAD: 上传文件为空' });
            return;
          }
          const exitFirst = String(req.headers['x-exit-antigravity-first'] || '').toLowerCase() === 'true';
          if (exitFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, { ok: false, error: stopRes.error || '无法退出 Antigravity' });
              return;
            }
          }
          const filename = decodeURIComponent(String(req.headers['x-filename'] || 'plugin.tar.gz'));
          const label = decodeURIComponent(String(req.headers['x-label'] || ''));
          const activateNow = String(req.headers['x-activate-now'] || '').toLowerCase() === 'true';
          mkdirSync(join(controlDir, 'staging'), { recursive: true });
          const uploadStage = mkdtempSync(join(controlDir, 'staging', 'upload-'));
          try {
            const tmpFile = join(uploadStage, basename(filename).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'upload.tar.gz');
            writeFileSync(tmpFile, rawBuf);
            const result = importPluginFromArchive({
              archivePath: tmpFile,
              originalFilename: filename,
              label,
              activateNow,
              ...storeOpts,
            });
            sendJson(res, 200, { ...result, state: await buildFullPayload() });
          } finally {
            safeRemoveDirBestEffort(uploadStage);
          }
          return;
        }

        if (pathname === '/api/vault/restore/bundle') {
          const rawBuf = await readBinaryBody(req);
          if (!rawBuf.length) {
            sendJson(res, 400, { ok: false, error: 'ERR_EMPTY_UPLOAD: 上传备份包为空' });
            return;
          }
          const exitFirst = String(req.headers['x-exit-antigravity-first'] || '').toLowerCase() === 'true';
          if (exitFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, { ok: false, error: stopRes.error || '无法退出 Antigravity' });
              return;
            }
          }
          const restoreActive = String(req.headers['x-restore-active'] || '').toLowerCase() === 'true';
          mkdirSync(join(controlDir, 'staging'), { recursive: true });
          const uploadStage = mkdtempSync(join(controlDir, 'staging', 'restore-'));
          try {
            const tmpFile = join(uploadStage, 'backup-bundle.tar.gz');
            writeFileSync(tmpFile, rawBuf);
            const result = importFullBackupBundle({
              archivePath: tmpFile,
              restoreActive,
              ...storeOpts,
            });
            sendJson(res, 200, { ...result, state: await buildFullPayload() });
          } finally {
            safeRemoveDirBestEffort(uploadStage);
          }
          return;
        }

        const body = await readJsonBody(req);

        if (pathname === '/api/host/exit') {
          const result = await hostOps.stopAntigravity();
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/host/cancel-exit') {
          exitCancelled = true;
          exitPending = false;
          sendJson(res, 200, { ok: true, cancelled: true });
          return;
        }

        if (pathname === '/api/host/focus-and-exit') {
          if (body.openBrowser !== false) {
            const runtimeInfo = existsSync(getConsoleRuntimeFile(controlDir))
              ? JSON.parse(readFileSync(getConsoleRuntimeFile(controlDir), 'utf8'))
              : null;
            if (runtimeInfo?.origin) {
              const tabHash = sanitizeConsoleTab(body.tab || '');
              hostOps.openUrlInBrowser(`${runtimeInfo.origin}/?token=${encodeURIComponent(token)}${tabHash}`);
            }
          }
          triggerAsyncExit(1300);
          sendJson(res, 200, { ok: true, scheduledExit: true });
          return;
        }

        if (pathname === '/api/memory/kill-orphans') {
          const out = await Promise.resolve(
            memoryOps.killOrphans({
              pids: Array.isArray(body.pids) ? body.pids : [],
              allKillable: Boolean(body.allKillable),
            }),
          );
          sendJson(res, 200, { ...out, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/memory/clean-sidecar-data') {
          const out = await Promise.resolve(
            memoryOps.cleanSidecarData({
              folders: Array.isArray(body.folders) ? body.folders : [],
            }),
          );
          sendJson(res, 200, out);
          return;
        }

        if (pathname === '/api/host/start') {
          const result = hostOps.startAntigravity({
            exePath: body.exePath || '',
            ...(body.launchArgs !== undefined ? { launchArgs: body.launchArgs } : {}),
          });
          sendJson(res, 200, { ...result, hostStatus: await Promise.resolve(hostOps.getAntigravityStatus()) });
          return;
        }

        if (pathname === '/api/vault/switch') {
          if (body.exitAntigravityFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, { ok: false, error: stopRes.error || '无法退出 Antigravity，请手动关闭后重试' });
              return;
            }
          }
          const result = switchVariant({
            slotKey: body.slotKey,
            variantId: body.variantId,
            targetDir: body.targetDir || '',
            keepDirName: body.keepDirName !== false,
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/vault/switch-and-restart') {
          const slotKey = typeof body.slotKey === 'string' ? body.slotKey.trim() : '';
          const variantId = typeof body.variantId === 'string' ? body.variantId.trim() : '';
          const out = await hostOps.dispatchRestartJob({
            kind: 'plugin_switch',
            payload: {
              slotKey,
              variantId,
              targetDir: typeof body.targetDir === 'string' ? body.targetDir : '',
              keepDirName: body.keepDirName !== false,
            },
            validatePluginSwitch: ({ slotKey: sk, variantId: vid }) => {
              const cur = getFullVaultState(storeOpts);
              const slot = (cur.slots || []).find((s) => s.slotKey === sk);
              if (!slot) throw new Error(`ERR_SLOT_NOT_FOUND: 未找到插件槽位 "${sk}"`);
              if (slot.isSelf) throw new Error('ERR_SELF_SWITCH_BLOCKED: 不能切换 AGY Vault 自身');
              const variant = (slot.variants || []).find((v) => v.variantId === vid);
              if (!variant || !variant.hasPayload) {
                throw new Error(`ERR_VARIANT_NOT_FOUND: 离线库中未找到可用变体 "${vid}"`);
              }
              return {
                pluginDisplayName: slot.displayName,
                variantLabel: variant.label,
                variantVersion: variant.version,
              };
            },
          });
          sendJson(res, 200, out);
          return;
        }

        if (pathname === '/api/vault/park') {
          if (body.exitAntigravityFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, { ok: false, error: stopRes.error || '无法退出 Antigravity' });
              return;
            }
          }
          const result = parkPlugin({
            dir: body.dir,
            label: body.label || '',
            note: body.note || '',
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/vault/park-and-restart') {
          const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
          const out = await hostOps.dispatchRestartJob({
            kind: 'plugin_park',
            payload: {
              dir,
              label: typeof body.label === 'string' ? body.label : '',
              note: typeof body.note === 'string' ? body.note : '',
            },
            validatePluginPark: ({ dir: targetDir }) => {
              const cur = getFullVaultState(storeOpts);
              for (const slot of cur.slots || []) {
                const inst = (slot.activeInstances || []).find((a) => a.dir === targetDir);
                if (inst) {
                  if (slot.isSelf) throw new Error('ERR_SELF_PARK_BLOCKED: 不能停用 AGY Vault 自身');
                  return { pluginDisplayName: slot.displayName || targetDir };
                }
              }
              throw new Error(`ERR_PLUGIN_NOT_FOUND: 未在 plugins/ 目录找到 "${targetDir}"`);
            },
          });
          sendJson(res, 200, out);
          return;
        }

        if (pathname === '/api/vault/snapshot') {
          const result = snapshotPlugin({
            dir: body.dir,
            label: body.label || '',
            note: body.note || '',
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/vault/variant/update') {
          const result = updateVariantMeta({
            slotKey: body.slotKey,
            variantId: body.variantId,
            label: body.label,
            note: body.note,
            originalDir: body.originalDir,
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/vault/variant/delete') {
          const result = deleteVariant({
            slotKey: body.slotKey,
            variantId: body.variantId,
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/vault/diff') {
          const result = diffVariants({
            slotKey: body.slotKey,
            leftRef: body.leftRef,
            rightRef: body.rightRef,
            ...storeOpts,
          });
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/vault/import/folder') {
          if (body.exitAntigravityFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, { ok: false, error: stopRes.error || '无法退出 Antigravity' });
              return;
            }
          }
          const result = importPluginFromFolder({
            sourcePath: body.sourcePath,
            label: body.label || '',
            note: body.note || '',
            activateNow: Boolean(body.activateNow),
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/vault/import/agy-market-parked') {
          if (body.exitAntigravityFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, { ok: false, error: stopRes.error || '无法退出 Antigravity' });
              return;
            }
          }
          const result = importFromAgyMarketParked({
            dir: body.dir,
            activateNow: Boolean(body.activateNow),
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/vault/backup/all') {
          const result = batchBackupActivePlugins({
            mode: body.mode === 'archive' ? 'archive' : 'snapshot',
            includeSelf: Boolean(body.includeSelf),
            label: body.label || '',
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/plugins/native-toggle') {
          const out = await toggleInstalledPluginNative({
            dir: body.dir,
            enabled: body.enabled,
            configDir,
            pluginsDir,
            toggleFn: hostOps.setNativePluginEnabled,
          });
          sendJson(res, out.statusCode, out.payload);
          return;
        }

        if (pathname === '/api/profiles/save') {
          const result = saveProfile({
            name: body.name,
            description: body.description || '',
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/profiles/apply') {
          if (body.exitAntigravityFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, { ok: false, error: stopRes.error || '无法退出 Antigravity' });
              return;
            }
          }
          const result = applyProfile({ profileId: body.profileId, ...storeOpts });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/profiles/delete') {
          const result = deleteProfile({ profileId: body.profileId, ...storeOpts });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/conflicts/fix') {
          if (body.exitAntigravityFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, { ok: false, error: stopRes.error || '无法退出 Antigravity' });
              return;
            }
          }
          const result = fixConflict({
            type: body.type,
            targetDir: body.targetDir,
            suggestedDir: body.suggestedDir || '',
            ...storeOpts,
          });
          sendJson(res, 200, { ...result, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/doctor/sweep') {
          const resSweep = sweepRetiredBinaries(controlDir, resolvePluginsDir(configDir, pluginsDir));
          sendJson(res, 200, { ok: true, ...resSweep, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/doctor/recover-journal') {
          const resJournal = recoverPendingJournal(storeOpts);
          sendJson(res, 200, { ok: true, ...resJournal, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/settings') {
          const oldVaultDir = resolveVaultDir(controlDir, explicitVaultDir);
          const resolvedPluginsDir = resolvePluginsDir(configDir, pluginsDir);
          const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
          const resolvedPluginDataDir = resolveAntigravityPluginDataDir(options.antigravityDir || '');

          if (typeof body.vaultDir === 'string' && body.vaultDir.trim()) {
            const candidate = resolve(body.vaultDir.trim());
            const cmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
            const sep = process.platform === 'win32' ? '\\' : '/';
            const candCmp = cmp(candidate);
            const plgCmp = cmp(resolvedPluginsDir);
            const cfgCmp = cmp(resolvedConfigDir);
            const pdCmp = cmp(resolvedPluginDataDir);
            if (
              candCmp === plgCmp ||
              candCmp.startsWith(`${plgCmp}${sep}`) ||
              candCmp === cfgCmp ||
              candCmp.startsWith(`${cfgCmp}${sep}`)
            ) {
              sendJson(res, 400, {
                ok: false,
                error: 'ERR_INVALID_VAULT_DIR: 备份目录不能设置在 Antigravity 配置或 plugins 目录内部。',
              });
              return;
            }
            if (candCmp === pdCmp || candCmp.startsWith(`${pdCmp}${sep}`)) {
              sendJson(res, 400, {
                ok: false,
                error:
                  'ERR_INVALID_VAULT_DIR: 备份目录不能设置在 Antigravity plugin_data 目录内部（language_server.exe 启动时会自动清理未安装插件的 plugin_data 目录），请放在 ~/.gemini/plugins_backup/ 或其他独立目录。',
              });
              return;
            }
          }

          const nextSettings = saveSettings(controlDir, body);
          let migratedVault = false;
          if (
            body.migrateExisting === true &&
            resolve(nextSettings.vaultDir).toLowerCase() !== resolve(oldVaultDir).toLowerCase()
          ) {
            mkdirSync(nextSettings.vaultDir, { recursive: true });
            for (const sub of ['slots', 'profiles', 'archives']) {
              const srcSub = join(oldVaultDir, sub);
              if (existsSync(srcSub)) {
                cpSync(srcSub, join(nextSettings.vaultDir, sub), {
                  recursive: true,
                  force: false,
                  errorOnExist: false,
                });
                migratedVault = true;
              }
            }
          }
          sendJson(res, 200, { ok: true, settings: nextSettings, migratedVault, state: await buildFullPayload() });
          return;
        }

        if (pathname === '/api/system/pick-folder') {
          const out = await Promise.resolve(
            hostOps.pickFolderNativeWindows({
              title: body.title || '选择文件夹',
              initialDir: body.initialDir || '',
            }),
          );
          sendJson(res, 200, out);
          return;
        }

        if (pathname === '/api/conversations/plan') {
          const workspaceMode =
            typeof body.workspaceMode === 'string' && body.workspaceMode
              ? body.workspaceMode
              : 'project-default';
          const workspaceUris =
            body.workspaceUris !== undefined
              ? normalizeWorkspaceInputList(body.workspaceUris)
              : undefined;
          const plan = await Promise.resolve(
            convOps.plan({
              conversationIds: Array.isArray(body.conversationIds) ? body.conversationIds : [],
              targetProjectId: body.targetProjectId,
              workspaceMode,
              workspaceUris,
              includeChildren: body.includeChildren !== false,
            }),
          );
          sendJson(res, 200, plan);
          return;
        }

        if (pathname === '/api/conversations/execute') {
          if (body.exitAntigravityFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, {
                ok: false,
                code: 'ERR_STOP_HOST_FAILED',
                error: stopRes.error || '无法退出 Antigravity',
              });
              return;
            }
          }
          const workspaceMode =
            typeof body.workspaceMode === 'string' && body.workspaceMode
              ? body.workspaceMode
              : 'project-default';
          const workspaceUris =
            body.workspaceUris !== undefined
              ? normalizeWorkspaceInputList(body.workspaceUris)
              : undefined;
          const result = await Promise.resolve(
            convOps.execute({
              conversationIds: Array.isArray(body.conversationIds) ? body.conversationIds : [],
              targetProjectId: body.targetProjectId,
              workspaceMode,
              workspaceUris,
              includeChildren: body.includeChildren !== false,
            }),
          );
          const convState = await Promise.resolve(convOps.getState());
          sendJson(res, 200, { ...result, hostStatus: convState.hostStatus, convState });
          return;
        }

        if (pathname === '/api/conversations/rollback') {
          if (body.exitAntigravityFirst) {
            const stopRes = await hostOps.stopAntigravity();
            if (!stopRes.ok) {
              sendJson(res, 409, {
                ok: false,
                code: 'ERR_STOP_HOST_FAILED',
                error: stopRes.error || '无法退出 Antigravity',
              });
              return;
            }
          }
          const result = await Promise.resolve(convOps.rollback({ backupId: body.backupId }));
          const convState = await Promise.resolve(convOps.getState());
          sendJson(res, 200, { ...result, hostStatus: convState.hostStatus, convState });
          return;
        }

        if (pathname === '/api/conversations/backups/delete') {
          const result = await Promise.resolve(convOps.deleteBackup(body.backupId));
          const convState = await Promise.resolve(convOps.getState());
          sendJson(res, 200, { ...result, convState });
          return;
        }

        if (pathname === '/api/byok/capture') {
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

        if (pathname === '/api/byok/slots/add') {
          invalidateByokCache();
          const out = await byokSwitcher.addSlot({
            label: typeof body.label === 'string' ? body.label : '',
            apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
            note: typeof body.note === 'string' ? body.note : '',
            activate: Boolean(body.activate),
          });
          byokStateCache = out.state;
          byokStateCacheAt = Date.now();
          sendJson(res, 200, out);
          return;
        }

        if (pathname === '/api/byok/slots/rename') {
          invalidateByokCache();
          const out = await byokSwitcher.renameSlot({
            slotId: typeof body.slotId === 'string' ? body.slotId : '',
            label: typeof body.label === 'string' ? body.label : '',
            note: typeof body.note === 'string' ? body.note : undefined,
          });
          byokStateCache = out.state;
          byokStateCacheAt = Date.now();
          sendJson(res, 200, out);
          return;
        }

        if (pathname === '/api/byok/slots/delete') {
          invalidateByokCache();
          const out = await byokSwitcher.deleteSlot({
            slotId: typeof body.slotId === 'string' ? body.slotId : '',
          });
          byokStateCache = out.state;
          byokStateCacheAt = Date.now();
          sendJson(res, 200, out);
          return;
        }

        if (pathname === '/api/byok/switch') {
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

        if (pathname === '/api/byok/switch-and-restart') {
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

        if (pathname === '/api/system/open-folder') {
          const resolvedPluginsDir = resolvePluginsDir(configDir, pluginsDir);
          const target =
            body.target === 'plugins'
              ? resolvedPluginsDir
              : body.target === 'vault'
                ? activeVaultDir
                : body.target === 'archives'
                  ? join(activeVaultDir, 'archives')
                  : body.target === 'sidecar_data'
                    ? resolveSidecarDataDir()
                    : body.target === 'conv_backups'
                      ? convBackupDir
                      : controlDir;
          sendJson(res, 200, hostOps.openFolderInExplorer(target));
          return;
        }

        if (pathname === '/api/system/create-shortcut') {
          const out = hostOps.createDesktopShortcut();
          sendJson(res, 200, out);
          return;
        }

        if (pathname === '/api/server/shutdown') {
          shuttingDown = true;
          sendJson(res, 200, { ok: true, shuttingDown: true }, () => {
            setTimeout(() => {
              if (typeof options.onShutdown === 'function') options.onShutdown();
            }, 80);
          });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${pathname}` });
    } finally {
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      lastActivityAt = Date.now();
    }
  }

  let server = null;
  let actualPort = 0;
  let origin = 'http://127.0.0.1:0';
  const runtimeFile = getConsoleRuntimeFile(controlDir);

  if (options.listen !== false) {
    mkdirSync(join(controlDir, 'staging'), { recursive: true });
    mkdirSync(resolveVaultDir(controlDir, explicitVaultDir), { recursive: true });
    const listenPort = options.port !== undefined ? Number(options.port) : 0;
    server = createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 400;
          sendJson(res, status, { ok: false, code: err?.code || '', error: err?.message || String(err) });
        }
      });
    });
    server.requestTimeout = 0;
    await new Promise((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(listenPort, '127.0.0.1', resolvePromise);
    });
    const addr = server.address();
    actualPort = addr && typeof addr === 'object' ? addr.port : listenPort;
    origin = `http://127.0.0.1:${actualPort}`;

    writeJsonAtomic(runtimeFile, {
      plugin: PLUGIN_ID,
      version: PLUGIN_VERSION,
      pid: process.pid,
      port: actualPort,
      origin,
      token,
      startedAt: new Date().toISOString(),
    });

    heartbeatTimer = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(': ping\n\n');
        } catch {
          sseClients.delete(client);
        }
      }
    }, 25_000);
    heartbeatTimer.unref?.();

    if (idleShutdownMs > 0 && typeof options.onShutdown === 'function') {
      const checkInterval = Math.min(5000, Math.max(40, Math.floor(idleShutdownMs / 3)));
      idleTimer = setInterval(() => {
        if (shuttingDown) return;
        const threshold = hasEverConnected ? idleShutdownMs : unconnectedGraceMs;
        if (
          sseClients.size === 0 &&
          inFlightRequests === 0 &&
          !exitPending &&
          !exitInProgress &&
          Date.now() - lastActivityAt >= threshold
        ) {
          shuttingDown = true;
          options.onShutdown();
        }
      }, checkInterval);
      idleTimer.unref?.();
    }
  }

  return {
    server,
    port: actualPort,
    origin,
    token,
    controlDir,
    triggerAsyncExit,
    inject: createInjectHandler(handleRequest),
    async close() {
      shuttingDown = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          /* ignore */
        }
      }
      sseClients.clear();
      try {
        if (existsSync(runtimeFile)) {
          const info = JSON.parse(readFileSync(runtimeFile, 'utf8'));
          if (info?.pid === process.pid) rmSync(runtimeFile, { force: true });
        }
      } catch {
        /* ignore */
      }
      if (server) {
        server.closeAllConnections?.();
        await new Promise((r) => server.close(() => r()));
        server = null;
      }
    },
  };
}
