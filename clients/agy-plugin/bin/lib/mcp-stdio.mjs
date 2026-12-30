#!/usr/bin/env node
/**
 * 极简 MCP stdio 传输层（0 外部依赖）。
 *
 * 同时兼容两种帧格式，按第一条请求自动判定回包格式：
 *   - NDJSON：一行一个 JSON 对象（AGY 桌面端、多数本地 MCP 客户端）；
 *   - Content-Length：`Content-Length: N\r\n\r\n<N 字节 JSON>`（LSP 风格客户端与部分测试夹具）。
 *
 * 为什么自己写而不用 readline：Content-Length 帧里的 JSON 可能跨多个 chunk，
 * 也可能不含换行，readline 会把一个帧劈成多行、或把两帧粘成一行。这里直接在
 * Buffer 上按字节切分，长度按字节而非字符计算（`Content-Length` 的语义就是字节）。
 */

/** 按字节查找分隔符。 */
function indexOfBytes(buffer, needle) {
  return buffer.indexOf(needle);
}

/** 去掉帧之间的空白（CR/LF/TAB/空格），返回新起点。 */
function skipLeadingWhitespace(buffer) {
  let start = 0;
  while (start < buffer.length) {
    const byte = buffer[start];
    if (byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09) start += 1;
    else break;
  }
  return start;
}

/**
 * 启动 MCP stdio 服务器。
 *
 * @param {{
 *   name?: string,
 *   version?: string,
 *   tools?: Array<Record<string, unknown>>,
 *   resources?: Array<Record<string, unknown>>,
 *   resourceTemplates?: Array<Record<string, unknown>>,
 *   listResources?: () => unknown,
 *   onReadResource?: (uri: string) => Promise<unknown> | unknown,
 *   onToolCall?: (name: string, args: Record<string, unknown>) => Promise<unknown> | unknown,
 * }} [config]
 */
export function startMcpStdioServer(config = {}) {
  const {
    name = 'mcp-stdio-server',
    version = '0.0.0',
    tools = [],
    resources = [],
    resourceTemplates = [],
    listResources,
    onReadResource,
    onToolCall,
  } = config && typeof config === 'object' ? config : {};

  const toolMap = new Map((Array.isArray(tools) ? tools : []).map((tool) => [tool.name, tool]));
  const hasResources = Boolean(
    (Array.isArray(resources) && resources.length > 0) ||
      (Array.isArray(resourceTemplates) && resourceTemplates.length > 0) ||
      typeof listResources === 'function' ||
      typeof onReadResource === 'function',
  );

  /** 回包格式：跟随最近一条请求的帧格式，默认 NDJSON。 */
  let framing = 'ndjson';

  /**
   * 正在执行的 tools/call 请求：JSON-RPC id -> AbortController。
   * 宿主发送 `notifications/cancelled` 时只中止对应请求的本机 HTTP/等待，
   * 不会向桥发任何业务取消请求。
   */
  const activeCalls = new Map();

  function abortActiveCall(requestId) {
    if (requestId === undefined || requestId === null) return false;
    const controller = activeCalls.get(requestId);
    if (!controller) return false;
    activeCalls.delete(requestId);
    try {
      controller.abort();
    } catch {
      /* already aborted */
    }
    return true;
  }

  function log(...args) {
    try {
      process.stderr.write(`[${name}] ${args.map((value) => String(value)).join(' ')}\n`);
    } catch {
      /* stderr 写失败不影响协议 */
    }
  }

  function write(payload) {
    const json = JSON.stringify(payload);
    try {
      if (framing === 'content-length') {
        const body = Buffer.from(json, 'utf8');
        process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
        process.stdout.write(body);
      } else {
        process.stdout.write(`${json}\n`);
      }
    } catch (error) {
      log('stdout write failed:', error?.message || error);
    }
  }

  const replyOk = (id, result) => write({ jsonrpc: '2.0', id, result });
  const replyErr = (id, code, message, data) =>
    write({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

  async function dispatch(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return replyErr(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    // 请求级取消：通知本身永不回包，只中止对应 in-flight 调用。
    if (method === 'notifications/cancelled') {
      abortActiveCall(params?.requestId);
      return undefined;
    }

    try {
      switch (method) {
        case 'initialize': {
          const protocolVersion =
            typeof params?.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : '2025-03-26';
          log('initialize from', params?.clientInfo?.name || 'unknown', 'protocolVersion=', protocolVersion);
          return replyOk(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              ...(hasResources ? { resources: { subscribe: false, listChanged: false } } : {}),
            },
            serverInfo: { name, version },
          });
        }
        case 'notifications/initialized':
        case 'initialized':
          return undefined;
        case 'ping':
          return replyOk(id, {});
        case 'tools/list':
          return replyOk(id, { tools: Array.isArray(tools) ? tools : [] });
        case 'tools/call': {
          const toolName = params?.name;
          const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          if (!toolMap.has(toolName)) {
            return replyErr(id, -32602, `Unknown tool: ${toolName}`);
          }
          const controller = new AbortController();
          activeCalls.set(id, controller);
          let result;
          try {
            result = await onToolCall(toolName, args, {
              requestId: id,
              signal: controller.signal,
            });
          } catch (error) {
            if (controller.signal.aborted) return undefined;
            return replyOk(id, {
              content: [{ type: 'text', text: `Tool error: ${error?.message || String(error)}` }],
              isError: true,
            });
          } finally {
            if (activeCalls.get(id) === controller) activeCalls.delete(id);
          }
          // 被宿主取消的请求已清理资源，绝不再回发正常响应。
          if (controller.signal.aborted) return undefined;
          // 已经构造好 content 的结果（含结构化错误）原样返回，保留 isError。
          if (result && Array.isArray(result.content)) return replyOk(id, result);
          const isError = result?.isError === true || result?.ok === false;
          const text = typeof result === 'string' ? result : JSON.stringify(result);
          return replyOk(id, {
            content: [{ type: 'text', text }],
            ...(result && typeof result === 'object' ? { structuredContent: result } : {}),
            ...(isError ? { isError: true } : {}),
          });
        }
        case 'resources/list': {
          if (!hasResources) return replyOk(id, { resources: [] });
          const list = typeof listResources === 'function' ? await listResources() : resources;
          return replyOk(id, { resources: Array.isArray(list) ? list : [] });
        }
        case 'resources/templates/list':
          return replyOk(id, {
            resourceTemplates: Array.isArray(resourceTemplates) ? resourceTemplates : [],
          });
        case 'resources/read': {
          const uri = typeof params?.uri === 'string' ? params.uri.trim() : '';
          if (!uri) return replyErr(id, -32602, 'Resource uri is required');
          if (typeof onReadResource !== 'function') {
            return replyErr(id, -32002, `Resource not found: ${uri}`);
          }
          const found = await onReadResource(uri);
          if (!found || !Array.isArray(found.contents) || found.contents.length === 0) {
            return replyErr(id, -32002, `Resource not found: ${uri}`);
          }
          return replyOk(id, found);
        }
        case 'shutdown':
          for (const controller of activeCalls.values()) {
            try {
              controller.abort();
            } catch {
              /* already aborted */
            }
          }
          activeCalls.clear();
          if (!isNotification) replyOk(id, {});
          process.exit(0);
          return undefined;
        case 'exit':
          process.exit(0);
          return undefined;
        default:
          if (isNotification) return undefined;
          return replyErr(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      log('dispatch error:', error?.message || error);
      if (!isNotification) replyErr(id, -32603, `Internal error: ${error?.message || String(error)}`);
      return undefined;
    }
  }

  /**
   * 从缓冲区里切出所有完整帧。
   * @param {Buffer} buffer
   * @returns {{ frames: string[], rest: Buffer }}
   */
  function extractFrames(buffer) {
    let rest = buffer;
    const frames = [];

    for (;;) {
      const start = skipLeadingWhitespace(rest);
      if (start > 0) rest = rest.subarray(start);
      if (rest.length === 0) break;

      // 只看开头 15 字节判断是不是 Content-Length 头（"Content-Length:" 恰好 15 字节）。
      const head = rest.subarray(0, 15).toString('latin1');
      if (/^content-length\s*:/i.test(head)) {
        const crlfEnd = indexOfBytes(rest, Buffer.from('\r\n\r\n', 'latin1'));
        const lfEnd = crlfEnd === -1 ? indexOfBytes(rest, Buffer.from('\n\n', 'latin1')) : -1;
        const headerEnd = crlfEnd !== -1 ? crlfEnd : lfEnd;
        if (headerEnd === -1) break; // 头还没收全
        const separatorLength = crlfEnd !== -1 ? 4 : 2;

        const headerText = rest.subarray(0, headerEnd).toString('latin1');
        const match = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (!match) {
          // 头是坏的：丢掉整块，避免死循环。
          log('dropping malformed header block');
          rest = rest.subarray(headerEnd + separatorLength);
          continue;
        }

        const bodyStart = headerEnd + separatorLength;
        const declaredLength = Number(match[1]);
        if (rest.length < bodyStart + declaredLength) break; // body 还没收全

        frames.push(rest.subarray(bodyStart, bodyStart + declaredLength).toString('utf8'));
        rest = rest.subarray(bodyStart + declaredLength);
        framing = 'content-length';
        continue;
      }

      const newline = rest.indexOf(0x0a);
      if (newline === -1) break; // 该行还没收全
      const line = rest.subarray(0, newline).toString('utf8').trim();
      rest = rest.subarray(newline + 1);
      if (line !== '') {
        frames.push(line);
        framing = 'ndjson';
      }
    }

    return { frames, rest };
  }

  let buffer = Buffer.alloc(0);

  process.stdin.on('data', (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    const { frames, rest } = extractFrames(buffer);
    buffer = rest;
    for (const frame of frames) {
      let message;
      try {
        message = JSON.parse(frame);
      } catch {
        replyErr(null, -32700, 'Parse error');
        continue;
      }
      if (Array.isArray(message)) {
        replyErr(null, -32600, 'Batch requests are not supported');
        continue;
      }
      void dispatch(message);
    }
  });

  process.stdin.on('error', (error) => log('stdin error:', error?.message || error));
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('close', () => process.exit(0));
  process.stdin.resume();

  process.on('uncaughtException', (error) => log('uncaughtException:', error?.stack || String(error)));
  process.on('unhandledRejection', (error) => log('unhandledRejection:', error?.stack || String(error)));

  /** 仅供测试注入 stdin 用。 */
  return { name, tools: Array.from(toolMap.keys()), assertFraming: () => framing };
}
