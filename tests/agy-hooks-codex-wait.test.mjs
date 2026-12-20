/**
 * AGY PostToolUse wait-continue matcher contract: codex_wait must be listed
 * alongside dsh_wait / dsh_create_session, and unrelated tools must not match.
 *
 * Pure in-process test (no child_process) so it can run with:
 *   node --test --test-isolation=none tests/agy-hooks-codex-wait.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const HOOKS_JSON = path.join(REPO_ROOT, 'clients', 'agy-plugin', 'hooks.json');

function loadWaitContinueMatcher() {
  const hooks = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  const group = hooks['dsh-bridge-wait-continue'];
  assert.ok(group && Array.isArray(group.PostToolUse), 'dsh-bridge-wait-continue.PostToolUse must exist');
  assert.ok(group.PostToolUse.length >= 1, 'PostToolUse must have at least one entry');
  const entry = group.PostToolUse[0];
  assert.equal(typeof entry.matcher, 'string');
  assert.ok(entry.matcher.length > 0, 'PostToolUse matcher must be non-empty');
  return entry.matcher;
}

test('dsh-bridge-wait-continue matcher includes codex_wait', () => {
  const matcher = loadWaitContinueMatcher();
  const regex = new RegExp(matcher);

  for (const name of [
    'call_mcp_tool',
    'mcp_dsh-bridge_dsh_codex_wait',
    'mcp_dsh_codex_wait',
    'mcp_dsh-agy-bridge_dsh_codex_wait',
    'mcp_dsh_dsh_wait',
    'mcp_dsh_dsh_create_session',
    'mcp_dsh-bridge_dsh_dsh_wait',
    'mcp_dsh-bridge_dsh_dsh_create_session',
    'mcp_dsh-agy-bridge_dsh_dsh_wait',
    'dsh_wait',
    'dsh_create_session',
  ]) {
    assert.equal(regex.test(name), true, `matcher should match ${name}`);
  }
});

test('dsh-bridge-wait-continue matcher rejects unrelated tools', () => {
  const regex = new RegExp(loadWaitContinueMatcher());

  for (const name of [
    'mcp_dsh-bridge_dsh_dsh_context',
    'mcp_dsh-bridge_dsh_codex_consult',
    'mcp_dsh-bridge_dsh_codex_status',
    'mcp_dsh_codex_consult',
    'mcp_dsh_codex_status',
    'mcp_dsh_codex_review',
    'dsh_context',
    'codex_consult',
    'read_file',
    'call_mcp_tool_extra',
    'mcp_other_codex_wait',
    'other_dsh_wait',
    'dsh_wait_extra',
  ]) {
    assert.equal(regex.test(name), false, `matcher should not match ${name}`);
  }
});
