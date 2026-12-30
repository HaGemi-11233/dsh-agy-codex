/**
 * Wave P1-A: MCP publicTool() standard annotations + read-only dsh_exec_status.
 *
 * Covers both thin clients in this repo without child_process:
 *   1. every tool defined by tri-agy-mcp / tri-codex-mcp resolves a complete
 *      four-key MCP annotations object (dsh_exec destructive, dsh_exec_status
 *      read-only/idempotent);
 *   2. clients wire annotations into tools/list and keep thin-client
 *      self-containment (Codex client imports only built-ins or its own lib);
 *   3. /v1/exec/status is read-domain and ticket-free, enforces clientId +
 *      callerSessionId ownership (403 JOB_OWNERSHIP_DENIED), and the legacy
 *      dsh_exec({jobId}) lookup does not consume a one-shot ticket.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HEALTH_FILE_ENV,
  HOST_SECRET_ENV,
  startUnifiedBridgeServer,
} from '../dsh-plugin/lib/core/bridge-server.mjs';
import { IMPORT_CODEX_TRUSTED_ENV, READONLY_WORKSPACES_FILE_ENV } from '../dsh-plugin/lib/core/readonly-roots.mjs';
import * as agyCatalog from '../clients/agy-plugin/bin/lib/tool-catalog.mjs';
import * as codexCatalog from '../clients/codex-plugin/bin/lib/tool-catalog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const AGY_CLIENT_DIR = path.join(REPO_ROOT, 'clients', 'agy-plugin');
const CODEX_CLIENT_DIR = path.join(REPO_ROOT, 'clients', 'codex-plugin');
const AGY_MCP = path.join(AGY_CLIENT_DIR, 'bin', 'tri-agy-mcp.mjs');
const CODEX_MCP = path.join(CODEX_CLIENT_DIR, 'bin', 'tri-codex-mcp.mjs');

const ANNOTATION_KEYS = Object.freeze(['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint']);

function extractToolNames(source) {
  const start = source.indexOf('const TOOLS = [');
  assert.ok(start >= 0, 'TOOLS definition must exist');
  const end = source.indexOf('\n];', start);
  assert.ok(end > start, 'TOOLS definition must close');
  const block = source.slice(start, end);
  return [...block.matchAll(/^ {4}name: '([^']+)'/gm)].map((match) => match[1]);
}

function assertValidAnnotations(toolName, annotations, label) {
  assert.ok(annotations && typeof annotations === 'object', `${label} ${toolName} needs annotations`);
  assert.deepEqual(
    Object.keys(annotations).sort(),
    [...ANNOTATION_KEYS].sort(),
    `${label} ${toolName} annotations keys must be complete`,
  );
  for (const key of ANNOTATION_KEYS) {
    assert.equal(typeof annotations[key], 'boolean', `${label} ${toolName}.${key} must be boolean`);
  }
}

function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    ...(opts.headers || {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(20_000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

const auth = (secret) => ({ authorization: `Bearer ${secret}` });

test('tools/list contract: every tri-agy-mcp and tri-codex-mcp tool has valid standard annotations', () => {
  const cases = [
    { label: 'tri-agy-mcp', file: AGY_MCP, catalog: agyCatalog },
    { label: 'tri-codex-mcp', file: CODEX_MCP, catalog: codexCatalog },
  ];
  for (const item of cases) {
    const source = fs.readFileSync(item.file, 'utf8');
    const names = extractToolNames(source);
    assert.ok(names.length >= 20, `${item.label} should define the full catalogue`);
    assert.ok(names.includes('dsh_exec_status'), `${item.label} must define dsh_exec_status`);
    assert.ok(names.includes('dsh_exec'), `${item.label} must define dsh_exec`);

    for (const name of names) {
      const annotations = item.catalog.getMcpAnnotations(name);
      assertValidAnnotations(name, annotations, item.label);
    }
    assert.deepEqual(item.catalog.getMcpAnnotations('dsh_exec'), {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    assert.deepEqual(item.catalog.getMcpAnnotations('dsh_exec_status'), {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  }
});

test('clients wire annotations into tools/list and keep self-contained imports', () => {
  const agySource = fs.readFileSync(AGY_MCP, 'utf8');
  const codexSource = fs.readFileSync(CODEX_MCP, 'utf8');

  assert.match(agySource, /import\s*\{\s*getMcpAnnotations\s*\}\s*from\s*'\.\/lib\/tool-catalog\.mjs'/);
  assert.match(agySource, /tool\.annotations\s*=\s*annotations/);
  assert.match(agySource, /dsh_exec_status:\s*\{\s*scope:\s*'read'[^}]*path:\s*'\/v1\/exec\/status'/);

  assert.match(codexSource, /import\s*\{\s*getMcpAnnotations\s*\}\s*from\s*'\.\/lib\/tool-catalog\.mjs'/);
  assert.match(codexSource, /const annotations\s*=\s*getMcpAnnotations\(tool\.name\)/);
  assert.match(codexSource, /return\s*\{[\s\S]{0,200}?annotations,\s*\};/);
  assert.match(codexSource, /name:\s*'dsh_exec_status'[\s\S]{0,120}?scope:\s*'read'/);
  assert.match(codexSource, /route:\s*'\/v1\/exec\/status'/);

  const specifiers = [...codexSource.matchAll(/^\s*import\s+[^'"]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.ok(specifiers.includes('./lib/tool-catalog.mjs'));
  assert.deepEqual(
    specifiers.filter((specifier) => specifier.startsWith('./')).sort(),
    [
      './lib/economy-guard.mjs',
      './lib/host-budget.mjs',
      './lib/sparse-response.mjs',
      './lib/tool-catalog.mjs',
      './lib/wait-timeout.mjs',
    ],
    'local helpers must match the shipped whitelist',
  );
  for (const specifier of specifiers) {
    assert.ok(specifier.startsWith('node:') || specifier.startsWith('./'), `unexpected import ${specifier}`);
    if (specifier.startsWith('./')) {
      const resolved = path.resolve(path.dirname(CODEX_MCP), specifier);
      assert.equal(resolved.startsWith(CODEX_CLIENT_DIR + path.sep), true, `${specifier} must stay inside client dir`);
      assert.equal(fs.existsSync(resolved), true, `${specifier} must ship with the client`);
    }
  }
  assert.equal(/from\s+['"][^'"]*dsh-plugin/.test(codexSource), false, 'codex client must not import dsh-plugin');
});

test('dsh_exec_status is read-domain, ticket-free, and enforces client/session job ownership', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p1a-codex-'));
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const savedEnv = {
    [IMPORT_CODEX_TRUSTED_ENV]: process.env[IMPORT_CODEX_TRUSTED_ENV],
    [READONLY_WORKSPACES_FILE_ENV]: process.env[READONLY_WORKSPACES_FILE_ENV],
    [HEALTH_FILE_ENV]: process.env[HEALTH_FILE_ENV],
    [HOST_SECRET_ENV]: process.env[HOST_SECRET_ENV],
  };
  process.env[IMPORT_CODEX_TRUSTED_ENV] = 'off';
  process.env[READONLY_WORKSPACES_FILE_ENV] = path.join(sandbox, 'readonly-workspaces.json');
  delete process.env[HEALTH_FILE_ENV];
  delete process.env[HOST_SECRET_ENV];

  const stubDriver = (provider) => ({
    probe: async () => ({ available: true, provider }),
    consult: async () => ({ ok: true, provider, action: 'consult', text: 'stub' }),
    review: async () => ({ ok: true, provider, action: 'review', text: 'stub' }),
  });

  let server;
  t.after(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      await server?.close();
    } catch {
      /* best effort */
    }
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  server = await startUnifiedBridgeServer({
    pluginRoot: path.join(REPO_ROOT, 'dsh-plugin'),
    host: '127.0.0.1',
    port: 0,
    discoveryDir: path.join(sandbox, 'discovery'),
    jobsRoot: path.join(sandbox, 'jobs'),
    healthFile: path.join(sandbox, 'bridge-health.json'),
    allowedWorkspaces: [workspace],
    requireServerTicket: true,
    agyDriver: stubDriver('agy'),
    codexDriver: stubDriver('codex'),
  });

  const agy = server.clients.agy;
  const codex = server.clients.codex;
  const base = server.url;

  const submitTicket = server.issueExecTicket({ scope: 'exec' });
  const submitted = await requestJson(`${base}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(agy.execSecret), 'x-exec-ticket': submitTicket.ticket },
    body: {
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 20)'],
      cwd: workspace,
      async: true,
      callerSessionId: 'caller-p1a',
    },
  });
  assert.equal(submitted.status, 200, submitted.text);
  const jobId = submitted.json.jobId;
  assert.equal(typeof jobId, 'string');

  // Read-domain status via read secret, without any ticket.
  const ownStatus = await requestJson(`${base}/v1/exec/status`, {
    method: 'POST',
    headers: auth(agy.readSecret),
    body: { jobId, callerSessionId: 'caller-p1a' },
  });
  assert.equal(ownStatus.status, 200, ownStatus.text);
  assert.equal(ownStatus.json.ok, true);

  // Legacy dsh_exec({jobId}) lookup carrying a ticket must not consume it.
  const probeTicket = server.issueExecTicket({ scope: 'exec' });
  const legacyStatus = await requestJson(`${base}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(agy.execSecret), 'x-exec-ticket': probeTicket.ticket },
    body: { jobId, callerSessionId: 'caller-p1a' },
  });
  assert.equal(legacyStatus.status, 200, legacyStatus.text);

  const reuse = await requestJson(`${base}/bridge/exec`, {
    method: 'POST',
    headers: { ...auth(agy.execSecret), 'x-exec-ticket': probeTicket.ticket },
    body: {
      file: path.join(workspace, 'missing-script.mjs'),
      cwd: workspace,
      callerSessionId: 'caller-p1a',
    },
  });
  assert.notEqual(reuse.status, 403, reuse.text);
  assert.notEqual(reuse.json?.code, 'EXEC_TICKET_REQUIRED', 'status lookups must never consume a ticket');

  const foreignClient = await requestJson(`${base}/v1/exec/status`, {
    method: 'POST',
    headers: auth(codex.readSecret),
    body: { jobId, callerSessionId: 'caller-p1a' },
  });
  assert.equal(foreignClient.status, 403, foreignClient.text);
  assert.equal(foreignClient.json.code, 'JOB_OWNERSHIP_DENIED');

  const foreignSession = await requestJson(`${base}/v1/exec/status`, {
    method: 'POST',
    headers: auth(agy.readSecret),
    body: { jobId, callerSessionId: 'caller-p1a-other' },
  });
  assert.equal(foreignSession.status, 403, foreignSession.text);
  assert.equal(foreignSession.json.code, 'JOB_OWNERSHIP_DENIED');

  const legacyForeign = await requestJson(`${base}/bridge/exec`, {
    method: 'POST',
    headers: auth(codex.execSecret),
    body: { jobId, callerSessionId: 'caller-p1a' },
  });
  assert.equal(legacyForeign.status, 403, legacyForeign.text);
  assert.equal(legacyForeign.json.code, 'JOB_OWNERSHIP_DENIED');
});
