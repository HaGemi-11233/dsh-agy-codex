// One foreground child per group. Host owns generation, cancellation and delivery.
// V2.2 tri-bridge watcher: DSH sessions over `wait-batch` (read scope) plus
// Codex/AGY async Jobs over `peer/<provider>/status` (consult scope). Only ids,
// states and counters leave this process — never a prompt, preview or reply body.
import { setTimeout as sleep } from 'node:timers/promises';
import { readClientDiscovery, secretForScope } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';

const id = x => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(x);
const count = x => Number.isSafeInteger(x) && x >= 0;
const text = x => (typeof x === 'string' ? x.trim() : '');
const clip = (x, n) => {
  const s = typeof x === 'string' ? x.replace(/\s+/g, ' ').trim() : '';
  return s === '' ? null : s.slice(0, n);
};
function check(value) { if (!value) throw Error('invalid'); }

const PROVIDERS = ['codex', 'agy'];
// Terminal-but-bad task states: the caller must be woken now, not at the deadline.
const FATAL = ['failed', 'cancelled', 'orphaned'];
// 240s without a single status/progress change is long enough to cover a
// top-tier model's deep think, so a busy Job is never accused early. With the
// `maxSec <= 240` budget this is a last-slice safety net, not a common path.
const STALL_MS = 240000;
const LINE_MAX = 2048;
const BODY_MAX = 1048576;

/**
 * Last-resort shaping before the overflow verdict: keep the documented shape,
 * drop the two unbounded strings and cap the row count. A watcher line that
 * still fits is always better than an unreadable `overflow` verdict.
 */
function shrink(event) {
  if (!Array.isArray(event.jobRows)) return null;
  const jobRows = event.jobRows.slice(0, 3).map(row => ({
    provider: row.provider,
    jobId: row.jobId,
    state: row.state,
    durationMs: count(row.durationMs) ? row.durationMs : null,
    resultPath: null,
    error: null
  }));
  return {
    ...event,
    rows: Array.isArray(event.rows) ? event.rows.slice(0, 4) : event.rows,
    jobRows
  };
}

export function encode(event) {
  const line = JSON.stringify(event) + '\n';
  if (Buffer.byteLength(line) <= LINE_MAX) return line;
  const thin = shrink(event);
  if (thin) {
    const thinLine = JSON.stringify(thin) + '\n';
    if (Buffer.byteLength(thinLine) <= LINE_MAX) return thinLine;
  }
  return '{"reason":"overflow"}\n';
}

function reader() {
  const d = readClientDiscovery();
  check(d.ok && d.host === '127.0.0.1' && Number.isInteger(d.port) && d.port > 0 && d.port <= 65535);
  const base = { 'content-type': 'application/json', 'x-bridge-client': d.clientId };
  const call = async (path, scope, body, ms) => {
    const res = await fetch('http://127.0.0.1:' + d.port + path, {
      method: 'POST', redirect: 'error',
      headers: { ...base, authorization: 'Bearer ' + secretForScope(d, scope) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms)
    });
    check(res.ok);
    const parts = [];
    let size = 0;
    for await (const part of res.body) {
      size += part.length;
      check(size <= BODY_MAX);
      parts.push(part);
    }
    return JSON.parse(Buffer.concat(parts).toString());
  };
  // The returned object stays callable (`read(body, ms)`, unchanged), with the
  // Job probe hung off the same discovery so `watch()` needs no second reader.
  const read = (body, ms) => call('/bridge/wait-batch', 'read', body, ms);
  read.readJob = (target, ms) => {
    check(Array.isArray(PROVIDERS) && PROVIDERS.includes(target.provider) && id(target.jobId));
    return call('/bridge/peer/' + target.provider + '/status', 'consult',
      { jobId: target.jobId }, ms);
  };
  return read;
}

export async function watch({ watchId, generation, targets = [], jobs = [], mode = 'all', maxSec = 210 },
  { read, readJob, now = () => performance.now(), pause = sleep } = {}) {
  check(id(watchId) && count(generation) && ['any', 'all'].includes(mode));
  check(count(maxSec) && maxSec >= 1 && maxSec <= 240);
  check(Array.isArray(targets) && targets.length <= 3);
  check(Array.isArray(jobs) && jobs.length <= 3);
  check(targets.length + jobs.length >= 1 && targets.length + jobs.length <= 6);
  const pending = new Map(), rows = new Map(), activity = new Map();
  for (const { sessionId, sinceSeq, completionMarker } of targets) {
    check(id(sessionId) && count(sinceSeq) && id(completionMarker) && !pending.has(sessionId));
    pending.set(sessionId, { sessionId, sinceSeq, completionMarker, roles: ['assistant'] });
  }
  const jobPending = new Map(), jobRows = new Map(), jobActivity = new Map();
  for (const { provider, jobId } of jobs) {
    check(PROVIDERS.includes(provider) && id(jobId));
    check(!jobPending.has(provider + ':' + jobId));
    jobPending.set(provider + ':' + jobId, { provider, jobId });
    jobRows.set(provider + ':' + jobId, { provider, jobId, state: 'queued',
      durationMs: null, resultPath: null, error: null });
  }
  const watchingJobs = jobRows.size > 0;
  const end = now() + maxSec * 1000;
  let observed;
  const event = reason => {
    const out = { watchId, generation, reason,
      ageMs: observed == null ? null : Math.floor(now() - observed),
      rows: [...rows.values()] };
    // Job rows carry ids, states and counters only: no prompt, no preview.
    if (watchingJobs) out.jobRows = [...jobRows.values()];
    return out;
  };
  try {
    const pull = read ?? reader();
    const askJob = readJob ?? pull.readJob;
    if (watchingJobs) check(typeof askJob === 'function');
    while (end - now() > 100) {
      const start = now();
      const budget = Math.floor(end - start);
      let urgent = false, finished = false;
      if (pending.size) {
        const batch = [...pending.values()];
        const result = await pull({ targets: batch, maxConcurrency: batch.length,
          timeoutMs: Math.min(1000, budget - 100), stallTimeoutMs: 0,
          waitMode: 'turn_end', messagesMode: 'final_only', compactUnsettled: true
        }, Math.min(4000, budget));
        check(result.ok && result.results.length === batch.length);
        const updates = new Map();
        for (const [i, target] of batch.entries()) {
          const r = result.results[i], key = target.sessionId;
          check(r.ok && r.sessionId === key && typeof r.running === 'boolean');
          check(count(r.lastSeq) && r.lastSeq >= target.sinceSeq && count(r.streamedChars));
          check(id(r.phase) && (r.lastActivityAt === null || count(r.lastActivityAt)));
          const sig = JSON.stringify([r.phase,r.streamedChars,r.lastActivityAt,r.lastStreamChunkAt]);
          if (activity.get(key)?.sig !== sig) activity.set(key, { sig, start: now() });
          let state = 'running';
          if (!r.running && r.markerFound === true && r.replyReceived === true) {
            state = 'reply';
            pending.delete(key);
            finished = true;
          } else if (!r.running || r.stalled || now() - activity.get(key).start >= 90000) {
            state = r.running ? 'suspect_stall' : 'incomplete';
            urgent = true;
          }
          updates.set(key, { sessionId: key, state, lastSeq: r.lastSeq, phase: r.phase,
            streamedChars: r.streamedChars, lastActivityAt: r.lastActivityAt });
        }
        for (const [key, row] of updates) rows.set(key, row);
      }
      if (jobPending.size) {
        const batch = [...jobPending.values()];
        const ms = Math.max(1, Math.min(2000, budget - 100));
        const got = await Promise.all(batch.map(target => askJob(target, ms)));
        for (const [i, target] of batch.entries()) {
          const key = target.provider + ':' + target.jobId;
          const r = got[i];
          const prev = jobRows.get(key);
          if (!r || typeof r !== 'object' || r.ok === false) {
            // A refused or vanished handle is terminal, not a transport retry.
            jobRows.set(key, { provider: target.provider, jobId: target.jobId, state: 'failed',
              durationMs: prev ? prev.durationMs : null, resultPath: null,
              error: clip(r && r.code, 40) ?? clip(r && r.error, 160) ?? 'STATUS_ERROR' });
            jobPending.delete(key);
            urgent = true;
            continue;
          }
          const meta = r.job && typeof r.job === 'object' ? r.job : {};
          const taskStatus = text(r.taskStatus) || text(r.status) || text(meta.status) || 'queued';
          const updatedAt = count(meta.updatedAt) ? meta.updatedAt
            : count(r.updatedAt) ? r.updatedAt : null;
          const progress = clip(meta.progress ?? r.progress, 120);
          const phase = clip(meta.phase ?? r.phase, 40);
          const sig = JSON.stringify([taskStatus, updatedAt, progress, phase,
            count(r.durationMs) ? r.durationMs : null]);
          if (jobActivity.get(key)?.sig !== sig) jobActivity.set(key, { sig, start: now() });
          const next = { provider: target.provider, jobId: target.jobId, state: taskStatus,
            durationMs: count(r.durationMs) ? r.durationMs : (prev ? prev.durationMs : null),
            resultPath: clip(r.resultPath, 240), error: clip(r.error, 160) };
          if (taskStatus === 'completed') {
            jobPending.delete(key);
            finished = true;
            next.error = null;
          } else if (FATAL.includes(taskStatus)) {
            jobPending.delete(key);
            urgent = true;
          } else if (now() - jobActivity.get(key).start >= STALL_MS) {
            next.state = 'suspect_stall';
            urgent = true;
          }
          jobRows.set(key, next);
        }
      }
      observed = now();
      if (urgent) return event('attention');
      if (!pending.size && !jobPending.size) return event('all');
      if (finished && mode === 'any') return event('any');
      // Avoid tight loops even if the server returns immediately.
      const delay = Math.min(end - now() - 100, start + 1000 - now());
      if (delay > 0) await pause(delay);
    }
    return event('deadline');
  } catch {
    return event('unavailable');
  }
}

if (import.meta.main) {
  try {
    const config = JSON.parse(process.argv[2]);
    process.stdout.write(encode(await watch(config)));
  } catch {
    process.stdout.write(encode({ reason: 'invalid' }));
  }
}
