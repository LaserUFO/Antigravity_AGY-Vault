// Windows retry & mutex file-lock helpers (`src/shared/fs-lock.mjs`).

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { LOCK_ERROR_CODES } from './constants.mjs';

function sleepSync(ms) {
  if (!ms || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* busy fallback */
    }
  }
}

export function withLockRetrySync(fn, { retries = 6, delayMs = 60 } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (!LOCK_ERROR_CODES.has(err?.code) || attempt >= retries) throw err;
      attempt += 1;
      sleepSync(delayMs * attempt);
    }
  }
}

export function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    withLockRetrySync(() => renameSync(tmpPath, filePath));
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

export function writeBufferAtomic(filePath, buf) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, buf);
    withLockRetrySync(() => renameSync(tmpPath, filePath));
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireMutex(lockFilePath, { staleMs = 120_000 } = {}) {
  mkdirSync(dirname(lockFilePath), { recursive: true });

  const tryCreate = () => {
    const payload = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;
    writeFileSync(lockFilePath, payload, { encoding: 'utf8', flag: 'wx' });
  };

  try {
    tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    let stale = false;
    try {
      const info = JSON.parse(readFileSync(lockFilePath, 'utf8'));
      const age = Date.now() - statSync(lockFilePath).mtimeMs;
      if ((info?.pid && !isPidAlive(info.pid)) || age > staleMs) {
        stale = true;
      }
    } catch {
      try {
        stale = Date.now() - statSync(lockFilePath).mtimeMs > staleMs;
      } catch {
        stale = true;
      }
    }
    if (!stale) {
      const busyErr = new Error('ERR_VAULT_BUSY: 另一个维护操作正在进行中，请稍后重试。');
      busyErr.code = 'ERR_VAULT_BUSY';
      throw busyErr;
    }
    rmSync(lockFilePath, { force: true });
    try {
      tryCreate();
    } catch (retryErr) {
      const busyErr = new Error('ERR_VAULT_BUSY: 另一个维护操作正在进行中，请稍后重试。');
      busyErr.code = 'ERR_VAULT_BUSY';
      busyErr.cause = retryErr;
      throw busyErr;
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    rmSync(lockFilePath, { force: true });
  };
}

export async function withAsyncMutex(lockFilePath, fn, { staleMs = 120_000, waitTimeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + waitTimeoutMs;
  let release = null;
  while (!release) {
    try {
      release = acquireMutex(lockFilePath, { staleMs });
    } catch (err) {
      if (err?.code !== 'ERR_VAULT_BUSY' || Date.now() >= deadline) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  try {
    return await fn();
  } finally {
    release();
  }
}
