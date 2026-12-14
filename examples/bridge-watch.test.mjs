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

/* ---------------- V2.2 tri-bridge: async peer Jobs ---------------- */

function clock() {
  let time = 0;
  return { now: () => time, pause: async ms => { time += ms; } };
}
const job = (provider, jobId) => ({ provider, jobId });
const statusOf = (target, patch) => ({ ok: true, provider: target.provider,
  jobId: target.jobId, taskStatus: 'running', durationMs: null, resultPath: null,
  error: null, job: { updatedAt: 0, phase: 'running' }, ...patch });

test('jobs only: a completed peer job settles all', async () => {
  const c = clock(), seen = [];
  const readJob = async target => {
    seen.push(target.provider + ':' + target.jobId);
    return statusOf(target, { taskStatus: 'completed', durationMs: 1200,
      resultPath: '/tmp/r.md' });
  };
  const event = await watch({ watchId: 'w', generation: 1, maxSec: 5,
    jobs: [job('codex', 'job-a'), job('agy', 'job-b')] },
  { readJob, now: c.now, pause: c.pause });
  assert.equal(event.reason, 'all');
  assert.deepEqual(seen.sort(), ['agy:job-b', 'codex:job-a']);
  assert.equal(event.jobRows.length, 2);
  assert.ok(event.jobRows.every(r => r.state === 'completed' && r.durationMs === 1200));
  assert.equal(event.rows.length, 0);
  assert.ok(!encode(event).includes('prompt'));
});

test('jobs: failed, cancelled and orphaned need attention at once', async () => {
  for (const taskStatus of ['failed', 'cancelled', 'orphaned']) {
    const c = clock();
    const event = await watch({ watchId: 'w', generation: 1, maxSec: 5,
      jobs: [job('agy', 'job-x')] },
    { readJob: async target => statusOf(target, { taskStatus, error: 'boom\nboom' }),
      now: c.now, pause: c.pause });
    assert.equal(event.reason, 'attention');
    assert.equal(event.jobRows[0].state, taskStatus);
    assert.equal(event.jobRows[0].error, 'boom boom');
    assert.equal(c.now(), 0, 'first poll must decide without waiting');
  }
});

test('mixed: a replying session wins any while the job still runs', async t => {
  const { finish, io } = fixture(t);
  finish('a');
  const c = clock();
  const event = await watch({ watchId: 'w', generation: 1, mode: 'any', maxSec: 5,
    targets: [targets[0]], jobs: [job('codex', 'job-a')] },
  { read: io.read, readJob: async target => statusOf(target), now: c.now, pause: c.pause });
  assert.equal(event.reason, 'any');
  assert.equal(event.rows[0].state, 'reply');
  assert.equal(event.jobRows[0].state, 'running');
});

test('mixed: all waits for the session and the job together', async t => {
  const { finish, io } = fixture(t);
  finish('a');
  const c = clock();
  const event = await watch({ watchId: 'w', generation: 1, mode: 'all', maxSec: 9,
    targets: [targets[0]], jobs: [job('codex', 'job-a')] },
  { read: io.read, now: c.now, pause: c.pause,
    readJob: async target => statusOf(target, c.now() === 0
      ? {}
      : { taskStatus: 'completed', durationMs: 900 }) });
  assert.equal(event.reason, 'all');
  assert.equal(event.jobRows[0].state, 'completed');
});

test('jobs: a streaming job is never accused before the deadline', async () => {
  const c = clock();
  const event = await watch({ watchId: 'w', generation: 1, maxSec: 3,
    jobs: [job('codex', 'job-a')] },
  { now: c.now, pause: c.pause,
    readJob: async target => statusOf(target,
      { job: { updatedAt: c.now(), phase: 'thinking', progress: 'p' + c.now() } }) });
  assert.equal(event.reason, 'deadline');
  assert.equal(event.jobRows[0].state, 'running');
});

test('jobs: a broken status transport never echoes secrets', async () => {
  const e = await watch({ watchId: 'w', generation: 1, jobs: [job('agy', 'job-a')] },
    { readJob: async () => { throw Error('secret-token'); } });
  assert.equal(e.reason, 'unavailable');
  assert.ok(!encode(e).includes('secret-token'));
  const noProbe = await watch({ watchId: 'w', generation: 1, jobs: [job('agy', 'job-a')] },
    { read: async () => { throw Error('unused'); } });
  assert.equal(noProbe.reason, 'unavailable');
});

test('jobs validation rejects oversize, empty and malformed plans', async () => {
  const deps = { readJob: async () => ({ ok: true }), now: () => 0, pause: async () => {} };
  await assert.rejects(watch({ watchId: 'w', generation: 1,
    jobs: Array.from({ length: 4 }, (_, i) => job('codex', 'j' + i)) }, deps));
  await assert.rejects(watch({ watchId: 'w', generation: 1, targets: [], jobs: [] }, deps));
  await assert.rejects(watch({ watchId: 'w', generation: 1 }, deps));
  await assert.rejects(watch({ watchId: 'w', generation: 1,
    jobs: [job('other', 'j')] }, deps));
  await assert.rejects(watch({ watchId: 'w', generation: 1,
    jobs: [job('codex', 'bad id')] }, deps));
  await assert.rejects(watch({ watchId: 'w', generation: 1,
    jobs: [job('codex', 'j'), job('codex', 'j')] }, deps));
});

test('encode trims job rows instead of overflowing the 2048 cap', () => {
  const long = 'p'.repeat(400);
  const event = { watchId: 'w', generation: 1, reason: 'all', ageMs: 5, rows: [],
    jobRows: ['a', 'b', 'c'].map((x, i) => ({ provider: 'codex', jobId: 'job-' + x,
      state: 'completed', durationMs: i, resultPath: '/' + long, error: long })) };
  assert.ok(Buffer.byteLength(JSON.stringify(event) + '\n') > 2048);
  const line = encode(event);
  assert.ok(Buffer.byteLength(line) <= 2048);
  const parsed = JSON.parse(line);
  assert.equal(parsed.reason, 'all');
  assert.equal(parsed.jobRows.length, 3);
  assert.equal(parsed.jobRows[0].resultPath, null);
  assert.equal(parsed.jobRows[0].durationMs, 0);
  assert.ok(!line.includes('ppp'));
});
