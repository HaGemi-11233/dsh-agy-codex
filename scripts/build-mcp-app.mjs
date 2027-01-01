import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const uiDir = join(rootDir, 'clients', 'agy-plugin', 'ui');
const srcDir = join(uiDir, 'src');

// 双端仓（无对端 CLI）的 UI 产物严禁夹带对端工具调用前缀。
const forbiddenToolPrefix = ['co', 'dex'].join('') + '_';

// 会话控制台专属 DOM 标记：设置页产物中绝不允许出现。
const SESSION_ONLY_MARKERS = Object.freeze([
  'data-manager-action',
  'data-attention-session',
  'data-toggle-archived',
  'data-dispatch-history',
  'data-handoff-action',
  'data-quote-card',
  'data-billing-notice',
]);

/**
 * Resolve esbuild from this repo first, then from the sibling repo's
 * node_modules. The tri repo keeps esbuild as a devDependency; the fallback
 * keeps `npm run build:ui` usable when only one side has installed deps.
 */
async function loadEsbuild() {
  const tried = [];
  const candidates = [
    process.env.DSH_ESBUILD_ENTRY || '',
    join(rootDir, 'node_modules', 'esbuild'),
    resolve(rootDir, '..', 'dsh-agy-bridge', 'node_modules', 'esbuild'),
    resolve(rootDir, '..', 'dsh-agy-codex', 'node_modules', 'esbuild'),
  ].filter((value) => typeof value === 'string' && value !== '');

  try {
    const mod = await import('esbuild');
    const api = mod && mod.default ? mod.default : mod;
    if (api && typeof api.build === 'function') return api;
  } catch (error) {
    tried.push(`esbuild: ${error.message}`);
  }

  for (const candidate of candidates) {
    const packageFile = join(candidate, 'package.json');
    if (!existsSync(packageFile)) continue;
    let entry = join(candidate, 'lib', 'main.js');
    try {
      const pkg = JSON.parse(readFileSync(packageFile, 'utf8'));
      if (typeof pkg.main === 'string' && pkg.main) entry = join(candidate, pkg.main);
    } catch {
      /* fall back to lib/main.js */
    }
    if (!existsSync(entry)) continue;
    try {
      const mod = await import(pathToFileURL(entry).href);
      const api = mod && mod.default ? mod.default : mod;
      if (api && typeof api.build === 'function') return api;
    } catch (error) {
      tried.push(`${entry}: ${error.message}`);
    }
  }

  throw new Error(
    `esbuild is required to build the UI. Run "npm install" in the repo root. Tried: ${tried.join('; ') || candidates.join(', ') || '(none)'}`,
  );
}

const esbuild = await loadEsbuild();

function escapeClosingTag(text, tag) {
  return text.replace(new RegExp(`</${tag}`, 'gi'), `<\\/${tag}`);
}

function assertNoPeerToolCalls(text, label) {
  if (text.includes(forbiddenToolPrefix)) {
    throw new Error(`${label} bundle must not contain ${forbiddenToolPrefix} tool calls`);
  }
}

async function bundle(entryFile, label) {
  const nodePaths = [
    join(rootDir, 'node_modules'),
    resolve(rootDir, '..', 'dsh-agy-bridge', 'node_modules'),
  ].filter((dir) => existsSync(dir));
  const result = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    // The published browser bundle avoids pulling in the full MCP client graph.
    alias: { '@modelcontextprotocol/ext-apps': '@modelcontextprotocol/ext-apps/app-with-deps' },
    charset: 'utf8',
    write: false,
    metafile: true,
    nodePaths,
  });
  const output = result.outputFiles && result.outputFiles[0];
  if (!output) throw new Error(`${label} bundle produced no output`);
  assertNoPeerToolCalls(output.text, label);
  return { text: output.text, metafile: result.metafile || {} };
}

function assertSettingsIsolation(settingsBundle) {
  const inputs = Object.keys(settingsBundle.metafile.inputs || {}).map((entry) =>
    String(entry).replace(/\\/g, '/'),
  );
  const forbiddenInputs = inputs.filter((entry) => /(?:^|\/)(?:main\.mjs|styles\.css)$/.test(entry));
  if (forbiddenInputs.length) {
    throw new Error(`settings page must not bundle session entries: ${forbiddenInputs.join(', ')}`);
  }
  for (const marker of SESSION_ONLY_MARKERS) {
    if (settingsBundle.text.includes(marker)) {
      throw new Error(`settings page must not contain session-only marker: ${marker}`);
    }
  }
}

function renderHtml({ app, title, rootId, css, js }) {
  const safeCss = escapeClosingTag(css, 'style');
  const safeJs = escapeClosingTag(js, 'script');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="dsh-app" content="${app}" />
  <title>${title}</title>
  <style>${safeCss}
    .bridge-opening {display:none}
    #${rootId}:empty + .bridge-opening {display:flex;align-items:center;gap:10px;padding:22px;font:14px/1.5 system-ui;color:inherit}
    .bridge-opening::before {content:"";height:14px;width:14px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%}
    @media (prefers-reduced-motion:no-preference) {
      .bridge-opening::before {animation:bridge-spin .9s linear infinite}
      @keyframes bridge-spin {to {transform:rotate(360deg)}}
    }
    #bridge-connect-notice:not([hidden]) {display:flex;align-items:center;justify-content:center;gap:10px;position:fixed;z-index:9999;inset:auto 14px 14px;background:Canvas;color:CanvasText;padding:12px;border:1px solid #8888;border-radius:10px;font:13px/1.5 system-ui}
    #bridge-connect-notice button {color:inherit;background:none;border:1px solid #8888;border-radius:6px;padding:5px 10px;cursor:pointer}
  </style>
</head>
<body>
  <div id="${rootId}"></div>
  <div class="bridge-opening" role="status">${app === 'settings' ? '正在打开 Bridge 设置…' : '正在打开 Bridge 会话…'}</div>
  <div id="bridge-connect-notice" role="status" hidden><span></span><button type="button">重新加载</button></div>
  <script type="module">${safeJs}</script>
</body>
</html>
`;
}

const session = await bundle(join(srcDir, 'main.mjs'), 'cli-sessions');
const controlsCss = readFileSync(join(srcDir, 'session-controls.css'), 'utf8');
const sessionCss = readFileSync(join(srcDir, 'styles.css'), 'utf8') + '\n' + controlsCss;
const sessionHtml = renderHtml({
  app: 'cli-sessions',
  title: 'CLI 会话 (DSH)',
  rootId: 'app',
  css: sessionCss,
  js: session.text,
});

const settings = await bundle(join(srcDir, 'settings-main.mjs'), 'settings');
assertSettingsIsolation(settings);
const settingsCss = readFileSync(join(srcDir, 'settings.css'), 'utf8') + '\n' + controlsCss;
const settingsHtml = renderHtml({
  app: 'settings',
  title: 'Bridge 设置 (DSH)',
  rootId: 'settings-app',
  css: settingsCss,
  js: settings.text,
});

if (!settingsHtml.includes('<div id="settings-app"></div>')) {
  throw new Error('settings HTML must expose the settings-app mount point');
}

mkdirSync(uiDir, { recursive: true });
const outputs = [
  [join(uiDir, 'cli-sessions.html'), sessionHtml],
  [join(uiDir, 'settings.html'), settingsHtml],
];
for (const [file, html] of outputs) {
  writeFileSync(file, html, 'utf8');
  console.log(`Built ${file} (${Buffer.byteLength(html, 'utf8')} bytes)`);
}
