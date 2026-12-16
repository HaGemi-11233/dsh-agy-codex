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
