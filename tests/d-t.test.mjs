/**
 * Batch D Wave 0 Chunk T：三端工具目录与 peer 调用模式契约测试。
 *
 * 覆盖：
 *   - 三份 tool-catalog.mjs LF 归一化后字节完全一致；
 *   - Batch C/D 工具锁定为 exec 且 AGY / Codex 两侧均不自动放行；
 *   - auto-allow 集合保持不变，精确 allow 规则绝不放行 exec 工具、绝无通配；
 *   - PEER_CALL_MODES 与 resolvePeerCallMode 全矩阵（含冲突与非法值）。
 *
 * 纯 node:test + node 内置模块（无子进程、无网络）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as coreCatalog from '../dsh-plugin/lib/core/tool-catalog.mjs';
import * as agyCatalog from '../clients/agy-plugin/bin/lib/tool-catalog.mjs';
import * as codexCatalog from '../clients/codex-plugin/bin/lib/tool-catalog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const CATALOG_FILES = Object.freeze({
  core: path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'core', 'tool-catalog.mjs'),
  agy: path.join(REPO_ROOT, 'clients', 'agy-plugin', 'bin', 'lib', 'tool-catalog.mjs'),
  codex: path.join(REPO_ROOT, 'clients', 'codex-plugin', 'bin', 'lib', 'tool-catalog.mjs'),
});

const CATALOGS = Object.freeze([
  ['core', coreCatalog],
  ['agy', agyCatalog],
  ['codex', codexCatalog],
]);

const EXEC_TOOL_SPECS = Object.freeze([
  {
    name: 'dsh_settings',
    category: 'status',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dsh_session_manage',
    category: 'session',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_handoff_draft',
    category: 'session',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dsh_pilots',
    category: 'status',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
]);

const EXPECTED_AGY_AUTO_ALLOW = Object.freeze([
  'tri_status',
  'dsh_context',
  'dsh_wait',
  'dsh_notify',
  'dsh_ask',
  'dsh_approve',
  'dsh_quote_session',
  'dsh_cli_sessions',
  'dsh_settings_panel',
  'dsh_dialogue_library',
  'codex_consult',
  'codex_review',
  'codex_status',
  'codex_wait',
  'bridge_plan_chunks',
  'dsh_read_batch',
  'dsh_search',
  'dsh_exec_status',
  'cli_app_usage',
  'cli_app_stats',
  'cli_app_list',
  'cli_app_get',
]);

const EXPECTED_CODEX_AUTO_ALLOW = Object.freeze([
  'tri_status',
  'dsh_context',
  'dsh_wait',
  'dsh_notify',
  'dsh_ask',
  'dsh_approve',
  'dsh_quote_session',
  'dsh_dialogue_library',
  'bridge_plan_chunks',
  'dsh_read_batch',
  'dsh_search',
  'agy_consult',
  'agy_review',
  'agy_status',
  'agy_wait',
  'dsh_exec_status',
]);

const WIDE_RULES = Object.freeze(['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)']);
const EXACT_RULE = /^mcp\([^/()]+\/[^/()]+\)$/;

const PEER_OK_CASES = Object.freeze([
  { label: '缺省 undefined', input: undefined, mode: 'sync' },
  { label: '空对象', input: {}, mode: 'sync' },
  { label: 'async=false', input: { async: false }, mode: 'sync' },
  { label: 'async=true 旧行为', input: { async: true }, mode: 'async_poll' },
  { label: 'async=false + 显式 sync', input: { async: false, dshPeerCallMode: 'sync' }, mode: 'sync' },
  { label: '显式 sync', input: { dshPeerCallMode: 'sync' }, mode: 'sync' },
  { label: '显式 async_poll', input: { dshPeerCallMode: 'async_poll' }, mode: 'async_poll' },
  { label: '显式 async_event', input: { dshPeerCallMode: 'async_event' }, mode: 'async_event' },
  { label: 'async=true + async_poll', input: { async: true, dshPeerCallMode: 'async_poll' }, mode: 'async_poll' },
  { label: 'async=true + async_event', input: { async: true, dshPeerCallMode: 'async_event' }, mode: 'async_event' },
]);

const PEER_CONFLICT_CASES = Object.freeze([
  { label: 'async=false + async_poll', input: { async: false, dshPeerCallMode: 'async_poll' } },
  { label: 'async=false + async_event', input: { async: false, dshPeerCallMode: 'async_event' } },
  { label: 'async=true + sync', input: { async: true, dshPeerCallMode: 'sync' } },
  { label: '未知模式值', input: { dshPeerCallMode: 'bogus' } },
  { label: '空字符串模式值', input: { dshPeerCallMode: '' } },
  { label: '非字符串模式值', input: { dshPeerCallMode: 7 } },
  { label: 'async=false + 未知模式值', input: { async: false, dshPeerCallMode: 'bogus' } },
]);

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function readNormalized(file) {
  return normalizeLf(fs.readFileSync(file, 'utf8'));
}

test('三份 tool-catalog.mjs LF 归一化后字节完全一致', () => {
  const baseline = readNormalized(CATALOG_FILES.core);
  for (const key of ['agy', 'codex']) {
    assert.equal(readNormalized(CATALOG_FILES[key]), baseline, `${key} tool-catalog drifted from core`);
  }
  for (const [label, catalog] of CATALOGS) {
    assert.deepEqual(catalog.listAllToolNames(), coreCatalog.listAllToolNames(), `${label} tool names`);
  }
});

test('Batch C/D 工具锁定为 exec 且 AGY / Codex 两侧均不自动放行', () => {
  for (const [label, catalog] of CATALOGS) {
    for (const expected of EXEC_TOOL_SPECS) {
      const spec = catalog.getToolSpec(expected.name);
      assert.ok(spec, `${label}: missing ${expected.name}`);
      assert.equal(spec.name, expected.name);
      assert.equal(spec.category, expected.category, `${label}: ${expected.name} category`);
      assert.equal(spec.scope, 'exec', `${label}: ${expected.name} scope must stay exec`);
      assert.equal(spec.sideEffect, 'stateful', `${label}: ${expected.name} sideEffect`);
      assert.equal(spec.agyAutoAllow, false, `${label}: ${expected.name} agyAutoAllow must stay false`);
      assert.equal(spec.codexAutoAllow, false, `${label}: ${expected.name} codexAutoAllow must stay false`);
      assert.ok(Object.isFrozen(spec.annotations), `${label}: ${expected.name} annotations must be frozen`);
      assert.deepEqual(spec.annotations, expected.annotations, `${label}: ${expected.name} annotations`);
    }
    const names = catalog.listAllToolNames();
    assert.equal(new Set(names).size, names.length, `${label}: duplicate tool names`);
    assert.equal(
      names.indexOf('dsh_pilots'),
      names.indexOf('dsh_handoff_draft') + 1,
      `${label}: dsh_pilots must be declared right after dsh_handoff_draft`,
    );
  }
});

test('auto-allow 集合保持不变，精确 allow 规则永不放行 exec 工具', () => {
  for (const [label, catalog] of CATALOGS) {
    assert.deepEqual(
      catalog.listAgyAutoAllowTools(),
      [...EXPECTED_AGY_AUTO_ALLOW],
      `${label}: AGY auto-allow set changed`,
    );
    assert.deepEqual(
      catalog.listCodexAutoAllowTools(),
      [...EXPECTED_CODEX_AUTO_ALLOW],
      `${label}: Codex auto-allow set changed`,
    );
    for (const { name } of EXEC_TOOL_SPECS) {
      assert.equal(catalog.listAgyAutoAllowTools().includes(name), false, `${label}: ${name} must not be AGY auto-allowed`);
      assert.equal(catalog.listCodexAutoAllowTools().includes(name), false, `${label}: ${name} must not be Codex auto-allowed`);
    }
    assert.equal(catalog.listAgyAutoAllowTools().includes('dsh_exec_status'), true);
    assert.equal(catalog.listCodexAutoAllowTools().includes('dsh_exec_status'), true);
    assert.equal(catalog.listAgyAutoAllowTools().includes('dsh_exec'), false);
    assert.equal(catalog.listCodexAutoAllowTools().includes('dsh_exec'), false);

    const rules = catalog.buildExactAgyPermissionAllowList();
    assert.ok(Array.isArray(rules) && rules.length > 0, `${label}: exact allow list must be non-empty`);
    for (const rule of rules) {
      assert.equal(typeof rule, 'string', `${label}: allow rule must be a string`);
      assert.match(rule, EXACT_RULE, `${label}: non-exact allow rule emitted: ${rule}`);
      assert.equal(rule.includes('*'), false, `${label}: wildcard allow rule emitted: ${rule}`);
      assert.equal(WIDE_RULES.includes(rule), false, `${label}: wide allow rule emitted: ${rule}`);
    }
    for (const { name } of EXEC_TOOL_SPECS) {
      assert.equal(
        rules.some((rule) => rule.endsWith(`/${name})`)),
        false,
        `${label}: ${name} must never be auto-allowed`,
      );
    }
    assert.ok(rules.includes('mcp(dsh-bridge_dsh/dsh_exec_status)'), `${label}: dsh_exec_status must stay auto-allowed`);
    assert.equal(rules.includes('mcp(dsh-bridge_dsh/dsh_exec)'), false, `${label}: dsh_exec must never be auto-allowed`);
  }
});

test('resolvePeerCallMode 全矩阵：兼容 async，冲突与非法值返回 CALL_MODE_CONFLICT', () => {
  for (const [label, catalog] of CATALOGS) {
    assert.ok(Object.isFrozen(catalog.PEER_CALL_MODES), `${label}: PEER_CALL_MODES must be frozen`);
    assert.deepEqual([...catalog.PEER_CALL_MODES], ['sync', 'async_poll', 'async_event'], `${label}: modes`);
    assert.equal(typeof catalog.resolvePeerCallMode, 'function', `${label}: helper must be exported`);

    assert.deepEqual(catalog.resolvePeerCallMode(), { ok: true, mode: 'sync' }, `${label}: default call`);
    for (const item of PEER_OK_CASES) {
      const result = catalog.resolvePeerCallMode(item.input);
      assert.deepEqual(result, { ok: true, mode: item.mode }, `${label} / ${item.label}`);
    }
    for (const item of PEER_CONFLICT_CASES) {
      const result = catalog.resolvePeerCallMode(item.input);
      assert.equal(result.ok, false, `${label} / ${item.label}: must be rejected`);
      assert.equal(result.errorCode, 'CALL_MODE_CONFLICT', `${label} / ${item.label}: errorCode`);
      assert.equal(typeof result.message, 'string', `${label} / ${item.label}: message`);
      assert.ok(result.message.length > 0, `${label} / ${item.label}: message must not be empty`);
      assert.equal(
        Object.prototype.hasOwnProperty.call(result, 'mode'),
        false,
        `${label} / ${item.label}: rejected result must not expose a mode`,
      );
    }
  }
});
