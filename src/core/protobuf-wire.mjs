// Zero-dependency lossless wire-level Protobuf codec & patcher (`src/core/protobuf-wire.mjs`).
// Uses BigInt varints so decode -> encode guarantees byte-for-byte fidelity on untouched fields.

import { normalizeWorkspaceUris, toEncodedWorkspaceUri, toPlainWorkspaceUri } from '../shared/paths.mjs';

export function readVarint(buf, offset = 0) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos];
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
    if (shift > 70n) {
      const err = new Error(`ERR_PROTO_INVALID: varint overflow at offset ${offset}`);
      err.code = 'ERR_PROTO_INVALID';
      throw err;
    }
  }
  const err = new Error(`ERR_PROTO_INVALID: truncated varint at offset ${offset}`);
  err.code = 'ERR_PROTO_INVALID';
  throw err;
}

export function encodeVarint(val) {
  let n = typeof val === 'bigint' ? val : BigInt(val);
  if (n < 0n) {
    n = BigInt.asUintN(64, n);
  }
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

export function decodeFields(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const { value: tagBig, nextOffset } = readVarint(buf, pos);
    pos = nextOffset;
    const fieldNo = Number(tagBig >> 3n);
    const wireType = Number(tagBig & 0x7n);
    if (!Number.isSafeInteger(fieldNo) || fieldNo <= 0) {
      const err = new Error(`ERR_PROTO_INVALID: invalid field number ${fieldNo}`);
      err.code = 'ERR_PROTO_INVALID';
      throw err;
    }
    if (wireType === 0) {
      const { value, nextOffset: end } = readVarint(buf, pos);
      pos = end;
      fields.push({ fieldNo, wireType, value });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) {
        const err = new Error(`ERR_PROTO_INVALID: truncated fixed64 at field ${fieldNo}`);
        err.code = 'ERR_PROTO_INVALID';
        throw err;
      }
      const value = Buffer.from(buf.subarray(pos, pos + 8));
      pos += 8;
      fields.push({ fieldNo, wireType, value });
    } else if (wireType === 2) {
      const { value: lenBig, nextOffset: dataStart } = readVarint(buf, pos);
      const len = Number(lenBig);
      if (!Number.isSafeInteger(len) || len < 0 || dataStart + len > buf.length) {
        const err = new Error(`ERR_PROTO_INVALID: truncated length-delimited field ${fieldNo}`);
        err.code = 'ERR_PROTO_INVALID';
        throw err;
      }
      const value = Buffer.from(buf.subarray(dataStart, dataStart + len));
      pos = dataStart + len;
      fields.push({ fieldNo, wireType, value });
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) {
        const err = new Error(`ERR_PROTO_INVALID: truncated fixed32 at field ${fieldNo}`);
        err.code = 'ERR_PROTO_INVALID';
        throw err;
      }
      const value = Buffer.from(buf.subarray(pos, pos + 4));
      pos += 4;
      fields.push({ fieldNo, wireType, value });
    } else {
      const err = new Error(`ERR_PROTO_INVALID: unsupported wire type ${wireType} at field ${fieldNo}`);
      err.code = 'ERR_PROTO_INVALID';
      throw err;
    }
  }
  return fields;
}

export function encodeFields(fields) {
  const chunks = [];
  for (const f of fields) {
    const tag = (BigInt(f.fieldNo) << 3n) | BigInt(f.wireType);
    chunks.push(encodeVarint(tag));
    if (f.wireType === 0) {
      chunks.push(encodeVarint(f.value));
    } else if (f.wireType === 1 || f.wireType === 5) {
      chunks.push(Buffer.isBuffer(f.value) ? f.value : Buffer.from(f.value));
    } else if (f.wireType === 2) {
      const payload = Buffer.isBuffer(f.value) ? f.value : Buffer.from(f.value || '');
      chunks.push(encodeVarint(payload.length));
      chunks.push(payload);
    } else {
      const err = new Error(`ERR_PROTO_INVALID: unsupported wire type ${f.wireType}`);
      err.code = 'ERR_PROTO_INVALID';
      throw err;
    }
  }
  return Buffer.concat(chunks);
}

function safeUtf8Preview(buf, maxLen = 120) {
  if (!buf || buf.length === 0) return '';
  const text = buf.toString('utf8');
  if (Buffer.compare(Buffer.from(text, 'utf8'), buf) !== 0) return null;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return null;
    }
  }
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

export function summarizeFields(raw, depth = 0, maxDepth = 2) {
  const fields = decodeFields(raw);
  return fields.map((f) => {
    if (f.wireType === 0) {
      return { fieldNo: f.fieldNo, wireType: f.wireType, kind: 'varint', value: f.value.toString() };
    }
    if (f.wireType === 1 || f.wireType === 5) {
      return { fieldNo: f.fieldNo, wireType: f.wireType, kind: `fixed${f.wireType === 1 ? 64 : 32}`, hex: f.value.toString('hex') };
    }
    const str = safeUtf8Preview(f.value);
    if (str !== null) {
      return { fieldNo: f.fieldNo, wireType: f.wireType, kind: 'string', length: f.value.length, value: str };
    }
    if (depth < maxDepth && f.value.length >= 2) {
      try {
        const children = summarizeFields(f.value, depth + 1, maxDepth);
        return { fieldNo: f.fieldNo, wireType: f.wireType, kind: 'message', length: f.value.length, children };
      } catch {
        /* binary bytes */
      }
    }
    return {
      fieldNo: f.fieldNo,
      wireType: f.wireType,
      kind: 'bytes',
      length: f.value.length,
      hexPrefix: f.value.subarray(0, 24).toString('hex'),
    };
  });
}

export function makeWorkspaceMessage(fileUri, repoRoot = '') {
  const fields = [
    { fieldNo: 1, wireType: 2, value: Buffer.from(String(fileUri || ''), 'utf8') },
    { fieldNo: 3, wireType: 2, value: Buffer.from(String(repoRoot || ''), 'utf8') },
  ];
  return encodeFields(fields);
}

function decodeWorkspaceUri(workspaceBuf) {
  try {
    const sub = decodeFields(workspaceBuf);
    const f1 = sub.find((f) => f.fieldNo === 1 && f.wireType === 2);
    return f1 ? f1.value.toString('utf8') : '';
  } catch {
    return '';
  }
}

export function extractTrajectoryMetadataInfo(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (buf.length === 0) {
    return {
      projectId: '',
      primaryWorkspaceUri: '',
      field7WorkspaceUris: [],
      workspaceUris: [],
      conversationId: '',
      fields: [],
    };
  }
  const fields = decodeFields(buf);
  const workspaceUris = [];
  const field7WorkspaceUris = [];
  let projectId = '';
  let conversationId = '';

  for (const f of fields) {
    if (f.fieldNo === 1 && f.wireType === 2) {
      const uri = decodeWorkspaceUri(f.value);
      if (uri) workspaceUris.push(uri);
    } else if (f.fieldNo === 6 && f.wireType === 2) {
      conversationId = f.value.toString('utf8');
    } else if (f.fieldNo === 7 && f.wireType === 2) {
      const uri = f.value.toString('utf8');
      if (uri) field7WorkspaceUris.push(uri);
    } else if (f.fieldNo === 18 && f.wireType === 2) {
      projectId = f.value.toString('utf8');
    }
  }

  return {
    projectId,
    primaryWorkspaceUri: field7WorkspaceUris[0] || workspaceUris[0] || '',
    field7WorkspaceUris,
    workspaceUris: workspaceUris.length > 0 ? workspaceUris : field7WorkspaceUris,
    conversationId,
    fields: summarizeFields(buf, 0, 2),
  };
}

export function extractSummaryInfo(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (buf.length === 0) {
    return {
      title: '',
      stepCount: 0,
      trajectoryId: '',
      workspaceUris: [],
      metadata: extractTrajectoryMetadataInfo(Buffer.alloc(0)),
      fields: [],
    };
  }
  const fields = decodeFields(buf);
  let title = '';
  let stepCount = 0;
  let trajectoryId = '';
  const topWorkspaces = [];
  let metaBuf = Buffer.alloc(0);

  for (const f of fields) {
    if (f.fieldNo === 1 && f.wireType === 2) {
      title = f.value.toString('utf8');
    } else if (f.fieldNo === 2 && f.wireType === 0) {
      stepCount = Number(f.value);
    } else if (f.fieldNo === 4 && f.wireType === 2) {
      trajectoryId = f.value.toString('utf8');
    } else if (f.fieldNo === 9 && f.wireType === 2) {
      const uri = decodeWorkspaceUri(f.value);
      if (uri) topWorkspaces.push(uri);
    } else if (f.fieldNo === 17 && f.wireType === 2) {
      metaBuf = f.value;
    }
  }

  const metadata = extractTrajectoryMetadataInfo(metaBuf);
  const workspaceUris = topWorkspaces.length > 0 ? topWorkspaces : metadata.workspaceUris;

  return {
    title,
    stepCount,
    trajectoryId,
    workspaceUris,
    metadata,
    fields: summarizeFields(buf, 0, 2),
  };
}

function spliceWorkspaceFields(fields, targetFieldNo, workspaceUris) {
  const wsMsgs = (workspaceUris || [])
    .filter(Boolean)
    .map((uri) => ({ fieldNo: targetFieldNo, wireType: 2, value: makeWorkspaceMessage(uri, '') }));
  const firstIdx = fields.findIndex((f) => f.fieldNo === targetFieldNo);
  const without = fields.filter((f) => f.fieldNo !== targetFieldNo);
  if (wsMsgs.length === 0) return without;
  if (firstIdx >= 0) {
    const beforeCount = fields.slice(0, firstIdx).filter((f) => f.fieldNo !== targetFieldNo).length;
    without.splice(beforeCount, 0, ...wsMsgs);
    return without;
  }
  const insertAt = without.findIndex((f) => f.fieldNo > targetFieldNo);
  if (insertAt === -1) return [...without, ...wsMsgs];
  without.splice(insertAt, 0, ...wsMsgs);
  return without;
}

function spliceRepeatedStringField(fields, targetFieldNo, values) {
  const entries = (values || [])
    .filter(Boolean)
    .map((v) => ({ fieldNo: targetFieldNo, wireType: 2, value: Buffer.from(String(v), 'utf8') }));
  const firstIdx = fields.findIndex((f) => f.fieldNo === targetFieldNo);
  const without = fields.filter((f) => f.fieldNo !== targetFieldNo);
  if (entries.length === 0) return without;
  if (firstIdx >= 0) {
    const beforeCount = fields.slice(0, firstIdx).filter((f) => f.fieldNo !== targetFieldNo).length;
    without.splice(beforeCount, 0, ...entries);
    return without;
  }
  const insertAt = without.findIndex((f) => f.fieldNo > targetFieldNo);
  if (insertAt === -1) return [...without, ...entries];
  without.splice(insertAt, 0, ...entries);
  return without;
}

function upsertStringField(fields, fieldNo, value) {
  const without = fields.filter((f) => f.fieldNo !== fieldNo);
  if (!value) return without;
  const entry = { fieldNo, wireType: 2, value: Buffer.from(String(value), 'utf8') };
  const origIdx = fields.findIndex((f) => f.fieldNo === fieldNo);
  if (origIdx >= 0) {
    const beforeCount = fields.slice(0, origIdx).filter((f) => f.fieldNo !== fieldNo).length;
    without.splice(beforeCount, 0, entry);
    return without;
  }
  const insertAt = without.findIndex((f) => f.fieldNo > fieldNo);
  if (insertAt === -1) return [...without, entry];
  without.splice(insertAt, 0, entry);
  return without;
}

export function patchTrajectoryMetadataBlob(raw, { projectId, workspaceUris = [] }) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  let fields = decodeFields(buf);

  const plainUris = normalizeWorkspaceUris(workspaceUris).map((u) => toPlainWorkspaceUri(u));
  const encodedUris = plainUris.map((u) => toEncodedWorkspaceUri(u));
  fields = spliceWorkspaceFields(fields, 1, plainUris);
  fields = spliceRepeatedStringField(fields, 7, encodedUris);
  fields = upsertStringField(fields, 18, projectId || '');

  const out = encodeFields(fields);
  decodeFields(out);
  return out;
}

export function patchSummaryBlob(raw, { projectId, workspaceUris = [] }) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  let fields = decodeFields(buf);

  const plainUris = normalizeWorkspaceUris(workspaceUris).map((u) => toPlainWorkspaceUri(u));
  fields = spliceWorkspaceFields(fields, 9, plainUris);

  const metaIdx = fields.findIndex((f) => f.fieldNo === 17 && f.wireType === 2);
  const existingMeta = metaIdx >= 0 ? fields[metaIdx].value : Buffer.alloc(0);
  const patchedMeta = patchTrajectoryMetadataBlob(existingMeta, { projectId, workspaceUris: plainUris });

  if (metaIdx >= 0) {
    fields[metaIdx] = { fieldNo: 17, wireType: 2, value: patchedMeta };
  } else {
    const insertAt = fields.findIndex((f) => f.fieldNo > 17);
    const metaEntry = { fieldNo: 17, wireType: 2, value: patchedMeta };
    if (insertAt === -1) fields.push(metaEntry);
    else fields.splice(insertAt, 0, metaEntry);
  }

  const out = encodeFields(fields);
  decodeFields(out);
  return out;
}

export function patchHubSummariesProto(raw, updatesByConversationId) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (buf.length === 0) {
    return { buffer: buf, matchedIds: [], changedCount: 0 };
  }
  const topFields = decodeFields(buf);
  const matchedIds = [];
  let changedCount = 0;

  const updatedTop = topFields.map((entry) => {
    if (entry.fieldNo !== 1 || entry.wireType !== 2) return entry;
    const sub = decodeFields(entry.value);
    const idField = sub.find((f) => f.fieldNo === 1 && f.wireType === 2);
    if (!idField) return entry;
    const cid = idField.value.toString('utf8');
    const patchSpec = updatesByConversationId instanceof Map ? updatesByConversationId.get(cid) : updatesByConversationId?.[cid];
    if (!patchSpec) return entry;

    matchedIds.push(cid);
    const sumIdx = sub.findIndex((f) => f.fieldNo === 2 && f.wireType === 2);
    if (sumIdx === -1) return entry;

    const patchedSum = patchSummaryBlob(sub[sumIdx].value, patchSpec);
    if (Buffer.compare(patchedSum, sub[sumIdx].value) !== 0) {
      changedCount += 1;
    }
    const nextSub = [...sub];
    nextSub[sumIdx] = { fieldNo: 2, wireType: 2, value: patchedSum };
    return { fieldNo: 1, wireType: 2, value: encodeFields(nextSub) };
  });

  const out = encodeFields(updatedTop);
  decodeFields(out);
  return { buffer: out, matchedIds, changedCount };
}

export function extractHubSummaryEntry(raw, conversationId) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (buf.length === 0) return null;
  const topFields = decodeFields(buf);
  for (const entry of topFields) {
    if (entry.fieldNo !== 1 || entry.wireType !== 2) continue;
    const sub = decodeFields(entry.value);
    const idField = sub.find((f) => f.fieldNo === 1 && f.wireType === 2);
    if (!idField || idField.value.toString('utf8') !== conversationId) continue;
    const sumField = sub.find((f) => f.fieldNo === 2 && f.wireType === 2);
    if (!sumField) return { conversationId, info: null };
    return { conversationId, info: extractSummaryInfo(sumField.value) };
  }
  return null;
}
