// One foreground child per group. Host owns generation, cancellation and delivery.
import { setTimeout as sleep } from 'node:timers/promises';
import { readClientDiscovery, secretForScope } from '../clients/agy-plugin/bin/lib/bridge-client.mjs';

const id = x => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(x);
const count = x => Number.isSafeInteger(x) && x >= 0;
function check(value) { if (!value) throw Error('invalid'); }

export function encode(event) {
  const line = JSON.stringify(event) + '\n';
  return Buffer.byteLength(line) <= 2048 ? line : '{"reason":"overflow"}\n';
}

function reader() {
  const d = readClientDiscovery();
  check(d.ok && d.host === '127.0.0.1' && Number.isInteger(d.port) && d.port > 0 && d.port <= 65535);
  const headers = { 'content-type': 'application/json', 'x-bridge-client': d.clientId,
    authorization: 'Bearer ' + secretForScope(d, 'read') };
  return async (body, ms) => {
    const res = await fetch('http://127.0.0.1:' + d.port + '/bridge/wait-batch', {
      method: 'POST', redirect: 'error', headers, body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms)
    });
    check(res.ok);
    const parts = [];
    let size = 0;
    for await (const part of res.body) {
      size += part.length;
      check(size <= 1048576);
      parts.push(part);
    }
    return JSON.parse(Buffer.concat(parts).toString());
  };
}

export async function watch({ watchId, generation, targets, mode = 'all', maxSec = 210 },
  { read, now = () => performance.now(), pause = sleep } = {}) {
  check(id(watchId) && count(generation) && ['any','all'].includes(mode));
  check(count(maxSec) && maxSec >= 1 && maxSec <= 240);
  check(Array.isArray(targets) && targets.length >= 1 && targets.length <= 3);
  const pending = new Map(), rows = new Map(), activity = new Map();
  for (const { sessionId, sinceSeq, completionMarker } of targets) {
    check(id(sessionId) && count(sinceSeq) && id(completionMarker) && !pending.has(sessionId));
    pending.set(sessionId, { sessionId, sinceSeq, completionMarker, roles: ['assistant'] });
  }
  const end = now() + maxSec * 1000;
  let observed;
  const event = reason => ({ watchId, generation, reason,
    ageMs: observed == null ? null : Math.floor(now() - observed),
    rows: [...rows.values()] });
  try {
    read ??= reader();
    while (end - now() > 100) {
      const start = now();
      const budget = Math.floor(end - start);
      const batch = [...pending.values()];
      const result = await read({ targets: batch, maxConcurrency: batch.length,
        timeoutMs: Math.min(1000, budget - 100), stallTimeoutMs: 0,
        waitMode: 'turn_end', messagesMode: 'final_only', compactUnsettled: true
      }, Math.min(4000, budget));
      check(result.ok && result.results.length === batch.length);
      let urgent = false, finished = false;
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
      observed = now();
      if (urgent) return event('attention');
      if (!pending.size) return event('all');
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
