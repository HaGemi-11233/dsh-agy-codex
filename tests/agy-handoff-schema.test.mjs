import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('AGY handoff draft exposes typed lists to the model', () => {
  const client = fileURLToPath(new URL('../clients/agy-plugin/bin/tri-agy-mcp.mjs', import.meta.url));
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n';
  const run = spawnSync(process.execPath, [client], {input, encoding:'utf8', timeout:10000, windowsHide:true});
  assert.equal(run.status, 0, run.stderr);
  const response = run.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(msg => msg.id === 1);
  const tool = response.result.tools.find(entry => entry.name === 'dsh_handoff_draft');
  const properties = tool.inputSchema.properties;
  for (const key of ['decisions', 'openItems', 'fileAnchors', 'inFlightJobRefs', 'inFlightJobs']) {
    const field = properties[key];
    assert.equal(field.type, 'array', key);
    assert.ok(field.items?.type || field.items?.anyOf?.length, key + ' needs items');
  }
});
