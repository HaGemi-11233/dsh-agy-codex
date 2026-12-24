/**
 * `permission-policy.mjs` — AGY (ACP) permission adjudication (P1-C).
 *
 * The fused driver is headless: an ACP `session/request_permission` request can
 * never be parked waiting for a human. This module turns every request into an
 * immediate, synchronous decision:
 *
 *   - credential paths (`.dsh`, `.codex`, `.ssh`, `.aws`, `.gnupg`, ...) are
 *     fail-closed DENIED in every mode;
 *   - while `sandboxMode === 'read-only'` or `headlessDenyOnAsk === true`, any
 *     file write, terminal execution, out-of-scope read or interactive "ask"
 *     is denied immediately with `HEADLESS_DENY_ON_ASK`;
 *   - only a caller that explicitly opts out of headless mode and out of
 *     read-only may receive `decision: 'ask'`, and even then the ACP client is
 *     responsible for never blocking a turn on it.
 *
 * Zero external dependencies.
 */
import path from 'node:path';

import { isSensitiveCredentialPath } from '../../core/security-policy.mjs';

const SENSITIVE_SEGMENTS = new Set(['.dsh', '.codex', '.ssh', '.aws', '.gnupg', '.gemini']);

const WRITE_TOOL_RE = /(?:^|[^a-z])(?:write|edit|edits|create|delete|remove|move|rename|mkdir|patch|apply[_-]?patch)(?:[^a-z]|$)/i;
const COMMAND_TOOL_RE = /(?:^|[^a-z])(?:command|shell|terminal|exec|execute|run|process|spawn)(?:[^a-z]|$)/i;
const READ_TOOL_RE = /(?:^|[^a-z])(?:read|list|glob|grep|search|view|fetch|open|inspect|outline|slices)(?:[^a-z]|$)/i;

/** RawInput keys that commonly carry a filesystem target in ACP tool calls. */
const TARGET_KEYS = Object.freeze([
  'path',
  'file_path',
  'filePath',
  'target',
  'targetPath',
  'target_file',
  'uri',
  'file',
  'cwd',
]);

/**
 * @param {unknown} value
 * @returns {string}
 */
function stringify(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * @param {string} target
 * @returns {boolean}
 */
function isSensitivePath(target) {
  const text = String(target || '').trim();
  if (text === '') return false;

  try {
    if (typeof isSensitiveCredentialPath === 'function' && isSensitiveCredentialPath(text)) return true;
  } catch {
    /* fall through to the segment scan */
  }

  const segments = text
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  return segments.some((segment) => SENSITIVE_SEGMENTS.has(segment));
}

/**
 * @param {string} command
 * @returns {boolean}
 */
function commandTouchesSensitivePath(command) {
  const text = String(command || '');
  if (text === '') return false;
  return /(?:^|[\\/\s"'])(\.dsh|\.codex|\.ssh|\.aws|\.gnupg|\.gemini)(?:[\\/\s"']|$)/i.test(text);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function asStringArray(value) {
  if (value === null || value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of list) {
    const text = String(item ?? '').trim();
    if (text !== '') out.push(text);
  }
  return out;
}

/**
 * Normalise an ACP permission request (or a plain `{ toolName, targetPaths }`
 * request) into `{ toolName, kind, targets, command }`.
 *
 * @param {unknown} request
 * @returns {{ toolName: string, kind: string, targets: string[], command: string }}
 */
export function normalizeAgyPermissionRequest(request) {
  const record = request && typeof request === 'object' ? /** @type {Record<string, any>} */ (request) : {};
  const toolCall =
    record.toolCall && typeof record.toolCall === 'object' ? /** @type {Record<string, any>} */ (record.toolCall) : record;
  const rawInput =
    (toolCall.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : null) ||
    (record.rawInput && typeof record.rawInput === 'object' ? record.rawInput : null) ||
    (record.input && typeof record.input === 'object' ? record.input : null) ||
    {};

  const toolName = String(
    record.toolName || record.tool || record.name || toolCall.title || toolCall.toolName || '',
  ).trim();
  const kind = String(toolCall.kind || record.kind || '').trim().toLowerCase();

  const targets = new Set();
  for (const target of asStringArray(record.targetPaths)) targets.add(target);
  for (const target of asStringArray(record.paths)) targets.add(target);
  for (const key of TARGET_KEYS) {
    const value = rawInput[key];
    if (typeof value === 'string' && value.trim() !== '') targets.add(value.trim());
  }
  if (Array.isArray(toolCall.locations)) {
    for (const location of toolCall.locations) {
      if (!location || typeof location !== 'object') continue;
      const value = location.path || location.uri;
      if (typeof value === 'string' && value.trim() !== '') targets.add(value.trim());
    }
  }
  if (Array.isArray(record.targetPaths)) {
    for (const target of record.targetPaths) {
      if (typeof target === 'string' && target.trim() !== '') targets.add(target.trim());
    }
  }

  const command = stringify(
    rawInput.command ??
      rawInput.CommandLine ??
      rawInput.commandLine ??
      rawInput.cmd ??
      record.command ??
      record.cmd ??
      '',
  ).trim();

  return {
    toolName,
    kind,
    targets: [...targets],
    command,
  };
}

/**
 * @param {string} toolName
 * @param {string} kind
 * @returns {'write'|'command'|'read'|'unknown'}
 */
function classifyTool(toolName, kind) {
  if (kind === 'edit' || kind === 'write' || kind === 'delete' || kind === 'move') return 'write';
  if (kind === 'execute' || kind === 'command' || kind === 'terminal') return 'command';
  if (kind === 'read' || kind === 'fetch' || kind === 'search') return 'read';

  const text = String(toolName || '');
  if (WRITE_TOOL_RE.test(text)) return 'write';
  if (COMMAND_TOOL_RE.test(text)) return 'command';
  if (READ_TOOL_RE.test(text)) return 'read';
  return 'unknown';
}

/**
 * @param {string} target
 * @param {string} root
 * @returns {boolean}
 */
function isWithin(target, root) {
  const normalize = (value) => {
    const resolved = path.resolve(String(value ?? ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const targetKey = normalize(target);
  const rootKey = normalize(root);
  if (targetKey === rootKey) return true;
  const prefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
  return targetKey.startsWith(prefix);
}

/**
 * Adjudicate an AGY permission request synchronously. The function never
 * throws and never blocks.
 *
 * @param {unknown} request ACP `session/request_permission` params / tool call, or `{ toolName, targetPaths, command }`.
 * @param {{
 *   sandboxMode?: 'read-only'|'workspace-write'|'danger-full-access',
 *   headlessDenyOnAsk?: boolean,
 *   allowedWorkspaces?: string[],
 *   cwd?: string,
 * }} [options]
 * @returns {{ decision: 'allow'|'deny'|'ask', code: string, reason: string }}
 */
export function evaluateAgyPermissionRequest(request, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const sandboxMode = String(opts.sandboxMode || 'read-only').trim().toLowerCase() || 'read-only';
  const headlessDenyOnAsk = opts.headlessDenyOnAsk !== false; // default true
  const readOnly = sandboxMode !== 'workspace-write' && sandboxMode !== 'danger-full-access';
  const denyFast = readOnly || headlessDenyOnAsk;

  let normalized;
  try {
    normalized = normalizeAgyPermissionRequest(request);
  } catch {
    normalized = { toolName: '', kind: '', targets: [], command: '' };
  }
  const { toolName, kind, targets, command } = normalized;

  // 0) Credential paths fail closed in every mode, before tool classification.
  for (const target of targets) {
    if (isSensitivePath(target)) {
      return {
        decision: 'deny',
        code: 'SENSITIVE_PATH_DENIED',
        reason: `credential path is never accessible to the peer driver: ${target}`,
      };
    }
  }
  if (commandTouchesSensitivePath(command)) {
    return {
      decision: 'deny',
      code: 'SENSITIVE_PATH_DENIED',
      reason: 'command targets a credential-sensitive path',
    };
  }

  const roots = [];
  for (const root of asStringArray(opts.allowedWorkspaces)) roots.push(root);
  if (roots.length === 0) {
    const fallbackCwd = String(
      (request && typeof request === 'object' && /** @type {Record<string, any>} */ (request).cwd) || opts.cwd || '',
    ).trim();
    if (fallbackCwd !== '') roots.push(fallbackCwd);
  }
  const outOfScope =
    roots.length > 0 && targets.length > 0 && targets.some((target) => !roots.some((root) => isWithin(target, root)));

  const category = classifyTool(toolName, kind);

  // 1) File writes and terminal execution are impossible in a read-only or
  //    headless turn: deny immediately instead of queueing an approval.
  if (category === 'write' || category === 'command') {
    if (denyFast) {
      return {
        decision: 'deny',
        code: 'HEADLESS_DENY_ON_ASK',
        reason: `${category} request denied without waiting for a human (readOnly=${readOnly}, headless=${headlessDenyOnAsk})`,
      };
    }
    if (category === 'write' && outOfScope) {
      return {
        decision: 'deny',
        code: 'WORKSPACE_OUT_OF_SCOPE',
        reason: 'write target is outside every allowed workspace',
      };
    }
    return {
      decision: 'allow',
      code: category === 'write' ? 'WRITE_ALLOWED' : 'COMMAND_ALLOWED',
      reason: `${category} request allowed in ${sandboxMode} mode`,
    };
  }

  // 2) Reads beyond the allowed roots are an interactive ask in a headless
  //    turn; inside the roots they stay allowed.
  if (category === 'read') {
    if (outOfScope && denyFast) {
      return {
        decision: 'deny',
        code: 'HEADLESS_DENY_ON_ASK',
        reason: 'read target is outside every allowed workspace',
      };
    }
    return {
      decision: 'allow',
      code: 'READ_ALLOWED',
      reason: 'read request inside the allowed workspace scope',
    };
  }

  // 3) Unknown / interactive requests must never hang a headless turn.
  if (denyFast) {
    return {
      decision: 'deny',
      code: 'HEADLESS_DENY_ON_ASK',
      reason: `interactive permission request denied without waiting for a human: ${toolName || 'unknown tool'}`,
    };
  }
  return {
    decision: 'ask',
    code: 'APPROVAL_REQUIRED',
    reason: `interactive approval required: ${toolName || 'unknown tool'}`,
  };
}
