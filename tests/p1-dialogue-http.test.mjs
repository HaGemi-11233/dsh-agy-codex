/**
 * P1 Wave 3 Chunk 3A: the dialogue library over the unified bridge.
 *
 * Coverage:
 *   1. Scope isolation — a `read` secret reads `list` / `search` / `status` but a
 *      `sync` attempt is a hard 403 `INSUFFICIENT_SCOPE`; an `exec` secret gets
 *      `202 + jobId`.
 *   2. `sync` is single-flight (a second identical request reuses the live job),
 *      an external `force` is recorded but never honoured, and `status?jobId=`
 *      reports the terminal state.
 *   3. `list` / `search` workspace authorization: an unauthorized workspace is
 *      denied/empty, no machine-local path survives the response, and
 *      `verbose: true` restores the fields the default sparse posture drops.
 *   4. `/bridge/cli-sessions` carries an authorization-filtered `hostSessions`
 *      summary and never triggers a sync.
 *   5. The default construction (options-derived) is disposed by `server.close()`.
 *
 * The library stand-in below answers with the real envelope shapes and applies
 * the real `resolveEffectiveRoots()` policy, so the HTTP layer is exercised
 * against production authorization semantics rather than a canned boolean. The
 * archive itself (index reads, exports, zstd) is covered by
 * `p1-dialogue-library.test.mjs`; nothing here touches `~/.dsh`.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { createDialogueSyncScheduler } from '../dsh-plugin/lib/core/dialogue-sync-scheduler.mjs';
import { isSessionAllowed, resolveEffectiveRoots } from '../dsh-plugin/lib/core/dialogue-workspace-policy.mjs';

const VERBOSE_ENV = 'DSH_BRIDGE_VERBOSE_RESPONSE';
const ALLOW_ROOTS_ENV = 'DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS';

const PRIOR_ENV = {
  [VERBOSE_ENV]: process.env[VERBOSE_ENV],
  [ALLOW_ROOTS_ENV]: process.env[ALLOW_ROOTS_ENV],
};

/** Sandboxes created by this file, removed once the run ends. */
const sandboxes = [];

test.beforeEach(() => {
  // Both variables change server behaviour, so a developer's shell must not be
  // able to flip an assertion.
  delete process.env[VERBOSE_ENV];
  delete process.env[ALLOW_ROOTS_ENV];
});

after(() => {
  for (const [key, value] of Object.entries(PRIOR_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const sandbox of sandboxes) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
    } catch {
      /* a leaked temp dir must never fail the run */
    }
  }
});

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options]
 * @returns {Promise<{status: number, json: any, text: string}>}
 */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    ...(opts.headers || {}),
  };

  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

/** @param {string} secret */
function auth(secret) {
  return { authorization: `Bearer ${secret}` };
}

/** A sandbox plus a registered workspace root inside it. */
function tempWorkspace(prefix) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(sandbox);
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  return { sandbox, workspace: path.resolve(workspace) };
}

/** @param {string} filePath */
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/** Comparison key for a workspace root (matches normalizeWorkspacePath lowercase normalization). */
function pathKey(value) {
  return path.resolve(String(value || '')).replace(/\\/g, '/').toLowerCase();
}

/** @param {string} sandbox @param {string} [name] */
function discoveryPath(sandbox, name = 'discovery') {
  return path.join(sandbox, name);
}

/** A deferred a test can open explicitly. */
function createGate() {
  /** @type {() => void} */
  let open = () => {};
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open: () => open() };
}

/**
 * Mirror the library's public policy summary: counts, never machine-local roots
 * (`dialogue-library.mjs` deliberately projects `rootCount` for this reason).
 *
 * @param {any} resolved
 */
function policySummary(resolved) {
  return {
    scope: resolved.scope,
    denied: resolved.denied,
    allowAll: resolved.allowAll,
    code: resolved.code,
    rootCount: Array.isArray(resolved.effectiveRoots) ? resolved.effectiveRoots.length : 0,
  };
}

/** One public-projection row, shaped like `PUBLIC_ENTRY_FIELDS`. */
function entryFor(workspaceRoot, sessionId, extra = {}) {
  return {
    provider: 'dsh',
    sessionId,
    title: `session ${sessionId}`,
    workspaceRoot: typeof workspaceRoot === 'string' ? workspaceRoot.replace(/\\/g, '/') : workspaceRoot,
    turnCount: 2,
    firstTurnAt: '2026-12-13T10:00:00.000Z',
    lastTurnAt: '2026-12-14T10:00:00.000Z',
    status: 'ok',
    reasonCode: null,
    retryable: false,
    searchable: true,
    sourceFormat: 'jsonl',
    indexedAt: '2026-12-14T11:00:00.000Z',
    ...extra,
  };
}

/**
 * A library stand-in that mirrors the documented contract and reuses the real
 * workspace policy, recording the exact options the server handed over.
 *
 * `env` is deliberately neutralized inside the stand-in: the assertion of record
 * is that the server forwarded `process.env` itself, which each test checks.
 *
 * @param {{entries?: object[], archiveRoot?: string, product?: string}} [options]
 */
function createFakeLibrary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const entries = Array.isArray(opts.entries) ? opts.entries : [];
  const archiveRoot = opts.archiveRoot || path.join(os.tmpdir(), 'fake-dialogue-archive');
  /** @type {{list: any[], search: any[], status: any[], summary: any[], sync: any[]}} */
  const calls = { list: [], search: [], status: [], summary: [], sync: [] };

  /** Resolve the caller's scope and keep only the entries it may see. */
  function visible(request) {
    const resolved = resolveEffectiveRoots({ ...request, env: {} });
    if (resolved.denied === true) return { resolved, rows: [] };
    const rows = entries.filter((entry) => isSessionAllowed(entry, resolved).allowed);
    return { resolved, rows };
  }

  /** @param {object[]} rows */
  function countByProvider(rows) {
    /** @type {Record<string, number>} */
    const counts = { dsh: 0, agy: 0, codex: 0 };
    for (const row of rows) counts[row.provider] = (counts[row.provider] ?? 0) + 1;
    return counts;
  }

  const library = {
    product: opts.product || 'tri',
    // A machine-local path the server must never echo back to an HTTP caller.
    archiveRoot,
    providers: ['dsh', 'agy', 'codex'],

    async list(request = {}) {
      calls.list.push({ ...request });
      const { resolved, rows } = visible(request);
      const limit = Number(request.limit) > 0 ? Math.min(100, Math.floor(Number(request.limit))) : 20;
      const page = rows.slice(0, limit);
      return {
        ok: true,
        items: page,
        total: rows.length,
        byProvider: countByProvider(page),
        indexedAt: '2026-12-14T11:00:00.000Z',
        nextCursor: null,
        truncated: rows.length > page.length,
        policy: policySummary(resolved),
      };
    },

    async search(request = {}) {
      calls.search.push({ ...request });
      const { resolved, rows } = visible(request);
      const query = typeof request.query === 'string' ? request.query : '';
      const hits =
        resolved.denied === true
          ? []
          : rows.map((entry) => ({
              provider: entry.provider,
              sessionId: entry.sessionId,
              title: entry.title,
              turnStart: 0,
              turnEnd: 1,
              snippet: `${entry.title} :: ${query}`,
              matchedIn: ['title'],
              lastTurnAt: entry.lastTurnAt,
            }));
      return {
        ok: true,
        query,
        hits,
        nextCursor: null,
        partial: false,
        truncated: false,
        stopReason: null,
        scannedSessions: rows.length,
        matchedTotal: hits.length,
        denied: resolved.denied === true,
        policy: policySummary(resolved),
      };
    },

    async status(request = {}) {
      calls.status.push({ ...request });
      const { resolved, rows } = visible(request);
      return {
        ok: true,
        product: library.product,
        indexedAt: '2026-12-14T11:00:00.000Z',
        revision: 7,
        total: rows.length,
        byProvider: countByProvider(rows),
        byStatus: { ok: rows.length, empty: 0, degraded: 0, error: 0 },
        searchableCount: rows.filter((row) => row.searchable === true).length,
        degradedCount: 0,
        capabilities: { zstd: { available: false, mode: 'none', reasonCode: 'NO_ZSTD' } },
        policy: policySummary(resolved),
      };
    },

    async getHostSessionsSummary(request = {}) {
      calls.summary.push({ ...request });
      const { resolved, rows } = visible(request);
      return {
        total: rows.length,
        byProvider: countByProvider(rows),
        recent: rows.slice(0, 5),
        indexedAt: '2026-12-14T11:00:00.000Z',
        truncated: rows.length > 5,
        policy: policySummary(resolved),
      };
    },

    async sync(runOptions = {}) {
      calls.sync.push({ ...runOptions });
      return { ok: true, exported: 0 };
    },
  };

  return { library, calls };
}

/** Every key at any depth, so a nested leak cannot hide. */
function collectKeys(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      out.push(key);
      collectKeys(nested, out);
    }
  }
  return out;
}

const FORBIDDEN_PUBLIC_KEYS =
  /^(sourcepath|sourcepaths|dialoguepath|manifestpath|archiveroot|indexpath|absolutepath|localpath|filepath|tmppath|temppath|backuppath|archivepath)$/i;

/**
 * Assert a dialogue payload carries no machine-local path: no forbidden key at
 * any depth, and no occurrence of the library's archive root in the raw text.
 *
 * @param {{json: any, text: string}} response
 * @param {string} archiveRoot
 */
function assertNoLocalPaths(response, archiveRoot) {
  const leaked = collectKeys(response.json).filter((key) => FORBIDDEN_PUBLIC_KEYS.test(key));
  assert.deepEqual(leaked, [], `machine-local keys leaked: ${leaked.join(', ')}`);
  assert.equal(
    response.text.includes(archiveRoot),
    false,
    `the archive root ${archiveRoot} reached the HTTP payload`,
  );
  // Absolute path fragments must not appear either, whatever their key.
  assert.equal(
    /[A-Za-z]:\\\\|\\\\Users\\\\|\\\\AppData\\\\/.test(response.text),
    false,
    'an absolute Windows path appeared in the payload',
  );
}

/**
 * Start a bridge wired to a fake library and (optionally) a controllable
 * scheduler.
 *
 * @param {{sandbox: string, workspace: string}} where
 * @param {{entries?: object[], scheduler?: object, archiveRoot?: string}} [options]
 */
async function startBridge(where, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const store = new BridgeStore({ allowedWorkspaces: [where.workspace] });
  store.registerWorkspace(where.workspace);
  const { library, calls } = createFakeLibrary({
    entries: opts.entries || [],
    archiveRoot: opts.archiveRoot,
  });
  const scheduler =
    opts.scheduler ||
    createDialogueSyncScheduler({ syncFn: async () => ({ ok: true, exported: 0 }), pollIntervalMs: 0 });
  const server = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: discoveryPath(where.sandbox),
    allowedWorkspaces: [where.workspace],
    store,
    dialogueLibrary: library,
    dialogueSyncScheduler: scheduler,
  });
  const discovery = readJson(path.join(where.sandbox, 'discovery', 'dsh-agy-client.json'));
  const codexDiscovery = readJson(path.join(where.sandbox, 'discovery', 'dsh-codex-client.json'));
  return { server, store, library, calls, scheduler, discovery, codexDiscovery };
}

/* ------------------------------------------------------------------ *
 * 1. Scope isolation
 * ------------------------------------------------------------------ */

test('cold dialogue list/search/status recover only an authoritative host workspace for this request', async (t) => {
  const { sandbox, workspace } = tempWorkspace('dialogue-cold-');
  const other = path.join(sandbox, 'other');
  fs.mkdirSync(other);
  const { library } = createFakeLibrary({ entries: [
    entryFor(workspace, 'visible'),
    entryFor(workspace, 'incomplete', { metadataComplete: false }),
    entryFor(workspace, 'mixed', { workspaceRoots: [workspace, other] }),
    entryFor(other, 'other'),
  ] });
  const calls = [];
  let source = 'host';
  const server = await startUnifiedBridgeServer({
    port: 0, discoveryDir: discoveryPath(sandbox), dialogueLibrary: library,
    hostAdapter: {
      async ensureWorkspace(root, options) {
        calls.push(options);
        if (source === 'unavailable') throw new Error('unavailable');
        return { ok: true, source, workspaceRoot: workspace };
      },
    },
  });
  t.after(() => server.close());
  const base = server.url + '/bridge/dialogue-library/';
  const headers = auth(server.clients.codex.readSecret);
  const read = (route, body = {}) => requestJson(base + route, {
    method: 'POST', headers, body: { currentWorkspace: workspace, verbose: true, ...body },
  });
  const status = await requestJson(base + 'status?currentWorkspace=' + encodeURIComponent(workspace), { headers });
  assert.equal(status.json.policy.rootCount, 1, status.text);
  const list = await read('list');
  assert.deepEqual(list.json.items.map((item) => item.sessionId), ['visible']);
  const search = await read('search', { query: 'session' });
  assert.deepEqual(search.json.hits.map((item) => item.sessionId), ['visible']);
  assert.equal(calls.length, 3);
  for (const options of calls) assert.deepEqual(options, { autoRegister: false, awaitRegistry: true });
  assert.equal(server.store.hasWorkspace(workspace), false);
  assert.deepEqual(server.workspacePolicy.listExecRoots(), []);
  assert.equal((await read('list', { callerRoots: [] })).json.policy.denied, true);
  assert.equal((await read('list', { callerRoots: [other] })).json.policy.denied, true);
  assert.equal((await read('list', { scope: 'all' })).json.policy.denied, true);
  // An unrelated registry match, a revoked root and a failed lookup must fail closed.
  assert.equal((await read('list', { currentWorkspace: other })).json.policy.denied, true);
  for (source of ['store', 'unavailable']) {
    const denied = await read('list', { registeredRoots: [workspace], verbose: false });
    assert.equal(denied.json.policy.denied, true);
    assert.match(denied.json.hint, /registerWorkspaceOnly/);
  }
});

test('read 密钥可读 list/search/status，但 sync 是硬 403 INSUFFICIENT_SCOPE', async () => {
  const where = tempWorkspace('p1-dialogue-http-scope-');
  const { server, store, calls, scheduler, discovery, codexDiscovery } = await startBridge(where, {
    entries: [entryFor(where.workspace, 'sess-read-1')],
  });

  try {
    const readAuth = auth(discovery.readSecret);
    const base = `${server.url}/bridge/dialogue-library`;

    // list: GET and POST both reach the library.
    const listGet = await requestJson(`${base}/list?currentWorkspace=${encodeURIComponent(where.workspace)}`, { headers: readAuth });
    assert.equal(listGet.status, 200, listGet.text);
    assert.equal(listGet.json.ok, true);
    assert.equal(listGet.json.items.length, 1);
    assert.equal(listGet.json.items[0].sessionId, 'sess-read-1');

    const listPost = await requestJson(`${base}/list`, {
      method: 'POST',
      headers: readAuth,
      body: { currentWorkspace: where.workspace, limit: 5 },
    });
    assert.equal(listPost.status, 200, listPost.text);
    assert.equal(listPost.json.total, 1);
    assert.equal(calls.list.at(-1).limit, 5);

    // search: GET and POST both reach the library.
    const searchGet = await requestJson(`${base}/search?scope=allowed&query=session`, { headers: readAuth });
    assert.equal(searchGet.status, 200, searchGet.text);
    assert.equal(searchGet.json.ok, true);
    assert.equal(searchGet.json.hits.length, 1);

    const searchPost = await requestJson(`${base}/search`, {
      method: 'POST',
      headers: readAuth,
      body: { scope: 'allowed', query: 'session', maxMatchesPerSession: 3, caseSensitive: true },
    });
    assert.equal(searchPost.status, 200, searchPost.text);
    assert.equal(calls.search.at(-1).maxMatchesPerSession, 3);
    assert.equal(calls.search.at(-1).caseSensitive, true);

    // status: library counts plus the scheduler snapshot, and no `job` key when
    // no jobId was asked for.
    const status = await requestJson(`${base}/status`, { headers: readAuth });
    assert.equal(status.status, 200, status.text);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.total, 1);
    assert.equal(typeof status.json.scheduler, 'object');
    assert.equal(status.json.scheduler.jobCount, 0);
    assert.equal(Object.prototype.hasOwnProperty.call(status.json, 'job'), false);

    // sync is `exec` only: the read secret must never reach the scheduler.
    const denied = await requestJson(`${base}/sync`, {
      method: 'POST',
      headers: readAuth,
      body: { providers: ['dsh'] },
    });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.ok, false);
    assert.equal(denied.json.code, 'INSUFFICIENT_SCOPE');
    assert.equal(denied.json.required, 'exec');
    assert.equal(denied.json.granted, 'read');
    assert.equal(scheduler.getStatus().jobCount, 0, 'a read-scope request must not create a sync job');

    // The codex client's secrets are just as isolated.
    const codexDenied = await requestJson(`${base}/sync`, {
      method: 'POST',
      headers: auth(codexDiscovery.readSecret),
      body: {},
    });
    assert.equal(codexDenied.status, 403);
    assert.equal(codexDenied.json.code, 'INSUFFICIENT_SCOPE');

    // exec reaches the scheduler and answers 202 with a job id.
    const accepted = await requestJson(`${base}/sync`, {
      method: 'POST',
      headers: auth(discovery.execSecret),
      body: { providers: ['dsh'], limit: 10, concurrency: 1 },
    });
    assert.equal(accepted.status, 202, accepted.text);
    assert.equal(accepted.json.ok, true);
    assert.equal(accepted.json.accepted, true);
    assert.equal(accepted.json.statusCode, 202);
    assert.equal(typeof accepted.json.jobId, 'string');
    assert.ok(accepted.json.jobId.length > 0);

    await scheduler.waitForIdle(3000);
    const job = await requestJson(`${base}/status?jobId=${encodeURIComponent(accepted.json.jobId)}&verbose=true`, {
      headers: readAuth,
    });
    assert.equal(job.status, 200, job.text);
    assert.equal(job.json.job.jobId, accepted.json.jobId);
    assert.equal(job.json.job.status, 'completed');
    assert.equal(job.json.job.trigger, 'api');
  } finally {
    await server.close();
    store.dispose();
  }
});

test('没有 exec 密钥时 sync 不会被调度，未知 jobId 只回 job: null', async () => {
  const where = tempWorkspace('p1-dialogue-http-nojob-');
  const { server, store, scheduler, discovery } = await startBridge(where, { entries: [] });

  try {
    const status = await requestJson(`${server.url}/bridge/dialogue-library/status?jobId=does-not-exist`, {
      headers: auth(discovery.readSecret),
    });
    assert.equal(status.status, 200, status.text);
    assert.equal(status.json.job, null);
    assert.equal(scheduler.getStatus().jobCount, 0);
  } finally {
    await server.close();
    store.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 2. Single-flight, force, terminal status
 * ------------------------------------------------------------------ */

test('sync 并发复用同一 job、外部 force 不被透传、status 可查终态', async () => {
  const where = tempWorkspace('p1-dialogue-http-sync-');
  const gate = createGate();
  /** @type {any[]} */
  const runs = [];
  const scheduler = createDialogueSyncScheduler({
    syncFn: async (runOptions) => {
      runs.push(runOptions);
      await gate.promise;
      return { ok: true, discovered: 2, exported: 1 };
    },
    pollIntervalMs: 0,
  });

  const { server, store, calls, discovery } = await startBridge(where, { entries: [], scheduler });
  const base = `${server.url}/bridge/dialogue-library`;

  try {
    // A caller-supplied `force` is recorded as ignored, and sparse shaping drops
    // the negative `reused` / `merged` bookkeeping.
    const first = await requestJson(`${base}/sync`, {
      method: 'POST',
      headers: auth(discovery.execSecret),
      body: { providers: ['dsh'], force: true },
    });
    assert.equal(first.status, 202, first.text);
    assert.equal(first.json.accepted, true);
    assert.equal(first.json.forceIgnored, true, 'the dropped force must be visible for audit');
    assert.equal(first.json.trigger, 'api');
    assert.equal(Object.prototype.hasOwnProperty.call(first.json, 'reused'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(first.json, 'merged'), false);

    // Same provider set while the round is live: the same job is reused.
    const reused = await requestJson(`${base}/sync`, {
      method: 'POST',
      headers: auth(discovery.execSecret),
      body: { providers: ['dsh'], force: 'true', verbose: true },
    });
    assert.equal(reused.status, 202, reused.text);
    assert.equal(reused.json.jobId, first.json.jobId);
    assert.equal(reused.json.reused, true);
    assert.equal(reused.json.forceIgnored, true, 'a string "true" is normalized, never trusted');

    // Single flight: exactly one run, and it never saw a force flag.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(runs.length, 1, 'a concurrent trigger must not start a second run');
    assert.equal(Object.prototype.hasOwnProperty.call(runs[0], 'force'), false);
    assert.equal(runs[0].trigger, 'api');
    assert.equal(runs[0].trusted, undefined);
    assert.deepEqual(runs[0].providers, ['dsh']);

    // Let the round finish, then read its terminal state back over HTTP.
    gate.open();
    const idle = await scheduler.waitForIdle(5000);
    assert.equal(idle, true);

    const finished = await requestJson(
      `${base}/status?jobId=${encodeURIComponent(first.json.jobId)}&verbose=true`,
      { headers: auth(discovery.readSecret) },
    );
    assert.equal(finished.status, 200, finished.text);
    assert.equal(finished.json.job.status, 'completed');
    assert.equal(finished.json.job.ok, true);
    assert.equal(finished.json.job.stats.exported, 1);
    assert.equal(finished.json.scheduler.running, false);

    // A finished job is still reusable metadata, and the fake library never had
    // its own `sync()` called: the injected scheduler owns the run.
    assert.equal(calls.sync.length, 0);
  } finally {
    gate.open();
    await server.close();
    store.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 3. Workspace authorization, path hygiene, sparse vs verbose
 * ------------------------------------------------------------------ */

test('list/search 按工作区鉴权过滤，未授权工作区返回空且 denied', async () => {
  const where = tempWorkspace('p1-dialogue-http-isolation-');
  const other = path.join(where.sandbox, 'workspace-other');
  fs.mkdirSync(other, { recursive: true });
  const otherRoot = path.resolve(other);

  const { server, store, calls, discovery } = await startBridge(where, {
    entries: [entryFor(where.workspace, 'sess-authorized'), entryFor(otherRoot, 'sess-foreign')],
    archiveRoot: path.join(where.sandbox, 'dialogue-archive'),
  });
  const base = `${server.url}/bridge/dialogue-library`;
  const headers = auth(discovery.readSecret);

  try {
    // scope=allowed: the deployment's registered roots only, so the foreign
    // workspace's entry never appears in items or in the counts.
    const allowed = await requestJson(`${base}/list?scope=allowed&verbose=true`, { headers });
    assert.equal(allowed.status, 200, allowed.text);
    assert.equal(allowed.json.ok, true);
    assert.equal(allowed.json.total, 1);
    assert.deepEqual(
      allowed.json.items.map((item) => item.sessionId),
      ['sess-authorized'],
    );
    assert.equal(allowed.json.policy.denied, false);
    assert.equal(allowed.json.policy.scope, 'allowed');
    assert.equal(typeof allowed.json.policy.rootCount, 'number');

    // A caller pointing at an unregistered workspace is denied outright, not
    // silently widened to every root.
    const foreign = await requestJson(
      `${base}/list?scope=current&currentWorkspace=${encodeURIComponent(otherRoot)}&verbose=true`,
      { headers },
    );
    assert.equal(foreign.status, 200, foreign.text);
    assert.equal(foreign.json.policy.denied, true);
    assert.equal(foreign.json.policy.code, 'WORKSPACE_SCOPE_DENIED');
    assert.deepEqual(foreign.json.items, []);
    assert.equal(foreign.json.total, 0);

    // `callerRoots` can only narrow: intersecting an authorized current
    // workspace with a foreign root leaves nothing.
    const narrowed = await requestJson(
      `${base}/list?scope=current&currentWorkspace=${encodeURIComponent(where.workspace)}&callerRoots=${encodeURIComponent(otherRoot)}&verbose=true`,
      { headers },
    );
    assert.equal(narrowed.status, 200, narrowed.text);
    assert.equal(narrowed.json.policy.denied, true);
    assert.deepEqual(narrowed.json.items, []);

    // `scope=all` needs two independent halves of consent; neither is present
    // over plain HTTP.
    const all = await requestJson(`${base}/list?scope=all&verbose=true`, { headers });
    assert.equal(all.status, 200, all.text);
    assert.equal(all.json.policy.denied, true);
    assert.equal(all.json.policy.code, 'WORKSPACE_SCOPE_ALL_DENIED');

    // The same authorization holds for search.
    const searchAllowed = await requestJson(`${base}/search?scope=allowed&query=session`, { headers });
    assert.equal(searchAllowed.status, 200, searchAllowed.text);
    assert.equal(searchAllowed.json.hits.length, 1);
    assert.equal(searchAllowed.json.hits[0].sessionId, 'sess-authorized');
    assert.equal(searchAllowed.json.denied, false);

    const searchForeign = await requestJson(
      `${base}/search`,
      {
        method: 'POST',
        headers,
        body: { query: 'session', scope: 'current', currentWorkspace: otherRoot },
      },
    );
    assert.equal(searchForeign.status, 200, searchForeign.text);
    assert.equal(searchForeign.json.denied, true);
    assert.deepEqual(searchForeign.json.hits, []);
    assert.equal(searchForeign.json.matchedTotal, 0);

    // The server always forwards its own registered root list and the process
    // environment; the caller never gets to declare them.
    const lastList = calls.list.at(-1);
    const registered = (lastList.registeredRoots || []).map(pathKey);
    assert.ok(registered.includes(pathKey(where.workspace)), 'the registered workspace must be forwarded');
    assert.equal(registered.includes(pathKey(otherRoot)), false, 'a foreign root must not be registered');
    assert.equal(lastList.env, process.env, 'the process environment is forwarded verbatim');
  } finally {
    await server.close();
    store.dispose();
  }
});

test('回传默认稀疏、verbose: true 恢复被裁剪字段，且不泄露本机路径', async () => {
  const where = tempWorkspace('p1-dialogue-http-sparse-');
  const archiveRoot = path.join(where.sandbox, 'dialogue-archive');

  const { server, store, discovery } = await startBridge(where, {
    entries: [entryFor(where.workspace, 'sess-sparse')],
    archiveRoot,
  });
  const base = `${server.url}/bridge/dialogue-library`;
  const headers = auth(discovery.readSecret);

  try {
    // Sparse (default): a falsy `truncated` is noise and disappears, while a real
    // count and a null cursor stay.
    const sparse = await requestJson(`${base}/list?scope=allowed`, { headers });
    assert.equal(sparse.status, 200, sparse.text);
    assert.equal(sparse.json.ok, true);
    assert.equal(sparse.json.total, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.json, 'truncated'), false);
    assert.equal(sparse.json.nextCursor, null);

    // Verbose: the same request with the flag keeps everything.
    const verbose = await requestJson(`${base}/list?scope=allowed&verbose=true`, { headers });
    assert.equal(verbose.status, 200, verbose.text);
    assert.equal(verbose.json.truncated, false);
    assert.equal(verbose.json.total, 1);
    assert.ok(verbose.text.length > sparse.text.length, 'verbose must not be smaller than sparse');

    // env escape hatch: the documented variable also disables shaping.
    process.env[VERBOSE_ENV] = '1';
    try {
      const viaEnv = await requestJson(`${base}/list?scope=allowed`, { headers });
      assert.equal(viaEnv.status, 200, viaEnv.text);
      assert.equal(viaEnv.json.truncated, false);
    } finally {
      delete process.env[VERBOSE_ENV];
    }

    // No machine-local path in any of the three surfaces.
    assertNoLocalPaths(sparse, archiveRoot);
    const search = await requestJson(`${base}/search?scope=allowed&query=session&verbose=true`, { headers });
    assertNoLocalPaths(search, archiveRoot);
    const status = await requestJson(`${base}/status?verbose=true`, { headers });
    assertNoLocalPaths(status, archiveRoot);

    // The public projection keeps workspaceRoot (it is what the caller was
    // authorized for) and drops every path key the library is not allowed to
    // expose.
    assert.equal(sparse.json.items[0].workspaceRoot, where.workspace.replace(/\\/g, '/'));
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.json.items[0], 'sourcePath'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sparse.json.items[0], 'dialoguePath'), false);
  } finally {
    await server.close();
    store.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 4. /bridge/cli-sessions carries the summary and never syncs
 * ------------------------------------------------------------------ */

test('/bridge/cli-sessions 返回受鉴权过滤的 hostSessions 摘要且从不触发 sync', async () => {
  const where = tempWorkspace('p1-dialogue-http-cli-');
  const { server, store, calls, discovery } = await startBridge(where, {
    entries: [entryFor(where.workspace, 'sess-cli')],
  });

  try {
    const response = await requestJson(`${server.url}/bridge/cli-sessions`, {
      headers: auth(discovery.readSecret),
    });
    assert.equal(response.status, 200, response.text);

    // Backward compatibility: the replay-scoped `hostSessions` field is untouched.
    assert.equal(response.json.hostSessions, null);

    const summary = response.json.hostSessionsSummary;
    assert.equal(typeof summary, 'object');
    assert.equal(summary.total, 1);
    assert.equal(summary.recent.length, 1);
    assert.equal(summary.recent[0].sessionId, 'sess-cli');
    assert.equal(summary.policy.denied, false);

    // The summary is index-only: the library's summary path ran, sync never did.
    assert.equal(calls.summary.length, 1);
    assert.equal(calls.sync.length, 0, 'reading cli-sessions must never trigger a sync');

    const summaryRequest = calls.summary[0];
    assert.equal(summaryRequest.scope, 'current');
    assert.equal(summaryRequest.currentWorkspace, where.workspace);
    assert.deepEqual(
      (summaryRequest.registeredRoots || []).map(pathKey),
      [pathKey(where.workspace)],
    );
    assert.equal(summaryRequest.env, process.env);

    // The scope is honoured per request.
    const allowed = await requestJson(`${server.url}/bridge/cli-sessions?scope=allowed`, {
      headers: auth(discovery.readSecret),
    });
    assert.equal(allowed.status, 200, allowed.text);
    assert.equal(allowed.json.hostSessionsSummary.total, 1);
    assert.equal(calls.summary.at(-1).scope, 'allowed');

    // An unregistered workspace yields a denied, empty summary — not an error.
    const denied = await requestJson(
      `${server.url}/bridge/cli-sessions?currentWorkspace=${encodeURIComponent(path.join(where.sandbox, 'nope'))}`,
      { headers: auth(discovery.readSecret) },
    );
    assert.equal(denied.status, 200, denied.text);
    assert.equal(denied.json.hostSessionsSummary.total, 0);
    assert.equal(denied.json.hostSessionsSummary.policy.denied, true);
    assert.equal(calls.sync.length, 0);
  } finally {
    await server.close();
    store.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 5. Default construction + disposal
 * ------------------------------------------------------------------ */

test('默认按 options 构造 library/scheduler，server.close() 会 dispose 调度器', async () => {
  const where = tempWorkspace('p1-dialogue-http-default-');
  const archiveRoot = path.join(where.sandbox, 'archive');

  const server = await startUnifiedBridgeServer({
    port: 0,
    discoveryDir: discoveryPath(where.sandbox),
    allowedWorkspaces: [where.workspace],
    dialogueArchiveRoot: archiveRoot,
    dialogueProduct: 'dual',
    dialogueProviders: ['dsh', 'agy'],
    dialoguePollIntervalMs: 0,
  });

  let closed = null;
  try {
    assert.equal(typeof server.dialogueLibrary, 'object');
    assert.equal(server.dialogueLibrary.product, 'dual');
    assert.deepEqual([...server.dialogueLibrary.providers].sort(), ['agy', 'dsh']);
    assert.equal(path.resolve(String(server.dialogueLibrary.archiveRoot)), path.resolve(archiveRoot));

    assert.equal(typeof server.dialogueSyncScheduler, 'object');
    const before = server.dialogueSyncScheduler.getStatus();
    assert.equal(before.disposed, false);
    assert.equal(before.periodicActive, false);
    assert.equal(before.jobCount, 0);

    // The routes are live even without a prior sync.
    const discovery = readJson(path.join(where.sandbox, 'discovery', 'dsh-agy-client.json'));
    const status = await requestJson(`${server.url}/bridge/dialogue-library/status`, {
      headers: auth(discovery.readSecret),
    });
    assert.equal(status.status, 200, status.text);
    assert.equal(status.json.product, 'dual');
    assert.equal(typeof status.json.scheduler, 'object');
  } finally {
    closed = await server.close();
  }

  assert.equal(closed.ok, true);
  assert.equal(closed.dialogue !== undefined, true);
  const after = server.dialogueSyncScheduler.getStatus();
  assert.equal(after.disposed, true, 'close() must dispose the scheduler');
  assert.equal(after.periodicActive, false, 'close() must leave no sweep timer armed');

  // Disposed is terminal: a late sync is refused instead of arming a timer.
  const late = server.dialogueSyncScheduler.triggerSync({ trigger: 'api' });
  assert.equal(late.ok, false);
  assert.equal(late.statusCode, 503);
});
