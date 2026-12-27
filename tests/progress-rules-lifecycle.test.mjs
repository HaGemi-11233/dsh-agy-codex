/**
 * progress-rules 生命周期契约：
 *   1. 4 个 progress-rules 模块的核心行为：只有面向用户的可见正文才算合规，
 *      thinking/reasoning 通道不算正文，仍会收到要求补可见正文的提醒。
 *   2. 外部独立 progress-rules 插件存在时自动避让（全局激活标记与注册表）。
 *   3. 本插件卸载 disposer 会触发 codexDriver.close()，且 close 抛错时被吞掉、
 *      不产生未捕获异常；progress-rules 的 section/事件监听同时被清理。
 *
 * 纯 node:test + node:assert/strict，不启动子进程。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../dsh-plugin/index.js';
import {
  PROGRESS_RULES_ACTIVE_KEY,
  detectStandaloneProgressRules,
  isProgressRulesActive,
  registerProgressRules,
  resolveProgressRulesConfig,
  shouldMountProgressRules,
} from '../dsh-plugin/lib/progress-rules/index.mjs';
import {
  DEFAULT_REMINDER as STATE_DEFAULT_REMINDER,
  DEFAULT_SECTION_NAME,
  DEFAULT_SECTION_TEXT,
  createState,
  decideReminder,
  markInjected,
  normalizeConfig,
  observeAssistant,
} from '../dsh-plugin/lib/progress-rules/state.mjs';
import {
  describeAssistant,
  hasNarration,
  messageText,
} from '../dsh-plugin/lib/progress-rules/surface.mjs';
import {
  DEFAULT_REMINDER,
  findForbiddenProhibition,
  reminderText,
} from '../dsh-plugin/lib/progress-rules/templates.mjs';
import { CodexDriver } from '../dsh-plugin/lib/drivers/codex/codex-driver.mjs';

function resetActiveFlag() {
  try {
    delete globalThis[PROGRESS_RULES_ACTIVE_KEY];
  } catch {
    /* ignore */
  }
}

/** 假 ctx：记录 section、事件、日志与 disposer。 */
function createFakeCtx({ registry = null } = {}) {
  const listeners = new Map();
  const sections = [];
  const disposers = [];
  const logs = { info: [], warn: [] };
  const ctx = {
    root: registry ? { registry } : {},
    logger: {
      info: (line) => logs.info.push(line),
      warn: (line) => logs.warn.push(line),
    },
    systemPrompt: {
      section(spec) {
        sections.push(spec);
        return () => {
          const index = sections.indexOf(spec);
          if (index >= 0) sections.splice(index, 1);
        };
      },
    },
    on(event, handler) {
      const bucket = listeners.get(event) ?? [];
      bucket.push(handler);
      listeners.set(event, bucket);
      return () => {
        const index = bucket.indexOf(handler);
        if (index >= 0) bucket.splice(index, 1);
      };
    },
    effect(factory) {
      const disposer = factory();
      disposers.push(disposer);
      return () => {
        if (typeof disposer === 'function') disposer();
      };
    },
  };
  return { ctx, listeners, sections, disposers, logs };
}

/** 按注册顺序组合 waterfall 监听器，跑完返回最后一个 decision。 */
function emitWaterfall(rig, event, payload) {
  const handlers = [...(rig.listeners.get(event) ?? [])];
  let next = async () => ({ kind: 'allow', messages: [] });
  for (let index = handlers.length - 1; index >= 0; index -= 1) {
    const handler = handlers[index];
    const downstream = next;
    next = () => handler(payload, downstream);
  }
  return next();
}

/** 假 session：`surface.nodes` + `eventAt(seq)`，与宿主接缝一致。 */
function createSession() {
  const events = [];
  const nodes = [];
  let seq = 0;
  return {
    id: 'session-progress-rules-lifecycle-test',
    surface: { nodes },
    eventAt(at) {
      return events[at] ?? null;
    },
    push(event) {
      const stored = { ...event, seq };
      events[seq] = stored;
      nodes.push(seq);
      seq += 1;
      return stored;
    },
  };
}

const userMessage = (text = '开始任务') => ({
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

const thinkingOnlyAssistant = () => ({
  type: 'assistant/message',
  data: {
    message: {
      content: [
        { type: 'reasoning', text: 'THINK-SECRET：只写在思考通道里' },
        { type: 'tool-call', id: 'call-1', name: 'ops_bash', arguments: '{"command":"ls"}' },
      ],
    },
  },
});

const visibleAssistant = () => ({
  type: 'assistant/message',
  data: {
    message: {
      content: [
        { type: 'text', text: '已完成目录检查，下一步修改目标文件。' },
        { type: 'tool-call', id: 'call-2', name: 'ops_bash', arguments: '{"command":"pwd"}' },
      ],
    },
  },
});

test('progress-rules：可见正文 vs thinking 通道，只有可见正文才算合规', async () => {
  resetActiveFlag();

  // surface 投影：只有 reasoning + tool-call 时不算可见正文。
  const thinkingOnly = {
    type: 'assistant/message',
    seq: 7,
    data: { message: { content: thinkingOnlyAssistant().data.message.content } },
  };
  const projected = describeAssistant(thinkingOnly);
  assert.equal(projected.hasText, false, 'thinking/reasoning 通道不得算作可见正文');
  assert.equal(projected.hasReasoning, true);
  assert.equal(hasNarration(thinkingOnly.data.message.content), false);

  const visible = {
    type: 'assistant/message',
    seq: 8,
    data: { message: { content: visibleAssistant().data.message.content } },
  };
  assert.equal(describeAssistant(visible).hasText, true);
  assert.equal(messageText(visible.data.message.content), '已完成目录检查，下一步修改目标文件。');

  // 状态机层：reasoning-only 增加 silentRun，可见正文清零。
  const config = normalizeConfig({ everySteps: 1 });
  const state = createState();
  const thinkingResult = observeAssistant(
    state,
    { seq: 1, hasText: false, hasReasoning: true, textLength: 0 },
    config,
  );
  assert.equal(thinkingResult.counted, 'silent');
  assert.equal(state.silentRun, 1);
  assert.equal(state.emptyReasoningCount, 0, '存在 reasoning 时不计入空推理');
  assert.equal(decideReminder(state, config).inject, true);
  markInjected(state, { level: 1 });
  const textResult = observeAssistant(
    state,
    { seq: 2, hasText: true, hasReasoning: true, textLength: 16 },
    config,
  );
  assert.equal(textResult.counted, 'text');
  assert.equal(textResult.complied, true);
  assert.equal(state.silentRun, 0);

  // 宿主接缝层：默认不传 reminder 时也必须触发“请补可见正文（非 thinking）”的提醒；正文出现后不再提醒。
  assert.equal(STATE_DEFAULT_REMINDER, DEFAULT_REMINDER, 'state.mjs 与 templates.mjs 的 DEFAULT_REMINDER 必须逐字一致');
  assert.match(DEFAULT_SECTION_TEXT, /可见回复正文/);
  assert.match(DEFAULT_SECTION_TEXT, /思考链|thinking/);
  const rig = createFakeCtx();
  const dispose = registerProgressRules(rig.ctx, { everySteps: 1 });
  assert.equal(rig.sections.length, 1);
  assert.equal(rig.sections[0].name, DEFAULT_SECTION_NAME);
  const session = createSession();
  session.push(userMessage());
  await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 2 });
  session.push(thinkingOnlyAssistant());
  const decision = await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 3 });
  assert.equal(decision.messages.length, 1, '只有 thinking 没有可见正文时必须提醒');
  const reminderTextValue = decision.messages[0].content[0].text;
  assert.equal(decision.messages[0].source.kind, 'progress-rules');
  assert.match(reminderTextValue, /可见正文/);
  assert.match(reminderTextValue, /thinking|reasoning/);
  assert.match(reminderTextValue, /不要只写在/);
  session.push(visibleAssistant());
  const afterText = await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 4 });
  assert.equal(afterText.messages.length, 0, '输出可见正文后不得继续提醒');
  dispose();
  assert.equal(isProgressRulesActive(), false, 'dispose 必须清理全局激活标记');
  assert.equal(rig.sections.length, 0, 'dispose 必须注销 section');
  assert.equal((rig.listeners.get('agent/pre-step') ?? []).length, 0, 'dispose 必须注销事件监听');

  // templates 层：禁止措辞检测与分级文案仍要求“正文 + 继续调用工具”。
  assert.equal(findForbiddenProhibition('继续执行，不得调用工具'), '不得调用工具');
  assert.equal(findForbiddenProhibition(DEFAULT_REMINDER), null);
  assert.match(DEFAULT_REMINDER, /可见正文/);
  assert.match(DEFAULT_REMINDER, /thinking\/reasoning/);
  const escalation = reminderText({
    level: 3,
    config: normalizeConfig({ escalate: true, hardAfter: 3 }),
    silentRun: 2,
  });
  assert.match(escalation, /可见回复正文/);
  assert.match(escalation, /不要结束当前任务/);
});

test('progress-rules：外部独立插件自动避让与配置归一', () => {
  resetActiveFlag();
  assert.equal(resolveProgressRulesConfig(false), null);
  assert.deepEqual(resolveProgressRulesConfig(true), {});
  assert.deepEqual(resolveProgressRulesConfig(undefined), {});
  assert.deepEqual(resolveProgressRulesConfig(null), {});
  const custom = { everySteps: 2 };
  assert.equal(resolveProgressRulesConfig(custom), custom);

  const rig = createFakeCtx();
  assert.equal(detectStandaloneProgressRules(rig.ctx), false);
  assert.equal(shouldMountProgressRules(rig.ctx), true);
  assert.equal(shouldMountProgressRules(rig.ctx, false), false);

  // 1) 全局激活标记：独立插件已注册时跳过内置挂载。
  globalThis[PROGRESS_RULES_ACTIVE_KEY] = true;
  assert.equal(isProgressRulesActive(), true);
  assert.equal(detectStandaloneProgressRules(rig.ctx), true);
  assert.equal(shouldMountProgressRules(rig.ctx), false);
  const noop = registerProgressRules(rig.ctx, {});
  assert.equal(typeof noop, 'function');
  noop();
  assert.equal(rig.sections.length, 0, '避让时不得注册 section');
  assert.equal((rig.listeners.get('agent/pre-step') ?? []).length, 0, '避让时不得注册监听');
  resetActiveFlag();

  // 2) 注册表里出现 progress-rules 插件名。
  const withRegistry = createFakeCtx({
    registry: new Map([['@local/dsh-progress-rules', { name: '@local/dsh-progress-rules' }]]),
  });
  assert.equal(detectStandaloneProgressRules(withRegistry.ctx), true);
  assert.equal(shouldMountProgressRules(withRegistry.ctx), false);
  const clean = createFakeCtx({
    registry: new Map([['dsh-agy-codex', { name: '@local/dsh-agy-codex' }]]),
  });
  assert.equal(detectStandaloneProgressRules(clean.ctx), false);

  // 3) 已注册后再次注册自动避让，仅保留一个实例。
  const twice = createFakeCtx();
  const first = registerProgressRules(twice.ctx, {});
  assert.equal(isProgressRulesActive(), true);
  const second = registerProgressRules(twice.ctx, {});
  assert.equal(twice.sections.length, 1, '重复注册必须被自动避让');
  second();
  first();
  assert.equal(isProgressRulesActive(), false);
  assert.equal(twice.sections.length, 0);
});

/** 带 tools / systemPrompt 注入、effect 与事件记录的插件上下文。 */
function createPluginCtx(cwd) {
  const effects = [];
  const listeners = new Map();
  const sections = [];
  const promptContexts = [];
  const disposers = [];

  const registerEffect = (defaultLabel) => (fn, label) => {
    const returned = fn();
    effects.push({ label: label || defaultLabel || '', returned });
    if (typeof returned === 'function') disposers.push(returned);
    return () => {
      if (typeof returned === 'function') returned();
    };
  };

  const on = (event, handler) => {
    const bucket = listeners.get(event) ?? [];
    bucket.push(handler);
    listeners.set(event, bucket);
    return () => {
      const index = bucket.indexOf(handler);
      if (index >= 0) bucket.splice(index, 1);
    };
  };

  const scopedTools = {
    effect: registerEffect('scoped:tools'),
    tools: {
      register() {
        return { ok: true };
      },
    },
    get() {
      return null;
    },
  };

  const scopedPrompt = {
    effect: registerEffect('scoped:systemPrompt'),
    on,
    systemPrompt: {
      context(definition) {
        promptContexts.push(definition);
        return () => {
          const index = promptContexts.indexOf(definition);
          if (index >= 0) promptContexts.splice(index, 1);
        };
      },
      section(spec) {
        sections.push(spec);
        return () => {
          const index = sections.indexOf(spec);
          if (index >= 0) sections.splice(index, 1);
        };
      },
    },
    get() {
      return null;
    },
  };

  const ctx = {
    cwd,
    logger: { info() {}, warn() {} },
    get() {
      return null;
    },
    provide() {},
    on,
    effect: registerEffect('root'),
    inject(deps, callback) {
      const names = Array.isArray(deps) ? deps : [];
      const scoped = names.includes('systemPrompt') ? scopedPrompt : scopedTools;
      const returned = callback(scoped);
      return typeof returned === 'function' ? returned : () => {};
    },
  };

  return { ctx, effects, listeners, sections, promptContexts, disposers };
}

test('插件卸载 disposer 触发 codexDriver.close()，close reject 也不产生未捕获异常', async () => {
  resetActiveFlag();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-progress-lifecycle-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const discoveryDir = path.join(root, 'discovery');

  const originalClose = CodexDriver.prototype.close;
  let closeCalls = 0;
  CodexDriver.prototype.close = async function patchedClose() {
    closeCalls += 1;
    throw new Error('simulated codexDriver.close failure');
  };

  let service = null;
  try {
    const rig = createPluginCtx(workspace);
    service = await apply(rig.ctx, {
      port: 0,
      discoveryDir,
      allowedWorkspaces: [workspace],
      ledgerPath: path.join(root, 'ledger.jsonl'),
      deltaLedgerPath: path.join(root, 'delta.sqlite'),
      codexHome: path.join(root, 'codex-home'),
      peerTools: false,
    });

    // 初始化时 progress-rules 已挂载并注册了 section。
    assert.equal(isProgressRulesActive(), true, '插件初始化应挂载 progress-rules');
    assert.equal(rig.sections.length, 1);
    assert.equal(rig.sections[0].name, DEFAULT_SECTION_NAME);
    assert.equal(closeCalls, 0, '启动阶段不得关闭连接池');

    const lifecycle = rig.effects.find((entry) => entry.label === 'dsh-agy-codex:lifecycle');
    assert.ok(lifecycle, '生命周期 effect 必须注册');
    assert.equal(typeof lifecycle.returned, 'function');

    await lifecycle.returned();

    assert.equal(service.disposed, true);
    assert.equal(closeCalls, 1, '卸载 disposer 必须调用 codexDriver.close()');
    // 让 close() 的 rejection 在事件循环中落地；.catch(() => {}) 必须吞掉它。
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(isProgressRulesActive(), false, 'progress-rules disposer 必须清理全局标记');
    assert.equal(rig.sections.length, 0, 'progress-rules section 必须随卸载注销');

    const again = await service.dispose();
    assert.equal(again.alreadyDisposed, true, 'dispose 必须保持幂等');
  } finally {
    CodexDriver.prototype.close = originalClose;
    if (service && !service.disposed) await service.dispose();
    resetActiveFlag();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});
