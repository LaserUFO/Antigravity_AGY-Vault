// Pure-Node POSIX ustar/PAX .tar.gz & Safe ZIP Extractor (`src/core/archive.mjs`).

import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, posix, resolve } from 'node:path';
import { gunzipSync, gzipSync, inflateRawSync } from 'node:zlib';
import { MAX_TARBALL_BYTES, RETIRED_BINARY_RE } from '../shared/constants.mjs';

function writeOctal(buf, start, len, value) {
  const oct = Math.max(0, Math.floor(value)).toString(8);
  const padded = oct.padStart(len - 1, '0').slice(-(len - 1)) + '\0';
  buf.write(padded, start, len, 'ascii');
}

function finalizeTarChecksum(header) {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  const chk = sum.toString(8).padStart(6, '0').slice(-6) + '\0 ';
  header.write(chk, 148, 8, 'ascii');
}

function encodePaxRecord(key, value) {
  const body = `${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  let totalLen = String(bodyBytes + 3).length + 1 + bodyBytes;
  while (String(totalLen).length + 1 + bodyBytes !== totalLen) {
    totalLen = String(totalLen).length + 1 + bodyBytes;
  }
  return Buffer.from(`${totalLen} ${body}`, 'utf8');
}

function buildTarHeader(tarPath, size, mtimeSec, typeFlag = '0') {
  const header = Buffer.alloc(512, 0);
  const pathBytes = Buffer.byteLength(tarPath, 'utf8');

  let namePart = tarPath;
  let prefixPart = '';
  if (pathBytes > 100) {
    const slash = tarPath.lastIndexOf('/', 154);
    if (slash > 0 && Buffer.byteLength(tarPath.slice(0, slash), 'utf8') <= 155 && Buffer.byteLength(tarPath.slice(slash + 1), 'utf8') <= 100) {
      prefixPart = tarPath.slice(0, slash);
      namePart = tarPath.slice(slash + 1);
    }
  }

  header.write(namePart, 0, Math.min(100, Buffer.byteLength(namePart, 'utf8')), 'utf8');
  writeOctal(header, 100, 8, typeFlag === '5' ? 0o755 : 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSec);
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefixPart) {
    header.write(prefixPart, 345, Math.min(155, Buffer.byteLength(prefixPart, 'utf8')), 'utf8');
  }
  finalizeTarChecksum(header);
  return header;
}

function buildPaxHeaderBlocks(paxPath, paxPayload) {
  const paxHeader = buildTarHeader(paxPath, paxPayload.length, 0, 'x');
  const padLen = (512 - (paxPayload.length % 512)) % 512;
  return padLen ? [paxHeader, paxPayload, Buffer.alloc(padLen, 0)] : [paxHeader, paxPayload];
}

export function validateSafeRelPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.length) {
    throw new Error('ERR_TAR_UNSAFE_PATH: Empty archive path');
  }
  if (rawPath.includes('\0')) {
    throw new Error('ERR_TAR_UNSAFE_PATH: NUL byte in archive path');
  }
  const norm = rawPath.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    throw new Error(`ERR_TAR_UNSAFE_PATH: Absolute path "${rawPath}" prohibited`);
  }
  const clean = [];
  for (const seg of norm.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new Error(`ERR_TAR_UNSAFE_PATH: Path traversal "${rawPath}" prohibited`);
    }
    clean.push(seg);
  }
  return clean.join('/');
}

export function packDirectoryToTarGz(srcDir, outTarGzPath, { rootPrefix = '', excludeFilter = null } = {}) {
  const absSrc = resolve(srcDir);
  if (!existsSync(absSrc)) {
    throw new Error(`ERR_PACK_MISSING_SOURCE: Directory does not exist: ${absSrc}`);
  }

  const files = [];
  function walk(curDir, relPrefix) {
    for (const name of readdirSync(curDir).sort()) {
      if (RETIRED_BINARY_RE.test(name)) continue;
      const full = join(curDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (typeof excludeFilter === 'function' && excludeFilter(rel, full)) continue;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) walk(full, rel);
      else if (lst.isFile()) files.push({ rel, full, mtimeSec: Math.floor(lst.mtimeMs / 1000) });
    }
  }
  walk(absSrc, '');

  const chunks = [];
  const cleanPrefix = rootPrefix ? validateSafeRelPath(rootPrefix) : '';

  for (const f of files) {
    const tarPath = cleanPrefix ? `${cleanPrefix}/${f.rel}` : f.rel;
    const data = readFileSync(f.full);
    const needPax = Buffer.byteLength(tarPath, 'utf8') > 100 || /[^\x20-\x7e]/.test(tarPath);
    if (needPax) {
      const paxPayload = encodePaxRecord('path', tarPath);
      const paxName = `PaxHeaders.0/${posix.basename(tarPath)}`.slice(0, 95);
      chunks.push(...buildPaxHeaderBlocks(paxName, paxPayload));
    }
    const headerPath = needPax ? tarPath.slice(0, 95) : tarPath;
    chunks.push(buildTarHeader(headerPath, data.length, f.mtimeSec, '0'));
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }

  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  const gzBuf = gzipSync(tarBuf, { level: 6 });
  const sha256 = createHash('sha256').update(gzBuf).digest('hex');

  if (outTarGzPath) {
    mkdirSync(dirname(outTarGzPath), { recursive: true });
    writeFileSync(outTarGzPath, gzBuf);
  }

  return {
    tarGzPath: outTarGzPath || '',
    buffer: gzBuf,
    sha256,
    bytes: gzBuf.length,
    fileCount: files.length,
  };
}

function readCleanString(buf, start, len) {
  const sub = buf.subarray(start, start + len);
  const nul = sub.indexOf(0);
  return (nul === -1 ? sub : sub.subarray(0, nul)).toString('utf8');
}

function parseTarOctal(buf, start, len) {
  if ((buf[start] & 0x80) !== 0) {
    let val = 0n;
    for (let i = start + 1; i < start + len; i += 1) val = (val << 8n) | BigInt(buf[i]);
    return Number(val);
  }
  const str = readCleanString(buf, start, len).trim();
  if (!str) return 0;
  const parsed = parseInt(str, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`ERR_TAR_CORRUPT: Invalid octal header "${str}"`);
  }
  return parsed;
}

function parsePaxRecords(buf) {
  const attrs = {};
  let offset = 0;
  while (offset < buf.length) {
    const sp = buf.indexOf(0x20, offset);
    if (sp === -1) break;
    const len = parseInt(buf.subarray(offset, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= sp - offset + 1 || offset + len > buf.length) break;
    let end = offset + len;
    if (buf[end - 1] === 0x0a) end -= 1;
    const rec = buf.subarray(sp + 1, end).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq !== -1) attrs[rec.slice(0, eq)] = rec.slice(eq + 1);
    offset += len;
  }
  return attrs;
}

export function extractTarGzSafe(tarGzInput, dstDir) {
  const gzBuf = Buffer.isBuffer(tarGzInput) ? tarGzInput : readFileSync(tarGzInput);
  if (gzBuf.length > MAX_TARBALL_BYTES) {
    throw new Error('ERR_TAR_TOO_LARGE: Archive exceeds 256MB limit');
  }
  const tarBuf = gunzipSync(gzBuf, { maxOutputLength: MAX_TARBALL_BYTES * 2 });
  const absDst = resolve(dstDir);
  mkdirSync(absDst, { recursive: true });

  let offset = 0;
  let globalPax = {};
  let nextPax = {};
  let gnuLongName = '';
  let fileCount = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const rawName = readCleanString(header, 0, 100);
    const rawPrefix = readCleanString(header, 345, 155);
    const typeByte = header[156];
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const rawSize = nextPax.size !== undefined ? Number(nextPax.size) : parseTarOctal(header, 124, 12);
    const dataBlocksSize = Math.ceil(rawSize / 512) * 512;

    if (offset + dataBlocksSize > tarBuf.length) {
      throw new Error('ERR_TAR_CORRUPT: Truncated archive entry');
    }
    const payload = tarBuf.subarray(offset, offset + rawSize);
    offset += dataBlocksSize;

    if (typeFlag === 'x') {
      nextPax = { ...nextPax, ...parsePaxRecords(payload) };
      continue;
    }
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(payload) };
      continue;
    }
    if (typeFlag === 'L') {
      gnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeFlag === 'K') {
      continue;
    }

    const combinedRaw = gnuLongName || nextPax.path || globalPax.path || (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextPax = {};
    gnuLongName = '';

    if (typeFlag === '1' || typeFlag === '2') {
      throw new Error(`ERR_TAR_SYMLINK_FORBIDDEN: Archive contains symlink/hardlink "${combinedRaw}"`);
    }

    const safeRel = validateSafeRelPath(combinedRaw);
    if (!safeRel) continue;
    const outPath = resolve(absDst, ...safeRel.split('/'));
    if (outPath !== absDst && !outPath.startsWith(`${absDst}${process.platform === 'win32' ? '\\' : '/'}`) && !outPath.startsWith(`${absDst}/`) && !outPath.startsWith(`${absDst}\\`)) {
      throw new Error(`ERR_TAR_UNSAFE_PATH: Escapes destination: ${combinedRaw}`);
    }

    if (typeFlag === '5') {
      mkdirSync(outPath, { recursive: true });
    } else if (typeFlag === '0') {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, payload);
      fileCount += 1;
    }
  }

  return { dstDir: absDst, fileCount };
}

export function extractZipSafe(zipInput, dstDir) {
  const zipBuf = Buffer.isBuffer(zipInput) ? zipInput : readFileSync(zipInput);
  if (zipBuf.length > MAX_TARBALL_BYTES) {
    throw new Error('ERR_ZIP_TOO_LARGE: Archive exceeds 256MB limit');
  }
  if (zipBuf.length < 22) {
    throw new Error('ERR_ZIP_CORRUPT: Zip archive too small');
  }

  let eocd = -1;
  const minPos = Math.max(0, zipBuf.length - 65557);
  for (let pos = zipBuf.length - 22; pos >= minPos; pos -= 1) {
    if (
      zipBuf[pos] === 0x50 &&
      zipBuf[pos + 1] === 0x4b &&
      zipBuf[pos + 2] === 0x05 &&
      zipBuf[pos + 3] === 0x06
    ) {
      const commentLen = zipBuf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === zipBuf.length) {
        eocd = pos;
        break;
      }
      if (eocd === -1) eocd = pos;
    }
  }
  if (eocd === -1) {
    throw new Error('ERR_ZIP_CORRUPT: Missing End of Central Directory record');
  }

  const diskEntries = zipBuf.readUInt16LE(eocd + 8);
  const totalEntries = zipBuf.readUInt16LE(eocd + 10);
  const cdSize = zipBuf.readUInt32LE(eocd + 12);
  const cdOffset = zipBuf.readUInt32LE(eocd + 16);

  if (
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error('ERR_ZIP64_UNSUPPORTED: Zip64 archives are not supported');
  }
  if (cdOffset + cdSize > zipBuf.length) {
    throw new Error('ERR_ZIP_CORRUPT: Central Directory out of bounds');
  }

  const absDst = resolve(dstDir);
  mkdirSync(absDst, { recursive: true });

  const maxTotalOutput = MAX_TARBALL_BYTES * 2;
  let totalExtractedBytes = 0;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let fileCount = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdEnd || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ERR_ZIP_CORRUPT: Invalid Central Directory entry header');
    }

    const versionMadeBy = zipBuf.readUInt16LE(cursor + 4);
    const flags = zipBuf.readUInt16LE(cursor + 8);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const externalAttr = zipBuf.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + commentLen > cdEnd) {
      throw new Error('ERR_ZIP_CORRUPT: Truncated Central Directory entry');
    }

    if ((flags & 1) !== 0) {
      throw new Error('ERR_ZIP_ENCRYPTED: Encrypted zip entries are not supported');
    }

    // Check Unix symlink attribute (S_IFMT 0o170000 === S_IFLNK 0o120000 when created on Unix)
    if ((versionMadeBy >>> 8) === 3 && ((externalAttr >>> 16) & 0o170000) === 0o120000) {
      const rawLinkName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
      throw new Error(`ERR_ARCHIVE_SYMLINK_FORBIDDEN: Archive contains symlink "${rawLinkName}"`);
    }

    if (method !== 0 && method !== 8) {
      throw new Error(`ERR_ZIP_UNSUPPORTED_METHOD: Unsupported compression method ${method}`);
    }

    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error('ERR_ZIP64_UNSUPPORTED: Zip64 entry sizes are not supported');
    }

    const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
    const safeRel = validateSafeRelPath(rawName);
    if (!safeRel) continue;

    const outPath = resolve(absDst, ...safeRel.split('/'));
    if (
      outPath !== absDst &&
      !outPath.startsWith(`${absDst}/`) &&
      !outPath.startsWith(`${absDst}\\`)
    ) {
      throw new Error(`ERR_TAR_UNSAFE_PATH: Escapes destination: ${rawName}`);
    }

    if (isDir) {
      mkdirSync(outPath, { recursive: true });
      continue;
    }

    totalExtractedBytes += uncompSize;
    if (totalExtractedBytes > maxTotalOutput) {
      throw new Error('ERR_ZIP_TOO_LARGE: Extracted zip size exceeds 512MB limit');
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ERR_ZIP_CORRUPT: Invalid local file header for "${rawName}"`);
    }

    const lfNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lfExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) {
      throw new Error(`ERR_ZIP_CORRUPT: Truncated compressed data for "${rawName}"`);
    }

    const compBuf = zipBuf.subarray(dataStart, dataEnd);
    const plainBuf =
      method === 0
        ? compBuf
        : inflateRawSync(compBuf, { maxOutputLength: maxTotalOutput });

    if (plainBuf.length !== uncompSize) {
      throw new Error(`ERR_ZIP_CORRUPT: Uncompressed size mismatch for "${rawName}"`);
    }

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, plainBuf);
    fileCount += 1;
  }

  return { dstDir: absDst, fileCount };
}

export function extractArchiveAuto(archivePath, stagingDir, originalFilename = '') {
  const absArchive = resolve(archivePath);
  const nameLower = String(originalFilename || absArchive).toLowerCase();
  mkdirSync(stagingDir, { recursive: true });

  if (nameLower.endsWith('.tar.gz') || nameLower.endsWith('.tgz')) {
    return extractTarGzSafe(absArchive, stagingDir);
  }
  if (nameLower.endsWith('.zip')) {
    return extractZipSafe(absArchive, stagingDir);
  }

  // Fallback to magic bytes (.gz or .zip)
  const head = readFileSync(absArchive).subarray(0, 4);
  if (head[0] === 0x1f && head[1] === 0x8b) {
    return extractTarGzSafe(absArchive, stagingDir);
  }
  if (
    head[0] === 0x50 &&
    head[1] === 0x4b &&
    ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06))
  ) {
    return extractZipSafe(absArchive, stagingDir);
  }
  throw new Error(`ERR_UNSUPPORTED_ARCHIVE: Unsupported archive format "${extname(nameLower) || nameLower}". Use .tar.gz, .tgz, or .zip`);
}

export function locatePluginBundleRoot(extractedDir) {
  const root = resolve(extractedDir);
  if (existsSync(join(root, 'plugin.json')) || existsSync(join(root, '.antigravity-plugin', 'plugin.json'))) {
    return root;
  }
  const entries = readdirSync(root).filter((n) => !n.startsWith('.') && n !== '__MACOSX');
  if (entries.length === 1) {
    const sub = join(root, entries[0]);
    if (statSync(sub).isDirectory()) {
      if (existsSync(join(sub, 'plugin.json')) || existsSync(join(sub, '.antigravity-plugin', 'plugin.json'))) {
        return sub;
      }
    }
  }
  throw new Error('ERR_MISSING_PLUGIN_MANIFEST: Archive does not contain plugin.json at root or single top-level directory');
}
