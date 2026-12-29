/**
 * 内置 progress-rules：让 agent 在两次工具调用之间用正文通报进展。
 *
 * 零外部依赖移植（仅 Node builtin `node:crypto`），对外暴露 `registerProgressRules(ctx, rawConfig)`。
 *
 * 接缝（全部是宿主公开 seam，不修改 harness 契约）：
 * 1. `systemPrompt.section` —— 一段建议性过程纪律；默认静态以保住前缀缓存。
 * 2. `agent/pre-step` —— 确定性提醒：统计连续静默步数，按被无视次数升级文案，
 *    连续被无视到 `maxConsecutiveMisses` 后进入冷却，再按低频恢复节奏提醒。
 * 3. `tools/pre-execute` —— 可选 P2 硬闸（默认关闭）：拦下静默步的工具调用，
 *    按步原子、每回合最多 `maxPerTurn` 次。
 *
 * 自动避让：`detectStandaloneProgressRules()` 会检查 `globalThis[Symbol.for('dsh.progressRules.active')]`
 * 与 `ctx.root?.registry` 里的插件名，避免与独立安装的 `@local/dsh-progress-rules` 双重注入。
 */

import { randomUUID } from 'node:crypto';

import {
  DEFAULT_ORDER,
  clampInt,
  createRegistry,
  decideReminder,
  decideToolBlock,
  markInjected,
  markUserBoundary,
  normalizeConfig,
  observeAssistant,
} from './state.mjs';
import { isRealUserMessage, scanSurface, summarizeRecentTools } from './surface.mjs';
import {
  findForbiddenProhibition,
  hardSystemLine,
  recoveryReminderText,
  reminderText,
  toolBlockReason,
  wrapSystemReminder,
} from './templates.mjs';

export { DEFAULT_ORDER };

/** 内置插件在注册表/日志里的名字。 */
export const PROGRESS_RULES_PLUGIN_NAME = 'progress-rules';

/** 全局激活标记：独立安装的 progress-rules 与内置注册共用同一把锁。 */
export const PROGRESS_RULES_ACTIVE_KEY = Symbol.for('dsh.progressRules.active');

/** 注入通知的 `source.kind` / `source.summary`。 */
export const NOTICE_SOURCE_KIND = 'progress-rules';
export const NOTICE_SUMMARY = '过程纪律：要求正文通报';

/** 能承载插件名的字段（只认名字类字段，避免把正文里出现的关键词误判成插件）。 */
const PLUGIN_NAME_KEYS = ['name', 'id', 'pluginName', 'packageName', 'package', 'module', 'moduleName', 'label', 'key'];
/** 需要再下钻一层取名字的嵌套字段。 */
const PLUGIN_NESTED_KEYS = ['plugin', 'impl', 'entry', 'meta', 'options', 'config'];
/** 遍历注册表时跳过指向父级的字段，防止把整棵 Cordis 树拖进来。 */
const SKIP_TRAVERSE_KEYS = new Set(['parent', 'root', 'ctx', 'context', 'scope', 'registry']);

/** 当前是否已有 progress-rules 实例激活。 */
export function isProgressRulesActive() {
  try {
    return globalThis[PROGRESS_RULES_ACTIVE_KEY] === true;
  } catch {
    return false;
  }
}

function markActive() {
  try {
    globalThis[PROGRESS_RULES_ACTIVE_KEY] = true;
    return true;
  } catch {
    return false;
  }
}

function clearActive() {
  try {
    if (globalThis[PROGRESS_RULES_ACTIVE_KEY] === true) delete globalThis[PROGRESS_RULES_ACTIVE_KEY];
  } catch {
    /* 冻结的 global 环境里放弃清理，不影响主流程 */
  }
}

function mentionsProgressRules(text) {
  return typeof text === 'string' && /progress-rules/i.test(text);
}

/**
 * 判断一个对象是否自称 progress-rules（看名字类字段与一层嵌套）。
 * @param {object} value - 候选对象。
 * @returns {boolean} 命中即 true。
 */
function objectMentionsProgressRules(value) {
  for (const key of PLUGIN_NAME_KEYS) {
    try {
      if (mentionsProgressRules(value[key])) return true;
    } catch {
      /* 忽略抛错的 getter */
    }
  }
  for (const nestedKey of PLUGIN_NESTED_KEYS) {
    let nested;
    try {
      nested = value[nestedKey];
    } catch {
      continue;
    }
    if (nested === null || typeof nested !== 'object') continue;
    for (const key of PLUGIN_NAME_KEYS) {
      try {
        if (mentionsProgressRules(nested[key])) return true;
      } catch {
        /* 忽略抛错的 getter */
      }
    }
  }
  return false;
}

/**
 * 在注册表（数组 / Map / Set / 普通对象）里查找 progress-rules 插件名。
 *
 * 有界遍历：最多 600 个节点、深度 3，且跳过父级指针，避免把整个宿主图扫一遍。
 *
 * @param {unknown} registry - `ctx.root?.registry` 或 `ctx.registry`。
 * @returns {boolean} 找到同名插件时返回 true。
 */
export function registryMentionsProgressRules(registry) {
  if (registry === null || registry === undefined) return false;
  const seen = new Set();
  let budget = 600;
  const queue = [{ value: registry, depth: 0, positional: false }];

  while (queue.length > 0 && budget > 0) {
    budget -= 1;
    const { value, depth, positional } = queue.shift();

    if (typeof value === 'string') {
      if (positional && mentionsProgressRules(value)) return true;
      continue;
    }
    if (value === null || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);

    if (value instanceof Map) {
      for (const [key, child] of value) {
        if (typeof key === 'string' && mentionsProgressRules(key)) return true;
        if (depth < 3) queue.push({ value: child, depth: depth + 1, positional: typeof child === 'string' });
      }
      continue;
    }
    if (value instanceof Set) {
      for (const child of value) {
        if (typeof child === 'string' && mentionsProgressRules(child)) return true;
        if (depth < 3) queue.push({ value: child, depth: depth + 1, positional: false });
      }
      continue;
    }

    if (objectMentionsProgressRules(value)) return true;
    if (depth >= 3) continue;

    let entries = [];
    try {
      entries = Object.entries(value);
    } catch {
      continue;
    }
    for (const [key, child] of entries) {
      if (SKIP_TRAVERSE_KEYS.has(key)) continue;
      queue.push({ value: child, depth: depth + 1, positional: false });
    }
  }
  return false;
}

/**
 * 是否已经有一个独立安装的 progress-rules 在跑。
 * @param {object} ctx - 插件上下文（可传 scoped ctx）。
 * @returns {boolean} 已激活返回 true。
 */
export function detectStandaloneProgressRules(ctx) {
  try {
    if (isProgressRulesActive()) return true;
  } catch {
    /* 读不到全局标记就继续看注册表 */
  }
  let registry = null;
  try {
    registry = ctx?.root?.registry ?? ctx?.registry ?? null;
  } catch {
    registry = null;
  }
  return registryMentionsProgressRules(registry);
}

/**
 * 把 `config.progressRules` 归一成注册配置。
 * @param {unknown} rawConfig - `true` / `false` / 配置对象 / undefined。
 * @returns {object|null} `false` 返回 null（明确禁用），其余返回配置对象。
 */
export function resolveProgressRulesConfig(rawConfig) {
  if (rawConfig === false) return null;
  if (rawConfig === true || rawConfig === undefined || rawConfig === null) return {};
  if (typeof rawConfig === 'object' && !Array.isArray(rawConfig)) return rawConfig;
  return {};
}

/**
 * 挂载前判定：既没被显式禁用，也没有已激活的独立实例。
 * @param {object} ctx - 插件上下文。
 * @param {unknown} rawConfig - `config.progressRules`。
 * @returns {boolean} 需要内置注册时返回 true。
 */
export function shouldMountProgressRules(ctx, rawConfig = undefined) {
  if (resolveProgressRulesConfig(rawConfig) === null) return false;
  return detectStandaloneProgressRules(ctx) === false;
}

function stateForContext(registry, context) {
  const session = context?.agent?.session ?? context?.session ?? undefined;
  return registry.peek(session);
}

function sectionTextFor(registry, config) {
  if (config.dynamicSystemSection !== true) return config.text;
  const base = config.text;
  const line = hardSystemLine();
  return (context) => {
    const state = stateForContext(registry, context);
    if (state === undefined || state.streak < 2) return base;
    return `${base.trimEnd()}\n\n${line}\n`;
  };
}

function logTelemetry(ctx, flushed) {
  const { turn, cumulative } = flushed;
  const line = 'progress-rules:'
    + ` notices=${turn.notices} complied=${turn.complied} silentSteps=${turn.silentSteps}`
    + ` | total notices=${cumulative.noticeCount} complied=${cumulative.compliedCount}`
    + ` quality=${cumulative.qualityCompliedCount} maxSilentRun=${cumulative.maxSilentRun}`
    + ` emptyReasoning=${cumulative.emptyReasoningCount} circuit=${cumulative.circuitBrokenCount}`
    + ` blocked=${cumulative.blockedToolCount}`;
  try {
    ctx?.logger?.info?.(line);
  } catch {
    // 遥测永远不能打断一次 step。
  }
}

function flushTurn(ctx, registry, state, config) {
  const flushed = markUserBoundary(state);
  if (flushed === null) return;
  registry.flush({ ...flushed, at: Date.now() });
  if (config.telemetry.enabled) logTelemetry(ctx, flushed);
}

/**
 * 注册内置 progress-rules。
 *
 * @param {object} ctx - 插件上下文（需要 `on` / 可选 `effect` 与 `systemPrompt.section`）。
 * @param {object|boolean} [rawConfig] - `true` / 配置对象；`false` 直接空注册。
 * @returns {Function} 幂等 dispose 函数（未挂载时是空函数）。
 */
export function registerProgressRules(ctx, rawConfig = {}) {
  const raw = resolveProgressRulesConfig(rawConfig);
  if (raw === null) return () => {};
  // 已有实例（独立安装或本插件上一次挂载）时自动避让，绝不双重注入。
  if (isProgressRulesActive()) return () => {};

  const config = normalizeConfig(raw);
  const registry = createRegistry();
  const cleanupFns = [];
  let disposed = false;
  let ownsFlag = false;
  let attached = 0;

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    for (let i = cleanupFns.length - 1; i >= 0; i -= 1) {
      try {
        cleanupFns[i]();
      } catch {
        /* 单个 disposer 失败不影响其余清理 */
      }
    }
    cleanupFns.length = 0;
    try {
      registry.dispose();
    } catch {
      /* ignore */
    }
    if (ownsFlag) {
      ownsFlag = false;
      clearActive();
    }
  };

  const addCleanup = (disposer) => {
    if (typeof disposer === 'function') cleanupFns.push(disposer);
  };

  const on = (event, handler) => {
    if (typeof ctx?.on !== 'function') return;
    try {
      addCleanup(ctx.on(event, handler));
      attached += 1;
    } catch {
      /* 可选事件，缺失时静默跳过 */
    }
  };

  const applyEffect = (factory, label) => {
    if (typeof ctx?.effect === 'function') {
      try {
        addCleanup(ctx.effect(factory, label));
        attached += 1;
        return true;
      } catch {
        /* 退回直接调用一次 */
      }
    }
    try {
      addCleanup(factory());
      attached += 1;
      return true;
    } catch {
      return false;
    }
  };

  const sectionApi = ctx?.systemPrompt;
  const sectionText = config.text.trim() === '' ? '' : sectionTextFor(registry, config);
  if (sectionText !== '' && sectionApi && typeof sectionApi.section === 'function') {
    applyEffect(
      () => sectionApi.section({ name: config.section, order: config.order, text: sectionText }),
      'progress-rules.section()',
    );
  }

  if (config.enforce !== false) {
    // 用户文案里若出现「停止/不得调用工具」，会在加载时告警一次，而不是静默改写作者原文。
    const offending = findForbiddenProhibition(config.reminder) ?? findForbiddenProhibition(config.text);
    if (offending !== null) {
      try {
        ctx?.logger?.warn?.(
          `[progress-rules] 提醒文案包含「${offending}」，会提前结束回合（toolCalls.length === 0）；请改用「正文 + 继续调用工具」。`,
        );
      } catch {
        /* 诊断信息失败不影响挂载 */
      }
    }

    const reminderEmpty = config.reminder.trim() === '';

    on('agent/pre-step', async (payload, next) => {
      const proceed = typeof next === 'function' ? next : async () => ({ kind: 'allow', messages: [] });
      const decision = await proceed();
      if (decision === undefined || decision === null) return decision;
      if (decision.kind === 'reject' || payload?.signal?.aborted === true) return decision;
      const session = payload?.agent?.session;
      if (session === undefined || session === null) return decision;

      const state = registry.forSession(session);
      const scan = scanSurface(session);
      const step = Number(payload?.step);

      // 回合边界只看 surface 上真正新增的真实用户消息。宿主注入（time-context /
      // runtime-context / skill-catalog / agent-instructions / progress-rules）
      // 会被 scanSurface 跳过，不会在这里触发 flushTurn 清零计数。
      const newRealUser = scan.latestUser !== null
        && isRealUserMessage(scan.latestUser)
        && scan.latestUser.seq !== state.lastUserSeq;
      if (newRealUser) {
        state.lastUserSeq = scan.latestUser.seq;
        flushTurn(ctx, registry, state, config);
        return decision;
      }
      // 同一真实回合内的重入（例如再次以 step <= 1 进入）：跳过本步提醒，
      // 但绝不能再次 flushTurn 把已累计的静默/熔断计数清零。
      if (!(step > 1)) return decision;

      if (scan.latestAssistant !== null) observeAssistant(state, scan.latestAssistant, config);

      const gate = decideReminder(state, config);
      if (gate.inject === false) return decision;

      if (reminderEmpty) {
        // 没有文案可注入：计数器保持诚实，但保持静默。
        state.silentRun = 0;
        state.awaitingCompliance = true;
        if (state.coolingDown === true) state.cooldownRecovered = true;
        return decision;
      }

      markInjected(state, gate);
      const summary = config.dynamicContext
        ? summarizeRecentTools(scan.silentAssistants, {
          maxTools: config.dynamicContextMaxTools,
          maxChars: config.dynamicContextMaxChars,
        })
        : '';
      const text = wrapSystemReminder(
        gate.recovery === true
          ? recoveryReminderText({ config, silentRun: gate.silentRun, summary })
          : reminderText({ level: gate.level, config, silentRun: gate.silentRun, summary }),
        { mode: config.wrapSystemReminder, streak: state.streak },
      );
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: NOTICE_SOURCE_KIND, form: 'notice', summary: NOTICE_SUMMARY },
      };
      return { ...decision, messages: [...(decision.messages ?? []), message] };
    });

    if (config.hardGate.enabled === true) {
      on('tools/pre-execute', async (exec, next) => {
        const proceed = typeof next === 'function' ? next : async () => ({ kind: 'allow' });
        const session = exec?.agent?.session;
        if (session === undefined || session === null) return proceed();
        // 取消/中止路径不参与硬闸判定，直接放行。
        if (exec?.signal?.aborted === true) return proceed();
        const state = registry.forSession(session);
        const current = scanSurface(session).latestAssistant;
        const stepKey = String(current?.seq ?? 'unknown-step');
        const verdict = decideToolBlock(
          state,
          { stepKey, hasText: current?.hasText === true, toolName: exec?.name },
          config,
        );
        if (verdict.deny === false) return proceed();
        return { kind: 'deny', reason: toolBlockReason(exec?.name) };
      });
    }
  }

  // 两种清理路径都装：`ctx.effect` 是文档化的 disposer 惯用法，`dispose` 事件兼容其它宿主。
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => cleanup, 'progress-rules.dispose()');
    } catch {
      /* 没有 effect 时依赖返回的 disposer */
    }
  }
  on('dispose', cleanup);

  if (attached === 0) {
    cleanup();
    return () => {};
  }
  ownsFlag = markActive();
  return cleanup;
}

export { clampInt, normalizeConfig };
