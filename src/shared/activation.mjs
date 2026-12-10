// Activation & Restart Requirement Classifier (`src/shared/activation.mjs`).
// Zero Node built-in imports so this module is safe in both Node backend and browser UI bundles.

const ASAR_LABEL = `${'app'}.${'asar'}`;
const RELOAD_PANE_BADGES = new Set(['sidecar-ui', 'mcp-stdio', 'mcp-remote', 'lifecycle-hooks']);

export function classifyActivationRequirement(capabilities = {}, runtime = {}) {
  const cap = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const rt = runtime && typeof runtime === 'object' ? runtime : {};

  const badges = new Set(Array.isArray(cap.badges) ? cap.badges : []);
  const hostKinds = new Set(
    Array.isArray(cap.hostEnhancementKind)
      ? cap.hostEnhancementKind.map((k) => String(k || '').toLowerCase())
      : [],
  );

  const hasAsar = hostKinds.has('app-asar');
  const hasCdp = hostKinds.has('cdp');
  const hasGenericHost = badges.has('host-enhancement') && !hasAsar && !hasCdp;
  const hasRetired = Array.isArray(rt.retiredBinaries) && rt.retiredBinaries.length > 0;
  const locked = Boolean(rt.lockedOnDisable || rt.lockedOnRemove);

  if (hasAsar || hasCdp || hasGenericHost || hasRetired || locked) {
    if (rt.action === 'park' || rt.action === 'disable') {
      return {
        level: 'host-restart',
        badgeZh: '🚀 建议重启',
        badgeEn: '🚀 Restart Recommended',
        reasonZh: hasAsar
          ? `包含 ${ASAR_LABEL} 宿主补丁${locked ? '或存在被占用的文件句柄' : ''}，请按插件文档撤销补丁并重启 Antigravity。`
          : '包含宿主界面增强或存在被占用的文件句柄，建议重启 Antigravity 以彻底释放。',
        reasonEn: hasAsar
          ? `Includes ${ASAR_LABEL} host patch; undo patch if needed and restart Antigravity.`
          : 'Includes host UI enhancement or locked file handles; restart Antigravity to release cleanly.',
      };
    }

    const partsZh = [];
    const partsEn = [];
    if (hasAsar) {
      partsZh.push(`含 ${ASAR_LABEL} 补丁（切换后需按插件文档重新执行补丁脚本并重启）`);
      partsEn.push(`contains ${ASAR_LABEL} patch (re-run setup script and restart Antigravity)`);
    } else if (hasCdp) {
      partsZh.push('含 CDP 界面增强（需重启带调试端口的 Antigravity 生效）');
      partsEn.push('contains CDP UI enhancement (restart Antigravity with debugging port)');
    } else if (hasGenericHost) {
      partsZh.push('含宿主界面增强（需重启 Antigravity 生效）');
      partsEn.push('contains host UI enhancement (restart Antigravity)');
    }
    if (hasRetired || locked) {
      partsZh.push('存在临时退避的锁定二进制文件（重启后自动清理）');
      partsEn.push('locked Windows binaries retired (auto-cleaned after restart)');
    }

    return {
      level: 'host-restart',
      badgeZh: '🚀 需重启生效',
      badgeEn: '🚀 Restart Required',
      reasonZh: partsZh.join('；'),
      reasonEn: partsEn.join('; '),
    };
  }

  const hasSidecar = badges.has('sidecar-ui');
  const hasMcp = badges.has('mcp-stdio') || badges.has('mcp-remote') || (Array.isArray(cap.mcpServers) && cap.mcpServers.length > 0);
  const hasHooks = badges.has('lifecycle-hooks') || (Array.isArray(cap.hookEvents) && cap.hookEvents.length > 0);
  const hasBg = [...badges].some((b) => RELOAD_PANE_BADGES.has(b));

  if (hasBg || hasMcp || hasHooks) {
    const compZh = [];
    const compEn = [];
    if (hasSidecar) {
      compZh.push('Sidebar 侧边栏');
      compEn.push('Sidebar panel');
    }
    if (hasMcp) {
      compZh.push('MCP 服务');
      compEn.push('MCP servers');
    }
    if (hasHooks) {
      compZh.push('生命周期钩子');
      compEn.push('lifecycle hooks');
    }
    return {
      level: 'reload-pane',
      badgeZh: '🔄 需刷新/重开面板',
      badgeEn: '🔄 Reload Pane',
      reasonZh: `包含 ${compZh.join(' / ')}，切换后建议重开侧边栏、刷新 MCP 或重启 Antigravity 以加载新版本。`,
      reasonEn: `Includes ${compEn.join(' / ')}; reopen pane, refresh MCP, or restart Antigravity.`,
    };
  }

  return {
    level: 'instant',
    badgeZh: '⚡ 免重启 · 热加载',
    badgeEn: '⚡ Instant Hot-Reload',
    reasonZh: badges.has('global-rules')
      ? '纯声明式规则与技能，由 Antigravity 文件监听热加载，无需重启。'
      : '纯声明式技能/子代理，无常驻进程，切换后即刻生效。',
    reasonEn: 'Pure declarative skills/rules/agents; hot-reloaded without restarting.',
  };
}
