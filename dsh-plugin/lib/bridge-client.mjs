// Public DSH web plugin entry. React and Cordis are supplied by the host.
window.__ModuleLoader__.load({
  id: '@local/dsh-agy-codex',
  factory(require) {
    const { createElement: h, useEffect, useState } = require('react');
    const panel = 'bridge-sessions';
    const names = { agy: 'AGY', codex: 'Codex' };
    const status = {
      running: '进行中', waiting_input: '等待回复', queued: '排队中', starting: '启动中', finalizing: '正在收尾', completed: '已完成',
      cancelled: '已取消', timed_out: '超时', stalled: '已停滞', failed: '失败', orphaned: '已中断',
    };
    const styles = `
      .bridge-sessions{box-sizing:border-box;height:100%;overflow:auto;color:inherit;padding:clamp(16px,4vw,46px);font:inherit}
      .bridge-sessions section{max-width:880px;margin:0 auto}
      .bridge-sessions header,.bridge-sessions nav,.bridge-sessions summary,.bridge-sessions footer{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
      .bridge-sessions h2{margin:0 auto 0 0;font-size:21px;font-weight:600}
      .bridge-sessions small,.bridge-sessions p{opacity:.75;font-size:13px}
      .bridge-sessions nav{margin:22px 0 14px}
      .bridge-sessions button,.bridge-sessions input,.bridge-route{font:inherit;font-size:13px;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:8px;padding:5px 10px;cursor:pointer}
      .bridge-route{padding:3px 6px;max-width:132px;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
      .bridge-route option{background:Canvas;color:CanvasText}
      .bridge-sessions button:hover,.bridge-sessions button[aria-pressed=true],.bridge-route.active{background:color-mix(in srgb,#548cf6 15%,transparent);border-color:#548cf6}
      .bridge-sessions input{min-width:120px;cursor:text;flex:1}
      .bridge-sessions details{border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);padding:16px 0;overflow-wrap:anywhere}
      .bridge-sessions summary{cursor:pointer;list-style:none}
      .bridge-sessions summary>span{flex:1;min-width:140px}
      .bridge-sessions summary:after{content:'⌄'}
      .bridge-sessions details[open]>summary:after{content:'⌃'}
      .bridge-sessions pre{max-height:42vh;overflow:auto;white-space:pre-wrap;background:color-mix(in srgb,currentColor 5%,transparent);border-radius:10px;padding:14px;font:inherit;font-size:13px;line-height:1.65}
      .bridge-sessions .live{color:#478bf5}
      .bridge-sessions .failure{color:#e07852}
      .bridge-sessions .modes{gap:4px;margin:16px 0 0;border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent)}
      .bridge-sessions .modes button{padding:9px 12px;border:none;border-radius:0;border-bottom:2px solid transparent}
      .bridge-sessions .modes button[aria-pressed=true]{background:transparent;color:inherit;border-color:#548cf6}
      .bridge-sessions .project{padding:10px 0}
      .bridge-sessions .project>summary{font-size:15px;font-weight:600;padding:7px 0}
      .bridge-sessions .project>summary small{font-weight:400}
      .bridge-sessions .project-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:4px 0 14px}
      .bridge-sessions .series{margin-left:14px;padding:12px 0 12px 14px;border-left:2px solid color-mix(in srgb,currentColor 13%,transparent);border-top:none}
      .bridge-sessions .series[open]{border-left-color:#548cf6}
      .bridge-sessions .series summary>span{font-weight:500}
      .bridge-sessions .round{padding:8px 12px;margin:12px 0 0;border-radius:9px;background:color-mix(in srgb,currentColor 4%,transparent)}
      .bridge-sessions .round footer{padding:6px 0}
      .bridge-sessions .round footer>span{flex:1;min-width:min(100%,180px);font-size:13px}
      .bridge-sessions .round b{font-size:12px;font-weight:500;color:color-mix(in srgb,#6695ff 76%,currentColor)}
      .bridge-sessions .round footer+footer{border-top:1px solid color-mix(in srgb,currentColor 9%,transparent)}
      .bridge-sessions .preview{padding:12px;margin-bottom:18px;border:1px solid #548cf680;border-radius:10px}
      .bridge-sessions .preview>div{max-height:230px;overflow:auto;margin:12px 0}
      .bridge-sessions .preview label{display:block;margin:6px 0;font-size:13px}
      .bridge-sessions .preview input{min-width:0;vertical-align:middle;margin-right:8px}
      .bridge-sessions button:disabled{opacity:.5;cursor:default}
    `;
    function Icon({ size }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: 'M2 15h20M5 5v14M19 5v14M2 12l3-5q7 9 14 0l3 5M9 11v4m6-4v4' }));
    }
    function Route({ session, rpc }) {
      const [value, set] = useState('');
      const [busy, wait] = useState(false);
      const [problem, fail] = useState(false);
      useEffect(() => {
        let live = true;
        rpc('route', { session }).then(x => { if (live) set(x.provider); }, () => { if (live) fail(true); });
        return () => { live = false; };
      }, [session]);
      async function change(provider) {
        wait(true);
        try { set((await rpc('route', { session, provider })).provider); fail(false); }
        catch { fail(true); }
        finally { wait(false); }
      }
      const title = '仅当前会话。DSH 仍是主控，优先把适合外派的工作交给所选应用。重启后恢复自动。';
      if (problem) return h('button', { className: 'bridge-route', title: '读取路由失败，点击重试', onClick: () => change() }, '路由重试');
      return h('select', { className: 'bridge-route' + (value && value !== 'auto' ? ' active' : ''), title,
        'aria-label': '当前会话外派偏好', value, disabled: busy || !value, onChange: e => change(e.target.value) },
      !value && h('option', { value: '' }, '外派…'), h('option', { value: 'auto' }, '外派 · 自动'),
      ...Object.entries(names).map(([id, name]) => h('option', { key: id, value: id }, '优先 ' + name)));
    }
    function Row({ item, rpc, open }) {
      const [expanded, expand] = useState(false);
      const [body, set] = useState('');
      const [notice, notify] = useState('');
      useEffect(() => {
        if (!expanded || item.active) return;
        let live = true;
        set('读取结果中…');
        rpc('detail', { id: item.id }).then(r => { if (live) set(r.text || '暂无结果，详情可回原会话查看。'); },
          () => { if (live) set('暂时无法读取结果，详情可回原会话查看。'); });
        return () => { live = false; };
      }, [expanded, item.active, item.id]);
      return h('details', { onToggle: e => expand(e.currentTarget.open) },
        h('summary', null, h('b', null, names[item.provider]), h('span', null, item.title),
          h('small', { className: item.active ? 'live' : item.status !== 'completed' ? 'failure' : '' }, status[item.status] || item.status),
          h('small', null, new Date(item.created).toLocaleString())),
        h('p', null, [item.project, item.model, item.progress].filter(Boolean).join(' · ')),
        expanded && h('pre', null, item.active ? '任务还在进行中，完成后会自动显示结果。' : body),
        h('footer', null, h('button', { onClick: () => open(item.session) }, '打开 DSH 原会话'),
          item.thread && h('button', { onClick: async () => {
            try { await navigator.clipboard.writeText(item.thread); notify('已复制'); }
            catch { notify(item.thread); }
          } }, '复制 ' + names[item.provider] + ' 会话 ID'), h('small', null, notice)));
    }
    function grouped(items, key) {
      const groups = new Map();
      for (const row of items) {
        if (!groups.has(row[key])) groups.set(row[key], []);
        groups.get(row[key]).push(row);
      }
      return [...groups.values()];
    }

    function History({ rpc, open, back }) {
      const [rows, setRows] = useState(null);
      const [query, search] = useState('');
      const [scope, select] = useState('');
      const [busy, setBusy] = useState('');
      const [message, notify] = useState('');
      const [preview, review] = useState(null);
      const [chosen, choose] = useState([]);
      async function request(action, args = {}) {
        if (busy) return;
        setBusy(action);
        notify('');
        try {
          const result = await rpc('history', { action, ...args });
          setRows(result.rows);
          if (action === 'scan') notify('新增 ' + result.count + ' 条已核实的调用记录。' +
            (result.unreadable ? '另有 ' + result.unreadable + ' 条无法核实结构或来源，已跳过。' : ''));
          if (action === 'archive') notify('已归档 ' + result.archived + ' 条，跳过 ' + result.skipped + ' 条。');
          if (action === 'restore') notify('已恢复。自动整理会保留这条会话。');
          review(null);
        } catch (e) { notify(e.message || '暂时无法读取历史，请刷新。'); }
        finally { setBusy(''); }
      }
      useEffect(() => { request('list'); }, []);
      const date = t => new Date(t).toLocaleDateString('zh-CN');
      const groupRows = grouped((rows || []).slice().sort((a,b) => b.created - a.created), 'projectKey');
      const q = query.trim().toLowerCase();
      const match = r => (!scope || (scope === 'archived' ? r.archived : !r.archived)) &&
        (!q || [r.title, r.series, r.root, r.version, r.id, r.source, r.app].join(' ').toLowerCase().includes(q));
      const visible = (rows || []).filter(match);
      const candidates = visible.filter(r => r.candidate);
      function series(items) {
        const lead = items[0];
        const rounds = grouped([...items].reverse(), 'batch');
        const label = items.find(t => t.series)?.series || lead.title;
        if (!items.some(match)) return null;
        return h('details', { className: 'series', key: lead.seriesId },
          h('summary', null, h('span', null, label), h('small', null, lead.app + ' · ' + rounds.length + ' 轮 · ' + date(lead.created))),
          lead.source && h('footer', null, h('small', null, '发起会话 · ' + lead.source.slice(0, 8)),
            h('button', { onClick: async () => {
              try { await navigator.clipboard.writeText(lead.source); notify('已复制发起会话 ID。'); }
              catch { notify(lead.source); }
            } }, '复制来源 ID')),
          ...rounds.map((step,i) => {
            const hits = step.filter(match);
            if (!hits.length) return null;
            const versions = [...new Set(step.map(r => r.version).filter(Boolean))];
            return h('div', { className: 'round', key: step[0].batch },
              h('b', null, ['第 ' + (i+1) + ' 轮', date(step[0].created), ...versions].join(' · ')),
              ...hits.map(r => h('footer', { key: r.id }, h('span', { title: r.id }, r.title),
                h('small', null, r.label),
                r.canRestore && h('button', { disabled: !!busy, onClick: () => request('restore', { id:r.id }) }, '恢复'),
                h('button', { onClick: () => open(r.id) }, '查看会话'))));
          }));
      }
      function project(items) {
        const lead = items[0], hits = items.filter(match);
        if (!hits.length) return null;
        const groups = grouped(items, 'seriesId');
        const versions = new Set(hits.map(t => t.version).filter(Boolean));
        return h('details', { className: 'project', key: lead.root },
          h('summary', null, h('span', { title: lead.root }, lead.project),
            h('small', null, groups.filter(xs => xs.some(match)).length + ' 个系列 · ' + (versions.size ? versions.size + ' 个版本 · ' : '') + hits.length + ' 条 · 已归档 ' + hits.filter(x => x.archived).length)),
          h('div', { className: 'project-head' }, h('small', null, lead.root),
            h('button', { disabled: !!busy || !!preview, 'aria-pressed': lead.automatic,
              title: '只处理此项目中已核实的 Agent 调用，不清理手动会话。',
              onClick: () => request('auto', { id: lead.id, value: !lead.automatic }) },
            lead.automatic ? '自动归档 · 已开启' : '开启自动归档')),
          ...groups.map(series));
      }
      return h('div', { className: 'bridge-sessions' }, h('section', null,
        h('header', null, h('h2', null, 'Bridge 会话'), h('button', { disabled: !!busy, onClick: () => request('list') }, '刷新')),
        h('nav', { className: 'modes' }, h('button', { onClick: back }, '外派任务'), h('button', { 'aria-pressed': true }, '调用历史')),
        h('p', null, 'Agent 调用 · 按工作区和发起会话分组。同一批并行工作合为一轮。归档后原文和会话 ID 都会保留。'),
        h('nav', null, h('select', { className:'bridge-route', value: scope, 'aria-label':'归档状态', onChange: e => select(e.target.value) },
          h('option', {value:''}, '全部状态'), h('option', {value:'open'}, '未归档'), h('option',{value:'archived'}, '已归档')),
          h('input', { type:'search', value: query, placeholder:'搜索项目、系列、任务或版本', onChange:e=>search(e.target.value) }),
          h('button', { disabled: !!busy || !!preview, onClick: () => review('scan') }, '识别旧会话'),
          h('button', { disabled: !!busy || !candidates.length || !!preview, onClick: () => {
            review(candidates); choose(candidates.map(r=>r.id));
          } }, '预览归档 · ' + candidates.length)),
        preview && h('div', { className:'preview' },
          preview === 'scan' ? h('p', null, '在本机比对 AGY 派发记录、工作区和 DSH 消息，找回升级前的调用关系。只建立索引，不会立即归档。') :
          h('div', null, ...preview.map(r=>h('label',{ key:r.id },h('input',{type:'checkbox', checked:chosen.includes(r.id),
            onChange:e=>choose(e.target.checked?[...chosen,r.id]:chosen.filter(id=>id!==r.id))}), r.project + ' · ' + r.title))),
          h('footer', null, h('button', { disabled: !!busy, onClick:()=>review(null) }, '取消'),
            preview === 'scan' ? h('button', { disabled: !!busy, onClick:()=>request('scan') }, '开始识别') :
              h('button', { disabled: !!busy || !chosen.length, onClick:()=>request('archive',{ ids:chosen }) }, '确认归档 ' + chosen.length + ' 条'))),
        h('p', { role:'status' }, busy ? (busy==='scan'?'正在本机核对调用记录…':'正在处理…') : message),
        !busy && !visible.length && h('p', null, rows?.length ? '没有匹配的调用记录。' : '暂无记录。升级前用过 Bridge，可以先点「识别旧会话」。'),
        ...groupRows.map(project),
        h('p', null, '自动归档会跳过运行中、待确认、置顶、保留和人工接手的会话。已完成的调用静置 24 小时后才会整理，空会话需静置 7 天。')));
    }

    function Panel(props) {
      const [history, show] = useState(false);
      return history ? h(History, { ...props, back: () => show(false) }) : h(Outbound, { ...props, history: () => show(true) });
    }

    function Outbound({ rpc, open, history }) {
      const [data, update] = useState(null);
      const [term, search] = useState('');
      const [app, filter] = useState('');
      const [tab, select] = useState('all');
      const [version, refresh] = useState(0);
      const [error, fail] = useState('');
      useEffect(() => {
        let live = true, timer;
        async function load() {
          try {
            const next = await rpc('list', {});
            if (!live) return;
            update(next); fail('');
            timer = setTimeout(load, !next.ready || next.rows.some(row => row.active) ? 3000 : 20000);
          } catch (e) { if (live) fail(e.message || '暂时无法读取任务，请刷新。'); }
        }
        load();
        return () => { live = false; clearTimeout(timer); };
      }, [version]);
      const list = data?.rows.filter(row =>
        (!app || row.provider === app) &&
        (tab === 'all' || (tab === 'active') === row.active) &&
        [row.title, names[row.provider], row.project, row.model, row.thread, row.session].join(' ').toLowerCase().includes(term.toLowerCase())) || [];
      return h('div', { className: 'bridge-sessions' }, h('section', null,
        h('header', null, h('h2', null, 'Bridge 会话'), h('button', { onClick: () => refresh(v => v + 1) }, '刷新')),
        h('nav', { className:'modes' }, h('button', { 'aria-pressed':true }, '外派任务'), h('button', { onClick: history }, '调用历史')),
        h('p', null, '从 DSH 外派的工作。展开任务查看结果，或回到原会话继续。'),
        h('nav', null, ...Object.entries({ all: '全部', active: '进行中', done: '已结束' }).map(([key, label]) =>
          h('button', { key, 'aria-pressed': tab === key, onClick: () => select(key) }, label)),
        Object.keys(names).length > 1 && h('select', { className: 'bridge-route', 'aria-label': '按应用筛选',
          value: app, onChange: e => filter(e.target.value) }, h('option', { value: '' }, '全部应用'),
          ...Object.entries(names).map(([id, name]) => h('option', { key: id, value: id }, name))),
        h('input', { value: term, type: 'search', placeholder: '搜索任务、项目或模型', onChange: e => search(e.target.value) })),
        error && h('p', { role: 'alert' }, error),
        !error && !list.length && h('p', null, !data || !data.ready ? '正在连接 Bridge…' : data.total ? '没有匹配的任务。' :
          '还没有外派任务。可以在 DSH 输入框旁选择「优先 AGY」，然后照常发送需求。'),
        ...list.map(item => h(Row, { key: item.id, item, open, rpc })),
        data && h('small', null, '显示 ' + list.length + ' 条 · 同步任务仅保留本次启动以来的最近 100 条，后台任务读取本地记录。')));
    }
    function apply(ctx) {
      const { slots, connection, uiWorkspace } = ctx;
      const transport = connection.rpc;
      const rpc = async (method, payload) => {
        const reply = await transport.call('/api', 'bridge-panel/' + method, payload);
        if (!reply.ok) throw new Error(reply.error?.message || 'Bridge 未就绪');
        return reply.value;
      };
      slots.inject('main', () => slots.register({ name: 'main', key: panel,
        inject: () => ({ rpc, open: id => uiWorkspace.openSession(id) }) }, Panel));
      slots.inject('sidebar.panellist', () => slots.register({
        name: 'sidebar.panellist', id: panel, order: 20, label: () => 'Bridge 会话',
      }, Icon));
      slots.inject('conversation.input.right', () => slots.register({
        name: 'conversation.input.right', id: 'bridge-route', order: 50,
        inject: session => ({ session, rpc }),
      }, props => h(Route, { key: props.session, ...props })));
      ctx.effect(() => {
        const style = document.createElement('style');
        style.textContent = styles;
        document.head.append(style);
        return () => style.remove();
      }, 'bridge:panel-styles');
    }
    return { apply, inject: ['slots', 'connection', 'uiWorkspace'] };
  },
});
