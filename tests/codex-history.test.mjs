import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addCodexReceipt, readCodexReceipts } from '../dsh-plugin/lib/core/codex-history.mjs';
import { matchAgentSession } from '../dsh-plugin/lib/core/agent-history.mjs';

const origin = '01991000-0000-7000-8000-0123456789ab';
const cwd = os.tmpdir(), sessionId = 'old-session', prompt = 'Check the session list';
const event = { type:'user/message', time:1234, data:{ source:{kind:'user',rpcId:'opaque'},content:prompt } };
const snapshot = { header:{ id:sessionId,cwd }, events:[event] };
const result = { ok:true, clientId:'codex', sessionId, workspaceRoot:cwd, reused:false, promptSent:true };
function receipt(changes = {}, overrides = {}) {
  return { type:'item_completed', thread_id:origin, started_at_ms:1234,
    item:{ type:'McpToolCall', server:'tri_bridge', tool:'dsh_create_session', status:'completed',
      arguments:{ cwd,prompt,title:'Test v1.0' },
      result:{ isError:false, content:[{type:'text',text:'HTTP 200\n'+JSON.stringify({...result,...changes})}] },
      ...overrides } };
}
test('Codex receipt requires a confirmed create and exact DSH id, workspace and first input', () => {
  for (const record of [receipt({sessionId:'other'}),receipt({workspaceRoot:path.join(cwd,'other')}),
    receipt({reused:true}),receipt({promptSent:false}),receipt({clientId:'agy'}),receipt({ok:false}),
    receipt({},{server:'other'}),receipt({},{status:'failed'}),receipt({},{arguments:{cwd,prompt,sessionId}}),
    receipt({},{arguments:{cwd,prompt:'another message'}}),{...receipt(),thread_id:'other'},
    {...receipt(),started_at_ms:700000}]) {
    const index = new Map();
    addCodexReceipt(index,record,origin);
    assert.equal(matchAgentSession(snapshot,index),null);
  }
});
test('Codex older and current receipts group by thread and do not hide an unverified follow-up', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'bridge-receipts-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  for (const dir of ['sessions/2027/01/01','archived_sessions']) {
    const folder=path.join(home,dir);
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'rollout-test-'+origin+'.jsonl'),'{incomplete\n'+JSON.stringify({payload:receipt()}));
  }
  fs.writeFileSync(path.join(home,'session_index.jsonl'),JSON.stringify({id:origin,thread_name:'Test project'}));
  const index=await readCodexReceipts(new Map(),home);
  assert.equal([...index.values()][0].length,2);
  const row=matchAgentSession(snapshot,index);
  assert.equal(row.sourceConversationId,origin);
  assert.equal(row.sourceApp,'Codex');
  assert.equal(row.seriesTitle,'Test project');
  assert.equal(row.keep,false);
  assert.equal(matchAgentSession({...snapshot,events:[event,event]},index).keep,true);
  assert.equal(matchAgentSession({...snapshot,events:[event,{type:'command/run'}]},index).keep,true);
});
