// Read-only Antigravity Plugin Scanner, Capability Classifier & Fingerprinter (`src/core/scanner.mjs`).

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { classifyActivationRequirement } from '../shared/activation.mjs';
import { PLUGIN_ID, RETIRED_BINARY_RE } from '../shared/constants.mjs';
import { parseJsonc } from '../shared/jsonc.mjs';
import {
  normalizeSlotKey,
  resolveAgyMarketDisabledDir,
  resolveAntigravityConfigDir,
  resolveBuiltinPluginsDir,
  resolvePluginsDir,
  samePluginName,
} from '../shared/paths.mjs';

const HOOK_META_KEYS = new Set(['$schema', 'version', 'description', 'enabled']);
const IGNORED_SCAN_DIRS = new Set(['node_modules', '.git', 'test', 'tests', '__tests__', 'docs', 'site', 'dist']);
const NON_RUNTIME_TEST_FILE_RE = /\.(?:test|spec)\.[a-z0-9]+$/i;
const SCRIPT_EXT_RE = /\.(?:mjs|cjs|js|ts|py|ps1|sh|cmd|bat)$/i;
const MAX_SCRIPT_SCAN_BYTES = 512 * 1024;
const MAX_SCRIPT_SCAN_DEPTH = 4;
const MAX_README_CHARS = 64_000;

// Split regex tokens so static scanners inspecting agy-vault never self-trigger host-enhancement.
const LOCAL_CDP_RE = new RegExp(
  [
    '--remote-' + 'debugging-port',
    'webSocket' + 'DebuggerUrl',
    'DevTools' + 'ActivePort',
    'Runtime\\.' + 'evaluate',
    'Page\\.' + 'addScriptToEvaluateOnNewDocument',
  ].join('|'),
);
const LOCAL_ASAR_RE = new RegExp(
  ['\\bapp\\.' + 'asar\\b', 'asar\\.' + 'extractAll', 'asar\\.' + 'createPackage'].join('|'),
);

const README_CANDIDATES = [
  'README.zh-CN.md',
  'README.zh.md',
  'readme.zh-cn.md',
  'readme.zh.md',
  'README.md',
  'readme.md',
  'README.en.md',
];

export function parseSkillFrontmatterName(mdText) {
  const clean = String(mdText || '').replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(clean);
  if (!m) return null;
  const nameMatch = /^\s*name\s*:\s*([^\r\n#]+)/m.exec(m[1]);
  if (!nameMatch) return null;
  return nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
}

export function parseSkillFrontmatterDescription(mdText) {
  const clean = String(mdText || '').replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(clean);
  if (!m) return '';
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const descMatch = /^\s*description\s*:\s*(.*)$/.exec(lines[i]);
    if (!descMatch) continue;
    const raw = descMatch[1].trim();
    if (/^[|>][+-]?\s*$/.test(raw)) {
      const block = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const line = lines[j];
        if (!line.trim()) {
          block.push('');
          continue;
        }
        if (/^\s+/.test(line)) {
          block.push(line.trim());
        } else {
          break;
        }
      }
      return block.join(' ').replace(/\s+/g, ' ').trim();
    }
    return raw.replace(/^['"]|['"]$/g, '').trim();
  }
  return '';
}

export function isDirectorySymlinkOrJunction(parentDir, dirName) {
  const fullDir = join(parentDir, dirName);
  let lst;
  try {
    lst = lstatSync(fullDir);
  } catch {
    return { isSymlink: false, realPath: fullDir, lstat: null };
  }
  let isSymlink = lst.isSymbolicLink();
  let realPath = resolve(fullDir);
  try {
    const resolvedReal = typeof realpathSync.native === 'function' ? realpathSync.native(fullDir) : realpathSync(fullDir);
    realPath = resolvedReal;
    if (!isSymlink && process.platform === 'win32') {
      const resolvedParent = typeof realpathSync.native === 'function' ? realpathSync.native(parentDir) : realpathSync(parentDir);
      const expected = resolve(join(resolvedParent, dirName)).toLowerCase();
      if (resolve(resolvedReal).toLowerCase() !== expected) {
        isSymlink = true;
      }
    }
  } catch {
    /* broken link */
  }
  return { isSymlink, realPath, lstat: lst };
}

export function readHostConfigReadOnly(configDir = resolveAntigravityConfigDir()) {
  const cfgPath = join(resolve(configDir), 'config.json');
  const enabledByDir = new Map();
  const installedFromByDir = new Map();
  const userMcpServerNames = new Set();

  if (existsSync(cfgPath)) {
    try {
      const parsed = parseJsonc(readFileSync(cfgPath, 'utf8'));
      const pluginsSection = parsed?.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : {};
      for (const [dir, entry] of Object.entries(pluginsSection)) {
        const lowerKey = dir.toLowerCase();
        if (typeof entry === 'boolean') {
          enabledByDir.set(dir, entry);
          if (!enabledByDir.has(lowerKey)) enabledByDir.set(lowerKey, entry);
        } else if (entry && typeof entry === 'object') {
          if (typeof entry.enabled === 'boolean') {
            enabledByDir.set(dir, entry.enabled);
            if (!enabledByDir.has(lowerKey)) enabledByDir.set(lowerKey, entry.enabled);
          }
          if (entry.installedFrom) {
            installedFromByDir.set(dir, entry.installedFrom);
            if (!installedFromByDir.has(lowerKey)) installedFromByDir.set(lowerKey, entry.installedFrom);
          }
        }
      }
    } catch {
      /* ignore unreadable config.json */
    }
  }

  const mcpPath = join(resolve(configDir), 'mcp_config.json');
  const userMcpServerDefs = [];
  if (existsSync(mcpPath)) {
    try {
      const mcp = parseJsonc(readFileSync(mcpPath, 'utf8'));
      const servers = mcp?.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {};
      for (const [key, cfg] of Object.entries(servers)) {
        userMcpServerNames.add(key);
        if (!cfg || typeof cfg !== 'object') continue;
        const isStdio = typeof cfg.command === 'string' && Boolean(cfg.command.trim());
        if (!isStdio) continue;
        userMcpServerDefs.push({
          key,
          command: String(cfg.command || '').trim(),
          args: Array.isArray(cfg.args) ? cfg.args.map((a) => String(a)) : [],
          isStdio: true,
        });
      }
    } catch {
      /* ignore */
    }
  }

  return { enabledByDir, installedFromByDir, userMcpServerNames, userMcpServerDefs };
}

function stripSourceComments(source, filePath = '') {
  const src = String(source || '');
  if (/\.ps1$/i.test(filePath)) return src.replace(/<#[\s\S]*?#>/g, '').replace(/^\s*#.*$/gm, '');
  if (/\.(?:py|sh)$/i.test(filePath)) return src.replace(/^\s*#.*$/gm, '');
  if (/\.(?:cmd|bat)$/i.test(filePath)) return src.replace(/^\s*(?:rem\b|::).*$/gim, '');
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, '');
}

function detectHostEnhancementKinds(fullDir, dirName, manifestName, receipt) {
  const kinds = new Set();
  if (Array.isArray(receipt?.grantedCapabilities?.hostEnhancementKind)) {
    for (const k of receipt.grantedCapabilities.hostEnhancementKind) {
      if (k === 'cdp' || k === 'app-asar') kinds.add(k);
    }
  }
  if (samePluginName(dirName, PLUGIN_ID) || samePluginName(manifestName, PLUGIN_ID)) {
    return [...kinds].sort();
  }
  if (samePluginName(dirName, 'agy-market') || samePluginName(manifestName, 'agy-market')) {
    return [...kinds].sort();
  }

  function walk(curDir, depth) {
    if (depth > MAX_SCRIPT_SCAN_DEPTH || (kinds.has('cdp') && kinds.has('app-asar'))) return;
    let entries;
    try {
      entries = readdirSync(curDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (kinds.has('cdp') && kinds.has('app-asar')) return;
      const full = join(curDir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.toLowerCase())) continue;
        walk(full, depth + 1);
      } else if (st.isFile() && SCRIPT_EXT_RE.test(entry) && !NON_RUNTIME_TEST_FILE_RE.test(entry)) {
        if (st.size > MAX_SCRIPT_SCAN_BYTES) continue;
        try {
          const code = stripSourceComments(readFileSync(full, 'utf8'), entry);
          if (!kinds.has('cdp') && LOCAL_CDP_RE.test(code)) kinds.add('cdp');
          if (!kinds.has('app-asar') && LOCAL_ASAR_RE.test(code)) kinds.add('app-asar');
        } catch {
          /* ignore */
        }
      }
    }
  }

  walk(fullDir, 0);
  return [...kinds].sort();
}

export function scanPluginComponents(fullDir, dirName, manifestName, receipt = null) {
  const skills = [];
  let totalSkillMetaBytes = 0;
  const skillsDir = join(fullDir, 'skills');
  if (existsSync(skillsDir)) {
    try {
      for (const skillDir of readdirSync(skillsDir).sort()) {
        const skillMdPath = join(skillsDir, skillDir, 'SKILL.md');
        if (!existsSync(skillMdPath)) continue;
        let fmName = null;
        let fmDesc = '';
        try {
          const mdText = readFileSync(skillMdPath, 'utf8');
          fmName = parseSkillFrontmatterName(mdText);
          fmDesc = parseSkillFrontmatterDescription(mdText);
        } catch {
          fmName = null;
          fmDesc = '';
        }
        const resolvedName = fmName || skillDir;
        totalSkillMetaBytes += Buffer.byteLength(resolvedName, 'utf8') + Buffer.byteLength(fmDesc, 'utf8');
        skills.push({ dir: skillDir, name: resolvedName, path: skillMdPath });
      }
    } catch {
      /* ignore */
    }
  }

  const agents = [];
  const agentEntries = [];
  const agentsDir = join(fullDir, 'agents');
  if (existsSync(agentsDir)) {
    try {
      for (const file of readdirSync(agentsDir).sort()) {
        if (!/\.md$/i.test(file)) continue;
        const full = join(agentsDir, file);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const stem = file.replace(/\.md$/i, '');
        let fmName = null;
        try {
          fmName = parseSkillFrontmatterName(readFileSync(full, 'utf8'));
        } catch {
          fmName = null;
        }
        const resolvedName = fmName || stem;
        agents.push(resolvedName);
        agentEntries.push({ name: resolvedName, file: stem, path: full });
      }
    } catch {
      /* ignore */
    }
  }

  let hasRules = false;
  let totalRuleBytes = 0;
  const rulesDir = join(fullDir, 'rules');
  if (existsSync(rulesDir)) {
    try {
      for (const file of readdirSync(rulesDir)) {
        if (!/\.md$/i.test(file)) continue;
        try {
          const st = statSync(join(rulesDir, file));
          if (st.isFile()) {
            hasRules = true;
            totalRuleBytes += st.size;
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  let hasSidecarUi = false;
  let sidecarPane = null;
  const sidecarEntries = [];
  const seenSidecarFolders = new Set();
  const inspectSidecarManifest = (sc, scFolder) => {
    if (!sc || typeof sc !== 'object') return;
    hasSidecarUi = true;
    if (scFolder && !seenSidecarFolders.has(scFolder)) {
      seenSidecarFolders.add(scFolder);
      sidecarEntries.push({
        sidecarFolder: scFolder,
        sidecarId: `${dirName}/${scFolder}`,
        command: String(sc.command || ''),
        args: Array.isArray(sc.args) ? sc.args.map((a) => String(a)) : [],
        displayName: String(sc.display_name || ''),
        restartPolicy: String(sc.restart_policy || ''),
      });
    }
    const auxView = (sc?.ui_config?.views || []).find(
      (v) => v && v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
    );
    if (sc?.has_web_ui && auxView && !sidecarPane && scFolder) {
      const rawViewPath = String(auxView.path || '/');
      const viewPathClean = rawViewPath.replace(/^\/+/, '');
      sidecarPane = {
        sidecarFolder: scFolder,
        sidecarId: `${dirName}/${scFolder}`,
        viewPath: rawViewPath,
        title: auxView.title || sc.display_name || manifestName || dirName,
        uri: `sidecar://${dirName}/${scFolder}/${viewPathClean}`,
      };
    }
  };

  const sidecarsDir = join(fullDir, 'sidecars');
  if (existsSync(sidecarsDir)) {
    try {
      for (const scFolder of readdirSync(sidecarsDir).sort()) {
        const scJsonPath = join(sidecarsDir, scFolder, 'sidecar.json');
        if (!existsSync(scJsonPath)) continue;
        try {
          inspectSidecarManifest(parseJsonc(readFileSync(scJsonPath, 'utf8')), scFolder);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  const rootSidecarsPath = join(fullDir, 'sidecars.json');
  if (!sidecarPane && existsSync(rootSidecarsPath)) {
    try {
      const parsed = parseJsonc(readFileSync(rootSidecarsPath, 'utf8'));
      const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sidecars) ? parsed.sidecars : [];
      const absRoot = resolve(fullDir);
      for (const item of entries) {
        if (sidecarPane) break;
        if (typeof item === 'string') {
          const resolved = resolve(absRoot, item.trim());
          if (!resolved.startsWith(absRoot)) continue;
          const scPath = resolved.toLowerCase().endsWith('.json') ? resolved : join(resolved, 'sidecar.json');
          if (!existsSync(scPath)) continue;
          const sc = parseJsonc(readFileSync(scPath, 'utf8'));
          const folderName = basename(dirname(scPath)) || basename(scPath, '.json');
          inspectSidecarManifest(sc, folderName);
        } else if (item && typeof item === 'object' && item.ui_config) {
          const folderName = String(item.sidecarFolder || item.folder || item.id || item.name || '').trim();
          inspectSidecarManifest(item, folderName);
        }
      }
    } catch {
      /* ignore */
    }
  }

  const mcpPath = join(fullDir, 'mcp_config.json');
  const hasMcp = existsSync(mcpPath);
  const mcpServerKeys = [];
  const mcpServers = [];
  const mcpServerDefs = [];
  const mcpRemoteDomains = new Set();
  let hasMcpStdio = false;
  let hasMcpRemote = false;
  if (hasMcp) {
    try {
      const parsed = parseJsonc(readFileSync(mcpPath, 'utf8'));
      const serversObj = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {};
      for (const [serverKey, cfg] of Object.entries(serversObj)) {
        mcpServerKeys.push(serverKey);
        const fullName = manifestName ? `${manifestName}_${serverKey}` : serverKey;
        mcpServers.push(fullName);
        const remoteUrl = cfg?.serverUrl || cfg?.url || cfg?.httpUrl || '';
        const isRemote = typeof remoteUrl === 'string' && /^https?:\/\//i.test(remoteUrl);
        if (isRemote) {
          hasMcpRemote = true;
          try {
            mcpRemoteDomains.add(new URL(remoteUrl).hostname.toLowerCase());
          } catch {
            /* ignore */
          }
        }
        const isStdio = typeof cfg?.command === 'string' && Boolean(cfg.command.trim());
        if (isStdio) {
          hasMcpStdio = true;
        }
        mcpServerDefs.push({
          key: serverKey,
          fullName,
          command: String(cfg?.command || ''),
          args: Array.isArray(cfg?.args) ? cfg.args.map((a) => String(a)) : [],
          isStdio,
          isRemote,
        });
      }
    } catch {
      /* ignore */
    }
  }

  const hooksPath = join(fullDir, 'hooks.json');
  const hasHooks = existsSync(hooksPath);
  const hookEvents = new Set();
  if (hasHooks) {
    try {
      const parsed = parseJsonc(readFileSync(hooksPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [topKey, topVal] of Object.entries(parsed)) {
          if (HOOK_META_KEYS.has(topKey)) continue;
          if (Array.isArray(topVal)) hookEvents.add(topKey);
          else if (topVal && typeof topVal === 'object' && topVal.enabled !== false) {
            for (const [evKey, evVal] of Object.entries(topVal)) {
              if (!HOOK_META_KEYS.has(evKey) && Array.isArray(evVal)) hookEvents.add(evKey);
            }
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  const hostEnhancementKind = detectHostEnhancementKinds(fullDir, dirName, manifestName, receipt);
  const badges = [];
  const hasSkillsOrAgents = skills.length > 0 || agents.length > 0;
  if (
    hasSkillsOrAgents &&
    !hasRules &&
    !hasSidecarUi &&
    !hasMcpStdio &&
    !hasMcpRemote &&
    !hasHooks &&
    hostEnhancementKind.length === 0
  ) {
    badges.push('declarative-only');
  }
  if (hasRules) badges.push('global-rules');
  if (hasSidecarUi) badges.push('sidecar-ui');
  if (hasMcpStdio) badges.push('mcp-stdio');
  if (hasMcpRemote) badges.push('mcp-remote');
  if (hasHooks) badges.push('lifecycle-hooks');
  if (hostEnhancementKind.length > 0 || (receipt?.grantedCapabilities?.badges || []).includes('host-enhancement')) {
    badges.push('host-enhancement');
  }

  return {
    skills,
    agents,
    agentEntries,
    hasMcp,
    mcpServerKeys,
    mcpServerDefs,
    sidecarPane,
    sidecarEntries,
    capabilities: {
      badges: [...new Set(badges)],
      rulesEstimatedTokens: hasRules ? Math.ceil(totalRuleBytes / 4) : 0,
      skillsMetaEstimatedTokens: totalSkillMetaBytes > 0 ? Math.ceil(totalSkillMetaBytes / 4) : 0,
      mcpServers: mcpServers.sort(),
      mcpRemoteDomains: [...mcpRemoteDomains].sort(),
      hookEvents: [...hookEvents].sort(),
      hostEnhancementKind,
    },
  };
}

export function computeDirFingerprint(rootDir, { exactSha256 = false } = {}) {
  if (!rootDir || !existsSync(rootDir)) {
    return { fileCount: 0, totalBytes: 0, latestMtimeMs: 0, quickSig: '', sha256: '' };
  }

  const files = [];
  function walk(curDir, relPrefix) {
    let entries;
    try {
      entries = readdirSync(curDir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (RETIRED_BINARY_RE.test(name)) continue;
      const full = join(curDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full, rel);
      } else if (lst.isFile()) {
        files.push({ rel, full, size: lst.size, mtimeMs: lst.mtimeMs });
      }
    }
  }

  walk(rootDir, '');
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  let totalBytes = 0;
  let latestMtimeMs = 0;
  const quickHash = createHash('sha256');
  const exactHash = exactSha256 ? createHash('sha256') : null;

  for (const f of files) {
    totalBytes += f.size;
    if (f.mtimeMs > latestMtimeMs) latestMtimeMs = f.mtimeMs;
    quickHash.update(`${f.rel}\0${f.size}\0${Math.trunc(f.mtimeMs)}\n`);
    if (exactHash) {
      exactHash.update(`${f.rel}\0${f.size}\0`);
      try {
        exactHash.update(createHash('sha256').update(readFileSync(f.full)).digest());
      } catch {
        exactHash.update('unreadable');
      }
      exactHash.update('\n');
    }
  }

  return {
    fileCount: files.length,
    totalBytes,
    latestMtimeMs,
    quickSig: quickHash.digest('hex').slice(0, 16),
    sha256: exactHash ? exactHash.digest('hex') : '',
  };
}

export function readPluginReadmeExcerpt(pluginDir) {
  for (const name of README_CANDIDATES) {
    const p = join(pluginDir, name);
    if (!existsSync(p)) continue;
    try {
      const content = readFileSync(p, 'utf8').slice(0, MAX_README_CHARS);
      if (content.trim()) return { filename: name, content };
    } catch {
      /* next */
    }
  }
  return { filename: '', content: '' };
}

export function normalizeAuthorDisplay(rawAuthor) {
  if (typeof rawAuthor === 'string') return rawAuthor.trim();
  if (rawAuthor && typeof rawAuthor === 'object' && typeof rawAuthor.name === 'string') return rawAuthor.name.trim();
  return '';
}

export function normalizeRepositoryDisplay(rawRepo) {
  if (typeof rawRepo === 'string') return rawRepo.trim();
  if (rawRepo && typeof rawRepo === 'object' && typeof rawRepo.url === 'string') return rawRepo.url.trim();
  return '';
}

export function inspectSinglePluginDir(fullDir, dirName, { enabledByDir = new Map(), installedFromByDir = new Map(), isSymlink = false, realPath = '' } = {}) {
  const manifestPath = join(fullDir, 'plugin.json');
  if (!existsSync(manifestPath)) return null;

  let manifest = {};
  let manifestError = '';
  try {
    manifest = parseJsonc(readFileSync(manifestPath, 'utf8')) || {};
  } catch (err) {
    manifestError = err?.message || String(err);
  }

  let receipt = null;
  const receiptPath = join(fullDir, '.agy-market-receipt.json');
  if (existsSync(receiptPath)) {
    try {
      receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    } catch {
      receipt = null;
    }
  }

  const name = String(manifest.name || dirName).trim() || dirName;
  const slotKey = normalizeSlotKey(name);
  const displayName = String(manifest.displayName || manifest.display_name || manifest.name || dirName).trim();
  const version = String(manifest.version || receipt?.installedVersion || '0.0.0').trim();
  const description = String(manifest.description || '').trim();
  const author = normalizeAuthorDisplay(manifest.author);
  const repository = normalizeRepositoryDisplay(manifest.repository) || String(receipt?.repositoryUrl || '').trim();
  const homepage = String(manifest.homepage || '').trim();

  const components = scanPluginComponents(fullDir, dirName, name, receipt);
  const activation = classifyActivationRequirement(components.capabilities, {});
  const stats = computeDirFingerprint(fullDir, { exactSha256: false });

  const lowerDir = String(dirName || '').toLowerCase();
  const hostEnabled = enabledByDir.has(dirName)
    ? enabledByDir.get(dirName)
    : enabledByDir.has(lowerDir)
      ? enabledByDir.get(lowerDir)
      : manifest.disabled === true
        ? false
        : true;
  const installedFrom = installedFromByDir.get(dirName) || installedFromByDir.get(lowerDir) || null;
  const origin = samePluginName(dirName, PLUGIN_ID)
    ? 'self'
    : installedFrom?.marketplace
      ? 'official'
      : receipt
        ? 'agy-market'
        : 'local';

  return {
    dir: dirName,
    path: resolve(fullDir),
    realPath: realPath || resolve(fullDir),
    isSymlink: Boolean(isSymlink),
    slotKey,
    name,
    displayName,
    version,
    description,
    author,
    repository,
    homepage,
    hostEnabled,
    manifestDisabled: manifest.disabled === true,
    manifestError,
    origin,
    installedFrom,
    receipt,
    isSelf: samePluginName(dirName, PLUGIN_ID) || samePluginName(name, PLUGIN_ID),
    skills: components.skills,
    agents: components.agents,
    agentEntries: components.agentEntries,
    hasMcp: components.hasMcp,
    mcpServerKeys: components.mcpServerKeys,
    mcpServerDefs: components.mcpServerDefs,
    sidecarPane: components.sidecarPane,
    sidecarEntries: components.sidecarEntries,
    capabilities: components.capabilities,
    activation,
    customizationUri: `customization://${dirName}`,
    stats,
  };
}

export function scanActivePlugins({ configDir = resolveAntigravityConfigDir(), pluginsDir = '' } = {}) {
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const resolvedPluginsDir = resolvePluginsDir(resolvedConfigDir, pluginsDir);
  const hostCfg = readHostConfigReadOnly(resolvedConfigDir);

  const installed = [];
  if (existsSync(resolvedPluginsDir)) {
    let entries = [];
    try {
      entries = readdirSync(resolvedPluginsDir).sort();
    } catch {
      entries = [];
    }
    for (const dirName of entries) {
      if (!dirName || dirName.startsWith('.')) continue;
      const fullDir = join(resolvedPluginsDir, dirName);
      let lst;
      try {
        lst = lstatSync(fullDir);
      } catch {
        continue;
      }
      const linkInfo = isDirectorySymlinkOrJunction(resolvedPluginsDir, dirName);
      let isDir = lst.isDirectory();
      if (!isDir && linkInfo.isSymlink) {
        try {
          isDir = statSync(fullDir).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      const item = inspectSinglePluginDir(fullDir, dirName, {
        enabledByDir: hostCfg.enabledByDir,
        installedFromByDir: hostCfg.installedFromByDir,
        isSymlink: linkInfo.isSymlink,
        realPath: linkInfo.realPath,
      });
      if (item) installed.push(item);
    }
  }

  return {
    configDir: resolvedConfigDir,
    pluginsDir: resolvedPluginsDir,
    userMcpServerNames: hostCfg.userMcpServerNames,
    userMcpServerDefs: hostCfg.userMcpServerDefs,
    installed,
  };
}

export function scanAgyMarketParkedReadOnly(explicitDisabledDir = '') {
  const disabledDir = explicitDisabledDir ? resolve(explicitDisabledDir) : resolveAgyMarketDisabledDir();
  const parked = [];
  if (!existsSync(disabledDir)) return { disabledDir, items: parked };

  let entries = [];
  try {
    entries = readdirSync(disabledDir).sort();
  } catch {
    return { disabledDir, items: parked };
  }

  for (const dirName of entries) {
    if (!dirName || dirName.startsWith('.')) continue;
    const fullDir = join(disabledDir, dirName);
    try {
      if (!statSync(fullDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const item = inspectSinglePluginDir(fullDir, dirName);
    if (item) parked.push(item);
  }
  return { disabledDir, items: parked };
}

export function scanBuiltinPlugins({ builtinPluginsDir = resolveBuiltinPluginsDir(), configDir = resolveAntigravityConfigDir() } = {}) {
  const resolvedBuiltinDir = resolveBuiltinPluginsDir(builtinPluginsDir);
  const resolvedConfigDir = resolveAntigravityConfigDir(configDir);
  const hostCfg = readHostConfigReadOnly(resolvedConfigDir);
  const installed = [];

  if (!existsSync(resolvedBuiltinDir)) {
    return { builtinPluginsDir: resolvedBuiltinDir, installed };
  }

  let entries = [];
  try {
    entries = readdirSync(resolvedBuiltinDir).sort();
  } catch {
    entries = [];
  }

  for (const dirName of entries) {
    if (!dirName || dirName.startsWith('.')) continue;
    const fullDir = join(resolvedBuiltinDir, dirName);
    let st;
    try {
      st = lstatSync(fullDir);
    } catch {
      continue;
    }
    if (!st.isDirectory() && !st.isSymbolicLink()) continue;
    const item = inspectSinglePluginDir(fullDir, dirName, {
      enabledByDir: hostCfg.enabledByDir,
      installedFromByDir: hostCfg.installedFromByDir,
    });
    if (item) {
      item.origin = 'builtin';
      item.isBuiltin = true;
      installed.push(item);
    }
  }

  return { builtinPluginsDir: resolvedBuiltinDir, installed };
}
