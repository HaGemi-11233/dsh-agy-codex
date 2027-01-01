// DSH WorkspaceRegistry owns the archive. This file stores provenance and
// user choices only. Never edit a native workspace file or a transcript.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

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

function inspectHistory(snapshot) {
  let lastTurn = '', firstRpc = '', manual = false, touched = 0, prompts = 0;
  for (const event of snapshot.events) {
    const source = event.data?.source;
    if (event.type === 'user/message') {
      const rpc = source?.kind === 'user' ? text(source.rpcId) : '';
      if (!prompts++) firstRpc = rpc;
      if (!BRIDGE_RPC.test(rpc)) manual = true;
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
  constructor({ stateDir, getService, store, preference, busy, now = Date.now }) {
    this.file = path.join(stateDir, 'dsh-sessions.json');
    this.service = getService;
    this.store = store;
    this.preference = preference;
    this.busy = busy;
    this.now = now;
    this.records = new Map();
    this.enabled = new Set();
    this.changing = new Set();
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
      const data = { version: 1, enabled: [...this.enabled], sessions: [...this.records.values()] };
      fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* no temporary file */ }
      return false;
    }
  }

  // Only called for confirmed native creates, never arbitrary ids passed to send.
  remember({ sessionId, workspaceRoot, clientId, permissionMode, approvalPolicy, threadOrConvId }) {
    if (this.stopped || !text(sessionId) || !rootKey(workspaceRoot) || this.records.has(sessionId)) return;
    this.records.set(sessionId, {
      sessionId, workspaceRoot, clientId, permissionMode, approvalPolicy, threadOrConvId,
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
    if (!record || this.stopped) return;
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

  async hostItems() {
    const controller = this.service('sessionController');
    if (typeof controller?.list !== 'function') throw new Error('session list unavailable');
    const result = await controller.list({}, AbortSignal.timeout(8000));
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
    const keep = !!record?.keep || (!archived && !!record?.archivedByBridge);
    const protectedSession = pinned || pref.manualTakeover === true || id === current;
    const updatedAt = Math.max(stamp(item.updatedAt), stamp(record?.updatedAt), stamp(activity?.lastEventAt));
    const age = updatedAt ? this.now() - updatedAt : 0;
    const failed = record?.end && !['completed', 'pending', 'running'].includes(record.end);
    const status = archived ? 'archived' : running ? 'running' : waiting ? 'waiting' :
      protectedSession || keep ? 'kept' : !record?.createdByBridge ? 'history' : failed ? 'failed' :
      record.end === 'completed' ? 'completed' : age >= 7 * DAY ? 'idle' : 'recent';
    const canArchive = !!native && !archived && !running && !waiting && !protectedSession && !keep;
    return {
      sessionId: id, workspaceRoot: cwd,
      title: (text(item.projections?.values?.title) || text(item.title) || '未命名会话').replace(/[\r\n\t]/g, ' ').slice(0, 120),
      updatedAt, status, label: labels[status], pinned, keep, archived, canArchive,
      canRestore: archived && !running && !waiting,
      automatic: this.enabled.has(rootKey(cwd)),
      candidate: canArchive && !!record?.createdByBridge &&
        ((status === 'completed' && age >= DAY) || (status === 'idle' && !record.end)),
    };
  }

  async list(allowed, current = '', items = null, local = false) {
    const native = archiveState(this.service('workspaceRegistry'));
    const rows = [];
    for (const item of items || await this.hostItems()) {
      const record = this.records.get(item.sessionId);
      if ((!local && !record?.createdByBridge) || !allowed(item.cwd, record)) continue;
      const row = this.row(item, native, current);
      if (row) {
        if (!local && !record?.archivedByBridge) row.canRestore = false;
        rows.push(row);
      }
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  candidate(row, historical) {
    if (this.unreadable || !row?.canArchive) return false;
    if (!historical) return row.candidate;
    // Never infer ownership from the title (including "Agent Invoke").
    return row.status === 'history' && !!row.updatedAt && this.now() - row.updatedAt >= 7 * DAY;
  }

  async eligible(row, historical = false) {
    if (!this.candidate(row, historical)) return false;
    try {
      const snapshot = await this.service('sessionQuery').readSession(row.sessionId);
      const h = snapshot?.header;
      if (h?.id !== row.sessionId || rootKey(h.cwd) !== rootKey(row.workspaceRoot) ||
          h.origin === 'subagent' || h.parentSession || !Array.isArray(snapshot.events)) return false;
      const info = inspectHistory(snapshot);
      if (info.manual) return false;
      const age = this.now() - Math.max(row.updatedAt, info.touched);
      if (historical) return BRIDGE_RPC.test(info.firstRpc) && info.lastTurn === 'completed' && age >= 7 * DAY;
      return info.prompts > 0 ? info.lastTurn === 'completed' && age >= DAY :
        info.lastTurn === '' && age >= 7 * DAY;
    } catch {
      return false;
    }
  }

  async change(action, id, { allowed, current = '', local = false, automatic = false, historical = false, item, scheduled = false, signal }) {
    if (this.stopped || !text(id)) return unknown();
    const record = this.records.get(id);
    if (!local && !record?.createdByBridge) return unknown();
    const target = item || (await this.hostItems()).find(entry => entry.sessionId === id);
    if (!target || target.sessionId !== id || !allowed(target.cwd, record)) return unknown();
    const registry = this.service('workspaceRegistry');
    if (!archiveState(registry)) return unavailable();
    const latest = () => this.row(target, archiveState(registry), current);
    let row = latest();
    if (!row) return unknown();
    if (automatic) {
      if (!await this.eligible(row, historical)) return fail('DSH_NOT_ELIGIBLE', '该会话暂不满足自动归档条件。');
      row = latest();
      if (!this.candidate(row, historical) || (scheduled && !this.enabled.has(rootKey(target.cwd)))) {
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
    const allowed = cwd => root ? rootKey(cwd) === root : this.enabled.has(rootKey(cwd));
    const completed = [];
    let skipped = 0;
    if (this.stopped || this.unreadable || (!root && (historical || !this.enabled.size))) return { completed, skipped };
    items ||= await this.hostItems();
    const rows = await this.list(allowed, current, items, historical);
    const byId = new Map(items.map(item => [item.sessionId, item]));
    for (const row of rows) {
      if (this.stopped || signal?.aborted) break;
      if (!this.candidate(row, historical)) continue;
      if (preview) {
        if (await this.eligible(row, historical)) completed.push(row);
      } else {
        const result = await this.change('dshArchive', row.sessionId, {
          item: byId.get(row.sessionId), allowed, current, automatic: true, local: historical, historical,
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
    if (this.stopped || !this.enabled.size) return;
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
    this.schedule();
  }

  dispose() {
    this.stopped = true;
    clearTimeout(this.timer);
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
      const active = this.enabled.has(root);
      if (verb === 'auto') {
        if (!['on', 'off'].includes(arg)) return answer(usage, true);
        const enable = arg === 'on';
        if (enable && (!archiveState(this.service('workspaceRegistry')) ||
            typeof this.service('sessionQuery')?.readSession !== 'function')) return answer(unavailable().error, true);
        if (enable) this.enabled.add(root);
        else this.enabled.delete(root);
        if (!this.persist()) {
          if (active) this.enabled.add(root);
          else this.enabled.delete(root);
          return answer('无法保存自动归档设置，原设置不变。', true);
        }
        this.schedule();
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
      const lines = ['Bridge 会话 · ' + path.basename(root) + ' · 自动归档' + (active ? '开' : '关') +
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

  async request({ action, sessionId, allowed }) {
    try {
      if (action === 'dshList') {
        const sessions = await this.list(allowed);
        return { ok: true, sessions, available: !!archiveState(this.service('workspaceRegistry')) };
      }
      return await this.change(action, text(sessionId), { allowed });
    } catch {
      return unavailable();
    }
  }
}
