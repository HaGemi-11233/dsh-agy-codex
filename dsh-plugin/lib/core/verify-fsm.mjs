/**
 * Wave B2 Chunk 1：Zero-Wakeup 冻结 verifyCmd 验收状态机。
 *
 * 纯 Node 内置模块（零外部 npm 依赖）；默认 runner 不依赖外部委派模块，
 * 调用方可通过 `runner` 注入执行器，测试可直接注入 mock runner，不触发任何子进程。
 *
 * 状态：idle / admitted / executing / verifying / passed / failed / review / escalated
 * 硬约束：
 *   1) 验收预算（maxAttempts / wallSeconds）耗尽即 escalated；
 *   2) 验收权独立：scopeViolation / 冻结测试基线被篡改直接 escalated，绝不执行/重试；
 *   3) 禁止同指纹盲重试：连续两次相同失败指纹 → review（最多 1 次）否则 escalated；
 *   4) 通过 passed，首次可重试失败 failed(nextAction: 'retry')。
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const VERIFY_STATES = Object.freeze([
  'idle',
  'admitted',
  'executing',
  'verifying',
  'passed',
  'failed',
  'review',
  'escalated',
]);

const PENDING_SENTINEL = Symbol('verify-fsm-pending');
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_WALL_SECONDS = 300;
const DEFAULT_WAIT_BUDGET_MS = 1500;
const MAX_STORED_ATTEMPTS = 16;

function cloneJson(value) {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function toPositiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function normalizeRelativeTestPath(inputPath, workspaceRoot = '') {
  if (typeof inputPath !== 'string') return '';
  let raw = inputPath.trim();
  if (!raw) return '';
  raw = raw.replace(/\\/g, '/');
  const isAbsolute = /^[A-Za-z]:\//.test(raw) || raw.startsWith('/');
  if (isAbsolute && workspaceRoot) {
    try {
      raw = path.relative(path.resolve(workspaceRoot), path.resolve(raw)).replace(/\\/g, '/');
    } catch {
      return '';
    }
  }
  while (raw.startsWith('./')) raw = raw.slice(2);
  raw = raw.replace(/\/+/g, '/');
  if (!raw) return '';
  const norm = path.posix.normalize(raw);
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
    return '';
  }
  return norm;
}

function hashFileWithLf(absPath) {
  try {
    const stat = statSync(absPath);
    if (!stat.isFile()) return null;
    const raw = readFileSync(absPath, 'utf8');
    const lf = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    return createHash('sha256').update(lf, 'utf8').digest('hex');
  } catch {
    return null;
  }
}

/**
 * 归一化失败输出并生成稳定指纹：`e<exitCode>:<sha256前12位hex>`。
 * 去除绝对路径、行列号、时间戳、内存地址与随机 UUID，保证同类断言稳定一致。
 */
export function normalizeFailureFingerprint(outputText, exitCode) {
  let text = outputText === null || outputText === undefined ? '' : String(outputText);
  text = text.replace(/\r\n?/g, '\n');
  // 随机 UUID
  text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
  // 内存地址与长随机 hex
  text = text.replace(/\b0x[0-9a-f]+\b/gi, '<addr>');
  text = text.replace(/\b[0-9a-f]{12,}\b/gi, '<hex>');
  // 时间戳（ISO / 常见日期时间 / 纯时间 / 13位毫秒）
  text = text.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>');
  text = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>');
  text = text.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<ts>');
  text = text.replace(/\b\d{13}\b/g, '<ts>');
  // 绝对路径：Windows 盘符 / UNC / POSIX
  text = text.replace(/\b[A-Za-z]:[\\/][^\s"'`<>|()]+/g, '<path>');
  text = text.replace(/\\\\[^\s"'`<>|()]+/g, '<path>');
  text = text.replace(/(^|[\s(=:])\/[^\s"'`<>|()]+/g, '$1<path>');
  // 行列号与位置信息
  text = text.replace(/(?::\d+){1,2}\b/g, ':N');
  text = text.replace(/\b(?:line|lineno|col|column|ln)\s*[:=#]?\s*\d+/gi, '<loc>');
  text = text.replace(/\(\s*\d+\s*,\s*\d+\s*\)/g, '(N,N)');
  // 折叠空白/空行
  text = text
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  const code =
    exitCode === null || exitCode === undefined || String(exitCode).trim() === ''
      ? 'x'
      : String(exitCode).trim();
  const digest = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
  return `e${code}:${digest}`;
}

/**
 * 采集冻结测试文件的 SHA-256（LF 归一化）；不存在的文件记 null。
 * 返回 `{ [normalizedRelPath]: sha256 | null }`。
 */
export function captureFrozenTestHashes(workspaceRoot, frozenTestFiles = []) {
  const out = {};
  const root =
    typeof workspaceRoot === 'string' && workspaceRoot.trim() ? path.resolve(workspaceRoot.trim()) : '';
  const list = Array.isArray(frozenTestFiles) ? frozenTestFiles : [];
  for (const file of list) {
    if (typeof file !== 'string' || !file.trim()) continue;
    const rel = normalizeRelativeTestPath(file, root);
    if (!rel) continue;
    out[rel] = root ? hashFileWithLf(path.resolve(root, ...rel.split('/'))) : null;
  }
  return out;
}

/**
 * 复算冻结测试基线：返回被修改/删除/新增（基线中不存在后被创建）的相对路径数组。
 */
export function detectTamperedTestFiles(workspaceRoot, frozenTestHashes = {}) {
  const tampered = [];
  if (!frozenTestHashes || typeof frozenTestHashes !== 'object' || Array.isArray(frozenTestHashes)) {
    return tampered;
  }
  const root =
    typeof workspaceRoot === 'string' && workspaceRoot.trim() ? path.resolve(workspaceRoot.trim()) : '';
  for (const [key, expected] of Object.entries(frozenTestHashes)) {
    const rel = normalizeRelativeTestPath(key, root);
    if (!rel) continue;
    const frozen = typeof expected === 'string' && expected ? expected : null;
    const current = root ? hashFileWithLf(path.resolve(root, ...rel.split('/'))) : null;
    if (current !== frozen) tampered.push(rel);
  }
  return tampered;
}

function resolveKey(spec = {}) {
  const runId = typeof spec.runId === 'string' ? spec.runId.trim() : '';
  const chunkId = typeof spec.chunkId === 'string' ? spec.chunkId.trim() : '';
  if (runId && chunkId) return `${runId}::${chunkId}`;
  const sessionId = typeof spec.sessionId === 'string' ? spec.sessionId.trim() : '';
  return sessionId;
}

async function defaultVerifyRunner(contract) {
  if (!contract.verifyCmd && !contract.verifyFile) {
    return { ok: false, exitCode: null, error: 'verifyCmd or verifyFile is required' };
  }
  return {
    ok: false,
    exitCode: null,
    error: 'verify-fsm default runner is not configured; inject a runner via VerifyStateMachine({ runner })',
  };
}

export class VerifyStateMachine {
  #records = new Map();

  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.runStore = opts.runStore || null;
    this.runner = typeof opts.runner === 'function' ? opts.runner : null;
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  }

  /** 幂等登记冻结契约；同步采集 frozenTestHashes 并返回冻结契约快照。 */
  admit(spec = {}) {
    const s = spec && typeof spec === 'object' ? spec : {};
    const key = resolveKey(s);
    if (!key) {
      const err = new Error('verify-fsm.admit requires runId+chunkId or sessionId');
      err.code = 'VERIFY_ADMIT_INVALID';
      throw err;
    }
    const existing = this.#records.get(key);
    if (existing) return this.#contractSnapshot(existing);

    const workspaceRoot = typeof s.workspaceRoot === 'string' ? s.workspaceRoot.trim() : '';
    const frozenTestFiles = Array.isArray(s.frozenTestFiles)
      ? s.frozenTestFiles.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
      : [];
    const captured = captureFrozenTestHashes(workspaceRoot, frozenTestFiles);
    const suppliedHashes =
      s.frozenTestHashes && typeof s.frozenTestHashes === 'object' && !Array.isArray(s.frozenTestHashes)
        ? s.frozenTestHashes
        : {};
    const frozenTestHashes = { ...suppliedHashes, ...captured };
    const nowMs = Number(this.now());
    const admittedAt = new Date(nowMs).toISOString();
    const contract = deepFreeze({
      key,
      runId: typeof s.runId === 'string' ? s.runId.trim() : '',
      chunkId: typeof s.chunkId === 'string' ? s.chunkId.trim() : '',
      sessionId: typeof s.sessionId === 'string' ? s.sessionId.trim() : '',
      workspaceRoot,
      verifyCmd: typeof s.verifyCmd === 'string' ? s.verifyCmd : '',
      verifyFile: typeof s.verifyFile === 'string' ? s.verifyFile : '',
      verifyArgs: Array.isArray(s.verifyArgs) ? s.verifyArgs.map((a) => String(a)) : [],
      verifyCwd: typeof s.verifyCwd === 'string' && s.verifyCwd.trim() ? s.verifyCwd.trim() : workspaceRoot,
      frozenTestFiles: [...frozenTestFiles],
      frozenTestHashes: { ...frozenTestHashes },
      allowTestEdit: s.allowTestEdit === true,
      maxAttempts: Math.max(1, Math.floor(toPositiveNumber(s.maxAttempts, DEFAULT_MAX_ATTEMPTS))),
      wallSeconds: toPositiveNumber(s.wallSeconds, DEFAULT_WALL_SECONDS),
      reviewAvailable: s.reviewAvailable === true,
      admittedAt,
    });
    const record = {
      key,
      contract,
      state: 'admitted',
      attempts: [],
      lastFailureFingerprint: null,
      reviewUsed: false,
      nextAction: null,
      escalationReason: null,
      lastAttempt: null,
      admittedAtMs: nowMs,
      inFlight: null,
      pending: false,
      currentAttemptNo: 0,
    };
    this.#records.set(key, record);
    return this.#contractSnapshot(record);
  }

  /**
   * 评估一次验收结果并推进状态机（纯内存更新；落盘由 triggerAsyncVerify 负责）。
   */
  evaluateTransition(key, outcome = {}) {
    const record = this.#records.get(key);
    if (!record) return null;
    const o = outcome && typeof outcome === 'object' ? outcome : {};
    const contract = record.contract;
    const nowMs = Number(this.now());
    const preflight = o.preflight === true || o.recordAttempt === false;
    const scopeViolation = o.scopeViolation === true;
    const tamperedFiles = Array.isArray(o.tamperedFiles)
      ? o.tamperedFiles.filter((f) => typeof f === 'string' && f.trim() !== '')
      : [];
    const exitCode = o.exitCode === undefined ? null : o.exitCode;
    const passed =
      o.ok === true ||
      o.passed === true ||
      (o.ok === undefined && o.status === 'passed') ||
      (o.ok === undefined &&
        exitCode !== null &&
        exitCode !== '' &&
        Number.isFinite(Number(exitCode)) &&
        Number(exitCode) === 0);
    const outputText =
      typeof o.output === 'string'
        ? o.output
        : [o.stderr, o.stdout, o.error].filter((x) => typeof x === 'string' && x).join('\n');
    let fingerprint =
      typeof o.fingerprint === 'string' && o.fingerprint ? o.fingerprint : null;
    if (!passed && !fingerprint) {
      fingerprint = normalizeFailureFingerprint(outputText, exitCode);
    }

    const projectedAttempts = preflight ? record.attempts.length : record.attempts.length + 1;
    const attemptNo = preflight ? record.attempts.length : projectedAttempts;
    const attempt = {
      attempt: attemptNo,
      state: '',
      ok: passed,
      exitCode: exitCode === undefined ? null : exitCode,
      fingerprint: fingerprint || null,
      at: new Date(nowMs).toISOString(),
      ...(Number.isFinite(Number(o.durationMs)) ? { durationMs: Number(o.durationMs) } : {}),
      ...(tamperedFiles.length > 0 ? { tamperedFiles } : {}),
      ...(scopeViolation ? { scopeViolation: true } : {}),
      ...(preflight ? { preflight: true } : {}),
      ...(typeof o.error === 'string' && o.error ? { error: o.error.slice(0, 500) } : {}),
    };

    let nextState;
    let nextAction = null;
    let escalationReason = null;
    let duplicate = false;

    if (scopeViolation) {
      nextState = 'escalated';
      escalationReason = 'scope_violation';
    } else if (tamperedFiles.length > 0 && contract.allowTestEdit !== true) {
      nextState = 'escalated';
      escalationReason = 'test_baseline_tampered';
    } else if (passed) {
      nextState = 'passed';
      nextAction = 'accept';
    } else {
      duplicate =
        fingerprint !== null &&
        record.lastFailureFingerprint !== null &&
        fingerprint === record.lastFailureFingerprint;
      const elapsedMs = Math.max(0, nowMs - record.admittedAtMs);
      const budgetExhausted =
        projectedAttempts >= contract.maxAttempts ||
        elapsedMs >= contract.wallSeconds * 1000;
      if (preflight) {
        nextState = 'failed';
        nextAction = 'retry';
      } else if (duplicate) {
        if (contract.reviewAvailable === true && record.reviewUsed !== true) {
          nextState = 'review';
          nextAction = 'review';
          record.reviewUsed = true;
        } else {
          nextState = 'escalated';
          escalationReason = 'duplicate_failure_fingerprint';
        }
      } else if (budgetExhausted) {
        nextState = 'escalated';
        escalationReason = 'budget_exhausted';
      } else {
        nextState = 'failed';
        nextAction = 'retry';
      }
      if (fingerprint) record.lastFailureFingerprint = fingerprint;
    }

    attempt.state = nextState;
    if (nextAction) attempt.nextAction = nextAction;
    if (escalationReason) attempt.escalationReason = escalationReason;

    if (!preflight) {
      record.attempts.push(cloneJson(attempt));
      if (record.attempts.length > MAX_STORED_ATTEMPTS) {
        record.attempts.splice(0, record.attempts.length - MAX_STORED_ATTEMPTS);
      }
    }
    record.state = nextState;
    record.nextAction = nextAction;
    record.escalationReason = escalationReason;
    record.lastAttempt = cloneJson(attempt);

    return {
      key,
      runId: contract.runId,
      chunkId: contract.chunkId,
      sessionId: contract.sessionId,
      state: nextState,
      verifyState: nextState,
      nextAction,
      escalationReason,
      duplicate,
      attempt: cloneJson(attempt),
      attemptCount: record.attempts.length,
    };
  }

  /**
   * 触发（或复用）一次异步验收。
   * 同一 key 已有进行中的验收 Promise 时绝不重复启动，直接复用。
   */
  async triggerAsyncVerify(key, options = {}) {
    const opt = options && typeof options === 'object' ? options : {};
    const record = this.#records.get(key);
    if (!record) return { state: 'idle', verifyState: 'idle', pending: false, key };
    const store = opt.runStore || this.runStore;
    const rawBudget = Number(opt.waitBudgetMs);
    const waitBudgetMs =
      opt.waitBudgetMs === undefined || opt.waitBudgetMs === null
        ? 0
        : Number.isFinite(rawBudget) && rawBudget > 0
          ? rawBudget
          : 0;

    if (record.state === 'passed' || record.state === 'escalated') {
      return this.#terminalResult(record);
    }
    if (record.inFlight) {
      return this.#waitForJob(record, record.inFlight, waitBudgetMs);
    }

    const contract = record.contract;
    const workspaceAudit =
      opt.workspaceAudit && typeof opt.workspaceAudit === 'object' && !Array.isArray(opt.workspaceAudit)
        ? opt.workspaceAudit
        : null;
    const scopeViolation = workspaceAudit?.scopeViolation === true;
    const preTampered = detectTamperedTestFiles(contract.workspaceRoot, contract.frozenTestHashes);
    if (scopeViolation || (preTampered.length > 0 && contract.allowTestEdit !== true)) {
      const transition = this.evaluateTransition(key, {
        preflight: true,
        ok: false,
        scopeViolation,
        tamperedFiles: preTampered,
        exitCode: null,
        output: '',
      });
      this.#persistTransition(record, transition, store);
      return this.#terminalResult(record);
    }

    const attemptNo = record.attempts.length + 1;
    record.currentAttemptNo = attemptNo;
    record.state = 'executing';
    record.nextAction = null;
    record.escalationReason = null;
    record.pending = true;

    const runner =
      typeof opt.runner === 'function'
        ? opt.runner
        : typeof this.runner === 'function'
          ? this.runner
          : defaultVerifyRunner;

    const jobPromise = (async () => {
      let raw;
      try {
        raw = await runner(cloneJson(contract));
      } catch (err) {
        raw = {
          ok: false,
          exitCode: 1,
          error: err && err.message ? err.message : String(err),
          stderr: err && err.stack ? String(err.stack) : String(err),
        };
      }
      record.state = 'verifying';
      const r = raw && typeof raw === 'object' ? raw : { ok: false, exitCode: 1, error: String(raw) };
      const postTampered = detectTamperedTestFiles(contract.workspaceRoot, contract.frozenTestHashes);
      const tamperedSet = new Set([
        ...postTampered,
        ...(Array.isArray(r.tamperedFiles)
          ? r.tamperedFiles.filter((f) => typeof f === 'string' && f.trim())
          : []),
      ]);
      const postScope = r.scopeViolation === true || scopeViolation;
      const outputText =
        typeof r.output === 'string'
          ? r.output
          : [r.stderr, r.stdout, typeof r.error === 'string' ? r.error : '']
              .filter((x) => typeof x === 'string' && x)
              .join('\n');
      const exitCode = r.exitCode === undefined ? null : r.exitCode;
      const ok =
        r.ok === true ||
        (r.ok === undefined && exitCode !== null && Number.isFinite(Number(exitCode)) && Number(exitCode) === 0);
      const transition = this.evaluateTransition(key, {
        ok,
        exitCode,
        output: outputText,
        fingerprint: typeof r.fingerprint === 'string' ? r.fingerprint : undefined,
        durationMs: r.durationMs,
        error: typeof r.error === 'string' ? r.error : undefined,
        scopeViolation: postScope,
        tamperedFiles: [...tamperedSet],
      });
      this.#persistTransition(record, transition, store);
      return this.#terminalResult(record);
    })();
    record.inFlight = jobPromise;
    const clearInFlight = () => {
      if (record.inFlight === jobPromise) record.inFlight = null;
      record.pending = false;
    };
    jobPromise.then(clearInFlight, clearInFlight);
    // 防止后台任务在无人等待时产生 unhandledRejection（job 已尽量内部兜底）。
    jobPromise.catch(() => {});
    return this.#waitForJob(record, jobPromise, waitBudgetMs);
  }

  /** 当前精简状态快照；key 可以是 `${runId}::${chunkId}` 或 sessionId。 */
  getStatus(key) {
    let record = this.#records.get(key);
    if (!record) {
      for (const rec of this.#records.values()) {
        if (rec.contract.sessionId && rec.contract.sessionId === key) {
          record = rec;
          break;
        }
      }
    }
    if (!record) return null;
    const contract = record.contract;
    const pending =
      Boolean(record.inFlight) ||
      record.state === 'executing' ||
      record.state === 'verifying';
    return {
      key: record.key,
      state: record.state,
      verifyState: record.state,
      runId: contract.runId || '',
      chunkId: contract.chunkId || '',
      ...(contract.sessionId ? { sessionId: contract.sessionId } : {}),
      pending,
      attemptCount: record.attempts.length,
      attempts: cloneJson(record.attempts.slice(-MAX_STORED_ATTEMPTS)),
      ...(record.lastAttempt ? { lastAttempt: cloneJson(record.lastAttempt) } : {}),
      ...(record.nextAction ? { nextAction: record.nextAction } : {}),
      ...(record.escalationReason ? { escalationReason: record.escalationReason } : {}),
      reviewUsed: record.reviewUsed === true,
      admittedAt: contract.admittedAt || '',
      frozenTestFiles: Array.isArray(contract.frozenTestFiles) ? contract.frozenTestFiles.slice() : [],
      source: 'verifyFsm',
    };
  }

  async #waitForJob(record, jobPromise, waitBudgetMs) {
    const pendingResult = () => ({
      state: 'verifying',
      verifyState: 'verifying',
      pending: true,
      attempt: record.currentAttemptNo || record.attempts.length + 1,
      runId: record.contract.runId || '',
      chunkId: record.contract.chunkId || '',
      ...(record.contract.sessionId ? { sessionId: record.contract.sessionId } : {}),
    });
    if (!(waitBudgetMs > 0)) return await jobPromise;
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(PENDING_SENTINEL), waitBudgetMs);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([jobPromise, timeoutPromise]);
      if (result === PENDING_SENTINEL) return pendingResult();
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #contractSnapshot(record) {
    return {
      ...cloneJson(record.contract),
      state: record.state,
    };
  }

  #terminalResult(record) {
    const contract = record.contract;
    return {
      state: record.state,
      verifyState: record.state,
      runId: contract.runId || '',
      chunkId: contract.chunkId || '',
      ...(contract.sessionId ? { sessionId: contract.sessionId } : {}),
      ...(record.nextAction ? { nextAction: record.nextAction } : {}),
      ...(record.escalationReason ? { escalationReason: record.escalationReason } : {}),
      ...(record.lastAttempt ? { attempt: cloneJson(record.lastAttempt) } : {}),
      attemptCount: record.attempts.length,
      pending: false,
    };
  }

  #persistTransition(record, transition, store) {
    if (!transition) return;
    const target = store || this.runStore;
    if (!target || typeof target.recordVerifyAttempt !== 'function') return;
    const runId = record.contract.runId;
    const chunkId = record.contract.chunkId;
    if (!runId || !chunkId) return;
    try {
      target.recordVerifyAttempt(runId, chunkId, {
        verifyState: transition.state,
        verifyContract: record.contract,
        attempt: transition.attempt,
        ...(transition.escalationReason ? { escalationReason: transition.escalationReason } : {}),
      });
    } catch {
      /* RunStore 是旁路，落盘失败不能打断验收结果 */
    }
  }
}

export const DEFAULT_VERIFY_WAIT_BUDGET_MS = DEFAULT_WAIT_BUDGET_MS;
export default VerifyStateMachine;
