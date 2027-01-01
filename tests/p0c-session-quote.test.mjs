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
import { Transform } from 'node:stream';

import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';
import { issueCallerTicket } from '../dsh-plugin/lib/core/caller-ticket.mjs';
import { DIALOGUE_FILE, MANIFEST_FILE, readDialogueSlice } from '../dsh-plugin/lib/core/dialogue-exporter.mjs';
import {
  createSessionResolver,
  quoteSessionDialogue,
  quoteSessionDialogueAsync,
  resolveAgyBrainRoot,
  resolveSession,
} from '../dsh-plugin/lib/core/session-resolver.mjs';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..', 'dsh-plugin');
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p0c-session-quote-'));
let caseCounter = 0;

/** Environment keys this suite owns, restored in `after`. */
const ENV_KEYS = [
  'DSH_BRIDGE_ARCHIVE_DIR',
  'DSH_BRIDGE_AGY_HOME',
  'DSH_BRIDGE_CODEX_HOME',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS',
  'DSH_BRIDGE_ALLOWED_WORKSPACES',
  'DSH_BRIDGE_READONLY_WORKSPACES_FILE',
  'HOME',
  'USERPROFILE',
  'CODEX_HOME',
];
/** @type {Record<string, string|undefined>} */
const savedEnv = {};

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  // Belt and braces: even a bug must not reach a real home directory.
  const isolatedHome = path.join(sandboxRoot, 'home');
  fs.mkdirSync(isolatedHome, { recursive: true });
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  process.env.CODEX_HOME = path.join(isolatedHome, '.codex');
  process.env.DSH_BRIDGE_AGY_HOME = path.join(isolatedHome, '.gemini', 'antigravity');
  process.env.DSH_BRIDGE_CODEX_HOME = process.env.CODEX_HOME;
  process.env.DSH_BRIDGE_DSH_HOME = path.join(isolatedHome, '.dsh');
  delete process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
  delete process.env.DSH_BRIDGE_ALLOWED_WORKSPACES;
  delete process.env.DSH_BRIDGE_READONLY_WORKSPACES_FILE;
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

/**
 * Native-tier zstd mock: a Transform that forwards its input unchanged, so a
 * `.jsonl.zstd` fixture can hold plain text and still exercise the decoder
 * ladder without a real zstd frame.
 */
function passthroughZlib() {
  return {
    createZstdDecompress() {
      return new Transform({
        transform(chunk, encoding, callback) {
          callback(null, chunk);
        },
      });
    },
  };
}

/** A small but realistic AGY transcript (human + assistant + tool noise). */
function agyTranscript(prompt, reply, cwd = 'E:/repo/agy', { trusted = true } = {}) {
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
    // USER_EXPLICIT metadata alone cannot attest workspace membership.
    ...(trusted ? [{ role: 'system', content: '<cwd>' + cwd + '</cwd>' }] : []),
  ]);
}

/** Write `<brain>/<id>/.system_generated/logs/transcript_full.jsonl`. */
function writeAgySession(layout, sessionId, prompt, reply, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const logs = path.join(layout.agyBrainRoot, sessionId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const file = path.join(logs, opts.fileName || 'transcript_full.jsonl');
  fs.writeFileSync(file, agyTranscript(prompt, reply, opts.cwd, opts), 'utf8');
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

/** Compare two workspace roots after canonical/case/separator normalization. */
function samePath(left, right) {
  const real = (value) => {
    const text = String(value ?? '').trim();
    if (!text) return '';
    try {
      return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(text) : fs.realpathSync(text);
    } catch {
      return text;
    }
  };
  const norm = (value) =>
    real(value)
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

test('auto resolves AGY, Codex and DSH sessions and returns a dialogue slice with the reuse flag', async () => {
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
  // The live archive write is queued now, so drain it before reading it back.
  await store.flushDialogueExports();

  // --- AGY: resolved from the transcript path, never from the UUID shape
  const agyResolved = await resolveSession({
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
  assert.equal(samePath(agyResolved.workspaceRoot, 'E:/repo/agy'), true);

  const agyQuote = await resolver.quoteSessionDialogue({ sessionId: agyId, view: 'dialogue' });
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
  const agyAgain = await resolver.quoteSessionDialogue({ sessionId: agyId, view: 'dialogue' });
  assert.equal(agyAgain.ok, true);
  assert.equal(agyAgain.reused, true);

  // --- Codex: found by the bounded rollout scan
  const codexResolved = await resolver.resolveSession({ sessionId: codexId });
  assert.equal(codexResolved.ok, true);
  assert.equal(codexResolved.provider, 'codex');
  assert.equal(codexResolved.sourcePath, codexFile);

  const codexQuote = await resolver.quoteSessionDialogue({ sessionId: codexId });
  assert.equal(codexQuote.ok, true, JSON.stringify(codexQuote));
  assert.equal(codexQuote.provider, 'codex');
  assert.match(codexQuote.text, /## User · 1/);
  assert.match(codexQuote.text, /run the tests/);
  assert.match(codexQuote.text, /All tests passed\./);
  // The Codex host injection is never a human turn.
  assert.equal(codexQuote.text.includes('<environment_context>'), false);

  // --- DSH: the live bridge store wins over its own session root
  const dshQuote = await resolver.quoteSessionDialogue({ sessionId: created.sessionId });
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
  const missing = await resolver.resolveSession({ sessionId: 'no-such-session' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'SESSION_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// 2. Two hosts owning one id is a hard error
// ---------------------------------------------------------------------------

test('the same id on two hosts returns AMBIGUOUS_SESSION_ID with candidates', async () => {
  const layout = newLayout('ambiguous');
  const resolver = resolverFor(layout);
  const sharedId = 'shared-session-id';

  writeAgySession(layout, sharedId, 'agy question', 'agy answer');
  writeCodexSession(layout, sharedId, 'codex question', 'codex answer');

  const resolved = await resolver.resolveSession({ sessionId: sharedId });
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
  const quoted = await resolver.quoteSessionDialogue({ sessionId: sharedId, view: 'dialogue' });
  assert.equal(quoted.ok, false);
  assert.equal(quoted.code, 'AMBIGUOUS_SESSION_ID');

  // An explicit provider is the documented escape hatch.
  const explicit = await resolver.quoteSessionDialogue({ sessionId: sharedId, provider: 'agy' });
  assert.equal(explicit.ok, true, JSON.stringify(explicit));
  assert.equal(explicit.provider, 'agy');
  assert.match(explicit.text, /agy question/);
  assert.equal(explicit.text.includes('codex question'), false);
});

// ---------------------------------------------------------------------------
// 3. Cross-workspace reads are refused
// ---------------------------------------------------------------------------

test('a session outside the allowed workspaces returns WORKSPACE_SCOPE_DENIED', async () => {
  const layout = newLayout('scope');
  const resolver = resolverFor(layout);
  const sessionId = 'sess-scope-1';

  writeAgySession(layout, sessionId, 'scoped prompt', 'scoped reply', { cwd: layout.wsA });
  // Archive it with an owning workspace first (manifest carries workspaceRoot).
  const archived = await resolver.quoteSessionDialogue({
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
  const allowed = await resolver.quoteSessionDialogue({
    sessionId,
    allowedWorkspaces: [sameRootDifferentSpelling],
  });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));

  // Another workspace: hard refusal, and the text never leaks.
  const denied = await resolver.quoteSessionDialogue({ sessionId, allowedWorkspaces: [layout.wsB] });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(denied.provider, 'agy');
  assert.equal(samePath(denied.sessionWorkspaceRoot, layout.wsA), true);
  assert.equal(denied.text, undefined, 'a denied quote returns no transcript text');
  assert.equal(JSON.stringify(denied).includes('scoped prompt'), false);

  // A caller-asserted workspace that contradicts the session is denied as well.
  const claimed = await resolver.resolveSession({ sessionId, workspaceRoot: layout.wsB });
  assert.equal(claimed.ok, false);
  assert.equal(claimed.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(claimed.reason, 'CLAIMED_MISMATCH');
});

// ---------------------------------------------------------------------------
// 4. dialogue slices by turn; evidence re-reads one turn
// ---------------------------------------------------------------------------

test('view: "dialogue" slices by fromTurn/toTurn and view: "evidence" reads one turn', async () => {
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

  const first = await resolver.quoteSessionDialogue({ sessionId, fromTurn: 1, toTurn: 1 });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.turnCount, 4);
  assert.deepEqual(first.returnedRange, { fromTurn: 1, toTurn: 1 });
  assert.match(first.text, /第一轮问题/);
  assert.equal(first.text.includes('第二轮回答'), false);
  assert.equal(first.truncated, false);

  const second = await resolver.quoteSessionDialogue({ sessionId, fromTurn: 3, toTurn: 4 });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(second.returnedRange, { fromTurn: 3, toTurn: 4 });
  assert.match(second.text, /第二轮问题/);
  assert.match(second.text, /第二轮回答/);
  assert.equal(second.text.includes('第一轮问题'), false);

  // A single-turn request returns exactly that turn.
  const single = await resolver.quoteSessionDialogue({ sessionId, turn: 2 });
  assert.equal(single.ok, true, JSON.stringify(single));
  assert.deepEqual(single.returnedRange, { fromTurn: 2, toTurn: 2 });

  // A budget too small reports truncation instead of silently enlarging.
  const bounded = await resolver.quoteSessionDialogue({ sessionId, turn: 2, maxChars: 20 });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.text.length, 20);

  // ...and it carries the exporter's resume point, untouched.
  const directSlice = readDialogueSlice({
    dialoguePath: bounded.dialoguePath,
    manifest: readJson(bounded.manifestPath),
    turn: 2,
    maxChars: 20,
  });
  assert.equal(directSlice.ok, true);
  assert.equal(directSlice.truncated, true);
  assert.equal(bounded.nextLine, directSlice.nextLine);
  assert.equal(bounded.nextTurn, directSlice.nextTurn);
  assert.equal(Number.isInteger(bounded.nextLine), true, JSON.stringify(bounded));
  // One turn was asked for and cut: that same turn is named again, never
  // `returnedRange.toTurn + 1`.
  assert.equal(bounded.nextTurn, 2);

  // The whole turn, for a lossless continuation check.
  const wholeTurn = await resolver.quoteSessionDialogue({ sessionId, turn: 2, maxChars: 100_000 });
  assert.equal(wholeTurn.ok, true);
  assert.equal(wholeTurn.truncated, false);
  assert.equal('nextLine' in wholeTurn, false);
  assert.equal('nextTurn' in wholeTurn, false);

  const boundedDocLines = fs.readFileSync(bounded.dialoguePath, 'utf8').split('\n');
  const boundedEndLine = bounded.turns[bounded.turns.length - 1].endLine;
  const boundedResume = `${boundedDocLines.slice(bounded.nextLine - 1, boundedEndLine).join('\n')}\n`;
  const boundedTail = wholeTurn.text.slice(bounded.text.length);
  assert.ok(boundedResume.endsWith(boundedTail), 'the unreturned tail must survive from nextLine');
  assert.ok(
    boundedResume.length - boundedTail.length <= boundedDocLines[bounded.nextLine - 1].length + 1,
    'a resume re-reads at most the partially returned line',
  );

  // A wide range that is cut early must name the cut turn, never `toTurn + 1`.
  const wideRange = await resolver.quoteSessionDialogue({ sessionId, fromTurn: 1, toTurn: 4, maxChars: 20 });
  assert.equal(wideRange.ok, true);
  assert.deepEqual(wideRange.returnedRange, { fromTurn: 1, toTurn: 4 });
  assert.equal(wideRange.truncated, true);
  assert.ok(wideRange.nextTurn >= 1, JSON.stringify(wideRange));
  assert.ok(
    wideRange.nextTurn <= wideRange.returnedRange.toTurn,
    'nextTurn must be a turn that was not returned in full, never toTurn + 1',
  );
  assert.ok(wideRange.nextLine >= 1, JSON.stringify(wideRange));

  // Out-of-range turn is a named failure, never an empty success.
  const outOfRange = await resolver.quoteSessionDialogue({ sessionId, turn: 99 });
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.code, 'TURN_NOT_FOUND');

  // Evidence: one turn resolves to the tool traffic around it, bounded.
  const evidence = await resolver.quoteSessionDialogue({ sessionId, view: 'evidence', turn: 1, maxChars: 400 });
  assert.equal(evidence.ok, true, JSON.stringify(evidence));
  assert.equal(evidence.view, 'evidence');
  assert.equal(evidence.turn, 1);
  assert.equal(evidence.totalTurns, 4);
  assert.ok(Array.isArray(evidence.evidence), 'evidence must be a list');
  assert.equal(typeof evidence.window.fromLine, 'number');
  assert.ok(evidence.text.length <= 400);

  const missingEvidence = await resolver.quoteSessionDialogue({ sessionId, view: 'evidence', turn: 99 });
  assert.equal(missingEvidence.ok, false);
  assert.equal(missingEvidence.code, 'TURN_NOT_FOUND');

  const badView = await resolver.quoteSessionDialogue({ sessionId, view: 'nope' });
  assert.equal(badView.ok, false);
  assert.equal(badView.code, 'INVALID_VIEW');
});

// ---------------------------------------------------------------------------
// 5. Provider trimming: no Codex lookup, no driver dependency
// ---------------------------------------------------------------------------

test('createSessionResolver({ providers: ["dsh", "agy"] }) never touches Codex', async () => {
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
  const autoMiss = await dual.resolveSession({ sessionId: codexOnlyId });
  assert.equal(autoMiss.ok, false);
  assert.equal(autoMiss.code, 'SESSION_NOT_FOUND');

  // Even an explicit request is refused rather than silently widened.
  const disabled = await dual.resolveSession({ sessionId: codexOnlyId, provider: 'codex' });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'PROVIDER_DISABLED');

  // The same id is reachable through the three-provider resolver, proving the
  // file is fine and only the trim removed it.
  const full = resolverFor(layout);
  const fullHit = await full.resolveSession({ sessionId: codexOnlyId });
  assert.equal(fullHit.ok, true);
  assert.equal(fullHit.provider, 'codex');

  // DSH + AGY still work on the trimmed resolver.
  const agyId = 'agy-trim-1';
  writeAgySession(layout, agyId, 'trimmed agy', 'trimmed agy reply');
  const agyHit = await dual.quoteSessionDialogue({ sessionId: agyId });
  assert.equal(agyHit.ok, true, JSON.stringify(agyHit));
  assert.equal(agyHit.provider, 'agy');

  // Zero `lib/drivers/*` dependency: the module source must not reach for one.
  const source = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'dsh-plugin', 'lib', 'core', 'session-resolver.mjs'),
    'utf8',
  );
  const imported = [...new Set([...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]))].sort();
  assert.deepEqual(imported, [
    './dialogue-exporter.mjs',
    './dialogue-provider-registry.mjs',
    './dialogue-source-reader.mjs',
    './dialogue-workspace-policy.mjs',
    'node:fs',
    'node:os',
    'node:path',
  ]);
  assert.equal(/node:child_process/.test(source), false);
});

// ---------------------------------------------------------------------------
// 6. BridgeStore mirrors terminal messages into dialogue.md
// ---------------------------------------------------------------------------

test('BridgeStore writes every terminal turn to dialogue.md as it happens', async () => {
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

  await store.flushDialogueExports();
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
  await store.flushDialogueExports();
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
  const quoted = await resolver.quoteSessionDialogue({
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
  await store.flushDialogueExports();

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

    // Cross-workspace refusal is a workspace-boundary denial: HTTP 403 + code.
    const legacyDenied = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: session.sessionId, workspaceRoot: path.join(sandbox, 'other') },
    });
    assert.equal(legacyDenied.status, 403, legacyDenied.text);
    assert.equal(legacyDenied.json.ok, false);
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
    // Nothing was cut, so no resume point is advertised at all.
    assert.equal('nextLine' in dialogue.json, false, JSON.stringify(dialogue.json));
    assert.equal('nextTurn' in dialogue.json, false, JSON.stringify(dialogue.json));

    const latest = await requestJson(quoteUrl, {
      method: 'POST', headers: auth,
      body: { sessionId: agyId, provider: 'agy', view: 'dialogue', lastTurns: 1 },
    });
    assert.equal(latest.status, 200, latest.text);
    assert.deepEqual(latest.json.returnedRange, { fromTurn: 2, toTurn: 2 });
    assert.match(latest.json.text, /服务端答/);
    assert.doesNotMatch(latest.json.text, /服务端问/);

    // A truncated dialogue answer carries the resume point over HTTP too.
    const truncatedDialogue = await requestJson(quoteUrl, {
      method: 'POST',
      headers: auth,
      body: { sessionId: agyId, view: 'dialogue', fromTurn: 1, toTurn: 2, maxChars: 12 },
    });
    assert.equal(truncatedDialogue.status, 200, truncatedDialogue.text);
    assert.equal(truncatedDialogue.json.ok, true);
    assert.equal(truncatedDialogue.json.truncated, true);
    assert.equal(truncatedDialogue.json.text.length, 12);
    const httpDirectSlice = readDialogueSlice({
      dialoguePath: truncatedDialogue.json.dialoguePath,
      manifest: readJson(
        path.join(path.dirname(truncatedDialogue.json.dialoguePath), MANIFEST_FILE),
      ),
      fromTurn: 1,
      toTurn: 2,
      maxChars: 12,
    });
    assert.equal(httpDirectSlice.ok, true);
    assert.equal(truncatedDialogue.json.nextLine, httpDirectSlice.nextLine);
    assert.equal(truncatedDialogue.json.nextTurn, httpDirectSlice.nextTurn);
    assert.equal(Number.isInteger(truncatedDialogue.json.nextLine), true, truncatedDialogue.text);
    assert.equal(Number.isInteger(truncatedDialogue.json.nextTurn), true, truncatedDialogue.text);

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

// ---------------------------------------------------------------------------
// 7b. Cross-workspace quote grant: host confirmation, once / workspace modes
// ---------------------------------------------------------------------------

test('cold dialogue quote rechecks every root with DSH and never registers an exec root', async (t) => {
  const layout = newLayout('quote-cold');
  writeAgySession(layout, 'cold-a', 'question A', 'answer A', { cwd: layout.wsA });
  const mixed = writeAgySession(layout, 'cold-mixed', 'first', 'first reply', { cwd: layout.wsA });
  fs.appendFileSync(mixed, agyTranscript('second', 'second reply', layout.wsB));
  const incomplete = writeAgySession(layout, 'cold-incomplete', 'partial', 'private', { cwd: layout.wsA });
  fs.appendFileSync(incomplete, '{"partial":');
  writeAgySession(layout, 'cold-untrusted', 'untrusted', 'private', { cwd: layout.wsA, trusted: false });
  const codexId = '019ff1aa-1a2b-7c3d-8e4f-000000000003';
  const rollout = writeCodexSession(layout, codexId, 'question', 'reply');
  fs.writeFileSync(rollout, jsonl([{ type: 'session_meta', payload: { cwd: layout.wsA } }]) +
    codexRollout('question', 'reply').replace(/<environment_context>.*?<\/environment_context>/, ''));
  fs.writeFileSync(path.join(layout.dshSessionsRoot, 'cold-dsh.jsonl'), jsonl([
    { cwd: layout.wsA, role: 'user', text: 'question' }, { role: 'assistant', text: 'reply' },
  ]));
  const known = new Set();
  const server = await startUnifiedBridgeServer({
    port: 0, discoveryDir: path.join(layout.root, 'discovery'),
    dialogueArchiveRoot: layout.archiveRoot, agyBrainRoot: layout.agyBrainRoot,
    codexSessionsRoot: layout.codexSessionsRoot, dshSessionsRoot: layout.dshSessionsRoot,
    hostAdapter: { async ensureWorkspace(root, options) {
      const registered = [...known].find((candidate) => samePath(candidate, root));
      return {
        ok: true, workspaceRoot: registered || root,
        source: registered && !options.autoRegister && options.awaitRegistry ? 'host' : 'store',
      };
    } },
  });
  t.after(() => server.close());
  const quote = (sessionId, extra = {}) => requestJson(server.url + '/bridge/quote', {
    method: 'POST', headers: { authorization: 'Bearer ' + server.clients.codex.readSecret },
    body: { sessionId, view: 'dialogue', provider: 'agy', ...extra },
  });
  const outside = await quote('cold-a', { workspaceRoot: layout.wsA, registeredRoots: [layout.wsA] });
  assert.equal(outside.status, 403, outside.text);
  assert.doesNotMatch(outside.text, /answer A/);
  known.add(layout.wsA);
  const hit = await quote('cold-a');
  assert.equal(hit.status, 200, hit.text);
  assert.match(hit.json.text, /answer A/);
  assert.equal((await quote('cold-a', { workspaceRoot: layout.wsB })).status, 403);
  const partial = await quote('cold-mixed');
  assert.equal(partial.status, 403, partial.text);
  assert.doesNotMatch(partial.text, /second reply/);
  known.add(layout.wsB);
  const both = await quote('cold-mixed');
  assert.equal(both.status, 200, both.text);
  assert.equal((await quote('cold-incomplete')).status, 403);
  assert.equal((await quote('cold-untrusted')).status, 403);
  assert.equal((await quote('cold-untrusted', { workspaceRoot: layout.wsA })).status, 403);
  for (const [provider, sessionId] of [['codex', codexId], ['dsh', 'cold-dsh']]) {
    assert.equal((await quote(sessionId, { provider })).status, 403);
    const legacy = await quote(sessionId, { provider, workspaceRoot: layout.wsA });
    assert.equal(legacy.status, 200, legacy.text);
  }
  known.clear();
  assert.equal((await quote('cold-a')).status, 403);
  assert.deepEqual(server.workspacePolicy.listExecRoots(), []);
  assert.equal(server.store.hasWorkspace(layout.wsA), false);
});

test('POST /bridge/quote requires host-confirmed challenge; once and workspace modes only widen dialogue, never exec', async () => {
  const layout = newLayout('quote-grant');
  const wsC = path.join(layout.root, 'ws-c');
  fs.mkdirSync(wsC, { recursive: true });
  const discoveryDir = path.join(layout.root, 'discovery');
  const hostSecret = 'p0c-host-confirmation-secret';

  const store = new BridgeStore({ dialogueArchiveRoot: layout.archiveRoot, dialogueExport: true });
  const agyB = 'srv-grant-agy-b';
  const agyC = 'srv-grant-agy-c';
  writeAgySession(layout, agyB, '跨区B问题', '跨区B回答', { cwd: layout.wsB });
  writeAgySession(layout, agyC, '跨区C问题', '跨区C回答', { cwd: wsC });

  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir,
    allowedWorkspaces: [layout.wsA],
    hostConfirmationSecret: hostSecret,
    store,
    dialogueArchiveRoot: layout.archiveRoot,
    agyBrainRoot: layout.agyBrainRoot,
    codexSessionsRoot: layout.codexSessionsRoot,
    dshSessionsRoot: layout.dshSessionsRoot,
  });

  try {
    const client = readJson(path.join(discoveryDir, 'dsh-agy-client.json'));
    const auth = { authorization: `Bearer ${client.readSecret}` };
    const quoteUrl = `${server.url}/bridge/quote`;
    const confirmUrl = `${server.url}/v1/workspace/challenge/confirm`;
    const callerSessionId = 'p0c-grant-caller';
    const bodyB = { sessionId: agyB, provider: 'auto', view: 'dialogue', callerSessionId };

    // (a) Cross-workspace refusal issues a host challenge, never a redeemable token.
    const denied = await requestJson(quoteUrl, { method: 'POST', headers: auth, body: bodyB });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.ok, false);
    assert.equal(denied.json.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(denied.json.sessionWorkspaceRoot, undefined);
    assert.equal(JSON.stringify(denied.json).includes(JSON.stringify(layout.wsB).slice(1, -1)), false);
    assert.equal(denied.json.actionRequired, 'CONFIRM_IN_HOST_UI');
    assert.deepEqual(denied.json.grantModes, ['once', 'workspace']);
    assert.equal(typeof denied.json.challengeId, 'string');
    assert.ok(denied.json.challengeId.length > 8);
    assert.equal(denied.json.grantToken, undefined, 'the model must never receive a redeemable grantToken');
    assert.match(String(denied.json.hint), /host UI/i);

    // The model cannot redeem the challenge through quote fields either.
    for (const field of ['grantToken', 'challengeId', 'confirmationId']) {
      const redeem = await requestJson(quoteUrl, {
        method: 'POST',
        headers: auth,
        body: { ...bodyB, [field]: denied.json.challengeId },
      });
      assert.equal(redeem.status, 403, `${field}: ${redeem.text}`);
      assert.equal(redeem.json.code, 'QUOTE_GRANT_INVALID');
    }

    // Model/client secrets are not the trusted host channel.
    const untrusted = await requestJson(confirmUrl, {
      method: 'POST',
      headers: auth,
      body: { challengeId: denied.json.challengeId, decision: 'allow', grantMode: 'workspace' },
    });
    assert.equal(untrusted.status, 403, untrusted.text);
    assert.equal(untrusted.json.code, 'CHALLENGE_UNTRUSTED_CHANNEL');

    // (b) once: host confirmation grants only this caller/session dialogue view.
    const onceConfirm = await requestJson(confirmUrl, {
      method: 'POST',
      headers: { 'x-bridge-host-secret': hostSecret },
      body: { challengeId: denied.json.challengeId, decision: 'allow', grantMode: 'once' },
    });
    assert.equal(onceConfirm.status, 200, onceConfirm.text);
    assert.equal(onceConfirm.json.ok, true);
    assert.equal(onceConfirm.json.grantMode, 'once');
    assert.equal(onceConfirm.json.permission, 'dialogue');

    const onceTicket = issueCallerTicket({
      hookSecret: client.hookSecret,
      bootId: client.bootId,
      callerSessionId,
      toolName: 'dsh_quote_session',
    });
    const once = await requestJson(quoteUrl, {
      method: 'POST',
      headers: { ...auth, 'x-bridge-caller-ticket': onceTicket },
      body: bodyB,
    });
    assert.equal(once.status, 200, once.text);
    assert.equal(once.json.ok, true);
    assert.match(once.json.text, /跨区B问题/);
    assert.equal(store.hasWorkspace(layout.wsB), false, 'once must not widen the registry');
    assert.equal(
      server.workspacePolicy.listExecRoots().some((root) => samePath(root, layout.wsB)),
      false,
      'once must never write execRoots',
    );

    const replay = await requestJson(confirmUrl, {
      method: 'POST',
      headers: { 'x-bridge-host-secret': hostSecret },
      body: { challengeId: denied.json.challengeId, decision: 'allow', grantMode: 'once' },
    });
    assert.equal(replay.status, 403, replay.text);

    // (c) workspace: host confirmation adds only a dialogue root, never exec.
    const bodyC = { sessionId: agyC, provider: 'auto', view: 'dialogue', callerSessionId };
    const deniedC = await requestJson(quoteUrl, { method: 'POST', headers: auth, body: bodyC });
    assert.equal(deniedC.status, 403, deniedC.text);
    assert.equal(deniedC.json.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(typeof deniedC.json.challengeId, 'string');
    assert.equal(deniedC.json.grantToken, undefined);

    const workspaceConfirm = await requestJson(confirmUrl, {
      method: 'POST',
      headers: { 'x-bridge-host-secret': hostSecret },
      body: { challengeId: deniedC.json.challengeId, decision: 'allow', grantMode: 'workspace' },
    });
    assert.equal(workspaceConfirm.status, 200, workspaceConfirm.text);
    assert.equal(workspaceConfirm.json.ok, true);
    assert.equal(workspaceConfirm.json.grantMode, 'workspace');
    assert.equal(workspaceConfirm.json.dialogueRoot, true);

    assert.equal(
      server.workspacePolicy.listDialogueRoots().some((root) => samePath(root, wsC)),
      true,
      'workspace grant must add the root to dialogueRoots',
    );
    assert.equal(
      server.workspacePolicy.listExecRoots().some((root) => samePath(root, wsC)),
      false,
      'workspace grant must never add the root to execRoots',
    );
    assert.equal(store.hasWorkspace(wsC), false, 'dialogue root must not enter the exec workspace set');
    assert.equal(
      store.listDialogueRoots().some((root) => samePath(root, wsC)),
      true,
      'workspace grant must persist as dialogue-only',
    );

    const tokenless = await requestJson(quoteUrl, { method: 'POST', headers: auth, body: bodyC });
    assert.equal(tokenless.status, 200, tokenless.text);
    assert.equal(tokenless.json.ok, true);
    assert.match(tokenless.json.text, /跨区C回答/);
  } finally {
    if (typeof server.close === 'function') await server.close();
  }
});

test('POST /bridge/quote honours DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS from the environment', async () => {
  const layout = newLayout('quote-env-roots');
  const docsRoot = path.join(layout.root, 'docs-root');
  fs.mkdirSync(docsRoot, { recursive: true });
  const discoveryDir = path.join(layout.root, 'discovery');
  const agyId = 'srv-env-roots-agy';
  writeAgySession(layout, agyId, '白名单问题', '白名单回答', { cwd: docsRoot });

  const store = new BridgeStore({ dialogueArchiveRoot: layout.archiveRoot, dialogueExport: true });
  const server = await startUnifiedBridgeServer({
    pluginRoot: PLUGIN_ROOT,
    port: 0,
    discoveryDir,
    allowedWorkspaces: [layout.wsA],
    store,
    dialogueArchiveRoot: layout.archiveRoot,
    agyBrainRoot: layout.agyBrainRoot,
    codexSessionsRoot: layout.codexSessionsRoot,
    dshSessionsRoot: layout.dshSessionsRoot,
  });
  const saved = process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
  process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS = docsRoot;
  try {
    const client = readJson(path.join(discoveryDir, 'dsh-agy-client.json'));
    const auth = { authorization: `Bearer ${client.readSecret}` };
    const quoted = await requestJson(`${server.url}/bridge/quote`, {
      method: 'POST',
      headers: auth,
      body: { sessionId: agyId, provider: 'auto', view: 'dialogue' },
    });
    assert.equal(quoted.status, 200, quoted.text);
    assert.equal(quoted.json.ok, true);
    assert.match(quoted.json.text, /白名单问题/);
  } finally {
    if (saved === undefined) delete process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
    else process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS = saved;
    if (typeof server.close === 'function') await server.close();
  }
});

// ---------------------------------------------------------------------------
// 8. One async pipeline: main entry === `*Async` alias
// ---------------------------------------------------------------------------

test('quoteSessionDialogue and quoteSessionDialogueAsync are the same pipeline', async () => {
  const layout = newLayout('async');
  const resolver = resolverFor(layout);
  const agyId = 'async-agy-1';
  writeAgySession(layout, agyId, '统一问题', '统一回答');

  // The alias is the very same function, not a parallel implementation.
  assert.equal(quoteSessionDialogueAsync, quoteSessionDialogue);
  assert.equal(resolver.quoteSessionDialogueAsync, resolver.quoteSessionDialogue);

  const mainQuote = await resolver.quoteSessionDialogue({ sessionId: agyId, view: 'dialogue' });
  assert.equal(mainQuote.ok, true, JSON.stringify(mainQuote));
  assert.equal(mainQuote.provider, 'agy');
  assert.equal(mainQuote.view, 'dialogue');
  assert.equal(mainQuote.sourceFormat, 'jsonl');

  const aliasQuote = await resolver.quoteSessionDialogueAsync({ sessionId: agyId, view: 'dialogue' });
  assert.equal(aliasQuote.ok, true, JSON.stringify(aliasQuote));
  assert.equal(aliasQuote.text, mainQuote.text, 'the alias returns the same transcript');
  assert.deepEqual(aliasQuote.returnedRange, mainQuote.returnedRange);
  assert.equal(aliasQuote.dialoguePath, mainQuote.dialoguePath);
  assert.equal(aliasQuote.reused, true, 'the second read reuses the archive');

  // Module-level entry points are async too, and agree with the instance ones.
  const moduleQuote = await quoteSessionDialogue({
    sessionId: agyId,
    archiveRoot: layout.archiveRoot,
    agyBrainRoot: layout.agyBrainRoot,
    codexSessionsRoot: layout.codexSessionsRoot,
    dshSessionsRoot: layout.dshSessionsRoot,
  });
  assert.equal(moduleQuote.ok, true, JSON.stringify(moduleQuote));
  assert.equal(moduleQuote.text, mainQuote.text);

  const moduleResolved = await resolveSession({
    sessionId: agyId,
    archiveRoot: layout.archiveRoot,
    agyBrainRoot: layout.agyBrainRoot,
    codexSessionsRoot: layout.codexSessionsRoot,
    dshSessionsRoot: layout.dshSessionsRoot,
  });
  assert.equal(moduleResolved.ok, true);
  assert.equal(moduleResolved.provider, 'agy');
  assert.equal(typeof moduleResolved.then, 'undefined', 'await already unwrapped the promise');

  // Evidence reads the same decoded text on the shared pipeline.
  const evidence = await resolver.quoteSessionDialogue({
    sessionId: agyId,
    view: 'evidence',
    turn: 1,
    maxChars: 400,
  });
  assert.equal(evidence.ok, true, JSON.stringify(evidence));
  assert.equal(evidence.view, 'evidence');
  assert.equal(evidence.turn, 1);
  assert.ok(evidence.text.length <= 400);

  // Ambiguity stays a hard error on the unified pipeline.
  const sharedId = '019ff1aa-1a2b-7c3d-8e4f-0000000000aa';
  writeAgySession(layout, sharedId, 'agy side', 'agy side reply');
  writeCodexSession(layout, sharedId, 'codex side', 'codex side reply');

  const ambiguous = await resolver.resolveSession({ sessionId: sharedId });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'AMBIGUOUS_SESSION_ID');
  assert.deepEqual(
    ambiguous.candidates.map((candidate) => candidate.provider).sort(),
    ['agy', 'codex'],
  );

  const quotedAmbiguous = await resolver.quoteSessionDialogue({ sessionId: sharedId });
  assert.equal(quotedAmbiguous.ok, false);
  assert.equal(quotedAmbiguous.code, 'AMBIGUOUS_SESSION_ID');

  // An explicit provider is still the documented escape hatch.
  const explicitQuote = await resolver.quoteSessionDialogue({ sessionId: sharedId, provider: 'agy' });
  assert.equal(explicitQuote.ok, true, JSON.stringify(explicitQuote));
  assert.equal(explicitQuote.provider, 'agy');
  assert.match(explicitQuote.text, /agy side/);

  // Cross-workspace refusal keeps its exact code.
  const scoped = await resolver.quoteSessionDialogue({
    sessionId: agyId,
    allowedWorkspaces: [layout.wsB],
  });
  assert.equal(scoped.ok, false);
  assert.equal(scoped.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(scoped.text, undefined);
});

// ---------------------------------------------------------------------------
// 9. Workspace policy: allow-list root opens, everything else is refused
// ---------------------------------------------------------------------------

test('scope: "allowed" honours DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS and refuses everything else', async () => {
  const layout = newLayout('policy');
  const resolver = resolverFor(layout);
  const docsRoot = path.join(layout.root, 'docs-repo');
  fs.mkdirSync(docsRoot, { recursive: true });

  const allowedId = 'sess-policy-allowed';
  writeAgySession(layout, allowedId, '文档仓里的问题', '文档仓里的回答', { cwd: docsRoot });
  const outsiderId = 'sess-policy-outsider';
  writeAgySession(layout, outsiderId, '别处的问题', '别处的回答', { cwd: layout.wsA });

  const saved = process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
  process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS = docsRoot;
  try {
    // A separate documentation repo is readable once it is on the allow list.
    const allowed = await resolver.quoteSessionDialogue({ sessionId: allowedId, scope: 'allowed' });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.policy.scope, 'allowed');
    assert.equal(allowed.policy.code, 'OK');
    assert.match(allowed.text, /文档仓里的问题/);

    // Any other workspace is refused with the one authorization code.
    const denied = await resolver.quoteSessionDialogue({ sessionId: outsiderId, scope: 'allowed' });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(denied.policyCode, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(denied.text, undefined, 'a refused quote returns no transcript text');
    assert.equal(JSON.stringify(denied).includes('别处的问题'), false);

    // `scope: "all"` needs both halves; one half is a refusal, never a widening.
    const halfScope = await resolver.resolveSession({
      sessionId: allowedId,
      scope: 'all',
      allowAllEnabled: true,
    });
    assert.equal(halfScope.ok, false);
    assert.equal(halfScope.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(halfScope.policyCode, 'WORKSPACE_SCOPE_ALL_DENIED');
    assert.equal(halfScope.reason, 'ALL_SCOPE_DENIED');

    const fullScope = await resolver.resolveSession({
      sessionId: outsiderId,
      scope: 'all',
      allowAllEnabled: true,
      callerAllowAll: true,
    });
    assert.equal(fullScope.ok, true, JSON.stringify(fullScope));
    assert.equal(fullScope.policy.allowAll, true);

    // An unknown scope is a named failure, not a silent default.
    const badScope = await resolver.resolveSession({ sessionId: allowedId, scope: 'everything' });
    assert.equal(badScope.ok, false);
    assert.equal(badScope.code, 'INVALID_SCOPE');

    // An explicit `allowRoots` list wins over the environment.
    const explicit = await resolver.resolveSession({
      sessionId: outsiderId,
      scope: 'allowed',
      allowRoots: [layout.wsA],
    });
    assert.equal(explicit.ok, true, JSON.stringify(explicit));

    // `callerRoots` can only narrow what the service already allows.
    const narrowed = await resolver.resolveSession({
      sessionId: allowedId,
      scope: 'allowed',
      callerRoots: [layout.wsB],
    });
    assert.equal(narrowed.ok, false);
    assert.equal(narrowed.code, 'WORKSPACE_SCOPE_DENIED');

    // Calls that name no policy option keep the historical contract, even with
    // the allow list set.
    const legacy = await resolver.quoteSessionDialogue({ sessionId: outsiderId });
    assert.equal(legacy.ok, true, JSON.stringify(legacy));
    assert.equal(legacy.policy, undefined);
  } finally {
    if (saved === undefined) delete process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS;
    else process.env.DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS = saved;
  }
});

// ---------------------------------------------------------------------------
// 10. `.jsonl.zstd` sources: one reader, explicit degradation
// ---------------------------------------------------------------------------

test('.jsonl.zstd sources go through the shared reader and degrade loudly', async () => {
  const layout = newLayout('zstd');
  const sessionsRoot = path.join(layout.root, 'dsh-home', 'sessions');
  const sessionId = 'sess-zstd-1';
  const sessionDir = path.join(sessionsRoot, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });

  // A native-tier decoder mock forwards bytes unchanged, so the fixture can
  // hold the plain payload while still taking the zstd code path.
  const payload = JSON.stringify([
    { role: 'user', content: '压缩会话的问题' },
    { role: 'assistant', content: '压缩会话的回答' },
  ]);
  const zstdPath = path.join(sessionDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(zstdPath, payload, 'utf8');

  const resolver = createSessionResolver({
    providers: ['dsh'],
    archiveRoot: layout.archiveRoot,
    dshSessionsRoot: sessionsRoot,
  });

  // 1. No decoder at all -> degraded with a stable reason code, never an
  //    empty-but-successful session, straight through the main entry.
  const degraded = await resolver.quoteSessionDialogue({
    sessionId,
    provider: 'dsh',
    zstd: { disableNative: true, disableCli: true },
  });
  assert.equal(degraded.ok, false, JSON.stringify(degraded));
  assert.equal(degraded.code, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(degraded.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.retryable, true);
  assert.equal(degraded.text, undefined);
  assert.equal(degraded.turnCount, undefined);
  assert.equal(typeof degraded.dialoguePath, 'string');

  // 2. The `*Async` alias answers with the very same envelope.
  const degradedAlias = await resolver.quoteSessionDialogueAsync({
    sessionId,
    provider: 'dsh',
    zstd: { disableNative: true, disableCli: true },
  });
  assert.deepEqual(degradedAlias, degraded, 'the alias and the main entry agree');

  // 3. With a decoder injected the same file decodes through the one pipeline.
  const decoded = await resolver.quoteSessionDialogue({
    sessionId,
    provider: 'dsh',
    zstd: { zlibModule: passthroughZlib(), disableCli: true },
  });
  assert.equal(decoded.ok, true, JSON.stringify(decoded));
  assert.equal(decoded.provider, 'dsh');
  assert.equal(decoded.view, 'dialogue');
  assert.equal(decoded.sourceFormat, 'jsonl.zstd');
  assert.equal(decoded.turnCount, 2);
  assert.match(decoded.text, /压缩会话的问题/);
  assert.match(decoded.text, /压缩会话的回答/);
  assert.deepEqual(decoded.sourcePaths, [zstdPath]);
  assert.match(readJson(decoded.manifestPath).sourcePath, /session\.v4\.jsonl\.zstd$/);

  // 4. Evidence decodes the same text instead of re-reading raw bytes.
  const evidence = await resolver.quoteSessionDialogue({
    sessionId,
    provider: 'dsh',
    view: 'evidence',
    turn: 1,
    maxChars: 400,
    zstd: { zlibModule: passthroughZlib(), disableCli: true },
  });
  assert.equal(evidence.ok, true, JSON.stringify(evidence));
  assert.equal(evidence.view, 'evidence');
  assert.equal(evidence.turn, 1);
  assert.equal(evidence.totalTurns, 2);
});

// ---------------------------------------------------------------------------
// 11. AGY dual layout: one env var, both historical readings
// ---------------------------------------------------------------------------

test('AGY accepts both DSH_BRIDGE_AGY_HOME conventions on one machine', async () => {
  const layout = newLayout('agy-dual');
  const agyHomeNested = path.join(layout.root, 'gemini', 'antigravity');
  const nestedBrain = path.join(agyHomeNested, 'brain');
  const sessionId = 'agy-dual-1';

  const logs = path.join(nestedBrain, sessionId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(
    path.join(logs, 'transcript_full.jsonl'),
    agyTranscript('双布局问题', '双布局回答', layout.wsA),
    'utf8',
  );

  const saved = process.env.DSH_BRIDGE_AGY_HOME;
  try {
    // Chunk 0D reading: the env var already points at `<gemini>/antigravity`.
    process.env.DSH_BRIDGE_AGY_HOME = agyHomeNested;
    assert.equal(
      samePath(resolveAgyBrainRoot(), nestedBrain),
      true,
      'the 0D reading of DSH_BRIDGE_AGY_HOME must find <home>/brain',
    );

    const resolver = createSessionResolver({ providers: ['agy'], archiveRoot: layout.archiveRoot });
    const quoted = await resolver.quoteSessionDialogue({ sessionId });
    assert.equal(quoted.ok, true, JSON.stringify(quoted));
    assert.equal(quoted.provider, 'agy');
    assert.match(quoted.text, /双布局问题/);

    // Legacy reading: the same env var pointing at `<gemini>` must agree.
    process.env.DSH_BRIDGE_AGY_HOME = path.join(layout.root, 'gemini');
    assert.equal(
      samePath(resolveAgyBrainRoot(), nestedBrain),
      true,
      'the legacy reading of DSH_BRIDGE_AGY_HOME must find <home>/antigravity/brain',
    );

    // A value that already *is* the brain directory keeps working.
    assert.equal(samePath(resolveAgyBrainRoot({ agyBrainRoot: nestedBrain }), nestedBrain), true);

    // An explicit root is still taken verbatim when it holds the sessions.
    const explicitRoot = path.join(layout.root, 'explicit-brain');
    fs.mkdirSync(path.join(explicitRoot, sessionId), { recursive: true });
    fs.writeFileSync(
      path.join(explicitRoot, sessionId, 'transcript_full.jsonl'),
      agyTranscript('显式根问题', '显式根回答', layout.wsA),
      'utf8',
    );
    assert.equal(samePath(resolveAgyBrainRoot({ agyBrainRoot: explicitRoot }), explicitRoot), true);
  } finally {
    if (saved === undefined) delete process.env.DSH_BRIDGE_AGY_HOME;
    else process.env.DSH_BRIDGE_AGY_HOME = saved;
  }
});
