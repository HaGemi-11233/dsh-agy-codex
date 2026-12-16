import { createRouter } from './router.mjs';
import { retry } from './retry.mjs';

export function runJob(job, router) {
  const activeRouter = router ?? createRouter({
    config: { timeoutMs: 0 },
    store: new Map(),
    queue: [],
    logger: { log() {} },
  });
  return retry(
    () => activeRouter.handle({ path: job.path, token: job.token }),
    job.attempts ?? 2,
  );
}
