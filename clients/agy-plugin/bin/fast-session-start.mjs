#!/usr/bin/env node
/**
 * SessionStart 薄壳入口：
 * - 外部启用时按 AGY SessionStart hook JSON 输出 1 行升级/切换提示（仅旧于内置版时），否则 {}；
 * - off 时输出 {} 秒退；
 * - 否则设置 AGY_FAST_AUTO_UPDATE=off 后动态加载内置 Vendor 版，stdin/cwd 原样透传。
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_AGY_FAST_VERSION,
  buildSessionStartNoticePayload,
  probeExternalAgyFast,
} from './lib/external-agy-fast.mjs';

/** 返回薄壳应输出的文本；不应输出时返回 null。 */
export function sessionStartOutputForState(state) {
  if (!state || state.builtinEnabled) return null;
  if (!state.externalEnabled) return '{}\n';
  if (!state.upgradeHint) return '{}\n';
  return JSON.stringify(buildSessionStartNoticePayload(state.upgradeHint)) + '\n';
}

export async function runFastSessionStart({
  probe = probeExternalAgyFast,
  probeOptions,
  stdout = process.stdout,
  env = process.env,
  importBuiltin = () => import('./vendor/agy-fast/session-start.mjs'),
} = {}) {
  const state = await probe(probeOptions);
  if (!state.builtinEnabled) {
    const output = sessionStartOutputForState(state) ?? '{}\n';
    stdout.write(output);
    return { delegated: false, state, output };
  }
  env.AGY_FAST_AUTO_UPDATE = 'off';
  process.env.AGY_FAST_AUTO_UPDATE = 'off';
  await importBuiltin();
  return { delegated: true, state, output: null };
}

async function main() {
  try {
    await runFastSessionStart();
  } catch (error) {
    try {
      process.stderr.write(`[dsh-agy-bridge-fast-session-start] ${error?.stack || error}\n`);
    } catch {
      /* ignore */
    }
    try {
      process.stdout.write('{}\n');
    } catch {
      /* ignore */
    }
  }
  // 薄壳输出已完成，直接结束进程；内置路径下 vendor 模块会自行读取 stdin 并退出。
}

const isMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  void main();
}
