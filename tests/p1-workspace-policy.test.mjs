/**
 * Wave 0 / Chunk 0B 验收测试：对话工作区授权策略。
 *
 * 只使用 Node 内置模块（node:test + node:assert/strict + node:fs），
 * 不产生任何本机路径依赖，也不引用 child_process。
 *
 * 运行方式（宿主主控统一执行）：
 *   node --test --test-isolation=none tests/p1-workspace-policy.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

import {
  ALLOW_ROOTS_ENV,
  POLICY_CODES,
  WORKSPACE_SCOPES,
  filterAllowedSessions,
  isPathWithinRoot,
  isSameWorkspace,
  isSessionAllowed,
  normalizeWorkspacePath,
  parseAllowRoots,
  resolveEffectiveRoots,
} from '../dsh-plugin/lib/core/dialogue-workspace-policy.mjs';

const POLICY_SOURCE_PATH = new URL(
  '../dsh-plugin/lib/core/dialogue-workspace-policy.mjs',
  import.meta.url,
);

describe('常量契约', () => {
  test('WORKSPACE_SCOPES 冻结且顺序固定', () => {
    assert.deepEqual([...WORKSPACE_SCOPES], ['current', 'allowed', 'all']);
    assert.ok(Object.isFrozen(WORKSPACE_SCOPES));
  });

  test('ALLOW_ROOTS_ENV 与环境变量名一致', () => {
    assert.equal(ALLOW_ROOTS_ENV, 'DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS');
  });

  test('POLICY_CODES 冻结且包含全部稳定码', () => {
    assert.deepEqual(
      { ...POLICY_CODES },
      {
        OK: 'OK',
        WORKSPACE_UNKNOWN: 'WORKSPACE_UNKNOWN',
        WORKSPACE_SCOPE_DENIED: 'WORKSPACE_SCOPE_DENIED',
        WORKSPACE_SCOPE_ALL_DENIED: 'WORKSPACE_SCOPE_ALL_DENIED',
        INVALID_SCOPE: 'INVALID_SCOPE',
      },
    );
    assert.ok(Object.isFrozen(POLICY_CODES));
  });
});

describe('normalizeWorkspacePath', () => {
  test('Windows 盘符路径解析 .. 后不逃逸', () => {
    assert.equal(normalizeWorkspacePath('E:\\Repo\\..\\Secret'), 'e:/secret');
  });

  test('大小写与末尾/重复分隔符统一', () => {
    assert.equal(normalizeWorkspacePath('E:\\Repo\\'), 'e:/repo');
    assert.equal(normalizeWorkspacePath('e:/repo'), 'e:/repo');
    assert.equal(normalizeWorkspacePath('E://Repo///Sub/'), 'e:/repo/sub');
  });

  test('根目录保留分隔符', () => {
    assert.equal(normalizeWorkspacePath('E:\\'), 'e:/');
    assert.equal(normalizeWorkspacePath('/'), '/');
  });

  test('UNC 与 POSIX 路径', () => {
    assert.equal(normalizeWorkspacePath('\\\\Server\\Share\\Dir\\'), '//server/share/dir');
    assert.equal(normalizeWorkspacePath('/var/log/../log/app'), '/var/log/app');
  });

  test('超过盘符根的 .. 被丢弃而不是上跳', () => {
    assert.equal(normalizeWorkspacePath('E:\\Repo\\..\\..\\..\\Windows'), 'e:/windows');
  });

  test('空值/非法值返回空串', () => {
    assert.equal(normalizeWorkspacePath(''), '');
    assert.equal(normalizeWorkspacePath('   '), '');
    assert.equal(normalizeWorkspacePath(null), '');
    assert.equal(normalizeWorkspacePath(undefined), '');
    assert.equal(normalizeWorkspacePath({}), '');
    assert.equal(normalizeWorkspacePath('.'), '');
  });
});

describe('isSameWorkspace', () => {
  test('规范化后相等', () => {
    assert.equal(isSameWorkspace('E:\\Repo\\', 'e:/repo'), true);
  });

  test('同名前缀不相等', () => {
    assert.equal(isSameWorkspace('e:/repo-2', 'e:/repo'), false);
  });

  test('空值不相等', () => {
    assert.equal(isSameWorkspace('', ''), false);
  });
});

describe('isPathWithinRoot 边界包含', () => {
  test('自身与子目录命中', () => {
    assert.equal(isPathWithinRoot('e:/repo', 'e:/repo'), true);
    assert.equal(isPathWithinRoot('E:\\Repo\\Sub\\App', 'e:/repo'), true);
  });

  test('父目录不算在子目录内', () => {
    assert.equal(isPathWithinRoot('e:/repo', 'e:/repo/sub'), false);
  });

  test('同名前缀永不匹配', () => {
    assert.equal(isPathWithinRoot('e:/repo-2', 'e:/repo'), false);
    assert.equal(isPathWithinRoot('e:/repository', 'e:/repo'), false);
  });

  test('POSIX 同名前缀与根判空', () => {
    assert.equal(isPathWithinRoot('/ab', '/a'), false);
    assert.equal(isPathWithinRoot('/a/b', '/a'), true);
    assert.equal(isPathWithinRoot('', 'e:/repo'), false);
    assert.equal(isPathWithinRoot('e:/repo', ''), false);
  });
});

describe('parseAllowRoots 多根解析', () => {
  test('分号分隔不截断 Windows 盘符（严禁按 : 分割）', () => {
    const roots = parseAllowRoots('E:\\Repo;F:\\Other');
    assert.deepEqual(roots, ['e:/repo', 'f:/other']);
    assert.equal(parseAllowRoots('E:\\Repo').length, 1);
    assert.deepEqual(parseAllowRoots('E:\\Repo'), ['e:/repo']);
  });

  test('逗号与换行分隔', () => {
    assert.deepEqual(parseAllowRoots('E:\\A,F:\\B'), ['e:/a', 'f:/b']);
    assert.deepEqual(parseAllowRoots('E:\\A\r\nF:\\B\n'), ['e:/a', 'f:/b']);
  });

  test('数组输入、去重与空项过滤', () => {
    assert.deepEqual(parseAllowRoots(['E:\\Repo', 'e:/repo', '  ', 'F:\\Other']), [
      'e:/repo',
      'f:/other',
    ]);
    assert.deepEqual(parseAllowRoots(undefined), []);
    assert.deepEqual(parseAllowRoots(''), []);
  });
});

describe('resolveEffectiveRoots: current scope', () => {
  test('当前工作区在服务允许集合内即放行', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo', 'E:\\Other'],
      currentWorkspace: 'E:\\Repo',
      scope: 'current',
      env: {},
    });
    assert.equal(policy.denied, false);
    assert.equal(policy.allowAll, false);
    assert.equal(policy.code, POLICY_CODES.OK);
    assert.deepEqual(policy.serviceRoots, ['e:/repo', 'e:/other']);
    assert.deepEqual(policy.effectiveRoots, ['e:/repo']);
  });

  test('子路径交集取更窄的一侧', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      currentWorkspace: 'E:\\Repo\\Sub',
      scope: 'current',
      env: {},
    });
    assert.deepEqual(policy.effectiveRoots, ['e:/repo/sub']);

    const narrowed = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      currentWorkspace: 'E:\\Repo\\Sub',
      callerRoots: ['E:\\Repo\\Sub\\Deep'],
      scope: 'current',
      env: {},
    });
    assert.deepEqual(narrowed.effectiveRoots, ['e:/repo/sub/deep']);
  });

  test('当前工作区缺失时为 WORKSPACE_UNKNOWN', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      scope: 'current',
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_UNKNOWN);
    assert.deepEqual(policy.effectiveRoots, []);
  });

  test('当前工作区越权时为 WORKSPACE_SCOPE_DENIED', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      currentWorkspace: 'E:\\Secret',
      scope: 'current',
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_SCOPE_DENIED);
    assert.deepEqual(policy.effectiveRoots, []);
  });

  test('.. 逃逸不能把越权工作区带进可见范围', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      currentWorkspace: 'E:\\Repo\\..\\Other',
      scope: 'current',
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.equal(policy.effectiveRoots.length, 0);
  });
});

describe('resolveEffectiveRoots: allowed scope', () => {
  test('调用方未限制 callerRoots 时为服务允许集合', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      allowRoots: ['F:\\Other'],
      scope: 'allowed',
      env: {},
    });
    assert.equal(policy.denied, false);
    assert.deepEqual(policy.effectiveRoots, ['e:/repo', 'f:/other']);
    assert.equal(policy.callerRoots, null);
  });

  test('提供 callerRoots 时必须取交集', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      callerRoots: ['E:\\Repo\\Sub'],
      scope: 'allowed',
      env: {},
    });
    assert.deepEqual(policy.effectiveRoots, ['e:/repo/sub']);
  });

  test('完全不相交的 callerRoots 被拒绝', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      callerRoots: ['E:\\Secret'],
      scope: 'allowed',
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_SCOPE_DENIED);
    assert.deepEqual(policy.effectiveRoots, []);
  });

  test('显式空 callerRoots 不降级为无限制', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      callerRoots: [],
      scope: 'allowed',
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.deepEqual(policy.effectiveRoots, []);
  });
});

describe('resolveEffectiveRoots: all scope', () => {
  test('服务端与调用方同时授权才放行全量', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      scope: 'all',
      allowAllEnabled: true,
      callerAllowAll: true,
      env: {},
    });
    assert.equal(policy.allowAll, true);
    assert.equal(policy.denied, false);
    assert.equal(policy.code, POLICY_CODES.OK);
  });

  test('缺服务端授权即拒绝', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      scope: 'all',
      allowAllEnabled: false,
      callerAllowAll: true,
      env: {},
    });
    assert.equal(policy.allowAll, false);
    assert.equal(policy.denied, true);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_SCOPE_ALL_DENIED);
    assert.deepEqual(policy.effectiveRoots, []);
  });

  test('缺调用方授权即拒绝', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      scope: 'all',
      allowAllEnabled: true,
      callerAllowAll: false,
      env: {},
    });
    assert.equal(policy.allowAll, false);
    assert.equal(policy.denied, true);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_SCOPE_ALL_DENIED);
  });

  test('仅字符串 true 之类伪造值不放行', () => {
    const policy = resolveEffectiveRoots({
      scope: 'all',
      allowAllEnabled: 'true',
      callerAllowAll: 1,
      env: {},
    });
    assert.equal(policy.allowAll, false);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_SCOPE_ALL_DENIED);
  });
});

describe('resolveEffectiveRoots: 非法 scope 与 env 解析', () => {
  test('未知 scope 为 INVALID_SCOPE', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      scope: 'everything',
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.equal(policy.code, POLICY_CODES.INVALID_SCOPE);
    assert.deepEqual(policy.effectiveRoots, []);
  });

  test('缺省 scope 视为 current', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      currentWorkspace: 'e:/repo',
      env: {},
    });
    assert.equal(policy.scope, 'current');
    assert.equal(policy.denied, false);
  });

  test('allowRoots 未显式传入时从 env 读取多根（含盘符）', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: [],
      scope: 'allowed',
      env: { [ALLOW_ROOTS_ENV]: 'E:\\Repo;F:\\Other' },
    });
    assert.deepEqual(policy.serviceRoots, ['e:/repo', 'f:/other']);
    assert.deepEqual(policy.effectiveRoots, ['e:/repo', 'f:/other']);
  });

  test('显式 allowRoots 覆盖 env', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: [],
      allowRoots: ['G:\\Third'],
      scope: 'allowed',
      env: { [ALLOW_ROOTS_ENV]: 'E:\\Repo;F:\\Other' },
    });
    assert.deepEqual(policy.serviceRoots, ['g:/third']);
  });
});

describe('isSessionAllowed', () => {
  const context = resolveEffectiveRoots({
    registeredRoots: ['E:\\Repo'],
    scope: 'allowed',
    env: {},
  });

  test('字符串路径命中并回报 matchedRoot', () => {
    assert.deepEqual(isSessionAllowed('E:\\Repo\\Sub', context), {
      allowed: true,
      code: POLICY_CODES.OK,
      matchedRoot: 'e:/repo',
    });
  });

  test('对象字段 workspaceRoot / cwd 均可解析', () => {
    assert.equal(isSessionAllowed({ workspaceRoot: 'E:\\Repo' }, context).allowed, true);
    assert.equal(isSessionAllowed({ cwd: 'e:/repo/deep' }, context).allowed, true);
  });

  test('同名前缀与越权工作区被拒绝', () => {
    assert.deepEqual(isSessionAllowed('E:\\Repo-2', context), {
      allowed: false,
      code: POLICY_CODES.WORKSPACE_SCOPE_DENIED,
    });
    assert.equal(isSessionAllowed('E:\\Secret', context).allowed, false);
  });

  test('未知/空工作区为 WORKSPACE_UNKNOWN', () => {
    assert.deepEqual(isSessionAllowed('', context), {
      allowed: false,
      code: POLICY_CODES.WORKSPACE_UNKNOWN,
    });
    assert.deepEqual(isSessionAllowed({}, context), {
      allowed: false,
      code: POLICY_CODES.WORKSPACE_UNKNOWN,
    });
  });

  test('policyContext.denied 优先且沿用 code', () => {
    assert.deepEqual(isSessionAllowed('E:\\Repo', { denied: true }), {
      allowed: false,
      code: POLICY_CODES.WORKSPACE_SCOPE_DENIED,
    });
    assert.deepEqual(
      isSessionAllowed('E:\\Repo', { denied: true, code: POLICY_CODES.WORKSPACE_SCOPE_ALL_DENIED }),
      { allowed: false, code: POLICY_CODES.WORKSPACE_SCOPE_ALL_DENIED },
    );
  });

  test('policyContext.allowAll 放行', () => {
    assert.deepEqual(
      isSessionAllowed('E:\\Anything', { allowAll: true }),
      { allowed: true, code: POLICY_CODES.OK },
    );
  });
});

describe('filterAllowedSessions 先鉴权后计数', () => {
  test('计数正确且不泄露越权项内容', () => {
    const entries = [
      { id: 'a', workspaceRoot: 'E:\\Repo\\Sub', title: 'visible-one' },
      { id: 'b', workspaceRoot: 'E:\\Repo', title: 'visible-two' },
      { id: 'c', workspaceRoot: 'E:\\Repo-2', title: 'REPO2-SECRET-TITLE' },
      { id: 'd', title: 'no-workspace-entry' },
    ];
    const context = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      scope: 'allowed',
      env: {},
    });

    const result = filterAllowedSessions(entries, context);
    assert.equal(result.allowedEntries.length, 2);
    assert.deepEqual(result.allowedEntries.map((entry) => entry.id), ['a', 'b']);
    assert.equal(result.deniedCount, 1);
    assert.equal(result.unknownCount, 1);

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('REPO2-SECRET-TITLE'), false);
    assert.equal(serialized.includes('no-workspace-entry'), false);
  });

  test('整体拒绝时全部计入 denied，不含标题', () => {
    const context = resolveEffectiveRoots({
      scope: 'all',
      allowAllEnabled: true,
      callerAllowAll: false,
      env: {},
    });
    const result = filterAllowedSessions(
      [{ workspaceRoot: 'E:\\Repo', title: 'LEAK-ME' }],
      context,
    );
    assert.deepEqual(result.allowedEntries, []);
    assert.equal(result.deniedCount, 1);
    assert.equal(result.unknownCount, 0);
    assert.equal(JSON.stringify(result).includes('LEAK-ME'), false);
  });

  test('非数组输入安全降级', () => {
    assert.deepEqual(filterAllowedSessions(null, { allowAll: true }), {
      allowedEntries: [],
      deniedCount: 0,
      unknownCount: 0,
    });
  });
});

describe('无后门契约', () => {
  test('可执行代码中不存在 bypassWorkspaceCheck 参数或后门', () => {
    const source = fs.readFileSync(POLICY_SOURCE_PATH, 'utf8');
    // 注释里可以「声明没有后门」，但可执行代码里不许出现任何 bypass 标识符。
    const executable = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.equal(/bypass/i.test(executable), false);
    assert.equal(/allowAll\s*=\s*true\b(?!\s*&&)/.test(executable), false);
  });

  test('传入伪造的 bypass 参数不会改变判定', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      scope: 'all',
      allowAllEnabled: false,
      callerAllowAll: false,
      bypassWorkspaceCheck: true,
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.equal(policy.allowAll, false);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_SCOPE_ALL_DENIED);
  });
});
