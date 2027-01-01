// Owner-initiated migration. Match tool receipts, never a suggestive session title.
// No transcript, tool argument or account identifier is copied into the history.
import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import path from 'node:path';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const dispatch = /^(agy|tri)-bridge-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const contextKinds = new Set([
  'agent-instructions', 'runtime-context', 'time-context', 'skill-catalog', 'progress-rules',
  'working-directory', 'subagent-settled', 'repeat-tool-reminder', 'tool-jobs', 'model-selection',
]);
export const injectedContext = event => event?.type === 'user/message' && !event.data?.source?.rpcId && contextKinds.has(event.data?.source?.kind);
const hash = s => createHash('sha256').update(s).digest('hex');
const clean = s => typeof s === 'string' ? s.replace(/[\r\n\t]/g, ' ').trim().slice(0, 100) : '';
const promptHash = s => hash(s.trim().replace(/\r\n/g, '\n'));
function root(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return '';
  return process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
}
function timestamp(value) {
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) && t > 0 ? t : 0;
}
function promptOf(event) {
  const c = event.data?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) && c.every(p => p?.type === 'text' && typeof p.text === 'string')
    ? c.map(p => p.text).join('') : '';
}

export function addReceipt(index, step, origin, titles) {
  if (!uuid.test(origin) || step?.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) return;
  const at = timestamp(step.created_at);
  if (!at) return;
  for (const call of step.tool_calls) {
    const args = call?.args;
    if (call?.name !== 'call_mcp_tool' || !['dsh-bridge_dsh', 'dsh'].includes(args?.ServerName)) continue;
    const tool = args.ToolName, data = args.Arguments;
    if (!data || !['dsh_create_session', 'dsh_dispatch_chunks', 'dsh_send_message'].includes(tool)) continue;
    const chunks = tool === 'dsh_dispatch_chunks' ? data.chunks : [data];
    if (!Array.isArray(chunks)) continue;
    for (const c of chunks) {
      if (!c || (tool !== 'dsh_send_message' && (c.sessionId || data.sessionId))) continue;
      const prompt = c.prompt || c.text || c.message;
      if (typeof prompt !== 'string' || prompt.trim().length < 10) continue;
      const key = promptHash(prompt);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({
        origin, at, cwd: root(c.cwd || c.workspaceRoot || data.cwd || data.workspaceRoot),
        target: tool === 'dsh_send_message' ? c.sessionId || '?' : '',
        title: clean(c.title || data.titlePrefix || c.chunkId),
        series: clean(titles?.get(origin)), batch: Number.isInteger(step.step_index) ? String(step.step_index) : '',
      });
    }
  }
}

// Read only the local AGY tool records, after an explicit scan from the owner's panel.
export async function readAgentReceipts(homes = ['antigravity', 'antigravity-cli'].map(d => path.join(homedir(), '.gemini', d)), stopped = () => false) {
  const index = new Map();
  for (const home of homes) {
    const brain = path.join(home, 'brain');
    const dirs = await readdir(brain, { withFileTypes: true }).catch(() => []);
    if (!dirs.length) continue;
    const titles = new Map();
    let db;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(path.join(home, 'conversation_summaries.db'), { readOnly: true });
      for (const row of db.prepare('SELECT conversation_id, title FROM conversation_summaries').all()) {
        titles.set(row.conversation_id, row.title);
      }
    } catch { /* title lookup is optional */ } finally { db?.close(); }
    for (const dir of dirs) {
      if (stopped()) return index;
      if (!dir.isDirectory() || !uuid.test(dir.name)) continue;
      const file = path.join(brain, dir.name, '.system_generated', 'logs', 'transcript_full.jsonl');
      try {
        if (!(await lstat(file)).isFile()) continue;
        const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
        for await (const line of lines) {
          if (!line.includes('call_mcp_tool') || !line.includes('dsh_')) continue;
          try { addReceipt(index, JSON.parse(line), dir.name, titles); } catch { /* skip incomplete records */ }
        }
      } catch { /* missing local history does not imply ownership */ }
    }
  }
  return index;
}

// SessionQuery returns {session, events} on desktop. A storage provider may
// return {header, events} or a session wrapper. Never combine partial claims
// from unrelated objects, or choose a winner when two identifiers conflict.
export function normalizeSessionSnapshot(value) {
  if (!value || typeof value !== 'object') return null;
  const parts = [value.header, value.session?.header, value.session, value].filter(p => p && typeof p === 'object');
  const events = value.events ?? value.session?.events;
  if (!Array.isArray(events) || (value.events && value.session?.events && value.events !== value.session.events)) return null;
  let header;
  const ids = new Set(), roots = new Set(), created = new Set();
  for (const part of parts) {
    if (part.parentSession || part.parentSessionId || part.origin === 'subagent' || part.origin?.kind === 'subagent' ||
        part.delegationDepth > 0 || part.carved || part.inheritedEventCount > 0) return null;
    for (const id of [part.id, part.sessionId]) {
      if (id == null) continue;
      if (typeof id !== 'string' || !id.trim() || id.trim() !== id) return null;
      ids.add(id);
    }
    for (const dir of [part.cwd, part.workspaceRoot]) {
      if (dir == null) continue;
      if (!root(dir)) return null;
      roots.add(root(dir));
    }
    if (timestamp(part.createdAt)) created.add(timestamp(part.createdAt));
    if ((part.id || part.sessionId) && (part.cwd || part.workspaceRoot)) header ??= part;
  }
  if (!header || ids.size !== 1 || roots.size !== 1 || created.size > 1) return null;
  if (events.some(e => !e || typeof e.type !== 'string' || !e.type ||
    (e.type === 'user/message' && !e.data?.source?.kind))) return null;
  return { header: { id: header.id || header.sessionId, cwd: header.cwd || header.workspaceRoot,
    createdAt: [...created][0] }, events };
}

function inputs(snapshot) {
  return snapshot.events.filter(e => e.type === 'user/message' && !injectedContext(e));
}

export function verifiedInputs(snapshot) {
  const prompts = inputs(snapshot);
  if (!prompts.length || snapshot.events.some(e => e.type === 'command/run')) return '';
  const ids = [];
  for (const event of prompts) {
    const source = event.data?.source;
    if (source?.kind !== 'user' || !source.rpcId || !promptOf(event).trim()) return '';
    ids.push([source.rpcId, promptHash(promptOf(event))]);
  }
  const h = snapshot.header;
  return h ? hash(JSON.stringify([h.id, root(h.cwd), ids])) : '';
}

export function matchAgentSession(value, receipts) {
  const snapshot = normalizeSessionSnapshot(value);
  if (!snapshot) return null;
  const h = snapshot.header;
  const messages = inputs(snapshot);
  const prompts = messages.filter(e => e.data?.source?.kind === 'user');
  const first = prompts[0];
  if (!first) return null;
  const created = timestamp(h.createdAt) || timestamp(first.time);
  const marked = dispatch.exec(first.data.source.rpcId || '');
  const possible = (receipts.get(promptHash(promptOf(first))) || []).filter(c =>
    !c.target && (!c.createdId || c.createdId === h.id) && c.cwd === root(h.cwd) && Math.abs(c.at - created) <= 600_000);
  const unique = new Set(possible.map(c => c.origin)).size === 1;
  const receipt = unique && possible.sort((a,b) => Math.abs(a.at - created) - Math.abs(b.at - created))[0];
  if (!marked && !receipt) return null;
  const matched = prompts.every((msg, i) => dispatch.test(msg.data.source.rpcId || '') ||
    (i === 0 ? !!receipt : receipt && (receipts.get(promptHash(promptOf(msg))) || []).some(c =>
      c.target === h.id && c.origin === receipt.origin && Math.abs(c.at - timestamp(msg.time)) <= 600_000)));
  const fingerprint = matched ? verifiedInputs(snapshot) : '';
  const last = snapshot.events.findLast(e => ['turn/start', 'turn/end'].includes(e.type));
  const title = clean(receipt?.title);
  return {
    sessionId: h.id, workspaceRoot: h.cwd, createdAt: created, updatedAt: timestamp(last?.time) || created,
    createdByBridge: false, agentInvoked: true, sourceConversationId: receipt?.origin || '',
    seriesTitle: receipt?.series || '', taskTitle: title, batchId: receipt?.batch || '',
    sourceApp: receipt?.app || (receipt || marked?.[1] === 'agy' ? 'AGY' : 'Bridge'),
    end: last?.type === 'turn/end' ? last.data?.reason?.kind || 'unknown' : 'pending',
    fingerprint, keep: !fingerprint, needsReview: !fingerprint,
  };
}
