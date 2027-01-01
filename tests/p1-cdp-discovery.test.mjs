/**
 * P1 Wave 0 / Chunk P1-A: CDP auto-discovery + instance safety validation.
 *
 * Both repository layouts are supported so this exact test file is byte-identical
 * across dsh-agy-codex and dsh-agy-bridge. Every fixture is a loopback HTTP mock
 * and a temp directory under os.tmpdir(); the real user home is never touched.
 * No child_process is used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const LIB_URLS = [
  new URL('../clients/agy-plugin/bin/lib/cdp-discovery.mjs', import.meta.url),
  new URL('../agy-plugin/bin/lib/cdp-discovery.mjs', import.meta.url),
];
const LIB_URL = LIB_URLS.find((url) => fs.existsSync(url));
assert.ok(LIB_URL, 'cdp-discovery.mjs must exist in one of the repository layouts');
const {
  discoverCdpTarget,
  toPublicCdpDiagnostics,
  getCdpLaunchGuide,
} = await import(LIB_URL.href);

const VERSION_WS_PATH = '/devtools/browser/p1-test-browser';
const DEFAULT_TARGET_ID = 'page-target-1';

function tempDir(t, prefix = 'p1-cdp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(res, payload, status = 200) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function makePageTarget(port, id = DEFAULT_TARGET_ID, overrides = {}) {
  return {
    id,
    type: 'page',
    title: `Secret Window ${id}`,
    url: `https://example.invalid/private/${id}`,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}`,
    ...overrides,
  };
}

function serveCdp(req, res, port, options = {}) {
  const {
    versionPath = VERSION_WS_PATH,
    version = null,
    targets = (targetPort) => [makePageTarget(targetPort)],
  } = options;
  if (req.url === '/json/version') {
    const payload = version ? version(port) : {
      Browser: 'Antigravity/1.0.0',
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}${versionPath}`,
    };
    sendJson(res, payload);
    return;
  }
  if (req.url === '/json/list') {
    sendJson(res, typeof targets === 'function' ? targets(port) : targets);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
}

async function startCdpServer(t, handler) {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  server.on('request', (req, res) => handler(req, res, port));
  t.after(async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { server, port };
}

function writePortFile(filePath, port, wsPath = VERSION_WS_PATH) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${port}\n${wsPath}\n`);
  return filePath;
}

function linuxOpts(root, overrides = {}) {
  return {
    platform: 'linux',
    env: { XDG_CONFIG_HOME: root },
    homedir: path.join(root, 'home'),
    cacheTtlMs: 0,
    ...overrides,
  };
}

test('exports the three documented public functions', () => {
  assert.equal(typeof discoverCdpTarget, 'function');
  assert.equal(typeof toPublicCdpDiagnostics, 'function');
  assert.equal(typeof getCdpLaunchGuide, 'function');
});

test('locates DevToolsActivePort on win32, darwin and linux', async (t) => {
  const root = tempDir(t, 'p1-cdp-paths-');
  const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port));

  const winRoot = path.join(root, 'win');
  const winFile = writePortFile(
    path.join(winRoot, 'Antigravity', 'DevToolsActivePort'),
    mock.port,
  );
  const win = await discoverCdpTarget({
    platform: 'win32',
    env: { APPDATA: winRoot },
    homedir: path.join(root, 'win-home'),
    cacheTtlMs: 0,
  });
  assert.equal(win.ok, true);
  assert.equal(win.source, 'devtools-active-port');
  assert.equal(win.port, mock.port);
  assert.equal(win.portFile, winFile);
  assert.equal(win.targetStatus, 'unique');
  assert.equal(win.wsPathVerified, true);

  const darwinHome = path.join(root, 'darwin-home');
  writePortFile(
    path.join(darwinHome, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
    mock.port,
  );
  const darwin = await discoverCdpTarget({
    platform: 'darwin',
    env: {},
    homedir: darwinHome,
    cacheTtlMs: 0,
  });
  assert.equal(darwin.ok, true);
  assert.equal(darwin.source, 'devtools-active-port');
  assert.equal(darwin.targetStatus, 'unique');
  assert.equal(darwin.wsPathVerified, true);

  const xdgRoot = path.join(root, 'xdg');
  writePortFile(path.join(xdgRoot, 'Antigravity', 'DevToolsActivePort'), mock.port);
  const linuxXdg = await discoverCdpTarget(linuxOpts(xdgRoot));
  assert.equal(linuxXdg.ok, true);
  assert.equal(linuxXdg.source, 'devtools-active-port');
  assert.equal(linuxXdg.targetStatus, 'unique');
  assert.equal(linuxXdg.wsPathVerified, true);

  const linuxHome = path.join(root, 'linux-home');
  writePortFile(
    path.join(linuxHome, '.config', 'Antigravity', 'DevToolsActivePort'),
    mock.port,
  );
  const linuxFallback = await discoverCdpTarget({
    platform: 'linux',
    env: {},
    homedir: linuxHome,
    cacheTtlMs: 0,
  });
  assert.equal(linuxFallback.ok, true);
  assert.equal(linuxFallback.source, 'devtools-active-port');
  assert.equal(linuxFallback.targetStatus, 'unique');
});

test('honors a valid DSH_BRIDGE_CDP_PORT and cross-checks same-port port-file WS path', async (t) => {
  const root = tempDir(t, 'p1-cdp-env-');
  const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port));

  const matchingRoot = path.join(root, 'matching');
  writePortFile(path.join(matchingRoot, 'Antigravity', 'DevToolsActivePort'), mock.port);
  const matching = await discoverCdpTarget(linuxOpts(matchingRoot, {
    env: {
      DSH_BRIDGE_CDP_PORT: String(mock.port),
      XDG_CONFIG_HOME: matchingRoot,
    },
  }));
  assert.equal(matching.ok, true);
  assert.equal(matching.source, 'env');
  assert.equal(matching.port, mock.port);
  assert.equal(matching.wsPathVerified, true);
  assert.equal(matching.targetStatus, 'unique');

  const noFileRoot = path.join(root, 'nofile');
  const noFile = await discoverCdpTarget(linuxOpts(noFileRoot, {
    env: {
      DSH_BRIDGE_CDP_PORT: String(mock.port),
      XDG_CONFIG_HOME: noFileRoot,
    },
  }));
  assert.equal(noFile.ok, true);
  assert.equal(noFile.source, 'env');
  assert.equal(noFile.wsPathVerified, false);
  assert.equal(noFile.discovered, true);
  assert.equal(noFile.verified, false);
  assert.equal(noFile.matched, false);
  assert.ok(noFile.warnings.includes('ws-path-unverified'));

  const mismatchRoot = path.join(root, 'mismatch');
  writePortFile(
    path.join(mismatchRoot, 'Antigravity', 'DevToolsActivePort'),
    mock.port === 1 ? 2 : 1,
  );
  const mismatch = await discoverCdpTarget(linuxOpts(mismatchRoot, {
    env: {
      DSH_BRIDGE_CDP_PORT: String(mock.port),
      XDG_CONFIG_HOME: mismatchRoot,
    },
  }));
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.source, 'env');
  assert.equal(mismatch.wsPathVerified, false);
  assert.ok(mismatch.warnings.includes('port-file-port-mismatch'));
  assert.ok(mismatch.warnings.includes('ws-path-unverified'));
});

test('rejects invalid DSH_BRIDGE_CDP_PORT values and never probes them', async (t) => {
  const root = tempDir(t, 'p1-cdp-badenv-');
  const invalidValues = ['0', '65536', '655360', '-1', '1.5', 'abc', '9222x', '+9222'];
  for (const raw of invalidValues) {
    const result = await discoverCdpTarget({
      platform: 'linux',
      env: { DSH_BRIDGE_CDP_PORT: raw, XDG_CONFIG_HOME: root },
      homedir: path.join(root, 'home'),
      cacheTtlMs: 0,
    });
    assert.equal(result.ok, false, raw);
    assert.equal(result.status, 'invalid-env-port', raw);
    assert.equal(result.envPortInvalid, true, raw);
    assert.equal(result.targetStatus, 'none', raw);
    assert.equal(result.attempts, 0, raw);
    assert.equal(result.source, null, raw);
  }
});

test('rejects non-loopback requested hosts before any I/O', async (t) => {
  const root = tempDir(t, 'p1-cdp-badhost-');
  for (const host of ['0.0.0.0', '192.168.1.10', 'example.com', '::1', '[::1]']) {
    const result = await discoverCdpTarget({
      platform: 'linux',
      env: { XDG_CONFIG_HOME: root },
      homedir: path.join(root, 'home'),
      cacheTtlMs: 0,
      host,
    });
    assert.equal(result.ok, false, host);
    assert.equal(result.status, 'invalid-host', host);
    assert.equal(result.targetStatus, 'none', host);
    assert.equal(result.attempts, 0, host);
  }

  const localhost = await discoverCdpTarget({
    platform: 'linux',
    env: { XDG_CONFIG_HOME: path.join(root, 'empty') },
    homedir: path.join(root, 'home'),
    cacheTtlMs: 0,
    host: 'localhost',
  });
  assert.equal(localhost.status, 'port-file-missing');
});

test('reports missing and malformed DevToolsActivePort without probing', async (t) => {
  const root = tempDir(t, 'p1-cdp-portfile-');
  const base = linuxOpts(root, {
    env: { XDG_CONFIG_HOME: path.join(root, 'xdg-missing') },
  });

  const missing = await discoverCdpTarget(base);
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'port-file-missing');
  assert.equal(missing.targetStatus, 'none');
  assert.equal(missing.attempts, 0);

  const cases = [
    ['zero-port', '0\n/devtools/browser/test-browser\n', 'invalid-port'],
    ['non-numeric', 'not-a-port\n/devtools/browser/test-browser\n', 'invalid-port'],
    ['missing-ws', '9222\n', 'missing-ws-path'],
    ['empty-second-line', '9222\n\n', 'missing-ws-path'],
    ['ws-url-not-path', '9222\nws://127.0.0.1:9222/devtools/browser/test-browser\n', 'invalid-ws-path'],
  ];
  for (const [label, content, detail] of cases) {
    const file = path.join(root, label, 'DevToolsActivePort');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const result = await discoverCdpTarget({ ...base, portFile: file });
    assert.equal(result.ok, false, label);
    assert.equal(result.status, 'port-file-invalid', label);
    assert.equal(result.error.detail, detail, label);
    assert.equal(result.targetStatus, 'none', label);
    assert.equal(result.attempts, 0, label);
  }

  const huge = path.join(root, 'huge', 'DevToolsActivePort');
  fs.mkdirSync(path.dirname(huge), { recursive: true });
  fs.writeFileSync(huge, '9'.repeat(4097));
  const tooBig = await discoverCdpTarget({ ...base, portFile: huge });
  assert.equal(tooBig.status, 'port-file-invalid');
  assert.equal(tooBig.error.detail, 'too-large');
});

test('rejects HTTP 3xx redirects for both endpoints without following them', async (t) => {
  const root = tempDir(t, 'p1-cdp-redirect-');
  let redirectedHits = 0;
  const redirectTarget = await startCdpServer(t, (req, res, port) => {
    redirectedHits += 1;
    serveCdp(req, res, port);
  });

  const versionRedirect = await startCdpServer(t, (req, res, port) => {
    if (req.url === '/json/version') {
      res.writeHead(302, {
        location: `http://127.0.0.1:${redirectTarget.port}/json/version`,
      });
      res.end();
      return;
    }
    serveCdp(req, res, port);
  });
  const file = path.join(root, 'Antigravity', 'DevToolsActivePort');
  writePortFile(file, versionRedirect.port);
  const base = linuxOpts(root);
  const first = await discoverCdpTarget(base);
  assert.equal(first.ok, false);
  assert.equal(first.status, 'redirect');
  assert.equal(first.httpStatus, 302);
  assert.equal(first.targetStatus, 'none');
  assert.equal(redirectedHits, 0);

  const listRedirect = await startCdpServer(t, (req, res, port) => {
    if (req.url === '/json/list') {
      res.writeHead(302, {
        location: `http://127.0.0.1:${redirectTarget.port}/json/list`,
      });
      res.end();
      return;
    }
    serveCdp(req, res, port);
  });
  writePortFile(file, listRedirect.port);
  const second = await discoverCdpTarget(base);
  assert.equal(second.ok, false);
  assert.equal(second.status, 'redirect');
  assert.equal(second.httpStatus, 302);
  assert.equal(second.targetStatus, 'none');
  assert.equal(redirectedHits, 0);
});

test('rejects a /json/version WS path that disagrees with DevToolsActivePort', async (t) => {
  const root = tempDir(t, 'p1-cdp-wspath-');
  let listHits = 0;
  const mock = await startCdpServer(t, (req, res, port) => {
    if (req.url === '/json/list') listHits += 1;
    serveCdp(req, res, port, { versionPath: '/devtools/browser/other-browser' });
  });
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);

  const result = await discoverCdpTarget(linuxOpts(root));
  assert.equal(result.ok, false);
  assert.equal(result.status, 'ws-path-mismatch');
  assert.equal(result.targetStatus, 'none');
  assert.equal(result.target, null);
  assert.equal(result.wsPathVerified, false);
  assert.equal(result.attempts, 1);
  assert.equal(listHits, 0);
});

test('rejects non-loopback, wrong-port or missing websocket URLs', async (t) => {
  const root = tempDir(t, 'p1-cdp-wsurl-');
  const cases = [
    {
      name: 'version-host',
      expected: 'unsafe-version-ws-url',
      version: (port) => ({
        Browser: 'Antigravity/1.0.0',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://192.168.10.20:${port}${VERSION_WS_PATH}`,
      }),
    },
    {
      name: 'version-port',
      expected: 'version-ws-port-mismatch',
      version: (port) => ({
        Browser: 'Antigravity/1.0.0',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port === 65535 ? 65534 : port + 1}${VERSION_WS_PATH}`,
      }),
    },
    {
      name: 'target-host',
      expected: 'unsafe-target-ws-url',
      targets: (port) => [
        makePageTarget(port, DEFAULT_TARGET_ID, {
          webSocketDebuggerUrl: `ws://10.0.0.8:${port}/devtools/page/x`,
        }),
      ],
    },
    {
      name: 'target-missing',
      expected: 'target-missing-ws-url',
      targets: (port) => [
        makePageTarget(port, DEFAULT_TARGET_ID, { webSocketDebuggerUrl: undefined }),
      ],
    },
  ];

  for (const item of cases) {
    const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port, {
      version: item.version ?? null,
      targets: item.targets,
    }));
    const caseRoot = path.join(root, item.name);
    writePortFile(path.join(caseRoot, 'Antigravity', 'DevToolsActivePort'), mock.port);
    const result = await discoverCdpTarget({
      platform: 'linux',
      env: { XDG_CONFIG_HOME: caseRoot },
      homedir: path.join(root, 'home'),
      cacheTtlMs: 0,
    });
    assert.equal(result.ok, false, item.name);
    assert.equal(result.status, item.expected, item.name);
    assert.equal(result.target, null, item.name);
    assert.equal(
      result.targetStatus,
      item.name.startsWith('target-') ? 'invalid' : 'none',
      item.name,
    );
  }
});

test('accepts loopback localhost WS URLs and pins probes to 127.0.0.1', async (t) => {
  const root = tempDir(t, 'p1-cdp-localhost-');
  const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port, {
    version: (versionPort) => ({
      Browser: 'Antigravity/1.0.0',
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: `ws://localhost:${versionPort}${VERSION_WS_PATH}`,
    }),
  }));
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);

  const viaDefaultHost = await discoverCdpTarget(linuxOpts(root));
  assert.equal(viaDefaultHost.ok, true);
  assert.equal(viaDefaultHost.host, '127.0.0.1');
  assert.equal(viaDefaultHost.wsPathVerified, true);

  const viaLocalhost = await discoverCdpTarget(linuxOpts(root, { host: 'localhost' }));
  assert.equal(viaLocalhost.ok, true);
  assert.equal(viaLocalhost.host, 'localhost');
  assert.equal(viaLocalhost.targetStatus, 'unique');
});

test('selects the only page target and returns a sanitized candidate summary', async (t) => {
  const root = tempDir(t, 'p1-cdp-unique-');
  const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port, {
    targets: (targetPort) => [
      {
        id: 'worker-1',
        type: 'service_worker',
        title: 'Secret Service Worker',
        url: 'https://example.invalid/private/sw',
        webSocketDebuggerUrl: `ws://127.0.0.1:${targetPort}/devtools/page/worker-1`,
      },
      {
        id: 'background-1',
        type: 'background_page',
        title: 'Secret Background',
        url: 'https://example.invalid/private/bg',
        webSocketDebuggerUrl: `ws://127.0.0.1:${targetPort}/devtools/page/background-1`,
      },
      makePageTarget(targetPort, 'page-abcdef123456'),
    ],
  }));
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);

  const result = await discoverCdpTarget(linuxOpts(root));
  assert.equal(result.ok, true);
  assert.equal(result.status, 'resolved');
  assert.equal(result.targetStatus, 'unique');
  assert.equal(result.target.id, 'page-abcdef123456');
  assert.equal(result.verified, true);
  assert.equal(result.matched, true);
  assert.equal(result.target.type, 'page');
  assert.equal(
    result.target.webSocketDebuggerUrl,
    `ws://127.0.0.1:${mock.port}/devtools/page/page-abcdef123456`,
  );
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(
    Object.keys(result.candidates[0]).sort(),
    ['idPrefix', 'index', 'selected', 'type', 'urlScheme'],
  );
  assert.equal(result.candidates[0].idPrefix, 'page-abc');
  assert.equal(result.candidates[0].type, 'page');
  assert.equal(result.candidates[0].urlScheme, 'https');
  assert.equal(result.candidates[0].selected, true);
  assert.doesNotMatch(
    JSON.stringify(result.candidates),
    /Secret|example\.invalid|wss?:\/\//i,
  );
});

test('only ignores desktop utility pages beside a single verified Antigravity editor', async (t) => {
  const root = tempDir(t, 'p1-cdp-desktop-');
  const editor = { title: 'Antigravity', url: 'http://127.0.0.1:45321/' };
  const pages = [editor, { url: 'data:text/html,helper' }, { url: 'data:text/html;base64,QQ==' }];
  const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port, {
    targets: (targetPort) => pages.map((page, i) => makePageTarget(targetPort, 'page-' + i, page)),
  }));
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);
  const resolved = await discoverCdpTarget(linuxOpts(root));
  assert.equal(resolved.matched, true);
  assert.equal(resolved.target.id, 'page-0');

  // Desktop restores a conversation with URL state even after a cold launch.
  for (const route of ['?panel=1', 'c/abcd-0123?tab=chat', 'c/abcd-0123/#chat']) {
    pages[0] = { ...editor, url: editor.url + route };
    assert.equal((await discoverCdpTarget(linuxOpts(root))).target?.id, 'page-0');
  }
  pages[0] = { ...editor, url: editor.url + 'customizations?path=/c/abcd-0123' };
  assert.equal((await discoverCdpTarget(linuxOpts(root))).status, 'ambiguous');
  pages[0] = editor;
  pages.push({ ...editor, url: editor.url + 'c/abcd-0123' });
  assert.equal((await discoverCdpTarget(linuxOpts(root))).status, 'ambiguous');
  pages.pop();
  pages[0] = { ...editor, title: 'Other application' };
  assert.equal((await discoverCdpTarget(linuxOpts(root))).status, 'ambiguous');
  pages[0] = { ...editor, url: 'https://example.invalid/' };
  assert.equal((await discoverCdpTarget(linuxOpts(root))).status, 'ambiguous');
});

test('returns targetStatus ambiguous with sanitized candidates for multiple pages', async (t) => {
  const root = tempDir(t, 'p1-cdp-ambiguous-');
  const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port, {
    targets: (targetPort) => [
      makePageTarget(targetPort, 'page-one-aaaaaaaa'),
      makePageTarget(targetPort, 'page-two-bbbbbbbb'),
    ],
  }));
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);

  const result = await discoverCdpTarget(linuxOpts(root));
  assert.equal(result.ok, false);
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.targetStatus, 'ambiguous');
  assert.equal(result.target, null);
  assert.equal(result.candidates.length, 2);
  for (const candidate of result.candidates) {
    assert.equal(candidate.type, 'page');
    assert.equal(candidate.selected, false);
    assert.deepEqual(
      Object.keys(candidate).sort(),
      ['idPrefix', 'index', 'selected', 'type', 'urlScheme'],
    );
  }

  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /wss?:\/\//i);
  assert.doesNotMatch(serialized, /Secret Window|example\.invalid/);
  assert.equal(serialized.includes('webSocketDebuggerUrl'), false);

  const publicDiagnostics = toPublicCdpDiagnostics(result);
  assert.equal(publicDiagnostics.targetStatus, 'ambiguous');
  assert.equal(publicDiagnostics.candidates.length, 2);
  assert.equal(publicDiagnostics.error.code, 'ambiguous');
});

test('reports targetStatus none when /json/list has no page target', async (t) => {
  const root = tempDir(t, 'p1-cdp-nopage-');
  const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port, {
    targets: (targetPort) => [
      {
        id: 'worker-only',
        type: 'service_worker',
        title: 'Secret Worker Only',
        url: 'https://example.invalid/private/worker',
        webSocketDebuggerUrl: `ws://127.0.0.1:${targetPort}/devtools/page/worker-only`,
      },
    ],
  }));
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);

  const result = await discoverCdpTarget(linuxOpts(root));
  assert.equal(result.ok, false);
  assert.equal(result.status, 'no-page-target');
  assert.equal(result.targetStatus, 'none');
  assert.equal(result.target, null);
  assert.deepEqual(result.candidates, []);
});

test('caches a short TTL result and force bypasses the cache', async (t) => {
  const root = tempDir(t, 'p1-cdp-cache-');
  let versionHits = 0;
  const mock = await startCdpServer(t, (req, res, port) => {
    if (req.url === '/json/version') versionHits += 1;
    serveCdp(req, res, port);
  });
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);
  const opts = {
    platform: 'linux',
    env: { XDG_CONFIG_HOME: root },
    homedir: path.join(root, 'home'),
  };

  const first = await discoverCdpTarget(opts);
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(versionHits, 1);

  const second = await discoverCdpTarget(opts);
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.ok(second.cacheAgeMs >= 0);
  assert.equal(versionHits, 1);

  const forced = await discoverCdpTarget({ ...opts, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.cached, false);
  assert.equal(versionHits, 2);

  const third = await discoverCdpTarget(opts);
  assert.equal(third.ok, true);
  assert.equal(third.cached, true);
  assert.equal(versionHits, 2);
});

test('expires the cache after the configured short TTL', async (t) => {
  const root = tempDir(t, 'p1-cdp-ttl-');
  let versionHits = 0;
  const mock = await startCdpServer(t, (req, res, port) => {
    if (req.url === '/json/version') versionHits += 1;
    serveCdp(req, res, port);
  });
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);
  const opts = {
    platform: 'linux',
    env: { XDG_CONFIG_HOME: root },
    homedir: path.join(root, 'home'),
    cacheTtlMs: 900,
  };

  const first = await discoverCdpTarget(opts);
  assert.equal(first.cached, false);
  const cached = await discoverCdpTarget(opts);
  assert.equal(cached.cached, true);
  assert.equal(versionHits, 1);

  await sleep(1050);
  const afterTtl = await discoverCdpTarget(opts);
  assert.equal(afterTtl.ok, true);
  assert.equal(afterTtl.cached, false);
  assert.equal(versionHits, 2);
});

test('uses a fast default probe timeout (~200ms)', async (t) => {
  const root = tempDir(t, 'p1-cdp-timeout-');
  const mock = await startCdpServer(t, () => {});
  const started = Date.now();
  const result = await discoverCdpTarget({
    platform: 'linux',
    env: {
      DSH_BRIDGE_CDP_PORT: String(mock.port),
      XDG_CONFIG_HOME: root,
    },
    homedir: path.join(root, 'home'),
    cacheTtlMs: 0,
    attempts: 1,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.status, 'timeout');
  assert.equal(result.error.code, 'timeout');
  assert.equal(result.attempts, 1);
  assert.ok(elapsed >= 150, `expected a real ~200ms timeout, got ${elapsed}ms`);
  assert.ok(elapsed < 2000, `expected a fast probe, got ${elapsed}ms`);
});

test('retries transient 5xx probe responses and succeeds', async (t) => {
  const root = tempDir(t, 'p1-cdp-retry-');
  let versionHits = 0;
  const mock = await startCdpServer(t, (req, res, port) => {
    if (req.url === '/json/version') {
      versionHits += 1;
      if (versionHits === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"error":"starting"}');
        return;
      }
    }
    serveCdp(req, res, port);
  });
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);

  const result = await discoverCdpTarget(linuxOpts(root, { retryDelayMs: 5 }));
  assert.equal(result.ok, true);
  assert.equal(result.targetStatus, 'unique');
  assert.equal(result.attempts, 2);
  assert.equal(versionHits, 2);
});

test('stops after the bounded default retry count', async (t) => {
  const root = tempDir(t, 'p1-cdp-retry-bound-');
  let versionHits = 0;
  const mock = await startCdpServer(t, (req, res) => {
    if (req.url === '/json/version') {
      versionHits += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"still-starting"}');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);

  const result = await discoverCdpTarget(linuxOpts(root, { retryDelayMs: 5 }));
  assert.equal(result.ok, false);
  assert.equal(result.status, 'http-error');
  assert.equal(result.httpStatus, 503);
  assert.equal(result.targetStatus, 'none');
  assert.equal(result.attempts, 2);
  assert.equal(versionHits, 2);
});

test('toPublicCdpDiagnostics strips websocket URLs, target fields and page content', async (t) => {
  const root = tempDir(t, 'p1-cdp-public-');
  const mock = await startCdpServer(t, (req, res, port) => serveCdp(req, res, port, {
    targets: (targetPort) => [makePageTarget(targetPort, 'page-secret-123456')],
  }));
  writePortFile(path.join(root, 'Antigravity', 'DevToolsActivePort'), mock.port);

  const result = await discoverCdpTarget(linuxOpts(root));
  assert.equal(result.ok, true);
  const publicDiagnostics = toPublicCdpDiagnostics(result);
  const publicText = JSON.stringify(publicDiagnostics);
  assert.equal(publicDiagnostics.ok, true);
  assert.equal(publicDiagnostics.targetStatus, 'unique');
  assert.equal(publicDiagnostics.source, 'devtools-active-port');
  assert.equal(publicDiagnostics.port, mock.port);
  assert.equal(publicDiagnostics.redacted, true);
  assert.equal(Object.hasOwn(publicDiagnostics, 'target'), false);
  assert.equal(Object.hasOwn(publicDiagnostics, 'portFile'), false);
  assert.equal(Object.hasOwn(publicDiagnostics, 'webSocketDebuggerUrl'), false);
  assert.doesNotMatch(publicText, /wss?:\/\//i);
  assert.equal(publicText.includes('webSocketDebuggerUrl'), false);
  assert.equal(publicText.includes('Secret Window'), false);
  assert.equal(publicText.includes('example.invalid'), false);
  assert.equal(publicText.includes('page-secret-123456'), false);
  assert.equal(publicDiagnostics.candidates.length, 1);
  assert.equal(publicDiagnostics.candidates[0].idPrefix, 'page-sec');
  assert.equal(publicDiagnostics.candidates[0].selected, true);

  const dirty = {
    ok: true,
    status: 'resolved',
    targetStatus: 'unique',
    source: 'env',
    platform: 'linux',
    host: '127.0.0.1',
    port: 9222,
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/abc',
    wsUrl: 'wss://127.0.0.1:9222/devtools/browser/abc',
    target: {
      id: 'target-1',
      title: 'TOP-SECRET-TITLE',
      url: 'https://secret.invalid/TOP-SECRET-PATH',
      webSocketDebuggerUrl: 'wss://127.0.0.1:9222/devtools/page/1',
    },
    pageContent: 'TOP-SECRET-PAGE-CONTENT',
    title: 'TOP-SECRET-TITLE',
    url: 'https://secret.invalid/TOP-SECRET-PATH',
    browser: 'Antigravity/1.0 ws://127.0.0.1:9222/devtools/browser/abc',
    protocolVersion: '1.3',
    wsPathVerified: true,
    candidates: [
      {
        id: 'abcdef1234567890',
        index: 0,
        type: 'page',
        title: 'TOP-SECRET-TITLE',
        url: 'https://secret.invalid/TOP-SECRET-PATH',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/abcdef',
        urlScheme: 'https',
        selected: true,
      },
    ],
    warnings: ['page-target-ok', 'ws://127.0.0.1:9222/warning'],
    error: {
      code: 'ws://127.0.0.1:9222/bad',
      detail: 'TOP-SECRET-PAGE-CONTENT',
      message: 'TOP-SECRET-MESSAGE',
    },
    checkedAt: '2026-01-01T00:00:00.000Z',
    extra: { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/extra' },
  };
  const digest = toPublicCdpDiagnostics(dirty);
  const digestText = JSON.stringify(digest);
  for (const forbidden of [
    'ws://',
    'wss://',
    'webSocketDebuggerUrl',
    'TOP-SECRET',
    'secret.invalid',
    'abcdef1234567890',
  ]) {
    assert.equal(digestText.includes(forbidden), false, `public diagnostics leaked ${forbidden}`);
  }
  assert.equal(digest.ok, true);
  assert.equal(digest.targetStatus, 'unique');
  assert.equal(digest.browser, 'Antigravity/1.0');
  const unsafe = toPublicCdpDiagnostics({ browser: 'C:\\Temp\\host', protocolVersion: '1.3 /home/private' });
  assert.equal(unsafe.browser, null);
  assert.equal(unsafe.protocolVersion, '1.3');
  assert.equal(digest.error, null);
  assert.deepEqual(digest.warnings, []);
  assert.equal(Object.hasOwn(digest, 'target'), false);
  assert.equal(Object.hasOwn(digest, 'pageContent'), false);
  assert.equal(Object.hasOwn(digest, 'extra'), false);
  assert.equal(digest.candidates[0].idPrefix, 'abcdef12');

  const empty = toPublicCdpDiagnostics(null);
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 'unavailable');
  assert.equal(empty.targetStatus, 'none');
  assert.doesNotMatch(JSON.stringify(empty), /wss?:\/\//i);
});

test('getCdpLaunchGuide documents safe flags, risks and shutdown without editing shortcuts', () => {
  const cases = [
    ['win32', 'Antigravity', 'APPDATA'],
    ['darwin', 'Application Support', 'Library'],
    ['linux', 'Antigravity', 'XDG_CONFIG_HOME'],
  ];
  for (const [platform, pathFragmentA, pathFragmentB] of cases) {
    const guide = getCdpLaunchGuide(platform);
    assert.equal(guide.platform, platform);
    assert.equal(guide.product, 'Antigravity');
    assert.equal(
      guide.launchArgs,
      '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1',
    );
    assert.deepEqual(guide.flags, [
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
    ]);
    assert.equal(guide.modifiesShortcut, false);
    assert.equal(guide.modifiesSystemSettings, false);
    assert.equal(guide.automaticChanges, false);
    assert.ok(guide.portFile.includes(pathFragmentA), platform);
    assert.ok(guide.portFile.includes(pathFragmentB), platform);
    assert.ok(guide.risks.length > 0, platform);
    assert.ok(guide.shutdown.length > 0, platform);
    assert.ok(guide.text.includes('风险'), platform);
    assert.ok(guide.text.includes('关闭'), platform);
    assert.ok(guide.text.includes('快捷方式'), platform);
    const text = JSON.stringify(guide);
    assert.match(text, /--remote-debugging-port=0/);
    assert.match(text, /--remote-debugging-address=127\.0\.0\.1/);
    assert.match(text, /127\.0\.0\.1/);
  }

  const expectedDefault = ['win32', 'darwin', 'linux'].includes(process.platform)
    ? process.platform
    : 'linux';
  assert.equal(getCdpLaunchGuide().platform, expectedDefault);
  assert.equal(getCdpLaunchGuide('windows').platform, 'win32');
  assert.equal(getCdpLaunchGuide('macos').platform, 'darwin');
});
