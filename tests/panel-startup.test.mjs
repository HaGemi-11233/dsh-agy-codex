import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listCliSessions, panelEntry, openPanel } from '../clients/agy-plugin/bin/lib/cli-sessions.mjs';
import { applySessionInput } from '../clients/agy-plugin/ui/src/host-adapter.mjs';

test('late session launch arguments refresh the active list without overwriting a user action', () => {
  const args = { conversationId: 'target', query: 'focused' };
  const blank = () => ({ query: '', selectedId: '', caps: { serverTools: {} } });
  const state = blank();
  assert.equal(applySessionInput(state, args), true);
  assert.equal(state.selectedId, 'target');
  assert.equal(state.narrowView, 'detail');
  assert.equal(state.query, 'focused');
  assert.equal(applySessionInput(state, args), false);
  const early = { ...blank(), caps: null };
  assert.equal(applySessionInput(early, args), false);
  assert.equal(early.selectedId, 'target');
  assert.equal(early.query, 'focused');
  for (const user of [{ queryEdited: true, query: 'mine' }, { selectedId: 'other' }, { creatingNew: true }]) {
    const edited = { ...blank(), ...user };
    assert.equal(applySessionInput(edited, args), false);
    assert.deepEqual(edited, { ...blank(), ...user });
  }
});

test('only unfiltered launches may return a pending packet and cancel a slow read', async () => {
  assert.equal(panelEntry('dsh_cli_sessions', {}), 'sessions');
  assert.equal(panelEntry('dsh_settings_panel'), 'settings');
  for (const args of [{ query: 'term' }, { sessionId: 'abc' }, { conversationId: 'def' }, { limit: 5 }, { verbose: true }]) {
    assert.equal(panelEntry('dsh_cli_sessions', args), '');
  }
  assert.equal(panelEntry('dsh_settings', { action: 'set' }), '');
  const full = { structuredContent: { ok: true, revision: 42 } };
  assert.equal(await openPanel('settings', async () => full), full);
  await assert.rejects(openPanel('settings', async () => { throw new Error('access denied'); }), /access denied/);
  let cancelled = false;
  const result = await openPanel('sessions', signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }, { once: true });
  }), 5);
  assert.equal(cancelled, true);
  assert.deepEqual(result.structuredContent, { ok: true, pending: true, initialView: 'sessions' });
  assert.equal('sessions' in result.structuredContent, false);
});

test('quick first page is independent of warm status, retains the full count and invalidates changed previews', async t => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-list-preview-'));
  t.after(() => fs.rmSync(cliHome, { recursive: true, force: true }));
  const write = (id, text) => {
    const dir = path.join(cliHome, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'USER_INPUT', content: text, input_tokens: 2 }));
    const stamp = 1_700_000_000 + Number(id.slice(4));
    fs.utimesSync(file, stamp, stamp);
  };
  for (let i = 0; i < 52; i++) write('test' + i, 'document ' + i);
  const first = await listCliSessions({ cliHome, limit: 4, quick: true, warmProvider: () => new Promise(() => {}) });
  assert.equal(first.warmPending, true);
  assert.equal('bridgeOnline' in first, false);
  assert.equal(first.totalCount, 52);
  assert.deepEqual(first.sessions.map(s => s.conversationId), ['test51', 'test50', 'test49', 'test48']);
  first.sessions[1].usage.inputTokens = 100;
  const warmProvider = async () => ({ bridgeOnline: true, warmIds: new Set(['test50']) });
  const search = await listCliSessions({ cliHome, query: 'document 10', limit: 1, warmProvider });
  assert.equal(search.sessions[0].conversationId, 'test10');
  write('test51', 'updated contents');
  const next = await listCliSessions({ cliHome, limit: 2, warmProvider });
  assert.equal(next.sessions[0].preview, 'updated contents');
  assert.equal(next.sessions[1].usage.inputTokens, 2);
  assert.equal(next.sessions[1].warm, true);
  assert.equal(next.bridgeOnline, true);
});
