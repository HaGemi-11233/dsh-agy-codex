/**
 * Batch D (scheme A) Wave 2 - Chunk B acceptance tests.
 *
 * Covers D-3 track B bottom-bar capsule and the safe CDP user-send detector:
 *   - open Shadow DOM host anchored as `:scope > [data-dsh-bridge-capsule]`,
 *     with native send/model controls and `[data-agy-capsule-main]` untouched;
 *   - MutationObserver ignores own + main-capsule subtrees and coalesces;
 *   - three-tier width retreat with 12px hysteresis driven by real pixels;
 *   - 30s / three consecutive mount failures open the circuit and stop retry;
 *   - `[data-cascade-id]` changes bump bindingGeneration immediately;
 *   - draft prefill requires idle target, empty input, no IME, then read-back,
 *     and never submits or clicks;
 *   - page detector rejects IME, Shift+Enter, empty drafts, disabled send,
 *     synthesized events and iframes;
 *   - Node monitor validates target/frame/context/binding/generation, dedupes
 *     and rate-limits, and degrades when CDP is unavailable;
 *   - the detector script contains none of the forbidden sensitive literals.
 *
 * No file state is written outside os.tmpdir(); no child process and no
 * network call is used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  CAPSULE_ANCHOR_SELECTOR,
  CAPSULE_CIRCUIT_FAILURE_LIMIT,
  CAPSULE_CIRCUIT_WINDOW_MS,
  CAPSULE_FULL_MIN_PX,
  CAPSULE_HOST_ATTRIBUTE,
  CAPSULE_HOST_SELECTOR,
  CAPSULE_HYSTERESIS_PX,
  CAPSULE_ICON_MIN_PX,
  CAPSULE_MAIN_ATTRIBUTE,
  CAPSULE_TIER_ATTRIBUTE,
  CAPSULE_TIERS,
  DRAFT_PREFILL_CODES,
  createBridgeCapsuleRuntime,
  measureAvailableWidth,
  prefillComposerDraft,
  resolveCapsuleTier,
  shouldIgnoreCapsuleMutation,
} from '../clients/agy-plugin/bin/lib/bridge-capsule.mjs';
import {
  COMPOSER_BINDING_NAME,
  COMPOSER_DETECTOR_SCRIPT,
  COMPOSER_GENERATION_VARIABLE,
  COMPOSER_SCRIPT_FLAG,
  COMPOSER_SUBMITTED_TYPE,
  COMPOSER_WORLD_NAME,
  buildComposerDetectorScript,
  createComposerSubmissionMonitor,
} from '../clients/agy-plugin/bin/lib/capsule-injector.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const BRIDGE_CAPSULE_PATH = path.join(
  REPO_ROOT,
  'clients',
  'agy-plugin',
  'bin',
  'lib',
  'bridge-capsule.mjs',
);
const CAPSULE_INJECTOR_PATH = path.join(
  REPO_ROOT,
  'clients',
  'agy-plugin',
  'bin',
  'lib',
  'capsule-injector.mjs',
);

/* ------------------------------------------------------------------ *
 * Minimal fake DOM
 * ------------------------------------------------------------------ */

function matchesSimpleSelector(element, selector) {
  const value = String(selector || '').trim();
  if (value === '') return false;
  if (value === ':disabled') return element.disabled === true;
  if (value.startsWith('[')) {
    const match = /^\[([^\]=\*^$~|]+)(?:(\*?=)"([^"]*)")?\]$/.exec(value);
    if (!match) return false;
    const attribute = match[1].trim();
    if (!element.hasAttribute(attribute)) return false;
    if (match[2] === undefined) return true;
    const actual = element.getAttribute(attribute) ?? '';
    return match[2] === '*=' ? actual.includes(match[3]) : actual === match[3];
  }
  if (value.startsWith('.')) {
    return (element.getAttribute('class') || '').split(/\s+/).includes(value.slice(1));
  }
  if (value.startsWith('#')) return element.getAttribute('id') === value.slice(1);
  return element.tagName.toLowerCase() === value.toLowerCase();
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.nodeName = this.tagName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.childNodes = this.children;
    this.attributes = new Map();
    this.style = {};
    this.listeners = new Map();
    this.shadowRoot = null;
    this.hidden = false;
    this.disabled = false;
    this.readOnly = false;
    this.value = '';
    this.isContentEditable = false;
    this._textContent = '';
    this.clientWidth = 0;
    this.offsetWidth = 0;
    this._rectWidth = null;
    this.clickCount = 0;
    this.dispatchCount = 0;
  }

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value));
  }

  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(String(name));
  }

  removeAttribute(name) {
    this.attributes.delete(String(name));
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index < 0) return child;
    this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  get firstChild() {
    return this.children[0] || null;
  }

  contains(node) {
    let current = node || null;
    while (current) {
      if (current === this) return true;
      current = current.parentNode || current.host || null;
    }
    return false;
  }

  matches(selector) {
    return matchesSimpleSelector(this, selector);
  }

  closest(selector) {
    let current = this;
    while (current) {
      if (current.nodeType === 1 && matchesSimpleSelector(current, selector)) return current;
      current = current.parentNode || current.host || null;
    }
    return null;
  }

  querySelector(selector) {
    if (selector === CAPSULE_HOST_SELECTOR) {
      return this.children.find((child) => child.hasAttribute(CAPSULE_HOST_ATTRIBUTE)) || null;
    }
    for (const child of this.children) {
      if (matchesSimpleSelector(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector) {
    if (selector === CAPSULE_HOST_SELECTOR) {
      return this.children.filter((child) => child.hasAttribute(CAPSULE_HOST_ATTRIBUTE));
    }
    const results = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSimpleSelector(child, selector)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  attachShadow() {
    if (this.shadowRoot) throw new Error('shadow root already attached');
    this.shadowRoot = new FakeShadowRoot(this);
    return this.shadowRoot;
  }

  addEventListener(type, listener, capture = false) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ listener, capture: capture === true });
  }

  removeEventListener(type, listener, capture = false) {
    const list = this.listeners.get(type) || [];
    const index = list.findIndex(
      (entry) => entry.listener === listener && entry.capture === (capture === true),
    );
    if (index >= 0) list.splice(index, 1);
  }

  dispatchEvent() {
    this.dispatchCount += 1;
    return true;
  }

  click() {
    this.clickCount += 1;
  }

  getBoundingClientRect() {
    const width =
      this._rectWidth !== null
        ? this._rectWidth
        : this.clientWidth > 0
          ? this.clientWidth
          : this.offsetWidth;
    return { width, height: 20, left: 0, top: 0, right: width, bottom: 20 };
  }

  set textContent(value) {
    this._textContent = String(value);
    for (const child of this.children) child.parentNode = null;
    this.children.length = 0;
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return `${this._textContent}${this.children.map((child) => child.textContent).join('')}`;
  }
}

class FakeShadowRoot extends FakeElement {
  constructor(host) {
    super('#shadow-root', host.ownerDocument);
    this.nodeType = 11;
    this.host = host;
    this.mode = 'open';
  }
}

class FakeDocument {
  constructor() {
    this.nodeType = 9;
    this._selectorMap = new Map();
    this.listeners = new Map();
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  registerSelector(selector, element) {
    this._selectorMap.set(selector, element);
    return this;
  }

  querySelector(selector) {
    if (this._selectorMap.has(selector)) return this._selectorMap.get(selector);
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector) {
    if (this._selectorMap.has(selector)) {
      const value = this._selectorMap.get(selector);
      return value ? [value] : [];
    }
    return this.documentElement.querySelectorAll(selector);
  }

  addEventListener(type, listener, capture = false) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ listener, capture: capture === true });
  }

  removeEventListener(type, listener, capture = false) {
    const list = this.listeners.get(type) || [];
    const index = list.findIndex(
      (entry) => entry.listener === listener && entry.capture === (capture === true),
    );
    if (index >= 0) list.splice(index, 1);
  }

  dispatchEvent() {
    return true;
  }

  fire(type, event) {
    for (const entry of [...(this.listeners.get(type) || [])]) {
      entry.listener(event);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Fake observers and frame queue
 * ------------------------------------------------------------------ */

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.observed = [];
    this.disconnected = false;
    FakeMutationObserver.instances.push(this);
  }

  observe(target, options) {
    this.observed.push({ target, options });
  }

  disconnect() {
    this.disconnected = true;
  }

  emit(records) {
    this.callback(records, this);
  }
}
FakeMutationObserver.instances = [];

class FakeResizeObserver {
  constructor(callback) {
    this.callback = callback;
    this.targets = new Set();
    this.disconnected = false;
    FakeResizeObserver.instances.push(this);
  }

  observe(target) {
    this.targets.add(target);
  }

  unobserve(target) {
    this.targets.delete(target);
  }

  disconnect() {
    this.disconnected = true;
    this.targets.clear();
  }

  trigger() {
    this.callback([], this);
  }
}
FakeResizeObserver.instances = [];

function createFrameQueue() {
  let nextHandle = 0;
  const pending = new Map();
  let calls = 0;
  return {
    requestAnimationFrame(callback) {
      calls += 1;
      const handle = (nextHandle += 1);
      pending.set(handle, callback);
      return handle;
    },
    cancelAnimationFrame(handle) {
      pending.delete(handle);
    },
    flush() {
      const entries = Array.from(pending.entries());
      pending.clear();
      for (const [, callback] of entries) callback(16);
      return entries.length;
    },
    get size() {
      return pending.size;
    },
    get calls() {
      return calls;
    },
  };
}

function setWidth(element, width) {
  element.clientWidth = width;
  element.offsetWidth = width;
  element._rectWidth = width;
}

function snapshotElement(element) {
  return {
    attributes: Array.from(element.attributes.entries()),
    style: { ...element.style },
    text: element.textContent,
    childCount: element.children.length,
  };
}

/* ------------------------------------------------------------------ *
 * Capsule fixture
 * ------------------------------------------------------------------ */

function createCapsuleFixture(options = {}) {
  FakeMutationObserver.instances.length = 0;
  FakeResizeObserver.instances.length = 0;

  const doc = new FakeDocument();
  const win = {
    document: doc,
    getComputedStyle: () => ({ paddingLeft: '0px', paddingRight: '0px' }),
  };
  const frames = createFrameQueue();
  const events = { tier: [], fallback: [], rebind: [], circuit: [] };
  let now = 0;

  const composer = doc.createElement('div');
  composer.setAttribute('class', 'agy-composer');
  composer.setAttribute('data-cascade-id', options.cascadeId ?? 'session-A');
  doc.body.appendChild(composer);

  const footer = doc.createElement('div');
  footer.setAttribute('class', 'agy-composer-footer');
  composer.appendChild(footer);

  const anchor = doc.createElement('div');
  anchor.setAttribute('class', 'composer-tools');
  footer.appendChild(anchor);

  const nativeSend = doc.createElement('button');
  nativeSend.setAttribute('data-native-send', '');
  nativeSend.setAttribute('aria-label', '发送');
  setWidth(nativeSend, options.nativeSendWidth ?? 64);
  anchor.appendChild(nativeSend);

  const nativeModel = doc.createElement('button');
  nativeModel.setAttribute('data-native-model', '');
  setWidth(nativeModel, options.nativeModelWidth ?? 52);
  anchor.appendChild(nativeModel);

  const mainCapsule = doc.createElement('div');
  mainCapsule.setAttribute(CAPSULE_MAIN_ATTRIBUTE, '');
  mainCapsule.style.color = 'rgb(1, 2, 3)';
  mainCapsule.textContent = 'main';
  setWidth(mainCapsule, options.mainWidth ?? 70);
  anchor.appendChild(mainCapsule);

  const mainChild = doc.createElement('span');
  mainChild.setAttribute('data-main-child', '');
  mainChild.textContent = 'child';
  mainCapsule.appendChild(mainChild);

  setWidth(anchor, options.anchorWidth ?? 420);
  doc.registerSelector(CAPSULE_ANCHOR_SELECTOR, anchor);

  const runtime = createBridgeCapsuleRuntime({
    document: doc,
    window: win,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame: frames.requestAnimationFrame,
    cancelAnimationFrame: frames.cancelAnimationFrame,
    now: () => now,
    anchor,
    onTierChange: (event) => events.tier.push(event),
    onFallback: (event) => events.fallback.push(event),
    onTargetSessionRebind: (event) => events.rebind.push(event),
    onCircuitOpen: (event) => events.circuit.push(event),
  });

  return {
    doc,
    win,
    frames,
    runtime,
    events,
    composer,
    footer,
    anchor,
    nativeSend,
    nativeModel,
    mainCapsule,
    mainChild,
    setNow(value) {
      now = value;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Fake CDP client for the Node monitor
 * ------------------------------------------------------------------ */

function createFakeCdp(options = {}) {
  const {
    targetId = 'target-1',
    frameId = 'frame-1',
    treeFrameId = frameId,
    contextId = 7001,
    failMethods = [],
    responses = {},
  } = options;
  const calls = [];
  const listeners = new Map();
  const failureSet = new Set(failMethods);
  const defaultResponses = {
    'Runtime.enable': {},
    'Page.enable': {},
    'Runtime.addBinding': {},
    'Page.addScriptToEvaluateOnNewDocument': { identifier: 'script-1' },
    'Page.getFrameTree': { frameTree: { frame: { id: treeFrameId } } },
    'Page.createIsolatedWorld': { executionContextId: contextId },
    'Runtime.evaluate': { result: { type: 'undefined' } },
    'Page.removeScriptToEvaluateOnNewDocument': {},
    'Runtime.removeBinding': {},
    ...responses,
  };

  const cdp = {
    calls,
    listeners,
    async send(method, params) {
      calls.push({ method, params });
      if (failureSet.has(method)) throw new Error('injected cdp failure');
      return defaultResponses[method] ?? {};
    },
    on(method, listener) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(listener);
      return () => {
        const list = listeners.get(method) || [];
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    emit(method, params, meta) {
      for (const listener of [...(listeners.get(method) || [])]) {
        listener(params, meta);
      }
    },
  };
  if (targetId !== null) cdp.targetId = targetId;
  if (frameId !== null) cdp.frameId = frameId;
  return cdp;
}

function composerPayload(generation = 0, extra = null, asArray = true) {
  const payload = { type: COMPOSER_SUBMITTED_TYPE, generation, ...(extra || {}) };
  return JSON.stringify(asArray ? [payload] : payload);
}

/* ------------------------------------------------------------------ *
 * Page harness (isolated-world detector script in a VM)
 * ------------------------------------------------------------------ */

function createPageHarness(options = {}) {
  const doc = new FakeDocument();
  const composer = doc.createElement('div');
  composer.setAttribute('class', 'agy-composer');
  doc.body.appendChild(composer);

  const input = doc.createElement('textarea');
  input.setAttribute('data-agy-composer-input', '');
  input.value = options.draft ?? 'hello';
  composer.appendChild(input);

  const footer = doc.createElement('div');
  footer.setAttribute('class', 'agy-composer-footer');
  composer.appendChild(footer);

  const send = doc.createElement('button');
  send.setAttribute('data-agy-send', '');
  send.disabled = options.disabled === true;
  footer.appendChild(send);

  const outside = doc.createElement('div');
  doc.body.appendChild(outside);

  const selectorMap = {
    '.agy-composer': composer,
    '.agy-composer-footer': footer,
    '[data-agy-composer]': null,
    '[data-agy-composer-input]': input,
    textarea: input,
    '[contenteditable="true"]': null,
    '[role="textbox"]': null,
    '[data-agy-send]': send,
    '.agy-composer-send': null,
    'button[type="submit"]': null,
    'button[aria-label*="Send"]': null,
    'button[aria-label*="发送"]': null,
  };
  for (const [selector, element] of Object.entries(selectorMap)) {
    doc.registerSelector(selector, element);
  }

  const calls = [];
  const sandbox = { document: doc };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = options.iframe === true ? {} : sandbox;
  sandbox.__dshBridgeComposerSubmitted = (payload) => calls.push(payload);
  sandbox.__dshBridgeComposerGeneration = options.generation ?? 5;

  vm.createContext(sandbox);
  vm.runInContext(buildComposerDetectorScript(), sandbox);
  return { doc, composer, footer, input, send, outside, calls, sandbox };
}

function pageKeyEvent(target, overrides = {}) {
  return {
    type: 'keydown',
    isTrusted: true,
    key: 'Enter',
    keyCode: 13,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
    target,
    ...overrides,
  };
}

function pageClickEvent(target, overrides = {}) {
  return { type: 'click', isTrusted: true, target, ...overrides };
}

/* ------------------------------------------------------------------ *
 * Shadow DOM isolation
 * ------------------------------------------------------------------ */

test('Shadow DOM 隔离：独立宿主锚定、open shadow、原生控件与主胶囊不被触碰', () => {
  const fixture = createCapsuleFixture();
  const { runtime, anchor, nativeSend, nativeModel, mainCapsule, mainChild, win } = fixture;
  const nativeSendBefore = snapshotElement(nativeSend);
  const nativeModelBefore = snapshotElement(nativeModel);
  const mainBefore = snapshotElement(mainCapsule);
  const mainChildBefore = snapshotElement(mainChild);

  runtime.start();

  const host = runtime.getHost();
  assert.ok(host, 'capsule host must be mounted');
  assert.equal(host.parentNode, anchor);
  assert.equal(host.hasAttribute(CAPSULE_HOST_ATTRIBUTE), true);
  assert.equal(anchor.querySelector(CAPSULE_HOST_SELECTOR), host);
  assert.equal(
    anchor.children.filter((child) => child.hasAttribute(CAPSULE_HOST_ATTRIBUTE)).length,
    1,
    'exactly one host node',
  );
  assert.ok(host.shadowRoot, 'host must own a shadow root');
  assert.equal(host.shadowRoot.mode, 'open');
  assert.equal(host === mainCapsule, false);
  assert.equal(mainCapsule.contains(host), false);
  assert.equal(win.__dshBridgeCapsuleRuntime, runtime);
  assert.equal(runtime.getTier(), 'full');
  assert.equal(host.getAttribute(CAPSULE_TIER_ATTRIBUTE), 'full');

  const root = host.shadowRoot.querySelector('[data-dsh-capsule-root]');
  assert.ok(root);
  assert.ok(root.querySelector('[data-capsule-icon]'));
  const scene = root.querySelector('[data-capsule-scene]');
  const status = root.querySelector('[data-capsule-status]');
  assert.ok(scene);
  assert.ok(status);
  assert.equal(scene.hidden, false);
  assert.equal(status.hidden, false);
  assert.equal(host.shadowRoot.contains(nativeSend), false);
  assert.equal(host.shadowRoot.contains(nativeModel), false);
  assert.equal(host.shadowRoot.contains(mainCapsule), false);

  assert.deepEqual(snapshotElement(nativeSend), nativeSendBefore);
  assert.deepEqual(snapshotElement(nativeModel), nativeModelBefore);
  assert.deepEqual(snapshotElement(mainCapsule), mainBefore);
  assert.deepEqual(snapshotElement(mainChild), mainChildBefore);
  assert.deepEqual(
    CAPSULE_TIERS,
    ['full', 'icon', 'hidden'],
    'tier surface is fixed',
  );
  assert.equal(CAPSULE_HOST_ATTRIBUTE, 'data-dsh-bridge-capsule');
  assert.equal(CAPSULE_ANCHOR_SELECTOR, '.agy-composer-footer > div:first-child');

  runtime.stop();
  assert.equal(host.parentNode, null);
  assert.equal(win.__dshBridgeCapsuleRuntime, undefined);
});

/* ------------------------------------------------------------------ *
 * MutationObserver filtering and rAF coalescing
 * ------------------------------------------------------------------ */

test('MutationObserver：忽略自身与主胶囊子树变更，并以 rAF 合并', () => {
  const fixture = createCapsuleFixture();
  const { runtime, doc, frames, anchor, mainCapsule, mainChild } = fixture;
  runtime.start();
  assert.equal(FakeMutationObserver.instances.length, 1);
  const observer = FakeMutationObserver.instances[0];
  const host = runtime.getHost();
  const root = host.shadowRoot.querySelector('[data-dsh-capsule-root]');

  observer.emit([
    { type: 'childList', target: host, addedNodes: [doc.createElement('span')], removedNodes: [] },
    { type: 'attributes', attributeName: CAPSULE_TIER_ATTRIBUTE, target: root },
    {
      type: 'childList',
      target: mainCapsule,
      addedNodes: [doc.createElement('span')],
      removedNodes: [],
    },
    { type: 'childList', target: mainChild, addedNodes: [], removedNodes: [] },
    { type: 'childList', target: anchor, addedNodes: [host], removedNodes: [] },
    { type: 'childList', target: anchor, addedNodes: [], removedNodes: [host] },
  ]);
  assert.equal(frames.calls, 0, 'ignored mutations must not schedule a frame');

  const addedA = doc.createElement('span');
  const addedB = doc.createElement('span');
  observer.emit([
    { type: 'childList', target: anchor, addedNodes: [addedA], removedNodes: [] },
    { type: 'childList', target: anchor, addedNodes: [addedB], removedNodes: [] },
  ]);
  assert.equal(frames.calls, 1, 'one rAF is scheduled for a batch');
  assert.equal(frames.size, 1);
  observer.emit([{ type: 'childList', target: anchor, addedNodes: [doc.createElement('b')] }]);
  assert.equal(frames.calls, 1, 'pending rAF absorbs further mutations');
  assert.equal(frames.size, 1);
  assert.equal(frames.flush(), 1);

  assert.equal(shouldIgnoreCapsuleMutation({ type: 'childList', target: host }, { host }), true);
  assert.equal(
    shouldIgnoreCapsuleMutation({ type: 'childList', target: mainChild }, { host }),
    true,
  );
  assert.equal(
    shouldIgnoreCapsuleMutation(
      { type: 'childList', target: anchor, addedNodes: [doc.createElement('i')] },
      { host },
    ),
    false,
  );
  runtime.stop();
});

/* ------------------------------------------------------------------ *
 * Three-tier hysteresis and real-pixel budget
 * ------------------------------------------------------------------ */

test('三级滞回退让：12px 滞回、真实可用像素，原生控件优先', () => {
  assert.equal(CAPSULE_HYSTERESIS_PX, 12);
  assert.equal(CAPSULE_FULL_MIN_PX, 172);
  assert.equal(CAPSULE_ICON_MIN_PX, 40);

  assert.equal(resolveCapsuleTier(183, 'hidden'), 'icon');
  assert.equal(resolveCapsuleTier(184, 'hidden'), 'full');
  assert.equal(resolveCapsuleTier(51, 'hidden'), 'hidden');
  assert.equal(resolveCapsuleTier(52, 'hidden'), 'icon');
  assert.equal(resolveCapsuleTier(171, 'hidden'), 'icon');
  assert.equal(resolveCapsuleTier(160, 'full'), 'full');
  assert.equal(resolveCapsuleTier(159, 'full'), 'icon');
  assert.equal(resolveCapsuleTier(28, 'full'), 'icon');
  assert.equal(resolveCapsuleTier(27, 'full'), 'hidden');
  assert.equal(resolveCapsuleTier(183, 'icon'), 'icon');
  assert.equal(resolveCapsuleTier(184, 'icon'), 'full');
  assert.equal(resolveCapsuleTier(28, 'icon'), 'icon');
  assert.equal(resolveCapsuleTier(27, 'icon'), 'hidden');
  assert.equal(resolveCapsuleTier(Number.NaN, 'full'), 'hidden');

  const fixture = createCapsuleFixture();
  const { runtime, anchor, nativeSend, nativeModel, mainCapsule, frames, events } = fixture;
  const nativeSendBefore = snapshotElement(nativeSend);
  const nativeModelBefore = snapshotElement(nativeModel);
  runtime.start();
  const host = runtime.getHost();
  assert.ok(host);
  assert.equal(runtime.getTier(), 'full');
  assert.equal(measureAvailableWidth(anchor, host, fixture.win), 234);

  const resizeObserver = FakeResizeObserver.instances[0];
  assert.ok(resizeObserver);
  assert.equal(resizeObserver.targets.has(anchor), true);
  assert.equal(resizeObserver.targets.has(host), false);
  assert.equal(resizeObserver.targets.has(nativeSend), true);
  assert.equal(resizeObserver.targets.has(nativeModel), true);
  assert.equal(resizeObserver.targets.has(mainCapsule), true);

  const scene = host.shadowRoot.querySelector('[data-capsule-scene]');
  const status = host.shadowRoot.querySelector('[data-capsule-status]');
  const applyWidths = (sendWidth, modelWidth) => {
    setWidth(nativeSend, sendWidth);
    setWidth(nativeModel, modelWidth);
    resizeObserver.trigger();
    assert.equal(frames.flush(), 1);
  };

  // 420 - (130 + 50 + 70) = 170: full holds because 170 >= 160.
  applyWidths(130, 50);
  assert.equal(runtime.getTier(), 'full');
  assert.equal(host.hidden, false);

  // 420 - (150 + 50 + 70) = 150: drops to icon.
  applyWidths(150, 50);
  assert.equal(runtime.getTier(), 'icon');
  assert.equal(host.getAttribute(CAPSULE_TIER_ATTRIBUTE), 'icon');
  assert.equal(host.hidden, false);
  assert.equal(scene.hidden, true);
  assert.equal(status.hidden, true);

  // 30px stays icon (icon hold is 28px).
  applyWidths(270, 50);
  assert.equal(runtime.getTier(), 'icon');

  // 10px hides the capsule and hands back to the panel.
  applyWidths(290, 50);
  assert.equal(runtime.getTier(), 'hidden');
  assert.equal(host.hidden, true);
  assert.equal(host.style.display, 'none');
  const fallbackCount = events.fallback.length;
  assert.ok(
    events.fallback.some(
      (event) => event.reason === 'insufficient_width' && event.availablePx === 10,
    ),
  );

  // 40px is below the 52px entry threshold: stays hidden (no flapping).
  applyWidths(260, 50);
  assert.equal(runtime.getTier(), 'hidden');
  assert.equal(events.fallback.length, fallbackCount);

  // 60px is above the entry threshold: icon returns.
  applyWidths(240, 50);
  assert.equal(runtime.getTier(), 'icon');
  assert.equal(host.hidden, false);

  // 200px is enough to enter full again.
  applyWidths(100, 50);
  assert.equal(runtime.getTier(), 'full');
  assert.equal(scene.hidden, false);
  assert.equal(status.hidden, false);

  assert.deepEqual(snapshotElement(nativeSend), nativeSendBefore);
  assert.deepEqual(snapshotElement(nativeModel), nativeModelBefore);
  runtime.stop();
});

/* ------------------------------------------------------------------ *
 * Circuit breaker and cascade generation
 * ------------------------------------------------------------------ */

test('熔断：30s 内连续 3 次挂载失败停止重挂，成功挂载重置计数', () => {
  assert.equal(CAPSULE_CIRCUIT_FAILURE_LIMIT, 3);
  assert.equal(CAPSULE_CIRCUIT_WINDOW_MS, 30000);

  const doc = new FakeDocument();
  const win = { document: doc, getComputedStyle: () => ({}) };
  const frames = createFrameQueue();
  let now = 0;
  let anchor = null;
  const events = { fallback: [], circuit: [] };
  const runtime = createBridgeCapsuleRuntime({
    document: doc,
    window: win,
    requestAnimationFrame: frames.requestAnimationFrame,
    cancelAnimationFrame: frames.cancelAnimationFrame,
    now: () => now,
    getAnchor: () => anchor,
    onFallback: (event) => events.fallback.push(event),
    onCircuitOpen: (event) => events.circuit.push(event),
  });
  runtime.start();
  assert.equal(runtime.getMountFailureCount(), 1);
  assert.equal(runtime.isCircuitOpen(), false);

  now = 1000;
  runtime.refreshNow();
  assert.equal(runtime.getMountFailureCount(), 2);
  assert.equal(runtime.isCircuitOpen(), false);

  now = 2000;
  runtime.refreshNow();
  assert.equal(runtime.isCircuitOpen(), true);
  assert.equal(runtime.getMountFailureCount(), 3);
  assert.equal(runtime.getTier(), 'hidden');
  assert.equal(events.circuit.length, 1);
  assert.equal(events.circuit[0].reason, 'mount_failures');
  assert.equal(events.fallback.length, 1);
  assert.equal(events.fallback[0].reason, 'mount_failures');

  now = 3000;
  runtime.refreshNow();
  assert.equal(runtime.getMountFailureCount(), 3, 'circuit open must stop remount attempts');
  assert.equal(runtime.isCircuitOpen(), true);

  // Manual reset gives the panel one controlled retry.
  assert.equal(runtime.resetCircuit(), true);
  frames.flush();
  assert.equal(runtime.getMountFailureCount(), 1);
  assert.equal(runtime.isCircuitOpen(), false);
  runtime.stop();

  // A successful mount resets the consecutive counter.
  const doc2 = new FakeDocument();
  const win2 = { document: doc2, getComputedStyle: () => ({}) };
  const frames2 = createFrameQueue();
  let now2 = 0;
  let anchor2 = null;
  const runtime2 = createBridgeCapsuleRuntime({
    document: doc2,
    window: win2,
    requestAnimationFrame: frames2.requestAnimationFrame,
    cancelAnimationFrame: frames2.cancelAnimationFrame,
    now: () => now2,
    getAnchor: () => anchor2,
  });
  runtime2.start();
  now2 = 10;
  runtime2.refreshNow();
  assert.equal(runtime2.getMountFailureCount(), 2);
  anchor2 = doc2.createElement('div');
  anchor2.setAttribute('class', 'composer-tools');
  doc2.body.appendChild(anchor2);
  now2 = 20;
  runtime2.refreshNow();
  assert.equal(runtime2.getMountFailureCount(), 0);
  assert.ok(runtime2.getHost());
  anchor2 = null;
  now2 = 30;
  runtime2.refreshNow();
  now2 = 40;
  runtime2.refreshNow();
  assert.equal(runtime2.getMountFailureCount(), 2);
  assert.equal(runtime2.isCircuitOpen(), false);
  runtime2.stop();

  // Outside the 30s window, older failures fall out of the streak.
  const doc3 = new FakeDocument();
  const win3 = { document: doc3, getComputedStyle: () => ({}) };
  const frames3 = createFrameQueue();
  let now3 = 0;
  const runtime3 = createBridgeCapsuleRuntime({
    document: doc3,
    window: win3,
    requestAnimationFrame: frames3.requestAnimationFrame,
    cancelAnimationFrame: frames3.cancelAnimationFrame,
    now: () => now3,
    getAnchor: () => null,
  });
  runtime3.start();
  now3 = 10000;
  runtime3.refreshNow();
  now3 = 31001;
  runtime3.refreshNow();
  assert.equal(runtime3.getMountFailureCount(), 2);
  assert.equal(runtime3.isCircuitOpen(), false);
  now3 = 31002;
  runtime3.refreshNow();
  assert.equal(runtime3.isCircuitOpen(), true);
  runtime3.stop();
});

test('cascade 变化：立即递增 bindingGeneration 并重绑目标会话', () => {
  const fixture = createCapsuleFixture();
  const { runtime, composer, mainCapsule, mainChild, frames, events } = fixture;
  runtime.start();
  assert.equal(runtime.getBindingGeneration(), 0);
  assert.equal(runtime.getTargetSessionId(), 'session-A');

  const observer = FakeMutationObserver.instances[0];
  composer.setAttribute('data-cascade-id', 'session-B');
  observer.emit([
    { type: 'attributes', attributeName: 'data-cascade-id', target: composer },
  ]);
  assert.equal(runtime.getBindingGeneration(), 1, 'generation bumps synchronously');
  assert.equal(runtime.getTargetSessionId(), 'session-B');
  assert.equal(events.rebind.length, 1);
  assert.equal(events.rebind[0].cascadeId, 'session-B');
  assert.equal(events.rebind[0].generation, 1);
  assert.equal(events.rebind[0].previousGeneration, 0);
  assert.equal(frames.size, 1, 'layout refresh is still coalesced');
  frames.flush();
  assert.equal(runtime.getBindingGeneration(), 1);

  composer.setAttribute('data-cascade-id', 'session-C');
  observer.emit([
    { type: 'attributes', attributeName: 'data-cascade-id', target: composer },
  ]);
  assert.equal(runtime.getBindingGeneration(), 2);
  assert.equal(runtime.getTargetSessionId(), 'session-C');
  assert.equal(events.rebind.length, 2);
  assert.equal(events.rebind[1].cascadeId, 'session-C');
  frames.flush();

  // A cascade-like attribute inside the main capsule must be ignored.
  mainCapsule.setAttribute('data-cascade-id', 'rogue');
  observer.emit([
    { type: 'attributes', attributeName: 'data-cascade-id', target: mainCapsule },
  ]);
  assert.equal(runtime.getBindingGeneration(), 2);
  assert.equal(runtime.getTargetSessionId(), 'session-C');
  mainChild.setAttribute('data-cascade-id', 'rogue-child');
  observer.emit([
    { type: 'attributes', attributeName: 'data-cascade-id', target: mainChild },
  ]);
  assert.equal(runtime.getBindingGeneration(), 2);
  runtime.stop();
});

/* ------------------------------------------------------------------ *
 * Safe draft prefill
 * ------------------------------------------------------------------ */

test('草稿预填：仅 idle + 空输入 + 非 IME 时写入并回读，禁止提交', () => {
  const input = new FakeElement('textarea', null);
  input.value = '';
  let dispatched = 0;
  input.dispatchEvent = () => {
    dispatched += 1;
    return true;
  };

  assert.deepEqual(
    prefillComposerDraft({ inputElement: input, text: 'draft', sessionIdle: false }),
    { ok: false, code: DRAFT_PREFILL_CODES.SESSION_NOT_IDLE },
  );
  assert.equal(input.value, '');

  input.value = 'already here';
  assert.deepEqual(
    prefillComposerDraft({ inputElement: input, text: 'draft', sessionIdle: true }),
    { ok: false, code: DRAFT_PREFILL_CODES.INPUT_NOT_EMPTY },
  );
  assert.equal(input.value, 'already here');

  input.value = '';
  assert.deepEqual(
    prefillComposerDraft({
      inputElement: input,
      text: 'draft',
      sessionIdle: true,
      imeComposing: true,
    }),
    { ok: false, code: DRAFT_PREFILL_CODES.IME_COMPOSING },
  );
  assert.equal(input.value, '');

  assert.deepEqual(
    prefillComposerDraft({
      inputElement: input,
      text: 'draft',
      sessionIdle: true,
      targetSessionId: 'session-1',
      getActiveSessionId: () => 'session-2',
    }),
    { ok: false, code: DRAFT_PREFILL_CODES.SESSION_NOT_TARGET },
  );
  assert.equal(input.value, '');

  const result = prefillComposerDraft({
    inputElement: input,
    text: '计划 B',
    sessionIdle: true,
    isImeComposing: () => false,
  });
  assert.deepEqual(result, {
    ok: true,
    code: DRAFT_PREFILL_CODES.OK,
    readBack: true,
    submitted: false,
  });
  assert.equal(input.value, '计划 B');
  assert.equal(dispatched, 0, 'prefill must not dispatch any event');

  const normalizeInput = new FakeElement('textarea', null);
  let stored = '';
  Object.defineProperty(normalizeInput, 'value', {
    configurable: true,
    get() {
      return stored;
    },
    set(value) {
      stored = String(value).toUpperCase();
    },
  });
  assert.deepEqual(
    prefillComposerDraft({ inputElement: normalizeInput, text: 'abc', sessionIdle: true }),
    { ok: false, code: DRAFT_PREFILL_CODES.READBACK_MISMATCH },
  );
  assert.equal(normalizeInput.value, '');
});

test('运行时草稿预填：idle/空/IME 校验且不触碰发送按钮', () => {
  const doc = new FakeDocument();
  const win = { document: doc };
  const frames = createFrameQueue();
  const input = doc.createElement('textarea');
  input.setAttribute('data-agy-composer-input', '');
  doc.body.appendChild(input);
  doc.registerSelector('[data-agy-composer-input]', input);
  let dispatched = 0;
  input.dispatchEvent = () => {
    dispatched += 1;
    return true;
  };
  const send = doc.createElement('button');
  let clicked = 0;
  send.click = () => {
    clicked += 1;
  };
  send.dispatchEvent = () => {
    dispatched += 1;
    return true;
  };
  doc.body.appendChild(send);

  const runtime = createBridgeCapsuleRuntime({
    document: doc,
    window: win,
    requestAnimationFrame: frames.requestAnimationFrame,
    cancelAnimationFrame: frames.cancelAnimationFrame,
    sessionIdle: true,
    getComposerInput: () => input,
  });
  runtime.start();

  runtime.setSessionIdle(false);
  assert.deepEqual(runtime.prefillDraft('计划 A'), {
    ok: false,
    code: DRAFT_PREFILL_CODES.SESSION_NOT_IDLE,
  });
  assert.equal(input.value, '');

  runtime.setSessionIdle(true);
  doc.fire('compositionstart', {});
  assert.deepEqual(runtime.prefillDraft('计划 A'), {
    ok: false,
    code: DRAFT_PREFILL_CODES.IME_COMPOSING,
  });
  doc.fire('compositionend', {});
  assert.equal(input.value, '');

  const result = runtime.prefillDraft('计划 A');
  assert.equal(result.ok, true);
  assert.equal(input.value, '计划 A');
  assert.equal(dispatched, 0);
  assert.equal(clicked, 0);
  assert.equal(send.clickCount, 0);
  runtime.stop();
});

/* ------------------------------------------------------------------ *
 * Page-side detection
 * ------------------------------------------------------------------ */

test('发送检测：有效 Enter/点击产生最小元数据；IME、空稿、禁用、伪造、iframe 均被排除', () => {
  const harness = createPageHarness({ draft: 'hello', generation: 5 });
  const { doc, input, send, outside, calls } = harness;
  const fire = (type, event) => doc.fire(type, event);

  assert.equal(calls.length, 0, 'no eager signal');
  fire('keydown', pageKeyEvent(input));
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0] }, { type: COMPOSER_SUBMITTED_TYPE, generation: 5 });
  assert.deepEqual(Object.keys(calls[0]).sort(), ['generation', 'type']);
  assert.equal(JSON.stringify(calls).includes('hello'), false, 'draft text is never emitted');

  fire('keydown', pageKeyEvent(input, { isComposing: true }));
  fire('keydown', pageKeyEvent(input, { keyCode: 229 }));
  fire('keydown', pageKeyEvent(input, { shiftKey: true }));
  fire('keydown', pageKeyEvent(input, { altKey: true }));
  fire('keydown', pageKeyEvent(input, { ctrlKey: true }));
  fire('keydown', pageKeyEvent(input, { metaKey: true }));
  fire('keydown', pageKeyEvent(input, { repeat: true }));
  fire('keydown', pageKeyEvent(input, { key: 'a' }));
  fire('keydown', pageKeyEvent(input, { isTrusted: false }));
  assert.equal(calls.length, 1);

  fire('compositionstart', {});
  fire('keydown', pageKeyEvent(input));
  assert.equal(calls.length, 1);
  fire('compositionend', {});
  fire('keydown', pageKeyEvent(input));
  assert.equal(calls.length, 2);

  input.value = '   ';
  fire('keydown', pageKeyEvent(input));
  fire('click', pageClickEvent(send));
  assert.equal(calls.length, 2);
  input.value = 'hello';

  send.disabled = true;
  fire('keydown', pageKeyEvent(input));
  fire('click', pageClickEvent(send));
  assert.equal(calls.length, 2);
  send.disabled = false;

  fire('click', pageClickEvent(send));
  assert.equal(calls.length, 3);
  const sendChild = doc.createElement('span');
  send.appendChild(sendChild);
  fire('click', pageClickEvent(sendChild));
  assert.equal(calls.length, 4);
  fire('click', pageClickEvent(input));
  fire('click', pageClickEvent(harness.composer));
  fire('click', pageClickEvent(send, { isTrusted: false }));
  assert.equal(calls.length, 4);

  fire('keydown', pageKeyEvent(outside));
  assert.equal(calls.length, 4);

  const iframe = createPageHarness({ draft: 'hello', iframe: true });
  assert.equal(iframe.calls.length, 0);
  assert.equal((iframe.doc.listeners.get('keydown') || []).length, 0);
  iframe.doc.fire('keydown', pageKeyEvent(iframe.input));
  iframe.doc.fire('click', pageClickEvent(iframe.send));
  assert.equal(iframe.calls.length, 0);

  const script = buildComposerDetectorScript();
  assert.ok(script.includes(COMPOSER_SCRIPT_FLAG));
  assert.ok(script.includes('isTrusted'));
  assert.ok(script.includes('isComposing'));
  assert.ok(script.includes('shiftKey'));
  assert.ok(script.includes('composer_submitted'));
  assert.ok(COMPOSER_DETECTOR_SCRIPT.includes(COMPOSER_BINDING_NAME));
  assert.ok(COMPOSER_DETECTOR_SCRIPT.includes(COMPOSER_WORLD_NAME));
});

/* ------------------------------------------------------------------ *
 * Node-side CDP monitor
 * ------------------------------------------------------------------ */

test('CDP monitor：安装运行时绑定与命名隔离世界，接收 Runtime.bindingCalled', async () => {
  const cdp = createFakeCdp();
  let clock = 0;
  const events = [];
  const monitor = createComposerSubmissionMonitor({
    cdp,
    onComposerSubmitted: (event) => events.push(event),
    now: () => clock,
  });
  const started = await monitor.start();
  assert.equal(started.ok, true);
  assert.equal(started.code, 'OK');
  assert.equal(started.frameId, 'frame-1');
  assert.equal(started.targetId, 'target-1');
  assert.equal(started.executionContextId, 7001);
  assert.equal(monitor.available, true);
  assert.equal(monitor.started, true);
  assert.equal(monitor.targetId, 'target-1');
  assert.equal(monitor.frameId, 'frame-1');
  assert.equal(monitor.bindingName, COMPOSER_BINDING_NAME);
  assert.equal(monitor.worldName, COMPOSER_WORLD_NAME);

  const methods = cdp.calls.map((call) => call.method);
  assert.ok(methods.includes('Runtime.enable'));
  assert.ok(methods.includes('Page.enable'));
  const addBinding = cdp.calls.find((call) => call.method === 'Runtime.addBinding');
  assert.ok(addBinding);
  assert.equal(addBinding.params.name, COMPOSER_BINDING_NAME);
  assert.equal(addBinding.params.executionContextId, undefined);
  const addScript = cdp.calls.find(
    (call) => call.method === 'Page.addScriptToEvaluateOnNewDocument',
  );
  assert.ok(addScript);
  assert.equal(addScript.params.worldName, COMPOSER_WORLD_NAME);
  assert.ok(addScript.params.source.includes(COMPOSER_BINDING_NAME));
  const world = cdp.calls.find((call) => call.method === 'Page.createIsolatedWorld');
  assert.ok(world);
  assert.deepEqual(world.params, {
    frameId: 'frame-1',
    worldName: COMPOSER_WORLD_NAME,
    grantUniveralAccess: false,
  });
  const evaluations = cdp.calls.filter((call) => call.method === 'Runtime.evaluate');
  assert.ok(
    evaluations.some(
      (call) =>
        call.params.contextId === 7001 &&
        call.params.expression.includes(COMPOSER_BINDING_NAME),
    ),
  );
  assert.ok(
    evaluations.some(
      (call) =>
        call.params.contextId === 7001 &&
        call.params.expression.includes(`${COMPOSER_GENERATION_VARIABLE} = 0`),
    ),
  );
  assert.deepEqual(monitor.state.contextIds, [7001]);

  // Raw Runtime.bindingCalled notification routed through the CDP subscription.
  cdp.emit('Runtime.bindingCalled', {
    name: COMPOSER_BINDING_NAME,
    payload: composerPayload(0),
    executionContextId: 7001,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, COMPOSER_SUBMITTED_TYPE);
  assert.equal(events[0].generation, 0);
  assert.equal(events[0].targetId, 'target-1');
  assert.equal(events[0].frameId, 'frame-1');
  assert.equal(events[0].executionContextId, 7001);
  assert.equal(events[0].source, 'cdp_runtime_binding');
  assert.equal('draft' in events[0], false);
  assert.equal('text' in events[0], false);
  assert.equal('content' in events[0], false);
  assert.equal(JSON.stringify(events[0]).includes('hello'), false);

  // Duplicate inside the window is rejected.
  const duplicate = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: composerPayload(0),
      executionContextId: 7001,
    },
    { targetId: 'target-1' },
  );
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.code, 'DUPLICATE_EVENT');
  assert.equal(events.length, 1);

  // Plain-object payload form is also accepted after the dedupe window.
  clock = 401;
  const plain = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: composerPayload(0, null, false),
      executionContextId: 7001,
    },
    { targetId: 'target-1' },
  );
  assert.equal(plain.accepted, true);
  assert.equal(events.length, 2);

  // The callback injection point is replaceable at runtime.
  const later = [];
  monitor.onComposerSubmitted = (event) => later.push(event);
  clock = 1000;
  const afterReplace = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: composerPayload(0),
      executionContextId: 7001,
    },
    { targetId: 'target-1' },
  );
  assert.equal(afterReplace.accepted, true);
  assert.equal(later.length, 1);
  assert.equal(events.length, 2);

  monitor.onComposerSubmitted = () => {
    throw new Error('listener failure must not escape');
  };
  clock = 2000;
  const callbackFailure = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: composerPayload(0),
      executionContextId: 7001,
    },
    { targetId: 'target-1' },
  );
  assert.equal(callbackFailure.accepted, true);
  assert.equal(callbackFailure.callbackError, true);

  const stopped = await monitor.stop();
  assert.equal(stopped.ok, true);
  assert.equal(monitor.available, false);
  assert.equal(monitor.state.contextIds.length, 0);
  assert.ok(cdp.calls.some((call) => call.method === 'Runtime.removeBinding'));
  assert.ok(
    cdp.calls.some((call) => call.method === 'Page.removeScriptToEvaluateOnNewDocument'),
  );
});

test('CDP monitor：代数校验、页面同步、去重与限频', async () => {
  let clock = 0;
  const cdp = createFakeCdp();
  const events = [];
  const monitor = createComposerSubmissionMonitor({
    cdp,
    frameId: 'frame-1',
    now: () => clock,
    dedupeWindowMs: 0,
    rateLimitWindowMs: 10000,
    maxEventsPerWindow: 100,
    onComposerSubmitted: (event) => events.push(event),
  });
  await monitor.start();
  const synced = await monitor.setGeneration(3);
  assert.deepEqual(synced, { ok: true, code: 'OK', synced: true, generation: 3 });
  assert.ok(
    cdp.calls.some(
      (call) =>
        call.method === 'Runtime.evaluate' &&
        call.params.contextId === 7001 &&
        call.params.expression.includes(`${COMPOSER_GENERATION_VARIABLE} = 3`),
    ),
  );

  const meta = { targetId: 'target-1' };
  const stale = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: composerPayload(2),
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(stale.accepted, false);
  assert.equal(stale.code, 'STALE_GENERATION');

  const future = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: composerPayload(4),
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(future.accepted, false);
  assert.equal(future.code, 'UNEXPECTED_GENERATION');

  clock = 100;
  const accepted = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: composerPayload(3),
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(accepted.accepted, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].generation, 3);
  await monitor.stop();

  // Dedupe and rate limit are independently enforced.
  clock = 0;
  const cdpRate = createFakeCdp();
  const rateEvents = [];
  const rateMonitor = createComposerSubmissionMonitor({
    cdp: cdpRate,
    frameId: 'frame-1',
    now: () => clock,
    dedupeWindowMs: 0,
    rateLimitWindowMs: 1000,
    maxEventsPerWindow: 2,
    onComposerSubmitted: (event) => rateEvents.push(event),
  });
  await rateMonitor.start();
  const payload = {
    name: COMPOSER_BINDING_NAME,
    payload: composerPayload(0),
    executionContextId: 7001,
  };
  assert.equal(rateMonitor.handleBindingCalled(payload, meta).accepted, true);
  clock = 10;
  assert.equal(rateMonitor.handleBindingCalled(payload, meta).accepted, true);
  clock = 20;
  const limited = rateMonitor.handleBindingCalled(payload, meta);
  assert.equal(limited.accepted, false);
  assert.equal(limited.code, 'RATE_LIMITED');
  assert.equal(rateEvents.length, 2);
  clock = 3000;
  assert.equal(rateMonitor.handleBindingCalled(payload, meta).accepted, true);
  await rateMonitor.stop();
});

test('CDP monitor：拒绝伪造/过期来源、错误 payload 与主世界/iframe 上下文', async () => {
  let clock = 0;
  const cdp = createFakeCdp();
  const events = [];
  const monitor = createComposerSubmissionMonitor({
    cdp,
    frameId: 'frame-1',
    now: () => clock,
    dedupeWindowMs: 0,
    rateLimitWindowMs: 100000,
    maxEventsPerWindow: 100,
    onComposerSubmitted: (event) => events.push(event),
  });
  await monitor.start();
  const meta = { targetId: 'target-1' };
  const payload = composerPayload(0);

  const wrongName = monitor.handleBindingCalled(
    {
      name: 'someOtherBinding',
      payload,
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(wrongName.accepted, false);
  assert.equal(wrongName.code, 'BINDING_NAME_MISMATCH');

  const unknownContext = monitor.handleBindingCalled(
    { name: COMPOSER_BINDING_NAME, payload, executionContextId: 9999 },
    meta,
  );
  assert.equal(unknownContext.accepted, false);
  assert.equal(unknownContext.code, 'UNTRUSTED_EXECUTION_CONTEXT');

  const wrongTarget = monitor.handleBindingCalled(
    { name: COMPOSER_BINDING_NAME, payload, executionContextId: 7001 },
    { targetId: 'target-2' },
  );
  assert.equal(wrongTarget.accepted, false);
  assert.equal(wrongTarget.code, 'TARGET_MISMATCH');

  const missingTarget = monitor.handleBindingCalled(
    { name: COMPOSER_BINDING_NAME, payload, executionContextId: 7001 },
    {},
  );
  assert.equal(missingTarget.accepted, false);
  assert.equal(missingTarget.code, 'TARGET_UNVERIFIED');

  const wrongFrame = monitor.handleBindingCalled(
    { name: COMPOSER_BINDING_NAME, payload, executionContextId: 7001 },
    { targetId: 'target-1', frameId: 'frame-x' },
  );
  assert.equal(wrongFrame.accepted, false);
  assert.equal(wrongFrame.code, 'FRAME_MISMATCH');

  const extraField = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: composerPayload(0, { draft: 'leak' }),
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(extraField.accepted, false);
  assert.equal(extraField.code, 'INVALID_PAYLOAD_SHAPE');

  const wrongType = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: JSON.stringify([{ type: 'other', generation: 0 }]),
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(wrongType.accepted, false);
  assert.equal(wrongType.code, 'INVALID_PAYLOAD_TYPE');

  const malformed = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: 'not-json',
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(malformed.accepted, false);
  assert.equal(malformed.code, 'INVALID_PAYLOAD');

  const tooLarge = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: 'x'.repeat(600),
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(tooLarge.accepted, false);
  assert.equal(tooLarge.code, 'PAYLOAD_TOO_LARGE');

  const invalidGeneration = monitor.handleBindingCalled(
    {
      name: COMPOSER_BINDING_NAME,
      payload: JSON.stringify([{ type: COMPOSER_SUBMITTED_TYPE, generation: 'zero' }]),
      executionContextId: 7001,
    },
    meta,
  );
  assert.equal(invalidGeneration.accepted, false);
  assert.equal(invalidGeneration.code, 'INVALID_GENERATION');

  // Main-world context is never registered.
  const mainWorld = monitor.handleCdpEvent(
    'Runtime.executionContextCreated',
    {
      context: {
        id: 9101,
        name: '',
        auxData: { frameId: 'frame-1', isDefault: true, type: 'default' },
      },
    },
    meta,
  );
  assert.equal(mainWorld.accepted, false);
  assert.equal(mainWorld.code, 'CONTEXT_REJECTED');
  assert.equal(
    monitor.handleBindingCalled(
      { name: COMPOSER_BINDING_NAME, payload, executionContextId: 9101 },
      meta,
    ).accepted,
    false,
  );

  // An isolated context in a different frame is never registered.
  const wrongFrameContext = monitor.handleCdpEvent(
    'Runtime.executionContextCreated',
    {
      context: {
        id: 9102,
        name: COMPOSER_WORLD_NAME,
        auxData: { frameId: 'frame-x', isDefault: false, type: 'isolated' },
      },
    },
    meta,
  );
  assert.equal(wrongFrameContext.accepted, false);
  assert.equal(wrongFrameContext.code, 'CONTEXT_REJECTED');

  const wrongTargetContext = monitor.handleCdpEvent(
    'Runtime.executionContextCreated',
    {
      context: {
        id: 9103,
        name: COMPOSER_WORLD_NAME,
        auxData: { frameId: 'frame-1', isDefault: false, type: 'isolated' },
      },
    },
    { targetId: 'target-2' },
  );
  assert.equal(wrongTargetContext.accepted, false);
  assert.equal(wrongTargetContext.code, 'TARGET_MISMATCH');

  const validContext = monitor.handleCdpEvent(
    'Runtime.executionContextCreated',
    {
      context: {
        id: 9104,
        name: COMPOSER_WORLD_NAME,
        auxData: { frameId: 'frame-1', isDefault: false, type: 'isolated' },
      },
    },
    meta,
  );
  assert.equal(validContext.accepted, true);
  assert.equal(validContext.context.id, 9104);

  const destroyed = monitor.handleCdpEvent(
    'Runtime.executionContextDestroyed',
    { executionContextId: 9104 },
    meta,
  );
  assert.equal(destroyed.accepted, true);
  assert.equal(destroyed.removed, 9104);
  const afterDestroy = monitor.handleBindingCalled(
    { name: COMPOSER_BINDING_NAME, payload, executionContextId: 9104 },
    meta,
  );
  assert.equal(afterDestroy.accepted, false);
  assert.equal(afterDestroy.code, 'UNTRUSTED_EXECUTION_CONTEXT');

  assert.equal(events.length, 0);
  await monitor.stop();
});

test('CDP 不可用或安装失败时安全降级，且缺 target 时失败关闭', async () => {
  const absent = createComposerSubmissionMonitor({});
  const absentStart = await absent.start();
  assert.equal(absentStart.ok, false);
  assert.equal(absentStart.code, 'CDP_UNAVAILABLE');
  assert.equal(absent.available, false);
  assert.equal((await absent.stop()).ok, true);
  assert.equal(
    absent.handleBindingCalled(
      {
        name: COMPOSER_BINDING_NAME,
        payload: composerPayload(0),
        executionContextId: 7001,
      },
      { targetId: 'target-1' },
    ).code,
    'MONITOR_NOT_AVAILABLE',
  );

  const addBindingFails = createFakeCdp({ failMethods: ['Runtime.addBinding'] });
  const failed = createComposerSubmissionMonitor({
    cdp: addBindingFails,
    frameId: 'frame-1',
  });
  const failedStart = await failed.start();
  assert.equal(failedStart.ok, false);
  assert.equal(failedStart.code, 'CDP_INSTALL_FAILED');
  assert.equal(failed.available, false);

  const worldFails = createFakeCdp({ failMethods: ['Page.createIsolatedWorld'] });
  const failedWorld = createComposerSubmissionMonitor({
    cdp: worldFails,
    frameId: 'frame-1',
  });
  const failedWorldStart = await failedWorld.start();
  assert.equal(failedWorldStart.ok, false);
  assert.equal(failedWorldStart.code, 'CDP_INSTALL_FAILED');
  const failedWorldMethods = worldFails.calls.map((call) => call.method);
  assert.ok(failedWorldMethods.includes('Page.removeScriptToEvaluateOnNewDocument'));
  assert.ok(failedWorldMethods.includes('Runtime.removeBinding'));

  const noTarget = createFakeCdp({ targetId: null });
  const noTargetMonitor = createComposerSubmissionMonitor({
    cdp: noTarget,
    frameId: 'frame-1',
  });
  const noTargetStart = await noTargetMonitor.start();
  assert.equal(noTargetStart.ok, false);
  assert.equal(noTargetStart.code, 'TARGET_UNAVAILABLE');

  // Frame discovery through Page.getFrameTree.
  const discovered = createFakeCdp({
    frameId: null,
    treeFrameId: 'frame-9',
  });
  const discoveredMonitor = createComposerSubmissionMonitor({ cdp: discovered });
  const discoveredStart = await discoveredMonitor.start();
  assert.equal(discoveredStart.ok, true);
  assert.equal(discoveredStart.frameId, 'frame-9');
  const world = discovered.calls.find((call) => call.method === 'Page.createIsolatedWorld');
  assert.ok(world);
  assert.equal(world.params.frameId, 'frame-9');
  await discoveredMonitor.stop();
});

/* ------------------------------------------------------------------ *
 * Static safety scan
 * ------------------------------------------------------------------ */

test('注入脚本与模块源码零敏感能力：无凭据/网络/工具调用字面量', () => {
  const bridgeSource = fs.readFileSync(BRIDGE_CAPSULE_PATH, 'utf8');
  const injectorSource = fs.readFileSync(CAPSULE_INJECTOR_PATH, 'utf8');
  const script = buildComposerDetectorScript();
  const sources = {
    bridgeSource,
    injectorSource,
    script,
    defaultScript: COMPOSER_DETECTOR_SCRIPT,
  };
  const forbidden = [
    'readSecret',
    'consultSecret',
    'execSecret',
    'hookSecret',
    'callerTicket',
    'csrf',
    'CSRF',
    'fetch(',
    'XMLHttpRequest',
    'WebSocket',
    'sendBeacon',
    'child_process',
    'require(',
    'execCommand',
  ];
  for (const [name, source] of Object.entries(sources)) {
    for (const literal of forbidden) {
      assert.equal(
        source.includes(literal),
        false,
        `${name} must not contain ${literal}`,
      );
    }
  }
  assert.equal(/\beval\s*\(/.test(script), false, 'detector script must not evaluate strings');
  assert.equal(script.includes('dsh_'), false, 'detector script must not expose tools');
  assert.ok(script.includes('composer_submitted'));
  assert.ok(script.includes('generation'));
  assert.ok(script.includes(COMPOSER_SCRIPT_FLAG));
});

/* ------------------------------------------------------------------ *
 * Temporary-state isolation
 * ------------------------------------------------------------------ */

test('临时状态隔离：所有临时目录位于 os.tmpdir()', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-d-b-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(path.dirname(root), os.tmpdir());
  assert.ok(root.startsWith(os.tmpdir()));
  assert.notEqual(root, os.homedir());
});
