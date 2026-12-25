/**
 * surface 扫描：正文/推理检测、真实用户回合边界、原子 step 锚点与 S1 工具摘要。
 *
 * 只读取 `session.surface.nodes` 与 `session.eventAt(seq)`，不导入任何宿主服务，
 * 因此每个函数都可以用普通对象单测。已验证的事件形态：
 *   user/message      -> data: { source: { kind }, content: [{ type:'text', text }] }
 *   assistant/message -> data: { message: { content: [{ type:'text'|'reasoning'|'tool-call' }] } }
 *   tool-call block   -> { type:'tool-call', id, name, arguments: '<json string>' }
 */

/** 本插件注入通知的 `source.kind`。 */
export const NOTICE_SOURCE_KIND = 'progress-rules';

/** 单次扫描检查的事件上限（让 200 步的会话每步仍是 O(1)）。 */
export const DEFAULT_MAX_NODES = 240;

/**
 * 通过 session 接缝读取一个事件，容忍接缝抛错。
 * @param {object} session - agent 会话。
 * @param {number} seq - surface 节点。
 * @returns {object|null} 事件，不可用时为 null。
 */
export function readEvent(session, seq) {
  try {
    const event = session?.eventAt?.(seq);
    return event !== null && typeof event === 'object' ? event : null;
  } catch {
    return null;
  }
}

/**
 * 取出事件的内容块，兼容两种消息布局。
 * @param {object} event - surface 事件。
 * @returns {Array<object>} 块数组（可能为空）。
 */
export function blocksOf(event) {
  const content = event?.data?.message?.content ?? event?.data?.content;
  return Array.isArray(content) ? content : [];
}

/** @param {Array<object>} blocks @returns {string} 拼接并 trim 后的正文。 */
export function messageText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('')
    .trim();
}

/** @param {Array<object>} blocks @returns {boolean} 是否存在非空正文。 */
export function hasNarration(blocks) {
  return messageText(blocks) !== '';
}

/** @param {Array<object>} blocks @returns {boolean} 是否存在带内容的 reasoning 块。 */
export function hasReasoning(blocks) {
  if (!Array.isArray(blocks)) return false;
  return blocks.some((block) => block?.type === 'reasoning' && String(block.text ?? '').trim() !== '');
}

/**
 * 消息里的工具调用块。
 * @param {Array<object>} blocks - 消息内容。
 * @returns {Array<{id:string,name:string,arguments:string}>} 按顺序的调用。
 */
export function toolCallsOf(blocks) {
  if (!Array.isArray(blocks)) return [];
  const calls = [];
  for (const block of blocks) {
    if (block?.type !== 'tool-call') continue;
    calls.push({
      id: String(block.id ?? ''),
      name: String(block.name ?? ''),
      arguments: typeof block.arguments === 'string' ? block.arguments : '',
    });
  }
  return calls;
}

/**
 * `name(firstArgKey)`——绝不带参数值，避免文件内容/路径进入提醒。
 * @param {{name:string,arguments:string}} call - 工具调用。
 * @returns {string} 标签；没有工具名时为空串。
 */
export function toolLabel(call) {
  const name = String(call?.name ?? '').trim();
  if (name === '') return '';
  let key = '';
  try {
    const parsed = JSON.parse(String(call.arguments ?? ''));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      key = String(Object.keys(parsed)[0] ?? '');
    }
  } catch {
    // 参数不可解析（被截断或仍在流式）时退化为纯工具名。
  }
  return key === '' ? name : `${name}(${key})`;
}

/**
 * 把助手事件投影成状态机消费的形状。
 * @param {object} event - assistant/message 事件。
 * @returns {{seq:number|null,hasText:boolean,hasReasoning:boolean,textLength:number,toolCalls:Array<object>}}
 */
export function describeAssistant(event) {
  const blocks = blocksOf(event);
  const text = messageText(blocks);
  return {
    seq: Number.isFinite(event?.seq) ? event.seq : null,
    hasText: text !== '',
    hasReasoning: hasReasoning(blocks),
    textLength: text.length,
    toolCalls: toolCallsOf(blocks),
  };
}

/**
 * 把用户事件投影成边界检查消费的形状。
 * @param {object} event - user/message 事件。
 * @returns {{seq:number|null,kind:string,text:string}}
 */
export function describeUser(event) {
  return {
    seq: Number.isFinite(event?.seq) ? event.seq : null,
    kind: String(event?.data?.source?.kind ?? 'unknown'),
    text: messageText(blocksOf(event)),
  };
}

/**
 * 是否为真实用户回合边界。我们自己的通知 `source.kind = progress-rules`
 * （另有 runtime-context / time-context 注入）不能被当成人类用户，因此只有不同 kind 才重置。
 * @param {{kind?:string}|null} user - 已投影的用户消息。
 * @returns {boolean} 是否开启新回合。
 */
export function isRealUserMessage(user) {
  return user !== null && user !== undefined && user.kind !== NOTICE_SOURCE_KIND;
}

/**
 * 从 surface 最新节点向前扫描。
 *
 * 返回最新助手消息（P2 的原子 step 锚点）、最新用户消息（回合边界），以及最多
 * `maxSilentAssistants` 条「带工具调用但没有正文」的尾部助手消息（S1 摘要输入）。
 *
 * @param {object} session - agent 会话。
 * @param {{ maxNodes?: number, maxSilentAssistants?: number }} options - 扫描边界。
 * @returns {{ latestAssistant: object|null, latestUser: object|null, silentAssistants: Array<object> }}
 */
export function scanSurface(session, { maxNodes = DEFAULT_MAX_NODES, maxSilentAssistants = 3 } = {}) {
  const nodes = session?.surface?.nodes;
  const empty = { latestAssistant: null, latestUser: null, silentAssistants: [] };
  if (!Array.isArray(nodes) || nodes.length === 0) return empty;

  const from = Math.max(0, nodes.length - Math.max(1, maxNodes));
  let latestAssistant = null;
  let latestAssistantIndex = -1;
  let latestUser = null;

  for (let index = nodes.length - 1; index >= from; index -= 1) {
    const event = readEvent(session, nodes[index]);
    if (event === null) continue;
    if (latestAssistant === null && event.type === 'assistant/message') {
      latestAssistant = describeAssistant(event);
      latestAssistantIndex = index;
    } else if (latestUser === null && event.type === 'user/message') {
      latestUser = describeUser(event);
    }
    if (latestAssistant !== null && latestUser !== null) break;
  }

  const silentAssistants = [];
  if (latestAssistant !== null && latestAssistant.hasText === false) {
    silentAssistants.push(latestAssistant);
    for (let index = latestAssistantIndex - 1; index >= from; index -= 1) {
      if (silentAssistants.length >= Math.max(1, maxSilentAssistants)) break;
      const event = readEvent(session, nodes[index]);
      if (event === null) continue;
      if (event.type === 'user/message') {
        // 我们自己的通知会夹在静默步之间，不能截断摘要；真实用户消息才表示上一回合结束。
        if (describeUser(event).kind === NOTICE_SOURCE_KIND) continue;
        break;
      }
      if (event.type !== 'assistant/message') continue;
      const described = describeAssistant(event);
      // 中间的正文已经清零计数器。
      if (described.hasText) break;
      silentAssistants.push(described);
    }
  }

  return { latestAssistant, latestUser, silentAssistants };
}

/**
 * 用最新的静默助手消息拼出 `a(k) → b(k) → c(k)`。
 *
 * @param {Array<object>} silentAssistants - 最新优先，来自 `scanSurface`。
 * @param {{ maxTools?: number, maxChars?: number }} options - 边界。
 * @returns {string} 摘要，可能以 `…` 截断。
 */
export function summarizeRecentTools(silentAssistants, { maxTools = 3, maxChars = 120 } = {}) {
  if (!Array.isArray(silentAssistants) || silentAssistants.length === 0) return '';
  const limit = Math.max(1, Math.trunc(Number(maxTools) || 3));
  const groups = [];
  for (const assistant of silentAssistants) {
    if (groups.length >= limit) break;
    const labels = (assistant?.toolCalls ?? []).map(toolLabel).filter((label) => label !== '');
    if (labels.length === 0) continue;
    groups.push(labels.join('+'));
  }
  if (groups.length === 0) return '';
  let summary = groups.reverse().join(' → ');
  const cap = Math.max(1, Math.trunc(Number(maxChars) || 120));
  if (summary.length > cap) summary = `${summary.slice(0, Math.max(1, cap - 1))}…`;
  return summary;
}
