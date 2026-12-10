import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { scanLocalConflicts } from '../src/core/conflicts.mjs';

function makePlugin(pluginsDir, dirName, { name, skills = [], agents = [], mcp = null, scriptCode = '' } = {}) {
  const dir = join(pluginsDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: name || dirName, version: '1.0.0' }), 'utf8');
  for (const sk of skills) {
    mkdirSync(join(dir, 'skills', sk), { recursive: true });
    writeFileSync(join(dir, 'skills', sk, 'SKILL.md'), `---\nname: ${sk}\n---\n# ${sk}\n`, 'utf8');
  }
  for (const ag of agents) {
    mkdirSync(join(dir, 'agents'), { recursive: true });
    writeFileSync(join(dir, 'agents', `${ag}.md`), `---\nname: ${ag}\n---\n# ${ag}\n`, 'utf8');
  }
  if (mcp) {
    writeFileSync(join(dir, 'mcp_config.json'), JSON.stringify({ mcpServers: mcp }), 'utf8');
  }
  if (scriptCode) {
    writeFileSync(join(dir, 'patch.mjs'), scriptCode, 'utf8');
  }
}

test('5-layer conflict scanner detects duplicates, MCP collisions, skill/agent shadowing, host overlap, and symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-vault-conf-'));
  try {
    const configDir = join(root, 'config');
    const pluginsDir = join(configDir, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });

    // User global mcp_config.json + standalone skill
    writeFileSync(join(configDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { search: { command: 'node' } } }), 'utf8');
    mkdirSync(join(configDir, 'skills', 'shared-sk'), { recursive: true });
    writeFileSync(join(configDir, 'skills', 'shared-sk', 'SKILL.md'), '---\nname: shared-sk\n---\n', 'utf8');

    // Duplicate plugin name across two dirs
    makePlugin(pluginsDir, 'alpha-v1', {
      name: 'alpha',
      skills: ['shared-sk'],
      agents: ['browser'], // shadows builtin
      mcp: { search: { command: 'node' } },
      scriptCode: `const x = "app." + "asar"; const p = "app.asar";`,
    });
    makePlugin(pluginsDir, 'alpha-v2', {
      name: 'alpha',
      scriptCode: `const q = "app.asar";`,
    });

    // Windows junction/symlink test (use junction on win32 so no admin privilege needed)
    const extTarget = join(root, 'external-plugin');
    mkdirSync(extTarget, { recursive: true });
    writeFileSync(join(extTarget, 'plugin.json'), JSON.stringify({ name: 'linked-one', version: '1.0.0' }), 'utf8');
    symlinkSync(extTarget, join(pluginsDir, 'linked-one'), process.platform === 'win32' ? 'junction' : 'dir');

    const report = scanLocalConflicts({ configDir, pluginsDir, platform: 'win32' });
    const types = new Set(report.items.map((i) => i.type));

    assert.ok(types.has('duplicate-plugin-name'));
    assert.ok(types.has('windows-symlink-ignored'));
    assert.ok(types.has('mcp-collision'));
    assert.ok(types.has('skill-shadowing'));
    assert.ok(types.has('agent-shadowing'));
    assert.ok(types.has('host-enhancement-overlap'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
