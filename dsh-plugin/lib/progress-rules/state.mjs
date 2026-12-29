/**
 * progress-rules 状态机与遥测（纯函数，无宿主导入、无定时器、无 I/O、无日志）。
 *
 * `index.mjs` 负责宿主接缝，本文件负责状态迁移，因此单测不需要启动 harness。
 *
 * 两个计数器绝不能合并：
 *   silentRun -- 自上次正文以来，连续「只有工具调用、没有正文」的步数。决定*何时*提醒。
 *   streak    -- 连续被无视的提醒次数。决定用*哪一级*文案，以及何时进入冷却。
 *
 * 停止条件是「连续未遵守」后进入冷却，而不是每回合硬上限：达到
 * `maxConsecutiveMisses` 后不再每步刷屏，而是在冷却 `cooldownSteps` 步后以
 * 每 `recoveryEverySteps` 步的简短低频恢复提醒继续，直到收到真实可见正文或
 * 真实新用户回合才完整重置。熔断计数只在首次进入冷却时累加一次。
 */

/** 默认连续静默步数阈值。 */
export const DEFAULT_EVERY_STEPS = 3;
/** 默认硬约束文案起始 streak。 */
export const DEFAULT_HARD_AFTER = 3;
/** 默认连续被无视的提醒次数上限，到达后进入冷却。 */
export const DEFAULT_MAX_CONSECUTIVE_MISSES = 4;
/** 默认进入冷却后到首次恢复提醒的静默步数间隔。 */
export const DEFAULT_COOLDOWN_STEPS = 6;
/** 默认低频恢复期的提醒间隔（每多少静默步）。 */
export const DEFAULT_RECOVERY_EVERY_STEPS = 6;
/** S1 摘要默认引用的最近静默步数。 */
export const DEFAULT_DYNAMIC_CONTEXT_MAX_TOOLS = 3;
/** S1 摘要默认字符预算。 */
export const DEFAULT_DYNAMIC_CONTEXT_MAX_CHARS = 120;
/** 「有质量正文」的默认长度（仅遥测）。 */
export const DEFAULT_MIN_QUALITY_CHARS = 20;
/** P2 硬闸默认触发 streak。 */
export const DEFAULT_HARD_GATE_TRIGGER_STREAK = 3;
/** P2 硬闸默认每回合拦截次数。 */
export const DEFAULT_HARD_GATE_MAX_PER_TURN = 2;
/** 接受的 `wrapSystemReminder` 模式。 */
export const WRAP_MODES = ['off', 'escalated', 'always'];
/** 配置未指定时的 section 名。 */
export const DEFAULT_SECTION_NAME = 'user:progress-rules';
/** section 顺序：WEB_SURFACE (10100) 之后、persona 后缀 (10200) 之前。 */
export const DEFAULT_ORDER = 10150;

/** 默认提醒文案（与 `templates.mjs` 逐字一致，此处重复定义以保持本模块零导入）。 */
export const DEFAULT_REMINDER = '（过程纪律提醒）上一步的面向用户的可见正文（非思考链/thinking）为空，只执行了工具。'
  + '请务必在可见回复正文（不要只写在 thinking/reasoning 里）先用 1–3 句向用户说明：刚做了什么、得到什么结论、下一步做什么；然后再继续调用工具。';

/**
 * 内置默认的 system 段正文（过程纪律）。配置里传 `text: ''` 可显式关闭该段。
 * 运行时提醒与熔断的行为默认值与参考实现完全一致（零漂移）。
 */
export const DEFAULT_SECTION_TEXT = [
  '## 过程纪律（优先于其他风格偏好）',
  '',
  '1. 长程任务必须逐步通报。每完成一个明确步骤、或结束一轮探索后，在发起下一次工具调用前，先在面向用户的可见回复正文（不要只写在思考链/thinking/reasoning 里）用 1–3 句说明：刚做了什么、得到什么结论、下一步做什么。思考链中的内容用户不可见，不算完成通报；不要把多个步骤攒到最后一次性汇报，也不要用工具调用代替通报；单个小步骤或纯读取可以合并进同一段通报。',
  '',
  '2. 不确定就问，不要猜。出现以下情况必须先调用 ask_user_question 再动手：(a) 需求有歧义，存在多种合理实现方向；(b) 需要用户偏好或业务背景才能决定；(c) 仓库与文档里查不到、且猜错代价高的关键事实。只读探索可以自主进行，用来把问题问得更准；但不得用「先猜一个再改」来替代提问。一次问清，给出可选项并附推荐。',
].join('\n');

/**
 * 把数值配置裁剪进区间。
 * @param {unknown} value - 原始配置值。
 * @param {number} fallback - 非有限数时的回退值。
 * @param {number} min - 下界（含）。
 * @param {number} max - 上界（含）。
 * @returns {number} 裁剪后的整数。
 */
export function clampInt(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

/**
 * 把原始插件配置解析成字段齐全、已裁剪的配置对象。
 *
 * 默认零漂移：所有改变行为的开关都关闭，旧字段保持 0.2.1 的语义。
 *
 * @param {object} [raw] - 插件配置。
 * @returns {object} 解析后的配置。
 */
export function normalizeConfig(raw = {}) {
  const config = raw !== null && typeof raw === 'object' ? raw : {};
  const hardGate = config.hardGate ?? {};
  const telemetry = config.telemetry ?? {};
  return {
    section: typeof config.name === 'string' && config.name.trim() !== '' ? config.name.trim() : DEFAULT_SECTION_NAME,
    order: clampInt(config.order, DEFAULT_ORDER, 0, 100000),
    text: typeof config.text === 'string' ? config.text : DEFAULT_SECTION_TEXT,
    reminder: typeof config.reminder === 'string' ? config.reminder : DEFAULT_REMINDER,
    everySteps: clampInt(config.everySteps, DEFAULT_EVERY_STEPS, 1),
    enforce: config.enforce !== false,
    escalate: config.escalate === true,
    hardAfter: clampInt(config.hardAfter, DEFAULT_HARD_AFTER, 2),
    maxConsecutiveMisses: clampInt(config.maxConsecutiveMisses, DEFAULT_MAX_CONSECUTIVE_MISSES, 1),
    cooldownSteps: clampInt(config.cooldownSteps, DEFAULT_COOLDOWN_STEPS, 1),
    recoveryEverySteps: clampInt(config.recoveryEverySteps, DEFAULT_RECOVERY_EVERY_STEPS, 1),
    dynamicContext: config.dynamicContext === true,
    dynamicContextMaxTools: clampInt(config.dynamicContextMaxTools, DEFAULT_DYNAMIC_CONTEXT_MAX_TOOLS, 1, 5),
    dynamicContextMaxChars: clampInt(config.dynamicContextMaxChars, DEFAULT_DYNAMIC_CONTEXT_MAX_CHARS, 20),
    wrapSystemReminder: WRAP_MODES.includes(config.wrapSystemReminder) ? config.wrapSystemReminder : 'off',
    minQualityChars: clampInt(config.minQualityChars, DEFAULT_MIN_QUALITY_CHARS, 1),
    dynamicSystemSection: config.dynamicSystemSection === true,
    hardGate: {
      enabled: hardGate?.enabled === true,
      triggerStreak: clampInt(hardGate?.triggerStreak, DEFAULT_HARD_GATE_TRIGGER_STREAK, 1),
      maxPerTurn: clampInt(hardGate?.maxPerTurn, DEFAULT_HARD_GATE_MAX_PER_TURN, 1),
    },
    telemetry: { enabled: telemetry?.enabled !== false },
  };
}

/**
 * 新建一份 per-session 状态。
 * @returns {object} 全部计数器归零的状态。
 */
export function createState() {
  return {
    // 瞬时：每个真实用户回合重置
    silentRun: 0,
    streak: 0,
    awaitingCompliance: false,
    coolingDown: false,
    cooldownRecovered: false,
    totalSilentSinceText: 0,
    lastAssistantSeq: null,
    lastUserSeq: null,
    blockedStepKey: null,
    hardGateUsedThisTurn: 0,
    // 累计遥测：不随回合边界重置
    noticeCount: 0,
    compliedCount: 0,
    qualityCompliedCount: 0,
    maxSilentRun: 0,
    emptyReasoningCount: 0,
    silentStepCount: 0,
    circuitBrokenCount: 0,
    blockedToolCount: 0,
    noticesByLevel: {},
    lastNoticeLevel: 0,
    // 本回合切片，在下一个边界刷入遥测日志
    turn: { notices: 0, silentSteps: 0, complied: 0 },
  };
}

/**
 * 以 session 对象为键的状态注册表。
 *
 * `WeakMap` 保证会话被丢弃时状态一起回收；`history` 只保留有界的已刷写摘要，
 * `dispose()` 会清空，避免插件重载后旧实例继续占内存。
 *
 * @param {{ historyLimit?: number }} [options] - `historyLimit` 限制保留的刷写条数。
 * @returns {{ forSession: Function, peek: Function, flush: Function, history: Function, dispose: Function, disposed: boolean }}
 */
export function createRegistry({ historyLimit = 32 } = {}) {
  const live = new WeakMap();
  const flushed = [];
  const cap = clampInt(historyLimit, 32, 1);
  let closed = false;
  return {
    /** @param {object} session @returns {object} 状态（首次使用时创建）。 */
    forSession(session) {
      let state = live.get(session);
      if (state === undefined) {
        state = createState();
        live.set(session, state);
      }
      return state;
    },
    /** @param {object} session @returns {object|undefined} 只读状态，不创建。 */
    peek(session) {
      return session === null || session === undefined ? undefined : live.get(session);
    },
    /** @param {object} record - 已刷写的回合摘要。 */
    flush(record) {
      if (closed) return;
      flushed.push(record);
      while (flushed.length > cap) flushed.shift();
    },
    /** @returns {Array<object>} 保留摘要的副本。 */
    history() {
      return [...flushed];
    },
    dispose() {
      closed = true;
      flushed.length = 0;
    },
    get disposed() {
      return closed;
    },
  };
}

/**
 * 在真实用户边界重置回合计数器。
 * @param {object} state - 原地修改。
 * @returns {{turn:object,cumulative:object}|null} 值得记录时返回回合摘要。
 */
export function markUserBoundary(state) {
  const turn = { ...state.turn };
  const worthLogging = turn.notices > 0 || turn.silentSteps > 0;
  const flushed = worthLogging ? { turn, cumulative: snapshot(state) } : null;
  state.silentRun = 0;
  state.streak = 0;
  state.awaitingCompliance = false;
  state.coolingDown = false;
  state.cooldownRecovered = false;
  state.totalSilentSinceText = 0;
  state.lastAssistantSeq = null;
  state.blockedStepKey = null;
  state.hardGateUsedThisTurn = 0;
  state.turn = { notices: 0, silentSteps: 0, complied: 0 };
  return flushed;
}

/**
 * 把一条助手消息折算进计数器。
 *
 * `duplicate` 防止同一步被重复观测（pre-step 是 waterfall，可能被别的插件重试再次进入）。
 *
 * @param {object} state - 原地修改。
 * @param {{seq:number|null,hasText:boolean,hasReasoning?:boolean,textLength?:number}|null} observation
 *   - 来自 `surface.describeAssistant`。
 * @param {object} config - 解析后的配置。
 * @returns {{ counted: 'none'|'duplicate'|'text'|'silent', complied?: boolean }}
 */
export function observeAssistant(state, observation, config) {
  if (observation === null || observation === undefined) return { counted: 'none' };
  const seq = observation.seq ?? null;
  if (seq !== null && state.lastAssistantSeq === seq) return { counted: 'duplicate' };
  state.lastAssistantSeq = seq;

  if (observation.hasText === true) {
    const complied = state.awaitingCompliance === true;
    if (complied) {
      state.compliedCount += 1;
      state.turn.complied += 1;
      const limit = clampInt(config?.minQualityChars, DEFAULT_MIN_QUALITY_CHARS, 1);
      if ((observation.textLength ?? 0) >= limit) state.qualityCompliedCount += 1;
    }
    state.silentRun = 0;
    state.streak = 0;
    state.awaitingCompliance = false;
    state.coolingDown = false;
    state.cooldownRecovered = false;
    state.totalSilentSinceText = 0;
    state.blockedStepKey = null;
    return { counted: 'text', complied };
  }

  if (state.awaitingCompliance === true) {
    // 冷却/低频恢复期冻结被无视计数，只在首次进入冷却时累加熔断计数。
    if (state.coolingDown !== true) state.streak += 1;
    state.awaitingCompliance = false;
  }
  state.silentRun += 1;
  state.totalSilentSinceText += 1;
  state.silentStepCount += 1;
  state.turn.silentSteps += 1;
  if (state.totalSilentSinceText > state.maxSilentRun) state.maxSilentRun = state.totalSilentSinceText;
  if (observation.hasReasoning !== true) state.emptyReasoningCount += 1;
  return { counted: 'silent' };
}

/**
 * 决定本步是否注入提醒。
 *
 * 只变更熔断记账；文案由调用方构建后再调用 `markInjected`。
 *
 * @param {object} state - 熔断时原地修改。
 * @param {object} config - 解析后的配置。
 * @returns {{ inject: boolean, reason: 'below-threshold'|'circuit-broken'|'due', level: number, silentRun: number }}
 */
export function decideReminder(state, config) {
  const silentRun = state.silentRun;
  if (state.coolingDown === true) {
    const interval = state.cooldownRecovered === true
      ? clampInt(config?.recoveryEverySteps, DEFAULT_RECOVERY_EVERY_STEPS, 1)
      : clampInt(config?.cooldownSteps, DEFAULT_COOLDOWN_STEPS, 1);
    if (silentRun < interval) {
      return { inject: false, reason: 'cooldown', level: 0, silentRun, recovery: false };
    }
    return { inject: true, reason: 'recovery', level: 1, silentRun, recovery: true };
  }

  const everySteps = clampInt(config?.everySteps, DEFAULT_EVERY_STEPS, 1);
  if (silentRun < everySteps) {
    return { inject: false, reason: 'below-threshold', level: 0, silentRun, recovery: false };
  }
  const maxMisses = clampInt(config?.maxConsecutiveMisses, DEFAULT_MAX_CONSECUTIVE_MISSES, 1);
  if (state.streak >= maxMisses) {
    state.coolingDown = true;
    state.cooldownRecovered = false;
    state.circuitBrokenCount += 1;
    return { inject: false, reason: 'circuit-broken', level: 0, silentRun, recovery: false };
  }
  return { inject: true, reason: 'due', level: state.streak + 1, silentRun, recovery: false };
}

/**
 * 记录一次提醒确实注入了。
 * @param {object} state - 原地修改。
 * @param {{ level: number }} decision - 来自 `decideReminder`。
 * @returns {void}
 */
export function markInjected(state, decision) {
  const level = clampInt(decision?.level, 1, 1);
  state.noticeCount += 1;
  state.turn.notices += 1;
  state.noticesByLevel[level] = (state.noticesByLevel[level] ?? 0) + 1;
  state.lastNoticeLevel = level;
  state.silentRun = 0;
  state.awaitingCompliance = true;
  if (state.coolingDown === true) state.cooldownRecovered = true;
}

/** 显式硬闸豁免的用户交互 / 取消 / 恢复类工具名。 */
export const HARD_GATE_EXEMPT_TOOLS = Object.freeze([
  'ask_user_question',
  'await_user',
  'job_kill',
  'update_goal',
  'schedule_edit',
]);

const HARD_GATE_EXEMPT_PATTERN = /(?:^|[_.:-])(?:cancel|resume|abort|interrupt|pause|unpause)(?:$|[_.:-])|ask_user_question|await_user/i;

/**
 * 硬闸是否应豁免某个工具：用户交互、取消、恢复路径绝不能被静默硬闸拦下。
 * @param {unknown} toolName - 工具名。
 * @returns {boolean} 豁免返回 true。
 */
export function isHardGateExemptTool(toolName) {
  const name = String(toolName ?? '').trim();
  if (name === '') return false;
  if (HARD_GATE_EXEMPT_TOOLS.includes(name.toLowerCase())) return true;
  return HARD_GATE_EXEMPT_PATTERN.test(name);
}

/**
 * P2 硬闸：这次工具调用能不能执行？
 *
 * 锚点是「最新助手消息的 seq」，因为 `ToolExecutionInput` 不携带 step / message 身份。
 * harness 在派发工具**之前**追加助手消息，所以这条消息就是本步的；同一步的并发调用
 * 共享同一个 `stepKey`，从而保证拦截原子化、每步只计一次配额。
 *
 * @param {object} state - 原地修改。
 * @param {{ stepKey: string|number, hasText: boolean, toolName?: string }} input - 本步锚点、正文状态与工具名。
 * @param {object} config - 解析后的配置。
 * @returns {{ deny: boolean, reason: string }}
 */
export function decideToolBlock(state, { stepKey, hasText, toolName } = {}, config) {
  const gate = config?.hardGate ?? {};
  if (gate.enabled !== true) return { deny: false, reason: 'disabled' };
  if (isHardGateExemptTool(toolName) === true) return { deny: false, reason: 'exempt' };

  if (hasText === true) {
    state.streak = 0;
    state.awaitingCompliance = false;
    state.coolingDown = false;
    state.cooldownRecovered = false;
    state.blockedStepKey = null;
    return { deny: false, reason: 'compliant' };
  }

  const key = String(stepKey ?? 'unknown-step');
  if (state.blockedStepKey === key) {
    state.blockedToolCount += 1;
    return { deny: true, reason: 'atomic-repeat' };
  }
  const trigger = clampInt(gate.triggerStreak, DEFAULT_HARD_GATE_TRIGGER_STREAK, 1);
  if (state.streak < trigger) return { deny: false, reason: 'below-trigger' };
  const maxPerTurn = clampInt(gate.maxPerTurn, DEFAULT_HARD_GATE_MAX_PER_TURN, 1);
  if (state.hardGateUsedThisTurn >= maxPerTurn) return { deny: false, reason: 'quota-exhausted' };

  state.blockedStepKey = key;
  state.hardGateUsedThisTurn += 1;
  state.blockedToolCount += 1;
  return { deny: true, reason: 'first-block' };
}

/**
 * 状态的遥测视图。
 * @param {object} state - 会话状态。
 * @returns {object} 计数器快照。
 */
export function snapshot(state) {
  return {
    noticeCount: state.noticeCount,
    compliedCount: state.compliedCount,
    qualityCompliedCount: state.qualityCompliedCount,
    maxSilentRun: state.maxSilentRun,
    emptyReasoningCount: state.emptyReasoningCount,
    silentStepCount: state.silentStepCount,
    circuitBrokenCount: state.circuitBrokenCount,
    blockedToolCount: state.blockedToolCount,
    noticesByLevel: { ...state.noticesByLevel },
    silentRun: state.silentRun,
    streak: state.streak,
    awaitingCompliance: state.awaitingCompliance,
    coolingDown: state.coolingDown,
    cooldownRecovered: state.cooldownRecovered,
    lastNoticeLevel: state.lastNoticeLevel,
  };
}
