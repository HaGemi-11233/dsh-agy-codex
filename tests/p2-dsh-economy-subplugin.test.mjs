/**
 * P2 Step 2 Wave 1 Chunk D: tri-side economy-core alignment, dsh-economy
 * ultra-light Codex subplugin (zero MCP prefix tax), marketplace registration,
 * installer/doctor verification, and local rollout audit CLI.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_WATERMARKS,
  auditRollout,
  classifyWatermark,
  parseRolloutJsonl,
  runCli,
} from '../clients/codex-economy-plugin/bin/audit-rollout.mjs';
import {
  CURSOR_MAP_MAX_ENTRIES as guardCursorMapMaxEntries,
  LIVE_PREVIEW_MAX_CHARS as guardLivePreviewMaxChars,
  PREVIEW_HISTORY_MAX_ITEMS as guardPreviewHistoryMaxItems,
} from '../clients/codex-plugin/bin/lib/economy-guard.mjs';
import * as economyCore from '../dsh-plugin/lib/core/economy-core.mjs';
import { readBridgeVersions, verifyCodexManifest } from '../scripts/lib/tri-install.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ECONOMY_PLUGIN_DIR = path.join(ROOT, 'clients', 'codex-economy-plugin');
const AUDIT_SCRIPT = path.join(ECONOMY_PLUGIN_DIR, 'bin', 'audit-rollout.mjs');

const CORE_PATHS = [
  path.join(ROOT, 'dsh-plugin', 'lib', 'core', 'economy-core.mjs'),
  path.join(ROOT, 'clients', 'agy-plugin', 'bin', 'lib', 'economy-core.mjs'),
  path.join(ROOT, 'clients', 'codex-plugin', 'bin', 'lib', 'economy-core.mjs'),
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-economy-subplugin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCliInProcess(argv) {
  let stdout = '';
  let stderr = '';
  const code = runCli(argv, {
    stdout: { write: (chunk) => { stdout += String(chunk); } },
    stderr: { write: (chunk) => { stderr += String(chunk); } },
  });
  return { code, stdout, stderr };
}

function jsonl(events) {
  return events.map((event) => JSON.stringify(event)).join('\n');
}

function tokenEvent({ total, last }) {
  return {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: total,
        last_token_usage: last,
      },
    },
  };
}

function rolloutFor({ sessionId, turns, peak, total, last, tools = [] }) {
  const events = [
    { type: 'session_meta', payload: { id: sessionId, timestamp: '2026-12-20T00:00:00.000Z' } },
  ];
  for (let index = 0; index < turns; index += 1) {
    events.push({ type: 'turn_context', payload: { turn_id: `${sessionId}-turn-${index + 1}` } });
    events.push({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
    });
  }
  events.push(
    tokenEvent({
      total,
      last: last ?? { input_tokens: peak, cached_input_tokens: 0, output_tokens: 0 },
    }),
  );
  events.push('not-a-json-line');
  for (const tool of tools) {
    events.push({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: tool.name,
        call_id: tool.callId,
        arguments: '{}',
      },
    });
  }
  return jsonl(events);
}

test('economy-core is byte-identical across host, AGY and Codex clients', () => {
  const hostBytes = fs.readFileSync(CORE_PATHS[0]);
  for (const file of CORE_PATHS.slice(1)) {
    assert.equal(
      fs.readFileSync(file).equals(hostBytes),
      true,
      `${path.relative(ROOT, file)} must be byte-identical to the host economy-core`,
    );
  }
  assert.equal(guardCursorMapMaxEntries, economyCore.CURSOR_MAP_MAX_ENTRIES);
  assert.equal(guardPreviewHistoryMaxItems, economyCore.PREVIEW_HISTORY_MAX_ITEMS);
  assert.equal(guardLivePreviewMaxChars, economyCore.LIVE_PREVIEW_MAX_CHARS);
});

test('marketplace.json lists dsh-agy-codex and dsh-economy side by side', () => {
  const marketplace = readJson(path.join(ROOT, '.agents', 'plugins', 'marketplace.json'));
  const entries = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
  const codex = entries.find((entry) => entry && entry.name === 'dsh-agy-codex');
  const economy = entries.find((entry) => entry && entry.name === 'dsh-economy');
  assert.ok(codex, 'marketplace must keep dsh-agy-codex');
  assert.deepEqual(codex.source, { source: 'local', path: './clients/codex-plugin' });
  assert.ok(economy, 'marketplace must add dsh-economy');
  assert.deepEqual(economy.source, {
    source: 'local',
    path: './clients/codex-economy-plugin',
  });
  assert.deepEqual(economy.policy, {
    installation: 'AVAILABLE',
    authentication: 'ON_INSTALL',
  });
  assert.equal(economy.category, 'Developer Tools');
});

test('dsh-economy is an ultra-light Codex plugin with zero MCP servers', () => {
  const pluginDir = ECONOMY_PLUGIN_DIR;
  const plugin = readJson(path.join(pluginDir, '.codex-plugin', 'plugin.json'));
  assert.equal(plugin.name, 'dsh-economy');
  assert.equal(plugin.version, '0.101.1');
  assert.equal(plugin.skills, './skills/');
  assert.equal(Object.prototype.hasOwnProperty.call(plugin, 'mcpServers'), false);
  assert.equal(fs.existsSync(path.join(pluginDir, '.mcp.json')), false);
  assert.equal(
    fs.statSync(path.join(pluginDir, 'skills', 'dsh-economy', 'SKILL.md')).isFile(),
    true,
  );
  assert.equal(fs.statSync(path.join(pluginDir, 'bin', 'audit-rollout.mjs')).isFile(), true);

  const manifest = verifyCodexManifest();
  assert.equal(manifest.ok, true, JSON.stringify(manifest.checks));
  assert.ok(manifest.checks.some((check) => check.id === 'economy-marketplace' && check.ok));
  assert.ok(manifest.checks.some((check) => check.id === 'economy-plugin-json' && check.ok));
  assert.ok(manifest.checks.some((check) => check.id === 'economy-no-mcp-file' && check.ok));
  assert.ok(manifest.checks.some((check) => check.id === 'economy-files' && check.ok));

  const versions = readBridgeVersions();
  assert.equal(versions.aligned, true, JSON.stringify(versions));
  assert.equal(versions.codexEconomyClient, '0.101.1');

  const sourceText = fs
    .readFileSync(path.join(pluginDir, 'bin', 'audit-rollout.mjs'), 'utf8')
    .toLowerCase();
  const forbidden = [['c:', '\\\\', 'users'].join(''), ['e:', '\\\\', 'agy_box'].join('')];
  for (const needle of forbidden) {
    assert.equal(sourceText.includes(needle), false, 'audit-rollout.mjs must not hardcode local paths');
  }
});

test('audit-rollout stats and watermarks on synthetic rollouts', (t) => {
  const dir = makeTempDir(t);
  const sessionsDir = path.join(dir, 'sessions', '2026', '12', '20');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const files = {
    normal: path.join(sessionsDir, 'rollout-2026-12-20-normal.jsonl'),
    soft: path.join(sessionsDir, 'rollout-2026-12-20-soft.jsonl'),
    hard: path.join(sessionsDir, 'rollout-2026-12-20-hard.jsonl'),
  };
  fs.writeFileSync(
    files.normal,
    rolloutFor({
      sessionId: 'sess-normal',
      turns: 2,
      peak: 30_000,
      total: { input_tokens: 20_000, cached_input_tokens: 9_000, output_tokens: 900 },
      last: { input_tokens: 30_000, cached_input_tokens: 12_000, output_tokens: 200 },
      tools: [
        { name: 'shell', callId: 'n-call-1' },
        { name: 'apply_patch', callId: 'n-call-2' },
      ],
    }),
  );
  fs.writeFileSync(
    files.soft,
    rolloutFor({
      sessionId: 'sess-soft',
      turns: 1,
      peak: 70_000,
      total: { input_tokens: 70_000, cached_input_tokens: 35_000, output_tokens: 1_000 },
      last: { input_tokens: 70_000, cached_input_tokens: 35_000, output_tokens: 400 },
      tools: [{ name: 'wait', callId: 's-call-1' }],
    }),
  );
  fs.writeFileSync(
    files.hard,
    rolloutFor({
      sessionId: 'sess-hard',
      turns: 1,
      peak: 130_000,
      total: { input_tokens: 130_000, cached_input_tokens: 52_000, output_tokens: 2_000 },
      last: { input_tokens: 130_000, cached_input_tokens: 52_000, output_tokens: 800 },
      tools: [
        { name: 'shell', callId: 'h-call-1' },
        { name: 'codex_wait', callId: 'h-call-2' },
      ],
    }),
  );

  assert.equal(classifyWatermark(64_999).level, 'ok');
  assert.equal(classifyWatermark(65_000).level, 'soft_warn');
  assert.equal(classifyWatermark(119_999).level, 'soft_warn');
  assert.equal(classifyWatermark(120_000).level, 'hard_stop');
  assert.equal(AUDIT_WATERMARKS.softWarnMin, 65_000);
  assert.equal(AUDIT_WATERMARKS.hardStopMin, 120_000);

  const parsedSoft = parseRolloutJsonl(fs.readFileSync(files.soft, 'utf8'), {
    fileName: files.soft,
  });
  assert.equal(parsedSoft.sessionId, 'sess-soft');
  assert.equal(parsedSoft.turns, 1);
  assert.equal(parsedSoft.peakContextTokens, 70_000);
  assert.equal(parsedSoft.watermark, 'soft_warn');
  assert.equal(parsedSoft.waitCalls, 1);
  assert.equal(parsedSoft.toolCalls, 1);

  const report = auditRollout({ dir: path.join(dir, 'sessions'), now: Date.now() });
  assert.equal(report.totals.sessions, 3);
  assert.equal(report.totals.turns, 4);
  assert.equal(report.totals.peakContextTokens, 130_000);
  assert.equal(report.totals.inputTokens, 220_000);
  assert.equal(report.totals.cachedInputTokens, 96_000);
  assert.equal(report.totals.outputTokens, 3_900);
  assert.equal(report.totals.cacheHitRate, 0.4364);
  assert.equal(report.totals.toolCalls, 5);
  assert.equal(report.totals.waitCalls, 2);
  assert.equal(report.totals.softWarnSessions, 1);
  assert.equal(report.totals.hardStopSessions, 1);
  assert.deepEqual(
    report.softWarnSessions.map((session) => session.sessionId),
    ['sess-soft'],
  );
  assert.deepEqual(
    report.hardStopSessions.map((session) => session.sessionId),
    ['sess-hard'],
  );

  const dirCli = runCliInProcess([
    '--dir',
    path.join(dir, 'sessions'),
    '--days',
    '7',
    '--json',
  ]);
  assert.equal(dirCli.code, 0, dirCli.stderr);
  const dirJson = JSON.parse(dirCli.stdout);
  assert.equal(dirJson.totals.sessions, 3);
  assert.deepEqual(
    dirJson.softWarnSessions.map((session) => session.sessionId),
    ['sess-soft'],
  );
  assert.deepEqual(
    dirJson.hardStopSessions.map((session) => session.sessionId),
    ['sess-hard'],
  );

  const fileCli = runCliInProcess(['--file', files.hard, '--json']);
  assert.equal(fileCli.code, 0, fileCli.stderr);
  const fileJson = JSON.parse(fileCli.stdout);
  assert.equal(fileJson.totals.sessions, 1);
  assert.equal(fileJson.totals.hardStopSessions, 1);
  assert.equal(fileJson.totals.softWarnSessions, 0);
  assert.equal(fileJson.sessions[0].sessionId, 'sess-hard');

  const textCli = runCliInProcess(['--file', files.soft]);
  assert.equal(textCli.code, 0, textCli.stderr);
  assert.match(textCli.stdout, /Soft warn/);
  assert.match(textCli.stdout, /sess-soft/);

  assert.ok(AUDIT_SCRIPT.endsWith('audit-rollout.mjs'));
});
