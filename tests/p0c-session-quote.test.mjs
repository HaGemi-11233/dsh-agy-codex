/**
 * P0-C session resolver + quote test suite (Wave 2 / C3).
 *
 * Covers the V2 gates that make a Session ID safe to hand to a bridge:
 *   - `provider: "auto"` identifies AGY / Codex / DSH from real files, never
 *     from the shape of an id;
 *   - two hosts claiming one id is `AMBIGUOUS_SESSION_ID` (never a silent pick);
 *   - cross-workspace reads are `WORKSPACE_SCOPE_DENIED`;
 *   - `view: "dialogue"` slices by turn and `view: "evidence"` re-reads one
 *     turn's tool traffic;
 *   - `createSessionResolver({ providers: ['dsh', 'agy'] })` drops the Codex
 *     surface entirely and imports no `lib/drivers/*`;
 *   - `BridgeStore.appendMessage` mirrors terminal turns into `dialogue.md`;
 *   - `POST /bridge/quote` serves both the legacy envelope and `view: "dialogue"`.
 *
 * Everything runs under `fs.mkdtempSync(os.tmpdir())`; no child process, no
 * network, and never a real `~/.gemini` / `~/.codex` / `~/.dsh`.
 */
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { DIALOGUE_FILE, MANIFEST_FILE } from '../dsh-plugin/lib/core/dialogue-exporter.mjs';
import {
  createSessionResolver,
  quoteSessionDialogue,
  resolveSession,
} from '../dsh-plugin/lib/core/session-resolver.mjs';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..', 'dsh-plugin');
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p0c-session-quote-'));
let caseCounter = 0;

/** Environment keys this suite owns, restored in `after`. */
const ENV_KEYS = ['DSH_BRIDGE_ARCHIVE_DIR', 'DSH_BRIDGE_AGY_HOME', 'DSH_BRIDGE_CODEX_HOME', 'DSH_BRIDGE_DSH_HOME'];
/** @type {Record<string, string|undefined>} */
const savedEnv = {};

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  // Belt and braces: even a bug must not reach a real home directory.
  process.env.DSH_BRIDGE_ARCHIVE_DIR = path.join(sandboxRoot, 'archive-env');
});

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

/** Fresh isolated layout for one test case. */
function newLayout(label) {
  caseCounter += 1;
  const root = path.join(sandboxRoot, `${label}-${caseCounter}`);
  const layout = {
    root,
    archiveRoot: path.join(root, 'archive'),
    agyBrainRoot: path.join(root, 'agy-brain'),
    codexSessionsRoot: path.join(root, 'codex-sessions'),
    dshSessionsRoot: path.join(root, 'dsh-sessions'),
    wsA: path.join(root, 'ws-a'),
    wsB: path.join(root, 'ws-b'),
  };
  for (const dir of [layout.archiveRoot, layout.agyBrainRoot, layout.codexSessionsRoot, layout.dshSessionsRoot, layout.wsA, layout.wsB]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return layout;
}

/** @param {unknown[]} records */
function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

/** A small but realistic AGY transcript (human + assistant + tool noise). */
function agyTranscript(prompt, reply, cwd = 'E:/repo/agy') {
  return jsonl([
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `<USER_REQUEST>${prompt}</USER_REQUEST>\n<ADDITIONAL_METADATA>{"cwd":${JSON.stringify(cwd)}}</ADDITIONAL_METADATA>`,
    },
    { step_index: 1, source: 'SYSTEM_MESSAGE', type: 'SYSTEM_MESSAGE', content: 'host noise, not a human turn' },
    { step_index: 2, source: 'MODEL', type: 'TOOL_CALL', content: '[{"name":"shell"}]' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: reply, thinking: 'internal only' },
  ]);
}

/** Write `<brain>/<id>/.system_generated/logs/transcript_full.jsonl`. */
function writeAgySession(layout, sessionId, prompt, reply, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const logs = path.join(layout.agyBrainRoot, sessionId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const file = path.join(logs, opts.fileName || 'transcript_full.jsonl');
  fs.writeFileSync(file, agyTranscript(prompt, reply, opts.cwd), 'utf8');
  return file;
}

/** A realistic Codex rollout (host injection + tool call + assistant text). */
function codexRollout(prompt, reply) {
  return jsonl([
    {
      timestamp: '2026-12-13T00:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: `<environment_context><cwd>E:\\repo\\codex</cwd></environment_context>` },
          { type: 'input_text', text: prompt },
        ],
      },
    },
    { timestamp: '2026-12-13T00:00:01.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["npm","test"]}' } },
    { timestamp: '2026-12-13T00:00:02.000Z', type: 'response_item', payload: { type: 'function_call_output', output: 'tests passed' } },
    {
      timestamp: '2026-12-13T00:00:03.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] },
    },
  ]);
}

/** Write `sessions/YYYY/MM/DD/rollout-2026-12-13-<id>.jsonl`. */
function writeCodexSession(layout, sessionId, prompt, reply) {
  const dir = path.join(layout.codexSessionsRoot, '2026', '12', '13');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-13-${sessionId}.jsonl`);
  fs.writeFileSync(file, codexRollout(prompt, reply), 'utf8');
  return file;
}

/** @param {string} file */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Compare two workspace roots after case/separator normalization. */
function samePath(left, right) {
  const norm = (value) =>
    String(value ?? '')
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  return norm(left) === norm(right);
}

/** @param {string} url @param {Record<string, any>} [options] */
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
    req.setTimeout(15_000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

const resolverFor = (layout, overrides = {}) =>
  createSessionResolver({
    providers: ['dsh', 'agy', 'codex'],
    archiveRoot: layout.archiveRoot,
    agyBrainRoot: layout.agyBrainRoot,
    codexSessionsRoot: layout.codexSessionsRoot,
    dshSessionsRoot: layout.dshSessionsRoot,
    ...overrides,
  });

// ---------------------------------------------------------------------------
// 1. `provider: "auto"` identifies each single host from real files
// ---------------------------------------------------------------------------

test('auto resolves AGY, Codex and DSH sessions and returns a dialogue slice with the reuse flag', () => {
  const layout = newLayout('auto');
  const resolver = resolverFor(layout);

  const agyId = '019ff1aa-1a2b-7c3d-8e4f-000000000001';
  const codexId = '019ff1aa-1a2b-7c3d-8e4f-000000000002';
  const dshId = 'sess-dsh-live-1';

  const agyFile = writeAgySession(layout, agyId, '帮我重构登录模块', '## 方案\n\n```js\nconst a = 1;\n```');
  const codexFile = writeCodexSession(layout, codexId, 'run the tests', 'All tests passed.');
  const store = new BridgeStore({ dialogueArchiveRoot: layout.archiveRoot, dialogueExport: true });
  const created = store.createSession({ workspaceRoot: layout.wsA, clientId: 'agy', title: 'live dsh turn' });
  assert.equal(created.ok, true);
  store.appendMessage(created.sessionId, { role: 'user', text: 'DSH 收到的问题' });
  store.appendMessage(created.sessionId, { role: 'assistant', text: 'DSH 的回答', meta: { final: true } });

  // --- AGY: resolved from the transcript path, never from the UUID shape
  const agyResolved = resolveSession({
    sessionId: agyId,
    archiveRoot: layout.archiveRoot,
    agyBrainRoot: layout.agyBrainRoot,
    codexSessionsRoot: layout.codexSessionsRoot,
    dshSessionsRoot: layout.dshSessionsRoot,
  });
  assert.equal(agyResolved.ok, true);
  assert.equal(agyResolved.provider, 'agy');
  assert.equal(agyResolved.source, 'live');
  assert.equal(agyResolved.sourcePath, agyFile);
  assert.equal(agyResolved.workspaceRoot, 'E:/repo/agy');

  const agyQuote = resolver.quoteSessionDialogue({ sessionId: agyId, view: 'dialogue' });
  assert.equal(agyQuote.ok, true, JSON.stringify(agyQuote));
  assert.equal(agyQuote.provider, 'agy');
  assert.equal(agyQuote.view, 'dialogue');
  assert.equal(agyQuote.reused, false, 'the first extraction is not a reuse');
  assert.equal(agyQuote.turnCount, 2);
  assert.equal(agyQuote.messageCount, 2);
  assert.deepEqual(agyQuote.returnedRange, { fromTurn: 1, toTurn: 2 });
  assert.match(agyQuote.text, /## User · 1/);
  assert.match(agyQuote.text, /## AGY · 2/);
  assert.match(agyQuote.text, /帮我重构登录模块/);
  assert.match(agyQuote.text, /const a = 1;/);
  assert.equal(agyQuote.text.includes('internal only'), false, 'thinking is never dialogue');
  assert.equal(fs.existsSync(agyQuote.dialoguePath), true);
  assert.equal(fs.existsSync(agyQuote.manifestPath), true);
  assert.match(agyQuote.manifestPath, new RegExp(`${MANIFEST_FILE.replace('.', '\\.')}$`));
  assert.match(agyQuote.dialoguePath, new RegExp(`${DIALOGUE_FILE.replace('.', '\\.')}$`));

  // Same source, unchanged -> the archive is reused instead of re-extracted.
  const agyAgain = resolver.quoteSessionDialogue({ sessionId: agyId, view: 'dialogue' });
  assert.equal(agyAgain.ok, true);
  assert.equal(agyAgain.reused, true);

  // --- Codex: found by the bounded rollout scan
  const codexResolved = resolver.resolveSession({ sessionId: codexId });
  assert.equal(codexResolved.ok, true);
  assert.equal(codexResolved.provider, 'codex');
  assert.equal(codexResolved.sourcePath, codexFile);

  const codexQuote = resolver.quoteSessionDialogue({ sessionId: codexId });
  assert.equal(codexQuote.ok, true, JSON.stringify(codexQuote));
  assert.equal(codexQuote.provider, 'codex');
  assert.match(codexQuote.text, /## User · 1/);
  assert.match(codexQuote.text, /run the tests/);
  assert.match(codexQuote.text, /All tests passed\./);
  // The Codex host injection is never a human turn.
  assert.equal(codexQuote.text.includes('<environment_context>'), false);

  // --- DSH: the live bridge store wins over its own session root
  const dshQuote = resolver.quoteSessionDialogue({ sessionId: created.sessionId });
  assert.equal(dshQuote.ok, true, JSON.stringify(dshQuote));
  assert.equal(dshQuote.provider, 'dsh');
  assert.equal(samePath(dshQuote.workspaceRoot, layout.wsA), true);
  assert.equal(dshQuote.turnCount, 2);
  assert.match(dshQuote.text, /## User · 1/);
  assert.match(dshQuote.text, /DSH 收到的问题/);
  assert.match(dshQuote.text, /DSH 的回答/);

  // Every host wrote into its own archive directory, never into a shared one.
  assert.equal(
    fs.existsSync(path.join(layout.archiveRoot, 'agy', agyId, DIALOGUE_FILE)),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(layout.archiveRoot, 'codex', codexId, DIALOGUE_FILE)),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(layout.archiveRoot, 'dsh', created.sessionId, DIALOGUE_FILE)),
    true,
  );

  // An unknown id is a clean miss, not a guess.
  const missing = resolver.resolveSession({ sessionId: 'no-such-session' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'SESSION_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// 2. Two hosts owning one id is a hard error
// ---------------------------------------------------------------------------

test('the same id on two hosts returns AMBIGUOUS_SESSION_ID with candidates', () => {
  const layout = newLayout('ambiguous');
  const resolver = resolverFor(layout);
  const sharedId = 'shared-session-id';

  writeAgySession(layout, sharedId, 'agy question', 'agy answer');
  writeCodexSession(layout, sharedId, 'codex question', 'codex answer');

  const resolved = resolver.resolveSession({ sessionId: sharedId });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'AMBIGUOUS_SESSION_ID');
  assert.equal(resolved.sessionId, sharedId);
  assert.ok(Array.isArray(resolved.candidates), 'candidates must be returned');
  assert.deepEqual(
    resolved.candidates.map((candidate) => candidate.provider).sort(),
    ['agy', 'codex'],
  );
  for (const candidate of resolved.candidates) {
    assert.equal(typeof candidate.source, 'string');
    assert.equal(typeof candidate.dialoguePath, 'string');
  }

  // The quote path refuses too: no silent pick, no half answer.
  const quoted = resolver.quoteSessionDialogue({ sessionId: sharedId, view: 'dialogue' });
  assert.equal(quoted.ok, false);
  assert.equal(quoted.code, 'AMBIGUOUS_SESSION_ID');

  // An explicit provider is the documented escape hatch.
  const explicit = resolver.quoteSessionDialogue({ sessionId: sharedId, provider: 'agy' });
  assert.equal(explicit.ok, true, JSON.stringify(explicit));
  assert.equal(explicit.provider, 'agy');
  assert.match(explicit.text, /agy question/);
  assert.equal(explicit.text.includes('codex question'), false);
});

// ---------------------------------------------------------------------------
// 3. Cross-workspace reads are refused
// ---------------------------------------------------------------------------

test('a session outside the allowed workspaces returns WORKSPACE_SCOPE_DENIED', () => {
  const layout = newLayout('scope');
  const resolver = resolverFor(layout);
  const sessionId = 'sess-scope-1';

  writeAgySession(layout, sessionId, 'scoped prompt', 'scoped reply', { cwd: layout.wsA });
  // Archive it with an owning workspace first (manifest carries workspaceRoot).
  const archived = resolver.quoteSessionDialogue({
    sessionId,
    workspaceRoot: layout.wsA,
    title: 'scoped',
  });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  const manifest = readJson(archived.manifestPath);
  assert.equal(samePath(manifest.workspaceRoot, layout.wsA), true);

  // Same workspace, different spelling/case on disk: still allowed.
  const sameRootDifferentSpelling = process.platform === 'win32'
    ? layout.wsA.replace(/\\/g, '/').toUpperCase()
    : layout.wsA;
  const allowed = resolver.quoteSessionDialogue({
    sessionId,
    allowedWorkspaces: [sameRootDifferentSpelling],
  });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));

  // Another workspace: hard refusal, and the text never leaks.
  const denied = resolver.quoteSessionDialogue({ sessionId, allowedWorkspaces: [layout.wsB] });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(denied.provider, 'agy');
  assert.equal(samePath(denied.sessionWorkspaceRoot, layout.wsA), true);
  assert.equal(denied.text, undefined, 'a denied quote returns no transcript text');
  assert.equal(JSON.stringify(denied).includes('scoped prompt'), false);

  // A caller-asserted workspace that contradicts the session is denied as well.
  const claimed = resolver.resolveSession({ sessionId, workspaceRoot: layout.wsB });
  assert.equal(claimed.ok, false);
  assert.equal(claimed.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(claimed.reason, 'CLAIMED_MISMATCH');
});

// ---------------------------------------------------------------------------
// 4. dialogue slices by turn; evidence re-reads one turn
// ---------------------------------------------------------------------------

test('view: "dialogue" slices by fromTurn/toTurn and view: "evidence" reads one turn', () => {
  const layout = newLayout('views');
  const resolver = resolverFor(layout);
  const sessionId = 'sess-turns-1';

  writeAgySession(
    layout,
    sessionId,
    '第一轮问题',
    '第一轮回答\n\n```js\nconst first = 1;\n```',
  );
  const file = path.join(
    layout.agyBrainRoot,
    sessionId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  // Append a second human turn + assistant turn so the slice has real depth.
  fs.appendFileSync(
    file,
    jsonl([
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>第二轮问题</USER_REQUEST>' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第二轮回答' },
    ]),
    'utf8',
  );

  const first = resolver.quoteSessionDialogue({ sessionId, fromTurn: 1, toTurn: 1 });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.turnCount, 4);
  assert.deepEqual(first.returnedRange, { fromTurn: 1, toTurn: 1 });
  assert.match(first.text, /第一轮问题/);
  assert.equal(first.text.includes('第二轮回答'), false);
  assert.equal(first.truncated, false);

  const second = resolver.quoteSessionDialogue({ sessionId, fromTurn: 3, toTurn: 4 });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(second.returnedRange, { fromTurn: 3, toTurn: 4 });
  assert.match(second.text, /第二轮问题/);
  assert.match(second.text, /第二轮回答/);
  assert.equal(second.text.includes('第一轮问题'), false);

  // A single-turn request returns exactly that turn.
  const single = resolver.quoteSessionDialogue({ sessionId, turn: 2 });
  assert.equal(single.ok, true, JSON.stringify(single));
  assert.deepEqual(single.returnedRange, { fromTurn: 2, toTurn: 2 });

  // A budget too small reports truncation instead of silently enlarging.
  const bounded = resolver.quoteSessionDialogue({ sessionId, turn: 2, maxChars: 20 });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.text.length, 20);

  // Out-of-range turn is a named failure, never an empty success.
  const outOfRange = resolver.quoteSessionDialogue({ sessionId, turn: 99 });
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.code, 'TURN_NOT_FOUND');

  // Evidence: one turn resolves to the tool traffic around it, bounded.
  const evidence = resolver.quoteSessionDialogue({ sessionId, view: 'evidence', turn: 1, maxChars: 400 });
  assert.equal(evidence.ok, true, JSON.stringify(evidence));
  assert.equal(evidence.view, 'evidence');
  assert.equal(evidence.turn, 1);
  assert.equal(evidence.totalTurns, 4);
  assert.ok(Array.isArray(evidence.evidence), 'evidence must be a list');
  assert.equal(typeof evidence.window.fromLine, 'number');
  assert.ok(evidence.text.length <= 400);

  const missingEvidence = resolver.quoteSessionDialogue({ sessionId, view: 'evidence', turn: 99 });
  assert.equal(missingEvidence.ok, false);
  assert.equal(missingEvidence.code, 'TURN_NOT_FOUND');

  const badView = resolver.quoteSessionDialogue({ sessionId, view: 'nope' });
  assert.equal(badView.ok, false);
  assert.equal(badView.code, 'INVALID_VIEW');
});

// ---------------------------------------------------------------------------
// 5. Provider trimming: no Codex lookup, no driver dependency
// ---------------------------------------------------------------------------

test('createSessionResolver({ providers: ["dsh", "agy"] }) never touches Codex', () => {
  const layout = newLayout('trim');
  const dual = createSessionResolver({
    providers: ['dsh', 'agy'],
    archiveRoot: layout.archiveRoot,
    agyBrainRoot: layout.agyBrainRoot,
    codexSessionsRoot: layout.codexSessionsRoot,
    dshSessionsRoot: layout.dshSessionsRoot,
  });

  assert.deepEqual(dual.providers, ['dsh', 'agy']);
  assert.equal(dual.hasProvider('agy'), true);
  assert.equal(dual.hasProvider('codex'), false);
  // The Codex root is not even retained on a trimmed resolver.
  assert.equal(dual.codexSessionsRoot, null);

  const codexOnlyId = 'codex-only-session';
  writeCodexSession(layout, codexOnlyId, 'codex question', 'codex answer');

  // Auto on the trimmed resolver must NOT find the Codex session.
  const autoMiss = dual.resolveSession({ sessionId: codexOnlyId });
  assert.equal(autoMiss.ok, false);
  assert.equal(autoMiss.code, 'SESSION_NOT_FOUND');

  // Even an explicit request is refused rather than silently widened.
  const disabled = dual.resolveSession({ sessionId: codexOnlyId, provider: 'codex' });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'PROVIDER_DISABLED');

  // The same id is reachable through the three-provider resolver, proving the
  // file is fine and only the trim removed it.
  const full = resolverFor(layout);
  const fullHit = full.resolveSession({ sessionId: codexOnlyId });
  assert.equal(fullHit.ok, true);
  assert.equal(fullHit.provider, 'codex');

  // DSH + AGY still work on the trimmed resolver.
  const agyId = 'agy-trim-1';
  writeAgySession(layout, agyId, 'trimmed agy', 'trimmed agy reply');
  const agyHit = dual.quoteSessionDialogue({ sessionId: agyId });
  assert.equal(agyHit.ok, true, JSON.stringify(agyHit));
  assert.equal(agyHit.provider, 'agy');

  // Zero `lib/drivers/*` dependency: the module source must not reach for one.
  const source = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'dsh-plugin', 'lib', 'core', 'session-resolver.mjs'),
    'utf8',
  );
  const imported = [...new Set([...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]))].sort();
  assert.deepEqual(imported, ['./dialogue-exporter.mjs', 'node:fs', 'node:os', 'node:path']);
  assert.equal(/node:child_process/.test(source), false);
});

// ---------------------------------------------------------------------------
// 6. BridgeStore mirrors terminal messages into dialogue.md
// ---------------------------------------------------------------------------

test('BridgeStore writes every terminal turn to dialogue.md as it happens', () => {
  const layout = newLayout('store');
  const store = new BridgeStore({ dialogueArchiveRoot: layout.archiveRoot, dialogueExport: true });
  const created = store.createSession({ workspaceRoot: layout.wsA, clientId: 'agy', title: 'live archive' });
  assert.equal(created.ok, true);
  const sessionId = created.sessionId;

  store.appendMessage(sessionId, { role: 'user', text: '第一条提问' });
  // A streaming chunk is not terminal and must not be archived.
  store.appendMessage(sessionId, { role: 'assistant', text: 'streaming…', meta: { stream: true, final: false } });

  const dialoguePath = path.join(layout.archiveRoot, 'dsh', sessionId, DIALOGUE_FILE);
  const manifestPath = path.join(layout.archiveRoot, 'dsh', sessionId, MANIFEST_FILE);

  const afterUser = fs.readFileSync(dialoguePath, 'utf8');
  assert.match(afterUser, /第一条提问/);
  assert.equal(afterUser.includes('streaming…'), false);

  const manifestAfterUser = readJson(manifestPath);
  assert.equal(manifestAfterUser.provider, 'dsh');
  assert.equal(manifestAfterUser.sessionId, sessionId);
  assert.equal(samePath(manifestAfterUser.workspaceRoot, layout.wsA), true);
  assert.equal(manifestAfterUser.turnCount, 1);
  assert.equal(manifestAfterUser.title, 'live archive');

  store.appendMessage(sessionId, { role: 'assistant', text: '最终回答', meta: { final: true } });
  const afterFinal = fs.readFileSync(dialoguePath, 'utf8');
  assert.match(afterFinal, /## User · 1/);
  assert.match(afterFinal, /## DSH · 2/);
  assert.match(afterFinal, /最终回答/);

  const manifestAfterFinal = readJson(manifestPath);
  assert.equal(manifestAfterFinal.turnCount, 2);
  assert.equal(manifestAfterFinal.messageCount, 2);

  // The live archive is sliceable through the resolver, so a session past the
  // 50-message window is still fully readable.
  const resolver = resolverFor(layout, { bridgeStore: store });
  const quoted = resolver.quoteSessionDialogue({
    sessionId,
    provider: 'dsh',
    turn: 2,
    allowedWorkspaces: [layout.wsA],
  });
  assert.equal(quoted.ok, true, JSON.stringify(quoted));
  assert.equal(quoted.returnedRange.fromTurn, 2);
  assert.match(quoted.text, /最终回答/);

  // The opt-out switch keeps the store silent.
  const quiet = new BridgeStore({ dialogueArchiveRoot: layout.archiveRoot, dialogueExport: false });
  const quietSession = quiet.createSession({ workspaceRoot: layout.wsA, clientId: 'agy' });
  assert.equal(quietSession.ok, true);
  quiet.appendMessage(quietSession.sessionId, { role: 'user', text: '不该落盘' });
  assert.equal(
    fs.existsSync(path.join(layout.archiveRoot, 'dsh', quietSession.sessionId, DIALOGUE_FILE)),
    false,
  );

  // A writer that cannot create its directory must never break the bridge:
  // the archive failure is swallowed by `appendMessage`.
  const blockedParent = path.join(layout.root, 'blocked-parent');
  fs.writeFileSync(blockedParent, 'not a directory', 'utf8');
  const brokenStore = new BridgeStore({
    dialogueArchiveRoot: path.join(blockedParent, 'archive'),
    dialogueExport: true,
  });
  const brokenSession = brokenStore.createSession({ workspaceRoot: layout.wsA, clientId: 'agy' });
  const appended = brokenStore.appendMessage(brokenSession.sessionId, { role: 'user', text: 'still fine' });
  assert.equal(appended.ok, true);
  assert.equal(typeof appended.seq, 'number');
});

// ---------------------------------------------------------------------------
// 7. POST /bridge/quote: legacy envelope + new dialogue path
// ---------------------------------------------------------------------------

test('POST /bridge/quote keeps the legacy response and serves view: "dialogue"', async () => {
  const sandbox = path.join(sandboxRoot, 'server');
  const wsA = path.join(sandbox, 'ws-a');
  const agyBrainRoot = path.join(sandbox, 'agy-brain');
  const archiveRoot = path.join(sandbox, 'archive');
  const discoveryDir = path.join(sandbox, 'discovery');
  for (const dir of [wsA, agyBrainRoot, archiveRoot]) fs.mkdirSync(dir, { recursive: true });

  const store = new BridgeStore({ dialogueArchiveRoot: archiveRoot, dialogueExport: true });
  const session = store.createSession({ workspaceRoot: wsA, clientId: 'agy', threadOrConvId: 'quote-7' });
  assert.equal(session.ok, true);
  store.appendMessage(session.sessionId, { role: 'user', text: 'legacy prompt' });
  store.appendMessage(session.sessionId, { role: 'assistant', text: 'legacy reply', meta: { final: true } });

  const agyId = 'srv-agy-session';
  const logs = path.join(agyBrainRoot, agyId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), agyTranscript('服务端问', '服务端答', wsA), 'utf8');

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir,
    allowedWorkspaces: [wsA],
    store,
    dialogueArchiveRoot: archiveRoot,
    agyBrainRoot,
    codexSessionsRoot: path.join(sandbox, 'codex-sessions'),
    dshSessionsRoot: path.join(sandbox, 'dsh-sessions'),
  });

  try {
    const client = readJson(path.join(discoveryDir, 'dsh-agy-client.json'));
    const auth = { authorization: `Bearer ${client.readSecret}` };
    const quoteUrl = `${server.url}/bridge/quote`;

    // --- Legacy body (v0.2 fields only) keeps its exact envelope.
    const legacy = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: session.sessionId, workspaceRoot: wsA },
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.ok, true);
    assert.equal(legacy.json.sessionId, session.sessionId);
    assert.ok(Array.isArray(legacy.json.messages), 'legacy messages must survive');
    assert.equal(legacy.json.messages.length, 2);
    assert.deepEqual(
      legacy.json.messages.map((message) => message.role),
      ['user', 'assistant'],
    );
    assert.equal(typeof legacy.json.lastSeq, 'number');
    assert.equal(typeof legacy.json.maxBytes, 'number');
    assert.equal(legacy.json.view, undefined, 'a legacy call must not gain a view field');

    // Legacy cross-workspace refusal is unchanged.
    const legacyDenied = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: session.sessionId, workspaceRoot: path.join(sandbox, 'other') },
    });
    assert.equal(legacyDenied.status, 400);
    assert.equal(legacyDenied.json.code, 'SESSION_WORKSPACE_MISMATCH');

    // --- New path: explicit view + provider over the same Session ID.
    const dialogue = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: agyId, provider: 'auto', view: 'dialogue', fromTurn: 1, toTurn: 2 },
    });
    assert.equal(dialogue.status, 200, dialogue.text);
    assert.equal(dialogue.json.ok, true);
    assert.equal(dialogue.json.provider, 'agy');
    assert.equal(dialogue.json.view, 'dialogue');
    assert.equal(dialogue.json.dialoguePath, path.join(archiveRoot, 'agy', agyId, DIALOGUE_FILE));
    assert.deepEqual(dialogue.json.returnedRange, { fromTurn: 1, toTurn: 2 });
    assert.match(dialogue.json.text, /服务端问/);
    assert.match(dialogue.json.text, /服务端答/);
    assert.equal(typeof dialogue.json.reused, 'boolean');

    // The DSH store session is readable through the same new path.
    const dshDialogue = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: session.sessionId, view: 'dialogue', turn: 2 },
    });
    assert.equal(dshDialogue.status, 200, dshDialogue.text);
    assert.equal(dshDialogue.json.ok, true);
    assert.equal(dshDialogue.json.provider, 'dsh');
    assert.match(dshDialogue.json.text, /legacy reply/);

    // Evidence view reads the raw transcript, still bounded.
    const evidence = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: agyId, view: 'evidence', turn: 1, maxChars: 300 },
    });
    assert.equal(evidence.status, 200, evidence.text);
    assert.equal(evidence.json.ok, true);
    assert.equal(evidence.json.view, 'evidence');
    assert.equal(evidence.json.turn, 1);

    // New-path failures carry distinct statuses instead of a generic 200.
    const missing = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: 'definitely-missing', view: 'dialogue' },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'SESSION_NOT_FOUND');

    const denied = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: agyId, view: 'dialogue', workspaceRoot: path.join(sandbox, 'ws-b') },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(denied.json.text, undefined);

    // A `view: "legacy"` request explicitly stays on the old path.
    const forcedLegacy = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: session.sessionId, workspaceRoot: wsA, view: 'legacy' },
    });
    assert.equal(forcedLegacy.status, 200);
    assert.equal(forcedLegacy.json.ok, true);
    assert.ok(Array.isArray(forcedLegacy.json.messages));
  } finally {
    if (typeof server.close === 'function') await server.close();
  }
});
