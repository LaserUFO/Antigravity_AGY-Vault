#!/usr/bin/env node
// Standalone Offline Maintenance Console Entrypoint (`src/server/standalone-main.mjs`).

import { existsSync, readFileSync, rmSync } from 'node:fs';
import {
  getConsoleRuntimeFile,
  getPendingExitFile,
  getPendingTabFile,
  openUrlInBrowser,
  probeRunningConsole,
  sanitizeConsoleTab,
} from '../core/host-process.mjs';
import { PLUGIN_VERSION } from '../shared/constants.mjs';
import { isMainModule, resolveControlDir } from '../shared/paths.mjs';
import { createConsoleServer } from './console-server.mjs';

export async function startStandaloneApp(argv = process.argv.slice(2)) {
  const controlDir = resolveControlDir();
  const shouldOpen = argv.includes('--open-browser') || argv.length === 0;
  const cliExitFlag = argv.includes('--exit-antigravity');

  let existing = await probeRunningConsole(controlDir);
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
    await new Promise((r) => setTimeout(r, 350));
    rmSync(getConsoleRuntimeFile(controlDir), { force: true });
    existing = null;
  }

  if (existing) {
    const url = `${existing.origin}/?token=${encodeURIComponent(existing.token)}`;
    if (cliExitFlag || existsSync(getPendingExitFile(controlDir))) {
      rmSync(getPendingExitFile(controlDir), { force: true });
      await fetch(`${existing.origin}/api/host/focus-and-exit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vault-Token': existing.token,
        },
        body: JSON.stringify({ openBrowser: shouldOpen }),
      }).catch(() => {});
    } else if (shouldOpen) {
      openUrlInBrowser(url);
    }
    return { reusedExisting: true, origin: existing.origin };
  }

  let instance;
  const shutdown = async () => {
    await instance?.close();
    process.exit(0);
  };

  const idleRaw = process.env.AGY_VAULT_IDLE_MS;
  const idleShutdownMs =
    idleRaw !== undefined && Number.isFinite(Number(idleRaw)) ? Math.max(0, Number(idleRaw)) : 45_000;
  const unconnectedRaw = process.env.AGY_VAULT_UNCONNECTED_MS;
  const unconnectedGraceMs =
    unconnectedRaw !== undefined && Number.isFinite(Number(unconnectedRaw))
      ? Math.max(0, Number(unconnectedRaw))
      : 120_000;

  instance = await createConsoleServer({
    controlDir,
    idleShutdownMs,
    unconnectedGraceMs,
    onShutdown: () => void shutdown(),
  });

  let pendingTabHash = '';
  const pendingTabFile = getPendingTabFile(controlDir);
  if (existsSync(pendingTabFile)) {
    try {
      const tabInfo = JSON.parse(readFileSync(pendingTabFile, 'utf8'));
      pendingTabHash = sanitizeConsoleTab(tabInfo?.tab || '');
    } catch {
      pendingTabHash = '';
    }
    rmSync(pendingTabFile, { force: true });
  }

  const consoleUrl = `${instance.origin}/?token=${encodeURIComponent(instance.token)}${pendingTabHash}`;
  console.log(`[agy-vault/console] listening on ${consoleUrl} (pid=${process.pid})`);

  if (shouldOpen) {
    openUrlInBrowser(consoleUrl);
  }

  const pendingFile = getPendingExitFile(controlDir);
  let pendingExit = cliExitFlag;
  let exitDelayMs = 1400;
  if (existsSync(pendingFile)) {
    try {
      const info = JSON.parse(readFileSync(pendingFile, 'utf8'));
      if (Number.isFinite(info?.delayMs)) exitDelayMs = info.delayMs;
      pendingExit = true;
    } catch {
      pendingExit = true;
    }
    rmSync(pendingFile, { force: true });
  }

  if (pendingExit) {
    instance.triggerAsyncExit(exitDelayMs);
  }

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  return instance;
}

if (isMainModule(import.meta.url)) {
  await startStandaloneApp();
}
