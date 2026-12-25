/**
 * `inline-source-scan.mjs` — 内联 JS 源码的确定性词法扫描器（Chunk tri-inline-unc-scan）。
 *
 * 背景：`scanArgsForDeniedPaths` 会把参数当路径 token 切分并做 UNC 判定，
 * 于是 `node -e ".replace(/\r\n/g, '\n')"` 中的正则字面量 `/\r\n/g`
 * 被 `normalizeSlashes()` 折叠成 `//r/n/g`，误判为 UNC 路径。
 *
 * 本模块只做一件事：确定性地把内联 JS 源码切成
 *   字符串字面量 / 模板静态段 / 闭合正则字面量 / 注释 / 代码 token，
 * 然后：
 *  - 字符串字面量与模板静态段（转义解码后）继续走 isUncPath + isSensitiveCredentialPath；
 *  - 闭合正则字面量本体只豁免 UNC 斜杠检查，仍做凭据路径检查；
 *  - 代码 token（排除注释、字面量、正则）仍做凭据路径检查；
 *  - 任何未闭合的字符串 / 模板 / 块注释 / 正则，或无法确定 `/` 是除法还是
 *    正则的歧义位置，一律 fail-closed 拒绝。
 *
 * 零外部依赖；仅 Node.js >= 22 内置模块，且不修改 security-policy.mjs 的任何判定。
 */
import { isSensitiveCredentialPath, isUncPath } from './security-policy.mjs';

/** 与 security-policy.scanArgsForDeniedPaths 相同的参数切分口径。 */
const DELIMITER_RE = /[\s"'`;|&<>()=,\[\]]+/;

const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_PART_RE = /[A-Za-z0-9_$]/;

/** 关键字（仅用于判断 `/` 前一个 token 的类别）。 */
const KEYWORDS = new Set([
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'let',
  'new',
  'null',
  'of',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

/** 这些关键字之后 `/` 必须按正则字面量解析。 */
const REGEX_PREFIX_KEYWORDS = new Set([
  'await',
  'case',
  'default',
  'delete',
  'do',
  'else',
  'extends',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

/** 这些关键字是值表达式，之后 `/` 是除法。 */
const VALUE_KEYWORDS = new Set(['false', 'null', 'super', 'this', 'true']);

/** `if (...)` / `while (...)` 这类头部右括号之后允许出现语句或正则。 */
const CONTROL_PAREN_KEYWORDS = new Set(['catch', 'for', 'if', 'switch', 'while', 'with']);

/** 按最长匹配排列的标点（`/` 单独处理，不在表中）。 */
const PUNCTUATORS = Object.freeze([
  '>>>=',
  '===',
  '!==',
  '>>>',
  '**=',
  '&&=',
  '||=',
  '??=',
  '<<=',
  '>>=',
  '...',
  '=>',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '?.',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '%=',
  '&=',
  '|=',
  '^=',
  '<<',
  '>>',
  '**',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ';',
  ',',
  ':',
  '?',
  '.',
  '=',
  '+',
  '-',
  '*',
  '%',
  '&',
  '|',
  '^',
  '!',
  '~',
  '<',
  '>',
]);

class InlineScanDenial extends Error {
  /** @param {{ ok: false, code: string, reason: string, token?: string }} result */
  constructor(result) {
    super(result.reason);
    this.name = 'InlineScanDenial';
    this.isInlineScanDenial = true;
    this.result = result;
  }
}

/**
 * @param {string} code
 * @param {string} reason
 * @param {string} [token]
 * @returns {never}
 */
function fail(code, reason, token = undefined) {
  throw new InlineScanDenial({
    ok: false,
    code,
    reason,
    ...(typeof token === 'string' && token !== '' ? { token } : {}),
  });
}

function isLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

class InlineSourceScanner {
  /**
   * @param {string} source
   * @param {{ baseDir?: string, home?: string }} [options]
   */
  constructor(source, options = {}) {
    this.source = source;
    this.length = source.length;
    this.index = 0;
    this.options = options && typeof options === 'object' ? options : {};
    this.literalCount = 0;
    this.regexCount = 0;
    /** 非字面量/注释/正则的源码片段（用于凭据路径检查）。 */
    this.codeParts = [];
  }

  scan() {
    this._lexCode(false);
  }

  /** @param {string} text */
  _pushCode(text) {
    if (text !== '') this.codeParts.push(text);
  }

  _pushSeparator() {
    this.codeParts.push(' ');
  }

  /** @param {string} text @param {{ checkUnc: boolean }} [opts] */
  _scanText(text, opts = {}) {
    if (typeof text !== 'string' || text === '') return;
    const checkUnc = opts.checkUnc === true;
    const parts = [text, ...text.split(DELIMITER_RE).filter((part) => part !== '')];
    const home =
      typeof this.options.home === 'string' && this.options.home !== '' ? this.options.home : undefined;
    const scanOptions =
      typeof this.options.baseDir === 'string' && this.options.baseDir !== ''
        ? { baseDir: this.options.baseDir }
        : {};
    for (const part of parts) {
      if (part.trim() === '') continue;
      if (checkUnc && isUncPath(part)) {
        fail('UNC_PATH_DENIED', `inline source references a UNC path: ${part}`, part);
      }
      if (isSensitiveCredentialPath(part, home, scanOptions)) {
        fail(
          'CREDENTIAL_PATH_DENIED',
          `inline source references a protected credential path: ${part}`,
          part,
        );
      }
    }
  }

  /**
   * 正则字面量本体的凭据检查：正则本体豁免 UNC 斜杠检查，但
   * `isSensitiveCredentialPath()` 内部对 UNC 文本直接返回 true，因此这里
   * 对 UNC 形态的片段先剥掉前导斜杠再送检，避免把“匹配 UNC 的正则”
   * 误当成 UNC 引用；内部仍保留 `/.dsh/...` 等凭据段供凭据判定。
   *
   * @param {string} text
   */
  _scanRegexText(text) {
    if (typeof text !== 'string' || text === '') return;
    const parts = [text, ...text.split(DELIMITER_RE).filter((part) => part !== '')];
    const home =
      typeof this.options.home === 'string' && this.options.home !== '' ? this.options.home : undefined;
    const scanOptions =
      typeof this.options.baseDir === 'string' && this.options.baseDir !== ''
        ? { baseDir: this.options.baseDir }
        : {};
    for (const part of parts) {
      if (part.trim() === '') continue;
      let candidate = part;
      if (isUncPath(candidate)) {
        candidate = candidate.replace(/^[\\/]+/, '');
        if (candidate.trim() === '') continue;
      }
      if (isSensitiveCredentialPath(candidate, home, scanOptions)) {
        fail(
          'CREDENTIAL_PATH_DENIED',
          `inline source references a protected credential path: ${part}`,
          part,
        );
      }
    }
  }

  /**
   * 解码字符串 / 模板中的一个转义序列，返回解码值与下一个下标。
   * 遇到非法十六进制转义或末尾悬空反斜杠时 fail-closed。
   *
   * @param {number} backslashIndex
   * @returns {{ value: string, nextIndex: number }}
   */
  _decodeEscape(backslashIndex) {
    const source = this.source;
    const next = source[backslashIndex + 1];
    if (next === undefined) {
      fail('INLINE_SOURCE_LEX_ERROR', 'unterminated escape sequence in inline source');
    }
    if (next === '\r') {
      let end = backslashIndex + 2;
      if (source[end] === '\n') end += 1;
      return { value: '', nextIndex: end };
    }
    if (isLineTerminator(next)) return { value: '', nextIndex: backslashIndex + 2 };
    switch (next) {
      case 'n':
        return { value: '\n', nextIndex: backslashIndex + 2 };
      case 'r':
        return { value: '\r', nextIndex: backslashIndex + 2 };
      case 't':
        return { value: '\t', nextIndex: backslashIndex + 2 };
      case 'b':
        return { value: '\b', nextIndex: backslashIndex + 2 };
      case 'f':
        return { value: '\f', nextIndex: backslashIndex + 2 };
      case 'v':
        return { value: '\v', nextIndex: backslashIndex + 2 };
      case '0':
        return { value: '\0', nextIndex: backslashIndex + 2 };
      case 'x': {
        const hex = source.slice(backslashIndex + 2, backslashIndex + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          fail('INLINE_SOURCE_LEX_ERROR', 'invalid hexadecimal escape in inline source');
        }
        return {
          value: String.fromCharCode(Number.parseInt(hex, 16)),
          nextIndex: backslashIndex + 4,
        };
      }
      case 'u': {
        if (source[backslashIndex + 2] === '{') {
          const close = source.indexOf('}', backslashIndex + 3);
          if (close === -1) {
            fail('INLINE_SOURCE_LEX_ERROR', 'unterminated unicode code point escape in inline source');
          }
          const hex = source.slice(backslashIndex + 3, close);
          if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            fail('INLINE_SOURCE_LEX_ERROR', 'invalid unicode code point escape in inline source');
          }
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff) {
            fail('INLINE_SOURCE_LEX_ERROR', 'unicode code point escape out of range in inline source');
          }
          return { value: String.fromCodePoint(codePoint), nextIndex: close + 1 };
        }
        const hex = source.slice(backslashIndex + 2, backslashIndex + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          fail('INLINE_SOURCE_LEX_ERROR', 'invalid unicode escape in inline source');
        }
        return {
          value: String.fromCharCode(Number.parseInt(hex, 16)),
          nextIndex: backslashIndex + 6,
        };
      }
      default:
        // 身份转义：`\/` → `/`、`\\` → `\`、`\'` → `'`、`\a` → `a` 等。
        return { value: next, nextIndex: backslashIndex + 2 };
    }
  }

  /**
   * 解码正则字面量中的转义（用于凭据路径检查）；非法转义不报错，
   * 只是按身份转义保留字符，因为正则本身还有 raw 形态参与检查。
   *
   * @param {number} backslashIndex
   * @returns {{ value: string, nextIndex: number }}
   */
  _decodeRegexEscape(backslashIndex) {
    const source = this.source;
    const next = source[backslashIndex + 1];
    switch (next) {
      case 'n':
        return { value: '\n', nextIndex: backslashIndex + 2 };
      case 'r':
        return { value: '\r', nextIndex: backslashIndex + 2 };
      case 't':
        return { value: '\t', nextIndex: backslashIndex + 2 };
      case 'b':
        return { value: '\b', nextIndex: backslashIndex + 2 };
      case 'f':
        return { value: '\f', nextIndex: backslashIndex + 2 };
      case 'v':
        return { value: '\v', nextIndex: backslashIndex + 2 };
      case '0':
        return { value: '\0', nextIndex: backslashIndex + 2 };
      case 'x': {
        const hex = source.slice(backslashIndex + 2, backslashIndex + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          return { value: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: backslashIndex + 4 };
        }
        return { value: 'x', nextIndex: backslashIndex + 2 };
      }
      case 'u': {
        if (source[backslashIndex + 2] === '{') {
          const close = source.indexOf('}', backslashIndex + 3);
          if (close !== -1) {
            const hex = source.slice(backslashIndex + 3, close);
            if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
              const codePoint = Number.parseInt(hex, 16);
              if (codePoint <= 0x10ffff) {
                return { value: String.fromCodePoint(codePoint), nextIndex: close + 1 };
              }
            }
          }
          return { value: 'u', nextIndex: backslashIndex + 2 };
        }
        const hex = source.slice(backslashIndex + 2, backslashIndex + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { value: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: backslashIndex + 6 };
        }
        return { value: 'u', nextIndex: backslashIndex + 2 };
      }
      default:
        return { value: next, nextIndex: backslashIndex + 2 };
    }
  }

  /** @param {string} quote */
  _readString(quote) {
    this.index += 1;
    let value = '';
    while (this.index < this.length) {
      const ch = this.source[this.index];
      if (ch === quote) {
        this.index += 1;
        this.literalCount += 1;
        this._scanText(value, { checkUnc: true });
        return;
      }
      if (ch === '\\') {
        const escape = this._decodeEscape(this.index);
        value += escape.value;
        this.index = escape.nextIndex;
        continue;
      }
      if (isLineTerminator(ch)) {
        fail('INLINE_SOURCE_LEX_ERROR', 'unterminated string literal in inline source');
      }
      value += ch;
      this.index += 1;
    }
    fail('INLINE_SOURCE_LEX_ERROR', 'unterminated string literal in inline source');
  }

  /**
   * 读取模板字符串（含 `${...}` 嵌套），静态段逐段做 UNC/凭据检查，
   * 表达式部分递归进入 JS 词法状态机。
   */
  _readTemplate() {
    this.index += 1;
    let quasi = '';
    while (this.index < this.length) {
      const ch = this.source[this.index];
      if (ch === '`') {
        this.index += 1;
        this.literalCount += 1;
        this._scanText(quasi, { checkUnc: true });
        return;
      }
      if (ch === '\\') {
        const escape = this._decodeEscape(this.index);
        quasi += escape.value;
        this.index = escape.nextIndex;
        continue;
      }
      if (ch === '$' && this.source[this.index + 1] === '{') {
        this.literalCount += 1;
        this._scanText(quasi, { checkUnc: true });
        quasi = '';
        this.index += 2;
        this._lexCode(true);
        continue;
      }
      if (ch === '\r') {
        quasi += '\n';
        this.index += this.source[this.index + 1] === '\n' ? 2 : 1;
        continue;
      }
      quasi += ch;
      this.index += 1;
    }
    fail('INLINE_SOURCE_LEX_ERROR', 'unterminated template literal in inline source');
  }

  /** 读取闭合正则字面量；未闭合（含字符类未闭合、换行、悬空转义）一律拒绝。 */
  _readRegex() {
    this.index += 1; // 跳过起始 '/'
    let inClass = false;
    let raw = '';
    let decoded = '';
    let closed = false;
    while (this.index < this.length) {
      const ch = this.source[this.index];
      if (ch === '\\') {
        const next = this.source[this.index + 1];
        if (next === undefined || isLineTerminator(next)) {
          fail('INLINE_SOURCE_LEX_ERROR', 'unterminated regular expression literal in inline source');
        }
        raw += ch + next;
        const escape = this._decodeRegexEscape(this.index);
        decoded += escape.value;
        this.index = escape.nextIndex;
        continue;
      }
      if (isLineTerminator(ch)) {
        fail('INLINE_SOURCE_LEX_ERROR', 'unterminated regular expression literal in inline source');
      }
      if (inClass) {
        if (ch === ']') inClass = false;
        raw += ch;
        decoded += ch;
        this.index += 1;
        continue;
      }
      if (ch === '[') {
        inClass = true;
        raw += ch;
        decoded += ch;
        this.index += 1;
        continue;
      }
      if (ch === '/') {
        this.index += 1;
        closed = true;
        break;
      }
      raw += ch;
      decoded += ch;
      this.index += 1;
    }
    if (!closed) {
      fail('INLINE_SOURCE_LEX_ERROR', 'unterminated regular expression literal in inline source');
    }

    const flagsStart = this.index;
    while (this.index < this.length) {
      const ch = this.source[this.index];
      const isLetter = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
      if (!isLetter) break;
      this.index += 1;
    }
    const flags = this.source.slice(flagsStart, this.index);
    if (!/^[dgimsuvy]*$/.test(flags)) {
      fail('INLINE_SOURCE_LEX_ERROR', `invalid regular expression flags in inline source: ${flags}`);
    }

    this.regexCount += 1;
    // 正则本体只豁免 UNC 斜杠检查；凭据路径仍必须扫描。
    this._scanRegexText(raw);
    this._scanRegexText(decoded);
  }

  _readNumber() {
    const source = this.source;
    const start = this.index;
    const ch = source[this.index];
    const next = source[this.index + 1];
    if (ch === '0' && (next === 'x' || next === 'X')) {
      this.index += 2;
      while (this.index < this.length && /[0-9a-fA-F_]/.test(source[this.index])) this.index += 1;
    } else if (ch === '0' && (next === 'b' || next === 'B')) {
      this.index += 2;
      while (this.index < this.length && /[01_]/.test(source[this.index])) this.index += 1;
    } else if (ch === '0' && (next === 'o' || next === 'O')) {
      this.index += 2;
      while (this.index < this.length && /[0-7_]/.test(source[this.index])) this.index += 1;
    } else {
      while (this.index < this.length && /[0-9_]/.test(source[this.index])) this.index += 1;
      if (source[this.index] === '.') {
        this.index += 1;
        while (this.index < this.length && /[0-9_]/.test(source[this.index])) this.index += 1;
      }
      if (source[this.index] === 'e' || source[this.index] === 'E') {
        this.index += 1;
        if (source[this.index] === '+' || source[this.index] === '-') this.index += 1;
        while (this.index < this.length && /[0-9_]/.test(source[this.index])) this.index += 1;
      }
    }
    if (source[this.index] === 'n') this.index += 1;
    this._pushCode(source.slice(start, this.index));
  }

  /**
   * @param {string} ch
   * @returns {boolean}
   */
  _isIdentStart(ch) {
    if (ch === undefined || ch === '') return false;
    if (IDENT_START_RE.test(ch)) return true;
    return ch.charCodeAt(0) > 0x7f;
  }

  /**
   * @param {string} ch
   * @returns {boolean}
   */
  _isIdentPart(ch) {
    if (ch === undefined || ch === '') return false;
    if (IDENT_PART_RE.test(ch)) return true;
    return ch.charCodeAt(0) > 0x7f;
  }

  _readIdentifier() {
    const start = this.index;
    this.index += 1;
    while (this.index < this.length && this._isIdentPart(this.source[this.index])) this.index += 1;
    const text = this.source.slice(start, this.index);
    this._pushCode(text);
    return text;
  }

  _matchPunctuator() {
    for (const punctuator of PUNCTUATORS) {
      if (this.source.startsWith(punctuator, this.index)) {
        this.index += punctuator.length;
        return punctuator;
      }
    }
    return '';
  }

  /**
   * 判断当前位置的 `/` 是否必须按正则字面量解析。
   * 返回 `true` / `false` / `'ambiguous'`；歧义时调用方 fail-closed。
   *
   * @param {{ type: string, value?: string, regexAfterClose?: boolean }} prev
   * @returns {boolean | 'ambiguous'}
   */
  _regexFollowState(prev) {
    if (!prev || prev.type === 'start') return true;
    if (prev.type === 'literal' || prev.type === 'identifier') return false;
    if (prev.type === 'keyword') {
      if (REGEX_PREFIX_KEYWORDS.has(prev.value)) return true;
      if (VALUE_KEYWORDS.has(prev.value)) return false;
      return 'ambiguous';
    }
    if (prev.type === 'punct') {
      const value = prev.value;
      if (value === ')') return prev.regexAfterClose === true;
      if (value === ']') return false;
      if (value === '}') return 'ambiguous';
      if (value === '.' || value === '?.') return 'ambiguous';
      if (value === '++' || value === '--') return 'ambiguous';
      return true;
    }
    return 'ambiguous';
  }

  /**
   * JS 代码词法主循环。`stopAtTemplateBrace` 为 true 时，在顶层遇到配对的
   * `}` 返回（用于模板 `${...}` 的表达式部分）。
   *
   * @param {boolean} stopAtTemplateBrace
   */
  _lexCode(stopAtTemplateBrace) {
    const source = this.source;
    const length = this.length;
    /** @type {{ type: string, value?: string, regexAfterClose?: boolean }} */
    let prev = { type: 'start' };
    /** @type {boolean[]} */
    const parenStack = [];
    let bracketDepth = 0;
    let braceDepth = 0;

    while (this.index < length) {
      const ch = source[this.index];
      const next = source[this.index + 1];

      // 注释优先于正则/除法：`//` 与 `/*` 在任何 token 边界都是注释。
      if (ch === '/' && next === '/') {
        this.index += 2;
        while (this.index < length && !isLineTerminator(source[this.index])) this.index += 1;
        this._pushSeparator();
        continue;
      }
      if (ch === '/' && next === '*') {
        this.index += 2;
        const end = source.indexOf('*/', this.index);
        if (end === -1) {
          fail('INLINE_SOURCE_LEX_ERROR', 'unterminated block comment in inline source');
        }
        this.index = end + 2;
        this._pushSeparator();
        continue;
      }

      if (ch === "'" || ch === '"') {
        this._readString(ch);
        prev = { type: 'literal' };
        this._pushSeparator();
        continue;
      }

      if (ch === '`') {
        this._readTemplate();
        prev = { type: 'literal' };
        this._pushSeparator();
        continue;
      }

      if (ch === '/') {
        const state = this._regexFollowState(prev);
        if (state === 'ambiguous') {
          fail(
            'INLINE_SOURCE_AMBIGUOUS',
            "cannot disambiguate '/' between division and regular expression literal in inline source",
          );
        }
        if (state === true) {
          this._readRegex();
          prev = { type: 'literal' };
          this._pushSeparator();
          continue;
        }
        if (next === '=') {
          this.index += 2;
          this._pushCode('/=');
          prev = { type: 'punct', value: '/=' };
          continue;
        }
        this.index += 1;
        this._pushCode('/');
        prev = { type: 'punct', value: '/' };
        continue;
      }

      if (/\s/.test(ch)) {
        this.index += 1;
        this._pushSeparator();
        continue;
      }

      if ((ch >= '0' && ch <= '9') || (ch === '.' && next >= '0' && next <= '9')) {
        this._readNumber();
        prev = { type: 'literal' };
        continue;
      }

      if (this._isIdentStart(ch)) {
        const identifier = this._readIdentifier();
        const afterDot =
          prev.type === 'punct' && (prev.value === '.' || prev.value === '?.');
        if (KEYWORDS.has(identifier) && !afterDot) {
          prev = { type: 'keyword', value: identifier };
        } else {
          prev = { type: 'identifier', value: identifier };
        }
        continue;
      }

      if (ch === '}') {
        if (braceDepth > 0) {
          braceDepth -= 1;
          this.index += 1;
          this._pushCode('}');
          prev = { type: 'punct', value: '}' };
          continue;
        }
        if (stopAtTemplateBrace) {
          if (parenStack.length > 0 || bracketDepth > 0) {
            fail(
              'INLINE_SOURCE_LEX_ERROR',
              'unbalanced brackets before template interpolation close in inline source',
            );
          }
          this.index += 1;
          this._pushCode('}');
          return;
        }
        fail('INLINE_SOURCE_LEX_ERROR', 'unmatched closing brace in inline source');
      }

      const punctuator = this._matchPunctuator();
      if (punctuator === '') {
        fail('INLINE_SOURCE_LEX_ERROR', `unexpected character in inline source: ${ch}`);
      }
      this._pushCode(punctuator);

      if (punctuator === '(') {
        const control = prev.type === 'keyword' && CONTROL_PAREN_KEYWORDS.has(prev.value);
        parenStack.push(control === true);
        prev = { type: 'punct', value: '(' };
      } else if (punctuator === ')') {
        if (parenStack.length === 0) {
          fail('INLINE_SOURCE_LEX_ERROR', 'unmatched closing parenthesis in inline source');
        }
        const control = parenStack.pop();
        prev = { type: 'punct', value: ')', regexAfterClose: control === true };
      } else if (punctuator === '[') {
        bracketDepth += 1;
        prev = { type: 'punct', value: '[' };
      } else if (punctuator === ']') {
        if (bracketDepth === 0) {
          fail('INLINE_SOURCE_LEX_ERROR', 'unmatched closing bracket in inline source');
        }
        bracketDepth -= 1;
        prev = { type: 'punct', value: ']' };
      } else if (punctuator === '{') {
        braceDepth += 1;
        prev = { type: 'punct', value: '{' };
      } else {
        prev = { type: 'punct', value: punctuator };
      }
    }

    if (stopAtTemplateBrace) {
      fail('INLINE_SOURCE_LEX_ERROR', 'unterminated template literal interpolation in inline source');
    }
    if (parenStack.length > 0) {
      fail('INLINE_SOURCE_LEX_ERROR', 'unterminated parenthesis in inline source');
    }
    if (bracketDepth > 0) {
      fail('INLINE_SOURCE_LEX_ERROR', 'unterminated bracket in inline source');
    }
    if (braceDepth > 0) {
      fail('INLINE_SOURCE_LEX_ERROR', 'unterminated brace in inline source');
    }
  }
}

/**
 * 扫描一段内联 JS 源码。
 *
 * @param {string} source
 * @param {{ baseDir?: string, home?: string }} [options]
 * @returns {{ ok: true, code: 'OK', scannedLiterals: number, scannedRegexes: number }
 *   | { ok: false, code: string, reason: string, token?: string }}
 */
export function scanInlineSource(source, options = {}) {
  if (typeof source !== 'string') {
    return {
      ok: false,
      code: 'INLINE_SOURCE_LEX_ERROR',
      reason: 'inline source must be a string',
    };
  }
  const scanner = new InlineSourceScanner(source, options);
  try {
    scanner.scan();
    // 代码 token（字符串/模板/正则/注释之外）仍做凭据路径检查；不做 UNC 斜杠检查。
    scanner._scanText(scanner.codeParts.join(''), { checkUnc: false });
  } catch (error) {
    if (error instanceof InlineScanDenial) return error.result;
    throw error;
  }
  return {
    ok: true,
    code: 'OK',
    scannedLiterals: scanner.literalCount,
    scannedRegexes: scanner.regexCount,
  };
}
