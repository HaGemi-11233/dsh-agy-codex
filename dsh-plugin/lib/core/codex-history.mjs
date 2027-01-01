// Only on an explicit owner scan. Read structured, completed MCP calls, never
// free text, tool source, or a title that happens to mention an agent.
import { createHash } from 'node:crypto';
import { readdir, lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const clean = value => typeof value === 'string' ? value.replace(/[\r\n\t]/g, ' ').trim().slice(0, 100) : '';
function root(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return '';
  return process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
}

export function addCodexReceipt(index, payload, origin, titles) {
  const item = payload?.item;
  if (payload?.type !== 'item_completed' || !uuid.test(origin) || payload.thread_id !== origin ||
      item?.type !== 'McpToolCall' || item.server !== 'tri_bridge' || item.status !== 'completed' ||
      !['dsh_create_session', 'dsh_send_message'].includes(item.tool) || item.result?.isError ||
      item.result?.content?.length !== 1) return;
  const at = payload.started_at_ms, args = item.arguments;
  if (!Number.isSafeInteger(at) || at <= 0 || !args) return;
  const part = item.result.content[0];
  if (part?.type !== 'text' || typeof part.text !== 'string') return;
  let response;
  try { response = JSON.parse(part.text.replace(/^HTTP 200\s+/, '')); } catch { return; }
  const id = response?.sessionId;
  if (response?.ok !== true || typeof id !== 'string' || !id) return;
  const create = item.tool === 'dsh_create_session';
  const cwd = root(args.cwd || args.workspaceRoot);
  if (create ? args.sessionId || response.clientId !== 'codex' || response.reused !== false ||
      response.promptSent !== true || !cwd || root(response.workspaceRoot) !== cwd ||
      (args.workspaceRoot && root(args.workspaceRoot) !== cwd) : args.sessionId !== id) return;
  const text = create ? args.prompt : args.text;
  if (typeof text !== 'string' || !text.trim()) return;
  const key = createHash('sha256').update(text.trim().replace(/\r\n/g, '\n')).digest('hex');
  if (!index.has(key)) index.set(key, []);
  index.get(key).push({ app: 'Codex', origin, at, cwd, createdId: create ? id : '', target: create ? '' : id,
    title: clean(args.title), series: clean(titles?.get(origin)) || 'Codex · ' + origin.slice(0, 8),
    batch: uuid.test(payload.turn_id) ? payload.turn_id : id });
}

// A missing folder or a partial line must not prevent the AGY scan.
async function records(file, stopped, accept) {
  let handle;
  try {
    if (!(await lstat(file)).isFile()) return;
    handle = await open(file, 'r');
    for await (const line of handle.readLines({ highWaterMark: 256 * 1024 })) {
      if (stopped()) break;
      try { accept(line); } catch { /* incomplete line */ }
    }
  } catch { /* local history unavailable */ } finally { await handle?.close().catch(() => {}); }
}

export async function readCodexReceipts(index, home = process.env.CODEX_HOME || path.join(homedir(), '.codex'), stopped = () => false) {
  const titles = new Map();
  await records(path.join(home, 'session_index.jsonl'), stopped, line => {
    const row = JSON.parse(line);
    if (uuid.test(row?.id)) titles.set(row.id, row.thread_name);
  });
  async function visit(dir, depth = 0) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (stopped()) return;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) await visit(file, depth + 1);
      if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith('.jsonl')) continue;
      const origin = entry.name.slice(-42, -6);
      if (!uuid.test(origin)) continue;
      await records(file, stopped, line => {
        if (!line.includes('"McpToolCall"') || !line.includes('"tri_bridge"') ||
            (!line.includes('"dsh_create_session"') && !line.includes('"dsh_send_message"'))) return;
        addCodexReceipt(index, JSON.parse(line).payload, origin, titles);
      });
    }
  }
  for (const name of ['sessions', 'archived_sessions']) await visit(path.join(home, name));
  return index;
}
