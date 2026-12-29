/**
 * P1-0: 三端工具目录契约测试。
 *
 * 验证：
 *   - 11 类副作用分级完整且全部被工具使用；
 *   - 三端 MCP 工具名 100% 在册（含待拆出的 dsh_exec_status）；
 *   - dsh_exec 不在 auto-allow，dsh_exec_status 为只读 auto-allow；
 *   - 允许/拒绝规则均为精确规则，无通配；
 *   - AGY 薄客户端副本与真源字节一致且可独立导入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as catalog from '../dsh-plugin/lib/core/tool-catalog.mjs';
import * as thinCatalog from '../clients/agy-plugin/bin/lib/tool-catalog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const TRI_AGY_MCP = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'bin', 'tri-agy-mcp.mjs');
const TRI_CODEX_MCP = path.join(REPO_ROOT, 'clients', 'codex-plugin', 'bin', 'tri-codex-mcp.mjs');
const PEER_DUAL_MCP = path.resolve(REPO_ROOT, '..', 'dsh-agy-bridge', 'agy-plugin', 'bin', 'dsh-bridge-mcp.mjs');

const VALID_SCOPES = new Set(['read', 'consult', 'exec']);
const VALID_SIDE_EFFECTS = new Set(['none', 'low', 'stateful', 'exec', 'interactive']);
const WIDE_RULES = ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)'];

function extractToolNames(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const start = source.indexOf('const TOOLS = [');
  assert.ok(start >= 0, `${path.basename(filePath)} must declare const TOOLS = [`);
  const end = source.indexOf('\n];', start);
  assert.ok(end > start, `${path.basename(filePath)} tool array must terminate`);
  const block = source.slice(start, end);
  return [...block.matchAll(/\bname:\s*'([a-z][a-z0-9_]*)'/g)].map((match) => match[1]);
}

test('11 类副作用分级完整且全部被工具使用', () => {
  assert.equal(catalog.TOOL_CATEGORIES.length, 11);
  assert.equal(new Set(catalog.TOOL_CATEGORIES).size, 11);
  assert.ok(Object.isFrozen(catalog.TOOL_CATEGORIES));

  const specs = catalog.TOOL_CATALOG;
  assert.ok(Array.isArray(specs) && specs.length >= 30, 'catalog must cover all MCP tools');
  assert.ok(Object.isFrozen(specs));

  const usedCategories = new Set();
  const usedSideEffects = new Set();
  const names = [];
  const expectedKeys = ['agyAutoAllow', 'annotations', 'category', 'codexAutoAllow', 'name', 'scope', 'sideEffect'];
  const annotationKeys = ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint'];

  for (const spec of specs) {
    assert.deepEqual(Object.keys(spec).sort(), expectedKeys, `${spec.name} keys`);
    assert.equal(typeof spec.name, 'string');
    assert.ok(catalog.TOOL_CATEGORIES.includes(spec.category), `${spec.name} category ${spec.category}`);
    assert.ok(VALID_SCOPES.has(spec.scope), `${spec.name} scope ${spec.scope}`);
    assert.ok(VALID_SIDE_EFFECTS.has(spec.sideEffect), `${spec.name} sideEffect ${spec.sideEffect}`);
    assert.equal(typeof spec.agyAutoAllow, 'boolean');
    assert.equal(typeof spec.codexAutoAllow, 'boolean');
    assert.ok(Object.isFrozen(spec.annotations), `${spec.name} annotations must be frozen`);
    assert.deepEqual(Object.keys(spec.annotations).sort(), annotationKeys);
    for (const key of annotationKeys) assert.equal(typeof spec.annotations[key], 'boolean');
    usedCategories.add(spec.category);
    usedSideEffects.add(spec.sideEffect);
    names.push(spec.name);
  }

  assert.equal(new Set(names).size, names.length, 'duplicate tool names');
  assert.equal(usedCategories.size, 11, 'all 11 categories must be exercised');
  assert.equal(usedSideEffects.size, 5, 'all 5 side-effect levels must be exercised');
  assert.deepEqual(catalog.listAllToolNames(), names);
});

test('三端 MCP 全部工具名均在册，且包含待拆出的 dsh_exec_status', () => {
  const discovered = new Set([
    ...extractToolNames(TRI_AGY_MCP),
    ...extractToolNames(TRI_CODEX_MCP),
  ]);
  if (fs.existsSync(PEER_DUAL_MCP)) {
    for (const name of extractToolNames(PEER_DUAL_MCP)) discovered.add(name);
  }
  assert.ok(discovered.size >= 30, `expected >=30 discovered tools, got ${discovered.size}`);

  const catalogNames = new Set(catalog.listAllToolNames());
  for (const name of discovered) {
    assert.ok(catalogNames.has(name), `${name} is missing from tool catalog`);
  }
  assert.ok(catalogNames.has('dsh_exec_status'), 'dsh_exec_status must be in catalog');
  assert.ok(catalog.listAllToolNames().length >= discovered.size);
});

test('dsh_exec 不自动放行；dsh_exec_status 为只读自动放行', () => {
  const exec = catalog.getToolSpec('dsh_exec');
  assert.ok(exec);
  assert.equal(exec.scope, 'exec');
  assert.equal(exec.sideEffect, 'exec');
  assert.equal(exec.agyAutoAllow, false);
  assert.equal(exec.codexAutoAllow, false);
  assert.equal(exec.annotations.readOnlyHint, false);
  assert.equal(exec.annotations.destructiveHint, true);

  const status = catalog.getToolSpec('dsh_exec_status');
  assert.ok(status);
  assert.equal(status.scope, 'read');
  assert.equal(status.sideEffect, 'none');
  assert.equal(status.agyAutoAllow, true);
  assert.equal(status.codexAutoAllow, true);
  assert.deepEqual(status.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  const autoAllow = catalog.listAgyAutoAllowTools();
  assert.ok(autoAllow.includes('dsh_exec_status'));
  assert.ok(!autoAllow.includes('dsh_exec'));
  assert.ok(!autoAllow.includes('dsh_cancel_turn'));
  assert.ok(!autoAllow.includes('dsh_create_session'));
  assert.ok(!autoAllow.includes('dsh_dialogue_sync'));
  assert.ok(!autoAllow.includes('cli_app_continue'));
  assert.ok(!autoAllow.includes('codex_cancel'));
  assert.ok(autoAllow.includes('bridge_plan_chunks'));
  assert.ok(autoAllow.includes('dsh_context'));
});

test('辅助查询函数可用且未知工具返回 undefined', () => {
  assert.equal(catalog.getToolSpec('dsh_context').name, 'dsh_context');
  assert.equal(catalog.getToolSpec('no_such_tool'), undefined);
  assert.equal(catalog.getToolSpec(undefined), undefined);
  assert.deepEqual(catalog.getMcpAnnotations('dsh_context'), {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.equal(catalog.getMcpAnnotations('no_such_tool'), undefined);
});

test('精确 allow 列表无通配，精确 deny 列表无宽泛规则', () => {
  const allow = catalog.buildExactAgyPermissionAllowList();
  const autoAllow = catalog.listAgyAutoAllowTools();
  assert.equal(allow.length, autoAllow.length);
  for (const rule of allow) {
    assert.match(rule, /^mcp\([A-Za-z0-9_.-]+\/[a-z][a-z0-9_]*\)$/);
    assert.ok(!rule.includes('*'), `wildcard allow rule: ${rule}`);
  }
  assert.ok(allow.includes('mcp(dsh-bridge_dsh/dsh_exec_status)'));
  assert.ok(!allow.includes('mcp(dsh-bridge_dsh/dsh_exec)'));
  assert.ok(!allow.some((rule) => WIDE_RULES.includes(rule)));

  const custom = catalog.buildExactAgyPermissionAllowList({ serverNames: ['dsh-bridge_dsh', 'dsh-agy-bridge_dsh'] });
  assert.equal(custom.length, autoAllow.length * 2);
  assert.ok(custom.every((rule) => !rule.includes('*')));

  const deny = catalog.buildSensitiveDenyRules('/home/tester');
  assert.ok(deny.length >= 10);
  for (const rule of deny) {
    assert.match(rule, /^(?:read_file|write_file)\(\/.+\)$/);
    assert.ok(!rule.includes('*'), `wildcard deny rule: ${rule}`);
    assert.ok(!WIDE_RULES.includes(rule), `wide deny rule: ${rule}`);
  }
  assert.ok(deny.includes('read_file(/home/tester/.ssh)'));
  assert.ok(deny.includes('write_file(/home/tester/.ssh)'));
  assert.ok(deny.includes('read_file(/home/tester/.dsh/.credentials.yaml)'));
  assert.ok(deny.includes('write_file(/home/tester/.dsh/profiles)'));

  const winHome = ['C:', 'Users', 'tester'].join(String.fromCharCode(92));
  const winDeny = catalog.buildSensitiveDenyRules(winHome);
  assert.ok(winDeny.includes('read_file(/Users/tester/.ssh)'));
  assert.ok(winDeny.every((rule) => !rule.includes('*')));
});

test('AGY 薄客户端副本与真源字节一致且可独立导入', () => {
  const sourcePath = path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'core', 'tool-catalog.mjs');
  const thinPath = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'bin', 'lib', 'tool-catalog.mjs');
  assert.deepEqual(fs.readFileSync(sourcePath), fs.readFileSync(thinPath));
  assert.deepEqual(thinCatalog.listAllToolNames(), catalog.listAllToolNames());
  assert.equal(thinCatalog.getToolSpec('dsh_exec_status').agyAutoAllow, true);
  assert.equal(thinCatalog.getToolSpec('dsh_exec').agyAutoAllow, false);
});
