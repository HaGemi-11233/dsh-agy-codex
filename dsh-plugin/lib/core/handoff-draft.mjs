/**
 * Manual new-session continuation draft core (Batch C / C-3, tightened in
 * Batch D / Wave 1 / Chunk H).
 *
 * This module is deliberately dependency-free (Node >= 22 built-ins plus the
 * pure local archive policy) and has two layers:
 *
 *   1. `buildHandoffBrief` / `verifyWorkspaceRoots`: pure-ish preview and
 *      fail-closed workspace metadata checks.
 *   2. `HandoffDraftManager`: a persisted, idempotent state machine
 *      (`draft_prepared` -> `session_created` -> `draft_seeded` -> `sent`)
 *      with an explicit `create_uncertain` reconciliation state.
 *
 * Safety invariants:
 *   - A brief is never larger than 4096 UTF-8 bytes and never drops the fixed
 *     billing/read-access notice silently.
 *   - A new session is only created after every original workspace root has
 *     been verified. An unverified workspace produces a local draft only.
 *   - Repeated/concurrent triggers for the same (sourceSessionId, handoffKey)
 *     share one handoffId and never call createSession twice.
 *   - A timed-out or ambiguous creation enters `create_uncertain`; the manager
 *     refuses to create a second empty session until the existing target is
 *     reconciled explicitly.
 *   - Copying a draft only records `deliveryState = 'draft_copied'`. Only a
 *     composer write plus read-back verification records `draft_seeded`.
 *   - `sentEvidence.verified` is true only after a real first-message receipt
 *     or an explicit trusted `recordSentEvidence` call. A copied or seeded
 *     draft can never authorize automatic old-session archiving.
 *   - An explicit `archiveOldSession: false` always revokes an earlier true,
 *     and a user unarchive permanently blocks automatic archiving for that
 *     handoff.
 *   - In-flight jobs keep their original owner unless an explicit
 *     `reassignInFlightJob` call records the previous owner.
 *   - The old session's unsent draft is snapshotted verbatim and never
 *     overwritten or cleared by this manager.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  ARCHIVE_ACTIVE_JOB_STATUSES,
  ARCHIVE_STATES,
  applyUnarchiveRestored,
  evaluateAutoArchiveEligibility,
  evaluateManualArchiveAllowed,
} from './archive-policy.mjs';

export {
  ARCHIVE_STATES,
  applyUnarchiveRestored,
  evaluateAutoArchiveEligibility,
  evaluateManualArchiveAllowed,
};

export const MAX_BRIEF_BYTES = 4096;

export const BILLING_NOTICE =
  '本地零费用整理草稿：仅整理与预览草稿，不自动发送消息；向新会话发送首条消息将开始模型计费。仅传引用不等于自动获得旧会话读取权。';

export const HANDOFF_STATES = Object.freeze([
  'draft_prepared',
  'session_created',
  'create_uncertain',
  'draft_seeded',
  'sent',
]);

export const HANDOFF_STATE = Object.freeze({
  DRAFT_PREPARED: 'draft_prepared',
  SESSION_CREATED: 'session_created',
  CREATE_UNCERTAIN: 'create_uncertain',
  DRAFT_COPIED: 'draft_copied',
  DRAFT_SEEDED: 'draft_seeded',
  SENT: 'sent',
  DRAFT_LOCAL_ONLY: 'draft_local_only',
});

/** How the prepared brief reaches the target session's composer. */
export const DELIVERY_METHODS = Object.freeze(['clipboard', 'manual', 'composer']);

/**
 * Delivery progress for the draft itself. `draft_copied` and `draft_seeded`
 * are deliberately distinct and neither one authorizes archiving.
 */
export const DELIVERY_STATES = Object.freeze([
  'not_delivered',
  'draft_copied',
  'draft_seeded',
  'sent',
]);

export const DELIVERY_STATE = Object.freeze({
  NOT_DELIVERED: 'not_delivered',
  DRAFT_COPIED: 'draft_copied',
  DRAFT_SEEDED: 'draft_seeded',
  SENT: 'sent',
});

export const WORKSPACE_METADATA_UNVERIFIED = 'WORKSPACE_METADATA_UNVERIFIED';

const SCHEMA_VERSION = 1;
const SECTION_DEFS = Object.freeze([
  { key: 'decisions', title: '关键决策', priority: 5 },
  { key: 'openItems', title: '未决事项', priority: 4 },
  { key: 'fileAnchors', title: '文件锚点', priority: 3 },
  { key: 'inFlightJobRefs', title: '在途任务只读引用', priority: 1 },
  { key: 'workspaceRoots', title: '工作区根', priority: 2 },
]);

let atomicTempCounter = 0;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

function normalizeIdentifier(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function normalizeDeliveryMethod(value, fallback = 'composer') {
  const text = normalizeIdentifier(value).toLowerCase();
  return DELIVERY_METHODS.includes(text) ? text : fallback;
}

function normalizeDeliveryState(value, fallback = 'not_delivered') {
  const text = normalizeIdentifier(value);
  return DELIVERY_STATES.includes(text) ? text : fallback;
}

function normalizeObservedAt(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : fallback;
  }
  if (typeof value === 'string') return value.trim() || fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

function isActiveBridgeJobStatus(value) {
  return ARCHIVE_ACTIVE_JOB_STATUSES.includes(normalizeIdentifier(value).toLowerCase());
}

function countActiveBridgeJobs(record) {
  if (!isObject(record)) return null;
  if (typeof record.activeBridgeJobCount === 'number' && Number.isFinite(record.activeBridgeJobCount)) {
    return record.activeBridgeJobCount;
  }
  const refs = Array.isArray(record.inFlightJobRefs)
    ? record.inFlightJobRefs
    : Array.isArray(record.inFlightJobs)
      ? record.inFlightJobs
      : null;
  if (!refs) return null;
  let count = 0;
  for (const ref of refs) {
    if (!isObject(ref)) continue;
    if (isActiveBridgeJobStatus(ref.status ?? ref.state)) count += 1;
  }
  return count;
}

function resolvePilotEffectiveActive(source) {
  if (!isObject(source)) return false;
  if (typeof source.pilotEffectiveActive === 'boolean') return source.pilotEffectiveActive;
  const pilots = source.pilots;
  if (isObject(pilots)) {
    const entry = pilots.autoArchiveOldSession ?? pilots['pilots.autoArchiveOldSession'];
    if (isObject(entry) && entry.effectiveActive === true) return true;
  }
  return false;
}

function toBoolean(value) {
  return value === true;
}

function byteLength(text) {
  return Buffer.byteLength(String(text), 'utf8');
}

function cutUtf8(text, maxBytes) {
  const source = String(text);
  if (maxBytes <= 0) return '';
  let result = '';
  let used = 0;
  for (const char of source) {
    const charBytes = byteLength(char);
    if (used + charBytes > maxBytes) break;
    result += char;
    used += charBytes;
  }
  return result;
}

function truncateUtf8(text, maxBytes, suffix = '…') {
  const source = String(text);
  if (maxBytes <= 0) return '';
  if (byteLength(source) <= maxBytes) return source;
  const suffixBytes = byteLength(suffix);
  if (suffixBytes >= maxBytes) return cutUtf8(source, maxBytes);
  return `${cutUtf8(source, maxBytes - suffixBytes)}${suffix}`;
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    sorted[key] = canonicalize(value[key]);
  }
  return sorted;
}

function stableStringify(value) {
  const serialized = JSON.stringify(canonicalize(value));
  return serialized === undefined ? '' : serialized;
}

function cloneJsonLike(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }
}

function asDisplayText(value) {
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n').trim();
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return stableStringify(value).trim();
  return String(value).trim();
}

function normalizeDisplayList(value) {
  const list = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  return list.map(asDisplayText).filter((item) => item.length > 0);
}

function formatBullet(item) {
  const text = String(item).replace(/\r\n?/g, '\n').trim();
  if (!text) return '- （空项）';
  const [first, ...rest] = text.split('\n');
  return [`- ${first}`, ...rest.map((line) => `  ${line}`)].join('\n');
}

function rootFromEntry(entry, { loose = false } = {}) {
  if (typeof entry === 'string') return entry.trim() || null;
  if (!isObject(entry)) return null;
  for (const key of [
    'root',
    'path',
    'workspaceRoot',
    'workspace_root',
    'fsPath',
    'folder',
    'uri',
  ]) {
    const value = entry[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (loose) {
    const serialized = stableStringify(entry);
    return serialized || null;
  }
  return null;
}

function canonicalRootKey(root) {
  let value = String(root).trim().replace(/\\/g, '/');
  while (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function sameRootSet(left, right) {
  const a = new Set((left || []).map(canonicalRootKey));
  const b = new Set((right || []).map(canonicalRootKey));
  if (a.size !== b.size) return false;
  for (const key of a) {
    if (!b.has(key)) return false;
  }
  return true;
}

function normalizeWorkspaceRootList(value) {
  const entries = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  const roots = [];
  const seen = new Set();
  for (const entry of entries) {
    const root = rootFromEntry(entry, { loose: true });
    if (!root) continue;
    const key = canonicalRootKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return roots;
}

function readWorkspaceRoots(sourceSession) {
  const session = isObject(sourceSession) ? sourceSession : {};
  const raw = hasOwn(session, 'workspaceRoots')
    ? session.workspaceRoots
    : session.workspaceRootSet;
  if (raw === undefined || raw === null) {
    return { present: false, roots: [], invalidEntries: 0 };
  }
  const entries = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [raw];
  const roots = [];
  const seen = new Set();
  let invalidEntries = 0;
  for (const entry of entries) {
    const root = rootFromEntry(entry, { loose: false });
    if (!root) {
      invalidEntries += 1;
      continue;
    }
    const key = canonicalRootKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return { present: true, roots, invalidEntries };
}

function workspaceMetadataIssue(sourceSession, roots) {
  const session = isObject(sourceSession) ? sourceSession : {};
  for (const flag of [
    'workspaceRootsComplete',
    'workspaceMetadataComplete',
    'workspacesComplete',
    'rootsComplete',
    'workspaceSetComplete',
  ]) {
    if (hasOwn(session, flag) && session[flag] === false) return `${flag}_false`;
  }
  for (const flag of [
    'workspaceMetadataIncomplete',
    'workspaceRootsIncomplete',
    'workspacesIncomplete',
    'rootsIncomplete',
    'workspaceMetadataTruncated',
    'workspaceRootsTruncated',
  ]) {
    if (session[flag] === true) return `${flag}_true`;
  }

  const metadata = session.workspaceMetadata;
  if (metadata === undefined || metadata === null) return null;
  if (metadata === false) return 'workspace_metadata_missing';

  let entries = null;
  if (Array.isArray(metadata)) {
    entries = metadata;
  } else if (isObject(metadata)) {
    for (const flag of ['complete', 'verified', 'valid', 'ok']) {
      if (metadata[flag] === false) return `workspace_metadata_${flag}_false`;
    }
    if (metadata.incomplete === true || metadata.truncated === true || metadata.missing === true) {
      return 'workspace_metadata_incomplete';
    }
    const list = metadata.roots
      ?? metadata.workspaceRoots
      ?? metadata.workspaces
      ?? metadata.items
      ?? metadata.entries;
    if (Array.isArray(list)) {
      entries = list;
    } else if (
      hasOwn(metadata, 'root')
      || hasOwn(metadata, 'path')
      || hasOwn(metadata, 'workspaceRoot')
    ) {
      entries = [metadata];
    } else if (metadata.count !== undefined && Number(metadata.count) !== roots.length) {
      return 'workspace_metadata_count_mismatch';
    }
  }

  if (!entries) return null;
  if (entries.length === 0) return roots.length > 0 ? 'workspace_metadata_empty' : null;

  const metadataRoots = [];
  let invalidEntries = 0;
  for (const entry of entries) {
    if (isObject(entry)) {
      if (
        entry.complete === false
        || entry.verified === false
        || entry.valid === false
        || entry.truncated === true
        || entry.missing === true
      ) {
        return 'workspace_metadata_entry_incomplete';
      }
    }
    const root = rootFromEntry(entry, { loose: false });
    if (!root) {
      invalidEntries += 1;
      continue;
    }
    metadataRoots.push(root);
  }
  if (invalidEntries > 0) return 'workspace_metadata_entry_missing_root';
  if (metadataRoots.length === 0) return roots.length > 0 ? 'workspace_metadata_empty' : null;
  if (!sameRootSet(metadataRoots, roots)) return 'workspace_metadata_root_set_mismatch';
  return null;
}

function makeWorkspaceFailure(reason, roots, extra = {}) {
  return {
    ok: false,
    code: WORKSPACE_METADATA_UNVERIFIED,
    reason,
    roots: [...(roots || [])],
    verifiedRoots: [],
    failedRoots: [],
    ...extra,
  };
}

function evaluateRootResolverResult(result) {
  if (result === true) return { ok: true };
  if (!result) return { ok: false, reason: 'resolver_returned_false' };
  if (typeof result === 'string') {
    return result.trim()
      ? { ok: true }
      : { ok: false, reason: 'resolver_returned_empty_string' };
  }
  if (Array.isArray(result)) {
    return result.length > 0 && result.every(Boolean)
      ? { ok: true }
      : { ok: false, reason: 'resolver_returned_false' };
  }
  if (isObject(result)) {
    if (
      result.ok === false
      || result.valid === false
      || result.verified === false
      || result.exists === false
      || result.available === false
    ) {
      return {
        ok: false,
        reason: result.reason ?? result.code ?? 'resolver_rejected_root',
      };
    }
    if (
      result.ok === true
      || result.valid === true
      || result.verified === true
      || result.exists === true
      || result.available === true
    ) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'resolver_result_unrecognized' };
}

function extractResolverRootList(result) {
  if (Array.isArray(result)) {
    return result.map((entry) => rootFromEntry(entry, { loose: true })).filter(Boolean);
  }
  if (!isObject(result)) return null;
  const list = result.verifiedRoots
    ?? result.verified
    ?? result.roots
    ?? result.workspaceRoots
    ?? result.resolvedRoots;
  if (!Array.isArray(list)) return null;
  return list.map((entry) => rootFromEntry(entry, { loose: true })).filter(Boolean);
}

function evaluateBulkResolverResult(result, roots) {
  if (result === true) return { ok: true };
  if (!result) return { ok: false, reason: 'resolver_returned_false' };
  if (typeof result === 'string') {
    return result.trim()
      ? { ok: true }
      : { ok: false, reason: 'resolver_returned_empty_string' };
  }
  if (Array.isArray(result)) {
    if (result.every((item) => typeof item === 'boolean')) {
      return result.length === roots.length && result.every(Boolean)
        ? { ok: true }
        : { ok: false, reason: 'resolver_did_not_verify_all_roots' };
    }
    const listedRoots = extractResolverRootList(result);
    if (!listedRoots) return { ok: false, reason: 'resolver_result_unrecognized' };
    if (!sameRootSet(listedRoots, roots)) {
      return { ok: false, reason: 'resolver_did_not_verify_all_roots' };
    }
    return { ok: true };
  }
  if (isObject(result)) {
    if (
      result.ok === false
      || result.valid === false
      || result.verified === false
      || result.success === false
    ) {
      return {
        ok: false,
        reason: result.reason ?? result.code ?? 'resolver_rejected_roots',
      };
    }
    const failedRoots = result.failedRoots ?? result.missingRoots ?? result.errors;
    if (Array.isArray(failedRoots) && failedRoots.length > 0) {
      return { ok: false, reason: 'resolver_rejected_roots' };
    }
    const listedRoots = extractResolverRootList(result);
    if (listedRoots) {
      if (!sameRootSet(listedRoots, roots)) {
        return { ok: false, reason: 'resolver_did_not_verify_all_roots' };
      }
      return { ok: true };
    }
    if (
      result.ok === true
      || result.valid === true
      || result.verified === true
      || result.success === true
    ) {
      return { ok: true, reason: null };
    }
  }
  return { ok: false, reason: 'resolver_result_unrecognized' };
}

function rootResolverContext(sourceSession, roots, index, root) {
  return {
    root,
    index,
    roots: [...roots],
    workspaceRoots: [...roots],
    sourceSession,
    metadata: sourceSession?.workspaceMetadata ?? null,
  };
}

/**
 * Verify complete multi-root workspace metadata for the source session.
 *
 * A resolver may be:
 *   - a function `(root, context) => boolean | { ok }` (async allowed),
 *   - an object with `verifyAll(roots, context)` / `verifyRoots(...)`,
 *   - an object with `verifyRoot(root, context)` / `verify(...)`.
 *
 * Missing/empty/incomplete root metadata or any rejected root returns
 * `{ ok: false, code: 'WORKSPACE_METADATA_UNVERIFIED' }` and never attempts to
 * create a session.
 *
 * @param {object} sourceSession
 * @param {Function|object|null} resolver
 * @returns {Promise<object>}
 */
export async function verifyWorkspaceRoots(sourceSession, resolver) {
  const rootInfo = readWorkspaceRoots(sourceSession);
  const roots = rootInfo.roots;

  if (!rootInfo.present || roots.length === 0) {
    return makeWorkspaceFailure('workspace_roots_empty', roots, {
      detail: 'source session has no complete workspace root set',
    });
  }
  if (rootInfo.invalidEntries > 0) {
    return makeWorkspaceFailure('workspace_roots_incomplete', roots, {
      detail: 'source session contains invalid or incomplete workspace root entries',
    });
  }

  const metadataIssue = workspaceMetadataIssue(sourceSession, roots);
  if (metadataIssue) {
    return makeWorkspaceFailure(metadataIssue, roots);
  }

  const canBulkVerify = isObject(resolver)
    && [
      resolver.verifyAll,
      resolver.verifyRoots,
      resolver.verifyWorkspaceRoots,
      resolver.resolveAll,
      resolver.checkAll,
    ].some((method) => typeof method === 'function');
  const singleResolver = typeof resolver === 'function'
    ? resolver
    : isObject(resolver)
      ? resolver.verifyRoot
        ?? resolver.verify
        ?? resolver.checkRoot
        ?? resolver.resolveRoot
        ?? resolver.resolve
      : null;

  if (!canBulkVerify && typeof singleResolver !== 'function') {
    return makeWorkspaceFailure('resolver_unavailable', roots);
  }

  const context = {
    sourceSession,
    roots: [...roots],
    workspaceRoots: [...roots],
    metadata: sourceSession?.workspaceMetadata ?? null,
  };

  if (canBulkVerify && isObject(resolver)) {
    const method = resolver.verifyAll
      ?? resolver.verifyRoots
      ?? resolver.verifyWorkspaceRoots
      ?? resolver.resolveAll
      ?? resolver.checkAll;
    try {
      const result = await method.call(resolver, [...roots], context);
      const verdict = evaluateBulkResolverResult(result, roots);
      if (!verdict.ok) {
        return makeWorkspaceFailure(verdict.reason, roots, {
          verifiedRoots: [...roots],
          detail: verdict.reason,
        });
      }
      return {
        ok: true,
        code: null,
        reason: null,
        roots: [...roots],
        verifiedRoots: [...roots],
        failedRoots: [],
        metadataVerified: true,
      };
    } catch (error) {
      return makeWorkspaceFailure('resolver_failed', roots, {
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const verifiedRoots = [];
  const failedRoots = [];
  for (let index = 0; index < roots.length; index += 1) {
    const root = roots[index];
    try {
      const contextForRoot = rootResolverContext(sourceSession, roots, index, root);
      const result = await singleResolver.call(resolver ?? undefined, root, contextForRoot);
      const verdict = evaluateRootResolverResult(result);
      if (verdict.ok) {
        verifiedRoots.push(root);
      } else {
        failedRoots.push({ root, reason: verdict.reason });
      }
    } catch (error) {
      failedRoots.push({
        root,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (failedRoots.length > 0) {
    return makeWorkspaceFailure('resolver_rejected_roots', roots, {
      verifiedRoots,
      failedRoots,
      detail: failedRoots.map((failure) => `${failure.root}: ${failure.reason}`).join('; '),
    });
  }

  return {
    ok: true,
    code: null,
    reason: null,
    roots: [...roots],
    verifiedRoots: [...roots],
    failedRoots: [],
    metadataVerified: true,
  };
}

function normalizeInFlightRefs(refs, sourceSessionId) {
  const list = Array.isArray(refs) ? refs : refs === null || refs === undefined ? [] : [refs];
  return list.map((ref) => {
    const base = isObject(ref) ? cloneJsonLike(ref) : {};
    const jobId = isObject(ref)
      ? ref.jobId ?? ref.job_id ?? ref.taskId ?? ref.id
      : ref;
    base.jobId = normalizeIdentifier(jobId) || '(unknown-job)';
    base.ownerSessionId = sourceSessionId;
    base.readOnly = true;
    return base;
  });
}

function makeTruncationNotice(originalBytes, omittedTitles, omittedFields) {
  let notice = `- 原始 ${originalBytes} 字节，超过 ${MAX_BRIEF_BYTES} 字节上限；`;
  if (omittedTitles.length > 0) {
    notice += `已按固定优先级删减以下小节内容：${omittedTitles.join('、')}。`;
  } else {
    notice += '已按 UTF-8 字节边界删减内容。';
  }
  if (omittedFields.includes('sourceSessionId')) {
    notice += '来源会话 ID 已截断并标注省略号。';
  }
  notice += '未展示内容请回旧会话重新核实，不得视为已读取。';
  return notice;
}

function renderBriefSections(sections) {
  const output = [];
  for (const section of sections) {
    const lines = [`## ${section.title}`];
    if (section.items.length === 0) {
      lines.push(
        section.omittedCount > 0
          ? `- （已省略 ${section.omittedCount} 项）`
          : '- （无）',
      );
    } else {
      for (const item of section.items) lines.push(formatBullet(item));
      if (section.omittedCount > 0) {
        lines.push(`- （另有 ${section.omittedCount} 项因 ${MAX_BRIEF_BYTES} 字节预算省略）`);
      }
    }
    output.push(lines.join('\n'));
  }
  return output;
}

function renderBrief({
  sourceSessionId,
  sections,
  truncated,
  originalBytes,
  omittedFields,
}) {
  const omittedTitles = sections
    .filter((section) => section.omittedCount > 0)
    .map((section) => section.title);
  const parts = [
    '# 新会话续接简报',
    '## 计费与权限说明',
    BILLING_NOTICE,
    '',
    '## 来源会话',
    `- sourceSessionId: ${sourceSessionId}`,
    '',
    ...renderBriefSections(sections),
  ];
  if (truncated) {
    parts.push(
      '## 截断提示',
      makeTruncationNotice(originalBytes, omittedTitles, omittedFields),
    );
  }
  return `${parts.join('\n')}\n`;
}

/**
 * Build a <= 4KB UTF-8 handoff brief and preview metadata.
 *
 * Deterministic truncation order (lowest retention priority first):
 *   inFlightJobRefs -> workspaceRoots -> fileAnchors -> openItems -> decisions
 * Items are removed from the end of each section. The billing/read-access
 * notice is fixed and is never truncated. If the source session id itself is
 * pathologically large it is UTF-8-safely truncated after section reduction.
 *
 * @param {object} input
 * @param {string} input.sourceSessionId
 * @param {Array} [input.decisions]
 * @param {Array} [input.openItems]
 * @param {Array} [input.fileAnchors]
 * @param {Array} [input.inFlightJobRefs]
 * @param {Array} [input.workspaceRoots]
 * @returns {{
 *   brief: string, originalBytes: number, finalBytes: number,
 *   maxBytes: number, truncated: boolean, omittedSections: string[],
 *   truncatedFields: string[], billingNotice: string,
 *   truncationNotice: string | null
 * }}
 */
export function buildHandoffBrief(input = {}) {
  const source = isObject(input) ? input : {};
  const sourceSessionId = normalizeIdentifier(
    source.sourceSessionId ?? source.sessionId ?? source.sourceSession?.id,
  ) || '(unknown)';
  const workspaceRoots = normalizeWorkspaceRootList(source.workspaceRoots);
  const inFlightJobRefs = normalizeInFlightRefs(source.inFlightJobRefs, sourceSessionId);
  const valuesByKey = {
    decisions: normalizeDisplayList(source.decisions),
    openItems: normalizeDisplayList(source.openItems),
    fileAnchors: normalizeDisplayList(source.fileAnchors),
    inFlightJobRefs: inFlightJobRefs.map((ref) => stableStringify(ref)),
    workspaceRoots,
  };

  const sections = SECTION_DEFS.map((definition) => {
    const originalItems = [...valuesByKey[definition.key]];
    return {
      ...definition,
      originalItems,
      items: [...originalItems],
      omittedCount: 0,
    };
  });

  const initialRendered = renderBrief({
    sourceSessionId,
    sections,
    truncated: false,
    originalBytes: 0,
    omittedFields: [],
  });
  const originalBytes = byteLength(initialRendered);
  if (originalBytes <= MAX_BRIEF_BYTES) {
    return {
      brief: initialRendered,
      originalBytes,
      finalBytes: originalBytes,
      maxBytes: MAX_BRIEF_BYTES,
      truncated: false,
      omittedSections: [],
      truncatedFields: [],
      billingNotice: BILLING_NOTICE,
      truncationNotice: null,
    };
  }

  const omittedFields = new Set();
  let currentSourceSessionId = sourceSessionId;
  const fullSourceSessionId = sourceSessionId;
  const reductionOrder = [...sections].sort(
    (left, right) => left.priority - right.priority || left.key.localeCompare(right.key),
  );
  const preview = () => renderBrief({
    sourceSessionId: currentSourceSessionId,
    sections,
    truncated: true,
    originalBytes,
    omittedFields: [...omittedFields],
  });

  let guard = 0;
  while (guard < 100000) {
    guard += 1;
    const rendered = preview();
    const currentBytes = byteLength(rendered);
    if (currentBytes <= MAX_BRIEF_BYTES) break;

    const targetSection = reductionOrder.find((section) => section.items.length > 0);
    if (targetSection) {
      const excess = currentBytes - MAX_BRIEF_BYTES;
      const targetFreed = excess + 128;
      let freed = 0;
      let removed = 0;
      while (targetSection.items.length > 0 && removed < 64) {
        const item = targetSection.items.pop();
        targetSection.omittedCount += 1;
        removed += 1;
        freed += byteLength(formatBullet(item)) + 1;
        if (freed >= targetFreed) break;
      }
      continue;
    }

    const sourceBytes = byteLength(currentSourceSessionId);
    if (sourceBytes > 1) {
      const nextBudget = Math.max(
        1,
        Math.min(sourceBytes - 1, sourceBytes - (currentBytes - MAX_BRIEF_BYTES) - 32),
      );
      currentSourceSessionId = truncateUtf8(fullSourceSessionId, nextBudget);
      omittedFields.add('sourceSessionId');
      continue;
    }
    break;
  }

  let finalRendered = preview();
  if (byteLength(finalRendered) > MAX_BRIEF_BYTES) {
    for (const section of sections) {
      if (section.items.length > 0) {
        section.omittedCount += section.items.length;
        section.items = [];
      }
    }
    omittedFields.add('sourceSessionId');
    currentSourceSessionId = truncateUtf8(fullSourceSessionId, 64);
    finalRendered = [
      '# 新会话续接简报',
      '## 计费与权限说明',
      BILLING_NOTICE,
      '',
      '## 来源会话',
      `- sourceSessionId: ${currentSourceSessionId}`,
      '',
      '## 截断提示',
      `- 原始 ${originalBytes} 字节，超过 ${MAX_BRIEF_BYTES} 字节上限；全部会话内容小节均已省略。未展示内容请回旧会话重新核实，不得视为已读取。`,
      '',
    ].join('\n');
  }

  const omittedSections = sections
    .filter((section) => section.omittedCount > 0)
    .map((section) => section.key);
  const omittedTitles = sections
    .filter((section) => section.omittedCount > 0)
    .map((section) => section.title);
  const truncatedFields = [...omittedFields];
  const finalBytes = byteLength(finalRendered);
  const truncationNotice = byteLength(finalRendered) <= MAX_BRIEF_BYTES
    ? (finalRendered.includes('## 截断提示')
      ? finalRendered.slice(finalRendered.indexOf('## 截断提示') + '## 截断提示\n'.length).trim()
      : makeTruncationNotice(originalBytes, omittedTitles, truncatedFields))
    : null;

  return {
    brief: finalRendered,
    originalBytes,
    finalBytes,
    maxBytes: MAX_BRIEF_BYTES,
    truncated: true,
    omittedSections,
    truncatedFields,
    billingNotice: BILLING_NOTICE,
    truncationNotice,
  };
}

function deriveIdentity(sourceSessionId, handoffKey) {
  const digest = createHash('sha256')
    .update(`${sourceSessionId}\u0000${handoffKey}`, 'utf8')
    .digest('hex');
  return {
    digest,
    handoffId: `handoff_${digest.slice(0, 24)}`,
  };
}

function resolveInputIdentity(input) {
  const source = isObject(input) ? input : {};
  const sourceSession = isObject(source.sourceSession) ? source.sourceSession : null;
  const sourceSessionId = normalizeIdentifier(
    source.sourceSessionId
      ?? source.sourceId
      ?? sourceSession?.id
      ?? sourceSession?.sessionId,
  );
  const handoffKey = normalizeIdentifier(source.handoffKey ?? source.key);
  return { sourceSessionId, handoffKey, sourceSession };
}

function readUnsentDraftFromSource(sourceSession) {
  if (!isObject(sourceSession) || !hasOwn(sourceSession, 'unsentDraft')) {
    return { present: false, value: null };
  }
  const value = sourceSession.unsentDraft;
  if (value === undefined || value === null) return { present: false, value: null };
  return { present: true, value: cloneJsonLike(value) };
}

function normalizeInFlightJobs(sourceSession, sourceSessionId) {
  const raw = isObject(sourceSession) ? sourceSession.inFlightJobs : undefined;
  const entries = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const jobs = [];
  const seen = new Set();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const sourceObject = isObject(entry) ? entry : {};
    const idCandidate = sourceObject.jobId
      ?? sourceObject.job_id
      ?? sourceObject.taskId
      ?? sourceObject.id
      ?? (typeof entry === 'string' || typeof entry === 'number' ? entry : undefined);
    const jobId = normalizeIdentifier(idCandidate) || `unnamed-job-${index + 1}`;
    if (seen.has(jobId)) continue;
    seen.add(jobId);
    const job = isObject(entry) ? cloneJsonLike(entry) : {};
    job.jobId = jobId;
    job.ownerSessionId = sourceSessionId;
    job.readOnlyReference = true;
    jobs.push(job);
  }
  return jobs;
}

function mergeInFlightJobs(existingJobs, incomingJobs) {
  const jobs = Array.isArray(existingJobs) ? existingJobs.map((job) => cloneJsonLike(job)) : [];
  const seen = new Set(jobs.map((job) => job.jobId));
  for (const job of incomingJobs) {
    if (seen.has(job.jobId)) continue;
    seen.add(job.jobId);
    jobs.push(job);
  }
  return jobs;
}

function buildInFlightJobRefs(jobs) {
  return (Array.isArray(jobs) ? jobs : []).map((job) => {
    const ref = {
      jobId: job.jobId,
      ownerSessionId: job.ownerSessionId,
      readOnly: true,
    };
    for (const key of ['title', 'status', 'kind', 'type', 'label', 'description']) {
      if (job[key] !== undefined && job[key] !== null) ref[key] = cloneJsonLike(job[key]);
    }
    if (job.previousOwnerSessionId !== undefined) {
      ref.previousOwnerSessionId = job.previousOwnerSessionId;
    }
    if (job.reassignedAt !== undefined) ref.reassignedAt = job.reassignedAt;
    return ref;
  });
}

function chooseDisplayList(existingValue, ...candidates) {
  if (Array.isArray(existingValue) && existingValue.length > 0) return existingValue;
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    return normalizeDisplayList(candidate);
  }
  return [];
}

function transitionRecord(record, nextState, at) {
  if (record.status === nextState) return false;
  const allowed = {
    [HANDOFF_STATE.DRAFT_LOCAL_ONLY]: [HANDOFF_STATE.DRAFT_PREPARED],
    [HANDOFF_STATE.DRAFT_PREPARED]: [
      HANDOFF_STATE.SESSION_CREATED,
      HANDOFF_STATE.CREATE_UNCERTAIN,
    ],
    [HANDOFF_STATE.CREATE_UNCERTAIN]: [HANDOFF_STATE.SESSION_CREATED],
    [HANDOFF_STATE.SESSION_CREATED]: [
      HANDOFF_STATE.DRAFT_SEEDED,
      HANDOFF_STATE.SENT,
    ],
    [HANDOFF_STATE.DRAFT_SEEDED]: [HANDOFF_STATE.SENT],
  };
  if (!allowed[record.status]?.includes(nextState)) {
    const error = new Error(`invalid handoff state transition: ${record.status} -> ${nextState}`);
    error.code = 'HANDOFF_INVALID_TRANSITION';
    throw error;
  }
  record.status = nextState;
  record.step = nextState;
  record.state = nextState;
  if (!Array.isArray(record.completedSteps)) record.completedSteps = [];
  if (!isObject(record.stageTimestamps)) record.stageTimestamps = {};
  // `create_uncertain` is a blocking reconciliation state, not progress.
  if (nextState !== HANDOFF_STATE.CREATE_UNCERTAIN) {
    if (!record.completedSteps.includes(nextState)) record.completedSteps.push(nextState);
    record.stageTimestamps[nextState] = at;
  }
  return true;
}

function setLocalOnly(record, verification) {
  record.status = HANDOFF_STATE.DRAFT_LOCAL_ONLY;
  record.step = HANDOFF_STATE.DRAFT_LOCAL_ONLY;
  record.state = HANDOFF_STATE.DRAFT_LOCAL_ONLY;
  record.workspaceVerification = verification;
  record.completedSteps = [];
  if (isObject(record.stageTimestamps)) delete record.stageTimestamps[HANDOFF_STATE.DRAFT_PREPARED];
}

function extractTargetSessionId(result) {
  if (typeof result === 'string' || typeof result === 'number') {
    return normalizeIdentifier(result) || null;
  }
  if (!isObject(result)) return null;
  return normalizeIdentifier(
    result.targetSessionId
      ?? result.sessionId
      ?? result.id
      ?? result.session?.sessionId
      ?? result.session?.id,
  ) || null;
}

function extractTargetWorkspaceRoots(result) {
  if (!isObject(result)) return null;
  const raw = result.targetWorkspaceRoots
    ?? result.workspaceRoots
    ?? result.session?.workspaceRoots
    ?? result.session?.workspaces;
  if (raw === undefined || raw === null) return null;
  const entries = Array.isArray(raw) ? raw : [raw];
  const roots = [];
  for (const entry of entries) {
    const root = rootFromEntry(entry, { loose: false });
    if (!root) return { invalid: true, roots: [] };
    roots.push(root);
  }
  return { invalid: false, roots };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

let atomicWriteSequence = 0;

function atomicWriteJson(filePath, value) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  atomicTempCounter += 1;
  atomicWriteSequence += 1;
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${atomicTempCounter}.${randomBytes(4).toString('hex')}.tmp`,
  );
  let fileDescriptor;
  try {
    fileDescriptor = fs.openSync(tempPath, 'w', 0o600);
    fs.writeFileSync(fileDescriptor, payload, { encoding: 'utf8' });
    fs.fsyncSync(fileDescriptor);
    fs.closeSync(fileDescriptor);
    fileDescriptor = undefined;
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (fileDescriptor !== undefined) {
      try {
        fs.closeSync(fileDescriptor);
      } catch {
        // best effort cleanup
      }
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // best effort cleanup
    }
    throw error;
  }
}

/**
 * Persisted manual handoff draft manager.
 *
 * State files live under the injected isolated `stateDir`:
 *   <stateDir>/handoff-<sha256(sourceSessionId, handoffKey)>.json
 *
 * Writes are synchronous and atomic (same-directory temp file + fsync +
 * rename). In-process concurrent calls for the same pair are serialized by a
 * per-key promise lock, so a double click or duplicate submit cannot call
 * `createSession` twice.
 *
 * Callbacks (all optional until the corresponding step is reached):
 *   - createSession(payload) => target session id or { sessionId | id }
 *   - seedDraft(payload) => any
 *   - sendFirstMessage(payload) => any
 *   - reassignJob(payload) => any
 *   - resolver (default workspace root resolver)
 */
export class HandoffDraftManager {
  constructor(options = {}) {
    if (!isObject(options)) throw new TypeError('HandoffDraftManager options must be an object');
    const stateDir = options.stateDir ?? options.persistDir ?? options.storageDir;
    if (typeof stateDir !== 'string' || stateDir.trim() === '') {
      throw new TypeError('HandoffDraftManager requires an injected stateDir');
    }
    this.stateDir = path.resolve(stateDir);
    this.createSession = options.createSession;
    this.seedDraft = options.seedDraft;
    this.sendFirstMessage = options.sendFirstMessage;
    this.reassignJob = options.reassignJob;
    this.resolver = options.resolver;
    this.now = typeof options.now === 'function'
      ? options.now
      : () => new Date().toISOString();
    this._locks = new Map();
  }

  _now() {
    const value = this.now();
    return value instanceof Date ? value.toISOString() : String(value);
  }

  _recordFile(sourceSessionId, handoffKey) {
    const { digest } = deriveIdentity(sourceSessionId, handoffKey);
    return path.join(this.stateDir, `handoff-${digest}.json`);
  }

  _readRecord(sourceSessionId, handoffKey) {
    const filePath = this._recordFile(sourceSessionId, handoffKey);
    if (!fs.existsSync(filePath)) return null;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      const wrapped = new Error(`handoff draft state is corrupt: ${errorMessage(error)}`);
      wrapped.code = 'HANDOFF_STATE_CORRUPT';
      throw wrapped;
    }
    const { digest, handoffId } = deriveIdentity(sourceSessionId, handoffKey);
    const validStatus = parsed?.status === HANDOFF_STATE.DRAFT_LOCAL_ONLY
      || HANDOFF_STATES.includes(parsed?.status);
    if (
      !isObject(parsed)
      || parsed.schemaVersion !== SCHEMA_VERSION
      || parsed.sourceSessionId !== sourceSessionId
      || parsed.handoffKey !== handoffKey
      || parsed.handoffId !== handoffId
      || parsed.digest !== digest
      || !validStatus
    ) {
      const error = new Error('handoff draft state failed identity/version validation');
      error.code = 'HANDOFF_STATE_CORRUPT';
      throw error;
    }
    if (!Array.isArray(parsed.completedSteps)) parsed.completedSteps = [];
    if (!Array.isArray(parsed.reassignments)) parsed.reassignments = [];
    if (!Array.isArray(parsed.inFlightJobs)) parsed.inFlightJobs = [];
    if (!Array.isArray(parsed.inFlightJobRefs)) parsed.inFlightJobRefs = [];
    if (!Array.isArray(parsed.workspaceRoots)) parsed.workspaceRoots = [];
    if (!Array.isArray(parsed.targetWorkspaceRoots)) parsed.targetWorkspaceRoots = [];
    if (!Array.isArray(parsed.decisions)) parsed.decisions = [];
    if (!Array.isArray(parsed.openItems)) parsed.openItems = [];
    if (!Array.isArray(parsed.fileAnchors)) parsed.fileAnchors = [];
    if (!isObject(parsed.stageTimestamps)) parsed.stageTimestamps = {};
    if (!isObject(parsed.briefMeta) || typeof parsed.brief !== 'string') {
      const error = new Error('handoff draft state is missing the persisted brief');
      error.code = 'HANDOFF_STATE_CORRUPT';
      throw error;
    }
    if (!DELIVERY_METHODS.includes(parsed.deliveryMethod)) {
      parsed.deliveryMethod = 'composer';
    }
    let derivedDeliveryState = 'not_delivered';
    if (parsed.status === HANDOFF_STATE.SENT) derivedDeliveryState = 'sent';
    else if (parsed.status === HANDOFF_STATE.DRAFT_SEEDED) derivedDeliveryState = 'draft_seeded';
    if (!DELIVERY_STATES.includes(parsed.deliveryState)) {
      parsed.deliveryState = derivedDeliveryState;
    }
    if (!isObject(parsed.sentEvidence)) parsed.sentEvidence = null;
    if (typeof parsed.archiveOldSession !== 'boolean') parsed.archiveOldSession = false;
    if (!ARCHIVE_STATES.includes(parsed.archiveState)) {
      parsed.archiveState = parsed.archiveOldSession ? 'pending' : 'not_requested';
    }
    if (typeof parsed.oldSessionArchived !== 'boolean') parsed.oldSessionArchived = false;
    if (typeof parsed.restoredByUser !== 'boolean') parsed.restoredByUser = false;
    return parsed;
  }

  _saveRecord(record, previousJson = null) {
    if (previousJson !== null && JSON.stringify(record) === previousJson) return false;
    record.updatedAt = this._now();
    atomicWriteJson(this._recordFile(record.sourceSessionId, record.handoffKey), record);
    return true;
  }

  _outcome(record, { ok = true, code = null, error = null, message = null, extra = {} } = {}) {
    return {
      ok,
      code,
      ...(error !== null ? { error } : {}),
      ...(message !== null ? { message } : {}),
      step: record.step,
      status: record.status,
      state: record.state,
      handoffId: record.handoffId,
      sourceSessionId: record.sourceSessionId,
      handoffKey: record.handoffKey,
      targetSessionId: record.targetSessionId ?? null,
      brief: record.brief,
      briefMeta: record.briefMeta,
      billingNotice: record.billingNotice || BILLING_NOTICE,
      workspaceRoots: [...record.workspaceRoots],
      workspaceVerification: record.workspaceVerification,
      targetWorkspaceRoots: [...(record.targetWorkspaceRoots || [])],
      unsentDraftPreserved: record.unsentDraftPreserved === true,
      oldSessionPreserved: record.oldSessionPreserved === true,
      deliveryMethod: record.deliveryMethod || 'composer',
      deliveryState: record.deliveryState || DELIVERY_STATE.NOT_DELIVERED,
      sentEvidence: cloneJsonLike(record.sentEvidence ?? null),
      archiveOldSession: record.archiveOldSession === true,
      archiveState: record.archiveState || 'not_requested',
      oldSessionArchived: record.oldSessionArchived === true,
      restoredByUser: record.restoredByUser === true,
      completedSteps: [...record.completedSteps],
      record,
      ...extra,
    };
  }

  _failure(code, message, extra = {}) {
    return { ok: false, code, message, ...extra };
  }

  /**
   * Apply explicit caller choices to an existing record. In particular an
   * explicit `archiveOldSession: false` always revokes an earlier `true`; the
   * checkbox is never latched with an OR expression.
   */
  _applyExplicitInputs(record, input) {
    if (!isObject(record) || !isObject(input)) return false;
    let changed = false;
    if (typeof input.archiveOldSession === 'boolean') {
      if (record.archiveOldSession !== input.archiveOldSession) {
        record.archiveOldSession = input.archiveOldSession;
        changed = true;
      }
      if (input.archiveOldSession === false) {
        if (record.archiveState !== 'not_requested') {
          record.archiveState = 'not_requested';
          changed = true;
        }
      } else if (record.archiveState === 'not_requested') {
        record.archiveState = 'pending';
        changed = true;
      }
    }
    if (typeof input.deliveryMethod === 'string') {
      const method = normalizeDeliveryMethod(
        input.deliveryMethod,
        record.deliveryMethod || 'composer',
      );
      if (method !== record.deliveryMethod && record.deliveryState !== DELIVERY_STATE.SENT) {
        record.deliveryMethod = method;
        changed = true;
      }
    }
    return changed;
  }

  _findRecordByHandoffId(handoffId) {
    const wanted = normalizeIdentifier(handoffId);
    if (wanted === '' || !fs.existsSync(this.stateDir)) return null;
    let entries;
    try {
      entries = fs.readdirSync(this.stateDir);
    } catch {
      return null;
    }
    for (const name of entries) {
      if (!name.startsWith('handoff-') || !name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.stateDir, name), 'utf8'));
        if (!isObject(parsed) || parsed.handoffId !== wanted) continue;
        const sourceSessionId = normalizeIdentifier(parsed.sourceSessionId);
        const handoffKey = normalizeIdentifier(parsed.handoffKey);
        if (sourceSessionId === '' || handoffKey === '') return null;
        return this._readRecord(sourceSessionId, handoffKey);
      } catch {
        // Ignore unreadable/corrupt siblings while looking up one handoff id.
      }
    }
    return null;
  }

  _resolveRecordInput(input) {
    const source = isObject(input) ? input : {};
    const sourceSessionId = normalizeIdentifier(source.sourceSessionId ?? source.sourceId);
    const handoffKey = normalizeIdentifier(source.handoffKey ?? source.key);
    if (sourceSessionId !== '' && handoffKey !== '') {
      return this._readRecord(sourceSessionId, handoffKey);
    }
    const handoffId = normalizeIdentifier(source.handoffId);
    if (handoffId !== '') return this._findRecordByHandoffId(handoffId);
    return null;
  }

  _findRecordByTargetSessionId(targetSessionId) {
    const wanted = normalizeIdentifier(targetSessionId);
    if (wanted === '' || !fs.existsSync(this.stateDir)) return null;
    let entries;
    try {
      entries = fs.readdirSync(this.stateDir);
    } catch {
      return null;
    }
    for (const name of entries) {
      if (!name.startsWith('handoff-') || !name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.stateDir, name), 'utf8'));
        if (!isObject(parsed)) continue;
        if (normalizeIdentifier(parsed.targetSessionId) !== wanted) continue;
        return parsed;
      } catch {
        // Ignore unreadable/corrupt siblings while checking target uniqueness.
      }
    }
    return null;
  }

  _markCreateUncertainState(record, details = {}) {
    const at = this._now();
    if (record.status !== HANDOFF_STATE.CREATE_UNCERTAIN) {
      transitionRecord(record, HANDOFF_STATE.CREATE_UNCERTAIN, at);
    }
    record.createUncertainAt = at;
    record.createUncertain = {
      at,
      reason: details.reason || 'CREATE_OUTCOME_UNCERTAIN',
      detail: details.detail ?? null,
    };
    return record.createUncertain;
  }

  async _withKeyLock(sourceSessionId, handoffKey, run) {
    const { digest } = deriveIdentity(sourceSessionId, handoffKey);
    const previous = this._locks.get(digest) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(run);
    this._locks.set(digest, current);
    try {
      return await current;
    } finally {
      if (this._locks.get(digest) === current) this._locks.delete(digest);
    }
  }

  _buildSourceSnapshot(sourceSessionId, roots, unsentDraft, unsentDraftPreserved) {
    return {
      id: sourceSessionId,
      workspaceRoots: [...roots],
      unsentDraft: unsentDraftPreserved ? cloneJsonLike(unsentDraft) : null,
    };
  }

  async _prepareDraftLocked(input, identity) {
    const { sourceSessionId, handoffKey, sourceSession } = identity;
    const existing = this._readRecord(sourceSessionId, handoffKey);
    if (
      existing
      && existing.status !== HANDOFF_STATE.DRAFT_PREPARED
      && existing.status !== HANDOFF_STATE.DRAFT_LOCAL_ONLY
    ) {
      const previousJson = JSON.stringify(existing);
      if (this._applyExplicitInputs(existing, input)) {
        this._saveRecord(existing, previousJson);
      }
      return {
        ok: true,
        code: null,
        record: existing,
      };
    }

    const previousJson = existing ? JSON.stringify(existing) : null;
    const resolver = input.resolver ?? this.resolver;
    const rootInfo = sourceSession ? readWorkspaceRoots(sourceSession) : null;
    const sourceHasWorkspaceMetadata = Boolean(sourceSession && rootInfo?.present);
    const metadataIssue = sourceSession
      ? workspaceMetadataIssue(sourceSession, rootInfo.roots)
      : null;

    let verification;
    if (sourceHasWorkspaceMetadata) {
      if (resolver) {
        verification = await verifyWorkspaceRoots(sourceSession, resolver);
      } else if (
        existing?.workspaceVerification?.ok
        && !metadataIssue
        && rootInfo.invalidEntries === 0
        && sameRootSet(rootInfo.roots, existing.workspaceRoots)
      ) {
        verification = existing.workspaceVerification;
      } else {
        verification = await verifyWorkspaceRoots(sourceSession, null);
      }
    } else if (existing?.workspaceVerification) {
      verification = existing.workspaceVerification;
    } else {
      verification = await verifyWorkspaceRoots(sourceSession ?? {}, resolver);
    }

    const roots = Array.isArray(verification.roots)
      ? normalizeWorkspaceRootList(verification.roots)
      : [];
    const source = sourceSession ?? {};

    const incomingJobs = sourceSession
      ? normalizeInFlightJobs(sourceSession, sourceSessionId)
      : normalizeInFlightJobs(
        { inFlightJobs: input.inFlightJobs },
        sourceSessionId,
      );
    const jobs = mergeInFlightJobs(existing?.inFlightJobs, incomingJobs);
    const jobRefs = buildInFlightJobRefs(jobs);

    const decisions = chooseDisplayList(
      existing?.decisions,
      input.decisions,
      source.decisions,
    );
    const openItems = chooseDisplayList(
      existing?.openItems,
      input.openItems,
      source.openItems,
    );
    const fileAnchors = chooseDisplayList(
      existing?.fileAnchors,
      input.fileAnchors,
      source.fileAnchors,
    );

    let unsentDraftPreserved = existing?.unsentDraftPreserved === true;
    let unsentDraft = unsentDraftPreserved ? existing.unsentDraft : null;
    if (!unsentDraftPreserved) {
      const incomingDraft = readUnsentDraftFromSource(sourceSession);
      if (incomingDraft.present) {
        unsentDraftPreserved = true;
        unsentDraft = incomingDraft.value;
      }
    }

    const explicitArchiveChoice = typeof input.archiveOldSession === 'boolean';
    const archiveOldSession = explicitArchiveChoice
      ? input.archiveOldSession
      : existing?.archiveOldSession === true;
    const deliveryMethod = normalizeDeliveryMethod(
      input.deliveryMethod ?? existing?.deliveryMethod,
      existing?.deliveryMethod ?? 'composer',
    );
    const deliveryState = existing?.deliveryState ?? DELIVERY_STATE.NOT_DELIVERED;
    const archiveState = explicitArchiveChoice
      ? (input.archiveOldSession === false
        ? 'not_requested'
        : (existing?.archiveState && existing.archiveState !== 'not_requested'
          ? existing.archiveState
          : 'pending'))
      : (existing?.archiveState ?? (archiveOldSession ? 'pending' : 'not_requested'));
    const sourceSnapshot = this._buildSourceSnapshot(
      sourceSessionId,
      roots,
      unsentDraft,
      unsentDraftPreserved,
    );

    const briefResult = buildHandoffBrief({
      sourceSessionId,
      decisions,
      openItems,
      fileAnchors,
      inFlightJobRefs: jobRefs,
      workspaceRoots: roots,
    });
    const { brief: briefString, ...briefMeta } = briefResult;
    const now = this._now();

    const record = existing ?? {
      schemaVersion: SCHEMA_VERSION,
      digest: deriveIdentity(sourceSessionId, handoffKey).digest,
      handoffId: deriveIdentity(sourceSessionId, handoffKey).handoffId,
      sourceSessionId,
      handoffKey,
      createdAt: now,
      updatedAt: now,
      status: verification.ok
        ? HANDOFF_STATE.DRAFT_PREPARED
        : HANDOFF_STATE.DRAFT_LOCAL_ONLY,
      step: verification.ok
        ? HANDOFF_STATE.DRAFT_PREPARED
        : HANDOFF_STATE.DRAFT_LOCAL_ONLY,
      state: verification.ok
        ? HANDOFF_STATE.DRAFT_PREPARED
        : HANDOFF_STATE.DRAFT_LOCAL_ONLY,
      completedSteps: [],
      stageTimestamps: {},
      targetSessionId: null,
      targetWorkspaceRoots: [],
      seededAt: null,
      sentAt: null,
      lastError: null,
      createAttempts: 0,
      seedAttempts: 0,
      sendAttempts: 0,
      deliveryMethod,
      deliveryState,
      sentEvidence: null,
      archiveOldSession,
      archiveState,
      oldSessionPreserved: true,
      oldSessionArchived: false,
      restoredByUser: false,
      reassignments: [],
      sourceSessionSnapshot: sourceSnapshot,
    };

    record.workspaceRoots = [...roots];
    record.workspaceVerification = verification;
    record.decisions = [...decisions];
    record.openItems = [...openItems];
    record.fileAnchors = [...fileAnchors];
    record.inFlightJobs = jobs;
    record.inFlightJobRefs = jobRefs;
    record.unsentDraft = unsentDraftPreserved ? cloneJsonLike(unsentDraft) : null;
    record.unsentDraftPreserved = unsentDraftPreserved;
    record.deliveryMethod = deliveryMethod;
    record.deliveryState = deliveryState;
    if (!isObject(record.sentEvidence)) record.sentEvidence = null;
    record.archiveOldSession = archiveOldSession;
    record.archiveState = archiveState;
    record.oldSessionPreserved = true;
    if (record.oldSessionArchived === undefined) record.oldSessionArchived = false;
    if (typeof record.restoredByUser !== 'boolean') record.restoredByUser = false;
    record.sourceSessionSnapshot = sourceSnapshot;
    record.brief = briefString;
    record.briefMeta = briefMeta;

    if (verification.ok) {
      if (record.status === HANDOFF_STATE.DRAFT_LOCAL_ONLY) {
        transitionRecord(record, HANDOFF_STATE.DRAFT_PREPARED, now);
      } else if (record.status !== HANDOFF_STATE.DRAFT_PREPARED) {
        setLocalOnly(record, verification);
      }
      if (!record.completedSteps.includes(HANDOFF_STATE.DRAFT_PREPARED)) {
        record.completedSteps.push(HANDOFF_STATE.DRAFT_PREPARED);
      }
      if (!record.stageTimestamps[HANDOFF_STATE.DRAFT_PREPARED]) {
        record.stageTimestamps[HANDOFF_STATE.DRAFT_PREPARED] = now;
      }
    } else {
      setLocalOnly(record, verification);
    }

    this._saveRecord(record, previousJson);
    return {
      ok: verification.ok,
      code: verification.ok ? null : WORKSPACE_METADATA_UNVERIFIED,
      record,
    };
  }

  /**
   * Prepare (or refresh before creation) a local handoff draft.
   *
   * When workspace metadata is incomplete/unverifiable the draft is still
   * persisted, but the returned step is `draft_local_only` and no session is
   * created.
   */
  async prepareDraft(input = {}) {
    const identity = resolveInputIdentity(input);
    if (!identity.sourceSessionId) {
      return this._failure('SOURCE_SESSION_ID_REQUIRED', 'sourceSessionId is required');
    }
    if (!identity.handoffKey) {
      return this._failure('HANDOFF_KEY_REQUIRED', 'handoffKey is required');
    }
    return this._withKeyLock(identity.sourceSessionId, identity.handoffKey, async () => {
      const prepared = await this._prepareDraftLocked(input, identity);
      const record = prepared.record;
      return this._outcome(record, {
        ok: prepared.ok,
        code: prepared.code,
      });
    });
  }

  _buildCreatePayload(record) {
    return {
      handoffId: record.handoffId,
      idempotencyKey: record.handoffId,
      sourceSessionId: record.sourceSessionId,
      handoffKey: record.handoffKey,
      draft: record.brief,
      brief: record.brief,
      briefMeta: cloneJsonLike(record.briefMeta),
      workspaceRoots: [...record.workspaceRoots],
      sourceSessionSnapshot: {
        id: record.sourceSessionId,
        workspaceRoots: [...record.workspaceRoots],
      },
      archiveOldSession: record.archiveOldSession,
      deliveryMethod: record.deliveryMethod || 'composer',
      unsentDraftPreserved: record.unsentDraftPreserved === true,
      inFlightJobRefs: cloneJsonLike(record.inFlightJobRefs),
    };
  }

  _buildSeedPayload(record) {
    return {
      handoffId: record.handoffId,
      idempotencyKey: `${record.handoffId}:seed`,
      sourceSessionId: record.sourceSessionId,
      handoffKey: record.handoffKey,
      targetSessionId: record.targetSessionId,
      draft: record.brief,
      brief: record.brief,
      briefMeta: cloneJsonLike(record.briefMeta),
      billingNotice: record.billingNotice || BILLING_NOTICE,
      deliveryMethod: record.deliveryMethod || 'composer',
      workspaceRoots: [...record.targetWorkspaceRoots],
      inFlightJobRefs: cloneJsonLike(record.inFlightJobRefs),
      unsentDraftPreserved: record.unsentDraftPreserved === true,
    };
  }

  async _continueDraftLocked(input, identity) {
    let record = this._readRecord(identity.sourceSessionId, identity.handoffKey);
    if (!record) {
      return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
    }

    const explicitSnapshot = JSON.stringify(record);
    if (this._applyExplicitInputs(record, input)) {
      this._saveRecord(record, explicitSnapshot);
    }

    if (record.status === HANDOFF_STATE.DRAFT_LOCAL_ONLY) {
      const prepared = await this._prepareDraftLocked(input, identity);
      record = prepared.record;
      if (!prepared.ok) {
        return this._outcome(record, {
          ok: false,
          code: WORKSPACE_METADATA_UNVERIFIED,
        });
      }
    }

    if (record.status === HANDOFF_STATE.CREATE_UNCERTAIN) {
      return this._outcome(record, {
        ok: false,
        code: 'CREATE_UNCERTAIN_RECONCILE_REQUIRED',
        message: 'creation outcome is uncertain; reconcile the existing target session before retrying',
      });
    }

    if (record.status === HANDOFF_STATE.DRAFT_SEEDED || record.status === HANDOFF_STATE.SENT) {
      return this._outcome(record, { ok: true });
    }

    if (record.status === HANDOFF_STATE.DRAFT_PREPARED) {
      if (typeof this.createSession !== 'function') {
        return this._outcome(record, {
          ok: false,
          code: 'CREATE_SESSION_UNAVAILABLE',
          message: 'createSession callback is required to create the target session',
        });
      }

      let created;
      const createAttemptedAt = this._now();
      try {
        created = await this.createSession(this._buildCreatePayload(record));
      } catch (error) {
        record.createAttempts = (record.createAttempts || 0) + 1;
        record.lastError = {
          step: HANDOFF_STATE.DRAFT_PREPARED,
          code: 'SESSION_CREATE_FAILED',
          message: errorMessage(error),
          at: createAttemptedAt,
        };
        this._markCreateUncertainState(record, {
          reason: 'SESSION_CREATE_FAILED',
          detail: errorMessage(error),
        });
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'SESSION_CREATE_FAILED',
          error: errorMessage(error),
          extra: { uncertain: true },
        });
      }

      const targetSessionId = extractTargetSessionId(created);
      if (!targetSessionId) {
        record.createAttempts = (record.createAttempts || 0) + 1;
        record.lastError = {
          step: HANDOFF_STATE.DRAFT_PREPARED,
          code: 'SESSION_CREATE_INVALID_RESULT',
          message: 'createSession did not return a target session id',
          at: createAttemptedAt,
        };
        this._markCreateUncertainState(record, {
          reason: 'SESSION_CREATE_INVALID_RESULT',
          detail: 'createSession did not return a target session id',
        });
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'SESSION_CREATE_INVALID_RESULT',
          message: 'createSession did not return a target session id',
          extra: { uncertain: true },
        });
      }

      const returnedRoots = extractTargetWorkspaceRoots(created);
      if (
        returnedRoots
        && (
          returnedRoots.invalid
          || returnedRoots.roots.length !== record.workspaceRoots.length
          || !sameRootSet(returnedRoots.roots, record.workspaceRoots)
        )
      ) {
        record.createAttempts = (record.createAttempts || 0) + 1;
        record.lastError = {
          step: HANDOFF_STATE.DRAFT_PREPARED,
          code: 'TARGET_WORKSPACE_ROOTS_MISMATCH',
          message: 'target session workspace roots do not match the source session',
          at: createAttemptedAt,
        };
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'TARGET_WORKSPACE_ROOTS_MISMATCH',
          message: 'target session workspace roots do not match the source session',
        });
      }

      const createdAt = this._now();
      record.createAttempts = (record.createAttempts || 0) + 1;
      record.targetSessionId = targetSessionId;
      record.targetWorkspaceRoots = [...record.workspaceRoots];
      record.lastError = null;
      transitionRecord(record, HANDOFF_STATE.SESSION_CREATED, createdAt);
      this._saveRecord(record);
    }

    if (record.status === HANDOFF_STATE.SESSION_CREATED && record.deliveryMethod !== 'composer') {
      const copiedAt = this._now();
      if (record.deliveryState !== DELIVERY_STATE.SENT) {
        record.deliveryState = DELIVERY_STATE.DRAFT_COPIED;
      }
      record.copiedAt = record.copiedAt || copiedAt;
      record.lastError = null;
      this._saveRecord(record);
    } else if (record.status === HANDOFF_STATE.SESSION_CREATED) {
      if (typeof this.seedDraft !== 'function') {
        return this._outcome(record, {
          ok: false,
          code: 'SEED_DRAFT_UNAVAILABLE',
          message: 'seedDraft callback is required to seed the target session',
        });
      }

      const seedAttemptedAt = this._now();
      let seedResult;
      try {
        seedResult = await this.seedDraft(this._buildSeedPayload(record));
      } catch (error) {
        record.seedAttempts = (record.seedAttempts || 0) + 1;
        record.lastError = {
          step: HANDOFF_STATE.SESSION_CREATED,
          code: 'SEED_DRAFT_FAILED',
          message: errorMessage(error),
          at: seedAttemptedAt,
        };
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'SEED_DRAFT_FAILED',
          error: errorMessage(error),
        });
      }

      const readbackFailed = isObject(seedResult)
        && (
          seedResult.readbackVerified === false
          || seedResult.composerReadbackVerified === false
          || seedResult.verified === false
          || seedResult.ok === false
          || seedResult.success === false
        );
      if (readbackFailed) {
        record.seedAttempts = (record.seedAttempts || 0) + 1;
        record.lastError = {
          step: HANDOFF_STATE.SESSION_CREATED,
          code: 'DRAFT_SEED_READBACK_UNVERIFIED',
          message: 'composer write read-back was not verified; draft was not marked as seeded',
          at: seedAttemptedAt,
        };
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'DRAFT_SEED_READBACK_UNVERIFIED',
          message: 'composer write read-back was not verified; draft was not marked as seeded',
        });
      }

      record.seedAttempts = (record.seedAttempts || 0) + 1;
      record.seededAt = this._now();
      if (record.deliveryState !== DELIVERY_STATE.SENT) {
        record.deliveryState = DELIVERY_STATE.DRAFT_SEEDED;
      }
      record.lastError = null;
      transitionRecord(record, HANDOFF_STATE.DRAFT_SEEDED, record.seededAt);
      this._saveRecord(record);
    }

    return this._outcome(record, { ok: true });
  }

  /**
   * Advance an existing draft. Re-running after a seed failure skips the
   * already-completed session creation and only retries seedDraft.
   */
  async continueHandoff(input = {}) {
    const identity = resolveInputIdentity(input);
    if (!identity.sourceSessionId) {
      return this._failure('SOURCE_SESSION_ID_REQUIRED', 'sourceSessionId is required');
    }
    if (!identity.handoffKey) {
      return this._failure('HANDOFF_KEY_REQUIRED', 'handoffKey is required');
    }
    return this._withKeyLock(identity.sourceSessionId, identity.handoffKey, async () => {
      return this._continueDraftLocked(input, identity);
    });
  }

  /** Alias for continueHandoff. */
  async resumeHandoff(input = {}) {
    return this.continueHandoff(input);
  }

  /**
   * Convenience entry point: prepare the draft and, when workspace metadata is
   * verified, advance it through session creation and draft seeding. It never
   * sends the first message (that remains an explicit sendHandoff call).
   */
  async startHandoff(input = {}) {
    const prepared = await this.prepareDraft(input);
    if (!prepared.ok && prepared.step === HANDOFF_STATE.DRAFT_LOCAL_ONLY) {
      return prepared;
    }
    return this.continueHandoff(input);
  }

  _buildSendPayload(record) {
    return {
      handoffId: record.handoffId,
      idempotencyKey: `${record.handoffId}:send`,
      sourceSessionId: record.sourceSessionId,
      handoffKey: record.handoffKey,
      targetSessionId: record.targetSessionId,
      draft: record.brief,
      brief: record.brief,
      briefMeta: cloneJsonLike(record.briefMeta),
      billingNotice: record.billingNotice || BILLING_NOTICE,
      startsModelBilling: true,
      deliveryMethod: record.deliveryMethod || 'composer',
      workspaceRoots: [...record.targetWorkspaceRoots],
      inFlightJobRefs: cloneJsonLike(record.inFlightJobRefs),
      unsentDraftPreserved: record.unsentDraftPreserved === true,
    };
  }

  /**
   * Explicitly send the delivered draft as the first message of the target
   * session. Calling this function is what authorizes the billing transition;
   * prepare/continue/start never send automatically.
   *
   * A missing callback, a thrown callback or an explicit failure receipt never
   * changes the handoff to `sent` and never produces verified evidence. A
   * successful callback only yields `sentEvidence.verified = true` when its
   * receipt binds this target session, a first-turn id and an observed time.
   */
  async sendHandoff(input = {}) {
    const identity = resolveInputIdentity(input);
    if (!identity.sourceSessionId) {
      return this._failure('SOURCE_SESSION_ID_REQUIRED', 'sourceSessionId is required');
    }
    if (!identity.handoffKey) {
      return this._failure('HANDOFF_KEY_REQUIRED', 'handoffKey is required');
    }
    return this._withKeyLock(identity.sourceSessionId, identity.handoffKey, async () => {
      const record = this._readRecord(identity.sourceSessionId, identity.handoffKey);
      if (!record) {
        return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
      }
      if (record.status === HANDOFF_STATE.SENT) {
        return this._outcome(record, { ok: true });
      }
      const canSendFromSessionCreated = record.status === HANDOFF_STATE.SESSION_CREATED
        && (
          record.deliveryState === DELIVERY_STATE.DRAFT_COPIED
          || record.deliveryState === DELIVERY_STATE.DRAFT_SEEDED
        );
      if (record.status !== HANDOFF_STATE.DRAFT_SEEDED && !canSendFromSessionCreated) {
        return this._outcome(record, {
          ok: false,
          code: 'INVALID_HANDOFF_STATE',
          message: `cannot send from state ${record.status}`,
        });
      }

      const attemptedAt = this._now();
      if (typeof this.sendFirstMessage !== 'function') {
        record.sendAttempts = (record.sendAttempts || 0) + 1;
        record.sentEvidence = {
          verified: false,
          targetSessionId: record.targetSessionId ?? null,
          firstTurnId: null,
          observedAt: null,
          recordedAt: attemptedAt,
          source: 'unavailable',
          reasonCode: 'SEND_FIRST_MESSAGE_UNAVAILABLE',
        };
        record.lastError = {
          step: record.status,
          code: 'SEND_FIRST_MESSAGE_UNAVAILABLE',
          message: 'sendFirstMessage callback is required to authorize the first message',
          at: attemptedAt,
        };
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'SEND_FIRST_MESSAGE_UNAVAILABLE',
          message: 'sendFirstMessage callback is required to authorize the first message',
        });
      }

      let receipt;
      try {
        receipt = await this.sendFirstMessage(this._buildSendPayload(record));
      } catch (error) {
        record.sendAttempts = (record.sendAttempts || 0) + 1;
        record.sentEvidence = {
          verified: false,
          targetSessionId: record.targetSessionId ?? null,
          firstTurnId: null,
          observedAt: null,
          recordedAt: this._now(),
          source: 'send_first_message',
          reasonCode: 'SEND_FIRST_MESSAGE_FAILED',
        };
        record.lastError = {
          step: record.status,
          code: 'SEND_FIRST_MESSAGE_FAILED',
          message: errorMessage(error),
          at: attemptedAt,
        };
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'SEND_FIRST_MESSAGE_FAILED',
          error: errorMessage(error),
        });
      }

      if (
        isObject(receipt)
        && (
          receipt.ok === false
          || receipt.success === false
          || receipt.sent === false
          || receipt.delivered === false
        )
      ) {
        const receiptCode = normalizeIdentifier(receipt.code) || 'SEND_FIRST_MESSAGE_FAILED';
        const receiptMessage = normalizeIdentifier(receipt.message ?? receipt.error)
          || 'sendFirstMessage reported a failure receipt';
        record.sendAttempts = (record.sendAttempts || 0) + 1;
        record.sentEvidence = {
          verified: false,
          targetSessionId: record.targetSessionId ?? null,
          firstTurnId: null,
          observedAt: null,
          recordedAt: this._now(),
          source: 'send_first_message',
          reasonCode: receiptCode,
        };
        record.lastError = {
          step: record.status,
          code: receiptCode,
          message: receiptMessage,
          at: attemptedAt,
        };
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: receiptCode,
          message: receiptMessage,
        });
      }

      const sentAt = this._now();
      const recordTarget = normalizeIdentifier(record.targetSessionId);
      const receiptTarget = normalizeIdentifier(
        receipt?.targetSessionId
          ?? receipt?.sessionId
          ?? receipt?.conversation?.sessionId
          ?? receipt?.session?.sessionId,
      ) || recordTarget;
      const firstTurnId = normalizeIdentifier(
        receipt?.firstTurnId
          ?? receipt?.turnId
          ?? receipt?.firstMessageId
          ?? input.firstTurnId
          ?? input.turnId,
      );
      const observedAt = normalizeObservedAt(
        receipt?.observedAt
          ?? receipt?.startedAt
          ?? receipt?.firstTurnAt
          ?? receipt?.at,
        sentAt,
      );
      const receiptDeniedEvidence = isObject(receipt)
        && (receipt.verified === false || receipt.hostEvidenceVerified === false);
      const verified = receiptDeniedEvidence !== true
        && recordTarget !== ''
        && receiptTarget === recordTarget
        && firstTurnId !== ''
        && observedAt !== '';

      record.sendAttempts = (record.sendAttempts || 0) + 1;
      record.sentAt = sentAt;
      record.sentEvidence = {
        verified,
        targetSessionId: record.targetSessionId ?? null,
        firstTurnId: firstTurnId || null,
        observedAt: observedAt || null,
        recordedAt: sentAt,
        source: 'send_first_message',
        ...(verified
          ? {}
          : {
            reasonCode: firstTurnId === ''
              ? 'FIRST_TURN_EVIDENCE_REQUIRED'
              : 'SENT_EVIDENCE_UNVERIFIED',
          }),
      };
      if (record.deliveryState !== DELIVERY_STATE.SENT) {
        record.deliveryState = DELIVERY_STATE.SENT;
      }
      record.lastError = null;
      transitionRecord(record, HANDOFF_STATE.SENT, sentAt);
      this._saveRecord(record);
      return this._outcome(record, {
        ok: true,
        extra: { sentEvidenceVerified: verified },
      });
    });
  }

  /** Alias for sendHandoff (host-managed first message). */
  async markSent(input = {}) {
    return this.sendHandoff(input);
  }

  /**
   * Mark a target-session creation attempt as ambiguous (timeout, transport
   * loss, malformed result). The manager refuses to call createSession again
   * until the existing target session is reconciled explicitly.
   */
  markCreateUncertain(input = {}) {
    const source = isObject(input) ? input : {};
    const record = this._resolveRecordInput(source);
    if (!record) {
      return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
    }
    if (record.targetSessionId) {
      return this._outcome(record, {
        ok: false,
        code: 'TARGET_SESSION_ALREADY_CREATED',
        message: 'a target session already exists; reconcile against it instead',
      });
    }
    if (
      record.status !== HANDOFF_STATE.DRAFT_PREPARED
      && record.status !== HANDOFF_STATE.CREATE_UNCERTAIN
    ) {
      return this._outcome(record, {
        ok: false,
        code: 'INVALID_HANDOFF_STATE',
        message: `cannot mark creation uncertain from state ${record.status}`,
      });
    }
    const previous = JSON.stringify(record);
    this._applyExplicitInputs(record, source);
    record.createAttempts = Math.max(Number(record.createAttempts) || 0, 1);
    const uncertain = this._markCreateUncertainState(record, {
      reason: normalizeIdentifier(source.reason) || 'CREATE_OUTCOME_UNCERTAIN',
      detail: source.message ?? source.error ?? null,
    });
    record.lastError = {
      step: HANDOFF_STATE.CREATE_UNCERTAIN,
      code: 'SESSION_CREATE_UNCERTAIN',
      message: 'creation outcome is uncertain; reconcile before retrying',
      at: uncertain.at,
    };
    this._saveRecord(record, previous);
    return this._outcome(record, {
      ok: true,
      extra: { uncertain: true, createUncertain: cloneJsonLike(uncertain) },
    });
  }

  /**
   * Bind an already-created target session to an uncertain handoff without
   * calling createSession. The same session id may not be bound to two
   * handoffs, and reconciliation never invents a second empty session.
   */
  reconcileCreatedSession(input = {}) {
    const source = isObject(input) ? input : {};
    const record = this._resolveRecordInput(source);
    if (!record) {
      return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
    }

    let targetSessionId = extractTargetSessionId(source);
    if (!targetSessionId) {
      targetSessionId = extractTargetSessionId(
        source.created ?? source.result ?? source.createdSession ?? source.session ?? null,
      );
    }
    if (!targetSessionId) {
      targetSessionId = normalizeIdentifier(
        source.createdSessionId
          ?? source.existingSessionId
          ?? source.reconciledTargetSessionId,
      ) || null;
    }
    if (!targetSessionId) {
      return this._outcome(record, {
        ok: false,
        code: 'TARGET_SESSION_ID_REQUIRED',
        message: 'targetSessionId is required to reconcile an uncertain creation',
      });
    }
    if (targetSessionId === record.sourceSessionId) {
      return this._outcome(record, {
        ok: false,
        code: 'TARGET_SESSION_INVALID',
        message: 'target session must be distinct from the source session',
      });
    }
    if (
      record.status !== HANDOFF_STATE.CREATE_UNCERTAIN
      && record.status !== HANDOFF_STATE.SESSION_CREATED
    ) {
      return this._outcome(record, {
        ok: false,
        code: 'INVALID_HANDOFF_STATE',
        message: `cannot reconcile a target session from state ${record.status}`,
      });
    }
    if (record.targetSessionId && record.targetSessionId !== targetSessionId) {
      return this._outcome(record, {
        ok: false,
        code: 'TARGET_SESSION_MISMATCH',
        message: 'target session id does not match the already bound target session',
      });
    }

    const returnedRoots = extractTargetWorkspaceRoots(
      source.created ?? source.result ?? source,
    );
    if (
      returnedRoots
      && (
        returnedRoots.invalid
        || returnedRoots.roots.length !== record.workspaceRoots.length
        || !sameRootSet(returnedRoots.roots, record.workspaceRoots)
      )
    ) {
      return this._outcome(record, {
        ok: false,
        code: 'TARGET_WORKSPACE_ROOTS_MISMATCH',
        message: 'target session workspace roots do not match the source session',
      });
    }

    if (!record.targetSessionId) {
      const boundElsewhere = this._findRecordByTargetSessionId(targetSessionId);
      if (boundElsewhere && boundElsewhere.handoffId !== record.handoffId) {
        return this._outcome(record, {
          ok: false,
          code: 'TARGET_SESSION_ALREADY_BOUND',
          message: 'target session is already bound to another handoff',
        });
      }
    }

    const now = this._now();
    const previousStatus = record.status;
    const previous = JSON.stringify(record);
    record.targetSessionId = targetSessionId;
    if (
      !Array.isArray(record.targetWorkspaceRoots)
      || record.targetWorkspaceRoots.length !== record.workspaceRoots.length
      || !sameRootSet(record.targetWorkspaceRoots, record.workspaceRoots)
    ) {
      record.targetWorkspaceRoots = [...record.workspaceRoots];
    }
    record.lastCreateUncertain = record.createUncertain ?? null;
    record.createUncertain = null;
    record.reconciledAt = now;
    record.createReconciliation = {
      at: now,
      targetSessionId,
      previousStatus,
    };
    record.lastError = null;
    if (previousStatus === HANDOFF_STATE.CREATE_UNCERTAIN) {
      transitionRecord(record, HANDOFF_STATE.SESSION_CREATED, now);
    } else if (!record.completedSteps.includes(HANDOFF_STATE.SESSION_CREATED)) {
      record.completedSteps.push(HANDOFF_STATE.SESSION_CREATED);
    }
    this._saveRecord(record, previous);
    return this._outcome(record, {
      ok: true,
      extra: { reconciled: true, targetSessionId },
    });
  }

  /**
   * Record a clipboard/manual copy. This only sets `deliveryState` to
   * `draft_copied`; it never claims that a composer was seeded.
   */
  markDraftCopied(input = {}) {
    const source = isObject(input) ? input : {};
    const record = this._resolveRecordInput(source);
    if (!record) {
      return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
    }
    const previous = JSON.stringify(record);
    if (typeof source.archiveOldSession === 'boolean') {
      this._applyExplicitInputs(record, source);
    }
    if (typeof source.deliveryMethod === 'string') {
      record.deliveryMethod = normalizeDeliveryMethod(
        source.deliveryMethod,
        record.deliveryMethod || 'clipboard',
      );
    } else if (record.deliveryMethod === 'composer' && record.deliveryState !== DELIVERY_STATE.SENT) {
      record.deliveryMethod = 'clipboard';
    }
    if (
      record.deliveryState !== DELIVERY_STATE.DRAFT_SEEDED
      && record.deliveryState !== DELIVERY_STATE.SENT
    ) {
      record.deliveryState = DELIVERY_STATE.DRAFT_COPIED;
      record.copiedAt = record.copiedAt || this._now();
    }
    record.lastError = null;
    this._saveRecord(record, previous);
    return this._outcome(record, { ok: true });
  }

  /**
   * Record a composer seed only after the caller confirms the composer write
   * was read back successfully. A copy can never be upgraded without that
   * explicit read-back confirmation.
   */
  markDraftSeeded(input = {}) {
    const source = isObject(input) ? input : {};
    const record = this._resolveRecordInput(source);
    if (!record) {
      return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
    }
    if (!record.targetSessionId) {
      return this._outcome(record, {
        ok: false,
        code: 'TARGET_SESSION_NOT_CREATED',
        message: 'target session must exist before recording a seeded draft',
      });
    }
    const readbackVerified = source.composerReadbackVerified === true
      || source.readbackVerified === true
      || source.cdpReadbackVerified === true
      || source.composerVerified === true
      || source.verified === true;
    const method = normalizeDeliveryMethod(
      source.deliveryMethod,
      record.deliveryMethod || 'composer',
    );
    if (method !== 'composer') {
      return this._outcome(record, {
        ok: false,
        code: 'DELIVERY_METHOD_NOT_COMPOSER',
        message: 'draft_seeded requires the composer delivery method',
      });
    }
    const previous = JSON.stringify(record);
    if (!readbackVerified) {
      record.lastError = {
        step: record.status,
        code: 'DRAFT_READBACK_UNVERIFIED',
        message: 'composer read-back verification is required before marking draft_seeded',
        at: this._now(),
      };
      this._saveRecord(record, previous);
      return this._outcome(record, {
        ok: false,
        code: 'DRAFT_READBACK_UNVERIFIED',
        message: 'composer read-back verification is required before marking draft_seeded',
      });
    }
    if (
      record.status !== HANDOFF_STATE.SESSION_CREATED
      && record.status !== HANDOFF_STATE.DRAFT_SEEDED
      && record.status !== HANDOFF_STATE.SENT
    ) {
      return this._outcome(record, {
        ok: false,
        code: 'INVALID_HANDOFF_STATE',
        message: `cannot mark draft seeded from state ${record.status}`,
      });
    }
    record.deliveryMethod = 'composer';
    if (record.status !== HANDOFF_STATE.SENT) {
      record.deliveryState = DELIVERY_STATE.DRAFT_SEEDED;
    }
    record.seededAt = record.seededAt || this._now();
    record.lastError = null;
    if (record.status === HANDOFF_STATE.SESSION_CREATED) {
      transitionRecord(record, HANDOFF_STATE.DRAFT_SEEDED, record.seededAt);
    }
    this._saveRecord(record, previous);
    return this._outcome(record, { ok: true });
  }

  /** Shorter aliases for hosts that use verb-only names. */
  markCopied(input = {}) {
    return this.markDraftCopied(input);
  }

  markSeeded(input = {}) {
    return this.markDraftSeeded(input);
  }

  /**
   * Record explicit trusted evidence that the target session's first real turn
   * started. This is the only way to create verified evidence without a
   * successful `sendFirstMessage` callback. Missing target, first-turn id or
   * observed time never produces `verified: true`.
   */
  recordSentEvidence(input = {}) {
    const source = isObject(input) ? input : {};
    const receipt = isObject(source.receipt) ? source.receipt : {};
    const record = this._resolveRecordInput(source);
    if (!record) {
      return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
    }
    const suppliedHandoffId = normalizeIdentifier(source.handoffId);
    if (suppliedHandoffId !== '' && suppliedHandoffId !== record.handoffId) {
      return this._outcome(record, {
        ok: false,
        code: 'HANDOFF_ID_MISMATCH',
        message: 'handoffId does not match this handoff record',
      });
    }
    const recordTarget = normalizeIdentifier(record.targetSessionId);
    if (recordTarget === '') {
      return this._outcome(record, {
        ok: false,
        code: 'TARGET_SESSION_NOT_CREATED',
        message: 'target session must exist before recording first-turn evidence',
      });
    }

    const suppliedTarget = normalizeIdentifier(
      source.targetSessionId
        ?? source.sessionId
        ?? receipt.targetSessionId
        ?? receipt.sessionId,
    );
    const firstTurnId = normalizeIdentifier(
      source.firstTurnId
        ?? source.turnId
        ?? source.firstMessageId
        ?? receipt.firstTurnId
        ?? receipt.turnId,
    );
    const observedAt = normalizeObservedAt(
      source.observedAt ?? source.at ?? receipt.observedAt ?? receipt.at,
      '',
    );
    const targetMismatch = suppliedTarget !== '' && suppliedTarget !== recordTarget;
    const explicitDenied = source.verified === false || receipt.verified === false;
    const validStatus = record.status === HANDOFF_STATE.SENT
      || record.status === HANDOFF_STATE.DRAFT_SEEDED
      || record.status === HANDOFF_STATE.SESSION_CREATED;
    const verified = validStatus
      && !targetMismatch
      && !explicitDenied
      && firstTurnId !== ''
      && observedAt !== '';
    const now = this._now();
    record.sentEvidence = {
      verified,
      targetSessionId: recordTarget,
      firstTurnId: firstTurnId || null,
      observedAt: observedAt || null,
      recordedAt: now,
      source: 'explicit_record',
      ...(verified
        ? {}
        : {
          reasonCode: !validStatus
            ? 'INVALID_HANDOFF_STATE'
            : targetMismatch
              ? 'TARGET_SESSION_MISMATCH'
              : explicitDenied
                ? 'SENT_EVIDENCE_DENIED'
                : 'SENT_EVIDENCE_INCOMPLETE',
        }),
    };

    if (!validStatus) {
      record.lastError = {
        step: record.status,
        code: 'INVALID_HANDOFF_STATE',
        message: `cannot record sent evidence from state ${record.status}`,
        at: now,
      };
      this._saveRecord(record);
      return this._outcome(record, {
        ok: false,
        code: 'INVALID_HANDOFF_STATE',
        message: `cannot record sent evidence from state ${record.status}`,
      });
    }
    if (!verified) {
      record.lastError = {
        step: record.status,
        code: 'SENT_EVIDENCE_INVALID',
        message: 'first-turn evidence must bind this target, a first-turn id and observedAt',
        at: now,
      };
      this._saveRecord(record);
      return this._outcome(record, {
        ok: false,
        code: 'SENT_EVIDENCE_INVALID',
        message: 'first-turn evidence must bind this target, a first-turn id and observedAt',
      });
    }

    if (record.status !== HANDOFF_STATE.SENT) {
      transitionRecord(record, HANDOFF_STATE.SENT, now);
    }
    if (record.deliveryState !== DELIVERY_STATE.SENT) {
      record.deliveryState = DELIVERY_STATE.SENT;
    }
    record.sentAt = record.sentAt || now;
    record.lastError = null;
    this._saveRecord(record);
    return this._outcome(record, {
      ok: true,
      extra: { sentEvidenceVerified: true },
    });
  }

  /**
   * Evaluate automatic archive eligibility for this handoff. The policy is
   * authoritative; this wrapper only feeds the persisted record identity,
   * delivery state and optional host observations into it.
   */
  evaluateArchive(input = {}) {
    const source = isObject(input) ? input : {};
    const record = this._resolveRecordInput(source);
    if (!record) {
      const sourceId = normalizeIdentifier(source.sourceSessionId ?? source.sourceId);
      const targetId = normalizeIdentifier(source.targetSessionId ?? source.targetId);
      if (sourceId !== '' && targetId !== '') {
        return evaluateAutoArchiveEligibility(source);
      }
      return {
        eligible: false,
        archiveState: 'blocked',
        reasonCode: 'HANDOFF_DRAFT_NOT_FOUND',
        failedGuards: ['handoffRecord'],
      };
    }

    const activeJobCount = source.activeBridgeJobCount
      ?? source.inFlightActiveJobCount
      ?? (Array.isArray(source.activeBridgeJobs) ? source.activeBridgeJobs.length : undefined)
      ?? record.activeBridgeJobCount
      ?? countActiveBridgeJobs(record);
    const pendingApprovalCount = source.pendingApprovalCount
      ?? source.approvalCount
      ?? (Array.isArray(source.pendingApprovals) ? source.pendingApprovals.length : undefined)
      ?? record.pendingApprovalCount
      ?? (Array.isArray(record.pendingApprovals) ? record.pendingApprovals.length : undefined);
    const pendingAskCount = source.pendingAskCount
      ?? source.askCount
      ?? (Array.isArray(source.pendingAsks) ? source.pendingAsks.length : undefined)
      ?? record.pendingAskCount
      ?? (Array.isArray(record.pendingAsks) ? record.pendingAsks.length : undefined);
    const deliveryState = record.status === HANDOFF_STATE.SENT
      ? (source.deliveryState ?? record.deliveryState)
      : record.deliveryState;
    const ctx = {
      pilotEffectiveActive: resolvePilotEffectiveActive(source),
      archiveOldSession: record.archiveOldSession === true,
      sourceSessionId: record.sourceSessionId,
      targetSessionId: record.targetSessionId,
      workspaceMatch: source.workspaceMatch
        ?? (
          Boolean(record.targetSessionId)
          && sameRootSet(record.targetWorkspaceRoots, record.workspaceRoots)
        ),
      sentEvidence: hasOwn(source, 'sentEvidence')
        ? source.sentEvidence
        : record.sentEvidence,
      deliveryState,
      sourceRunState: source.sourceRunState ?? record.sourceRunState,
      activeBridgeJobCount: activeJobCount,
      pendingApprovalCount,
      pendingAskCount,
      manuallyTakenOver: record.manuallyTakenOver === true || source.manuallyTakenOver === true,
      protectedSession: record.protectedSession === true || source.protectedSession === true,
      restoredByUser: record.restoredByUser === true || source.restoredByUser === true,
      hostAlreadyArchived: record.hostAlreadyArchived === true || source.hostAlreadyArchived === true,
    };
    const passThroughKeys = [
      'composerCleanVerified',
      'draftRevision',
      'draftDigest',
      'snapshotDraftRevision',
      'snapshotDraftDigest',
      'hasUnsnapshottedDraft',
      'unsnapshottedDraft',
      'unsnapshottedDraftCount',
      'unsnapshottedDrafts',
    ];
    for (const key of passThroughKeys) {
      if (source[key] !== undefined) ctx[key] = source[key];
      else if (record[key] !== undefined) ctx[key] = record[key];
    }
    if (source.draftSnapshot !== undefined) ctx.draftSnapshot = source.draftSnapshot;
    else if (record.draftSnapshot !== undefined) ctx.draftSnapshot = record.draftSnapshot;

    const result = evaluateAutoArchiveEligibility(ctx);
    const previous = JSON.stringify(record);
    const terminalState = record.archiveState === 'archived'
      || record.archiveState === 'restored'
      || record.archiveState === 'archiving'
      || record.archiveState === 'restoring';
    if (!terminalState) {
      if (result.eligible) record.archiveState = 'eligible';
      else if (result.reasonCode === 'ARCHIVE_NOT_SELECTED') record.archiveState = 'not_requested';
      else record.archiveState = 'blocked';
    }
    record.archiveEvaluation = {
      at: this._now(),
      eligible: result.eligible,
      reasonCode: result.reasonCode ?? null,
      failedGuards: [...result.failedGuards],
    };
    this._saveRecord(record, previous);
    return result;
  }

  /**
   * Evaluate a user-initiated one-click archive/restore for this handoff.
   * It intentionally ignores the default-off pilot and composer probe.
   */
  evaluateManualArchive(input = {}) {
    const source = isObject(input) ? input : {};
    const record = this._resolveRecordInput(source);
    if (!record) return evaluateManualArchiveAllowed(source);
    const ctx = {
      ...source,
      sourceSessionId: record.sourceSessionId,
      targetSessionId: record.targetSessionId,
      workspaceMatch: source.workspaceMatch
        ?? (
          Boolean(record.targetSessionId)
          && sameRootSet(record.targetWorkspaceRoots, record.workspaceRoots)
        ),
      sourceRunState: source.sourceRunState ?? record.sourceRunState,
      activeBridgeJobCount: source.activeBridgeJobCount
        ?? source.inFlightActiveJobCount
        ?? (Array.isArray(source.activeBridgeJobs) ? source.activeBridgeJobs.length : undefined)
        ?? record.activeBridgeJobCount
        ?? countActiveBridgeJobs(record),
      pendingApprovalCount: source.pendingApprovalCount
        ?? source.approvalCount
        ?? (Array.isArray(source.pendingApprovals) ? source.pendingApprovals.length : undefined)
        ?? record.pendingApprovalCount
        ?? (Array.isArray(record.pendingApprovals) ? record.pendingApprovals.length : undefined),
      pendingAskCount: source.pendingAskCount
        ?? source.askCount
        ?? (Array.isArray(source.pendingAsks) ? source.pendingAsks.length : undefined)
        ?? record.pendingAskCount
        ?? (Array.isArray(record.pendingAsks) ? record.pendingAsks.length : undefined),
    };
    return evaluateManualArchiveAllowed(ctx);
  }

  /**
   * Persist an archive host result. Accepts an explicit `archiveState` (or
   * `ok` / `failed` / `blocked` / `uncertain` shorthand) plus an optional
   * receipt. Full host confirmation is recorded only when the receipt proves
   * it; a local fold preference never implies a verified host archive.
   */
  markArchiveResult(input = {}, maybeReceipt = undefined) {
    let source = isObject(input) ? input : {};
    let record = this._resolveRecordInput(source);
    if (!record && typeof input === 'string' && isObject(maybeReceipt)) {
      const recordFromReceipt = this._resolveRecordInput(maybeReceipt);
      if (recordFromReceipt) {
        return this.markArchiveResult({ ...maybeReceipt, archiveState: input });
      }
    }
    if (!record) {
      return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
    }
    if (typeof input === 'string') source = { ...source, archiveState: input };
    let state = typeof input === 'string'
      ? input
      : (source.archiveState ?? source.state ?? source.result ?? source.archiveResult);
    if (typeof state !== 'string') {
      if (source.ok === true || source.success === true || source.archived === true) state = 'archived';
      else if (
        source.ok === false
        || source.success === false
        || source.failed === true
        || source.error !== undefined
      ) {
        state = 'failed';
      } else if (source.blocked === true) state = 'blocked';
      else if (source.uncertain === true) state = 'uncertain';
      else state = '';
    }
    state = normalizeIdentifier(state).toLowerCase();
    const aliases = {
      success: 'archived',
      ok: 'archived',
      failure: 'failed',
      error: 'failed',
      restore: 'restored',
      unarchive: 'restored',
    };
    if (aliases[state]) state = aliases[state];
    if (!ARCHIVE_STATES.includes(state)) {
      return this._failure(
        'INVALID_ARCHIVE_STATE',
        `unknown archive state: ${state || '(missing)'}`,
      );
    }
    const receipt = maybeReceipt !== undefined
      ? maybeReceipt
      : (source.receipt !== undefined
        ? source.receipt
        : source.archiveReceipt ?? null);
    const previous = JSON.stringify(record);
    const now = this._now();
    if (state === 'restored') {
      applyUnarchiveRestored(record, receipt);
      record.archiveResult = {
        archiveState: 'restored',
        at: now,
        receipt: cloneJsonLike(receipt ?? null),
      };
      this._saveRecord(record, previous);
      return this._outcome(record, {
        ok: true,
        extra: { archiveState: 'restored', restoredByUser: true },
      });
    }

    record.archiveState = state;
    record.archiveResult = {
      archiveState: state,
      at: now,
      receipt: cloneJsonLike(receipt ?? null),
      error: source.error !== undefined
        ? cloneJsonLike(source.error)
        : source.message !== undefined
          ? String(source.message)
          : null,
    };
    if (state === 'archived') {
      record.oldSessionArchived = true;
      record.hostAlreadyArchived = true;
      record.hostArchiveVerified = source.hostArchiveVerified === true
        || (isObject(receipt)
          && (receipt.verified === true || receipt.hostArchiveVerified === true));
      record.archivedAt = now;
      record.lastError = null;
    } else {
      if (typeof source.oldSessionArchived === 'boolean') {
        record.oldSessionArchived = source.oldSessionArchived;
      }
      if (state === 'failed' || state === 'blocked' || state === 'uncertain') {
        record.lastError = {
          step: 'archive',
          code: normalizeIdentifier(source.code) || `ARCHIVE_${state.toUpperCase()}`,
          message: source.error !== undefined
            ? String(source.error)
            : source.message !== undefined
              ? String(source.message)
              : null,
          at: now,
        };
      }
    }
    this._saveRecord(record, previous);
    return this._outcome(record, {
      ok: true,
      extra: { archiveState: state },
    });
  }

  /**
   * Mark a user-initiated unarchive/restore. The handoff permanently carries
   * `restoredByUser = true`, so automatic archiving can never fire again for
   * the same handoff even if the checkbox is re-selected.
   */
  markRestoredByUser(input = {}, maybeReceipt = undefined) {
    const source = isObject(input) ? input : {};
    const record = this._resolveRecordInput(source);
    if (!record) {
      return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
    }
    const receipt = maybeReceipt !== undefined
      ? maybeReceipt
      : (source.receipt !== undefined
        ? source.receipt
        : source.unarchiveReceipt ?? null);
    const previous = JSON.stringify(record);
    const now = this._now();
    applyUnarchiveRestored(record, receipt);
    record.hostAlreadyArchived = false;
    record.restoredAt = now;
    record.archiveResult = {
      archiveState: 'restored',
      at: now,
      receipt: cloneJsonLike(receipt ?? null),
    };
    this._saveRecord(record, previous);
    return this._outcome(record, {
      ok: true,
      extra: { archiveState: 'restored', restoredByUser: true },
    });
  }

  /**
   * Explicitly reassign an in-flight job's recipient to the handoff target
   * session. The previous owner is captured from the stored job (never trusted
   * from caller input) and recorded in both the job and reassignments[].
   */
  async reassignInFlightJob(input = {}) {
    const identity = resolveInputIdentity(input);
    if (!identity.sourceSessionId) {
      return this._failure('SOURCE_SESSION_ID_REQUIRED', 'sourceSessionId is required');
    }
    if (!identity.handoffKey) {
      return this._failure('HANDOFF_KEY_REQUIRED', 'handoffKey is required');
    }
    return this._withKeyLock(identity.sourceSessionId, identity.handoffKey, async () => {
      const record = this._readRecord(identity.sourceSessionId, identity.handoffKey);
      if (!record) {
        return this._failure('HANDOFF_DRAFT_NOT_FOUND', 'prepareDraft must be called first');
      }
      if (!record.targetSessionId) {
        return this._outcome(record, {
          ok: false,
          code: 'TARGET_SESSION_NOT_CREATED',
          message: 'target session must be created before reassigning in-flight jobs',
        });
      }

      const jobId = normalizeIdentifier(
        input.jobId ?? input.taskId ?? input.job?.jobId ?? input.job?.id,
      );
      if (!jobId) {
        return this._outcome(record, {
          ok: false,
          code: 'IN_FLIGHT_JOB_ID_REQUIRED',
          message: 'jobId is required',
        });
      }
      const job = record.inFlightJobs.find((candidate) => candidate.jobId === jobId);
      if (!job) {
        return this._outcome(record, {
          ok: false,
          code: 'IN_FLIGHT_JOB_NOT_FOUND',
          message: `in-flight job not found: ${jobId}`,
        });
      }

      const requestedTarget = normalizeIdentifier(
        input.targetSessionId
          ?? input.newOwnerSessionId
          ?? input.toSessionId
          ?? record.targetSessionId,
      );
      if (requestedTarget !== record.targetSessionId) {
        return this._outcome(record, {
          ok: false,
          code: 'TARGET_SESSION_MISMATCH',
          message: 'in-flight job may only be reassigned to this handoff target session',
        });
      }

      const previousOwnerSessionId = job.ownerSessionId ?? record.sourceSessionId;
      const suppliedPrevious = input.previousOwnerSessionId;
      if (
        suppliedPrevious !== undefined
        && suppliedPrevious !== null
        && normalizeIdentifier(suppliedPrevious) !== previousOwnerSessionId
      ) {
        return this._outcome(record, {
          ok: false,
          code: 'IN_FLIGHT_JOB_OWNER_MISMATCH',
          message: 'previousOwnerSessionId does not match the stored job owner',
        });
      }

      if (previousOwnerSessionId === record.targetSessionId) {
        const existingAudit = [...record.reassignments]
          .reverse()
          .find((entry) => entry.jobId === jobId) ?? null;
        return this._outcome(record, {
          ok: true,
          extra: { reassignment: existingAudit },
        });
      }

      const reassignedAt = this._now();
      const reassignment = {
        jobId,
        previousOwnerSessionId,
        ownerSessionId: record.targetSessionId,
        targetSessionId: record.targetSessionId,
        reason: input.reason === undefined || input.reason === null
          ? null
          : String(input.reason),
        reassignedAt,
        explicit: true,
      };

      if (typeof this.reassignJob === 'function') {
        try {
          await this.reassignJob({
            handoffId: record.handoffId,
            sourceSessionId: record.sourceSessionId,
            handoffKey: record.handoffKey,
            jobId,
            previousOwnerSessionId,
            targetSessionId: record.targetSessionId,
            ownerSessionId: record.targetSessionId,
            reason: reassignment.reason,
            reassignedAt,
          });
        } catch (error) {
          record.lastError = {
            step: record.status,
            code: 'REASSIGN_IN_FLIGHT_JOB_FAILED',
            message: errorMessage(error),
            at: reassignedAt,
          };
          this._saveRecord(record);
          return this._outcome(record, {
            ok: false,
            code: 'REASSIGN_IN_FLIGHT_JOB_FAILED',
            error: errorMessage(error),
          });
        }
      }

      job.previousOwnerSessionId = previousOwnerSessionId;
      job.ownerSessionId = record.targetSessionId;
      job.reassignedAt = reassignedAt;
      const ref = record.inFlightJobRefs.find((candidate) => candidate.jobId === jobId);
      if (ref) {
        ref.previousOwnerSessionId = previousOwnerSessionId;
        ref.ownerSessionId = record.targetSessionId;
        ref.reassignedAt = reassignedAt;
        ref.readOnly = true;
      }
      record.reassignments.push(reassignment);
      record.lastError = null;
      this._saveRecord(record);
      return this._outcome(record, {
        ok: true,
        extra: { reassignment },
      });
    });
  }

  /** Read a persisted record without mutating it. */
  getRecord(sourceSessionIdOrInput, handoffKeyArgument) {
    let sourceSessionId;
    let handoffKey;
    if (isObject(sourceSessionIdOrInput)) {
      sourceSessionId = normalizeIdentifier(
        sourceSessionIdOrInput.sourceSessionId ?? sourceSessionIdOrInput.sourceId,
      );
      handoffKey = normalizeIdentifier(
        sourceSessionIdOrInput.handoffKey ?? sourceSessionIdOrInput.key,
      );
    } else {
      sourceSessionId = normalizeIdentifier(sourceSessionIdOrInput);
      handoffKey = normalizeIdentifier(handoffKeyArgument);
    }
    if (!sourceSessionId || !handoffKey) return null;
    return this._readRecord(sourceSessionId, handoffKey);
  }

  /** Convenience aliases for hosts that use shorter method names. */
  async prepare(input = {}) {
    return this.prepareDraft(input);
  }

  async start(input = {}) {
    return this.startHandoff(input);
  }

  async send(input = {}) {
    return this.sendHandoff(input);
  }
}
