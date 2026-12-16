/**
 * Wave C1 Chunk 2 — Phase 2 并发 Writer 自动 git worktree + Bridge Commit Gate.
 *
 * 纯 Node 内置模块实现（node:child_process / node:fs / node:path / node:crypto），
 * 不依赖其他桥接模块。所有 git 调用同步执行并带 windowsHide / timeout，任何
 * worktree 创建失败都降级为串行 Phase 1（serial_fallback），绝不抛未捕获异常。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const HOST_METADATA_DIRS = Object.freeze(['.dsh-context', '.dsh-ops', '.bridge-worktrees']);
const DEFAULT_BASE_DIR = '.bridge-worktrees';
const DEFAULT_GIT_TIMEOUT_MS = 15_000;

function toSlashes(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

function makeError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

/** 统一转为仓库相对 POSIX 路径（去前导 `./`、合并重复 `/`）。 */
export function normalizeRepoRelPath(p) {
  let s = toSlashes(p).trim();
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/+/g, '/');
  return s;
}

function normalizeDirPrefix(owned) {
  let s = normalizeRepoRelPath(owned);
  while (s.startsWith('/')) s = s.slice(1);
  s = s.replace(/\/+$/, '');
  return s;
}

function isHostMetadataRepoPath(relPath) {
  const rel = normalizeRepoRelPath(relPath).replace(/^\/+/, '');
  if (!rel) return false;
  const first = rel.split('/')[0].toLowerCase();
  return HOST_METADATA_DIRS.some((dir) => dir === first);
}

function isPathIgnoredByManager(relPath, baseDirName = DEFAULT_BASE_DIR) {
  const rel = normalizeRepoRelPath(relPath).replace(/^\/+/, '');
  if (!rel) return false;
  const first = rel.split('/')[0].toLowerCase();
  if (first === String(baseDirName || DEFAULT_BASE_DIR).toLowerCase()) return true;
  return HOST_METADATA_DIRS.some((dir) => dir === first);
}

function pathCompareKey(relPath) {
  const rel = normalizeRepoRelPath(relPath);
  return process.platform === 'win32' ? rel.toLowerCase() : rel;
}

function sanitizeSegment(value, fallback) {
  let s = String(value ?? '').trim();
  s = s.replace(/[^A-Za-z0-9._-]/g, '_');
  s = s.replace(/\.\.+/g, '_');
  s = s.replace(/^\.+/, '');
  if (!s) s = fallback;
  return s.slice(0, 96);
}

/**
 * 判断该批 chunk 是否需要 worktree 并行：
 * writer chunk = 拥有非空 ownedFiles 或 mode === 'write'。
 * writer 数量 >= 2，或任一 chunk 标记 highRisk === true 时启用。
 */
export function shouldUseWorktree(chunks = []) {
  const list = Array.isArray(chunks) ? chunks : [];
  let writerCount = 0;
  let highRisk = false;
  for (const chunk of list) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.highRisk === true) highRisk = true;
    const owned = Array.isArray(chunk.ownedFiles)
      ? chunk.ownedFiles.some((f) => typeof f === 'string' && f.trim() !== '')
      : false;
    if (owned || chunk.mode === 'write') writerCount += 1;
  }
  return highRisk || writerCount >= 2;
}

/** 同步检查目标目录是否位于 git 工作树内。 */
export function isGitRepository(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return false;
  try {
    const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: repoRoot,
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    });
    if (res.error || res.status !== 0) return false;
    return String(res.stdout || '').trim() === 'true';
  } catch {
    return false;
  }
}

/** 读取当前 HEAD 提交；失败返回 null。 */
export function getHeadCommit(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return null;
  try {
    const res = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    });
    if (res.error || res.status !== 0) return null;
    const out = String(res.stdout || '').trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * 判断 relPath 是否落在 ownedFiles 范围内：
 * - 精确文件路径匹配；
 * - 目录前缀匹配（`src/lib/` 或 `src/lib` 均匹配 `src/lib/a.mjs`）；
 * - 宿主元数据目录（.dsh-context/.dsh-ops/.bridge-worktrees）一律忽略（返回 false）。
 */
export function isPathInOwnedScope(relPath, ownedFiles = []) {
  const targetNorm = normalizeRepoRelPath(relPath).replace(/^\/+/, '').replace(/\/+$/, '');
  if (!targetNorm) return false;
  if (isHostMetadataRepoPath(targetNorm)) return false;
  const target = pathCompareKey(targetNorm);
  const ownedList = Array.isArray(ownedFiles) ? ownedFiles : [];
  for (const raw of ownedList) {
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    if (isHostMetadataRepoPath(raw)) continue;
    const owned = normalizeDirPrefix(raw);
    if (!owned) continue;
    const ownedKey = pathCompareKey(owned);
    if (target === ownedKey) return true;
    if (target.startsWith(`${ownedKey}/`)) return true;
  }
  return false;
}

function defaultGitRunner(args, options = {}) {
  const timeout =
    Number.isFinite(Number(options.timeout)) && Number(options.timeout) > 0
      ? Number(options.timeout)
      : DEFAULT_GIT_TIMEOUT_MS;
  try {
    const res = spawnSync('git', args, {
      cwd: options.cwd,
      windowsHide: true,
      timeout,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    return {
      status: typeof res.status === 'number' ? res.status : res.error ? 1 : 0,
      stdout: res.stdout == null ? '' : String(res.stdout),
      stderr: res.stderr == null ? '' : String(res.stderr),
      error: res.error || null,
    };
  } catch (err) {
    return { status: 1, stdout: '', stderr: '', error: err };
  }
}

function normalizeGitResult(raw) {
  if (typeof raw === 'string') {
    return { ok: true, status: 0, stdout: raw, stderr: '', error: null };
  }
  if (raw && typeof raw === 'object') {
    const status =
      Number.isFinite(Number(raw.status))
        ? Number(raw.status)
        : raw.error
          ? 1
          : raw.ok === false
            ? 1
            : 0;
    const error = raw.error || null;
    const ok = raw.ok !== false && !error && status === 0;
    return {
      ok,
      status,
      stdout: raw.stdout == null ? '' : String(raw.stdout),
      stderr: raw.stderr == null ? '' : String(raw.stderr),
      error,
    };
  }
  return { ok: false, status: 1, stdout: '', stderr: '', error: makeError('git runner returned no result') };
}

function gitErrorMessage(result, fallback) {
  if (!result) return fallback;
  if (result.error && result.error.message) return result.error.message;
  const stderr = String(result.stderr || '').trim();
  if (stderr) return stderr;
  const stdout = String(result.stdout || '').trim();
  if (stdout) return stdout;
  return fallback;
}

/** 解析 `git status --porcelain` 输出为 [{ path, status }]（status: added|modified|deleted）。 */
function parsePorcelainStatus(output) {
  const entries = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.length < 4) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    let p = rawLine.slice(3).trim();
    if (!p) continue;
    if (p.startsWith('"') && p.endsWith('"')) {
      try {
        p = JSON.parse(p);
      } catch {
        p = p.slice(1, -1);
      }
    }
    if (p.includes(' -> ')) {
      p = p.split(' -> ').pop().trim();
      if (p.startsWith('"') && p.endsWith('"')) {
        try {
          p = JSON.parse(p);
        } catch {
          p = p.slice(1, -1);
        }
      }
    }
    p = normalizeRepoRelPath(p);
    if (!p) continue;
    let status = 'modified';
    if (x === '?' && y === '?') status = 'added';
    else if (x === 'D' || y === 'D') status = 'deleted';
    else if (x === 'A' || y === 'A') status = 'added';
    entries.push({ path: p, status });
  }
  return entries;
}

function snapshotFile(repoRoot, relPath) {
  const abs = path.join(repoRoot, ...normalizeRepoRelPath(relPath).split('/'));
  try {
    if (!fs.existsSync(abs)) return { abs, existed: false, buffer: null };
    const stat = fs.lstatSync(abs);
    if (stat.isDirectory()) return { abs, existed: false, buffer: null };
    return { abs, existed: true, buffer: fs.readFileSync(abs) };
  } catch {
    return { abs, existed: false, buffer: null };
  }
}

function restoreSnapshots(snapshotMap) {
  for (const snap of snapshotMap.values()) {
    try {
      if (snap.existed) {
        fs.mkdirSync(path.dirname(snap.abs), { recursive: true });
        fs.writeFileSync(snap.abs, snap.buffer);
      } else {
        try {
          fs.rmSync(snap.abs, { force: true });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* 回滚尽力而为，绝不抛未捕获异常 */
    }
  }
}

/**
 * 多 writer worktree 生命周期管理。允许注入 gitRunner(args, options) 以稳定模拟
 * Windows 文件锁 / 权限 / git 失败场景。
 */
export class WorktreeManager {
  constructor({ baseDirName = DEFAULT_BASE_DIR, gitRunner } = {}) {
    this.baseDirName = typeof baseDirName === 'string' && baseDirName.trim() ? baseDirName.trim() : DEFAULT_BASE_DIR;
    this.gitRunner = typeof gitRunner === 'function' ? gitRunner : defaultGitRunner;
  }

  _runGit(args, options = {}) {
    try {
      return normalizeGitResult(this.gitRunner(args, options));
    } catch (err) {
      return { ok: false, status: 1, stdout: '', stderr: '', error: err };
    }
  }

  /** 为每个 writer chunk 创建独立 detached worktree；失败自动清理并降级串行。 */
  prepareWaveWorktrees({ repoRoot, runId, chunks, baseRef = 'HEAD' } = {}) {
    let baseCommit = null;
    try {
      baseCommit = repoRoot ? getHeadCommit(repoRoot) : null;
    } catch {
      baseCommit = null;
    }
    try {
      if (!repoRoot || !isGitRepository(repoRoot)) {
        return {
          ok: true,
          mode: 'serial_fallback',
          fallbackToPhase1: true,
          reason: 'not_git_repository',
          baseCommit,
          worktrees: [],
        };
      }
      if (!shouldUseWorktree(chunks)) {
        return {
          ok: true,
          mode: 'serial_fallback',
          fallbackToPhase1: true,
          reason: 'no_parallel_writers',
          baseCommit,
          worktrees: [],
        };
      }
      if (!baseCommit) {
        return {
          ok: true,
          mode: 'serial_fallback',
          fallbackToPhase1: true,
          reason: 'base_commit_unavailable',
          baseCommit: null,
          worktrees: [],
        };
      }
      const writerChunks = (Array.isArray(chunks) ? chunks : []).filter((chunk) => {
        if (!chunk || typeof chunk !== 'object') return false;
        const owned =
          Array.isArray(chunk.ownedFiles) &&
          chunk.ownedFiles.some((f) => typeof f === 'string' && f.trim() !== '');
        return owned || chunk.mode === 'write';
      });
      if (writerChunks.length === 0) {
        return {
          ok: true,
          mode: 'serial_fallback',
          fallbackToPhase1: true,
          reason: 'no_writer_chunks',
          baseCommit,
          worktrees: [],
        };
      }
      const safeRunId = sanitizeSegment(runId, `run_${randomUUID().slice(0, 8)}`);
      const created = [];
      const worktrees = [];
      try {
        for (const chunk of writerChunks) {
          const rawChunkId = chunk.chunkId ?? chunk.id ?? `chunk_${created.length + 1}`;
          const safeChunkId = sanitizeSegment(rawChunkId, `chunk_${created.length + 1}`);
          const worktreePath = path.resolve(
            repoRoot,
            this.baseDirName,
            safeRunId,
            safeChunkId,
          );
          try {
            fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
          } catch {
            /* git worktree add 会自行创建目录；mkdir 失败不提前终止 */
          }
          const addRes = this._runGit(
            ['worktree', 'add', '--detach', worktreePath, baseCommit],
            { cwd: repoRoot, timeout: 30000 },
          );
          if (!addRes.ok) {
            const err = new Error(
              gitErrorMessage(addRes, `git worktree add failed (baseRef=${baseRef || 'HEAD'})`),
            );
            throw err;
          }
          created.push(worktreePath);
          const ownedFiles = Array.isArray(chunk.ownedFiles)
            ? chunk.ownedFiles.filter((f) => typeof f === 'string' && f.trim() !== '')
            : [];
          worktrees.push({
            chunkId: rawChunkId,
            worktreePath,
            ownedFiles: [...ownedFiles],
            baseCommit,
          });
        }
      } catch (err) {
        for (const worktreePath of created) {
          try {
            this.cleanupWorktree({ repoRoot, worktreePath });
          } catch {
            /* cleanup best effort */
          }
        }
        try {
          fs.rmSync(path.resolve(repoRoot, this.baseDirName, safeRunId), {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 50,
          });
        } catch {
          /* ignore */
        }
        return {
          ok: true,
          mode: 'serial_fallback',
          fallbackToPhase1: true,
          reason: 'worktree_create_failed',
          error: err?.message || String(err),
          baseCommit,
          worktrees: [],
        };
      }
      return {
        ok: true,
        mode: 'worktree',
        fallbackToPhase1: false,
        baseCommit,
        worktrees,
      };
    } catch (err) {
      return {
        ok: true,
        mode: 'serial_fallback',
        fallbackToPhase1: true,
        reason: 'worktree_unexpected_error',
        error: err?.message || String(err),
        baseCommit,
        worktrees: [],
      };
    }
  }

  /** 清理单个 worktree：git remove → rmSync 残留目录 → best-effort prune。 */
  cleanupWorktree({ repoRoot, worktreePath } = {}) {
    if (!worktreePath) return { ok: true, removed: false };
    try {
      if (repoRoot) {
        this._runGit(['worktree', 'remove', '--force', worktreePath], {
          cwd: repoRoot,
          timeout: 15000,
        });
      }
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(worktreePath, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
    } catch {
      /* ignore */
    }
    try {
      if (repoRoot) {
        this._runGit(['worktree', 'prune'], { cwd: repoRoot, timeout: 15000 });
      }
    } catch {
      /* ignore */
    }
    return { ok: true, removed: true };
  }

  /** 清理某次 run 下全部 worktree 并移除空的 run 目录。 */
  cleanupRunWorktrees({ repoRoot, runId } = {}) {
    if (!repoRoot) return { ok: true, cleaned: [] };
    const safeRunId = sanitizeSegment(runId, 'run');
    const runDir = path.resolve(repoRoot, this.baseDirName, safeRunId);
    const cleaned = [];
    try {
      if (fs.existsSync(runDir)) {
        const entries = fs.readdirSync(runDir, { withFileTypes: true });
        for (const entry of entries) {
          const target = path.join(runDir, entry.name);
          if (entry.isDirectory()) {
            this.cleanupWorktree({ repoRoot, worktreePath: target });
            cleaned.push(target);
          } else {
            try {
              fs.rmSync(target, { force: true });
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(runDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
    } catch {
      /* ignore */
    }
    try {
      this._runGit(['worktree', 'prune'], { cwd: repoRoot, timeout: 15000 });
    } catch {
      /* ignore */
    }
    return { ok: true, cleaned };
  }
}

/**
 * Bridge Commit Gate：worktree 变更收集、范围/漂移/交叉冲突校验与带快照回滚的原子合并。
 */
export class BridgeCommitGate {
  constructor({ baseDirName = DEFAULT_BASE_DIR, gitRunner } = {}) {
    this.baseDirName = typeof baseDirName === 'string' && baseDirName.trim() ? baseDirName.trim() : DEFAULT_BASE_DIR;
    this.gitRunner = typeof gitRunner === 'function' ? gitRunner : defaultGitRunner;
  }

  _runGit(args, options = {}) {
    try {
      return normalizeGitResult(this.gitRunner(args, options));
    } catch (err) {
      return { ok: false, status: 1, stdout: '', stderr: '', error: err };
    }
  }

  _isIgnoredPath(relPath) {
    return isPathIgnoredByManager(relPath, this.baseDirName);
  }

  /** 用 `git status --porcelain -uall` 收集 worktree 内变更并读取文件内容。 */
  collectWorktreeChanges({ worktreePath, baseCommit } = {}) {
    if (!worktreePath) return { changedFiles: [], error: 'worktreePath is required' };
    const statusRes = this._runGit(['status', '--porcelain', '-uall'], {
      cwd: worktreePath,
      timeout: 15000,
    });
    if (!statusRes.ok) {
      return {
        changedFiles: [],
        error: gitErrorMessage(statusRes, 'git status failed'),
      };
    }
    const parsed = parsePorcelainStatus(statusRes.stdout).filter((entry) => !this._isIgnoredPath(entry.path));
    const changedFiles = parsed.map((entry) => {
      const rel = normalizeRepoRelPath(entry.path);
      let contentBuffer = null;
      if (entry.status !== 'deleted') {
        try {
          contentBuffer = fs.readFileSync(path.join(worktreePath, ...rel.split('/')));
        } catch {
          contentBuffer = null;
        }
      }
      return { path: rel, status: entry.status, contentBuffer };
    });
    return { changedFiles };
  }

  /** 单 candidate 校验：ownedFiles 范围 + 主仓基线漂移（HEAD 提交与未提交改动）。 */
  evaluateCandidate({ repoRoot, worktreePath, baseCommit, chunkId, ownedFiles = [] } = {}) {
    const collected = this.collectWorktreeChanges({ worktreePath, baseCommit });
    const changedFiles = Array.isArray(collected.changedFiles) ? collected.changedFiles : [];

    // 1) 范围校验
    const violations = changedFiles
      .filter((cf) => !isPathInOwnedScope(cf.path, ownedFiles))
      .map((cf) => ({ path: cf.path, status: cf.status }));
    if (violations.length > 0) {
      return {
        ok: false,
        code: 'OUT_OF_OWNED_SCOPE',
        chunkId,
        violations,
        violationPaths: violations.map((v) => v.path),
      };
    }

    // 2) 基线漂移检测
    const changedKeys = new Set(changedFiles.map((cf) => pathCompareKey(cf.path)));
    const driftedMap = new Map();
    const headRes = this._runGit(['rev-parse', 'HEAD'], { cwd: repoRoot, timeout: 5000 });
    const currentHead = headRes.ok ? headRes.stdout.trim() : '';
    if (baseCommit && currentHead && currentHead !== baseCommit) {
      const diffRes = this._runGit(['diff', '--name-only', `${baseCommit}..HEAD`], {
        cwd: repoRoot,
        timeout: 15000,
      });
      if (diffRes.ok) {
        for (const rawLine of diffRes.stdout.split(/\r?\n/)) {
          const rel = normalizeRepoRelPath(rawLine);
          if (!rel || this._isIgnoredPath(rel)) continue;
          const key = pathCompareKey(rel);
          if (changedKeys.has(key)) driftedMap.set(key, rel);
        }
      }
    }
    // 主仓工作区未提交改动（含未跟踪文件）与 candidate 变更路径交集同样判漂移
    const mainStatusRes = this._runGit(['status', '--porcelain', '-uall'], {
      cwd: repoRoot,
      timeout: 15000,
    });
    if (mainStatusRes.ok) {
      for (const entry of parsePorcelainStatus(mainStatusRes.stdout)) {
        if (this._isIgnoredPath(entry.path)) continue;
        const key = pathCompareKey(entry.path);
        if (changedKeys.has(key)) driftedMap.set(key, entry.path);
      }
    }
    if (driftedMap.size > 0) {
      return {
        ok: false,
        code: 'BASE_DRIFT_CONFLICT',
        chunkId,
        driftedFiles: [...driftedMap.values()],
      };
    }

    return {
      ok: true,
      chunkId,
      ownedFiles: Array.isArray(ownedFiles) ? ownedFiles.filter((f) => typeof f === 'string') : [],
      baseCommit,
      changedFiles,
    };
  }

  /**
   * 原子合并多个已通过范围校验的 candidate 到主仓：
   * 未 evaluate 的先 evaluate → 交叉冲突检测 → 快照后写入 → verifyFn 验收（失败完整回滚）→ 清理 worktree。
   */
  async commitWave({ repoRoot, baseCommit, candidates = [], verifyFn = null, worktreeManager = null, runId = null } = {}) {
    const rawCandidates = Array.isArray(candidates) ? candidates : [];
    const cleanupWorktrees = () => {
      if (worktreeManager && typeof worktreeManager.cleanupRunWorktrees === 'function' && runId) {
        try {
          worktreeManager.cleanupRunWorktrees({ repoRoot, runId });
        } catch {
          /* cleanup best effort */
        }
      }
    };
    const effectiveBaseCommit =
      baseCommit ||
      rawCandidates.find((c) => c && typeof c === 'object' && c.baseCommit)?.baseCommit ||
      getHeadCommit(repoRoot);

    // 1) 每个 candidate 若尚未 evaluate，先执行 evaluateCandidate
    const candidatesEvaluated = [];
    for (const raw of rawCandidates) {
      if (!raw || typeof raw !== 'object') continue;
      let evaluated = raw;
      if (!Array.isArray(raw.changedFiles) && raw.worktreePath) {
        evaluated = this.evaluateCandidate({
          repoRoot,
          worktreePath: raw.worktreePath,
          baseCommit: raw.baseCommit || effectiveBaseCommit,
          chunkId: raw.chunkId,
          ownedFiles: raw.ownedFiles || [],
        });
      }
      if (evaluated.ok === false) {
        cleanupWorktrees();
        return evaluated;
      }
      candidatesEvaluated.push(evaluated);
    }

    // 2) 交叉冲突检测（同路径被多个 chunk 修改）
    const pathOwners = new Map();
    for (const candidate of candidatesEvaluated) {
      const files = Array.isArray(candidate.changedFiles) ? candidate.changedFiles : [];
      const seenInChunk = new Set();
      for (const cf of files) {
        const rel = normalizeRepoRelPath(cf.path);
        if (!rel) continue;
        const key = pathCompareKey(rel);
        if (seenInChunk.has(key)) continue;
        seenInChunk.add(key);
        if (!pathOwners.has(key)) pathOwners.set(key, { path: rel, chunkIds: [] });
        const owner = pathOwners.get(key);
        const chunkId = candidate.chunkId ?? 'unknown';
        if (!owner.chunkIds.includes(chunkId)) owner.chunkIds.push(chunkId);
      }
    }
    const conflicts = [];
    for (const owner of pathOwners.values()) {
      if (owner.chunkIds.length > 1) conflicts.push(owner);
    }
    if (conflicts.length > 0) {
      return {
        ok: false,
        code: 'CROSS_CHUNK_CONFLICT',
        conflicts,
        conflictingPaths: conflicts.map((c) => c.path),
      };
    }

    // 3) 原子应用（先对全部目标文件建立主仓快照）
    const snapshotMap = new Map();
    const flatEntries = [];
    for (const candidate of candidatesEvaluated) {
      const files = Array.isArray(candidate.changedFiles) ? candidate.changedFiles : [];
      for (const cf of files) {
        const rel = normalizeRepoRelPath(cf.path);
        if (!rel) continue;
        const key = pathCompareKey(rel);
        if (!snapshotMap.has(key)) snapshotMap.set(key, snapshotFile(repoRoot, rel));
        flatEntries.push({
          chunkId: candidate.chunkId,
          path: rel,
          status: cf.status,
          contentBuffer: cf.contentBuffer,
        });
      }
    }
    const appliedChunks = candidatesEvaluated.map((c) => c.chunkId);
    const changedFiles = flatEntries.map((f) => ({
      chunkId: f.chunkId,
      path: f.path,
      status: f.status,
    }));

    try {
      for (const entry of flatEntries) {
        const snap = snapshotMap.get(pathCompareKey(entry.path));
        const abs = snap ? snap.abs : path.join(repoRoot, ...entry.path.split('/'));
        const isDelete = entry.status === 'deleted' || entry.contentBuffer === null;
        if (isDelete) {
          if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
          continue;
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const buf = Buffer.isBuffer(entry.contentBuffer)
          ? entry.contentBuffer
          : Buffer.from(entry.contentBuffer);
        fs.writeFileSync(abs, buf);
      }
    } catch (err) {
      restoreSnapshots(snapshotMap);
      return {
        ok: false,
        code: 'APPLY_FAILED',
        error: err?.message || String(err),
      };
    }

    // 4) 合并后验收：失败或抛错立即按快照完整回滚主仓
    if (typeof verifyFn === 'function') {
      let verifyResult;
      let verifyError = null;
      try {
        verifyResult = await verifyFn({
          repoRoot,
          baseCommit: effectiveBaseCommit,
          appliedChunks,
          changedFiles,
        });
      } catch (err) {
        verifyError = err?.message || String(err);
      }
      const verifyOk =
        !verifyError &&
        (verifyResult === true ||
          (verifyResult && typeof verifyResult === 'object' && verifyResult.ok === true));
      if (!verifyOk) {
        const error =
          verifyError ||
          (verifyResult && typeof verifyResult === 'object' && verifyResult.error
            ? String(verifyResult.error)
            : 'post-merge verification failed');
        restoreSnapshots(snapshotMap);
        return {
          ok: false,
          code: 'POST_MERGE_VERIFY_FAILED',
          error,
        };
      }
    }

    // 5) 成功：自动清理该 run 的 worktrees
    cleanupWorktrees();
    return { ok: true, appliedChunks, changedFiles };
  }
}

export default { WorktreeManager, BridgeCommitGate };
