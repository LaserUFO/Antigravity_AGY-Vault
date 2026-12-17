import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { migrateLegacyByokMeta } from '../scripts/install-local.mjs';
import { createByokSwitcher } from '../src/core/byok-switcher.mjs';
import { readLastRestartStatus } from '../src/core/host-process.mjs';
import { assertAllowedCredTarget, isAllowedCredTarget, slotIdToTarget } from '../src/core/wincred.mjs';
import { runRestartWorker } from '../src/server/restart-worker.mjs';
import {
  BYOK_ACTIVE_CRED_TARGET,
  BYOK_ACTIVE_CRED_USER,
  BYOK_SLOT_CRED_PREFIX,
} from '../src/shared/constants.mjs';
import { resolveByokMetaPath } from '../src/shared/paths.mjs';

export function makeMockCredStore(initialEntries = {}, { failNextCopyVerify = false } = {}) {
  const map = new Map();
  let corruptCopyOnce = failNextCopyVerify;

  function toMeta(targetName, rec) {
    if (!rec) {
      return {
        exists: false,
        targetName,
        userName: '',
        type: 1,
        persist: 0,
        byteLength: 0,
        last2: '',
        sha256: '',
        sha256Prefix: '',
        deleted: false,
      };
    }
    const sha256 = createHash('sha256').update(rec.blob).digest('hex');
    const txt = rec.blob.toString('utf8').trim();
    const last2 = txt.length >= 4 ? txt.slice(-2) : '';
    return {
      exists: true,
      targetName,
      userName: rec.userName || BYOK_ACTIVE_CRED_USER,
      type: 1,
      persist: rec.persist || 2,
      byteLength: rec.blob.length,
      last2,
      sha256,
      sha256Prefix: sha256.slice(0, 12),
      deleted: false,
    };
  }

  for (const [k, v] of Object.entries(initialEntries)) {
    map.set(k, {
      blob: Buffer.isBuffer(v) ? Buffer.from(v) : Buffer.from(String(v), 'utf8'),
      userName: k === BYOK_ACTIVE_CRED_TARGET ? BYOK_ACTIVE_CRED_USER : k.slice(BYOK_SLOT_CRED_PREFIX.length),
      persist: 2,
    });
  }

  return {
    _map: map,
    isSupported: () => true,
    async inspectAll() {
      const active = toMeta(BYOK_ACTIVE_CRED_TARGET, map.get(BYOK_ACTIVE_CRED_TARGET));
      const slots = [];
      for (const [k, v] of map.entries()) {
        if (k.startsWith(BYOK_SLOT_CRED_PREFIX)) slots.push(toMeta(k, v));
      }
      return { active, slots };
    },
    async inspectTarget(targetName) {
      assertAllowedCredTarget(targetName);
      return toMeta(targetName, map.get(targetName));
    },
    async copyTarget(srcTarget, dstTarget, { userName = '', persist = 2 } = {}) {
      assertAllowedCredTarget(srcTarget);
      assertAllowedCredTarget(dstTarget);
      const src = map.get(srcTarget);
      if (!src) throw new Error(`ERR_CRED_NOT_FOUND: ${srcTarget}`);
      const copiedBlob = corruptCopyOnce ? Buffer.from('corrupted-blob-data', 'utf8') : Buffer.from(src.blob);
      corruptCopyOnce = false;
      map.set(dstTarget, {
        blob: copiedBlob,
        userName: userName || src.userName,
        persist,
      });
      return toMeta(dstTarget, map.get(dstTarget));
    },
    async writeSecret(targetName, secret, { userName = BYOK_ACTIVE_CRED_USER, persist = 2 } = {}) {
      assertAllowedCredTarget(targetName);
      map.set(targetName, {
        blob: Buffer.from(String(secret), 'utf8'),
        userName,
        persist,
      });
      return toMeta(targetName, map.get(targetName));
    },
    async deleteTarget(targetName) {
      assertAllowedCredTarget(targetName);
      const existed = map.delete(targetName);
      return { ...toMeta(targetName, null), deleted: existed };
    },
  };
}

const tempDirs = [];
function makeTempDir() {
  const d = mkdtempSync(join(tmpdir(), 'agy-vault-byok-test-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('wincred target whitelist', () => {
  it('allows only active BYOK target and valid agy-vault.byok.slot:* targets', () => {
    assert.equal(isAllowedCredTarget('antigravity.byok:gemini_api_key'), true);
    assert.equal(isAllowedCredTarget('agy-vault.byok.slot:prod-key-1a2b3c'), true);
    assert.equal(isAllowedCredTarget('gemini:antigravity'), false);
    assert.equal(isAllowedCredTarget('MicrosoftAccount:target=SSO'), false);
    assert.equal(isAllowedCredTarget('agy-vault.byok.slot:'), false);
    assert.equal(isAllowedCredTarget('agy-vault.byok.slot:../escape'), false);
    assert.throws(() => assertAllowedCredTarget('gemini:antigravity'), /ERR_FORBIDDEN_CRED_TARGET/);
  });
});

describe('byok-switcher integrated engine & persistence', () => {
  it('auto-archives unmanaged key, stores meta strictly in persistent vaultDir with zero plaintext, and restores cleanly', async () => {
    const root = makeTempDir();
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'plugins_backup', 'agy-vault');
    const secretA = 'TEST_DUMMY_KEY_ALPHA_000000000000000001A';
    const store = makeMockCredStore({ [BYOK_ACTIVE_CRED_TARGET]: secretA });
    const switcher = createByokSwitcher({ controlDir, vaultDir, credStore: store });

    await switcher.captureBootSnapshot();
    const initial = await switcher.getState();
    assert.equal(initial.activeMode, 'api_key');
    assert.equal(initial.isUnmanagedActive, true);
    assert.equal(initial.activeCredential.last2, '1A');
    assert.equal(initial.pendingRestart, false);
    assert.equal(initial.metaPath, resolveByokMetaPath({ controlDir, vaultDir }));

    const toAccount = await switcher.switchTarget({ mode: 'account' });
    assert.equal(toAccount.mode, 'account');
    assert.ok(toAccount.autoArchivedSlot);
    assert.equal(toAccount.autoArchivedSlot.label, '自动归档 Key');
    assert.equal(toAccount.autoArchivedSlot.label.includes(toAccount.autoArchivedSlot.masked), false);
    assert.equal(toAccount.state.activeMode, 'account');
    assert.equal(toAccount.state.slotCount, 1);
    assert.equal(toAccount.state.pendingRestart, true);
    assert.equal(store._map.has(BYOK_ACTIVE_CRED_TARGET), false);

    // Metadata lives in vaultDir (NOT controlDir) and contains zero plaintext secret
    const metaPath = resolveByokMetaPath({ controlDir, vaultDir });
    assert.equal(existsSync(metaPath), true);
    assert.equal(existsSync(join(controlDir, 'byok-meta.json')), false);
    const metaRaw = readFileSync(metaPath, 'utf8');
    assert.equal(metaRaw.includes(secretA), false);

    // Switch back restores exact bytes and clears pendingRestart
    const archivedId = toAccount.autoArchivedSlot.slotId;
    const backToKey = await switcher.switchTarget({ mode: 'api_key', slotId: archivedId });
    assert.equal(backToKey.state.activeMode, 'api_key');
    assert.equal(backToKey.state.activeSlotId, archivedId);
    assert.equal(backToKey.state.pendingRestart, false);
    assert.equal(store._map.get(BYOK_ACTIVE_CRED_TARGET).blob.toString('utf8'), secretA);
  });

  it('aborts deleting active key if backup verification fails', async () => {
    const root = makeTempDir();
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    const secretA = 'TEST_DUMMY_KEY_GUARD_000000000000000009Z';
    const store = makeMockCredStore({ [BYOK_ACTIVE_CRED_TARGET]: secretA }, { failNextCopyVerify: true });
    const switcher = createByokSwitcher({ controlDir, vaultDir, credStore: store });

    await assert.rejects(() => switcher.switchTarget({ mode: 'account' }), /ERR_BACKUP_VERIFY_FAILED/);
    assert.equal(store._map.get(BYOK_ACTIVE_CRED_TARGET)?.blob.toString('utf8'), secretA);
  });

  it('supports CRUD slots, duplicate rejection, and safe deletion of active slot', async () => {
    const root = makeTempDir();
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    const secret1 = 'TEST_DUMMY_KEY_ONE_000000000000000000011';
    const secret2 = 'TEST_DUMMY_KEY_TWO_000000000000000000022';
    const store = makeMockCredStore({});
    const switcher = createByokSwitcher({ controlDir, vaultDir, credStore: store });

    const r1 = await switcher.addSlot({ label: '付费主用', apiKey: secret1, note: '项目 A' });
    assert.equal(r1.state.slotCount, 1);
    assert.equal(r1.masked, '•••11');
    await assert.rejects(() => switcher.addSlot({ label: '重复', apiKey: secret1 }), /ERR_DUPLICATE_KEY/);

    const r2 = await switcher.addSlot({ label: '测试免费', apiKey: secret2, activate: true });
    assert.equal(r2.state.activeSlotId, r2.slotId);

    const renamed = await switcher.renameSlot({ slotId: r1.slotId, label: '主力计费 Key', note: '生产' });
    assert.equal(renamed.state.slots.find((s) => s.slotId === r1.slotId).label, '主力计费 Key');

    const del2 = await switcher.deleteSlot({ slotId: r2.slotId });
    assert.equal(del2.wasActiveMatch, true);
    assert.equal(del2.state.isUnmanagedActive, true);
    assert.equal(store._map.has(slotIdToTarget(r2.slotId)), false);
    assert.equal(store._map.get(BYOK_ACTIVE_CRED_TARGET).blob.toString('utf8'), secret2);

    const cap = await switcher.captureActiveKey();
    assert.equal(cap.alreadyArchived, false);
    assert.equal(cap.slot.label, '已绑定 Key');
    assert.equal(cap.slot.label.includes(cap.slot.masked), false);
  });

  it('migrates legacy agy-byok-switcher byok-meta.json non-destructively into vaultDir', () => {
    const root = makeTempDir();
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'plugins_backup', 'agy-vault');
    const legacyMeta = join(root, 'legacy-byok', 'byok-meta.json');
    mkdirSync(join(root, 'legacy-byok'), { recursive: true });
    writeFileSync(
      legacyMeta,
      JSON.stringify({
        schemaVersion: 1,
        slots: {
          'prod-123456': { slotId: 'prod-123456', label: '主力 Key', note: '已付费' },
        },
        lastSwitchedMode: 'api_key',
        lastSwitchedSlotId: 'prod-123456',
      }),
      'utf8',
    );

    const res = migrateLegacyByokMeta({ controlDir, vaultDir, legacyByokMetaPaths: [legacyMeta] });
    assert.equal(res.migrated, true);
    assert.equal(res.slotCount, 1);
    assert.equal(existsSync(join(vaultDir, 'byok-meta.json')), true);
    // Original source stays intact (non-destructive)
    assert.equal(existsSync(legacyMeta), true);

    // Second call is a no-op
    const res2 = migrateLegacyByokMeta({ controlDir, vaultDir, legacyByokMetaPaths: [legacyMeta] });
    assert.equal(res2.migrated, false);
    assert.equal(res2.alreadyExists, true);
  });
});

describe('generic headless restart-worker', () => {
  it('executes byok_switch and plugin_switch jobs and always relaunches host in finally even on action error', async () => {
    const root = makeTempDir();
    const controlDir = join(root, 'control');
    const vaultDir = join(root, 'vault');
    mkdirSync(controlDir, { recursive: true });

    // 1. BYOK switch job
    const store = makeMockCredStore({
      [BYOK_ACTIVE_CRED_TARGET]: 'TEST_DUMMY_WORKER_KEY_A_00000000000000AA',
    });
    const byokJobPath = join(root, 'job-byok.json');
    writeFileSync(
      byokJobPath,
      JSON.stringify({
        jobId: 'job-byok-1',
        kind: 'byok_switch',
        payload: { mode: 'account' },
        controlDir,
        vaultDir,
        delayMs: 0,
      }),
      'utf8',
    );

    let startCalls = 0;
    const out1 = await runRestartWorker([`--job=${byokJobPath}`], {
      stopAntigravity: async () => ({ ok: true, stopped: true }),
      startAntigravity: () => {
        startCalls += 1;
        return { ok: true, pid: 43210 };
      },
      createByokSwitcher: (opts) => createByokSwitcher({ ...opts, credStore: store }),
    });
    assert.equal(out1.ok, true);
    assert.equal(out1.kind, 'byok_switch');
    assert.equal(out1.mode, 'account');
    assert.equal(out1.relaunchedPid, 43210);
    assert.equal(startCalls, 1);
    assert.equal(existsSync(byokJobPath), false);
    assert.equal(store._map.has(BYOK_ACTIVE_CRED_TARGET), false);
    assert.equal(readLastRestartStatus(controlDir).jobId, 'job-byok-1');

    // 2. Plugin switch job that throws -> host MUST STILL be relaunched!
    const plugJobPath = join(root, 'job-plug.json');
    writeFileSync(
      plugJobPath,
      JSON.stringify({
        jobId: 'job-plug-err',
        kind: 'plugin_switch',
        payload: { slotKey: 'demo', variantId: 'var-1' },
        controlDir,
        vaultDir,
        delayMs: 0,
      }),
      'utf8',
    );
    const out2 = await runRestartWorker([`--job=${plugJobPath}`], {
      stopAntigravity: async () => ({ ok: true, stopped: true }),
      startAntigravity: () => {
        startCalls += 1;
        return { ok: true, pid: 54321 };
      },
      switchVariant: () => {
        throw new Error('ERR_SIMULATED_SWITCH_FAIL');
      },
    });
    assert.equal(out2.ok, false);
    assert.match(out2.error, /ERR_SIMULATED_SWITCH_FAIL/);
    assert.equal(out2.relaunchedPid, 54321);
    assert.equal(startCalls, 2);
    assert.equal(readLastRestartStatus(controlDir).jobId, 'job-plug-err');

    // 3. Successful plugin_switch job
    const plugOkPath = join(root, 'job-plug-ok.json');
    writeFileSync(
      plugOkPath,
      JSON.stringify({
        jobId: 'job-plug-ok',
        kind: 'plugin_switch',
        payload: { slotKey: 'demo', variantId: 'var-2', pluginDisplayName: 'Demo Plugin' },
        controlDir,
        vaultDir,
        delayMs: 0,
      }),
      'utf8',
    );
    const out3 = await runRestartWorker([`--job=${plugOkPath}`], {
      stopAntigravity: async () => ({ ok: true, stopped: true }),
      startAntigravity: () => {
        startCalls += 1;
        return { ok: true, pid: 65432 };
      },
      switchVariant: () => ({
        ok: true,
        slotKey: 'demo',
        variant: { label: 'Mod v2', version: '2.0.0' },
      }),
    });
    assert.equal(out3.ok, true);
    assert.equal(out3.kind, 'plugin_switch');
    assert.equal(out3.switchedPluginName, 'demo');
    assert.equal(out3.switchedVariantLabel, 'Mod v2');
    assert.equal(startCalls, 3);

    // 4. Successful plugin_park job
    const parkJobPath = join(root, 'job-park-ok.json');
    writeFileSync(
      parkJobPath,
      JSON.stringify({
        jobId: 'job-park-ok',
        kind: 'plugin_park',
        payload: { dir: 'demo-a', pluginDisplayName: 'Demo Plugin' },
        controlDir,
        vaultDir,
        delayMs: 0,
      }),
      'utf8',
    );
    const out4 = await runRestartWorker([`--job=${parkJobPath}`], {
      stopAntigravity: async () => ({ ok: true, stopped: true }),
      startAntigravity: () => {
        startCalls += 1;
        return { ok: true, pid: 76543 };
      },
      parkPlugin: () => ({
        ok: true,
        variant: { displayName: 'Demo Plugin', label: 'Demo Snap', version: '1.0.0' },
      }),
    });
    assert.equal(out4.ok, true);
    assert.equal(out4.kind, 'plugin_park');
    assert.equal(out4.switchedPluginName, 'Demo Plugin');
    assert.equal(startCalls, 4);
  });
});
