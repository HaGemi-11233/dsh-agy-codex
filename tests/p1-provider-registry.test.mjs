/**
 * P1 provider registry test suite (Wave 0 / Chunk 0D).
 *
 * Covers the frozen `SourceDescriptor` / `ProviderAdapter` contract end to end
 * with no npm dependency:
 *   - DSH discovery over a *mixed* sessions tree (compressed
 *     `session.v4.jsonl.zstd` + plaintext) with no decompression at all;
 *   - AGY multi-file `sourcePaths` set fingerprint, and its sensitivity to a
 *     write to a non-primary `transcript*.jsonl`;
 *   - Codex `sessions/YYYY/MM/DD/rollout-*.jsonl` plus flat rollouts;
 *   - the dual-end trim: `providers: ['dsh','agy']` exposes no Codex surface
 *     and answers `PROVIDER_NOT_ENABLED` for a Codex lookup;
 *   - `AMBIGUOUS_SESSION_ID` when two hosts own one id (never a silent pick);
 *   - path-traversal `sessionId` rejection before any adapter is called;
 *   - `discoverAll().complete` as the Wave 2 disappearance signal.
 *
 * `node:test` + `node:assert/strict` only. Fixtures live under the OS temp
 * directory and are removed when the file finishes.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  REGISTRY_ERROR_CODES,
  createDefaultProviderRegistry,
  createProviderRegistry,
  validateProviderAdapter,
} from '../dsh-plugin/lib/core/dialogue-provider-registry.mjs';

import { createDshProvider } from '../dsh-plugin/lib/core/providers/dsh-provider.mjs';
import { createAgyProvider } from '../dsh-plugin/lib/core/providers/agy-provider.mjs';
import { createCodexProvider } from '../dsh-plugin/lib/core/providers/codex-provider.mjs';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p1-provider-registry-'));
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

/** Bytes that are deliberately NOT a valid zstd frame. */
const FAKE_ZSTD = Buffer.from('this is definitely not a zstd frame', 'utf8');

const UUID_NESTED = '11111111-2222-3333-4444-555555555555';
const UUID_FLAT = '66666666-7777-8888-9999-aaaaaaaaaaaa';

/**
 * @param {string} filePath
 * @param {string | Buffer} content
 * @returns {string}
 */
function writeFixture(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

/** @param {string} name @returns {string} */
function makeRoot(name) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// DSH: <home>/sessions/<id>/session.v4.jsonl.zstd and plaintext variants.
const DSH_HOME = makeRoot('dsh-home');
const DSH_SESSIONS = path.join(DSH_HOME, 'sessions');

writeFixture(path.join(DSH_SESSIONS, 'dsh-alpha', 'session.v4.jsonl.zstd'), FAKE_ZSTD);
// A mixed directory: the compressed store file must win over an old snapshot.
writeFixture(path.join(DSH_SESSIONS, 'dsh-alpha', 'session.jsonl'), '{"role":"user"}\n');
writeFixture(path.join(DSH_SESSIONS, 'dsh-beta', 'session.v4.jsonl.zstd'), FAKE_ZSTD);
writeFixture(path.join(DSH_SESSIONS, 'dsh-gamma', 'session.jsonl'), '{"role":"user","text":"hi"}\n');
writeFixture(path.join(DSH_SESSIONS, 'dsh-gamma', 'meta.json'), JSON.stringify({ workspaceRoot: 'E:\\Work\\Gamma' }));
writeFixture(path.join(DSH_SESSIONS, 'dsh-delta', 'session.json'), '[]');
writeFixture(path.join(DSH_SESSIONS, 'shared-id', 'session.v4.jsonl.zstd'), FAKE_ZSTD);
writeFixture(path.join(DSH_SESSIONS, 'flat-echo.jsonl'), '{"role":"assistant"}\n');
// Noise that must never become a session.
writeFixture(path.join(DSH_SESSIONS, 'notes.txt'), 'ignore me');

// DSH real-host layout: <sessions>/<workspaceBucket>/<sessionId>/<file>.
// The bucket names are opaque workspace slugs; `~` and uppercase are normal.
const DSH_BUCKET_HOME = makeRoot('dsh-bucket-home');
const DSH_BUCKET_SESSIONS = path.join(DSH_BUCKET_HOME, 'sessions');
const BUCKET_TILDE = '--C-Users-foo-DSH~0020Box--';
const BUCKET_PLAIN = '--D-Work-sample-project--';
const BUCKET_SESSION_ID = '010d2f11-a351-438f-8525-58cd9cc89876';
const BUCKET_SESSION_ID_2 = '22334455-6677-8899-aabb-ccddeeff0011';

writeFixture(
  path.join(DSH_BUCKET_SESSIONS, BUCKET_TILDE, BUCKET_SESSION_ID, 'session.v4.jsonl.zstd'),
  FAKE_ZSTD,
);
writeFixture(
  path.join(DSH_BUCKET_SESSIONS, BUCKET_PLAIN, BUCKET_SESSION_ID_2, 'session.v4.jsonl.zstd'),
  FAKE_ZSTD,
);
// One host may carry every layout at once.
writeFixture(path.join(DSH_BUCKET_SESSIONS, 'top-level-id', 'session.jsonl'), '{"role":"user"}\n');
writeFixture(path.join(DSH_BUCKET_SESSIONS, 'flat-top.jsonl'), '{"role":"user"}\n');

// AGY: <home>/brain/<id>/transcript_full.jsonl + .system_generated/logs/...
const AGY_HOME = makeRoot('agy-home');
const AGY_BRAIN = path.join(AGY_HOME, 'brain');

writeFixture(
  path.join(AGY_BRAIN, 'agy-set', 'transcript_full.jsonl'),
  `${JSON.stringify({ cwd: 'E:\\Repo\\Agy' })}\n{"role":"user"}\n`,
);
writeFixture(
  path.join(AGY_BRAIN, 'agy-set', '.system_generated', 'logs', 'transcript.jsonl'),
  '{"role":"assistant"}\n',
);
writeFixture(path.join(AGY_BRAIN, 'agy-single', 'transcript.jsonl'), '{"role":"user"}\n');
writeFixture(path.join(AGY_BRAIN, 'shared-id', 'transcript_full.jsonl'), '{"role":"user"}\n');

// Codex: <home>/sessions/YYYY/MM/DD/rollout-*.jsonl plus a flat rollout.
const CODEX_HOME = makeRoot('codex-home');
const CODEX_SESSIONS = path.join(CODEX_HOME, 'sessions');

writeFixture(
  path.join(CODEX_SESSIONS, '2026', '12', '14', `rollout-2026-12-14T10-00-00-${UUID_NESTED}.jsonl`),
  `<cwd>E:\\Repo\\Codex</cwd>\n{"type":"session_meta"}\n`,
);
writeFixture(
  path.join(CODEX_SESSIONS, `rollout-2026-12-13T09-00-00-${UUID_FLAT}.jsonl`),
  '{"type":"session_meta"}\n',
);

// AGY layout compatibility: a home that holds `antigravity/brain` (the
// `session-resolver.mjs` reading of the same env var).
const GEMINI_HOME = makeRoot('gemini-home');
writeFixture(
  path.join(GEMINI_HOME, 'antigravity', 'brain', 'env-agy', 'transcript.jsonl'),
  '{"role":"user"}\n',
);

after(() => {
  // Windows Defender / indexer may briefly lock a temp directory with EPERM/ENOTEMPTY.
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best-effort temp cleanup on Windows */
  }
});

// ---------------------------------------------------------------------------
// Shared providers
// ---------------------------------------------------------------------------

const dshProvider = createDshProvider({ dshHome: DSH_HOME });
const agyProvider = createAgyProvider({ agyHome: AGY_HOME });
const codexProvider = createCodexProvider({ codexHome: CODEX_HOME });

/**
 * @param {any[]} descriptors
 * @returns {Map<string, any>}
 */
function byId(descriptors) {
  return new Map(descriptors.map((descriptor) => [descriptor.sessionId, descriptor]));
}

// ---------------------------------------------------------------------------
// DSH
// ---------------------------------------------------------------------------

test('DSH discover enumerates compressed and plaintext sessions without decompressing', async () => {
  const found = await dshProvider.discover();
  const index = byId(found);

  assert.equal(found.length, 6, `expected 6 sessions, got ${found.map((d) => d.sessionId).join(',')}`);
  assert.deepEqual([...index.keys()].sort(), [
    'dsh-alpha',
    'dsh-beta',
    'dsh-delta',
    'dsh-gamma',
    'flat-echo',
    'shared-id',
  ]);

  // A mixed directory yields exactly one descriptor, from the compressed store.
  const alpha = index.get('dsh-alpha');
  assert.equal(alpha.provider, 'dsh');
  assert.equal(alpha.sessionId, 'dsh-alpha');
  assert.equal(alpha.sourceFormat, 'jsonl.zstd');
  assert.ok(alpha.sourcePath.endsWith(path.join('dsh-alpha', 'session.v4.jsonl.zstd')), alpha.sourcePath);
  assert.ok(alpha.sourceSize > 0);
  assert.ok(Number.isFinite(alpha.sourceMtimeMs));
  assert.match(alpha.sourceFingerprint, FINGERPRINT_PATTERN);
  assert.equal(alpha.workspaceRoot, null);

  assert.equal(index.get('dsh-beta').sourceFormat, 'jsonl.zstd');
  assert.equal(index.get('dsh-gamma').sourceFormat, 'jsonl');
  assert.equal(index.get('dsh-delta').sourceFormat, 'json');
  assert.equal(index.get('flat-echo').sourceFormat, 'jsonl');
  assert.equal(index.get('flat-echo').sourcePath, path.join(DSH_SESSIONS, 'flat-echo.jsonl'));

  // Plaintext sidecar metadata is honoured and normalized for comparison.
  assert.equal(index.get('dsh-gamma').workspaceRoot, 'e:/work/gamma');

  for (const descriptor of found) {
    assert.match(descriptor.sourceFingerprint, FINGERPRINT_PATTERN);
    assert.equal(descriptor.sourcePaths, undefined, 'DSH descriptors must stay single-source');
  }
});

test('DSH resolveById returns a descriptor and rejects path traversal', async () => {
  const hit = await dshProvider.resolveById('dsh-gamma');
  assert.ok(hit);
  assert.equal(hit.provider, 'dsh');
  assert.equal(hit.sessionId, 'dsh-gamma');
  assert.equal(hit.sourceFormat, 'jsonl');
  assert.equal(hit.workspaceRoot, 'e:/work/gamma');

  // A compressed payload cannot be peeked without a decoder, which must not
  // turn a resolvable session into a miss.
  const compressed = await dshProvider.resolveById('dsh-beta');
  assert.ok(compressed);
  assert.equal(compressed.sourceFormat, 'jsonl.zstd');
  assert.equal(compressed.workspaceRoot, null);

  const flat = await dshProvider.resolveById('flat-echo');
  assert.equal(flat && flat.sessionId, 'flat-echo');

  for (const hostile of ['..', '.', '../dsh-alpha', '..\\dsh-alpha', 'dsh-alpha/..', 'a/b', '', '  ']) {
    assert.equal(await dshProvider.resolveById(hostile), null, `traversal must not resolve: ${JSON.stringify(hostile)}`);
  }
  assert.equal(await dshProvider.resolveById('missing-session'), null);
});

test('DSH discovers the real two-level <workspaceBucket>/<sessionId> layout', async () => {
  const provider = createDshProvider({ dshHome: DSH_BUCKET_HOME });
  const found = await provider.discover();
  const index = byId(found);

  assert.deepEqual(
    [...index.keys()].sort(),
    [BUCKET_SESSION_ID, BUCKET_SESSION_ID_2, 'flat-top', 'top-level-id'].sort(),
  );

  // A bucket name carrying `~` is not a session id and must not be filtered out.
  assert.equal(/^[A-Za-z0-9._-]+$/.test(BUCKET_TILDE), false, 'fixture bucket must be opaque');
  const nested = index.get(BUCKET_SESSION_ID);
  assert.equal(nested.provider, 'dsh');
  assert.equal(nested.sessionId, BUCKET_SESSION_ID);
  assert.equal(nested.sourceFormat, 'jsonl.zstd');
  assert.ok(nested.sourcePath.includes(BUCKET_TILDE), nested.sourcePath);
  assert.ok(
    nested.sourcePath.endsWith(path.join(BUCKET_SESSION_ID, 'session.v4.jsonl.zstd')),
    nested.sourcePath,
  );
  assert.ok(nested.sourceSize > 0);
  assert.match(nested.sourceFingerprint, FINGERPRINT_PATTERN);

  // A pattern-legal bucket (no direct session file inside it) is scanned too.
  assert.equal(index.get(BUCKET_SESSION_ID_2).sourceFormat, 'jsonl.zstd');
  assert.ok(index.get(BUCKET_SESSION_ID_2).sourcePath.includes(BUCKET_PLAIN));

  // Every layout stays visible on the same host.
  assert.equal(index.get('top-level-id').sourceFormat, 'jsonl');
  assert.equal(index.get('flat-top').sourceFormat, 'jsonl');

  for (const id of [BUCKET_SESSION_ID, BUCKET_SESSION_ID_2, 'top-level-id', 'flat-top']) {
    const hit = await provider.resolveById(id);
    assert.ok(hit, `resolveById must find ${id}`);
    assert.equal(hit.sessionId, id);
    assert.match(hit.sourceFingerprint, FINGERPRINT_PATTERN);
  }
  assert.ok((await provider.resolveById(BUCKET_SESSION_ID)).sourcePath.includes(BUCKET_TILDE));
  assert.equal(await provider.resolveById('missing-two-level'), null);

  for (const hostile of ['..', `../${BUCKET_SESSION_ID}`, `${BUCKET_TILDE}/${BUCKET_SESSION_ID}`]) {
    assert.equal(await provider.resolveById(hostile), null, `traversal must not resolve: ${JSON.stringify(hostile)}`);
  }
});

// ---------------------------------------------------------------------------
// AGY
// ---------------------------------------------------------------------------

test('AGY multi-transcript set produces one set fingerprint that any member write changes', async () => {
  const found = await agyProvider.discover();
  const index = byId(found);

  assert.deepEqual([...index.keys()].sort(), ['agy-set', 'agy-single', 'shared-id']);

  const set = index.get('agy-set');
  assert.equal(set.provider, 'agy');
  assert.equal(set.sourceFormat, 'jsonl');
  assert.equal(set.sourcePaths.length, 2, 'the whole transcript set is one source');
  assert.ok(set.sourcePaths.includes(path.join(AGY_BRAIN, 'agy-set', 'transcript_full.jsonl')));
  assert.ok(
    set.sourcePaths.includes(
      path.join(AGY_BRAIN, 'agy-set', '.system_generated', 'logs', 'transcript.jsonl'),
    ),
  );
  assert.deepEqual(
    [...set.sourcePaths].sort(),
    set.sourcePaths,
    'sourcePaths must be sorted for a stable descriptor',
  );

  // Primary file preference: transcript_full.jsonl over transcript.jsonl.
  assert.equal(path.basename(set.sourcePath), 'transcript_full.jsonl');

  const members = set.sourcePaths.map((filePath) => fs.statSync(filePath));
  assert.equal(set.sourceSize, members.reduce((total, stat) => total + stat.size, 0));
  assert.equal(set.sourceMtimeMs, Math.max(...members.map((stat) => stat.mtimeMs)));
  assert.match(set.sourceFingerprint, FINGERPRINT_PATTERN);

  const single = index.get('agy-single');
  assert.deepEqual(single.sourcePaths, [path.join(AGY_BRAIN, 'agy-single', 'transcript.jsonl')]);

  // Rewriting the *non-primary* member must move the set fingerprint, because
  // the fingerprint covers the whole set rather than just `sourcePath`.
  const secondary = path.join(AGY_BRAIN, 'agy-set', '.system_generated', 'logs', 'transcript.jsonl');
  fs.appendFileSync(secondary, '{"role":"assistant","text":"more"}\n');
  const afterWrite = byId(await agyProvider.discover()).get('agy-set');
  assert.notEqual(afterWrite.sourceFingerprint, set.sourceFingerprint);
  assert.ok(afterWrite.sourceSize > set.sourceSize);
});

test('AGY resolveById reads the workspace root from the transcript head', async () => {
  const hit = await agyProvider.resolveById('agy-set');
  assert.ok(hit);
  assert.equal(hit.provider, 'agy');
  assert.equal(hit.sessionId, 'agy-set');
  assert.equal(hit.workspaceRoot, 'e:/repo/agy');
  assert.equal(path.basename(hit.sourcePath), 'transcript_full.jsonl');

  for (const hostile of ['..', '../agy-set', 'a/b', 'a\\b', '']) {
    assert.equal(await agyProvider.resolveById(hostile), null, `traversal must not resolve: ${JSON.stringify(hostile)}`);
  }
});

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

test('Codex discovers nested and flat rollouts under their session ids', async () => {
  const found = await codexProvider.discover();
  const index = byId(found);

  assert.deepEqual([...index.keys()].sort(), [UUID_NESTED, UUID_FLAT].sort());

  const nested = index.get(UUID_NESTED);
  assert.equal(nested.provider, 'codex');
  assert.equal(nested.sourceFormat, 'jsonl');
  assert.ok(nested.sourcePath.endsWith(`${UUID_NESTED}.jsonl`));
  assert.ok(nested.sourcePath.includes(path.join('2026', '12', '14')), nested.sourcePath);
  assert.match(nested.sourceFingerprint, FINGERPRINT_PATTERN);
  // Peeking is opt-in for enumeration.
  assert.equal(nested.workspaceRoot, null);

  const flat = index.get(UUID_FLAT);
  assert.equal(flat.sourcePath, path.join(CODEX_SESSIONS, `rollout-2026-12-13T09-00-00-${UUID_FLAT}.jsonl`));

  const peeked = byId(await codexProvider.discover({ peekWorkspace: true }));
  assert.equal(peeked.get(UUID_NESTED).workspaceRoot, 'e:/repo/codex');

  const hit = await codexProvider.resolveById(UUID_NESTED);
  assert.ok(hit);
  assert.equal(hit.sessionId, UUID_NESTED);
  assert.equal(hit.workspaceRoot, 'e:/repo/codex');

  for (const hostile of ['..', `../${UUID_NESTED}`, 'a/b', 'a\\b', '']) {
    assert.equal(await codexProvider.resolveById(hostile), null, `traversal must not resolve: ${JSON.stringify(hostile)}`);
  }
  assert.equal(await codexProvider.resolveById('deadbeef-dead-beef-dead-beefdeadbeef'), null);
});

// ---------------------------------------------------------------------------
// Registry: injection, trimming, ambiguity
// ---------------------------------------------------------------------------

test('validateProviderAdapter accepts the frozen interface and rejects malformed adapters', () => {
  assert.deepEqual(validateProviderAdapter(dshProvider), {
    ok: true,
    code: REGISTRY_ERROR_CODES.OK,
    id: 'dsh',
    message: '',
  });
  assert.equal(validateProviderAdapter(null).ok, false);
  assert.equal(validateProviderAdapter({}).code, REGISTRY_ERROR_CODES.INVALID_ADAPTER);
  assert.equal(validateProviderAdapter({ id: 'x' }).code, REGISTRY_ERROR_CODES.INVALID_ADAPTER);
  assert.equal(
    validateProviderAdapter({ id: 'x', discover() {} }).code,
    REGISTRY_ERROR_CODES.INVALID_ADAPTER,
  );
  assert.equal(
    validateProviderAdapter({ id: 'bad/id', discover() {}, resolveById() {} }).ok,
    false,
  );

  assert.throws(() => createProviderRegistry({ adapters: [] }), /NO_PROVIDERS/);
  assert.throws(() => createProviderRegistry({ adapters: [{ id: 'x' }] }), /INVALID_ADAPTER/);
  assert.throws(
    () => createProviderRegistry({ adapters: [dshProvider, createDshProvider({ dshHome: DSH_HOME })] }),
    /DUPLICATE_PROVIDER/,
  );
});

test('dual-end registry exposes no Codex surface at all', async () => {
  const registry = createDefaultProviderRegistry({
    providers: ['dsh', 'agy'],
    dshHome: DSH_HOME,
    agyHome: AGY_HOME,
    codexHome: CODEX_HOME,
  });

  assert.deepEqual(registry.listProviders(), ['dsh', 'agy']);
  assert.equal(registry.has('codex'), false);
  assert.equal(registry.get('codex'), null);
  assert.equal(registry.has('dsh'), true);
  assert.equal(registry.get('agy').id, 'agy');

  const discovery = await registry.discoverAll();
  assert.deepEqual(Object.keys(discovery.byProvider).sort(), ['agy', 'dsh']);
  assert.equal(discovery.byProvider.dsh, 6);
  assert.equal(discovery.byProvider.agy, 3);
  assert.deepEqual(discovery.errors, []);
  assert.equal(discovery.complete, true);
  assert.ok(discovery.descriptors.every((descriptor) => descriptor.provider !== 'codex'));

  // Asking for the trimmed host is an explicit refusal, not a probe/miss.
  const refused = await registry.resolveById(UUID_NESTED, { provider: 'codex' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, REGISTRY_ERROR_CODES.PROVIDER_NOT_ENABLED);
  assert.equal(refused.descriptor, null);
});

test('a session id owned by two hosts is ambiguous and never silently picked', async () => {
  const registry = createDefaultProviderRegistry({
    providers: ['dsh', 'agy', 'codex'],
    dshHome: DSH_HOME,
    agyHome: AGY_HOME,
    codexHome: CODEX_HOME,
  });
  assert.deepEqual(registry.listProviders(), ['dsh', 'agy', 'codex']);

  const ambiguous = await registry.resolveById('shared-id');
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, REGISTRY_ERROR_CODES.AMBIGUOUS_SESSION_ID);
  assert.equal(ambiguous.descriptor, null);
  assert.equal(ambiguous.candidates.length, 2);
  assert.deepEqual(ambiguous.candidates.map((candidate) => candidate.provider).sort(), ['agy', 'dsh']);

  // An explicit provider disambiguates legitimately.
  const chosen = await registry.resolveById('shared-id', { provider: 'agy' });
  assert.equal(chosen.ok, true);
  assert.equal(chosen.code, REGISTRY_ERROR_CODES.OK);
  assert.equal(chosen.descriptor.provider, 'agy');

  const unique = await registry.resolveById('dsh-alpha');
  assert.equal(unique.ok, true);
  assert.equal(unique.descriptor.provider, 'dsh');
  assert.equal(unique.descriptor.sessionId, 'dsh-alpha');

  const missing = await registry.resolveById('no-such-session');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, REGISTRY_ERROR_CODES.SESSION_NOT_FOUND);
  assert.equal(missing.descriptor, null);
});

test('registry rejects a hostile session id before calling any adapter', async () => {
  let calls = 0;
  const spy = {
    id: 'spy',
    async discover() {
      calls += 1;
      return [];
    },
    async resolveById() {
      calls += 1;
      return null;
    },
  };
  const registry = createProviderRegistry({ adapters: [spy] });

  for (const hostile of ['..', '../etc/passwd', 'C:\\Windows\\win.ini', 'a/b', 'a\\b', '', '\u0000']) {
    const result = await registry.resolveById(hostile);
    assert.equal(result.ok, false, `hostile id must fail: ${JSON.stringify(hostile)}`);
    assert.equal(result.code, REGISTRY_ERROR_CODES.INVALID_SESSION_ID);
    assert.equal(result.descriptor, null);
  }
  assert.equal(calls, 0, 'no adapter may be reached with a traversal id');
});

// ---------------------------------------------------------------------------
// Registry: discoverAll completeness channel
// ---------------------------------------------------------------------------

test('discoverAll reports incomplete when a requested provider is not registered', async () => {
  const registry = createDefaultProviderRegistry({
    providers: ['dsh', 'agy'],
    dshHome: DSH_HOME,
    agyHome: AGY_HOME,
  });

  const discovery = await registry.discoverAll({ providers: ['dsh', 'codex'] });
  assert.equal(discovery.complete, false);
  assert.deepEqual(discovery.byProvider, { dsh: 6 });
  assert.equal(discovery.errors.length, 1);
  assert.equal(discovery.errors[0].provider, 'codex');
  assert.equal(discovery.errors[0].code, REGISTRY_ERROR_CODES.PROVIDER_NOT_ENABLED);
});

test('discoverAll reports incomplete when an adapter fails or truncates', async () => {
  const boom = {
    id: 'boom',
    async discover() {
      throw new Error('kaboom');
    },
    async resolveById() {
      return null;
    },
  };
  const junk = {
    id: 'junk',
    async discover() {
      return 42;
    },
    async resolveById() {
      return null;
    },
  };
  const truncated = createDshProvider({ dshHome: DSH_HOME, maxEntries: 2 });

  const boomRegistry = createProviderRegistry({ adapters: [boom] });
  const boomDiscovery = await boomRegistry.discoverAll();
  assert.equal(boomDiscovery.complete, false);
  assert.equal(boomDiscovery.errors[0].code, REGISTRY_ERROR_CODES.DISCOVERY_FAILED);

  const junkRegistry = createProviderRegistry({ adapters: [junk] });
  const junkDiscovery = await junkRegistry.discoverAll();
  assert.equal(junkDiscovery.complete, false);
  assert.equal(junkDiscovery.errors[0].code, REGISTRY_ERROR_CODES.INVALID_DISCOVERY_RESULT);

  // An adapter that hit its own entry cap must not certify completeness.
  const cappedRegistry = createProviderRegistry({ adapters: [truncated] });
  const capped = await cappedRegistry.discoverAll();
  assert.equal(capped.complete, false);
  assert.ok(capped.descriptors.length > 0 && capped.descriptors.length <= 2);

  // A resolvable failure is surfaced instead of being reported as a miss.
  const failing = {
    id: 'failing',
    async discover() {
      return [];
    },
    async resolveById() {
      throw new Error('index offline');
    },
  };
  const failingRegistry = createProviderRegistry({ adapters: [failing] });
  const failed = await failingRegistry.resolveById('anything');
  assert.equal(failed.ok, false);
  assert.equal(failed.code, REGISTRY_ERROR_CODES.RESOLVE_FAILED);
  assert.equal(failed.descriptor, null);
});

// ---------------------------------------------------------------------------
// Root resolution: options -> env -> default
// ---------------------------------------------------------------------------

test('providers honour their env overrides and the AGY nested-brain layout', async () => {
  const saved = {
    dsh: process.env.DSH_BRIDGE_DSH_HOME,
    agy: process.env.DSH_BRIDGE_AGY_HOME,
    codex: process.env.DSH_BRIDGE_CODEX_HOME,
  };
  try {
    process.env.DSH_BRIDGE_DSH_HOME = DSH_HOME;
    const dsh = createDshProvider();
    assert.equal((await dsh.discover()).length, 6);

    // `session-resolver.mjs` reads this env var as `~/.gemini`, so a home whose
    // `brain` is nested under `antigravity/` must still resolve.
    process.env.DSH_BRIDGE_AGY_HOME = GEMINI_HOME;
    const agy = createAgyProvider();
    const agyFound = await agy.discover();
    assert.deepEqual(agyFound.map((descriptor) => descriptor.sessionId), ['env-agy']);

    process.env.DSH_BRIDGE_CODEX_HOME = CODEX_HOME;
    const codex = createCodexProvider();
    assert.equal((await codex.discover()).length, 2);

    // An explicit option still beats the env var.
    const pinned = createDshProvider({ dshHome: path.join(TMP_ROOT, 'no-such-home') });
    assert.deepEqual(await pinned.discover(), []);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      const envName =
        key === 'dsh' ? 'DSH_BRIDGE_DSH_HOME' : key === 'agy' ? 'DSH_BRIDGE_AGY_HOME' : 'DSH_BRIDGE_CODEX_HOME';
      if (value === undefined) delete process.env[envName];
      else process.env[envName] = value;
    }
  }
});
