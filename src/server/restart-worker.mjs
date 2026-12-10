#!/usr/bin/env node
// Detached One-Shot Offline Action & Restart Worker (`src/server/restart-worker.mjs`).
// Runs outside Antigravity's process tree: stops Antigravity -> performs offline action
// (BYOK credential swap OR plugin variant hard-switch OR pure restart) -> ALWAYS relaunches Antigravity.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createByokSwitcher } from '../core/byok-switcher.mjs';
import {
  startAntigravity,
  stopAntigravity,
  writeLastRestartStatus,
} from '../core/host-process.mjs';
import { parkPlugin, switchVariant } from '../core/vault-store.mjs';
import { isMainModule, resolveControlDir } from '../shared/paths.mjs';

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseJobArg(argv) {
  for (const arg of argv) {
    if (arg.startsWith('--job=')) {
      return arg.slice('--job='.length).trim();
    }
  }
  return '';
}

export async function runRestartWorker(argv = process.argv.slice(2), deps = {}) {
  const jobPath = parseJobArg(argv);
  if (!jobPath || !existsSync(jobPath)) {
    return { ok: false, error: 'ERR_MISSING_JOB_FILE' };
  }

  let job;
  try {
    job = JSON.parse(readFileSync(jobPath, 'utf8'));
  } catch {
    return { ok: false, error: 'ERR_MALFORMED_JOB_FILE' };
  }

  const stopFn = deps.stopAntigravity || stopAntigravity;
  const startFn = deps.startAntigravity || startAntigravity;
  const createSwitcherFn = deps.createByokSwitcher || createByokSwitcher;
  const switchVariantFn = deps.switchVariant || switchVariant;
  const parkPluginFn = deps.parkPlugin || parkPlugin;

  const controlDir = resolveControlDir(job.controlDir || '');
  const vaultDir = typeof job.vaultDir === 'string' ? job.vaultDir : '';
  const configDir = typeof job.configDir === 'string' ? job.configDir : '';
  const pluginsDir = typeof job.pluginsDir === 'string' ? job.pluginsDir : '';

  const jobId = String(job.jobId || '');
  const kind = String(job.kind || 'restart_only');
  const payload = job.payload && typeof job.payload === 'object' ? job.payload : {};
  const mode = String(payload.mode || job.mode || (kind === 'restart_only' ? 'restart_only' : ''));
  const slotId = String(payload.slotId || job.slotId || '');
  const slotKey = String(payload.slotKey || '');
  const variantId = String(payload.variantId || '');
  const dir = String(payload.dir || '');
  const delayMs = Number.isFinite(Number(job.delayMs)) ? Math.max(0, Number(job.delayMs)) : 750;
  const startedAt = new Date().toISOString();

  const updateStatus = (patch) => {
    try {
      writeLastRestartStatus(controlDir, {
        jobId,
        pid: process.pid,
        kind,
        mode,
        slotId,
        slotKey,
        variantId,
        dir,
        startedAt,
        updatedAt: new Date().toISOString(),
        ...patch,
      });
    } catch {
      /* ignore status write errors */
    }
  };

  updateStatus({ phase: 'started', ok: true });

  if (delayMs > 0) {
    await delay(delayMs);
  }

  let actionError = '';
  let switchedLabel = '';
  let switchedMasked = '';
  let switchedPluginName = '';
  let switchedVariantLabel = '';
  let switchedVariantVersion = '';
  let autoArchivedSlot = null;
  let relaunchedPid = 0;
  let launchError = '';

  try {
    updateStatus({ phase: 'stopping' });
    const stopRes = await stopFn({ controlDir });
    if (!stopRes?.stopped) {
      actionError = stopRes?.error || 'ERR_STOP_FAILED: 未能完全关闭 Antigravity';
    } else if (kind === 'byok_switch' && (mode === 'account' || mode === 'api_key')) {
      updateStatus({ phase: 'switching' });
      const switcher = createSwitcherFn({ controlDir, vaultDir });
      try {
        const res = await switcher.switchTarget({ mode, slotId });
        autoArchivedSlot = res.autoArchivedSlot || null;
        if (mode === 'api_key') {
          const activeSlot = (res.state?.slots || []).find((s) => s.slotId === slotId);
          switchedLabel = activeSlot?.label || slotId;
          switchedMasked = activeSlot?.masked || '';
        }
      } catch (err) {
        actionError = err?.message || String(err);
      }
    } else if (kind === 'plugin_switch') {
      updateStatus({ phase: 'switching' });
      try {
        const res = switchVariantFn({
          slotKey,
          variantId,
          targetDir: typeof payload.targetDir === 'string' ? payload.targetDir : '',
          keepDirName: payload.keepDirName !== false,
          controlDir,
          configDir: configDir || undefined,
          pluginsDir: pluginsDir || undefined,
          vaultDir: vaultDir || undefined,
        });
        switchedPluginName = res?.variant?.displayName || res?.slotKey || payload.pluginDisplayName || slotKey;
        switchedVariantLabel = res?.variant?.label || payload.variantLabel || variantId;
        switchedVariantVersion = res?.variant?.version || payload.variantVersion || '';
      } catch (err) {
        actionError = err?.message || String(err);
      }
    } else if (kind === 'plugin_park') {
      updateStatus({ phase: 'switching' });
      try {
        const res = parkPluginFn({
          dir,
          label: typeof payload.label === 'string' ? payload.label : '',
          note: typeof payload.note === 'string' ? payload.note : '',
          controlDir,
          configDir: configDir || undefined,
          pluginsDir: pluginsDir || undefined,
          vaultDir: vaultDir || undefined,
        });
        switchedPluginName = res?.variant?.displayName || payload.pluginDisplayName || dir;
        switchedVariantLabel = res?.variant?.label || '已停用入库';
        switchedVariantVersion = res?.variant?.version || '';
      } catch (err) {
        actionError = err?.message || String(err);
      }
    }
  } finally {
    // Always relaunch Antigravity even if the offline action threw, so the user is never left without the host.
    updateStatus({ phase: 'relaunching', actionError });
    try {
      const startRes = startFn({
        controlDir,
        exePath: job.exePath || '',
        launchArgs: job.launchArgs,
      });
      relaunchedPid = startRes?.pid || 0;
    } catch (err) {
      launchError = err?.message || String(err);
    }
    rmSync(jobPath, { force: true });
  }

  const finalError = actionError || launchError;
  const finalStatus = {
    jobId,
    pid: process.pid,
    kind,
    mode,
    slotId,
    slotKey,
    variantId,
    dir,
    phase: 'done',
    ok: !finalError,
    error: finalError,
    switchedLabel,
    switchedMasked,
    switchedPluginName,
    switchedVariantLabel,
    switchedVariantVersion,
    autoArchivedSlot,
    relaunchedPid,
    startedAt,
    completedAt: new Date().toISOString(),
  };
  updateStatus(finalStatus);
  return finalStatus;
}

if (isMainModule(import.meta.url)) {
  const out = await runRestartWorker();
  process.exit(out?.ok === false && out?.error === 'ERR_MISSING_JOB_FILE' ? 1 : 0);
}
