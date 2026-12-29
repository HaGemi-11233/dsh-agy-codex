/**
 * Wave P1-D: one-stop permission / catalog drift gate across both repos.
 *
 * Pure `node:test` + node built-ins (no child_process, no network):
 *   a) every tool-catalog copy in both repos is byte-identical (LF-normalized)
 *      and exposes the same catalog/permission helper results within a repo;
 *   b) tri-agy-mcp / tri-codex-mcp / dsh-bridge-mcp tool names and annotations
 *      resolve to the single-source tool-catalog (dual-repo union covers all);
 *   c) both repos' hook-pre-tool-use ALLOWED_DSH_TOOLS equals
 *      listAgyAutoAllowTools() (dsh_exec_status in, dsh_exec out);
 *   d) clients/codex-plugin/.mcp.json approval list equals
 *      listCodexAutoAllowTools();
 *   e) apply-global-permissions emits only exact mcp(server/tool) rules and
 *      never any command(*) / read_file(*) / read_url(*) / mcp(*) wildcard.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as coreCatalog from '../dsh-plugin/lib/core/tool-catalog.mjs';
import * as agyCatalog from '../clients/agy-plugin/bin/lib/tool-catalog.mjs';
import * as codexCatalog from '../clients/codex-plugin/bin/lib/tool-catalog.mjs';
import { ALLOWED_DSH_TOOLS as CODEX_HOOK_ALLOWED } from '../clients/agy-plugin/bin/hook-pre-tool-use.mjs';
import {
  applyGlobalPermissions as applyCodexPermissions,
  revertGlobalPermissions as revertCodexPermissions,
} from '../scripts/apply-global-permissions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PEER_ROOT = path.resolve(REPO_ROOT, '..', 'dsh-agy-bridge');

const AGY_CLIENT = path.join(REPO_ROOT, 'clients', 'agy-plugin');
const CODEX_CLIENT = path.join(REPO_ROOT, 'clients', 'codex-plugin');
const BRIDGE_PLUGIN = path.join(PEER_ROOT, 'agy-plugin');
const HAS_PEER_REPO = fs.existsSync(path.join(BRIDGE_PLUGIN, 'bin', 'lib', 'tool-catalog.mjs'));

const ANNOTATION_KEYS = Object.freeze(['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint']);
const FORBIDDEN_WIDE_RULES = Object.freeze(['command(*)', 'read_file(*)', 'read_url(*)', 'mcp(*)']);
const EXACT_MCP_RULE = /^mcp\([^/()]+\/[^/()]+\)$/;

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function listCatalogNames(catalog, label) {
  const names = catalog.listAllToolNames();
  assert.ok(Array.isArray(names) && names.length >= 20, `${label} must expose the full catalog`);
  return names;
}

function extractToolNames(file, label) {
  const source = normalizeLf(readText(file));
  const start = source.indexOf('const TOOLS = [');
  assert.ok(start >= 0, `${label}: TOOLS definition must exist`);
  const end = source.indexOf('\n];', start);
  assert.ok(end > start, `${label}: TOOLS definition must close`);
  const names = [...source.slice(start, end).matchAll(/^ {4}name: '([^']+)'/gm)].map((match) => match[1]);
  assert.ok(names.length > 0, `${label}: must define tools`);
  assert.equal(new Set(names).size, names.length, `${label}: duplicate tool names`);
  return { source, names };
}

function assertAnnotations(catalog, toolName, label) {
  const annotations = catalog.getMcpAnnotations(toolName);
  assert.ok(annotations && typeof annotations === 'object', `${label}: ${toolName} needs annotations`);
  assert.deepEqual(
    Object.keys(annotations).sort(),
    [...ANNOTATION_KEYS].sort(),
    `${label}: ${toolName} annotations keys must be complete`,
  );
  for (const key of ANNOTATION_KEYS) {
    assert.equal(typeof annotations[key], 'boolean', `${label}: ${toolName}.${key} must be boolean`);
  }
  return annotations;
}

function assertExactAllowRules(rules, label) {
  assert.ok(Array.isArray(rules) && rules.length > 0, `${label}: allow rules must be non-empty`);
  for (const rule of rules) {
    assert.equal(typeof rule, 'string', `${label}: rule must be string`);
    for (const wide of FORBIDDEN_WIDE_RULES) {
      assert.notEqual(rule, wide, `${label}: must never emit wildcard ${wide}`);
    }
    assert.match(rule, EXACT_MCP_RULE, `${label}: non-exact rule emitted: ${rule}`);
    assert.equal(rule.includes('*'), false, `${label}: wildcard rule emitted: ${rule}`);
  }
  assert.ok(
    rules.some((rule) => rule.endsWith('/dsh_exec_status)')),
    `${label}: dsh_exec_status must be auto-allowed`,
  );
  assert.equal(
    rules.some((rule) => rule.endsWith('/dsh_exec)')),
    false,
    `${label}: dsh_exec must never be auto-allowed`,
  );
}

test('a) tool-catalog copies match byte-for-byte and helpers agree per repo', async () => {
  const coreBytes = normalizeLf(readText(path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'core', 'tool-catalog.mjs')));
  for (const [label, file] of [
    ['agy thin client', path.join(AGY_CLIENT, 'bin', 'lib', 'tool-catalog.mjs')],
    ['codex thin client', path.join(CODEX_CLIENT, 'bin', 'lib', 'tool-catalog.mjs')],
  ]) {
    assert.equal(normalizeLf(readText(file)), coreBytes, `${label} tool-catalog must equal the core source`);
  }

  const bridgeCoreFile = path.join(PEER_ROOT, 'dsh-plugin', 'lib', 'tool-catalog.mjs');
  const bridgeClientFile = path.join(BRIDGE_PLUGIN, 'bin', 'lib', 'tool-catalog.mjs');
  if (HAS_PEER_REPO) {
    assert.ok(fs.existsSync(bridgeCoreFile), `peer catalog missing: ${bridgeCoreFile}`);
    assert.equal(
      normalizeLf(readText(bridgeClientFile)),
      normalizeLf(readText(bridgeCoreFile)),
      'bridge core and AGY client tool-catalog must be byte-identical',
    );
  }

  const coreNames = listCatalogNames(coreCatalog, 'core catalog');
  for (const [label, catalog] of [
    ['agy client catalog', agyCatalog],
    ['codex client catalog', codexCatalog],
  ]) {
    assert.deepEqual(listCatalogNames(catalog, label), coreNames, `${label} tool names must match core`);
    assert.deepEqual(catalog.listAgyAutoAllowTools(), coreCatalog.listAgyAutoAllowTools(), `${label} agy allow list`);
    assert.deepEqual(catalog.listCodexAutoAllowTools(), coreCatalog.listCodexAutoAllowTools(), `${label} codex allow list`);
    assert.deepEqual(
      catalog.buildExactAgyPermissionAllowList(),
      coreCatalog.buildExactAgyPermissionAllowList(),
      `${label} exact permission list`,
    );
    assert.deepEqual(
      catalog.buildSensitiveDenyRules(path.join(os.tmpdir(), 'p1-gate-home')),
      coreCatalog.buildSensitiveDenyRules(path.join(os.tmpdir(), 'p1-gate-home')),
      `${label} deny rules`,
    );
  }

  if (HAS_PEER_REPO) {
    const bridgeCatalog = await import(pathToFileURL(bridgeClientFile).href);
    const bridgeNames = listCatalogNames(bridgeCatalog, 'bridge catalog');
    assert.equal(new Set(bridgeNames).size, bridgeNames.length, 'bridge catalog names must be unique');
    assert.equal(bridgeNames.some((name) => name.startsWith('codex_')), false, 'bridge catalog must not contain codex_* tools');
    assert.equal(
      normalizeLf(readText(bridgeClientFile)).toLowerCase().includes('codex'),
      false,
      'bridge tool-catalog must not carry peer residue',
    );
    for (const name of bridgeNames) {
      assertAnnotations(bridgeCatalog, name, 'bridge catalog');
      if (coreNames.includes(name)) {
        assert.deepEqual(
          bridgeCatalog.getMcpAnnotations(name),
          coreCatalog.getMcpAnnotations(name),
          `shared tool annotations drifted: ${name}`,
        );
      }
    }
  }
});

test('b) tri-agy-mcp, tri-codex-mcp and dsh-bridge-mcp tools + annotations match tool-catalog', async () => {
  assert.equal(coreCatalog.getToolSpec('dsh_exec_status').agyAutoAllow, true);
  assert.equal(coreCatalog.getToolSpec('dsh_exec').agyAutoAllow, false);
  assert.equal(coreCatalog.getToolSpec('dsh_exec_status').annotations.readOnlyHint, true);
  assert.equal(coreCatalog.getToolSpec('dsh_exec').annotations.destructiveHint, true);

  const cases = [
    {
      label: 'tri-agy-mcp',
      file: path.join(AGY_CLIENT, 'bin', 'tri-agy-mcp.mjs'),
      catalog: agyCatalog,
      catalogLabel: 'agy catalog',
    },
    {
      label: 'tri-codex-mcp',
      file: path.join(CODEX_CLIENT, 'bin', 'tri-codex-mcp.mjs'),
      catalog: codexCatalog,
      catalogLabel: 'codex catalog',
    },
  ];
  const exposedUnion = new Set();

  for (const item of cases) {
    const { source, names } = extractToolNames(item.file, item.label);
    const catalogNames = new Set(listCatalogNames(item.catalog, item.catalogLabel));
    assert.ok(names.includes('dsh_exec_status'), `${item.label} must expose dsh_exec_status`);
    assert.ok(names.includes('dsh_exec'), `${item.label} must expose dsh_exec`);
    assert.match(source, /import\s*\{\s*getMcpAnnotations\s*\}\s*from\s*'\.\/lib\/tool-catalog\.mjs'/);
    assert.match(source, /getMcpAnnotations\(/);
    for (const name of names) {
      assert.ok(catalogNames.has(name), `${item.label} exposes tool missing from catalog: ${name}`);
      const annotations = assertAnnotations(item.catalog, name, item.label);
      assert.deepEqual(annotations, item.catalog.getMcpAnnotations(name));
      exposedUnion.add(name);
    }
    assert.ok(source.includes('dsh_exec_status'), `${item.label} must wire dsh_exec_status`);
  }

  if (HAS_PEER_REPO) {
    const bridgeFile = path.join(BRIDGE_PLUGIN, 'bin', 'dsh-bridge-mcp.mjs');
    const bridgeCatalog = await import(pathToFileURL(path.join(BRIDGE_PLUGIN, 'bin', 'lib', 'tool-catalog.mjs')).href);
    const bridge = extractToolNames(bridgeFile, 'dsh-bridge-mcp');
    const bridgeExpected = [...listCatalogNames(bridgeCatalog, 'bridge catalog')].sort();
    assert.deepEqual([...bridge.names].sort(), bridgeExpected, 'dsh-bridge-mcp tool set must equal bridge catalog');
    assert.match(bridge.source, /import\s*\{\s*getMcpAnnotations\s*\}\s*from\s*'\.\/lib\/tool-catalog\.mjs'/);
    assert.match(bridge.source, /getMcpAnnotations\(tool\.name\)/);
    assert.match(bridge.source, /tool\.annotations\s*=\s*annotations/);
    for (const name of bridge.names) {
      assertAnnotations(bridgeCatalog, name, 'dsh-bridge-mcp');
      assert.equal(name.startsWith('codex_'), false, `dsh-bridge-mcp must not expose ${name}`);
      exposedUnion.add(name);
    }

    const allCatalogNames = listCatalogNames(coreCatalog, 'core catalog');
    assert.deepEqual(
      [...exposedUnion].sort(),
      [...allCatalogNames].sort(),
      'dual-repo MCP entries must together expose every catalog tool exactly once',
    );
  }
});

test('c) both repos hook-pre-tool-use whitelists equal listAgyAutoAllowTools()', async () => {
  const codexExpected = [...coreCatalog.listAgyAutoAllowTools()].filter((name) => name !== 'dsh_exec').sort();
  assert.deepEqual([...CODEX_HOOK_ALLOWED].sort(), codexExpected, 'codex repo hook whitelist drifted');
  assert.equal(CODEX_HOOK_ALLOWED.has('dsh_exec_status'), true);
  assert.equal(CODEX_HOOK_ALLOWED.has('dsh_exec'), false);

  const codexHookFile = path.join(AGY_CLIENT, 'bin', 'hook-pre-tool-use.mjs');
  const codexHookSource = normalizeLf(readText(codexHookFile));
  assert.ok(codexHookSource.includes('./lib/tool-catalog.mjs'), 'codex hook must import ./lib/tool-catalog.mjs');
  assert.ok(!codexHookSource.includes('dsh-plugin/'), 'thin hook must not reference dsh-plugin/');

  if (HAS_PEER_REPO) {
    const bridgeCatalog = await import(pathToFileURL(path.join(BRIDGE_PLUGIN, 'bin', 'lib', 'tool-catalog.mjs')).href);
    const bridgeHookFile = path.join(BRIDGE_PLUGIN, 'bin', 'hook-pre-tool-use.mjs');
    const bridgeHook = await import(pathToFileURL(bridgeHookFile).href);
    const bridgeExpected = [...bridgeCatalog.listAgyAutoAllowTools()].filter((name) => name !== 'dsh_exec').sort();
    assert.deepEqual([...bridgeHook.ALLOWED_DSH_TOOLS].sort(), bridgeExpected, 'bridge hook whitelist drifted');
    assert.equal(bridgeHook.ALLOWED_DSH_TOOLS.has('dsh_exec_status'), true);
    assert.equal(bridgeHook.ALLOWED_DSH_TOOLS.has('dsh_exec'), false);
    assert.equal(bridgeHook.ALLOWED_DSH_TOOLS.has('dsh_dispatch_chunks'), false);

    const bridgeHookSource = normalizeLf(readText(bridgeHookFile));
    assert.ok(bridgeHookSource.includes('./lib/tool-catalog.mjs'), 'bridge hook must import ./lib/tool-catalog.mjs');
    assert.ok(!bridgeHookSource.includes('dsh-plugin/'), 'bridge thin hook must not reference dsh-plugin/');
  }
});

test('d) clients/codex-plugin/.mcp.json approval list equals listCodexAutoAllowTools()', () => {
  const mcpFile = path.join(CODEX_CLIENT, '.mcp.json');
  const config = JSON.parse(readText(mcpFile));
  const server = config.mcpServers && config.mcpServers.tri_bridge;
  assert.ok(server && typeof server === 'object', '.mcp.json must keep the tri_bridge server');
  assert.equal(server.default_tools_approval_mode, 'prompt', 'default approval mode must stay prompt');

  const autoAllow = codexCatalog.listCodexAutoAllowTools();
  const allNames = codexCatalog.listAllToolNames();
  const autoAllowSet = new Set(autoAllow);
  assert.ok(autoAllow.includes('dsh_exec_status'), 'dsh_exec_status must be auto-allowed for Codex');
  assert.equal(autoAllow.includes('dsh_exec'), false, 'dsh_exec must never be auto-allowed for Codex');
  assert.equal(autoAllow.includes('dsh_create_session'), false);
  assert.equal(autoAllow.includes('dsh_dispatch_chunks'), false);

  const toolKeys = Object.keys(server.tools || {}).sort();
  assert.deepEqual(toolKeys, [...allNames].sort(), '.mcp.json tools must mirror the catalog exactly');
  for (const name of allNames) {
    const expected = autoAllowSet.has(name) ? 'approve' : 'prompt';
    assert.equal(server.tools[name].approval_mode, expected, `${name} approval_mode must be ${expected}`);
    assertAnnotations(codexCatalog, name, '.mcp.json');
  }
});

test('e) apply-global-permissions emits only exact rules, never broad wildcards', async () => {
  for (const [label, catalog] of [
    ['core catalog', coreCatalog],
    ['agy client catalog', agyCatalog],
    ['codex client catalog', codexCatalog],
  ]) {
    const rules = catalog.buildExactAgyPermissionAllowList();
    assertExactAllowRules(rules, label);
    for (const wide of FORBIDDEN_WIDE_RULES) {
      assert.equal(rules.includes(wide), false, `${label} leaked ${wide}`);
    }
  }

  const codexScriptSource = normalizeLf(readText(path.join(REPO_ROOT, 'scripts', 'apply-global-permissions.mjs')));
  const scriptSources = [['codex apply-global-permissions', codexScriptSource]];
  const applyTargets = [
    ['codex apply-global-permissions', { apply: applyCodexPermissions, revert: revertCodexPermissions }],
  ];
  if (HAS_PEER_REPO) {
    const bridgeScript = path.join(PEER_ROOT, 'scripts', 'apply-global-permissions.mjs');
    const bridgeCatalog = await import(pathToFileURL(path.join(BRIDGE_PLUGIN, 'bin', 'lib', 'tool-catalog.mjs')).href);
    const bridgeAllowCatalogRules = bridgeCatalog.buildExactAgyPermissionAllowList();
    assertExactAllowRules(bridgeAllowCatalogRules, 'bridge catalog');

    const bridgeScriptModule = await import(pathToFileURL(bridgeScript).href);
    scriptSources.push(['bridge apply-global-permissions', normalizeLf(readText(bridgeScript))]);
    applyTargets.push([
      'bridge apply-global-permissions',
      {
        apply: bridgeScriptModule.applyGlobalPermissions,
        revert: bridgeScriptModule.revertGlobalPermissions,
      },
    ]);
  }
  for (const [label, source] of scriptSources) {
    assert.ok(source.includes('buildExactAgyPermissionAllowList'), `${label} must use the exact allow builder`);
    assert.ok(source.includes('buildSensitiveDenyRules'), `${label} must use the sensitive deny builder`);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-perm-gate-'));
  try {
    for (const [label, api] of applyTargets) {
      const agyHome = path.join(root, label.replace(/[^a-z0-9]+/gi, '-'));
      const homeDir = path.join(root, 'home');
      fs.mkdirSync(homeDir, { recursive: true });
      const desktopFile = path.join(agyHome, 'config', 'config.json');
      fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
      const original = {
        userSettings: {
          globalPermissionGrants: {
            allow: [...FORBIDDEN_WIDE_RULES, 'mcp(third-party/tool)'],
            deny: ['read_file(/legacy/custom-deny)'],
          },
        },
        otherRoot: { keep: true },
      };
      fs.writeFileSync(desktopFile, `${JSON.stringify(original, null, 2)}\n`, 'utf8');

      const applied = api.apply({ agyHome, homeDir, env: {}, quiet: true });
      assert.equal(applied.ok, true, `${label}: ${applied.error || ''}`);
      assert.equal(applied.changed, true, `${label}: must change seeded wide rules`);
      const after = JSON.parse(readText(desktopFile));
      const grants = after.userSettings.globalPermissionGrants;
      assertExactAllowRules(grants.allow, `${label} output`);
      for (const wide of FORBIDDEN_WIDE_RULES) {
        assert.equal(grants.allow.includes(wide), false, `${label}: ${wide} must be removed`);
      }
      assert.ok(grants.allow.includes('mcp(third-party/tool)'), `${label}: user rule must survive`);
      assert.ok(grants.deny.includes('read_file(/legacy/custom-deny)'), `${label}: user deny must survive`);
      assert.deepEqual(after.otherRoot, { keep: true }, `${label}: unrelated config must survive`);

      const reverted = api.revert({ agyHome, homeDir, env: {}, quiet: true });
      assert.equal(reverted.ok, true, `${label}: revert failed: ${reverted.error || ''}`);
      assert.deepEqual(JSON.parse(readText(desktopFile)), original, `${label}: revert must be lossless`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
