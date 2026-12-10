#!/usr/bin/env node
// Antigravity Sidecar Entrypoint (`sidecars/launcher_pane/main.mjs`).

import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLauncherServer } from '../../src/server/launcher-server.mjs';
import { isMainModule } from '../../src/shared/paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_JSON_PATH = resolve(__dirname, '..', '..', 'plugin.json');
const SERVER_ENTRY_PATH = resolve(__dirname, '..', '..', 'src', 'server', 'launcher-server.mjs');
const POLL_MS = 3000;

function readVersion(filePath) {
  try {
    return String(JSON.parse(readFileSync(filePath, 'utf8'))?.version || '').trim();
  } catch {
    return '';
  }
}

function readMtime(filePath) {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

if (isMainModule(import.meta.url)) {
  const instance = await createLauncherServer();
  const bootVersion = readVersion(PLUGIN_JSON_PATH);
  const bootMtime = readMtime(SERVER_ENTRY_PATH);
  console.log(`[agy-vault/launcher_pane] listening on ${instance.origin} (pid=${process.pid})`);

  let closing = false;
  let timer = null;
  const shutdown = (code = 0) => {
    if (closing) return;
    closing = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    instance.close().finally(() => process.exit(code));
  };

  timer = setInterval(() => {
    if (closing) return;
    const curVer = readVersion(PLUGIN_JSON_PATH);
    const curMtime = readMtime(SERVER_ENTRY_PATH);
    if ((bootVersion && curVer && curVer !== bootVersion) || (bootMtime > 0 && curMtime > 0 && curMtime !== bootMtime)) {
      shutdown(1);
    }
  }, POLL_MS);
  timer.unref?.();

  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
}
