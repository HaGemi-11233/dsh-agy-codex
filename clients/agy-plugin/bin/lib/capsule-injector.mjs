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
    if (typeof binding !== 'function') return;
    var generation = Number(g.__dshBridgeComposerGeneration);
    if (!isFinite(generation) || generation < 0) generation = 0;
    generation = Math.floor(generation);
    try { binding({ type: 'composer_submitted', generation: generation }); } catch (err) {}
  }
  function onKeyDown(event) { try { if (validSignal('keydown', event)) emit(); } catch (err) {} }
  function onClick(event) { try { if (validSignal('click', event)) emit(); } catch (err) {} }
  function onCompositionStart() { composing = true; }
  function onCompositionEnd() { composing = false; }
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('click', onClick, true);
  doc.addEventListener('compositionstart', onCompositionStart, true);
  doc.addEventListener('compositionend', onCompositionEnd, true);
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
 *   sessionId?: string,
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
  let effectiveSessionId =
    normalizeId(raw.sessionId) || normalizeId(cdp && cdp.sessionId);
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
      sessionId: effectiveSessionId || null,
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
      sessionId: effectiveSessionId || null,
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

    const metaSession = normalizeId(details.sessionId);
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
      sessionId: metaSession || effectiveSessionId || null,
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

  function subscribeCdpEvents() {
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
    activeContextId = null;
    started = false;
    available = false;
  }

  async function start() {
    if (available) {
      return {
        ok: true,
        code: 'OK',
        targetId: effectiveTargetId || null,
        frameId: effectiveFrameId || null,
        sessionId: effectiveSessionId || null,
        executionContextId: activeContextId,
        bindingName,
        worldName,
      };
    }
    if (startPromise) return startPromise;
    startPromise = (async () => {
      if (!cdp || typeof cdp.send !== 'function') return failure('CDP_UNAVAILABLE');

      const targetFromClient = normalizeId(cdp.targetId);
      if (!effectiveTargetId && targetFromClient) effectiveTargetId = targetFromClient;
      if (!effectiveTargetId) return failure('TARGET_UNAVAILABLE');

      subscribeCdpEvents();
      try {
        await cdp.send('Runtime.enable', {});
        await cdp.send('Page.enable', {});
        await cdp.send('Runtime.addBinding', { name: bindingName });
        bindingInstalled = true;

        const addResult = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          source: detectorScript,
          worldName,
        });
        if (addResult && typeof addResult.identifier === 'string') {
          scriptIdentifier = addResult.identifier;
        }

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
        if (!effectiveFrameId) {
          await cleanupInstall();
          return failure('FRAME_UNAVAILABLE');
        }

        const world = await cdp.send('Page.createIsolatedWorld', {
          frameId: effectiveFrameId,
          worldName,
          grantUniveralAccess: false,
        });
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
        if (evaluateFailed(evaluated)) {
          await cleanupInstall();
          return failure('SCRIPT_INSTALL_FAILED');
        }

        const synced = await syncGeneration(contextIdValue);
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
          sessionId: effectiveSessionId || null,
          executionContextId: contextIdValue,
          bindingName,
          worldName,
        };
      } catch {
        await cleanupInstall();
        return failure('CDP_INSTALL_FAILED');
      }
    })();
    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function stop() {
    if (
      !started &&
      !available &&
      scriptIdentifier === null &&
      !bindingInstalled &&
      unsubscribers.length === 0
    ) {
      return { ok: true, code: 'OK' };
    }
    await cleanupInstall();
    return { ok: true, code: 'OK' };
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
    get sessionId() {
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

export default createComposerSubmissionMonitor;
