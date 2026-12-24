/**
 * W1-B: dual Codex plugin sync (dsh-agy-codex + dsh-economy), stale residue
 * cleanup, fixed managed PreToolUse guard path, and the single idempotent
 * user-level ~/.codex/hooks.json managed entry.
 *
 * Pure in-process tests (no child_process) using isolated os.tmpdir() roots.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BRIDGE_VERSION,
  CODEX_CLIENT_MARKET,
  CODEX_CLIENT_NAME,
  CODEX_ECONOMY_CLIENT_NAME,
  CODEX_PRE_TOOL_MATCHER,
  CODEX_USER_HOOKS_MANAGED_ID,
  MANAGED_PRE_TOOL_GUARD_FILENAME,
  codexClientCacheDir,
  codexEconomyCacheDir,
  codexUserHooksPath,
  managedPreToolGuardPath,
  resolveHomeRoots,
  syncCodexPlugins,
  syncCodexUserHooks,
  toPosix,
} from '../scripts/lib/tri-install.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ECONOMY_SOURCE = path.join(REPO_ROOT, 'clients', 'codex-economy-plugin');
const CODEX_SOURCE = path.join(REPO_ROOT, 'clients', 'codex-plugin');
const GUARD_SOURCE = path.join(ECONOMY_SOURCE, 'bin', 'pre-tool-guard.mjs');
const EXPECTED_MATCHER = '^(exec|Bash|exec_command|shell|shell_command)$';

function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-codex-install-hooks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listFiles(dir) {
  const out = [];
  const walk = (abs, rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk(dir, '');
  return out.sort();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function assertTreeMatches(actualDir, sourceDir) {
  assert.deepEqual(listFiles(actualDir), listFiles(sourceDir));
  for (const rel of listFiles(sourceDir)) {
    const actual = fs.readFileSync(path.join(actualDir, ...rel.split('/')));
    const expected = fs.readFileSync(path.join(sourceDir, ...rel.split('/')));
    assert.equal(actual.equals(expected), true, `content mismatch: ${rel}`);
  }
}

test('syncCodexPlugins mirrors both plugins, managed guard and user hooks under explicit homeDir', (t) => {
  const home = tempHome(t);
  const result = syncCodexPlugins({ homeDir: home });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.changed, true);

  const roots = resolveHomeRoots({ homeDir: home });
  assert.equal(roots.dshHome, path.join(home, '.dsh'));
  assert.equal(roots.codexHome, path.join(home, '.codex'));

  const agyCache = path.join(
    home, '.codex', 'plugins', 'cache', CODEX_CLIENT_MARKET, CODEX_CLIENT_NAME, BRIDGE_VERSION,
  );
  const economyCache = path.join(
    home, '.codex', 'plugins', 'cache', CODEX_CLIENT_MARKET, CODEX_ECONOMY_CLIENT_NAME, BRIDGE_VERSION,
  );
  assert.equal(codexClientCacheDir({ homeDir: home }), agyCache);
  assert.equal(codexEconomyCacheDir({ homeDir: home }), economyCache);
  assert.equal(result.plugins.find((plugin) => plugin.name === CODEX_CLIENT_NAME).dest, agyCache);
  assert.equal(result.plugins.find((plugin) => plugin.name === CODEX_ECONOMY_CLIENT_NAME).dest, economyCache);
  assertTreeMatches(agyCache, CODEX_SOURCE);
  assertTreeMatches(economyCache, ECONOMY_SOURCE);

  const guardPath = managedPreToolGuardPath({ homeDir: home });
  assert.equal(guardPath, path.join(home, '.dsh', 'hooks', MANAGED_PRE_TOOL_GUARD_FILENAME));
  assert.equal(
    fs.readFileSync(guardPath).equals(fs.readFileSync(GUARD_SOURCE)),
    true,
    'managed guard must be copied to the fixed absolute path',
  );

  const hooksPath = codexUserHooksPath({ homeDir: home });
  assert.equal(hooksPath, path.join(home, '.codex', 'hooks.json'));
  const hooks = readJson(hooksPath);
  assert.equal(hooks.hooks.PreToolUse.length, 1);
  const managed = hooks.hooks.PreToolUse[0];
  assert.equal(managed.id, CODEX_USER_HOOKS_MANAGED_ID);
  assert.equal(managed.matcher, CODEX_PRE_TOOL_MATCHER);
  assert.equal(managed.matcher, EXPECTED_MATCHER);
  assert.equal(managed.hooks.length, 1);
  assert.equal(managed.hooks[0].type, 'command');
  assert.match(managed.hooks[0].command, /^node "/);
  assert.ok(managed.hooks[0].command.includes(toPosix(guardPath)));

  const again = syncCodexPlugins({ homeDir: home });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.changed, false);
  assert.equal(again.hooks.changed, false);
  assert.equal(readJson(hooksPath).hooks.PreToolUse.length, 1);
});

test('syncCodexPlugins removes stale files not in the managed manifest from both plugin caches', (t) => {
  const home = tempHome(t);
  const first = syncCodexPlugins({ homeDir: home });
  assert.equal(first.ok, true, first.error);

  const agyCache = codexClientCacheDir({ homeDir: home });
  const economyCache = codexEconomyCacheDir({ homeDir: home });
  fs.mkdirSync(path.join(agyCache, 'stale-dir'), { recursive: true });
  fs.writeFileSync(path.join(agyCache, 'stale-dir', 'old.mjs'), 'old');
  fs.writeFileSync(path.join(agyCache, 'old-root.txt'), 'old');
  fs.mkdirSync(path.join(economyCache, 'old'), { recursive: true });
  fs.writeFileSync(path.join(economyCache, 'old', 'pre-tool-guard.mjs'), 'old');

  const second = syncCodexPlugins({ homeDir: home });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.changed, true);

  const agyPlugin = second.plugins.find((plugin) => plugin.name === CODEX_CLIENT_NAME);
  assert.ok(agyPlugin.removed.includes('stale-dir/old.mjs'));
  assert.ok(agyPlugin.removed.includes('old-root.txt'));
  assert.equal(fs.existsSync(path.join(agyCache, 'stale-dir', 'old.mjs')), false);
  assert.equal(fs.existsSync(path.join(agyCache, 'stale-dir')), false);
  assert.equal(fs.existsSync(path.join(agyCache, 'old-root.txt')), false);
  assertTreeMatches(agyCache, CODEX_SOURCE);

  const economyPlugin = second.plugins.find((plugin) => plugin.name === CODEX_ECONOMY_CLIENT_NAME);
  assert.ok(economyPlugin.removed.includes('old/pre-tool-guard.mjs'));
  assert.equal(fs.existsSync(path.join(economyCache, 'old')), false);
  assertTreeMatches(economyCache, ECONOMY_SOURCE);
});

test('syncCodexUserHooks preserves third-party hooks, backs up and never duplicates the managed entry', (t) => {
  const home = tempHome(t);
  const hooksPath = path.join(home, '.codex', 'hooks.json');
  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  const thirdParty = {
    matcher: '^Bash$',
    hooks: [{ type: 'command', command: 'echo third-party' }],
  };
  const legacyById = {
    id: CODEX_USER_HOOKS_MANAGED_ID,
    matcher: 'old-matcher',
    hooks: [{ type: 'command', command: 'node old-a.mjs' }],
  };
  const legacyByPath = {
    matcher: 'old-matcher-2',
    hooks: [{ type: 'command', command: 'node "old/path/codex-pre-tool-guard.mjs"' }],
  };
  const original = {
    customKey: { keep: true },
    hooks: {
      PreToolUse: [thirdParty, legacyById, legacyByPath],
      PostToolUse: [{ matcher: '^x$', hooks: [] }],
    },
  };
  const originalText = `${JSON.stringify(original, null, 2)}\n`;
  fs.writeFileSync(hooksPath, originalText);
  const backupPath = `${hooksPath}.bak`;

  const first = syncCodexUserHooks({ homeDir: home });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.changed, true);
  assert.equal(first.backupPath, backupPath);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), originalText);

  const merged = readJson(hooksPath);
  assert.deepEqual(merged.customKey, original.customKey);
  assert.deepEqual(merged.hooks.PostToolUse, original.hooks.PostToolUse);
  assert.equal(merged.hooks.PreToolUse.length, 2);
  assert.deepEqual(merged.hooks.PreToolUse[0], thirdParty);
  const managed = merged.hooks.PreToolUse[1];
  assert.equal(managed.id, CODEX_USER_HOOKS_MANAGED_ID);
  assert.equal(managed.matcher, EXPECTED_MATCHER);
  assert.equal(managed.hooks.length, 1);
  assert.ok(managed.hooks[0].command.includes('codex-pre-tool-guard.mjs'));
  assert.equal(
    merged.hooks.PreToolUse.filter((entry) =>
      JSON.stringify(entry).includes('codex-pre-tool-guard.mjs'),
    ).length,
    1,
  );

  const second = syncCodexUserHooks({ homeDir: home });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.changed, false);
  assert.equal(readJson(hooksPath).hooks.PreToolUse.length, 2);
  assert.deepEqual(readJson(hooksPath).hooks.PreToolUse[0], thirdParty);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), originalText);
});

test('syncCodexUserHooks backs up and preserves the original on bad JSON or invalid structure', (t) => {
  const badHome = tempHome(t);
  const badHooks = path.join(badHome, '.codex', 'hooks.json');
  fs.mkdirSync(path.dirname(badHooks), { recursive: true });
  const badText = '{ "hooks": { "PreToolUse": [';
  fs.writeFileSync(badHooks, badText);

  const badResult = syncCodexUserHooks({ homeDir: badHome });
  assert.equal(badResult.ok, false);
  assert.equal(badResult.code, 'INVALID_HOOKS_JSON');
  assert.equal(badResult.preservedOriginal, true);
  assert.equal(badResult.rolledBack, true);
  assert.equal(fs.readFileSync(badHooks, 'utf8'), badText);
  assert.equal(fs.readFileSync(`${badHooks}.bak`, 'utf8'), badText);

  const structureHome = tempHome(t);
  const structureHooks = path.join(structureHome, '.codex', 'hooks.json');
  fs.mkdirSync(path.dirname(structureHooks), { recursive: true });
  const original = { hooks: { PreToolUse: 'not-an-array' } };
  const originalText = `${JSON.stringify(original, null, 2)}\n`;
  fs.writeFileSync(structureHooks, originalText);

  const structureResult = syncCodexUserHooks({ homeDir: structureHome });
  assert.equal(structureResult.ok, false);
  assert.equal(structureResult.code, 'INVALID_HOOKS_STRUCTURE');
  assert.equal(structureResult.preservedOriginal, true);
  assert.equal(fs.readFileSync(structureHooks, 'utf8'), originalText);
  assert.equal(fs.readFileSync(`${structureHooks}.bak`, 'utf8'), originalText);
});

test('explicit dshHome/codexHome and explicit env keep dry-run and writes inside isolated roots', (t) => {
  const base = tempHome(t);
  const dsh = path.join(base, 'custom-dsh');
  const codex = path.join(base, 'custom-codex');

  const dry = syncCodexPlugins({ dshHome: dsh, codexHome: codex, dryRun: true });
  assert.equal(dry.ok, true, dry.error);
  assert.equal(dry.changed, true);
  assert.equal(fs.existsSync(dsh), false, 'dry-run must not create dshHome');
  assert.equal(fs.existsSync(codex), false, 'dry-run must not create codexHome');

  const written = syncCodexPlugins({ dshHome: dsh, codexHome: codex });
  assert.equal(written.ok, true, written.error);
  assert.equal(written.roots.dshHome, dsh);
  assert.equal(written.roots.codexHome, codex);
  assert.equal(fs.existsSync(managedPreToolGuardPath({ dshHome: dsh, codexHome: codex })), true);
  assert.equal(fs.existsSync(codexUserHooksPath({ dshHome: dsh, codexHome: codex })), true);
  assert.equal(fs.existsSync(path.join(base, '.dsh')), false);
  assert.equal(fs.existsSync(path.join(base, '.codex')), false);

  const envBase = tempHome(t);
  const env = {
    DSH_BRIDGE_DSH_HOME: path.join(envBase, 'env-dsh'),
    DSH_BRIDGE_CODEX_HOME: path.join(envBase, 'env-codex'),
  };
  const roots = resolveHomeRoots({ env });
  assert.equal(roots.dshHome, env.DSH_BRIDGE_DSH_HOME);
  assert.equal(roots.codexHome, env.DSH_BRIDGE_CODEX_HOME);
  const viaEnv = syncCodexPlugins({ env });
  assert.equal(viaEnv.ok, true, viaEnv.error);
  assert.equal(fs.existsSync(path.join(env.DSH_BRIDGE_DSH_HOME, 'hooks', MANAGED_PRE_TOOL_GUARD_FILENAME)), true);
  assert.equal(fs.existsSync(path.join(env.DSH_BRIDGE_CODEX_HOME, 'hooks.json')), true);
});

test('dsh-economy package has no duplicate active PreToolUse hook mount', (t) => {
  const pluginDir = path.join(REPO_ROOT, 'clients', 'codex-economy-plugin');
  const plugin = readJson(path.join(pluginDir, '.codex-plugin', 'plugin.json'));
  assert.equal(plugin.name, 'dsh-economy');
  assert.equal(plugin.version, BRIDGE_VERSION);
  assert.equal(Object.prototype.hasOwnProperty.call(plugin, 'hooks'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plugin, 'mcpServers'), false);

  const hooks = readJson(path.join(pluginDir, 'hooks.json'));
  assert.ok(Array.isArray(hooks.hooks.PreToolUse));
  assert.equal(hooks.hooks.PreToolUse.length, 0);
  assert.equal(JSON.stringify(hooks).includes('pre-tool-guard.mjs'), false);
  assert.equal(fs.existsSync(path.join(pluginDir, 'bin', 'pre-tool-guard.mjs')), true);

  const home = tempHome(t);
  const synced = syncCodexPlugins({ homeDir: home });
  assert.equal(synced.ok, true, synced.error);
  const economyCache = codexEconomyCacheDir({ homeDir: home });
  const cachedPlugin = readJson(path.join(economyCache, '.codex-plugin', 'plugin.json'));
  assert.equal(Object.prototype.hasOwnProperty.call(cachedPlugin, 'hooks'), false);
  const cachedHooks = readJson(path.join(economyCache, 'hooks.json'));
  assert.equal(cachedHooks.hooks.PreToolUse.length, 0);
});
