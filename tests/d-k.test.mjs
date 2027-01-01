/**
 * Batch D (scheme A) Wave 1 - Chunk K acceptance:
 * AGY local ConversationService track-A client base.
 *
 * Every test uses an ephemeral loopback HTTP server on 127.0.0.1:0 and an
 * isolated env object. No child processes are spawned and no real host LS,
 * HOME or USERPROFILE files are read or written.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CODEX_MODULE = path.join(
  REPO_ROOT,
  'clients',
  'agy-plugin',
  'bin',
  'lib',
  'conversation-service.mjs',
);
const BRIDGE_MODULE = path.join(
  REPO_ROOT,
  'agy-plugin',
  'bin',
  'lib',
  'conversation-service.mjs',
);
const OWN_MODULE = fs.existsSync(CODEX_MODULE) ? CODEX_MODULE : BRIDGE_MODULE;
const CODEX_PATH = fs.existsSync(CODEX_MODULE)
  ? CODEX_MODULE
  : path.resolve(
    REPO_ROOT,
    '..',
    'dsh-agy-codex',
    'clients',
    'agy-plugin',
    'bin',
    'lib',
    'conversation-service.mjs',
  );
const BRIDGE_PATH = fs.existsSync(BRIDGE_MODULE)
  ? BRIDGE_MODULE
  : path.resolve(
    REPO_ROOT,
    '..',
    'dsh-agy-bridge',
    'agy-plugin',
    'bin',
    'lib',
    'conversation-service.mjs',
  );

const moduleApi = await import(pathToFileURL(OWN_MODULE).href);
const {
  createConversationServiceClient,
  buildSafeCreateConversationRequest,
  redactCsrf,
  createEmptyHandoffConversation,
  reconcileUncertainConversation,
  setConversationArchived,
  archiveConversation,
  unarchiveConversation,
  probeAvailability,
} = moduleApi;

const TOKEN = 'csrf-secret-DK-7f3c1b7a9e2d';
const REDACTED = '[REDACTED_CSRF]';
const SERVICE_PREFIX = '/product.v1.ConversationService/';

function sendJson(res, payload, status = 200) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function startMock(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('error', () => {});
    res.on('error', () => {});
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = rawBody === '' ? {} : JSON.parse(rawBody);
      } catch {
        body = null;
      }
      const url = String(req.url || '');
      const method = url.startsWith(SERVICE_PREFIX) ? url.slice(SERVICE_PREFIX.length) : null;
      const record = {
        method,
        url,
        headers: req.headers,
        rawBody,
        body,
      };
      requests.push(record);
      Promise.resolve()
        .then(() => handler(record, res, req))
        .catch(() => {
          try {
            if (!res.writableEnded) {
              res.statusCode = 500;
              res.end();
            }
          } catch {
            /* ignore */
          }
        });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  const address = server.address();
  return {
    server,
    port: address.port,
    requests,
    env: {
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${address.port}`,
      ANTIGRAVITY_CSRF_TOKEN: TOKEN,
    },
  };
}

function sourceConversation(id, projectId, environmentId) {
  return {
    conversation: {
      id,
      title: 'Source conversation',
      metadata: {
        projectId,
        environmentId,
      },
      state: { runState: 'RUN_STATE_IDLE' },
    },
  };
}

/* -------------------------------------------------------------------------- *
 * 1. billing guard
 * -------------------------------------------------------------------------- */

test('D-K 1: billing guard blocks message fields before any network and keeps the Create body whitelist-only', async (t) => {
  const mock = await startMock(t, (record, res) => {
    sendJson(res, {});
  });
  const client = createConversationServiceClient({ env: mock.env });

  const forbiddenValues = [
    ['prompt', undefined],
    ['prompt', []],
    ['prompt', ''],
    ['initialPrompt', 'hello'],
    ['messages', [{ role: 'user', content: 'hi' }]],
    ['draft', 'draft text'],
    ['brief', 'brief text'],
  ];
  for (const [field, value] of forbiddenValues) {
    assert.throws(
      () => buildSafeCreateConversationRequest({
        projectId: 'proj-a',
        environmentId: 'env-a',
        title: 'Handoff',
        [field]: value,
      }),
      (error) => error?.code === 'BILLING_GUARD_VIOLATION',
      `builder must reject ${field}`,
    );
  }
  assert.throws(
    () => buildSafeCreateConversationRequest({
      projectId: 'proj-a',
      environmentId: 'env-a',
      metadata: { messages: [] },
    }),
    (error) => error?.code === 'BILLING_GUARD_VIOLATION',
  );

  for (const value of [undefined, [], '']) {
    await assert.rejects(
      () => client.createEmptyHandoffConversation({
        sourceConversationId: 'src-1',
        title: 'Handoff',
        prompt: value,
      }),
      (error) => error?.code === 'BILLING_GUARD_VIOLATION',
    );
  }
  await assert.rejects(
    () => client.rpc('CreateConversation', {
      projectId: 'proj-a',
      environmentId: 'env-a',
      title: 'Handoff',
      prompt: [],
    }),
    (error) => error?.code === 'BILLING_GUARD_VIOLATION',
  );
  assert.equal(mock.requests.length, 0, 'no request may be sent before the guard rejects');

  const built = buildSafeCreateConversationRequest({
    projectId: 'proj-a',
    environmentId: 'env-a',
    title: 'Handoff',
    tags: ['handoff'],
    model: 'ignored-model',
    sourceConversationId: 'src-1',
  });
  assert.deepEqual(Object.keys(built).sort(), ['environmentId', 'projectId', 'tags', 'title']);
  assert.deepEqual(built, {
    projectId: 'proj-a',
    environmentId: 'env-a',
    title: 'Handoff',
    tags: ['handoff'],
  });
  const serialized = JSON.stringify(built);
  assert.equal(serialized.includes('"prompt"'), false);
  const optionalOmitted = buildSafeCreateConversationRequest({
    projectId: 'proj-a',
    environmentId: 'env-a',
  });
  assert.deepEqual(Object.keys(optionalOmitted).sort(), ['environmentId', 'projectId']);
});

/* -------------------------------------------------------------------------- *
 * 2. empty handoff creation
 * -------------------------------------------------------------------------- */

test('D-K 2: empty handoff inherits project/environment and verifies an idle readback', async (t) => {
  const mock = await startMock(t, (record, res) => {
    if (record.method === 'GetConversation') {
      if (record.body?.conversationId === 'src-1') {
        sendJson(res, sourceConversation('src-1', 'proj-A', 'env-1'));
        return;
      }
      if (record.body?.conversationId === 'new-1') {
        sendJson(res, {
          conversation: {
            id: 'new-1',
            title: 'Handoff D-K',
            metadata: { projectId: 'proj-A', environmentId: 'env-1' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        });
        return;
      }
      sendJson(res, {});
      return;
    }
    if (record.method === 'CreateConversation') {
      sendJson(res, {
        conversation: {
          id: 'new-1',
          title: record.body.title,
          metadata: {
            projectId: record.body.projectId,
            environmentId: record.body.environmentId,
          },
          state: { runState: 'RUN_STATE_IDLE' },
        },
      });
      return;
    }
    sendJson(res, {});
  });
  const client = createConversationServiceClient({ env: mock.env });
  const result = await client.createEmptyHandoffConversation({
    sourceConversationId: 'src-1',
    title: 'Handoff D-K',
    tags: ['handoff', 'batch-d'],
    expectedProjectId: 'proj-A',
    timeoutMs: 2_000,
  });

  assert.deepEqual(result, {
    ok: true,
    status: 'session_created',
    sourceConversationId: 'src-1',
    targetConversationId: 'new-1',
    projectId: 'proj-A',
    environmentId: 'env-1',
    runState: 'RUN_STATE_IDLE',
    verified: true,
  });
  assert.deepEqual(
    mock.requests.map((request) => request.method),
    ['GetConversation', 'CreateConversation', 'GetConversation'],
  );
  const createRequest = mock.requests[1];
  assert.deepEqual(Object.keys(createRequest.body).sort(), [
    'environmentId',
    'projectId',
    'tags',
    'title',
  ]);
  assert.deepEqual(createRequest.body, {
    projectId: 'proj-A',
    environmentId: 'env-1',
    title: 'Handoff D-K',
    tags: ['handoff', 'batch-d'],
  });
  assert.equal(createRequest.rawBody.includes('"prompt"'), false);
  for (const request of mock.requests) {
    assert.equal(request.headers['x-codeium-csrf-token'], TOKEN);
    assert.match(String(request.headers['content-type']), /^application\/json/);
    assert.match(
      request.url,
      /^\/product\.v1\.ConversationService\/(GetConversation|CreateConversation)$/,
    );
  }
});

test('desktop project-only handoff accepts verified idle peers without loosening direct Create', async t => {
  let state = 'RUN_STATE_IDLE', project = 'workspace', targetId = 'new';
  const mock = await startMock(t, (req, res) => {
    if (req.method === 'CreateConversation') return sendJson(res, { id: 'new' });
    const source = req.body.conversationId === 'old';
    sendJson(res, { id:source?'old':targetId, metadata:{projectId:source?'workspace':project},
      state:{runState:source?state:'RUN_STATE_IDLE'} });
  });
  const client = createConversationServiceClient({ env:mock.env });
  const handoff = () => client.createEmptyHandoffConversation({
    sourceConversationId:'old', requireIdleSource:true, title:'续接',
  });
  await assert.rejects(client.createConversation({projectId:'workspace'}), /environmentId/);
  await assert.rejects(client.createConversation({projectId:'workspace',prompt:'do not send'}));
  assert.equal(mock.requests.length,0);
  assert.equal((await handoff()).verified,true);
  assert.deepEqual(mock.requests.find(x=>x.method==='CreateConversation').body,{projectId:'workspace',title:'续接'});
  project='elsewhere';
  assert.equal((await handoff()).errorCode,'TARGET_METADATA_MISMATCH');
  project='workspace';targetId='different';
  assert.equal((await handoff()).errorCode,'TARGET_METADATA_MISMATCH');
  state='RUN_STATE_RUNNING';
  assert.equal((await handoff()).ok,false);
  assert.equal(mock.requests.filter(x=>x.method==='CreateConversation').length,3);
});

test('D-K 3: flat metadata fallback plus project mismatch / missing metadata guards', async (t) => {
  const mock = await startMock(t, (record, res) => {
    if (record.method === 'GetConversation') {
      switch (record.body?.conversationId) {
        case 'src-flat':
          sendJson(res, {
            metadata: { project_id: 'proj-B', environment_id: 'env-2' },
            state: { runState: 'IDLE' },
            title: 'Flat source',
          });
          return;
        case 'src-missing':
          sendJson(res, {
            conversation: { id: 'src-missing', metadata: { projectId: 'proj-A' } },
          });
          return;
        case 'src-other':
          sendJson(res, sourceConversation('src-other', 'proj-OTHER', 'env-1'));
          return;
        case 'new-flat':
          sendJson(res, {
            metadata: { projectId: 'proj-B', environmentId: 'env-2' },
            state: { runState: 'RUN_STATE_IDLE' },
          });
          return;
        default:
          sendJson(res, {});
          return;
      }
    }
    if (record.method === 'CreateConversation') {
      sendJson(res, { conversationId: 'new-flat' });
      return;
    }
    sendJson(res, {});
  });
  const client = createConversationServiceClient({ env: mock.env });

  const mismatch = await client.createEmptyHandoffConversation({
    sourceConversationId: 'src-other',
    title: 'Cross project',
    expectedProjectId: 'proj-A',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errorCode, 'WORKSPACE_PROJECT_MISMATCH');
  assert.equal(mismatch.projectId, 'proj-OTHER');
  assert.equal(mismatch.expectedProjectId, 'proj-A');

  const missing = await client.createEmptyHandoffConversation({
    sourceConversationId: 'src-missing',
    title: 'Missing env',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, 'SOURCE_METADATA_MISSING');
  assert.equal(mock.requests.filter((request) => request.method === 'CreateConversation').length, 0);

  const flat = await createEmptyHandoffConversation({
    sourceConversationId: 'src-flat',
    title: 'Flat handoff',
  }, { env: mock.env });
  assert.equal(flat.ok, true);
  assert.equal(flat.status, 'session_created');
  assert.equal(flat.projectId, 'proj-B');
  assert.equal(flat.environmentId, 'env-2');
  assert.equal(flat.targetConversationId, 'new-flat');
  assert.equal(flat.runState, 'RUN_STATE_IDLE');
  assert.equal(flat.verified, true);
  assert.equal(mock.requests.filter((request) => request.method === 'CreateConversation').length, 1);
});

/* -------------------------------------------------------------------------- *
 * 3. timeout / reset uncertainty + reconciliation
 * -------------------------------------------------------------------------- */

test('D-K 4: Create timeout is create_uncertain and reconciliation reuses the session without a second create', async (t) => {
  const oldConversation = {
    id: 'old-session',
    title: 'Timeout handoff',
    createdAt: Date.now() - 120_000,
    metadata: { projectId: 'proj-A', environmentId: 'env-1' },
    state: { runState: 'RUN_STATE_IDLE' },
  };
  let created = null;
  let createDispatched = false;
  const mock = await startMock(t, (record, res) => {
    if (record.method === 'GetConversation' && record.body?.conversationId === 'src-1') {
      sendJson(res, sourceConversation('src-1', 'proj-A', 'env-1'));
      return;
    }
    if (record.method === 'CreateConversation') {
      createDispatched = true;
      created = {
        id: 'uncertain-1',
        title: record.body.title,
        createdAt: Date.now(),
        metadata: {
          projectId: record.body.projectId,
          environmentId: record.body.environmentId,
        },
        state: { runState: 'RUN_STATE_IDLE' },
      };
      // Deliberately never respond: the client must time out and treat the
      // outcome as uncertain instead of retrying CreateConversation.
      return;
    }
    if (record.method === 'ListConversations') {
      sendJson(res, { conversations: [oldConversation, created] });
      return;
    }
    sendJson(res, {});
  });
  const client = createConversationServiceClient({ env: mock.env });
  const result = await client.createEmptyHandoffConversation({
    sourceConversationId: 'src-1',
    title: 'Timeout handoff',
    tags: ['handoff'],
    timeoutMs: 100,
  });

  assert.equal(createDispatched, true);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'create_uncertain');
  assert.equal(result.errorCode, 'CREATE_UNCERTAIN');
  assert.equal(result.projectId, 'proj-A');
  assert.equal(result.environmentId, 'env-1');
  assert.equal(result.title, 'Timeout handoff');
  assert.equal(typeof result.startedAt, 'number');
  assert.equal(Object.hasOwn(result, 'targetConversationId'), false);
  assert.equal(
    mock.requests.filter((request) => request.method === 'CreateConversation').length,
    1,
  );

  const reconciled = await client.reconcileUncertainConversation({
    projectId: result.projectId,
    environmentId: result.environmentId,
    title: result.title,
    startedAt: result.startedAt,
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.found, true);
  assert.equal(reconciled.reused, true);
  assert.equal(reconciled.conversationId, 'uncertain-1');
  assert.equal(reconciled.targetConversationId, 'uncertain-1');
  assert.equal(reconciled.verified, true);
  assert.equal(reconciled.runState, 'RUN_STATE_IDLE');
  assert.equal(reconciled.projectId, 'proj-A');
  assert.equal(reconciled.environmentId, 'env-1');
  assert.equal(
    mock.requests.filter((request) => request.method === 'CreateConversation').length,
    1,
    'reconciliation must never issue a second CreateConversation',
  );
  assert.equal(
    mock.requests.filter((request) => request.method === 'ListConversations').length,
    1,
  );

  const outOfWindow = await reconcileUncertainConversation({
    projectId: result.projectId,
    environmentId: result.environmentId,
    title: result.title,
    startedAt: result.startedAt + 120_000,
  }, { env: mock.env });
  assert.equal(outOfWindow.ok, false);
  assert.equal(outOfWindow.found, false);
  assert.equal(outOfWindow.errorCode, 'RECONCILE_NOT_FOUND');
});

test('D-K 4b: a connection reset during Create also returns create_uncertain with no retry', async (t) => {
  const mock = await startMock(t, (record, res, req) => {
    if (record.method === 'GetConversation') {
      sendJson(res, sourceConversation('src-1', 'proj-A', 'env-1'));
      return;
    }
    if (record.method === 'CreateConversation') {
      req.socket.destroy();
      return;
    }
    sendJson(res, {});
  });
  const client = createConversationServiceClient({ env: mock.env });
  const result = await client.createEmptyHandoffConversation({
    sourceConversationId: 'src-1',
    title: 'Reset handoff',
    timeoutMs: 2_000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'create_uncertain');
  assert.equal(result.errorCode, 'CREATE_UNCERTAIN');
  assert.equal(
    mock.requests.filter((request) => request.method === 'CreateConversation').length,
    1,
  );
});

/* -------------------------------------------------------------------------- *
 * 4. CSRF header, SSRF guard, probe states, redaction
 * -------------------------------------------------------------------------- */

test('D-K 5: CSRF header, loopback SSRF guard, probe states and global redaction', async (t) => {
  const mock = await startMock(t, (record, res) => {
    if (record.method === 'ListConversations') {
      sendJson(res, { conversations: [] });
      return;
    }
    if (record.method === 'GetConversation') {
      if (record.body?.conversationId === 'echo-ok') {
        sendJson(res, {
          conversation: {
            id: 'echo-ok',
            metadata: { projectId: 'p', environmentId: 'e' },
            debug: { token: TOKEN, text: `token=${TOKEN}` },
          },
        });
        return;
      }
      if (record.body?.conversationId === 'echo-error') {
        sendJson(res, { error: `CSRF rejected for ${TOKEN}` }, 500);
        return;
      }
    }
    sendJson(res, {});
  });
  const client = createConversationServiceClient({ env: mock.env });
  assert.equal(client.csrfToken, undefined);
  assert.equal(Object.values(client).some((value) => typeof value === 'string'), false);
  assert.equal(inspect(client, { depth: 2 }).includes(TOKEN), false);
  assert.equal(client.redactCsrf(`leak ${TOKEN}`), 'leak [REDACTED_CSRF]');
  assert.equal(redactCsrf(`leak ${TOKEN}`, TOKEN), 'leak [REDACTED_CSRF]');
  assert.equal(redactCsrf(`leak ${TOKEN}`, { env: mock.env }), 'leak [REDACTED_CSRF]');

  const topProbe = await probeAvailability({ env: mock.env });
  assert.equal(topProbe.available, true);
  assert.equal(topProbe.capabilityState, 'verified');
  assert.match(topProbe.endpointFingerprint, /^[0-9a-f]{16}$/);

  const probe = await client.probeAvailability();
  assert.equal(probe.available, true);
  assert.equal(probe.capabilityState, 'verified');
  assert.match(probe.endpointFingerprint, /^[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(probe).includes(TOKEN), false);
  assert.equal(inspect(probe).includes(TOKEN), false);
  const listRequest = mock.requests.find((request) => request.method === 'ListConversations');
  assert.equal(listRequest.headers['x-codeium-csrf-token'], TOKEN);

  const success = await client.getConversation({ conversationId: 'echo-ok' });
  assert.equal(JSON.stringify(success).includes(TOKEN), false);
  assert.equal(JSON.stringify(success).includes(REDACTED), true);
  assert.equal(success.conversation.debug.token, REDACTED);

  await assert.rejects(
    () => client.getConversation({ conversationId: 'echo-error' }),
    (error) => {
      assert.equal(error.code, 'RPC_HTTP_ERROR');
      assert.match(error.message, /\[REDACTED_CSRF\]/);
      assert.equal(inspect(error, { depth: 5 }).includes(TOKEN), false);
      const dumped = JSON.stringify({
        message: error.message,
        cause: error.cause?.message,
        ...Object.fromEntries(Object.entries(error)),
      });
      assert.equal(dumped.includes(TOKEN), false);
      return true;
    },
  );

  const missing = await createConversationServiceClient({ env: {} }).probeAvailability();
  assert.equal(missing.available, false);
  assert.equal(missing.capabilityState, 'unsupported');
  assert.equal(missing.reasonCode, 'MISSING_LS_ADDRESS');

  const noToken = await createConversationServiceClient({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5352' },
  }).probeAvailability();
  assert.equal(noToken.available, false);
  assert.equal(noToken.capabilityState, 'unsupported');
  assert.equal(noToken.reasonCode, 'MISSING_CSRF_TOKEN');

  for (const address of [
    'http://192.168.1.10:5352',
    'evil.example:5352',
    'localhost.evil.example:5352',
    'http://127.0.0.1.evil.example:5352',
  ]) {
    const blocked = await createConversationServiceClient({
      env: { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: TOKEN },
    }).probeAvailability();
    assert.equal(blocked.available, false, address);
    assert.equal(blocked.capabilityState, 'unsupported', address);
    assert.equal(blocked.reasonCode, 'NON_LOOPBACK_ADDRESS', address);
    assert.equal(JSON.stringify(blocked).includes(TOKEN), false, address);
  }

  const blockedRpc = createConversationServiceClient({
    env: { ANTIGRAVITY_LS_ADDRESS: 'http://10.0.0.8:5352', ANTIGRAVITY_CSRF_TOKEN: TOKEN },
  });
  await assert.rejects(
    () => blockedRpc.getConversation({ conversationId: 'x' }),
    (error) => {
      assert.equal(error.code, 'CONVERSATION_SERVICE_UNAVAILABLE');
      assert.equal(error.reasonCode, 'NON_LOOPBACK_ADDRESS');
      assert.equal(inspect(error).includes(TOKEN), false);
      return true;
    },
  );

  let probeCalls = 0;
  for (const address of ['127.0.0.1:9', 'http://127.0.0.1:9', 'localhost:9', '[::1]:9']) {
    const injectedArgs = [];
    const injected = createConversationServiceClient({
      env: { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: TOKEN },
      probe: async (args) => {
        probeCalls += 1;
        injectedArgs.push(args);
        return true;
      },
    });
    const injectedProbeResult = await injected.probeAvailability();
    assert.equal(injectedProbeResult.available, true, address);
    assert.equal(injectedProbeResult.capabilityState, 'verified', address);
    assert.match(injectedProbeResult.endpointFingerprint, /^[0-9a-f]{16}$/);
    assert.equal(inspect(injectedArgs).includes(TOKEN), false, address);
    assert.equal(JSON.stringify(injectedProbeResult).includes(TOKEN), false, address);
  }
  assert.equal(probeCalls, 4);

  const failing = createConversationServiceClient({
    env: mock.env,
    probe: async () => ({ available: false, reasonCode: `BAD_${TOKEN}` }),
  });
  const failedProbe = await failing.probeAvailability();
  assert.equal(failedProbe.available, false);
  assert.equal(failedProbe.capabilityState, 'unverified');
  assert.equal(JSON.stringify(failedProbe).includes(TOKEN), false);

  const echoMock = await startMock(t, (record, res) => {
    sendJson(res, { error: `probe token ${TOKEN}` }, 500);
  });
  const echoClient = createConversationServiceClient({ env: echoMock.env });
  const failedServerProbe = await echoClient.probeAvailability();
  assert.equal(failedServerProbe.available, false);
  assert.equal(failedServerProbe.capabilityState, 'unverified');
  assert.equal(JSON.stringify(failedServerProbe).includes(TOKEN), false);
});

/* -------------------------------------------------------------------------- *
 * 5. archive / unarchive
 * -------------------------------------------------------------------------- */

test('D-K 6: archive and unarchive submit only annotations.archived and verify readback', async (t) => {
  const state = {
    c1: {
      id: 'c1',
      title: 'Keep my title',
      tags: ['keep-tag'],
      pinned: true,
      starred: true,
      metadata: { projectId: 'proj-A', environmentId: 'env-1' },
      annotations: { archived: false, note: 'keep-note' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
    stubborn: {
      id: 'stubborn',
      title: 'Stubborn',
      metadata: { projectId: 'proj-A', environmentId: 'env-1' },
      annotations: { archived: false },
      state: { runState: 'RUN_STATE_IDLE' },
    },
  };
  const mock = await startMock(t, (record, res) => {
    if (record.method === 'GetConversation') {
      const conversation = state[record.body?.conversationId];
      sendJson(res, conversation ? { conversation } : {});
      return;
    }
    if (record.method === 'UpdateConversation') {
      const target = state[record.body?.conversationId];
      if (
        target &&
        record.body?.conversationId !== 'stubborn' &&
        record.body?.annotations &&
        Object.hasOwn(record.body.annotations, 'archived')
      ) {
        target.annotations.archived = record.body.annotations.archived;
      }
      sendJson(res, { ok: true });
      return;
    }
    sendJson(res, {});
  });
  const client = createConversationServiceClient({ env: mock.env });

  const archived = await client.archiveConversation({ conversationId: 'c1' });
  assert.deepEqual(archived, {
    ok: true,
    verified: true,
    conversationId: 'c1',
    archived: true,
    runState: 'RUN_STATE_IDLE',
  });
  const updates = mock.requests.filter((request) => request.method === 'UpdateConversation');
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].body, {
    conversationId: 'c1',
    annotations: { archived: true },
  });
  assert.deepEqual(Object.keys(updates[0].body).sort(), ['annotations', 'conversationId']);
  assert.deepEqual(Object.keys(updates[0].body.annotations), ['archived']);
  assert.equal(state.c1.title, 'Keep my title');
  assert.deepEqual(state.c1.tags, ['keep-tag']);
  assert.equal(state.c1.pinned, true);
  assert.equal(state.c1.starred, true);
  assert.equal(state.c1.annotations.archived, true);
  assert.equal(state.c1.annotations.note, 'keep-note');
  assert.deepEqual(
    mock.requests.map((request) => request.method),
    ['UpdateConversation', 'GetConversation'],
  );

  const unarchived = await unarchiveConversation(
    { conversationId: 'c1', timeoutMs: 2_000 },
    { env: mock.env },
  );
  assert.deepEqual(unarchived, {
    ok: true,
    verified: true,
    conversationId: 'c1',
    archived: false,
    runState: 'RUN_STATE_IDLE',
  });
  const lastUpdate = mock.requests
    .filter((request) => request.method === 'UpdateConversation')
    .at(-1);
  assert.deepEqual(lastUpdate.body, {
    conversationId: 'c1',
    annotations: { archived: false },
  });
  assert.equal(state.c1.title, 'Keep my title');
  assert.deepEqual(state.c1.tags, ['keep-tag']);
  assert.equal(state.c1.pinned, true);
  assert.equal(state.c1.starred, true);

  const mismatch = await setConversationArchived(
    { conversationId: 'stubborn', archived: true },
    { env: mock.env },
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.verified, false);
  assert.equal(mismatch.errorCode, 'ARCHIVE_READBACK_MISMATCH');
  assert.equal(mismatch.archived, true);
  assert.equal(mismatch.observed, false);
});

/* -------------------------------------------------------------------------- *
 * 6. non-idle / metadata-divergent readback
 * -------------------------------------------------------------------------- */

test('D-K 7: readback rejects running or metadata-divergent new sessions', async (t) => {
  let createCount = 0;
  let targetMode = 'running';
  const mock = await startMock(t, (record, res) => {
    if (record.method === 'GetConversation') {
      if (record.body?.conversationId === 'src-1') {
        sendJson(res, sourceConversation('src-1', 'proj-A', 'env-1'));
        return;
      }
      if (targetMode === 'running') {
        sendJson(res, {
          conversation: {
            id: 'new-running',
            metadata: { projectId: 'proj-A', environmentId: 'env-1' },
            state: { runState: 'RUN_STATE_RUNNING' },
          },
        });
      } else if (targetMode === 'wrong-project') {
        sendJson(res, {
          conversation: {
            id: 'new-wrong',
            metadata: { projectId: 'proj-OTHER', environmentId: 'env-1' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        });
      } else {
        sendJson(res, {
          conversation: {
            id: 'new-ok',
            metadata: { projectId: 'proj-A', environmentId: 'env-1' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        });
      }
      return;
    }
    if (record.method === 'CreateConversation') {
      createCount += 1;
      const id = targetMode === 'running'
        ? 'new-running'
        : (targetMode === 'wrong-project' ? 'new-wrong' : 'new-ok');
      sendJson(res, { conversation: { id } });
      return;
    }
    sendJson(res, {});
  });
  const client = createConversationServiceClient({ env: mock.env });

  const running = await client.createEmptyHandoffConversation({
    sourceConversationId: 'src-1',
    title: 'Running target',
  });
  assert.equal(running.ok, false);
  assert.equal(running.errorCode, 'UNEXPECTED_NON_IDLE_NEW_SESSION');
  assert.equal(running.targetConversationId, 'new-running');
  assert.equal(running.runState, 'RUN_STATE_RUNNING');

  targetMode = 'wrong-project';
  const wrong = await client.createEmptyHandoffConversation({
    sourceConversationId: 'src-1',
    title: 'Wrong target',
  });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.errorCode, 'TARGET_METADATA_MISMATCH');
  assert.equal(wrong.targetConversationId, 'new-wrong');

  targetMode = 'ok';
  const ok = await client.createEmptyHandoffConversation({
    sourceConversationId: 'src-1',
    title: 'Good target',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.targetConversationId, 'new-ok');
  assert.equal(ok.verified, true);
  assert.equal(createCount, 3);
});

/* -------------------------------------------------------------------------- *
 * 7. dual-repo byte identity + forbidden marker scan
 * -------------------------------------------------------------------------- */

test('D-K 8: local module is LF-only and contains no forbidden peer markers', () => {
  const source = fs.readFileSync(OWN_MODULE, 'utf8');
  assert.equal(source.includes('\r'), false, 'local module must use LF');
  assert.equal(/codex/i.test(source), false, 'module must not mention codex tool/route/driver names');
  assert.equal(source.includes('/bridge/peer/codex'), false);
  assert.equal(/drivers\/codex/.test(source), false);
  assert.equal(/codex-driver|codex-app-server|CodexDriver|createCodexDriver/.test(source), false);

  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)]
    .map((match) => match[1])
    .sort();
  assert.deepEqual(imports, ['node:http', 'node:https', 'node:url']);

  const expectedExports = [
    'createConversationServiceClient',
    'buildSafeCreateConversationRequest',
    'redactCsrf',
    'createEmptyHandoffConversation',
    'reconcileUncertainConversation',
    'setConversationArchived',
    'archiveConversation',
    'unarchiveConversation',
  ];
  for (const name of expectedExports) {
    assert.equal(typeof moduleApi[name], 'function', `local export ${name}`);
  }
});

const peerName = OWN_MODULE === CODEX_MODULE ? 'dsh-agy-bridge' : 'dsh-agy-codex';
test('D-K 8: paired checkouts ship identical conversation service bytes and exports', {
  skip: fs.existsSync(path.resolve(REPO_ROOT, '..', peerName)) ? false : 'No sibling checkout',
}, async () => {
  assert.deepEqual(fs.readFileSync(CODEX_PATH), fs.readFileSync(BRIDGE_PATH));
  const codexApi = await import(pathToFileURL(CODEX_PATH).href);
  const bridgeApi = await import(pathToFileURL(BRIDGE_PATH).href);
  assert.deepEqual(Object.keys(codexApi).sort(), Object.keys(bridgeApi).sort());
});
