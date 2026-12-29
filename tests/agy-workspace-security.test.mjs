/**
 * AGY 工作区元数据安全测试：<user_information> 解析、伪造路径拦截、
 * Every-Root 最小权限鉴权、有界预算与 peekWorkspace 默认开启。
 *
 * 仅使用 Node 内置模块（node:test + node:assert/strict + node:fs），
 * 不使用 child_process，不依赖本机固定路径。
 *
 * 运行方式：
 *   node --test --test-isolation=none tests/agy-workspace-security.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

import { createAgyProvider, scanAgyWorkspaceMetadata } from '../dsh-plugin/lib/core/providers/agy-provider.mjs';
import { createProviderRegistry } from '../dsh-plugin/lib/core/dialogue-provider-registry.mjs';
import { readSourceHead } from '../dsh-plugin/lib/core/dialogue-source-reader.mjs';
import {
  POLICY_CODES,
  isSessionAllowed,
  resolveEffectiveRoots,
} from '../dsh-plugin/lib/core/dialogue-workspace-policy.mjs';

const PUBLIC = 'E:\\Repo\\Public';
const SECRET = 'E:\\Repo\\Secret';

const TMP_ROOTS = [];
let sessionCounter = 0;

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-workspace-security-'));
  TMP_ROOTS.push(root);
  return root;
}

after(() => {
  for (const root of TMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});

test('host lookup preserves the exact case of POSIX directories', () => {
  const cwd = '/tmp/Session-ABcdEf/Project';
  const result = scanAgyWorkspaceMetadata(JSON.stringify({ role: 'system', cwd }));
  assert.equal(result.workspaceRoot, cwd);
  assert.deepEqual(result.workspaceRoots, [cwd]);
});

function userInformation(command, activeWorkspaces) {
  const lines = [
    '<user_information>',
    `Command Working Directory: ${command}`,
    'Active Workspaces:',
  ];
  for (const item of activeWorkspaces) lines.push(`- ${item}`);
  lines.push('</user_information>');
  return lines.join('\n');
}

function systemRecord(content) {
  return {
    step_index: 0,
    source: 'SYSTEM_MESSAGE',
    type: 'SYSTEM_MESSAGE',
    content,
  };
}

function writeSession(brainRoot, records, sessionId) {
  const id = sessionId || `session-${++sessionCounter}`;
  const dir = path.join(brainRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript_full.jsonl');
  const text = Array.isArray(records)
    ? `${records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record))).join('\n')}\n`
    : String(records);
  fs.writeFileSync(file, text, 'utf8');
  return id;
}

describe('AGY 完整导出的可信工作区扫描', () => {
  const line = (record) => JSON.stringify(record);
  const trusted = line({ ...systemRecord(userInformation(PUBLIC, [PUBLIC])), source: 'SYSTEM_SDK' });
  const other = line({ role: 'system', content: '<cwd>' + SECRET + '</cwd>' });
  const message = line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: userInformation(SECRET, [SECRET]) });
  const allowed = resolveEffectiveRoots({ registeredRoots: [PUBLIC], scope: 'allowed', env: {} });

  test('只读宿主清单按会话取全量根，完整文件需逐份校验每个 step_index', async (t) => {
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (!DatabaseSync) return t.skip('node:sqlite unavailable');
    const home = makeTempRoot();
    const brainRoot = path.join(home, 'brain');
    const folders = ['project one', 'project-two'].map((name) => path.join(home, name));
    for (const folder of folders) fs.mkdirSync(folder);
    const uris = folders.map((folder) => pathToFileURL(folder).href.replace(/^(file:\/\/\/[A-Za-z]):\//, '$1%3A/'));
    const roots = folders.map(folder => process.platform === 'win32' ? folder.toLowerCase().replaceAll('\\', '/') : folder);
    const transcript = [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<cwd>E:/fake</cwd>' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ cwd: SECRET }] }),
    ];
    const id = writeSession(brainRoot, transcript, 'sample-id');
    const file = path.join(home, 'conversation_summaries.db');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY COLLATE NOCASE, workspace_uris TEXT, step_count INTEGER)');
      const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)');
      insert.run(id, JSON.stringify(uris), 2);
    } finally { db.close(); }
    const before = fs.readFileSync(file);
    const provider = createAgyProvider({ agyHome: home });
    const head = await findDescriptor(provider, id);
    assert.deepEqual(head.hostWorkspaceSummary, { workspaceRoots: roots, stepCount: 2 });
    assert.deepEqual(head.workspaceRoots, roots);
    assert.equal(head.metadataComplete, false);
    assert.equal((await provider.resolveById(id, { peekWorkspace: false })).hostWorkspaceSummary, undefined);
    assert.equal((await provider.resolveById(id, { agyHome: folders[0], brainRoot })).hostWorkspaceSummary, undefined);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(home).filter((n) => n.startsWith('conversation_')), ['conversation_summaries.db']);
    const text = transcript.join('\n');
    const scan = (...sources) => scanAgyWorkspaceMetadata(sources, head.hostWorkspaceSummary);
    assert.equal(scan(text, text).metadataComplete, true);
    assert.deepEqual(scan(text).workspaceRoots, roots);
    assert.equal(scan(text, transcript[0]).metadataComplete, false);
    assert.equal(scan(transcript.slice().reverse().join('\n')).metadataComplete, false);
    assert.equal(scan(text + '\n{bad').metadataComplete, false);
    const conflicting = scan(text, [line(systemRecord('<cwd>' + SECRET + '</cwd>')), transcript[1]].join('\n'));
    assert.equal(conflicting.metadataComplete, false);
    assert.deepEqual(conflicting.workspaceRoots, [...roots, 'e:/repo/secret']);
    fs.writeFileSync(file + '-wal', '');
    assert.equal((await provider.resolveById(id)).hostWorkspaceSummary, undefined);
    assert.equal(fs.existsSync(file + '-shm'), false);
  });

  test('空数组、异常路径、非本机 URI、混入无效项和错误步数均不授予宿主根', async (t) => {
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (!DatabaseSync) return t.skip('node:sqlite unavailable');
    const home = makeTempRoot();
    const brainRoot = path.join(home, 'brain');
    const uri = pathToFileURL(home).href;
    const file = path.join(home, 'conversation_summaries.db');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT COLLATE NOCASE, workspace_uris TEXT, step_count INTEGER)');
      const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)');
      const invalid = [[], null, uri, [uri, null], [uri, 'https://invalid'], [uri, 'file://host/share'],
        [uri + '#fragment'], [uri + '?a'], [uri + '/%2E%2E'], [uri + '%00'], [pathToFileURL(file).href]];
      for (const [index, value] of invalid.entries()) {
        insert.run(writeSession(brainRoot, message, 'invalid-' + index), JSON.stringify(value), 1);
      }
      insert.run(writeSession(brainRoot, message, 'broken'), '{bad', 1);
      insert.run(writeSession(brainRoot, message, 'zero'), JSON.stringify([uri]), 0);
      insert.run(writeSession(brainRoot, message, 'case-id').toUpperCase(), JSON.stringify([uri]), 1);
    } finally { db.close(); }
    const descriptors = await createAgyProvider({ brainRoot }).discover();
    assert.ok(descriptors.length > 10);
    for (const head of descriptors) {
      assert.equal(head.hostWorkspaceSummary, undefined, head.sessionId);
      assert.deepEqual(head.workspaceRoots, []);
      assert.equal(head.metadataComplete, false);
    }
  });

  test('头扫按记录及字节截断，完整扫描能恢复长会话并发现后置跨根', async () => {
    for (const body of [Array(128).fill(message).join('\n'), line({ role: 'tool', content: 'x'.repeat(540000) })]) {
      const text = trusted + '\n' + body;
      const late = text + '\n' + other;
      const { provider, sessionId } = providerWith(late);
      const head = await findDescriptor(provider, sessionId);
      assert.equal(head.metadataComplete, false);
      assert.equal(head.workspaceScanTruncated, true);
      assert.deepEqual(head.workspaceRoots, ['e:/repo/public']);
      assert.equal(isSessionAllowed(head, allowed).allowed, false);
      const recovered = scanAgyWorkspaceMetadata(text);
      assert.equal(recovered.metadataComplete, true);
      assert.equal(isSessionAllowed(recovered, allowed).allowed, true);
      const changed = scanAgyWorkspaceMetadata(late);
      assert.equal(changed.metadataComplete, true);
      assert.deepEqual(changed.workspaceRoots, ['e:/repo/public', 'e:/repo/secret']);
      assert.equal(isSessionAllowed(changed, allowed).allowed, false);
      const afterBudget = scanAgyWorkspaceMetadata(body + '\n' + trusted);
      assert.equal(isSessionAllowed(afterBudget, allowed).allowed, true);
    }
  });

  test('单文件头扫不新增标记，多文件保留截断标志，完整扫描对每份文件验证老式头部', async () => {
    const { provider, sessionId } = providerWith(trusted + '\n' + message);
    const single = await provider.resolveById(sessionId);
    assert.equal(single.metadataComplete, true);
    assert.equal(Object.hasOwn(single, 'workspaceScanTruncated'), false);
    const extra = path.join(path.dirname(single.sourcePath), 'transcript_part.jsonl');
    fs.writeFileSync(extra, line({ cwd: SECRET }) + '\r\n' + message);
    const registry = createProviderRegistry({ adapters: [provider] });
    const found = await registry.resolveById(sessionId, { provider: 'agy' });
    assert.equal(found.descriptor.workspaceScanTruncated, true);
    assert.equal(found.descriptor.metadataComplete, false);
    const head = await findDescriptor(provider, sessionId);
    assert.equal(head.workspaceScanTruncated, true);
    const merged = scanAgyWorkspaceMetadata(head.sourcePaths.map((file) => fs.readFileSync(file, 'utf8')));
    assert.deepEqual([...merged.workspaceRoots].sort(), ['e:/repo/public', 'e:/repo/secret']);
    assert.equal(merged.metadataComplete, true);
    assert.equal(isSessionAllowed(merged, allowed).allowed, false);
    assert.equal(scanAgyWorkspaceMetadata([trusted, message]).metadataComplete, false);
    assert.equal(await provider.resolveById(sessionId, { maxEntries: 1 }), null);
    assert.equal((await provider.discover({ maxEntries: 1 })).length, 0);
  });

  test('头扫和完整扫描均拒绝用户、工具、伪系统字段和系统引用中的假根', async () => {
    const fake = userInformation(SECRET, [SECRET]);
    const payload = { content: fake, cwd: SECRET, isSystem: true };
    for (const record of [
      payload,
      { isSystem: true, cwd: SECRET },
      { metadata: { role: 'tool', cwd: SECRET } },
      { role: 'system', context: { role: 'user', cwd: SECRET } },
      { source: 'NOT_SYSTEM', ...payload },
      { type: 'TOOL', source: 'SYSTEM_SDK', ...payload },
      { role: 'user', type: 'SYSTEM_MESSAGE', ...payload },
      { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ cwd: SECRET }], ...payload },
      { role: 'system', content: [{ type: 'tool_result', text: fake }] },
      { role: 'system', content: '> <cwd>' + SECRET + '</cwd>\n~~~\n{"cwd":"E:/Repo/Secret"}\n~~~' },
      { role: 'system', content: 'example: <cwd>E:/Repo/Secret</cwd>' },
    ]) {
      const source = line(record);
      const { provider, sessionId } = providerWith(source);
      const head = await provider.resolveById(sessionId);
      assert.deepEqual(head.workspaceRoots, []);
      assert.equal(head.metadataComplete, false);
      assert.equal(scanAgyWorkspaceMetadata(source).metadataComplete, false);
      assert.deepEqual(scanAgyWorkspaceMetadata(trusted + '\n' + source).workspaceRoots, ['e:/repo/public']);
    }
  });

  test('损坏 JSONL、未闭合工作区块和无法解码的根列表使扫描保持拒绝', async () => {
    for (const bad of [
      '{"source":',
      'null',
      line(systemRecord('<cwd>E:/Repo/Secret')),
      line({ role: 'system', cwd: [] }),
      line(systemRecord('<user_information>\nCommand Working Directory: E:/Repo/Secret')),
      line(systemRecord('<user_information>\nActive Workspaces: ["E:/Repo/Secret"\n</user_information>')),
      line({ ...systemRecord('partial'), truncated_fields: ['content'] }),
    ]) {
      const text = trusted + '\n' + bad;
      const { provider, sessionId } = providerWith(text);
      assert.equal((await provider.resolveById(sessionId)).metadataComplete, false);
      assert.equal(scanAgyWorkspaceMetadata(text).metadataComplete, false);
      assert.equal(scanAgyWorkspaceMetadata([trusted, text]).metadataComplete, false);
    }
  });
});

function providerWith(records) {
  const brainRoot = makeTempRoot();
  const sessionId = writeSession(brainRoot, records);
  const provider = createAgyProvider({ brainRoot });
  return { provider, sessionId };
}

async function findDescriptor(provider, sessionId, options) {
  const found = await provider.discover(options);
  const hit = found.find((item) => item.sessionId === sessionId);
  assert.ok(hit, `descriptor ${sessionId} must exist`);
  return hit;
}

describe('AGY <user_information> 单根与多根解析', () => {
  test('role=system 的单根记录生成 workspaceRoot/workspaceRoots/metadataComplete', async () => {
    const { provider, sessionId } = providerWith([
      { role: 'system', content: userInformation(PUBLIC, [PUBLIC]) },
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, 'e:/repo/public');
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/public']);
    assert.equal(descriptor.metadataComplete, true);
  });

  test('多根块合并 Command Working Directory 与 Active Workspaces 并规范化去重', async () => {
    const { provider, sessionId } = providerWith([
      systemRecord(
        userInformation('E:\\Repo\\Main', [
          'E:\\Repo\\Main',
          'e:/repo/main/',
          'E:\\Repo\\Side',
          'E:\\Repo\\Side\\',
        ]),
      ),
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, 'e:/repo/main');
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/main', 'e:/repo/side']);
    assert.equal(descriptor.metadataComplete, true);
    assert.equal(descriptor.provider, 'agy');
  });

  test('兼容历史 <cwd> 与 JSON "cwd"', async () => {
    const brainRoot = makeTempRoot();
    const cwdRecord = writeSession(brainRoot, [{ cwd: 'E:\\Repo\\Legacy' }], 'legacy-cwd');
    const tagRecord = writeSession(
      brainRoot,
      [systemRecord(`<cwd>${PUBLIC}</cwd>`)],
      'legacy-tag',
    );
    const jsonRecord = writeSession(
      brainRoot,
      [systemRecord(JSON.stringify({ cwd: 'E:\\Repo\\Json' }))],
      'legacy-json',
    );
    const provider = createAgyProvider({ brainRoot });

    const legacy = await findDescriptor(provider, cwdRecord);
    assert.equal(legacy.workspaceRoot, 'e:/repo/legacy');
    assert.deepEqual(legacy.workspaceRoots, ['e:/repo/legacy']);
    assert.equal(legacy.metadataComplete, true);

    const tagged = await findDescriptor(provider, tagRecord);
    assert.equal(tagged.workspaceRoot, 'e:/repo/public');
    assert.deepEqual(tagged.workspaceRoots, ['e:/repo/public']);

    const json = await findDescriptor(provider, jsonRecord);
    assert.equal(json.workspaceRoot, 'e:/repo/json');
    assert.deepEqual(json.workspaceRoots, ['e:/repo/json']);
  });
});

describe('AGY 伪造路径拦截', () => {
  test('用户正文、引用文本与工具输出中的块与路径均不被采信', async () => {
    const quoted = userInformation(SECRET, [SECRET])
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    const fenced = ['```', userInformation('E:\\Repo\\Fenced', ['E:\\Repo\\Fenced']), '```'].join(
      '\n',
    );
    const { provider, sessionId } = providerWith([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>hi</USER_REQUEST>\n${userInformation(SECRET, [SECRET])}`,
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'TOOL_RESULT',
        content: userInformation('E:\\Repo\\Tool', ['E:\\Repo\\Tool']),
      },
      { step_index: 2, role: 'tool', content: '<cwd>E:\\Repo\\Tool2</cwd>' },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: quoted },
      { step_index: 4, role: 'system', content: quoted },
      { step_index: 5, role: 'system', content: fenced },
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, null);
    assert.deepEqual(descriptor.workspaceRoots, []);
    assert.equal(descriptor.metadataComplete, false);
  });

  test('真实系统根存在时仍忽略后置的用户/工具伪造根', async () => {
    const { provider, sessionId } = providerWith([
      systemRecord(userInformation(PUBLIC, [PUBLIC])),
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: userInformation(SECRET, [SECRET]),
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'TOOL_RESULT',
        content: `<user_information>\nCommand Working Directory: ${SECRET}\n</user_information>`,
      },
      { step_index: 3, role: 'tool', content: '<cwd>E:\\Repo\\Tool</cwd>' },
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, 'e:/repo/public');
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/public']);
    assert.equal(descriptor.metadataComplete, true);
  });
});

describe('AGY 有界元数据预算', () => {
  test('超过 128 条记录时截断且 metadataComplete=false', async () => {
    const records = [systemRecord(userInformation(PUBLIC, [PUBLIC]))];
    for (let index = 0; index < 140; index += 1) {
      records.push({
        step_index: index + 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `noise ${index}`,
      });
    }
    const { provider, sessionId } = providerWith(records);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/public']);
    assert.equal(descriptor.metadataComplete, false);
  });

  test('超过 512 KiB 时截断且 metadataComplete=false', async () => {
    const { provider, sessionId } = providerWith([
      systemRecord(userInformation(PUBLIC, [PUBLIC])),
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'x'.repeat(600 * 1024),
      },
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/public']);
    assert.equal(descriptor.metadataComplete, false);
  });

  test('可信根位于第 128 条记录之后时不可见', async () => {
    const records = [];
    for (let index = 0; index < 128; index += 1) {
      records.push({
        step_index: index,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `noise ${index}`,
      });
    }
    records.push(systemRecord(userInformation(PUBLIC, [PUBLIC])));
    const { provider, sessionId } = providerWith(records);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, null);
    assert.deepEqual(descriptor.workspaceRoots, []);
    assert.equal(descriptor.metadataComplete, false);
  });
});

describe('AGY peekWorkspace 默认开启', () => {
  test('discover 未显式传 peekWorkspace 时也嗅探工作区', async () => {
    const { provider, sessionId } = providerWith([
      systemRecord(userInformation(PUBLIC, [PUBLIC])),
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, 'e:/repo/public');
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/public']);
    assert.equal(descriptor.metadataComplete, true);
  });

  test('peekWorkspace:false 显式关闭时不嗅探', async () => {
    const { provider, sessionId } = providerWith([
      systemRecord(userInformation(PUBLIC, [PUBLIC])),
    ]);
    const found = await provider.discover({ peekWorkspace: false });
    const descriptor = found.find((item) => item.sessionId === sessionId);
    assert.ok(descriptor);
    assert.equal(descriptor.workspaceRoot, null);
    assert.deepEqual(descriptor.workspaceRoots, []);
    assert.equal(descriptor.metadataComplete, false);
  });

  test('resolveById 默认嗅探且支持显式关闭', async () => {
    const { provider, sessionId } = providerWith([
      systemRecord(userInformation(PUBLIC, [PUBLIC])),
    ]);
    const hit = await provider.resolveById(sessionId);
    assert.ok(hit);
    assert.equal(hit.workspaceRoot, 'e:/repo/public');
    assert.deepEqual(hit.workspaceRoots, ['e:/repo/public']);
    assert.equal(hit.metadataComplete, true);

    const skipped = await provider.resolveById(sessionId, { peekWorkspace: false });
    assert.ok(skipped);
    assert.equal(skipped.workspaceRoot, null);
    assert.deepEqual(skipped.workspaceRoots, []);
    assert.equal(skipped.metadataComplete, false);
  });
});

describe('Every-Root 最小权限鉴权', () => {
  const publicOnly = resolveEffectiveRoots({
    registeredRoots: ['E:\\Repo\\Public'],
    scope: 'allowed',
    env: {},
  });
  const both = resolveEffectiveRoots({
    registeredRoots: ['E:\\Repo\\Public', 'E:\\Repo\\Secret'],
    scope: 'allowed',
    env: {},
  });
  const allScope = resolveEffectiveRoots({
    scope: 'all',
    allowAllEnabled: true,
    callerAllowAll: true,
    env: {},
  });
  const multiRoot = {
    workspaceRoot: 'E:\\Repo\\Public',
    workspaceRoots: ['E:\\Repo\\Public', 'E:\\Repo\\Secret'],
    metadataComplete: true,
  };

  test('多根之一越权即拒绝', () => {
    const verdict = isSessionAllowed(multiRoot, publicOnly);
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.code, POLICY_CODES.WORKSPACE_SCOPE_DENIED);
  });

  test('所有根均在 effectiveRoots 内时放行', () => {
    const verdict = isSessionAllowed(multiRoot, both);
    assert.equal(verdict.allowed, true);
    assert.equal(verdict.code, POLICY_CODES.OK);
  });

  test('metadataComplete=false 在普通 scope 拒绝', () => {
    assert.equal(
      isSessionAllowed({ ...multiRoot, metadataComplete: false }, both).allowed,
      false,
    );
    assert.equal(
      isSessionAllowed(
        { workspaceRoots: ['E:\\Repo\\Public'], metadataComplete: false },
        publicOnly,
      ).allowed,
      false,
    );
  });

  test('空根在普通 scope 拒绝', () => {
    const verdict = isSessionAllowed({ workspaceRoots: [], metadataComplete: true }, both);
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.code, POLICY_CODES.WORKSPACE_UNKNOWN);
  });

  test('历史单根 workspaceRoot 兼容且仍受 metadataComplete 约束', () => {
    assert.equal(isSessionAllowed({ workspaceRoot: 'E:\\Repo\\Public' }, publicOnly).allowed, true);
    assert.equal(
      isSessionAllowed({ workspaceRoot: 'E:\\Repo\\Public', metadataComplete: false }, publicOnly)
        .allowed,
      false,
    );
    assert.equal(isSessionAllowed('E:\\Repo\\Public', publicOnly).allowed, true);
  });

  test('父目录不因授权子目录而放行，子目录因授权父目录而放行', () => {
    const subOnly = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo\\Public\\Sub'],
      scope: 'allowed',
      env: {},
    });
    assert.equal(isSessionAllowed({ workspaceRoot: 'E:\\Repo\\Public' }, subOnly).allowed, false);
    assert.equal(
      isSessionAllowed({ workspaceRoot: 'E:\\Repo\\Public\\Sub' }, subOnly).allowed,
      true,
    );
  });

  test('scope=all 维持双开关特权不变', () => {
    assert.equal(
      isSessionAllowed({ ...multiRoot, metadataComplete: false }, allScope).allowed,
      true,
    );
    const deniedAll = resolveEffectiveRoots({
      scope: 'all',
      allowAllEnabled: true,
      callerAllowAll: false,
      env: {},
    });
    assert.equal(isSessionAllowed(multiRoot, deniedAll).allowed, false);
  });
});

describe('dialogue-source-reader 保留可信工作区元数据', () => {
  function sampleFile() {
    const dir = makeTempRoot();
    const file = path.join(dir, 'sample.jsonl');
    fs.writeFileSync(file, '{"role":"user"}\n', 'utf8');
    return file;
  }

  test('readSourceHead 合并 workspaceRoot 与 workspaceRoots 并保留 metadataComplete', async () => {
    const file = sampleFile();
    const head = await readSourceHead({
      provider: 'agy',
      sessionId: 'reader-1',
      sourcePath: file,
      sourceFormat: 'jsonl',
      workspaceRoot: 'E:\\Repo\\Main',
      workspaceRoots: ['E:\\Repo\\Side', 'e:/repo/main/'],
      metadataComplete: true,
    });
    assert.equal(head.workspaceRoot, 'e:/repo/main');
    assert.deepEqual(head.workspaceRoots, ['e:/repo/side', 'e:/repo/main']);
    assert.equal(head.metadataComplete, true);
  });

  test('metadataComplete=false 与历史单 root 均保留', async () => {
    const file = sampleFile();
    const incomplete = await readSourceHead({
      provider: 'agy',
      sessionId: 'reader-2',
      sourcePath: file,
      sourceFormat: 'jsonl',
      workspaceRoot: 'E:\\Repo\\Main',
      metadataComplete: false,
    });
    assert.equal(incomplete.workspaceRoot, 'e:/repo/main');
    assert.deepEqual(incomplete.workspaceRoots, ['e:/repo/main']);
    assert.equal(incomplete.metadataComplete, false);

    const legacy = await readSourceHead({
      provider: 'agy',
      sessionId: 'reader-3',
      sourcePath: file,
      workspaceRoot: 'E:\\Repo\\Only',
    });
    assert.equal(legacy.workspaceRoot, 'e:/repo/only');
    assert.deepEqual(legacy.workspaceRoots, ['e:/repo/only']);
  });
});
