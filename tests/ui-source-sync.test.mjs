/**
 * UI source mirror + bridge-sync projection contract.
 *
 * Pure `node:test` + `node:assert/strict`; no `child_process` import and no
 * dependency on network or installed packages.
 *
 * Run with:
 *   node --test --test-isolation=none tests/ui-source-sync.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  checkBridgeSync,
  loadManifest,
  normalizeLf,
  projectDualSettings,
  validateCanonicalCoverage,
  validateManifest,
} from '../scripts/sync-bridge-core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_SRC_DIR = path.join(ROOT, 'clients', 'agy-plugin', 'ui', 'src');
const UI_SRC_HTML = path.join(ROOT, 'clients', 'agy-plugin', 'ui', 'cli-sessions.html');
const PEER_UI_SRC_DIR = path.resolve(ROOT, '..', 'dsh-agy-bridge', 'agy-plugin', 'ui', 'src');
const UI_SOURCE_FILES = [
  'bridge-settings.mjs',
  'host-adapter.mjs',
  'main.mjs',
  'styles.css',
  'settings-groups.mjs',
  'settings-main.mjs',
  'settings-client.mjs',
  'panel-preferences.mjs',
  'settings.css',
];

function readUtf8(file) {
  return fs.readFileSync(file, 'utf8');
}

function compileMarkers(list) {
  return (list || []).map((spec) => ({
    id: spec.id,
    regex: new RegExp(spec.pattern, typeof spec.flags === 'string' ? spec.flags : ''),
  }));
}

/** Remove ESM import declarations so vm.Script can parse browser entry code. */
function stripImportDeclarations(source) {
  return source.replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
}

function assertBalancedCssBraces(css) {
  let depth = 0;
  let quote = '';
  let inComment = false;
  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];
    const next = css[index + 1];
    if (inComment) {
      if (char === '*' && next === '/') {
        inComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') {
        index += 1;
      } else if (char === quote) {
        quote = '';
      }
      continue;
    }
    if (char === '/' && next === '*') {
      inComment = true;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    assert.ok(depth >= 0, 'CSS closes more blocks than it opens');
  }
  assert.equal(depth, 0, 'CSS has unclosed blocks');
}

test('UI sources match the product projection after LF normalization and have valid syntax', async () => {
  assert.ok(fs.existsSync(UI_SRC_DIR), 'clients/agy-plugin/ui/src must exist');
  for (const file of UI_SOURCE_FILES) {
    const abs = path.join(UI_SRC_DIR, file);
    assert.ok(fs.existsSync(abs), `missing UI source: ${file}`);
    const stat = fs.statSync(abs);
    assert.equal(stat.isFile(), true, `UI source is not a regular file: ${file}`);
    const bytes = fs.readFileSync(abs);
    assert.ok(bytes.length > 0, `UI source is empty: ${file}`);
    // GitHub Actions windows-latest checks out text with core.autocrlf=true,
    // so validate the LF-normalized content instead of raw checkout bytes.
    const text = normalizeLf(bytes.toString('utf8'));
    assert.ok(text.length > 0, `UI source is empty after LF normalization: ${file}`);
    assert.ok(text.endsWith('\n'), `UI source must end with LF: ${file}`);
  }

  assertBalancedCssBraces(readUtf8(path.join(UI_SRC_DIR, 'styles.css')));

  const mainSource = readUtf8(path.join(UI_SRC_DIR, 'main.mjs'));
  const mainWithoutImports = stripImportDeclarations(mainSource);
  assert.equal(/^\s*import\b/m.test(mainWithoutImports), false, 'main.mjs import stripping failed');
  assert.doesNotThrow(
    () => new vm.Script(`(async () => {\n${mainWithoutImports}\n})`, { filename: 'main.mjs' }),
    'main.mjs must parse as a module body',
  );

  // These two modules have no external imports and no top-level browser access.
  await import(pathToFileURL(path.join(UI_SRC_DIR, 'bridge-settings.mjs')).href);
  await import(pathToFileURL(path.join(UI_SRC_DIR, 'host-adapter.mjs')).href);

  if (fs.existsSync(PEER_UI_SRC_DIR)) {
    const { productFiles } = loadManifest().projection.find((entry) => entry.id === 'ui-src').options;
    assert.deepEqual([...productFiles].sort(), ['bridge-settings.mjs', 'panel-preferences.mjs', 'settings-main.mjs']);
    for (const file of UI_SOURCE_FILES) {
      const peerFile = path.join(PEER_UI_SRC_DIR, file);
      if (!fs.existsSync(peerFile)) continue;
      assert.equal(
        productFiles.includes(file)
          ? projectDualSettings(file, normalizeLf(readUtf8(path.join(UI_SRC_DIR, file))))
          : normalizeLf(readUtf8(path.join(UI_SRC_DIR, file))),
        normalizeLf(readUtf8(peerFile)),
        `mirrored UI source differs from peer after LF normalization: ${file}`,
      );
    }
  }
});

test('cli-sessions.html is a complete single-file product without external assets', () => {
  assert.ok(fs.existsSync(UI_SRC_HTML), 'clients/agy-plugin/ui/cli-sessions.html must exist');
  const html = readUtf8(UI_SRC_HTML);
  assert.ok(html.length > 1000, 'cli-sessions.html looks truncated');
  assert.match(html, /<!doctype html/i);
  assert.match(html, /<html[^>]*\blang=["']zh-CN["']/i);
  assert.match(html, /<title>[^<]*CLI 会话/i);
  assert.match(html, /<\/html>\s*$/i);
  assert.match(html, /postMessage/);
  assert.match(html, /tools\/call/);
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:\/\//i);

  const manifest = loadManifest();
  const entry = manifest.projection.find((item) => item.id === 'ui-cli-sessions');
  assert.ok(entry, 'manifest must declare ui-cli-sessions');
  assert.equal(entry.projection, 'ui-product-markers');
  assert.equal(entry.source, 'clients/agy-plugin/ui/cli-sessions.html');
  assert.equal(entry.peer, 'agy-plugin/ui/cli-sessions.html');
  const required = compileMarkers(entry.options.required);
  for (const marker of required) {
    assert.equal(
      marker.regex.test(html),
      true,
      `local cli-sessions.html is missing required marker: ${marker.id}`,
    );
  }
  for (const marker of compileMarkers(entry.options.forbidden)) {
    assert.equal(
      marker.regex.test(html),
      false,
      `local cli-sessions.html violates forbidden marker: ${marker.id}`,
    );
  }
});

test('manifest projects known cross-repo source differences deterministically', () => {
  const manifest = loadManifest();
  assert.equal(validateManifest(manifest).ok, true);
  assert.deepEqual(validateCanonicalCoverage(manifest), { ok: true, errors: [] });

  const exactIds = new Set(manifest.exact.map((entry) => entry.id));
  const projections = new Map(manifest.projection.map((entry) => [entry.id, entry]));
  for (const id of ['wait-contract', 'inline-source-scan', 'dialogue-source-reader']) {
    assert.equal(exactIds.has(id), false, `${id} must not stay in exact mode`);
    assert.ok(projections.has(id), `${id} must be declared in projection mode`);
  }

  const wait = projections.get('wait-contract');
  assert.equal(wait.projection, 'wait-contract-codex-caller');
  assert.equal(wait.options.ignoreComments, true);
  assert.ok(wait.options.stripCallerCaps.includes('codex'));
  assert.equal(wait.source, 'dsh-plugin/lib/core/wait-contract.mjs');
  assert.equal(wait.peer, 'dsh-plugin/lib/wait-contract.mjs');

  const inlineScan = projections.get('inline-source-scan');
  assert.equal(inlineScan.projection, 'inline-source-scan-policy-import');
  assert.equal(inlineScan.options.ignoreComments, true);
  assert.equal(inlineScan.options.importAliases['./permission-policy.mjs'], './security-policy.mjs');
  assert.equal(inlineScan.source, 'dsh-plugin/lib/core/inline-source-scan.mjs');
  assert.equal(inlineScan.peer, 'dsh-plugin/lib/inline-source-scan.mjs');

  const reader = projections.get('dialogue-source-reader');
  assert.equal(reader.projection, 'dialogue-source-reader-codex-provider');
  assert.equal(reader.options.ignoreComments, true);
  assert.deepEqual(reader.options.stripArrayValues.SOURCE_PROVIDERS, ['codex']);
  assert.equal(reader.source, 'dsh-plugin/lib/core/dialogue-source-reader.mjs');
  assert.equal(reader.peer, 'dsh-plugin/lib/dialogue-source-reader.mjs');

  const uiCliSessions = projections.get('ui-cli-sessions');
  assert.equal(uiCliSessions.projection, 'ui-product-markers');
  const requiredIds = new Set(uiCliSessions.options.required.map((spec) => spec.id));
  for (const id of [
    'doctype',
    'lang-zh-cn',
    'title-cli-sessions',
    'mcp-postmessage',
    'mcp-tools-call',
    'closing-html',
    'batch-c-session-manager',
    'batch-c-handoff-draft',
    'batch-d-pilots',
    'batch-c-manager-dom',
    'batch-c-attention-dom',
    'batch-c-archive-toggle',
    'batch-c-dispatch-history',
    'batch-c-handoff-dom',
  ]) {
    assert.ok(requiredIds.has(id), `ui-cli-sessions missing marker: ${id}`);
  }
  assert.equal(
    requiredIds.has('batch-c-settings'),
    false,
    'batch-c-settings moved to the standalone ui-settings product',
  );
  assert.ok(
    uiCliSessions.options.forbidden.some((spec) => spec.id === 'codex-tool-string'),
    'ui-cli-sessions must ban any codex_ tool residue in both UI artifacts',
  );

  const uiSettings = projections.get('ui-settings');
  assert.ok(uiSettings, 'manifest must declare the standalone ui-settings product');
  assert.equal(uiSettings.projection, 'ui-product-markers');
  const settingsIds = new Set(uiSettings.options.required.map((spec) => spec.id));
  for (const id of [
    'settings-root',
    'settings-meta',
    'batch-c-settings',
    'batch-c-settings-panel',
    'batch-d-pilots',
    'batch-c-settings-dom',
    'panel-preferences',
  ]) {
    assert.ok(settingsIds.has(id), `ui-settings missing marker: ${id}`);
  }
  assert.ok(
    uiSettings.options.forbidden.some((spec) => spec.id === 'session-manager-dom'),
    'ui-settings must forbid session-manager DOM markers',
  );

  assert.equal(projections.get('pilot-policy').projection, 'dual-settings-policy');
  for (const id of ['archive-policy', 'conversation-service']) {
    const entry = manifest.exact.find((item) => item.id === id);
    assert.ok(entry, `manifest exact must declare ${id}`);
  }
  const pluginSettings = manifest.contract.find((entry) => entry.id === 'plugin-settings');
  assert.ok(pluginSettings, 'manifest contract must declare plugin-settings');
  assert.equal(pluginSettings.contract, 'plugin-settings-dual-protocol');
  const sourceMarkerIds = pluginSettings.requirements.source.map((spec) => spec.id);
  const peerMarkerIds = pluginSettings.requirements.peer.map((spec) => spec.id);
  for (const id of sourceMarkerIds.slice(0, -1)) {
    assert.ok(peerMarkerIds.includes(id), `plugin-settings peer contract missing marker: ${id}`);
  }

  const uiSrc = projections.get('ui-src');
  assert.equal(uiSrc.kind, 'glob');
  assert.equal(uiSrc.projection, 'ui-source-product');
  assert.equal(uiSrc.sourceDir, 'clients/agy-plugin/ui/src');
  assert.equal(uiSrc.peerDir, 'agy-plugin/ui/src');
  assert.notEqual(uiSrc.options.optionalSource, true, 'three-repo source tree is now required');
  assert.deepEqual(uiSrc.options.requiredPeerFiles, UI_SOURCE_FILES);
  assert.ok(
    uiSrc.options.forbidden.some((spec) => spec.id === 'codex-tool-string'),
    'ui-src must keep the codex tool-string ban',
  );
});

test('full bridge-sync check passes against the sibling dual repo when present', () => {
  const peerRepo = path.resolve(ROOT, '..', 'dsh-agy-bridge');
  if (!fs.existsSync(peerRepo)) return;
  const result = checkBridgeSync({ repoRoot: ROOT, peerRepo });
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
  for (const id of ['pilot-policy', 'wait-contract', 'inline-source-scan', 'dialogue-source-reader', 'ui-cli-sessions', 'ui-src']) {
    const entry = result.modes.projection.find((item) => item.id === id);
    assert.ok(entry, `missing projection result: ${id}`);
    assert.equal(entry.ok, true, `${id}: ${entry.detail}`);
  }
  for (const id of ['archive-policy', 'conversation-service']) {
    const entry = result.modes.exact.find((item) => item.id === id);
    assert.ok(entry, `missing exact result: ${id}`);
    assert.equal(entry.ok, true, `${id}: ${entry.detail}`);
  }
  const pluginSettings = result.modes.contract.find((item) => item.id === 'plugin-settings');
  assert.ok(pluginSettings, 'missing contract result: plugin-settings');
  assert.equal(pluginSettings.ok, true, `plugin-settings: ${pluginSettings.detail}`);
});
