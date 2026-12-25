/**
 * 可复用的临时隔离 $HOME 测试夹具。
 *
 * 在 `os.tmpdir()` 下创建一次性目录，并覆盖以下 5 个核心环境变量：
 *   HOME、USERPROFILE、DSH_BRIDGE_DSH_HOME、DSH_BRIDGE_AGY_HOME、CODEX_HOME
 * 同时清理会抢占上述根目录解析的关联变量（DSH_BRIDGE_HOME /
 * DSH_BRIDGE_CODEX_HOME / DSH_BRIDGE_CODEX_CLIENT_DIR 等），避免后续升级或
 * 回归测试意外读写真实用户目录。
 *
 * 用法：
 *   import { withIsolatedHome } from './helpers/isolated-home.mjs';
 *   await withIsolatedHome(async (sandbox) => {
 *     // sandbox.root / sandbox.dshHome / sandbox.agyHome / sandbox.codexHome
 *     // process.env 已指向隔离目录；回调结束自动恢复并删除临时目录
 *   });
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export const ISOLATED_HOME_ENV_KEYS = Object.freeze([
  'HOME',
  'USERPROFILE',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_AGY_HOME',
  'CODEX_HOME',
]);

const RELATED_ENV_KEYS = Object.freeze([
  'DSH_BRIDGE_HOME',
  'DSH_BRIDGE_CODEX_HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'DSH_BRIDGE_CODEX_CLIENT_DIR',
  'DSH_BRIDGE_CODEX_ECONOMY_CLIENT_DIR',
]);

const MANAGED_ENV_KEYS = Object.freeze([...ISOLATED_HOME_ENV_KEYS, ...RELATED_ENV_KEYS]);

function captureManagedEnv(target) {
  return Object.fromEntries(MANAGED_ENV_KEYS.map((key) => [key, target[key]]));
}

function assignEnv(target, key, value) {
  if (value === undefined) delete target[key];
  else target[key] = value;
}

/**
 * 基于当前环境构造子进程环境变量：清掉真实 home 根与关联覆盖，再写入隔离值。
 * 可选 extra 用于追加/覆盖测试专用变量。
 */
export function buildIsolatedEnv(sandbox, baseEnv = process.env, extra = {}) {
  if (!sandbox || !sandbox.env) throw new Error('buildIsolatedEnv 需要 createIsolatedHome 返回的 sandbox');
  const env = { ...baseEnv };
  for (const key of MANAGED_ENV_KEYS) delete env[key];
  Object.assign(env, sandbox.env, extra);
  return env;
}

/** 将隔离 home 环境变量写入目标对象（默认 process.env）。 */
export function applyIsolatedHome(sandbox, target = process.env) {
  if (!sandbox || !sandbox.env) throw new Error('applyIsolatedHome 需要 createIsolatedHome 返回的 sandbox');
  for (const key of RELATED_ENV_KEYS) delete target[key];
  for (const key of ISOLATED_HOME_ENV_KEYS) target[key] = sandbox.env[key];
  sandbox.applied = true;
  return sandbox;
}

/** 恢复创建隔离目录前的环境变量快照。 */
export function restoreIsolatedHome(sandbox, target = process.env) {
  if (!sandbox || !sandbox.snapshot) return sandbox;
  for (const key of MANAGED_ENV_KEYS) assignEnv(target, key, sandbox.snapshot[key]);
  sandbox.applied = false;
  return sandbox;
}

/**
 * 创建临时隔离 home。默认立即应用到 process.env；
 * 传 `{ apply: false }` 可只创建目录结构并随后手动调用 applyIsolatedHome。
 */
export function createIsolatedHome({
  prefix = 'dsh-agy-codex-home-',
  env = process.env,
  apply = true,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    const dshHome = join(root, '.dsh');
    const agyHome = join(root, '.gemini');
    const codexHome = join(root, '.codex');
    mkdirSync(dshHome, { recursive: true });
    mkdirSync(agyHome, { recursive: true });
    mkdirSync(codexHome, { recursive: true });

    const sandbox = {
      root,
      homeDir: root,
      dshHome,
      agyHome,
      codexHome,
      env: Object.freeze({
        HOME: root,
        USERPROFILE: root,
        DSH_BRIDGE_DSH_HOME: dshHome,
        DSH_BRIDGE_AGY_HOME: agyHome,
        CODEX_HOME: codexHome,
      }),
      snapshot: captureManagedEnv(env),
      applied: false,
    };
    if (apply) applyIsolatedHome(sandbox, env);
    return sandbox;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** 恢复环境变量并删除隔离目录；只允许清理位于 os.tmpdir() 内的沙箱根。 */
export function cleanupIsolatedHome(sandbox, { restoreEnv = true, env = process.env } = {}) {
  if (!sandbox || !sandbox.root) return false;
  if (restoreEnv) restoreIsolatedHome(sandbox, env);

  const rootAbs = resolve(sandbox.root);
  const tmpAbs = resolve(tmpdir());
  const rootKey = process.platform === 'win32' ? rootAbs.toLowerCase() : rootAbs;
  const tmpKey = process.platform === 'win32' ? tmpAbs.toLowerCase() : tmpAbs;
  if (rootKey === tmpKey || !rootKey.startsWith(tmpKey + sep)) {
    throw new Error(`拒绝清理非 os.tmpdir() 下的隔离目录：${sandbox.root}`);
  }
  rmSync(rootAbs, { recursive: true, force: true });
  return true;
}

/**
 * 作用域式辅助：创建并应用隔离 home，执行回调（支持 async），
 * 无论成功失败都在 finally 中恢复环境变量并清理临时目录。
 */
export async function withIsolatedHome(fn, options = {}) {
  if (typeof fn !== 'function') throw new TypeError('withIsolatedHome 需要回调函数');
  const env = options.env || process.env;
  const sandbox = createIsolatedHome({ ...options, env });
  try {
    return await fn(sandbox);
  } finally {
    cleanupIsolatedHome(sandbox, { env });
  }
}
