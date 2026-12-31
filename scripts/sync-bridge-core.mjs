#!/usr/bin/env node
/**
 * Dual-repo drift contract engine (tri bridge <-> dual bridge).
 *
 * Modes (declared in scripts/bridge-sync-manifest.json):
 *   - exact:      LF-normalized byte equality for shared core / thin-client files
 *   - projection: deterministic product projection (hooks, read-guard, UI)
 *   - contract:   behavior-contract markers (doctor.mjs)
 *   - forbidden:  ban scan of the dual repo (codex_* tools, peer/codex route, Codex driver)
 *
 * Usage:
 *   node scripts/sync-bridge-core.mjs [--check] [--peer <path>] [--json]
 *   node scripts/sync-bridge-core.mjs --write [--peer <path>] [--json]
 *
 * Default behaviour is read-only `--check` against `../dsh-agy-bridge`.
 * `--write` is the only mode that writes, and it validates the target repo
 * identity and refuses symlink path components / escapes before touching disk.
 *
 * Zero external dependencies; Node >= 22 built-ins only.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

/** Repository root of the tri-bridge (this checkout). */
export const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, '..');
/** Default manifest next to this script. */
export const DEFAULT_MANIFEST_PATH = join(SCRIPT_DIR, 'bridge-sync-manifest.json');

/** Canonical entry ids required by the declared contract. */
export const REQUIRED_IDS = Object.freeze({
  exact: Object.freeze([
    'economy-core',
    'host-progress',
    'agy-provider',
    'dialogue-workspace-policy',
    'external-agy-fast',
    'fast-mcp-entry',
    'fast-session-start',
    'vendor-agy-fast',
    'progress-rules',
    'l2-worker-supervisor',
    'archive-policy',
    'conversation-service',
  ]),
  projection: Object.freeze([
    'pilot-policy',
    'wait-contract',
    'inline-source-scan',
    'dialogue-source-reader',
    'apply-global-permissions',
    'hooks-json',
    'read-guard',
    'ui-cli-sessions',
    'ui-src',
  ]),
  contract: Object.freeze(['tool-catalog', 'doctor', 'plugin-settings']),
  forbidden: Object.freeze([
    'peer-forbidden-codex-tools',
    'peer-forbidden-peer-codex-route',
    'peer-forbidden-codex-driver',
  ]),
});

const MODES = Object.freeze(['exact', 'projection', 'contract', 'forbidden']);
const KNOWN_PROJECTIONS = new Set([
  'wait-contract-codex-caller',
  'inline-source-scan-policy-import',
  'dialogue-source-reader-codex-provider',
  'hooks-post-tool-narrow',
  'read-guard-dual-discovery',
  'ui-product-markers',
  'ui-source-product',
  'dual-settings-policy',
]);
const KNOWN_CONTRACTS = new Set([
  'doctor-production-live-fast-probe',
  'tool-catalog-dual-precision',
  'plugin-settings-dual-protocol',
]);
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', '.gate-logs', 'dist']);
const READ_GUARD_DISCOVERY_MARKER = '/*__READ_GUARD_DISCOVERY_PROBE__*/\n';

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function syncError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** LF normalization shared by every byte comparison. */
export function normalizeLf(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** SHA-256 of the LF-normalized UTF-8 bytes. */
export function sha256Lf(input) {
  return createHash('sha256').update(Buffer.from(normalizeLf(input), 'utf8')).digest('hex');
}

function isSafeRelativePath(value) {
  if (!isNonEmptyString(value)) return false;
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
  return !normalized.split('/').includes('..');
}

/** A repo-relative path such as the default sibling `../dsh-agy-bridge`. */
function isNonAbsolutePath(value) {
  if (!isNonEmptyString(value)) return false;
  const normalized = value.replace(/\\/g, '/');
  return !normalized.startsWith('/') && !/^[A-Za-z]:/.test(normalized);
}

function resolveInside(root, relativePath, label = 'path') {
  if (!isSafeRelativePath(relativePath)) {
    throw syncError('UNSAFE_PATH', `${label} escapes its repository root: ${String(relativePath)}`);
  }
  const rootAbs = resolve(root);
  const target = resolve(rootAbs, relativePath);
  const rel = relative(rootAbs, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw syncError('UNSAFE_PATH', `${label} escapes its repository root: ${String(relativePath)}`);
  }
  return target;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wildcardToRegExp(pattern) {
  return new RegExp(`^${escapeRegExp(pattern).replace(/\\\*/g, '.*').replace(/\\\?/g, '.')}$`);
}

function compilePattern(spec, { regexKey = 'regex' } = {}) {
  if (!isPlainObject(spec)) throw new Error('pattern spec must be an object');
  const source = spec[regexKey];
  if (!isNonEmptyString(source)) throw new Error(`pattern missing ${regexKey}`);
  const flags = typeof spec.flags === 'string' ? spec.flags : '';
  return new RegExp(source, flags);
}

function stableSort(value) {
  if (Array.isArray(value)) return value.map(stableSort);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableSort(value[key]);
    return out;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableSort(value));
}

/* ------------------------------------------------------------------ *
 * Manifest loading / validation
 * ------------------------------------------------------------------ */

function validateEntries(mode, entries, errors, seenIds) {
  if (!Array.isArray(entries)) {
    errors.push(`mode "${mode}" must be an array`);
    return;
  }
  for (const [index, entry] of entries.entries()) {
    const label = `${mode}[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    if (!isNonEmptyString(entry.id)) errors.push(`${label} needs a non-empty id`);
    else if (seenIds.has(entry.id)) errors.push(`duplicate entry id: ${entry.id}`);
    else seenIds.add(entry.id);

    if (mode === 'exact') {
      if (entry.kind === 'glob') {
        if (!isSafeRelativePath(entry.sourceDir)) errors.push(`${label}.sourceDir must be a safe relative path`);
        if (!isSafeRelativePath(entry.peerDir)) errors.push(`${label}.peerDir must be a safe relative path`);
        if (!isNonEmptyString(entry.pattern)) errors.push(`${label}.pattern must be a non-empty glob`);
      } else {
        if (!isSafeRelativePath(entry.source)) errors.push(`${label}.source must be a safe relative path`);
        if (!isSafeRelativePath(entry.peer)) errors.push(`${label}.peer must be a safe relative path`);
      }
    } else if (mode === 'projection') {
      const isGlob = entry.kind === 'glob';
      if (isGlob) {
        if (!isSafeRelativePath(entry.sourceDir)) errors.push(`${label}.sourceDir must be a safe relative path`);
        if (!isSafeRelativePath(entry.peerDir)) errors.push(`${label}.peerDir must be a safe relative path`);
        if (!isNonEmptyString(entry.pattern)) errors.push(`${label}.pattern must be a non-empty glob`);
      } else {
        if (!isSafeRelativePath(entry.source)) errors.push(`${label}.source must be a safe relative path`);
        if (!isSafeRelativePath(entry.peer)) errors.push(`${label}.peer must be a safe relative path`);
      }
      if (!KNOWN_PROJECTIONS.has(entry.projection)) {
        errors.push(`${label}.projection is unknown: ${String(entry.projection)}`);
      }
      if (entry.options !== undefined && !isPlainObject(entry.options)) {
        errors.push(`${label}.options must be an object when present`);
      }
    } else if (mode === 'contract') {
      if (!isSafeRelativePath(entry.source)) errors.push(`${label}.source must be a safe relative path`);
      if (!isSafeRelativePath(entry.peer)) errors.push(`${label}.peer must be a safe relative path`);
      if (!KNOWN_CONTRACTS.has(entry.contract)) {
        errors.push(`${label}.contract is unknown: ${String(entry.contract)}`);
      }
      const requirements = entry.requirements;
      if (!isPlainObject(requirements)) {
        errors.push(`${label}.requirements must be an object`);
      } else {
        for (const side of ['source', 'peer']) {
          const list = requirements[side];
          if (!Array.isArray(list) || list.length === 0) {
            errors.push(`${label}.requirements.${side} must be a non-empty array`);
            continue;
          }
          for (const [reqIndex, req] of list.entries()) {
            if (!isPlainObject(req) || !isNonEmptyString(req.id) || !isNonEmptyString(req.pattern)) {
              errors.push(`${label}.requirements.${side}[${reqIndex}] needs id + pattern`);
              continue;
            }
            try {
              compilePattern(req, { regexKey: 'pattern' });
            } catch (error) {
              errors.push(`${label}.requirements.${side}[${reqIndex}] invalid regex: ${error.message}`);
            }
          }
        }
      }
    } else if (mode === 'forbidden') {
      if (entry.repo !== 'peer' && entry.repo !== 'source') {
        errors.push(`${label}.repo must be "peer" or "source"`);
      }
      if (!Array.isArray(entry.roots) || entry.roots.length === 0) {
        errors.push(`${label}.roots must be a non-empty array`);
      } else {
        for (const [rootIndex, root] of entry.roots.entries()) {
          if (!isSafeRelativePath(root)) errors.push(`${label}.roots[${rootIndex}] must be a safe relative path`);
        }
      }
      if (!Array.isArray(entry.patterns) || entry.patterns.length === 0) {
        errors.push(`${label}.patterns must be a non-empty array`);
      } else {
        for (const [patternIndex, pattern] of entry.patterns.entries()) {
          if (!isPlainObject(pattern) || !isNonEmptyString(pattern.id)) {
            errors.push(`${label}.patterns[${patternIndex}] needs an id`);
            continue;
          }
          try {
            compilePattern(pattern);
          } catch (error) {
            errors.push(`${label}.patterns[${patternIndex}] invalid regex: ${error.message}`);
          }
        }
      }
    }
  }
}

/**
 * Structural validation of a manifest object.
 * @param {unknown} manifest
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateManifest(manifest) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return { ok: false, errors: ['manifest must be a JSON object'] };
  }
  if (manifest.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!isNonEmptyString(manifest.name)) errors.push('name must be a non-empty string');
  if (!isPlainObject(manifest.sourceRepo) || !isNonEmptyString(manifest.sourceRepo.packageName)) {
    errors.push('sourceRepo.packageName must be a non-empty string');
  }
  if (!isPlainObject(manifest.peerRepo) || !isNonEmptyString(manifest.peerRepo.packageName)) {
    errors.push('peerRepo.packageName must be a non-empty string');
  }
  if (!isPlainObject(manifest.peerRepo) || !isNonAbsolutePath(manifest.peerRepo.defaultPath)) {
    errors.push('peerRepo.defaultPath must be a relative path');
  }
  const seenIds = new Set();
  for (const mode of MODES) validateEntries(mode, manifest[mode], errors, seenIds);
  return { ok: errors.length === 0, errors };
}

/**
 * Coverage validation: every canonical contract entry id must be declared.
 * @param {unknown} manifest
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateCanonicalCoverage(manifest) {
  const errors = [];
  if (!isPlainObject(manifest)) return { ok: false, errors: ['manifest must be a JSON object'] };
  for (const mode of MODES) {
    const entries = Array.isArray(manifest[mode]) ? manifest[mode] : [];
    const ids = new Set(entries.map((entry) => (entry && entry.id) || ''));
    for (const requiredId of REQUIRED_IDS[mode]) {
      if (!ids.has(requiredId)) errors.push(`mode "${mode}" is missing required entry "${requiredId}"`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Read + validate the manifest. Canonical coverage is enforced by default.
 * @param {string} [manifestPath]
 * @param {{requireCanonical?: boolean}} [options]
 */
export function loadManifest(manifestPath = DEFAULT_MANIFEST_PATH, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const file = resolve(manifestPath);
  if (!existsSync(file)) throw syncError('MANIFEST_MISSING', `manifest not found: ${file}`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw syncError('MANIFEST_INVALID', `manifest is not valid JSON: ${file} (${error.message})`);
  }
  const validation = validateManifest(manifest);
  if (!validation.ok) {
    throw syncError('MANIFEST_INVALID', `manifest validation failed:\n- ${validation.errors.join('\n- ')}`);
  }
  if (opts.requireCanonical !== false) {
    const coverage = validateCanonicalCoverage(manifest);
    if (!coverage.ok) {
      throw syncError('MANIFEST_INCOMPLETE', `manifest coverage failed:\n- ${coverage.errors.join('\n- ')}`);
    }
  }
  return manifest;
}

/* ------------------------------------------------------------------ *
 * Safe filesystem access
 * ------------------------------------------------------------------ */

function listFilesRecursive(dirAbs, pattern = '*') {
  const matcher = wildcardToRegExp(pattern);
  const files = [];
  const walk = (currentAbs, relDir) => {
    for (const entry of readdirSync(currentAbs, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = join(currentAbs, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw syncError('SYMLINK_ESCAPE', `refusing symlink during directory scan: ${abs}`);
      }
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile() && (matcher.test(entry.name) || matcher.test(rel))) {
        files.push(rel);
      }
    }
  };
  walk(dirAbs, '');
  files.sort();
  return files;
}

function readRepoFile(root, relativePath, label) {
  const abs = resolveInside(root, relativePath, label);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st) return { ok: false, reason: 'missing', abs };
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink', abs };
  if (!st.isFile()) return { ok: false, reason: 'not-file', abs };
  try {
    return { ok: true, text: readFileSync(abs, 'utf8'), abs };
  } catch (error) {
    return { ok: false, reason: `unreadable:${error.message}`, abs };
  }
}

/* ------------------------------------------------------------------ *
 * exact mode
 * ------------------------------------------------------------------ */

function checkExactFile({ repoRoot, peerRepo, entry }) {
  const src = readRepoFile(repoRoot, entry.source, 'source');
  const peer = readRepoFile(peerRepo, entry.peer, 'peer');
  if (!src.ok || !peer.ok) {
    const detail = !src.ok
      ? `source ${src.reason}: ${entry.source}`
      : `peer ${peer.reason}: ${entry.peer}`;
    return {
      id: entry.id,
      mode: 'exact',
      ok: false,
      status: 'MISSING',
      source: entry.source,
      peer: entry.peer,
      detail,
    };
  }
  const sourceSha256 = sha256Lf(src.text);
  const peerSha256 = sha256Lf(peer.text);
  const ok = normalizeLf(src.text) === normalizeLf(peer.text);
  return {
    id: entry.id,
    mode: 'exact',
    ok,
    status: ok ? 'ok' : 'DIFF',
    source: entry.source,
    peer: entry.peer,
    sourceSha256,
    peerSha256,
    detail: ok
      ? `LF bytes match (${sourceSha256.slice(0, 12)}…)`
      : `LF bytes differ (source ${sourceSha256.slice(0, 12)}… != peer ${peerSha256.slice(0, 12)}…)`,
  };
}

function checkExactGlob({ repoRoot, peerRepo, entry }) {
  const srcDir = resolveInside(repoRoot, entry.sourceDir, 'sourceDir');
  const peerDir = resolveInside(peerRepo, entry.peerDir, 'peerDir');
  const srcSt = lstatSync(srcDir, { throwIfNoEntry: false });
  const peerSt = lstatSync(peerDir, { throwIfNoEntry: false });
  if (!srcSt || !srcSt.isDirectory()) {
    return {
      id: entry.id,
      mode: 'exact',
      kind: 'glob',
      ok: false,
      status: 'MISSING',
      detail: `source directory missing: ${entry.sourceDir}`,
    };
  }
  if (!peerSt || !peerSt.isDirectory()) {
    return {
      id: entry.id,
      mode: 'exact',
      kind: 'glob',
      ok: false,
      status: 'MISSING',
      detail: `peer directory missing: ${entry.peerDir}`,
    };
  }
  const srcFiles = listFilesRecursive(srcDir, entry.pattern);
  const peerFiles = listFilesRecursive(peerDir, entry.pattern);
  const fileSet = new Set([...srcFiles, ...peerFiles]);
  const fileResults = [];
  for (const rel of [...fileSet].sort()) {
    const inSrc = srcFiles.includes(rel);
    const inPeer = peerFiles.includes(rel);
    if (!inSrc || !inPeer) {
      fileResults.push({
        file: rel,
        ok: false,
        status: !inSrc ? 'missing-source' : 'missing-peer',
      });
      continue;
    }
    const src = readRepoFile(repoRoot, `${entry.sourceDir}/${rel}`, 'source');
    const peer = readRepoFile(peerRepo, `${entry.peerDir}/${rel}`, 'peer');
    if (!src.ok || !peer.ok) {
      fileResults.push({
        file: rel,
        ok: false,
        status: !src.ok ? `source-${src.reason}` : `peer-${peer.reason}`,
      });
      continue;
    }
    const ok = normalizeLf(src.text) === normalizeLf(peer.text);
    fileResults.push({
      file: rel,
      ok,
      status: ok ? 'ok' : 'DIFF',
      sourceSha256: sha256Lf(src.text),
      peerSha256: sha256Lf(peer.text),
    });
  }
  const ok = fileResults.length > 0 && fileResults.every((item) => item.ok);
  return {
    id: entry.id,
    mode: 'exact',
    kind: 'glob',
    ok,
    status: ok ? 'ok' : 'DIFF',
    sourceDir: entry.sourceDir,
    peerDir: entry.peerDir,
    files: fileResults,
    detail: ok
      ? `${fileResults.length} files match after LF normalization`
      : `${fileResults.filter((item) => !item.ok).length}/${fileResults.length} files differ or are missing`,
  };
}

/* ------------------------------------------------------------------ *
 * projection mode
 * ------------------------------------------------------------------ */

function applyTokenReplacements(text, replacements) {
  let out = String(text);
  if (!Array.isArray(replacements)) return out;
  for (const pair of replacements) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    out = out.split(String(pair[0])).join(String(pair[1]));
  }
  return out;
}

function stripToolsFromText(text, tools) {
  let out = String(text);
  if (!Array.isArray(tools)) return out;
  for (const tool of tools) {
    if (!isNonEmptyString(tool)) continue;
    const escaped = escapeRegExp(tool);
    out = out.replace(new RegExp(`\\|?${escaped}\\|?`, 'g'), '');
  }
  return out;
}

function normalizeHookString(text, options) {
  const replaced = applyTokenReplacements(text, options.tokenReplacements);
  return stripToolsFromText(replaced, options.stripTools);
}

function projectHooksText(text, options = {}) {
  const parsed = JSON.parse(text);
  if (!isPlainObject(parsed)) throw new Error('hooks.json projection requires a JSON object');
  const prefix = isNonEmptyString(options.canonicalPrefix) ? options.canonicalPrefix : 'dsh-bridge-';
  const narrowList = Array.isArray(options.narrowPostToolUse) && options.narrowPostToolUse.length > 0
    ? options.narrowPostToolUse.map(String)
    : ['dsh_wait', 'dsh_create_session'];
  const narrowMatcher = narrowList.join('|');
  const projected = {};
  for (const [rawKey, rawGroup] of Object.entries(parsed)) {
    const key = rawKey.startsWith('dsh-agy-bridge-')
      ? `${prefix}${rawKey.slice('dsh-agy-bridge-'.length)}`
      : rawKey;
    if (!isPlainObject(rawGroup)) {
      projected[key] = rawGroup;
      continue;
    }
    const group = {};
    for (const [eventName, rules] of Object.entries(rawGroup)) {
      if (!Array.isArray(rules)) {
        group[eventName] = rules;
        continue;
      }
      group[eventName] = rules.map((rule) => {
        if (!isPlainObject(rule)) return rule;
        const out = { ...rule };
        if (eventName === 'PostToolUse') {
          out.matcher = narrowMatcher;
        } else if (typeof out.matcher === 'string') {
          out.matcher = normalizeHookString(out.matcher, options);
        }
        if (Array.isArray(out.hooks)) {
          out.hooks = out.hooks.map((hook) => {
            if (!isPlainObject(hook)) return hook;
            const next = { ...hook };
            if (typeof next.command === 'string') next.command = normalizeHookString(next.command, options);
            return next;
          });
        }
        return out;
      });
    }
    projected[key] = group;
  }
  const projectedText = stableStringify(projected);
  for (const tool of Array.isArray(options.stripTools) ? options.stripTools : []) {
    if (isNonEmptyString(tool) && projectedText.includes(tool)) {
      throw new Error(`hooks projection still contains stripped tool: ${tool}`);
    }
  }
  return { projectedText, structured: projected };
}

function maskReadGuardDiscovery(text, options = {}) {
  const startMatch = /function\s+resolveBridgeConfigPaths?\s*\(/.exec(text);
  if (!startMatch) throw new Error('resolveBridgeConfigPath(s) function missing');
  const start = startMatch.index;
  const end = text.indexOf('function buildWholeReadReason', start);
  if (end < 0) throw new Error('buildWholeReadReason boundary missing after discovery probe');
  const block = text.slice(start, end);
  const masked = `${text.slice(0, start)}${READ_GUARD_DISCOVERY_MARKER}${text.slice(end)}`;
  return { block, masked };
}

function projectReadGuardText(text, side, options = {}) {
  const normalized = normalizeLf(text);
  const { block, masked } = maskReadGuardDiscovery(normalized, options);
  if (!/export\s+function\s+isBridgeConfigOnline\s*\(/.test(block)) {
    throw new Error('discovery probe block does not export isBridgeConfigOnline');
  }
  const requiredFiles =
    side === 'source'
      ? Array.isArray(options.sourceDiscoveryFiles)
        ? options.sourceDiscoveryFiles
        : []
      : Array.isArray(options.peerDiscoveryFiles)
        ? options.peerDiscoveryFiles
        : [];
  const missing = requiredFiles.filter((file) => typeof file === 'string' && !block.includes(file));
  if (missing.length > 0) {
    throw new Error(`discovery probe block is missing discovery file(s): ${missing.join(', ')}`);
  }
  return { masked, block, missing };
}

function projectUiMarkersText(text, options = {}) {
  const required = Array.isArray(options.required) ? options.required : [];
  const forbidden = Array.isArray(options.forbidden) ? options.forbidden : [];
  const matched = [];
  const missing = [];
  for (const spec of required) {
    const regex = compilePattern(spec, { regexKey: 'pattern' });
    if (regex.test(text)) matched.push(spec.id);
    else missing.push(spec.id);
  }
  const violations = [];
  for (const spec of forbidden) {
    const regex = compilePattern(spec, { regexKey: 'pattern' });
    const match = regex.exec(text);
    if (match) violations.push(`${spec.id}:${String(match[0]).slice(0, 60)}`);
  }
  return {
    ok: missing.length === 0 && violations.length === 0,
    signature: matched.sort().join(','),
    missing,
    violations,
  };
}

function stripCommentOnlyLines(lines) {
  const out = [];
  let inBlock = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (inBlock) {
      if (trimmed.includes('*/')) inBlock = false;
      continue;
    }
    if (trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true;
      continue;
    }
    out.push(raw);
  }
  return out;
}

function applyImportAliases(text, aliases) {
  let out = text;
  if (!isPlainObject(aliases)) return out;
  for (const [from, to] of Object.entries(aliases)) {
    if (!isNonEmptyString(from) || !isNonEmptyString(to)) continue;
    out = out.split(`'${from}'`).join(`'${to}'`).split(`"${from}"`).join(`"${to}"`);
  }
  return out;
}

function stripCallerCapLines(lines, names) {
  if (!Array.isArray(names) || names.length === 0) return lines;
  const out = [];
  let inCaps = false;
  for (const line of lines) {
    if (!inCaps && /(?:export\s+)?const\s+CALLER_WAIT_CAPS\s*=\s*Object\.freeze\(\{/.test(line)) {
      inCaps = true;
      out.push(line);
      continue;
    }
    if (inCaps) {
      const trimmed = line.trim();
      if (trimmed.startsWith('});')) {
        inCaps = false;
        out.push(line);
        continue;
      }
      const keyMatch = /^(?:['"]([^'"]+)['"]|([A-Za-z0-9_$]+))\s*:/.exec(trimmed);
      const key = keyMatch ? keyMatch[1] ?? keyMatch[2] : '';
      if (names.includes(key)) continue;
    }
    out.push(line);
  }
  return out;
}

function stripNamedArrayValues(text, mapping) {
  let out = text;
  if (!isPlainObject(mapping)) return out;
  for (const [name, values] of Object.entries(mapping)) {
    if (!isNonEmptyString(name) || !Array.isArray(values) || values.length === 0) continue;
    const pattern = new RegExp(
      `((?:export\\s+)?const\\s+${escapeRegExp(name)}\\s*=\\s*Object\\.freeze\\(\\[)([\\s\\S]*?)(\\]\\s*\\)\\s*;)`,
    );
    out = out.replace(pattern, (match, head, body, tail) => {
      const drop = new Set(values.map((value) => String(value)));
      const kept = body
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '')
        .filter((item) => !drop.has(item.replace(/^['"]|['"]$/g, '')));
      return `${head}${kept.join(', ')}${tail}`;
    });
  }
  return out;
}

function projectSourceCodeText(text, options = {}) {
  let lines = normalizeLf(text).split('\n');
  if (options.ignoreComments !== false) lines = stripCommentOnlyLines(lines);
  if (Array.isArray(options.stripCallerCaps)) lines = stripCallerCapLines(lines, options.stripCallerCaps);
  let projected = lines.join('\n');
  if (isPlainObject(options.importAliases)) projected = applyImportAliases(projected, options.importAliases);
  if (Array.isArray(options.tokenReplacements)) {
    projected = applyTokenReplacements(projected, options.tokenReplacements);
  }
  if (isPlainObject(options.stripArrayValues)) projected = stripNamedArrayValues(projected, options.stripArrayValues);
  return projected
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .filter((line) => line.trim() !== '')
    .join('\n');
}

// Project only known product differences. Never strip text from the peer:
// every remaining line, including shared logic and UI strings, must match.
export function projectDualSettings(file, text) {
  switch (file) {
    case 'pilot-policy.mjs':
      return text
        .replace("const DEFAULT_PRODUCT_SCOPE = 'dsh-agy-codex';", "const DEFAULT_PRODUCT_SCOPE = 'dsh-agy-bridge';")
        .replace('The four independent', 'The three independent')
        .replace(/  Object\.freeze\(\{\n    key: 'pilots\.codexLongWait',[\s\S]+?\n  \}\),\n/, '')
        .replace(/    if \(dual && definition\.pilotId === 'codexLongWait'\) \{[\s\S]+?\n    \} else \{\n([\s\S]+?)\n    \}\n\n    if \(!capabilityResolved\)/, (_, body) =>
          body.replace(/^  /gm, '') + '\n\n    if (!capabilityResolved)')
        .replace(/    const fixedProductBoundary = dual && definition\.pilotId === 'codexLongWait';\n    if \(!fixedProductBoundary\) \{\n([\s\S]+?)\n    \}/, (_, body) => body.replace(/^  /gm, ''));
    case 'panel-preferences.mjs':
      return text
        .replace('(5 fields)', '(4 fields)')
        .replace("  'modelScene.codexModel',\n", '')
        .replace('/** Flatten', `// Accept only fields that this product can render, including older host packets.
const PILOT_IDS = new Set(['asyncEventWake', 'bridgeCapsule', 'autoArchiveOldSession']);

export function supportsPanelField(key, endpoint) {
  if (endpoint && endpoint !== 'dsh' && endpoint !== 'agy') return false;
  if (typeof key !== 'string') return false;
  if (key.startsWith('pilots.')) return PILOT_IDS.has(key.slice(7));
  if (key.startsWith('modelScene.')) return HIDDEN_DAILY_MODEL_SCENE_KEYS.includes(key);
  if (key.startsWith('endpointQuota.')) return key.startsWith('endpointQuota.agy.');
  if (/^diagnostics\\..+Status$/.test(key)) return ['diagnostics.dshStatus', 'diagnostics.agyStatus'].includes(key);
  return true;
}

/** Flatten`)
        .replace('      if (seen.has(field.key)) continue;', `      if (!supportsPanelField(field.key, field.endpoint || fieldMetaFor(view, field.key)?.endpoint)) continue;
      if (seen.has(field.key)) continue;`)
        .replace('    if (excluded.has(field.key)) return false;', `    if (!supportsPanelField(field.key, field.endpoint || fieldMetaFor(view, field.key)?.endpoint)) return false;
    if (excluded.has(field.key)) return false;`)
        .replace("if (id !== '' && !ids.includes(id))", 'if (PILOT_IDS.has(id) && !ids.includes(id))');
    case 'bridge-settings.mjs':
      return "import { supportsPanelField } from './panel-preferences.mjs';\n\n" + text
        .replace("  codex: 'Codex',\n", '')
        .replaceAll('(agy|codex)', '(agy)')
        .replace(/  const ids = \['dsh', 'agy', 'codex'\];[\s\S]+?  const allIds = \[\.\.\.ids, \.\.\.extras\];/, '  const allIds = Object.keys(UNIFIED_ENDPOINT_LABELS);')
        .replace(/  Object\.freeze\(\{\n    id: 'codexLongWait',[\s\S]+?\n  \}\),\n/, '')
        .replace("  const forcedUnsupported = definition.id === 'codexLongWait';\n", '')
        .replace("forcedUnsupported\n    ? 'unsupported'\n    : Object.prototype", 'Object.prototype')
        .replace('!forcedUnsupported\n    && entry.effectiveActive', 'entry.effectiveActive')
        .replace(/\/\*\*\n \* Render the diagnostics "experimental automation"[\s\S]+? \*\//, '/** Render supported pilot switches and capability badges. */')
        .replace('4 个独立实验开关', '${PILOT_SWITCH_DEFINITIONS.length} 个独立实验开关')
        .replace('  if (endpoint && !endpointVisible(states, endpoint))', `  if (!supportsPanelField(fieldKey, endpoint)) return '';
  if (endpoint && !endpointVisible(states, endpoint))`)
        .replace(/(Array\.isArray\(preview\.(\w+)\) \? preview\.\2) : \[\];/g, '$1.filter((item) => supportsPanelField(item?.key ?? item)) : [];')
        .replace('未检测到 DSH，已切换为双端自适应文案（AGY / Codex）。', '未检测到 DSH，当前仅显示 AGY 可用设置。')
        .replace('已检测到 DSH，显示三端完整文案（DSH / AGY / Codex）。', '已检测到 DSH，显示 DSH 与 AGY 设置。');
    case 'settings-main.mjs':
      return text
        .replace('  collectPilotIds,', '  collectPilotIds,\n  supportsPanelField,')
        .replace('    const list = Array.isArray(items) ? items : [];', '    const list = Array.isArray(items) ? items.filter((item) => supportsPanelField(item?.key ?? item)) : [];')
        .replace(/        const pilotCount = isRecord\(view\.pilots\)[\s\S]+?\.length;\n/, '        const pilotCount = collectPilotIds({ ...view, pilots: view.pilots || state.snapshot.pilots }).length;\n')
        .replace("id !== '' && id !== 'autoArchiveOldSession'", "supportsPanelField('pilots.' + id) && id !== 'autoArchiveOldSession'")
        .replace(/    const ids = \['dsh', 'agy'\];\n    for \(const id of Object.keys\(states\)\) \{[\s\S]+?\n    \}/, '    const ids = Object.keys(ENDPOINT_LABELS);')
        .replace(/  function viewIsDualProduct\(view\) \{[\s\S]+?\n  \}\n\n/, '')
        .replace('    const dual = viewIsDualProduct(view);\n', '')
        .replace("      if (dual && target !== DEFAULT_DISPATCH_MODEL_TARGET) continue;\n      if (!dual && !isModelEndpointVisible(view, field, target)) continue;", "      if (target !== DEFAULT_DISPATCH_MODEL_TARGET || !isModelEndpointVisible(view, field, target)) continue;");
    default:
      return text;
  }
}

function checkUiSourceProjection({ repoRoot, peerRepo, entry }) {
  const options = entry.options || {};
  const srcDirAbs = resolveInside(repoRoot, entry.sourceDir, 'sourceDir');
  const peerDirAbs = resolveInside(peerRepo, entry.peerDir, 'peerDir');
  const peerSt = lstatSync(peerDirAbs, { throwIfNoEntry: false });
  if (!peerSt || !peerSt.isDirectory()) {
    return {
      id: entry.id,
      mode: 'projection',
      ok: false,
      status: 'MISSING',
      detail: `peer UI source directory missing: ${entry.peerDir}`,
    };
  }
  const requiredFiles = Array.isArray(options.requiredPeerFiles) ? options.requiredPeerFiles : [];
  const peerFiles = listFilesRecursive(peerDirAbs, entry.pattern);
  const missingPeerFiles = requiredFiles.filter((file) => !peerFiles.includes(file));
  const forbidden = Array.isArray(options.forbidden) ? options.forbidden : [];
  const scanSide = (root, dirRel, files) => {
    const violations = [];
    for (const rel of files) {
      const read = readRepoFile(root, `${dirRel}/${rel}`, 'ui-src');
      if (!read.ok) continue;
      for (const spec of forbidden) {
        const regex = compilePattern(spec, { regexKey: 'pattern' });
        if (regex.test(read.text)) violations.push(`${rel}:${spec.id}`);
      }
    }
    return violations;
  };
  const peerViolations = scanSide(peerRepo, entry.peerDir, peerFiles);
  const srcSt = lstatSync(srcDirAbs, { throwIfNoEntry: false });
  let sourcePresent = false;
  let missingSourceFiles = [];
  let sourceViolations = [];
  const differingFiles = [];
  const projectedFiles = requiredFiles.filter((file) => options.productFiles?.includes(file));
  if (srcSt && srcSt.isDirectory()) {
    sourcePresent = true;
    const srcFiles = listFilesRecursive(srcDirAbs, entry.pattern);
    missingSourceFiles = requiredFiles.filter((file) => !srcFiles.includes(file));
    sourceViolations = scanSide(repoRoot, entry.sourceDir, srcFiles);
    for (const file of requiredFiles) {
      if (!srcFiles.includes(file) || !peerFiles.includes(file)) continue;
      const srcRead = readRepoFile(repoRoot, `${entry.sourceDir}/${file}`, 'ui-src');
      const peerRead = readRepoFile(peerRepo, `${entry.peerDir}/${file}`, 'ui-src');
      if (!srcRead.ok || !peerRead.ok) {
        differingFiles.push(file);
        continue;
      }
      const source = normalizeLf(srcRead.text);
      const expected = projectedFiles.includes(file) ? projectDualSettings(file, source) : source;
      if (expected !== normalizeLf(peerRead.text)) {
        differingFiles.push(file);
      }
    }
  } else if (options.optionalSource !== true) {
    return {
      id: entry.id,
      mode: 'projection',
      ok: false,
      status: 'MISSING',
      detail: `source UI source directory missing: ${entry.sourceDir}`,
    };
  }
  const ok =
    missingPeerFiles.length === 0 &&
    peerViolations.length === 0 &&
    missingSourceFiles.length === 0 &&
    sourceViolations.length === 0 &&
    differingFiles.length === 0;
  return {
    id: entry.id,
    mode: 'projection',
    ok,
    status: ok ? 'ok' : 'DIFF',
    source: entry.sourceDir,
    peer: entry.peerDir,
    detail: ok
      ? sourcePresent
        ? `${requiredFiles.length - projectedFiles.length} identical UI files (LF normalized), ${projectedFiles.length} product projections` +
          (projectedFiles.length ? ` (${projectedFiles.join(', ')})` : '')
        : `source UI src absent (single-file UI); peer UI sources satisfy ${requiredFiles.length} required product files`
      : [
          missingPeerFiles.length ? `peer missing: ${missingPeerFiles.join(', ')}` : '',
          peerViolations.length ? `peer forbidden: ${peerViolations.join(', ')}` : '',
          missingSourceFiles.length ? `source missing: ${missingSourceFiles.join(', ')}` : '',
          sourceViolations.length ? `source forbidden: ${sourceViolations.join(', ')}` : '',
          differingFiles.length ? `expected/peer LF bytes differ: ${differingFiles.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('; '),
  };
}

function checkProjectionEntry({ repoRoot, peerRepo, entry }) {
  if (entry.kind === 'glob' && entry.projection === 'ui-source-product') {
    return checkUiSourceProjection({ repoRoot, peerRepo, entry });
  }
  const src = readRepoFile(repoRoot, entry.source, 'source');
  const peer = readRepoFile(peerRepo, entry.peer, 'peer');
  if (!src.ok || !peer.ok) {
    return {
      id: entry.id,
      mode: 'projection',
      ok: false,
      status: 'MISSING',
      detail: !src.ok
        ? `source ${src.reason}: ${entry.source}`
        : `peer ${peer.reason}: ${entry.peer}`,
    };
  }
  const options = entry.options || {};
  try {
    if (entry.projection === 'dual-settings-policy') {
      const expected = projectDualSettings('pilot-policy.mjs', normalizeLf(src.text));
      const ok = expected === normalizeLf(peer.text) && !/codex|三端/i.test(peer.text);
      return {
        id: entry.id, mode: 'projection', ok, status: ok ? 'OK' : 'DRIFT',
        detail: ok ? 'dual pilot policy matches' : 'dual pilot policy differs from the product projection',
      };
    }
    if (
      entry.projection === 'wait-contract-codex-caller' ||
      entry.projection === 'inline-source-scan-policy-import' ||
      entry.projection === 'dialogue-source-reader-codex-provider'
    ) {
      const srcProjected = projectSourceCodeText(src.text, options);
      const peerProjected = projectSourceCodeText(peer.text, options);
      const ok = srcProjected === peerProjected;
      return {
        id: entry.id,
        mode: 'projection',
        ok,
        status: ok ? 'ok' : 'DIFF',
        source: entry.source,
        peer: entry.peer,
        detail: ok
          ? `${entry.projection} projection matches after deterministic source normalization`
          : `${entry.projection} projection differs after deterministic source normalization`,
      };
    }
    if (entry.projection === 'hooks-post-tool-narrow') {
      const srcProjected = projectHooksText(src.text, options);
      const peerProjected = projectHooksText(peer.text, options);
      const ok = srcProjected.projectedText === peerProjected.projectedText;
      return {
        id: entry.id,
        mode: 'projection',
        ok,
        status: ok ? 'ok' : 'DIFF',
        source: entry.source,
        peer: entry.peer,
        detail: ok
          ? 'hooks projection matches (codex_wait stripped, PostToolUse narrowed to dsh_wait|dsh_create_session)'
          : 'hooks projection differs after stripping codex_wait and narrowing PostToolUse',
      };
    }
    if (entry.projection === 'read-guard-dual-discovery') {
      const srcProjected = projectReadGuardText(src.text, 'source', options);
      const peerProjected = projectReadGuardText(peer.text, 'peer', options);
      const ok = srcProjected.masked === peerProjected.masked;
      return {
        id: entry.id,
        mode: 'projection',
        ok,
        status: ok ? 'ok' : 'DIFF',
        source: entry.source,
        peer: entry.peer,
        detail: ok
          ? 'read-guard matches outside the dual-discovery probe block (source probes both discovery files)'
          : 'read-guard differs outside the masked discovery probe block',
      };
    }
    if (entry.projection === 'ui-product-markers') {
      const srcProjected = projectUiMarkersText(src.text, options);
      const peerProjected = projectUiMarkersText(peer.text, options);
      const ok =
        srcProjected.ok &&
        peerProjected.ok &&
        srcProjected.signature === peerProjected.signature;
      const problems = [];
      if (srcProjected.missing.length) problems.push(`source missing markers: ${srcProjected.missing.join(', ')}`);
      if (peerProjected.missing.length) problems.push(`peer missing markers: ${peerProjected.missing.join(', ')}`);
      if (srcProjected.violations.length) problems.push(`source forbidden: ${srcProjected.violations.join(', ')}`);
      if (peerProjected.violations.length) problems.push(`peer forbidden: ${peerProjected.violations.join(', ')}`);
      return {
        id: entry.id,
        mode: 'projection',
        ok,
        status: ok ? 'ok' : 'DIFF',
        source: entry.source,
        peer: entry.peer,
        detail: ok ? `UI product markers match (${srcProjected.signature})` : problems.join('; '),
      };
    }
    return {
      id: entry.id,
      mode: 'projection',
      ok: false,
      status: 'UNSUPPORTED',
      detail: `unknown projection: ${String(entry.projection)}`,
    };
  } catch (error) {
    return {
      id: entry.id,
      mode: 'projection',
      ok: false,
      status: 'ERROR',
      source: entry.source,
      peer: entry.peer,
      detail: error && error.message ? error.message : String(error),
    };
  }
}

/* ------------------------------------------------------------------ *
 * contract mode
 * ------------------------------------------------------------------ */

function checkContractEntry({ repoRoot, peerRepo, entry }) {
  const src = readRepoFile(repoRoot, entry.source, 'source');
  const peer = readRepoFile(peerRepo, entry.peer, 'peer');
  if (!src.ok || !peer.ok) {
    return {
      id: entry.id,
      mode: 'contract',
      ok: false,
      status: 'MISSING',
      detail: !src.ok
        ? `source ${src.reason}: ${entry.source}`
        : `peer ${peer.reason}: ${entry.peer}`,
    };
  }
  const requirements = entry.requirements || {};
  const evaluate = (text, list) => {
    const missing = [];
    for (const req of Array.isArray(list) ? list : []) {
      const regex = compilePattern(req, { regexKey: 'pattern' });
      if (!regex.test(text)) missing.push(req.id);
    }
    return missing;
  };
  const sourceMissing = evaluate(src.text, requirements.source);
  const peerMissing = evaluate(peer.text, requirements.peer);
  const ok = sourceMissing.length === 0 && peerMissing.length === 0;
  const parts = [];
  if (sourceMissing.length) parts.push(`source missing markers: ${sourceMissing.join(', ')}`);
  if (peerMissing.length) parts.push(`peer missing markers: ${peerMissing.join(', ')}`);
  return {
    id: entry.id,
    mode: 'contract',
    ok,
    status: ok ? 'ok' : 'DRIFT',
    source: entry.source,
    peer: entry.peer,
    detail: ok ? `contract ${entry.contract} satisfied on both repos` : parts.join('; '),
  };
}

/* ------------------------------------------------------------------ *
 * forbidden mode
 * ------------------------------------------------------------------ */

function collectScanFiles(rootAbs, rootRel) {
  const target = resolveInside(rootAbs, rootRel, 'scan root');
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isSymbolicLink()) throw syncError('SYMLINK_ESCAPE', `refusing symlink scan root: ${target}`);
  if (st.isFile()) return [rootRel];
  if (!st.isDirectory()) return [];
  return listFilesRecursive(target, '*').map((rel) => `${rootRel}/${rel}`);
}

function checkForbiddenEntry({ repoRoot, peerRepo, entry }) {
  const root = entry.repo === 'source' ? repoRoot : peerRepo;
  const findings = [];
  const scanFiles = [];
  for (const rootRel of Array.isArray(entry.roots) ? entry.roots : []) {
    for (const rel of collectScanFiles(root, rootRel)) scanFiles.push(rel);
  }
  const compiled = (Array.isArray(entry.patterns) ? entry.patterns : []).map((spec) => ({
    id: spec.id,
    regex: compilePattern(spec),
  }));
  let checked = 0;
  for (const rel of scanFiles) {
    const read = readRepoFile(root, rel, 'forbidden scan');
    if (!read.ok) continue;
    if (read.text.includes('\u0000')) continue;
    checked += 1;
    const lines = read.text.split('\n');
    for (const { id, regex } of compiled) {
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex];
        if (!regex.test(line)) continue;
        findings.push({ file: rel, line: lineIndex + 1, pattern: id, excerpt: line.trim().slice(0, 160) });
        if (findings.length >= 100) break;
      }
      if (findings.length >= 100) break;
    }
    if (findings.length >= 100) break;
  }
  const ok = findings.length === 0;
  return {
    id: entry.id,
    mode: 'forbidden',
    ok,
    status: ok ? 'ok' : 'VIOLATION',
    repo: entry.repo,
    checkedFiles: checked,
    findings,
    detail: ok
      ? `no forbidden match in ${checked} scanned file(s)`
      : `${findings.length} forbidden match(es): ${findings
          .slice(0, 5)
          .map((item) => `${item.file}:${item.line}:${item.pattern}`)
          .join('; ')}${findings.length > 5 ? ' …' : ''}`,
  };
}

/* ------------------------------------------------------------------ *
 * Public check / write API
 * ------------------------------------------------------------------ */

function resolvePeerRepo(repoRoot, manifest, options) {
  const override =
    typeof options.peerRepo === 'string' && options.peerRepo.trim() !== ''
      ? options.peerRepo.trim()
      : typeof options.peerPath === 'string' && options.peerPath.trim() !== ''
        ? options.peerPath.trim()
        : manifest.peerRepo.defaultPath;
  return resolve(repoRoot, override);
}

function assertRepoIdentity(rootAbs, expectedPackageName, label) {
  const pkgFile = join(rootAbs, 'package.json');
  if (!existsSync(pkgFile)) {
    throw syncError('REPO_IDENTITY_MISMATCH', `${label} repository missing package.json: ${rootAbs}`);
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  } catch (error) {
    throw syncError('REPO_IDENTITY_MISMATCH', `${label} package.json is not valid JSON: ${error.message}`);
  }
  if (!pkg || pkg.name !== expectedPackageName) {
    throw syncError(
      'REPO_IDENTITY_MISMATCH',
      `${label} repository identity mismatch: expected "${expectedPackageName}", got "${pkg && pkg.name}" at ${rootAbs}`,
    );
  }
}

/**
 * Read-only check over all four modes.
 * @param {{repoRoot?: string, peerRepo?: string, peerPath?: string, manifestPath?: string, manifest?: object}} [options]
 */
export function checkBridgeSync(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const repoRoot = resolve(opts.repoRoot || DEFAULT_REPO_ROOT);
  const manifest = opts.manifest || loadManifest(opts.manifestPath || DEFAULT_MANIFEST_PATH);
  const validation = validateManifest(manifest);
  if (!validation.ok) {
    throw syncError('INVALID_MANIFEST', `manifest validation failed:\n- ${validation.errors.join('\n- ')}`);
  }
  const peerRepo = resolvePeerRepo(repoRoot, manifest, opts);
  const peerSt = statSync(peerRepo, { throwIfNoEntry: false });
  if (!peerSt || !peerSt.isDirectory()) {
    throw syncError('PEER_NOT_FOUND', `peer repository directory not found: ${peerRepo}`);
  }

  const results = { exact: [], projection: [], contract: [], forbidden: [] };
  for (const entry of Array.isArray(manifest.exact) ? manifest.exact : []) {
    results.exact.push(
      entry.kind === 'glob'
        ? checkExactGlob({ repoRoot, peerRepo, entry })
        : checkExactFile({ repoRoot, peerRepo, entry }),
    );
  }
  for (const entry of Array.isArray(manifest.projection) ? manifest.projection : []) {
    results.projection.push(checkProjectionEntry({ repoRoot, peerRepo, entry }));
  }
  for (const entry of Array.isArray(manifest.contract) ? manifest.contract : []) {
    results.contract.push(checkContractEntry({ repoRoot, peerRepo, entry }));
  }
  for (const entry of Array.isArray(manifest.forbidden) ? manifest.forbidden : []) {
    results.forbidden.push(checkForbiddenEntry({ repoRoot, peerRepo, entry }));
  }

  const failures = [];
  for (const mode of MODES) {
    for (const result of results[mode]) {
      if (!result.ok) failures.push({ mode, id: result.id, status: result.status, detail: result.detail });
    }
  }
  const counts = Object.fromEntries(
    MODES.map((mode) => [mode, { total: results[mode].length, failed: results[mode].filter((r) => !r.ok).length }]),
  );
  return {
    ok: failures.length === 0,
    repoRoot,
    peerRepo,
    manifest: manifest.name,
    modes: results,
    counts,
    failures,
  };
}

/**
 * Validate that a write target stays inside the peer root and has no symlink
 * path component. Exported for focused contract tests; production callers use
 * the default node:fs operations.
 */
export function assertSafeWritePath(rootAbs, relativePath, fsOps = {}) {
  const ops = isPlainObject(fsOps) ? fsOps : {};
  const lstat = typeof ops.lstatSync === 'function' ? ops.lstatSync : lstatSync;
  const realpath = typeof ops.realpathSync === 'function' ? ops.realpathSync : realpathSync;
  const exists = typeof ops.existsSync === 'function' ? ops.existsSync : existsSync;
  if (!isSafeRelativePath(relativePath)) {
    throw syncError('UNSAFE_PATH', `write target escapes peer root: ${String(relativePath)}`);
  }
  const rootReal = realpath(rootAbs);
  const normalized = relativePath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter((part) => part !== '' && part !== '.');
  let current = rootAbs;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    const st = lstat(current, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw syncError('SYMLINK_ESCAPE', `refusing symlink path component: ${relativePath}`);
    }
    if (index < parts.length - 1 && !st.isDirectory()) {
      throw syncError('UNSAFE_PATH', `path component is not a directory: ${relativePath}`);
    }
    if (index === parts.length - 1 && !st.isFile()) {
      throw syncError('UNSAFE_PATH', `write target is not a regular file: ${relativePath}`);
    }
  }
  const targetAbs = join(rootAbs, normalized);
  const parentAbs = dirname(targetAbs);
  let probe = parentAbs;
  while (!exists(probe) && probe !== rootAbs) {
    const next = dirname(probe);
    if (next === probe) break;
    probe = next;
  }
  if (exists(probe)) {
    const realProbe = realpath(probe);
    if (realProbe !== rootReal && !realProbe.startsWith(`${rootReal}${sep}`)) {
      throw syncError('SYMLINK_ESCAPE', `write parent escapes peer root: ${relativePath}`);
    }
  }
  if (exists(targetAbs)) {
    const realTarget = realpath(targetAbs);
    if (realTarget !== rootReal && !realTarget.startsWith(`${rootReal}${sep}`)) {
      throw syncError('SYMLINK_ESCAPE', `write target escapes peer root: ${relativePath}`);
    }
  }
  return targetAbs;
}

function collectWritePlan(manifest, repoRoot, peerRepo) {
  const plan = [];
  for (const entry of Array.isArray(manifest.exact) ? manifest.exact : []) {
    if (entry.kind === 'glob') {
      const srcDir = resolveInside(repoRoot, entry.sourceDir, 'sourceDir');
      const srcSt = lstatSync(srcDir, { throwIfNoEntry: false });
      if (!srcSt || !srcSt.isDirectory()) {
        throw syncError('SOURCE_MISSING', `source directory missing: ${entry.sourceDir}`);
      }
      const files = listFilesRecursive(srcDir, entry.pattern);
      for (const rel of files) {
        plan.push({
          id: entry.id,
          sourceRel: `${entry.sourceDir}/${rel}`,
          peerRel: `${entry.peerDir}/${rel}`,
        });
      }
      continue;
    }
    plan.push({ id: entry.id, sourceRel: entry.source, peerRel: entry.peer });
  }
  return plan;
}

/**
 * Write exact-mode files to the peer repo.
 * Validates both repository identities and rejects symlink path components/escapes.
 * @param {{repoRoot?: string, peerRepo?: string, peerPath?: string, manifestPath?: string, manifest?: object, dryRun?: boolean}} [options]
 */
export function writeBridgeSync(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const repoRoot = resolve(opts.repoRoot || DEFAULT_REPO_ROOT);
  const manifest = opts.manifest || loadManifest(opts.manifestPath || DEFAULT_MANIFEST_PATH);
  const validation = validateManifest(manifest);
  if (!validation.ok) {
    throw syncError('INVALID_MANIFEST', `manifest validation failed:\n- ${validation.errors.join('\n- ')}`);
  }
  const peerRepo = resolvePeerRepo(repoRoot, manifest, opts);
  if (!existsSync(peerRepo) || !statSync(peerRepo).isDirectory()) {
    throw syncError('PEER_NOT_FOUND', `peer repository directory not found: ${peerRepo}`);
  }
  assertRepoIdentity(repoRoot, manifest.sourceRepo.packageName, 'source');
  assertRepoIdentity(peerRepo, manifest.peerRepo.packageName, 'peer');

  const plan = collectWritePlan(manifest, repoRoot, peerRepo);
  const written = [];
  const unchanged = [];
  const dryRun = opts.dryRun === true;
  for (const item of plan) {
    const srcAbs = resolveInside(repoRoot, item.sourceRel, 'source');
    const srcSt = lstatSync(srcAbs, { throwIfNoEntry: false });
    if (!srcSt || srcSt.isSymbolicLink() || !srcSt.isFile()) {
      throw syncError('SOURCE_INVALID', `source is missing, a symlink or not a file: ${item.sourceRel}`);
    }
    const destAbs = assertSafeWritePath(peerRepo, item.peerRel, opts.fsOps);
    const srcText = normalizeLf(readFileSync(srcAbs, 'utf8'));
    const destSt = lstatSync(destAbs, { throwIfNoEntry: false });
    if (destSt && destSt.isFile()) {
      const destText = normalizeLf(readFileSync(destAbs, 'utf8'));
      if (destText === srcText) {
        unchanged.push(item.peerRel);
        continue;
      }
    }
    if (!dryRun) {
      mkdirSync(dirname(destAbs), { recursive: true });
      assertSafeWritePath(peerRepo, item.peerRel, opts.fsOps);
      writeFileSync(destAbs, srcText, 'utf8');
    }
    written.push(item.peerRel);
  }
  return {
    ok: true,
    repoRoot,
    peerRepo,
    dryRun,
    written,
    unchanged,
  };
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

const HELP = `用法:
  node scripts/sync-bridge-core.mjs [--check] [--peer <path>] [--json]
  node scripts/sync-bridge-core.mjs --write [--peer <path>] [--json]

模式:
  --check   只读校验四类契约（默认）；--peer 默认 ../dsh-agy-bridge
  --write   仅同步 exact 条目；写入前校验双端仓库身份并禁止符号链接越界

选项:
  --peer <path>      双端仓库路径（相对本仓库根目录或绝对路径）
  --manifest <path>  清单路径（默认 scripts/bridge-sync-manifest.json）
  --json             输出结构化 JSON
  --help, -h         显示本帮助
`;

export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    mode: 'check',
    peerRepo: undefined,
    manifestPath: undefined,
    json: false,
    help: false,
  };
  let checkFlag = false;
  let writeFlag = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--check') {
      checkFlag = true;
    } else if (arg === '--write') {
      writeFlag = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--peer') {
      const value = args[index + 1];
      if (!isNonEmptyString(value) || value.startsWith('--')) {
        throw syncError('INVALID_ARGS', '--peer requires a path');
      }
      opts.peerRepo = value;
      index += 1;
    } else if (arg.startsWith('--peer=')) {
      const value = arg.slice('--peer='.length);
      if (!isNonEmptyString(value)) throw syncError('INVALID_ARGS', '--peer requires a path');
      opts.peerRepo = value;
    } else if (arg === '--manifest') {
      const value = args[index + 1];
      if (!isNonEmptyString(value) || value.startsWith('--')) {
        throw syncError('INVALID_ARGS', '--manifest requires a path');
      }
      opts.manifestPath = value;
      index += 1;
    } else if (arg.startsWith('--manifest=')) {
      const value = arg.slice('--manifest='.length);
      if (!isNonEmptyString(value)) throw syncError('INVALID_ARGS', '--manifest requires a path');
      opts.manifestPath = value;
    } else {
      throw syncError('INVALID_ARGS', `unknown argument: ${arg}`);
    }
  }
  if (checkFlag && writeFlag) throw syncError('INVALID_ARGS', '--check and --write are mutually exclusive');
  if (writeFlag) opts.mode = 'write';
  else opts.mode = 'check';
  return opts;
}

function printCheckResult(result, { json, stdout }) {
  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  for (const mode of MODES) {
    stdout.write(`== ${mode} (${result.counts[mode].total - result.counts[mode].failed}/${result.counts[mode].total} ok)\n`);
    for (const entry of result.modes[mode]) {
      const mark = entry.ok ? 'OK' : entry.status || 'FAIL';
      stdout.write(`  [${mark}] ${entry.id} — ${entry.detail}\n`);
    }
  }
  stdout.write(`\n${result.ok ? 'bridge-sync: OK' : `bridge-sync: DRIFT (${result.failures.length} failure(s))`}\n`);
}

function printWriteResult(result, { json, stdout }) {
  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  stdout.write(
    `bridge-sync write${result.dryRun ? ' (dry-run)' : ''}: ${result.written.length} written, ${result.unchanged.length} unchanged\n`,
  );
  for (const file of result.written) stdout.write(`  [${result.dryRun ? 'WOULD-WRITE' : 'WRITE'}] ${file}\n`);
}

const isEntryPoint = (() => {
  try {
    return (
      typeof process.argv[1] === 'string' &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url)
    );
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(HELP);
    } else if (opts.mode === 'write') {
      const result = writeBridgeSync({
        peerRepo: opts.peerRepo,
        manifestPath: opts.manifestPath,
      });
      printWriteResult(result, { json: opts.json, stdout: process.stdout });
    } else {
      const result = checkBridgeSync({
        peerRepo: opts.peerRepo,
        manifestPath: opts.manifestPath,
      });
      printCheckResult(result, { json: opts.json, stdout: process.stdout });
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    if (process.argv.includes('--json')) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, status: 'error', error: error && error.message ? error.message : String(error), code: error && error.code ? error.code : undefined }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`bridge-sync error: ${error && error.message ? error.message : String(error)}\n`);
    }
    process.exitCode = 1;
  }
}
