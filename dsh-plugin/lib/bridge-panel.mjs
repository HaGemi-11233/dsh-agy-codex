import { randomUUID } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

const clip = (value, n) => typeof value === 'string' ? value.trim().slice(0, n) : '';
const invalid = message => ({ ok: false, error: { code: 'bridge/panel', message, details: {} } });
const success = value => ({ ok: true, value });
// Older desktop updaters wait up to 10s for all /api requests to drain.
// Bound read-only history work, including hosts that ignore AbortSignal.
// Never abandon a write, archive, restore or indexing operation.
const historyReads = new WeakMap();
async function readHistory(manager, action) {
  let pending = historyReads.get(manager);
  if (!pending) {
    pending = readView(manager).finally(() => historyReads.delete(manager));
    historyReads.set(manager, pending);
  }
  const reply = await pending;
  if (!reply.ok) return reply;
  const view = reply.value;
  const data = action === 'sidebar' ? { ids: view.ids } : { rows: view.rows };
  if (view.pending) data.pending = view.pending;
  return success(data);
}

async function readView(manager) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      resolve(invalid('读取会话历史超时，请稍后刷新。'));
      controller.abort();
    }, 6000);
  });
  try {
    const read = manager.readAgentView(controller.signal).then(success);
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
const active = new Set(['queued', 'running', 'waiting_input', 'starting', 'finalizing']);
function summary(job) {
  return {
    id: job.jobId, provider: job.provider, session: job.callerSessionId || job.metadata?.sessionId || job.metadata?.callerSessionId,
    thread: clip(job.threadId || job.conversationId, 160),
    title: clip(job.promptPreview, 112) || '外派任务',
    model: clip(job.model || job.metadata?.model, 96),
    project: clip(job.workspaceRoot, 512).split(/[\\/]/).filter(Boolean).pop() || '',
    status: job.status, active: active.has(job.status), created: job.createdAt,
    progress: clip(job.progress?.message || job.progress?.phase || job.progress || job.error?.code, 120),
  };
}

// Only a known, DSH-initiated job can name a result. Never follow a client path
// or return a runtime record (it also contains process and file information).
async function resultPreview(runtime, id) {
  if (!/^[a-zA-Z0-9_-]{1,150}$/.test(id)) return '';
  const root = await realpath(runtime.jobsRoot);
  const file = await realpath(join(root, id, 'result.md'));
  if (relative(root, file) !== join(id, 'result.md')) return '';
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(16385);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, Math.min(bytesRead, 16384)) +
      (bytesRead > 16384 ? '\n… 这里只显示开头，可打开原会话查看。' : '');
  } finally { await handle.close(); }
}

export function createBridgePanel({ runtime, sessions, providers, ignoreQuota = () => false }) {
  const routes = new Map();
  const recent = new Map();
  const known = job => providers.includes(job?.provider) &&
    (job.callerSessionId || job.metadata?.sessionId || job.metadata?.callerSessionId) &&
    (job.metadata?.source === 'dsh-tools' || job.metadata?.stage === 'agy_run');
  const preference = id => routes.get(id) || 'auto';
  function guidance(id) {
    if (!id) return '';
    const route = preference(id);
    const lines = [];
    if (route !== 'auto') {
      const provider = route === 'agy' ? 'AGY' : 'Codex';
      lines.push('用户为当前 DSH 会话选择了优先 ' + provider + '。适合外派的任务请优先用 ' + route +
        '_run 完成，用户本次指定优先。不要转交敏感信息、扩大权限或重复外派。不可用时说明原因。');
    }
    for (const app of providers) {
      if (ignoreQuota(app)) lines.push('安排 ' + (app === 'agy' ? 'AGY' : 'Codex') +
        ' 任务时不用考虑剩余额度，不因此降档、改派或催促节省。仍须遵守服务实际限额和用户的明确要求。');
    }
    return lines.join('\n');
  }
  async function track(input, run) {
    if (!input.session) return run();
    const entry = { id: randomUUID(), provider: input.provider, session: input.session,
      title: clip(input.prompt, 112) || '外派任务', project: clip(input.cwd, 512).split(/[\\/]/).filter(Boolean).pop(),
      thread: clip(input.thread, 160), model: clip(input.model, 96), status: 'running', active: true, created: Date.now() };
    const item = { entry, result: '' };
    recent.set(entry.id, item);
    try {
      const value = await run();
      entry.status = value?.ok === false || value?.data?.ok === false ? 'failed' : 'completed';
      entry.thread = clip(value?.threadId || value?.conversationId || value?.data?.conversationId, 160) || entry.thread;
      entry.model = clip(value?.model || value?.data?.model, 96) || entry.model;
      const body = [value?.text, value?.output, value?.answer, value?.result?.text, value?.result,
        value?.error?.message, value?.error, value].find(v => typeof v === 'string' && v.trim());
      item.result = clip(body, 16000) + (body?.length > 16000 ? '\n… 这里只显示开头，可打开原会话查看。' : '');
      return value;
    } catch (error) {
      entry.status = 'failed';
      entry.progress = clip(error?.code, 100);
      throw error;
    } finally {
      entry.active = false;
      for (const [key, row] of recent) {
        if (recent.size <= 100) break;
        if (!row.entry.active) recent.delete(key);
      }
    }
  }
  async function handle(endpoint, input) {
    if (endpoint === 'history') {
      const manager = sessions?.();
      if (!manager) return invalid('DSH 会话服务尚未就绪，请稍后刷新。');
      const action = input?.action || 'list';
      if (action === 'sidebar' || action === 'list') return readHistory(manager, action);
      let result;
      if (action === 'scan') {
        result = await manager.indexAgents();
      } else if (action === 'archive') {
        result = await manager.tidyAgents(input.ids);
      } else if (action === 'restore' || action === 'auto' || action === 'keep') {
        const row = (await manager.agentHistory()).find(r => r.id === input.id);
        if (!row) return invalid('找不到这条调用记录，请刷新。');
        if (action === 'auto') result = manager.setAuto(row.root, input.value);
        else if (action === 'keep') {
          if (!row.agentArchive || row.archived) return invalid('会话状态已变化，请刷新。');
          result = await manager.change('dshKeep', row.id, { local: true, allowed: (_cwd, r) => r?.sessionId === row.id });
        }
        else if (row.canRestore) result = await manager.change('dshRestore', row.id, {
          local: true, allowed: (_cwd, record) => record?.sessionId === row.id && record.archivedByBridge,
        });
        else return invalid('请在 DSH 中恢复手动归档的会话。');
      } else return invalid('未知的历史操作。');
      if (result && !result.ok) return invalid(result.error);
      return success({ rows: await manager.agentHistory(), count: result?.count, unreadable: result?.unreadable,
        archived: result?.archived, skipped: result?.skipped });
    }
    if (endpoint === 'route') {
      const id = input?.session;
      if (typeof id !== 'string' || !id.trim() || id.length > 200) return invalid('请先打开一个 DSH 会话。');
      if (input.provider !== undefined) {
        if (input.provider === 'auto') routes.delete(id);
        else if (providers.includes(input.provider)) routes.set(id, input.provider);
        else return invalid('该应用当前不可用。');
      }
      return success({ provider: preference(id) });
    }
    const jobs = runtime();
    if (endpoint === 'list') {
      const records = jobs?.listJobs?.() || [];
      const rows = (records.jobs || records).filter(known).map(summary);
      for (const row of recent.values()) rows.push({ ...row.entry });
      rows.sort((a, b) => Number(b.active) - Number(a.active) || b.created - a.created);
      return success({ rows: rows.slice(0, 200), total: rows.length, ready: !!jobs });
    }
    if (endpoint === 'detail') {
      const id = input?.id;
      if (typeof id !== 'string') return invalid('任务编号无效。');
      const row = recent.get(id);
      if (row) return success({ text: row.result });
      const job = jobs?.getJob?.(id, { includePrompt: false })?.job;
      if (!known(job) || job.jobId !== id) return invalid('未找到外派任务。');
      if (active.has(job.status)) return success({ text: '' });
      try { return success({ text: await resultPreview(jobs, id) }); }
      catch { return invalid('暂时无法读取结果，请打开原会话。'); }
    }
    return invalid('不支持的面板操作。');
  }
  return { handle, track, guidance };
}

export function mountBridgePanel(ctx, panel, sessionIdOf) {
  if (!ctx?.inject) return;
  ctx.inject(['connection'], scope => {
    // Shared /api Fetch routes are owner-only in both the desktop and web carriers.
    const routes = scope.connection?.fetch;
    if (!routes?.register) return;
    for (const method of ['route', 'list', 'detail', 'history']) {
      const endpoint = 'bridge-panel/' + method;
      routes.register({
        path: '/api/' + endpoint, methods: ['POST'], requestBody: 'buffered',
        async fetch(request) {
          const msg = await request.json().catch(() => null);
          if (msg?.type !== 'client-request' || msg.method !== endpoint || typeof msg.rpcId !== 'string') {
            return new Response('Invalid RPC request', { status: 400 });
          }
          const result = await panel.handle(method, msg.payload).catch(() => invalid('读取失败，请刷新。'));
          return Response.json({ type: 'server-response', rpcId: msg.rpcId, result });
        },
      });
    }
  });
  ctx.inject(['systemPrompt'], scope => {
    if (!scope.systemPrompt?.context) return;
    scope.effect(() => scope.systemPrompt.context({
      name: 'bridge:dispatch-preference', order: 635, interpolate: false,
      text(context) { return panel.guidance(sessionIdOf(context)); },
    }), 'bridge:dispatch-preference');
  });
}
