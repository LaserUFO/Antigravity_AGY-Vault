#!/usr/bin/env node
// Zero-dependency single-file UI bundler (`scripts/build.mjs`).
// Builds `sidecars/launcher_pane/index.html` and `src/ui/console/dist.html` and checks JS syntax via node:vm.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { isMainModule } from '../src/shared/paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

export function bundleZeroDepEsm(entryFile) {
  const visited = new Set();
  const ordered = [];
  let modSeq = 0;
  const nsMap = new Map();

  function resolveImport(fromFile, spec) {
    const base = resolve(dirname(fromFile), spec);
    for (const candidate of [base, `${base}.mjs`, `${base}.js`]) {
      if (existsSync(candidate)) return candidate;
    }
    throw new Error(`Cannot resolve relative import "${spec}" from ${fromFile}`);
  }

  function visit(filePath) {
    const abs = resolve(filePath);
    if (visited.has(abs)) return nsMap.get(abs);
    visited.add(abs);

    let code = normalizeLf(readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
    const nsVar = `__vault_mod_${++modSeq}`;
    const exportedNames = new Set();
    const importBindings = [];

    const importRe = /^\s*import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
    code = code.replace(importRe, (_full, clause, spec) => {
      if (!spec.startsWith('.')) {
        throw new Error(`Non-relative browser import "${spec}" prohibited`);
      }
      const depAbs = resolveImport(abs, spec);
      const depInfo = visit(depAbs);
      const trimmed = clause.trim();
      if (trimmed.startsWith('*')) {
        const m = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
        if (m) importBindings.push(`const ${m[1]} = ${depInfo.nsVar};`);
      } else if (trimmed.startsWith('{')) {
        const inner = trimmed.slice(1, trimmed.lastIndexOf('}')).trim();
        for (const part of inner.split(',')) {
          const p = part.trim();
          if (!p) continue;
          const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(p);
          if (asMatch) importBindings.push(`const ${asMatch[2]} = ${depInfo.nsVar}.${asMatch[1]};`);
          else importBindings.push(`const ${p} = ${depInfo.nsVar}.${p};`);
        }
      } else {
        importBindings.push(`const ${trimmed} = ${depInfo.nsVar}.default;`);
      }
      return '';
    });

    code = code.replace(/^\s*import\s+['"]([^'"]+)['"]\s*;?/gm, (_full, spec) => {
      visit(resolveImport(abs, spec));
      return '';
    });

    code = code.replace(/^\s*export\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm, (_m, kw, id) => {
      exportedNames.add(id);
      return `${kw} ${id}`;
    });

    code = code.replace(/^\s*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm, (_m, kw, id) => {
      exportedNames.add(id);
      return `${kw} ${id}`;
    });

    let hasDefault = false;
    code = code.replace(/^\s*export\s+default\s+/gm, () => {
      hasDefault = true;
      return 'const __vault_default__ = ';
    });

    const aliasPairs = [];
    code = code.replace(/^\s*export\s*\{([^}]*)\}\s*;?/gm, (_m, inner) => {
      for (const part of inner.split(',')) {
        const p = part.trim();
        if (!p) continue;
        const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(p);
        if (asMatch) aliasPairs.push(`${asMatch[2]}: ${asMatch[1]}`);
        else exportedNames.add(p);
      }
      return '';
    });

    const props = [
      ...[...exportedNames].map((n) => `${n}: ${n}`),
      ...aliasPairs,
      ...(hasDefault ? ['default: __vault_default__'] : []),
    ];

    const wrapped = [
      `const ${nsVar} = (function() {`,
      ...importBindings,
      code,
      `return { ${props.join(', ')} };`,
      `})();`,
    ].join('\n');

    const info = { nsVar, exports: exportedNames };
    nsMap.set(abs, info);
    ordered.push(wrapped);
    return info;
  }

  visit(entryFile);
  return normalizeLf(`(function(){\n'use strict';\n${ordered.join('\n\n')}\n})();`);
}

function buildSingleHtml({ srcDir, outPath, vmName }) {
  const tpl = normalizeLf(readFileSync(join(srcDir, 'template.html'), 'utf8'));
  const css = normalizeLf(readFileSync(join(srcDir, 'styles.css'), 'utf8')).replace(/<\/style>/gi, '<\\/style>');
  const js = bundleZeroDepEsm(join(srcDir, 'app.mjs'));
  new vm.Script(js, { filename: vmName });
  const safeJs = js.replace(/<\/script>/gi, '<\\/script>');

  const html = tpl
    .replace('<!-- VAULT_INLINE_STYLE -->', () => `<style>\n${css}\n</style>`)
    .replace('<!-- VAULT_INLINE_SCRIPT -->', () => `<script>\n${safeJs}\n</script>`);

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, normalizeLf(html), 'utf8');
  return { outPath, bytes: Buffer.byteLength(html, 'utf8') };
}

export function buildAllUis() {
  const launcher = buildSingleHtml({
    srcDir: join(repoRoot, 'src', 'ui', 'launcher'),
    outPath: join(repoRoot, 'sidecars', 'launcher_pane', 'index.html'),
    vmName: 'agy-vault-launcher.js',
  });
  const consoleUi = buildSingleHtml({
    srcDir: join(repoRoot, 'src', 'ui', 'console'),
    outPath: join(repoRoot, 'src', 'ui', 'console', 'dist.html'),
    vmName: 'agy-vault-console.js',
  });
  return { launcher, consoleUi };
}

if (isMainModule(import.meta.url)) {
  const out = buildAllUis();
  console.log(`[build] launcher -> ${out.launcher.outPath} (${out.launcher.bytes} bytes)`);
  console.log(`[build] console  -> ${out.consoleUi.outPath} (${out.consoleUi.bytes} bytes)`);
}
