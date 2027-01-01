/**
 * D-3 track B: composer bottom-bar capsule + safe draft prefill.
 *
 * The capsule owns exactly one independent host node below
 * `.agy-composer-footer > div:first-child`:
 *   `:scope > [data-dsh-bridge-capsule]`
 * The host renders into an open Shadow DOM and registers itself through the
 * named global `__dshBridgeCapsuleRuntime`. Native controls (send button,
 * model selector) and `[data-agy-capsule-main]` are never modified.
 *
 * The module is browser-compatible and dependency-free so the same code can
 * be used by the client runtime and by Node-side contract tests.
 */

export const CAPSULE_HOST_ATTRIBUTE = 'data-dsh-bridge-capsule';
export const CAPSULE_TIER_ATTRIBUTE = 'data-dsh-bridge-capsule-tier';
export const CAPSULE_ANCHOR_SELECTOR = '.agy-composer-footer > div:first-child';
export const CAPSULE_HOST_SELECTOR = ':scope > [data-dsh-bridge-capsule]';
export const CAPSULE_MAIN_ATTRIBUTE = 'data-agy-capsule-main';
export const CAPSULE_MAIN_SELECTOR = '[data-agy-capsule-main]';
export const CAPSULE_CASCADE_ATTRIBUTE = 'data-cascade-id';
export const CAPSULE_RUNTIME_GLOBAL = '__dshBridgeCapsuleRuntime';

export const CAPSULE_TIERS = Object.freeze(['full', 'icon', 'hidden']);
export const CAPSULE_HYSTERESIS_PX = 12;
export const CAPSULE_FULL_MIN_PX = 172;
export const CAPSULE_ICON_MIN_PX = 40;
export const CAPSULE_CIRCUIT_WINDOW_MS = 30000;
export const CAPSULE_CIRCUIT_FAILURE_LIMIT = 3;

export const DRAFT_PREFILL_CODES = Object.freeze({
  OK: 'OK',
  INPUT_UNAVAILABLE: 'INPUT_UNAVAILABLE',
  SESSION_NOT_IDLE: 'SESSION_NOT_IDLE',
  SESSION_NOT_TARGET: 'SESSION_NOT_TARGET',
  IME_COMPOSING: 'IME_COMPOSING',
  INPUT_UNWRITABLE: 'INPUT_UNWRITABLE',
  INPUT_NOT_EMPTY: 'INPUT_NOT_EMPTY',
  TEXT_EMPTY: 'TEXT_EMPTY',
  READBACK_MISMATCH: 'READBACK_MISMATCH',
  SESSION_CHANGED: 'SESSION_CHANGED',
});

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function normalizeTier(value) {
  return CAPSULE_TIERS.includes(value) ? value : 'hidden';
}

function nonNegativeNumber(value, fallback) {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
}

function asText(value) {
  return typeof value === 'string' ? value : '';
}

function directChildren(element) {
  if (!element) return [];
  if (element.children && typeof element.children.length === 'number') {
    return Array.from(element.children).filter(Boolean);
  }
  if (element.childNodes && typeof element.childNodes.length === 'number') {
    return Array.from(element.childNodes).filter(
      (node) => node && (node.nodeType === 1 || typeof node.tagName === 'string'),
    );
  }
  return [];
}

function containsNode(root, node) {
  if (!root || !node) return false;
  if (root === node) return true;
  if (typeof root.contains === 'function') {
    try {
      if (root.contains(node)) return true;
    } catch {
      /* fall through to the parent walk */
    }
  }
  let current = node.parentNode || node.host || null;
  let guard = 0;
  while (current && guard < 1000) {
    if (current === root) return true;
    current = current.parentNode || current.host || null;
    guard += 1;
  }
  return false;
}

function findAttributeAncestor(node, attribute) {
  let current = node || null;
  let guard = 0;
  while (current && guard < 1000) {
    if (typeof current.hasAttribute === 'function') {
      try {
        if (current.hasAttribute(attribute)) return current;
      } catch {
        /* ignore cross-realm attribute access */
      }
    }
    current = current.parentNode || current.host || null;
    guard += 1;
  }
  return null;
}

function readRectWidth(element) {
  if (!element) return 0;
  if (typeof element.getBoundingClientRect === 'function') {
    try {
      const rect = element.getBoundingClientRect();
      if (rect && Number.isFinite(rect.width)) return Math.max(0, rect.width);
    } catch {
      /* use the next measurement source */
    }
  }
  if (Number.isFinite(element.offsetWidth)) return Math.max(0, element.offsetWidth);
  if (Number.isFinite(element.clientWidth)) return Math.max(0, element.clientWidth);
  return 0;
}

function readContentWidth(element, win) {
  if (!element) return 0;
  let width = 0;
  if (Number.isFinite(element.clientWidth) && element.clientWidth > 0) {
    width = element.clientWidth;
  } else {
    width = readRectWidth(element);
  }
  let style = null;
  try {
    if (win && typeof win.getComputedStyle === 'function') style = win.getComputedStyle(element);
  } catch {
    style = null;
  }
  if (style) {
    width -= Number.parseFloat(style.paddingLeft) || 0;
    width -= Number.parseFloat(style.paddingRight) || 0;
  }
  return Math.max(0, width);
}

/* ------------------------------------------------------------------ *
 * Tier policy + width budget
 * ------------------------------------------------------------------ */

/**
 * Resolve the capsule tier from the real available pixels.
 *
 * Entering a richer tier requires its threshold plus the 12px hysteresis;
 * leaving a tier requires dropping below the threshold minus the hysteresis.
 * Native controls are never part of this budget: the caller measures what
 * remains after reserving them.
 *
 * @param {number} availablePx
 * @param {'full'|'icon'|'hidden'} [currentTier]
 * @param {{ fullMin?: number, iconMin?: number, hysteresis?: number }} [policy]
 * @returns {'full'|'icon'|'hidden'}
 */
export function resolveCapsuleTier(availablePx, currentTier = 'hidden', policy = {}) {
  const fullMin = nonNegativeNumber(policy.fullMin, CAPSULE_FULL_MIN_PX);
  const iconMin = nonNegativeNumber(policy.iconMin, CAPSULE_ICON_MIN_PX);
  const hysteresis = nonNegativeNumber(policy.hysteresis, CAPSULE_HYSTERESIS_PX);
  const available = nonNegativeNumber(availablePx, 0);
  const current = normalizeTier(currentTier);

  const fullHold = Math.max(0, fullMin - hysteresis);
  const fullEnter = fullMin + hysteresis;
  const iconHold = Math.max(0, iconMin - hysteresis);
  const iconEnter = iconMin + hysteresis;

  if (current === 'full') {
    if (available >= fullHold) return 'full';
    if (available >= iconHold) return 'icon';
    return 'hidden';
  }
  if (current === 'icon') {
    if (available >= fullEnter) return 'full';
    if (available >= iconHold) return 'icon';
    return 'hidden';
  }
  if (available >= fullEnter) return 'full';
  if (available >= iconEnter) return 'icon';
  return 'hidden';
}

/**
 * Measure the pixels actually available for the capsule. Every direct child
 * of the anchor except our own host (native controls, the model selector and
 * `[data-agy-capsule-main]`) is reserved first, so the capsule can never be
 * the reason a native control loses width.
 *
 * @param {any} anchor
 * @param {any} [ownHost]
 * @param {any} [win]
 * @returns {number}
 */
export function measureAvailableWidth(anchor, ownHost = null, win = globalThis) {
  if (!anchor) return 0;
  const total = readContentWidth(anchor, win);
  let reserved = 0;
  for (const child of directChildren(anchor)) {
    if (child === ownHost) continue;
    reserved += readRectWidth(child);
  }
  return Math.max(0, total - reserved);
}

/* ------------------------------------------------------------------ *
 * Mutation filtering
 * ------------------------------------------------------------------ */

/**
 * Return true when a MutationRecord belongs to our own host subtree or to the
 * `[data-agy-capsule-main]` subtree. Both must be ignored completely.
 *
 * @param {any} record
 * @param {{ host?: any, ownHost?: any }} [options]
 */
export function shouldIgnoreCapsuleMutation(record, options = {}) {
  if (!record || typeof record !== 'object') return true;
  const host = options.host || options.ownHost || null;
  const isSelfNode = (node) => Boolean(host && node && (node === host || containsNode(host, node)));
  const target = record.target || null;
  if (isSelfNode(target)) return true;
  if (target && findAttributeAncestor(target, CAPSULE_MAIN_ATTRIBUTE)) return true;

  const nodes = [];
  for (const list of [record.addedNodes, record.removedNodes]) {
    if (!list) continue;
    if (Array.isArray(list)) nodes.push(...list);
    else if (typeof list.length === 'number') nodes.push(...Array.from(list));
  }
  if (nodes.length > 0) {
    const ignored = nodes.every(
      (node) => isSelfNode(node) || Boolean(findAttributeAncestor(node, CAPSULE_MAIN_ATTRIBUTE)),
    );
    if (ignored) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * Safe draft prefill
 * ------------------------------------------------------------------ */

function isValueControl(input) {
  const tag = input && typeof input.tagName === 'string' ? input.tagName.toUpperCase() : '';
  return tag === 'TEXTAREA' || tag === 'INPUT';
}

function readControlDraft(input) {
  if (!input) return '';
  if (isValueControl(input)) return typeof input.value === 'string' ? input.value : '';
  if (input.isContentEditable === true) {
    return typeof input.textContent === 'string' ? input.textContent : '';
  }
  if (typeof input.getAttribute === 'function') {
    try {
      if (input.getAttribute('contenteditable') === 'true') {
        return typeof input.textContent === 'string' ? input.textContent : '';
      }
    } catch {
      /* ignore attribute access failures */
    }
  }
  return typeof input.value === 'string'
    ? input.value
    : typeof input.textContent === 'string'
      ? input.textContent
      : '';
}

function writeControlDraft(input, value) {
  if (isValueControl(input)) input.value = value;
  else input.textContent = value;
}

function resolveDraftInput(options) {
  if (options.inputElement) return options.inputElement;
  if (options.input) return options.input;
  for (const key of ['resolveInput', 'getComposerInput']) {
    if (typeof options[key] === 'function') {
      try {
        const resolved = options[key]();
        if (resolved) return resolved;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function sessionIsIdle(options) {
  for (const key of ['isTargetSessionIdle', 'isSessionIdle']) {
    if (typeof options[key] === 'function') {
      try {
        return options[key]() === true;
      } catch {
        return false;
      }
    }
  }
  if (typeof options.sessionIdle === 'boolean') return options.sessionIdle;
  const session = options.session;
  if (session && typeof session === 'object') {
    if (session.idle === true) return true;
    if (typeof session.status === 'string' && session.status.toLowerCase() === 'idle') return true;
  }
  return false;
}

function sessionMatchesTarget(options) {
  const expected = asText(options.targetSessionId);
  if (expected === '') return true;
  if (typeof options.getActiveSessionId !== 'function') return false;
  try {
    const active = options.getActiveSessionId();
    return active !== null && active !== undefined && String(active) === expected;
  } catch {
    return false;
  }
}

function isImeComposing(options, input) {
  if (typeof options.isImeComposing === 'function') {
    try {
      return options.isImeComposing() === true;
    } catch {
      return true;
    }
  }
  if (typeof options.isComposing === 'function') {
    try {
      return options.isComposing() === true;
    } catch {
      return true;
    }
  }
  if (options.imeComposing === true || options.compositionActive === true) return true;
  if (input) {
    if (input.isComposing === true) return true;
    if (typeof input.getAttribute === 'function') {
      try {
        if (input.getAttribute('data-ime-composing') === 'true') return true;
      } catch {
        /* ignore attribute access failures */
      }
    }
  }
  return false;
}

/**
 * Safely seed the composer draft. The target session must be idle, the input
 * must be empty and not composing, and the write is followed by an exact
 * read-back. No event of any kind is dispatched, so Enter, form submission
 * and send-button clicks are impossible from this function.
 *
 * @param {{
 *   text?: string,
 *   inputElement?: any,
 *   input?: any,
 *   resolveInput?: Function,
 *   getComposerInput?: Function,
 *   sessionIdle?: boolean,
 *   session?: { idle?: boolean, status?: string },
 *   isSessionIdle?: Function,
 *   isTargetSessionIdle?: Function,
 *   targetSessionId?: string,
 *   getActiveSessionId?: Function,
 *   isImeComposing?: Function,
 *   isComposing?: Function,
 *   imeComposing?: boolean,
 * }} [options]
 * @returns {{ ok: boolean, code: string, readBack?: boolean, submitted?: boolean }}
 */
export function prefillComposerDraft(options = {}) {
  const raw = options && typeof options === 'object' ? options : {};
  const input = resolveDraftInput(raw);
  if (!input) return { ok: false, code: DRAFT_PREFILL_CODES.INPUT_UNAVAILABLE };
  if (!sessionIsIdle(raw)) return { ok: false, code: DRAFT_PREFILL_CODES.SESSION_NOT_IDLE };
  if (!sessionMatchesTarget(raw)) return { ok: false, code: DRAFT_PREFILL_CODES.SESSION_NOT_TARGET };
  if (isImeComposing(raw, input)) return { ok: false, code: DRAFT_PREFILL_CODES.IME_COMPOSING };

  const text = asText(raw.text);
  if (text === '') return { ok: false, code: DRAFT_PREFILL_CODES.TEXT_EMPTY };
  if (input.disabled === true || input.readOnly === true) {
    return { ok: false, code: DRAFT_PREFILL_CODES.INPUT_UNWRITABLE };
  }

  const previous = readControlDraft(input);
  if (previous.trim() !== '') return { ok: false, code: DRAFT_PREFILL_CODES.INPUT_NOT_EMPTY };

  try {
    writeControlDraft(input, text);
  } catch {
    return { ok: false, code: DRAFT_PREFILL_CODES.INPUT_UNWRITABLE };
  }

  const readBack = readControlDraft(input);
  if (readBack !== text) {
    try {
      writeControlDraft(input, previous);
    } catch {
      /* best-effort rollback */
    }
    return { ok: false, code: DRAFT_PREFILL_CODES.READBACK_MISMATCH };
  }

  if (!sessionIsIdle(raw) || !sessionMatchesTarget(raw)) {
    try {
      writeControlDraft(input, previous);
    } catch {
      /* best-effort rollback */
    }
    return { ok: false, code: DRAFT_PREFILL_CODES.SESSION_CHANGED };
  }

  return { ok: true, code: DRAFT_PREFILL_CODES.OK, readBack: true, submitted: false };
}

/* ------------------------------------------------------------------ *
 * P1-B: in-process composer submit wait registry
 * ------------------------------------------------------------------ */

function normalizeWaitContextId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return value.trim();
  return '';
}

function normalizeWaitSessionId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return value.trim();
  return '';
}

function normalizeWaitTimestamp(value) {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : Date.now();
}

/**
 * Create a concurrent-safe wait registry for composer submissions.
 *
 * Every active `dsh_wait` subscribes with its own `waitContextId`, so two
 * overlapping waits can never overwrite each other's single-slot callback.
 * `notifyComposerSubmit` aborts only the matching wait scopes:
 *   - an explicit `waitContextId` targets exactly that wait;
 *   - otherwise a non-empty DSH session id must be one of the wait targets.
 * A CDP transport session id never identifies a DSH conversation.
 *
 * The abort payload is exactly `{ reason, text, timestamp }`; the optional
 * `onSubmit` callback receives the same payload plus `waitContextId` and
 * `sessionId`. Callback failures are isolated so one wait cannot block the
 * others. Nothing is triggered after `unsubscribe`/`clear`.
 *
 * @returns {{
 *   subscribe: (waitContextId: string|number, listener?: { abortController?: any, sessionId?: string, dshSessionId?: string, dshSessionIds?: string[], onSubmit?: Function }) => { ok: boolean, code: string, waitContextId?: string, unsubscribe?: Function },
 *   unsubscribe: (waitContextId: string|number) => boolean,
 *   notifyComposerSubmit: (event?: { text?: string, sessionId?: string, dshSessionId?: string, timestamp?: number, waitContextId?: string }) => { ok: boolean, code: string, notified: number, waitContextIds: string[], timestamp?: number },
 *   getActiveCount: () => number,
 *   getActiveWaitContextIds: () => string[],
 *   clear: () => number,
 * }}
 */
export function createComposerWaitRegistry() {
  const entries = new Map();

  function subscribe(waitContextId, listener = {}) {
    const id = normalizeWaitContextId(waitContextId);
    if (id === '') {
      return { ok: false, code: 'INVALID_WAIT_CONTEXT_ID' };
    }
    if (entries.has(id)) {
      return { ok: false, code: 'WAIT_CONTEXT_ALREADY_ACTIVE', waitContextId: id };
    }
    const raw = listener && typeof listener === 'object' ? listener : {};
    const abortController = raw.abortController ?? null;
    if (
      abortController !== null &&
      (typeof abortController !== 'object' || typeof abortController.abort !== 'function')
    ) {
      return { ok: false, code: 'INVALID_ABORT_CONTROLLER', waitContextId: id };
    }
    entries.set(id, {
      waitContextId: id,
      abortController,
      dshSessionIds: new Set([
        raw.dshSessionId ?? raw.sessionId,
        ...(Array.isArray(raw.dshSessionIds) ? raw.dshSessionIds : []),
      ].map(normalizeWaitSessionId).filter(Boolean)),
      onSubmit: typeof raw.onSubmit === 'function' ? raw.onSubmit : null,
    });
    return {
      ok: true,
      code: 'OK',
      waitContextId: id,
      unsubscribe: () => unsubscribe(id),
    };
  }

  function unsubscribe(waitContextId) {
    const id = normalizeWaitContextId(waitContextId);
    if (id === '') return false;
    return entries.delete(id);
  }

  function matchesScope(entry, eventSessionId) {
    return eventSessionId !== '' && entry.dshSessionIds.has(eventSessionId);
  }

  function notifyComposerSubmit(event = {}) {
    const raw = event && typeof event === 'object' ? event : null;
    if (!raw) {
      return { ok: false, code: 'INVALID_EVENT', notified: 0, waitContextIds: [] };
    }
    const text = typeof raw.text === 'string' ? raw.text : '';
    // Legacy non-CDP submitters may still use sessionId.
    const transportEvent = raw.source === 'cdp_runtime_binding' || 'cdpSessionId' in raw;
    const eventSessionId = normalizeWaitSessionId(raw.dshSessionId ?? (transportEvent ? '' : raw.sessionId));
    const timestamp = normalizeWaitTimestamp(raw.timestamp);
    const scopedId = normalizeWaitContextId(raw.waitContextId);
    const basePayload = { reason: 'steer_interrupted', text, timestamp };

    const matched = [];
    for (const entry of entries.values()) {
      if (scopedId !== '') {
        if (entry.waitContextId !== scopedId) continue;
      } else if (!matchesScope(entry, eventSessionId)) {
        continue;
      }
      matched.push(entry);
    }

    const waitContextIds = [];
    for (const entry of matched) {
      waitContextIds.push(entry.waitContextId);
      if (entry.abortController && typeof entry.abortController.abort === 'function') {
        try {
          entry.abortController.abort({ ...basePayload });
        } catch {
          /* an already-aborted or foreign controller must not stop other waits */
        }
      }
      if (entry.onSubmit) {
        try {
          entry.onSubmit({
            ...basePayload,
            waitContextId: entry.waitContextId,
            dshSessionId: eventSessionId || entry.dshSessionIds.values().next().value || '',
            sessionId: eventSessionId || entry.dshSessionIds.values().next().value || '',
          });
        } catch {
          /* one failing listener must not block the remaining waits */
        }
      }
    }

    return {
      ok: true,
      code: 'OK',
      notified: matched.length,
      waitContextIds,
      timestamp,
    };
  }

  function getActiveCount() {
    return entries.size;
  }

  function getActiveWaitContextIds() {
    return Array.from(entries.keys());
  }

  function clear() {
    const removed = entries.size;
    entries.clear();
    return removed;
  }

  return {
    subscribe,
    unsubscribe,
    notifyComposerSubmit,
    getActiveCount,
    getActiveWaitContextIds,
    clear,
  };
}

/* ------------------------------------------------------------------ *
 * Runtime
 * ------------------------------------------------------------------ */

const SHADOW_CSS = [
  ':host{display:inline-flex;align-items:center;min-width:0;max-width:100%;flex:0 0 auto;box-sizing:border-box;font:inherit;line-height:1}',
  ':host([data-dsh-bridge-capsule-tier="hidden"]){display:none!important}',
  '.capsule{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;padding:2px 8px;border-radius:999px;background:rgba(127,127,127,.14);white-space:nowrap;overflow:hidden}',
  '.icon{flex:0 0 auto;line-height:1}',
  '.scene,.status{min-width:0;overflow:hidden;text-overflow:ellipsis}',
  '.status{opacity:.72}',
  ':host([data-dsh-bridge-capsule-tier="icon"]) .scene,:host([data-dsh-bridge-capsule-tier="icon"]) .status{display:none}',
].join('\n');

function invokeSafely(callback, payload) {
  if (typeof callback !== 'function') return false;
  try {
    callback(payload);
    return true;
  } catch {
    return false;
  }
}

export class BridgeCapsuleRuntime {
  constructor(options = {}) {
    const raw = options && typeof options === 'object' ? options : {};
    this.options = raw;
    this._win = raw.window || raw.win || (typeof globalThis === 'undefined' ? null : globalThis);
    this._doc = raw.document || (this._win && this._win.document) || null;
    this._anchorSelector =
      typeof raw.anchorSelector === 'string' && raw.anchorSelector.trim() !== ''
        ? raw.anchorSelector.trim()
        : CAPSULE_ANCHOR_SELECTOR;
    this._anchorOverride = raw.anchor || null;
    this._getAnchor =
      typeof raw.getAnchor === 'function'
        ? raw.getAnchor
        : typeof raw.resolveAnchor === 'function'
          ? raw.resolveAnchor
          : null;
    this._MutationObserver =
      raw.MutationObserver || (this._win && this._win.MutationObserver) || null;
    this._ResizeObserver =
      raw.ResizeObserver || (this._win && this._win.ResizeObserver) || null;

    const raf = raw.requestAnimationFrame || (this._win && this._win.requestAnimationFrame);
    const caf = raw.cancelAnimationFrame || (this._win && this._win.cancelAnimationFrame);
    this._raf = typeof raf === 'function'
      ? raf.bind(this._win || undefined)
      : typeof setTimeout === 'function'
        ? (callback) => setTimeout(callback, 16)
        : null;
    this._caf = typeof caf === 'function'
      ? caf.bind(this._win || undefined)
      : typeof clearTimeout === 'function'
        ? (handle) => clearTimeout(handle)
        : null;

    this._now = typeof raw.now === 'function' ? raw.now : () => Date.now();
    this._measureAvailablePx =
      typeof raw.measureAvailablePx === 'function' ? raw.measureAvailablePx : null;

    this._sceneText =
      typeof raw.sceneLabel === 'string' && raw.sceneLabel !== '' ? raw.sceneLabel : '桥接会话';
    this._statusText =
      typeof raw.statusLabel === 'string' && raw.statusLabel !== '' ? raw.statusLabel : '待命';
    this._idleStatusText =
      typeof raw.idleStatusLabel === 'string' && raw.idleStatusLabel !== ''
        ? raw.idleStatusLabel
        : '空闲';
    this._busyStatusText =
      typeof raw.busyStatusLabel === 'string' && raw.busyStatusLabel !== ''
        ? raw.busyStatusLabel
        : '忙碌';
    this._iconGlyph =
      typeof raw.iconGlyph === 'string' && raw.iconGlyph !== '' ? raw.iconGlyph : '◆';

    this._onTierChange = typeof raw.onTierChange === 'function' ? raw.onTierChange : null;
    this._onFallback = typeof raw.onFallback === 'function' ? raw.onFallback : null;
    this._onTargetSessionRebind =
      typeof raw.onTargetSessionRebind === 'function' ? raw.onTargetSessionRebind : null;
    this._onBindingGenerationChange =
      typeof raw.onBindingGenerationChange === 'function'
        ? raw.onBindingGenerationChange
        : null;
    this._onCircuitOpen = typeof raw.onCircuitOpen === 'function' ? raw.onCircuitOpen : null;

    this._getComposerInput =
      typeof raw.getComposerInput === 'function'
        ? raw.getComposerInput
        : typeof raw.resolveComposerInput === 'function'
          ? raw.resolveComposerInput
          : null;
    this._isTargetSessionIdle =
      typeof raw.isTargetSessionIdle === 'function'
        ? raw.isTargetSessionIdle
        : typeof raw.isSessionIdle === 'function'
          ? raw.isSessionIdle
          : null;
    this._targetSessionId =
      typeof raw.targetSessionId === 'string' ? raw.targetSessionId : null;
    this._getActiveSessionId =
      typeof raw.getActiveSessionId === 'function' ? raw.getActiveSessionId : null;

    this._policy = {
      fullMin: nonNegativeNumber(raw.fullMinWidthPx ?? raw.fullMinPx, CAPSULE_FULL_MIN_PX),
      iconMin: nonNegativeNumber(raw.iconMinWidthPx ?? raw.iconMinPx, CAPSULE_ICON_MIN_PX),
      hysteresis: nonNegativeNumber(raw.hysteresisPx, CAPSULE_HYSTERESIS_PX),
    };
    this._failureWindowMs = nonNegativeNumber(raw.mountFailureWindowMs, CAPSULE_CIRCUIT_WINDOW_MS);
    const failureLimit = nonNegativeNumber(raw.mountFailureLimit, CAPSULE_CIRCUIT_FAILURE_LIMIT);
    this._failureLimit = Math.max(1, Math.floor(failureLimit));

    this._started = false;
    this._stopped = false;
    this._tier = 'hidden';
    this._mountedHost = null;
    this._shadowRoot = null;
    this._rootElement = null;
    this._iconElement = null;
    this._sceneElement = null;
    this._statusElement = null;
    this._bindingGeneration = 0;
    this._currentCascadeId = '';
    this._cascadeInitialized = false;
    this._mountFailures = [];
    this._lastMountFailureCode = '';
    this._circuitOpen = false;
    this._widthFallbackNotified = false;
    this._rafPending = false;
    this._rafHandle = null;
    this._repairTimer = null;
    this._mutationObserver = null;
    this._resizeObserver = null;
    this._resizeTargets = new Set();
    this._sessionIdle = raw.sessionIdle === true;
    this._imeComposing = false;
    this._compositionStartHandler = null;
    this._compositionEndHandler = null;

    if (this._win) {
      try {
        this._win[CAPSULE_RUNTIME_GLOBAL] = this;
      } catch {
        /* the host window may be frozen */
      }
    }
  }

  /* --------------------------- public API --------------------------- */

  start() {
    if (this._started) return this;
    this._stopped = false;
    this._setupMutationObserver();
    this._attachCompositionListeners();
    this._syncCascadeId(false);
    this._started = true;
    this.refreshNow();
    return this;
  }

  stop() {
    if (this._stopped && !this._started) return this;
    this._stopped = true;
    this._started = false;
    this._cancelScheduledRefresh();
    if (this._mutationObserver && typeof this._mutationObserver.disconnect === 'function') {
      try {
        this._mutationObserver.disconnect();
      } catch {
        /* ignore */
      }
    }
    this._disconnectResizeObserver();
    this._detachCompositionListeners();
    if (this._mountedHost && this._mountedHost.parentNode) {
      try {
        this._mountedHost.parentNode.removeChild(this._mountedHost);
      } catch {
        /* ignore */
      }
    }
    this._mountedHost = null;
    this._shadowRoot = null;
    this._rootElement = null;
    this._iconElement = null;
    this._sceneElement = null;
    this._statusElement = null;
    if (this._win && this._win[CAPSULE_RUNTIME_GLOBAL] === this) {
      try {
        delete this._win[CAPSULE_RUNTIME_GLOBAL];
      } catch {
        this._win[CAPSULE_RUNTIME_GLOBAL] = null;
      }
    }
    return this;
  }

  refresh() {
    this._scheduleRefresh();
    return this;
  }

  refreshNow() {
    if (this._stopped) return this;
    clearTimeout(this._repairTimer);
    this._repairTimer = null;
    this._syncCascadeId(true);
    if (this._circuitOpen) {
      this._applyTier('hidden', { cause: 'circuit_open' });
      return this;
    }
    const anchor = this._resolveAnchorNow();
    if (!anchor) {
      this._recordMountFailure('ANCHOR_MISSING');
      this._applyTier('hidden', { cause: 'anchor_missing' });
      return this;
    }
    const mounted = this._ensureMounted(anchor);
    if (!mounted.ok) {
      this._recordMountFailure(mounted.code || 'MOUNT_FAILED');
      this._applyTier('hidden', { cause: 'mount_failure' });
      return this;
    }
    this._mountFailures = [];
    this._lastMountFailureCode = '';
    this._syncResizeObserver(anchor, mounted.host);
    const available = this._readAvailablePx(anchor, mounted.host);
    const next = resolveCapsuleTier(available, this._tier, this._policy);
    this._applyTier(next, { cause: 'layout', availablePx: available });
    return this;
  }

  resetCircuit() {
    if (!this._circuitOpen) return false;
    this._circuitOpen = false;
    this._mountFailures = [];
    this._lastMountFailureCode = '';
    this._widthFallbackNotified = false;
    this.refresh();
    return true;
  }

  getTier() {
    return this._tier;
  }

  getBindingGeneration() {
    return this._bindingGeneration;
  }

  getTargetSession() {
    return {
      cascadeId: this._currentCascadeId || null,
      generation: this._bindingGeneration,
    };
  }

  getTargetSessionId() {
    return this._currentCascadeId || null;
  }

  isCircuitOpen() {
    return this._circuitOpen;
  }

  getMountFailureCount() {
    return this._mountFailures.length;
  }

  getHost() {
    return this._mountedHost;
  }

  getShadowRoot() {
    return this._shadowRoot;
  }

  isStarted() {
    return this._started;
  }

  getAvailableWidth() {
    return this._readAvailablePx(this._resolveAnchorNow(), this._mountedHost);
  }

  setScene(text) {
    this._sceneText = asText(text);
    if (this._sceneElement) this._sceneElement.textContent = this._sceneText;
    this._updateHostTier(this._tier);
    return this;
  }

  setStatus(text) {
    this._statusText = asText(text);
    if (this._statusElement) this._statusElement.textContent = this._statusText;
    this._updateHostTier(this._tier);
    return this;
  }

  setSessionIdle(idle) {
    this._sessionIdle = idle === true;
    if (this._statusElement) {
      this._statusText = this._sessionIdle ? this._idleStatusText : this._busyStatusText;
      this._statusElement.textContent = this._statusText;
    }
    this._updateHostTier(this._tier);
    return this;
  }

  rebindTargetSession() {
    return this._syncCascadeId(true);
  }

  prefillDraft(text) {
    const idleResolver = this._isTargetSessionIdle;
    const activeIdResolver =
      this._getActiveSessionId || (() => this._currentCascadeId || null);
    const targetId =
      this._targetSessionId !== null
        ? this._targetSessionId
        : this._currentCascadeId || null;
    return prefillComposerDraft({
      text,
      inputElement: this._resolveComposerInput(),
      sessionIdle: idleResolver ? undefined : this._sessionIdle === true,
      isTargetSessionIdle: idleResolver || undefined,
      targetSessionId: targetId,
      getActiveSessionId: activeIdResolver,
      isImeComposing: () => this._imeComposing === true,
    });
  }

  /* --------------------------- internals --------------------------- */

  _resolveAnchorNow() {
    if (this._anchorOverride) return this._anchorOverride;
    if (this._getAnchor) {
      try {
        return this._getAnchor() || null;
      } catch {
        return null;
      }
    }
    if (!this._doc || typeof this._doc.querySelector !== 'function') return null;
    try {
      return this._doc.querySelector(this._anchorSelector);
    } catch {
      return null;
    }
  }

  _resolveComposerInput() {
    if (this._getComposerInput) {
      try {
        const provided = this._getComposerInput();
        if (provided) return provided;
      } catch {
        /* fall through to the DOM lookup */
      }
    }
    if (this.options.composerInput) return this.options.composerInput;
    if (!this._doc || typeof this._doc.querySelector !== 'function') return null;
    const selectors = ['[data-agy-composer-input]', 'textarea', '[contenteditable="true"]', '[role="textbox"]'];
    for (const selector of selectors) {
      try {
        const input = this._doc.querySelector(selector);
        if (input) return input;
      } catch {
        /* try the next selector */
      }
    }
    return null;
  }

  _readAvailablePx(anchor, host) {
    if (this._measureAvailablePx) {
      try {
        const supplied = this._measureAvailablePx(anchor, host);
        return nonNegativeNumber(supplied, 0);
      } catch {
        return 0;
      }
    }
    return measureAvailableWidth(anchor, host, this._win);
  }

  _findDirectHost(anchor) {
    if (!anchor) return null;
    if (typeof anchor.querySelector === 'function') {
      try {
        const found = anchor.querySelector(CAPSULE_HOST_SELECTOR);
        if (found && found.parentNode === anchor) return found;
      } catch {
        /* fall back to the child scan */
      }
    }
    for (const child of directChildren(anchor)) {
      if (
        child &&
        typeof child.hasAttribute === 'function' &&
        child.hasAttribute(CAPSULE_HOST_ATTRIBUTE)
      ) {
        return child;
      }
    }
    return null;
  }

  _ensureMounted(anchor) {
    let host = this._mountedHost && this._mountedHost.parentNode === anchor ? this._mountedHost : null;
    if (!host) host = this._findDirectHost(anchor);
    if (this._mountedHost && this._mountedHost !== host && this._mountedHost.parentNode) {
      try {
        this._mountedHost.parentNode.removeChild(this._mountedHost);
      } catch {
        /* ignore stale host cleanup */
      }
      this._mountedHost = null;
      this._shadowRoot = null;
      this._rootElement = null;
      this._iconElement = null;
      this._sceneElement = null;
      this._statusElement = null;
    }

    let created = false;
    try {
      if (!host) {
        if (!this._doc || typeof this._doc.createElement !== 'function') {
          return { ok: false, code: 'DOCUMENT_UNAVAILABLE' };
        }
        host = this._doc.createElement('div');
        created = true;
        if (typeof host.setAttribute === 'function') {
          host.setAttribute(CAPSULE_HOST_ATTRIBUTE, '');
          host.setAttribute('role', 'group');
          host.setAttribute('aria-label', '桥接胶囊');
        }
      }

      let shadow = host.shadowRoot || null;
      if (!shadow) {
        if (typeof host.attachShadow !== 'function') {
          if (created && host.parentNode) host.parentNode.removeChild(host);
          return { ok: false, code: 'SHADOW_UNAVAILABLE' };
        }
        shadow = host.attachShadow({ mode: 'open' });
        if (!shadow) {
          if (created && host.parentNode) host.parentNode.removeChild(host);
          return { ok: false, code: 'SHADOW_UNAVAILABLE' };
        }
      }
      if (shadow.mode && shadow.mode !== 'open') {
        if (created && host.parentNode) host.parentNode.removeChild(host);
        return { ok: false, code: 'SHADOW_NOT_OPEN' };
      }

      this._buildShadowContent(shadow);

      if (host.parentNode !== anchor) {
        if (typeof anchor.appendChild !== 'function') {
          if (created && host.parentNode) host.parentNode.removeChild(host);
          return { ok: false, code: 'ANCHOR_UNWRITABLE' };
        }
        anchor.appendChild(host);
      }

      const verified = this._findDirectHost(anchor);
      if (verified !== host) {
        if (created && host.parentNode) {
          try {
            host.parentNode.removeChild(host);
          } catch {
            /* ignore */
          }
        }
        return { ok: false, code: 'HOST_NOT_DIRECT' };
      }

      this._mountedHost = host;
      this._shadowRoot = shadow;
      this._updateHostTier(this._tier);
      return { ok: true, host, shadowRoot: shadow };
    } catch {
      if (created && host && host.parentNode) {
        try {
          host.parentNode.removeChild(host);
        } catch {
          /* ignore */
        }
      }
      return { ok: false, code: 'MOUNT_EXCEPTION' };
    }
  }

  _buildShadowContent(shadowRoot) {
    let root = null;
    if (typeof shadowRoot.querySelector === 'function') {
      try {
        root = shadowRoot.querySelector('[data-dsh-capsule-root]');
      } catch {
        root = null;
      }
    }
    if (root) {
      this._rootElement = root;
      this._iconElement =
        typeof root.querySelector === 'function' ? root.querySelector('[data-capsule-icon]') : null;
      this._sceneElement =
        typeof root.querySelector === 'function' ? root.querySelector('[data-capsule-scene]') : null;
      this._statusElement =
        typeof root.querySelector === 'function' ? root.querySelector('[data-capsule-status]') : null;
      if (this._iconElement) this._iconElement.textContent = this._iconGlyph;
      if (this._sceneElement) this._sceneElement.textContent = this._sceneText;
      if (this._statusElement) this._statusElement.textContent = this._statusText;
      return root;
    }

    const doc = this._doc;
    if (!doc || typeof doc.createElement !== 'function') throw new Error('document unavailable');

    const style = doc.createElement('style');
    style.textContent = SHADOW_CSS;
    if (typeof shadowRoot.appendChild === 'function') shadowRoot.appendChild(style);

    const interactive = typeof this.options.onActivate === 'function';
    root = doc.createElement(interactive ? 'button' : 'div');
    if (interactive) {
      root.type = 'button';
      root.title = '在同一工作区开新对话，允许它回读当前对话。复制并填入草稿，由你发送';
      root.className = 'capsule';
      Object.assign(root.style, { color: 'inherit', font: 'inherit', border: 'none', cursor: 'pointer', gap: '4px' });
      root.addEventListener('click', this.options.onActivate);
    }
    root.setAttribute('data-dsh-capsule-root', '');
    root.setAttribute('part', 'capsule');
    if (!interactive) root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.setAttribute('aria-label', `${this._sceneText}，${this._statusText}`);
    root.setAttribute('data-tier', this._tier);
    if (root.style) {
      root.style.display = 'inline-flex';
      root.style.alignItems = 'center';
      root.style.minWidth = '0';
      root.style.maxWidth = '100%';
      root.style.overflow = 'hidden';
    }

    const icon = doc.createElement('span');
    icon.setAttribute('data-capsule-icon', '');
    icon.setAttribute('aria-hidden', 'true');
    if (icon.style) icon.style.flex = '0 0 auto';
    icon.textContent = this._iconGlyph;

    const scene = doc.createElement('span');
    scene.setAttribute('data-capsule-scene', '');
    if (interactive) scene.className = 'scene';
    scene.setAttribute('data-capsule-part', 'scene');
    if (scene.style) {
      scene.style.minWidth = '0';
      scene.style.overflow = 'hidden';
      scene.style.textOverflow = 'ellipsis';
    }
    scene.textContent = this._sceneText;

    const status = doc.createElement('span');
    if (interactive) status.className = 'status';
    status.setAttribute('data-capsule-status', '');
    status.setAttribute('data-capsule-part', 'status');
    if (status.style) {
      status.style.minWidth = '0';
      status.style.overflow = 'hidden';
      status.style.textOverflow = 'ellipsis';
      status.style.opacity = '0.72';
    }
    status.textContent = this._statusText;

    root.appendChild(icon);
    root.appendChild(scene);
    root.appendChild(status);
    if (typeof shadowRoot.appendChild === 'function') shadowRoot.appendChild(root);

    this._rootElement = root;
    this._iconElement = icon;
    this._sceneElement = scene;
    this._statusElement = status;
    return root;
  }

  _updateHostTier(tier) {
    const normalized = normalizeTier(tier);
    const host = this._mountedHost;
    if (host) {
      if (typeof host.setAttribute === 'function') {
        host.setAttribute(CAPSULE_TIER_ATTRIBUTE, normalized);
      }
      try {
        host.hidden = normalized === 'hidden';
      } catch {
        /* the host may not expose the boolean property */
      }
      if (host.style) host.style.display = normalized === 'hidden' ? 'none' : '';
    }
    if (this._rootElement) {
      if (typeof this._rootElement.setAttribute === 'function') {
        this._rootElement.setAttribute('data-tier', normalized);
        this._rootElement.setAttribute(
          'aria-label',
          `${this._sceneText}，${this._statusText}`,
        );
      }
    }
    if (this._sceneElement) {
      try {
        this._sceneElement.hidden = normalized !== 'full';
      } catch {
        /* ignore */
      }
    }
    if (this._statusElement) {
      try {
        this._statusElement.hidden = normalized !== 'full';
      } catch {
        /* ignore */
      }
    }
  }

  _applyTier(nextTier, meta = {}) {
    const previous = this._tier;
    const next = normalizeTier(nextTier);
    this._tier = next;
    this._updateHostTier(next);

    if (previous !== next) {
      invokeSafely(this._onTierChange, {
        from: previous,
        to: next,
        cause: meta.cause || 'layout',
        availablePx: Number.isFinite(meta.availablePx) ? meta.availablePx : null,
        generation: this._bindingGeneration,
      });
    }

    if (next === 'hidden') {
      if (!this._widthFallbackNotified && !this._circuitOpen && meta.cause === 'layout') {
        this._widthFallbackNotified = true;
        invokeSafely(this._onFallback, {
          reason: 'insufficient_width',
          from: previous,
          to: next,
          availablePx: Number.isFinite(meta.availablePx) ? meta.availablePx : 0,
          generation: this._bindingGeneration,
        });
      }
    } else {
      this._widthFallbackNotified = false;
    }
    return next;
  }

  _recordMountFailure(code) {
    if (this._circuitOpen) return;
    const clock = Number(this._now());
    const nowMs = Number.isFinite(clock) ? clock : 0;
    const kept = [];
    for (const timestamp of this._mountFailures) {
      if (nowMs - timestamp <= this._failureWindowMs) kept.push(timestamp);
    }
    kept.push(nowMs);
    this._mountFailures = kept;
    this._lastMountFailureCode = code;

    if (this._mountFailures.length >= this._failureLimit) {
      this._circuitOpen = true;
      this._disconnectResizeObserver();
      this._applyTier('hidden', { cause: 'circuit_open' });
      invokeSafely(this._onCircuitOpen, {
        reason: 'mount_failures',
        failures: this._mountFailures.length,
        windowMs: this._failureWindowMs,
        lastCode: this._lastMountFailureCode,
        generation: this._bindingGeneration,
      });
      invokeSafely(this._onFallback, {
        reason: 'mount_failures',
        lastCode: this._lastMountFailureCode,
        failures: this._mountFailures.length,
        windowMs: this._failureWindowMs,
        generation: this._bindingGeneration,
      });
    }
  }

  _syncCascadeId(notify, hintedValue) {
    let next = null;
    if (typeof hintedValue === 'string') {
      next = hintedValue;
    } else {
      const anchor = this._resolveAnchorNow();
      let element = anchor ? findAttributeAncestor(anchor, CAPSULE_CASCADE_ATTRIBUTE) : null;
      if (!element && this._doc && typeof this._doc.querySelector === 'function') {
        try {
          element = this._doc.querySelector(`[${CAPSULE_CASCADE_ATTRIBUTE}]`);
        } catch {
          element = null;
        }
      }
      let raw = null;
      if (element && typeof element.getAttribute === 'function') {
        try {
          raw = element.getAttribute(CAPSULE_CASCADE_ATTRIBUTE);
        } catch {
          raw = null;
        }
      }
      next = raw === null ? '' : raw;
    }

    if (!this._cascadeInitialized) {
      this._cascadeInitialized = true;
      this._currentCascadeId = next;
      return false;
    }
    if (next === this._currentCascadeId) return false;

    const previousCascadeId = this._currentCascadeId;
    const previousGeneration = this._bindingGeneration;
    this._currentCascadeId = next;
    this._bindingGeneration = previousGeneration + 1;
    const payload = {
      cascadeId: next || null,
      targetSession: next || null,
      generation: this._bindingGeneration,
      previousGeneration,
      previousCascadeId: previousCascadeId || null,
    };
    if (notify) {
      invokeSafely(this._onTargetSessionRebind, payload);
      invokeSafely(this._onBindingGenerationChange, payload);
    }
    return true;
  }

  _handleMutations(records) {
    if (this._stopped) return;
    const list =
      records && typeof records.length === 'number'
        ? Array.isArray(records)
          ? records
          : Array.from(records)
        : [];
    // Removing our host is not a self-generated update, even when it is
    // the only node the desktop detached.
    let relevant = this._mountedHost?.isConnected === false;
    for (const record of list) {
      if (shouldIgnoreCapsuleMutation(record, { host: this._mountedHost })) continue;
      if (
        record &&
        record.type === 'attributes' &&
        record.attributeName === CAPSULE_CASCADE_ATTRIBUTE
      ) {
        let hint;
        const target = record.target || null;
        if (target && typeof target.getAttribute === 'function') {
          try {
            const value = target.getAttribute(CAPSULE_CASCADE_ATTRIBUTE);
            if (value !== null) hint = value;
          } catch {
            hint = undefined;
          }
        }
        let useHint = hint !== undefined;
        if (useHint) {
          const anchor = this._resolveAnchorNow();
          const currentElement = anchor
            ? findAttributeAncestor(anchor, CAPSULE_CASCADE_ATTRIBUTE)
            : null;
          if (currentElement && currentElement !== target) useHint = false;
        }
        this._syncCascadeId(true, useHint ? hint : undefined);
      }
      relevant = true;
    }
    if (!relevant) return;
    // During startup and conversation changes the footer can arrive several
    // frames late. Only recover when the missing element actually appears.
    if (this._circuitOpen && this._lastMountFailureCode === 'ANCHOR_MISSING' && this._resolveAnchorNow()) {
      this.resetCircuit();
    } else if (!this._circuitOpen) this._scheduleRefresh();

    // A background desktop can suspend a frame already queued for the old
    // footer. Coalesce replacements and repair only a missing mount.
    if (!this._circuitOpen && this._repairTimer === null &&
        (!this._mountedHost || this._mountedHost.isConnected === false)) {
      this._repairTimer = setTimeout(() => {
        this._repairTimer = null;
        if (this._stopped || this._circuitOpen || this._mountedHost?.isConnected || !this._resolveAnchorNow()) return;
        this._cancelScheduledRefresh();
        this.refreshNow();
      }, 120);
    }
  }

  _setupMutationObserver() {
    if (this._mutationObserver || !this._MutationObserver || !this._doc) return;
    const target = this._doc.documentElement || this._doc.body || this._doc;
    if (!target) return;
    try {
      this._mutationObserver = new this._MutationObserver((records) =>
        this._handleMutations(records),
      );
      this._mutationObserver.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [CAPSULE_CASCADE_ATTRIBUTE],
      });
    } catch {
      this._mutationObserver = null;
    }
  }

  _syncResizeObserver(anchor, host) {
    if (!this._ResizeObserver || !anchor) return;
    if (!this._resizeObserver) {
      try {
        this._resizeObserver = new this._ResizeObserver(() => this._scheduleRefresh());
      } catch {
        this._resizeObserver = null;
        return;
      }
    }
    const desired = new Set([anchor]);
    for (const child of directChildren(anchor)) {
      if (!child || child === host) continue;
      desired.add(child);
    }
    for (const target of Array.from(this._resizeTargets)) {
      if (desired.has(target)) continue;
      if (typeof this._resizeObserver.unobserve === 'function') {
        try {
          this._resizeObserver.unobserve(target);
        } catch {
          /* ignore */
        }
      }
      this._resizeTargets.delete(target);
    }
    for (const target of desired) {
      if (this._resizeTargets.has(target)) continue;
      try {
        this._resizeObserver.observe(target);
        this._resizeTargets.add(target);
      } catch {
        /* ignore one failed observation */
      }
    }
  }

  _disconnectResizeObserver() {
    if (this._resizeObserver && typeof this._resizeObserver.disconnect === 'function') {
      try {
        this._resizeObserver.disconnect();
      } catch {
        /* ignore */
      }
    }
    this._resizeTargets.clear();
  }

  _attachCompositionListeners() {
    if (!this._doc || typeof this._doc.addEventListener !== 'function') return;
    if (this._compositionStartHandler) return;
    const onStart = () => {
      this._imeComposing = true;
    };
    const onEnd = () => {
      this._imeComposing = false;
    };
    try {
      this._doc.addEventListener('compositionstart', onStart, true);
      this._doc.addEventListener('compositionend', onEnd, true);
      this._compositionStartHandler = onStart;
      this._compositionEndHandler = onEnd;
    } catch {
      this._compositionStartHandler = null;
      this._compositionEndHandler = null;
    }
  }

  _detachCompositionListeners() {
    if (!this._doc || typeof this._doc.removeEventListener !== 'function') return;
    if (this._compositionStartHandler) {
      try {
        this._doc.removeEventListener('compositionstart', this._compositionStartHandler, true);
      } catch {
        /* ignore */
      }
    }
    if (this._compositionEndHandler) {
      try {
        this._doc.removeEventListener('compositionend', this._compositionEndHandler, true);
      } catch {
        /* ignore */
      }
    }
    this._compositionStartHandler = null;
    this._compositionEndHandler = null;
    this._imeComposing = false;
  }

  _scheduleRefresh() {
    if (this._stopped || this._rafPending) return;
    if (!this._raf) {
      this.refreshNow();
      return;
    }
    this._rafPending = true;
    try {
      this._rafHandle = this._raf(() => {
        this._rafPending = false;
        this._rafHandle = null;
        this.refreshNow();
      });
    } catch {
      this._rafPending = false;
      this._rafHandle = null;
    }
  }

  _cancelScheduledRefresh() {
    clearTimeout(this._repairTimer);
    this._repairTimer = null;
    if (this._rafHandle !== null && this._caf) {
      try {
        this._caf(this._rafHandle);
      } catch {
        /* ignore */
      }
    }
    this._rafHandle = null;
    this._rafPending = false;
  }
}

/**
 * @param {ConstructorParameters<typeof BridgeCapsuleRuntime>[0]} [options]
 * @returns {BridgeCapsuleRuntime}
 */
export function createBridgeCapsuleRuntime(options = {}) {
  return new BridgeCapsuleRuntime(options);
}

export default createBridgeCapsuleRuntime;
