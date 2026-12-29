/**
 * dialogue-workspace-policy.mjs -- workspace authorization for dialogue reads.
 *
 * Frozen contract (Wave 0, chunk 0B):
 *   `visible = serviceAllowed ∩ callerAuthorized ∩ requestedScope`
 *
 * Rules:
 *   1. Comparison is normalized first: `..`/`.` resolved (no path escape),
 *      forward slashes, no duplicate/trailing separators, lower case, so a
 *      Windows drive path and a POSIX path agree across platforms.
 *   2. Boundary containment is exact. `e:/repo-2` is **never** inside
 *      `e:/repo`; a prefix string match is not a containment test.
 *   3. `scope: 'all'` requires both the service switch *and* the caller flag.
 *      A missing half is refused, never silently narrowed into a wider grant.
 *   4. There is deliberately **no** `bypassWorkspaceCheck`-style parameter or
 *      environment escape hatch in this module.
 *
 * The module holds zero external dependencies (no `node:` import at all), so
 * the bridge, the MCP surfaces and a thin client can all share one policy.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Scopes a caller may request. */
export const WORKSPACE_SCOPES = Object.freeze(['current', 'allowed', 'all']);

/** Extra service-side roots, `;`/`,`/newline separated (never split on `:`). */
export const ALLOW_ROOTS_ENV = 'DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS';

/** Stable machine-readable outcomes for logs and client rendering. */
export const POLICY_CODES = Object.freeze({
  OK: 'OK',
  WORKSPACE_UNKNOWN: 'WORKSPACE_UNKNOWN',
  WORKSPACE_SCOPE_DENIED: 'WORKSPACE_SCOPE_DENIED',
  WORKSPACE_SCOPE_ALL_DENIED: 'WORKSPACE_SCOPE_ALL_DENIED',
  INVALID_SCOPE: 'INVALID_SCOPE',
});

/** Extended-length / device prefixes Windows may hand us. */
const EXTENDED_UNC_PREFIX = /^\\\\\?\\UNC\\/i;
const EXTENDED_PREFIX = /^\\\\\?\\/i;
const DRIVE_PREFIX = /^[A-Za-z]:/;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** @param {unknown} value @returns {string} */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * Normalize a workspace root for comparison and containment.
 *
 * `E:\Repo\..\Secret` -> `e:/secret`; `E:\Repo\` -> `e:/repo`;
 * `//Server/Share` -> `//server/share`; `/` and `C:\` stay roots.
 * Empty or non-path input returns `''`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeWorkspacePath(value) {
  return normalizeRootText(value, false);
}

// Comparisons use the normalized key. The host must receive the actual
// directory spelling when looking up a case-sensitive POSIX path.
export function providerWorkspacePath(value) {
  return normalizeRootText(value, true);
}

function normalizeRootText(value, preservePosixCase) {
  let text = asText(value).trim();
  if (text === '') return '';

  // Fold Windows device prefixes down to their plain form before splitting.
  text = text.replace(EXTENDED_UNC_PREFIX, '\\\\');
  text = text.replace(EXTENDED_PREFIX, '');
  text = text.replace(/\\/g, '/');

  /** @type {string} */
  let prefix = '';
  if (DRIVE_PREFIX.test(text)) {
    prefix = `${text.slice(0, 2).toLowerCase()}/`;
    text = text.slice(2);
  } else if (text.startsWith('//')) {
    prefix = '//';
    text = text.slice(2);
  } else if (text.startsWith('/')) {
    prefix = '/';
    text = text.slice(1);
  }

  /** @type {string[]} */
  const segments = [];
  for (const segment of text.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      // An absolute path cannot escape its root: `E:\Repo\..\Other` lands on
      // `e:/other`, not on a parent of the drive.
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else if (prefix === '') {
        segments.push('..');
      }
      continue;
    }
    segments.push(segment);
  }

  const joined = segments.join('/');
  if (joined === '') {
    // Root keeps its trailing separator (`c:/`, `/`, `//`); nothing else can.
    if (prefix !== '') return prefix;
    // A path made only of `.`/`..` that cancelled out is not a workspace.
    return '';
  }
  return preservePosixCase && prefix === '/' ? prefix + joined : (prefix + joined).toLowerCase();
}

/**
 * Boundary-exact workspace comparison (both sides normalized).
 *
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
export function isSameWorkspace(left, right) {
  const a = normalizeWorkspacePath(left);
  const b = normalizeWorkspacePath(right);
  return a !== '' && a === b;
}

/**
 * Boundary-exact containment: `target === root`, or `target` lives *below*
 * `root`. Sibling names sharing a prefix never match.
 *
 * @param {unknown} targetPath
 * @param {unknown} rootPath
 * @returns {boolean}
 */
export function isPathWithinRoot(targetPath, rootPath) {
  const target = normalizeWorkspacePath(targetPath);
  const root = normalizeWorkspacePath(rootPath);
  if (target === '' || root === '') return false;
  if (target === root) return true;
  const rootWithSlash = root.endsWith('/') ? root : `${root}/`;
  return target.startsWith(rootWithSlash);
}

/**
 * Parse service allow roots from an environment string or a string array.
 *
 * Splitting happens on `;`, `,` and newlines only. A `:` separator would cut
 * `E:\Repo` into `E` plus `\Repo`, silently losing the drive letter.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function parseAllowRoots(raw) {
  /** @type {string[]} */
  let candidates = [];
  if (Array.isArray(raw)) {
    candidates = raw.slice();
  } else {
    const text = asText(raw).trim();
    if (text === '') return [];
    candidates = text.split(/[\r\n;,]+/);
  }
  return uniqueRoots(candidates);
}

/**
 * Normalize and de-duplicate a list of roots, dropping empty entries.
 *
 * @param {unknown[]} list
 * @returns {string[]}
 */
function uniqueRoots(list) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const normalized = normalizeWorkspacePath(item);
    if (normalized === '' || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Intersect two root lists, keeping the *narrower* side of a nested pair.
 * `['e:/repo/sub'] ∩ ['e:/repo']` -> `['e:/repo/sub']`; disjoint pairs vanish.
 *
 * @param {string[]} left
 * @param {string[]} right
 * @returns {string[]}
 */
function intersectRoots(left, right) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  const push = (/** @type {string} */ value) => {
    if (value === '' || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  for (const a of left) {
    for (const b of right) {
      if (a === b) {
        push(a);
      } else if (isPathWithinRoot(a, b)) {
        push(a);
      } else if (isPathWithinRoot(b, a)) {
        push(b);
      }
    }
  }
  return out;
}

/**
 * Read a caller/service list without losing the `undefined` distinction:
 * `undefined` means "no restriction", `[]` means "explicitly nothing".
 *
 * @param {unknown} value
 * @returns {string[] | null}
 */
function optionalRoots(value) {
  if (value === undefined || value === null) return null;
  return parseAllowRoots(value);
}

// ---------------------------------------------------------------------------
// Frozen contract
// ---------------------------------------------------------------------------

/**
 * Resolve the roots a caller may actually see.
 *
 * `visible = serviceAllowed ∩ callerAuthorized ∩ requestedScope`
 *
 * @param {{
 *   registeredRoots?: unknown,
 *   allowRoots?: unknown,
 *   callerRoots?: unknown,
 *   currentWorkspace?: unknown,
 *   scope?: unknown,
 *   allowAllEnabled?: unknown,
 *   callerAllowAll?: unknown,
 *   env?: Record<string, unknown> | null,
 * }} [options]
 * @returns {{
 *   scope: string,
 *   allowAll: boolean,
 *   denied: boolean,
 *   code: string,
 *   effectiveRoots: string[],
 *   serviceRoots: string[],
 *   callerRoots: string[] | null,
 * }}
 */
export function resolveEffectiveRoots(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};

  const registeredList = uniqueRoots(
    Array.isArray(opts.registeredRoots) ? opts.registeredRoots : [],
  );
  const env = opts.env === undefined ? process.env : opts.env;
  const allowList =
    opts.allowRoots !== undefined
      ? parseAllowRoots(opts.allowRoots)
      : parseAllowRoots(env ? env[ALLOW_ROOTS_ENV] : '');

  const serviceRoots = uniqueRoots([...registeredList, ...allowList]);
  const callerList = optionalRoots(opts.callerRoots);

  const requested = asText(opts.scope).trim().toLowerCase();
  const scope = requested === '' ? 'current' : requested;

  /** @param {string} code @returns {any} */
  const deniedResult = (code) => ({
    scope,
    allowAll: false,
    denied: true,
    code,
    effectiveRoots: [],
    serviceRoots,
    callerRoots: callerList,
  });

  if (!WORKSPACE_SCOPES.includes(scope)) return deniedResult(POLICY_CODES.INVALID_SCOPE);

  if (scope === 'all') {
    // Full visibility needs both halves; one half alone is a refusal, never a
    // quiet downgrade into a wider-than-requested grant.
    if (opts.allowAllEnabled === true && opts.callerAllowAll === true) {
      return {
        scope,
        allowAll: true,
        denied: false,
        code: POLICY_CODES.OK,
        effectiveRoots: serviceRoots,
        serviceRoots,
        callerRoots: callerList,
      };
    }
    return deniedResult(POLICY_CODES.WORKSPACE_SCOPE_ALL_DENIED);
  }

  if (scope === 'current') {
    const currentPath = normalizeWorkspacePath(opts.currentWorkspace);
    /** @type {string[]} */
    let targets = currentPath === '' ? callerList ?? [] : [currentPath];
    if (targets.length === 0) return deniedResult(POLICY_CODES.WORKSPACE_UNKNOWN);

    let effectiveRoots = intersectRoots(targets, serviceRoots);
    if (callerList !== null) effectiveRoots = intersectRoots(effectiveRoots, callerList);
    if (effectiveRoots.length === 0) return deniedResult(POLICY_CODES.WORKSPACE_SCOPE_DENIED);

    return {
      scope,
      allowAll: false,
      denied: false,
      code: POLICY_CODES.OK,
      effectiveRoots,
      serviceRoots,
      callerRoots: callerList,
    };
  }

  // scope === 'allowed'
  /** @type {string[]} */
  let effectiveRoots = serviceRoots;
  if (callerList !== null) effectiveRoots = intersectRoots(effectiveRoots, callerList);
  if (effectiveRoots.length === 0) return deniedResult(POLICY_CODES.WORKSPACE_SCOPE_DENIED);

  return {
    scope,
    allowAll: false,
    denied: false,
    code: POLICY_CODES.OK,
    effectiveRoots,
    serviceRoots,
    callerRoots: callerList,
  };
}

/**
 * Resolve every workspace root an entry claims. A legacy object with only a
 * single `workspaceRoot` yields a one-element list; an explicit `workspaceRoots`
 * array is authoritative and any legacy primary root is merged into it so a
 * malformed record can never hide a root from the Every-Root check.
 *
 * @param {unknown} entryOrWorkspace
 * @returns {string[]}
 */
function resolveEntryWorkspaceRoots(entryOrWorkspace) {
  if (typeof entryOrWorkspace === 'string') {
    const single = normalizeWorkspacePath(entryOrWorkspace);
    return single === '' ? [] : [single];
  }
  if (!entryOrWorkspace || typeof entryOrWorkspace !== 'object' || Array.isArray(entryOrWorkspace)) {
    return [];
  }
  const entry = /** @type {Record<string, unknown>} */ (entryOrWorkspace);
  /** @type {string[]} */
  const roots = [];
  const seen = new Set();
  /** @param {unknown} value */
  const push = (value) => {
    const normalized = normalizeWorkspacePath(value);
    if (normalized === '' || seen.has(normalized)) return;
    seen.add(normalized);
    roots.push(normalized);
  };

  if (Array.isArray(entry.workspaceRoots)) {
    for (const item of entry.workspaceRoots) push(item);
    for (const key of ['workspaceRoot', 'workspace', 'cwd', 'root']) {
      if (entry[key] === undefined || entry[key] === null) continue;
      const primary = normalizeWorkspacePath(entry[key]);
      if (primary !== '') {
        push(primary);
        break;
      }
    }
    return roots;
  }

  for (const key of ['workspaceRoot', 'workspace', 'cwd', 'root']) {
    const candidate = normalizeWorkspacePath(entry[key]);
    if (candidate !== '') {
      roots.push(candidate);
      break;
    }
  }
  return roots;
}

/**
 * Legacy metadata that never declared `metadataComplete` is treated as
 * complete for compatibility; only an explicit `false` blocks visibility.
 *
 * @param {unknown} entryOrWorkspace
 * @returns {boolean}
 */
function resolveEntryMetadataComplete(entryOrWorkspace) {
  if (!entryOrWorkspace || typeof entryOrWorkspace !== 'object' || Array.isArray(entryOrWorkspace)) {
    return true;
  }
  return /** @type {Record<string, unknown>} */ (entryOrWorkspace).metadataComplete !== false;
}

/**
 * Decide whether one dialogue entry belongs to the caller's visible scope.
 *
 * Denial is decided before any title/summary is considered, so a refused entry
 * can never leak metadata through this call.
 *
 * @param {unknown} entryOrWorkspace
 * @param {{ denied?: boolean, allowAll?: boolean, code?: string, effectiveRoots?: string[] } | null} [policyContext]
 * @returns {{ allowed: boolean, code?: string, matchedRoot?: string }}
 */
export function isSessionAllowed(entryOrWorkspace, policyContext) {
  const context = policyContext && typeof policyContext === 'object' ? policyContext : {};

  if (context.denied === true) {
    return { allowed: false, code: context.code || POLICY_CODES.WORKSPACE_SCOPE_DENIED };
  }
  if (context.allowAll === true) {
    return { allowed: true, code: POLICY_CODES.OK };
  }

  // Every-Root least-privilege rule: a session is visible only when its
  // metadata is explicitly complete and *all* of its roots are covered by the
  // effective roots. `scope: 'all'` keeps its dual-switch bypass above.
  if (resolveEntryMetadataComplete(entryOrWorkspace) === false) {
    return { allowed: false, code: POLICY_CODES.WORKSPACE_SCOPE_DENIED };
  }

  const workspaces = resolveEntryWorkspaceRoots(entryOrWorkspace);
  if (workspaces.length === 0) {
    return { allowed: false, code: POLICY_CODES.WORKSPACE_UNKNOWN };
  }

  const roots = Array.isArray(context.effectiveRoots) ? context.effectiveRoots : [];
  /** @type {string | null} */
  let matchedRoot = null;
  for (const workspace of workspaces) {
    /** @type {string | null} */
    let coveredBy = null;
    for (const root of roots) {
      const normalizedRoot = normalizeWorkspacePath(root);
      if (normalizedRoot === '') continue;
      if (isPathWithinRoot(workspace, normalizedRoot)) {
        coveredBy = normalizedRoot;
        break;
      }
    }
    if (coveredBy === null) {
      return { allowed: false, code: POLICY_CODES.WORKSPACE_SCOPE_DENIED };
    }
    if (matchedRoot === null) matchedRoot = coveredBy;
  }

  if (matchedRoot === null) {
    return { allowed: false, code: POLICY_CODES.WORKSPACE_SCOPE_DENIED };
  }
  return { allowed: true, code: POLICY_CODES.OK, matchedRoot };
}

/**
 * Filter dialogue entries through the policy.
 *
 * Only allowed entries are returned; refused and unknown ones contribute a
 * count, never an identifier.
 *
 * @param {unknown[]} entries
 * @param {{ denied?: boolean, allowAll?: boolean, code?: string, effectiveRoots?: string[] } | null} [policyContext]
 * @returns {{ allowedEntries: unknown[], deniedCount: number, unknownCount: number }}
 */
export function filterAllowedSessions(entries, policyContext) {
  const list = Array.isArray(entries) ? entries : [];
  /** @type {unknown[]} */
  const allowedEntries = [];
  let deniedCount = 0;
  let unknownCount = 0;

  for (const entry of list) {
    const verdict = isSessionAllowed(entry, policyContext);
    if (verdict.allowed) {
      allowedEntries.push(entry);
      continue;
    }
    if (verdict.code === POLICY_CODES.WORKSPACE_UNKNOWN) unknownCount += 1;
    else deniedCount += 1;
  }

  return { allowedEntries, deniedCount, unknownCount };
}
