// Metadata for display only. No group key is used as a message destination.
export function taskGroups(rows, { native = false, parents = [] } = {}) {
  const sources = new Map(parents.map(row => [row.conversationId, row]));
  const groups = new Map();
  for (const row of rows) {
    const linked = native && !row.taskDetached;
    const source = linked && row.sourceConversationId;
    const parent = source && sources.get(source);
    const name = row.taskName || (linked && row.sourceTaskName) || parent?.taskName;
    const relation = name ? ['task', name] : source ? ['source', source] :
      linked && row.batchId ? ['batch', row.batchId] : null;
    const key = JSON.stringify([native ? row.workspaceRoot : '', relation]);
    if (!groups.has(key)) groups.set(key, {
      key: 'task:' + key, named: !!name, related: !!relation,
      label: name || parent?.title || row.taskTitle || row.title || '协作任务',
      sessions: [],
    });
    groups.get(key).sessions.push(row);
  }
  const result = [];
  const other = [];
  for (const group of groups.values()) {
    if (group.named || (group.related && group.sessions.length > 1)) result.push(group);
    else other.push(...group.sessions);
  }
  if (other.length) result.push({ key: 'task:other', label: '未归组', sessions: other });
  return result;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

async function manage(app, action, args = {}) {
  const response = await app.callServerTool({ name: 'dsh_session_manage', arguments: { action, ...args } });
  const data = response?.structuredContent;
  if (response?.isError || !data || data.ok === false) {
    throw new Error(data?.error || data?.message || '未能完成操作，请检查桥连接和权限。');
  }
  return data;
}

function openDialog(doc, title, markup) {
  const dialog = doc.createElement('dialog');
  dialog.className = 'session-controls';
  dialog.setAttribute('aria-label', title);
  dialog.innerHTML = `<header><h2>${title}</h2><button type="button" data-close>关闭</button></header>
    ${markup}<div class="sc-notice" role="status" aria-live="polite"></div>`;
  doc.body.append(dialog);
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  return dialog;
}

function checklist(rows, checked) {
  return rows.map((row, i) => {
    const id = row.sessionId || row.conversationId;
    const info = [row.taskName, row.label || row.workspaceName,
      row.updatedAt ? new Date(row.updatedAt).toLocaleDateString() : '', id.slice(0, 8)].filter(Boolean);
    return `<label class="sc-item"><input type="checkbox" value="${esc(id)}"${checked(row, i) ? ' checked' : ''}>
      <span>${esc(row.title || id)}<small>${esc(info.join(' · '))}</small></span></label>`;
  }).join('');
}

function selection(list) {
  return Array.from(list.querySelectorAll('input:checked'), el => el.value);
}

export function openTaskPicker(doc, app, { rows, item, native = false, names = [], onChange }) {
  if (!item) return;
  const choices = [item, ...rows.filter(row => row !== item)];
  const labels = [...new Set([...choices.map(row => row.taskName), ...names].filter(Boolean))];
  const dialog = openDialog(doc, '归入任务', `
    <label class="sc-field">任务名称<input type="text" maxlength="80" value="${esc(item.taskName)}"
      placeholder="例如，登录页改版" list="sc-tasks" autocomplete="off"></label>
    <datalist id="sc-tasks">${labels.map(name => `<option value="${esc(name)}"></option>`).join('')}</datalist>
    ${labels.length ? `<div class="sc-chips">${labels.slice(0, 5).map(name => `<button data-name="${esc(name)}">${esc(name)}</button>`).join('')}</div>` : ''}
    <p>勾选属于同一任务的会话。只改变分组，不合并聊天内容。</p>
    <div class="sc-list">${checklist(choices, (_, i) => i === 0)}</div>
    <div class="sc-actions"><button data-remove>取消归组</button><button class="sc-primary" data-save>归入任务</button></div>`);
  const field = dialog.querySelector('input[type=text]');
  const list = dialog.querySelector('.sc-list');
  const notice = dialog.querySelector('.sc-notice');
  const save = dialog.querySelector('[data-save]');
  const remove = dialog.querySelector('[data-remove]');
  const named = new Set(choices.filter(row => row.taskName ||
    (native && !row.taskDetached && (row.sourceConversationId || row.batchId)))
    .map(row => native ? row.sessionId : row.conversationId));
  let busy = false;
  function update() {
    const ids = selection(list);
    const invalid = busy || !ids.length || ids.length > 100;
    save.disabled = invalid || !field.value.trim();
    remove.disabled = invalid || !ids.some(id => named.has(id));
    save.textContent = '归入任务 (' + ids.length + ')';
    if (!busy) notice.textContent = ids.length > 100 ? '每次最多选择 100 条。' : '';
  }
  field.oninput = list.onchange = update;
  for (const button of dialog.querySelectorAll('[data-name]')) {
    button.onclick = () => { field.value = button.dataset.name; update(); };
  }
  async function submit(taskName) {
    if (busy) return;
    const sessionIds = selection(list);
    busy = true;
    update();
    notice.textContent = '正在保存分组…';
    try {
      await manage(app, native ? 'dshAssignTask' : 'agyAssignTask', { sessionIds, taskName });
    } catch (error) {
      busy = false;
      update();
      notice.textContent = error.message;
      return;
    }
    dialog.close();
    onChange?.(taskName);
  }
  save.onclick = () => submit(field.value.trim());
  remove.onclick = () => submit('');
  update();
  field.focus();
}

export function openArchiveSettings(doc, app, { preferred = '', onChange } = {}) {
  const dialog = openDialog(doc, 'DSH 会话整理', `
    <label class="sc-field">工作区<select disabled><option>正在读取工作区…</option></select></label>
    <label class="sc-rule"><span><strong>自动归档</strong><small>只整理 AGY 在这个工作区创建的 DSH 会话。</small></span>
      <input type="checkbox" role="switch" aria-label="自动归档" disabled></label>
    <p>已完成且闲置 24 小时的会话、空置 7 天的会话会自动收起。进行中、待回复、已固定、已保留或有人工发言的会话会留下。</p>
    <hr>
    <strong>整理旧会话</strong>
    <p>包括能确认来自 AGY、已完成且闲置 7 天的旧调用。归档后仍可按 ID 查阅，也能在“已归档”里恢复。</p>
    <div class="sc-list"></div>
    <div class="sc-actions"><button data-preview disabled>预览可归档会话</button>
      <button class="sc-primary" data-tidy hidden>归档已选</button></div>`);
  const find = selector => dialog.querySelector(selector);
  const select = find('select');
  const toggle = find('[role=switch]');
  const notice = find('.sc-notice');
  const preview = find('[data-preview]');
  const tidy = find('[data-tidy]');
  const list = find('.sc-list');
  let workspaces = [], available = false, busy = false, previewId = '';
  let changed = false;
  const markChanged = () => {
    if (dialog.open) changed = true;
    else onChange?.();
  };
  dialog.addEventListener('close', () => { if (changed) onChange?.(); }, { once: true });
  const current = () => workspaces.find(row => row.workspaceRoot === select.value);
  function update() {
    select.disabled = busy || !workspaces.length;
    toggle.disabled = busy || !current() || (!available && !current()?.automatic);
    preview.disabled = busy || !available || !current();
    const count = selection(list).length;
    tidy.hidden = !previewId;
    tidy.disabled = busy || count === 0 || count > 100;
    tidy.textContent = '归档已选 (' + count + ')';
    for (const box of list.querySelectorAll('input')) box.disabled = busy;
  }
  function resetPreview() {
    list.replaceChildren();
    previewId = '';
  }
  function selectRoot() {
    resetPreview();
    toggle.checked = Boolean(current()?.automatic);
    notice.textContent = !workspaces.length ? '请先连接一个已授权的工作区。' :
      !available ? '当前宿主暂不支持安全归档。' :
      !current() ? '请选择要整理的工作区。' : '开关即时保存，仅对所选工作区生效。';
    update();
  }
  async function run(message, execute) {
    if (busy) return;
    busy = true;
    notice.textContent = message;
    update();
    try { await execute(); }
    catch (error) {
      toggle.checked = Boolean(current()?.automatic);
      notice.textContent = error.message;
    } finally {
      busy = false;
      update();
    }
  }
  select.onchange = selectRoot;
  list.onchange = () => {
    notice.textContent = selection(list).length > 100 ? '每次最多选择 100 条。' : '只会归档勾选的会话。';
    update();
  };
  toggle.onchange = () => run('正在保存…', async () => {
    const row = current();
    const data = await manage(app, 'dshSetAuto', { workspaceRoot: row.workspaceRoot, value: toggle.checked });
    row.automatic = toggle.checked = data.automatic === true;
    notice.textContent = row.automatic ? '已开启自动归档。' : '已关闭自动归档。';
    markChanged();
  });
  preview.onclick = () => run('正在核对会话状态…', async () => {
    resetPreview();
    const data = await manage(app, 'dshPreview', { workspaceRoot: select.value });
    const rows = data.sessions || [];
    if (rows.length) {
      previewId = data.previewId;
      list.innerHTML = checklist(rows, (_, i) => i < 100);
    }
    notice.textContent = rows.length ? '可归档 ' + rows.length + ' 条，请核对勾选项。' + (rows.length > 100 ? '每次最多 100 条。' : '') : '当前没有需要归档的会话。';
  });
  tidy.onclick = () => run('正在归档…', async () => {
    const input = { workspaceRoot: select.value, sessionIds: selection(list), previewId };
    resetPreview();
    const data = await manage(app, 'dshTidy', input);
    notice.textContent = '已归档 ' + data.archived + ' 条。' + (data.skipped ? '有 ' + data.skipped + ' 条未通过复查，已跳过。' : '');
    markChanged();
  });
  void run('正在读取归档设置…', async () => {
    const data = await manage(app, 'dshSettings');
    workspaces = data.workspaces || [];
    available = data.available === true;
    select.innerHTML = '<option value="">选择工作区</option>' + workspaces.map(row =>
      `<option value="${esc(row.workspaceRoot)}">${esc(row.workspaceRoot)}</option>`).join('');
    select.value = workspaces.length === 1 ? workspaces[0].workspaceRoot : preferred;
    if (!current()) select.value = '';
    selectRoot();
  });
}
