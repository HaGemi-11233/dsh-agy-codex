// The clipboard is also the next user message. Never let quoted history
// contribute unrelated session IDs to the user-intent grant hook.
export function handoffBrief(id) {
  return '请用 dsh_quote_session 读取上次对话的最近 6 条消息（provider="agy"，sessionId="' + id +
    '"，view="dialogue"，lastTurns=6）。按我最后的要求接着做，信息不足再往前读。读不到原对话请告诉我。';
}
