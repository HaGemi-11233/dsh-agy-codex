/**
 * 宿主适配层（向后兼容的 IDE 扩展微开口）。
 *
 * 同一份 CLI 会话 UI 要跑在两种宿主里：
 *   1. 原生 MCP App 宿主（DSH / Claude Desktop 等）：包一层 `@modelcontextprotocol/ext-apps` 的
 *      `App` 实例，行为与改造前完全一致（`isVsCode === false`）。
 *   2. VS Code Webview（平级 `dsh-agy-bridge-ide` 伴生扩展）：`window.acquireVsCodeApi()` 仍是唯一
 *      官方通道，这里用 `postMessage` + `requestId` Promise 匹配做 RPC，并把宿主主动推送的
 *      `radar_update` 事件分发成 `onRadarUpdate(cb)` 回调。
 *
 * 设计约束：本模块顶层不触碰 `window` / `document`，也不静态依赖 `node_modules`（`AppClass`
 * 由打包入口 `main.mjs` 注入），因此可在无 `npm install` 的零依赖 Node 单测里直接导入验证；
 * 也不做任何「模板 / 弹窗」式 UI 决策，只负责协议搬运。
 */

/** 无外部依赖（如零依赖单测）时的轻量兜底实现，仅保留与 ext-apps `App` 对齐的最小接口。 */
class FallbackMcpApp {
  constructor(info = {}, options = {}) {
    this.info = info;
    this.options = options;
    this.ontoolinput = null;
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
  }

  connect() {
    return Promise.resolve();
  }

  getHostCapabilities() {
    return {};
  }

  getHostContext() {
    return {};
  }

  callServerTool() {
    return Promise.reject(new Error('MCP App host is not connected'));
  }

  sendMessage() {
    return Promise.reject(new Error('MCP App host is not connected'));
  }

  updateModelContext() {
    return Promise.reject(new Error('MCP App host is not connected'));
  }
}

/** Webview -> 扩展宿主：一次 RPC 请求。 */
export const RPC_REQUEST_TYPE = 'dsh-bridge/rpc';
/** 扩展宿主 -> Webview：RPC 成功结果。 */
export const RPC_RESULT_TYPE = 'dsh-bridge/rpc-result';
/** 扩展宿主 -> Webview：RPC 失败结果。 */
export const RPC_ERROR_TYPE = 'dsh-bridge/rpc-error';
/** 扩展宿主 -> Webview：主动推送（目前只有 radar_update）。 */
export const EVENT_TYPE = 'dsh-bridge/event';
/** 常驻预警事件名。 */
export const RADAR_EVENT = 'radar_update';

const DEFAULT_RPC_TIMEOUT_MS = 30_000;

/** 只在 Node 下存在 `unref`；浏览器里 setTimeout 返回数字。 */
function unrefTimer(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

/**
 * VS Code Webview 宿主适配器。
 *
 * 协议（双端都可只实现自己关心的一半，未知字段一律忽略）：
 *   请求: { type: 'dsh-bridge/rpc', requestId, method, params }
 *   响应: { type: 'dsh-bridge/rpc-result', requestId, ok: true, result }
 *       或 { type: 'dsh-bridge/rpc-error', requestId, ok: false, error: { code, message } }
 *   推送: { type: 'dsh-bridge/event', event: 'radar_update', payload }
 */
export class VsCodeHostAdapter {
  constructor({ name = '', version = '' } = {}) {
    this.isVsCode = true;
    this.name = String(name || '');
    this.version = String(version || '');
    this._api = null;
    this._seq = 0;
    this._pending = new Map();
    this._listening = false;
    this._connected = false;
    this._capabilities = null;
    this._context = null;
    this._radarListeners = new Set();
    this._handlers = { toolinput: null, toolresult: null, hostcontextchanged: null };
    this._onWindowMessage = null;
  }

  /** 延迟到第一次真正需要时才 acquire（同一 webview 只允许调用一次）。 */
  get vscodeApi() {
    if (!this._api) this._api = window.acquireVsCodeApi();
    return this._api;
  }

  _post(message) {
    this.vscodeApi.postMessage(message);
  }

  _listen() {
    if (this._listening) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    this._onWindowMessage = (event) => this._handleMessage(event && event.data);
    window.addEventListener('message', this._onWindowMessage);
    this._listening = true;
  }

  /** 供测试与卸载清理用：摘掉 window 监听并让所有挂起请求立即失败。 */
  dispose() {
    if (this._listening && this._onWindowMessage && typeof window !== 'undefined') {
      try {
        window.removeEventListener('message', this._onWindowMessage);
      } catch {
        /* 宿主窗口已销毁时忽略 */
      }
    }
    this._listening = false;
    this._onWindowMessage = null;
    for (const [requestId, pending] of this._pending) {
      clearTimeout(pending.timer);
      this._pending.delete(requestId);
      const err = new Error(`request ${pending.method} cancelled`);
      err.code = 'HOST_RPC_CANCELLED';
      pending.reject(err);
    }
  }

  /**
   * 发一次 RPC 并等宿主按 `requestId` 回应。
   * 超时/被卸载都会 reject（调用方自行决定是否降级），绝不无限挂起。
   */
  request(method, params = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}) {
    const requestId = `req-${(this._seq += 1)}`;
    const message = { type: RPC_REQUEST_TYPE, requestId, method, params };
    const waitMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_RPC_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = unrefTimer(
        setTimeout(() => {
          if (!this._pending.has(requestId)) return;
          this._pending.delete(requestId);
          const err = new Error(`VS Code 宿主未响应 ${method}（${waitMs}ms）`);
          err.code = 'HOST_RPC_TIMEOUT';
          reject(err);
        }, waitMs),
      );
      this._pending.set(requestId, { resolve, reject, timer, method });
      try {
        this._post(message);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(requestId);
        reject(err);
      }
    });
  }

  _handleMessage(data) {
    if (!data || typeof data !== 'object') return;

    // 1) RPC 响应：只认自己发出过的 requestId（避免同页面多实例串包）。
    if (typeof data.requestId === 'string' && this._pending.has(data.requestId)) {
      const pending = this._pending.get(data.requestId);
      this._pending.delete(data.requestId);
      clearTimeout(pending.timer);
      const failed =
        data.type === RPC_ERROR_TYPE || data.ok === false || (data.error !== undefined && data.error !== null);
      if (failed) {
        const err = new Error(String(data.error?.message || data.error || 'HOST_RPC_ERROR'));
        err.code = String(data.error?.code || 'HOST_RPC_ERROR');
        err.details = data.error;
        pending.reject(err);
      } else {
        pending.resolve(data.result ?? data.response ?? null);
      }
      return;
    }

    // 2) 宿主主动推送：radar_update 只分发给订阅者，不产生任何弹窗/焦点副作用。
    if (data.type === EVENT_TYPE && String(data.event || '') === RADAR_EVENT) {
      this._dispatchRadar(data.payload ?? data.data ?? null);
      return;
    }
    if (String(data.type || '') === RADAR_EVENT) {
      this._dispatchRadar(data.payload ?? data.data ?? data.radar ?? data);
      return;
    }
    if (String(data.event || '') === RADAR_EVENT) {
      this._dispatchRadar(data.payload ?? data.data ?? data.radar ?? null);
    }
  }

  _dispatchRadar(payload) {
    for (const cb of [...this._radarListeners]) {
      try {
        cb(payload);
      } catch {
        /* 订阅者异常不能影响后续订阅者与宿主消息泵 */
      }
    }
  }

  /** 订阅常驻预警；返回取消订阅函数。 */
  onRadarUpdate(cb) {
    if (typeof cb !== 'function') return () => {};
    this._radarListeners.add(cb);
    return () => this._radarListeners.delete(cb);
  }

  // ---- 与 ext-apps App 对齐的事件入口（main.mjs 直接赋值） ----
  get ontoolinput() {
    return this._handlers.toolinput;
  }

  set ontoolinput(fn) {
    this._handlers.toolinput = typeof fn === 'function' ? fn : null;
  }

  get ontoolresult() {
    return this._handlers.toolresult;
  }

  set ontoolresult(fn) {
    this._handlers.toolresult = typeof fn === 'function' ? fn : null;
  }

  get onhostcontextchanged() {
    return this._handlers.hostcontextchanged;
  }

  set onhostcontextchanged(fn) {
    this._handlers.hostcontextchanged = typeof fn === 'function' ? fn : null;
  }

  /** 握手：挂监听 -> 取宿主能力与上下文（取不到就降级成空对象，不阻塞 UI 首帧）。 */
  async connect() {
    this._listen();
    if (this._connected) return this;
    this._connected = true;
    const [caps, ctx] = await Promise.all([
      this.request('getHostCapabilities', {}).catch(() => ({})),
      this.request('getHostContext', {}).catch(() => ({})),
    ]);
    this._capabilities = caps && typeof caps === 'object' ? caps : {};
    this._context = ctx && typeof ctx === 'object' ? ctx : {};
    return this;
  }

  getHostCapabilities() {
    return this._capabilities || null;
  }

  getHostContext() {
    return this._context || null;
  }

  // ---- 与 ext-apps App 对齐的业务方法 ----
  callServerTool(input, options) {
    return this.request('callServerTool', input, options);
  }

  sendMessage(message, options) {
    return this.request('sendMessage', message, options);
  }

  updateModelContext(context, options) {
    return this.request('updateModelContext', context, options);
  }

  /**
   * 通知扩展宿主执行一个 IDE 侧动作（打开 Diff / 导出账单 / 派给 DSH / 生成快照）。
   * 单向通知语义：投递即返回，不等宿主 ack，避免按钮卡在 pending 上。
   */
  postAction(action, payload = {}) {
    const requestId = `act-${(this._seq += 1)}`;
    try {
      this._post({ type: RPC_REQUEST_TYPE, requestId, method: 'postAction', params: { action, payload } });
    } catch (err) {
      return Promise.resolve({ ok: false, action, error: err?.message || String(err) });
    }
    return Promise.resolve({ ok: true, action, requestId });
  }
}

/** 原生 MCP App 宿主适配器：逐字转发到 ext-apps 的 `App`，行为与改造前一致。 */
export class McpAppHostAdapter {
  constructor({ name = '', version = '', AppClass = FallbackMcpApp } = {}) {
    this.isVsCode = false;
    this.name = String(name || '');
    this.version = String(version || '');
    const Ctor = typeof AppClass === 'function' ? AppClass : FallbackMcpApp;
    this.app = new Ctor({ name: this.name, version: this.version }, {});
    this.raw = this.app;
    this._radarListeners = new Set();
  }

  get ontoolinput() {
    return this.app.ontoolinput;
  }

  set ontoolinput(fn) {
    this.app.ontoolinput = fn;
  }

  get ontoolresult() {
    return this.app.ontoolresult;
  }

  set ontoolresult(fn) {
    this.app.ontoolresult = fn;
  }

  get onhostcontextchanged() {
    return this.app.onhostcontextchanged;
  }

  set onhostcontextchanged(fn) {
    this.app.onhostcontextchanged = fn;
  }

  connect() {
    return this.app.connect();
  }

  getHostCapabilities() {
    return this.app.getHostCapabilities();
  }

  getHostContext() {
    return this.app.getHostContext();
  }

  callServerTool(input, options) {
    return this.app.callServerTool(input, options);
  }

  sendMessage(message, options) {
    return this.app.sendMessage(message, options);
  }

  updateModelContext(context, options) {
    return this.app.updateModelContext(context, options);
  }

  /** 原生宿主没有 IDE 动作通道：明确返回不支持，UI 侧按 isVsCode 决定是否挂按钮。 */
  postAction(action) {
    return Promise.resolve({ ok: false, action, reason: 'host-unsupported' });
  }

  onRadarUpdate(cb) {
    if (typeof cb !== 'function') return () => {};
    this._radarListeners.add(cb);
    return () => this._radarListeners.delete(cb);
  }

  /** 原生宿主若将来也推 radar_update，直接走这里分发。 */
  dispatchRadarUpdate(payload) {
    for (const cb of [...this._radarListeners]) {
      try {
        cb(payload);
      } catch {
        /* 单个订阅者异常不影响其它订阅者 */
      }
    }
  }
}

/**
 * 创建宿主适配器：有 VS Code API 就是 Webview 宿主，否则保持原生 MCP App 行为。
 * @param {{ name?: string, version?: string, AppClass?: any }} [options]
 * @returns {VsCodeHostAdapter | McpAppHostAdapter}
 */
export function createHostAdapter({ name = 'CLI 会话 (DSH)', version = '0.2.3', AppClass } = {}) {
  const hasVsCodeApi = typeof window !== 'undefined' && typeof window.acquireVsCodeApi === 'function';
  return hasVsCodeApi
    ? new VsCodeHostAdapter({ name, version })
    : new McpAppHostAdapter({ name, version, AppClass });
}
