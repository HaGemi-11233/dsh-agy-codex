/**
 * D-3 track B: user-send detection in a CDP isolated world.
 *
 * Page side (built by `buildComposerDetectorScript`):
 *   - runs in a dedicated, named execution world;
 *   - listens only to trusted Enter key presses and trusted send-button clicks;
 *   - ignores IME composition, Shift+Enter (and other modifiers), an empty
 *     composer, disabled send buttons, script-synthesized events and iframes;
 *   - calls the injected binding with exactly `{ type, generation }`.
 *
 * Node side (`createComposerSubmissionMonitor`):
 *   - installs the binding and the isolated world through CDP;
 *   - consumes `Runtime.bindingCalled` and validates the target, frame,
 *     execution context, binding name and generation;
 *   - de-duplicates and rate-limits accepted events;
 *   - delivers a minimal metadata event through the optional
 *     `onComposerSubmitted(event)` callback.
 *
 * Nothing in this module reads or transmits composer text, and the page
 * script has no network, tool or process capability.
 */

export const COMPOSER_SUBMITTED_TYPE = 'composer_submitted';
export const COMPOSER_BINDING_NAME = '__dshBridgeComposerSubmitted';
export const COMPOSER_WORLD_NAME = 'dsh-bridge-composer-submit';
export const COMPOSER_SCRIPT_FLAG = '__dshBridgeComposerDetectorInstalled';
export const COMPOSER_PAYLOAD_MAX_CHARS = 512;
export const DEFAULT_DEDUPE_WINDOW_MS = 400;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 1000;
export const DEFAULT_MAX_EVENTS_PER_WINDOW = 5;
export const COMPOSER_GENERATION_VARIABLE = '__dshBridgeComposerGeneration';

const DEFAULT_ROOT_SELECTORS = Object.freeze([
  '.agy-composer',
  '.agy-composer-footer',
  '[data-agy-composer]',
]);
const DEFAULT_INPUT_SELECTORS = Object.freeze([
  '[data-agy-composer-input]',
  'textarea',
  '[contenteditable="true"]',
  '[role="textbox"]',
]);
const DEFAULT_SEND_SELECTORS = Object.freeze([
  '[data-agy-send]',
  '.agy-composer-send',
  'button[type="submit"]',
  'button[aria-label*="Send"]',
  'button[aria-label*="发送"]',
]);

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function normalizeSelectorList(value, fallback) {
  const source = Array.isArray(value) ? value : fallback;
  const selectors = [];
  for (const item of source) {
    if (typeof item === 'string' && item.trim() !== '') selectors.push(item.trim());
  }
  return selectors.length > 0 ? selectors : Array.from(fallback);
}

function normalizeId(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

/**
 * Build the detector source that is evaluated in the isolated world.
 *
 * @param {{
 *   bindingName?: string,
 *   worldName?: string,
 *   rootSelectors?: string[],
 *   inputSelectors?: string[],
 *   sendSelectors?: string[],
 * }} [options]
 * @returns {string}
 */
export function buildComposerDetectorScript(options = {}) {
  const raw = options && typeof options === 'object' ? options : {};
  const bindingName = nonEmptyText(raw.bindingName) || COMPOSER_BINDING_NAME;
  const worldName = nonEmptyText(raw.worldName) || COMPOSER_WORLD_NAME;
  const rootSelectors = normalizeSelectorList(raw.rootSelectors, DEFAULT_ROOT_SELECTORS);
  const inputSelectors = normalizeSelectorList(raw.inputSelectors, DEFAULT_INPUT_SELECTORS);
  const sendSelectors = normalizeSelectorList(raw.sendSelectors, DEFAULT_SEND_SELECTORS);
  const bindingLiteral = JSON.stringify(bindingName);
  const worldLiteral = JSON.stringify(worldName);
  const flagLiteral = JSON.stringify(COMPOSER_SCRIPT_FLAG);

  return `(function () {
  'use strict';
  var WORLD = ${worldLiteral};
  var BINDING = ${bindingLiteral};
  var FLAG = ${flagLiteral};
  var ROOT_SELECTORS = ${JSON.stringify(rootSelectors)};
  var INPUT_SELECTORS = ${JSON.stringify(inputSelectors)};
  var SEND_SELECTORS = ${JSON.stringify(sendSelectors)};
  var g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
  if (!g) return;
  if (g[FLAG] === true) return;
  var isTop = true;
  try { isTop = (typeof window === 'undefined') || (window.top === window); } catch (err) { isTop = false; }
  if (!isTop) return;
  if (typeof document === 'undefined') return;
  g[FLAG] = true;
  g.__dshBridgeComposerWorld = WORLD;
  var composing = false;
  var doc = document;
  function query(selector) {
    try { return doc.querySelector(selector); } catch (err) { return null; }
  }
  function contains(root, node) {
    if (!root || !node) return false;
    if (root === node) return true;
    try { return !!(root.contains && root.contains(node)); } catch (err) { return false; }
  }
  function isValueControl(el) {
    var tag = el && el.tagName ? String(el.tagName).toUpperCase() : '';
    return tag === 'TEXTAREA' || tag === 'INPUT';
  }
  function isDraftEmpty(el) {
    if (!el) return true;
    var empty = true;
    if (isValueControl(el)) {
      empty = (typeof el.value === 'string' ? el.value : '').trim() === '';
    } else if (el.isContentEditable === true) {
      empty = (typeof el.textContent === 'string' ? el.textContent : '').trim() === '';
    } else if (el.getAttribute) {
      try {
        if (el.getAttribute('contenteditable') === 'true') {
          empty = (typeof el.textContent === 'string' ? el.textContent : '').trim() === '';
        } else {
          empty = (typeof el.value === 'string' ? el.value : (typeof el.textContent === 'string' ? el.textContent : '')).trim() === '';
        }
      } catch (err) { empty = true; }
    } else {
      empty = (typeof el.value === 'string' ? el.value : (typeof el.textContent === 'string' ? el.textContent : '')).trim() === '';
    }
    return empty;
  }
  function findFirst(selectors, predicate) {
    for (var i = 0; i < selectors.length; i += 1) {
      var el = query(selectors[i]);
      if (!el) continue;
      if (predicate) {
        var ok = false;
        try { ok = predicate(el) === true; } catch (err) { ok = false; }
        if (!ok) continue;
      }
      return el;
    }
    return null;
  }
  function findRoot() { return findFirst(ROOT_SELECTORS); }
  function findInput(root) {
    if (root) {
      var scoped = findFirst(INPUT_SELECTORS, function (el) { return contains(root, el); });
      if (scoped) return scoped;
    }
    return findFirst(INPUT_SELECTORS);
  }
  function findSend(root) {
    if (root) {
      var scoped = findFirst(SEND_SELECTORS, function (el) { return contains(root, el); });
      if (scoped) return scoped;
    }
    return findFirst(SEND_SELECTORS);
  }
  function isDisabled(el) {
    if (!el) return false;
    if (el.disabled === true) return true;
    if (el.getAttribute) {
      try { if (el.getAttribute('aria-disabled') === 'true') return true; } catch (err) {}
    }
    if (typeof el.matches === 'function') {
      try { if (el.matches(':disabled')) return true; } catch (err) {}
    }
    return false;
  }
  function validSignal(kind, event) {
    if (!event || event.isTrusted !== true) return false;
    var root = findRoot();
    var input = findInput(root);
    if (!input) return false;
    if (isDraftEmpty(input)) return false;
    var send = findSend(root);
    if (isDisabled(send)) return false;
    var target = event.target;
    if (!target) return false;
    if (kind === 'keydown') {
      if (event.key !== 'Enter') return false;
      if (event.isComposing === true || composing === true) return false;
      if (typeof event.keyCode === 'number' && event.keyCode === 229) return false;
      if (event.repeat === true) return false;
      if (event.shiftKey === true || event.altKey === true || event.ctrlKey === true || event.metaKey === true) return false;
      var inRoot = !!root && contains(root, target);
      var inInput = contains(input, target);
      if (!inRoot && !inInput) return false;
      return true;
    }
    if (kind === 'click') {
      if (!send || !contains(send, target)) return false;
      return true;
    }
    return false;
  }
  function emit() {
    var binding = g[BINDING];
    var generation = Number(g.__dshBridgeComposerGeneration);
    if (!isFinite(generation) || generation < 0) generation = 0;
    generation = Math.floor(generation);
    try {
      binding(JSON.stringify({ type: 'composer_submitted', generation: generation }));
    } catch {
      g.__dshBridgeComposerSendFailures = (g.__dshBridgeComposerSendFailures || 0) + 1;
    }
  }
  function onKeyDown(event) { try { if (validSignal('keydown', event)) emit(); } catch (err) {} }
  function onClick(event) { try { if (validSignal('click', event)) emit(); } catch (err) {} }
  function onCompositionStart() { composing = true; }
  function onCompositionEnd() { composing = false; }
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('click', onClick, true);
  doc.addEventListener('compositionstart', onCompositionStart, true);
  doc.addEventListener('compositionend', onCompositionEnd, true);
  g.__dshBridgeRemoveComposerDetector = function () {
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('compositionstart', onCompositionStart, true);
    doc.removeEventListener('compositionend', onCompositionEnd, true);
    delete g[FLAG];
    delete g.__dshBridgeRemoveComposerDetector;
  };
})();`;
}

/** Default detector source, ready for a read-only audit. */
export const COMPOSER_DETECTOR_SCRIPT = buildComposerDetectorScript();

function evaluateFailed(result) {
  return Boolean(result && result.exceptionDetails);
}

/**
 * Create the Node-side CDP monitor. The monitor is inert until `start()`
 * succeeds and degrades without throwing when CDP is unavailable.
 *
 * @param {{
 *   cdp?: { send?: Function, on?: Function, targetId?: string, sessionId?: string, frameId?: string },
 *   targetId?: string,
 *   cdpSessionId?: string,
 *   dshSessionId?: string,
 *   waitContextId?: string,
 *   frameId?: string,
 *   bindingName?: string,
 *   worldName?: string,
 *   script?: string,
 *   generation?: number,
 *   getGeneration?: Function,
 *   onComposerSubmitted?: Function,
 *   now?: Function,
 *   dedupeWindowMs?: number,
 *   rateLimitWindowMs?: number,
 *   maxEventsPerWindow?: number,
 *   inputSelectors?: string[],
 *   sendSelectors?: string[],
 *   rootSelectors?: string[],
 * }} [options]
 */
export function createComposerSubmissionMonitor(options = {}) {
  const raw = options && typeof options === 'object' ? options : {};
  const cdp = raw.cdp && typeof raw.cdp === 'object' ? raw.cdp : null;
  const bindingName = nonEmptyText(raw.bindingName) || COMPOSER_BINDING_NAME;
  const worldName = nonEmptyText(raw.worldName) || COMPOSER_WORLD_NAME;
  const detectorScript =
    typeof raw.script === 'string' && raw.script !== ''
      ? raw.script
      : buildComposerDetectorScript({
          bindingName,
          worldName,
          rootSelectors: raw.rootSelectors,
          inputSelectors: raw.inputSelectors,
          sendSelectors: raw.sendSelectors,
        });

  let effectiveTargetId =
    normalizeId(raw.targetId) ||
    normalizeId(raw.target) ||
    normalizeId(raw.target && raw.target.id) ||
    normalizeId(cdp && cdp.targetId);
  const effectiveSessionId =
    normalizeId(raw.cdpSessionId) || normalizeId(raw.sessionId) || normalizeId(cdp && cdp.sessionId);
  let effectiveFrameId =
    normalizeId(raw.frameId) || normalizeId(cdp && cdp.frameId);

  let generation =
    Number.isInteger(raw.generation) && raw.generation >= 0 ? raw.generation : 0;
  const generationProvider =
    typeof raw.getGeneration === 'function' ? raw.getGeneration : () => generation;
  const nowProvider = typeof raw.now === 'function' ? raw.now : () => Date.now();
  const dedupeWindowMs = Number.isFinite(Number(raw.dedupeWindowMs))
    ? Math.max(0, Number(raw.dedupeWindowMs))
    : DEFAULT_DEDUPE_WINDOW_MS;
  const rateLimitWindowMs = Number.isFinite(Number(raw.rateLimitWindowMs))
    ? Math.max(0, Number(raw.rateLimitWindowMs))
    : DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxEventsPerWindow =
    Number.isInteger(raw.maxEventsPerWindow) && raw.maxEventsPerWindow >= 1
      ? raw.maxEventsPerWindow
      : DEFAULT_MAX_EVENTS_PER_WINDOW;

  let started = false;
  let available = false;
  let activeContextId = null;
  let bindingInstalled = false;
  let scriptIdentifier = null;
  let startPromise = null;
  let stopPromise = null;
  let lifecycle = 0;
  let startController = null;
  let lastError = '';
  let submitCallback =
    typeof raw.onComposerSubmitted === 'function' ? raw.onComposerSubmitted : null;

  const contexts = new Map();
  const lastAccepted = new Map();
  let rateTimestamps = [];
  const unsubscribers = [];

  function currentGeneration() {
    let value;
    try {
      value = Number(generationProvider());
    } catch {
      return NaN;
    }
    return Number.isInteger(value) && value >= 0 ? value : NaN;
  }

  function currentTime() {
    let value;
    try {
      value = Number(nowProvider());
    } catch {
      value = NaN;
    }
    return Number.isFinite(value) ? value : 0;
  }

  function stateSnapshot() {
    return {
      available,
      started,
      targetId: effectiveTargetId || null,
      frameId: effectiveFrameId || null,
      cdpSessionId: effectiveSessionId || null,
      bindingName,
      worldName,
      generation: currentGeneration(),
      contextIds: Array.from(contexts.keys()),
      activeContextId,
      lastError: lastError || null,
    };
  }

  function failure(code) {
    lastError = code;
    started = false;
    available = false;
    return {
      ok: false,
      code,
      targetId: effectiveTargetId || null,
      frameId: effectiveFrameId || null,
      cdpSessionId: effectiveSessionId || null,
      bindingName,
      worldName,
    };
  }

  function rejectBinding(code) {
    return { ok: false, accepted: false, code, event: null };
  }

  function evaluateInContext(contextId, expression, returnByValue) {
    return cdp.send('Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: Boolean(returnByValue),
      awaitPromise: false,
    });
  }

  async function syncGeneration(contextId) {
    const expected = currentGeneration();
    if (!Number.isInteger(expected) || expected < 0) {
      return { ok: false, code: 'GENERATION_UNAVAILABLE' };
    }
    try {
      const result = await evaluateInContext(
        contextId,
        `globalThis.__dshBridgeComposerGeneration = ${expected};`,
        true,
      );
      if (evaluateFailed(result)) {
        return { ok: false, code: 'GENERATION_SYNC_FAILED' };
      }
      return { ok: true, generation: expected };
    } catch {
      return { ok: false, code: 'GENERATION_SYNC_FAILED' };
    }
  }

  function checkTarget(meta) {
    if (!effectiveTargetId) return { ok: false, code: 'TARGET_UNAVAILABLE' };
    const metaTarget = normalizeId(meta && meta.targetId);
    if (!metaTarget) return { ok: false, code: 'TARGET_UNVERIFIED' };
    if (metaTarget !== effectiveTargetId) return { ok: false, code: 'TARGET_MISMATCH' };
    return { ok: true };
  }

  function registerContext(context, source) {
    if (!context || typeof context !== 'object') return null;
    const sourceId = context.id !== undefined ? context.id : context.executionContextId;
    const id = Number(sourceId);
    if (!Number.isInteger(id) || id <= 0) return null;
    const aux =
      context.auxData && typeof context.auxData === 'object' ? context.auxData : {};
    const isDefault = aux.isDefault === true || context.isDefault === true;
    if (isDefault) return null;
    const contextType = typeof aux.type === 'string' ? aux.type : '';
    if (contextType === 'worker') return null;
    const frameIdValue = normalizeId(aux.frameId || context.frameId) || effectiveFrameId || '';
    if (
      effectiveFrameId !== '' &&
      frameIdValue !== '' &&
      frameIdValue !== effectiveFrameId
    ) {
      return null;
    }
    if (source === 'event') {
      const contextName = typeof context.name === 'string' ? context.name : '';
      if (contextName !== worldName) return null;
    }
    const record = {
      id,
      frameId: frameIdValue || effectiveFrameId || '',
      name: worldName,
      source: source || 'event',
    };
    contexts.set(id, record);
    return record;
  }

  function handleBindingCalled(params, meta) {
    const details = meta && typeof meta === 'object' ? meta : {};
    if (!started || !available) return rejectBinding('MONITOR_NOT_AVAILABLE');
    if (!params || typeof params !== 'object') return rejectBinding('INVALID_EVENT');
    if (params.name !== bindingName) return rejectBinding('BINDING_NAME_MISMATCH');

    const targetCheck = checkTarget(details);
    if (!targetCheck.ok) return rejectBinding(targetCheck.code);

    const metaSession = normalizeId(details.cdpSessionId) || normalizeId(details.sessionId);
    if (
      effectiveSessionId &&
      metaSession &&
      metaSession !== effectiveSessionId
    ) {
      return rejectBinding('SESSION_MISMATCH');
    }

    const contextId = Number(params.executionContextId);
    if (!Number.isInteger(contextId) || contextId <= 0) {
      return rejectBinding('INVALID_EXECUTION_CONTEXT');
    }
    const context = contexts.get(contextId);
    if (!context) return rejectBinding('UNTRUSTED_EXECUTION_CONTEXT');
    if (effectiveFrameId && context.frameId !== effectiveFrameId) {
      return rejectBinding('FRAME_MISMATCH');
    }
    const metaFrame = normalizeId(details.frameId);
    if (metaFrame && context.frameId && metaFrame !== context.frameId) {
      return rejectBinding('FRAME_MISMATCH');
    }
    if (metaFrame && effectiveFrameId && metaFrame !== effectiveFrameId) {
      return rejectBinding('FRAME_MISMATCH');
    }

    const payload = params.payload;
    if (typeof payload !== 'string' || payload.length === 0) {
      return rejectBinding('INVALID_PAYLOAD');
    }
    if (payload.length > COMPOSER_PAYLOAD_MAX_CHARS) {
      return rejectBinding('PAYLOAD_TOO_LARGE');
    }

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return rejectBinding('INVALID_PAYLOAD');
    }
    if (Array.isArray(parsed)) {
      if (parsed.length !== 1) return rejectBinding('INVALID_PAYLOAD');
      parsed = parsed[0];
    }
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        return rejectBinding('INVALID_PAYLOAD');
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rejectBinding('INVALID_PAYLOAD');
    }

    const keys = Object.keys(parsed).sort();
    if (keys.length !== 2 || keys[0] !== 'generation' || keys[1] !== 'type') {
      return rejectBinding('INVALID_PAYLOAD_SHAPE');
    }
    if (parsed.type !== COMPOSER_SUBMITTED_TYPE) {
      return rejectBinding('INVALID_PAYLOAD_TYPE');
    }
    if (!Number.isInteger(parsed.generation) || parsed.generation < 0) {
      return rejectBinding('INVALID_GENERATION');
    }

    const expected = currentGeneration();
    if (!Number.isInteger(expected) || expected < 0) {
      return rejectBinding('GENERATION_UNAVAILABLE');
    }
    if (parsed.generation < expected) return rejectBinding('STALE_GENERATION');
    if (parsed.generation > expected) return rejectBinding('UNEXPECTED_GENERATION');

    const timestamp = currentTime();
    const dedupeKey = [
      effectiveTargetId || '',
      context.frameId || '',
      String(contextId),
      String(parsed.generation),
      parsed.type,
    ].join('|');
    const previousAccepted = lastAccepted.get(dedupeKey);
    if (
      previousAccepted !== undefined &&
      timestamp - previousAccepted < dedupeWindowMs
    ) {
      return rejectBinding('DUPLICATE_EVENT');
    }

    rateTimestamps = rateTimestamps.filter(
      (entry) => timestamp - entry < rateLimitWindowMs,
    );
    if (rateTimestamps.length >= maxEventsPerWindow) {
      return rejectBinding('RATE_LIMITED');
    }

    lastAccepted.set(dedupeKey, timestamp);
    rateTimestamps.push(timestamp);

    const event = Object.freeze({
      type: COMPOSER_SUBMITTED_TYPE,
      generation: parsed.generation,
      targetId: effectiveTargetId || null,
      frameId: context.frameId || effectiveFrameId || null,
      executionContextId: contextId,
      cdpSessionId: metaSession || effectiveSessionId || null,
      dshSessionId: normalizeId(raw.dshSessionId) || null,
      waitContextId: normalizeId(raw.waitContextId) || null,
      bindingName,
      worldName,
      receivedAt: timestamp,
      source: 'cdp_runtime_binding',
    });

    let callbackError = false;
    if (typeof submitCallback === 'function') {
      try {
        submitCallback(event);
      } catch {
        callbackError = true;
      }
    }
    return {
      ok: true,
      accepted: true,
      code: 'OK',
      event,
      callbackError,
    };
  }

  function pushGenerationBestEffort(contextId) {
    if (!cdp || typeof cdp.send !== 'function') return;
    const expected = currentGeneration();
    if (!Number.isInteger(expected) || expected < 0) return;
    try {
      const pending = cdp.send('Runtime.evaluate', {
        contextId,
        expression: `globalThis.__dshBridgeComposerGeneration = ${expected};`,
        returnByValue: true,
        awaitPromise: false,
      });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
      /* best-effort generation sync for a new document */
    }
  }

  function installDetectorBestEffort(contextId) {
    if (!cdp || typeof cdp.send !== 'function') return;
    const expected = currentGeneration();
    const tail =
      Number.isInteger(expected) && expected >= 0
        ? `\n;globalThis.__dshBridgeComposerGeneration = ${expected};`
        : '';
    try {
      const pending = cdp.send('Runtime.evaluate', {
        contextId,
        expression: `${detectorScript}${tail}`,
        returnByValue: false,
        awaitPromise: false,
      });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
      /* addScriptToEvaluateOnNewDocument covers ordinary navigations */
    }
  }

  function handleCdpEvent(method, params, meta) {
    if (typeof method !== 'string' || method === '') {
      return { handled: false, ok: false, accepted: false, code: 'UNKNOWN_EVENT' };
    }
    if (method === 'Runtime.bindingCalled') return handleBindingCalled(params, meta);

    if (method === 'Runtime.executionContextCreated') {
      const targetCheck = checkTarget(meta);
      if (!targetCheck.ok) {
        return { handled: true, ok: false, accepted: false, code: targetCheck.code };
      }
      const context = registerContext(params && params.context, 'event');
      if (!context) {
        return { handled: true, ok: false, accepted: false, code: 'CONTEXT_REJECTED' };
      }
      if (available) {
        activeContextId = context.id;
        installDetectorBestEffort(context.id);
        pushGenerationBestEffort(context.id);
      }
      return {
        handled: true,
        ok: true,
        accepted: true,
        code: 'OK',
        context: { id: context.id, frameId: context.frameId },
      };
    }

    if (method === 'Runtime.executionContextDestroyed') {
      const metaTarget = normalizeId(meta && meta.targetId);
      if (metaTarget && effectiveTargetId && metaTarget !== effectiveTargetId) {
        return { handled: true, ok: false, accepted: false, code: 'TARGET_MISMATCH' };
      }
      const id = Number(params && (params.executionContextId ?? params.contextId));
      if (!Number.isInteger(id) || id <= 0) {
        return { handled: true, ok: false, accepted: false, code: 'INVALID_EXECUTION_CONTEXT' };
      }
      contexts.delete(id);
      if (activeContextId === id) {
        const remaining = Array.from(contexts.keys());
        activeContextId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
      }
      return { handled: true, ok: true, accepted: true, code: 'OK', removed: id };
    }

    if (method === 'Runtime.executionContextsCleared') {
      contexts.clear();
      activeContextId = null;
      return { handled: true, ok: true, accepted: true, code: 'OK' };
    }

    return { handled: false, ok: false, accepted: false, code: 'UNKNOWN_EVENT' };
  }

  function handleCdpMessage(message, meta) {
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') {
      return { handled: false, ok: false, accepted: false, code: 'UNKNOWN_EVENT' };
    }
    return handleCdpEvent(message.method, message.params, meta);
  }

  function subscribeCdpEvents(epoch) {
    if (!cdp || typeof cdp.on !== 'function') return;
    const methods = [
      'Runtime.bindingCalled',
      'Runtime.executionContextCreated',
      'Runtime.executionContextDestroyed',
      'Runtime.executionContextsCleared',
    ];
    for (const method of methods) {
      try {
        const listener = (first, second) => {
          if (epoch !== lifecycle) return;
          let params = first;
          if (
            first &&
            typeof first === 'object' &&
            typeof first.method === 'string' &&
            Object.prototype.hasOwnProperty.call(first, 'params')
          ) {
            params = first.params;
          }
          const meta = {
            targetId: effectiveTargetId || undefined,
            sessionId: effectiveSessionId || undefined,
            ...(second && typeof second === 'object' ? second : {}),
          };
          handleCdpEvent(method, params, meta);
        };
        const off = cdp.on(method, listener);
        if (typeof off === 'function') unsubscribers.push(off);
        else if (typeof cdp.off === 'function') unsubscribers.push(() => cdp.off(method, listener));
        else if (typeof cdp.removeListener === 'function') unsubscribers.push(() => cdp.removeListener(method, listener));
      } catch {
        /* a CDP adapter without event subscription still works through handleCdpEvent */
      }
    }
  }

  function unsubscribeCdpEvents() {
    for (const off of unsubscribers.splice(0)) {
      try {
        off();
      } catch {
        /* ignore one failed unsubscription */
      }
    }
  }

  async function cleanupInstall() {
    unsubscribeCdpEvents();
    if (cdp && typeof cdp.send === 'function') {
      for (const id of contexts.keys()) {
        try {
          await evaluateInContext(id, 'globalThis.__dshBridgeRemoveComposerDetector?.()', false);
        } catch {
          // Detached contexts are already gone.
        }
      }
      if (scriptIdentifier) {
        try {
          await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: scriptIdentifier,
          });
        } catch {
          /* best-effort cleanup */
        }
      }
      if (bindingInstalled) {
        try {
          await cdp.send('Runtime.removeBinding', { name: bindingName });
        } catch {
          /* best-effort cleanup */
        }
      }
    }
    scriptIdentifier = null;
    bindingInstalled = false;
    contexts.clear();
    lastAccepted.clear();
    rateTimestamps = [];
    activeContextId = null;
    started = false;
    available = false;
  }

  async function start() {
    if (stopPromise) await stopPromise;
    if (available) {
      return {
        ok: true,
        code: 'OK',
        targetId: effectiveTargetId || null,
        frameId: effectiveFrameId || null,
        cdpSessionId: effectiveSessionId || null,
        executionContextId: activeContextId,
        bindingName,
        worldName,
      };
    }
    if (startPromise) return startPromise;
    const epoch = ++lifecycle;
    startController = new AbortController();
    const { signal } = startController;
    const checkCancelled = () => {
      if (signal.aborted || lifecycle !== epoch) throw new Error('MONITOR_START_CANCELLED');
    };
    startPromise = Promise.resolve().then(async () => {
      if (signal.aborted) return failure('MONITOR_START_CANCELLED');
      if (!cdp || typeof cdp.send !== 'function') return failure('CDP_UNAVAILABLE');

      const targetFromClient = normalizeId(cdp.targetId);
      if (!effectiveTargetId && targetFromClient) effectiveTargetId = targetFromClient;
      if (!effectiveTargetId) return failure('TARGET_UNAVAILABLE');

      subscribeCdpEvents(epoch);
      try {
        await cdp.send('Runtime.enable', {});
        checkCancelled();
        await cdp.send('Page.enable', {});
        checkCancelled();
        await cdp.send('Runtime.addBinding', { name: bindingName });
        bindingInstalled = true;
        checkCancelled();

        const addResult = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          source: detectorScript,
          worldName,
        });
        if (addResult && typeof addResult.identifier === 'string') {
          scriptIdentifier = addResult.identifier;
        }
        checkCancelled();

        if (!effectiveFrameId) {
          try {
            const tree = await cdp.send('Page.getFrameTree', {});
            const frameIdValue =
              tree &&
              tree.frameTree &&
              tree.frameTree.frame &&
              tree.frameTree.frame.id;
            if (typeof frameIdValue === 'string' && frameIdValue !== '') {
              effectiveFrameId = frameIdValue;
            }
          } catch {
            /* checked immediately below */
          }
        }
        checkCancelled();
        if (!effectiveFrameId) {
          await cleanupInstall();
          return failure('FRAME_UNAVAILABLE');
        }

        const world = await cdp.send('Page.createIsolatedWorld', {
          frameId: effectiveFrameId,
          worldName,
          grantUniveralAccess: false,
        });
        checkCancelled();
        const contextIdValue =
          world && Number.isInteger(world.executionContextId)
            ? world.executionContextId
            : world && Number.isInteger(world.contextId)
              ? world.contextId
              : 0;
        if (!Number.isInteger(contextIdValue) || contextIdValue <= 0) {
          await cleanupInstall();
          return failure('ISOLATED_WORLD_UNAVAILABLE');
        }

        registerContext(
          { id: contextIdValue, frameId: effectiveFrameId, name: worldName },
          'created',
        );
        activeContextId = contextIdValue;

        const evaluated = await evaluateInContext(contextIdValue, detectorScript, false);
        checkCancelled();
        if (evaluateFailed(evaluated)) {
          await cleanupInstall();
          return failure('SCRIPT_INSTALL_FAILED');
        }

        const synced = await syncGeneration(contextIdValue);
        checkCancelled();
        if (!synced.ok) {
          await cleanupInstall();
          return failure(synced.code);
        }

        started = true;
        available = true;
        lastError = '';
        return {
          ok: true,
          code: 'OK',
          targetId: effectiveTargetId || null,
          frameId: effectiveFrameId || null,
          cdpSessionId: effectiveSessionId || null,
          executionContextId: contextIdValue,
          bindingName,
          worldName,
        };
      } catch {
        await cleanupInstall();
        return failure(signal.aborted ? 'MONITOR_START_CANCELLED' : 'CDP_INSTALL_FAILED');
      }
    });
    try {
      return await startPromise;
    } finally {
      startPromise = null;
      startController = null;
    }
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    ++lifecycle;
    available = started = false;
    startController?.abort();
    unsubscribeCdpEvents();
    stopPromise = Promise.resolve(startPromise).then(async () => {
      await cleanupInstall();
      return { ok: true, code: 'OK' };
    });
    try {
      return await stopPromise;
    } finally {
      stopPromise = null;
    }
  }

  async function setGeneration(next) {
    if (!Number.isInteger(next) || next < 0) {
      return { ok: false, code: 'INVALID_GENERATION' };
    }
    generation = next;
    const expected = currentGeneration();
    if (!Number.isInteger(expected) || expected < 0) {
      return { ok: false, code: 'GENERATION_UNAVAILABLE' };
    }
    if (!available || !started || activeContextId === null) {
      return { ok: true, code: 'OK', synced: false, generation: expected };
    }
    const synced = await syncGeneration(activeContextId);
    if (!synced.ok) {
      return { ok: false, code: synced.code, generation: expected };
    }
    return { ok: true, code: 'OK', synced: true, generation: expected };
  }

  const monitor = {
    start,
    stop,
    setGeneration,
    handleCdpEvent,
    handleCdpMessage,
    handleBindingCalled,
    get state() {
      return stateSnapshot();
    },
    get available() {
      return available;
    },
    get started() {
      return started;
    },
    get generation() {
      return currentGeneration();
    },
    get targetId() {
      return effectiveTargetId || null;
    },
    get frameId() {
      return effectiveFrameId || null;
    },
    get cdpSessionId() {
      return effectiveSessionId || null;
    },
    get bindingName() {
      return bindingName;
    },
    get worldName() {
      return worldName;
    },
    get script() {
      return detectorScript;
    },
    get onComposerSubmitted() {
      return submitCallback;
    },
    set onComposerSubmitted(value) {
      if (value === null || value === undefined) {
        submitCallback = null;
        return;
      }
      if (typeof value !== 'function') {
        throw new TypeError('onComposerSubmitted must be a function or null');
      }
      submitCallback = value;
    },
    setOnComposerSubmitted(value) {
      if (value === null || value === undefined) {
        submitCallback = null;
        return monitor;
      }
      if (typeof value !== 'function') {
        throw new TypeError('onComposerSubmitted must be a function or null');
      }
      submitCallback = value;
      return monitor;
    },
  };

  return monitor;
}

/**
 * Convenience wrapper: create the monitor and install it immediately.
 *
 * @param {Parameters<typeof createComposerSubmissionMonitor>[0]} [options]
 */
export async function installComposerDetector(options = {}) {
  const monitor = createComposerSubmissionMonitor(options);
  const result = await monitor.start();
  return { monitor, result };
}

/* ------------------------------------------------------------------ *
 * P1-B: read-only capability probe with zero-config CDP discovery
 * ------------------------------------------------------------------ */

export const CAPABILITY_PROBE_STATES = Object.freeze({
  cdpService: Object.freeze(['ready', 'unavailable', 'error']),
  targetInstance: Object.freeze(['matched', 'ambiguous', 'missing']),
  bridgeCapsule: Object.freeze(['mounted', 'unmounted', 'unavailable']),
  composerDetector: Object.freeze(['active', 'inactive', 'unavailable']),
});

export const CAPABILITY_PROBE_FALLBACK_LAUNCH_GUIDE =
  '请使用应用自带的远程调试启动参数重启 AGY/Electron（优先使用自动分配端口），并确保调试端口只对本机开放；本探针会自动发现可用目标，无需手工指定固定端口。';

const CDP_DISCOVERY_MODULE_SPECIFIER = './cdp-discovery.mjs';
const CAPABILITY_ENDPOINT_REDACTION = '[redacted]';
const CAPABILITY_GENERIC_SUCCESS_REASONS = new Set([
  'OK',
  'SUCCESS',
  'READY',
  'CDP_READY',
  'CAPABILITY_OK',
  'CAPABILITY_READY',
]);

const CAPABILITY_SERVICE_READY_TOKENS = Object.freeze([
  'ready',
  'ok',
  'connected',
  'available',
  'discovered',
  'listening',
  'running',
  'up',
  'online',
  'found',
  'success',
  'reachable',
  'resolved',
  'healthy',
  'active',
]);
const CAPABILITY_SERVICE_UNAVAILABLE_TOKENS = Object.freeze([
  'unavailable',
  'not_found',
  'notfound',
  'missing',
  'stopped',
  'closed',
  'offline',
  'down',
  'disabled',
  'no_cdp',
  'no_service',
  'absent',
  'not_running',
  'none',
  'unreachable',
  'empty',
  'no_target',
  'no_targets',
]);
const CAPABILITY_SERVICE_ERROR_TOKENS = Object.freeze([
  'error',
  'failed',
  'failure',
  'timeout',
  'timed_out',
  'exception',
  'denied',
  'invalid',
  'refused',
  'broken',
]);
const CAPABILITY_AMBIGUOUS_TOKENS = Object.freeze([
  'ambiguous',
  'multiple',
  'multi',
  'conflict',
  'several',
  'duplicate',
  'duplicated',
]);

let cdpDiscoveryModulePromise = null;

function isCapabilityObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstCapabilityText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

function mergeDefinedCapabilityFields(target, source) {
  if (!isCapabilityObject(source)) return target;
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) target[key] = value;
  }
  return target;
}

function capabilityRedactText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\bwss?:\/\/[^\s"'<>`]+/gi, CAPABILITY_ENDPOINT_REDACTION);
}

function normalizeCapabilityToken(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function loadCdpDiscoveryModule() {
  if (cdpDiscoveryModulePromise === null) {
    cdpDiscoveryModulePromise = import(CDP_DISCOVERY_MODULE_SPECIFIER).catch(() => {
      cdpDiscoveryModulePromise = null;
      return null;
    });
  }
  return cdpDiscoveryModulePromise;
}

function resolveCapabilityPlatform(raw) {
  if (typeof raw.platform === 'string' && raw.platform.trim() !== '') {
    return raw.platform.trim();
  }
  try {
    if (typeof process !== 'undefined' && process && typeof process.platform === 'string') {
      return process.platform;
    }
  } catch {
    /* browser-like environment */
  }
  return 'unknown';
}

function resolveCapabilityCheckedAt(raw) {
  if (raw.checkedAt instanceof Date && Number.isFinite(raw.checkedAt.getTime())) {
    return raw.checkedAt.toISOString();
  }
  if (typeof raw.checkedAt === 'string' && raw.checkedAt.trim() !== '') {
    const parsed = new Date(raw.checkedAt);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
    return raw.checkedAt.trim().slice(0, 64);
  }
  if (typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt)) {
    return new Date(raw.checkedAt).toISOString();
  }
  try {
    const nowValue = typeof raw.now === 'function' ? Number(raw.now()) : Date.now();
    if (Number.isFinite(nowValue)) return new Date(nowValue).toISOString();
  } catch {
    /* fall through to the wall clock */
  }
  return new Date().toISOString();
}

async function resolveDiscoveryFunctions(raw) {
  let discover = null;
  let toPublic = null;
  let getLaunchGuide = null;
  const injectedModule = isCapabilityObject(raw.cdpDiscoveryModule)
    ? raw.cdpDiscoveryModule
    : isCapabilityObject(raw.discoveryModule)
      ? raw.discoveryModule
      : null;
  if (injectedModule) {
    if (typeof injectedModule.discoverCdpTarget === 'function') {
      discover = injectedModule.discoverCdpTarget.bind(injectedModule);
    }
    if (typeof injectedModule.toPublicCdpDiagnostics === 'function') {
      toPublic = injectedModule.toPublicCdpDiagnostics.bind(injectedModule);
    }
    if (typeof injectedModule.getCdpLaunchGuide === 'function') {
      getLaunchGuide = injectedModule.getCdpLaunchGuide.bind(injectedModule);
    }
  }
  if (typeof raw.discoverFn === 'function') discover = raw.discoverFn;
  if (toPublic === null && typeof raw.toPublicCdpDiagnostics === 'function') {
    toPublic = raw.toPublicCdpDiagnostics;
  }
  if (getLaunchGuide === null && typeof raw.getCdpLaunchGuide === 'function') {
    getLaunchGuide = raw.getCdpLaunchGuide;
  }
  if (getLaunchGuide === null && typeof raw.getLaunchGuideFn === 'function') {
    getLaunchGuide = raw.getLaunchGuideFn;
  }
  if (discover !== null) {
    return { discover, toPublic, getLaunchGuide };
  }

  const module = await loadCdpDiscoveryModule();
  if (!module || typeof module !== 'object') {
    return { discover: null, toPublic, getLaunchGuide };
  }
  return {
    discover:
      typeof module.discoverCdpTarget === 'function'
        ? module.discoverCdpTarget.bind(module)
        : null,
    toPublic:
      toPublic ||
      (typeof module.toPublicCdpDiagnostics === 'function'
        ? module.toPublicCdpDiagnostics.bind(module)
        : null),
    getLaunchGuide:
      getLaunchGuide ||
      (typeof module.getCdpLaunchGuide === 'function'
        ? module.getCdpLaunchGuide.bind(module)
        : null),
  };
}

const DISCOVERY_OPTION_KEYS = Object.freeze([
  'ports',
  'port',
  'host',
  'hosts',
  'timeoutMs',
  'timeoutSec',
  'platform',
  'targetTitle',
  'targetTitleMatcher',
  'targetUrl',
  'targetUrlPrefix',
  'titlePrefix',
  'urlPrefix',
  'matchTitle',
  'matchUrl',
  'probePath',
  'allowRemote',
  'maxPorts',
  'portRange',
  'discoverPort',
  'debugPort',
  'signal',
]);

function buildDiscoveryOptions(raw, platform) {
  const options = {};
  if (isCapabilityObject(raw.discoveryOptions)) Object.assign(options, raw.discoveryOptions);
  if (isCapabilityObject(raw.discoverOptions)) Object.assign(options, raw.discoverOptions);
  for (const key of DISCOVERY_OPTION_KEYS) {
    if (raw[key] !== undefined) options[key] = raw[key];
  }
  if (options.platform === undefined) options.platform = platform;
  return options;
}

function firstTargetArray(...candidates) {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate.filter(isCapabilityObject);
    if (isCapabilityObject(candidate)) {
      for (const key of ['items', 'list', 'targets', 'pages']) {
        if (Array.isArray(candidate[key])) return candidate[key].filter(isCapabilityObject);
      }
    }
  }
  return [];
}

function normalizeDiscoveryResult(result, publicDiagnostics) {
  const view = {};
  mergeDefinedCapabilityFields(view, publicDiagnostics);
  if (isCapabilityObject(result)) {
    for (const key of ['diagnostics', 'publicDiagnostics', 'public']) {
      if (isCapabilityObject(result[key])) mergeDefinedCapabilityFields(view, result[key]);
    }
    mergeDefinedCapabilityFields(view, result);
  }
  let targets;
  if (Array.isArray(result)) {
    targets = result.filter(isCapabilityObject);
  } else {
    targets = firstTargetArray(
      view.targets,
      view.pages,
      view.candidates,
      view.instances,
      view.results,
      view.targetList,
      view.matchedTargets,
      view.matches,
      Array.isArray(view.target) ? view.target : null,
    );
  }
  return { view, targets };
}

function normalizeServiceToken(value) {
  const token = normalizeCapabilityToken(value);
  if (token === '') return '';
  if (CAPABILITY_SERVICE_UNAVAILABLE_TOKENS.includes(token)) return 'unavailable';
  if (CAPABILITY_SERVICE_ERROR_TOKENS.includes(token)) return 'error';
  if (CAPABILITY_AMBIGUOUS_TOKENS.includes(token)) return 'ready';
  if (CAPABILITY_SERVICE_READY_TOKENS.includes(token)) return 'ready';
  return '';
}

function serviceStateFromReason(value) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  const upper = value.trim().toUpperCase();
  if (/(TIMEOUT|FAILED|FAILURE|ERROR|EXCEPTION|DENIED|INVALID|REFUSED|BROKEN)/.test(upper)) {
    return 'error';
  }
  if (
    /(UNAVAILABLE|NO_CDP|NO_SERVICE|NOT_FOUND|MISSING|NOT_RUNNING|DISABLED|OFFLINE|ABSENT|UNREACHABLE)/.test(
      upper,
    )
  ) {
    return 'unavailable';
  }
  if (/(AMBIGUOUS|MULTIPLE|CONFLICT)/.test(upper)) return 'ready';
  if (
    /(?:^|_)READY(?:_|$)|^OK$|(?:^|_)FOUND(?:_|$)|MATCHED|CONNECTED|DISCOVERED|LISTENING|SUCCESS/.test(
      upper,
    )
  ) {
    return 'ready';
  }
  return '';
}

function resolveCdpService(view, targets) {
  const candidates = [
    view.cdpService,
    view.cdpServiceState,
    view.serviceState,
    view.cdpStatus,
    view.status,
    view.state,
    typeof view.service === 'string' ? view.service : '',
    isCapabilityObject(view.cdp) ? view.cdp.service : '',
    isCapabilityObject(view.cdp) ? view.cdp.status : '',
  ];
  for (const candidate of candidates) {
    const state = normalizeServiceToken(candidate);
    if (state !== '') return state;
  }
  const reason = firstCapabilityText(
    view.reasonCode,
    view.code,
    view.errorCode,
    view.publicReasonCode,
  );
  if (reason !== '') {
    const fromReason = serviceStateFromReason(reason);
    if (fromReason !== '') return fromReason;
  }
  const flags = [
    view.cdpAvailable,
    view.cdpReachable,
    view.serviceAvailable,
    view.reachable,
    view.connected,
    view.alive,
    view.discovered,
    view.found,
    view.ok,
    view.success,
  ];
  for (const flag of flags) {
    if (flag === true) return 'ready';
  }
  for (const flag of flags) {
    if (flag === false) return 'unavailable';
  }
  if (targets.length > 0) return 'ready';
  return 'unavailable';
}

function normalizeTargetInstanceToken(value) {
  const token = normalizeCapabilityToken(value);
  if (token === '') return '';
  if (['matched', 'match', 'selected', 'found', 'resolved', 'unique', 'single', 'one', 'ready'].includes(token)) {
    return 'matched';
  }
  if (CAPABILITY_AMBIGUOUS_TOKENS.includes(token)) return 'ambiguous';
  if (
    ['missing', 'none', 'empty', 'absent', 'not_found', 'notfound', 'unavailable', 'zero'].includes(
      token,
    )
  ) {
    return 'missing';
  }
  return '';
}

function targetIdentityOf(target) {
  if (!isCapabilityObject(target)) return [];
  const values = [];
  for (const key of [
    'id',
    'targetId',
    'pageId',
    'target_id',
    'url',
    'webSocketDebuggerUrl',
    'webSocketUrl',
    'wsUrl',
  ]) {
    const value = target[key];
    if (typeof value === 'string' && value.trim() !== '') values.push(value.trim());
  }
  return values;
}

function findSelectedTarget(view, targets) {
  for (const key of ['selectedTarget', 'selected', 'target', 'match', 'best', 'chosen', 'resolvedTarget']) {
    const value = view[key];
    if (isCapabilityObject(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const wanted = value.trim();
      const found = targets.find((target) => targetIdentityOf(target).includes(wanted));
      if (found) return found;
    }
  }
  return null;
}

function resolveSingleTarget(view, targets) {
  const selected = findSelectedTarget(view, targets);
  if (selected) return selected;
  if (targets.length === 1) return targets[0];
  return null;
}

function resolveTargetInstance(view, targets) {
  const explicit = normalizeTargetInstanceToken(
    firstCapabilityText(view.targetInstance, view.targetInstanceState, view.matchState, view.targetMatch),
  );
  if (view.ambiguous === true || view.multiple === true) return 'ambiguous';
  const genericState = normalizeCapabilityToken(view.state || view.status || view.kind || view.outcome);
  if (CAPABILITY_AMBIGUOUS_TOKENS.includes(genericState)) return 'ambiguous';
  const instanceReason = firstCapabilityText(
    view.reasonCode,
    view.publicReasonCode,
    view.errorCode,
    view.code,
  );
  if (/(AMBIGUOUS|MULTIPLE|CONFLICT|SEVERAL)/i.test(instanceReason)) return 'ambiguous';
  if (targets.length > 1 || view.targetStatus === 'ambiguous' || explicit === 'ambiguous') return 'ambiguous';
  if (view.ok === false || view.targetStatus === 'invalid' || view.matched === false
    || view.verified === false || view.wsPathVerified === false) return 'missing';
  if (explicit !== '') return explicit;
  if (view.matched === true) return 'matched';
  for (const key of ['matchedTargets', 'matches']) {
    if (!Array.isArray(view[key])) continue;
    if (view[key].length === 0) return 'missing';
    if (view[key].length === 1) return 'matched';
    return 'ambiguous';
  }
  for (const key of ['matchedCount', 'matchCount']) {
    const rawValue = view[key];
    if (rawValue === undefined || rawValue === null) continue;
    const numeric = Number(rawValue);
    if (!Number.isInteger(numeric) || numeric < 0) continue;
    return numeric === 0 ? 'missing' : numeric === 1 ? 'matched' : 'ambiguous';
  }
  return view.verified === true && resolveSingleTarget(view, targets) ? 'matched' : 'missing';
}

function normalizeCapsuleToken(value) {
  if (typeof value === 'boolean') return value ? 'mounted' : 'unmounted';
  const token = normalizeCapabilityToken(value);
  if (token === '') return '';
  if (
    ['mounted', 'present', 'ready', 'ok', 'true', 'yes', 'attached', 'installed', 'active'].includes(token)
  ) {
    return 'mounted';
  }
  if (
    ['unmounted', 'absent', 'missing', 'false', 'no', 'not_mounted', 'detached', 'not_installed', 'none', 'inactive'].includes(
      token,
    )
  ) {
    return 'unmounted';
  }
  if (['unavailable', 'unknown', 'error', 'failed', 'unsupported', 'unverified'].includes(token)) {
    return 'unavailable';
  }
  return '';
}

function normalizeDetectorToken(value) {
  if (typeof value === 'boolean') return value ? 'active' : 'inactive';
  const token = normalizeCapabilityToken(value);
  if (token === '') return '';
  if (
    ['active', 'present', 'installed', 'running', 'enabled', 'ready', 'true', 'yes', 'on', 'attached'].includes(token)
  ) {
    return 'active';
  }
  if (
    ['inactive', 'absent', 'missing', 'stopped', 'disabled', 'false', 'no', 'not_installed', 'not_running', 'off', 'detached', 'none'].includes(
      token,
    )
  ) {
    return 'inactive';
  }
  if (['unavailable', 'unknown', 'error', 'failed', 'unsupported', 'unverified'].includes(token)) {
    return 'unavailable';
  }
  return '';
}

function pickCapabilityState(sources, keys, normalizer) {
  for (const source of sources) {
    if (!isCapabilityObject(source)) continue;
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
      const value = source[key];
      if (value === undefined || value === null) continue;
      const state = normalizer(value);
      if (state !== '') return state;
      if (isCapabilityObject(value)) {
        for (const nestedKey of ['state', 'status', 'mounted', 'active', 'installed']) {
          const nestedState = normalizer(value[nestedKey]);
          if (nestedState !== '') return nestedState;
        }
      }
    }
  }
  return '';
}

const CAPSULE_STATE_KEYS = Object.freeze([
  'bridgeCapsule',
  'bridgeCapsuleState',
  'capsuleState',
  'capsule',
  'bridgeCapsuleMounted',
  'capsuleMounted',
  'bridgeCapsulePresent',
]);

const DETECTOR_STATE_KEYS = Object.freeze([
  'composerDetector',
  'composerDetectorState',
  'detectorState',
  'detector',
  'composerDetectorActive',
  'composerDetectorInstalled',
  'detectorInstalled',
  'composerProbeActive',
]);

function capabilitySources(pageProbe, view, target) {
  const sources = [];
  if (isCapabilityObject(pageProbe)) sources.push(pageProbe);
  if (isCapabilityObject(view)) {
    sources.push(view);
    if (isCapabilityObject(view.capabilities)) sources.push(view.capabilities);
    if (isCapabilityObject(view.capability)) sources.push(view.capability);
    if (isCapabilityObject(view.probe)) sources.push(view.probe);
    if (isCapabilityObject(view.cdp)) sources.push(view.cdp);
  }
  if (isCapabilityObject(target)) sources.push(target);
  return sources;
}

function resolveCapsuleState(sources) {
  return pickCapabilityState(sources, CAPSULE_STATE_KEYS, normalizeCapsuleToken) || 'unavailable';
}

function resolveDetectorState(sources) {
  return pickCapabilityState(sources, DETECTOR_STATE_KEYS, normalizeDetectorToken) || 'unavailable';
}

function deriveCapabilityReason(states) {
  if (states.cdpService === 'unavailable') return 'CDP_SERVICE_UNAVAILABLE';
  if (states.cdpService === 'error') return 'CDP_DISCOVERY_FAILED';
  if (states.targetInstance === 'ambiguous') return 'CDP_TARGET_AMBIGUOUS';
  if (states.targetInstance === 'missing') return 'CDP_TARGET_MISSING';
  if (states.bridgeCapsule === 'unmounted') return 'BRIDGE_CAPSULE_UNMOUNTED';
  if (states.bridgeCapsule === 'unavailable') return 'BRIDGE_CAPSULE_UNAVAILABLE';
  if (states.composerDetector === 'inactive') return 'COMPOSER_DETECTOR_INACTIVE';
  if (states.composerDetector === 'unavailable') return 'COMPOSER_DETECTOR_UNAVAILABLE';
  return 'OK';
}

function publicCapabilityGuideText(value, depth = 0) {
  if (value === null || value === undefined || depth > 4) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => publicCapabilityGuideText(item, depth + 1))
      .filter((item) => item !== '')
      .join('\n');
  }
  if (isCapabilityObject(value)) {
    for (const key of ['guide', 'text', 'message', 'summary', 'steps', 'instructions', 'commands', 'detail', 'reason']) {
      if (value[key] !== undefined) {
        const text = publicCapabilityGuideText(value[key], depth + 1);
        if (text !== '') return text;
      }
    }
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return '';
}

function finalizeCapabilityProbe(states, explicitReasonCode, launchGuideValue, checkedAt) {
  const safe = isCapabilityObject(states) ? states : {};
  const normalizedStates = {
    cdpService: CAPABILITY_PROBE_STATES.cdpService.includes(safe.cdpService)
      ? safe.cdpService
      : 'error',
    targetInstance: CAPABILITY_PROBE_STATES.targetInstance.includes(safe.targetInstance)
      ? safe.targetInstance
      : 'missing',
    bridgeCapsule: CAPABILITY_PROBE_STATES.bridgeCapsule.includes(safe.bridgeCapsule)
      ? safe.bridgeCapsule
      : 'unavailable',
    composerDetector: CAPABILITY_PROBE_STATES.composerDetector.includes(safe.composerDetector)
      ? safe.composerDetector
      : 'unavailable',
  };
  const derived = deriveCapabilityReason(normalizedStates);
  const explicit = typeof explicitReasonCode === 'string' ? explicitReasonCode.trim() : '';
  let reasonCode = derived;
  if (explicit !== '') {
    const upper = explicit.toUpperCase();
    if (!(CAPABILITY_GENERIC_SUCCESS_REASONS.has(upper) && derived !== 'OK')) {
      reasonCode = explicit;
    }
  }
  let guide = publicCapabilityGuideText(launchGuideValue);
  if (guide === '') guide = CAPABILITY_PROBE_FALLBACK_LAUNCH_GUIDE;
  return {
    cdpService: normalizedStates.cdpService,
    targetInstance: normalizedStates.targetInstance,
    bridgeCapsule: normalizedStates.bridgeCapsule,
    composerDetector: normalizedStates.composerDetector,
    reasonCode: capabilityRedactText(reasonCode).slice(0, 160),
    checkedAt,
    launchGuide: capabilityRedactText(guide).slice(0, 8000),
  };
}

function readCapabilityLaunchGuide(raw, result, discovery, platform) {
  let value = raw.launchGuide;
  if (
    (value === undefined || value === null) &&
    discovery &&
    typeof discovery.getLaunchGuide === 'function'
  ) {
    try {
      value = discovery.getLaunchGuide(platform);
    } catch {
      value = undefined;
    }
  }
  if ((value === undefined || value === null) && isCapabilityObject(result)) {
    value = result.launchGuide;
  }
  if (value === undefined || value === null) value = CAPABILITY_PROBE_FALLBACK_LAUNCH_GUIDE;
  return value;
}

function pickCapabilityClient(raw, view, target) {
  const candidates = [
    raw.cdp,
    raw.cdpClient,
    raw.client,
    view.cdp,
    view.cdpClient,
    view.client,
    target && target.cdp,
  ];
  for (const candidate of candidates) {
    if (isCapabilityObject(candidate) && typeof candidate.send === 'function') return candidate;
  }
  return null;
}

export async function evaluateCapabilitiesThroughClient(client) {
  if (!client || typeof client.send !== 'function') return null;
  try {
    const evaluated = await client.send('Runtime.evaluate', {
      ...(client.composerContextId ? { contextId: client.composerContextId } : {}),
      expression: `(function () { try { var d = document; var mounted = !!(d && typeof d.querySelector === 'function' && d.querySelector('[data-dsh-bridge-capsule]')); var flag = ${JSON.stringify(COMPOSER_SCRIPT_FLAG)}; var detector = !!(globalThis && globalThis[flag]); return JSON.stringify({ bridgeCapsule: mounted, composerDetector: detector }); } catch (err) { return ''; } })()`,
      returnByValue: true,
      awaitPromise: false,
    });
    const value = evaluated && evaluated.result && evaluated.result.value;
    if (typeof value !== 'string' || value === '') return null;
    const parsed = JSON.parse(value);
    if (!isCapabilityObject(parsed)) return null;
    if ('composerContextId' in client && !client.composerContextId) parsed.composerDetector = false;
    return parsed;
  } catch {
    return null;
  }
}

async function runCapabilityPageProbe(raw, view, target, platform) {
  if (typeof raw.probeTarget === 'function' && target) {
    try {
      const probed = await raw.probeTarget(target, {
        platform,
        targetId: targetIdentityOf(target)[0] || null,
      });
      if (isCapabilityObject(probed)) return probed;
    } catch {
      /* fall through to an attached CDP client, if any */
    }
  }
  const client = pickCapabilityClient(raw, view, target);
  if (!client) return null;
  return evaluateCapabilitiesThroughClient(client);
}

/**
 * Read-only capability probe. It discovers a CDP target with
 * `discoverCdpTarget` from `cdp-discovery.mjs` (or the injected
 * `discoverFn`) and returns four independent, sanitized states:
 *
 *   cdpService:       ready | unavailable | error
 *   targetInstance:   matched | ambiguous | missing
 *   bridgeCapsule:    mounted | unmounted | unavailable
 *   composerDetector: active | inactive | unavailable
 *
 * Capability states come from read-only page evaluation (injected
 * `probeTarget` or a CDP client's `Runtime.evaluate`) or from fields already
 * present in the discovery result. No raw debugger endpoint, target URL or
 * page content is ever returned; the launch guide is redacted as well.
 *
 * @param {{
 *   discoverFn?: Function,
 *   cdpDiscoveryModule?: object,
 *   discoveryOptions?: object,
 *   discoverOptions?: object,
 *   probeTarget?: (target: any, context?: object) => any,
 *   cdp?: { send?: Function },
 *   toPublicCdpDiagnostics?: Function,
 *   getCdpLaunchGuide?: Function,
 *   launchGuide?: string|object,
 *   platform?: string,
 *   checkedAt?: string|number|Date,
 *   now?: Function,
 * }} [options]
 */
export async function probeBridgeCapsuleCapability(options = {}) {
  const raw = isCapabilityObject(options) ? options : {};
  const checkedAt = resolveCapabilityCheckedAt(raw);
  const platform = resolveCapabilityPlatform(raw);

  let discovery;
  try {
    discovery = await resolveDiscoveryFunctions(raw);
  } catch {
    discovery = { discover: null, toPublic: null, getLaunchGuide: null };
  }
  if (!discovery || typeof discovery.discover !== 'function') {
    return finalizeCapabilityProbe(
      {
        cdpService: 'unavailable',
        targetInstance: 'missing',
        bridgeCapsule: 'unavailable',
        composerDetector: 'unavailable',
      },
      'CDP_DISCOVERY_UNAVAILABLE',
      readCapabilityLaunchGuide(raw, null, discovery, platform),
      checkedAt,
    );
  }

  let result;
  try {
    result = await discovery.discover(buildDiscoveryOptions(raw, platform));
  } catch {
    return finalizeCapabilityProbe(
      {
        cdpService: 'error',
        targetInstance: 'missing',
        bridgeCapsule: 'unavailable',
        composerDetector: 'unavailable',
      },
      'CDP_DISCOVERY_FAILED',
      readCapabilityLaunchGuide(raw, null, discovery, platform),
      checkedAt,
    );
  }

  let publicDiagnostics = null;
  if (typeof discovery.toPublic === 'function') {
    try {
      publicDiagnostics = discovery.toPublic(result);
    } catch {
      publicDiagnostics = null;
    }
  }
  const { view, targets } = normalizeDiscoveryResult(
    result,
    isCapabilityObject(publicDiagnostics) ? publicDiagnostics : null,
  );
  const cdpService = resolveCdpService(view, targets);
  const targetInstance = cdpService === 'ready' ? resolveTargetInstance(view, targets) : 'missing';
  const singleTarget = resolveSingleTarget(view, targets);

  let pageProbe = null;
  if (cdpService === 'ready' && targetInstance === 'matched') {
    pageProbe = await runCapabilityPageProbe(raw, view, singleTarget, platform);
  }
  const sources = capabilitySources(pageProbe, view, singleTarget);
  let bridgeCapsule = resolveCapsuleState(sources);
  let composerDetector = resolveDetectorState(sources);
  if (cdpService !== 'ready' || targetInstance !== 'matched') {
    bridgeCapsule = 'unavailable';
    composerDetector = 'unavailable';
  }

  const explicitReason = firstCapabilityText(
    view.reasonCode,
    view.publicReasonCode,
    view.errorCode,
    view.code,
  );
  return finalizeCapabilityProbe(
    { cdpService, targetInstance, bridgeCapsule, composerDetector },
    explicitReason,
    readCapabilityLaunchGuide(raw, result, discovery, platform),
    checkedAt,
  );
}

export { createComposerWaitRegistry } from './bridge-capsule.mjs';

export default createComposerSubmissionMonitor;
