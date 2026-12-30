/**
 * Manual new-session continuation draft core (Batch C / C-3).
 *
 * This module is deliberately dependency-free (Node >= 22 built-ins only) and
 * has two layers:
 *
 *   1. `buildHandoffBrief` / `verifyWorkspaceRoots`: pure-ish preview and
 *      fail-closed workspace metadata checks.
 *   2. `HandoffDraftManager`: a persisted, idempotent state machine
 *      (`draft_prepared` -> `session_created` -> `draft_seeded` -> `sent`).
 *
 * Safety invariants:
 *   - A brief is never larger than 4096 UTF-8 bytes and never drops the fixed
 *     billing/read-access notice silently.
 *   - A new session is only created after every original workspace root has
 *     been verified. An unverified workspace produces a local draft only.
 *   - Repeated/concurrent triggers for the same (sourceSessionId, handoffKey)
 *     share one handoffId and never call createSession twice.
 *   - In-flight jobs keep their original owner unless an explicit
 *     `reassignInFlightJob` call records the previous owner.
 *   - The old session's unsent draft is snapshotted verbatim and never
 *     overwritten or cleared by this manager.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_BRIEF_BYTES = 4096;

export const BILLING_NOTICE =
  '本地零费用整理草稿：仅整理与预览草稿，不自动发送消息；向新会话发送首条消息将开始模型计费。仅传引用不等于自动获得旧会话读取权。';

export const HANDOFF_STATES = Object.freeze([
  'draft_prepared',
  'session_created',
  'draft_seeded',
  'sent',
]);

export const HANDOFF_STATE = Object.freeze({
  DRAFT_PREPARED: 'draft_prepared',
  SESSION_CREATED: 'session_created',
  DRAFT_SEEDED: 'draft_seeded',
  SENT: 'sent',
  DRAFT_LOCAL_ONLY: 'draft_local_only',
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
    [HANDOFF_STATE.DRAFT_PREPARED]: [HANDOFF_STATE.SESSION_CREATED],
    [HANDOFF_STATE.SESSION_CREATED]: [HANDOFF_STATE.DRAFT_SEEDED],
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
  if (!record.completedSteps.includes(nextState)) record.completedSteps.push(nextState);
  if (!isObject(record.stageTimestamps)) record.stageTimestamps = {};
  record.stageTimestamps[nextState] = at;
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
      completedSteps: [...record.completedSteps],
      record,
      ...extra,
    };
  }

  _failure(code, message, extra = {}) {
    return { ok: false, code, message, ...extra };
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

    const archiveOldSession = existing?.archiveOldSession === true
      || input.archiveOldSession === true;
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
      archiveOldSession,
      oldSessionPreserved: true,
      oldSessionArchived: false,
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
    record.archiveOldSession = archiveOldSession;
    record.oldSessionPreserved = true;
    if (record.oldSessionArchived === undefined) record.oldSessionArchived = false;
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
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'SESSION_CREATE_FAILED',
          error: errorMessage(error),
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
        this._saveRecord(record);
        return this._outcome(record, {
          ok: false,
          code: 'SESSION_CREATE_INVALID_RESULT',
          message: 'createSession did not return a target session id',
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

    if (record.status === HANDOFF_STATE.SESSION_CREATED) {
      if (typeof this.seedDraft !== 'function') {
        return this._outcome(record, {
          ok: false,
          code: 'SEED_DRAFT_UNAVAILABLE',
          message: 'seedDraft callback is required to seed the target session',
        });
      }

      const seedAttemptedAt = this._now();
      try {
        await this.seedDraft(this._buildSeedPayload(record));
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

      record.seedAttempts = (record.seedAttempts || 0) + 1;
      record.seededAt = this._now();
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
      workspaceRoots: [...record.targetWorkspaceRoots],
      inFlightJobRefs: cloneJsonLike(record.inFlightJobRefs),
      unsentDraftPreserved: record.unsentDraftPreserved === true,
    };
  }

  /**
   * Explicitly send the seeded draft as the first message of the target
   * session. Calling this function is what authorizes the billing transition;
   * prepare/continue/start never send automatically.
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
      if (record.status !== HANDOFF_STATE.DRAFT_SEEDED) {
        return this._outcome(record, {
          ok: false,
          code: 'INVALID_HANDOFF_STATE',
          message: `cannot send from state ${record.status}`,
        });
      }

      const attemptedAt = this._now();
      if (typeof this.sendFirstMessage === 'function') {
        try {
          await this.sendFirstMessage(this._buildSendPayload(record));
        } catch (error) {
          record.sendAttempts = (record.sendAttempts || 0) + 1;
          record.lastError = {
            step: HANDOFF_STATE.DRAFT_SEEDED,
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
      }

      record.sendAttempts = (record.sendAttempts || 0) + 1;
      record.sentAt = this._now();
      record.lastError = null;
      transitionRecord(record, HANDOFF_STATE.SENT, record.sentAt);
      this._saveRecord(record);
      return this._outcome(record, { ok: true });
    });
  }

  /** Alias for sendHandoff (host-managed first message). */
  async markSent(input = {}) {
    return this.sendHandoff(input);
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
