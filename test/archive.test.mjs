import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { extractArchiveAuto, extractTarGzSafe, extractZipSafe, locatePluginBundleRoot, packDirectoryToTarGz } from '../src/core/archive.mjs';

test('packDirectoryToTarGz & extractTarGzSafe roundtrip with long CJK paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-arch-'));
  try {
    const src = join(root, 'src-plugin');
    const dst = join(root, 'extracted');
    const longSub = join(src, 'skills', '非常长的中文技能目录名称用于测试PAX扩展头部兼容性_long_segment_1234567890_abcdefghijk');
    mkdirSync(longSub, { recursive: true });
    writeFileSync(join(src, 'plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }), 'utf8');
    writeFileSync(join(longSub, 'SKILL.md'), '# 测试技能\n', 'utf8');

    const tarFile = join(root, 'demo.tar.gz');
    const packed = packDirectoryToTarGz(src, tarFile, { rootPrefix: 'demo-plugin' });
    assert.equal(packed.fileCount, 2);
    assert.ok(packed.sha256.length === 64);

    const ex = extractTarGzSafe(tarFile, dst);
    assert.equal(ex.fileCount, 2);
    const located = locatePluginBundleRoot(dst);
    assert.equal(located, join(dst, 'demo-plugin'));
    assert.equal(
      readFileSync(
        join(located, 'skills', '非常长的中文技能目录名称用于测试PAX扩展头部兼容性_long_segment_1234567890_abcdefghijk', 'SKILL.md'),
        'utf8',
      ),
      '# 测试技能\n',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function buildMaliciousTarGz(entryName, typeFlag = '0') {
  const header = Buffer.alloc(512, 0);
  header.write(entryName, 0, Math.min(100, entryName.length), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write('00000000000\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return gzipSync(Buffer.concat([header, Buffer.alloc(1024, 0)]));
}

test('extractTarGzSafe rejects Zip-Slip traversal and symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-sec-'));
  try {
    assert.throws(() => extractTarGzSafe(buildMaliciousTarGz('../../evil.txt', '0'), join(root, 'out1')), /ERR_TAR_UNSAFE_PATH/);
    assert.throws(() => extractTarGzSafe(buildMaliciousTarGz('bad-link', '2'), join(root, 'out2')), /ERR_TAR_SYMLINK_FORBIDDEN/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function buildZipBuffer(entries) {
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const rawBuf = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const method = e.deflate ? 8 : 0;
    const compBuf = e.deflate ? deflateRawSync(rawBuf) : rawBuf;

    const lfh = Buffer.alloc(30, 0);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46, 0);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(e.versionMadeBy ?? (3 << 8 | 20), 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(e.externalAttr ?? 0, 38);
    cdh.writeUInt32LE(offset, 42);
    cdChunks.push(cdh, nameBuf);

    offset += 30 + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22, 0);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

test('extractZipSafe supports Store & Deflate entries and rejects Zip-Slip & Unix symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-zip-'));
  try {
    const validZip = buildZipBuffer([
      { name: 'my-zip-plugin/plugin.json', data: JSON.stringify({ name: 'zip-demo', version: '1.2.3' }), deflate: false },
      { name: 'my-zip-plugin/skills/中文技能/SKILL.md', data: '# Hello Zip\n'.repeat(20), deflate: true },
    ]);
    const zipFile = join(root, 'valid.zip');
    writeFileSync(zipFile, validZip);
    const outDir = join(root, 'out-valid');
    const res = extractArchiveAuto(zipFile, outDir, 'valid.zip');
    assert.equal(res.fileCount, 2);
    const bundleRoot = locatePluginBundleRoot(outDir);
    assert.equal(bundleRoot, join(outDir, 'my-zip-plugin'));
    assert.ok(readFileSync(join(bundleRoot, 'skills', '中文技能', 'SKILL.md'), 'utf8').includes('# Hello Zip'));

    const traversalZip = buildZipBuffer([{ name: '../../evil.txt', data: 'nope' }]);
    assert.throws(() => extractZipSafe(traversalZip, join(root, 'out-bad1')), /ERR_TAR_UNSAFE_PATH/);

    const symlinkZip = buildZipBuffer([
      { name: 'bad-symlink', data: '/etc/passwd', versionMadeBy: (3 << 8) | 20, externalAttr: (0o120777 << 16) >>> 0 },
    ]);
    assert.throws(() => extractZipSafe(symlinkZip, join(root, 'out-bad2')), /ERR_ARCHIVE_SYMLINK_FORBIDDEN/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
