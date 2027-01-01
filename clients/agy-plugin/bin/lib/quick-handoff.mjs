import { handoffBrief } from './handoff-brief.mjs';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { discoverCdpTarget } from './cdp-discovery.mjs';
import { linkCliHandoff, waitingForUserCheck } from './cli-sessions.mjs';
import { callBridge } from './bridge-client.mjs';
import { createEmptyHandoffConversation, reconcileUncertainConversation } from './conversation-service.mjs';

const binding = '__bridgeQuickHandoff';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const awaiting = new Map();
async function within(read, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise(resolve => { timer = setTimeout(resolve, ms); }),
    ]);
  } catch { return null; } finally { clearTimeout(timer); }
}

export async function quickHandoff(id, deps = {}) {
  if (!uuid.test(id)) return { error: '这里是新会话，暂时没有内容可交接。' };
  if (awaiting.has(id)) return awaiting.get(id);
  const promise = (async () => {
    const waiting = await within(() => (deps.waiting || waitingForUserCheck)(id), 150);
    const prepared = { draft: handoffBrief(id, waiting), waiting: waiting === true };
    if (deps.onDraft) await within(() => deps.onDraft(prepared), 600);
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const date = pad(now.getMonth()+1) + '-' + pad(now.getDate()) + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
    try {
      let result = await (deps.create || createEmptyHandoffConversation)({
        sourceConversationId: id, requireIdleSource: true, title: '继续 · ' + date + ' · ' + id.slice(0, 5),
        signal: AbortSignal.timeout(8500), timeoutMs: 3500,
      });
      if (result?.status === 'create_uncertain') {
        result = await within(() => (deps.reconcile || reconcileUncertainConversation)({ ...result, timeoutMs: 1600 }), 1800);
        if (!result?.ok || !result.verified) return { ...prepared, error: '新会话可能已创建，暂不重复创建。', uncertain: true };
      }
      const target = result?.targetConversationId;
      if (!result?.ok || !result.verified || target === id || !uuid.test(target)) {
        const errors = {
          SOURCE_NOT_IDLE: '原会话还在运行，请等它结束后再开新对话。',
          SOURCE_READ_FAILED: '暂时读不到原会话，请稍后重试。',
          SOURCE_METADATA_MISSING: '无法确定当前工作区，已留在原会话。',
          WORKSPACE_PROJECT_MISMATCH: '当前工作区已变化，已留在原对话。',
          TARGET_METADATA_MISMATCH: '新会话的工作区不匹配，已留在原会话。',
          TARGET_VERIFICATION_FAILED: '新会话已创建，暂时无法确认工作区。',
          UNEXPECTED_NON_IDLE_NEW_SESSION: '新会话已在运行，未写入草稿。',
        };
        return { ...prepared, error: errors[result?.errorCode] || '创建新会话失败，已留在原会话。', uncertain: !!target };
      }
      await within(() => (deps.link || linkCliHandoff)(id, target), 450);
      return { ...prepared, target };
    } catch {
      return { ...prepared, error: '创建状态暂时不明，已停止重复请求。', uncertain: true };
    }
  })();
  awaiting.set(id, promise);
  const reply = await promise;
  if (reply.uncertain || reply.target) {
    const timer = setTimeout(() => awaiting.delete(id), reply.uncertain ? 120000 : 30000);
    timer.unref?.();
  } else awaiting.delete(id);
  return reply;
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
  const marker = 'bridge.pendingHandoff';
  let pending, toast, dismiss;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function textOf(el) { return el ? el.value ?? el.innerText ?? el.textContent ?? '' : ''; }
  function usable(el) {
    return !!el && !runtime._imeComposing && !el.disabled && !el.readOnly &&
      !el.querySelector('img,[contenteditable="false"]');
  }
  function clean() { const el = input(); return usable(el) && !textOf(el).trim(); }
  function sameSource(state) {
    const el = input();
    return current() === state.id && usable(el) && textOf(el) === state.before;
  }
  function removeNotice() {
    clearTimeout(dismiss);
    toast?.remove();
    toast = null;
  }
  function notice(message, actions = [], duration = 3300) {
    removeNotice();
    const box = toast = document.createElement('div');
    box.setAttribute('data-bridge-handoff-notice', '');
    box.setAttribute('role','status');
    box.setAttribute('aria-live','polite');
    const footer = document.querySelector('.agy-composer-footer')?.getBoundingClientRect();
    const el = input();
    const top = (el?.closest('[data-testid="agent-input-box"]') || el)?.getBoundingClientRect().top;
    const anchor = top > 100 ? top : footer?.top || innerHeight;
    const bottom = Math.min(innerHeight - 100, Math.max(16, innerHeight - anchor + 10));
    const center = footer ? footer.left + footer.width / 2 : innerWidth / 2;
    const left = Math.max(12,Math.min(innerWidth - 12 - Math.min(420,innerWidth - 24), center - 210));
    box.style.cssText = 'position:fixed;z-index:2147483647;display:flex;align-items:center;gap:10px;padding:11px 14px;box-sizing:border-box;border:1px solid #ffffff25;border-radius:13px;background:#27282c;color:#fafafa;box-shadow:0 6px 22px #0003;font:14px/1.5 system-ui;max-width:calc(100vw - 24px);width:420px;left:'+left+'px;bottom:'+bottom+'px';
    const label = document.createElement('span');
    label.style.cssText = 'flex:1;overflow-wrap:anywhere';
    label.textContent = message;
    box.append(label);
    for (const [name, act] of [...actions, ['关闭', removeNotice]]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-label', name);
      btn.textContent = name === '关闭' ? '×' : name;
      btn.style.cssText = 'font:inherit;background:none;border:0;cursor:pointer;flex-shrink:0;padding:4px;color:#afceff';
      btn.onclick = event => { if (event.isTrusted) act(); };
      box.append(btn);
    }
    document.body.append(box);
    dismiss = setTimeout(removeNotice, duration);
    box.onpointerenter = () => clearTimeout(dismiss);
    box.onpointerleave = () => { dismiss = setTimeout(removeNotice, duration); };
  }
  function busy(value) {
    runtime.setStatus(value ? '准备中…' : '继续');
    const btn = runtime._rootElement;
    if (btn) { btn.disabled = value; btn.setAttribute('aria-busy', String(value)); }
    if (runtime._iconElement) runtime._iconElement.textContent = value ? '…' : '↗';
  }
  function finish(state) {
    if (pending !== state) return;
    clearTimeout(state.timer);
    pending = null;
    busy(false);
  }
  async function write(text) {
    try {
      if (typeof navigator.clipboard?.writeText !== 'function') return false;
      const copied = navigator.clipboard.writeText(text).then(() => true);
      return await Promise.race([copied, sleep(1000).then(() => false)]);
    } catch { return false; }
  }
  function recovery(state, message, target) {
    const actions = [];
    if (state.draft && !state.copied) actions.push(['复制交接词', async () => {
      if (await write(state.draft)) {
        state.copied = true;
        const next = valid(target) && sameSource(state) ? [['打开新会话', () => openTarget(state, target)]] : [];
        return notice('交接词已复制到剪贴板。', next);
      }
      const area = document.createElement('textarea');
      notice('请复制下方交接词。', [], 30000);
      area.readOnly = true;
      area.value = state.draft;
      area.style.cssText = 'position:absolute;left:0;top:100%;width:100%;height:100px;box-sizing:border-box;background:#27282c;color:white;padding:10px;border-radius:10px';
      toast.append(area);
      area.select();
    }]);
    if (valid(target) && sameSource(state) && (!state.before.trim() || state.copied)) actions.push(['打开新会话', () => openTarget(state, target)]);
    notice(message + (state.copied ? ' 交接词已复制到剪贴板。' : ''), actions, actions.length ? 12000 : 5100);
  }
  function start(id, before) {
    if (pending || current() !== id || !usable(input()) || textOf(input()) !== before) return;
    const state = pending = { id, before, copied: false, draft: '' };
    busy(true);
    notice('正在准备交接词…');
    state.timer = setTimeout(() => {
      if (pending !== state) return;
      finish(state);
      recovery(state, '连接超时，可以重新点击「新对话继续」。');
    }, 15000);
    try { send(id); } catch {
      finish(state);
      notice('暂时无法打开新对话，请稍后重试。');
    }
  }
  const runtime = new Capsule({
    sceneLabel: '新对话', iconGlyph: '↗', statusLabel: '继续', getComposerInput: input, getActiveSessionId: current,
    onActivate(event) {
      if (!event.isTrusted || pending) return;
      const id = current();
      if (!id || location.pathname === '/') return notice('这里是新会话，暂时没有内容可交接。');
      const el = input();
      if (!usable(el)) return notice('请先完成输入或处理附件，再开新对话。');
      const before = textOf(el);
      if (before.trim()) {
        return notice('输入框里还有草稿，将它一起带到新会话？', [['带上草稿', () => start(id, before)]], 8500);
      }
      start(id, before);
    },
  });
  window.__bridgeHandoffDraft = (source, prepared) => {
    const state = pending;
    if (!state || state.id !== source || !prepared?.draft) return;
    if (state.copying) return state.draft;
    state.draft = prepared.draft + (state.before.trim() ? '\n\n未发送的草稿：\n' + state.before : '');
    if (!sameSource(state)) return;
    state.copying = write(state.draft).then(success => {
      state.copied = success;
      if (pending === state && sameSource(state)) {
        notice(success ? '交接词已复制到剪贴板，正在打开新会话…' : '正在打开同一工作区的新会话…');
      }
    });
    return state.draft;
  };
  function markNavigation(state, target) {
    try {
      // Keep only a short-lived routing marker across a full page load.
      sessionStorage.setItem(marker, JSON.stringify({ target, copied: state.copied, time: Date.now() }));
    } catch { /* the clipboard still works without session storage */ }
  }
  function openTarget(state, target) {
    if (!sameSource(state)) return notice('已保留当前输入。请在会话列表打开刚创建的会话。');
    markNavigation(state, target);
    location.assign('/c/' + target);
  }
  async function fill(state, target, old) {
    try { sessionStorage.removeItem(marker); } catch { /* unavailable */ }
    for (let i = 0; i < 20; i++) {
      if (pending !== state) return;
      const active = current();
      if (active && active !== target) return recovery(state, '已保留当前会话。');
      const el = input();
      const selected = document.querySelector('[data-cascade-id="'+target+'"][data-selected="true"]');
      const associated = el !== old || el?.closest('[data-cascade-id="'+target+'"]') ||
        (selected && location.pathname === '/c/' + target);
      if (active === target && el && associated) {
        if (!clean()) break;
        el.focus();
        if (!clean() || current() !== target || document.activeElement !== el) break;
        document.execCommand('insertText', false, state.draft);
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (current() === target && textOf(el).includes(state.id)) {
          const hint = state.granted ? '新对话可回读原对话，确认后发送。' : '发送时会按原会话 ID 申请读取。';
          if (!state.copied) return recovery(state, '已填入新会话，剪贴板写入失败。' + hint);
          return notice('交接词已复制并填入新会话。' + hint, [], 4400);
        }
        break;
      }
      await sleep(80);
    }
    recovery(state, '新会话已打开，未改动输入框。');
  }
  window.__bridgeHandoffResult = async (source, reply) => {
    const state = pending;
    if (!state || state.id !== source) return;
    try {
      window.__bridgeHandoffDraft(source, reply);
      await state.copying;
      if (pending !== state) return;
      const target = reply?.target;
      if (!valid(target) || target === source) return recovery(state, reply?.error || '暂时无法打开新对话。');
      state.granted = reply.granted === true;
      if (!sameSource(state) || !state.draft) return recovery(state, '新会话已创建，当前输入已保留。');
      if (state.before.trim() && !state.copied) {
        return recovery(state, '新会话已创建。复制失败，已保留原草稿。', target);
      }
      const old = input();
      let clicked = false;
      for (let i = 0; i < 15; i++) {
        if (pending !== state) return;
        const active = current();
        if (active === target) return await fill(state, target, old);
        if (active && active !== source) return recovery(state, '新会话已创建，未切换当前页面。');
        if (active === source && !clicked) {
          if (!sameSource(state)) return recovery(state, '已保留刚才的输入。', target);
          const link = [...document.querySelectorAll('a[href]')].find(a =>
            a.origin === location.origin && a.pathname.replace(/\/$/,'') === '/c/' + target);
          if (link) { clicked = true; markNavigation(state, target); link.click(); }
        }
        await sleep(80);
      }
      if (current() === target) return await fill(state, target, old);
      if (sameSource(state)) {
        openTarget(state, target);
      } else recovery(state, '新会话已创建，未改动当前输入。', target);
    } catch { recovery(state,'新会话未能自动打开。', reply?.target); }
    finally { finish(state); }
  };
  window.__bridgeHandoffResume = async (source, reply) => {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(marker)); sessionStorage.removeItem(marker); } catch { return; }
    if (!saved || pending || !valid(reply?.target) || !valid(source) || saved.target !== reply.target ||
        Date.now() - saved.time > 30000 || location.pathname !== '/c/' + reply.target) return;
    const state = pending = {id:source, draft:reply.draft, copied:saved.copied, granted:reply.granted === true};
    busy(true);
    try { await fill(state,reply.target,null); } finally { finish(state); }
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

// Only the trusted desktop button reaches this path. The MCP createEmpty
// action and the copy-only panel never grant access on their own.
async function attachHandoff(discover, connect, onLost, resume, request) {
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
      // Only a draft explicitly included by the user crosses a page reload.
      // Keep the composed text in this sidecar's memory, never in web storage.
      let prepared;
      const stage = data => prepared = evaluate('window.__bridgeHandoffDraft(' +
        JSON.stringify(event.payload) + ',' + JSON.stringify(data) + ')').catch(() => null);
      const reply = await quickHandoff(event.payload, { onDraft: stage });
      if (stale) return;
      let delivered = reply;
      if (reply.target) {
        clearTimeout(resume.timer);
        const draft = (await (prepared || stage(reply)))?.result?.value;
        if (stale) return;
        const included = typeof draft === 'string' && draft.startsWith(reply.draft);
        if (included) {
          const receipt = await within(() => request('/v1/dialogue/intent-grant', {
            method: 'POST', scope: 'read', hook: true, hookChannel: true, hookSource: 'agy-handoff',
            callerSessionId: reply.target, timeoutMs: 450,
            body: { source: 'agy-handoff', callerSessionId: reply.target, targetSessionIds: [event.payload] },
          }), 500);
          if (stale) return;
          const grants = receipt?.granted ?? receipt?.grants;
          const granted = receipt?.ok === true && Array.isArray(grants) && grants.length === 1 &&
            grants[0].scope === 'dialogue-session-only' && grants[0].targetSessionId === event.payload;
          delivered = { ...reply, granted };
        }
        resume.value = [event.payload, included ? { ...delivered, draft } : delivered];
        resume.timer = setTimeout(() => { resume.value = null; }, 30000);
        resume.timer.unref?.();
      }
      await evaluate('void window.__bridgeHandoffResult(' + JSON.stringify(event.payload) +
        ',' + JSON.stringify(delivered) + ')').catch(() => {});
    });
    const result = await evaluate(capsuleScript());
    if (stale || result?.result?.value !== true) throw new Error('Unsupported editor');
    if (resume.value) {
      const [source, reply] = resume.value;
      if (frameTree.frame.url?.split(/[?#]/)[0].endsWith('/c/' + reply.target)) {
        await evaluate('void window.__bridgeHandoffResume(' + JSON.stringify(source) + ',' + JSON.stringify(reply) + ')');
        resume.value = null;
      }
    }
    return { page, evaluate, get stale() { return stale; } };
  } catch {
    lost();
    return null;
  }
}

// The desktop can expose its main frame after the sidecar starts.
export function createHandoffMonitor({
  discover = discoverCdpTarget, connect = connectComposerPage, schedule = setTimeout, request = callBridge,
} = {}) {
  const resume = {};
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
    pending = attachHandoff(discover, connect, disconnected, resume, request).catch(() => null).then(result => {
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
      await target.evaluate('window.__dshBridgeCapsuleRuntime?.stop(); delete window.__bridgeHandoffResult; delete window.__bridgeHandoffResume; delete window.__bridgeHandoffDraft; true');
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
