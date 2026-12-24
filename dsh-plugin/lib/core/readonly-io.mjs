/**
 * readonly-io.mjs -- deterministic, hard-locked read-only I/O for the read scope.
 *
 * Two operations, both pure Node.js built-ins and never writing anything:
 *   - readBatch: line slices / head / outline of workspace files.
 *   - search:    multi-query literal/regex search with compact file:line hits.
 *
 * Security invariants (fail-closed):
 *   1. `cwd` and every target path must realpath-resolve inside one of the
 *      server-provided allowed workspace roots. Lexical `..` traversal and
 *      symlink/junction escapes are refused.
 *   2. Credential-shaped paths (`.env*`, `*.key`, `*.pem`, `id_rsa`,
 *      `dsh-agy-client.json`, `dsh-codex-client.json`, `.dsh`/`.ssh`/...) are
 *      refused before any read.
 *   3. The serialized JSON response is hard-capped at
 *      `min(maxTotalBytes || 4096, 4096)` UTF-8 bytes.
 *
 * The module has no ambient authority: roots come from the caller (the bridge
 * passes its registered workspaces), and there is no write/exec code path.
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { isSensitiveCredentialPath, isUncPath } from './security-policy.mjs';

export const READONLY_MAX_TOTAL_BYTES = 4096;
export const READONLY_MAX_ITEMS = 64;
export const READONLY_MAX_QUERIES = 16;
export const READONLY_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const READONLY_MAX_SEARCH_FILE_BYTES = 1024 * 1024;
export const READONLY_MAX_SEARCH_FILES = 5000;
export const READONLY_MAX_SEARCH_MATCHES = 5000;
export const READONLY_MAX_HITS_PER_QUERY = 100;
export const READONLY_MAX_SCAN_BYTES = 16 * 1024 * 1024;
export const READONLY_MAX_SCAN_FILES = READONLY_MAX_SEARCH_FILES;
export const READONLY_MAX_SEARCH_DURATION_MS = 1500;
export const READONLY_MAX_REGEX_LENGTH = 512;
const REGEX_MAX_NESTING = 32;
const SEARCH_YIELD_FILES = 8;
const SEARCH_YIELD_BYTES = 256 * 1024;
const SEARCH_YIELD_LINES = 2048;
const SEARCH_YIELD_ENTRIES = 128;

const SEARCH_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.tmp',
  '.next',
  '.cache',
  'coverage',
  '.turbo',
  'target',
  'vendor',
]);

const OUTLINE_PATTERNS = [
  /^\s{0,3}#{1,6}\s+\S/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|namespace|module)\s+[A-Za-z_$][\w$]*/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:async\s+)?def\s+\w+/,
  /^\s*(?:pub\s+)?(?:async\s+)?(?:fn|func|struct|impl|trait|enum|type|interface)\s+\w+/,
  /^\s*(?:public|private|protected|static|final|abstract|synchronized)\s+.*\b(?:class|interface|enum|void|fun)\b/,
];

/** @param {unknown} value */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} raw */
function normalizeCap(raw) {
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.min(READONLY_MAX_TOTAL_BYTES, Math.max(1, Math.floor(n)));
  return READONLY_MAX_TOTAL_BYTES;
}

/** @param {unknown} value @param {number} fallback */
function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/** @param {object} body */
function jsonBytes(body) {
  return Buffer.byteLength(JSON.stringify(body), 'utf8');
}

/** @param {number} status @param {string} code @param {string} error */
function failure(status, code, error) {
  return { ok: false, status, response: { status, body: { ok: false, code, error } } };
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---- ReDoS guard: static regex safety analysis ----------------------------

const MAX_CODE_POINT = 0x10ffff;
const CHAR_ANY = Object.freeze({ any: true, negated: false, ranges: [] });
const DIGIT_RANGES = Object.freeze([[48, 57]]);
const WORD_RANGES = Object.freeze([[48, 57], [65, 90], [95, 95], [97, 122]]);
const SPACE_RANGES = Object.freeze([
  [9, 13], [32, 32], [160, 160], [5760, 5760], [8192, 8202],
  [8232, 8233], [8239, 8239], [8287, 8287], [12288, 12288], [65279, 65279],
]);

function mergeRanges(ranges) {
  const normalized = [];
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length < 2) continue;
    const lo = Number(range[0]);
    const hi = Number(range[1]);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    const clampedLo = Math.max(0, Math.min(MAX_CODE_POINT, lo));
    const clampedHi = Math.max(0, Math.min(MAX_CODE_POINT, hi));
    if (clampedLo <= clampedHi) normalized.push([clampedLo, clampedHi]);
  }
  normalized.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [lo, hi] of normalized) {
    const last = merged[merged.length - 1];
    if (last && lo <= last[1] + 1) {
      if (hi > last[1]) last[1] = hi;
    } else {
      merged.push([lo, hi]);
    }
  }
  return merged;
}

function makeCharSet(ranges, negated = false, any = false) {
  if (any) return CHAR_ANY;
  const merged = mergeRanges(ranges || []);
  if (merged.length === 0 && !negated) return { any: false, negated: false, ranges: [] };
  return { any: false, negated: Boolean(negated), ranges: merged };
}

function rangeCoveredBy(range, coverRanges) {
  let cursor = range[0];
  for (const [lo, hi] of coverRanges) {
    if (hi < cursor) continue;
    if (lo > cursor) return false;
    if (hi >= range[1]) return true;
    cursor = hi + 1;
  }
  return cursor > range[1];
}

function charSetsOverlap(a, b) {
  if (!a || !b) return true;
  if (a.any || b.any) return true;
  if (a.ranges.length === 0 && !a.negated) return false;
  if (b.ranges.length === 0 && !b.negated) return false;
  if (!a.negated && !b.negated) {
    for (const ra of a.ranges) {
      for (const rb of b.ranges) {
        if (ra[0] <= rb[1] && rb[0] <= ra[1]) return true;
      }
    }
    return false;
  }
  if (a.negated && b.negated) return true;
  const negated = a.negated ? a : b;
  const positive = a.negated ? b : a;
  for (const range of positive.ranges) {
    if (!rangeCoveredBy(range, negated.ranges)) return true;
  }
  return false;
}

function descriptorListsOverlap(a, b) {
  for (const sa of a || []) {
    for (const sb of b || []) {
      if (charSetsOverlap(sa, sb)) return true;
    }
  }
  return false;
}

function readEscape(src, i) {
  if (i >= src.length) return { kind: 'literal', code: 92, next: i };
  const ch = src[i];
  if (ch >= '1' && ch <= '9') return { kind: 'backref', next: i + 1 };
  if (ch === 'k' && src[i + 1] === '<') {
    const end = src.indexOf('>', i + 2);
    return { kind: 'backref', next: end === -1 ? src.length : end + 1 };
  }
  if (ch === 'd') return { kind: 'class', ranges: DIGIT_RANGES, next: i + 1 };
  if (ch === 'D') return { kind: 'class', ranges: DIGIT_RANGES, negated: true, next: i + 1 };
  if (ch === 'w') return { kind: 'class', ranges: WORD_RANGES, next: i + 1 };
  if (ch === 'W') return { kind: 'class', ranges: WORD_RANGES, negated: true, next: i + 1 };
  if (ch === 's') return { kind: 'class', ranges: SPACE_RANGES, next: i + 1 };
  if (ch === 'S') return { kind: 'class', ranges: SPACE_RANGES, negated: true, next: i + 1 };
  if (ch === 'b' || ch === 'B') return { kind: 'anchor', next: i + 1 };
  if (ch === 'n') return { kind: 'literal', code: 10, next: i + 1 };
  if (ch === 'r') return { kind: 'literal', code: 13, next: i + 1 };
  if (ch === 't') return { kind: 'literal', code: 9, next: i + 1 };
  if (ch === 'f') return { kind: 'literal', code: 12, next: i + 1 };
  if (ch === 'v') return { kind: 'literal', code: 11, next: i + 1 };
  if (ch === '0' && !(src[i + 1] >= '0' && src[i + 1] <= '9')) return { kind: 'literal', code: 0, next: i + 1 };
  if (ch === 'x') {
    const hex = src.slice(i + 1, i + 3);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { kind: 'literal', code: parseInt(hex, 16), next: i + 3 };
    return { kind: 'literal', code: 120, next: i + 1 };
  }
  if (ch === 'u') {
    if (src[i + 1] === '{') {
      const end = src.indexOf('}', i + 2);
      const hex = end === -1 ? '' : src.slice(i + 2, end);
      if (end !== -1 && /^[0-9a-fA-F]+$/.test(hex)) {
        const code = parseInt(hex, 16);
        if (Number.isFinite(code) && code >= 0 && code <= MAX_CODE_POINT) {
          return { kind: 'literal', code, next: end + 1 };
        }
      }
      return { kind: 'unknown', next: end === -1 ? src.length : end + 1 };
    }
    const hex = src.slice(i + 1, i + 5);
    if (/^[0-9a-fA-F]{4}$/.test(hex)) return { kind: 'literal', code: parseInt(hex, 16), next: i + 5 };
    return { kind: 'literal', code: 117, next: i + 1 };
  }
  if (ch === 'p' || ch === 'P') {
    if (src[i + 1] === '{') {
      const end = src.indexOf('}', i + 2);
      return { kind: 'unknown', next: end === -1 ? src.length : end + 1 };
    }
    return { kind: 'literal', code: ch.codePointAt(0), next: i + 1 };
  }
  if (ch === 'c' && i + 1 < src.length) {
    return { kind: 'literal', code: src.charCodeAt(i + 1) % 32, next: i + 2 };
  }
  const code = src.codePointAt(i);
  return { kind: 'literal', code, next: i + (code > 0xffff ? 2 : 1) };
}

function parseCharClass(src, start) {
  let i = start + 1;
  let negated = false;
  if (src[i] === '^') {
    negated = true;
    i += 1;
  }
  const ranges = [];
  let any = false;
  let first = true;
  while (i < src.length) {
    if (src[i] === ']' && !first) {
      return { set: makeCharSet(ranges, negated, any), next: i + 1, malformed: false };
    }
    first = false;
    let item;
    if (src[i] === '\\') {
      const esc = readEscape(src, i + 1);
      if (esc.kind === 'class') {
        if (esc.negated) any = true;
        else for (const range of esc.ranges) ranges.push(range);
        i = esc.next;
        continue;
      }
      if (esc.kind === 'literal') {
        item = { code: esc.code, next: esc.next };
      } else if (esc.kind === 'anchor' && src[i + 1] === 'b') {
        item = { code: 8, next: i + 2 };
      } else {
        any = true;
        i = esc.next;
        continue;
      }
    } else if (src[i] === ']') {
      item = { code: 93, next: i + 1 };
    } else {
      const code = src.codePointAt(i);
      item = { code, next: i + (code > 0xffff ? 2 : 1) };
    }
    if (src[item.next] === '-' && item.next + 1 < src.length && src[item.next + 1] !== ']') {
      const dashEnd = item.next + 1;
      let endCode = null;
      let endNext = dashEnd + 1;
      if (src[dashEnd] === '\\') {
        const endEsc = readEscape(src, dashEnd + 1);
        if (endEsc.kind === 'literal') {
          endCode = endEsc.code;
          endNext = endEsc.next;
        } else {
          any = true;
          i = endEsc.next;
          continue;
        }
      } else if (src[dashEnd] !== ']') {
        const code = src.codePointAt(dashEnd);
        endCode = code;
        endNext = dashEnd + (code > 0xffff ? 2 : 1);
      }
      if (endCode !== null) {
        ranges.push([Math.min(item.code, endCode), Math.max(item.code, endCode)]);
        i = endNext;
        continue;
      }
    }
    ranges.push([item.code, item.code]);
    i = item.next;
  }
  return { set: CHAR_ANY, next: i, malformed: true };
}

function parseRegexAst(source) {
  let cursor = 0;
  let depth = 0;
  let hasBackref = false;
  let hasQuantifier = false;
  let malformed = false;
  let tooDeep = false;

  function parseQuantifier(index) {
    if (index >= source.length) return null;
    const ch = source[index];
    if (ch === '*') return { min: 0, max: Infinity, next: index + 1 };
    if (ch === '+') return { min: 1, max: Infinity, next: index + 1 };
    if (ch === '?') return { min: 0, max: 1, next: index + 1 };
    if (ch === '{') {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(index));
      if (!match) return null;
      const min = Number(match[1]);
      let max;
      if (match[2] === undefined) max = min;
      else if (match[2] === '') max = Infinity;
      else max = Number(match[2]);
      if (!Number.isFinite(min) || (max !== Infinity && !Number.isFinite(max))) return null;
      return { min, max, next: index + match[0].length };
    }
    return null;
  }

  function parseAtom(index) {
    const ch = source[index];
    if (ch === '(') {
      if (depth >= REGEX_MAX_NESTING) {
        tooDeep = true;
        return null;
      }
      let i = index + 1;
      let kind = 'capture';
      if (source[i] === '?') {
        const next = source[i + 1];
        if (next === ':') {
          kind = 'noncapture';
          i += 2;
        } else if (next === '=') {
          kind = 'lookahead';
          i += 2;
        } else if (next === '!') {
          kind = 'neg-lookahead';
          i += 2;
        } else if (next === '<' && source[i + 2] === '=') {
          kind = 'lookbehind';
          i += 3;
        } else if (next === '<' && source[i + 2] === '!') {
          kind = 'neg-lookbehind';
          i += 3;
        } else if (next === '<') {
          const close = source.indexOf('>', i + 2);
          if (close === -1) {
            malformed = true;
            return null;
          }
          kind = 'named-capture';
          i = close + 1;
        } else {
          malformed = true;
          return null;
        }
      }
      depth += 1;
      const inner = parseAlternation(i, true);
      depth -= 1;
      return { atom: { type: 'group', kind, body: inner.body }, next: inner.next };
    }
    if (ch === '[') {
      const cls = parseCharClass(source, index);
      if (cls.malformed) malformed = true;
      return { atom: { type: 'class', set: cls.set }, next: cls.next };
    }
    if (ch === '\\') {
      const esc = readEscape(source, index + 1);
      if (esc.kind === 'backref') {
        hasBackref = true;
        return { atom: { type: 'backref' }, next: esc.next };
      }
      if (esc.kind === 'class') {
        return {
          atom: { type: 'class', set: makeCharSet(esc.ranges, Boolean(esc.negated), false) },
          next: esc.next,
        };
      }
      if (esc.kind === 'anchor') return { atom: { type: 'anchor' }, next: esc.next };
      if (esc.kind === 'literal') {
        return { atom: { type: 'class', set: makeCharSet([[esc.code, esc.code]]) }, next: esc.next };
      }
      return { atom: { type: 'unknown' }, next: esc.next };
    }
    if (ch === '.') return { atom: { type: 'class', set: CHAR_ANY }, next: index + 1 };
    if (ch === '^' || ch === '$') return { atom: { type: 'anchor' }, next: index + 1 };
    if (ch === '*' || ch === '+' || ch === '?') {
      malformed = true;
      return { atom: { type: 'unknown' }, next: index + 1 };
    }
    if (ch === '{' || ch === ']' || ch === '}') {
      const code = ch.codePointAt(0);
      return { atom: { type: 'class', set: makeCharSet([[code, code]]) }, next: index + 1 };
    }
    const code = source.codePointAt(index);
    return { atom: { type: 'class', set: makeCharSet([[code, code]]) }, next: index + (code > 0xffff ? 2 : 1) };
  }

  function parseAlternation(index, stopAtClose) {
    const branches = [];
    let items = [];
    let i = index;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '|') {
        branches.push({ items });
        items = [];
        i += 1;
        continue;
      }
      if (ch === ')') {
        if (stopAtClose) {
          branches.push({ items });
          return { body: { branches }, next: i + 1 };
        }
        malformed = true;
        i += 1;
        continue;
      }
      const atomRes = parseAtom(i);
      if (!atomRes) {
        malformed = true;
        i += 1;
        continue;
      }
      i = atomRes.next;
      let quant = null;
      const parsedQuant = parseQuantifier(i);
      if (parsedQuant) {
        quant = parsedQuant;
        hasQuantifier = true;
        i = parsedQuant.next;
        if (source[i] === '?') i += 1;
      }
      items.push({ atom: atomRes.atom, quant });
    }
    if (stopAtClose) malformed = true;
    branches.push({ items });
    return { body: { branches }, next: i };
  }

  const parsed = parseAlternation(0, false);
  return { body: parsed.body, hasBackref, hasQuantifier, malformed, tooDeep };
}

function quantIsVariable(quant) {
  return Boolean(quant) && quant.min !== quant.max;
}

function quantRepeats(quant) {
  return Boolean(quant) && (quant.max === Infinity || quant.max > 1);
}

function quantUnbounded(quant) {
  return Boolean(quant) && quant.max === Infinity;
}

function quantAllowsZero(quant) {
  return Boolean(quant) && quant.min === 0;
}

function analyzeRegexAst(ast) {
  let risky = '';
  const noteRisk = (reason) => {
    if (!risky) risky = reason;
  };
  const cache = new WeakMap();

  function atomFirstSets(atom) {
    if (!atom) return [CHAR_ANY];
    if (atom.type === 'class') return atom.set ? [atom.set] : [CHAR_ANY];
    if (atom.type === 'anchor') return [];
    if (atom.type === 'backref' || atom.type === 'unknown') return [CHAR_ANY];
    if (atom.type === 'group') {
      if (
        atom.kind === 'lookahead' ||
        atom.kind === 'neg-lookahead' ||
        atom.kind === 'lookbehind' ||
        atom.kind === 'neg-lookbehind'
      ) {
        return [];
      }
      const sets = [];
      for (const branch of atom.body.branches) {
        const summary = analyzeSequence(branch);
        for (const set of summary.firstSets) sets.push(set);
      }
      return sets;
    }
    return [CHAR_ANY];
  }

  function atomIsNullable(atom) {
    if (!atom) return true;
    if (atom.type === 'class') return false;
    if (atom.type === 'anchor') return true;
    if (atom.type === 'backref' || atom.type === 'unknown') return true;
    if (atom.type === 'group') {
      if (
        atom.kind === 'lookahead' ||
        atom.kind === 'neg-lookahead' ||
        atom.kind === 'lookbehind' ||
        atom.kind === 'neg-lookbehind'
      ) {
        return true;
      }
      return atom.body.branches.some((branch) => analyzeSequence(branch).nullable);
    }
    return true;
  }

  function itemNullable(item) {
    if (quantAllowsZero(item.quant)) return true;
    return atomIsNullable(item.atom);
  }

  function analyzeSequence(sequence) {
    if (cache.has(sequence)) return cache.get(sequence);
    const summary = { hasVariableQuantifier: false, nullable: true, firstSets: [] };
    cache.set(sequence, summary);

    let hasVariable = false;
    let nullable = true;
    const firstSets = [];
    let collectingFirst = true;
    let previousUnbounded = null;

    for (const item of sequence.items) {
      const atom = item.atom;
      const quant = item.quant || null;

      if (atom && atom.type === 'group') {
        const branches = atom.body.branches;
        let branchesVariable = false;
        let anyBranchNullable = false;
        const branchFirsts = [];
        for (const branch of branches) {
          const branchSummary = analyzeSequence(branch);
          if (branchSummary.hasVariableQuantifier) branchesVariable = true;
          if (branchSummary.nullable) anyBranchNullable = true;
          branchFirsts.push(branchSummary.firstSets);
        }
        if (branchesVariable) hasVariable = true;
        if (quantRepeats(quant)) {
          if (branchesVariable) noteRisk('nested quantifier');
          if (branches.length > 1) {
            if (anyBranchNullable) noteRisk('alternation with an empty branch under a quantifier');
            for (let a = 0; a < branchFirsts.length && !risky; a += 1) {
              for (let b = a + 1; b < branchFirsts.length; b += 1) {
                if (descriptorListsOverlap(branchFirsts[a], branchFirsts[b])) {
                  noteRisk('overlapping alternatives under a quantifier');
                  break;
                }
              }
            }
          }
        }
      }

      if (quantIsVariable(quant)) hasVariable = true;

      const itemInfoSets = atomFirstSets(atom);
      if (quantUnbounded(quant)) {
        if (previousUnbounded && descriptorListsOverlap(previousUnbounded, itemInfoSets)) {
          noteRisk('adjacent unbounded quantifiers');
        }
        previousUnbounded = itemInfoSets;
      } else {
        previousUnbounded = null;
      }

      if (collectingFirst) {
        for (const set of itemInfoSets) firstSets.push(set);
        if (!itemNullable(item)) collectingFirst = false;
      }
      if (!itemNullable(item)) nullable = false;
    }

    summary.hasVariableQuantifier = hasVariable;
    summary.nullable = nullable;
    summary.firstSets = firstSets;
    return summary;
  }

  for (const branch of ast.body.branches) analyzeSequence(branch);
  if (ast.hasBackref && ast.hasQuantifier) noteRisk('backreference combined with a quantifier');
  return risky ? { safe: false, reason: risky } : { safe: true, reason: '' };
}

/**
 * Static ReDoS safety check for a user-supplied regular expression source.
 * Runs before `new RegExp` so pathological patterns are rejected without ever
 * being compiled or executed.
 *
 * @param {unknown} pattern
 * @returns {{safe: boolean, reason: string}}
 */
export function analyzeRegexSafety(pattern) {
  const text = typeof pattern === 'string' ? pattern : '';
  if (text.length > READONLY_MAX_REGEX_LENGTH) {
    return { safe: false, reason: `pattern exceeds ${READONLY_MAX_REGEX_LENGTH} characters` };
  }
  if (text === '') return { safe: true, reason: '' };
  const ast = parseRegexAst(text);
  if (ast.tooDeep) return { safe: false, reason: 'group nesting is too deep' };
  if (ast.malformed) return { safe: true, reason: '' };
  return analyzeRegexAst(ast);
}

// ---- Event-loop yielding and scan budget helpers --------------------------

function nowMs() {
  return performance.now();
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function safeStatAsync(p) {
  try {
    return await fs.promises.stat(p);
  } catch {
    return null;
  }
}

async function realpathOrEmptyAsync(p) {
  try {
    return await fs.promises.realpath(p);
  } catch {
    return '';
  }
}

function pickBudgetValue(body, options, keys, fallback, max, allowZero) {
  const nestedBody = isPlainObject(body.budget) ? body.budget : null;
  const nestedOptions = isPlainObject(options.budget) ? options.budget : null;
  const sources = [body, options, nestedBody, nestedOptions];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const key of keys) {
      const raw = source[key];
      if (raw === undefined || raw === null || raw === '') continue;
      const value = Number(raw);
      if (!Number.isFinite(value)) continue;
      if (value < 0 || (value === 0 && !allowZero)) continue;
      return Math.max(allowZero ? 0 : 1, Math.min(max, Math.floor(value)));
    }
  }
  return fallback;
}

function createScanBudget(body, options) {
  return {
    maxBytes: pickBudgetValue(
      body,
      options,
      ['maxScanBytes', 'maxTotalScanBytes', 'maxBytes', 'maxScannedBytes'],
      READONLY_MAX_SCAN_BYTES,
      READONLY_MAX_SCAN_BYTES,
      false,
    ),
    maxFiles: pickBudgetValue(
      body,
      options,
      ['maxScanFiles', 'maxFiles', 'maxFileCount'],
      READONLY_MAX_SCAN_FILES,
      READONLY_MAX_SCAN_FILES,
      false,
    ),
    maxDurationMs: pickBudgetValue(
      body,
      options,
      ['maxDurationMs', 'maxSearchDurationMs', 'maxMs'],
      READONLY_MAX_SEARCH_DURATION_MS,
      READONLY_MAX_SEARCH_DURATION_MS,
      true,
    ),
    bytesScanned: 0,
    filesScanned: 0,
    startedAt: nowMs(),
    exhaustedReason: '',
  };
}

function markExhausted(budget, reason) {
  if (!budget.exhaustedReason) budget.exhaustedReason = reason;
  return budget.exhaustedReason;
}

function timeBudgetExhausted(budget) {
  if (budget.exhaustedReason === 'MAX_DURATION_MS') return true;
  if (nowMs() - budget.startedAt >= budget.maxDurationMs) {
    markExhausted(budget, 'MAX_DURATION_MS');
    return true;
  }
  return false;
}

function budgetExhaustedReason(budget) {
  if (budget.exhaustedReason) return budget.exhaustedReason;
  if (budget.filesScanned >= budget.maxFiles) return markExhausted(budget, 'MAX_FILES');
  if (budget.bytesScanned >= budget.maxBytes) return markExhausted(budget, 'MAX_SCAN_BYTES');
  if (nowMs() - budget.startedAt >= budget.maxDurationMs) return markExhausted(budget, 'MAX_DURATION_MS');
  return '';
}

/** @param {string} target @param {string} root */
function isWithin(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** @param {string} p */
function realpathOrEmpty(p) {
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return '';
  }
}

/** @param {string} p */
function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** @param {string} name */
function isSensitiveBasename(name) {
  const base = name.toLowerCase();
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(?:key|pem|p12|pfx|jks|keystore)$/.test(base)) return true;
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/.test(base)) return true;
  if (base === 'dsh-agy-client.json' || base === 'dsh-codex-client.json') return true;
  if (base === 'auth.json' || base === '.sandbox-secrets' || base === 'credentials.json') return true;
  return false;
}

/**
 * True when the path names a credential-shaped file or location.
 *
 * @param {unknown} targetPath
 * @param {string} [home]
 * @param {string} [baseDir]
 * @returns {boolean}
 */
export function isReadonlySensitivePath(targetPath, home, baseDir) {
  const text = asText(targetPath).trim();
  if (text === '') return false;
  if (isUncPath(text)) return true;
  const options = baseDir ? { baseDir } : undefined;
  if (isSensitiveCredentialPath(text, home, options)) return true;
  const segments = text.replace(/\\/g, '/').split('/').filter(Boolean);
  for (const segment of segments) {
    if (isSensitiveBasename(segment)) return true;
  }
  return false;
}

/**
 * Resolve the allowed workspace roots, dropping unusable entries.
 *
 * @param {unknown} allowedRoots
 * @param {string} [home]
 */
function prepareRoots(allowedRoots, home) {
  const list = Array.isArray(allowedRoots) ? allowedRoots : [];
  const roots = [];
  const seen = new Set();
  for (const raw of list) {
    const text = asText(raw).trim();
    if (text === '') continue;
    if (isUncPath(text) || isReadonlySensitivePath(text, home)) continue;
    let resolved;
    try {
      resolved = path.resolve(text);
    } catch {
      continue;
    }
    if (isUncPath(resolved)) continue;
    const real = realpathOrEmpty(resolved);
    if (real === '') continue;
    if (isReadonlySensitivePath(real, home)) continue;
    const stat = safeStat(real);
    if (!stat || !stat.isDirectory()) continue;
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({ resolved, real });
  }
  return roots;
}

/** @param {{resolved:string, real:string}[]} roots @param {string} candidate */
function isLexicallyInsideRoots(roots, candidate) {
  return roots.some((root) => isWithin(candidate, root.resolved) || isWithin(candidate, root.real));
}

/** @param {{resolved:string, real:string}[]} roots @param {string} real */
function isReallyInsideRoots(roots, real) {
  return roots.some((root) => isWithin(real, root.real));
}

/**
 * Resolve and validate `cwd` (defaults to the first allowed root).
 *
 * @param {unknown} rawCwd
 * @param {{resolved:string, real:string}[]} roots
 * @param {string} [home]
 */
function resolveCwd(rawCwd, roots, home) {
  const raw = asText(rawCwd).trim();
  let base;
  if (raw === '') base = roots[0].real;
  else if (path.isAbsolute(raw)) base = raw;
  else base = path.resolve(roots[0].real, raw);

  if (isUncPath(base) || isReadonlySensitivePath(base, home)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', 'cwd touches a protected path');
  }
  let resolved;
  try {
    resolved = path.resolve(base);
  } catch {
    return failure(400, 'INVALID_PATH', 'cwd cannot be resolved');
  }
  if (isUncPath(resolved)) {
    return failure(403, 'UNC_PATH_DENIED', 'UNC cwd is not allowed');
  }
  const real = realpathOrEmpty(resolved);
  if (real === '') return failure(400, 'CWD_NOT_FOUND', 'cwd does not exist');
  const stat = safeStat(real);
  if (!stat || !stat.isDirectory()) return failure(400, 'CWD_NOT_DIRECTORY', 'cwd is not a directory');
  if (isReadonlySensitivePath(real, home)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', 'cwd touches a protected path');
  }
  if (!isReallyInsideRoots(roots, real)) {
    return failure(403, 'PATH_OUTSIDE_WORKSPACE', 'cwd is outside every allowed workspace root');
  }
  return { ok: true, cwd: real };
}

/**
 * Resolve and validate one target path relative to `cwd`.
 *
 * @param {unknown} rawPath
 * @param {string} cwd
 * @param {{resolved:string, real:string}[]} roots
 * @param {string} [home]
 */
function resolveTarget(rawPath, cwd, roots, home) {
  const text = asText(rawPath).trim();
  if (text === '') return failure(400, 'INVALID_PATH', 'path is empty');
  if (isUncPath(text)) return failure(403, 'UNC_PATH_DENIED', `UNC path is not allowed: ${text}`);
  if (isReadonlySensitivePath(text, home, cwd)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', `protected path is not readable: ${text}`);
  }
  let candidate;
  try {
    candidate = path.isAbsolute(text) ? path.resolve(text) : path.resolve(cwd, text);
  } catch {
    return failure(400, 'INVALID_PATH', `path cannot be resolved: ${text}`);
  }
  if (isUncPath(candidate)) {
    return failure(403, 'UNC_PATH_DENIED', `UNC path is not allowed: ${text}`);
  }
  if (isReadonlySensitivePath(candidate, home)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', `protected path is not readable: ${text}`);
  }
  if (!isLexicallyInsideRoots(roots, candidate)) {
    return failure(403, 'PATH_OUTSIDE_WORKSPACE', `path is outside every allowed workspace root: ${text}`);
  }
  const real = realpathOrEmpty(candidate);
  if (real === '') return failure(404, 'FILE_NOT_FOUND', `file not found: ${text}`);
  if (isUncPath(real) || isReadonlySensitivePath(real, home)) {
    return failure(403, 'SENSITIVE_PATH_DENIED', `protected path is not readable: ${text}`);
  }
  if (!isReallyInsideRoots(roots, real)) {
    return failure(403, 'PATH_OUTSIDE_WORKSPACE', `resolved path escapes the workspace: ${text}`);
  }
  return { ok: true, real, candidate };
}

/** @param {string} text */
function splitLines(text) {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** @param {string} real @param {number} maxBytes */
function readFileLines(real, maxBytes) {
  const stat = safeStat(real);
  if (!stat || !stat.isFile()) return failure(400, 'NOT_A_FILE', 'target is not a regular file');
  if (stat.size > maxBytes) return failure(400, 'FILE_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
  try {
    return { ok: true, lines: splitLines(fs.readFileSync(real, 'utf8')) };
  } catch (error) {
    return failure(400, 'READ_FAILED', error && error.message ? String(error.message) : 'read failed');
  }
}

/** @param {string[]} lines */
function outlineLines(lines) {
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!OUTLINE_PATTERNS.some((pattern) => pattern.test(line))) continue;
    out.push({ line: index + 1, text: line.trim().slice(0, 160) });
  }
  return out;
}

/**
 * Trim a read-batch result until its serialized JSON fits `cap` bytes.
 *
 * @param {{ok:boolean, items:object[], truncated:boolean}} result
 * @param {number} cap
 */
function fitReadResult(result, cap) {
  // sendJson appends one trailing newline; reserve it so the HTTP body fits.
  const budget = Math.max(1, cap - 1);
  let trimmed = false;
  while (jsonBytes(result) > budget) {
    trimmed = true;
    let changed = false;
    for (let index = result.items.length - 1; index >= 0; index -= 1) {
      const item = result.items[index];
      if (Array.isArray(item.outline)) {
        if (item.outline.length > 0) {
          item.outline.pop();
          item.truncated = true;
          changed = true;
          break;
        }
        result.items.splice(index, 1);
        changed = true;
        break;
      }
      if (typeof item.content === 'string' && item.content.length > 0) {
        const parts = item.content.split('\n');
        parts.pop();
        item.content = parts.join('\n');
        item.endLine = item.startLine - 1 + parts.length;
        item.truncated = true;
        if (item.endLine < item.totalLines) item.nextStartLine = item.endLine + 1;
        else delete item.nextStartLine;
        changed = true;
        break;
      }
      result.items.splice(index, 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  if (trimmed) result.truncated = true;
  if (jsonBytes(result) > budget) {
    return { ok: true, items: [], truncated: true };
  }
  return result;
}

/**
 * POST /bridge/readonly/read-batch handler core.
 *
 * @param {unknown} payload
 * @param {{allowedRoots?: unknown, home?: string}} [options]
 */
export function readonlyReadBatch(payload, options = {}) {
  const home = options.home;
  const roots = prepareRoots(options.allowedRoots, home);
  if (roots.length === 0) {
    return { status: 403, body: { ok: false, code: 'NO_WORKSPACE', error: 'no workspace is registered or configured on this bridge' } };
  }
  const body = isPlainObject(payload) ? payload : {};
  const cwdResult = resolveCwd(body.cwd, roots, home);
  if (!cwdResult.ok) return cwdResult.response;

  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (rawItems.length === 0) {
    return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: 'items must be a non-empty array' } };
  }
  if (rawItems.length > READONLY_MAX_ITEMS) {
    return {
      status: 400,
      body: { ok: false, code: 'TOO_MANY_ITEMS', error: `at most ${READONLY_MAX_ITEMS} items per call` },
    };
  }

  const cap = normalizeCap(body.maxTotalBytes);
  const result = { ok: true, items: [], truncated: false };

  for (const rawItem of rawItems) {
    const item = isPlainObject(rawItem) ? rawItem : {};
    const rawPath = asText(item.path).trim();
    if (rawPath === '') {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: 'each item needs a non-empty path' } };
    }
    const target = resolveTarget(rawPath, cwdResult.cwd, roots, home);
    if (!target.ok) return target.response;
    const stat = safeStat(target.real);
    if (!stat || !stat.isFile()) {
      return { status: 400, body: { ok: false, code: 'NOT_A_FILE', error: `not a regular file: ${rawPath}` } };
    }
    const read = readFileLines(target.real, READONLY_MAX_FILE_BYTES);
    if (!read.ok) return read.response;
    const lines = read.lines;
    const totalLines = lines.length;

    if (item.outlineOnly === true) {
      result.items.push({
        path: rawPath,
        totalLines,
        startLine: 1,
        endLine: totalLines,
        truncated: false,
        outline: outlineLines(lines),
      });
      continue;
    }

    const head = positiveInt(item.headLines, 0);
    let startLine = 1;
    let endLine = totalLines;
    let truncated = false;
    let contentLines = [];
    if (head > 0) {
      endLine = Math.min(totalLines, head);
      truncated = endLine < totalLines;
      contentLines = lines.slice(0, endLine);
    } else {
      startLine = Math.max(1, positiveInt(item.startLine, 1));
      const rawEnd = positiveInt(item.endLine, totalLines);
      if (startLine > totalLines) {
        endLine = totalLines;
        truncated = false;
        contentLines = [];
      } else {
        endLine = Math.min(totalLines, Math.max(startLine, rawEnd));
        truncated = endLine < totalLines;
        contentLines = lines.slice(startLine - 1, endLine);
      }
    }
    const entry = {
      path: rawPath,
      totalLines,
      startLine,
      endLine,
      truncated,
      content: contentLines.join('\n'),
    };
    if (truncated && endLine < totalLines) entry.nextStartLine = endLine + 1;
    result.items.push(entry);
  }

  return { status: 200, body: fitReadResult(result, cap) };
}

/** @param {string} glob */
function globToRegExp(glob) {
  const text = glob.replace(/\\/g, '/');
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '*') {
      if (text[index + 1] === '*') {
        index += 1;
        if (text[index + 1] === '/') {
          index += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExp(ch);
    }
  }
  try {
    return new RegExp(`^${out}$`, 'i');
  } catch {
    return null;
  }
}

/**
 * Collect candidate files under a validated start path asynchronously,
 * yielding to the event loop while walking and stopping at the file/time budget.
 *
 * @param {string} startReal
 * @param {string} cwd
 * @param {{resolved:string, real:string}[]} roots
 * @param {string} [home]
 * @param {number} limit
 * @param {object} budget
 */
async function collectSearchFiles(startReal, cwd, roots, home, limit, budget) {
  const files = [];
  let limitReached = false;
  let truncatedReason = '';
  if (budget.exhaustedReason) {
    return { files, limitReached: true, truncatedReason: budget.exhaustedReason };
  }
  const stat = await safeStatAsync(startReal);
  if (!stat) return { files, limitReached, truncatedReason };
  const toRel = (real) => {
    const rel = path.relative(cwd, real);
    return (rel === '' ? path.basename(real) : rel).replace(/\\/g, '/');
  };
  if (stat.isFile()) {
    files.push({ real: startReal, rel: toRel(startReal) });
    return { files, limitReached, truncatedReason };
  }
  if (!stat.isDirectory()) return { files, limitReached, truncatedReason };

  let entriesSinceYield = 0;
  const walk = async (dir, depth) => {
    if (limitReached || depth > 32) return;
    if (timeBudgetExhausted(budget)) {
      limitReached = true;
      truncatedReason = budget.exhaustedReason || 'MAX_DURATION_MS';
      return;
    }
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const entry of entries) {
      if (limitReached) return;
      if (timeBudgetExhausted(budget)) {
        limitReached = true;
        truncatedReason = budget.exhaustedReason || 'MAX_DURATION_MS';
        return;
      }
      entriesSinceYield += 1;
      if (entriesSinceYield >= SEARCH_YIELD_ENTRIES) {
        entriesSinceYield = 0;
        await yieldToEventLoop();
      }
      const name = asText(entry.name);
      if (name === '' || entry.isSymbolicLink()) continue;
      const full = path.join(dir, name);
      if (isReadonlySensitivePath(full, home)) continue;
      if (entry.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(name.toLowerCase())) continue;
        const realDir = await realpathOrEmptyAsync(full);
        if (realDir === '' || !isReallyInsideRoots(roots, realDir)) continue;
        await walk(realDir, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= limit) {
        limitReached = true;
        truncatedReason = 'MAX_FILES';
        return;
      }
      const realFile = await realpathOrEmptyAsync(full);
      if (realFile === '' || !isReallyInsideRoots(roots, realFile)) continue;
      files.push({ real: realFile, rel: toRel(realFile) });
    }
  };
  await walk(startReal, 0);
  return { files, limitReached, truncatedReason };
}

/**
 * Trim a search result until its serialized JSON fits `cap` bytes.
 *
 * @param {{ok:boolean, queries:object[], totalMatches:number, truncated:boolean}} result
 * @param {number} cap
 */
function fitSearchResult(result, cap) {
  // sendJson appends one trailing newline; reserve it so the HTTP body fits.
  const budget = Math.max(1, cap - 1);
  let trimmed = false;
  while (jsonBytes(result) > budget) {
    trimmed = true;
    let changed = false;
    for (let index = result.queries.length - 1; index >= 0; index -= 1) {
      const query = result.queries[index];
      if (Array.isArray(query.hits) && query.hits.length > 0) {
        query.hits.pop();
        query.truncated = true;
        changed = true;
        break;
      }
      result.totalMatches -= Number(query.totalMatches) || 0;
      result.queries.splice(index, 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  if (trimmed) result.truncated = true;
  if (jsonBytes(result) > budget) {
    return { ok: true, queries: [], totalMatches: 0, truncated: true };
  }
  return result;
}

/**
 * POST /bridge/readonly/search handler core.
 *
 * The scan is async and yields to the event loop in batches. A single request
 * is bounded by total scanned bytes, files and wall-clock duration (overridable
 * for tests through `maxScanBytes` / `maxFiles` / `maxDurationMs`). Unsafe
 * regex patterns are statically rejected before compilation.
 *
 * @param {unknown} payload
 * @param {{allowedRoots?: unknown, home?: string, maxScanBytes?: number, maxFiles?: number, maxDurationMs?: number}} [options]
 */
export async function readonlySearch(payload, options = {}) {
  const safeOptions = isPlainObject(options) ? options : {};
  const home = safeOptions.home;
  const roots = prepareRoots(safeOptions.allowedRoots, home);
  if (roots.length === 0) {
    return { status: 403, body: { ok: false, code: 'NO_WORKSPACE', error: 'no workspace is registered or configured on this bridge' } };
  }
  const body = isPlainObject(payload) ? payload : {};
  const cwdResult = resolveCwd(body.cwd, roots, home);
  if (!cwdResult.ok) return cwdResult.response;

  const rawQueries = Array.isArray(body.queries) ? body.queries : [];
  if (rawQueries.length === 0) {
    return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: 'queries must be a non-empty array' } };
  }
  if (rawQueries.length > READONLY_MAX_QUERIES) {
    return {
      status: 400,
      body: { ok: false, code: 'TOO_MANY_QUERIES', error: `at most ${READONLY_MAX_QUERIES} queries per call` },
    };
  }

  const cap = normalizeCap(body.maxTotalBytes);
  const compiled = [];
  const fileCache = new Map();

  for (const rawQuery of rawQueries) {
    const query = isPlainObject(rawQuery) ? rawQuery : {};
    const pattern = asText(query.pattern).trim();
    if (pattern === '') {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: 'each query needs a non-empty pattern' } };
    }
    const isRegex = query.regex === true;
    let matcher;
    if (isRegex) {
      const safety = analyzeRegexSafety(pattern);
      if (!safety.safe) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'UNSAFE_REGEX',
            error: `unsafe regular expression rejected (${safety.reason}); use a literal search or simplify the regex`,
          },
        };
      }
    }
    try {
      matcher = isRegex ? new RegExp(pattern, 'i') : new RegExp(escapeRegExp(pattern), 'i');
    } catch (error) {
      return {
        status: 400,
        body: {
          ok: false,
          code: 'INVALID_REGEX',
          error: error && error.message ? String(error.message) : 'invalid regular expression',
        },
      };
    }
    let startReal = cwdResult.cwd;
    let startKey = startReal;
    const rawPath = asText(query.path).trim();
    if (rawPath !== '') {
      const target = resolveTarget(rawPath, cwdResult.cwd, roots, home);
      if (!target.ok) return target.response;
      const stat = safeStat(target.real);
      if (!stat || (!stat.isFile() && !stat.isDirectory())) {
        return { status: 400, body: { ok: false, code: 'NOT_A_FILE', error: `invalid search path: ${rawPath}` } };
      }
      startReal = target.real;
      startKey = target.real;
    }
    const rawGlob = asText(query.glob).trim();
    let globMatcher = null;
    if (rawGlob !== '') {
      globMatcher = globToRegExp(rawGlob);
      if (!globMatcher) {
        return { status: 400, body: { ok: false, code: 'INVALID_GLOB', error: `invalid glob: ${rawGlob}` } };
      }
    }
    compiled.push({
      pattern,
      isRegex,
      matcher,
      startReal,
      startKey,
      globMatcher,
      globHasSlash: rawGlob.includes('/'),
      maxHits: Math.min(READONLY_MAX_HITS_PER_QUERY, positiveInt(query.maxHits, 20)),
    });
  }

  const scanBudget = createScanBudget(body, safeOptions);
  const collectionLimit = Math.min(READONLY_MAX_SEARCH_FILES, scanBudget.maxFiles);
  const queries = [];
  let totalMatches = 0;
  let scanTruncated = false;
  let scanTruncatedReason = '';
  const noteScanTruncation = (reason) => {
    scanTruncated = true;
    if (!scanTruncatedReason) scanTruncatedReason = reason || 'MAX_FILES';
  };

  for (const query of compiled) {
    if (!fileCache.has(query.startKey)) {
      if (scanBudget.exhaustedReason) {
        fileCache.set(query.startKey, {
          files: [],
          limitReached: true,
          truncatedReason: scanBudget.exhaustedReason,
        });
      } else {
        fileCache.set(
          query.startKey,
          await collectSearchFiles(query.startReal, cwdResult.cwd, roots, home, collectionLimit, scanBudget),
        );
      }
    }
    const collected = fileCache.get(query.startKey);
    if (collected.limitReached) noteScanTruncation(collected.truncatedReason || 'MAX_FILES');

    const hits = [];
    let queryMatches = 0;
    let filesWithHits = 0;
    let queryTruncated = collected.limitReached;
    let queryTruncatedReason = collected.limitReached ? collected.truncatedReason || 'MAX_FILES' : '';
    let filesSinceYield = 0;
    let bytesSinceYield = 0;
    let stoppedByBudget = false;

    for (const file of collected.files) {
      if (queryMatches >= READONLY_MAX_SEARCH_MATCHES) {
        queryTruncated = true;
        if (!queryTruncatedReason) queryTruncatedReason = 'MAX_MATCHES';
        break;
      }
      const exhausted = budgetExhaustedReason(scanBudget);
      if (exhausted) {
        noteScanTruncation(exhausted);
        queryTruncated = true;
        if (!queryTruncatedReason) queryTruncatedReason = exhausted;
        break;
      }
      if (query.globMatcher) {
        const base = file.rel.slice(file.rel.lastIndexOf('/') + 1);
        const target = query.globHasSlash ? file.rel : base;
        if (!query.globMatcher.test(target)) continue;
      }
      const stat = await safeStatAsync(file.real);
      if (!stat || !stat.isFile() || stat.size > READONLY_MAX_SEARCH_FILE_BYTES) continue;
      if (scanBudget.bytesScanned > 0 && scanBudget.bytesScanned + stat.size > scanBudget.maxBytes) {
        const reason = markExhausted(scanBudget, 'MAX_SCAN_BYTES');
        noteScanTruncation(reason);
        queryTruncated = true;
        if (!queryTruncatedReason) queryTruncatedReason = reason;
        break;
      }
      let text;
      try {
        text = await fs.promises.readFile(file.real, 'utf8');
      } catch {
        continue;
      }
      scanBudget.filesScanned += 1;
      const fileBytes = Buffer.byteLength(text, 'utf8');
      scanBudget.bytesScanned += fileBytes;
      filesSinceYield += 1;
      bytesSinceYield += fileBytes;

      if (!text.includes('\u0000')) {
        const lines = splitLines(text);
        let fileMatched = false;
        for (let index = 0; index < lines.length; index += 1) {
          if (index > 0 && index % SEARCH_YIELD_LINES === 0) {
            await yieldToEventLoop();
            if (timeBudgetExhausted(scanBudget)) {
              const reason = scanBudget.exhaustedReason || 'MAX_DURATION_MS';
              noteScanTruncation(reason);
              queryTruncated = true;
              if (!queryTruncatedReason) queryTruncatedReason = reason;
              stoppedByBudget = true;
              break;
            }
          }
          const line = lines[index];
          if (!query.matcher.test(line)) continue;
          fileMatched = true;
          queryMatches += 1;
          if (hits.length < query.maxHits) {
            hits.push({ path: file.rel, line: index + 1, text: line.trim().slice(0, 160) });
          }
          if (queryMatches >= READONLY_MAX_SEARCH_MATCHES) {
            queryTruncated = true;
            if (!queryTruncatedReason) queryTruncatedReason = 'MAX_MATCHES';
            break;
          }
        }
        if (fileMatched) filesWithHits += 1;
      }
      if (stoppedByBudget) break;
      if (queryMatches >= READONLY_MAX_SEARCH_MATCHES) break;
      if (filesSinceYield >= SEARCH_YIELD_FILES || bytesSinceYield >= SEARCH_YIELD_BYTES) {
        await yieldToEventLoop();
        filesSinceYield = 0;
        bytesSinceYield = 0;
      }
    }
    if (queryMatches > hits.length) {
      queryTruncated = true;
      if (!queryTruncatedReason) queryTruncatedReason = 'MAX_HITS';
    }
    totalMatches += queryMatches;
    const queryResult = {
      pattern: query.pattern,
      regex: query.isRegex,
      totalMatches: queryMatches,
      filesWithHits,
      truncated: queryTruncated,
      hits,
    };
    if (queryTruncated && queryTruncatedReason) queryResult.truncatedReason = queryTruncatedReason;
    queries.push(queryResult);
  }

  if (scanBudget.exhaustedReason && !scanTruncated) noteScanTruncation(scanBudget.exhaustedReason);
  const result = {
    ok: true,
    queries,
    totalMatches,
    truncated: scanTruncated,
  };
  if (scanTruncated) result.truncatedReason = scanTruncatedReason || 'MAX_FILES';
  return { status: 200, body: fitSearchResult(result, cap) };
}
