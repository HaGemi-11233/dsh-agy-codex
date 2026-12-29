/**
 * progress-rules 文案层：分级提醒、`<system-reminder>` 包裹、质量判定与拦截理由。
 *
 * 全部是纯文本逻辑，不导入任何宿主服务，因此可以被单测直接断言。
 *
 * 硬约束：本模块产出的任何文案都不得要求模型「停止 / 不得调用工具」。
 * `dsh-agent-loop` 以 `toolCalls.length === 0` 判定回合完成，一句「不要调用工具」
 * 会提前结束长任务，而不是让模型补正文。每一级提醒都要求「正文 + 同一回复继续调工具」。
 */

/** 第 1 级默认文案（与上游 progress-rules 0.2.1 逐字一致，保证零漂移升级）。 */
export const DEFAULT_REMINDER = '（过程纪律提醒）上一步的面向用户的可见正文（非思考链/thinking）为空，只执行了工具。'
  + '请务必在可见回复正文（不要只写在 thinking/reasoning 里）先用 1–3 句向用户说明：刚做了什么、得到什么结论、下一步做什么；然后再继续调用工具。';

/**
 * 会终止回合的措辞（`toolCalls.length === 0`）。
 * 配置作者可以把任意文案贴进 `reminder`，所以这份清单既被单测断言，也用于加载时告警。
 */
export const FORBIDDEN_TOOL_STOPS = [
  '不得调用工具',
  '不允许调用工具',
  '禁止调用工具',
  '不要调用工具',
  '停止调用工具',
  '停止工具调用',
  '本步不得调用',
  '禁止工具调用',
];

/** `wrapSystemReminder` 接受的模式。 */
export const WRAP_MODES = ['off', 'escalated', 'always'];

/** `escalated` 包裹模式开始生效的 streak 阈值。 */
export const ESCALATED_WRAP_MIN_STREAK = 2;

/**
 * 仅在 `dynamicSystemSection` 打开时使用的补充 system 行（默认关闭，会击穿前缀缓存）。
 * @returns {string} 仍然要求继续调用工具的一行约束。
 */
export function hardSystemLine() {
  return '补充约束：你已连续多次只调用工具而没有输出面向用户的可见正文（非思考链/thinking）。'
    + '本条回复请务必在可见回复正文（不要只写在 thinking/reasoning 里）先用 1–3 句说明进展'
    + '（刚完成什么 / 关键结论 / 下一步），然后在同一回复中继续调用工具推进原任务，不要结束当前任务。';
}

/**
 * 找出文案里第一处「停止调用工具」措辞。
 * @param {unknown} text - 候选文案。
 * @returns {string|null} 命中的措辞；干净时返回 null。
 */
export function findForbiddenProhibition(text) {
  if (typeof text !== 'string' || text === '') return null;
  for (const phrase of FORBIDDEN_TOOL_STOPS) {
    if (text.includes(phrase)) return phrase;
  }
  return null;
}

/**
 * 动态上下文后缀（S1）。
 * @param {{ silentRun: number, summary?: string }} input - 连续静默步数与工具摘要。
 * @returns {string} 例如 `（已连续 3 步仅调工具，最近：ops_bash(command)）`。
 */
export function contextSuffix({ silentRun, summary = '' }) {
  const head = `（已连续 ${silentRun} 步仅调工具`;
  const tail = summary === '' ? '）' : `，最近：${summary}）`;
  return `${head}${tail}`;
}

/**
 * 渲染一次注入的提醒文案。
 *
 * 分级：level 1 = 配置基线（兼容旧版）；level 2 = 带计数；level >= `hardAfter` = 硬约束。
 * `escalate: false` 时每级都用基线文案，与旧版行为一致。
 *
 * @param {{ level: number, config: object, silentRun: number, summary?: string }} input
 * @returns {string} 尚未包裹的提醒文案。
 */
export function reminderText({ level, config, silentRun, summary = '' }) {
  const base = (config?.reminder ?? DEFAULT_REMINDER).trim();
  const suffix = config?.dynamicContext === true ? contextSuffix({ silentRun, summary }) : '';
  if (config?.escalate !== true) return `${base}${suffix}`;

  const hardAfter = Math.max(2, Math.trunc(Number(config?.hardAfter ?? 3)) || 3);
  if (level >= hardAfter) {
    return `[进度汇报提醒 · 第 ${level} 次] 你已多次仅调用工具而未输出可见正文${suffix}。`
      + '请务必在面向用户的可见回复正文（不要只写在 thinking/reasoning 里）先输出 1–3 句说明现状（刚完成什么 / 关键结论 / 下一步），'
      + '再在同一回复中继续调用工具推进原任务，不要结束当前任务。';
  }
  if (level === 2) {
    return `[进度汇报提醒 · 第 2 次] 上一步的面向用户的可见正文（非思考链/thinking）为空，只有工具调用${suffix}。`
      + '请务必在可见回复正文（不要只写在 thinking/reasoning 里）先用 1–3 句说明进展，然后继续调用所需工具推进原任务。';
  }
  return `${base}${suffix}`;
}

/**
 * 冷却期后的低频简短恢复提醒。
 *
 * 与常规分级提醒不同：不随 streak 升级，只重申「先补可见正文，再继续调用工具」，
 * 用于在熔断冷却后保持低频存在感而不是永久静默。
 *
 * @param {{ config?: object, silentRun?: number, summary?: string }} [input]
 * @returns {string} 简短提醒文案。
 */
export function recoveryReminderText({ config, silentRun = 0, summary = '' } = {}) {
  const suffix = config?.dynamicContext === true ? contextSuffix({ silentRun, summary }) : '';
  return '（过程纪律简要提醒）你已连续多步只调用工具而未补充面向用户的可见正文。'
    + '请先用 1–2 句可见正文（不要只写在 thinking/reasoning 里）说明当前进展与下一步，'
    + `再继续调用工具推进原任务。${suffix}`;
}

/**
 * 可选地把提醒包进 `<system-reminder>`。
 *
 * 宿主只包裹 `role === 'system'` 的消息，因此 `user` 通知原样透传、不会被二次包裹；
 * 这里的检查只防我们自己重复嵌套。
 *
 * @param {string} text - 提醒文案。
 * @param {{ mode?: string, streak?: number }} options - `mode` 取 `WRAP_MODES`。
 * @returns {string} 可能被包裹的文案。
 */
export function wrapSystemReminder(text, { mode = 'off', streak = 0 } = {}) {
  const resolved = WRAP_MODES.includes(mode) ? mode : 'off';
  const shouldWrap = resolved === 'always'
    || (resolved === 'escalated' && streak >= ESCALATED_WRAP_MIN_STREAK);
  if (!shouldWrap) return text;
  const trimmed = String(text).trim();
  if (trimmed.startsWith('<system-reminder>')) return trimmed;
  return `<system-reminder>\n${trimmed}\n</system-reminder>`;
}

/**
 * 正文是否「有实质内容」——仅用于遥测。刻意不参与静默/清零判定：
 * 任何非空正文都会清零计数器。
 * @param {string} text - 助手正文。
 * @param {number} minQualityChars - 阈值（已保证 >= 1）。
 * @returns {boolean} 达到质量阈值时返回 true。
 */
export function isQualityNarration(text, minQualityChars) {
  const raw = Number(minQualityChars);
  const limit = Number.isFinite(raw) ? Math.max(1, Math.trunc(raw)) : 20;
  return String(text ?? '').trim().length >= limit;
}

/**
 * P2 硬闸的拒绝理由。必须读起来像策略拦截而不是工具故障，因为模型会把它当工具结果。
 * @param {string} toolName - 被拦下的工具名。
 * @returns {string} 拒绝理由。
 */
export function toolBlockReason(toolName) {
  const target = String(toolName ?? '').trim() || '该工具';
  return '工具执行被拦下：本步尚未输出面向用户的可见正文（不要只写在 thinking/reasoning 里）。'
    + `请先在可见回复正文用 1–3 句说明「刚做了什么 / 结论 / 下一步」，再重新调用 ${target}。这不是工具故障。`;
}
