// 5-Layer Strictly Read-Only Local Plugin Conflict Scanner (`src/core/conflicts.mjs`).

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ID } from '../shared/constants.mjs';
import { normalizeSlotKey, resolveAntigravityConfigDir, samePluginName } from '../shared/paths.mjs';
import { parseSkillFrontmatterName, scanActivePlugins } from './scanner.mjs';

export const BUILTIN_SKILL_NAMES = new Set([
  'plugin',
  'agy-customizations',
  'antigravity-guide',
  'antigravity_guide',
  'automation',
  'generative_ui',
  'mcp-app-development',
  'migrate-agent-settings',
  'migrate-workflows',
  'native_swarm',
  'permissioned-github',
  'run-workflow',
  'swarm_monitor',
  'swarm_narrator',
  'swarm_pane',
  'ui-plugin-navigation',
]);

export const BUILTIN_AGENT_NAMES = new Set([
  'self',
  'browser',
  'research',
  'deepagent',
  'review-agent',
  'image-generator',
]);

export const GENERIC_MCP_SERVER_KEYS = new Set([
  'search',
  'db',
  'database',
  'filesystem',
  'fs',
  'fetch',
  'http',
  'git',
  'shell',
  'default',
  'server',
  'mcp',
]);

const SEVERITY_RANK = Object.freeze({ critical: 0, warning: 1, info: 2 });

function scanStandaloneSkillsDir(skillsRoot, scope) {
  const found = [];
  if (!skillsRoot || !existsSync(skillsRoot)) return found;
  try {
    for (const skillDir of readdirSync(skillsRoot).sort()) {
      const skillMd = join(skillsRoot, skillDir, 'SKILL.md');
      if (!existsSync(skillMd)) continue;
      let fmName = null;
      try {
        fmName = parseSkillFrontmatterName(readFileSync(skillMd, 'utf8'));
      } catch {
        fmName = null;
      }
      found.push({ skillName: fmName || skillDir, dir: skillDir, name: fmName || skillDir, scope, path: skillMd });
    }
  } catch {
    /* ignore */
  }
  return found;
}

function scanStandaloneAgentsDir(agentsRoot, scope) {
  const found = [];
  if (!agentsRoot || !existsSync(agentsRoot)) return found;
  try {
    for (const file of readdirSync(agentsRoot).sort()) {
      if (!/\.md$/i.test(file)) continue;
      const full = join(agentsRoot, file);
      try {
        if (!statSync(full).isFile()) continue;
      } catch {
        continue;
      }
      const stem = file.replace(/\.md$/i, '');
      let fmName = null;
      try {
        fmName = parseSkillFrontmatterName(readFileSync(full, 'utf8'));
      } catch {
        fmName = null;
      }
      found.push({ agentName: fmName || stem, dir: stem, name: fmName || stem, scope, path: full });
    }
  } catch {
    /* ignore */
  }
  return found;
}

function deriveSuggestedScopedDir(plugin, existingDirs) {
  const cleanBase = normalizeSlotKey(plugin.name || plugin.dir || 'plugin');
  const candidate = `local--${cleanBase}`;
  if (!existingDirs.has(candidate) && !samePluginName(candidate, PLUGIN_ID)) return candidate;
  let seq = 2;
  while (existingDirs.has(`${candidate}-${seq}`)) seq += 1;
  return `${candidate}-${seq}`;
}

export function scanLocalConflicts({
  scanResult = null,
  configDir = resolveAntigravityConfigDir(),
  pluginsDir = '',
  platform = process.platform,
} = {}) {
  const inv = scanResult || scanActivePlugins({ configDir, pluginsDir });
  const resolvedConfigDir = inv.configDir || resolveAntigravityConfigDir(configDir);
  const allActive = Array.isArray(inv.installed) ? inv.installed : [];
  const existingDirs = new Set(allActive.map((p) => p.dir));
  const userMcpServerNames = inv.userMcpServerNames instanceof Set ? inv.userMcpServerNames : new Set();

  const items = [];

  // Layer 1: duplicate-plugin-name (critical)
  const bySlot = new Map();
  for (const p of allActive) {
    const key = p.slotKey || normalizeSlotKey(p.name || p.dir);
    if (!bySlot.has(key)) bySlot.set(key, []);
    bySlot.get(key).push(p);
  }

  for (const [slotKey, group] of bySlot.entries()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => String(a.dir).localeCompare(String(b.dir)));
    const winner = sorted[0];
    const shadowed = sorted.slice(1);
    const fixableTarget = shadowed.find((s) => !s.isSelf) || sorted.find((s) => !s.isSelf) || null;
    const suggestedDir = fixableTarget ? deriveSuggestedScopedDir(fixableTarget, existingDirs) : '';

    const fixActions = [];
    if (fixableTarget) {
      fixActions.push({
        type: 'park-duplicate',
        targetDir: fixableTarget.dir,
        labelZh: `移入离线库 (${fixableTarget.dir})`,
        labelEn: `Park ${fixableTarget.dir} to Vault`,
      });
      fixActions.push({
        type: 'isolate-rename',
        targetDir: fixableTarget.dir,
        suggestedDir,
        labelZh: `隔离重命名为 ${suggestedDir}`,
        labelEn: `Isolate & rename to ${suggestedDir}`,
      });
    }

    items.push({
      id: `duplicate-plugin-name:${slotKey}`,
      type: 'duplicate-plugin-name',
      severity: 'critical',
      titleZh: `同名插件 "${winner.name}" 冲突 (${group.length} 个副本)`,
      titleEn: `Duplicate plugin name "${winner.name}" (${group.length} copies)`,
      summaryZh: `目录 ${group.map((g) => g.dir).join('、')} 声明了相同插件名 "${winner.name}"，Antigravity 只会加载其中一个并忽略其余副本。`,
      summaryEn: `Directories ${group.map((g) => g.dir).join(', ')} share plugin name "${winner.name}"; Antigravity drops lower-priority duplicates.`,
      detailZh: '可将其中一个移入 AGY Vault 作为同槽位离线变体（随时硬切换），或隔离重命名以双版本共存。',
      detailEn: 'Park one copy into AGY Vault for hard-switching, or isolate-rename it to coexist.',
      winner: { dir: winner.dir, name: winner.name, path: winner.path },
      shadowed: shadowed.map((s) => ({ dir: s.dir, name: s.name, path: s.path })),
      paths: group.map((g) => g.path),
      fixAction: fixActions[0] || null,
      fixActions,
    });
  }

  // Layer 2: windows-symlink-ignored (critical on Windows)
  for (const p of allActive) {
    if (platform !== 'win32' || !p.isSymlink) continue;
    const action = {
      type: 'materialize-symlink',
      targetDir: p.dir,
      labelZh: '转为实体目录',
      labelEn: 'Materialize to real directory',
    };
    items.push({
      id: `windows-symlink-ignored:${p.dir}`,
      type: 'windows-symlink-ignored',
      severity: 'critical',
      titleZh: `符号链接 / Junction "${p.dir}" 在 Windows 下会被忽略`,
      titleEn: `Symlink / NTFS junction "${p.dir}" is skipped on Windows`,
      summaryZh: `插件目录 "${p.dir}" 是符号链接或 NTFS Junction，Windows 版 Antigravity 不会加载此类目录。`,
      summaryEn: `Plugin directory "${p.dir}" is a symlink or NTFS junction ignored by Antigravity on Windows.`,
      detailZh: '点击“转为实体目录”将内容实体复制到 plugins/ 下，且不会删除原始链接目标。',
      detailEn: 'Convert the link into a real directory copy while leaving the target folder intact.',
      winner: null,
      shadowed: [{ dir: p.dir, name: p.name, path: p.path }],
      paths: p.realPath && p.realPath !== p.path ? [p.path, p.realPath] : [p.path],
      fixAction: action,
      fixActions: [action],
    });
  }

  // Layer 3: mcp-collision
  const mcpByFullName = new Map();
  const userMcpPath = join(resolvedConfigDir, 'mcp_config.json');
  for (const p of allActive) {
    const keys = Array.isArray(p.mcpServerKeys) ? p.mcpServerKeys : [];
    const pluginMcpPath = join(p.path, 'mcp_config.json');
    for (const rawKey of keys) {
      const fullName = `${p.name}_${rawKey}`;
      if (!mcpByFullName.has(fullName)) mcpByFullName.set(fullName, []);
      mcpByFullName.get(fullName).push({ plugin: p, rawKey, fullName, path: pluginMcpPath });

      if (userMcpServerNames.has(fullName)) {
        items.push({
          id: `mcp-collision:user-exact:${p.dir}:${fullName}`,
          type: 'mcp-collision',
          severity: 'critical',
          titleZh: `MCP 服务名 "${fullName}" 与用户全局 mcp_config.json 冲突`,
          titleEn: `MCP server "${fullName}" collides with user mcp_config.json`,
          summaryZh: `插件 "${p.dir}" 的 MCP 服务 "${fullName}" 与用户全局配置重名。`,
          summaryEn: `Plugin "${p.dir}" MCP server "${fullName}" collides with user mcp_config.json.`,
          detailZh: '重复服务名可能导致工具路由异常或其中一方无法挂载。',
          detailEn: 'Duplicate MCP server names may break tool routing.',
          paths: [userMcpPath, pluginMcpPath],
          fixAction: null,
          fixActions: [],
        });
      } else if (userMcpServerNames.has(rawKey)) {
        items.push({
          id: `mcp-collision:user-bare:${p.dir}:${rawKey}`,
          type: 'mcp-collision',
          severity: 'warning',
          titleZh: `MCP 服务键 "${rawKey}" 与用户全局 mcp_config.json 裸名重叠`,
          titleEn: `MCP key "${rawKey}" overlaps with user mcp_config.json`,
          summaryZh: `插件 "${p.dir}" 使用的 MCP 键 "${rawKey}" 在用户全局配置中也存在。`,
          summaryEn: `Plugin "${p.dir}" uses MCP key "${rawKey}" also present in user mcp_config.json.`,
          detailZh: '可能造成模型在相近工具间混淆。',
          detailEn: 'Overlapping bare MCP names may cause tool ambiguity.',
          paths: [userMcpPath, pluginMcpPath],
          fixAction: null,
          fixActions: [],
        });
      }

      if (GENERIC_MCP_SERVER_KEYS.has(String(rawKey).toLowerCase())) {
        items.push({
          id: `mcp-collision:generic:${p.dir}:${rawKey}`,
          type: 'mcp-collision',
          severity: 'warning',
          titleZh: `插件 "${p.dir}" 使用通用 MCP 键名 "${rawKey}"`,
          titleEn: `Plugin "${p.dir}" uses generic MCP key "${rawKey}"`,
          summaryZh: `"${rawKey}" 属于通用服务键名，建议使用更具体的插件前缀键名。`,
          summaryEn: `"${rawKey}" is a generic MCP key; a more specific key is recommended.`,
          detailZh: `当前完整挂载名为 "${fullName}"。`,
          detailEn: `Mounted as "${fullName}".`,
          paths: [pluginMcpPath],
          fixAction: null,
          fixActions: [],
        });
      }
    }
  }

  for (const [fullName, entries] of mcpByFullName.entries()) {
    if (entries.length < 2) continue;
    items.push({
      id: `mcp-collision:duplicate:${fullName}`,
      type: 'mcp-collision',
      severity: 'critical',
      titleZh: `重复的 MCP 服务名 "${fullName}"`,
      titleEn: `Duplicate MCP server "${fullName}"`,
      summaryZh: `多个已激活插件声明了相同的 MCP 服务名 "${fullName}"：${entries.map((e) => e.plugin.dir).join('、')}。`,
      summaryEn: `Multiple active plugins register "${fullName}": ${entries.map((e) => e.plugin.dir).join(', ')}.`,
      detailZh: '停用或移入离线库其中一个插件即可消除冲突。',
      detailEn: 'Park or disable one of the conflicting plugins.',
      paths: entries.map((e) => e.path),
      fixAction: null,
      fixActions: [],
    });
  }

  // Layer 4: skill-shadowing & agent-shadowing (warning)
  const skillOwners = new Map();
  const addSkillClaim = (skillName, claim) => {
    const key = String(skillName || '').trim();
    if (!key) return;
    if (!skillOwners.has(key)) skillOwners.set(key, []);
    skillOwners.get(key).push(claim);
  };
  for (const p of allActive) {
    for (const sk of p.skills || []) {
      addSkillClaim(sk.name, { dir: p.dir, scope: 'global', path: sk.path });
    }
  }
  for (const sk of scanStandaloneSkillsDir(join(resolvedConfigDir, 'skills'), 'user-global')) {
    addSkillClaim(sk.skillName, { dir: sk.dir, scope: 'user-global', path: sk.path });
  }
  for (const [skillName, claims] of skillOwners.entries()) {
    if (BUILTIN_SKILL_NAMES.has(skillName)) {
      claims.push({ dir: 'builtin', scope: 'builtin', path: `builtin://skills/${skillName}` });
    }
    if (claims.length < 2) continue;
    items.push({
      id: `skill-shadowing:${skillName}`,
      type: 'skill-shadowing',
      severity: 'warning',
      titleZh: `Skill "${skillName}" 存在重名覆盖`,
      titleEn: `Skill "${skillName}" is shadowed`,
      summaryZh: `多个来源定义了同名 Skill "${skillName}"：${claims.map((c) => `${c.dir}(${c.scope})`).join('、')}。`,
      summaryEn: `Multiple sources define skill "${skillName}": ${claims.map((c) => `${c.dir}(${c.scope})`).join(', ')}.`,
      detailZh: '高优先级来源会覆盖低优先级来源的 Skill。',
      detailEn: 'Higher-precedence skill shadows lower-precedence definitions.',
      paths: claims.map((c) => c.path),
      fixAction: null,
      fixActions: [],
    });
  }

  const agentOwners = new Map();
  const addAgentClaim = (agentName, claim) => {
    const key = String(agentName || '').trim();
    if (!key) return;
    if (!agentOwners.has(key)) agentOwners.set(key, []);
    agentOwners.get(key).push(claim);
  };
  for (const p of allActive) {
    for (const ag of p.agentEntries || []) {
      addAgentClaim(ag.name, { dir: p.dir, scope: 'global', path: ag.path });
    }
  }
  for (const ag of scanStandaloneAgentsDir(join(resolvedConfigDir, 'agents'), 'user-global')) {
    addAgentClaim(ag.agentName, { dir: ag.dir, scope: 'user-global', path: ag.path });
  }
  for (const [agentName, claims] of agentOwners.entries()) {
    if (BUILTIN_AGENT_NAMES.has(agentName)) {
      claims.push({ dir: 'builtin', scope: 'builtin', path: `builtin://agents/${agentName}` });
    }
    if (claims.length < 2) continue;
    items.push({
      id: `agent-shadowing:${agentName}`,
      type: 'agent-shadowing',
      severity: 'warning',
      titleZh: `Subagent "${agentName}" 存在重名覆盖`,
      titleEn: `Subagent "${agentName}" collides`,
      summaryZh: `多个来源定义了同名 Subagent "${agentName}"：${claims.map((c) => `${c.dir}(${c.scope})`).join('、')}。`,
      summaryEn: `Multiple sources define subagent "${agentName}": ${claims.map((c) => `${c.dir}(${c.scope})`).join(', ')}.`,
      detailZh: '建议停泊多余插件以避免子代理名称冲突。',
      detailEn: 'Park one plugin to prevent subagent shadowing.',
      paths: claims.map((c) => c.path),
      fixAction: null,
      fixActions: [],
    });
  }

  // Layer 5: host-enhancement-overlap
  const asarPlugins = allActive.filter((p) => (p.capabilities?.hostEnhancementKind || []).includes('app-asar'));
  const cdpPlugins = allActive.filter((p) => (p.capabilities?.hostEnhancementKind || []).includes('cdp'));

  if (asarPlugins.length >= 2) {
    items.push({
      id: 'host-enhancement-overlap:app-asar',
      type: 'host-enhancement-overlap',
      severity: 'warning',
      titleZh: `多个已激活插件涉及宿主补丁修改`,
      titleEn: 'Multiple active plugins apply host file patches',
      summaryZh: `检测到 ${asarPlugins.map((p) => p.dir).join('、')} 同时包含客户端文件补丁，可能互相覆盖。`,
      summaryEn: `${asarPlugins.map((p) => p.dir).join(', ')} all modify host files and may conflict.`,
      detailZh: '建议仅保留一个同类插件在 plugins/ 中激活，其余移入离线库。',
      detailEn: 'Keep only one active and park the others in AGY Vault.',
      paths: asarPlugins.map((p) => p.path),
      fixAction: null,
      fixActions: [],
    });
  }

  if (cdpPlugins.length >= 2) {
    items.push({
      id: 'host-enhancement-overlap:cdp',
      type: 'host-enhancement-overlap',
      severity: 'info',
      titleZh: '多个已激活插件同时使用 CDP 界面增强',
      titleEn: 'Multiple active plugins use CDP UI enhancements',
      summaryZh: `检测到 ${cdpPlugins.map((p) => p.dir).join('、')} 同时注入 CDP 脚本，可能出现样式或挂件叠加。`,
      summaryEn: `${cdpPlugins.map((p) => p.dir).join(', ')} all use CDP UI enhancements.`,
      detailZh: '如发现界面叠加异常，可将其中一个移入离线库。',
      detailEn: 'Park one plugin if visual overlays conflict.',
      paths: cdpPlugins.map((p) => p.path),
      fixAction: null,
      fixActions: [],
    });
  }

  items.sort((a, b) => {
    const r = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    return r !== 0 ? r : String(a.id).localeCompare(String(b.id));
  });

  const critical = items.filter((i) => i.severity === 'critical').length;
  const warning = items.filter((i) => i.severity === 'warning').length;
  const info = items.filter((i) => i.severity === 'info').length;

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    summary: {
      total: items.length,
      critical,
      warning,
      info,
    },
    items,
  };
}
