// Shared by the desktop composer and the manual panel. Keep a complete
// source ID even if the trailing quote has to be truncated.
export function handoffBrief(id, summary) {
  const text = '请继续原任务。前序 AGY 会话 ID 为 ' + id + '。需要细节时按 ID 回看。\n' + (summary || '');
  const bytes = new TextEncoder().encode(text);
  return bytes.length <= 4096 ? text
    : new TextDecoder().decode(bytes.subarray(0, 4050), { stream: true }) + '\n（已截短）';
}
