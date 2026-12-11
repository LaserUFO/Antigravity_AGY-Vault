#!/usr/bin/env node
// Local Real-Copy Installer for AGY Vault (`scripts/install-local.mjs`).
// Copies real files (never symlinks/junctions) to ~/.gemini/config/plugins/agy-vault/,
// generates runtime/launcher scripts in ~/.gemini/antigravity/plugin_data/agy-vault/,
// and stores pure backup data cleanly in ~/.gemini/plugins_backup/agy-vault/.

import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseByokMetaObject } from '../src/core/byok-switcher.mjs';
import { ensureLauncherScripts } from '../src/core/host-process.mjs';
import { removeSymlinkOrJunctionOnly, safeRemoveDirBestEffort } from '../src/core/vault-store.mjs';
import { PLUGIN_ID, PLUGIN_VERSION } from '../src/shared/constants.mjs';
import {
  isMainModule,
  resolveByokMetaPath,
  resolveControlDir,
  resolveDefaultVaultDir,
  resolveLegacyByokMetaPaths,
  resolveLegacyControlDirs,
  resolvePluginsDir,
} from '../src/shared/paths.mjs';
import { buildAllUis } from './build.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function normPathCmp(p) {
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function isSubpathOrSame(childPath, parentPath) {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const child = normPathCmp(childPath);
  const parent = normPathCmp(parentPath);
  return child === parent || child.startsWith(`${parent}${sep}`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function verifyAllFilesExist(srcDir, dstDir) {
  let checked = 0;
  function walk(curSrc, curDst) {
    for (const ent of readdirSync(curSrc, { withFileTypes: true })) {
      const s = join(curSrc, ent.name);
      const d = join(curDst, ent.name);
      if (ent.isDirectory()) {
        if (!existsSync(d)) return false;
        if (!walk(s, d)) return false;
      } else if (ent.isFile()) {
        if (!existsSync(d)) return false;
        checked += 1;
      }
    }
    return true;
  }
  const ok = existsSync(srcDir) && existsSync(dstDir) && walk(srcDir, dstDir);
  return { ok, checked };
}

function copyIncludeList(srcRoot, dstRoot) {
  const items = ['package.json', 'plugin.json', 'README.md', 'LICENSE', 'assets', 'skills', 'sidecars', 'src', 'scripts'];
  mkdirSync(dstRoot, { recursive: true });
  for (const rel of items) {
    const src = join(srcRoot, rel);
    if (!existsSync(src)) continue;
    cpSync(src, join(dstRoot, rel), {
      recursive: true,
      force: true,
      dereference: true,
      filter: (p) => {
        const r = relative(srcRoot, p).replace(/\\/g, '/');
        if (!r) return true;
        const segs = r.split('/');
        if (segs.includes('node_modules') || segs.includes('.git')) return false;
        if (p.endsWith('.tmp')) return false;
        return true;
      },
    });
  }
}

function pruneStaleFilesInManagedDirs(stageRoot, dstRoot) {
  const managedDirs = ['assets', 'skills', 'sidecars', 'src', 'scripts'];
  function walkAndPrune(stageDir, dstDir) {
    if (!existsSync(dstDir)) return;
    for (const entry of readdirSync(dstDir)) {
      const dstItem = join(dstDir, entry);
      const stageItem = join(stageDir, entry);
      if (!existsSync(stageItem)) {
        safeRemoveDirBestEffort(dstItem);
        continue;
      }
      try {
        if (statSync(dstItem).isDirectory() && statSync(stageItem).isDirectory()) {
          walkAndPrune(stageItem, dstItem);
        }
      } catch {
        /* ignore */
      }
    }
  }
  for (const dir of managedDirs) {
    walkAndPrune(join(stageRoot, dir), join(dstRoot, dir));
  }
}

async function shutdownConsoleBoundToDir(dirPath, { onlyIfOutdated = false } = {}) {
  const serverFile = join(resolve(dirPath), 'runtime', 'server.json');
  if (!existsSync(serverFile)) return false;
  try {
    const info = JSON.parse(readFileSync(serverFile, 'utf8'));
    if (!info?.origin || !info?.token) return false;
    if (onlyIfOutdated && info.version === PLUGIN_VERSION) return false;
    await fetch(`${info.origin}/api/server/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vault-Token': info.token },
      body: '{}',
      signal: AbortSignal.timeout(1500),
    }).catch(() => {});

    const pid = Number(info.pid);
    const deadline = Date.now() + 2500;
    while (Number.isInteger(pid) && pid > 0 && isPidAlive(pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    rmSync(serverFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

function writeJsonAtomicLocal(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function rewriteSettingsVaultDirIfNeeded(settingsPath, targetVaultDir, legacyVaultParents = []) {
  if (!existsSync(settingsPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return false;
    if (typeof parsed.vaultDir !== 'string' || !parsed.vaultDir.trim()) return false;
    const shouldRewrite = legacyVaultParents.some((p) => p && isSubpathOrSame(parsed.vaultDir.trim(), p));
    if (!shouldRewrite) return false;
    parsed.vaultDir = resolve(targetVaultDir);
    writeJsonAtomicLocal(settingsPath, parsed);
    return true;
  } catch {
    return false;
  }
}

function copySettingsWithRewrite(srcSettingsPath, dstSettingsPath, targetVaultDir, legacyVaultParents = []) {
  if (!existsSync(srcSettingsPath) || existsSync(dstSettingsPath)) return false;
  mkdirSync(dirname(dstSettingsPath), { recursive: true });
  try {
    const parsed = JSON.parse(readFileSync(srcSettingsPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      if (
        typeof parsed.vaultDir === 'string' &&
        parsed.vaultDir.trim() &&
        legacyVaultParents.some((p) => p && isSubpathOrSame(parsed.vaultDir.trim(), p))
      ) {
        parsed.vaultDir = resolve(targetVaultDir);
      }
      writeJsonAtomicLocal(dstSettingsPath, parsed);
      return true;
    }
  } catch {
    /* fallback to raw copy */
  }
  cpSync(srcSettingsPath, dstSettingsPath, { force: false });
  return true;
}

function copyVaultSubtreesVerified(srcVaultRoot, dstVaultRoot) {
  let migrated = false;
  let verified = true;
  let verifiedFileCount = 0;

  for (const sub of ['slots', 'profiles', 'archives']) {
    const srcSub = join(srcVaultRoot, sub);
    if (!existsSync(srcSub)) continue;
    const dstSub = join(dstVaultRoot, sub);
    if (normPathCmp(srcSub) === normPathCmp(dstSub)) continue;
    mkdirSync(dstVaultRoot, { recursive: true });
    cpSync(srcSub, dstSub, { recursive: true, force: false, errorOnExist: false });
    const check = verifyAllFilesExist(srcSub, dstSub);
    if (!check.ok) {
      verified = false;
    } else {
      verifiedFileCount += check.checked;
      migrated = true;
    }
  }
  return { migrated, verified, verifiedFileCount };
}

function copyRuntimeFilesToControlDir(srcDir, controlDir, targetVaultDir, legacyVaultParents = []) {
  let copiedAny = false;
  let verified = true;

  if (copySettingsWithRewrite(join(srcDir, 'settings.json'), join(controlDir, 'settings.json'), targetVaultDir, legacyVaultParents)) {
    copiedAny = true;
  }

  const optionalRelFiles = [
    join('runtime', 'last-memory-report.json'),
    join('journal', 'pending-op.json'),
    'retired-binaries.json',
  ];
  for (const rel of optionalRelFiles) {
    const srcFile = join(srcDir, rel);
    const dstFile = join(controlDir, rel);
    if (existsSync(srcFile) && !existsSync(dstFile)) {
      mkdirSync(dirname(dstFile), { recursive: true });
      cpSync(srcFile, dstFile, { force: false });
      if (!existsSync(dstFile)) verified = false;
      else copiedAny = true;
    }
  }
  return { copiedAny, verified };
}

export function migrateLegacyByokMeta({
  controlDir = resolveControlDir(),
  vaultDir = resolveDefaultVaultDir(),
  legacyByokMetaPaths = [],
} = {}) {
  const targetPath = resolveByokMetaPath({ controlDir, vaultDir });
  if (existsSync(targetPath)) {
    return { migrated: false, alreadyExists: true, targetPath, sourcePath: '' };
  }
  for (const rawSrc of legacyByokMetaPaths || []) {
    if (!rawSrc) continue;
    const srcPath = resolve(rawSrc);
    if (!existsSync(srcPath) || normPathCmp(srcPath) === normPathCmp(targetPath)) continue;
    try {
      const parsed = parseByokMetaObject(JSON.parse(readFileSync(srcPath, 'utf8')));
      writeJsonAtomicLocal(targetPath, parsed);
      const verified = existsSync(targetPath);
      if (verified) {
        return {
          migrated: true,
          alreadyExists: false,
          verified: true,
          slotCount: Object.keys(parsed.slots || {}).length,
          sourcePath: srcPath,
          targetPath,
        };
      }
    } catch {
      /* try next candidate */
    }
  }
  return { migrated: false, alreadyExists: false, targetPath, sourcePath: '' };
}

export async function migrateLegacyVaultAndRuntime({
  controlDir = resolveControlDir(),
  vaultDir = resolveDefaultVaultDir(),
  legacyDirs = resolveLegacyControlDirs(),
  legacyByokMetaPaths = [],
} = {}) {
  const resolvedControl = resolve(controlDir);
  const resolvedVault = resolve(vaultDir);
  const details = [];
  let migrated = false;
  const cleanedDirs = [];

  // 1. Clean up any intermediate mixed layout inside vaultDir (where runtime/staging/launchers/vault/ lived inside plugins_backup/agy-vault)
  if (existsSync(resolvedVault) && normPathCmp(resolvedVault) !== normPathCmp(resolvedControl)) {
    const stoppedServer = await shutdownConsoleBoundToDir(resolvedVault, { onlyIfOutdated: false });
    const nestedVault = join(resolvedVault, 'vault');
    let lifted = { migrated: false, verified: true, verifiedFileCount: 0 };
    if (existsSync(nestedVault)) {
      lifted = copyVaultSubtreesVerified(nestedVault, resolvedVault);
    }

    const runtimeCopied = copyRuntimeFilesToControlDir(resolvedVault, resolvedControl, resolvedVault, [
      nestedVault,
      resolvedControl,
      ...(legacyDirs || []),
    ]);

    const nonBackupEntries = [
      'runtime',
      'staging',
      'journal',
      'launch-vault.vbs',
      '打开AGY-Vault维护台.cmd',
      'settings.json',
      'retired-binaries.json',
      'vault.lock',
    ];
    let cleanedNonBackup = false;
    if (lifted.verified && existsSync(nestedVault)) {
      if (safeRemoveDirBestEffort(nestedVault)) cleanedNonBackup = true;
    }
    if (runtimeCopied.verified) {
      for (const name of nonBackupEntries) {
        const p = join(resolvedVault, name);
        if (existsSync(p) && safeRemoveDirBestEffort(p)) {
          cleanedNonBackup = true;
        }
      }
    }

    if (lifted.migrated || runtimeCopied.copiedAny || cleanedNonBackup) {
      migrated = true;
      details.push({
        source: resolvedVault,
        kind: 'flatten-and-strip-runtime-from-backup',
        stoppedServer,
        migrated: lifted.migrated || runtimeCopied.copiedAny,
        verified: lifted.verified && runtimeCopied.verified,
        verifiedFileCount: lifted.verifiedFileCount,
        cleaned: cleanedNonBackup,
      });
    }
  }

  // 2. Migrate legacy <controlDir>/vault -> <vaultDir> and rewrite settings.json if pointing to old default
  const controlLegacyVault = join(resolvedControl, 'vault');
  if (existsSync(controlLegacyVault) && normPathCmp(controlLegacyVault) !== normPathCmp(resolvedVault)) {
    const resVault = copyVaultSubtreesVerified(controlLegacyVault, resolvedVault);
    const cleaned = resVault.verified ? safeRemoveDirBestEffort(controlLegacyVault) : false;
    if (resVault.migrated) migrated = true;
    if (cleaned) cleanedDirs.push(controlLegacyVault);
    details.push({
      source: controlLegacyVault,
      kind: 'control-vault-to-plugins-backup',
      migrated: resVault.migrated,
      verified: resVault.verified,
      verifiedFileCount: resVault.verifiedFileCount,
      cleaned,
    });
  }
  rewriteSettingsVaultDirIfNeeded(join(resolvedControl, 'settings.json'), resolvedVault, [
    controlLegacyVault,
    join(resolvedVault, 'vault'),
    ...(legacyDirs || []),
  ]);

  // 3. Migrate very old legacy control dirs (e.g. ~/.gemini/antigravity/agy-vault)
  for (const rawLegacy of legacyDirs || []) {
    if (!rawLegacy) continue;
    const legacyDir = resolve(rawLegacy);
    if (
      !existsSync(legacyDir) ||
      normPathCmp(legacyDir) === normPathCmp(resolvedControl) ||
      normPathCmp(legacyDir) === normPathCmp(resolvedVault)
    ) {
      continue;
    }

    const stoppedServer = await shutdownConsoleBoundToDir(legacyDir, { onlyIfOutdated: false });
    const legacyVault = join(legacyDir, 'vault');
    const vaultRes = existsSync(legacyVault)
      ? copyVaultSubtreesVerified(legacyVault, resolvedVault)
      : { migrated: false, verified: true, verifiedFileCount: 0 };
    const runtimeRes = copyRuntimeFilesToControlDir(legacyDir, resolvedControl, resolvedVault, [legacyDir]);
    const verified = vaultRes.verified && runtimeRes.verified;
    const cleaned = verified ? safeRemoveDirBestEffort(legacyDir) : false;
    if (vaultRes.migrated || runtimeRes.copiedAny) migrated = true;
    if (cleaned) cleanedDirs.push(legacyDir);
    details.push({
      source: legacyDir,
      kind: 'legacy-control-dir',
      stoppedServer,
      migrated: vaultRes.migrated || runtimeRes.copiedAny,
      verified,
      verifiedFileCount: vaultRes.verifiedFileCount,
      cleaned,
    });
  }

  // 4. Non-destructively migrate BYOK slot labels/notes (byok-meta.json) into persistent vaultDir
  const byokMig = migrateLegacyByokMeta({
    controlDir: resolvedControl,
    vaultDir: resolvedVault,
    legacyByokMetaPaths,
  });
  if (byokMig.migrated) {
    migrated = true;
    details.push({
      source: byokMig.sourcePath,
      kind: 'byok-meta-to-plugins-backup',
      migrated: true,
      verified: true,
      verifiedFileCount: 1,
      slotCount: byokMig.slotCount,
      cleaned: false,
    });
  }

  return {
    migrated,
    cleaned: cleanedDirs.length > 0 || details.some((d) => d.cleaned),
    cleanedDirs,
    details,
  };
}

export async function installLocalAgyVault({
  destPluginsDir = '',
  controlDir = '',
  vaultDir = '',
  legacyDirs,
} = {}) {
  const hasExplicitControlDir = Boolean(controlDir);
  const resolvedControlDir = resolveControlDir(controlDir);
  const resolvedVaultDir = vaultDir ? resolve(vaultDir) : resolveDefaultVaultDir();
  const launcherHtml = join(repoRoot, 'sidecars', 'launcher_pane', 'index.html');
  const consoleHtml = join(repoRoot, 'src', 'ui', 'console', 'dist.html');
  if (!existsSync(launcherHtml) || !existsSync(consoleHtml)) {
    buildAllUis();
  }

  const pluginsDir = destPluginsDir ? resolve(destPluginsDir) : resolvePluginsDir();
  mkdirSync(pluginsDir, { recursive: true });
  const dstDir = join(pluginsDir, PLUGIN_ID);

  const stageParent = join(resolvedControlDir, 'staging');
  mkdirSync(stageParent, { recursive: true });
  const stageDir = mkdtempSync(join(stageParent, 'install-self-'));

  try {
    copyIncludeList(repoRoot, stageDir);

    const existing = lstatSync(dstDir, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) {
      removeSymlinkOrJunctionOnly(dstDir);
    }

    if (!lstatSync(dstDir, { throwIfNoEntry: false })) {
      try {
        renameSync(stageDir, dstDir);
      } catch {
        copyIncludeList(stageDir, dstDir);
      }
    } else {
      copyIncludeList(stageDir, dstDir);
      pruneStaleFilesInManagedDirs(stageDir, dstDir);
      const now = new Date();
      try {
        utimesSync(join(dstDir, 'src', 'server', 'launcher-server.mjs'), now, now);
      } catch {
        /* ignore */
      }
    }
  } finally {
    safeRemoveDirBestEffort(stageDir);
  }

  const shouldMigrateLegacy = Array.isArray(legacyDirs) || !hasExplicitControlDir;
  const migration = shouldMigrateLegacy
    ? await migrateLegacyVaultAndRuntime({
        controlDir: resolvedControlDir,
        vaultDir: resolvedVaultDir,
        legacyDirs: Array.isArray(legacyDirs) ? legacyDirs : resolveLegacyControlDirs(),
        legacyByokMetaPaths: !hasExplicitControlDir ? resolveLegacyByokMetaPaths() : [],
      })
    : { migrated: false, cleaned: false, cleanedDirs: [], details: [] };

  await shutdownConsoleBoundToDir(resolvedControlDir, { onlyIfOutdated: true });
  const launchers = ensureLauncherScripts({ controlDir: resolvedControlDir, pluginRoot: dstDir });
  return {
    ok: true,
    dstDir,
    controlDir: resolvedControlDir,
    vaultDir: resolvedVaultDir,
    migration,
    ...launchers,
    sidecarUri: `sidecar://${PLUGIN_ID}/launcher_pane/`,
    customizationUri: `customization://${PLUGIN_ID}`,
  };
}

if (isMainModule(import.meta.url)) {
  const res = await installLocalAgyVault();
  console.log(`[install:local] Installed AGY Vault -> ${res.dstDir}`);
  console.log(`  Runtime Dir:  ${res.controlDir}`);
  console.log(`  Backup Dir:   ${res.vaultDir}`);
  console.log(`  Launcher VBS: ${res.vbsPath}`);
  console.log(`  Launcher CMD: ${res.cmdPath}`);
  for (const item of res.migration?.details || []) {
    console.log(
      `  Migration [${item.kind}]: ${item.source} (migrated=${item.migrated}, verifiedFiles=${item.verifiedFileCount}, cleaned=${item.cleaned})`,
    );
  }
  console.log(`  Sidecar URI:  ${res.sidecarUri}`);
}
