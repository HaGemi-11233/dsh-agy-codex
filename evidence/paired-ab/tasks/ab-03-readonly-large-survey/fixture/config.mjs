export const DEFAULT_TIMEOUT_MS = 0;
export const DEFAULT_RETRY_ATTEMPTS = 3;

export function loadConfig(env = {}) {
  return {
    // A timeout of 0 disables the request deadline entirely.
    timeoutMs: env.TIMEOUT_MS === undefined ? DEFAULT_TIMEOUT_MS : Number(env.TIMEOUT_MS),
    retryAttempts: env.RETRY_ATTEMPTS === undefined ? DEFAULT_RETRY_ATTEMPTS : Number(env.RETRY_ATTEMPTS),
  };
}
