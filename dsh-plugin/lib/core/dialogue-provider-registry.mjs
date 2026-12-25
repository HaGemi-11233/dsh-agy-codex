/**
 * dialogue-provider-registry.mjs -- provider-agnostic dialogue source registry.
 * (Wave 0 / Chunk 0D)
 *
 * Two frozen entry points:
 *
 *   createProviderRegistry({ adapters })              -- dependency injection
 *   createDefaultProviderRegistry({ providers?, ... }) -- convenience factory
 *
 * The injected form is the important one: a dual-end bridge builds
 * `createDefaultProviderRegistry({ providers: ['dsh', 'agy'] })` (or injects
 * `[dshAdapter, agyAdapter]` itself) and the Codex surface is **gone at
 * runtime** -- `listProviders()`, `discoverAll()` and `resolveById()` cannot
 * expose it, and an explicit `resolveById(id, { provider: 'codex' })` answers
 * `PROVIDER_NOT_ENABLED` instead of probing a host that was trimmed away.
 *
 * Lookup contract (V2 gate #1-#2, inherited from `session-resolver.mjs`):
 *   - `sessionId` is validated as one safe path segment before any adapter is
 *     called, so a traversal attempt never reaches the filesystem;
 *   - with `provider: 'auto'` an id owned by two hosts is
 *     `AMBIGUOUS_SESSION_ID` with every candidate returned -- silently picking
 *     one host is forbidden;
 *   - a unique hit is `{ ok: true, code: 'OK', descriptor }`.
 *
 * `discoverAll()` reports `complete` so Wave 2 may trust a *negative* result:
 * it is `true` only when every requested provider was registered, enumerated
 * without a fatal error, and did not hit its own entry cap. Adapters signal a
 * silent cap via a hidden `Symbol.for('dsh.dialogue.discoveryTruncated')`
 * marker on the returned array (arrays stay plain for `deepStrictEqual`) or by
 * returning `{ descriptors, complete }`.
 *
 * Zero external dependencies; Node 20+.
 */

import { createDshProvider } from './providers/dsh-provider.mjs';
import { createAgyProvider } from './providers/agy-provider.mjs';
import { createCodexProvider } from './providers/codex-provider.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Every result code this registry can produce. */
export const REGISTRY_ERROR_CODES = Object.freeze({
  OK: 'OK',
  PROVIDER_NOT_ENABLED: 'PROVIDER_NOT_ENABLED',
  AMBIGUOUS_SESSION_ID: 'AMBIGUOUS_SESSION_ID',
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  INVALID_SESSION_ID: 'INVALID_SESSION_ID',
  INVALID_ADAPTER: 'INVALID_ADAPTER',
  DUPLICATE_PROVIDER: 'DUPLICATE_PROVIDER',
  UNKNOWN_PROVIDER: 'UNKNOWN_PROVIDER',
  NO_PROVIDERS: 'NO_PROVIDERS',
  DISCOVERY_FAILED: 'DISCOVERY_FAILED',
  INVALID_DISCOVERY_RESULT: 'INVALID_DISCOVERY_RESULT',
  RESOLVE_FAILED: 'RESOLVE_FAILED',
});

/** Providers `createDefaultProviderRegistry` knows how to build. */
export const DEFAULT_PROVIDER_IDS = Object.freeze(['dsh', 'agy', 'codex']);

const AUTO_PROVIDER = 'auto';
const MAX_SESSION_ID_LENGTH = 120;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const PROVIDER_ID_PATTERN = /^[a-z0-9._-]{1,40}$/;
/** Completeness channel an adapter may set on its returned array. */
const DISCOVERY_TRUNCATED = Symbol.for('dsh.dialogue.discoveryTruncated');
/** Factory table for the convenience constructor. */
const PROVIDER_FACTORIES = Object.freeze({
  dsh: createDshProvider,
  agy: createAgyProvider,
  codex: createCodexProvider,
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** @param {unknown} value @returns {string} */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {unknown} value @returns {Record<string, any>} */
function toOptions(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, any>} */ (value)
    : {};
}

/** @param {unknown} value @returns {string} */
function errorMessage(value) {
  if (value instanceof Error) return value.message;
  return asText(value) || 'Unknown provider error.';
}

/**
 * A session id is exactly one path segment. Checked before every adapter call,
 * so no adapter has to trust its caller.
 *
 * @param {unknown} value @returns {boolean}
 */
function isSafeSessionId(value) {
  const text = asText(value).trim();
  if (text === '' || text.length > MAX_SESSION_ID_LENGTH) return false;
  if (text === '.' || text === '..') return false;
  if (text.includes('/') || text.includes('\\') || text.includes('\0')) return false;
  return SESSION_ID_PATTERN.test(text);
}

/** @param {unknown} value @returns {string} */
function normalizeProviderId(value) {
  const text = asText(value).trim().toLowerCase();
  return PROVIDER_ID_PATTERN.test(text) ? text : '';
}

/**
 * Accept `['dsh', 'AGY']`, `'dsh'`, or `undefined` (=> `null` = "all
 * registered"). Unknown ids are kept so the caller gets an error row instead of
 * a silent omission.
 *
 * @param {unknown} value @returns {string[] | null}
 */
function normalizeRequestedProviders(value) {
  if (value === undefined || value === null) return null;
  const list = Array.isArray(value) ? value : [value];
  /** @type {string[]} */
  const ids = [];
  for (const entry of list) {
    const id = asText(entry).trim().toLowerCase();
    if (id === '' || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

/**
 * Flatten every accepted `adapters` shape into one list.
 *
 * @param {unknown} input
 * @returns {any[]}
 */
function collectAdapters(input) {
  if (input === undefined || input === null) return [];
  if (Array.isArray(input)) return input.slice();
  if (input instanceof Map) {
    return [...input.entries()].map(([id, adapter]) =>
      adapter && typeof adapter === 'object' && adapter.id === undefined ? { ...adapter, id } : adapter,
    );
  }
  if (typeof input === 'object') {
    return Object.entries(/** @type {Record<string, any>} */ (input)).map(([id, adapter]) =>
      adapter && typeof adapter === 'object' && adapter.id === undefined ? { ...adapter, id } : adapter,
    );
  }
  throw new TypeError(`${REGISTRY_ERROR_CODES.INVALID_ADAPTER}: adapters must be an array, a Map, or a record.`);
}

/**
 * Unwrap an adapter `discover()` result:
 *   - `SourceDescriptor[]`                          (canonical),
 *   - the same array carrying a hidden truncation marker,
 *   - `{ descriptors: SourceDescriptor[], complete?: boolean }` (tolerant).
 *
 * @param {unknown} value @returns {{ descriptors: any[], complete: boolean }}
 */
function unwrapDiscoveryResult(value) {
  if (Array.isArray(value)) {
    return { descriptors: value, complete: value[DISCOVERY_TRUNCATED] !== true };
  }
  if (value && typeof value === 'object' && Array.isArray(/** @type {any} */ (value).descriptors)) {
    const record = /** @type {Record<string, any>} */ (value);
    return {
      descriptors: record.descriptors,
      complete: record.complete !== false && record.descriptors[DISCOVERY_TRUNCATED] !== true,
    };
  }
  throw new TypeError(`${REGISTRY_ERROR_CODES.INVALID_DISCOVERY_RESULT}: discover() must return an array.`);
}

/**
 * Adopt one adapter descriptor, filling `provider` only when it is missing so
 * an adapter that already stamps its own id is returned untouched.
 *
 * @param {string} providerId
 * @param {unknown} value
 * @returns {any | null}
 */
function adoptDescriptor(providerId, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = /** @type {Record<string, any>} */ (value);
  const sessionId = asText(record.sessionId).trim();
  const sourcePath = asText(record.sourcePath).trim();
  if (sessionId === '' || sourcePath === '') return null;
  const declared = asText(record.provider).trim().toLowerCase();
  // Workspace attribution and its completeness flag must survive adoption so
  // the Every-Root policy downstream sees the same metadata the adapter found.
  /** @type {Record<string, any>} */
  const workspace = {};
  if (record.workspaceRoot !== undefined) workspace.workspaceRoot = record.workspaceRoot;
  if (Array.isArray(record.workspaceRoots)) workspace.workspaceRoots = record.workspaceRoots.slice();
  if (typeof record.metadataComplete === 'boolean') workspace.metadataComplete = record.metadataComplete;
  if (declared === providerId) return record;
  return { ...record, ...workspace, provider: providerId };
}

// ---------------------------------------------------------------------------
// Adapter validation
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   ok: boolean,
 *   code: string,
 *   id: string,
 *   message: string,
 * }} AdapterValidation
 */

/**
 * Validate one adapter against the frozen `ProviderAdapter` interface.
 *
 * @param {unknown} adapter
 * @returns {AdapterValidation}
 */
export function validateProviderAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    return {
      ok: false,
      code: REGISTRY_ERROR_CODES.INVALID_ADAPTER,
      id: '',
      message: 'A provider adapter must be an object with id/discover/resolveById.',
    };
  }
  const record = /** @type {Record<string, any>} */ (adapter);
  const id = normalizeProviderId(record.id);
  if (id === '') {
    return {
      ok: false,
      code: REGISTRY_ERROR_CODES.INVALID_ADAPTER,
      id: '',
      message: 'A provider adapter needs a single-segment id such as "dsh".',
    };
  }
  if (typeof record.discover !== 'function') {
    return {
      ok: false,
      code: REGISTRY_ERROR_CODES.INVALID_ADAPTER,
      id,
      message: `Provider "${id}" is missing discover().`,
    };
  }
  if (typeof record.resolveById !== 'function') {
    return {
      ok: false,
      code: REGISTRY_ERROR_CODES.INVALID_ADAPTER,
      id,
      message: `Provider "${id}" is missing resolveById().`,
    };
  }
  return { ok: true, code: REGISTRY_ERROR_CODES.OK, id, message: '' };
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   id: string,
 *   discover(options?: Record<string, any>): Promise<any>,
 *   resolveById(sessionId: string, options?: Record<string, any>): Promise<any>,
 * }} ProviderAdapter
 */

/**
 * @param {{ adapters?: ProviderAdapter[] | Map<string, ProviderAdapter> | Record<string, ProviderAdapter> }} [config]
 */
export function createProviderRegistry(config = {}) {
  const cfg = toOptions(config);
  /** @type {Map<string, ProviderAdapter>} */
  const byId = new Map();

  for (const raw of collectAdapters(cfg.adapters)) {
    const validation = validateProviderAdapter(raw);
    if (!validation.ok) throw new TypeError(`${validation.code}: ${validation.message}`);
    if (byId.has(validation.id)) {
      throw new TypeError(`${REGISTRY_ERROR_CODES.DUPLICATE_PROVIDER}: ${validation.id}`);
    }
    byId.set(validation.id, /** @type {ProviderAdapter} */ (raw));
  }

  if (byId.size === 0) {
    throw new TypeError(`${REGISTRY_ERROR_CODES.NO_PROVIDERS}: at least one provider adapter is required.`);
  }

  /** @returns {string[]} */
  function listProviders() {
    return [...byId.keys()];
  }

  /** @param {unknown} id @returns {boolean} */
  function has(id) {
    const normalized = normalizeProviderId(id);
    return normalized !== '' && byId.has(normalized);
  }

  /** @param {unknown} id @returns {ProviderAdapter | null} */
  function get(id) {
    const normalized = normalizeProviderId(id);
    if (normalized === '') return null;
    return byId.get(normalized) ?? null;
  }

  /**
   * Enumerate every requested provider. `complete` is the Wave 2 signal: only
   * a complete enumeration may be used to retire a disappeared source.
   *
   * @param {{ peekWorkspace?: boolean, [key: string]: any }} [options]
   *   `peekWorkspace` is passed through to every adapter (default `true`).
   * @returns {Promise<{
   *   descriptors: any[],
   *   byProvider: Record<string, number>,
   *   errors: Array<{ provider: string | null, code: string, message: string }>,
   *   complete: boolean,
   * }>}
   */
  async function discoverAll(options = {}) {
    const opts = toOptions(options);
    const requested = normalizeRequestedProviders(opts.providers);
    const targets = requested === null ? listProviders() : requested;

    /** @type {any[]} */
    const descriptors = [];
    /** @type {Record<string, number>} */
    const byProvider = {};
    /** @type {Array<{ provider: string | null, code: string, message: string }>} */
    const errors = [];
    const seen = new Set();
    let complete = true;

    if (targets.length === 0) {
      errors.push({
        provider: null,
        code: REGISTRY_ERROR_CODES.NO_PROVIDERS,
        message: 'No target providers were requested.',
      });
      return { descriptors, byProvider, errors, complete: false };
    }

    /** @type {string[]} */
    const enabled = [];
    for (const id of targets) {
      if (!byId.has(id)) {
        errors.push({
          provider: id,
          code: REGISTRY_ERROR_CODES.PROVIDER_NOT_ENABLED,
          message: `Provider "${id}" is not registered in this registry.`,
        });
        complete = false;
        continue;
      }
      enabled.push(id);
    }

    // Discovery must sniff full workspace metadata unless the caller explicitly
    // opts out; `peekWorkspace: true` is the default passed to every adapter.
    const adapterOptions = { ...opts, peekWorkspace: opts.peekWorkspace !== false };
    delete adapterOptions.providers;

    for (const id of enabled) {
      byProvider[id] = 0;
      /** @type {{ descriptors: any[], complete: boolean }} */
      let result;
      try {
        const adapter = /** @type {ProviderAdapter} */ (byId.get(id));
        result = unwrapDiscoveryResult(await adapter.discover({ ...adapterOptions }));
      } catch (error) {
        errors.push({
          provider: id,
          code:
            error instanceof TypeError
              ? REGISTRY_ERROR_CODES.INVALID_DISCOVERY_RESULT
              : REGISTRY_ERROR_CODES.DISCOVERY_FAILED,
          message: errorMessage(error),
        });
        complete = false;
        continue;
      }

      if (result.complete !== true) complete = false;
      for (const item of result.descriptors) {
        const descriptor = adoptDescriptor(id, item);
        if (descriptor === null) continue;
        const key = `${id}\u0000${asText(descriptor.sessionId)}\u0000${asText(descriptor.sourcePath)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        descriptors.push(descriptor);
        byProvider[id] = (byProvider[id] ?? 0) + 1;
      }
    }

    return { descriptors, byProvider, errors, complete: complete && errors.length === 0 };
  }

  /**
   * Resolve one session id.
   *
   * @param {string} sessionId
   * @param {Record<string, any>} [options] `{ provider = 'auto', ...adapterOptions }`
   * @returns {Promise<
   *   | { ok: true, code: string, descriptor: any }
   *   | { ok: false, code: string, descriptor: null, candidates?: any[], errors?: any[] }
   * >}
   */
  async function resolveById(sessionId, options = {}) {
    const opts = toOptions(options);
    const id = asText(sessionId).trim();
    if (!isSafeSessionId(id)) {
      return { ok: false, code: REGISTRY_ERROR_CODES.INVALID_SESSION_ID, descriptor: null };
    }

    const requestedRaw = asText(opts.provider).trim().toLowerCase();
    const requested = requestedRaw === '' ? AUTO_PROVIDER : requestedRaw;
    const adapterOptions = { ...opts };
    delete adapterOptions.provider;

    if (requested !== AUTO_PROVIDER) {
      const adapter = normalizeProviderId(requested) === '' ? null : byId.get(requested);
      if (!adapter) {
        return { ok: false, code: REGISTRY_ERROR_CODES.PROVIDER_NOT_ENABLED, descriptor: null };
      }
      try {
        const descriptor = adoptDescriptor(requested, await adapter.resolveById(id, { ...adapterOptions }));
        if (!descriptor) return { ok: false, code: REGISTRY_ERROR_CODES.SESSION_NOT_FOUND, descriptor: null };
        return { ok: true, code: REGISTRY_ERROR_CODES.OK, descriptor };
      } catch (error) {
        return {
          ok: false,
          code: REGISTRY_ERROR_CODES.RESOLVE_FAILED,
          descriptor: null,
          errors: [{ provider: requested, code: REGISTRY_ERROR_CODES.RESOLVE_FAILED, message: errorMessage(error) }],
        };
      }
    }

    /** @type {Array<{ provider: string, descriptor: any }>} */
    const hits = [];
    /** @type {Array<{ provider: string, code: string, message: string }>} */
    const failures = [];

    for (const [providerId, adapter] of byId) {
      try {
        const descriptor = adoptDescriptor(providerId, await adapter.resolveById(id, { ...adapterOptions }));
        if (descriptor) hits.push({ provider: providerId, descriptor });
      } catch (error) {
        failures.push({
          provider: providerId,
          code: REGISTRY_ERROR_CODES.RESOLVE_FAILED,
          message: errorMessage(error),
        });
      }
    }

    if (hits.length > 1) {
      return {
        ok: false,
        code: REGISTRY_ERROR_CODES.AMBIGUOUS_SESSION_ID,
        candidates: hits.map((hit) => hit.descriptor),
        descriptor: null,
      };
    }
    if (hits.length === 1) {
      return { ok: true, code: REGISTRY_ERROR_CODES.OK, descriptor: hits[0].descriptor };
    }
    if (failures.length > 0) {
      return { ok: false, code: REGISTRY_ERROR_CODES.RESOLVE_FAILED, descriptor: null, errors: failures };
    }
    return { ok: false, code: REGISTRY_ERROR_CODES.SESSION_NOT_FOUND, descriptor: null };
  }

  return Object.freeze({
    listProviders,
    has,
    get,
    discoverAll,
    resolveById,
  });
}

// ---------------------------------------------------------------------------
// Convenience factory
// ---------------------------------------------------------------------------

/**
 * Build a registry from the bundled adapters. Listing only `['dsh', 'agy']`
 * is the dual-end trim: no Codex adapter is ever constructed, so nothing can
 * leak a Codex descriptor or answer a Codex lookup.
 *
 * @param {{
 *   providers?: string[],
 *   dshHome?: string,
 *   agyHome?: string,
 *   brainRoot?: string,
 *   codexHome?: string,
 *   sessionsRoot?: string,
 *   maxEntries?: number,
 *   peekWorkspace?: boolean,
 *   [key: string]: any,
 * }} [config]
 */
export function createDefaultProviderRegistry(config = {}) {
  const cfg = toOptions(config);
  const requested =
    cfg.providers === undefined || cfg.providers === null
      ? [...DEFAULT_PROVIDER_IDS]
      : normalizeRequestedProviders(cfg.providers);

  if (requested === null || requested.length === 0) {
    throw new TypeError(`${REGISTRY_ERROR_CODES.NO_PROVIDERS}: providers must list at least one provider id.`);
  }

  /** @type {ProviderAdapter[]} */
  const adapters = [];
  for (const id of requested) {
    const factory = PROVIDER_FACTORIES[/** @type {keyof typeof PROVIDER_FACTORIES} */ (id)];
    if (typeof factory !== 'function') {
      throw new TypeError(`${REGISTRY_ERROR_CODES.UNKNOWN_PROVIDER}: ${id}`);
    }
    adapters.push(factory(cfg));
  }

  return createProviderRegistry({ adapters });
}

export default createProviderRegistry;
