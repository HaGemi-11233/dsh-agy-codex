/**
 * Application entry point.
 */
import { loadConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import { createStore } from './store.mjs';
import { createCache } from './cache.mjs';
import { createMetrics } from './metrics.mjs';
import { createQueue } from './queue.mjs';
import { createRouter } from './router.mjs';

export function createApplication(env = {}) {
  const config = loadConfig(env);
  const logger = createLogger(config);
  const store = createStore();
  const cache = createCache();
  const metrics = createMetrics();
  const queue = createQueue();
  const router = createRouter({ config, store, cache, queue, logger, metrics });
  return { config, logger, store, cache, queue, metrics, router };
}
