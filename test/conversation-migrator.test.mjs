import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  deleteBackup,
  executeMigration,
  inspectConversation,
  listBackups,
  listConversations,
  listProjects,
  planMigration,
  rollbackBackup,
} from '../src/core/conversation-migrator.mjs';
import { encodeFields, extractHubSummaryEntry } from '../src/core/protobuf-wire.mjs';
import { resolveConvBackupsDir } from '../src/shared/paths.mjs';

function buildSummaryBlob(cid, title, projectId) {
  const meta = encodeFields([
    { fieldNo: 3, wireType: 2, value: Buffer.from(`traj-${cid}`, 'utf8') },
    { fieldNo: 6, wireType: 2, value: Buffer.from(cid, 'utf8') },
    { fieldNo: 15, wireType: 2, value: Buffer.from('abc123opaque', 'utf8') },
    { fieldNo: 18, wireType: 2, value: Buffer.from(projectId, 'utf8') },
    { fieldNo: 25, wireType: 0, value: 1n },
  ]);
  const summary = encodeFields([
    { fieldNo: 1, wireType: 2, value: Buffer.from(title, 'utf8') },
    { fieldNo: 2, wireType: 0, value: 12n },
    { fieldNo: 17, wireType: 2, value: meta },
  ]);
  return { meta, summary };
}

function createFixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-conv-'));
  const antigravityDir = join(root, 'antigravity');
  const configDir = join(root, 'config');
  const controlDir = join(root, 'control');
  const backupRootDir = join(root, 'conv-backups');
  const projectsDir = join(configDir, 'projects');
  const convsDir = join(antigravityDir, 'conversations');

  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(convsDir, { recursive: true });
  mkdirSync(controlDir, { recursive: true });

  writeFileSync(
    join(projectsDir, 'proj-alpha.json'),
    JSON.stringify({
      id: 'proj-alpha',
      name: 'Alpha Repo',
      projectResources: { folders: [{ folderUri: 'file:///C:/workspace/alpha' }] },
    }),
    'utf8',
  );
  writeFileSync(
    join(projectsDir, 'sidecar-ui.json'),
    JSON.stringify({
      id: 'sidecar-ui',
      name: 'plugin/panel',
      projectResources: {},
      sidecar: { sidecarId: 'plugin/panel' },
    }),
    'utf8',
  );

  const mainCid = '11111111-1111-4111-8111-111111111111';
  const childCid = '22222222-2222-4222-8222-222222222222';
  const otherCid = '33333333-3333-4333-8333-333333333333';

  const mainBlobs = buildSummaryBlob(mainCid, 'Main Outside Chat', 'outside-of-project');
  const childBlobs = buildSummaryBlob(childCid, 'Subagent Task', 'outside-of-project');
  const otherBlobs = buildSummaryBlob(otherCid, 'Existing Bound Chat', 'proj-alpha');

  const sdb = new DatabaseSync(join(antigravityDir, 'conversation_summaries.db'));
  sdb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      last_user_input_time datetime NOT NULL,
      group_id text NOT NULL DEFAULT "",
      raw_summary blob
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED,
      chunk_index UNINDEXED,
      title,
      project,
      workspace,
      content
    );
  `);

  const ins = sdb.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
      status, source, project_id, parent_conversation_id, nesting_depth, last_user_input_time, raw_summary
    ) VALUES (?, ?, ?, ?, ?, ?, 'IDLE', 'APP', ?, ?, ?, ?, ?)
  `);
  ins.run(mainCid, 'Main Outside Chat', 'hello', 12, '2026-12-03T10:00:00Z', '', 'outside-of-project', '', 0, '2026-12-03T10:00:00Z', mainBlobs.summary);
  ins.run(childCid, 'Subagent Task', 'sub', 5, '2026-12-03T10:01:00Z', '', 'outside-of-project', mainCid, 1, '2026-12-03T10:01:00Z', childBlobs.summary);
  ins.run(otherCid, 'Existing Bound Chat', 'other', 8, '2026-12-03T09:00:00Z', '', 'proj-alpha', '', 0, '2026-12-03T09:00:00Z', otherBlobs.summary);

  sdb.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run(childCid, mainCid);
  sdb.prepare('INSERT INTO conversations_fts (conversation_id, chunk_index, title, project, workspace, content) VALUES (?, -1, ?, ?, ?, ?)').run(
    mainCid,
    'Main Outside Chat',
    '',
    '',
    'hello world',
  );
  sdb.prepare('INSERT INTO conversations_fts (conversation_id, chunk_index, title, project, workspace, content) VALUES (?, 0, ?, ?, ?, ?)').run(
    mainCid,
    '',
    '',
    '',
    'body chunk',
  );
  sdb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  sdb.close();

  for (const [cid, blobs] of [
    [mainCid, mainBlobs],
    [childCid, childBlobs],
    [otherCid, otherBlobs],
  ]) {
    const cdb = new DatabaseSync(join(convsDir, `${cid}.db`));
    cdb.exec(`
      CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
      CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main" PRIMARY KEY, data blob);
    `);
    cdb.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run(`traj-${cid}`, cid);
    cdb.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(blobs.meta);
    cdb.close();
  }

  const hubBytes = encodeFields([
    {
      fieldNo: 1,
      wireType: 2,
      value: encodeFields([
        { fieldNo: 1, wireType: 2, value: Buffer.from(mainCid, 'utf8') },
        { fieldNo: 2, wireType: 2, value: mainBlobs.summary },
      ]),
    },
    {
      fieldNo: 1,
      wireType: 2,
      value: encodeFields([
        { fieldNo: 1, wireType: 2, value: Buffer.from(otherCid, 'utf8') },
        { fieldNo: 2, wireType: 2, value: otherBlobs.summary },
      ]),
    },
  ]);
  writeFileSync(join(antigravityDir, 'agyhub_summaries_proto.pb'), hubBytes);

  return { root, antigravityDir, configDir, controlDir, backupRootDir, mainCid, childCid, otherCid };
}

test('conversation migrator full lifecycle: needsWorkspaceSync, dry-run, Gzip snapshot, CLI guard, rollback, retention, and delete', async () => {
  const fx = createFixtureRoot();
  try {
    const userProjects = listProjects({ configDir: fx.configDir });
    assert.equal(userProjects.length, 1);
    assert.equal(userProjects[0].id, 'proj-alpha');

    const allConvs = listConversations({ antigravityDir: fx.antigravityDir, configDir: fx.configDir });
    assert.equal(allConvs.length, 2); // child hidden by default
    const otherEntry = allConvs.find((c) => c.conversationId === fx.otherCid);
    assert.equal(otherEntry?.needsWorkspaceSync, true);

    // Dry-run plan must not modify files
    const beforeHub = readFileSync(join(fx.antigravityDir, 'agyhub_summaries_proto.pb'));
    const plan = planMigration({
      antigravityDir: fx.antigravityDir,
      configDir: fx.configDir,
      conversationIds: [fx.mainCid],
      targetProjectId: 'proj-alpha',
      includeChildren: true,
    });
    assert.equal(plan.dryRun, true);
    assert.equal(plan.totalCount, 2);
    assert.equal(Buffer.compare(beforeHub, readFileSync(join(fx.antigravityDir, 'agyhub_summaries_proto.pb'))), 0);

    // Block execution when agy.exe CLI is running even if desktop running=false
    await assert.rejects(
      () =>
        executeMigration({
          antigravityDir: fx.antigravityDir,
          configDir: fx.configDir,
          backupRootDir: fx.backupRootDir,
          controlDir: fx.controlDir,
          conversationIds: [fx.mainCid],
          targetProjectId: 'proj-alpha',
          hostOps: { getAntigravityStatus: async () => ({ running: false, cliRunning: true, agyCliPids: [4242] }) },
        }),
      /ERR_HOST_RUNNING/,
    );

    // Execute migration with Gzip snapshot compression
    const execRes = await executeMigration({
      antigravityDir: fx.antigravityDir,
      configDir: fx.configDir,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
      conversationIds: [fx.mainCid],
      targetProjectId: 'proj-alpha',
      includeChildren: true,
      maxKeepBackups: 2,
      hostOps: { getAntigravityStatus: async () => ({ running: false, cliRunning: false, agyCliPids: [] }) },
    });
    assert.equal(execRes.ok, true);
    assert.equal(execRes.verified, true);
    assert.equal(execRes.migratedCount, 2);

    // Verify compressed Gzip backup files created
    const backups = listBackups({ backupRootDir: fx.backupRootDir });
    assert.equal(backups.length, 1);
    assert.equal(backups[0].compressed, true);
    assert.ok(backups[0].totalStoredBytes > 0);
    assert.ok(backups[0].files.some((f) => f.compressed && f.storagePath.endsWith('.gz')));

    // Verify DBs & FTS updated accurately
    const mainCheck = inspectConversation({ antigravityDir: fx.antigravityDir, conversationId: fx.mainCid });
    assert.equal(mainCheck.summaryDb.projectId, 'proj-alpha');
    assert.deepEqual(mainCheck.summaryDb.workspaceUris, ['file:///c%3A/workspace/alpha']);
    assert.equal(mainCheck.conversationDb.metadataBlob.projectId, 'proj-alpha');

    const sdbCheck = new DatabaseSync(join(fx.antigravityDir, 'conversation_summaries.db'), { readOnly: true });
    const ftsRows = sdbCheck
      .prepare('SELECT chunk_index, project, workspace FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index')
      .all(fx.mainCid);
    sdbCheck.close();
    assert.equal(ftsRows[0].chunk_index, -1);
    assert.equal(ftsRows[0].project, 'Alpha Repo');
    assert.equal(ftsRows[0].workspace, 'alpha');
    assert.equal(ftsRows[1].chunk_index, 0);
    assert.equal(ftsRows[1].project, '');

    const hubOther = extractHubSummaryEntry(readFileSync(join(fx.antigravityDir, 'agyhub_summaries_proto.pb')), fx.otherCid);
    assert.equal(hubOther?.info?.metadata?.projectId, 'proj-alpha');

    // Rollback from Gzip snapshot
    const rbRes = await rollbackBackup({
      backupId: execRes.backupId,
      antigravityDir: fx.antigravityDir,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
      hostOps: { getAntigravityStatus: async () => ({ running: false, cliRunning: false, agyCliPids: [] }) },
    });
    assert.equal(rbRes.ok, true);
    assert.equal(
      inspectConversation({ antigravityDir: fx.antigravityDir, conversationId: fx.mainCid }).summaryDb.projectId,
      'outside-of-project',
    );

    // Retention pruning: create 2 more migrations with maxKeepBackups=2 -> oldest pruned automatically
    await new Promise((r) => setTimeout(r, 15));
    const exec2 = await executeMigration({
      antigravityDir: fx.antigravityDir,
      configDir: fx.configDir,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
      conversationIds: [fx.mainCid],
      targetProjectId: 'proj-alpha',
      maxKeepBackups: 2,
      hostOps: { getAntigravityStatus: async () => ({ running: false }) },
    });
    await new Promise((r) => setTimeout(r, 15));
    const exec3 = await executeMigration({
      antigravityDir: fx.antigravityDir,
      configDir: fx.configDir,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
      conversationIds: [fx.mainCid],
      targetProjectId: 'outside-of-project',
      maxKeepBackups: 2,
      hostOps: { getAntigravityStatus: async () => ({ running: false }) },
    });
    assert.equal(exec3.prunedBackupIds.length, 1);
    assert.equal(listBackups({ backupRootDir: fx.backupRootDir }).length, 2);

    // Delete backup manually
    const delRes = deleteBackup({
      backupId: exec2.backupId,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
    });
    assert.equal(delRes.ok, true);
    assert.equal(existsSync(join(fx.backupRootDir, exec2.backupId)), false);
    assert.equal(listBackups({ backupRootDir: fx.backupRootDir }).length, 1);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('migrates parent conversation when orphan child exists in conversation_parents and .db without summary row', async () => {
  const fx = createFixtureRoot();
  try {
    const sdb = new DatabaseSync(join(fx.antigravityDir, 'conversation_summaries.db'));
    sdb.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(fx.childCid);
    sdb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    sdb.close();

    const plan = planMigration({
      antigravityDir: fx.antigravityDir,
      configDir: fx.configDir,
      conversationIds: [fx.mainCid],
      targetProjectId: 'proj-alpha',
      includeChildren: true,
    });
    assert.equal(plan.totalCount, 2);
    const childPlan = plan.items.find((i) => i.conversationId === fx.childCid);
    assert.equal(childPlan?.hasSummaryRow, false);

    const execRes = await executeMigration({
      antigravityDir: fx.antigravityDir,
      configDir: fx.configDir,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
      conversationIds: [fx.mainCid],
      targetProjectId: 'proj-alpha',
      includeChildren: true,
      compress: false, // also exercises backward-compatible uncompressed snapshot path!
      hostOps: { getAntigravityStatus: async () => ({ running: false }) },
    });
    assert.equal(execRes.ok, true);

    const childInspect = inspectConversation({ antigravityDir: fx.antigravityDir, conversationId: fx.childCid });
    assert.equal(childInspect.hasSummaryRow, false);
    assert.equal(childInspect.conversationDb.metadataBlob.projectId, 'proj-alpha');

    // Rollback from uncompressed snapshot also works cleanly
    const rbRes = await rollbackBackup({
      backupId: execRes.backupId,
      antigravityDir: fx.antigravityDir,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
      hostOps: { getAntigravityStatus: async () => ({ running: false }) },
    });
    assert.equal(rbRes.ok, true);
    assert.equal(
      inspectConversation({ antigravityDir: fx.antigravityDir, conversationId: fx.childCid }).conversationDb.metadataBlob.projectId,
      'outside-of-project',
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('supports merge-existing-first multi-folder workspace mode and default pure conv backup dir', async () => {
  const prevRoot = process.env.AGY_PLUGINS_BACKUP_DIR;
  const prevConv = process.env.AGY_CONV_BACKUP_DIR;
  try {
    delete process.env.AGY_PLUGINS_BACKUP_DIR;
    delete process.env.AGY_CONV_BACKUP_DIR;
    const defDir = resolveConvBackupsDir();
    assert.ok(defDir.endsWith(join('.gemini', 'plugins_backup', 'agy-conv-migrator')));
    assert.equal(defDir.includes('plugin_data'), false);
  } finally {
    if (prevRoot !== undefined) process.env.AGY_PLUGINS_BACKUP_DIR = prevRoot;
    if (prevConv !== undefined) process.env.AGY_CONV_BACKUP_DIR = prevConv;
  }

  const fx = createFixtureRoot();
  try {
    await executeMigration({
      antigravityDir: fx.antigravityDir,
      configDir: fx.configDir,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
      conversationIds: [fx.mainCid],
      targetProjectId: 'outside-of-project',
      workspaceMode: 'custom',
      workspaceUris: ['C:\\solo-main'],
      includeChildren: false,
      hostOps: { getAntigravityStatus: async () => ({ running: false }) },
    });

    const merged = await executeMigration({
      antigravityDir: fx.antigravityDir,
      configDir: fx.configDir,
      backupRootDir: fx.backupRootDir,
      controlDir: fx.controlDir,
      conversationIds: [fx.mainCid],
      targetProjectId: 'proj-alpha',
      workspaceMode: 'merge-existing-first',
      includeChildren: false,
      hostOps: { getAntigravityStatus: async () => ({ running: false }) },
    });
    assert.equal(merged.ok, true);

    const check = inspectConversation({ antigravityDir: fx.antigravityDir, conversationId: fx.mainCid });
    assert.deepEqual(check.summaryDb.workspaceUris, [
      'file:///c%3A/solo-main',
      'file:///c%3A/workspace/alpha',
    ]);
    assert.deepEqual(check.conversationDb.metadataBlob.field7WorkspaceUris, [
      'file:///c%3A/solo-main',
      'file:///c%3A/workspace/alpha',
    ]);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
