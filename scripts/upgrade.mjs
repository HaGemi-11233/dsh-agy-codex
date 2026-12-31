// Local, offline cutover. Daily refreshes never reuse the original legacy snapshot.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import {
  REPO_ROOT, PLUGIN_SOURCE, CODEX_PLUGIN_SOURCE, CODEX_ECONOMY_PLUGIN_SOURCE, AGY_PLUGIN_SOURCE, BRIDGE_VERSION,
  CODEX_CLIENT_MARKET, CODEX_CLIENT_NAME, CODEX_ECONOMY_CLIENT_NAME,
  agyClientDir, dshHome, copyTree, collectFiles, sameContent, pathKey, detectState,
  listProfiles, readJsonSafe, runCutover, runRollback, depLinkPath, lstatOrNull, syncAgyClient,
  resolveHomeRoots, codexClientCacheDir, codexEconomyCacheDir, verifyCodexPluginCaches, mirrorTree,
  syncCodexUserHooks, syncAgyPermissions, pruneEmptyDirs,
} from './lib/tri-install.mjs';

const market = CODEX_CLIENT_MARKET;
const plugin = CODEX_CLIENT_NAME;
const economyPlugin = CODEX_ECONOMY_CLIENT_NAME;
const samePath = (a,b) => pathKey(realpathSync(a)) === pathKey(realpathSync(b));
const matches = (src,dst) => {
  const sourceFiles = collectFiles(src);
  const destFiles = collectFiles(dst);
  if (sourceFiles.length !== destFiles.length) return false;
  const destSet = new Set(destFiles);
  return sourceFiles.every(file => destSet.has(file) && sameContent(join(src,file),join(dst,file)));
};

function resolveCodexBin() {
  if (process.env.CODEX_BIN && existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  if (process.platform === 'win32') {
    const probe = spawnSync('where.exe', ['codex'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 });
    if (probe.status === 0 && probe.stdout) {
      const first = probe.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
      if (first && existsSync(first)) return first;
    }
    const appx = spawnSync('powershell.exe', [
      '-NoProfile', '-Command',
      "(Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1 -ExpandProperty InstallLocation)",
    ], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    const loc = (appx.stdout || '').trim();
    if (loc) {
      const candidate = join(loc, 'app', 'resources', 'codex.exe');
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'codex';
}

function cli(...args) {
  const result = spawnSync(resolveCodexBin(), ['plugin', ...args], {
    cwd: REPO_ROOT, encoding:'utf8', windowsHide:true, timeout:60_000,
  });
  if (result.error || result.status !== 0) throw result.error || new Error(result.stderr || 'Codex plugin failed');
  return result.stdout;
}

function installCodexPlugins(names) {
  const sources = JSON.parse(cli('marketplace','list','--json')).marketplaces;
  const local = sources.find(item => item.name === market);
  if (local && !samePath(local.root, REPO_ROOT)) throw new Error('Marketplace points to another checkout');
  if (!local) cli('marketplace','add',resolve(REPO_ROOT));
  for (const name of names) cli('add',name+'@'+market,'--json');
}

// A running Windows MCP server holds its working directory open. Replace individual
// files for a same-version refresh, leaving the registered cache directory in place.
// The source tree is the managed manifest: any file in dest that is not in the
// manifest is stale residue and is removed (with an undo entry backed by `backup`).
function refreshFiles(source, dest, backup, undo) {
  const manifest = collectFiles(source);
  const manifestSet = new Set(manifest);
  function replace(src, target) {
    mkdirSync(dirname(target),{recursive:true});
    const staged = target+'.'+randomUUID()+'.tmp';
    try {
      copyFileSync(src,staged);
      renameSync(staged,target);
    } finally {
      if (existsSync(staged)) unlinkSync(staged);
    }
  }
  for (const rel of manifest) {
    let target = dest;
    for (const part of rel.split('/')) {
      target = join(target,part);
      if (lstatOrNull(target)?.isSymbolicLink()) throw new Error('Unexpected client link: '+rel);
    }
    const src = join(source,rel);
    if (sameContent(src,target)) continue;
    const old = join(backup,rel);
    const existed = existsSync(target);
    if (existed && !sameContent(old,target)) throw new Error('Client changed during backup: '+rel);
    replace(src,target);
    undo.push(() => existed ? replace(old,target) : unlinkSync(target));
  }
  for (const rel of collectFiles(dest)) {
    if (manifestSet.has(rel)) continue;
    let target = dest;
    for (const part of rel.split('/')) {
      target = join(target,part);
      if (lstatOrNull(target)?.isSymbolicLink()) throw new Error('Unexpected client link: '+rel);
    }
    const old = join(backup,rel);
    if (!existsSync(old) || !sameContent(old,target)) throw new Error('Client changed during backup: '+rel);
    unlinkSync(target);
    undo.push(() => replace(old,target));
  }
  pruneEmptyDirs(dest);
}

function upgrade() {
  const argv = process.argv.slice(2);
  const allowedFlag = /^(--dry-run|--profile=[^/\\]+|--skip-permissions|--skip-perms|--skip-sync|--revert-permissions|--revert)$/;
  if (argv.some(arg => !allowedFlag.test(arg))) throw new Error('Expected --dry-run or --profile=NAME');
  const skipPermissions = argv.some(arg => arg === '--skip-permissions' || arg === '--skip-perms' || arg === '--skip-sync');
  const revertPermissions = argv.some(arg => arg === '--revert-permissions' || arg === '--revert');
  if (skipPermissions && revertPermissions) {
    throw new Error('--skip-permissions and --revert-permissions are mutually exclusive');
  }
  let profile = argv.find(arg => arg.startsWith('--profile='))?.slice(10);
  if (!profile) {
    const candidates = listProfiles().profiles.filter(p => p.hasPackage &&
      detectState(p.dir,readJsonSafe(p.packageFile).value) !== 'clean');
    if (candidates.length === 1) profile = candidates[0].name;
  }
  const roots = resolveHomeRoots();
  const cache = codexClientCacheDir();
  const economyCache = codexEconomyCacheDir();
  const plan = runCutover({profile,dryRun:true,syncCodex:false,skipPermissions:true});
  if (!plan.ok) throw new Error(plan.error);
  profile = plan.profile.name;
  const refresh = plan.stateBefore === 'switched' && !plan.changes.length && plan.link.status === 'unchanged';
  const agy = agyClientDir();
  const mounted = lstatOrNull(agy)?.isSymbolicLink() && samePath(agy,AGY_PLUGIN_SOURCE);
  const updateAgy = !mounted && (!matches(AGY_PLUGIN_SOURCE,agy) || plan.agyClient.removed.length > 0);
  // Cache paths are versioned by the single root package version. Installing a
  // new version never deletes older versioned cache directories, so rollback
  // can re-activate the previous plugin build without a network round trip.
  const codexTargets = [
    { name: plugin, source: CODEX_PLUGIN_SOURCE, dest: cache, backupKey: 'codex' },
    { name: economyPlugin, source: CODEX_ECONOMY_PLUGIN_SOURCE, dest: economyCache, backupKey: 'codex-economy' },
  ];
  const updateCodex = !matches(CODEX_PLUGIN_SOURCE,cache);
  const updateCodexEconomy = !matches(CODEX_ECONOMY_PLUGIN_SOURCE,economyCache);
  const summary = {profile,action:refresh?'refresh':'switch',updateAgy,updateCodex,updateCodexEconomy};
  if (plan.stateBefore === 'mixed') throw new Error('Mixed legacy and unified dependencies: resolve the conflicting profile before switching');
  if (plan.agyClient.error || plan.link.status === 'conflict') throw new Error('Installation target conflict');
  if (refresh && updateAgy && lstatOrNull(agy)?.isSymbolicLink()) throw new Error('Unexpected AGY junction');
  for (const target of codexTargets) {
    if (lstatOrNull(target.dest)?.isSymbolicLink()) throw new Error('Unexpected Codex cache junction');
    if (existsSync(target.dest) && !matches(target.source,target.dest)) {
      const manifest = readJsonSafe(join(target.dest,'.codex-plugin','plugin.json')).value;
      if (manifest?.name !== target.name || manifest.version !== BRIDGE_VERSION) {
        throw new Error('Unexpected cached plugin: '+target.name);
      }
    }
  }
  const permissionPlan = syncAgyPermissions({ dryRun: true, skipPermissions, revertPermissions });
  if (!permissionPlan.ok) {
    throw new Error('AGY permissions plan failed: ' + (permissionPlan.error || permissionPlan.code || 'unknown'));
  }
  if (argv.includes('--dry-run')) {
    return {
      ...summary,
      dryRun: true,
      agyPermissions: {
        ok: true,
        skipped: Boolean(permissionPlan.skipped),
        changed: Boolean(permissionPlan.changed),
        agyHome: permissionPlan.agyHome,
      },
    };
  }
  const backups = join(dshHome(),'backups');
  if (updateCodex || updateCodexEconomy || updateAgy || !refresh) {
    mkdirSync(backups,{recursive:true});
    summary.backup = mkdtempSync(join(backups,'tri-update-'));
  }
  const undo = [];
  function preserve(name,dir) {
    const backup = join(summary.backup,name);
    const existed = existsSync(dir);
    if (existed) {
      copyTree(dir,backup);
      if (!matches(dir,backup)) throw new Error('Incomplete backup: '+name);
    }
    undo.push(() => {
      if (existsSync(dir)) renameSync(dir,join(summary.backup,name+'-failed'));
      if (existed) copyTree(backup,dir);
    });
  }
  try {
    // Refresh existing Codex plugin caches in place with backup + stale cleanup.
    for (const target of codexTargets) {
      if (!existsSync(target.dest) || matches(target.source,target.dest)) continue;
      const saved = join(summary.backup,target.backupKey);
      copyTree(target.dest,saved);
      refreshFiles(target.source,target.dest,saved,undo);
    }
    // Install any missing Codex plugin cache; fall back to a direct mirror when
    // the Codex CLI is unavailable or cannot register in this environment.
    const absent = codexTargets.filter(target => !existsSync(target.dest));
    if (absent.length) {
      for (const target of absent) preserve(target.backupKey,target.dest);
      try {
        installCodexPlugins(absent.map(target => target.name));
      } catch (codexErr) {
        if (codexErr && codexErr.code === 'ENOENT') summary.codexCli = 'codex-cli-not-found';
        else summary.codexCli = 'failed';
        summary.codexCliError = codexErr && codexErr.message ? codexErr.message : String(codexErr);
      }
      for (const target of absent) {
        if (matches(target.source,target.dest)) continue;
        const mirror = mirrorTree(target.source,target.dest);
        if (mirror.error) throw new Error(mirror.error);
      }
    }
    if (!refresh) {
      const switched = runCutover({profile,syncCodex:false,skipPermissions:true});
      if (!switched.ok) throw new Error(switched.error);
      if (switched.snapshot.created) undo.push(() => {
        const result = runRollback({profile});
        if (!result.ok) throw new Error(result.error || 'Legacy restore incomplete');
      });
    } else if (updateAgy && existsSync(agy) && !plan.agyClient.removed.length) {
      const saved = join(summary.backup,'agy');
      copyTree(agy,saved);
      refreshFiles(AGY_PLUGIN_SOURCE,agy,saved,undo);
    } else if (updateAgy) {
      preserve('agy',agy);
      const result = syncAgyClient();
      if (result.error) throw new Error(result.error);
    }
    const codexCaches = verifyCodexPluginCaches({dshHome:roots.dshHome,codexHome:roots.codexHome});
    if (!codexCaches.ok ||
        !samePath(depLinkPath(plan.profile.dir),PLUGIN_SOURCE) ||
        !matches(AGY_PLUGIN_SOURCE,agy) ||
        !matches(CODEX_PLUGIN_SOURCE,cache) ||
        !matches(CODEX_ECONOMY_PLUGIN_SOURCE,economyCache)) {
      throw new Error('Installed plugin verification failed');
    }
    const hooks = syncCodexUserHooks({dshHome:roots.dshHome,codexHome:roots.codexHome,skipPermissions});
    if (!hooks.ok) throw new Error('Codex hooks sync failed: '+(hooks.error || hooks.code));
    summary.hooks = {
      path: hooks.path,
      changed: hooks.changed,
      backupPath: hooks.backupPath || null,
      guardPath: hooks.guardPath,
      guardChanged: Boolean(hooks.guard && hooks.guard.changed),
    };
    const agyPermissions = syncAgyPermissions({ skipPermissions, revertPermissions });
    if (!agyPermissions.ok) {
      throw new Error('AGY permissions sync failed: ' + (agyPermissions.error || agyPermissions.code || 'unknown'));
    }
    summary.agyPermissions = {
      ok: true,
      skipped: Boolean(agyPermissions.skipped),
      changed: Boolean(agyPermissions.changed),
      agyHome: agyPermissions.agyHome,
      ledgerFile: agyPermissions.ledgerFile,
    };
    return {...summary,verified:true};
  } catch (error) {
    const errors = [error.message];
    for (const restore of undo.reverse()) {
      try { restore(); } catch (failure) { errors.push(failure.message); }
    }
    throw new Error(errors.join(' / ')+' backup='+summary.backup);
  }
}

try { console.log(JSON.stringify(upgrade())); }
catch (error) { console.error(error.message); process.exitCode = 1; }
