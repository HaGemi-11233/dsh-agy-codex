/**
 * Wave C2：Capability Handshake（轻量能力探测 + 双边握手协商）。
 *
 * 仅使用 Node 内置模块；探测只做文件系统存在性与本地 git 可用性检查，
 * 不发起任何网络请求。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const HANDSHAKE_PROTOCOL_VERSION = '1.0.0';

const TIER_RANK = Object.freeze({ none: 0, single: 1, dual: 2, tri: 3 });

function nonEmpty(value) {
  if (value === undefined || value === null) return false;
  return String(value).trim().length > 0;
}

function resolveHome(explicit, envKey, env, fallbackDir) {
  if (nonEmpty(explicit)) return resolve(String(explicit));
  const envValue = env ? env[envKey] : undefined;
  if (nonEmpty(envValue)) return resolve(String(envValue));
  return join(homedir(), fallbackDir);
}

function deriveTier(endpoints) {
  const { dsh, agy, codex } = endpoints;
  if (dsh && agy && codex) return 'tri';
  if (dsh && agy) return 'dual';
  if (dsh || agy || codex) return 'single';
  return 'none';
}

function normalizeTier(tier) {
  return Object.prototype.hasOwnProperty.call(TIER_RANK, tier) ? tier : 'none';
}

function endpointsOf(caps) {
  const raw = caps && typeof caps === 'object' && caps.endpoints ? caps.endpoints : {};
  return {
    dsh: Boolean(raw.dsh),
    agy: Boolean(raw.agy),
    codex: Boolean(raw.codex),
  };
}

function protocolMajor(caps) {
  const raw =
    caps && caps.protocolVersion !== undefined && caps.protocolVersion !== null
      ? String(caps.protocolVersion).trim()
      : '';
  if (!raw) return '';
  const major = raw.split('.')[0];
  return /^\d+$/.test(major) ? major : '';
}

function intersectDomains(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return [];
  const rightSet = new Set(right);
  const seen = new Set();
  const result = [];
  for (const domain of left) {
    if (rightSet.has(domain) && !seen.has(domain)) {
      seen.add(domain);
      result.push(domain);
    }
  }
  return result;
}

function buildUpgradeHint(tier, endpoints) {
  if (tier === 'tri') return '三端已就绪：可使用 tri profile（read / consult / exec）';
  if (tier === 'dual') {
    return endpoints.codex
      ? 'DSH 与 AGY 已就绪（dual）；可继续启用 tri profile'
      : 'DSH 与 AGY 已就绪（dual）；安装 Codex 后自动升级为 tri 并解锁 consult 域';
  }
  if (tier === 'single') {
    const missing = [];
    if (!endpoints.dsh) missing.push('DSH');
    if (!endpoints.agy) missing.push('AGY');
    if (!endpoints.codex) missing.push('Codex');
    return `单端已就绪，可立即使用；安装缺失端（${missing.join(' / ')}）后自动升级为 dual / tri`;
  }
  return '未检测到 DSH / AGY / Codex；安装任意一端即可立即使用，其余端就绪后自动升级';
}

/**
 * 探测本机 DSH / AGY / Codex 的安装或就绪信号。
 */
export function probeCapabilities({
  dshHome,
  agyHome,
  codexHome,
  env = process.env,
  checkGit = true,
  gitAvailable = undefined,
} = {}) {
  const resolvedDshHome = resolveHome(dshHome, 'DSH_BRIDGE_DSH_HOME', env, '.dsh');
  const resolvedAgyHome = resolveHome(agyHome, 'DSH_BRIDGE_AGY_HOME', env, '.gemini');
  const resolvedCodexHome = resolveHome(codexHome, 'CODEX_HOME', env, '.codex');

  const dshReady = existsSync(resolvedDshHome) || existsSync(join(resolvedDshHome, 'dsh-agy-bridge.json'));
  const agyReady = existsSync(resolvedAgyHome) || existsSync(join(resolvedAgyHome, 'config', 'plugins'));
  const codexReady =
    existsSync(resolvedCodexHome) || Boolean(env && env.CODEX_HOME && existsSync(env.CODEX_HOME));

  let gitOk = false;
  if (gitAvailable !== undefined) {
    gitOk = Boolean(gitAvailable);
  } else if (checkGit) {
    const result = spawnSync('git', ['--version'], { windowsHide: true, timeout: 3000 });
    gitOk = !result.error && result.status === 0;
  }

  const endpoints = { dsh: dshReady, agy: agyReady, codex: codexReady };
  const tier = deriveTier(endpoints);
  const recommendedProfile = tier === 'tri' ? 'tri' : 'dual';
  const isolationLevel = gitOk ? 'phase2-worktree' : 'phase1-lease';
  const domains = tier === 'tri' ? ['read', 'consult', 'exec'] : ['read', 'exec'];

  return {
    protocolVersion: HANDSHAKE_PROTOCOL_VERSION,
    tier,
    endpoints,
    domains,
    recommendedProfile,
    isolationLevel,
    singleEndpointReady: tier !== 'none',
    nextUpgradeHint: buildUpgradeHint(tier, endpoints),
  };
}

/**
 * 合并本地与对端能力，协商升级后的有效拓扑。
 */
export function negotiateHandshake(localCaps, peerCaps) {
  const local = localCaps && typeof localCaps === 'object' ? localCaps : {};
  const peer = peerCaps && typeof peerCaps === 'object' ? peerCaps : {};
  const localEndpoints = endpointsOf(local);
  const peerEndpoints = endpointsOf(peer);
  const endpoints = {
    dsh: localEndpoints.dsh || peerEndpoints.dsh,
    agy: localEndpoints.agy || peerEndpoints.agy,
    codex: localEndpoints.codex || peerEndpoints.codex,
  };
  const effectiveTier = deriveTier(endpoints);
  const fromTier = normalizeTier(local.tier);
  const toTier = effectiveTier;
  const localMajor = protocolMajor(local);
  const peerMajor = protocolMajor(peer);
  const compatible = Boolean(localMajor && peerMajor && localMajor === peerMajor);
  const sharedDomains = intersectDomains(local.domains, peer.domains);
  const isolationLevel =
    local.isolationLevel === 'phase2-worktree' || peer.isolationLevel === 'phase2-worktree'
      ? 'phase2-worktree'
      : local.isolationLevel || peer.isolationLevel || 'phase1-lease';

  return {
    protocolVersion: HANDSHAKE_PROTOCOL_VERSION,
    effectiveTier,
    upgraded: TIER_RANK[effectiveTier] > TIER_RANK[fromTier],
    fromTier,
    toTier,
    compatible,
    sharedDomains,
    isolationLevel,
    endpoints,
  };
}
