/**
 * zstd-decoder.mjs -- zero-dependency zstd decompression for dialogue sources.
 *
 * The bridge runs inside whatever Node the harness host happens to ship, so
 * zstd support is a capability ladder rather than an assumption:
 *
 *   P0 `native`  the runtime exposes `zlib.createZstdDecompress` (Node 22.15+
 *                / 23.8+). Preferred: in-process, no child process, no glass.
 *   P1 `cli`     a trusted local `zstd` binary is available. Called with an
 *                argument array (`-dc --no-progress <file>`), `shell: false`
 *                and `windowsHide: true`; the child's stdout is streamed and
 *                never written back to disk.
 *   P2 `none`    neither exists. Callers get `ZSTD_DECODER_UNAVAILABLE` with
 *                `status: 'degraded'` and `retryable: true` -- never an empty
 *                read, because "no decoder" and "empty transcript" are
 *                different facts.
 *
 * Every read is bounded: a process-wide concurrency budget (default 2), a
 * decompressed byte budget (default 128 MiB), a per-line budget (default
 * 8 MiB) and a wall-clock budget (default 30 s). Exceeding a budget closes the
 * stream / kills the registered child before the error is surfaced.
 *
 * Error shape (all produced by `createZstdError`):
 *   { code, reasonCode, status: 'degraded' | 'error', retryable, details }
 *
 * Imports only Node builtins so a read-only
 * bridge surface can load it without any `node_modules` entry.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PassThrough } from 'node:stream';
import { finished } from 'node:stream/promises';
import { spawn } from 'node:child_process';

// ---------------------------------------------------------------------------
// Frozen contract constants
// ---------------------------------------------------------------------------

/** Reason codes every caller may branch on. */
export const ZSTD_REASON_CODES = Object.freeze({
  DECODER_UNAVAILABLE: 'ZSTD_DECODER_UNAVAILABLE',
  DECODE_FAILED: 'ZSTD_DECODE_FAILED',
  SOURCE_TOO_LARGE: 'SOURCE_TOO_LARGE',
  SOURCE_TIMEOUT: 'SOURCE_TIMEOUT',
  SOURCE_ABORTED: 'SOURCE_ABORTED',
});

/** Defaults for every hard boundary; all are overridable per call. */
export const ZSTD_LIMITS = Object.freeze({
  maxConcurrency: 2,
  maxDecompressedBytes: 128 * 1024 * 1024,
  maxLineBytes: 8 * 1024 * 1024,
  timeoutMs: 30_000,
});

const ZSTD_BIN_ENV = 'DSH_BRIDGE_ZSTD_BIN';
const STDERR_CAPTURE_LIMIT = 4096;
const KILL_GRACE_MS = 250;
const KILL_FORCE_GRACE_MS = 1000;
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

const ERROR_META = Object.freeze({
  ZSTD_DECODER_UNAVAILABLE: { status: 'degraded', retryable: true },
  ZSTD_DECODE_FAILED: { status: 'error', retryable: false },
  SOURCE_TOO_LARGE: { status: 'error', retryable: false },
  SOURCE_TIMEOUT: { status: 'error', retryable: true },
  SOURCE_ABORTED: { status: 'error', retryable: true },
  SOURCE_NOT_FOUND: { status: 'error', retryable: true },
  SOURCE_READ_FAILED: { status: 'error', retryable: true },
  SOURCE_INVALID_DESCRIPTOR: { status: 'error', retryable: false },
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Build the one error shape the whole source pipeline uses.
 *
 * @param {string} code one of the reason codes (unknown codes default to a
 *   non-retryable `error`).
 * @param {string} [message]
 * @param {Record<string, unknown>} [details]
 * @returns {Error & { code: string, reasonCode: string, status: string, retryable: boolean, details?: Record<string, unknown> }}
 */
export function createZstdError(code, message, details) {
  const normalizedCode = typeof code === 'string' && code !== '' ? code : 'ZSTD_DECODE_FAILED';
  const meta = ERROR_META[normalizedCode] || { status: 'error', retryable: false };
  const error = new Error(typeof message === 'string' && message !== '' ? message : normalizedCode);
  error.name = 'SourceDecodeError';
  error.code = normalizedCode;
  error.reasonCode = normalizedCode;
  error.status = meta.status;
  error.retryable = meta.retryable;
  error.ok = false;
  error.degraded = meta.status === 'degraded' || meta.retryable === true;
  if (details && typeof details === 'object') {
    error.details = { ...details };
    if (details.cause !== undefined) error.cause = details.cause;
  }
  return error;
}

/** @param {unknown} value @returns {boolean} */
function isSourceDecodeError(value) {
  return value instanceof Error && value.name === 'SourceDecodeError' && typeof value.code === 'string';
}

/** @param {unknown} value @returns {string} */
function messageOf(value) {
  if (value instanceof Error) return value.message;
  return String(value);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** @param {unknown} value */
function asOptions(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** @param {unknown} value @returns {string} */
function asNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : '';
}

/** @param {unknown} value @param {number | null} fallback @returns {number | null} */
function toPositiveInt(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

/** @param {unknown} value @param {number} fallback @returns {number} */
function resolveTimeoutMs(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.trunc(numeric);
}

// ---------------------------------------------------------------------------
// Capability detection (P0 native -> P1 CLI -> P2 unavailable)
// ---------------------------------------------------------------------------

/**
 * Probe the three-tier zstd capability ladder.
 *
 * Test seams: `options.zlibModule` (mock the runtime zlib),
 * `options.zstdBin` (explicit binary), `options.disableNative` /
 * `options.disableCli` (force a lower tier).
 *
 * @param {{
 *   zlibModule?: any,
 *   zstdBin?: string,
 *   env?: Record<string, string | undefined>,
 *   disableNative?: boolean,
 *   disableCli?: boolean,
 * }} [options]
 * @returns {{ available: boolean, mode: 'native' | 'cli' | 'none', bin: string | null, reasonCode: string | null }}
 */
export function detectZstdCapability(options = {}) {
  const opts = asOptions(options);

  if (opts.disableNative !== true) {
    const runtime = resolveRuntimeZlib(opts.zlibModule);
    if (runtime && typeof runtime.createZstdDecompress === 'function') {
      return { available: true, mode: 'native', bin: null, reasonCode: null };
    }
  }

  if (opts.disableCli !== true) {
    const bin = resolveZstdBin(opts);
    if (bin !== null) {
      return { available: true, mode: 'cli', bin, reasonCode: null };
    }
  }

  return {
    available: false,
    mode: 'none',
    bin: null,
    reasonCode: ZSTD_REASON_CODES.DECODER_UNAVAILABLE,
  };
}

/**
 * `undefined` means "use the real runtime zlib"; any explicit object is used
 * verbatim (so a mock without `createZstdDecompress` correctly disables P0).
 *
 * @param {unknown} override
 */
function resolveRuntimeZlib(override) {
  if (override === undefined) return zlib;
  if (override && typeof override === 'object') return override;
  return null;
}

/**
 * Explicit binary, then `DSH_BRIDGE_ZSTD_BIN`, then PATH.
 *
 * @param {Record<string, any>} opts
 * @returns {string | null}
 */
function resolveZstdBin(opts) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;

  const explicit = asNonEmptyString(opts.zstdBin);
  if (explicit !== '') {
    const resolved = resolveExecutableCandidate(explicit, env);
    if (resolved !== null) return resolved;
  }

  const fromEnv = asNonEmptyString(env[ZSTD_BIN_ENV]);
  if (fromEnv !== '') {
    const resolved = resolveExecutableCandidate(fromEnv, env);
    if (resolved !== null) return resolved;
  }

  return findExecutableOnPath(env);
}

/**
 * @param {string} candidate
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
function resolveExecutableCandidate(candidate, env) {
  const text = candidate.trim();
  if (text === '') return null;

  if (text.includes('/') || text.includes('\\')) {
    const absolute = path.isAbsolute(text) ? path.normalize(text) : path.resolve(text);
    return isUsableExecutable(absolute) ? absolute : null;
  }

  return findExecutableOnPath(env, [text]);
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string[]} [names]
 * @returns {string | null}
 */
function findExecutableOnPath(env, names) {
  const candidates = Array.isArray(names) && names.length > 0
    ? names
    : (process.platform === 'win32' ? ['zstd.exe'] : ['zstd']);
  const rawPath = asNonEmptyString(env.PATH || env.Path);
  if (rawPath === '') return null;

  for (const entry of rawPath.split(path.delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (directory === '') continue;
    for (const name of candidates) {
      const candidate = path.join(directory, name);
      if (isUsableExecutable(candidate)) return path.normalize(candidate);
    }
  }
  return null;
}

/**
 * A file that `spawn(..., { shell: false })` can plausibly execute. Node
 * script shims (`.js`/`.mjs`/`.cjs`) are accepted because they are run through
 * `process.execPath`; `.cmd`/`.bat` shims are not, since running them would
 * require a shell.
 *
 * @param {string} candidate
 * @returns {boolean}
 */
function isUsableExecutable(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * @param {string} filePath
 * @param {{ mode?: string } | null | undefined} capability
 */
function createUnavailableError(filePath, capability) {
  return createZstdError(
    ZSTD_REASON_CODES.DECODER_UNAVAILABLE,
    'No zstd decoder is available: the runtime exposes no zstd decompressor '
      + 'and no trusted zstd binary was found on this machine.',
    { filePath, mode: capability && capability.mode ? capability.mode : 'none' },
  );
}

// ---------------------------------------------------------------------------
// Concurrency budget
// ---------------------------------------------------------------------------

/**
 * Process-wide async semaphore. Each waiter declares its own cap (default 2);
 * a slot is released on stream end, stream error, early close or timeout.
 */
const zstdSlots = { active: 0, queue: [] };

/**
 * @param {unknown} maxConcurrency
 * @returns {number}
 */
function toConcurrencyCap(maxConcurrency) {
  const numeric = Number(maxConcurrency);
  if (!Number.isInteger(numeric) || numeric <= 0) return ZSTD_LIMITS.maxConcurrency;
  return Math.min(numeric, 64);
}

/**
 * @param {unknown} maxConcurrency
 * @returns {Promise<() => void>} release callback (idempotent)
 */
function acquireZstdSlot(maxConcurrency) {
  const requested = toConcurrencyCap(maxConcurrency);
  return new Promise((resolve) => {
    zstdSlots.queue.push({ requested, resolve });
    pumpZstdSlots();
  });
}

function pumpZstdSlots() {
  for (let index = 0; index < zstdSlots.queue.length;) {
    const waiter = zstdSlots.queue[index];
    if (zstdSlots.active < waiter.requested) {
      zstdSlots.queue.splice(index, 1);
      zstdSlots.active += 1;
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        zstdSlots.active = Math.max(0, zstdSlots.active - 1);
        pumpZstdSlots();
      });
    } else {
      index += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Public streaming API
// ---------------------------------------------------------------------------

/**
 * Open one decompressed byte stream.
 *
 * The resolved value is the decompressed `Readable` **decorated** with the
 * handle fields (`mode`, `bin`, `pid`, `timedOut`, `stderr`, `close()`,
 * `settle()`), so callers may either `for await` it like a plain stream or
 * drive it like a handle.
 *
 * The timeout is armed here: on expiry the stream is destroyed and, for the
 * CLI tier, the registered child is terminated (SIGTERM, then SIGKILL after a
 * short Windows-safe grace period).
 *
 * @param {string} filePath
 * @param {{
 *   zlibModule?: any,
 *   zstdBin?: string,
 *   execPath?: string,
 *   zstdRuntime?: string,
 *   zstdOptions?: Record<string, unknown>,
 *   env?: Record<string, string | undefined>,
 *   disableNative?: boolean,
 *   disableCli?: boolean,
 *   maxConcurrency?: number,
 *   timeoutMs?: number,
 *   capability?: { available: boolean, mode: string, bin: string | null },
 * }} [options]
 * @returns {Promise<any>} decorated decompressed stream
 */
export async function openZstdStream(filePath, options = {}) {
  const opts = asOptions(options);
  const target = asNonEmptyString(filePath);
  if (target === '') {
    throw createZstdError(
      ZSTD_REASON_CODES.DECODE_FAILED,
      'openZstdStream requires a non-empty source path.',
    );
  }

  const capability = resolveCapability(opts);
  if (capability.available !== true) throw createUnavailableError(target, capability);

  let stat;
  try {
    stat = await fs.promises.stat(target);
  } catch (error) {
    throw createZstdError(
      ZSTD_REASON_CODES.DECODE_FAILED,
      `Cannot read zstd source: ${target} (${messageOf(error)})`,
      { filePath: target, cause: error },
    );
  }
  if (!stat.isFile()) {
    throw createZstdError(
      ZSTD_REASON_CODES.DECODE_FAILED,
      `zstd source is not a regular file: ${target}`,
      { filePath: target },
    );
  }

  const timeoutMs = resolveTimeoutMs(opts.timeoutMs, ZSTD_LIMITS.timeoutMs);
  const releaseSlot = await acquireZstdSlot(opts.maxConcurrency);
  const state = {
    mode: capability.mode === 'native' ? 'native' : 'cli',
    bin: typeof capability.bin === 'string' ? capability.bin : null,
    child: null,
    pid: null,
    timedOut: false,
    timeoutError: null,
    stopped: false,
    stderrText: '',
    timer: null,
  };

  let opened;
  try {
    opened = state.mode === 'native'
      ? openNativeStream(target, opts, state)
      : openCliStream(target, capability, opts, state);
  } catch (error) {
    releaseSlot();
    if (isSourceDecodeError(error)) throw error;
    throw createZstdError(
      ZSTD_REASON_CODES.DECODE_FAILED,
      `Cannot start the zstd decoder for ${target}: ${messageOf(error)}`,
      { filePath: target, pid: state.pid, cause: error },
    );
  }

  const stream = opened.stream;
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    try {
      releaseSlot();
    } catch (error) {
      /* a broken semaphore release must never mask the decode outcome */
    }
  };

  let closePromise = null;
  const close = () => {
    if (closePromise !== null) return closePromise;
    state.stopped = true;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    closePromise = Promise.resolve()
      .then(() => opened.close())
      .catch(() => {})
      .then(() => {
        releaseOnce();
      });
    return closePromise;
  };

  const releaseOnClose = () => {
    releaseOnce();
  };
  stream.once('close', releaseOnClose);
  stream.once('end', releaseOnClose);
  stream.once('error', releaseOnClose);

  if (timeoutMs > 0) {
    state.timer = setTimeout(() => {
      // Latch the timeout error *before* touching the child/stream: a later
      // non-zero exit (or a stream abort caused by the kill) must never
      // replace this outcome with ZSTD_DECODE_FAILED.
      state.timedOut = true;
      state.timeoutError = createZstdError(
        ZSTD_REASON_CODES.SOURCE_TIMEOUT,
        `Decompressing ${target} exceeded the ${timeoutMs} ms timeout.`,
        { filePath: target, timeoutMs, pid: state.pid },
      );
      void Promise.resolve(close()).catch(() => {});
    }, timeoutMs);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  }

  // A stream that errors before a consumer attaches must not become an
  // uncaught 'error' event on the main process.
  if (stream && typeof stream.on === 'function') stream.on('error', () => {});
  stream.mode = state.mode;
  stream.bin = state.bin;
  stream.pid = state.pid;
  stream.close = close;
  stream.settle = opened.settle;
  Object.defineProperty(stream, 'timedOut', {
    get: () => state.timedOut,
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(stream, 'timeoutError', {
    get: () => state.timeoutError,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(stream, 'stderr', {
    get: () => state.stderrText,
    enumerable: true,
    configurable: true,
  });

  return stream;
}

/** @param {Record<string, any>} opts */
function resolveCapability(opts) {
  if (opts.capability && typeof opts.capability === 'object') return opts.capability;
  return detectZstdCapability(opts);
}

/**
 * @param {string} target
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} state
 */
function openNativeStream(target, opts, state) {
  const runtime = resolveRuntimeZlib(opts.zlibModule);
  if (!runtime || typeof runtime.createZstdDecompress !== 'function') {
    throw createUnavailableError(target, { mode: 'none' });
  }

  const output = new PassThrough();
  function createDecoder() {
    const decoder = runtime.createZstdDecompress(opts.zstdOptions);
    decoder.on('error', (error) => output.destroy(error));
    decoder.pipe(output, { end: false });
    return decoder;
  }
  let decompressor;
  try {
    decompressor = createDecoder();
  } catch (error) {
    throw createZstdError(
      ZSTD_REASON_CODES.DECODE_FAILED,
      `Cannot create the native zstd decompressor: ${messageOf(error)}`,
      { filePath: target, cause: error },
    );
  }

  const readStream = fs.createReadStream(target);
  output.once('close', () => {
    readStream.destroy();
    decompressor.destroy();
  });
  async function finishFrame() {
    const done = finished(decompressor, { cleanup: true });
    decompressor.end();
    await done;
  }
  async function decodeFrames() {
    for await (let chunk of readStream) {
      while (chunk.length && !output.destroyed) {
        // Some Node builds (including 24.21) end the readable side at the
        // first frame even when a single write contains more compressed data.
        // Replay exactly the unconsumed bytes, preserving the outer budgets.
        const before = decompressor.bytesWritten;
        await new Promise((resolve, reject) => {
          decompressor.write(chunk, (error) => error ? reject(error) : resolve());
        });
        if (output.destroyed) return;
        if (before === undefined) break; // injected Transform without zlib counters
        const consumed = decompressor.bytesWritten - before;
        if (consumed === chunk.length) break;
        if (!Number.isSafeInteger(consumed) || consumed <= 0 || consumed > chunk.length) {
          throw new Error('Invalid zstd decoder input progress');
        }
        await finishFrame();
        if (output.destroyed) return;
        decompressor = createDecoder();
        chunk = chunk.subarray(consumed);
      }
    }
    if (output.destroyed) return;
    await finishFrame();
    output.end();
  }
  void decodeFrames().catch((error) => output.destroy(error));

  return {
    stream: output,
    settle: async () => ({ code: 0, signal: null, mode: 'native' }),
    close: async () => {
      output.destroy();
    },
  };
}

/**
 * @param {string} target
 * @param {{ bin: string | null, mode: string }} capability
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} state
 */
function openCliStream(target, capability, opts, state) {
  const invocation = buildSpawnInvocation(capability.bin, target, opts);

  let child;
  try {
    child = spawn(invocation.command, invocation.args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw createZstdError(
      ZSTD_REASON_CODES.DECODE_FAILED,
      `Unable to spawn the zstd decoder (${invocation.command}): ${messageOf(error)}`,
      { filePath: target, bin: capability.bin, cause: error },
    );
  }

  state.child = child;
  state.pid = Number.isInteger(child.pid) ? child.pid : null;

  const stdout = child.stdout;
  const stderr = child.stderr;
  let spawnError = null;
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  child.once('error', (error) => {
    spawnError = error instanceof Error ? error : new Error(messageOf(error));
    if (stdout && !stdout.destroyed) {
      try {
        stdout.destroy(spawnError);
      } catch (destroyError) {
        /* ignore */
      }
    }
    resolveExit({ code: null, signal: null });
  });
  child.once('close', (code, signal) => {
    resolveExit({
      code: Number.isInteger(code) ? code : null,
      signal: typeof signal === 'string' ? signal : null,
    });
  });

  // Drain both pipes even when we stop reading; an unread pipe can block the
  // child forever.
  if (stdout) stdout.on('error', () => {});
  if (stderr) {
    stderr.on('data', (chunk) => {
      if (state.stderrText.length >= STDERR_CAPTURE_LIMIT) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      state.stderrText = `${state.stderrText}${text}`.slice(0, STDERR_CAPTURE_LIMIT);
    });
    stderr.on('error', () => {});
  }

  const settle = async () => {
    const outcome = await exitPromise;
    if (spawnError !== null) {
      return {
        failure: createZstdError(
          ZSTD_REASON_CODES.DECODE_FAILED,
          `Unable to start the zstd decoder (${invocation.command}): ${spawnError.message}`,
          { filePath: target, bin: capability.bin, pid: state.pid, cause: spawnError },
        ),
      };
    }
    if (!state.stopped && !state.timedOut && state.timeoutError === null
      && outcome.code !== null && outcome.code !== 0) {
      const stderrText = state.stderrText.trim();
      return {
        failure: createZstdError(
          ZSTD_REASON_CODES.DECODE_FAILED,
          `zstd decoder exited with code ${outcome.code}`
            + (stderrText === '' ? '' : `: ${stderrText}`),
          {
            filePath: target,
            bin: capability.bin,
            pid: state.pid,
            exitCode: outcome.code,
            signal: outcome.signal,
            stderr: stderrText,
          },
        ),
      };
    }
    return outcome;
  };

  const close = async () => {
    state.stopped = true;
    if (stdout && !stdout.destroyed) {
      try {
        stdout.destroy();
      } catch (error) {
        /* ignore */
      }
    }
    if (stderr && !stderr.destroyed) {
      try {
        stderr.destroy();
      } catch (error) {
        /* ignore */
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch (error) {
        /* already gone */
      }
      let exited = await waitForChildExit(child, KILL_GRACE_MS);
      if (!exited && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch (error) {
          /* already gone */
        }
        exited = await waitForChildExit(child, KILL_FORCE_GRACE_MS);
      }
    }
  };

  return { stream: stdout, settle, close };
}

/**
 * The production invocation is always `spawn(bin, ['-dc', '--no-progress',
 * filePath], { shell: false, windowsHide: true, stdio: ['ignore','pipe',
 * 'pipe'] })`. The only deviations are test seams: an explicit `execPath`, or
 * a `.js`/`.mjs`/`.cjs` shim which is executed through `process.execPath`
 * (never through a shell).
 *
 * @param {string | null} bin
 * @param {string} filePath
 * @param {Record<string, any>} opts
 */
function buildSpawnInvocation(bin, filePath, opts) {
  const args = ['-dc', '--no-progress', filePath];
  const binPath = asNonEmptyString(bin);
  if (binPath === '') {
    throw createZstdError(
      ZSTD_REASON_CODES.DECODE_FAILED,
      'The zstd capability reported mode "cli" without a binary path.',
    );
  }

  const runtime = asNonEmptyString(opts.execPath) || asNonEmptyString(opts.zstdRuntime);
  if (runtime !== '') return { command: runtime, args: [binPath, ...args] };

  const extension = path.extname(binPath).toLowerCase();
  if (SCRIPT_EXTENSIONS.has(extension)) {
    return { command: process.execPath, args: [binPath, ...args] };
  }
  return { command: binPath, args };
}

/**
 * @param {import('node:child_process').ChildProcess} child
 * @param {number} timeoutMs
 * @returns {Promise<boolean>} true when the child has exited
 */
function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      child.removeListener('exit', onExit);
      child.removeListener('close', onExit);
      if (timer !== null) clearTimeout(timer);
      resolve(value);
    };
    const onExit = () => {
      finish(true);
    };
    child.once('exit', onExit);
    child.once('close', onExit);
    timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * Stream decompressed chunks with all boundaries enforced. The generator
 * closes the stream (and kills the registered CLI child) before any error is
 * propagated.
 *
 * @param {string} filePath
 * @param {Record<string, any>} [options]
 * @returns {AsyncGenerator<Buffer, void, void>}
 */
export async function* readZstdChunks(filePath, options = {}) {
  const opts = asOptions(options);
  const limits = resolveLimits(opts);
  const capability = resolveCapability(opts);
  const target = asNonEmptyString(filePath) || String(filePath);

  if (capability.available !== true) throw createUnavailableError(target, capability);

  const signal = opts.signal && typeof opts.signal === 'object' ? opts.signal : null;
  if (signal !== null && signal.aborted) {
    throw createZstdError(
      ZSTD_REASON_CODES.SOURCE_ABORTED,
      `Reading compressed source was aborted: ${target}`,
      { filePath: target },
    );
  }

  const stream = await openZstdStream(target, {
    ...opts,
    capability,
    timeoutMs: limits.timeoutMs,
  });
  const maxBytes = limits.maxDecompressedBytes;
  let total = 0;
  let abortListener = null;
  // Always surface the latched SOURCE_TIMEOUT, even when the timeout killed
  // the child and the resulting exit/stream error arrives first or last.
  const timeoutFailure = () => stream.timeoutError
    || createTimeoutError(target, limits.timeoutMs, stream);

  try {
    if (signal !== null) {
      abortListener = () => {
        void stream.close();
      };
      signal.addEventListener('abort', abortListener, { once: true });
    }

    const iterator = stream[Symbol.asyncIterator]();
    while (true) {
      if (stream.timedOut) throw timeoutFailure();
      if (signal !== null && signal.aborted) throw createAbortedError(target, stream);

      let step;
      try {
        step = await iterator.next();
      } catch (error) {
        if (stream.timedOut) throw timeoutFailure();
        if (signal !== null && signal.aborted) throw createAbortedError(target, stream);
        if (isSourceDecodeError(error)) throw error;
        throw createZstdError(
          ZSTD_REASON_CODES.DECODE_FAILED,
          `The zstd decoder stream failed for ${target}: ${messageOf(error)}`,
          { filePath: target, pid: stream.pid, cause: error instanceof Error ? error : undefined },
        );
      }

      if (step.done) break;
      const chunk = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value);
      total += chunk.length;
      if (total > maxBytes) {
        throw createZstdError(
          ZSTD_REASON_CODES.SOURCE_TOO_LARGE,
          `Decompressed source exceeds the ${maxBytes} byte limit: ${target}`,
          { filePath: target, maxBytes, pid: stream.pid, mode: stream.mode },
        );
      }
      yield chunk;
    }

    const outcome = await stream.settle();
    if (stream.timedOut) throw timeoutFailure();
    if (signal !== null && signal.aborted) throw createAbortedError(target, stream);
    if (outcome && outcome.failure) throw outcome.failure;
  } catch (error) {
    if (stream.timedOut) throw timeoutFailure();
    if (signal !== null && signal.aborted) throw createAbortedError(target, stream);
    if (isSourceDecodeError(error)) throw error;
    throw createZstdError(
      ZSTD_REASON_CODES.DECODE_FAILED,
      `Failed to decompress ${target}: ${messageOf(error)}`,
      { filePath: target, pid: stream.pid, cause: error instanceof Error ? error : undefined },
    );
  } finally {
    if (signal !== null && abortListener !== null) {
      signal.removeEventListener('abort', abortListener);
    }
    await stream.close();
  }
}

/**
 * Decompressed, line-split view of one zstd source.
 *
 * @param {string} filePath
 * @param {Record<string, any>} [options]
 * @returns {AsyncGenerator<string, void, void>}
 */
export async function* readZstdLines(filePath, options = {}) {
  const opts = asOptions(options);
  const limits = resolveLimits(opts);
  yield* splitLines(readZstdChunks(filePath, opts), limits.maxLineBytes);
}

/**
 * Split arbitrary chunks into lines. `\n` terminates, a trailing `\r` is
 * stripped, the phantom line after a final newline is not emitted, and a line
 * longer than `maxLineBytes` aborts with `SOURCE_TOO_LARGE`.
 *
 * @param {AsyncIterable<Buffer | Uint8Array | string>} chunks
 * @param {number} [maxLineBytes]
 * @returns {AsyncGenerator<string, void, void>}
 */
export async function* splitLines(chunks, maxLineBytes = ZSTD_LIMITS.maxLineBytes) {
  const limit = toPositiveInt(maxLineBytes, ZSTD_LIMITS.maxLineBytes);
  let carry = null;

  for await (const rawChunk of chunks) {
    if (rawChunk === null || rawChunk === undefined) continue;
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);

    let buffer;
    if (carry !== null && carry.length > 0) {
      buffer = Buffer.concat([carry, chunk], carry.length + chunk.length);
      carry = null;
    } else {
      buffer = chunk;
    }

    let start = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      let end = index;
      if (end > start && buffer[end - 1] === 0x0d) end -= 1;
      if (end - start > limit) throw createLineTooLargeError(limit);
      yield buffer.toString('utf8', start, end);
      start = index + 1;
    }

    // +1 tolerates a pending CR that may be followed by LF in the next chunk.
    if (buffer.length - start > limit + 1) throw createLineTooLargeError(limit);

    if (start < buffer.length) carry = Buffer.from(buffer.subarray(start));
    else carry = null;
  }

  if (carry !== null && carry.length > 0) {
    let end = carry.length;
    if (carry[end - 1] === 0x0d) end -= 1;
    if (end > limit) throw createLineTooLargeError(limit);
    yield carry.toString('utf8', 0, end);
  }
}

// ---------------------------------------------------------------------------
// Safe (non-throwing) L2 boundary APIs
// ---------------------------------------------------------------------------

/**
 * Normalize any decoder failure into the stable L2 degraded result contract.
 *
 * Missing decoder, timeout and decoder crash all map to
 * `{ ok: false, degraded: true, code: 'ZSTD_DECODER_UNAVAILABLE', retryable: true }`;
 * the original reason code is preserved in `reasonCode` for diagnostics.
 *
 * @param {unknown} error
 * @param {Record<string, unknown>} [extra]
 */
export function toZstdFailureResult(error, extra = {}) {
  const record =
    error && typeof error === 'object' ? /** @type {Record<string, any>} */ (error) : {};
  const originalCode =
    typeof record.code === 'string' && record.code !== ''
      ? record.code
      : typeof record.reasonCode === 'string' && record.reasonCode !== ''
        ? record.reasonCode
        : ZSTD_REASON_CODES.DECODER_UNAVAILABLE;
  return {
    ok: false,
    degraded: true,
    code: ZSTD_REASON_CODES.DECODER_UNAVAILABLE,
    reasonCode: originalCode,
    retryable: true,
    status: 'degraded',
    detail: messageOf(error),
    ...(extra && typeof extra === 'object' ? extra : {}),
  };
}

/**
 * Non-throwing variant of `openZstdStream`.
 *
 * @param {string} filePath
 * @param {Record<string, any>} [options]
 */
export async function openZstdStreamSafe(filePath, options = {}) {
  try {
    const stream = await openZstdStream(filePath, options);
    return {
      ok: true,
      degraded: false,
      stream,
      mode: stream.mode ?? null,
      pid: stream.pid ?? null,
    };
  } catch (error) {
    return toZstdFailureResult(error, {
      filePath: asNonEmptyString(filePath) || String(filePath ?? ''),
    });
  }
}

/** Alias for callers that prefer `tryOpenZstdStream`. */
export const tryOpenZstdStream = openZstdStreamSafe;

/**
 * Decode a whole zstd source to UTF-8 text without ever throwing.
 *
 * @param {string} filePath
 * @param {Record<string, any>} [options]
 */
export async function decodeZstdSourceResult(filePath, options = {}) {
  const target = asNonEmptyString(filePath);
  if (target === '') {
    return toZstdFailureResult(
      createZstdError(
        ZSTD_REASON_CODES.DECODE_FAILED,
        'decodeZstdSourceResult requires a non-empty source path.',
      ),
      { filePath: '' },
    );
  }
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of readZstdChunks(target, options)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buffer);
      bytes += buffer.length;
    }
    return {
      ok: true,
      degraded: false,
      text: Buffer.concat(chunks).toString('utf8'),
      bytes,
      filePath: target,
    };
  } catch (error) {
    return toZstdFailureResult(error, { filePath: target });
  }
}

/** Aliases for the safe whole-source decode entrypoint. */
export const decodeZstdSource = decodeZstdSourceResult;
export const readZstdSourceSafe = decodeZstdSourceResult;

/**
 * Decode a zstd source to lines without ever throwing.
 *
 * @param {string} filePath
 * @param {Record<string, any>} [options]
 */
export async function readZstdLinesSafe(filePath, options = {}) {
  const target = asNonEmptyString(filePath);
  if (target === '') {
    return toZstdFailureResult(
      createZstdError(
        ZSTD_REASON_CODES.DECODE_FAILED,
        'readZstdLinesSafe requires a non-empty source path.',
      ),
      { filePath: '' },
    );
  }
  try {
    const lines = [];
    for await (const line of readZstdLines(target, options)) lines.push(line);
    return { ok: true, degraded: false, lines, lineCount: lines.length, filePath: target };
  } catch (error) {
    return toZstdFailureResult(error, { filePath: target });
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** @param {Record<string, any>} options */
function resolveLimits(options) {
  const opts = asOptions(options);
  return {
    maxConcurrency: toPositiveInt(opts.maxConcurrency, null),
    maxDecompressedBytes: toPositiveInt(
      opts.maxDecompressedBytes !== undefined ? opts.maxDecompressedBytes : opts.maxBytes,
      ZSTD_LIMITS.maxDecompressedBytes,
    ),
    maxLineBytes: toPositiveInt(opts.maxLineBytes, ZSTD_LIMITS.maxLineBytes),
    timeoutMs: resolveTimeoutMs(opts.timeoutMs, ZSTD_LIMITS.timeoutMs),
  };
}

/**
 * @param {string} filePath
 * @param {number} timeoutMs
 * @param {{ pid: number | null } | null} stream
 */
function createTimeoutError(filePath, timeoutMs, stream) {
  return createZstdError(
    ZSTD_REASON_CODES.SOURCE_TIMEOUT,
    `Decompressing ${filePath} exceeded the ${timeoutMs} ms timeout.`,
    { filePath, timeoutMs, pid: stream ? stream.pid : null },
  );
}

/**
 * @param {string} filePath
 * @param {{ pid: number | null } | null} stream
 */
function createAbortedError(filePath, stream) {
  return createZstdError(
    ZSTD_REASON_CODES.SOURCE_ABORTED,
    `Reading compressed source was aborted: ${filePath}`,
    { filePath, pid: stream ? stream.pid : null },
  );
}

/** @param {number} limit */
function createLineTooLargeError(limit) {
  return createZstdError(
    ZSTD_REASON_CODES.SOURCE_TOO_LARGE,
    `A single source line exceeds the ${limit} byte limit.`,
    { maxLineBytes: limit },
  );
}
