#!/usr/bin/env node
/**
 * AGY PostInvocation hook: surface per-step / per-turn token usage inside the
 * native AGY session UI via `injectSteps[].systemMessage.metadata.user_markdown`.
 *
 * Mode is controlled by `DSH_BRIDGE_TOKEN_USAGE_MODE` (default `both`,
 * also `turn` / `step` / `off`).
 *
 * Incremental byte-offset cursor:
 *   - Cache: `${DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR || tmpdir()/dsh-bridge/
 *     post-invocation-cursors}/${sha1(transcriptPath)}.json`
 *   - Disable with `DSH_BRIDGE_POST_INVOCATION_CURSOR=off` (or 0/false/no/disabled)
 *     to fall back to full-file parsing.
 *   - Cursor only advances past complete newline-terminated lines; partial
 *     trailing lines are re-read on the next invocation.
 *   - Missing / corrupt / truncated cursors fail open to a full read + rebuild.
 *
 * Fail-open by design: missing transcript, malformed stdin, or any internal
 * error yields `{}` and never blocks the invocation.
 */

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildPostInvocationMarkdown,
  buildPostInvocationMarkdownFromEntries,
  normalizeTokenMode,
  summarizeTranscriptLine,
} from './lib/token-usage-format.mjs';
import { consumeSceneIntentAfterTurn } from './lib/scene-intent.mjs';

const CURSOR_VERSION = 1;
const DISABLED_VALUES = new Set(['off', '0', 'false', 'no', 'disabled']);

const SETTINGS_FILENAME = 'dsh-bridge-settings.json';
const SNAPSHOT_FILENAME = 'dsh-bridge-settings.snapshot.json';
const LEGACY_SETTINGS_FILENAME = 'dsh-agy-bridge-settings.json';
const SETTINGS_SCOPE = 'dsh-agy-codex';
const CANONICAL_TOKEN_MODES = new Set(['both', 'turn', 'step', 'off']);

function envText(env, key) {
  if (!env || typeof env !== 'object') return '';
  const value = env[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function resolveSharedSettingsPaths(env) {
  const explicit = envText(env, 'DSH_BRIDGE_SETTINGS_FILE');
  let settingsPath;
  if (explicit !== '') {
    settingsPath = resolve(explicit);
  } else {
    const dshHome = envText(env, 'DSH_BRIDGE_DSH_HOME');
    const home = envText(env, 'HOME') || envText(env, 'USERPROFILE');
    if (dshHome !== '') settingsPath = join(resolve(dshHome), SETTINGS_FILENAME);
    else if (home !== '') settingsPath = join(resolve(home), '.dsh', SETTINGS_FILENAME);
    else return null;
  }
  const directory = dirname(settingsPath);
  return {
    settingsPath,
    snapshotPath: join(directory, SNAPSHOT_FILENAME),
    legacyPath: join(directory, LEGACY_SETTINGS_FILENAME),
  };
}

function readJsonObjectFile(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function canonicalSharedMode(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return CANONICAL_TOKEN_MODES.has(text) ? text : null;
}

/**
 * Shared effective mode. The snapshot is used only when it is structurally
 * valid and agrees with the truth source's revision/preset/value; otherwise
 * the truth source wins. Purely read-only and fail-open.
 *
 * @param {Record<string, unknown>} env
 * @returns {'both'|'turn'|'step'|'off'|null}
 */
function readSharedTokenUsageMode(env) {
  try {
    const paths = resolveSharedSettingsPaths(env);
    if (!paths) return null;
    const truth =
      readJsonObjectFile(paths.settingsPath) || readJsonObjectFile(paths.legacyPath);
    const snapshot = readJsonObjectFile(paths.snapshotPath);
    let snapshotMode = null;
    if (
      snapshot &&
      snapshot.schemaVersion === 1 &&
      snapshot.scope === SETTINGS_SCOPE &&
      snapshot.values &&
      typeof snapshot.values === 'object' &&
      !Array.isArray(snapshot.values)
    ) {
      snapshotMode = canonicalSharedMode(snapshot.values.tokenUsageMode);
    }
    let truthMode = null;
    if (truth) {
      const rawMode =
        truth.tokenUsageMode !== undefined
          ? truth.tokenUsageMode
          : truth.values && typeof truth.values === 'object'
            ? truth.values.tokenUsageMode
            : undefined;
      if (rawMode !== undefined) {
        truthMode = canonicalSharedMode(rawMode);
        // An explicit but invalid truth value must not resurrect a stale snapshot.
        if (truthMode === null) return null;
      }
    }
    if (snapshotMode !== null) {
      if (!truth) return snapshotMode;
      if (
        truthMode === snapshotMode &&
        Number.isInteger(truth.revision) &&
        truth.revision === snapshot.revision &&
        Number.isInteger(truth.presetVersion) &&
        truth.presetVersion === snapshot.presetVersion
      ) {
        return snapshotMode;
      }
    }
    return truthMode;
  } catch {
    return null;
  }
}

function resolveTokenUsageMode(env) {
  const envMode = env && typeof env === 'object' ? env.DSH_BRIDGE_TOKEN_USAGE_MODE : undefined;
  if (envMode !== undefined && envMode !== null && String(envMode).trim() !== '') {
    return normalizeTokenMode(envMode);
  }
  return readSharedTokenUsageMode(env) ?? 'both';
}

function normalizeFlag(value) {
  return value == null ? '' : String(value).trim().toLowerCase();
}

function isCursorEnabled(env) {
  const raw = normalizeFlag(env && env.DSH_BRIDGE_POST_INVOCATION_CURSOR);
  return !DISABLED_VALUES.has(raw);
}

function resolveCursorDir(env) {
  const override = env && env.DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR;
  if (typeof override === 'string' && override.trim() !== '') return override.trim();
  return join(tmpdir(), 'dsh-bridge', 'post-invocation-cursors');
}

function resolveCursorPath(transcriptPath, env) {
  const hash = createHash('sha1').update(transcriptPath).digest('hex');
  return join(resolveCursorDir(env), `${hash}.json`);
}

/**
 * Normalize the transcript path input; returns null when unusable.
 *
 * @param {unknown} transcriptPath
 * @returns {string | null}
 */
function normalizeTranscriptPath(transcriptPath) {
  if (typeof transcriptPath !== 'string') return null;
  const trimmed = transcriptPath.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Read transcript.jsonl text; returns null when the path is unusable/missing.
 *
 * @param {unknown} transcriptPath
 * @returns {string | null}
 */
function readTranscriptText(transcriptPath) {
  const normalized = normalizeTranscriptPath(transcriptPath);
  if (normalized === null) return null;
  try {
    return readFileSync(normalized, 'utf8');
  } catch {
    return null;
  }
}

function isValidCursorEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (!Number.isInteger(entry.index) || entry.index < 0) return false;
  if (entry.kind === 'other' || entry.kind === 'user') return true;
  if (entry.kind !== 'planner') return false;
  if (!entry.usage || typeof entry.usage !== 'object' || Array.isArray(entry.usage)) {
    return false;
  }
  const { cacheReadTokens, newInputTokens, outputTokens } = entry.usage;
  for (const value of [cacheReadTokens, newInputTokens, outputTokens]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return false;
  }
  if (entry.stepIndex !== null
    && (typeof entry.stepIndex !== 'number' || !Number.isFinite(entry.stepIndex))) {
    return false;
  }
  if (typeof entry.hasVisibleText !== 'boolean') return false;
  if (typeof entry.isFinal !== 'boolean') return false;
  return true;
}

function parseCursor(rawText, transcriptPath) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.version !== CURSOR_VERSION) return null;
  if (parsed.path !== transcriptPath) return null;
  if (!Number.isInteger(parsed.size) || parsed.size < 0) return null;
  if (!Number.isInteger(parsed.offset) || parsed.offset < 0 || parsed.offset > parsed.size) {
    return null;
  }
  if (!Number.isInteger(parsed.lineCount) || parsed.lineCount < 0) return null;
  if (!Array.isArray(parsed.entries)) return null;
  for (let index = 0; index < parsed.entries.length; index += 1) {
    const entry = parsed.entries[index];
    if (!isValidCursorEntry(entry) || entry.index !== index) return null;
  }
  return parsed;
}

function loadCursor(cursorPath, transcriptPath) {
  try {
    const raw = readFileSync(cursorPath, 'utf8');
    return parseCursor(raw, transcriptPath);
  } catch {
    return null;
  }
}

function saveCursor(cursorPath, cursor) {
  try {
    mkdirSync(dirname(cursorPath), { recursive: true });
    writeFileSync(cursorPath, JSON.stringify(cursor), 'utf8');
  } catch {
    // Cursor persistence is best-effort; never fail the hook because of it.
  }
}

/**
 * Read bytes appended after `offset` up to `size` using openSync + readSync.
 *
 * @param {string} filePath
 * @param {number} offset
 * @param {number} size
 * @returns {Buffer}
 */
function readNewBytes(filePath, offset, size) {
  if (size <= offset) return Buffer.alloc(0);
  const length = size - offset;
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const read = readSync(fd, buffer, total, length - total, offset + total);
      if (!read || read <= 0) break;
      total += read;
    }
    return total === length ? buffer : buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

/**
 * Append compact summaries for complete (newline-terminated) lines in `buffer`.
 * Incomplete trailing bytes are left unconsumed so they are re-read later.
 *
 * @param {Array<Record<string, unknown>>} entries
 * @param {number} lineCount
 * @param {Buffer} buffer
 * @returns {{ entries: Array<Record<string, unknown>>, lineCount: number, consumedBytes: number }}
 */
function appendEntriesFromBuffer(entries, lineCount, buffer) {
  if (!buffer || buffer.length === 0) {
    return { entries, lineCount, consumedBytes: 0 };
  }
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) {
    return { entries, lineCount, consumedBytes: 0 };
  }
  const completeText = buffer.subarray(0, lastNewline + 1).toString('utf8');
  const rawLines = completeText.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const nextEntries = entries.slice();
  let nextLineCount = lineCount;
  let nextIndex = nextEntries.length;
  for (const rawLine of rawLines) {
    nextLineCount += 1;
    const summary = summarizeTranscriptLine(rawLine, nextIndex);
    if (summary) {
      nextEntries.push(summary);
      nextIndex += 1;
    }
  }
  return {
    entries: nextEntries,
    lineCount: nextLineCount,
    consumedBytes: lastNewline + 1,
  };
}

/**
 * Rebuild cursor entries from the full file buffer. A trailing line without a
 * newline is treated as complete only when it is a valid JSON object (so the
 * rebuilt result matches full-text parsing), otherwise it stays unconsumed.
 *
 * @param {Buffer} buffer
 * @returns {{ entries: Array<Record<string, unknown>>, lineCount: number, offset: number }}
 */
function buildEntriesFromFullBuffer(buffer) {
  const entries = [];
  let lineCount = 0;
  let offset = 0;
  const lastNewline = buffer.lastIndexOf(0x0a);
  const completeEnd = lastNewline + 1;
  if (completeEnd > 0) {
    const complete = appendEntriesFromBuffer([], 0, buffer.subarray(0, completeEnd));
    entries.push(...complete.entries);
    lineCount = complete.lineCount;
    offset = completeEnd;
  }
  if (completeEnd < buffer.length) {
    const tailText = buffer.subarray(completeEnd).toString('utf8');
    const summary = summarizeTranscriptLine(tailText, entries.length);
    if (summary) {
      entries.push(summary);
      lineCount += 1;
      offset = buffer.length;
    }
  }
  return { entries, lineCount, offset };
}

/**
 * Incremental cursor path. Returns null on any cursor-path failure so the caller
 * can fall back to the original full-file parser.
 *
 * @param {string} transcriptPath
 * @param {Record<string, unknown>} payload
 * @param {'both' | 'step' | 'turn' | 'off'} mode
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
function tryBuildWithCursor(transcriptPath, payload, mode, env) {
  try {
    const stat = statSync(transcriptPath);
    const cursorPath = resolveCursorPath(transcriptPath, env);
    const cursor = loadCursor(cursorPath, transcriptPath);
    if (cursor && stat.size >= cursor.offset) {
      try {
        const newBytes = readNewBytes(transcriptPath, cursor.offset, stat.size);
        const appended = appendEntriesFromBuffer(cursor.entries, cursor.lineCount, newBytes);
        const nextCursor = {
          version: CURSOR_VERSION,
          path: transcriptPath,
          size: stat.size,
          offset: cursor.offset + appended.consumedBytes,
          lineCount: appended.lineCount,
          entries: appended.entries,
        };
        if (nextCursor.offset !== cursor.offset
          || nextCursor.size !== cursor.size
          || nextCursor.lineCount !== cursor.lineCount) {
          saveCursor(cursorPath, nextCursor);
        }
        return buildPostInvocationMarkdownFromEntries({
          entries: nextCursor.entries,
          initialNumSteps: payload.initialNumSteps,
          mode,
        });
      } catch {
        // Fall through to full-file rebuild.
      }
    }

    const buffer = readFileSync(transcriptPath);
    const rebuilt = buildEntriesFromFullBuffer(buffer);
    const nextCursor = {
      version: CURSOR_VERSION,
      path: transcriptPath,
      size: buffer.length,
      offset: rebuilt.offset,
      lineCount: rebuilt.lineCount,
      entries: rebuilt.entries,
    };
    saveCursor(cursorPath, nextCursor);
    return buildPostInvocationMarkdown({
      transcriptText: buffer.toString('utf8'),
      initialNumSteps: payload.initialNumSteps,
      mode,
    });
  } catch {
    return null;
  }
}

/**
 * Build the AGY PostInvocation response object for one hook invocation.
 * Synchronous, self-contained, and never throws (returns `{}` on any failure
 * or when there is nothing to inject).
 *
 * @param {unknown} input Hook stdin payload (`transcriptPath`, `initialNumSteps`).
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, unknown>}
 */
export function processPostInvocation(input = {}, env = process.env, deps = {}) {
  try {
    const envSource = env && typeof env === 'object' ? env : {};
    const payload = input && typeof input === 'object' && !Array.isArray(input)
      ? input
      : {};

    // D-3: consume the reserved single-turn intent for this turnId even when
    // token-usage injection is off or the transcript is missing. Fail-open.
    try {
      consumeSceneIntentAfterTurn(payload, envSource, deps);
    } catch {
      // Strictly fail-open: scene/intent state must never block PostInvocation.
    }

    const mode = resolveTokenUsageMode(envSource);
    if (mode === 'off') return {};

    const transcriptPath = normalizeTranscriptPath(payload.transcriptPath);
    if (transcriptPath === null) return {};

    let markdown = null;
    if (isCursorEnabled(envSource)) {
      markdown = tryBuildWithCursor(transcriptPath, payload, mode, envSource);
    }
    if (markdown === null) {
      const transcriptText = readTranscriptText(transcriptPath);
      if (transcriptText === null) return {};
      markdown = buildPostInvocationMarkdown({
        transcriptText,
        initialNumSteps: payload.initialNumSteps,
        mode,
      });
    }
    if (!markdown) return {};

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: markdown,
            },
          },
        },
      ],
      terminationBehavior: '',
    };
  } catch {
    return {};
  }
}

function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
    if (raw.trim() === '') return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function runCli() {
  const result = processPostInvocation(readStdinJson(), process.env);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    runCli();
  } catch {
    try {
      process.stdout.write('{}\n');
    } catch {
      /* stdout already gone */
    }
  }
}
