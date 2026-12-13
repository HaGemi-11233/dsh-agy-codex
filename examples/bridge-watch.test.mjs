import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { watch, encode } from './bridge-watch.mjs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('CLI to loopback with disposable discovery', async t => {
  const { finish, io } = fixture(t);
  finish('a'); finish('b');
  const server = createServer(async (req, res) => {
    if (req.url !== '/bridge/wait-batch' || req.headers.authorization !== 'Bearer dummy')
      return res.writeHead(403).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.end(JSON.stringify(await io.read(JSON.parse(raw))));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const file = join(tmpdir(), crypto.randomUUID() + '.json');
  writeFileSync(file, JSON.stringify({ port: server.address().port, readSecret: 'dummy',
    consultSecret: 'unused', execSecret: 'unused' }), { flag: 'wx' });
  t.after(() => unlinkSync(file));
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('./bridge-watch.mjs', import.meta.url)), JSON.stringify(base)],
    { env: { ...process.env, DSH_AGY_CLIENT_FILE: file }, timeout: 6000, windowsHide: true });
  assert.equal(stderr, '');
  assert.equal(JSON.parse(stdout).reason, 'all');
});

const targets = ['a','b'].map(sessionId => ({ sessionId, sinceSeq: 0, completionMarker: 'END-' + sessionId }));
const base = { watchId: 'w', generation: 1, targets };
function fixture(t, change = () => {}) {
  const store = new BridgeStore();
  t.after(() => store.dispose());
  for (const { sessionId } of targets) {
    store.createSession({ sessionId, workspaceRoot: process.cwd() });
    store.noteSessionActivity(sessionId, true);
  }
  function finish(id, marker = 'END-' + id) {
    store.appendMessage(id, { role: 'assistant', text: 'private\n' + marker });
    store.noteSessionActivity(id, false);
  }
  let time = 0;
  const io = { now: () => time, pause: async ms => { time += ms; },
    read: async body => {
      change(time, store, finish, body);
      return store.waitBatch({ ...body, timeoutMs: 0 });
    } };
  return { finish, io };
}
test('any catches a reply before launch without leaking text', async t => {
  const { finish, io } = fixture(t);
  finish('a');
  const event = await watch({ ...base, mode: 'any' }, io);
  assert.equal(event.reason, 'any');
  assert.ok(!encode(event).includes('private'));
});
test('all removes finished sessions', async t => {
  const { finish, io } = fixture(t, (ms, s, done, body) => {
    if (ms) { assert.equal(body.targets.length, 1); done('b'); }
  });
  finish('a');
  assert.equal((await watch(base, io)).reason, 'all');
});
test('wrong marker needs attention even under all', async t => {
  const { finish, io } = fixture(t);
  finish('a','OLD');
  assert.equal((await watch(base, io)).reason, 'attention');
});
test('local stall spans slices', async t => {
  const { io } = fixture(t);
  assert.equal((await watch(base, io)).reason, 'attention');
  assert.equal(io.now(), 90000);
});
test('stream growth without message sequence changes', async t => {
  const { io } = fixture(t, (ms,s) => {
    for (const x of targets) s.noteProgress(x.sessionId, 'thinking', null, 2);
  });
  assert.equal((await watch(base, io)).reason, 'deadline');
});
test('transport error never echoes secrets', async () => {
  const e = await watch(base, { read: async () => { throw Error('private'); } });
  assert.equal(e.reason, 'unavailable');
  assert.ok(!encode(e).includes('private'));
});
test('byte cap includes newline', () => {
  assert.equal(JSON.parse(encode({ text: '桥'.repeat(700) })).reason, 'overflow');
});
