#!/usr/bin/env node
/**
 * MCP 薄壳入口：探测外部 agy-fast 后决定加载内置 Vendor 版还是空工具最小服务。
 */
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_AGY_FAST_VERSION, probeExternalAgyFast } from './lib/external-agy-fast.mjs';

const SERVER_NAME = 'dsh-agy-bridge-fast';

/** 生成单条 JSON-RPC/MCP 响应；通知无需响应时返回 null。 */
export function minimalMcpReply(message, state = null) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;
  const ok = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const err = (code, text) =>
    isNotification ? null : { jsonrpc: '2.0', id, error: { code, message: text } };

  switch (method) {
    case 'initialize': {
      const protocolVersion =
        typeof params?.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : '2025-03-26';
      return ok({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: BUILTIN_AGY_FAST_VERSION },
      });
    }
    case 'notifications/initialized':
    case 'initialized':
      return null;
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: [] });
    case 'tools/call': {
      const toolName = typeof params?.name === 'string' && params.name ? params.name : '(missing)';
      const reason = state?.reason || 'builtin-disabled';
      return err(
        -32602,
        `Unknown tool: ${toolName}; builtin agy-fast is disabled (${reason}) and no external tools are exposed`,
      );
    }
    case 'shutdown':
      return ok({});
    default:
      return err(-32601, `Method not found: ${method}`);
  }
}

/** 最小 MCP stdio 循环：initialize / tools/list / tools/call 等核心方法。 */
export async function runMinimalMcpStdio({ input = process.stdin, output = process.stdout, state = null } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = String(line || '').trim();
    if (!text) continue;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      continue;
    }
    if (Array.isArray(message)) {
      output.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Batch requests are not supported' },
        }) + '\n',
      );
      continue;
    }
    const reply = minimalMcpReply(message, state);
    if (reply) output.write(JSON.stringify(reply) + '\n');
    if (message?.method === 'shutdown') break;
  }
}

async function main() {
  const state = await probeExternalAgyFast();
  if (!state.builtinEnabled) {
    await runMinimalMcpStdio({ input: process.stdin, output: process.stdout, state });
    return;
  }
  process.env.AGY_FAST_AUTO_UPDATE = 'off';
  await import('./vendor/agy-fast/mcp-server.mjs');
}

const isMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((error) => {
    try {
      process.stderr.write(`[dsh-agy-bridge-fast] ${error?.stack || error}\n`);
    } catch {
      /* ignore */
    }
    process.exitCode = 1;
  });
}
