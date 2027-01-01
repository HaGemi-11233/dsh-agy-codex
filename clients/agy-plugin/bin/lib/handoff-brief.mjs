// The clipboard is also the next user message. Never let quoted history
// contribute unrelated session IDs to the user-intent grant hook.
export function handoffBrief(id, waiting = false) {
  if (waiting === true) {
    return '请先用 dsh_quote_session 读上次等我验证的那条回复（provider="agy"，sessionId="' + id +
      '"，view="dialogue"，lastTurns=1）。结合我这次的反馈做约定的检查。没收到结果不要当作通过，缺关键信息再向前补读。';
  }
  return '请用 dsh_quote_session 读取上次对话的最近 6 条消息（provider="agy"，sessionId="' + id +
    '"，view="dialogue"，lastTurns=6）。按我最后的要求接着做，信息不足再往前读。读不到原对话请告诉我。';
}
