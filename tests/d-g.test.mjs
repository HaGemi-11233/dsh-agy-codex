/**
 * Batch D（方案 A）Wave 4 - Chunk G acceptance tests.
 *
 * Pure Node tests (no child_process, no network). Every filesystem write stays
 * inside an `os.tmpdir()` sandbox; the real $HOME is never read or written.
 *
 * Covers:
 *   1. both packages' `scripts.test` list every Batch A/B/C/D test and d-g;
 *   2. the compiled cli-sessions.html carries Batch C/D product markers and
 *      shares session actions across products without exposing unsupported pilots;
 *   3. clients/codex-plugin/.mcp.json mirrors the full 40-tool catalogue
 *      (including dsh_pilots) with catalog-driven approval modes;
 *   4. bridge-sync-manifest.json stays complete, declares the new exact /
 *      contract / UI markers, and passes a read-only bridge-sync check;
 *   5. canonical coverage fails closed when a required entry is removed.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as coreCatalog from '../dsh-plugin/lib/core/tool-catalog.mjs';
import * as clientCatalog from '../clients/codex-plugin/bin/lib/tool-catalog.mjs';
import {
  REQUIRED_IDS,
  checkBridgeSync,
  loadManifest,
  validateCanonicalCoverage,
  validateManifest,
} from '../scripts/sync-bridge-core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PEER = path.resolve(ROOT, '..', 'dsh-agy-bridge');
const hasPeer = fs.existsSync(PEER);
const UI_HTML = path.join(ROOT, 'clients', 'agy-plugin', 'ui', 'cli-sessions.html');
const PEER_UI_HTML = path.join(PEER, 'agy-plugin', 'ui', 'cli-sessions.html');
const MCP_JSON = path.join(ROOT, 'clients', 'codex-plugin', '.mcp.json');
const UI_SOURCE_FILES = ['bridge-settings.mjs', 'host-adapter.mjs', 'main.mjs', 'styles.css'];

const sandboxes = [];

after(() => {
  for (const dir of sandboxes) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  sandboxes.length = 0;
});

function tempSandbox(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}

function listTests(pkgPath) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const script = String(pkg.scripts?.test ?? '');
  return [...script.matchAll(/tests\/[A-Za-z0-9._-]+\.test\.mjs/g)].map((match) => match[0]);
}

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

const CODEX_BATCH_TESTS = [
  'a1-a2-settings-and-model-passthrough.test.mjs',
  'b0-b4-server-wiring.test.mjs',
  'b1-b2-b3-job-reliability.test.mjs',
  'b4-b5-client-wait-steer.test.mjs',
  'c-ui-manager-and-handoff.test.mjs',
  'c-wiring-integration.test.mjs',
  'c1-unified-settings.test.mjs',
  'c2-session-manager.test.mjs',
  'c3-handoff-draft.test.mjs',
  'd-b.test.mjs',
  'd-f.test.mjs',
  'd-g.test.mjs',
  'd-h.test.mjs',
  'd-k.test.mjs',
  'd-l.test.mjs',
  'd-m.test.mjs',
  'd-p.test.mjs',
  'd-r.test.mjs',
  'd-s.test.mjs',
  'd-t.test.mjs',
  'd-u.test.mjs',
  'd-w.test.mjs',
];

const BRIDGE_BATCH_TESTS = [
  'a1-plugin-settings.test.mjs',
  'a2-model-router.test.mjs',
  'b1-job-runtime-isolation.test.mjs',
  'c1-unified-settings.test.mjs',
  'd-f.test.mjs',
  'd-g.test.mjs',
  'd-h.test.mjs',
  'd-k.test.mjs',
  'd-m.test.mjs',
  'd-s.test.mjs',
  'd-t.test.mjs',
  'd-u.test.mjs',
];

test('package.json 测试清单完整覆盖 Batch A/B/C/D 与 d-g（双仓）', () => {
  for (const [repoRoot, required, label] of [
    [ROOT, CODEX_BATCH_TESTS, 'dsh-agy-codex'],
    ...(hasPeer ? [[PEER, BRIDGE_BATCH_TESTS, 'dsh-agy-bridge']] : []),
  ]) {
    const listed = listTests(path.join(repoRoot, 'package.json'));
    assert.equal(new Set(listed).size, listed.length, `${label}: test list must not contain duplicates`);
    for (const name of required) {
      assert.ok(listed.includes(`tests/${name}`), `${label}: npm test is missing tests/${name}`);
      assert.equal(fs.existsSync(path.join(repoRoot, 'tests', name)), true, `${label}: missing tests/${name}`);
    }
    for (const rel of listed) {
      assert.equal(fs.existsSync(path.join(repoRoot, rel)), true, `${label}: listed file does not exist: ${rel}`);
    }
  }
});

test('会话页共享操作一致，试点按产品能力展示', () => {
  assert.ok(fs.existsSync(UI_HTML), 'clients/agy-plugin/ui/cli-sessions.html must exist');
  const source = normalizeLf(fs.readFileSync(UI_HTML, 'utf8'));
  const peer = hasPeer ? normalizeLf(fs.readFileSync(PEER_UI_HTML, 'utf8')) : null;
  assert.match(source, /codexLongWait/);
  if (hasPeer) assert.doesNotMatch(peer, /codex|三端/i);
  // Check that the actual module is complete, regardless of SDK bundling or UTF-8 size.
  const script = source.match(/<script type="module">([\s\S]+?)<\/script>/)?.[1];
  assert.ok(script?.includes('ui/initialize'), 'MCP handshake must be bundled');
  const syntax = spawnSync(process.execPath, ['--check', '--input-type=module'], {
    input: script, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(syntax.status, 0, syntax.error?.message || syntax.stderr?.slice(-500));
  assert.match(source, /<!doctype html/i);
  assert.match(source, /<\/html>\s*$/i);

  for (const marker of [
    'data-task-edit',
    'data-archive-settings',
    'agyAssignTask',
    'dshAssignTask',
    'dshPreview',
    'dshTidy',
    'dsh_settings',
    'dsh_session_manage',
    'dsh_handoff_draft',
    'dsh_pilots',
    'data-preset-select',
    'data-manager-action',
    'data-attention-session',
    'data-toggle-archived',
    'data-dispatch-history',
    'data-handoff-action',
    'data-handoff-brief',
  ]) {
    assert.ok(source.includes(marker), `compiled cli-sessions.html missing Batch C/D marker: ${marker}`);
    if (hasPeer) assert.ok(peer.includes(marker), `dual cli-sessions.html missing shared action: ${marker}`);
  }
  assert.equal(/codex_[A-Za-z0-9_]+/.test(source), false, 'compiled artifact must carry zero codex_ residue');
  assert.equal(
    /(?:src|href)\s*=\s*["']https?:\/\//i.test(source),
    false,
    'compiled artifact must not load external CDN assets',
  );

  const dirs = [path.join(ROOT, 'clients', 'agy-plugin', 'ui', 'src')];
  if (hasPeer) dirs.push(path.join(PEER, 'agy-plugin', 'ui', 'src'));
  for (const dir of dirs) {
    for (const file of UI_SOURCE_FILES) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      assert.equal(
        /codex_[A-Za-z0-9_]+/.test(text),
        false,
        `${file} in ${dir} must carry zero codex_ residue`,
      );
    }
  }
});

test('.mcp.json 与 tool-catalog 全量对齐，新工具默认 prompt', () => {
  const mcp = JSON.parse(fs.readFileSync(MCP_JSON, 'utf8'));
  const tools = mcp.mcpServers.tri_bridge.tools;
  const names = coreCatalog.listAllToolNames();
  assert.equal(names.length, 40, 'source tool catalog must keep 40 tools after the Bridge settings panel');
  assert.deepEqual(clientCatalog.listAllToolNames(), names, 'thin client catalog must mirror the core catalog');
  assert.deepEqual(Object.keys(tools).sort(), [...names].sort(), '.mcp.json tools must mirror the catalog exactly');

  const autoAllow = new Set(coreCatalog.listCodexAutoAllowTools());
  for (const name of names) {
    assert.equal(
      tools[name].approval_mode,
      autoAllow.has(name) ? 'approve' : 'prompt',
      `${name} approval_mode must follow listCodexAutoAllowTools()`,
    );
  }

  for (const name of ['dsh_settings', 'dsh_session_manage', 'dsh_handoff_draft', 'dsh_pilots']) {
    assert.ok(names.includes(name), `${name} must be in the source tool catalog`);
    assert.equal(tools[name].approval_mode, 'prompt', `${name} must prompt on every call`);
    const spec = coreCatalog.getToolSpec(name);
    assert.equal(spec.scope, 'exec', `${name} must be exec-scoped`);
    assert.equal(spec.sideEffect, 'stateful', `${name} must be stateful`);
    assert.equal(spec.agyAutoAllow, false, `${name} must never be AGY auto-allow`);
    assert.equal(spec.codexAutoAllow, false, `${name} must never be Codex auto-allow`);
  }
});

test('bridge-sync-manifest 完整性：新增 exact / 契约 / UI 标记', () => {
  const manifest = loadManifest();
  assert.equal(validateManifest(manifest).ok, true);
  assert.deepEqual(validateCanonicalCoverage(manifest), { ok: true, errors: [] });

  for (const mode of ['exact', 'projection', 'contract', 'forbidden']) {
    const ids = new Set(manifest[mode].map((entry) => entry.id));
    for (const requiredId of REQUIRED_IDS[mode]) {
      assert.ok(ids.has(requiredId), `manifest ${mode} is missing required id: ${requiredId}`);
    }
  }

  assert.ok(manifest.projection.some((entry) => entry.id === 'pilot-policy' && entry.projection === 'dual-settings-policy'));
  for (const id of ['archive-policy', 'conversation-service']) {
    assert.ok(manifest.exact.some((entry) => entry.id === id), `manifest exact is missing ${id}`);
  }
  const pluginSettings = manifest.contract.find((entry) => entry.id === 'plugin-settings');
  assert.ok(pluginSettings, 'manifest contract is missing plugin-settings');
  assert.equal(pluginSettings.contract, 'plugin-settings-dual-protocol');
  assert.ok(pluginSettings.requirements.source.length >= 10);
  assert.ok(pluginSettings.requirements.peer.length >= 10);

  const toolCatalog = manifest.contract.find((entry) => entry.id === 'tool-catalog');
  for (const side of ['source', 'peer']) {
    const ids = new Set(toolCatalog.requirements[side].map((requirement) => requirement.id));
    for (const id of ['dsh_settings', 'dsh_session_manage', 'dsh_handoff_draft', 'dsh_pilots']) {
      assert.ok(ids.has(id), `tool-catalog ${side} contract is missing ${id}`);
    }
  }

  const ui = manifest.projection.find((entry) => entry.id === 'ui-cli-sessions');
  const requiredIds = new Set(ui.options.required.map((spec) => spec.id));
  for (const id of [
    'batch-c-session-manager',
    'batch-c-handoff-draft',
    'batch-d-pilots',
    'batch-c-manager-dom',
    'batch-c-attention-dom',
    'batch-c-archive-toggle',
    'batch-c-dispatch-history',
    'batch-c-handoff-dom',
  ]) {
    assert.ok(requiredIds.has(id), `ui-cli-sessions is missing marker: ${id}`);
  }
  const settingsUi = manifest.projection.find((entry) => entry.id === 'ui-settings');
  assert.ok(settingsUi, 'manifest projection is missing ui-settings');
  const settingsRequiredIds = new Set(settingsUi.options.required.map((spec) => spec.id));
  for (const id of ['batch-c-settings', 'batch-c-settings-dom', 'batch-d-pilots']) {
    assert.ok(settingsRequiredIds.has(id), `ui-settings is missing marker: ${id}`);
  }
  assert.ok(
    ui.options.forbidden.some((spec) => spec.id === 'codex-tool-string'),
    'ui-cli-sessions must ban codex_ residue',
  );
});

test('bridge-sync-manifest 对两仓执行全量 --check', {
  skip: hasPeer ? false : 'No sibling checkout',
}, () => {
  const result = checkBridgeSync({ repoRoot: ROOT, peerRepo: PEER });
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
  assert.equal(result.counts.exact.failed, 0);
  assert.equal(result.counts.projection.failed, 0);
  assert.equal(result.counts.contract.failed, 0);
  assert.equal(result.counts.forbidden.failed, 0);
});

test('os.tmpdir sandbox 中移除新增必需条目后 canonical coverage fail-closed', () => {
  const sandbox = tempSandbox('dsh-dg-manifest-');
  const manifest = loadManifest();
  const broken = JSON.parse(JSON.stringify(manifest));
  broken.contract = broken.contract.filter((entry) => entry.id !== 'plugin-settings');
  const coverage = validateCanonicalCoverage(broken);
  assert.equal(coverage.ok, false);
  assert.ok(coverage.errors.some((message) => message.includes('plugin-settings')));

  const invalid = JSON.parse(JSON.stringify(manifest));
  invalid.contract[0].contract = 'not-a-known-contract';
  assert.equal(validateManifest(invalid).ok, false);

  const written = path.join(sandbox, 'manifest.json');
  fs.writeFileSync(written, `${JSON.stringify(broken, null, 2)}\n`, 'utf8');
  assert.equal(JSON.parse(fs.readFileSync(written, 'utf8')).contract.length, broken.contract.length);
});
