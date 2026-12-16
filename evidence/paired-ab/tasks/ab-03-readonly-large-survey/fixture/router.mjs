import { authorize } from './auth.mjs';
import { validateRequest } from './validator.mjs';
import { runJob } from './worker.mjs';

export function createRouter({ config, store, queue, logger }) {
  return {
    handle(request) {
      if (!validateRequest(request)) return { status: 400 };
      if (!authorize(request.token, store.get('adminToken'))) return { status: 401 };
      const value = store.get(request.path);
      return { status: value === undefined ? 404 : 200, body: value ?? null };
    },
    dispatch(job) {
      logger.log('dispatch', { id: job.id, timeoutMs: config.timeoutMs });
      queue.push(job);
      return runJob(job, this);
    },
  };
}
