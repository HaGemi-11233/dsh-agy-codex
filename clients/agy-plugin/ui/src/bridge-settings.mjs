const key = 'dsh-agy-bridge.panel.v1';

export function normalizeSettings(value) {
  return {
    automatic: value?.automatic !== false,
    metrics: value?.metrics !== false,
    groupBy: value?.groupBy === 'workspace' ? 'workspace' : 'time',
  };
}

export function loadSettings(host) {
  try {
    return normalizeSettings(JSON.parse(host.localStorage.getItem(key)));
  } catch {
    return normalizeSettings();
  }
}

export function saveSettings(host, value) {
  try {
    host.localStorage.setItem(key, JSON.stringify(normalizeSettings(value)));
    return true;
  } catch {
    return false;
  }
}

export function openBridgeSettings(doc, current, apply) {
  const dialog = doc.createElement('dialog');
  dialog.className = 'bridge-settings';
  dialog.setAttribute('aria-labelledby', 'bridge-settings-title');
  dialog.innerHTML = `
    <form>
      <small>DSH-AGY-Bridge</small>
      <h2 id="bridge-settings-title">插件设置</h2>
      <label>默认分组
        <select name="groupBy">
          <option value="time">按时间</option>
          <option value="workspace">按项目</option>
        </select>
      </label>
      <label>自动刷新会话<input type="checkbox" name="automatic"></label>
      <p>关闭后，打开面板仍会加载一次。需要更新时点「刷新」。</p>
      <label>查询额度与用量统计<input type="checkbox" name="metrics"></label>
      <p>查询可能触发 AGY 授权。关闭后，面板停止请求这两项数据。</p>
      <details>
        <summary>哪些操作还会要求确认？</summary>
        <p>桥默认放行会话列表、进度和等待。派发任务、执行脚本、引用历史等由 AGY 根据已有授权决定。DSH 会话另有审批规则。</p>
        <p>这里只改面板偏好，不修改全局权限。要查看已有放行项，请到 AGY 的 Settings → General → Global Permissions。</p>
      </details>
      <footer>
        <button type="button" class="btn" data-defaults>恢复默认</button>
        <button type="button" class="btn" data-cancel>取消</button>
        <button type="submit" class="btn btn-primary">保存</button>
      </footer>
    </form>`;
  const form = dialog.querySelector('form');
  const { automatic, metrics, groupBy } = form.elements;
  function populate(value) {
    automatic.checked = value.automatic;
    metrics.checked = value.metrics;
    groupBy.value = value.groupBy;
  }
  populate(current);
  dialog.querySelector('[data-defaults]').onclick = () => populate(normalizeSettings());
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  form.onsubmit = (event) => {
    event.preventDefault();
    const next = normalizeSettings({
      automatic: automatic.checked, metrics: metrics.checked, groupBy: groupBy.value,
    });
    dialog.close();
    apply(next);
  };
  doc.body.append(dialog);
  dialog.showModal();
}
