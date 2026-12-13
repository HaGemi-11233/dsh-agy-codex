/**
 * dialogue-exporter.mjs -- deterministic, zero-dependency dialogue archiver for
 * DSH, Antigravity (AGY) and Codex transcripts.
 *
 * Design contract (P0-B, gate #4-#8):
 *   1. Archive layout is `<archiveRoot>/<provider>/<safeSessionId>/` holding
 *      `dialogue.md` + `manifest.json`. `archiveRoot` defaults to
 *      `~/.dsh/bridge-sessions` (never DSH's own `~/.dsh/sessions`).
 *   2. Every write goes through a same-directory temp file + `renameSync`, so a
 *      reader never observes a half-written dialogue.
 *   3. Rendering is pure and deterministic: raw Markdown is preserved verbatim
 *      (fences, tables, links, paths), and `turnOffsets` records 1-based line
 *      numbers plus exact UTF-8 byte ranges.
 *   4. Extraction performs **no model calls**. Each provider adapter folds its
 *      JSONL transcript with tolerant per-line parsing and drops host noise.
 *   5. Slicing reads `turnOffsets` only. A literal `## User · 2` inside a body
 *      can never confuse `readDialogueSlice`, because no heading is re-parsed.
 *
 * Zero external dependencies; Node.js >= 22 built-ins only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Bumped only when the manifest/offset wire format changes. */
export const SCHEMA_VERSION = 1;

/** Environment override for the archive root. */
export const ARCHIVE_DIR_ENV = 'DSH_BRIDGE_ARCHIVE_DIR';

export const DIALOGUE_FILE = 'dialogue.md';
export const MANIFEST_FILE = 'manifest.json';

/** Default character budget for `readDialogueSlice`. */
export const DEFAULT_SLICE_MAX_CHARS = 12_000;
/** Default character budget for `extractEvidenceForTurn`. */
export const DEFAULT_EVIDENCE_MAX_CHARS = 1_500;
/** Maximum evidence descriptors returned for one turn. */
export const MAX_EVIDENCE_ITEMS = 24;

const USER_LABEL = 'User';
const DEFAULT_ASSISTANT_LABEL = 'Assistant';
const UNKNOWN_SESSION = 'unknown-session';
const MAX_SESSION_ID_LENGTH = 120;
const MAX_HEADING_LABEL_LENGTH = 80;
/** Evidence window when the target turn is the last extracted turn. */
const EVIDENCE_TAIL_LINES = 40;

const PROVIDER_LABELS = Object.freeze({ dsh: 'DSH', agy: 'AGY', codex: 'Codex' });

/** Roles accepted from any provider before normalization. */
const ROLE_ALIASES = new Map([
  ['user', 'user'],
  ['human', 'user'],
  ['client', 'user'],
  ['me', 'user'],
  ['input', 'user'],
  ['assistant', 'assistant'],
  ['model', 'assistant'],
  ['ai', 'assistant'],
  ['agent', 'assistant'],
  ['bot', 'assistant'],
  ['output', 'assistant'],
]);

/** Wrapper blocks AGY injects around/inside a real human request. */
const AGY_STRIP_TAGS = [
  'ADDITIONAL_METADATA',
  'USER_SETTINGS_CHANGE',
  'EPHEMERAL_MESSAGE',
  'SYSTEM_INFORMATION',
  'USER_INFORMATION',
  'ENVIRONMENT_CONTEXT',
  'INSTRUCTIONS',
];

/** Host-injected wrappers that must never be reported as a human turn. */
const CODEX_INJECTED_TAGS = [
  'environment_context',
  'INSTRUCTIONS',
  'user_instructions',
  'environment_details',
  'system_instructions',
];

/** Codex `response_item` payload types that carry tool activity. */
const CODEX_TOOL_CALL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'local_shell_call',
  'mcp_tool_call',
  'web_search_call',
]);
const CODEX_TOOL_OUTPUT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'local_shell_call_output',
  'mcp_tool_call_output',
]);

/** Assistant content-part types that count as public text. */
const CODEX_ASSISTANT_PART_TYPES = new Set(['output_text', 'text']);
/** User content-part types that count as the human message. */
const CODEX_USER_PART_TYPES = new Set(['input_text', 'text']);

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @returns {string}
 */
function toStr(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * @param {unknown} value
 * @returns {Record<string, any> | null}
 */
function toObj(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, any>} */ (value)
    : null;
}

/**
 * Normalize any role spelling to `user` / `assistant`, or `null` for internal
 * roles (`system`, `tool`, ...) that must never reach the dialogue.
 *
 * @param {unknown} role
 * @returns {'user' | 'assistant' | null}
 */
function normalizeRole(role) {
  if (typeof role !== 'string') return null;
  const key = role.trim().toLowerCase();
  const mapped = ROLE_ALIASES.get(key);
  return mapped === 'user' || mapped === 'assistant' ? mapped : null;
}

/**
 * Extract text out of the many shapes a host uses for content: a plain string,
 * an array of `{ type, text }` parts, or an object wrapping either.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function coerceContent(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const chunks = [];
    for (const part of raw) {
      if (typeof part === 'string') {
        if (part !== '') chunks.push(part);
        continue;
      }
      const partObj = toObj(part);
      if (!partObj) continue;
      if (typeof partObj.text === 'string') {
        if (partObj.text !== '') chunks.push(partObj.text);
      } else if (typeof partObj.content === 'string') {
        if (partObj.content !== '') chunks.push(partObj.content);
      }
    }
    return chunks.join('\n\n');
  }
  const obj = toObj(raw);
  if (!obj) return '';
  if (typeof obj.text === 'string') return obj.text;
  if (typeof obj.content === 'string') return obj.content;
  if (obj.content !== undefined && obj.content !== raw) return coerceContent(obj.content);
  if (Array.isArray(obj.parts)) return coerceContent(obj.parts);
  return '';
}

/**
 * Pick only the public text parts of a Codex `response_item` content array.
 *
 * @param {unknown} content
 * @param {Set<string>} allowed
 * @returns {string}
 */
function pickContentParts(content, allowed) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return coerceContent(content);
  const chunks = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part !== '') chunks.push(part);
      continue;
    }
    const partObj = toObj(part);
    if (!partObj) continue;
    const type = toStr(partObj.type);
    if (type !== '' && !allowed.has(type)) continue;
    const text = typeof partObj.text === 'string' ? partObj.text : coerceContent(partObj);
    if (text !== '') chunks.push(text);
  }
  return chunks.join('\n\n');
}

/**
 * Normalize a body for rendering: LF newlines, no leading/trailing blank lines.
 * Interior Markdown is never reflowed.
 *
 * @param {unknown} content
 * @returns {string}
 */
function normalizeBody(content) {
  let text = typeof content === 'string' ? content : coerceContent(content);
  text = text.replace(/\r\n?/g, '\n');
  text = text.replace(/^\n+/, '');
  text = text.replace(/\s+$/, '');
  return text;
}

/**
 * Remove `<tag>...</tag>` blocks (and stray open/close tags). Used only for
 * deciding whether a message is host noise; real bodies keep their text.
 *
 * @param {string} text
 * @param {string[]} tags
 * @returns {string}
 */
function stripTaggedBlocks(text, tags) {
  let out = String(text ?? '');
  for (const tag of tags) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`, 'gi'), '');
    out = out.replace(new RegExp(`<\\/?${escaped}(?:\\s[^>]*)?>`, 'gi'), '');
  }
  return out;
}

/**
 * Tolerant JSONL reader. Empty and malformed lines are counted, never fatal.
 *
 * @param {unknown} text
 * @returns {{ records: Array<{ value: Record<string, any>, line: number, raw: string }>, lines: string[], stats: { lines: number, records: number, badLines: number } }}
 */
function parseJsonl(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  const records = [];
  let badLines = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim();
    if (raw === '') continue;
    try {
      const value = JSON.parse(raw);
      const obj = toObj(value);
      if (obj) records.push({ value: obj, line: index + 1, raw });
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  return {
    records,
    lines,
    stats: { lines: lines.length, records: records.length, badLines },
  };
}

/**
 * @param {string} text
 * @returns {string}
 */
function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Clip a free-form string to a single evidence-sized line.
 *
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {string}
 */
function clip(value, limit = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

// ---------------------------------------------------------------------------
// Archive paths and atomic persistence
// ---------------------------------------------------------------------------

/**
 * Resolve the archive root.
 *
 * Priority: explicit override > `DSH_BRIDGE_ARCHIVE_DIR` > `~/.dsh/bridge-sessions`.
 *
 * @param {string} [overrideDir]
 * @returns {string} absolute directory path
 */
export function resolveArchiveRoot(overrideDir) {
  const explicit = typeof overrideDir === 'string' ? overrideDir.trim() : '';
  if (explicit !== '') return path.resolve(explicit);
  const fromEnv = typeof process.env[ARCHIVE_DIR_ENV] === 'string' ? process.env[ARCHIVE_DIR_ENV].trim() : '';
  if (fromEnv !== '') return path.resolve(fromEnv);
  return path.join(os.homedir(), '.dsh', 'bridge-sessions');
}

/**
 * Make a session id safe as a single path segment.
 *
 * Forbids `..`, `/` and `\` outright; the result is `[A-Za-z0-9._-]` only.
 *
 * @param {unknown} sessionId
 * @returns {string}
 */
export function safeSessionId(sessionId) {
  const raw = sessionId == null ? '' : String(sessionId).trim();
  let out = raw.replace(/[^A-Za-z0-9._-]+/g, '_');
  out = out.replace(/\.{2,}/g, '_');
  out = out.replace(/^\.+/, '');
  out = out.replace(/_+/g, '_');
  out = out.replace(/[._-]+$/, '');
  if (out.length > MAX_SESSION_ID_LENGTH) out = out.slice(0, MAX_SESSION_ID_LENGTH);
  out = out.replace(/\.{2,}/g, '_').replace(/[._-]+$/, '');
  return out === '' ? UNKNOWN_SESSION : out;
}

/**
 * @param {unknown} provider
 * @returns {string}
 */
function sanitizeProviderId(provider) {
  const raw = provider == null ? '' : String(provider).trim().toLowerCase();
  const out = raw.replace(/[^a-z0-9_-]+/g, '_').replace(/_+/g, '_').slice(0, 32);
  return out;
}

/**
 * Compute the on-disk location of one archived conversation.
 *
 * @param {{ archiveRoot?: string, provider?: string, sessionId?: string }} [options]
 * @returns {{ archiveRoot: string, provider: string, sessionId: string, safeSessionId: string, dir: string, dialoguePath: string, manifestPath: string }}
 */
export function resolveSessionPaths(options = {}) {
  const archiveRoot = resolveArchiveRoot(options.archiveRoot);
  const provider = sanitizeProviderId(options.provider) || 'unknown';
  const sessionId = options.sessionId == null ? '' : String(options.sessionId);
  const safeId = safeSessionId(sessionId);
  const dir = path.join(archiveRoot, provider, safeId);
  return {
    archiveRoot,
    provider,
    sessionId,
    safeSessionId: safeId,
    dir,
    dialoguePath: path.join(dir, DIALOGUE_FILE),
    manifestPath: path.join(dir, MANIFEST_FILE),
  };
}

let tempFileCounter = 0;

/**
 * Write a UTF-8 file atomically: same-directory temp file, then `renameSync`.
 *
 * @param {string} targetPath
 * @param {string} data
 * @returns {void}
 */
function writeFileAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  tempFileCounter += 1;
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${tempFileCounter}.${Date.now().toString(36)}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, Buffer.from(data, 'utf8'));
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      /* best effort */
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Deterministic rendering with exact turnOffsets
// ---------------------------------------------------------------------------

/**
 * @param {unknown} label
 * @returns {string}
 */
function sanitizeHeadingLabel(label) {
  if (typeof label !== 'string') return '';
  const clean = label
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^#+\s*/, '')
    .trim();
  if (clean === '') return '';
  return clean.length > MAX_HEADING_LABEL_LENGTH ? clean.slice(0, MAX_HEADING_LABEL_LENGTH).trim() : clean;
}

/**
 * @param {unknown} title
 * @returns {string}
 */
function sanitizeTitle(title) {
  if (typeof title !== 'string') return '';
  return title.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * @param {string} provider
 * @returns {string}
 */
function providerLabel(provider) {
  return PROVIDER_LABELS[provider] ?? DEFAULT_ASSISTANT_LABEL;
}

/**
 * Heading for one turn.
 *
 * - user: `User`, unless a non-human bridge `sourceLabel` is attached
 *   (e.g. `"AGY → DSH"`) -- such a turn must not masquerade as human input;
 * - assistant: the host label (`AGY` / `DSH` / `Codex`, else `Assistant`).
 *
 * @param {{ role: 'user' | 'assistant', heading?: string, sourceLabel?: string }} turn
 * @param {string} provider
 * @returns {string}
 */
function headingForTurn(turn, provider) {
  const explicit = sanitizeHeadingLabel(turn.heading);
  if (explicit !== '') return explicit;
  if (turn.role === 'user') {
    const sourceLabel = sanitizeHeadingLabel(turn.sourceLabel);
    if (sourceLabel !== '' && sourceLabel !== USER_LABEL) return sourceLabel;
    return USER_LABEL;
  }
  return providerLabel(provider);
}

/**
 * Render one conversation as compact Markdown and compute exact offsets.
 *
 * Document shape:
 *
 * ```md
 * # <title>
 *
 * ## User · 1
 * <verbatim body>
 *
 * ## AGY · 2
 * <verbatim body>
 * ```
 *
 * @param {{ title?: string, provider?: string, sessionId?: string, turns?: Array<{ role?: string, content?: unknown, heading?: string, sourceLabel?: string, sourceSeq?: number }> }} [options]
 * @returns {{ title: string, markdown: string, turnOffsets: Array<{ turn: number, role: 'user' | 'assistant', heading: string, startLine: number, endLine: number, startByte: number, endByte: number, sourceSeq?: number, sourceLabel?: string }>, lineCount: number, byteLength: number }}
 */
export function renderDialogueMarkdown(options = {}) {
  const providerId = sanitizeProviderId(options.provider) || 'unknown';
  const sessionId = options.sessionId == null ? '' : String(options.sessionId);
  const turns = Array.isArray(options.turns) ? options.turns : [];
  const explicitTitle = sanitizeTitle(options.title);
  const title =
    explicitTitle !== '' ? explicitTitle : `${providerId} session ${sessionId === '' ? UNKNOWN_SESSION : sessionId}`;

  /** @type {string[]} */
  const lines = [`# ${title}`, ''];
  /** @type {Array<{ turn: number, role: 'user' | 'assistant', heading: string, startLine: number, endLine: number, startByte: number, endByte: number, sourceSeq?: number, sourceLabel?: string }>} */
  const pending = [];
  let emitted = 0;

  for (const rawTurn of turns) {
    const turnObj = toObj(rawTurn);
    if (!turnObj) continue;
    const role = normalizeRole(turnObj.role);
    if (role === null) continue;
    const body = normalizeBody(turnObj.content);
    if (body === '') continue;

    if (emitted > 0) lines.push('');
    emitted += 1;

    const heading = headingForTurn({ role, heading: toStr(turnObj.heading), sourceLabel: toStr(turnObj.sourceLabel) }, providerId);
    const startLine = lines.length + 1;
    lines.push(`## ${heading} · ${emitted}`);
    for (const bodyLine of body.split('\n')) lines.push(bodyLine);
    const endLine = lines.length;

    const entry = { turn: emitted, role, heading, startLine, endLine, startByte: 0, endByte: 0 };
    if (Number.isFinite(turnObj.sourceSeq)) entry.sourceSeq = Number(turnObj.sourceSeq);
    const sourceLabel = toStr(turnObj.sourceLabel).trim();
    if (sourceLabel !== '') entry.sourceLabel = sourceLabel;
    pending.push(entry);
  }

  const markdown = `${lines.join('\n')}\n`;
  const lineStarts = new Array(lines.length + 1);
  let byteLength = 0;
  for (let index = 0; index < lines.length; index += 1) {
    lineStarts[index] = byteLength;
    byteLength += Buffer.byteLength(lines[index], 'utf8') + 1;
  }
  lineStarts[lines.length] = byteLength;

  const turnOffsets = pending.map((entry) => {
    entry.startByte = lineStarts[entry.startLine - 1];
    entry.endByte = lineStarts[entry.endLine];
    return entry;
  });

  return { title, markdown, turnOffsets, lineCount: lines.length, byteLength };
}

// ---------------------------------------------------------------------------
// Provider adapters -- AGY
// ---------------------------------------------------------------------------

/**
 * Pull the human text out of an AGY `USER_INPUT` body.
 *
 * Strips `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>` style blocks, then
 * returns every `<USER_REQUEST>` payload. If no tag is present the cleaned
 * text is used as-is.
 *
 * @param {string} text
 * @returns {string}
 */
function extractAgyUserBody(text) {
  const cleaned = stripTaggedBlocks(text, AGY_STRIP_TAGS).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  const requests = [...cleaned.matchAll(/<USER_REQUEST(?:\s[^>]*)?>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (requests.length > 0) {
    return requests
      .map((match) => match[1].replace(/<\/?USER_REQUEST[^>]*>/gi, '').trim())
      .filter((part) => part !== '')
      .join('\n\n');
  }
  const openOnly = cleaned.match(/<USER_REQUEST(?:\s[^>]*)?>([\s\S]*)$/i);
  if (openOnly) return openOnly[1].replace(/<\/?USER_REQUEST[^>]*>/gi, '').trim();
  return cleaned.trim();
}

/**
 * Extract the public AGY dialogue from an Antigravity transcript JSONL.
 *
 * Human turns: `source === "USER_EXPLICIT"` and `type === "USER_INPUT"`.
 * Model turns: `source === "MODEL"`, `type === "PLANNER_RESPONSE"`, non-empty
 * `content`. `thinking`, `tool_calls`, `SYSTEM_MESSAGE` and every other noise
 * type are dropped.
 *
 * @param {unknown} jsonlText
 * @returns {{ ok: true, provider: 'agy', turns: Array<{ role: 'user' | 'assistant', content: string, sourceSeq: number, sourceLine: number }>, stats: { lines: number, records: number, badLines: number, skipped: number } }}
 */
export function extractAgyDialogue(jsonlText) {
  const { records, stats } = parseJsonl(jsonlText);
  /** @type {Array<{ role: 'user' | 'assistant', content: string, sourceSeq: number, sourceLine: number }>} */
  const turns = [];
  let skipped = 0;

  for (const { value, line } of records) {
    const source = toStr(value.source);
    const type = toStr(value.type);
    const rawContent = value.content ?? value.text ?? value.message;
    const seq = Number.isFinite(value.step_index) ? Number(value.step_index) : line;

    if (source === 'USER_EXPLICIT' && type === 'USER_INPUT') {
      const body = normalizeBody(extractAgyUserBody(coerceContent(rawContent)));
      if (body === '') {
        skipped += 1;
        continue;
      }
      turns.push({ role: 'user', content: body, sourceSeq: seq, sourceLine: line });
      continue;
    }

    if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
      // `thinking` / `tool_calls` never become public dialogue text.
      const body = normalizeBody(coerceContent(rawContent));
      if (body === '') {
        skipped += 1;
        continue;
      }
      turns.push({ role: 'assistant', content: body, sourceSeq: seq, sourceLine: line });
      continue;
    }

    skipped += 1;
  }

  return {
    ok: true,
    provider: 'agy',
    turns,
    stats: { ...stats, skipped },
  };
}

// ---------------------------------------------------------------------------
// Provider adapters -- Codex
// ---------------------------------------------------------------------------

/**
 * Strip host injection wrappers and return the remaining human text ('' when
 * the record was pure system injection).
 *
 * @param {string} text
 * @returns {string}
 */
function cleanCodexUserText(text) {
  const stripped = stripTaggedBlocks(text, CODEX_INJECTED_TAGS)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return stripped.trim();
}

/**
 * Merge streaming deltas and duplicate terminal records without eating a
 * genuinely repeated message: a merge requires the same explicit `turn_id` or
 * near-adjacent source lines (<= 2 apart).
 *
 * @param {Array<{ role: 'user' | 'assistant', content: string, line: number, turnId: string | null }>} candidates
 * @returns {Array<{ role: 'user' | 'assistant', content: string, line: number, turnId: string | null }>}
 */
function mergeAdjacentCandidates(candidates) {
  /** @type {Array<{ role: 'user' | 'assistant', content: string, line: number, turnId: string | null }>} */
  const out = [];
  for (const candidate of candidates) {
    const previous = out[out.length - 1];
    if (previous && previous.role === candidate.role) {
      const sameTurn =
        previous.turnId !== null && candidate.turnId !== null && previous.turnId === candidate.turnId;
      const adjacent = Math.abs(candidate.line - previous.line) <= 2;
      if (sameTurn || adjacent) {
        if (previous.content === candidate.content) continue;
        if (candidate.role === 'assistant') {
          if (candidate.content.startsWith(previous.content)) {
            previous.content = candidate.content;
            previous.line = candidate.line;
            previous.turnId = candidate.turnId ?? previous.turnId;
            continue;
          }
          if (previous.content.startsWith(candidate.content)) continue;
        }
      }
    }
    out.push({ ...candidate });
  }
  return out;
}

/**
 * Extract the public Codex dialogue from a `codex exec --json` / rollout JSONL.
 *
 * Human turns: `event_msg`/`user_message` or `response_item`/`role === "user"`
 * (system injection wrappers excluded).
 * Model turns: `event_msg`/`agent_message` or `response_item`/`role ===
 * "assistant"` restricted to public `output_text`/`text` parts.
 *
 * @param {unknown} jsonlText
 * @returns {{ ok: true, provider: 'codex', turns: Array<{ role: 'user' | 'assistant', content: string, sourceSeq: number, sourceLine: number }>, stats: { lines: number, records: number, badLines: number, skipped: number } }}
 */
export function extractCodexDialogue(jsonlText) {
  const { records, stats } = parseJsonl(jsonlText);
  /** @type {Array<{ role: 'user' | 'assistant', content: string, line: number, turnId: string | null }>} */
  const candidates = [];
  let skipped = 0;

  for (const { value, line } of records) {
    const type = toStr(value.type);
    const payload = toObj(value.payload) ?? {};

    // Noise event families never carry public dialogue text.
    if (
      type === 'session_meta' ||
      type === 'additional_tools' ||
      type === 'reasoning' ||
      type === 'turn_context' ||
      type === 'compacted' ||
      type === 'token_count' ||
      type === 'thread.started' ||
      type === 'turn.started' ||
      type === 'turn.completed'
    ) {
      skipped += 1;
      continue;
    }

    const turnId = toStr(value.turn_id) || toStr(value.turnId) || toStr(payload.turn_id) || null;

    if (type === 'event_msg') {
      const eventType = toStr(payload.type);
      if (eventType === 'user_message') {
        const text = cleanCodexUserText(toStr(payload.message) || toStr(payload.text));
        if (text !== '') candidates.push({ role: 'user', content: text, line, turnId });
        else skipped += 1;
        continue;
      }
      if (eventType === 'agent_message') {
        const text = normalizeBody(toStr(payload.message) || toStr(payload.text));
        if (text !== '') candidates.push({ role: 'assistant', content: text, line, turnId });
        else skipped += 1;
        continue;
      }
      skipped += 1;
      continue;
    }

    if (type === 'response_item') {
      const itemType = toStr(payload.type);
      if (itemType === 'message' || (itemType === '' && typeof payload.role === 'string')) {
        const role = normalizeRole(payload.role);
        if (role === 'user') {
          const text = cleanCodexUserText(pickContentParts(payload.content, CODEX_USER_PART_TYPES));
          if (text !== '') candidates.push({ role, content: text, line, turnId });
          else skipped += 1;
          continue;
        }
        if (role === 'assistant') {
          const text = normalizeBody(pickContentParts(payload.content, CODEX_ASSISTANT_PART_TYPES));
          if (text !== '') candidates.push({ role, content: text, line, turnId });
          else skipped += 1;
          continue;
        }
        skipped += 1;
        continue;
      }
      skipped += 1;
      continue;
    }

    // `item.completed` style streams expose the same item shape.
    const item = toObj(value.item);
    if (item) {
      const itemType = toStr(item.type);
      if (itemType === 'agent_message') {
        const text = normalizeBody(toStr(item.text) || toStr(item.content));
        if (text !== '') candidates.push({ role: 'assistant', content: text, line, turnId });
        else skipped += 1;
        continue;
      }
    }

    skipped += 1;
  }

  const merged = mergeAdjacentCandidates(candidates);
  const turns = merged.map((candidate) => ({
    role: candidate.role,
    content: candidate.content,
    sourceSeq: candidate.line,
    sourceLine: candidate.line,
  }));

  return {
    ok: true,
    provider: 'codex',
    turns,
    stats: { ...stats, skipped },
  };
}

// ---------------------------------------------------------------------------
// Provider adapters -- DSH
// ---------------------------------------------------------------------------

/**
 * Unwrap the few message record shapes DSH logs use.
 *
 * @param {Record<string, any>} record
 * @returns {Record<string, any> | null}
 */
function unwrapDshMessage(record) {
  if (typeof record.role === 'string') return record;
  const nested = toObj(record.message) ?? (typeof record.payload?.role === 'string' ? toObj(record.payload) : null);
  if (nested && typeof nested.role === 'string') return nested;
  const typeRole = normalizeRole(record.type);
  if (typeRole !== null) return { role: record.type, content: record.content ?? record.text };
  return null;
}

/**
 * Extract public DSH dialogue from a message array or a JSONL string.
 *
 * Only `user` / `assistant` non-empty bodies survive; `system` and `tool`
 * events are internal and never archived.
 *
 * @param {unknown} input message array, `{ messages }` wrapper, or JSONL string
 * @returns {{ ok: true, provider: 'dsh', turns: Array<{ role: 'user' | 'assistant', content: string, sourceSeq?: number, sourceLine: number, sourceLabel?: string }>, stats: { messages: number, skipped: number } }}
 */
export function extractDshDialogue(input) {
  /** @type {Array<Record<string, any>>} */
  let messages = [];
  let badLines = 0;

  if (Array.isArray(input)) {
    messages = input.map((item) => toObj(item)).filter((item) => item !== null);
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') {
      messages = [];
    } else if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        messages = Array.isArray(parsed) ? parsed.map((item) => toObj(item)).filter((item) => item !== null) : [];
      } catch {
        messages = [];
        badLines = 1;
      }
    } else {
      const { records, stats } = parseJsonl(trimmed);
      badLines = stats.badLines;
      messages = records.map(({ value }) => value);
    }
  } else {
    const wrapped = toObj(input);
    if (wrapped && Array.isArray(wrapped.messages)) {
      messages = wrapped.messages.map((item) => toObj(item)).filter((item) => item !== null);
    }
  }

  const turns = [];
  let skipped = 0;

  for (const rawRecord of messages) {
    const record = unwrapDshMessage(rawRecord);
    if (!record) {
      skipped += 1;
      continue;
    }
    const role = normalizeRole(record.role);
    if (role === null) {
      skipped += 1;
      continue;
    }
    const body = normalizeBody(record.content ?? record.text ?? record.message);
    if (body === '') {
      skipped += 1;
      continue;
    }
    const turn = { role, content: body, sourceLine: turns.length + 1 };
    const seq = record.seq ?? record.sourceSeq ?? record.index;
    if (Number.isFinite(seq)) turn.sourceSeq = Number(seq);
    const sourceLabel = toStr(record.sourceLabel ?? record.source_label).trim();
    if (sourceLabel !== '') turn.sourceLabel = sourceLabel;
    turns.push(turn);
  }

  return {
    ok: true,
    provider: 'dsh',
    turns,
    stats: { messages: messages.length, skipped, badLines },
  };
}

// ---------------------------------------------------------------------------
// Rebuilding turns from an existing archive (live append path)
// ---------------------------------------------------------------------------

/**
 * @param {ArrayBufferView | Buffer} buffer
 * @param {number} startByte
 * @param {number} endByte
 * @returns {string}
 */
function sliceBufferUtf8(buffer, startByte, endByte) {
  const start = Math.max(0, Math.min(Number(startByte) || 0, buffer.length));
  const end = Math.max(start, Math.min(Number(endByte) || 0, buffer.length));
  return buffer.subarray(start, end).toString('utf8');
}

/**
 * Rehydrate prior turns from `dialogue.md` + `manifest.turnOffsets`.
 *
 * @param {{ dialoguePath: string, manifestPath: string }} paths
 * @returns {{ manifest: Record<string, any> | null, turns: Array<Record<string, any>> }}
 */
function readExistingArchive(paths) {
  let manifest = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.turnOffsets)) manifest = parsed;
  } catch {
    manifest = null;
  }
  if (!manifest) return { manifest: null, turns: [] };

  let buffer = null;
  try {
    buffer = fs.readFileSync(paths.dialoguePath);
  } catch {
    return { manifest: null, turns: [] };
  }

  const turns = [];
  for (const rawOffset of manifest.turnOffsets) {
    const offset = toObj(rawOffset);
    if (!offset) continue;
    if (!Number.isFinite(offset.startByte) || !Number.isFinite(offset.endByte)) continue;
    const chunk = sliceBufferUtf8(buffer, offset.startByte, offset.endByte);
    const newlineAt = chunk.indexOf('\n');
    const body = normalizeBody(newlineAt >= 0 ? chunk.slice(newlineAt + 1) : '');
    if (body === '') continue;
    const turn = {
      role: offset.role === 'assistant' ? 'assistant' : 'user',
      content: body,
      heading: toStr(offset.heading),
    };
    if (Number.isFinite(offset.sourceSeq)) turn.sourceSeq = Number(offset.sourceSeq);
    if (toStr(offset.sourceLabel) !== '') turn.sourceLabel = toStr(offset.sourceLabel);
    turns.push(turn);
  }
  return { manifest, turns };
}

// ---------------------------------------------------------------------------
// Manifest construction and adapters registry
// ---------------------------------------------------------------------------

/**
 * @param {unknown} turns
 * @returns {number | null}
 */
function lastNumericSeq(turns) {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = toObj(turns[index]);
    if (turn && Number.isFinite(turn.sourceSeq)) return Number(turn.sourceSeq);
  }
  return null;
}

/**
 * Build the manifest written next to `dialogue.md`.
 *
 * @param {Record<string, any>} options
 * @returns {Record<string, any>}
 */
function buildManifest(options) {
  const rendered = options.rendered;
  const turns = Array.isArray(options.turns) ? options.turns : [];
  const provider = options.provider;
  const sessionId = options.sessionId == null ? '' : String(options.sessionId);
  const paths = options.paths;
  return {
    schemaVersion: SCHEMA_VERSION,
    provider,
    providerLabel: providerLabel(provider),
    sessionId,
    title: rendered.title,
    workspaceRoot: options.workspaceRoot == null ? null : String(options.workspaceRoot),
    sourcePath: options.sourcePath == null ? null : String(options.sourcePath),
    dialoguePath: paths.dialoguePath,
    messageCount: turns.length,
    turnCount: rendered.turnOffsets.length,
    lastSourceSeq: lastNumericSeq(turns) ?? 0,
    sourceMtimeMs: Number.isFinite(options.sourceMtimeMs) ? Number(options.sourceMtimeMs) : null,
    sourceSize: Number.isFinite(options.sourceSize) ? Number(options.sourceSize) : null,
    sourceHash: options.sourceHash == null ? null : String(options.sourceHash),
    complete: options.complete !== false,
    sourceAvailable: options.sourceAvailable !== false,
    turnOffsets: rendered.turnOffsets,
    updatedAt: new Date().toISOString(),
  };
}

/** Built-in adapters. `extract` accepts the provider's raw transcript text. */
const BUILTIN_PROVIDERS = Object.freeze({
  agy: Object.freeze({
    id: 'agy',
    label: 'AGY',
    extract: (text) => extractAgyDialogue(text),
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    extract: (text) => extractCodexDialogue(text),
  }),
  dsh: Object.freeze({
    id: 'dsh',
    label: 'DSH',
    extract: (text) => extractDshDialogue(text),
  }),
});

/**
 * @param {unknown} provider
 * @param {Map<string, { id: string, label: string, extract: (text: unknown) => Record<string, any> }>} [registry]
 * @returns {{ id: string, label: string, extract: (text: unknown) => Record<string, any> } | null}
 */
function resolveAdapter(provider, registry) {
  const id = sanitizeProviderId(provider);
  if (id === '') return null;
  if (registry instanceof Map) return registry.get(id) ?? null;
  return BUILTIN_PROVIDERS[id] ?? null;
}

/**
 * Normalize `messages` input for any provider into turns with headings intact.
 *
 * @param {unknown} messages
 * @returns {Array<{ role: 'user' | 'assistant', content: string, sourceSeq?: number, sourceLabel?: string }>}
 */
function normalizeMessageArray(messages) {
  return extractDshDialogue(messages).turns.map((turn) => ({ ...turn }));
}

// ---------------------------------------------------------------------------
// exportDialogue -- deterministic extraction, cache reuse, atomic write
// ---------------------------------------------------------------------------

/**
 * Export (or refresh) one archived conversation.
 *
 * Cache rule: when `force` is not set and the existing manifest proves the same
 * provider / session / source identity (`mtimeMs` + `size` for a file, content
 * hash for `rawText` / `messages`), the archive is reused untouched.
 *
 * @param {{ provider?: string, sessionId?: string, sourcePath?: string, rawText?: string, messages?: unknown[], title?: string, workspaceRoot?: string, archiveRoot?: string, force?: boolean, adapters?: Map<string, any> }} [options]
 * @returns {Record<string, any>}
 */
export function exportDialogue(options = {}) {
  const adapter = resolveAdapter(options.provider, options.adapters);
  if (!adapter) return { ok: false, error: 'UNKNOWN_PROVIDER', provider: options.provider };
  const provider = adapter.id;
  const sessionId = options.sessionId == null ? '' : String(options.sessionId).trim();
  if (sessionId === '') return { ok: false, error: 'SESSION_ID_REQUIRED' };

  const paths = resolveSessionPaths({
    archiveRoot: options.archiveRoot,
    provider,
    sessionId,
  });

  const hasRawText = typeof options.rawText === 'string';
  const hasMessages = Array.isArray(options.messages);
  const sourcePath = typeof options.sourcePath === 'string' && options.sourcePath.trim() !== ''
    ? path.resolve(options.sourcePath.trim())
    : null;

  /** @type {string | null} */
  let text = hasRawText ? /** @type {string} */ (options.rawText) : null;
  let sourceMtimeMs = null;
  let sourceSize = null;
  let sourceAvailable = true;
  let missingSource = false;

  if (!hasRawText && !hasMessages && sourcePath !== null) {
    try {
      const stat = fs.statSync(sourcePath);
      if (!stat.isFile()) return { ok: false, error: 'SOURCE_NOT_FILE', sourcePath };
      text = fs.readFileSync(sourcePath, 'utf8');
      sourceMtimeMs = stat.mtimeMs;
      sourceSize = stat.size;
    } catch {
      missingSource = true;
      sourceAvailable = false;
    }
  }

  if (missingSource) {
    const cached = readExistingArchive(paths);
    if (cached.manifest) {
      return {
        ok: true,
        reused: true,
        degraded: true,
        reason: 'SOURCE_MISSING',
        provider,
        sessionId,
        dialoguePath: paths.dialoguePath,
        manifestPath: paths.manifestPath,
        manifest: cached.manifest,
        messageCount: cached.manifest.messageCount ?? cached.turns.length,
        turnCount: cached.manifest.turnCount ?? cached.manifest.turnOffsets.length,
        sourceAvailable: false,
      };
    }
    return { ok: false, error: 'SOURCE_MISSING', sourcePath, sourceAvailable: false };
  }

  if (!hasMessages && text === null && sourcePath === null) {
    return { ok: false, error: 'SOURCE_REQUIRED' };
  }

  const inputHash = hasMessages
    ? hashText(JSON.stringify(options.messages))
    : hasRawText
      ? hashText(/** @type {string} */ (text))
      : null;

  if (options.force !== true) {
    const cached = readExistingArchive(paths);
    const manifest = cached.manifest;
    if (manifest && manifest.provider === provider && String(manifest.sessionId) === sessionId) {
      let match = false;
      if (sourcePath !== null && !hasMessages && !hasRawText) {
        match =
          manifest.sourcePath === sourcePath &&
          manifest.sourceMtimeMs === sourceMtimeMs &&
          manifest.sourceSize === sourceSize;
      } else {
        match = inputHash !== null && manifest.sourceHash === inputHash;
      }
      if (match && manifest.complete === true) {
        return {
          ok: true,
          reused: true,
          provider,
          sessionId,
          dialoguePath: paths.dialoguePath,
          manifestPath: paths.manifestPath,
          manifest,
          messageCount: manifest.messageCount ?? manifest.turnCount,
          turnCount: manifest.turnCount,
        };
      }
    }
  }

  /** @type {Array<Record<string, any>>} */
  let turns = [];
  /** @type {Record<string, any>} */
  let stats = {};
  try {
    if (hasMessages) {
      turns = normalizeMessageArray(options.messages);
    } else {
      const extracted = adapter.extract(text);
      turns = Array.isArray(extracted?.turns) ? extracted.turns : [];
      stats = toObj(extracted?.stats) ?? {};
    }
  } catch (error) {
    return { ok: false, error: 'EXTRACT_FAILED', detail: error instanceof Error ? error.message : String(error) };
  }

  const rendered = renderDialogueMarkdown({
    title: options.title,
    provider,
    sessionId,
    turns,
  });

  const manifest = buildManifest({
    provider,
    sessionId,
    workspaceRoot: options.workspaceRoot,
    sourcePath,
    sourceMtimeMs,
    sourceSize: sourceSize ?? (hasRawText ? Buffer.byteLength(/** @type {string} */ (text), 'utf8') : hasMessages ? Buffer.byteLength(JSON.stringify(options.messages), 'utf8') : null),
    sourceHash: inputHash,
    turns,
    rendered,
    paths,
    complete: true,
    sourceAvailable,
  });

  try {
    writeFileAtomic(paths.dialoguePath, rendered.markdown);
    writeFileAtomic(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (error) {
    return {
      ok: false,
      error: 'WRITE_FAILED',
      detail: error instanceof Error ? error.message : String(error),
      dialoguePath: paths.dialoguePath,
      manifestPath: paths.manifestPath,
    };
  }

  return {
    ok: true,
    reused: false,
    provider,
    sessionId,
    dialoguePath: paths.dialoguePath,
    manifestPath: paths.manifestPath,
    manifest,
    turnCount: rendered.turnOffsets.length,
    messageCount: turns.length,
    byteLength: rendered.byteLength,
    sourceAvailable,
    stats,
  };
}

// ---------------------------------------------------------------------------
// appendDshDialogueTurn -- live incremental archive past the 50-message window
// ---------------------------------------------------------------------------

/**
 * Append a single DSH dialogue message and atomically refresh both artifacts.
 *
 * Re-rendering from the previous `turnOffsets` keeps byte ranges exact while
 * freeing the archive from `CONTEXT_MESSAGE_LIMIT = 50` window trimming.
 *
 * @param {{ archiveRoot?: string, provider?: string, sessionId?: string, title?: string, workspaceRoot?: string, role?: string, content?: unknown, seq?: number, sourceLabel?: string }} [options]
 * @returns {Record<string, any>}
 */
export function appendDshDialogueTurn(options = {}) {
  const provider = sanitizeProviderId(options.provider) || 'dsh';
  const sessionId = options.sessionId == null ? '' : String(options.sessionId).trim();
  if (sessionId === '') return { ok: false, error: 'SESSION_ID_REQUIRED' };

  const role = normalizeRole(options.role);
  if (role === null) return { ok: false, error: 'ROLE_NOT_ALLOWED', role: options.role };

  const body = normalizeBody(options.content);
  if (body === '') return { ok: false, error: 'CONTENT_EMPTY' };

  const paths = resolveSessionPaths({
    archiveRoot: options.archiveRoot,
    provider,
    sessionId,
  });

  const existing = readExistingArchive(paths);
  const turns = existing.turns.map((turn) => ({ ...turn }));

  const numericSeq = Number.isFinite(options.seq) ? Number(options.seq) : null;
  const previousTurn = turns[turns.length - 1];
  const previousSeq = previousTurn && Number.isFinite(previousTurn.sourceSeq) ? Number(previousTurn.sourceSeq) : null;
  if (numericSeq !== null && previousSeq !== null && numericSeq <= previousSeq) {
    return {
      ok: true,
      appended: false,
      reason: 'DUPLICATE_SEQ',
      provider,
      sessionId,
      dialoguePath: paths.dialoguePath,
      manifestPath: paths.manifestPath,
      manifest: existing.manifest,
      messageCount: turns.length,
      turnCount: turns.length,
      seq: numericSeq,
      lastSourceSeq: previousSeq,
    };
  }

  const nextTurn = { role, content: body };
  if (numericSeq !== null) nextTurn.sourceSeq = numericSeq;
  const sourceLabel = toStr(options.sourceLabel).trim();
  if (sourceLabel !== '') nextTurn.sourceLabel = sourceLabel;
  turns.push(nextTurn);

  const title =
    sanitizeTitle(options.title) ||
    sanitizeTitle(existing.manifest?.title) ||
    '';
  const workspaceRoot =
    options.workspaceRoot != null
      ? String(options.workspaceRoot)
      : existing.manifest?.workspaceRoot != null
        ? String(existing.manifest.workspaceRoot)
        : null;

  const rendered = renderDialogueMarkdown({ title, provider, sessionId, turns });
  const manifest = buildManifest({
    provider,
    sessionId,
    workspaceRoot,
    sourcePath: null,
    sourceMtimeMs: null,
    sourceSize: null,
    sourceHash: null,
    turns,
    rendered,
    paths,
    complete: true,
    sourceAvailable: false,
  });

  try {
    writeFileAtomic(paths.dialoguePath, rendered.markdown);
    writeFileAtomic(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (error) {
    return {
      ok: false,
      error: 'WRITE_FAILED',
      detail: error instanceof Error ? error.message : String(error),
      dialoguePath: paths.dialoguePath,
      manifestPath: paths.manifestPath,
    };
  }

  return {
    ok: true,
    appended: true,
    provider,
    sessionId,
    dialoguePath: paths.dialoguePath,
    manifestPath: paths.manifestPath,
    manifest,
    messageCount: turns.length,
    turnCount: rendered.turnOffsets.length,
    seq: numericSeq,
    lastSourceSeq: manifest.lastSourceSeq,
  };
}

// ---------------------------------------------------------------------------
// readDialogueSlice -- offset-exact slicing (never re-parses headings)
// ---------------------------------------------------------------------------

/**
 * Resolve the dialogue file + manifest for a slice request.
 *
 * @param {{ archiveRoot?: string, provider?: string, sessionId?: string, dialoguePath?: string, manifest?: unknown }} options
 * @returns {{ ok: true, dialoguePath: string, manifestPath: string, manifest: Record<string, any> } | { ok: false, error: string, [key: string]: unknown }}
 */
function resolveSliceTarget(options) {
  let dialoguePath = null;
  let manifestPath = null;
  if (typeof options.dialoguePath === 'string' && options.dialoguePath.trim() !== '') {
    dialoguePath = path.resolve(options.dialoguePath.trim());
    manifestPath = path.join(path.dirname(dialoguePath), MANIFEST_FILE);
  } else {
    if (options.provider == null || options.sessionId == null || String(options.sessionId).trim() === '') {
      return { ok: false, error: 'TARGET_REQUIRED' };
    }
    const paths = resolveSessionPaths({
      archiveRoot: options.archiveRoot,
      provider: options.provider,
      sessionId: options.sessionId,
    });
    dialoguePath = paths.dialoguePath;
    manifestPath = paths.manifestPath;
  }

  let manifest = null;
  const provided = toObj(options.manifest);
  if (provided && Array.isArray(provided.turnOffsets)) {
    manifest = provided;
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.turnOffsets)) manifest = parsed;
    } catch {
      manifest = null;
    }
  }
  if (!manifest) return { ok: false, error: 'MANIFEST_MISSING', manifestPath };
  if (!fs.existsSync(dialoguePath)) return { ok: false, error: 'DIALOGUE_MISSING', dialoguePath };
  return { ok: true, dialoguePath, manifestPath, manifest };
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function toPositiveInt(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

/**
 * Read a byte-exact slice of an archived conversation.
 *
 * Supports a single `turn`, a `fromTurn..toTurn` range, or the whole document;
 * `maxChars` truncates and reports `truncated: true`, `totalTurns` and
 * `returnedRange`.
 *
 * @param {{ archiveRoot?: string, provider?: string, sessionId?: string, dialoguePath?: string, manifest?: unknown, fromTurn?: number, toTurn?: number, turn?: number, maxChars?: number }} [options]
 * @returns {Record<string, any>}
 */
export function readDialogueSlice(options = {}) {
  const target = resolveSliceTarget(options);
  if (target.ok !== true) return target;
  const manifest = target.manifest;

  const offsets = [];
  for (const rawOffset of manifest.turnOffsets) {
    const offset = toObj(rawOffset);
    if (!offset) continue;
    if (!Number.isFinite(offset.startByte) || !Number.isFinite(offset.endByte)) continue;
    if (Number.isFinite(offset.turn)) offsets.push(offset);
  }
  offsets.sort((left, right) => left.turn - right.turn);
  const totalTurns = offsets.length;
  const provider = toStr(manifest.provider);
  const sessionId = toStr(manifest.sessionId);

  if (totalTurns === 0) {
    return {
      ok: true,
      provider,
      sessionId,
      dialoguePath: target.dialoguePath,
      totalTurns: 0,
      fromTurn: 0,
      toTurn: 0,
      returnedRange: { fromTurn: 0, toTurn: 0 },
      turns: [],
      text: '',
      truncated: false,
    };
  }

  /** @type {Array<Record<string, any>>} */
  let selection = [];
  if (Number.isInteger(Number(options.turn))) {
    const wanted = Number(options.turn);
    selection = offsets.filter((offset) => offset.turn === wanted);
    if (selection.length === 0) {
      return { ok: false, error: 'TURN_NOT_FOUND', turn: wanted, totalTurns, provider, sessionId };
    }
  } else {
    const fromTurn = Math.min(Math.max(toPositiveInt(options.fromTurn, 1), 1), totalTurns);
    const toTurn = Math.min(Math.max(toPositiveInt(options.toTurn, totalTurns), fromTurn), totalTurns);
    selection = offsets.filter((offset) => offset.turn >= fromTurn && offset.turn <= toTurn);
    if (selection.length === 0) {
      return { ok: false, error: 'RANGE_INVALID', fromTurn, toTurn, totalTurns, provider, sessionId };
    }
  }

  let buffer;
  try {
    buffer = fs.readFileSync(target.dialoguePath);
  } catch (error) {
    return {
      ok: false,
      error: 'DIALOGUE_UNREADABLE',
      detail: error instanceof Error ? error.message : String(error),
      dialoguePath: target.dialoguePath,
    };
  }

  const chunks = [];
  for (const offset of selection) {
    const chunk = sliceBufferUtf8(buffer, offset.startByte, offset.endByte);
    if (chunk !== '') chunks.push(chunk);
  }

  const limit = Number.isFinite(options.maxChars) && Number(options.maxChars) > 0
    ? Math.floor(Number(options.maxChars))
    : DEFAULT_SLICE_MAX_CHARS;
  let text = chunks.join('\n');
  let truncated = false;
  if (text.length > limit) {
    text = text.slice(0, limit);
    truncated = true;
  }

  const fromTurn = selection[0].turn;
  const toTurn = selection[selection.length - 1].turn;
  return {
    ok: true,
    provider,
    sessionId,
    dialoguePath: target.dialoguePath,
    fromTurn,
    toTurn,
    returnedRange: { fromTurn, toTurn },
    totalTurns,
    turns: selection.map((offset) => ({
      turn: offset.turn,
      role: offset.role,
      heading: offset.heading,
      startLine: offset.startLine,
      endLine: offset.endLine,
      startByte: offset.startByte,
      endByte: offset.endByte,
      ...(Number.isFinite(offset.sourceSeq) ? { sourceSeq: offset.sourceSeq } : {}),
    })),
    text,
    truncated,
    maxChars: limit,
  };
}

// ---------------------------------------------------------------------------
// extractEvidenceForTurn -- compact non-text evidence around one turn
// ---------------------------------------------------------------------------

/**
 * Describe one non-dialogue event line, or `null` when it is pure noise.
 *
 * @param {string} provider
 * @param {Record<string, any>} record
 * @param {number} line
 * @returns {string | null}
 */
function describeEvidence(provider, record, line) {
  const prefix = `[L${line}]`;
  if (provider === 'codex') {
    const type = toStr(record.type);
    const payload = toObj(record.payload) ?? {};

    if (type === 'response_item') {
      const itemType = toStr(payload.type);
      if (CODEX_TOOL_CALL_TYPES.has(itemType)) {
        const name = toStr(payload.name) || itemType;
        const args = payload.arguments ?? payload.input ?? payload.query ?? payload.command ?? '';
        const rendered = typeof args === 'string' ? args : JSON.stringify(args);
        return `${prefix} tool_call ${name}${rendered ? `: ${clip(rendered)}` : ''}`;
      }
      if (CODEX_TOOL_OUTPUT_TYPES.has(itemType)) {
        const output = payload.output ?? payload.result ?? '';
        const rendered = typeof output === 'string' ? output : JSON.stringify(output);
        return `${prefix} tool_result: ${clip(rendered)}`;
      }
      if (itemType === 'message' || itemType === '') return null;
      return `${prefix} item ${itemType}`;
    }

    if (type === 'event_msg') {
      const eventType = toStr(payload.type);
      if (eventType === 'exec_command_begin') return `${prefix} exec: ${clip(payload.command)}`;
      if (eventType === 'exec_command_end') return `${prefix} exec_end (exit ${clip(payload.exit_code ?? '?', 12)})`;
      if (eventType === 'error') return `${prefix} error: ${clip(payload.message)}`;
      if (eventType === 'task_started') return `${prefix} status: task_started`;
      if (eventType === 'task_complete') return `${prefix} status: task_complete`;
      if (eventType === 'user_message' || eventType === 'agent_message' || eventType === 'token_count') return null;
      return null;
    }

    if (type === 'reasoning') return `${prefix} reasoning`;
    if (type === 'turn_context') return null;
    const item = toObj(record.item);
    if (item && CODEX_TOOL_CALL_TYPES.has(toStr(item.type))) {
      return `${prefix} tool_call ${toStr(item.name) || toStr(item.type)}`;
    }
    return null;
  }

  if (provider === 'agy') {
    const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
    if (toolCalls.length > 0) {
      const names = toolCalls
        .map((call) => {
          const callObj = toObj(call);
          if (!callObj) return 'tool';
          return toStr(callObj.name) || toStr(toObj(callObj.function)?.name) || toStr(callObj.type) || 'tool';
        })
        .join(', ');
      return `${prefix} tool_call ${names}`;
    }
    if (toStr(record.source) === 'MODEL' && toStr(record.type) === 'PLANNER_RESPONSE') return null;
    if (toStr(record.source) === 'USER_EXPLICIT' && toStr(record.type) === 'USER_INPUT') return null;
    if (typeof record.thinking === 'string' && record.thinking.trim() !== '') return `${prefix} thinking`;
    if (toStr(record.type) === 'SYSTEM_MESSAGE' || toStr(record.type) === 'GENERIC') return null;
    const status = toStr(record.status);
    if (status !== '' && status !== 'DONE') return `${prefix} status: ${status}`;
    return null;
  }

  if (provider === 'dsh') {
    if (toStr(record.role) === 'tool' || toStr(record.type) === 'tool_call' || toStr(record.type) === 'tool_result') {
      const name = toStr(record.name) || toStr(record.tool) || toStr(record.type);
      const summary = record.content ?? record.text ?? record.output ?? '';
      return `${prefix} tool ${name}${summary ? `: ${clip(summary)}` : ''}`;
    }
    return null;
  }

  return null;
}

/**
 * Collect evidence from a JSONL transcript window.
 *
 * @param {string} provider
 * @param {string} rawText
 * @param {number} startLine
 * @param {number} endLine
 * @param {number} budget
 * @returns {{ items: string[], truncated: boolean }}
 */
function collectJsonlEvidence(provider, rawText, startLine, endLine, budget) {
  const lines = String(rawText ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const items = [];
  let used = 0;
  let truncated = false;
  for (let index = Math.max(0, startLine - 1); index < Math.min(endLine, lines.length); index += 1) {
    if (items.length >= MAX_EVIDENCE_ITEMS) {
      truncated = true;
      break;
    }
    const raw = lines[index].trim();
    if (raw === '') continue;
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      continue;
    }
    const recordObj = toObj(record);
    if (!recordObj) continue;
    const descriptor = describeEvidence(provider, recordObj, index + 1);
    if (descriptor === null) continue;
    if (used + descriptor.length + 1 > budget) {
      truncated = true;
      break;
    }
    items.push(descriptor);
    used += descriptor.length + 1;
  }
  return { items, truncated };
}

/**
 * @param {unknown} text
 * @returns {Array<unknown> | null}
 */
function tryParseJsonArray(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Return compact evidence (tool names, statuses) for one dialogue turn, without
 * dumping the full raw transcript.
 *
 * @param {{ provider?: string, rawText?: string, turn?: number, maxChars?: number }} [options]
 * @returns {Record<string, any>}
 */
export function extractEvidenceForTurn(options = {}) {
  const provider = sanitizeProviderId(options.provider);
  if (provider === '' || BUILTIN_PROVIDERS[provider] === undefined) {
    return { ok: false, error: 'UNKNOWN_PROVIDER', provider: options.provider };
  }
  const turnNumber = Number(options.turn);
  if (!Number.isInteger(turnNumber) || turnNumber < 1) {
    return { ok: false, error: 'TURN_INVALID', turn: options.turn };
  }
  const rawText = typeof options.rawText === 'string' ? options.rawText : '';
  const budget = Number.isFinite(options.maxChars) && Number(options.maxChars) > 0
    ? Math.floor(Number(options.maxChars))
    : DEFAULT_EVIDENCE_MAX_CHARS;

  const extracted = BUILTIN_PROVIDERS[provider].extract(rawText);
  const turns = Array.isArray(extracted?.turns) ? extracted.turns : [];
  const target = turns[turnNumber - 1];
  if (!target) {
    return { ok: false, error: 'TURN_NOT_FOUND', turn: turnNumber, totalTurns: turns.length, provider };
  }

  const startLine = Number.isFinite(target.sourceLine) ? Number(target.sourceLine) : 1;
  const nextTurn = turns[turnNumber];
  const nextStart = nextTurn && Number.isFinite(nextTurn.sourceLine) ? Number(nextTurn.sourceLine) : null;
  const endLine = nextStart !== null ? Math.max(startLine, nextStart - 1) : startLine + EVIDENCE_TAIL_LINES;

  let items = [];
  let truncated = false;

  if (provider === 'dsh') {
    const messages = tryParseJsonArray(rawText);
    if (messages) {
      let used = 0;
      for (let index = startLine; index < Math.min(endLine, messages.length); index += 1) {
        if (items.length >= MAX_EVIDENCE_ITEMS) {
          truncated = true;
          break;
        }
        const message = toObj(messages[index]);
        if (!message) continue;
        const descriptor = describeEvidence('dsh', message, index + 1);
        if (descriptor === null) continue;
        if (used + descriptor.length + 1 > budget) {
          truncated = true;
          break;
        }
        items.push(descriptor);
        used += descriptor.length + 1;
      }
    } else {
      const collected = collectJsonlEvidence('dsh', rawText, startLine, endLine, budget);
      items = collected.items;
      truncated = collected.truncated;
    }
  } else {
    const collected = collectJsonlEvidence(provider, rawText, startLine, endLine, budget);
    items = collected.items;
    truncated = collected.truncated;
  }

  return {
    ok: true,
    provider,
    turn: turnNumber,
    totalTurns: turns.length,
    window: { fromLine: startLine, toLine: endLine },
    evidence: items,
    text: items.join('\n'),
    truncated,
    maxChars: budget,
  };
}

// ---------------------------------------------------------------------------
// createDialogueExporter -- pluggable, trimmable facade
// ---------------------------------------------------------------------------

/**
 * Build a dialogue archive facade with an explicit provider set.
 *
 * `createDialogueExporter({ providers: ['dsh', 'agy'] })` carries **zero** Codex
 * surface at runtime, so a dual-end bridge can reuse this module unchanged.
 *
 * @param {{ providers?: Array<string | { id?: string, label?: string, extract?: Function }>, archiveRoot?: string }} [config]
 * @returns {{
 *   archiveRoot: string,
 *   providers: string[],
 *   hasProvider: (provider: string) => boolean,
 *   resolveArchiveRoot: (overrideDir?: string) => string,
 *   resolveSessionPaths: (options?: { provider?: string, sessionId?: string, archiveRoot?: string }) => Record<string, any>,
 *   exportDialogue: (options?: Record<string, any>) => Record<string, any>,
 *   appendDshDialogueTurn: (options?: Record<string, any>) => Record<string, any>,
 *   readDialogueSlice: (options?: Record<string, any>) => Record<string, any>,
 *   extractDialogue: (options?: Record<string, any>) => Record<string, any>,
 *   extractEvidenceForTurn: (options?: Record<string, any>) => Record<string, any>,
 * }}
 */
export function createDialogueExporter(config = {}) {
  const requested = Array.isArray(config.providers) && config.providers.length > 0
    ? config.providers
    : Object.keys(BUILTIN_PROVIDERS);
  /** @type {Map<string, { id: string, label: string, extract: (text: unknown) => Record<string, any> }>} */
  const registry = new Map();

  for (const entry of requested) {
    if (typeof entry === 'string') {
      const id = sanitizeProviderId(entry);
      const builtin = BUILTIN_PROVIDERS[id];
      if (!builtin) throw new TypeError(`UNKNOWN_PROVIDER: ${entry}`);
      registry.set(id, builtin);
      continue;
    }
    const adapterObj = toObj(entry);
    if (!adapterObj) throw new TypeError('UNKNOWN_PROVIDER: adapter object required');
    const id = sanitizeProviderId(adapterObj.id);
    if (id === '') throw new TypeError('UNKNOWN_PROVIDER: adapter id required');
    registry.set(id, {
      id,
      label: toStr(adapterObj.label) || providerLabel(id),
      extract:
        typeof adapterObj.extract === 'function'
          ? /** @type {(text: unknown) => Record<string, any>} */ (adapterObj.extract)
          : () => ({ ok: true, provider: id, turns: [], stats: {} }),
    });
  }

  const defaultArchiveRoot = resolveArchiveRoot(config.archiveRoot);

  return {
    archiveRoot: defaultArchiveRoot,
    providers: [...registry.keys()],
    hasProvider: (provider) => registry.has(sanitizeProviderId(provider)),
    resolveArchiveRoot: (overrideDir) => resolveArchiveRoot(overrideDir ?? defaultArchiveRoot),
    resolveSessionPaths: (options = {}) =>
      resolveSessionPaths({
        archiveRoot: options.archiveRoot ?? defaultArchiveRoot,
        provider: options.provider,
        sessionId: options.sessionId,
      }),
    exportDialogue: (options = {}) => {
      const id = sanitizeProviderId(options.provider);
      if (id === '') return { ok: false, error: 'PROVIDER_REQUIRED' };
      if (!registry.has(id)) return { ok: false, error: 'UNKNOWN_PROVIDER', provider: id };
      return exportDialogue({
        ...options,
        provider: id,
        archiveRoot: options.archiveRoot ?? defaultArchiveRoot,
        adapters: registry,
      });
    },
    appendDshDialogueTurn: (options = {}) => {
      if (!registry.has('dsh')) return { ok: false, error: 'UNKNOWN_PROVIDER', provider: 'dsh' };
      return appendDshDialogueTurn({
        ...options,
        archiveRoot: options.archiveRoot ?? defaultArchiveRoot,
      });
    },
    readDialogueSlice: (options = {}) =>
      readDialogueSlice({
        ...options,
        archiveRoot: options.archiveRoot ?? defaultArchiveRoot,
      }),
    extractDialogue: (options = {}) => {
      const id = sanitizeProviderId(options.provider);
      if (id === '') return { ok: false, error: 'PROVIDER_REQUIRED' };
      const adapter = registry.get(id);
      if (!adapter) return { ok: false, error: 'UNKNOWN_PROVIDER', provider: id };
      if (Array.isArray(options.messages)) {
        return { ok: true, provider: id, turns: normalizeMessageArray(options.messages), stats: {} };
      }
      try {
        return adapter.extract(options.rawText);
      } catch (error) {
        return { ok: false, error: 'EXTRACT_FAILED', detail: error instanceof Error ? error.message : String(error) };
      }
    },
    extractEvidenceForTurn: (options = {}) => {
      const id = sanitizeProviderId(options.provider);
      if (!registry.has(id)) return { ok: false, error: 'UNKNOWN_PROVIDER', provider: id || options.provider };
      return extractEvidenceForTurn({ ...options, provider: id });
    },
  };
}
