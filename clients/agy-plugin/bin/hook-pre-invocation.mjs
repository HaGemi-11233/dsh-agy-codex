#!/usr/bin/env node
/**
 * AGY PreInvocation hook（dsh-bridge 薄客户端）。
 *
 * 每轮开始前向统一桥拉一次转向/协作指令队列，命中就注入 AGY 的 `injectSteps`。
 * 严格 fail-open：桥离线、发现文件缺失、路由未挂载或超时，一律输出 `{}` 让本轮
 * 正常继续——转向通道绝不允许成为 AGY 的启动单点故障。
 *
 * 鉴权：本 hook 只用 readSecret（`/bridge/steer/poll` 是只读轮询）。
 * 发现文件解析与密钥注入全部复用 `./lib/bridge-client.mjs`，因此同样支持
 * `DSH_AGY_CLIENT_FILE` / `DSH_BRIDGE_DSH_HOME`。
 */

import { readFileSync } from 'node:fs';

import { callBridge } from './lib/bridge-client.mjs';

/** 轮询预算：宁可漏一轮指令，也不能拖住 AGY 的启动。 */
const POLL_TIMEOUT_MS = 800;

function failOpen() {
  process.stdout.write('{}\n');
  process.exit(0);
}

async function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return failOpen();
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    return failOpen();
  }

  const conversationId =
    typeof input.conversationId === 'string' && input.conversationId
      ? input.conversationId
      : String(process.env.ANTIGRAVITY_CONVERSATION_ID || '');

  let response;
  try {
    response = await callBridge('/bridge/steer/poll', {
      scope: 'read',
      method: 'POST',
      body: { conversationId },
      timeoutMs: POLL_TIMEOUT_MS,
    });
  } catch {
    return failOpen();
  }

  const items = Array.isArray(response?.items) ? response.items : [];
  if (items.length === 0) return failOpen();

  // 中止指令优先级最高，且一次只处理一条。
  const terminateItem = items.find((item) => item?.mode === 'terminate');
  if (terminateItem) {
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            errorMessage: {
              userMessage: `[DSH 中止指令] ${terminateItem.message}`,
            },
          },
        ],
        terminationBehavior: 'terminate',
      }) + '\n',
    );
    return undefined;
  }

  const injectSteps = items.map((item) => {
    if (item?.mode === 'system') {
      return {
        systemMessage: {
          systemMessage: `[DSH 协作指令] ${item.message}`,
        },
      };
    }
    return {
      userMessage: `[DSH 转向指令] ${item.message}`,
    };
  });

  process.stdout.write(
    JSON.stringify({
      injectSteps,
      terminationBehavior: '',
    }) + '\n',
  );
  return undefined;
}

void main().catch(failOpen);
