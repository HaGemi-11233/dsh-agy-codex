/**
 * W1-A: independent read-only authorization roots and persistence.
 *
 * Coverage:
 *   1. Persistence write/read, canonicalization, record shape and updates.
 *   2. Atomic same-directory tmp + rename writes leave no temporary residue.
 *   3. Drive/filesystem roots and the home directory itself are rejected.
 *   4. Codex trusted-project import is ON by default (D3), disabled by
 *      `DSH_BRIDGE_IMPORT_CODEX_TRUSTED=off|0|false|no`, and validated.
 *   5. Cold-start `/bridge/readonly/*` serves persisted roots (without any
 *      prior exec), still denies unauthorized directories with 403, and the
 *      exec boundary (`currentWorkspaceRoots()`) never includes read-only-only
 *      roots.
 *
 * Every path is derived at runtime from os.tmpdir()/os.homedir(); this file
 * contains no machine-specific absolute path literals.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  IMPORT_CODEX_TRUSTED_ENV,
  READONLY_SCOPE,
  READONLY_WORKSPACES_FILE_ENV,
  loadReadonlyWorkspaceRootRecords,
  loadReadonlyWorkspaceRoots,
  normalizeReadonlyRoot,
  registerReadonlyWorkspaceRoot,
  resolveReadonlyWorkspacesFile,
  saveReadonlyWorkspaceRoots,
} from '../dsh-plugin/lib/core/readonly-roots.mjs';
import { startUnifiedBridgeServer } from '../dsh-plugin/lib/core/bridge-server.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin');

// Strict environment isolation: never read the host ~/.codex, ~/.dsh or
// readonly persistence file. Every path points inside a throwaway temp tree.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ro-test-env-'));
const TEST_HOME = path.join(TEST_ROOT, 'home');
const TEST_CODEX_HOME = path.join(TEST_ROOT, 'codex-home');
const TEST_READONLY_FILE = path.join(TEST_ROOT, 'readonly-workspaces.json');
fs.mkdirSync(TEST_HOME, { recursive: true });
fs.mkdirSync(TEST_CODEX_HOME, { recursive: true });
const ISOLATED_ENV = {
  HOME: TEST_HOME,
  USERPROFILE: TEST_HOME,
  CODEX_HOME: TEST_CODEX_HOME,
  DSH_BRIDGE_READONLY_WORKSPACES_FILE: TEST_READONLY_FILE,
};
/** @type {Map<string, string|undefined>} */
const SAVED_ENV = new Map();
for (const [key, value] of Object.entries(ISOLATED_ENV)) {
  SAVED_ENV.set(key, process.env[key]);
  process.env[key] = value;
}

/** @param {string} url @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options] */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    'x-bridge-caller-session': 'readonly-roots-test-session',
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
    req.setTimeout(15000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

/** @param {string} secret */
function auth(secret) {
  return { authorization: `Bearer ${secret}` };
}

/** @param {string} target */
function canonical(target) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(target)
      : fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** @type {string[]} */
const sandboxes = [];

/** @param {string} prefix */
function makeSandbox(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}

/** @param {Record<string, string|undefined>} vars @param {() => any} fn */
function withEnv(vars, fn) {
  /** @type {Map<string, string|undefined>} */
  const previous = new Map();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

after(() => {
  for (const dir of sandboxes.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort test cleanup */
    }
  }
  for (const [key, value] of SAVED_ENV) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    /* best-effort test cleanup */
  }
});

test('persists, canonicalizes, updates and atomically writes read-only roots', () => {
  const sandbox = makeSandbox('dsh-ro-roots-');
  const stateDir = path.join(sandbox, 'state');
  const file = path.join(stateDir, 'readonly-workspaces.json');
  const rootA = path.join(sandbox, 'project-a');
  const rootB = path.join(sandbox, 'project-b');
  fs.mkdirSync(path.join(rootA, 'src'), { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });

  const first = registerReadonlyWorkspaceRoot(rootA, {
    file,
    source: 'install',
    grantedAt: '2026-01-02T03:04:05.000Z',
  });
  assert.equal(first.ok, true);
  assert.equal(first.record.canonicalRoot, canonical(rootA));
  assert.equal(first.record.source, 'install');
  assert.equal(first.record.scope, READONLY_SCOPE);
  assert.equal(first.record.grantedAt, '2026-01-02T03:04:05.000Z');

  const second = registerReadonlyWorkspaceRoot(rootB, { file, source: 'manual' });
  assert.equal(second.ok, true);

  const loaded = loadReadonlyWorkspaceRoots({ file, importCodexTrusted: false });
  assert.deepEqual([...loaded].sort(), [canonical(rootA), canonical(rootB)].sort());

  const records = loadReadonlyWorkspaceRootRecords({ file, importCodexTrusted: false });
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.deepEqual(Object.keys(record).sort(), ['canonicalRoot', 'grantedAt', 'scope', 'source']);
    assert.equal(record.scope, 'readonly');
    assert.ok(['install', 'manual', 'codex-trusted'].includes(record.source));
    assert.ok(!Number.isNaN(Date.parse(record.grantedAt)));
  }

  // Updating an existing root replaces it instead of duplicating the record.
  const updated = registerReadonlyWorkspaceRoot(rootA, { file, source: 'manual' });
  assert.equal(updated.ok, true);
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(persisted.version, 1);
  assert.equal(persisted.roots.length, 2);
  assert.equal(persisted.roots.filter((entry) => entry.canonicalRoot === canonical(rootA)).length, 1);

  // Atomic write leaves no temporary files behind.
  const entries = fs.readdirSync(stateDir);
  assert.deepEqual(entries, ['readonly-workspaces.json']);
  assert.deepEqual(entries.filter((name) => name.endsWith('.tmp')), []);

  // A failed rename also cleans up its temporary file.
  const blockedTarget = path.join(sandbox, 'blocked-target');
  fs.mkdirSync(blockedTarget, { recursive: true });
  const failed = saveReadonlyWorkspaceRoots([{ canonicalRoot: rootB, source: 'manual' }], {
    file: blockedTarget,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'WRITE_FAILED');
  assert.deepEqual(
    fs.readdirSync(sandbox).filter((name) => name.includes('.tmp')),
    [],
  );
});

test('rejects drive/filesystem roots, home and unsafe paths', () => {
  const sandbox = makeSandbox('dsh-ro-roots-');
  const fakeHome = path.join(sandbox, 'home');
  const project = path.join(fakeHome, 'project');
  fs.mkdirSync(project, { recursive: true });

  const fsRoot = path.parse(process.cwd()).root;
  const rootVerdict = normalizeReadonlyRoot(fsRoot);
  assert.equal(rootVerdict.ok, false);
  assert.equal(rootVerdict.code, 'ROOT_DIRECTORY');

  if (process.platform === 'win32') {
    const currentDrive = (path.parse(process.cwd()).root[0] || 'C').toUpperCase();
    const otherDrive = String.fromCharCode(((currentDrive.charCodeAt(0) - 65 + 1) % 26) + 65);
    const otherRoot = `${otherDrive}:${path.sep}`;
    const otherVerdict = normalizeReadonlyRoot(otherRoot);
    assert.equal(otherVerdict.ok, false);
    assert.equal(otherVerdict.code, 'ROOT_DIRECTORY');
  }

  const homeVerdict = normalizeReadonlyRoot(os.homedir());
  assert.equal(homeVerdict.ok, false);
  assert.equal(homeVerdict.code, 'HOME_DIRECTORY');

  const fakeHomeVerdict = normalizeReadonlyRoot(fakeHome, { homeDir: fakeHome });
  assert.equal(fakeHomeVerdict.ok, false);
  assert.equal(fakeHomeVerdict.code, 'HOME_DIRECTORY');

  // A normal project directory below home is still allowed.
  const insideHome = normalizeReadonlyRoot(project, { homeDir: fakeHome });
  assert.equal(insideHome.ok, true);
  assert.equal(insideHome.canonicalRoot, canonical(project));

  assert.equal(normalizeReadonlyRoot('relative/dir').ok, false);
  assert.equal(normalizeReadonlyRoot(path.join(sandbox, 'does-not-exist')).code, 'PATH_NOT_FOUND');
  if (process.platform === 'win32') {
    const unc = `${path.sep}${path.sep}server${path.sep}share`;
    assert.equal(normalizeReadonlyRoot(unc).ok, false);
  }

  // Rejected registrations must not create the persistence file.
  const file = path.join(sandbox, 'state', 'readonly-workspaces.json');
  assert.equal(registerReadonlyWorkspaceRoot(fsRoot, { file }).ok, false);
  assert.equal(registerReadonlyWorkspaceRoot(fakeHome, { file, homeDir: fakeHome }).ok, false);
  assert.equal(fs.existsSync(file), false);
});

test('Codex trusted project import is on by default (D3), disabled by env, and validated', () => {
  const sandbox = makeSandbox('dsh-ro-roots-');
  const fakeHome = path.join(sandbox, 'home');
  const codexDir = path.join(fakeHome, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const trustedRoot = path.join(sandbox, 'codex-trusted');
  const untrustedRoot = path.join(sandbox, 'codex-untrusted');
  fs.mkdirSync(trustedRoot, { recursive: true });
  fs.mkdirSync(untrustedRoot, { recursive: true });

  const fsRoot = path.parse(process.cwd()).root;
  const configFile = path.join(codexDir, 'config.toml');
  fs.writeFileSync(
    configFile,
    [
      `[projects.'${trustedRoot}']`,
      'trust_level = "trusted"',
      '',
      `[projects.'${untrustedRoot}']`,
      'trust_level = "untrusted"',
      '',
      `[projects.'${fsRoot}']`,
      'trust_level = "trusted"',
      '',
      `[projects.'${fakeHome}']`,
      'trust_level = "trusted"',
      '',
    ].join('\n'),
    'utf8',
  );
  const file = path.join(sandbox, 'state', 'readonly-workspaces.json');

  // D3: trusted import is ON by default and only imports trusted local dirs.
  withEnv({ [IMPORT_CODEX_TRUSTED_ENV]: undefined }, () => {
    const defaultRecords = loadReadonlyWorkspaceRootRecords({
      file,
      homeDir: fakeHome,
      codexConfigFile: configFile,
    });
    assert.equal(defaultRecords.length, 1);
    assert.equal(defaultRecords[0].canonicalRoot, canonical(trustedRoot));
    assert.equal(defaultRecords[0].source, 'codex-trusted');
    assert.equal(defaultRecords[0].scope, 'readonly');
  });

  withEnv({ [IMPORT_CODEX_TRUSTED_ENV]: 'off' }, () => {
    assert.deepEqual(
      loadReadonlyWorkspaceRoots({ file, homeDir: fakeHome, codexConfigFile: configFile }),
      [],
    );
  });

  withEnv({ [IMPORT_CODEX_TRUSTED_ENV]: '0' }, () => {
    assert.deepEqual(
      loadReadonlyWorkspaceRoots({ file, homeDir: fakeHome, codexConfigFile: configFile }),
      [],
    );
  });

  withEnv({ [IMPORT_CODEX_TRUSTED_ENV]: '1' }, () => {
    const records = loadReadonlyWorkspaceRootRecords({
      file,
      homeDir: fakeHome,
      codexConfigFile: configFile,
    });
    assert.equal(records.length, 1);
    assert.equal(records[0].canonicalRoot, canonical(trustedRoot));
    assert.equal(records[0].source, 'codex-trusted');
    assert.equal(records[0].scope, 'readonly');
    assert.equal(
      loadReadonlyWorkspaceRoots({ file, homeDir: fakeHome, codexConfigFile: configFile }).includes(
        canonical(trustedRoot),
      ),
      true,
    );
  });
});

test('cold-start readonly routes allow persisted roots, deny others and keep exec boundary closed', async () => {
  const sandbox = makeSandbox('dsh-ro-bridge-');
  const readonlyRoot = path.join(sandbox, 'readonly-project');
  const unauthorizedRoot = path.join(sandbox, 'unauthorized-project');
  fs.mkdirSync(readonlyRoot, { recursive: true });
  fs.mkdirSync(unauthorizedRoot, { recursive: true });
  fs.writeFileSync(path.join(readonlyRoot, 'note.txt'), 'READONLY_OK\n', 'utf8');
  fs.writeFileSync(path.join(unauthorizedRoot, 'secret.txt'), 'UNAUTHORIZED_SECRET\n', 'utf8');

  const file = path.join(sandbox, 'state', 'readonly-workspaces.json');
  assert.equal(registerReadonlyWorkspaceRoot(readonlyRoot, { file, source: 'install' }).ok, true);

  const envVars = {
    [READONLY_WORKSPACES_FILE_ENV]: file,
    DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS: undefined,
    DSH_BRIDGE_ALLOWED_WORKSPACES: undefined,
    [IMPORT_CODEX_TRUSTED_ENV]: undefined,
  };
  /** @type {Record<string, string|undefined>} */
  const savedEnv = {};
  for (const [key, value] of Object.entries(envVars)) {
    savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  /** @type {null | {close: () => Promise<unknown>, url: string}} */
  let server = null;
  try {
    // Zero exec-registered roots, and no /bridge/exec call precedes the reads.
    server = await startUnifiedBridgeServer({
      pluginRoot: PLUGIN_ROOT,
      host: '127.0.0.1',
      port: 0,
      discoveryDir: path.join(sandbox, 'discovery'),
      jobsRoot: path.join(sandbox, 'jobs'),
      allowedWorkspaces: [],
    });
    const discovery = JSON.parse(
      fs.readFileSync(path.join(sandbox, 'discovery', 'dsh-codex-client.json'), 'utf8'),
    );

    const allowedBatch = await requestJson(`${server.url}/bridge/readonly/read-batch`, {
      method: 'POST',
      headers: auth(discovery.readSecret),
      body: { cwd: readonlyRoot, items: [{ path: 'note.txt' }] },
    });
    assert.equal(allowedBatch.status, 200);
    assert.equal(allowedBatch.json.ok, true);
    assert.match(allowedBatch.json.items[0].content, /READONLY_OK/);

    const allowedSearch = await requestJson(`${server.url}/bridge/readonly/search`, {
      method: 'POST',
      headers: auth(discovery.readSecret),
      body: { cwd: readonlyRoot, queries: [{ pattern: 'READONLY_OK' }] },
    });
    assert.equal(allowedSearch.status, 200);
    assert.equal(allowedSearch.json.ok, true);
    assert.ok(allowedSearch.json.totalMatches >= 1);
    assert.ok(allowedSearch.json.queries[0].hits.length >= 1);

    const deniedBatch = await requestJson(`${server.url}/bridge/readonly/read-batch`, {
      method: 'POST',
      headers: auth(discovery.readSecret),
      body: { cwd: unauthorizedRoot, items: [{ path: 'secret.txt' }] },
    });
    assert.equal(deniedBatch.status, 403);
    assert.equal(deniedBatch.json.ok, false);
    assert.equal(deniedBatch.json.code, 'PATH_OUTSIDE_WORKSPACE');

    const deniedSearch = await requestJson(`${server.url}/bridge/readonly/search`, {
      method: 'POST',
      headers: auth(discovery.readSecret),
      body: { cwd: unauthorizedRoot, queries: [{ pattern: 'UNAUTHORIZED_SECRET' }] },
    });
    assert.equal(deniedSearch.status, 403);
    assert.equal(deniedSearch.json.ok, false);
    assert.equal(deniedSearch.json.code, 'PATH_OUTSIDE_WORKSPACE');

    // The read-only-only root must not leak into the exec authorization boundary.
    const execDenied = await requestJson(`${server.url}/bridge/exec`, {
      method: 'POST',
      headers: auth(discovery.execSecret),
      body: {
        cwd: readonlyRoot,
        workspaceRoot: readonlyRoot,
        file: path.join(readonlyRoot, 'not-an-exec-entry.mjs'),
      },
    });
    assert.equal(execDenied.status, 403);
    assert.equal(execDenied.json.ok, false);
    assert.equal(execDenied.json.code, 'WORKSPACE_NOT_ALLOWED');
  } finally {
    if (server) {
      try {
        await server.close();
      } catch {
        /* best-effort server cleanup */
      }
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('CODEX_HOME and HOME/USERPROFILE isolation drive config and persistence paths', () => {
  const sandbox = makeSandbox('dsh-ro-env-isolation-');
  const fakeHome = path.join(sandbox, 'home');
  const envCodexHome = path.join(sandbox, 'env-codex-home');
  fs.mkdirSync(path.join(envCodexHome), { recursive: true });
  const envTrustedRoot = path.join(sandbox, 'env-trusted-project');
  fs.mkdirSync(envTrustedRoot, { recursive: true });
  fs.writeFileSync(
    path.join(envCodexHome, 'config.toml'),
    [`[projects.'${envTrustedRoot}']`, 'trust_level = "trusted"', ''].join('\n'),
    'utf8',
  );

  // A decoy config under HOME/.codex must NOT be used while CODEX_HOME points
  // elsewhere; the env-pointed CODEX_HOME wins.
  const decoyHome = path.join(sandbox, 'decoy-home');
  fs.mkdirSync(path.join(decoyHome, '.codex'), { recursive: true });
  const decoyTrusted = path.join(sandbox, 'decoy-trusted-project');
  fs.mkdirSync(decoyTrusted, { recursive: true });
  fs.writeFileSync(
    path.join(decoyHome, '.codex', 'config.toml'),
    [`[projects.'${decoyTrusted}']`, 'trust_level = "trusted"', ''].join('\n'),
    'utf8',
  );

  const file = path.join(sandbox, 'state', 'readonly-workspaces.json');
  withEnv(
    {
      CODEX_HOME: envCodexHome,
      HOME: decoyHome,
      USERPROFILE: decoyHome,
      [IMPORT_CODEX_TRUSTED_ENV]: undefined,
      [READONLY_WORKSPACES_FILE_ENV]: file,
    },
    () => {
      const records = loadReadonlyWorkspaceRootRecords({ file, homeDir: fakeHome });
      assert.deepEqual(
        records.map((record) => record.canonicalRoot),
        [canonical(envTrustedRoot)],
      );
      assert.equal(records[0].source, 'codex-trusted');
      assert.equal(resolveReadonlyWorkspacesFile(), path.resolve(file));
    },
  );

  // Without CODEX_HOME, HOME (or USERPROFILE) supplies the .codex directory.
  const homeCodexHome = path.join(fakeHome, '.codex');
  fs.mkdirSync(homeCodexHome, { recursive: true });
  const homeTrustedRoot = path.join(sandbox, 'home-trusted-project');
  fs.mkdirSync(homeTrustedRoot, { recursive: true });
  fs.writeFileSync(
    path.join(homeCodexHome, 'config.toml'),
    [`[projects.'${homeTrustedRoot}']`, 'trust_level = "trusted"', ''].join('\n'),
    'utf8',
  );

  withEnv(
    {
      CODEX_HOME: undefined,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      [IMPORT_CODEX_TRUSTED_ENV]: undefined,
      [READONLY_WORKSPACES_FILE_ENV]: undefined,
    },
    () => {
      const records = loadReadonlyWorkspaceRootRecords({ file, homeDir: fakeHome });
      assert.deepEqual(
        records.map((record) => record.canonicalRoot),
        [canonical(homeTrustedRoot)],
      );
      assert.equal(
        resolveReadonlyWorkspacesFile(),
        path.join(fakeHome, '.dsh', 'readonly-workspaces.json'),
      );
    },
  );
});
