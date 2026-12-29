/**
 * P1-C: exact Codex MCP approval sync for the plugin-level `.mcp.json` and the
 * standalone `<codexHome>/config.toml`, plus D3 default inheritance.
 *
 * Pure in-process tests (no child_process). Every test isolates CODEX_HOME,
 * DSH_BRIDGE_DSH_HOME, DSH_BRIDGE_AGY_HOME, HOME and USERPROFILE inside a fresh
 * os.tmpdir() root; the real `~/.codex`, `~/.dsh` and `~/.gemini` are never
 * read or written.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  codexPermissionTargetPaths,
  inspectCodexPermissions,
  resolveCodexTrustedImportStatus,
  syncCodexPermissions,
  syncCodexPlugins,
} from '../scripts/lib/tri-install.mjs';
import { inspectPermissionConflicts } from '../scripts/doctor.mjs';
import {
  listCodexAutoAllowTools,
  listAllToolNames,
} from '../dsh-plugin/lib/core/tool-catalog.mjs';

const ENV_KEYS = [
  'CODEX_HOME',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_AGY_HOME',
  'HOME',
  'USERPROFILE',
  'DSH_BRIDGE_HOME',
  'DSH_BRIDGE_CODEX_HOME',
  'DSH_BRIDGE_CODEX_CLIENT_DIR',
  'DSH_BRIDGE_CODEX_ECONOMY_CLIENT_DIR',
  'DSH_BRIDGE_IMPORT_CODEX_TRUSTED',
];

function isolatedEnv(t) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p1-codex-perm-'));
  const dshHome = path.join(root, 'dsh');
  const agyHome = path.join(root, 'agy');
  const codexHome = path.join(root, 'codex');
  const homeDir = path.join(root, 'home');
  for (const dir of [dshHome, agyHome, codexHome, homeDir]) fs.mkdirSync(dir, { recursive: true });
  for (const key of [
    'DSH_BRIDGE_HOME',
    'DSH_BRIDGE_CODEX_HOME',
    'DSH_BRIDGE_CODEX_CLIENT_DIR',
    'DSH_BRIDGE_CODEX_ECONOMY_CLIENT_DIR',
    'DSH_BRIDGE_IMPORT_CODEX_TRUSTED',
  ]) {
    delete process.env[key];
  }
  process.env.CODEX_HOME = codexHome;
  process.env.DSH_BRIDGE_DSH_HOME = dshHome;
  process.env.DSH_BRIDGE_AGY_HOME = agyHome;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, dshHome, agyHome, codexHome, homeDir };
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function writeJson(file, value) {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function seedLegacyTargets() {
  const paths = codexPermissionTargetPaths();
  const legacyMcp = {
    mcpServers: {
      tri_bridge: {
        command: 'node',
        args: ['./bin/tri-codex-mcp.mjs'],
        default_tools_approval_mode: 'approve',
        tools: {
          dsh_exec: { approval_mode: 'approve' },
          dsh_exec_status: { approval_mode: 'prompt' },
          custom_tool: { approval_mode: 'approve' },
        },
      },
      user_other_server: {
        command: 'echo',
        args: ['keep-me'],
        default_tools_approval_mode: 'approve',
      },
    },
  };
  const legacyToml = [
    'model = "gpt-5-codex"',
    '',
    '[mcp_servers.user_other]',
    'command = "node"',
    'args = ["other.mjs"]',
    'enabled = true',
    '',
    '[mcp_servers.tri_bridge]',
    'command = "node"',
    'args = ["./bin/tri-codex-mcp.mjs"]',
    'default_tools_approval_mode = "approve"',
    'custom_user_key = "keep-me"',
    '',
    '[mcp_servers.tri_bridge.tools.dsh_exec]',
    'approval_mode = "approve"',
    'custom_exec_flag = true',
    '',
    '[profiles.fast]',
    'model = "gpt-5-mini"',
    '',
  ].join('\n');
  writeJson(paths.pluginMcpPath, legacyMcp);
  writeText(paths.configTomlPath, legacyToml);
  return { paths, legacyMcp, legacyToml };
}

function sectionCount(text, header) {
  return text.split(/\r?\n/).filter((line) => line.trim() === header).length;
}

test('exact sync updates plugin .mcp.json and config.toml, detects conflicts and preserves user content', (t) => {
  isolatedEnv(t);
  const { paths, legacyMcp, legacyToml } = seedLegacyTargets();

  const result = syncCodexPermissions();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.skipped, false);
  assert.equal(result.changed, true);
  assert.equal(result.dryRun, false);
  assert.equal(result.server, 'tri_bridge');

  const autoAllow = result.autoAllowTools;
  assert.deepEqual(autoAllow, listCodexAutoAllowTools());
  assert.ok(autoAllow.includes('dsh_exec_status'), 'dsh_exec_status must be auto-allowed');
  assert.equal(autoAllow.includes('dsh_exec'), false, 'dsh_exec must never be auto-allowed');
  assert.equal(autoAllow.includes('dsh_create_session'), false);
  assert.equal(autoAllow.includes('dsh_dispatch_chunks'), false);

  const mcp = JSON.parse(fs.readFileSync(paths.pluginMcpPath, 'utf8'));
  assert.deepEqual(mcp.mcpServers.user_other_server, legacyMcp.mcpServers.user_other_server);
  const server = mcp.mcpServers.tri_bridge;
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['./bin/tri-codex-mcp.mjs']);
  assert.equal(server.default_tools_approval_mode, 'prompt');
  assert.deepEqual(Object.keys(server.tools).sort(), [...listAllToolNames(), 'custom_tool'].sort());
  for (const name of autoAllow) {
    assert.equal(server.tools[name].approval_mode, 'approve', `${name} must be approve`);
  }
  for (const name of listAllToolNames()) {
    if (!autoAllow.includes(name)) {
      assert.equal(server.tools[name].approval_mode, 'prompt', `${name} must stay prompt`);
    }
  }
  assert.equal(server.tools.dsh_exec_status.approval_mode, 'approve');
  assert.equal(server.tools.dsh_exec.approval_mode, 'prompt');
  assert.equal(server.tools.custom_tool.approval_mode, 'prompt');

  const toml = fs.readFileSync(paths.configTomlPath, 'utf8');
  assert.ok(toml.includes('model = "gpt-5-codex"'));
  assert.ok(toml.includes('[mcp_servers.user_other]'));
  assert.ok(toml.includes('command = "node"\nargs = ["other.mjs"]\nenabled = true'));
  assert.ok(toml.includes('custom_user_key = "keep-me"'));
  assert.ok(toml.includes('custom_exec_flag = true'));
  assert.ok(toml.includes('[profiles.fast]\nmodel = "gpt-5-mini"'));
  assert.equal(toml.includes('default_tools_approval_mode = "approve"'), false);
  assert.ok(toml.includes('default_tools_approval_mode = "prompt"'));
  assert.equal(sectionCount(toml, '[mcp_servers.user_other]'), 1);
  assert.equal(sectionCount(toml, '[mcp_servers.tri_bridge]'), 1);
  assert.equal(sectionCount(toml, '[mcp_servers.tri_bridge.tools.dsh_exec_status]'), 1);
  assert.equal(sectionCount(toml, '[mcp_servers.tri_bridge.tools.dsh_exec]'), 1);
  assert.match(
    toml,
    /\[mcp_servers\.tri_bridge\.tools\.dsh_exec_status\]\napproval_mode = "approve"/,
  );
  assert.match(
    toml,
    /\[mcp_servers\.tri_bridge\.tools\.dsh_exec\]\napproval_mode = "prompt"/,
  );
  for (const name of autoAllow) {
    const header = `[mcp_servers.tri_bridge.tools.${name}]`;
    assert.equal(sectionCount(toml, header), 1, `${header} must appear once`);
    assert.match(toml, new RegExp(`\\${header}\\napproval_mode = "approve"`));
  }
  for (const name of listAllToolNames()) {
    if (autoAllow.includes(name)) continue;
    const header = `[mcp_servers.tri_bridge.tools.${name}]`;
    assert.equal(sectionCount(toml, header), 1, `${header} must appear once`);
    assert.match(toml, new RegExp(`\\${header}\\napproval_mode = "prompt"`));
  }

  // Pre-write backups preserve the exact legacy bytes.
  assert.equal(fs.readFileSync(paths.pluginMcpBackupPath, 'utf8'), `${JSON.stringify(legacyMcp, null, 2)}\n`);
  assert.equal(fs.readFileSync(paths.configTomlBackupPath, 'utf8'), legacyToml);

  // Structured conflict diagnostics: codes, targets, tools, before/after, fix status.
  const keys = new Set(result.conflicts.map((entry) => `${entry.target}:${entry.code}:${entry.tool || ''}`));
  assert.ok(keys.has('pluginMcp:LEGACY_BROAD_DEFAULT:'));
  assert.ok(keys.has('pluginMcp:UNSAFE_TOOL_AUTO_APPROVED:dsh_exec'));
  assert.ok(keys.has('pluginMcp:UNKNOWN_TOOL_AUTO_APPROVED:custom_tool'));
  assert.ok(keys.has('configToml:LEGACY_BROAD_DEFAULT:'));
  assert.ok(keys.has('configToml:UNSAFE_TOOL_AUTO_APPROVED:dsh_exec'));
  for (const conflict of result.conflicts) {
    assert.equal(conflict.server, 'tri_bridge');
    assert.equal(conflict.fixed, true, `${conflict.code} must be marked fixed after write`);
    assert.equal(conflict.expected, 'prompt');
    assert.ok(conflict.path === paths.pluginMcpPath || conflict.path === paths.configTomlPath);
  }
  assert.equal(result.importCodexTrusted.enabled, true);
  assert.equal(result.importCodexTrusted.defaultOn, true);
});

test('re-running syncCodexPermissions is idempotent and never duplicates TOML sections', (t) => {
  isolatedEnv(t);
  const { paths } = seedLegacyTargets();
  const first = syncCodexPermissions();
  assert.equal(first.ok, true, first.error);
  assert.equal(first.changed, true);
  const pluginAfterFirst = fs.readFileSync(paths.pluginMcpPath, 'utf8');
  const tomlAfterFirst = fs.readFileSync(paths.configTomlPath, 'utf8');
  const pluginBackupAfterFirst = fs.readFileSync(paths.pluginMcpBackupPath, 'utf8');
  const tomlBackupAfterFirst = fs.readFileSync(paths.configTomlBackupPath, 'utf8');

  const second = syncCodexPermissions();
  assert.equal(second.ok, true, second.error);
  assert.equal(second.changed, false);
  assert.equal(second.writes, false);
  assert.deepEqual(second.changedFiles, []);
  assert.deepEqual(second.conflicts, []);
  assert.equal(fs.readFileSync(paths.pluginMcpPath, 'utf8'), pluginAfterFirst);
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), tomlAfterFirst);
  assert.equal(fs.readFileSync(paths.pluginMcpBackupPath, 'utf8'), pluginBackupAfterFirst);
  assert.equal(fs.readFileSync(paths.configTomlBackupPath, 'utf8'), tomlBackupAfterFirst);

  assert.equal(sectionCount(tomlAfterFirst, '[mcp_servers.tri_bridge]'), 1);
  assert.equal(sectionCount(tomlAfterFirst, '[mcp_servers.tri_bridge.tools.dsh_exec_status]'), 1);
  assert.equal(sectionCount(tomlAfterFirst, '[mcp_servers.tri_bridge.tools.dsh_exec]'), 1);
});

test('skipPermissions leaves both files byte-identical, writes no backups, and still reports conflicts', (t) => {
  isolatedEnv(t);
  const { paths, legacyToml } = seedLegacyTargets();
  const legacyMcpText = fs.readFileSync(paths.pluginMcpPath, 'utf8');

  const result = syncCodexPermissions({ skipPermissions: true });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.skipped, true);
  assert.equal(result.skipPermissions, true);
  assert.equal(result.changed, false);
  assert.deepEqual(result.changedFiles, []);
  assert.equal(result.plannedChanges, true);
  assert.ok(result.conflicts.length >= 4);
  for (const conflict of result.conflicts) {
    assert.equal(conflict.fixed, false);
    assert.equal(conflict.wouldFix, true);
  }
  assert.equal(fs.readFileSync(paths.pluginMcpPath, 'utf8'), legacyMcpText);
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), legacyToml);
  assert.equal(fs.existsSync(paths.pluginMcpBackupPath), false);
  assert.equal(fs.existsSync(paths.configTomlBackupPath), false);

  const inspected = inspectCodexPermissions();
  assert.equal(inspected.ok, true);
  assert.ok(inspected.conflicts.some((entry) => entry.target === 'pluginMcp' && entry.code === 'LEGACY_BROAD_DEFAULT'));
  assert.ok(inspected.conflicts.some((entry) => entry.target === 'configToml' && entry.tool === 'dsh_exec'));
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), legacyToml);
  assert.equal(fs.existsSync(paths.configTomlBackupPath), false);
});

test('syncCodexPlugins installs exact permissions, is idempotent, and exposes D3 default-on status', (t) => {
  const env = isolatedEnv(t);
  const paths = codexPermissionTargetPaths();
  assert.equal(paths.roots.codexHome, env.codexHome);

  const first = syncCodexPlugins();
  assert.equal(first.ok, true, first.error);
  assert.equal(first.changed, true);
  assert.equal(first.permissions && first.permissions.ok, true);
  assert.equal(first.permissions.autoAllowTools.includes('dsh_exec_status'), true);
  assert.equal(first.permissions.autoAllowTools.includes('dsh_exec'), false);
  assert.equal(first.importCodexTrusted.enabled, true);
  assert.equal(first.importCodexTrusted.envVar, 'DSH_BRIDGE_IMPORT_CODEX_TRUSTED');
  assert.equal(fs.existsSync(paths.pluginMcpPath), true);
  assert.equal(fs.existsSync(paths.configTomlPath), false, 'plugin-mode sync must not create a transportless config.toml');

  const server = JSON.parse(fs.readFileSync(paths.pluginMcpPath, 'utf8')).mcpServers.tri_bridge;
  assert.equal(server.default_tools_approval_mode, 'prompt');
  assert.equal(server.tools.dsh_exec_status.approval_mode, 'approve');
  assert.equal(server.tools.dsh_exec.approval_mode, 'prompt');

  const second = syncCodexPlugins();
  assert.equal(second.ok, true, second.error);
  assert.equal(second.changed, false);
  assert.equal(second.permissions.changed, false);

  assert.equal(resolveCodexTrustedImportStatus().enabled, true);
  process.env.DSH_BRIDGE_IMPORT_CODEX_TRUSTED = 'off';
  const disabled = resolveCodexTrustedImportStatus();
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.reason, 'env-disabled');
  delete process.env.DSH_BRIDGE_IMPORT_CODEX_TRUSTED;
  assert.equal(resolveCodexTrustedImportStatus().enabled, true);
});

test('plugin-only config.toml without [mcp_servers.tri_bridge] is left untouched (no invalid transport)', (t) => {
  isolatedEnv(t);
  const paths = codexPermissionTargetPaths();
  const pluginOnlyToml = [
    'model = "gpt-6.3-astra"',
    '',
    '[plugins."dsh-agy-codex@dsh-agy-codex-local"]',
    'enabled = true',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, pluginOnlyToml);

  const synced = syncCodexPlugins();
  assert.equal(synced.ok, true, synced.error);
  assert.equal(synced.permissions.ok, true);
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), pluginOnlyToml);
  assert.equal(fs.existsSync(paths.configTomlBackupPath), false);
});

test('broken transportless [mcp_servers.tri_bridge] in config.toml is reported and auto-cleaned', (t) => {
  isolatedEnv(t);
  const paths = codexPermissionTargetPaths();
  const brokenToml = [
    'model = "gpt-6.3-astra"',
    '',
    '[mcp_servers.user_other]',
    'command = "node"',
    'args = ["other.mjs"]',
    '',
    '[mcp_servers.tri_bridge]',
    'default_tools_approval_mode = "prompt"',
    '',
    '[mcp_servers.tri_bridge.tools.tri_status]',
    'approval_mode = "approve"',
    '',
    '[mcp_servers.tri_bridge.tools.dsh_exec]',
    'approval_mode = "prompt"',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, brokenToml);

  const inspected = inspectCodexPermissions();
  assert.equal(inspected.ok, true);
  assert.ok(
    inspected.conflicts.some(
      (entry) => entry.target === 'configToml' && entry.code === 'TRANSPORTLESS_MCP_SERVER_TABLE',
    ),
    'must flag transportless [mcp_servers.tri_bridge] table',
  );

  const repaired = syncCodexPermissions();
  assert.equal(repaired.ok, true, repaired.error);
  assert.equal(repaired.changed, true);
  const after = fs.readFileSync(paths.configTomlPath, 'utf8');
  assert.equal(after.includes('[mcp_servers.tri_bridge]'), false);
  assert.equal(after.includes('[mcp_servers.tri_bridge.tools.'), false);
  assert.ok(after.includes('model = "gpt-6.3-astra"'));
  assert.ok(after.includes('[mcp_servers.user_other]\ncommand = "node"\nargs = ["other.mjs"]'));
  assert.equal(fs.readFileSync(paths.configTomlBackupPath, 'utf8'), brokenToml);
});

test('TOML edge cases: dotted-key transport, multiline strings, array tables, deep subtables, and malformed transport', (t) => {
  isolatedEnv(t);
  const paths = codexPermissionTargetPaths();

  // 1. Dotted-key transport under [mcp_servers] must NOT delete [mcp_servers.tri_bridge.tools.dsh_exec]
  const dottedToml = [
    '[mcp_servers]',
    'tri_bridge.command = "node"',
    'tri_bridge.default_tools_approval_mode = "approve"',
    '',
    '[mcp_servers.tri_bridge.tools.dsh_exec]',
    'approval_mode = "prompt"',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, dottedToml);
  const dottedSync = syncCodexPermissions();
  assert.equal(dottedSync.ok, true, dottedSync.error);
  assert.ok(dottedSync.conflicts.some((c) => c.code === 'COMPLEX_TOML_SYNTAX'));
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), dottedToml);

  // 2. Multiline string containing [mcp_servers.tri_bridge] must NOT be corrupted
  const multilineToml = [
    'developer_instructions = """',
    '[mcp_servers.tri_bridge]',
    '"""',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, multilineToml);
  const multiSync = syncCodexPermissions();
  assert.equal(multiSync.ok, true, multiSync.error);
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), multilineToml);

  // 3. Array-of-tables [[hooks.SessionStart]] after transportless [mcp_servers.tri_bridge] + deep .env subtable
  const arrayAndSubtableToml = [
    '[mcp_servers.tri_bridge]',
    'default_tools_approval_mode = "prompt"',
    '',
    '[mcp_servers.tri_bridge.env]',
    'FOO = "bar"',
    '',
    '[[hooks.SessionStart]]',
    'matcher = "*"',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, arrayAndSubtableToml);
  const cleaned = syncCodexPermissions();
  assert.equal(cleaned.ok, true, cleaned.error);
  const afterClean = fs.readFileSync(paths.configTomlPath, 'utf8');
  assert.equal(afterClean.includes('[mcp_servers.tri_bridge'), false);
  assert.ok(afterClean.includes('[[hooks.SessionStart]]\nmatcher = "*"'));

  // 4. Malformed transport (command = 123) must report conflict and preserve original file
  const malformedToml = [
    '[mcp_servers.tri_bridge]',
    'command = 123',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, malformedToml);
  const malformedInspected = inspectCodexPermissions();
  assert.ok(
    malformedInspected.conflicts.some((c) => c.code === 'MALFORMED_MCP_SERVER_TRANSPORT'),
    'must flag malformed transport',
  );
  const malformedSync = syncCodexPermissions();
  assert.equal(malformedSync.ok, true, malformedSync.error);
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), malformedToml);

  // 5. Dotted key inside explicit [mcp_servers.tri_bridge] must NOT append duplicate subtable
  const dottedInsideToml = [
    '[mcp_servers.tri_bridge]',
    'command = "node"',
    'tools.dsh_exec.approval_mode = "prompt"',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, dottedInsideToml);
  const dottedInsideSync = syncCodexPermissions();
  assert.equal(dottedInsideSync.ok, true, dottedInsideSync.error);
  assert.ok(dottedInsideSync.conflicts.some((c) => c.code === 'COMPLEX_TOML_SYNTAX'));
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), dottedInsideToml);

  // 6. Multiline string containing fake default_tools_approval_mode must NOT mask real broad default
  const maskedDefaultToml = [
    '[mcp_servers.tri_bridge]',
    'command = "node"',
    'note = """',
    'default_tools_approval_mode = "prompt"',
    '"""',
    'default_tools_approval_mode = "approve"',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, maskedDefaultToml);
  const maskedSync = syncCodexPermissions();
  assert.equal(maskedSync.ok, true, maskedSync.error);
  const afterMasked = fs.readFileSync(paths.configTomlPath, 'utf8');
  assert.ok(afterMasked.includes('note = """\ndefault_tools_approval_mode = "prompt"\n"""'));
  assert.equal(afterMasked.includes('default_tools_approval_mode = "approve"'), false);

  // 7. Multiline approval_mode value must NOT be corrupted by single-line replacement
  const multilineApprovalToml = [
    '[mcp_servers.tri_bridge]',
    'command = "node"',
    'default_tools_approval_mode = """',
    'approve',
    '"""',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, multilineApprovalToml);
  const multiValSync = syncCodexPermissions();
  assert.equal(multiValSync.ok, true, multiValSync.error);
  assert.ok(multiValSync.conflicts.some((c) => c.code === 'COMPLEX_TOML_SYNTAX'));
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), multilineApprovalToml);

  // 8. Inline table inside [mcp_servers.tri_bridge.tools] must NOT append duplicate subtable
  const inlineSubtableToml = [
    '[mcp_servers.tri_bridge]',
    'command = "node"',
    '',
    '[mcp_servers.tri_bridge.tools]',
    'dsh_exec = { approval_mode = "prompt" }',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, inlineSubtableToml);
  const inlineSubSync = syncCodexPermissions();
  assert.equal(inlineSubSync.ok, true, inlineSubSync.error);
  assert.ok(inlineSubSync.conflicts.some((c) => c.code === 'COMPLEX_TOML_SYNTAX'));
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), inlineSubtableToml);

  // 9. TOML 4-quote multiline terminator ("""a"""") + comment must NOT mask real broad default
  const fourQuoteToml = [
    '[mcp_servers.tri_bridge]',
    'command = "node"',
    'args = ["""a"""", """',
    'default_tools_approval_mode = "prompt"',
    '""" # """',
    ']',
    'default_tools_approval_mode = "approve"',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, fourQuoteToml);
  const fourQuoteSync = syncCodexPermissions();
  assert.equal(fourQuoteSync.ok, true, fourQuoteSync.error);
  const afterFourQuote = fs.readFileSync(paths.configTomlPath, 'utf8');
  assert.ok(afterFourQuote.includes('args = ["""a"""", """\ndefault_tools_approval_mode = "prompt"\n""" # """\n]'));
  assert.equal(afterFourQuote.includes('default_tools_approval_mode = "approve"'), false);
  assert.ok(afterFourQuote.includes('default_tools_approval_mode = "prompt"\n'));

  // 10. Non-inline-table assignments under [mcp_servers.tri_bridge.tools] (e.g. dsh_exec = []), tools = [], or array-of-tables under tri_bridge
  for (const invalidToolsToml of [
    '[mcp_servers.tri_bridge]\ncommand = "node"\n\n[mcp_servers.tri_bridge.tools]\ndsh_exec = []\n',
    '[mcp_servers.tri_bridge]\ncommand = "node"\ntools = []\n',
    '[mcp_servers.tri_bridge]\ncommand = "node"\n\n[[mcp_servers.tri_bridge.default_tools_approval_mode]]\n',
    '[[mcp_servers.tri_bridge]]\ncommand = "node"\n',
  ]) {
    writeText(paths.configTomlPath, invalidToolsToml);
    const res = syncCodexPermissions();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.changed, false);
    assert.ok(res.conflicts.some((c) => c.code === 'COMPLEX_TOML_SYNTAX'));
    assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), invalidToolsToml);
  }
});

test('doctor flags dotted and inline server definitions without rewriting user settings', (t) => {
  isolatedEnv(t);
  const paths = codexPermissionTargetPaths();
  for (const text of [
    '[mcp_servers]\ntri_bridge.default_tools_approval_mode = "prompt"\n',
    'mcp_servers.tri_bridge.tools.dsh_exec.approval_mode = "approve"\n',
    '[mcp_servers]\n"tri_bridge" = {command="node", default_tools_approval_mode="approve"}\n',
    'mcp_servers = {tri_bridge={default_tools_approval_mode="prompt"}}\n',
    'mcp_servers = {other={args=["a,b","}"]}, "tri\\u005fbridge"={command="node"}}\n',
    "mcp_servers = { other={args=[\n  'value'\n]}, 'tri_bridge'.command='node' }\n",
  ]) {
    writeText(paths.configTomlPath, text);
    const report = inspectPermissionConflicts();
    assert.equal(report.ok, false, text);
    assert.ok(report.conflicts.some((c) => c.code === 'COMPLEX_TOML_SYNTAX' && c.target === 'configToml'), text);
    const synced = syncCodexPermissions();
    assert.equal(synced.ok, true, synced.error);
    assert.equal(synced.targets.configToml.changed, false);
    assert.ok(synced.conflicts.some((c) => !c.fixed && !c.wouldFix && c.code === 'COMPLEX_TOML_SYNTAX'));
    assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), text);
    assert.equal(fs.existsSync(paths.configTomlBackupPath), false);
  }
});

test('unrelated inline servers, strings and comments do not trigger bridge diagnostics', (t) => {
  isolatedEnv(t);
  const paths = codexPermissionTargetPaths();
  const text = [
    'mcp_servers = {other={args=["},tri_bridge={","[","]"],env={tri_bridge="ok"}}, tri_bridge_alt={command="node"}} # tri_bridge={}',
    'developer_instructions = """',
    'mcp_servers = {tri_bridge={}}',
    '"""',
    '',
  ].join('\n');
  writeText(paths.configTomlPath, text);
  const target = inspectCodexPermissions().targets.configToml;
  assert.equal(target.error, null);
  assert.deepEqual(target.conflicts, []);
  assert.equal(target.nextText, text);
});

test('nested array rows stay with their enclosing table during cleanup and approval sync', (t) => {
  isolatedEnv(t);
  const paths = codexPermissionTargetPaths();
  const array = 'custom = [\r\n  ["[", "]"], # ]\r\n  ["key"]\r\n]\r\n';
  const suffix = '[[hooks.SessionStart]]\r\nmatcher = "*"';
  const header = '[mcp_servers.tri_bridge]\r\n';
  writeText(paths.configTomlPath, header + array + suffix);
  const cleaned = syncCodexPermissions();
  assert.equal(cleaned.ok, true, cleaned.error);
  assert.ok(cleaned.conflicts.some((c) => c.code === 'TRANSPORTLESS_MCP_SERVER_TABLE'));
  assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), suffix);

  writeText(paths.configTomlPath, header + array + 'command="node"\r\n' + suffix);
  const updated = syncCodexPermissions();
  assert.equal(updated.ok, true, updated.error);
  const after = fs.readFileSync(paths.configTomlPath, 'utf8');
  assert.ok(after.includes(header + 'default_tools_approval_mode = "prompt"\r\n' + array + 'command="node"\r\n' + suffix));
  assert.equal(syncCodexPermissions().changed, false);
});

test('unbalanced arrays block cleanup before any TOML write', (t) => {
  isolatedEnv(t);
  const paths = codexPermissionTargetPaths();
  for (const text of [
    '[mcp_servers.tri_bridge]\nargs = [\n["x"]\n[profiles.a]\nmodel = "keep"\n',
    '[mcp_servers.tri_bridge]\n]\n',
  ]) {
    writeText(paths.configTomlPath, text);
    const result = syncCodexPermissions();
    assert.equal(result.ok, false);
    assert.equal(result.targets.configToml.code, 'INVALID_TOML');
    assert.equal(fs.readFileSync(paths.configTomlPath, 'utf8'), text);
  }
});
