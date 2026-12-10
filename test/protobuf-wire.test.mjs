import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeFields,
  encodeFields,
  extractHubSummaryEntry,
  extractSummaryInfo,
  extractTrajectoryMetadataInfo,
  makeWorkspaceMessage,
  patchHubSummariesProto,
  patchSummaryBlob,
  patchTrajectoryMetadataBlob,
} from '../src/core/protobuf-wire.mjs';

test('decodeFields/encodeFields round-trips arbitrary wire fields byte-for-byte', () => {
  const original = encodeFields([
    { fieldNo: 1, wireType: 2, value: Buffer.from('Title 中文标题', 'utf8') },
    { fieldNo: 2, wireType: 0, value: 931n },
    { fieldNo: 3, wireType: 1, value: Buffer.from('0102030405060708', 'hex') },
    { fieldNo: 5, wireType: 5, value: Buffer.from('aabbccdd', 'hex') },
    { fieldNo: 99, wireType: 0, value: 0x1_ffff_ffff_1234n },
  ]);

  const decoded = decodeFields(original);
  const reencoded = encodeFields(decoded);
  assert.equal(Buffer.compare(original, reencoded), 0);
});

test('decodeFields rejects malformed wire types and truncated payloads with ERR_PROTO_INVALID', () => {
  assert.throws(() => decodeFields(Buffer.from([0x0b])), /ERR_PROTO_INVALID/);
  assert.throws(() => decodeFields(Buffer.from([0x0a, 0x10, 0x41, 0x42])), /ERR_PROTO_INVALID/);
});

test('patchTrajectoryMetadataBlob updates projectId and repeated field 7 workspaces while preserving unknown binary fields', () => {
  const binaryField15 = Buffer.from('deadbeefcafebabe001122334455', 'hex');
  const origMeta = encodeFields([
    { fieldNo: 2, wireType: 2, value: encodeFields([{ fieldNo: 1, wireType: 0, value: 1796131811n }]) },
    { fieldNo: 3, wireType: 2, value: Buffer.from('traj-uuid-1', 'utf8') },
    { fieldNo: 6, wireType: 2, value: Buffer.from('conv-uuid-1', 'utf8') },
    { fieldNo: 15, wireType: 2, value: binaryField15 },
    { fieldNo: 18, wireType: 2, value: Buffer.from('outside-of-project', 'utf8') },
    { fieldNo: 25, wireType: 0, value: 1n },
  ]);

  const patched = patchTrajectoryMetadataBlob(origMeta, {
    projectId: 'my-proj-uuid',
    workspaceUris: ['file:///C:/repo-a', 'file:///C:/repo-b'],
  });

  const info = extractTrajectoryMetadataInfo(patched);
  assert.equal(info.projectId, 'my-proj-uuid');
  assert.equal(info.primaryWorkspaceUri, 'file:///c%3A/repo-a');
  assert.deepEqual(info.field7WorkspaceUris, ['file:///c%3A/repo-a', 'file:///c%3A/repo-b']);
  assert.deepEqual(info.workspaceUris, ['file:///c:/repo-a', 'file:///c:/repo-b']);
  assert.equal(info.conversationId, 'conv-uuid-1');

  const decoded = decodeFields(patched);
  const f7s = decoded.filter((f) => f.fieldNo === 7).map((f) => f.value.toString('utf8'));
  assert.deepEqual(f7s, ['file:///c%3A/repo-a', 'file:///c%3A/repo-b']);
  const f15 = decoded.find((f) => f.fieldNo === 15);
  assert.ok(f15);
  assert.equal(Buffer.compare(f15.value, binaryField15), 0);
  const f25 = decoded.find((f) => f.fieldNo === 25);
  assert.equal(f25?.value, 1n);
});

test('patchSummaryBlob and patchHubSummariesProto preserve unmatched entries byte-for-byte', () => {
  const makeSummary = (cid, pid, ws) => {
    const meta = encodeFields([
      ...(ws ? [{ fieldNo: 1, wireType: 2, value: makeWorkspaceMessage(ws) }] : []),
      { fieldNo: 6, wireType: 2, value: Buffer.from(cid, 'utf8') },
      ...(ws ? [{ fieldNo: 7, wireType: 2, value: Buffer.from(ws, 'utf8') }] : []),
      { fieldNo: 18, wireType: 2, value: Buffer.from(pid, 'utf8') },
    ]);
    return encodeFields([
      { fieldNo: 1, wireType: 2, value: Buffer.from(`Chat ${cid}`, 'utf8') },
      { fieldNo: 2, wireType: 0, value: 42n },
      ...(ws ? [{ fieldNo: 9, wireType: 2, value: makeWorkspaceMessage(ws) }] : []),
      { fieldNo: 17, wireType: 2, value: meta },
      { fieldNo: 28, wireType: 0, value: 4n },
    ]);
  };

  const sumA = makeSummary('conv-a', 'outside-of-project', '');
  const sumB = makeSummary('conv-b', 'other-project', 'file:///C:/keep');

  const patchedSumA = patchSummaryBlob(sumA, {
    projectId: 'proj-target',
    workspaceUris: ['file:///C:/target'],
  });
  const infoA = extractSummaryInfo(patchedSumA);
  assert.equal(infoA.title, 'Chat conv-a');
  assert.equal(infoA.stepCount, 42);
  assert.equal(infoA.metadata.projectId, 'proj-target');
  assert.deepEqual(infoA.workspaceUris, ['file:///c:/target']);

  const hub = encodeFields([
    {
      fieldNo: 1,
      wireType: 2,
      value: encodeFields([
        { fieldNo: 1, wireType: 2, value: Buffer.from('conv-a', 'utf8') },
        { fieldNo: 2, wireType: 2, value: sumA },
      ]),
    },
    {
      fieldNo: 1,
      wireType: 2,
      value: encodeFields([
        { fieldNo: 1, wireType: 2, value: Buffer.from('conv-b', 'utf8') },
        { fieldNo: 2, wireType: 2, value: sumB },
      ]),
    },
  ]);

  const hubRes = patchHubSummariesProto(
    hub,
    new Map([['conv-a', { projectId: 'proj-target', workspaceUris: ['file:///C:/target'] }]]),
  );
  assert.deepEqual(hubRes.matchedIds, ['conv-a']);
  assert.equal(hubRes.changedCount, 1);

  const entryA = extractHubSummaryEntry(hubRes.buffer, 'conv-a');
  const entryB = extractHubSummaryEntry(hubRes.buffer, 'conv-b');
  assert.equal(entryA?.info?.metadata.projectId, 'proj-target');
  assert.equal(entryB?.info?.metadata.projectId, 'other-project');
  assert.deepEqual(entryB?.info?.workspaceUris, ['file:///C:/keep']);
});
