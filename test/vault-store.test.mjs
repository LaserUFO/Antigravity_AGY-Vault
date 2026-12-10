import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { packDirectoryToTarGz } from '../src/core/archive.mjs';
import {
  defaultSettings,
  resolveControlDir,
  resolveDefaultVaultDir,
  resolvePluginsBackupRootDir,
} from '../src/shared/paths.mjs';
import { migrateLegacyVaultAndRuntime } from '../scripts/install-local.mjs';
import {
  applyProfile,
  batchBackupActivePlugins,
  deleteVariant,
  diffVariants,
  exportVariantToTarGz,
  fixConflict,
  getFullVaultState,
  importFullBackupBundle,
  importPluginFromArchive,
  importPluginFromFolder,
  parkPlugin,
  recoverPendingJournal,
  saveProfile,
  snapshotPlugin,
  switchVariant,
} from '../src/core/vault-store.mjs';

function createTempPlugin(dir, { name = 'my-plugin', displayName = 'My Plugin', version = '1.0.0', extraFile = 'index.js', extraContent = 'v1' } = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name, displayName, version }, null, 2), 'utf8');
  writeFileSync(join(dir, extraFile), extraContent, 'utf8');
}

test('hard-switch same-name plugins preserves local edits and keeps payload isolated', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-switch-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    mkdirSync(pluginsDir, { recursive: true });

    // Active variant A (already in plugins/my-plugin)
    createTempPlugin(join(pluginsDir, 'my-plugin'), { version: '1.0.0', extraContent: 'version-A' });
    // Self plugin (must be protected)
    createTempPlugin(join(pluginsDir, 'agy-vault'), { name: 'agy-vault', displayName: 'AGY Vault', version: '1.0.0' });

    // Prepare Variant B in external folder & Variant C as .tar.gz
    const folderB = join(root, 'ext-b');
    createTempPlugin(folderB, { version: '2.0.0-fork', extraContent: 'version-B-fork' });

    const folderC = join(root, 'ext-c');
    createTempPlugin(folderC, { version: '3.0.0-beta', extraContent: 'version-C-beta' });
    const tarC = join(root, 'plugin-c.tar.gz');
    packDirectoryToTarGz(folderC, tarC);

    const impB = importPluginFromFolder({
      sourcePath: folderB,
      label: 'Fork B',
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });
    const impC = importPluginFromArchive({
      archivePath: tarC,
      originalFilename: 'plugin-c.tar.gz',
      label: 'Beta C',
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });

    assert.equal(impB.imported.slotKey, 'my-plugin');
    assert.equal(impC.imported.slotKey, 'my-plugin');

    // Switch A -> B
    const sw1 = switchVariant({
      slotKey: 'my-plugin',
      variantId: impB.imported.variantId,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });
    assert.equal(sw1.activeDir, 'my-plugin');
    assert.equal(readFileSync(join(pluginsDir, 'my-plugin', 'index.js'), 'utf8'), 'version-B-fork');
    assert.equal(existsSync(join(pluginsDir, 'my-plugin', 'variant.meta.json')), false);

    // Edit active B locally before switching to C -> B's edit must be backed up safely!
    writeFileSync(join(pluginsDir, 'my-plugin', 'index.js'), 'version-B-edited', 'utf8');

    const sw2 = switchVariant({
      slotKey: 'my-plugin',
      variantId: impC.imported.variantId,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });
    assert.equal(readFileSync(join(pluginsDir, 'my-plugin', 'index.js'), 'utf8'), 'version-C-beta');

    // Inspect state: should have active C + parked A + parked B-edited
    const state = getFullVaultState({ controlDir, configDir, pluginsDir, vaultDir });
    const slot = state.slots.find((s) => s.slotKey === 'my-plugin');
    assert.ok(slot);
    assert.equal(slot.activeCount, 1);
    assert.equal(slot.offlineVariantCount, 2);

    const editedBackup = slot.variants.find((v) => v.label.includes('本地修改备份'));
    assert.ok(editedBackup, 'Edited active variant B should be preserved as modified backup');

    // Diff between active C and parked A
    const diff = diffVariants({
      slotKey: 'my-plugin',
      leftRef: `active:my-plugin`,
      rightRef: sw1.parkedVariants[0].variantId,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });
    assert.equal(diff.files.modified.length, 2); // plugin.json + index.js

    // Protect agy-vault itself from parking/switching
    assert.throws(
      () => parkPlugin({ dir: 'agy-vault', controlDir, configDir, pluginsDir, vaultDir }),
      /ERR_CANNOT_PARK_SELF/,
    );
    assert.throws(
      () => switchVariant({ slotKey: 'agy-vault', variantId: 'x', controlDir, configDir, pluginsDir, vaultDir }),
      /ERR_CANNOT_SWITCH_SELF/,
    );
    // Snapshot of agy-vault is allowed
    const selfSnap = snapshotPlugin({ dir: 'agy-vault', controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(selfSnap.variant.state, 'snapshot');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('batch backup, restore bundle, profiles, and isolate-rename conflict fix', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-prof-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    mkdirSync(pluginsDir, { recursive: true });

    createTempPlugin(join(pluginsDir, 'tool-one'), { name: 'tool-one', version: '1.0.0', extraContent: 'one' });
    createTempPlugin(join(pluginsDir, 'tool-two'), { name: 'tool-two', version: '1.0.0', extraContent: 'two' });
    // Add markdown file with sidecar:// and customization:// links to test isolate-rename link rewrite
    mkdirSync(join(pluginsDir, 'tool-two', 'skills', 's1'), { recursive: true });
    writeFileSync(
      join(pluginsDir, 'tool-two', 'skills', 's1', 'SKILL.md'),
      'Open [UI](sidecar://tool-two/pane/) and [Manage](customization://tool-two)',
      'utf8',
    );

    // Save Profile "Full"
    const profFull = saveProfile({ name: 'Full', controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(profFull.profile.entries.length, 2);

    // Park tool-two, save Profile "Minimal"
    parkPlugin({ dir: 'tool-two', controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(existsSync(join(pluginsDir, 'tool-two')), false);
    const profMin = saveProfile({ name: 'Minimal', controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(profMin.profile.entries.length, 1);

    // Apply "Full" -> tool-two comes back
    const appliedFull = applyProfile({ profileId: profFull.profile.id, controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(appliedFull.activated.length, 2);
    assert.equal(existsSync(join(pluginsDir, 'tool-two', 'plugin.json')), true);

    // Apply "Minimal" -> tool-two gets parked again
    const appliedMin = applyProfile({ profileId: profMin.profile.id, controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(appliedMin.parked.length, 1);
    assert.equal(existsSync(join(pluginsDir, 'tool-two')), false);

    // Full backup archive + restore into fresh environment
    const fullArchive = batchBackupActivePlugins({ mode: 'archive', controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(fullArchive.count, 1);
    assert.equal(existsSync(fullArchive.tarGzPath), true);

    const exportSingle = exportVariantToTarGz({ slotKey: 'tool-one', activeDir: 'tool-one', controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(existsSync(exportSingle.tarGzPath), true);

    const root2 = mkdtempSync(join(tmpdir(), 'agy-vault-restore-'));
    try {
      const cfg2 = join(root2, 'config');
      const plg2 = join(cfg2, 'plugins');
      const ctl2 = join(root2, 'control');
      const vlt2 = join(root2, 'vault');
      const restored = importFullBackupBundle({
        archivePath: fullArchive.tarGzPath,
        restoreActive: true,
        controlDir: ctl2,
        configDir: cfg2,
        pluginsDir: plg2,
        vaultDir: vlt2,
      });
      assert.equal(restored.importedCount, 1);
      assert.equal(existsSync(join(plg2, 'tool-one', 'plugin.json')), true);
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }

    // Re-apply Full so tool-two is active, then test isolate-rename link rewrite
    applyProfile({ profileId: profFull.profile.id, controlDir, configDir, pluginsDir, vaultDir });
    const fixRes = fixConflict({
      type: 'isolate-rename',
      targetDir: 'tool-two',
      suggestedDir: 'fork--tool-two',
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });
    assert.equal(fixRes.newDir, 'fork--tool-two');
    const mdAfter = readFileSync(join(pluginsDir, 'fork--tool-two', 'skills', 's1', 'SKILL.md'), 'utf8');
    assert.ok(mdAfter.includes('sidecar://fork--tool-two/pane/'));
    assert.ok(mdAfter.includes('customization://fork--tool-two'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('default controlDir stays in plugin_data while default vaultDir lives purely in ~/.gemini/plugins_backup/agy-vault', () => {
  const prevData = process.env.AGY_VAULT_DATA_DIR;
  const prevRoot = process.env.AGY_PLUGINS_BACKUP_DIR;
  const prevVault = process.env.AGY_VAULT_BACKUP_DIR;
  try {
    delete process.env.AGY_VAULT_DATA_DIR;
    delete process.env.AGY_PLUGINS_BACKUP_DIR;
    delete process.env.AGY_VAULT_BACKUP_DIR;
    const backupRoot = resolvePluginsBackupRootDir();
    const ctl = resolveControlDir();
    const defVault = resolveDefaultVaultDir();
    const defs = defaultSettings();
    assert.ok(backupRoot.endsWith(join('.gemini', 'plugins_backup')));
    assert.ok(ctl.endsWith(join('.gemini', 'antigravity', 'plugin_data', 'agy-vault')));
    assert.ok(defVault.endsWith(join('.gemini', 'plugins_backup', 'agy-vault')));
    assert.equal(defs.vaultDir, defVault);
    assert.equal(defs.vaultDir.includes('plugin_data'), false);
  } finally {
    if (prevData !== undefined) process.env.AGY_VAULT_DATA_DIR = prevData;
    if (prevRoot !== undefined) process.env.AGY_PLUGINS_BACKUP_DIR = prevRoot;
    if (prevVault !== undefined) process.env.AGY_VAULT_BACKUP_DIR = prevVault;
  }
});

test('migrateLegacyVaultAndRuntime separates runtime files from backup dir, lifts nested vault, and preserves custom vaultDir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-mig-'));
  try {
    const controlDir = join(root, 'antigravity', 'plugin_data', 'agy-vault');
    const vaultDir = join(root, 'plugins_backup', 'agy-vault');

    // Simulate intermediate mixed backup dir with nested vault/ + runtime/ + staging/ + launchers
    mkdirSync(join(vaultDir, 'vault', 'slots', 'demo', 'v1', 'payload'), { recursive: true });
    mkdirSync(join(vaultDir, 'runtime'), { recursive: true });
    mkdirSync(join(vaultDir, 'staging'), { recursive: true });
    writeFileSync(join(vaultDir, 'vault', 'slots', 'demo', 'v1', 'payload', 'plugin.json'), '{"name":"demo"}', 'utf8');
    writeFileSync(join(vaultDir, 'runtime', 'last-memory-report.json'), '{"capturedAt":"2026-12-07T00:00:00Z"}', 'utf8');
    writeFileSync(join(vaultDir, 'launch-vault.vbs'), '// vbs', 'utf8');
    writeFileSync(join(vaultDir, '打开AGY-Vault维护台.cmd'), '@echo off', 'utf8');
    writeFileSync(join(vaultDir, 'settings.json'), JSON.stringify({ vaultDir: join(vaultDir, 'vault'), language: 'zh' }), 'utf8');

    const res = await migrateLegacyVaultAndRuntime({ controlDir, vaultDir, legacyDirs: [] });
    assert.equal(res.migrated, true);
    // Pure backup dir should ONLY have slots/, no nested vault/, no runtime/staging/launchers
    assert.equal(existsSync(join(vaultDir, 'slots', 'demo', 'v1', 'payload', 'plugin.json')), true);
    assert.equal(existsSync(join(vaultDir, 'vault')), false);
    assert.equal(existsSync(join(vaultDir, 'runtime')), false);
    assert.equal(existsSync(join(vaultDir, 'staging')), false);
    assert.equal(existsSync(join(vaultDir, 'launch-vault.vbs')), false);
    assert.equal(existsSync(join(vaultDir, '打开AGY-Vault维护台.cmd')), false);
    assert.equal(existsSync(join(vaultDir, 'settings.json')), false);
    // Runtime files moved back to controlDir and settings.json vaultDir rewritten cleanly
    assert.equal(existsSync(join(controlDir, 'runtime', 'last-memory-report.json')), true);
    const migratedSettings = JSON.parse(readFileSync(join(controlDir, 'settings.json'), 'utf8'));
    assert.equal(migratedSettings.vaultDir, vaultDir);

    // Verify legacy controlDir/vault -> vaultDir migration AND custom external vaultDir preservation
    const controlDir2 = join(root, 'antigravity', 'plugin_data', 'agy-vault-2');
    const vaultDir2 = join(root, 'plugins_backup', 'agy-vault-2');
    const externalVault = join(root, 'my-external-vault');
    mkdirSync(join(controlDir2, 'vault', 'profiles'), { recursive: true });
    writeFileSync(join(controlDir2, 'vault', 'profiles', 'p1.json'), '{"id":"p1"}', 'utf8');
    writeFileSync(join(controlDir2, 'settings.json'), JSON.stringify({ vaultDir: externalVault }), 'utf8');

    const res2 = await migrateLegacyVaultAndRuntime({ controlDir: controlDir2, vaultDir: vaultDir2, legacyDirs: [] });
    assert.equal(res2.migrated, true);
    assert.equal(existsSync(join(vaultDir2, 'profiles', 'p1.json')), true);
    assert.equal(existsSync(join(controlDir2, 'vault')), false);
    const preserved = JSON.parse(readFileSync(join(controlDir2, 'settings.json'), 'utf8'));
    assert.equal(preserved.vaultDir, externalVault);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('switchVariant pre-checks cross-slot directory collisions, deletes orphan trackers, and recovers journals', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-edge-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    mkdirSync(pluginsDir, { recursive: true });

    // Slot "alpha" active at dir "alpha-active", and another unrelated plugin occupying "occupied-dir"
    createTempPlugin(join(pluginsDir, 'alpha-active'), { name: 'alpha', displayName: 'Alpha', version: '1.0.0' });
    createTempPlugin(join(pluginsDir, 'occupied-dir'), { name: 'other-plugin', displayName: 'Other', version: '1.0.0' });

    const extAlpha2 = join(root, 'ext-alpha2');
    createTempPlugin(extAlpha2, { name: 'alpha', displayName: 'Alpha v2', version: '2.0.0' });
    const imp = importPluginFromFolder({ sourcePath: extAlpha2, controlDir, configDir, pluginsDir, vaultDir });

    // Pre-check should reject targetDir='occupied-dir' BEFORE parking alpha-active
    assert.throws(
      () =>
        switchVariant({
          slotKey: 'alpha',
          variantId: imp.imported.variantId,
          targetDir: 'occupied-dir',
          controlDir,
          configDir,
          pluginsDir,
          vaultDir,
        }),
      /ERR_TARGET_DIR_EXISTS/,
    );
    assert.equal(existsSync(join(pluginsDir, 'alpha-active', 'plugin.json')), true);

    // Switch normally to extAlpha2 (creates active tracker), then simulate external deletion of plugins/alpha-active
    switchVariant({
      slotKey: 'alpha',
      variantId: imp.imported.variantId,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });
    rmSync(join(pluginsDir, 'alpha-active'), { recursive: true, force: true });

    const stateAfterExternalDel = getFullVaultState({ controlDir, configDir, pluginsDir, vaultDir });
    const alphaSlot = stateAfterExternalDel.slots.find((s) => s.slotKey === 'alpha');
    const orphanTracker = alphaSlot.variants.find((v) => v.variantId === imp.imported.variantId);
    assert.equal(orphanTracker.isOrphanActive, true);

    // Orphan active tracker should now be deletable
    const delRes = deleteVariant({
      slotKey: 'alpha',
      variantId: orphanTracker.variantId,
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });
    assert.equal(delRes.ok, true);

    // Simulate interrupted switch journal with a parked variant and 0 active copies
    const parkedFallback = alphaSlot.variants.find((v) => v.variantId !== orphanTracker.variantId);
    mkdirSync(join(controlDir, 'journal'), { recursive: true });
    writeFileSync(
      join(controlDir, 'journal', 'pending-op.json'),
      JSON.stringify({
        op: 'switch-variant',
        slotKey: 'alpha',
        activeDirs: ['alpha-active'],
        parkedVariantIds: [parkedFallback.variantId],
      }),
      'utf8',
    );
    const rec = recoverPendingJournal({ controlDir, configDir, pluginsDir, vaultDir });
    assert.equal(rec.recovered, true);
    assert.equal(rec.restoredVariantId, parkedFallback.variantId);
    assert.equal(existsSync(join(pluginsDir, 'alpha-active', 'plugin.json')), true);

    // isolate-rename should update displayName to distinguish renamed copy
    const ren = fixConflict({
      type: 'isolate-rename',
      targetDir: 'alpha-active',
      suggestedDir: 'local--alpha',
      controlDir,
      configDir,
      pluginsDir,
      vaultDir,
    });
    const renamedJson = JSON.parse(readFileSync(join(pluginsDir, ren.newDir, 'plugin.json'), 'utf8'));
    assert.ok(renamedJson.displayName.includes('local--alpha'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
