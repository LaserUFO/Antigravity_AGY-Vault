// Win32 Credential Manager Bridge (`src/core/wincred.mjs`).
// Strict target whitelist: ONLY `antigravity.byok:gemini_api_key` and `agy-vault.byok.slot:<slotId>`.
// All secret blobs stay inside Windows Credential Manager; Node/UI only ever receive non-secret metadata
// (last2 mask, byteLength, SHA-256 fingerprint).

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BYOK_ACTIVE_CRED_PERSIST,
  BYOK_ACTIVE_CRED_TARGET,
  BYOK_ACTIVE_CRED_TYPE,
  BYOK_ACTIVE_CRED_USER,
  BYOK_SLOT_CRED_PREFIX,
} from '../shared/constants.mjs';
import { resolveRuntimeDir } from '../shared/paths.mjs';

const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function isValidSlotId(slotId) {
  return typeof slotId === 'string' && SLOT_ID_RE.test(slotId);
}

export function slotIdToTarget(slotId) {
  if (!isValidSlotId(slotId)) {
    throw new Error(`ERR_INVALID_SLOT_ID: 非法槽位标识 "${slotId}"`);
  }
  return `${BYOK_SLOT_CRED_PREFIX}${slotId}`;
}

export function targetToSlotId(target) {
  if (typeof target !== 'string' || !target.startsWith(BYOK_SLOT_CRED_PREFIX)) return null;
  const id = target.slice(BYOK_SLOT_CRED_PREFIX.length);
  return isValidSlotId(id) ? id : null;
}

export function isAllowedCredTarget(target) {
  if (typeof target !== 'string') return false;
  if (target === BYOK_ACTIVE_CRED_TARGET) return true;
  return targetToSlotId(target) !== null;
}

export function assertAllowedCredTarget(target) {
  if (!isAllowedCredTarget(target)) {
    throw new Error(`ERR_FORBIDDEN_CRED_TARGET: 禁止访问非白名单凭据条目 "${target}"`);
  }
}

const CSHARP_WINCRED_SOURCE = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

public class AgyByokCredMeta {
  public bool Exists;
  public string TargetName;
  public string UserName;
  public uint Type;
  public uint Persist;
  public int ByteLength;
  public string Last2;
  public string Sha256;
  public string Sha256Prefix;
  public bool Deleted;
}

public static class AgyByokWinCred {
  private const string ActiveTarget = "${BYOK_ACTIVE_CRED_TARGET}";
  private const string SlotPrefix = "${BYOK_SLOT_CRED_PREFIX}";
  private const uint CredTypeGeneric = 1;
  private const int ErrorNotFound = 1168;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credPtr);

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL userCredential, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredEnumerateW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredEnumerate(string filter, uint flags, out uint count, out IntPtr pCredentials);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern void CredFree(IntPtr buffer);

  private static bool IsValidSlotId(string id) {
    if (string.IsNullOrEmpty(id) || id.Length > 48) return false;
    char c0 = id[0];
    if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= '0' && c0 <= '9'))) return false;
    for (int i = 0; i < id.Length; i++) {
      char c = id[i];
      bool ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
      if (!ok) return false;
    }
    return true;
  }

  private static void AssertAllowed(string target) {
    if (string.IsNullOrEmpty(target)) throw new UnauthorizedAccessException("ERR_FORBIDDEN_CRED_TARGET: empty");
    if (string.Equals(target, ActiveTarget, StringComparison.Ordinal)) return;
    if (target.StartsWith(SlotPrefix, StringComparison.Ordinal)) {
      string id = target.Substring(SlotPrefix.Length);
      if (IsValidSlotId(id)) return;
    }
    throw new UnauthorizedAccessException("ERR_FORBIDDEN_CRED_TARGET: " + target);
  }

  private static string ComputeSha256(byte[] buf) {
    using (var sha = SHA256.Create()) {
      byte[] hash = sha.ComputeHash(buf ?? new byte[0]);
      var sb = new StringBuilder(hash.Length * 2);
      for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
      return sb.ToString();
    }
  }

  private static string ComputeLast2(byte[] buf) {
    if (buf == null || buf.Length == 0) return "";
    int zeroOdd = 0;
    for (int i = 1; i < buf.Length; i += 2) {
      if (buf[i] == 0) zeroOdd++;
    }
    bool looksUtf16Le = (buf.Length >= 4 && buf.Length % 2 == 0 && zeroOdd >= (buf.Length / 2) - 1);
    string decoded = looksUtf16Le ? Encoding.Unicode.GetString(buf) : Encoding.UTF8.GetString(buf);
    decoded = decoded.Trim('\\0', '\\r', '\\n', ' ', '\\t');
    if (decoded.Length < 4) return "";
    char a = decoded[decoded.Length - 2];
    char b = decoded[decoded.Length - 1];
    if (a < 33 || a > 126 || b < 33 || b > 126) return "";
    return new string(new char[] { a, b });
  }

  private static AgyByokCredMeta BuildMeta(string target, CREDENTIAL c, byte[] buf) {
    string sha = ComputeSha256(buf);
    return new AgyByokCredMeta {
      Exists = true,
      TargetName = c.TargetName ?? target,
      UserName = c.UserName ?? "",
      Type = c.Type,
      Persist = c.Persist,
      ByteLength = buf.Length,
      Last2 = ComputeLast2(buf),
      Sha256 = sha,
      Sha256Prefix = sha.Length >= 12 ? sha.Substring(0, 12) : sha,
      Deleted = false
    };
  }

  private static bool ReadRaw(string target, out CREDENTIAL cred, out byte[] blob) {
    AssertAllowed(target);
    cred = new CREDENTIAL();
    blob = null;
    IntPtr ptr;
    if (!CredRead(target, CredTypeGeneric, 0, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == ErrorNotFound) return false;
      throw new InvalidOperationException("ERR_CRED_READ: Win32=" + err);
    }
    try {
      cred = Marshal.PtrToStructure<CREDENTIAL>(ptr);
      int sz = (int)cred.CredentialBlobSize;
      blob = new byte[sz];
      if (sz > 0 && cred.CredentialBlob != IntPtr.Zero) {
        Marshal.Copy(cred.CredentialBlob, blob, 0, sz);
      }
      return true;
    } finally {
      CredFree(ptr);
    }
  }

  private static void WriteRaw(string target, string userName, uint persist, byte[] blob) {
    AssertAllowed(target);
    byte[] data = blob ?? new byte[0];
    IntPtr blobPtr = IntPtr.Zero;
    try {
      if (data.Length > 0) {
        blobPtr = Marshal.AllocCoTaskMem(data.Length);
        Marshal.Copy(data, 0, blobPtr, data.Length);
      }
      var c = new CREDENTIAL {
        Flags = 0,
        Type = CredTypeGeneric,
        TargetName = target,
        Comment = null,
        CredentialBlobSize = (uint)data.Length,
        CredentialBlob = blobPtr,
        Persist = persist > 0 ? persist : 2,
        AttributeCount = 0,
        Attributes = IntPtr.Zero,
        TargetAlias = null,
        UserName = string.IsNullOrEmpty(userName) ? "${BYOK_ACTIVE_CRED_USER}" : userName
      };
      if (!CredWrite(ref c, 0)) {
        int err = Marshal.GetLastWin32Error();
        throw new InvalidOperationException("ERR_CRED_WRITE: Win32=" + err);
      }
    } finally {
      if (blobPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(blobPtr);
    }
  }

  public static AgyByokCredMeta Inspect(string target) {
    CREDENTIAL c;
    byte[] blob;
    if (!ReadRaw(target, out c, out blob)) {
      return new AgyByokCredMeta {
        Exists = false,
        TargetName = target,
        UserName = "",
        Type = CredTypeGeneric,
        Persist = 0,
        ByteLength = 0,
        Last2 = "",
        Sha256 = "",
        Sha256Prefix = "",
        Deleted = false
      };
    }
    return BuildMeta(target, c, blob);
  }

  public static AgyByokCredMeta[] ListSlots() {
    var list = new List<AgyByokCredMeta>();
    uint count;
    IntPtr ptr;
    if (!CredEnumerate(SlotPrefix + "*", 0, out count, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == ErrorNotFound) return list.ToArray();
      throw new InvalidOperationException("ERR_CRED_ENUMERATE: Win32=" + err);
    }
    try {
      for (int i = 0; i < (int)count; i++) {
        IntPtr itemPtr = Marshal.ReadIntPtr(ptr, i * IntPtr.Size);
        var c = Marshal.PtrToStructure<CREDENTIAL>(itemPtr);
        if (string.IsNullOrEmpty(c.TargetName) || !c.TargetName.StartsWith(SlotPrefix, StringComparison.Ordinal)) continue;
        string id = c.TargetName.Substring(SlotPrefix.Length);
        if (!IsValidSlotId(id)) continue;
        int sz = (int)c.CredentialBlobSize;
        byte[] blob = new byte[sz];
        if (sz > 0 && c.CredentialBlob != IntPtr.Zero) {
          Marshal.Copy(c.CredentialBlob, blob, 0, sz);
        }
        list.Add(BuildMeta(c.TargetName, c, blob));
      }
    } finally {
      CredFree(ptr);
    }
    return list.ToArray();
  }

  public static AgyByokCredMeta Copy(string srcTarget, string dstTarget, string userName, uint persist) {
    AssertAllowed(srcTarget);
    AssertAllowed(dstTarget);
    CREDENTIAL srcCred;
    byte[] srcBlob;
    if (!ReadRaw(srcTarget, out srcCred, out srcBlob)) {
      throw new InvalidOperationException("ERR_CRED_NOT_FOUND: " + srcTarget);
    }
    string srcSha = ComputeSha256(srcBlob);
    string resolvedUser = !string.IsNullOrEmpty(userName) ? userName : (srcCred.UserName ?? "${BYOK_ACTIVE_CRED_USER}");
    uint resolvedPersist = persist > 0 ? persist : (srcCred.Persist > 0 ? srcCred.Persist : 2);
    WriteRaw(dstTarget, resolvedUser, resolvedPersist, srcBlob);

    CREDENTIAL verifyCred;
    byte[] verifyBlob;
    if (!ReadRaw(dstTarget, out verifyCred, out verifyBlob)) {
      throw new InvalidOperationException("ERR_CRED_VERIFY_FAILED: written credential could not be read back");
    }
    string verifySha = ComputeSha256(verifyBlob);
    if (!string.Equals(srcSha, verifySha, StringComparison.Ordinal)) {
      throw new InvalidOperationException("ERR_CRED_VERIFY_MISMATCH: SHA-256 verification failed after copy");
    }
    return BuildMeta(dstTarget, verifyCred, verifyBlob);
  }

  public static AgyByokCredMeta WriteUtf8(string target, string userName, uint persist, string secret) {
    AssertAllowed(target);
    if (string.IsNullOrEmpty(secret)) throw new ArgumentException("ERR_EMPTY_SECRET: secret cannot be empty");
    byte[] bytes = new UTF8Encoding(false).GetBytes(secret);
    string expectedSha = ComputeSha256(bytes);
    WriteRaw(target, userName, persist > 0 ? persist : 2, bytes);

    CREDENTIAL verifyCred;
    byte[] verifyBlob;
    if (!ReadRaw(target, out verifyCred, out verifyBlob)) {
      throw new InvalidOperationException("ERR_CRED_VERIFY_FAILED: written secret could not be read back");
    }
    string verifySha = ComputeSha256(verifyBlob);
    if (!string.Equals(expectedSha, verifySha, StringComparison.Ordinal)) {
      throw new InvalidOperationException("ERR_CRED_VERIFY_MISMATCH: SHA-256 verification failed after write");
    }
    return BuildMeta(target, verifyCred, verifyBlob);
  }

  public static AgyByokCredMeta Delete(string target) {
    AssertAllowed(target);
    bool deleted = CredDelete(target, CredTypeGeneric, 0);
    if (!deleted) {
      int err = Marshal.GetLastWin32Error();
      if (err != ErrorNotFound) {
        throw new InvalidOperationException("ERR_CRED_DELETE: Win32=" + err);
      }
    }
    return new AgyByokCredMeta {
      Exists = false,
      TargetName = target,
      UserName = "",
      Type = CredTypeGeneric,
      Persist = 0,
      ByteLength = 0,
      Last2 = "",
      Sha256 = "",
      Sha256Prefix = "",
      Deleted = deleted
    };
  }
}
`;

const CSHARP_HASH = createHash('sha256').update(CSHARP_WINCRED_SOURCE).digest('hex').slice(0, 12);

function buildPsRunnerScript(dllCachePath) {
  const escapedDll = String(dllCachePath || '').replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$cs = @'
${CSHARP_WINCRED_SOURCE}
'@
$dllPath = '${escapedDll}'
if (-not ([System.Management.Automation.PSTypeName]'AgyByokWinCred').Type) {
  $loaded = $false
  if ($dllPath -and (Test-Path -LiteralPath $dllPath)) {
    try {
      Add-Type -Path $dllPath -ErrorAction Stop
      $loaded = $true
    } catch { $loaded = $false }
  }
  if (-not $loaded) {
    if ($dllPath) {
      try {
        $dir = Split-Path -Parent $dllPath
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $tmpDll = "$dllPath.$([Guid]::NewGuid().ToString('N')).tmp.dll"
        Add-Type -TypeDefinition $cs -OutputAssembly $tmpDll -OutputType Library -ErrorAction Stop
        try { Move-Item -LiteralPath $tmpDll -Destination $dllPath -Force -ErrorAction Stop } catch { Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $dllPath) {
          Add-Type -Path $dllPath -ErrorAction Stop
          $loaded = $true
        }
      } catch { $loaded = $false }
    }
    if (-not $loaded) {
      Add-Type -TypeDefinition $cs -ErrorAction Stop
    }
  }
}

$raw = [Console]::In.ReadToEnd()
if (-not $raw -or -not $raw.Trim()) { throw 'ERR_EMPTY_STDIN' }
$req = $raw | ConvertFrom-Json
$action = [string]$req.action

function Convert-Meta($m) {
  if ($null -eq $m) { return $null }
  return [ordered]@{
    exists = [bool]$m.Exists
    targetName = [string]$m.TargetName
    userName = [string]$m.UserName
    type = [int]$m.Type
    persist = [int]$m.Persist
    byteLength = [int]$m.ByteLength
    last2 = [string]$m.Last2
    sha256 = [string]$m.Sha256
    sha256Prefix = [string]$m.Sha256Prefix
    deleted = [bool]$m.Deleted
  }
}

switch ($action) {
  'inspect_all' {
    $active = Convert-Meta ([AgyByokWinCred]::Inspect('${BYOK_ACTIVE_CRED_TARGET}'))
    $rawSlots = [AgyByokWinCred]::ListSlots()
    $slotList = New-Object System.Collections.ArrayList
    foreach ($s in $rawSlots) { [void]$slotList.Add((Convert-Meta $s)) }
    $out = [ordered]@{ ok = $true; active = $active; slots = @($slotList) }
    Write-Output ($out | ConvertTo-Json -Compress -Depth 6)
  }
  'inspect' {
    $m = Convert-Meta ([AgyByokWinCred]::Inspect([string]$req.target))
    $out = [ordered]@{ ok = $true; cred = $m }
    Write-Output ($out | ConvertTo-Json -Compress -Depth 5)
  }
  'copy' {
    $u = if ($req.userName) { [string]$req.userName } else { '' }
    $p = if ($req.persist) { [uint32]$req.persist } else { [uint32]0 }
    $m = Convert-Meta ([AgyByokWinCred]::Copy([string]$req.srcTarget, [string]$req.dstTarget, $u, $p))
    $out = [ordered]@{ ok = $true; cred = $m }
    Write-Output ($out | ConvertTo-Json -Compress -Depth 5)
  }
  'write' {
    $u = if ($req.userName) { [string]$req.userName } else { '${BYOK_ACTIVE_CRED_USER}' }
    $p = if ($req.persist) { [uint32]$req.persist } else { [uint32]2 }
    $m = Convert-Meta ([AgyByokWinCred]::WriteUtf8([string]$req.target, $u, $p, [string]$req.secret))
    $out = [ordered]@{ ok = $true; cred = $m }
    Write-Output ($out | ConvertTo-Json -Compress -Depth 5)
  }
  'delete' {
    $m = Convert-Meta ([AgyByokWinCred]::Delete([string]$req.target))
    $out = [ordered]@{ ok = $true; cred = $m }
    Write-Output ($out | ConvertTo-Json -Compress -Depth 5)
  }
  default {
    throw "ERR_UNKNOWN_ACTION: $action"
  }
}
`.trim();
}

function ensurePsRunnerFile(psScriptPath, dllCachePath) {
  if (existsSync(psScriptPath)) return psScriptPath;
  mkdirSync(dirname(psScriptPath), { recursive: true });
  const script = buildPsRunnerScript(dllCachePath);
  const tmp = `${psScriptPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `\uFEFF${script}\r\n`, 'utf8');
    renameSync(tmp, psScriptPath);
  } finally {
    rmSync(tmp, { force: true });
  }
  return psScriptPath;
}

function runPsAction(payload, { psScriptPath, dllCachePath = '', timeoutMs = 15_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const file = ensurePsRunnerFile(psScriptPath, dllCachePath);
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );

    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      rejectPromise(new Error('ERR_WINCRED_TIMEOUT: 访问 Windows 凭据管理器超时'));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error(`ERR_WINCRED_SPAWN: ${err?.message || String(err)}`));
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code !== 0) {
        const cleanErr = stderr.split(/\r?\n/).filter(Boolean).slice(0, 3).join(' | ') || `exit code ${code}`;
        rejectPromise(new Error(`ERR_WINCRED_FAILED: ${cleanErr}`));
        return;
      }
      try {
        const lastLine = stdout.split(/\r?\n/).filter(Boolean).at(-1) || '{}';
        const parsed = JSON.parse(lastLine);
        resolvePromise(parsed);
      } catch (err) {
        rejectPromise(new Error(`ERR_WINCRED_PARSE: ${err?.message || String(err)}`));
      }
    });

    child.stdin.end(Buffer.from(JSON.stringify(payload), 'utf8'));
  });
}

function normalizeMeta(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      exists: false,
      targetName: '',
      userName: '',
      type: BYOK_ACTIVE_CRED_TYPE,
      persist: 0,
      byteLength: 0,
      last2: '',
      sha256: '',
      sha256Prefix: '',
      deleted: false,
    };
  }
  return {
    exists: Boolean(raw.exists),
    targetName: String(raw.targetName || ''),
    userName: String(raw.userName || ''),
    type: Number(raw.type || BYOK_ACTIVE_CRED_TYPE),
    persist: Number(raw.persist || 0),
    byteLength: Number(raw.byteLength || 0),
    last2: String(raw.last2 || ''),
    sha256: String(raw.sha256 || ''),
    sha256Prefix: String(raw.sha256Prefix || ''),
    deleted: Boolean(raw.deleted),
  };
}

export function createWinCredStore({ controlDir = '', platform = process.platform } = {}) {
  const runtimeDir = platform === 'win32' ? resolveRuntimeDir(controlDir || undefined) : '';
  const dllCachePath = runtimeDir ? join(runtimeDir, `wincred-helper-${CSHARP_HASH}.dll`) : '';
  const psScriptPath = runtimeDir ? join(runtimeDir, `wincred-runner-${CSHARP_HASH}.ps1`) : '';
  const psOpts = { psScriptPath, dllCachePath };

  function ensureSupported() {
    if (platform !== 'win32') {
      throw new Error('ERR_PLATFORM_UNSUPPORTED: Windows 凭据管理器桥接仅支持 Windows 平台');
    }
  }

  return {
    isSupported() {
      return platform === 'win32';
    },

    async inspectAll() {
      ensureSupported();
      const res = await runPsAction({ action: 'inspect_all' }, psOpts);
      const rawSlots = Array.isArray(res.slots) ? res.slots : res.slots ? [res.slots] : [];
      return {
        active: normalizeMeta(res.active),
        slots: rawSlots.map(normalizeMeta),
      };
    },

    async inspectTarget(targetName) {
      ensureSupported();
      assertAllowedCredTarget(targetName);
      const res = await runPsAction({ action: 'inspect', target: targetName }, psOpts);
      return normalizeMeta(res.cred);
    },

    async copyTarget(srcTarget, dstTarget, { userName = '', persist = BYOK_ACTIVE_CRED_PERSIST } = {}) {
      ensureSupported();
      assertAllowedCredTarget(srcTarget);
      assertAllowedCredTarget(dstTarget);
      const res = await runPsAction(
        { action: 'copy', srcTarget, dstTarget, userName, persist },
        psOpts,
      );
      return normalizeMeta(res.cred);
    },

    async writeSecret(targetName, secret, { userName = BYOK_ACTIVE_CRED_USER, persist = BYOK_ACTIVE_CRED_PERSIST } = {}) {
      ensureSupported();
      assertAllowedCredTarget(targetName);
      if (typeof secret !== 'string' || !secret) {
        throw new Error('ERR_EMPTY_SECRET: API Key 不能为空');
      }
      const res = await runPsAction(
        { action: 'write', target: targetName, userName, persist, secret },
        psOpts,
      );
      return normalizeMeta(res.cred);
    },

    async deleteTarget(targetName) {
      ensureSupported();
      assertAllowedCredTarget(targetName);
      const res = await runPsAction({ action: 'delete', target: targetName }, psOpts);
      return normalizeMeta(res.cred);
    },
  };
}
