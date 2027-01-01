import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listCliSessions, assignCliTask, linkCliHandoff, withParentTasks, panelEntry, openPanel } from '../clients/agy-plugin/bin/lib/cli-sessions.mjs';
import { applySessionInput } from '../clients/agy-plugin/ui/src/host-adapter.mjs';
import { taskGroups } from '../clients/agy-plugin/ui/src/session-controls.mjs';

test('preserve an explicit task through a new handoff without merging lookalike titles or editing transcripts', async t => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-task-'));
  t.after(() => fs.rmSync(cliHome, { recursive: true, force: true }));
  const roots = [cliHome];
  const write = id => {
    const dir = path.join(cliHome, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'USER_INPUT', content: '同一个标题' }));
    return file;
  };
  const source = write('original');
  const before = fs.readFileSync(source);
  write('unrelated');
  await linkCliHandoff('original', 'next-session', roots);
  write('next-session');
  const list = opts => listCliSessions({ roots, quick: true, byTask: true, ...opts });
  assert.deepEqual(taskGroups((await list()).sessions).map(g => g.sessions.length), [2, 1]);
  assert.equal((await assignCliTask({ roots, sessionIds: ['original', '../absent'], taskName: 'skip' })).ok, false);
  const values = { roots, sessionIds: ['original', 'next-session'], taskName: '登录页改版' };
  assert.equal((await assignCliTask(values)).updated, 2);
  await linkCliHandoff('next-session', 'final-session', roots);
  write('final-session');
  const found = await list({ query: '登录页改版' });
  assert.equal(found.totalCount, 3);
  assert.deepEqual(found.taskNames, ['登录页改版']);
  assert.equal(taskGroups(found.sessions)[0].sessions.length, 3);
  const remote = await withParentTasks({ sessions: [
    { workspaceRoot: 'w', sourceConversationId: 'original' },
    { workspaceRoot: 'w', sourceConversationId: 'final-session' },
    { workspaceRoot: 'w', sourceConversationId: 'original', taskDetached: true },
  ] }, roots);
  assert.deepEqual(taskGroups(remote.sessions, { native: true }).map(g => [g.label, g.sessions.length]),
    [['登录页改版', 2], ['未归组', 1]]);
  assert.equal((await assignCliTask({ ...values, taskName: '' })).ok, true);
  assert.equal((await list({ query: '登录页改版' })).totalCount, 1);
  assert.deepEqual(fs.readFileSync(source), before);
});

test('task groups persist without SQLite and never overwrite a damaged index', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-task-store-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const roots = [home];
  const dir = path.join(home, 'brain', 'alpha', '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: 'hello' }));
  const task = { roots, sessionIds: ['alpha'], taskName: '联调' };
  assert.equal((await assignCliTask(task)).ok, true);
  const file = path.join(home, 'bridge-session-tasks.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [['alpha', '联调']]);
  fs.writeFileSync(file, '{');
  assert.equal((await assignCliTask(task)).code, 'TASK_SAVE_FAILED');
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  assert.equal((await listCliSessions({ roots, quick: true })).sessions.length, 1);
  fs.writeFileSync(file, '[]');
  assert.equal((await assignCliTask(task)).ok, true);
});

test('keep earlier task labels when converting a preview SQLite index', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('SQLite preview format unavailable on this Node version');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-task-upgrade-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const legacy = path.join(home, 'bridge-session-tasks.db');
  const db = new sqlite.DatabaseSync(legacy);
  try {
    db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, label TEXT); INSERT INTO tasks VALUES ('alpha', '已有任务')");
  } finally {
    db.close();
  }
  const dir = path.join(home, 'brain', 'alpha', '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: 'hello' }));
  const roots = [home];
  await Promise.all(['second', 'third'].map(id => linkCliHandoff('alpha', id, roots)));
  const file = path.join(home, 'bridge-session-tasks.json');
  const labels = Object.fromEntries(JSON.parse(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(labels, { alpha: '已有任务', second: '已有任务', third: '已有任务' });
  assert.equal(fs.existsSync(legacy), true);
});

test('native task view groups real sources and batches within a workspace and respects manual overrides', () => {
  const row = { title: 'Agent Invoke', workspaceRoot: 'one', sourceConversationId: 'parent' };
  const rows = [row, { ...row, archived: true }, { ...row, workspaceRoot: 'two' },
    { ...row, taskName: '文档' }, { ...row, sourceConversationId: '', batchId: 'b' },
    { ...row, sourceConversationId: '', batchId: 'b' }, { title: row.title }];
  const groups = taskGroups(rows, { native: true, parents: [{ conversationId: 'parent', title: '开发联调' }] });
  assert.deepEqual(groups.map(g => [g.label, g.sessions.length]), [['开发联调', 2], ['文档', 1], ['Agent Invoke', 2], ['未归组', 2]]);
});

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
  const task = { roots: [cliHome], sessionIds: ['test50', 'test1', 'test0'], taskName: 'older group' };
  assert.equal((await assignCliTask(task)).ok, true);
  const grouped = await listCliSessions({ cliHome, limit: 4, byTask: true, warmProvider });
  assert.deepEqual(grouped.sessions.map(s => s.conversationId), ['test51', 'test50', 'test1', 'test0']);
});
