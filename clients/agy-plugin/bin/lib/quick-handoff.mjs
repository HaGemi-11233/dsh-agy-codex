import { handoffBrief } from './handoff-brief.mjs';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { discoverCdpTarget } from './cdp-discovery.mjs';
import { getCliSessionDetail, linkCliHandoff } from './cli-sessions.mjs';
import { createEmptyHandoffConversation, reconcileUncertainConversation } from './conversation-service.mjs';

const binding = '__bridgeQuickHandoff';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const awaiting = new Map();
export async function quickHandoff(id, deps = {}) {
  if (!uuid.test(id)) return { error: '请先打开要续接的会话。' };
  if (awaiting.has(id)) return awaiting.get(id);
  const promise = (async () => {
    const detail = await (deps.detail || getCliSessionDetail)({
      conversationId: id, maxSteps: 50, warmProvider: async () => ({ warmIds: new Set(), channels: {} }),
    }).catch(() => null);
    const draft = handoffBrief(id, detail?.conversationId === id ? detail.quoteSummaryMarkdown : '');
    let result = await (deps.create || createEmptyHandoffConversation)({
      sourceConversationId: id, requireIdleSource: true, title: '续接 · ' + id.slice(0, 8) + ' · ' + Date.now(),
    });
    if (result?.status === 'create_uncertain') {
      result = await (deps.reconcile || reconcileUncertainConversation)(result);
      if (!result?.ok) return { error: '创建结果待确认，请先查看会话列表，避免重复创建。', uncertain: true };
    }
    const target = result?.targetConversationId;
    if (!result?.ok || !result.verified || target === id || !uuid.test(target)) {
      return { error: result?.errorCode === 'SOURCE_NOT_IDLE' ? '原会话尚未空闲，请稍后再试。' :
        '未能核实新会话。请在 Bridge 会话中查看，或复制续接草稿。', uncertain: !!target };
    }
    try { await (deps.link || linkCliHandoff)(id, target); } catch { /* never create again on link failure */ }
    return { target, draft };
  })();
  awaiting.set(id, promise);
  try {
    const reply = await promise;
    if (reply.uncertain || reply.target) {
      const timer = setTimeout(() => awaiting.delete(id), reply.uncertain ? 120000 : 30000);
      timer.unref?.();
    } else awaiting.delete(id);
    return reply;
  } catch {
    awaiting.delete(id);
    return { error: '换窗未确认，请先查看会话列表。' };
  }
}

// Executed only in a named isolated world on the verified main frame.
function install(Capsule, send) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin) || !/Antigravity/i.test(document.title)) return false;
  window.__dshBridgeCapsuleRuntime?.stop();
  const valid = id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id || '');
  function current() {
    const route = /^\/c\/([^/]+)\/?$/.exec(location.pathname)?.[1];
    const selected = [...document.querySelectorAll('[data-cascade-id][data-selected="true"]')];
    const id = selected.length === 1 ? selected[0].dataset.cascadeId : '';
    if (selected.length > 1 || (route && id && route !== id)) return '';
    return valid(route || id) ? route || id : '';
  }
  function input() {
    const nodes = document.querySelectorAll('[data-testid="agent-input-box"] [data-lexical-editor="true"],[data-agy-composer-input]');
    return nodes.length === 1 ? nodes[0] : null;
  }
  let pending = '', busy = false;
  function clean() {
    const el = input();
    return !!el && !runtime._imeComposing && !(el.value || el.textContent || '').trim() &&
      !el.querySelector('img,[contenteditable="false"]') && !el.disabled && !el.readOnly;
  }
  const runtime = new Capsule({
    sceneLabel: '换窗', iconGlyph: '↗', statusLabel: '续接', getComposerInput: input, getActiveSessionId: current,
    onActivate(event) {
      if (!event.isTrusted || busy) return;
      const id = current();
      if (!id) return notice('请先打开一个 AGY 会话。');
      if (!clean()) return notice('请先处理当前草稿，避免丢失输入。');
      busy = true;
      pending = id;
      runtime.setStatus('准备中…');
      send(id);
    },
  });
  function notice(message, next) {
    const dialog = document.createElement('dialog');
    dialog.style.cssText = 'max-width:min(420px,85vw);padding:20px;border-radius:14px;color:CanvasText;background:Canvas;border:1px solid #8886;font:14px/1.6 system-ui';
    const p = document.createElement('p');
    p.textContent = message;
    dialog.append(p);
    if (next) {
      const area = document.createElement('textarea');
      area.readOnly = true;
      area.value = next.draft;
      area.style.cssText = 'display:block;width:100%;height:150px;margin-bottom:12px';
      const copy = document.createElement('button');
      copy.textContent = '复制草稿';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(area.value); copy.textContent = '已复制'; }
        catch { area.select(); copy.textContent = '已选中，请手动复制'; }
      };
      const link = document.createElement('a');
      link.href = '/c/' + next.target;
      link.textContent = '打开新会话';
      link.style.margin = '0 14px';
      dialog.append(area, copy, link);
    }
    const close = document.createElement('button');
    close.textContent = '关闭';
    close.onclick = () => dialog.close();
    dialog.append(close);
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }
  window.__bridgeHandoffResult = async (source, reply) => {
    if (!busy || pending !== source) return;
    try {
      if (!valid(reply?.target) || reply.target === source) return notice(reply?.error || '未能换窗。');
      const manual = () => notice('新会话已创建。请复制草稿后打开，确认后再发送。', reply);
      if (current() !== source || !clean()) return manual();
      const find = id => document.querySelector('a[href="/c/' + id + '"]');
      const old = input();
      let opened = false;
      for (let i = 0; i < 45; i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        const active = current();
        if (active === reply.target) {
          const next = input();
          // Wait for the old composer to unmount or an exact editor association.
          if (!next || (next === old && !next.closest('[data-cascade-id="' + reply.target + '"]'))) continue;
          if (!clean()) return manual();
          next.focus();
          if (!clean() || current() !== reply.target || document.activeElement !== next) return manual();
          document.execCommand('insertText', false, reply.draft);
          await new Promise(resolve => requestAnimationFrame(resolve));
          const actual = next.value || next.innerText || next.textContent;
          if (current() !== reply.target || !actual?.includes(source)) return manual();
          return;
        }
        if (active && active !== source) return manual();
        if (active === source && !opened && find(reply.target)) {
          if (!clean()) return manual();
          opened = true;
          find(reply.target).click();
        }
      }
      manual();
    } finally {
      busy = false;
      pending = '';
      runtime.setStatus('续接');
    }
  };
  runtime.start();
  return true;
}

export function capsuleScript() {
  const source = readFileSync(new URL('./bridge-capsule.mjs', import.meta.url), 'utf8')
    .replace(/^export default .*$/gm, '').replace(/^export /gm, '');
  return '(() => {\n' + source + '\nreturn (' + install.toString() + ')(BridgeCapsuleRuntime, window.' + binding + '); })()';
}

// Use only the verified, unique page discovered through DevToolsActivePort.
export async function connectComposerPage(discovery) {
  if (!discovery?.matched || !discovery.verified || typeof WebSocket !== 'function') return null;
  const url = new URL(discovery.target.webSocketDebuggerUrl);
  url.hostname = '127.0.0.1';
  const socket = new WebSocket(url);
  const client = new EventEmitter();
  client.targetId = discovery.target.id;
  const pending = new Map();
  let closed = false;
  let seq = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) request.reject(new Error('CDP_DISCONNECTED'));
    pending.clear();
    if (socket.readyState < WebSocket.CLOSING) socket.close();
    client.emit('disconnected');
  };
  client.close = close;
  socket.addEventListener('close', close);
  socket.addEventListener('error', close);
  socket.addEventListener('message', ({ data }) => {
    let packet;
    try { packet = JSON.parse(data); } catch { return; }
    if (!packet || typeof packet !== 'object') return;
    if (typeof packet.method === 'string' && packet.method.startsWith('Runtime.')) {
      client.emit(packet.method, packet.params);
      return;
    }
    const request = pending.get(packet.id);
    if (!request) return;
    if (packet.error) request.reject(new Error('CDP_COMMAND_FAILED'));
    else request.resolve(packet.result);
  });
  const invoke = async (id, start) => {
    const timer = setTimeout(close, 800);
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        start(resolve);
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
  await invoke(0, (resolve) => socket.addEventListener('open', () => resolve(), { once: true }));
  client.send = (method, params) => {
    if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP_DISCONNECTED'));
    const id = ++seq;
    return invoke(id, () => socket.send(JSON.stringify({ id, method, params })));
  };
  return client;
}

async function attachHandoff(discover, connect, onLost) {
  const discovery = await discover({ force: true, timeoutMs: 700 });
  if (!discovery?.matched || !discovery.verified) return null;
  const page = await connect(discovery);
  if (!page) return null;
  let stale = false;
  const lost = () => {
    if (stale) return;
    stale = true;
    page.close();
    onLost(page);
  };
  page.once('disconnected', lost);
  try {
    const { frameTree } = await page.send('Page.getFrameTree', {});
    const { executionContextId } = await page.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id, worldName: 'bridge-quick-handoff',
    });
    if (!executionContextId) throw new Error('No isolated world');
    page.on('Runtime.executionContextDestroyed', event => {
      if (event.executionContextId === executionContextId) lost();
    });
    page.on('Runtime.executionContextsCleared', lost);
    const evaluate = expression => page.send('Runtime.evaluate', { contextId: executionContextId, expression, returnByValue: true });
    await page.send('Runtime.enable', {});
    await page.send('Runtime.addBinding', { name: binding, executionContextId });
    page.on('Runtime.bindingCalled', async event => {
      if (stale || event.executionContextId !== executionContextId || event.name !== binding || !uuid.test(event.payload)) return;
      const reply = await quickHandoff(event.payload);
      await evaluate('window.__bridgeHandoffResult(' + JSON.stringify(event.payload) + ',' + JSON.stringify(reply) + ')').catch(() => {});
    });
    const result = await evaluate(capsuleScript());
    if (stale || result?.result?.value !== true) throw new Error('Unsupported editor');
    return { page, evaluate, get stale() { return stale; } };
  } catch {
    lost();
    return null;
  }
}

// The desktop can expose its main frame after the sidecar starts.
export function createHandoffMonitor({
  discover = discoverCdpTarget, connect = connectComposerPage, schedule = setTimeout,
} = {}) {
  let active, pending, timer, retry = 0, stopped = false;
  const delays = [400, 800, 1500, 3000, 5000, 8000, 12000];
  function retryLater() {
    if (stopped || timer || retry >= delays.length) return;
    timer = schedule(() => { timer = null; return start(); }, delays[retry++]);
    timer.unref?.();
  }
  function disconnected(page) {
    if (active?.page !== page) return;
    active = null;
    retryLater();
  }
  function start() {
    if (stopped || pending || active || timer) return pending;
    pending = attachHandoff(discover, connect, disconnected).catch(() => null).then(result => {
      pending = null;
      if (stopped) return detach(result);
      if (!result || result.stale) return retryLater();
      active = result;
      retry = 0;
    });
    return pending;
  }
  async function mounted() {
    const proof = await active?.evaluate('!!document.querySelector("[data-dsh-bridge-capsule]")').catch(() => null);
    return proof?.result?.value === true;
  }
  async function detach(target) {
    if (!target || target.stale) return;
    try {
      await target.evaluate('window.__dshBridgeCapsuleRuntime?.stop(); delete window.__bridgeHandoffResult; true');
    } catch { /* the editor may be gone */ }
    target.page.close();
  }
  async function stop() {
    stopped = true;
    clearTimeout(timer);
    await pending;
    const target = active;
    active = null;
    await detach(target);
  }
  return { start, mounted, stop };
}

// The MCP and the desktop sidecar run in separate processes.
export async function quickHandoffMounted() {
  let page;
  try {
    page = await connectComposerPage(await discoverCdpTarget());
    const proof = await page?.send('Runtime.evaluate', {
      expression: '!!document.querySelector(".agy-composer-footer [data-dsh-bridge-capsule]")?.getClientRects().length',
      returnByValue: true,
    });
    return proof?.result?.value === true;
  } catch { return false; } finally { page?.close(); }
}
