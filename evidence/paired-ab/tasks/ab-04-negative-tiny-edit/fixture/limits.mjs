/**
 * Runtime retry and timeout limits.
 */
export const MAX_RETRIES = 3;
export const DEFAULT_TIMEOUT_MS = 5000;

export function describeLimits() {
  return {
    maxRetries: MAX_RETRIES,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

export function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}
