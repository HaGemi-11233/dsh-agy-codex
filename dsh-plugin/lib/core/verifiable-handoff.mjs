import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const GIT_TIMEOUT_MS = 5000;
const EXCLUDED_DIRTY_PREFIXES = ['.dsh-context', '.dsh-ops'];
const ENVELOPE_META_RE = /<!--\s*bridge-handoff-meta:\s*([\s\S]*?)\s*-->/;

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const child = value[key];
    if (child === undefined) continue;
    sorted[key] = canonicalize(child);
  }
  return sorted;
}

export function computeEvidenceRef(payload) {
  const serialized = typeof payload === 'string'
    ? payload
    : (JSON.stringify(canonicalize(payload)) ?? 'null');
  const digest = createHash('sha256').update(serialized, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

export function normalizeRelPath(p) {
  let value = String(p ?? '').replace(/\\/g, '/');
  if (/^\/+$/.test(value)) return '/';
  while (value.startsWith('./')) value = value.slice(2);
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value;
}

function normalizeStringArray(list, { normalizePath = false } = {}) {
  const source = list == null ? [] : Array.isArray(list) ? list : [list];
  const out = [];
  const seen = new Set();
  for (const item of source) {
    if (item == null) continue;
    let value = String(item);
    if (normalizePath) value = normalizeRelPath(value);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function runGit(repoRoot, args) {
  if (!repoRoot) return { ok: false, stdout: '' };
  try {
    const result = spawnSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    });
    if (result.error || result.status !== 0) {
      return { ok: false, stdout: String(result.stdout || '') };
    }
    return { ok: true, stdout: String(result.stdout || '') };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function readGitHead(repoRoot) {
  const result = runGit(repoRoot, ['rev-parse', 'HEAD']);
  if (!result.ok) return null;
  const head = result.stdout.trim();
  return head || null;
}

function parseNameOnlyOutput(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return normalizeStringArray(lines, { normalizePath: true });
}

function isExcludedDirtyPath(filePath) {
  return EXCLUDED_DIRTY_PREFIXES.some(
    (prefix) => filePath === prefix || filePath.startsWith(`${prefix}/`),
  );
}

function unquotePorcelainPath(entry) {
  if (entry.startsWith('"') && entry.endsWith('"')) {
    try {
      return JSON.parse(entry);
    } catch {
      return entry.slice(1, -1);
    }
  }
  return entry;
}

function collectDirtyFiles(repoRoot) {
  const result = runGit(repoRoot, ['status', '--porcelain', '-uall']);
  if (!result.ok) return [];
  const files = [];
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let entry = rawLine.slice(3);
    const arrowIndex = entry.indexOf(' -> ');
    if (arrowIndex !== -1) entry = entry.slice(arrowIndex + 4);
    entry = unquotePorcelainPath(entry);
    const normalized = normalizeRelPath(entry);
    if (!normalized || isExcludedDirtyPath(normalized)) continue;
    files.push(normalized);
  }
  return normalizeStringArray(files);
}

export function createVerifiableHandoff({
  repoRoot,
  runId,
  changedFiles = [],
  verified = [],
  pending = [],
  invalidatedBy = [],
  evidenceData = null,
  summaryText = '',
  baseCommit = undefined,
} = {}) {
  const normalizedRunId = String(runId || '');
  const resolvedBaseCommit = baseCommit === undefined ? readGitHead(repoRoot) : baseCommit;
  const normalizedChangedFiles = normalizeStringArray(changedFiles, { normalizePath: true });
  const normalizedVerified = normalizeStringArray(verified);
  const normalizedPending = normalizeStringArray(pending);
  const normalizedInvalidatedBy = normalizeStringArray(invalidatedBy, { normalizePath: true });
  const normalizedSummary = summaryText == null ? '' : String(summaryText);

  const evidencePayload = evidenceData !== null
    ? evidenceData
    : {
        runId: normalizedRunId,
        baseCommit: resolvedBaseCommit,
        changedFiles: normalizedChangedFiles,
        verified: normalizedVerified,
        pending: normalizedPending,
        summaryText: normalizedSummary,
      };
  const evidenceRef = computeEvidenceRef(evidencePayload);

  return {
    schemaVersion: 1,
    runId: normalizedRunId,
    baseCommit: resolvedBaseCommit,
    changedFiles: normalizedChangedFiles,
    verified: normalizedVerified,
    pending: normalizedPending,
    evidenceRef,
    invalidatedBy: normalizedInvalidatedBy,
    createdAt: new Date().toISOString(),
  };
}

export function formatHandoffEnvelope(handoff, summaryText = '') {
  const rawJson = JSON.stringify(handoff) ?? 'null';
  const safeJson = rawJson.replace(/-->/g, '--\\u003e');
  const meta = `<!-- bridge-handoff-meta: ${safeJson} -->`;
  const summary = summaryText == null ? '' : String(summaryText);
  return summary ? `${meta}\n${summary}` : meta;
}

export function parseHandoffEnvelope(text) {
  if (typeof text !== 'string') return null;
  const match = ENVELOPE_META_RE.exec(text);
  if (!match) return null;
  let handoff;
  try {
    handoff = JSON.parse(match[1]);
  } catch {
    return null;
  }
  let remainder = `${text.slice(0, match.index)}${text.slice(match.index + match[0].length)}`;
  if (remainder.startsWith('\r\n')) remainder = remainder.slice(2);
  else if (remainder.startsWith('\n')) remainder = remainder.slice(1);
  return { handoff, summaryText: remainder };
}

export function matchInvalidators(touchedFiles = [], invalidatedBy = []) {
  const touched = normalizeStringArray(touchedFiles, { normalizePath: true });
  const rules = normalizeStringArray(invalidatedBy, { normalizePath: true });
  const matches = [];
  const matchedFiles = [];
  const seenFiles = new Set();

  for (const file of touched) {
    let matched = false;
    for (const rule of rules) {
      let prefix = rule;
      if (prefix.endsWith('/**')) prefix = prefix.slice(0, -3);
      if (!prefix) continue;
      if (file === prefix || file.startsWith(`${prefix}/`)) {
        matches.push({ file, rule });
        matched = true;
      }
    }
    if (matched && !seenFiles.has(file)) {
      seenFiles.add(file);
      matchedFiles.push(file);
    }
  }

  Object.defineProperty(matches, 'matchedFiles', {
    value: matchedFiles,
    enumerable: false,
    configurable: true,
  });
  return matches;
}

export function validateHandoffAgainstHead({
  repoRoot,
  handoff,
  evidenceData = undefined,
  currentHead = undefined,
  driftedFiles = undefined,
  dirtyFiles = undefined,
} = {}) {
  const safeHandoff = handoff && typeof handoff === 'object' ? handoff : {};
  const verified = Array.isArray(safeHandoff.verified) ? [...safeHandoff.verified] : [];
  const head = currentHead !== undefined ? currentHead : readGitHead(repoRoot);

  if (evidenceData !== undefined && computeEvidenceRef(evidenceData) !== safeHandoff.evidenceRef) {
    return {
      ok: false,
      status: 'tampered',
      reason: 'evidence_hash_mismatch',
      stillValid: [],
      invalidated: [...verified],
      matchedInvalidators: [],
      currentHead: head,
    };
  }

  if (!safeHandoff.baseCommit || !head) {
    return {
      ok: true,
      status: 'unverified_no_git',
      reason: 'no_git_baseline',
      stillValid: [...verified],
      invalidated: [],
      matchedInvalidators: [],
      currentHead: head,
    };
  }

  let baseCommitUnreachable = false;
  let resolvedDriftedFiles;
  if (driftedFiles !== undefined) {
    resolvedDriftedFiles = normalizeStringArray(driftedFiles, { normalizePath: true });
  } else if (head !== safeHandoff.baseCommit) {
    const diff = runGit(repoRoot, ['diff', '--name-only', `${safeHandoff.baseCommit}..HEAD`]);
    if (diff.ok) {
      resolvedDriftedFiles = parseNameOnlyOutput(diff.stdout);
    } else {
      resolvedDriftedFiles = [];
      baseCommitUnreachable = true;
    }
  } else {
    resolvedDriftedFiles = [];
  }

  const resolvedDirtyFiles = dirtyFiles !== undefined
    ? normalizeStringArray(dirtyFiles, { normalizePath: true })
    : collectDirtyFiles(repoRoot);

  if (baseCommitUnreachable) {
    return {
      ok: false,
      status: 'invalidated',
      reason: 'base_commit_unreachable',
      stillValid: [],
      invalidated: [...verified],
      matchedInvalidators: [],
      currentHead: head,
    };
  }

  const allTouched = normalizeStringArray(
    [...resolvedDriftedFiles, ...resolvedDirtyFiles],
    { normalizePath: true },
  );
  const matchedInvalidators = matchInvalidators(allTouched, safeHandoff.invalidatedBy || []);

  if (matchedInvalidators.length > 0) {
    return {
      ok: false,
      status: 'invalidated',
      reason: 'invalidated_by_changes',
      stillValid: [],
      invalidated: [...verified],
      matchedInvalidators,
      driftedFiles: resolvedDriftedFiles,
      dirtyFiles: resolvedDirtyFiles,
      currentHead: head,
    };
  }

  if (head === safeHandoff.baseCommit && resolvedDirtyFiles.length === 0) {
    return {
      ok: true,
      status: 'valid',
      reason: 'head_matches_base',
      stillValid: [...verified],
      invalidated: [],
      matchedInvalidators: [],
      driftedFiles: [],
      dirtyFiles: [],
      currentHead: head,
    };
  }

  return {
    ok: true,
    status: 'valid_with_drift',
    reason: 'unrelated_changes_only',
    stillValid: [...verified],
    invalidated: [],
    matchedInvalidators: [],
    driftedFiles: resolvedDriftedFiles,
    dirtyFiles: resolvedDirtyFiles,
    currentHead: head,
  };
}

// ---------------------------------------------------------------------------
// Wave 2-A: slim handoff packet (<= 4k tokens / 12k chars budget)
// ---------------------------------------------------------------------------

export const SLIM_HANDOFF_MAX_TOKENS = 4000;
export const SLIM_HANDOFF_MAX_CHARS = 12000;

const SLIM_ANCHOR_RE = /^(.+):L?(\d+)-L?(\d+)$/;

function estimateSlimHandoffTokens(serialized) {
  if (!serialized) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (const ch of serialized) {
    if (ch.codePointAt(0) <= 0x7f) asciiChars += 1;
    else nonAsciiChars += 1;
  }
  return Math.ceil(asciiChars / 4) + nonAsciiChars;
}

function isValidSlimAnchor(anchor) {
  if (typeof anchor !== 'string') return false;
  const match = SLIM_ANCHOR_RE.exec(anchor.trim());
  if (!match) return false;
  const start = Number(match[2]);
  const end = Number(match[3]);
  return Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start;
}

/**
 * Validate the structure and size budget of a slim handoff packet.
 *
 * Required shape:
 *   goal (non-empty string), anchors (file:L1-L2 array), evidence (facts),
 *   openItems (array), verifyCmd (non-empty acceptance command).
 *
 * @param {unknown} packet
 * @param {{ maxTokens?: number, maxChars?: number }} [opts]
 * @returns {{
 *   ok: boolean, code: string | null, errors: string[],
 *   tokens: number, chars: number, maxTokens: number, maxChars: number,
 *   overByTokens: number, overByChars: number,
 *   excessTokens: number, excessChars: number, overBy: { tokens: number, chars: number },
 *   overBudget: boolean, message?: string,
 * }}
 */
export function validateSlimHandoff(packet, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const maxTokensRaw = Number(options.maxTokens);
  const maxCharsRaw = Number(options.maxChars);
  const maxTokens = Number.isFinite(maxTokensRaw) && maxTokensRaw > 0
    ? maxTokensRaw
    : SLIM_HANDOFF_MAX_TOKENS;
  const maxChars = Number.isFinite(maxCharsRaw) && maxCharsRaw > 0
    ? maxCharsRaw
    : SLIM_HANDOFF_MAX_CHARS;

  if (packet === null || typeof packet !== 'object' || Array.isArray(packet)) {
    return {
      ok: false,
      code: 'SLIM_HANDOFF_INVALID_PACKET',
      errors: ['slim handoff packet must be a non-null object'],
      tokens: 0,
      chars: 0,
      maxTokens,
      maxChars,
      overByTokens: 0,
      overByChars: 0,
      excessTokens: 0,
      excessChars: 0,
      overBy: { tokens: 0, chars: 0 },
      overBudget: false,
    };
  }

  let serialized;
  try {
    serialized = JSON.stringify(packet);
  } catch {
    serialized = null;
  }
  if (typeof serialized !== 'string') {
    return {
      ok: false,
      code: 'SLIM_HANDOFF_INVALID_PACKET',
      errors: ['slim handoff packet is not JSON-serializable'],
      tokens: 0,
      chars: 0,
      maxTokens,
      maxChars,
      overByTokens: 0,
      overByChars: 0,
      excessTokens: 0,
      excessChars: 0,
      overBy: { tokens: 0, chars: 0 },
      overBudget: false,
    };
  }

  const chars = serialized.length;
  const tokens = estimateSlimHandoffTokens(serialized);
  const overByTokens = Math.max(0, tokens - maxTokens);
  const overByChars = Math.max(0, chars - maxChars);
  const overBy = { tokens: overByTokens, chars: overByChars };

  if (overByTokens > 0 || overByChars > 0) {
    return {
      ok: false,
      code: 'SLIM_HANDOFF_OVER_BUDGET',
      errors: [
        `slim handoff exceeds budget: ${tokens}/${maxTokens} tokens (+${overByTokens}), ${chars}/${maxChars} chars (+${overByChars})`,
      ],
      tokens,
      chars,
      maxTokens,
      maxChars,
      overByTokens,
      overByChars,
      excessTokens: overByTokens,
      excessChars: overByChars,
      overBy,
      overBudget: true,
      message: `SLIM_HANDOFF_OVER_BUDGET: over by ${overByTokens} tokens and ${overByChars} chars`,
    };
  }

  const errors = [];
  if (typeof packet.goal !== 'string' || packet.goal.trim() === '') {
    errors.push('goal must be a non-empty string');
  }

  if (!Array.isArray(packet.anchors) || packet.anchors.length === 0) {
    errors.push('anchors must be a non-empty array of file:L1-L2 anchors');
  } else {
    for (const anchor of packet.anchors) {
      if (!isValidSlimAnchor(anchor)) {
        errors.push(`invalid anchor (expected file:L1-L2): ${String(anchor)}`);
      }
    }
  }

  const evidenceOk = typeof packet.evidence === 'string'
    ? packet.evidence.trim() !== ''
    : Array.isArray(packet.evidence)
      && packet.evidence.length > 0
      && packet.evidence.every((item) => typeof item === 'string' && item.trim() !== '');
  if (!evidenceOk) {
    errors.push('evidence must be a non-empty string or non-empty string array');
  }

  const openItemsOk = Array.isArray(packet.openItems)
    ? packet.openItems.every((item) => typeof item === 'string')
    : typeof packet.openItems === 'string';
  if (!openItemsOk) {
    errors.push('openItems must be a string array (may be empty)');
  }

  if (typeof packet.verifyCmd !== 'string' || packet.verifyCmd.trim() === '') {
    errors.push('verifyCmd must be a non-empty string');
  }

  if (errors.length > 0) {
    return {
      ok: false,
      code: 'SLIM_HANDOFF_INVALID_FIELD',
      errors,
      tokens,
      chars,
      maxTokens,
      maxChars,
      overByTokens: 0,
      overByChars: 0,
      excessTokens: 0,
      excessChars: 0,
      overBy: { tokens: 0, chars: 0 },
      overBudget: false,
    };
  }

  return {
    ok: true,
    code: null,
    errors: [],
    tokens,
    chars,
    maxTokens,
    maxChars,
    overByTokens: 0,
    overByChars: 0,
    excessTokens: 0,
    excessChars: 0,
    overBy: { tokens: 0, chars: 0 },
    overBudget: false,
  };
}

/**
 * Create a slim handoff packet while reusing createVerifiableHandoff's
 * git-head / evidenceRef capabilities.
 *
 * @param {Record<string, any>} [input]
 * @returns {Record<string, any>}
 */
export function createSlimHandoff(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const goal = source.goal == null ? '' : String(source.goal).trim();
  const anchors = normalizeStringArray(source.anchors);
  const evidence = normalizeStringArray(source.evidence);
  const openItems = normalizeStringArray(source.openItems);
  const verifyCmd = source.verifyCmd == null ? '' : String(source.verifyCmd).trim();

  const base = createVerifiableHandoff({
    repoRoot: source.repoRoot,
    runId: source.runId,
    changedFiles: source.changedFiles,
    verified: source.verified,
    pending: source.pending,
    invalidatedBy: source.invalidatedBy,
    evidenceData: source.evidenceData ?? null,
    summaryText: source.summaryText,
    baseCommit: source.baseCommit,
  });

  return {
    schemaVersion: 1,
    kind: 'slim-handoff',
    goal,
    anchors,
    evidence,
    openItems,
    verifyCmd,
    runId: base.runId,
    baseCommit: base.baseCommit,
    changedFiles: base.changedFiles,
    verified: base.verified,
    pending: base.pending,
    invalidatedBy: base.invalidatedBy,
    evidenceRef: base.evidenceRef,
    createdAt: base.createdAt,
  };
}
