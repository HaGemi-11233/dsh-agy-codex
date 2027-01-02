// DSH WorkspaceRegistry owns the archive. This file stores provenance and
// user choices only. Never edit a native workspace file or a transcript.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { injectedContext, normalizeSessionSnapshot, matchAgentSession, readAgentReceipts, verifiedInputs } from './agent-history.mjs';
import { readCodexReceipts } from './codex-history.mjs';

export const DSH_MANAGE_ACTIONS = Object.freeze([
  'dshList', 'dshSettings', 'dshSetAuto', 'dshPreview', 'dshTidy', 'dshAssignTask',
  'dshArchive', 'dshRestore', 'dshKeep', 'dshRelease',
]);
export const DSH_MANAGE_HELP = '整理当前工作区的 Bridge 会话。dshList 查看，dshSettings 查看归档设置，dshSetAuto 用 value 开关自动归档。dshPreview 只预览，用户明确要整理时才用 dshTidy + previewId + 选中的 sessionIds。dshAssignTask 用 sessionIds 和 taskName 归组，空名取消分组。dshArchive/dshRestore/dshKeep/dshRelease 用 sessionId 归档、恢复、保留或解除保留。';
export const DSH_MANAGE_FIELDS = Object.freeze({
  sessionIds: { type: 'array', items: { type: 'string' }, maxItems: 100 },
  taskName: { type: 'string', maxLength: 80 },
  previewId: { type: 'string' },
});

const DAY = 86_400_000;
const BRIDGE_RPC = /^(?:agy|tri)-bridge-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const labels = {
  running: '运行中', waiting: '待处理', kept: '已保留', failed: '中止或异常',
  completed: '已完成', idle: '长期闲置', recent: '近期', archived: '已归档', history: '历史待确认',
};
const text = value => typeof value === 'string' ? value.trim() : '';
const fail = (code, error, status = 409) => ({ ok: false, code, error, status });
const unknown = () => fail('DSH_SESSION_NOT_FOUND', '未找到可管理的 DSH 会话。', 404);
const unavailable = () => fail('DSH_ARCHIVE_UNAVAILABLE', '当前 DSH 宿主不支持可验证的归档和恢复。', 503);
const manualArchive = () => fail('DSH_SESSION_ARCHIVED', '请先在 DSH 中恢复手动归档的会话。');
const stamp = value => Number.isFinite(value) && value > 0 ? value : 0;
function rootKey(root) {
  if (!text(root) || !path.isAbsolute(root)) return '';
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function archiveState(registry) {
  if (!registry || typeof registry.archiveSession !== 'function' || typeof registry.unarchiveSession !== 'function') return null;
  const archived = registry.archivedSessionIds;
  const pinned = registry.pinnedSessionIds;
  if (!Array.isArray(archived) || !Array.isArray(pinned)) return null;
  return { archived: new Set(archived), pinned: new Set(pinned) };
}

function inspectHistory(snapshot, historicalClient = '') {
  let lastTurn = '', firstRpc = '', manual = false, touched = 0, prompts = 0;
  for (const event of snapshot.events) {
    if (injectedContext(event)) continue;
    const source = event.data?.source;
    if (event.type === 'user/message') {
      const rpc = source?.kind === 'user' ? text(source.rpcId) : '';
      if (!prompts++) firstRpc = rpc;
      if (!BRIDGE_RPC.test(rpc) || (historicalClient && !(historicalClient === 'agy' && /^agy-bridge-/i.test(rpc)))) manual = true;
      lastTurn = 'pending';
    } else if (event.type === 'command/run') {
      manual = true;
    } else if (event.type === 'turn/start') {
      lastTurn = 'running';
    } else if (event.type === 'turn/end') {
      lastTurn = event.data?.reason?.kind || 'unknown';
    } else if (event.type !== 'assistant/message') continue;
    touched = Math.max(touched, stamp(event.time));
  }
  return { firstRpc, manual, lastTurn, touched, prompts };
}

/** Single-host manager. All host operations use real ids, never titles. */
export class DshSessionManager {
  constructor({ stateDir, getService, store, preference, busy, defaultAuto = false, now = Date.now }) {
    this.file = path.join(stateDir, 'dsh-sessions.json');
    this.service = getService;
    this.store = store;
    this.preference = preference;
    this.busy = busy;
    this.now = now;
    this.records = new Map();
    this.defaultAuto = defaultAuto === true;
    this.disabled = new Set();
    this.enabled = new Set();
    this.clientRules = new Map();
    this.previews = new Map();
    this.changing = new Set();
    this.archiveProof = new Map();
    this.displayProof = new Map();
    this.sending = new Map();
    this.disposers = [];
    this.stopped = false;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.sessions) || !Array.isArray(data.enabled)) throw new Error('bad state');
      for (const row of data.sessions) {
        if (text(row?.sessionId) && rootKey(row.workspaceRoot)) this.records.set(row.sessionId, row);
      }
      this.enabled = new Set(data.enabled.map(rootKey).filter(Boolean));
      this.disabled = new Set((data.disabled || []).map(rootKey).filter(Boolean));
      for (const [root, entries] of data.clientRules || []) {
        if (rootKey(root)) this.clientRules.set(rootKey(root), new Map(entries.filter(([client, value]) =>
          text(client) && typeof value === 'boolean')));
      }
    } catch (error) {
      // A corrupt ledger cannot prove ownership. Do not overwrite it.
      this.unreadable = error?.code !== 'ENOENT';
    }
    this.cold = new Set(this.records.keys());
  }

  persist() {
    if (this.unreadable) return false;
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const data = { version: 1, enabled: [...this.enabled], disabled: [...this.disabled], sessions: [...this.records.values()],
        clientRules: [...this.clientRules].map(([key, rules]) => [key, [...rules]]) };
      fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* no temporary file */ }
      return false;
    }
  }

  // Only called for confirmed native creates, never arbitrary ids passed to send.
  remember({ sessionId, workspaceRoot, clientId, permissionMode, approvalPolicy, threadOrConvId, sourceConversationId, batchId, taskTitle }) {
    if (this.stopped || !text(sessionId) || !rootKey(workspaceRoot) || this.records.has(sessionId)) return;
    const origin = text(batchId) ? text(sourceConversationId) : text(threadOrConvId) || text(sourceConversationId);
    this.records.set(sessionId, {
      sessionId, workspaceRoot, clientId, permissionMode, approvalPolicy, threadOrConvId,
      sourceConversationId: /^mcp-(agy|codex)-/.test(origin) ? '' : origin,
      batchId: text(batchId), taskTitle: text(taskTitle).slice(0, 80),
      createdAt: this.now(),
      updatedAt: this.now(), createdByBridge: true,
    });
    this.persist();
  }

  // Workspace publishes the committed archive set. A native restore revokes
  // our right to wake the id, even if the user archives it again immediately.
  observeArchives(ids) {
    if (this.stopped || !Array.isArray(ids)) return;
    const archived = new Set(ids);
    let changed = false;
    for (const record of this.records.values()) {
      if (!record.archivedByBridge || this.changing.has(record.sessionId) || archived.has(record.sessionId)) continue;
      record.archivedByBridge = false;
      record.keep = true;
      record.updatedAt = this.now();
      changed = true;
    }
    if (changed) this.persist();
  }

  onEvent(sessionId, event) {
    const record = this.records.get(sessionId);
    if (!record || this.stopped || injectedContext(event)) return;
    this.archiveProof.delete(sessionId);
    this.displayProof.delete(sessionId);
    if (event?.type === 'turn/start') record.end = 'running';
    else if (event?.type === 'turn/end') record.end = event.data?.reason?.kind || 'unknown';
    else if (event?.type === 'user/message' || event?.type === 'command/run') {
      const source = event.data?.source;
      if (event.type === 'command/run' || source?.kind !== 'user' || !BRIDGE_RPC.test(text(source.rpcId))) {
        record.keep = true;
        record.archivedByBridge = false;
      }
      if (event.type === 'user/message') record.end = 'pending';
    } else return;
    record.updatedAt = this.now();
    if (event.type === 'turn/end' || record.keep) this.persist();
  }

  // A persisted id alone is not permission to resume. Read the live settings
  // without applying a preset or changing policy after a bridge restart.
  async recover(id, clientId, allowed) {
    const record = this.records.get(id);
    if (!record?.createdByBridge) return null;
    if (record.clientId !== clientId) return unknown();
    const registry = this.service('workspaceRegistry');
    if (registry?.archivedSessionIds?.includes(id) && !record.archivedByBridge) return manualArchive();
    if (!this.cold.has(id) && !record.archivedByBridge) return null;
    if (!allowed(record.workspaceRoot)) return unknown();
    if (record.archivedByBridge && !archiveState(registry)) return unavailable();
    const denied = () => fail('PERMISSION_NOT_CONFIRMED', '无法核对 DSH 原会话权限，未恢复或投递。', 403);
    try {
      const item = (await this.hostItems()).find(entry => entry.sessionId === id);
      if (!item || rootKey(item.cwd) !== rootKey(record.workspaceRoot)) return unknown();
      if (registry?.archivedSessionIds?.includes(id) && !record.archivedByBridge) return manualArchive();
      const agent = this.service('agents')?.get?.(id) ||
        (await this.service('sessionController')?.resolveAgent?.(id))?.agent;
      if (!agent?.session || (agent.session.id ?? agent.session.header?.id) !== id) return denied();
      for (const [key, getter, target, expected] of [
        ['permissionPresets', 'current', agent.session, record.permissionMode],
        ['approval', 'getPolicy', agent, record.approvalPolicy],
      ]) {
        if (expected === 'inherit') continue;
        const value = await this.service(key)?.[getter]?.(target);
        if (!text(expected) || (value?.name ?? value?.id ?? value) !== expected) return denied();
      }
      return { ok: true, record, running: item.running === true };
    } catch {
      return denied();
    }
  }

  async hostItems(signal = AbortSignal.timeout(8000)) {
    const controller = this.service('sessionController');
    if (typeof controller?.list !== 'function') throw new Error('session list unavailable');
    const result = await controller.list({}, signal);
    signal.throwIfAborted();
    if (!Array.isArray(result?.items)) throw new Error('session list unavailable');
    return result.items.filter(item => text(item?.sessionId) && item.origin !== 'subagent' && !item.parentSessionId);
  }

  row(item, native, current = '') {
    const id = item.sessionId;
    const record = this.records.get(id);
    const cwd = text(item.cwd);
    if (!rootKey(cwd) || (record && rootKey(record.workspaceRoot) !== rootKey(cwd))) return null;
    const pref = this.preference?.(id) || {};
    const activity = this.store?.getSessionActivity?.(id);
    const running = item.running !== false || activity?.running === true || this.sending.has(id) || this.busy?.(id) === true;
    const waiting = this.store?.listPendingAsks?.({ sessionId: id, includeExpiredWait: true })?.length > 0 ||
      this.store?.listPendingApprovals?.({ sessionId: id, includeExpiredWait: true })?.length > 0;
    const archived = !!native?.archived.has(id);
    const pinned = !!native?.pinned.has(id) || pref.pinned === true;
    const keep = !!record?.keep || !!record?.needsReview || (!archived && !!record?.archivedByBridge);
    const protectedSession = pinned || pref.manualTakeover === true || id === current;
    const updatedAt = Math.max(stamp(item.updatedAt), stamp(record?.updatedAt), stamp(activity?.lastEventAt));
    const age = updatedAt ? this.now() - updatedAt : 0;
    const failed = record?.end && !['completed', 'pending', 'running'].includes(record.end);
    const status = archived ? 'archived' : running ? 'running' : waiting ? 'waiting' :
      protectedSession || keep ? 'kept' : !record?.createdByBridge && !record?.agentInvoked ? 'history' : failed ? 'failed' :
      record.end === 'completed' ? 'completed' : age >= 7 * DAY ? 'idle' : 'recent';
    const canArchive = !!native && !archived && !running && !waiting && !protectedSession && !keep;
    return {
      sessionId: id, workspaceRoot: cwd,
      title: (text(item.projections?.values?.title) || text(item.title) || '未命名会话').replace(/[\r\n\t]/g, ' ').slice(0, 120),
      updatedAt, status, label: labels[status], pinned, keep, archived, canArchive,
      canRestore: archived && !running && !waiting,
      automatic: this.automatic(cwd, record?.clientId),
      taskName: text(record?.taskName), taskTitle: text(record?.taskTitle),
      sourceConversationId: text(record?.sourceConversationId ?? record?.threadOrConvId),
      taskDetached: record?.taskDetached === true,
      batchId: text(record?.batchId), historical: !record?.createdByBridge,
      candidate: canArchive && !!(record?.createdByBridge || (record?.agentInvoked && record.fingerprint)) &&
        ((status === 'completed' && age >= DAY) || (status === 'idle' && !record.end)),
    };
  }

  async list(allowed, current = '', items = null, local = false, signal) {
    const native = archiveState(this.service('workspaceRegistry'));
    const rows = [];
    for (const item of items || await this.hostItems(signal)) {
      const record = this.records.get(item.sessionId);
      if ((!local && !record?.createdByBridge && !record?.managedLegacy) || !allowed(item.cwd, record)) continue;
      const row = this.row(item, native, current);
      if (row) {
        if (!local && !record?.archivedByBridge) row.canRestore = false;
        rows.push(row);
      }
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  // Only the local owner can index historical calls. A matched receipt never
  // grants either MCP client permission to read, resume or write another session.
  async indexAgents(receipts) {
    if (this.indexing || this.unreadable || this.stopped || !this.canTidy()) return unavailable();
    this.indexing = true;
    try {
      const items = await this.hostItems();
      const index = receipts || await readAgentReceipts(undefined, () => this.stopped);
      if (!receipts && !this.stopped) await readCodexReceipts(index, undefined, () => this.stopped);
      const matches = [];
      let unreadable = 0;
      for (const item of items) {
        if (this.stopped) return fail('CANCELLED', '已停止识别。');
        if (this.records.has(item.sessionId) || item.running !== false) continue;
        try {
          const snapshot = await this.service('sessionQuery').readSession(item.sessionId);
          const normalized = normalizeSessionSnapshot(snapshot);
          if (!normalized || normalized.header.id !== item.sessionId || rootKey(normalized.header.cwd) !== rootKey(item.cwd)) {
            unreadable++;
            continue;
          }
          const match = matchAgentSession(normalized, index);
          if (match) matches.push(match);
        } catch { unreadable++; }
      }
      const added = matches.filter(m => !this.records.has(m.sessionId));
      for (const m of added) this.records.set(m.sessionId, m);
      if (added.length && !this.persist()) {
        for (const m of added) this.records.delete(m.sessionId);
        return fail('HISTORY_WRITE_FAILED', '未能保存历史索引。');
      }
      return { ok: true, count: added.length, unreadable };
    } finally { this.indexing = false; }
  }

  // A separate view of Agent calls. Native manual archives always win.
  async agentArchiveIds(rows, signal, view) {
    if (this.unreadable) return [];
    rows ||= await this.list(() => true, '', null, true, signal);
    const verified = [];
    // Keep mutation prechecks serial. For display, overlap at most three
    // independent reads and preserve the original row order in the response.
    const queue = rows.entries();
    const check = async () => {
      for (const [index, row] of queue) {
        signal?.throwIfAborted();
        if (await this.isAgentArchiveRow(row, signal, view)) verified[index] = row.sessionId;
      }
    };
    await Promise.all(Array.from({ length: signal ? Math.min(3, rows.length) : 1 }, check));
    signal?.throwIfAborted();
    return verified.filter(Boolean);
  }

  async isAgentArchiveRow(row, signal, view) {
    const r = this.records.get(row.sessionId);
    if (!r || row.keep || row.pinned || this.preference?.(row.sessionId)?.manualTakeover) return false;
    if (row.archived) return r.archivedByBridge && row.canRestore;
    if (!row.canArchive || !['completed', 'failed'].includes(row.status) ||
        (!r.createdByBridge && !(r.agentInvoked && r.fingerprint))) return false;
    // A human can take over while the plugin is unloaded. Check the host
    // once per revision. A changed or unreadable session stays visible.
    const revision = this.store?.getSessionActivity?.(row.sessionId)?.lastEventAt;
    const key = revision ? revision + '/' + row.updatedAt : '';
    if (view || !key || this.archiveProof.get(row.sessionId) !== key) {
      // Cold sessions have no in-memory event revision after restart. Only
      // the panel may reuse a check against an unchanged native revision.
      // Never use this short-lived cache to authorize an archive or restore.
      const native = view?.revisions.get(row.sessionId);
      if (view && !native) return false;
      const version = native && [native, row.updatedAt, revision, r.end].join('/');
      if (version) {
        const cached = this.displayProof.get(row.sessionId);
        if (cached?.version === version && cached.until > this.now()) return cached.verified;
        if (view.reads >= 32 || performance.now() >= view.deadline) {
          view.pending++;
          return false;
        }
        view.reads++;
      }
      const entry = version && { version, verified: false, until: this.now() + 60_000 };
      if (entry) this.displayProof.set(row.sessionId, entry);
      try {
        const snapshot = normalizeSessionSnapshot(await this.service('sessionQuery').readSession(row.sessionId));
        if (signal?.aborted || this.stopped || (entry && this.displayProof.get(row.sessionId) !== entry) ||
            !snapshot || snapshot.header.id !== row.sessionId ||
            rootKey(snapshot.header.cwd) !== rootKey(row.workspaceRoot)) return false;
        const info = inspectHistory(snapshot);
        if (!info.prompts || info.lastTurn !== r.end ||
            (r.agentInvoked ? verifiedInputs(snapshot) !== r.fingerprint : info.manual)) return false;
        if (!view && key) this.archiveProof.set(row.sessionId, key);
        if (entry) entry.verified = true;
      } catch { return false; }
      finally {
        if (entry && signal.aborted && this.displayProof.get(row.sessionId) === entry) {
          this.displayProof.delete(row.sessionId);
        }
      }
    }
    return true;
  }

  async agentHistory(signal) {
    const rows = await this.list(() => true, '', null, true, signal);
    const agents = new Set(await this.agentArchiveIds(rows, signal));
    return this.historyRows(rows, agents);
  }

  async readAgentView(signal) {
    const items = await this.hostItems(signal);
    const rows = await this.list((_, record) => !!record, '', items, true, signal);
    const view = {
      revisions: new Map(items.map(item => [item.sessionId,
        typeof item.updatedAt === 'string' ? stamp(Date.parse(item.updatedAt)) : stamp(item.updatedAt)])),
      reads: 0, pending: 0, deadline: performance.now() + 900,
    };
    const ids = await this.agentArchiveIds(rows, signal, view);
    return { ids, rows: this.historyRows(rows, new Set(ids)), pending: view.pending };
  }

  historyRows(rows, agents) {
    return rows.flatMap(row => {
      const r = this.records.get(row.sessionId);
      if (!r?.agentInvoked && !r?.createdByBridge && !r?.managedLegacy) return [];
      const title = row.taskTitle || row.title;
      const series = row.taskName || r.seriesTitle || '';
      const agentArchive = agents.has(row.sessionId);
      const label = agentArchive ? 'Agent 归档' : row.archived ? '手动归档' : r.needsReview ? '待核实' : row.label;
      return [{
        id: row.sessionId, project: path.basename(row.workspaceRoot) || row.workspaceRoot, projectKey: rootKey(row.workspaceRoot), root: row.workspaceRoot,
        title, series: series || title, source: row.sourceConversationId,
        seriesId: row.taskName ? 'task:' + row.taskName : row.sourceConversationId || row.batchId || row.sessionId,
        batch: row.batchId || row.sessionId, created: r.createdAt || row.updatedAt,
        version: (title + ' ' + series).match(/\bv\d+\.\d+(?:\.\d+)?\b/i)?.[0] || '',
        app: r.sourceApp || (r.clientId === 'agy' ? 'AGY' : r.clientId === 'codex' ? 'Codex' : 'Bridge'),
        label, agentArchive, archived: row.archived, canRestore: row.canRestore && !!r.archivedByBridge,
        candidate: row.candidate, automatic: this.automatic(row.workspaceRoot),
      }];
    });
  }

  async tidyAgents(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 2000 || !this.canTidy()) return unavailable();
    const items = new Map((await this.hostItems()).map(item => [item.sessionId, item]));
    let archived = 0;
    const selected = new Set(ids);
    for (const id of selected) {
      const r = this.records.get(id), item = items.get(id);
      if (!item || (!r?.agentInvoked && !r?.createdByBridge) || this.stopped) continue;
      const result = await this.change('dshArchive', id, {
        local: true, allowed: dir => rootKey(dir) === rootKey(r.workspaceRoot), item, automatic: true,
      });
      if (result.ok && !result.unchanged) archived++;
    }
    return { ok: true, archived, skipped: selected.size - archived };
  }

  // An offline upgrade can stage a single, expiring selection. Consume it
  // before writing to the workspace so a restore can never replay the batch.
  async resumeCleanup() {
    if (this.stopped || !this.canTidy()) return;
    const selected = [];
    for (const r of this.records.values()) {
      if (!r.cleanupUntil || !r.agentInvoked) continue;
      if (r.cleanupUntil > this.now() && r.cleanupUntil <= this.now() + DAY) selected.push(r.sessionId);
      delete r.cleanupUntil;
    }
    if (selected.length && this.persist()) await this.tidyAgents(selected);
  }

  candidate(row, historical) {
    if (this.unreadable || !row?.canArchive) return false;
    if (!historical) return row.candidate;
    // Never infer ownership from the title (including "Agent Invoke").
    return row.status === 'history' && !!row.updatedAt && this.now() - row.updatedAt >= 7 * DAY;
  }

  async eligible(row, historical = false, clientId = '') {
    if (!this.candidate(row, historical)) return false;
    try {
      const snapshot = normalizeSessionSnapshot(await this.service('sessionQuery').readSession(row.sessionId));
      if (!snapshot || snapshot.header.id !== row.sessionId ||
          rootKey(snapshot.header.cwd) !== rootKey(row.workspaceRoot)) return false;
      const info = inspectHistory(snapshot, historical ? clientId : '');
      const record = this.records.get(row.sessionId);
      if (record?.agentInvoked && !historical) {
        return !!record.fingerprint && record.fingerprint === verifiedInputs(snapshot) &&
          info.lastTurn === 'completed' && this.now() - Math.max(row.updatedAt, info.touched) >= DAY;
      }
      if (info.manual) return false;
      const age = this.now() - Math.max(row.updatedAt, info.touched);
      if (historical) return BRIDGE_RPC.test(info.firstRpc) && info.lastTurn === 'completed' && age >= 7 * DAY;
      return info.prompts > 0 ? info.lastTurn === 'completed' && age >= DAY :
        info.lastTurn === '' && age >= 7 * DAY;
    } catch {
      return false;
    }
  }

  async change(action, id, { allowed, current = '', clientId = '', local = false, automatic = false, historical = false, item, scheduled = false, signal }) {
    if (this.stopped || !text(id)) return unknown();
    const record = this.records.get(id);
    if (!local && !record?.createdByBridge && !record?.managedLegacy) return unknown();
    const target = item || (await this.hostItems()).find(entry => entry.sessionId === id);
    if (!target || target.sessionId !== id || !allowed(target.cwd, record)) return unknown();
    const registry = this.service('workspaceRegistry');
    if (!archiveState(registry)) return unavailable();
    const latest = () => this.row(target, archiveState(registry), current);
    let row = latest();
    if (!row) return unknown();
    if (automatic) {
      if (!await this.eligible(row, historical, clientId)) return fail('DSH_NOT_ELIGIBLE', '该会话暂不满足自动归档条件。');
      row = latest();
      if (!this.candidate(row, historical) || (scheduled && !this.automatic(target.cwd, record?.clientId))) {
        return fail('DSH_NOT_ELIGIBLE', '会话或归档策略已更新。');
      }
    }
    if (signal?.aborted || this.stopped || this.changing.has(id) || this.sending.has(id)) return fail('SESSION_BUSY', '会话正在收发消息或切换状态。');
    const saved = record || { sessionId: id, workspaceRoot: target.cwd, createdByBridge: false };
    if (action === 'dshKeep' || action === 'dshRelease') {
      const previous = { ...saved };
      saved.keep = action === 'dshKeep';
      if (!row.archived) saved.archivedByBridge = false;
      saved.updatedAt = this.now();
      this.records.set(id, saved);
      if (!this.persist()) {
        if (record) this.records.set(id, previous);
        else this.records.delete(id);
        return fail('DSH_SESSION_STATE_ERROR', '保留设置未能保存。', 500);
      }
      return { ok: true, sessionId: id, keep: saved.keep };
    }

    const archive = action === 'dshArchive';
    if (!archive && action !== 'dshRestore') return fail('INVALID_ACTION', '未知操作。', 400);
    if (archive === row.archived) return { ok: true, sessionId: id, archived: archive, unchanged: true };
    if (archive ? !row.canArchive : !row.canRestore || (!local && !saved.archivedByBridge)) {
      return fail('DSH_SESSION_PROTECTED', '会话受保护。请先在 DSH 查看运行、待确认、置顶或保留状态。');
    }
    this.changing.add(id);
    try {
      // No stopActivity option. The host makes the last activity check inside
      // its workspace transaction, including subagent activity.
      if (archive) await registry.archiveSession(id);
      else await registry.unarchiveSession(id);
      if (archiveState(registry)?.archived.has(id) !== archive) {
        return fail('DSH_ARCHIVE_UNCONFIRMED', '宿主没有确认归档状态。');
      }
      saved.archivedByBridge = archive;
      if (historical && clientId) {
        saved.clientId = clientId;
        saved.managedLegacy = true;
      }
      if (!archive) {
        saved.keep = true;
        saved.updatedAt = this.now();
      }
      this.records.set(id, saved);
      const persisted = this.persist();
      return { ok: true, archived: archive, sessionId: id, keep: !!saved.keep, persisted };
    } catch {
      return fail('DSH_ARCHIVE_REFUSED', 'DSH 未接受状态切换。请检查子任务、待处理请求和宿主状态。');
    } finally {
      this.changing.delete(id);
    }
  }

  // Implicit reuse must leave archived sessions alone.
  isArchived(id) {
    return !!this.service('workspaceRegistry')?.archivedSessionIds?.includes(id) ||
      !!this.records.get(id)?.archivedByBridge;
  }

  // Only an authorized prompt may wake a session that we archived.
  // Reads and quoted history never change the native archive flag.
  async deliver(id, send) {
    if (this.changing.has(id)) return fail('SESSION_BUSY', '归档状态正在切换，请稍后重试。');
    const record = this.records.get(id);
    if (!record?.createdByBridge) {
      if (this.isArchived(id)) return manualArchive();
      return send();
    }
    this.sending.set(id, (this.sending.get(id) || 0) + 1);
    try {
      const registry = this.service('workspaceRegistry');
      if (record.archivedByBridge && !archiveState(registry)) return unavailable();
      if (registry?.archivedSessionIds?.includes(id)) {
        if (!record.archivedByBridge) return manualArchive();
        this.changing.add(id);
        try {
          await registry.unarchiveSession(id);
          if (archiveState(registry)?.archived.has(id) !== false) return fail('DSH_RESTORE_UNCONFIRMED', '宿主未确认恢复，未投递。');
        } catch {
          return fail('DSH_RESTORE_REFUSED', '宿主拒绝恢复会话，未投递。');
        } finally {
          this.changing.delete(id);
        }
        record.archivedByBridge = false;
        record.updatedAt = this.now();
        this.persist();
      }
      if (record.archivedByBridge) {
        // The user restored it directly in DSH.
        record.keep = true;
        record.archivedByBridge = false;
        this.persist();
      }
      record.updatedAt = this.now();
      return await send();
    } finally {
      const rest = this.sending.get(id) - 1;
      if (rest) this.sending.set(id, rest);
      else this.sending.delete(id);
    }
  }

  async sweep({ workspaceRoot = '', current = '', preview = false, historical = false, items, signal } = {}) {
    const root = rootKey(workspaceRoot);
    const allowed = (cwd, record) => root ? rootKey(cwd) === root : this.automatic(cwd, record?.clientId);
    const completed = [];
    let skipped = 0;
    if (this.stopped || this.unreadable || (!root && (historical || !this.hasSchedule()))) return { completed, skipped };
    items ||= await this.hostItems();
    const rows = await this.list(allowed, current, items, true);
    const byId = new Map(items.map(item => [item.sessionId, item]));
    for (const row of rows) {
      if (this.stopped || signal?.aborted) break;
      if (!this.candidate(row, historical)) continue;
      if (preview) {
        if (await this.eligible(row, historical)) completed.push(row);
      } else {
        const result = await this.change('dshArchive', row.sessionId, {
          item: byId.get(row.sessionId), allowed, current, automatic: true, local: true, historical,
          scheduled: !root, signal,
        });
        if (result.ok && !result.unchanged) completed.push(row);
        else skipped++;
      }
    }
    return { completed, skipped };
  }

  schedule(delay = 60_000) {
    clearTimeout(this.timer);
    if (this.stopped || !this.hasSchedule()) return;
    this.timer = setTimeout(async () => {
      try { await this.sweep(); } catch { /* a missing host never implies idle */ }
      this.schedule(3_600_000);
    }, delay);
    this.timer.unref?.();
  }

  start(ctx) {
    if (this.started) return;
    this.started = true;
    const register = commands => {
      if (this.stopped || typeof commands?.register !== 'function') return;
      const off = commands.register({
        name: 'bridge',
        description: '整理本工作区的 Bridge 会话，预览、归档、恢复或设置自动归档',
        handler: invocation => this.command(invocation),
      });
      if (typeof off === 'function') this.disposers.push(off);
    };
    try {
      if (typeof ctx?.inject === 'function') {
        const off = ctx.inject(['commands'], scoped => register(scoped.commands));
        if (typeof off === 'function') this.disposers.push(off);
      } else register(this.service('commands'));
    } catch { /* the native command service is optional */ }
    try {
      const off = ctx?.on?.('domain/changed', change => {
        if (change?.domain === 'workspace' && change.table === '' && change.operation === 'put') {
          this.observeArchives(change.value?.archivedSessionIds);
        }
      }, { global: true });
      if (typeof off === 'function') this.disposers.push(off);
      this.observeArchives(this.service('workspaceRegistry')?.archivedSessionIds);
    } catch { /* Older hosts may provide only the session events. */ }
    if ([...this.records.values()].some(r => r.cleanupUntil)) {
      this.cleanupTimer = setTimeout(() => { void this.resumeCleanup().catch(() => {}); }, 4000);
      this.cleanupTimer.unref?.();
    }
    this.schedule();
  }

  dispose() {
    this.stopped = true;
    this.displayProof.clear();
    this.previews.clear();
    clearTimeout(this.timer);
    clearTimeout(this.cleanupTimer);
    for (const off of this.disposers.splice(0)) {
      try { off(); } catch { /* already detached by the host */ }
    }
  }

  async command({ agent, rawInput = '', signal } = {}) {
    const answer = (message, error = false) => ({ kind: error ? 'error' : 'success', text: message });
    const current = text(agent?.session?.id || agent?.id);
    const [verb = 'list', arg = '', ...extra] = text(rawInput).split(/\s+/).filter(Boolean);
    const usage = [
      '/bridge · 当前工作区   /bridge old · 核对历史   /bridge archived · 已归档',
      '/bridge preview · 预览   /bridge tidy · 归档符合条件的会话',
      '/bridge preview-old · 预览历史桥调用   /bridge tidy-old · 仅整理确认已完成且静置 7 天的历史桥调用',
      '/bridge archive <ID>   /bridge restore <ID>   /bridge keep <ID>   /bridge release <ID>',
      '/bridge auto on|off · 仅本工作区。完成后静置 24 小时或空置 7 天，每小时检查。恢复后默认保留。',
    ].join('\n');
    if (verb === 'help') return answer(usage);
    if (!current || extra.length || this.stopped || signal?.aborted) return answer('命令无效或已取消。\n' + usage, true);
    try {
      const items = await this.hostItems();
      const cwd = items.find(item => item.sessionId === current)?.cwd;
      const root = rootKey(cwd);
      if (!root || signal?.aborted) return answer('无法确定当前 DSH 工作区，未进行任何修改。', true);
      const allowed = dir => rootKey(dir) === root;
      const active = this.automatic(root);
      const custom = [...(this.clientRules.get(root) || [])]
        .filter(([, value]) => value !== active)
        .map(([client, value]) => client.toUpperCase() + (value ? ' 开' : ' 关'));
      if (verb === 'auto') {
        if (!['on', 'off'].includes(arg)) return answer(usage, true);
        const enable = arg === 'on';
        const saved = this.setAuto(cwd, enable);
        if (!saved.ok) return answer(saved.error, true);
        return answer('本工作区自动归档已' + (enable ? '开启。约 1 分钟后首次检查，之后每小时检查。' : '关闭。') + '\n' + usage);
      }
      const actions = new Map([['archive', 'dshArchive'], ['restore', 'dshRestore'], ['keep', 'dshKeep'], ['release', 'dshRelease']]);
      if (actions.has(verb)) {
        if (!arg || current === arg) return answer('请提供目标会话的完整 ID，不能选择当前会话。', true);
        const result = await this.change(actions.get(verb), arg, { allowed, current, local: true, signal });
        if (!result.ok) return answer(result.error, true);
        const label = { archive: '已归档', restore: '已恢复并保留', keep: '已保留', release: '已取消保留' }[verb];
        return answer(label + ' · ' + arg + (result.persisted === false ? '\n本地状态未能保存。' : ''));
      }
      const tidy = verb === 'tidy' || verb === 'tidy-old';
      const preview = verb === 'preview' || verb === 'preview-old';
      if ((!tidy && !preview && !['list', 'old', 'archived'].includes(verb)) ||
          (arg && (!/^[1-9]\d{0,4}$/.test(arg) || tidy))) return answer(usage, true);
      let rows;
      if (tidy || preview) {
        if (this.unreadable || !archiveState(this.service('workspaceRegistry')) ||
            typeof this.service('sessionQuery')?.readSession !== 'function') {
          return answer('无法验证归档条件，未进行任何修改。', true);
        }
        const { completed, skipped } = await this.sweep({
          workspaceRoot: cwd, current, preview, historical: verb.endsWith('-old'), items, signal,
        });
        if (tidy) return answer('已归档 ' + completed.length + ' 个会话，跳过 ' + skipped + ' 个。可用 /bridge archived 查看。');
        rows = completed;
      } else {
        rows = (await this.list(allowed, current, items, true)).filter(row => {
          if (row.sessionId === current) return false;
          if (verb === 'archived') return row.archived;
          if (row.archived) return false;
          if (verb === 'old') return !this.records.get(row.sessionId)?.createdByBridge &&
            (this.now() - row.updatedAt >= 7 * DAY || /agent[ _.-]?invoke/i.test(row.title));
          return this.records.has(row.sessionId);
        });
      }
      const page = Number(arg) || 1;
      const selected = rows.slice((page - 1) * 10, page * 10);
      const lines = ['Bridge 会话 · ' + path.basename(root) + ' · 自动归档' + (active ? '开' : '关') + (custom.length ? '（' + custom.join('，') + '）' : '') +
        ' · 共 ' + rows.length + ' 个 · 第 ' + page + ' 页'];
      if (verb === 'old') lines.push('历史会话不参与定时整理。用 /bridge preview-old 查看能批量归档的会话，其余按完整 ID 单独操作。');
      if (preview) lines.push('以下会话满足条件，尚未更改。');
      for (const row of selected) {
        if (verb === 'preview-old') row.label = '历史桥调用 · 已完成';
        if (verb === 'old' && row.status === 'history' && !signal?.aborted) {
          try {
            const history = inspectHistory(await this.service('sessionQuery').readSession(row.sessionId));
            if (BRIDGE_RPC.test(history.firstRpc)) row.label = history.manual ? '曾由桥调用，已接手' : '历史桥调用';
          } catch { /* origin unknown */ }
        }
        const date = row.updatedAt ? new Date(row.updatedAt).toISOString().slice(0, 10) : '日期未知';
        lines.push('[' + row.label + '] ' + date + ' · ' + row.title + '\n' + row.sessionId);
      }
      if (page * 10 < rows.length) lines.push('下一页 /bridge ' + verb + ' ' + (page + 1));
      if (this.unreadable) lines.push('归属记录不可读，自动归档已停用。');
      return answer([...lines, usage].join('\n'));
    } catch {
      return answer('无法读取 DSH 会话。请稍后重试。', true);
    }
  }

  automatic(root, clientId) {
    const key = rootKey(root);
    const overrides = this.clientRules.get(key);
    if (clientId && overrides?.has(clientId)) return overrides.get(clientId);
    return this.enabled.has(key) || (this.defaultAuto && !this.disabled.has(key));
  }

  hasSchedule() {
    return this.defaultAuto || this.enabled.size > 0 || [...this.clientRules.values()].some(m => [...m.values()].includes(true));
  }

  canTidy() {
    return !this.unreadable && !!archiveState(this.service('workspaceRegistry')) &&
      typeof this.service('sessionQuery')?.readSession === 'function';
  }

  // The native command sets the default for the entire workspace. A remote
  // client can change only its own sessions, including scheduled sweeps.
  setAuto(cwd, value, clientId = '') {
    const root = rootKey(cwd);
    if (!root || typeof value !== 'boolean') return fail('INVALID_AUTO', '请选择工作区并明确开启或关闭。', 400);
    if (value && !this.canTidy()) return unavailable();
    const previous = this.enabled.has(root);
    const previousOff = this.disabled.has(root);
    const prior = this.clientRules.get(root);
    if (clientId) {
      const next = new Map(prior);
      next.set(clientId, value);
      this.clientRules.set(root, next);
    } else {
      this.clientRules.delete(root);
      if (value) { this.enabled.add(root); this.disabled.delete(root); }
      else { this.enabled.delete(root); this.disabled.add(root); }
    }
    if (!this.persist()) {
      if (previous) this.enabled.add(root);
      else this.enabled.delete(root);
      if (previousOff) this.disabled.add(root);
      else this.disabled.delete(root);
      if (prior) this.clientRules.set(root, prior);
      else this.clientRules.delete(root);
      return fail('DSH_SESSION_STATE_ERROR', '设置未能保存，原设置不变。', 500);
    }
    this.schedule();
    return { ok: true, workspaceRoot: cwd, automatic: value };
  }

  async assignTask(ids, name, allowed) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 ||
        typeof name !== 'string' || name.trim().length > 80 || /[\r\n\0]/.test(name)) {
      return fail('INVALID_TASK', '请选择会话并输入 80 字以内的任务名称。', 400);
    }
    const items = new Map((await this.hostItems()).map(item => [item.sessionId, item]));
    const records = [...new Set(ids)].map(id => this.records.get(id));
    const root = rootKey(records[0]?.workspaceRoot);
    for (const r of records) {
      if (!root || !r?.createdByBridge || rootKey(r.workspaceRoot) !== root ||
          rootKey(items.get(r.sessionId)?.cwd) !== root || !allowed(r.workspaceRoot, r)) return unknown();
    }
    const before = records.map(r => ({ taskName: r.taskName, taskDetached: r.taskDetached }));
    for (const r of records) {
      r.taskName = name.trim();
      r.taskDetached = !r.taskName;
    }
    if (!this.persist()) {
      records.forEach((r, i) => Object.assign(r, before[i]));
      return fail('DSH_SESSION_STATE_ERROR', '任务分组未能保存。', 500);
    }
    return { ok: true, taskName: name.trim(), count: records.length };
  }

  // The preview is a bounded, short-lived selection, never an authorization.
  // Recheck eligibility and access on every write, never include later arrivals.
  async reviewCleanup(input, scope) {
    if (!this.canTidy()) return unavailable();
    const { workspaceRoot, current, clientId, owner, allowed, signal } = scope;
    const key = JSON.stringify([clientId, owner, rootKey(workspaceRoot)]);
    const matches = (cwd, record) => rootKey(cwd) === rootKey(workspaceRoot) && allowed(cwd, record);
    const items = await this.hostItems();
    if (input.action === 'dshPreview') {
      const rows = await this.list(matches, current, items, true);
      const sessions = [];
      for (const row of rows) {
        if (signal?.aborted || this.stopped) return fail('CANCELLED', '已停止预览。');
        const historical = !this.records.get(row.sessionId)?.createdByBridge;
        if (!await this.eligible(row, historical, clientId)) continue;
        sessions.push({ sessionId: row.sessionId, title: row.title, updatedAt: row.updatedAt,
          taskName: row.taskName, historical, label: historical ? '历史桥调用' : row.label });
      }
      const previewId = randomUUID();
      if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value);
      this.previews.set(previewId, { key, expires: this.now() + 600_000,
        selected: new Map(sessions.map(row => [row.sessionId, row.historical])) });
      return { ok: true, workspaceRoot, previewId, sessions, count: sessions.length };
    }
    const preview = this.previews.get(input.previewId);
    if (!preview || preview.key !== key || preview.expires <= this.now()) {
      return fail('PREVIEW_REQUIRED', '请重新预览，再确认要归档的会话。');
    }
    const ids = input.sessionIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => !preview.selected.has(id))) {
      return fail('INVALID_SELECTION', '只能选择本次预览中的会话。', 400);
    }
    this.previews.delete(input.previewId);
    const byId = new Map(items.map(item => [item.sessionId, item]));
    let archived = 0, skipped = 0;
    for (const id of new Set(ids)) {
      const historical = preview.selected.get(id);
      const item = byId.get(id);
      if (!item || this.stopped || signal?.aborted) { skipped++; continue; }
      const result = await this.change('dshArchive', id, { allowed: matches, current, item,
        automatic: true, historical, local: historical, clientId, signal });
      if (result.ok && !result.unchanged) archived++;
      else skipped++;
    }
    return { ok: true, archived, skipped, workspaceRoot };
  }

  async fromHost(input, current, signal) {
    if (!text(current) || this.stopped) return unknown();
    try {
      const items = await this.hostItems();
      const cwd = items.find(item => item.sessionId === current)?.cwd;
      if (!rootKey(cwd)) return unknown();
      return this.request({
        action: input.action, sessionId: input.sessionId, input: { ...input, workspaceRoot: cwd },
        current, owner: current, signal, roots: [cwd], allowed: dir => rootKey(dir) === rootKey(cwd),
      });
    } catch { return unavailable(); }
  }

  async request({ action, sessionId, input = {}, allowed, current = '', clientId = '', owner = '', roots = [], signal }) {
    if (this.stopped || signal?.aborted) return unavailable();
    try {
      if (action === 'dshList') {
        const sessions = await this.list(allowed, current);
        return { ok: true, sessions, available: !!archiveState(this.service('workspaceRegistry')) };
      }
      if (action === 'dshAssignTask') return await this.assignTask(input.sessionIds, input.taskName, allowed);
      if (['dshSettings', 'dshSetAuto', 'dshPreview', 'dshTidy'].includes(action)) {
        const all = new Map();
        const add = (dir, record) => {
          const id = rootKey(dir);
          if (id && !all.has(id) && allowed(dir, record)) all.set(id, dir);
        };
        for (const root of roots) add(root);
        for (const record of this.records.values()) if (record.createdByBridge) add(record.workspaceRoot, record);
        if (action === 'dshSettings') {
          return { ok: true, available: this.canTidy(), workspaces: [...all.values()].map(workspaceRoot =>
            ({ workspaceRoot, automatic: this.automatic(workspaceRoot, clientId),
              ...(!clientId ? { clients: Object.fromEntries(this.clientRules.get(rootKey(workspaceRoot)) || []) } : {}) })) };
        }
        const workspaceRoot = all.get(rootKey(input.workspaceRoot));
        if (!workspaceRoot) return fail('WORKSPACE_NOT_ALLOWED', '请从已授权工作区中选择。', 403);
        if (action === 'dshSetAuto') return this.setAuto(workspaceRoot, input.value, clientId);
        return await this.reviewCleanup({ ...input, action }, { workspaceRoot, allowed, clientId, owner, current, signal });
      }
      return await this.change(action, text(sessionId), { allowed, current, signal });
    } catch {
      return unavailable();
    }
  }
}
