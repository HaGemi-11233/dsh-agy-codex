// Shared, dependency-free: publish a copy with each independently installed bridge.
export async function runOrdered(targets, concurrency, run) {
  const results = Array(targets.length).fill(null);
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const index = cursor++;
      try {
        results[index] = await run(targets[index], index);
      } catch {
        // Each bridge maps a null slot to its own structured per-target error.
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(targets.length, concurrency)}, worker));
  return results;
}

export function waitStatus(running, hasReply, stalled = false) {
  if (stalled) return 'stalled';
  if (running) return 'still_running';
  return hasReply ? 'completed' : 'timeout';
}
