// Core offline conversation-to-project migration engine (`src/core/conversation-migrator.mjs`).
// Pure Node >=22.5 (lazy node:sqlite) with zero external dependencies.

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  CLI_DEFAULT_PROJECT_ID,
  CONV_BACKUP_RETENTION_DEFAULT,
  GZIP_MIN_BYTES,
  OUTSIDE_PROJECT_ID,
} from '../shared/constants.mjs';
import { acquireMutex, withLockRetrySync, writeBufferAtomic, writeJsonAtomic } from '../shared/fs-lock.mjs';
import {
  assertSafeSegment,
  normalizeWorkspaceUri,
  normalizeWorkspaceUris,
  resolveAntigravityConfigDir,
  resolveAntigravityRootDir,
  resolveControlDir,
  resolveConvBackupsDir,
  resolveProjectsDir,
  toEncodedWorkspaceUri,
  workspaceUriBasename,
} from '../shared/paths.mjs';
import { getAntigravityStatusAsync } from './host-process.mjs';
import {
  extractHubSummaryEntry,
  extractSummaryInfo,
  extractTrajectoryMetadataInfo,
  patchHubSummariesProto,
  patchSummaryBlob,
  patchTrajectoryMetadataBlob,
} from './protobuf-wire.mjs';

export const VALID_WORKSPACE_MODES = new Set([
  'project-default',
  'keep-existing',
  'merge-existing-first',
  'custom',
]);

let cachedDatabaseSync = undefined;
const localRequire = createRequire(import.meta.url);

function makeError(code, message, statusCode = 400) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

export function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) {
    if (!cachedDatabaseSync) {
      throw makeError(
        'ERR_SQLITE_UNSUPPORTED',
        `当前 Node.js (${process.version}) 不支持内置 node:sqlite，需要 Node.js >= 22.5.0 才能使用对话迁移功能。`,
        501,
      );
    }
    return cachedDatabaseSync;
  }
  try {
    const mod = localRequire('node:sqlite');
    cachedDatabaseSync = mod?.DatabaseSync || null;
  } catch {
    cachedDatabaseSync = null;
  }
  if (!cachedDatabaseSync) {
    throw makeError(
      'ERR_SQLITE_UNSUPPORTED',
      `当前 Node.js (${process.version}) 不支持内置 node:sqlite，需要 Node.js >= 22.5.0 才能使用对话迁移功能。`,
      501,
    );
  }
  return cachedDatabaseSync;
}

export function isSqliteAvailable() {
  try {
    return Boolean(getDatabaseSync());
  } catch {
    return false;
  }
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function openSqliteReadOnly(dbPath) {
  if (!existsSync(dbPath)) {
    throw makeError('ERR_DB_NOT_FOUND', `数据库文件不存在: ${dbPath}`, 404);
  }
  const DatabaseSync = getDatabaseSync();
  return new DatabaseSync(dbPath, { readOnly: true });
}

function openSqliteReadWrite(dbPath) {
  if (!existsSync(dbPath)) {
    throw makeError('ERR_DB_NOT_FOUND', `数据库文件不存在: ${dbPath}`, 404);
  }
  const DatabaseSync = getDatabaseSync();
  const db = new DatabaseSync(dbPath, { readOnly: false });
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

function isHostBusyForMigration(hostStatus) {
  return Boolean(
    hostStatus?.running ||
      hostStatus?.cliRunning ||
      (Array.isArray(hostStatus?.agyCliPids) && hostStatus.agyCliPids.length > 0),
  );
}

function parseWorkspaceUrisColumn(rawVal) {
  const s = String(rawVal || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x || '').trim()).filter(Boolean);
      }
    } catch {
      /* fallback */
    }
  }
  return [s];
}

function serializeWorkspaceUrisColumn(encodedUris) {
  const clean = (encodedUris || []).filter(Boolean);
  return clean.length > 0 ? JSON.stringify(clean) : '';
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function uriCompareKey(uri) {
  return process.platform === 'win32' ? String(uri || '').toLowerCase() : String(uri || '');
}

export function extractProjectWorkspaceUris(projectJson) {
  const uris = [];
  const PATH_KEYS = new Set([
    'folder',
    'folders',
    'folderpath',
    'localpath',
    'path',
    'rootpath',
    'folderuri',
    'uri',
    'workspaceuri',
    'repouri',
  ]);

  function walk(node, keyHint = '') {
    if (!node) return;
    if (typeof node === 'string') {
      const s = node.trim();
      if (!s) return;
      if (s.startsWith('file://')) {
        uris.push(s);
      } else if (PATH_KEYS.has(keyHint.toLowerCase()) && (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('/'))) {
        uris.push(s);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, keyHint);
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        walk(v, k);
      }
    }
  }

  walk(projectJson?.projectResources || {});
  return normalizeWorkspaceUris(uris);
}

export function listProjects({
  configDir = resolveAntigravityConfigDir(),
  includeSidecar = false,
  includeCliDefault = false,
} = {}) {
  const projectsDir = resolveProjectsDir(configDir);
  if (!existsSync(projectsDir)) return [];
  const entries = readdirSync(projectsDir, { withFileTypes: true });
  const projects = [];

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const fullPath = join(projectsDir, ent.name);
    try {
      const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
      const id = String(parsed?.id || basename(ent.name, '.json')).trim();
      if (!id) continue;
      const isSidecar = Boolean(parsed?.sidecar);
      const isCliDefault = id === CLI_DEFAULT_PROJECT_ID;
      if (!includeSidecar && isSidecar) continue;
      if (!includeCliDefault && isCliDefault) continue;

      const kind = isSidecar ? 'sidecar' : isCliDefault ? 'cli-default' : 'user';
      const workspaceUris = extractProjectWorkspaceUris(parsed);
      projects.push({
        id,
        name: String(parsed?.name || id),
        kind,
        isSidecar,
        isCliDefault,
        workspaceUris,
        filePath: fullPath,
        projectResources: parsed?.projectResources || {},
      });
    } catch {
      /* skip malformed json */
    }
  }

  projects.sort((a, b) => {
    const rank = { user: 0, 'cli-default': 1, sidecar: 2 };
    if (rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind];
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return projects;
}

function resolveProjectById(configDir, projectId) {
  if (projectId === OUTSIDE_PROJECT_ID) {
    return {
      id: OUTSIDE_PROJECT_ID,
      name: 'No Project (outside-of-project)',
      kind: 'outside',
      isSidecar: false,
      isCliDefault: false,
      workspaceUris: [],
    };
  }
  const all = listProjects({ configDir, includeSidecar: true, includeCliDefault: true });
  const found = all.find((p) => p.id === projectId);
  if (!found) {
    throw makeError('ERR_PROJECT_NOT_FOUND', `目标项目不存在: "${projectId}"`, 404);
  }
  return found;
}

function countBrainUserFiles(antigravityDir, conversationId) {
  const dir = join(antigravityDir, 'brain', conversationId);
  if (!existsSync(dir)) return 0;
  let count = 0;
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.system_generated' || ent.name === '.user_uploaded' || ent.name === 'scratch') continue;
      if (ent.isFile()) count += 1;
    }
  } catch {
    return 0;
  }
  return count;
}

function loadParentMap(db) {
  const parentOf = new Map();
  const childrenOf = new Map();

  const hasParentsTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_parents'").get(),
  );
  if (hasParentsTable) {
    for (const row of db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all()) {
      if (row.conversation_id && row.parent_id) {
        parentOf.set(row.conversation_id, row.parent_id);
      }
    }
  }

  for (const row of db.prepare('SELECT conversation_id, parent_conversation_id FROM conversation_summaries').all()) {
    if (row.conversation_id && row.parent_conversation_id && !parentOf.has(row.conversation_id)) {
      parentOf.set(row.conversation_id, row.parent_conversation_id);
    }
  }

  for (const [cid, pid] of parentOf.entries()) {
    if (!childrenOf.has(pid)) childrenOf.set(pid, []);
    childrenOf.get(pid).push(cid);
  }
  return { parentOf, childrenOf };
}

export function listConversations({
  antigravityDir = resolveAntigravityRootDir(),
  configDir = resolveAntigravityConfigDir(),
  outsideOnly = false,
  projectId = '',
  search = '',
  includeChildren = false,
} = {}) {
  const rootDir = resolve(antigravityDir);
  const summaryDbPath = join(rootDir, 'conversation_summaries.db');
  if (!existsSync(summaryDbPath)) {
    return [];
  }

  const projectsById = new Map(
    listProjects({ configDir, includeSidecar: true, includeCliDefault: true }).map((p) => [p.id, p]),
  );

  const db = openSqliteReadOnly(summaryDbPath);
  try {
    const { parentOf, childrenOf } = loadParentMap(db);
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
                status, source, project_id, agent_name, parent_conversation_id, nesting_depth,
                last_user_input_time, group_id, raw_summary
         FROM conversation_summaries
         ORDER BY last_modified_time DESC`,
      )
      .all();

    const searchLower = String(search || '').trim().toLowerCase();
    const out = [];

    for (const r of rows) {
      const cid = String(r.conversation_id || '');
      const effectiveParentId = r.parent_conversation_id || parentOf.get(cid) || '';
      const isChild = Boolean(effectiveParentId) || Number(r.nesting_depth || 0) > 0;
      if (!includeChildren && isChild) continue;
      if (outsideOnly && r.project_id !== OUTSIDE_PROJECT_ID) continue;
      if (projectId && r.project_id !== projectId) continue;

      if (searchLower) {
        const hay = `${cid}\n${r.title || ''}\n${r.preview || ''}\n${r.project_id || ''}\n${r.workspace_uris || ''}`.toLowerCase();
        if (!hay.includes(searchLower)) continue;
      }

      const rawBuf = r.raw_summary ? Buffer.from(r.raw_summary) : Buffer.alloc(0);
      let protoProjectId = '';
      let protoWorkspaceUris = [];
      let protoError = '';
      if (rawBuf.length > 0) {
        try {
          const info = extractSummaryInfo(rawBuf);
          protoProjectId = info.metadata.projectId;
          protoWorkspaceUris = info.workspaceUris;
        } catch (err) {
          protoError = err?.message || String(err);
        }
      }

      const convDbPath = join(rootDir, 'conversations', `${cid}.db`);
      const convDbExists = existsSync(convDbPath);
      const convDbSizeBytes = convDbExists ? statSync(convDbPath).size : 0;
      const childIds = childrenOf.get(cid) || [];
      const projMeta = projectsById.get(r.project_id);
      const rawWorkspaceUris = parseWorkspaceUrisColumn(r.workspace_uris);
      const plainWorkspaceUris = normalizeWorkspaceUris(rawWorkspaceUris);

      let needsWorkspaceSync = false;
      if (projMeta && projMeta.kind === 'user' && Array.isArray(projMeta.workspaceUris) && projMeta.workspaceUris.length > 0) {
        const curKeySet = new Set(plainWorkspaceUris.map((u) => uriCompareKey(u)));
        needsWorkspaceSync = projMeta.workspaceUris.some((u) => !curKeySet.has(uriCompareKey(u)));
      }

      out.push({
        conversationId: cid,
        title: String(r.title || ''),
        preview: String(r.preview || ''),
        stepCount: Number(r.step_count || 0),
        lastModifiedTime: String(r.last_modified_time || ''),
        lastUserInputTime: String(r.last_user_input_time || ''),
        projectId: String(r.project_id || ''),
        projectName: projMeta?.name || (r.project_id === OUTSIDE_PROJECT_ID ? '无项目' : r.project_id),
        projectKind: projMeta?.kind || (r.project_id === OUTSIDE_PROJECT_ID ? 'outside' : 'unknown'),
        workspaceUris: rawWorkspaceUris,
        plainWorkspaceUris,
        needsWorkspaceSync,
        status: String(r.status || ''),
        source: String(r.source || ''),
        agentName: String(r.agent_name || ''),
        parentConversationId: effectiveParentId,
        nestingDepth: Number(r.nesting_depth || 0),
        childIds,
        groupId: String(r.group_id || ''),
        convDbExists,
        convDbSizeBytes,
        brainFileCount: countBrainUserFiles(rootDir, cid),
        protoConsistent: !protoError && (!rawBuf.length || protoProjectId === r.project_id),
        protoProjectId,
        protoWorkspaceUris,
        ...(protoError ? { protoError } : {}),
      });
    }
    return out;
  } finally {
    db.close();
  }
}

export function inspectConversation({
  antigravityDir = resolveAntigravityRootDir(),
  conversationId,
} = {}) {
  const cid = assertSafeSegment(conversationId, 'ERR_INVALID_CONVERSATION_ID');
  const rootDir = resolve(antigravityDir);
  const summaryDbPath = join(rootDir, 'conversation_summaries.db');
  const db = openSqliteReadOnly(summaryDbPath);

  let summaryRow = null;
  let children = [];
  let parentId = '';
  let ftsRowsCount = 0;

  try {
    const { parentOf, childrenOf } = loadParentMap(db);
    children = childrenOf.get(cid) || [];
    parentId = parentOf.get(cid) || '';
    summaryRow = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
                status, source, project_id, agent_name, parent_conversation_id, nesting_depth,
                last_user_input_time, group_id, raw_summary
         FROM conversation_summaries
         WHERE conversation_id = ?`,
      )
      .get(cid);

    const hasFts = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations_fts'").get(),
    );
    if (hasFts) {
      ftsRowsCount = Number(
        db.prepare('SELECT COUNT(*) AS cnt FROM conversations_fts WHERE conversation_id = ?').get(cid)?.cnt || 0,
      );
    }
  } finally {
    db.close();
  }

  const convDbPath = join(rootDir, 'conversations', `${cid}.db`);
  if (!summaryRow && !existsSync(convDbPath)) {
    throw makeError('ERR_CONVERSATION_NOT_FOUND', `在 conversation_summaries.db 与 conversations/ 中均未找到对话: ${cid}`, 404);
  }

  const rawBuf = summaryRow?.raw_summary ? Buffer.from(summaryRow.raw_summary) : Buffer.alloc(0);
  const rawSummaryInfo = rawBuf.length > 0 ? extractSummaryInfo(rawBuf) : null;

  let convDbInfo = { exists: false, path: convDbPath, sizeBytes: 0, trajectoryMeta: [], metadataBlob: null };
  if (existsSync(convDbPath)) {
    const cdb = openSqliteReadOnly(convDbPath);
    try {
      const trajectoryMeta = cdb.prepare('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta').all();
      const blobRow = cdb.prepare("SELECT id, data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      const blobBuf = blobRow?.data ? Buffer.from(blobRow.data) : Buffer.alloc(0);
      convDbInfo = {
        exists: true,
        path: convDbPath,
        sizeBytes: statSync(convDbPath).size,
        trajectoryMeta,
        metadataBlobLength: blobBuf.length,
        metadataBlob: blobBuf.length > 0 ? extractTrajectoryMetadataInfo(blobBuf) : null,
      };
    } finally {
      cdb.close();
    }
  }

  const hubPath = join(rootDir, 'agyhub_summaries_proto.pb');
  let hubEntry = null;
  if (existsSync(hubPath)) {
    hubEntry = extractHubSummaryEntry(readFileSync(hubPath), cid);
  }

  return {
    conversationId: cid,
    hasSummaryRow: Boolean(summaryRow),
    parentConversationId: String(summaryRow?.parent_conversation_id || parentId || ''),
    ftsRowsCount,
    summaryDb: summaryRow
      ? {
          title: String(summaryRow.title || ''),
          preview: String(summaryRow.preview || ''),
          stepCount: Number(summaryRow.step_count || 0),
          lastModifiedTime: String(summaryRow.last_modified_time || ''),
          projectId: String(summaryRow.project_id || ''),
          workspaceUris: parseWorkspaceUrisColumn(summaryRow.workspace_uris),
          status: String(summaryRow.status || ''),
          source: String(summaryRow.source || ''),
          parentConversationId: String(summaryRow.parent_conversation_id || ''),
          nestingDepth: Number(summaryRow.nesting_depth || 0),
          ftsRowsCount,
          rawSummaryLength: rawBuf.length,
          rawSummary: rawSummaryInfo,
        }
      : null,
    conversationDb: convDbInfo,
    hubSummariesEntry: hubEntry ? { found: true, ...hubEntry } : { found: false, fileExists: existsSync(hubPath) },
    childrenIds: children,
  };
}

function collectDescendantIds(rootIds, childrenOf) {
  const ordered = [];
  const seen = new Set();
  const queue = [...rootIds];
  while (queue.length > 0) {
    const cid = queue.shift();
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    ordered.push(cid);
    for (const child of childrenOf.get(cid) || []) {
      if (!seen.has(child)) queue.push(child);
    }
  }
  return ordered;
}

function resolveItemTargetWorkspaces({
  workspaceMode,
  explicitUris,
  projectWorkspaceUris,
  existingPlainUris,
  targetProjectId,
}) {
  if (workspaceMode === 'custom') {
    return explicitUris !== null ? explicitUris : [];
  }
  if (workspaceMode === 'keep-existing') {
    return existingPlainUris;
  }
  if (workspaceMode === 'merge-existing-first') {
    const extra = explicitUris !== null ? explicitUris : targetProjectId === OUTSIDE_PROJECT_ID ? [] : projectWorkspaceUris;
    return normalizeWorkspaceUris([...existingPlainUris, ...extra]);
  }
  if (explicitUris !== null) return explicitUris;
  return targetProjectId === OUTSIDE_PROJECT_ID ? [] : projectWorkspaceUris;
}

export function planMigration({
  antigravityDir = resolveAntigravityRootDir(),
  configDir = resolveAntigravityConfigDir(),
  conversationIds = [],
  targetProjectId,
  workspaceUris,
  workspaceMode = 'project-default',
  includeChildren = true,
} = {}) {
  const rootDir = resolve(antigravityDir);
  if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
    throw makeError('ERR_NO_CONVERSATIONS', '请至少选择一个需要迁移的对话 ID。');
  }
  if (!VALID_WORKSPACE_MODES.has(workspaceMode)) {
    throw makeError('ERR_INVALID_WORKSPACE_MODE', `不支持的工作区模式: "${workspaceMode}"`);
  }

  const cleanIds = conversationIds.map((id) => assertSafeSegment(id, 'ERR_INVALID_CONVERSATION_ID'));
  const cleanSet = new Set(cleanIds);
  const targetPid = assertSafeSegment(targetProjectId, 'ERR_INVALID_PROJECT_ID');
  const project = resolveProjectById(configDir, targetPid);

  const explicitUris = workspaceUris !== undefined ? normalizeWorkspaceUris(workspaceUris) : null;
  const defaultWorkspaceUris =
    workspaceMode === 'custom'
      ? explicitUris ?? []
      : explicitUris !== null
        ? explicitUris
        : targetPid === OUTSIDE_PROJECT_ID
          ? []
          : project.workspaceUris;

  const warnings = [];
  if (
    targetPid !== OUTSIDE_PROJECT_ID &&
    workspaceMode === 'project-default' &&
    defaultWorkspaceUris.length === 0
  ) {
    warnings.push(
      `目标项目 "${project.name}" (${project.id}) 的 projectResources 中未解析到文件夹 URI，且未提供自定义工作区路径；迁移后 project_id 会切换，但 workspace_uris 将为空。`,
    );
  }

  const summaryDbPath = join(rootDir, 'conversation_summaries.db');
  const db = openSqliteReadOnly(summaryDbPath);

  let targetIds = cleanIds;
  const items = [];
  try {
    const { parentOf, childrenOf } = loadParentMap(db);
    if (includeChildren) {
      targetIds = collectDescendantIds(cleanIds, childrenOf);
    }

    const stmt = db.prepare(
      `SELECT conversation_id, title, project_id, workspace_uris, parent_conversation_id, raw_summary
       FROM conversation_summaries WHERE conversation_id = ?`,
    );

    const hasFts = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations_fts'").get(),
    );
    const ftsCntStmt = hasFts
      ? db.prepare('SELECT COUNT(*) AS cnt FROM conversations_fts WHERE conversation_id = ?')
      : null;

    for (const cid of targetIds) {
      const isPrimary = cleanSet.has(cid);
      const row = stmt.get(cid);
      const convDbPath = join(rootDir, 'conversations', `${cid}.db`);
      const convDbExists = existsSync(convDbPath);

      if (!row && !convDbExists) {
        if (isPrimary) {
          throw makeError('ERR_CONVERSATION_NOT_FOUND', `在 conversation_summaries.db 与 conversations/ 中均未找到对话: ${cid}`, 404);
        }
        warnings.push(`子对话 ${cid} 既无摘要记录也缺少 conversations/${cid}.db 文件，已跳过。`);
        continue;
      }

      const hasSummaryRow = Boolean(row);
      const rawBuf = row?.raw_summary ? Buffer.from(row.raw_summary) : Buffer.alloc(0);
      const rawBeforeInfo = rawBuf.length > 0 ? extractSummaryInfo(rawBuf) : null;

      let convBeforeMeta = null;
      let origConvBlob = Buffer.alloc(0);
      if (convDbExists) {
        const cdb = openSqliteReadOnly(convDbPath);
        try {
          const blobRow = cdb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
          if (blobRow?.data) {
            origConvBlob = Buffer.from(blobRow.data);
            convBeforeMeta = extractTrajectoryMetadataInfo(origConvBlob);
          }
        } finally {
          cdb.close();
        }
      } else {
        warnings.push(`对话 ${cid} 缺少 conversations/${cid}.db 文件，仅更新索引表与摘要。`);
      }

      const beforeRawUris = row
        ? parseWorkspaceUrisColumn(row.workspace_uris)
        : convBeforeMeta?.workspaceUris || [];
      const existingPlainUris = normalizeWorkspaceUris(beforeRawUris);

      const afterPlainUris = resolveItemTargetWorkspaces({
        workspaceMode,
        explicitUris,
        projectWorkspaceUris: project.workspaceUris,
        existingPlainUris,
        targetProjectId: targetPid,
      });
      const afterEncodedUris = afterPlainUris.map((u) => toEncodedWorkspaceUri(u));
      const ftsWorkspaceText = afterPlainUris.map((u) => workspaceUriBasename(u)).filter(Boolean).join(' ');

      const patchedRaw = rawBuf.length > 0
        ? patchSummaryBlob(rawBuf, { projectId: targetPid, workspaceUris: afterPlainUris })
        : Buffer.alloc(0);
      const rawAfterInfo = patchedRaw.length > 0 ? extractSummaryInfo(patchedRaw) : null;

      let convDbStatus = { exists: convDbExists, hasMainBlob: false, changedBlob: false };
      if (origConvBlob.length > 0) {
        const patchedBlob = patchTrajectoryMetadataBlob(origConvBlob, {
          projectId: targetPid,
          workspaceUris: afterPlainUris,
        });
        convDbStatus = {
          exists: true,
          hasMainBlob: true,
          beforeBytes: origConvBlob.length,
          afterBytes: patchedBlob.length,
          changedBlob: Buffer.compare(origConvBlob, patchedBlob) !== 0,
        };
      }

      const ftsRowCount = ftsCntStmt ? Number(ftsCntStmt.get(cid)?.cnt || 0) : 0;
      if (!hasSummaryRow) {
        warnings.push(
          `子对话 ${cid} 无 conversation_summaries 摘要行，将直接同步更新其 conversations/${cid}.db${ftsRowCount > 0 ? ' 与 FTS 索引' : ''}。`,
        );
      }

      items.push({
        conversationId: cid,
        title: String(row?.title || (hasSummaryRow ? '' : '(子代理对话)')),
        hasSummaryRow,
        isChild: !isPrimary,
        parentConversationId: String(row?.parent_conversation_id || parentOf.get(cid) || ''),
        before: {
          projectId: String(row?.project_id || convBeforeMeta?.projectId || ''),
          workspaceUris: beforeRawUris,
          plainWorkspaceUris: existingPlainUris,
          protoProjectId: rawBeforeInfo?.metadata?.projectId || convBeforeMeta?.projectId || '',
        },
        after: {
          projectId: targetPid,
          workspaceUris: afterPlainUris,
          encodedWorkspaceUris: afterEncodedUris,
          ftsWorkspaceText,
          protoProjectId: rawAfterInfo?.metadata?.projectId || targetPid,
        },
        rawSummaryChanged: rawBuf.length > 0 && Buffer.compare(rawBuf, patchedRaw) !== 0,
        convDb: convDbStatus,
        ftsRowCount,
      });
    }
  } finally {
    db.close();
  }

  const hubPath = join(rootDir, 'agyhub_summaries_proto.pb');
  let hubPreview = { exists: existsSync(hubPath), matchedIds: [], changedCount: 0 };
  if (hubPreview.exists) {
    const patchMap = new Map(
      items.map((item) => [item.conversationId, { projectId: targetPid, workspaceUris: item.after.workspaceUris }]),
    );
    const sim = patchHubSummariesProto(readFileSync(hubPath), patchMap);
    hubPreview = {
      exists: true,
      matchedIds: sim.matchedIds,
      changedCount: sim.changedCount,
    };
  }

  return {
    ok: true,
    dryRun: true,
    antigravityDir: rootDir,
    targetProject: {
      id: project.id,
      name: project.name,
      kind: project.kind,
    },
    workspaceMode,
    workspaceUris: defaultWorkspaceUris,
    includeChildren,
    totalCount: items.length,
    items,
    hubSummariesProto: hubPreview,
    warnings,
  };
}

function makeBackupId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `mig-${stamp}-${randomBytes(3).toString('hex')}`;
}

function captureFileToBackup(srcAbsPath, backupDir, relName, entries, { compress = true } = {}) {
  if (!existsSync(srcAbsPath)) return false;
  const rawBuf = withLockRetrySync(() => readFileSync(srcAbsPath));
  const shouldCompress = Boolean(compress) && rawBuf.length >= GZIP_MIN_BYTES;
  const normRel = relName.replace(/\\/g, '/');
  const storageRel = shouldCompress ? `${normRel}.gz` : normRel;
  const dstAbsPath = join(backupDir, 'files', storageRel);
  mkdirSync(dirname(dstAbsPath), { recursive: true });
  const storedBuf = shouldCompress ? gzipSync(rawBuf, { level: 1 }) : rawBuf;
  writeFileSync(dstAbsPath, storedBuf);
  entries.push({
    relativePath: normRel,
    storagePath: storageRel,
    compressed: shouldCompress,
    sizeBytes: rawBuf.length,
    storedBytes: storedBuf.length,
    sha256: sha256Buffer(rawBuf),
  });
  return true;
}

function readBackupFilePayload(backupDir, fileEntry) {
  const storageRel = fileEntry.storagePath || (fileEntry.compressed ? `${fileEntry.relativePath}.gz` : fileEntry.relativePath);
  const src = join(backupDir, 'files', storageRel);
  if (!existsSync(src)) {
    throw makeError('ERR_BACKUP_CORRUPT', `备份文件缺失: ${storageRel}`, 500);
  }
  const diskBuf = readFileSync(src);
  let rawBuf;
  if (fileEntry.compressed) {
    try {
      rawBuf = gunzipSync(diskBuf);
    } catch (err) {
      throw makeError('ERR_BACKUP_CORRUPT', `备份解压失败 (${storageRel}): ${err?.message || err}`, 500);
    }
  } else {
    rawBuf = diskBuf;
  }
  const actualHash = sha256Buffer(rawBuf);
  if (actualHash !== fileEntry.sha256) {
    throw makeError('ERR_BACKUP_CHECKSUM', `备份校验失败 (${fileEntry.relativePath})`, 500);
  }
  return rawBuf;
}

function restoreFilesFromBackup(backupDir, manifest, antigravityDir) {
  const restored = [];
  const manifestSet = new Set((manifest.files || []).map((f) => f.relativePath));

  // Verify checksums of ALL backed-up files before modifying destination
  const verifiedPayloads = [];
  for (const fileEntry of manifest.files || []) {
    const rawBuf = readBackupFilePayload(backupDir, fileEntry);
    verifiedPayloads.push({ relativePath: fileEntry.relativePath, buf: rawBuf });
  }

  // Remove orphaned WAL/SHM sidecars if they weren't part of the original snapshot
  for (const fileEntry of manifest.files || []) {
    if (fileEntry.relativePath.endsWith('.db')) {
      for (const suffix of ['-wal', '-shm']) {
        const walRel = `${fileEntry.relativePath}${suffix}`;
        if (!manifestSet.has(walRel)) {
          rmSync(join(antigravityDir, walRel), { force: true });
        }
      }
    }
  }

  for (const item of verifiedPayloads) {
    const dst = join(antigravityDir, item.relativePath);
    writeBufferAtomic(dst, item.buf);
    restored.push(item.relativePath);
  }
  return restored;
}

export function pruneOldBackups(
  backupRootDir = resolveConvBackupsDir(),
  { maxKeep = CONV_BACKUP_RETENTION_DEFAULT } = {},
) {
  const limit = Number(maxKeep);
  if (!Number.isFinite(limit) || limit <= 0) return { removedIds: [] };
  const dir = resolve(backupRootDir);
  if (!existsSync(dir)) return { removedIds: [] };

  const all = listBackups({ backupRootDir: dir });
  if (all.length <= limit) return { removedIds: [] };

  const toRemove = all.slice(limit);
  const removedIds = [];
  for (const entry of toRemove) {
    if (!entry?.backupId) continue;
    try {
      const safeId = assertSafeSegment(entry.backupId, 'ERR_INVALID_BACKUP_ID');
      rmSync(join(dir, safeId), { recursive: true, force: true });
      removedIds.push(safeId);
    } catch {
      /* best effort */
    }
  }
  return { removedIds };
}

export async function executeMigration({
  antigravityDir = resolveAntigravityRootDir(),
  configDir = resolveAntigravityConfigDir(),
  backupRootDir = resolveConvBackupsDir(),
  controlDir = resolveControlDir(),
  conversationIds = [],
  targetProjectId,
  workspaceUris,
  workspaceMode = 'project-default',
  includeChildren = true,
  compress = true,
  maxKeepBackups = CONV_BACKUP_RETENTION_DEFAULT,
  hostOps = { getAntigravityStatus: () => getAntigravityStatusAsync({ controlDir }) },
} = {}) {
  const rootDir = resolve(antigravityDir);
  const resolvedBackupRoot = resolve(backupRootDir);
  const lockPath = join(resolve(controlDir), 'migration.lock');

  const release = acquireMutex(lockPath);
  try {
    const hostStatus = await Promise.resolve(hostOps.getAntigravityStatus());
    if (isHostBusyForMigration(hostStatus)) {
      throw makeError(
        'ERR_HOST_RUNNING',
        '检测到 Antigravity 客户端 / language_server / agy CLI 仍在运行，请先全部退出后再执行离线迁移。',
        409,
      );
    }

    const plan = planMigration({
      antigravityDir: rootDir,
      configDir,
      conversationIds,
      targetProjectId,
      workspaceUris,
      workspaceMode,
      includeChildren,
    });

    const backupId = makeBackupId();
    const backupDir = join(resolvedBackupRoot, backupId);
    mkdirSync(join(backupDir, 'files'), { recursive: true });

    const backedUpFiles = [];
    for (const rel of [
      'conversation_summaries.db',
      'conversation_summaries.db-wal',
      'conversation_summaries.db-shm',
      'agyhub_summaries_proto.pb',
    ]) {
      captureFileToBackup(join(rootDir, rel), backupDir, rel, backedUpFiles, { compress });
    }
    for (const item of plan.items) {
      const cid = item.conversationId;
      for (const rel of [`conversations/${cid}.db`, `conversations/${cid}.db-wal`, `conversations/${cid}.db-shm`]) {
        captureFileToBackup(join(rootDir, rel), backupDir, rel, backedUpFiles, { compress });
      }
    }

    const manifestPath = join(backupDir, 'manifest.json');
    const manifest = {
      backupId,
      createdAt: new Date().toISOString(),
      status: 'in_progress',
      antigravityDir: rootDir,
      targetProject: plan.targetProject,
      workspaceMode: plan.workspaceMode,
      workspaceUris: plan.workspaceUris,
      items: plan.items.map((i) => ({
        conversationId: i.conversationId,
        title: i.title,
        hasSummaryRow: i.hasSummaryRow,
        beforeProjectId: i.before.projectId,
        beforeWorkspaceUris: i.before.workspaceUris,
        afterProjectId: i.after.projectId,
        afterWorkspaceUris: i.after.encodedWorkspaceUris,
      })),
      files: backedUpFiles,
    };
    writeJsonAtomic(manifestPath, manifest);

    const targetPid = plan.targetProject.id;
    const ftsProjectText = targetPid === OUTSIDE_PROJECT_ID ? '' : plan.targetProject.name;

    try {
      // 1. Update each conversations/<id>.db using per-item workspaceUris
      for (const item of plan.items) {
        const convDbPath = join(rootDir, 'conversations', `${item.conversationId}.db`);
        if (!existsSync(convDbPath)) continue;
        const cdb = openSqliteReadWrite(convDbPath);
        try {
          cdb.exec('BEGIN IMMEDIATE;');
          const row = cdb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
          if (row?.data) {
            const patchedBlob = patchTrajectoryMetadataBlob(Buffer.from(row.data), {
              projectId: targetPid,
              workspaceUris: item.after.workspaceUris,
            });
            cdb.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(patchedBlob);
          }
          cdb.exec('COMMIT;');
          try {
            cdb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          } catch {
            /* ignore if not wal */
          }
        } catch (err) {
          try {
            cdb.exec('ROLLBACK;');
          } catch {
            /* ignore */
          }
          throw err;
        } finally {
          cdb.close();
        }
      }

      // 2. Update conversation_summaries.db (summary rows + chunk_index = -1 FTS metadata rows)
      const sdb = openSqliteReadWrite(join(rootDir, 'conversation_summaries.db'));
      try {
        sdb.exec('BEGIN IMMEDIATE;');
        const selStmt = sdb.prepare('SELECT raw_summary FROM conversation_summaries WHERE conversation_id = ?');
        const updStmt = sdb.prepare(
          'UPDATE conversation_summaries SET project_id = ?, workspace_uris = ?, raw_summary = ? WHERE conversation_id = ?',
        );
        const hasFts = Boolean(
          sdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations_fts'").get(),
        );
        const ftsCntStmt = hasFts
          ? sdb.prepare('SELECT COUNT(*) AS cnt FROM conversations_fts WHERE conversation_id = ? AND chunk_index = -1')
          : null;
        const ftsUpdStmt = hasFts
          ? sdb.prepare('UPDATE conversations_fts SET project = ?, workspace = ? WHERE conversation_id = ? AND chunk_index = -1')
          : null;

        for (const item of plan.items) {
          if (item.hasSummaryRow) {
            const row = selStmt.get(item.conversationId);
            if (!row) {
              throw makeError('ERR_CONVERSATION_NOT_FOUND', `写入时未找到对话摘要: ${item.conversationId}`, 404);
            }
            const rawBuf = row.raw_summary ? Buffer.from(row.raw_summary) : Buffer.alloc(0);
            const patchedRaw = rawBuf.length > 0
              ? patchSummaryBlob(rawBuf, { projectId: targetPid, workspaceUris: item.after.workspaceUris })
              : rawBuf;
            const serializedUris = serializeWorkspaceUrisColumn(item.after.encodedWorkspaceUris);
            updStmt.run(targetPid, serializedUris, patchedRaw, item.conversationId);
          }

          if (ftsUpdStmt && ftsCntStmt) {
            const cnt = Number(ftsCntStmt.get(item.conversationId)?.cnt || 0);
            if (cnt > 0) {
              ftsUpdStmt.run(ftsProjectText, item.after.ftsWorkspaceText, item.conversationId);
            }
          }
        }
        sdb.exec('COMMIT;');
        try {
          sdb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          /* ignore */
        }
      } catch (err) {
        try {
          sdb.exec('ROLLBACK;');
        } catch {
          /* ignore */
        }
        throw err;
      } finally {
        sdb.close();
      }

      // 3. Update agyhub_summaries_proto.pb if present
      const hubPath = join(rootDir, 'agyhub_summaries_proto.pb');
      if (existsSync(hubPath)) {
        const patchMap = new Map(
          plan.items.map((item) => [item.conversationId, { projectId: targetPid, workspaceUris: item.after.workspaceUris }]),
        );
        const resHub = patchHubSummariesProto(readFileSync(hubPath), patchMap);
        if (resHub.changedCount > 0) {
          writeBufferAtomic(hubPath, resHub.buffer);
        }
      }

      // 4. Read-back verification across all modified targets
      const hubMatchedSet = new Set(plan.hubSummariesProto?.matchedIds || []);
      for (const item of plan.items) {
        const check = inspectConversation({ antigravityDir: rootDir, conversationId: item.conversationId });
        if (item.hasSummaryRow) {
          if (!check.summaryDb || check.summaryDb.projectId !== targetPid) {
            throw makeError(
              'ERR_VERIFY_FAILED',
              `校验失败：${item.conversationId} 的 summary project_id=${check.summaryDb?.projectId} != ${targetPid}`,
              500,
            );
          }
          if (!arraysEqual(check.summaryDb.workspaceUris, item.after.encodedWorkspaceUris)) {
            throw makeError(
              'ERR_VERIFY_FAILED',
              `校验失败：${item.conversationId} 的 summary workspace_uris 不匹配预期`,
              500,
            );
          }
          if (check.summaryDb.rawSummary && check.summaryDb.rawSummary.metadata.projectId !== targetPid) {
            throw makeError(
              'ERR_VERIFY_FAILED',
              `校验失败：${item.conversationId} 的 raw_summary.field17.field18=${check.summaryDb.rawSummary.metadata.projectId}`,
              500,
            );
          }
        }
        if (check.conversationDb.exists && check.conversationDb.metadataBlob) {
          if (check.conversationDb.metadataBlob.projectId !== targetPid) {
            throw makeError(
              'ERR_VERIFY_FAILED',
              `校验失败：${item.conversationId} 的 trajectory_metadata_blob.field18=${check.conversationDb.metadataBlob.projectId}`,
              500,
            );
          }
          if (!arraysEqual(check.conversationDb.metadataBlob.field7WorkspaceUris || [], item.after.encodedWorkspaceUris)) {
            throw makeError(
              'ERR_VERIFY_FAILED',
              `校验失败：${item.conversationId} 的 trajectory_metadata_blob.field7 不匹配预期`,
              500,
            );
          }
        }
        if (hubMatchedSet.has(item.conversationId) && check.hubSummariesEntry?.found) {
          if (check.hubSummariesEntry.info?.metadata?.projectId !== targetPid) {
            throw makeError(
              'ERR_VERIFY_FAILED',
              `校验失败：${item.conversationId} 的 agyhub_summaries_proto.pb 未更新为 ${targetPid}`,
              500,
            );
          }
        }
      }

      manifest.status = 'applied';
      manifest.appliedAt = new Date().toISOString();
      writeJsonAtomic(manifestPath, manifest);

      const pruned = pruneOldBackups(resolvedBackupRoot, { maxKeep: maxKeepBackups });

      return {
        ok: true,
        backupId,
        verified: true,
        migratedCount: plan.items.length,
        prunedBackupIds: pruned.removedIds,
        manifest,
      };
    } catch (applyErr) {
      let autoRollbackError = '';
      try {
        restoreFilesFromBackup(backupDir, manifest, rootDir);
        manifest.status = 'rolled_back_on_error';
        manifest.error = applyErr?.message || String(applyErr);
        manifest.rolledBackAt = new Date().toISOString();
      } catch (rbErr) {
        autoRollbackError = rbErr?.message || String(rbErr);
        manifest.status = 'rollback_failed';
        manifest.error = `${applyErr?.message || String(applyErr)} | rollback: ${autoRollbackError}`;
      }
      writeJsonAtomic(manifestPath, manifest);
      throw applyErr;
    }
  } finally {
    release();
  }
}

export function listBackups({ backupRootDir = resolveConvBackupsDir() } = {}) {
  const dir = resolve(backupRootDir);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const manifestPath = join(dir, ent.name, 'manifest.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const files = Array.isArray(m.files) ? m.files : [];
      let totalRawBytes = 0;
      let totalStoredBytes = 0;
      let compressedFiles = 0;
      for (const f of files) {
        const raw = Number(f.sizeBytes || 0);
        const stored = Number(f.storedBytes ?? f.sizeBytes ?? 0);
        totalRawBytes += raw;
        totalStoredBytes += stored;
        if (f.compressed) compressedFiles += 1;
      }
      out.push({
        ...m,
        totalRawBytes,
        totalStoredBytes,
        compressed: compressedFiles > 0,
      });
    } catch {
      /* ignore corrupt manifest */
    }
  }
  out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return out;
}

export function deleteBackup({
  backupId,
  backupRootDir = resolveConvBackupsDir(),
  controlDir = resolveControlDir(),
} = {}) {
  const safeId = assertSafeSegment(backupId, 'ERR_INVALID_BACKUP_ID');
  const backupDir = join(resolve(backupRootDir), safeId);
  const manifestPath = join(backupDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw makeError('ERR_BACKUP_NOT_FOUND', `找不到备份记录: ${safeId}`, 404);
  }
  const lockPath = join(resolve(controlDir), 'migration.lock');
  const release = acquireMutex(lockPath);
  try {
    rmSync(backupDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 60 });
    return { ok: true, backupId: safeId };
  } finally {
    release();
  }
}

export async function rollbackBackup({
  backupId,
  antigravityDir = resolveAntigravityRootDir(),
  backupRootDir = resolveConvBackupsDir(),
  controlDir = resolveControlDir(),
  hostOps = { getAntigravityStatus: () => getAntigravityStatusAsync({ controlDir }) },
} = {}) {
  const safeId = assertSafeSegment(backupId, 'ERR_INVALID_BACKUP_ID');
  const rootDir = resolve(antigravityDir);
  const backupDir = join(resolve(backupRootDir), safeId);
  const manifestPath = join(backupDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw makeError('ERR_BACKUP_NOT_FOUND', `找不到备份记录: ${safeId}`, 404);
  }

  const lockPath = join(resolve(controlDir), 'migration.lock');
  const release = acquireMutex(lockPath);
  try {
    const hostStatus = await Promise.resolve(hostOps.getAntigravityStatus());
    if (isHostBusyForMigration(hostStatus)) {
      throw makeError(
        'ERR_HOST_RUNNING',
        '检测到 Antigravity 客户端 / language_server / agy CLI 仍在运行，请先全部退出后再执行回滚。',
        409,
      );
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const restoredFiles = restoreFilesFromBackup(backupDir, manifest, rootDir);
    manifest.status = 'restored';
    manifest.restoredAt = new Date().toISOString();
    writeJsonAtomic(manifestPath, manifest);

    return {
      ok: true,
      backupId: safeId,
      restoredFiles,
      manifest,
    };
  } finally {
    release();
  }
}

export function normalizeWorkspaceInputList(rawText) {
  if (Array.isArray(rawText)) return normalizeWorkspaceUris(rawText);
  const lines = String(rawText || '')
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
  return normalizeWorkspaceUris(lines.map((s) => normalizeWorkspaceUri(s)));
}
