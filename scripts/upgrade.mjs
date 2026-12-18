// Local, offline cutover. Daily refreshes never reuse the original legacy snapshot.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  REPO_ROOT, PLUGIN_SOURCE, CODEX_PLUGIN_SOURCE, AGY_PLUGIN_SOURCE, BRIDGE_VERSION,
  agyClientDir, dshHome, copyTree, collectFiles, sameContent, pathKey, detectState,
  listProfiles, readJsonSafe, runCutover, runRollback, depLinkPath, lstatOrNull, syncAgyClient,
} from './lib/tri-install.mjs';

const market = 'dsh-agy-codex-local';
const plugin = 'dsh-agy-codex';
const codexHome = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
const cache = join(codexHome, 'plugins', 'cache', market, plugin, BRIDGE_VERSION);
const samePath = (a,b) => pathKey(realpathSync(a)) === pathKey(realpathSync(b));
const matches = (src,dst) => collectFiles(src).every(file => sameContent(join(src,file),join(dst,file)));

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

function installCodex() {
  const sources = JSON.parse(cli('marketplace','list','--json')).marketplaces;
  const local = sources.find(item => item.name === market);
  if (local && !samePath(local.root, REPO_ROOT)) throw new Error('Marketplace points to another checkout');
  if (!local) cli('marketplace','add',resolve(REPO_ROOT));
  cli('add',plugin+'@'+market,'--json');
  if (!matches(CODEX_PLUGIN_SOURCE,cache)) throw new Error('Codex cache verification failed');
}

// A running Windows MCP server holds its working directory open. Replace individual
// files for a same-version refresh, leaving the registered cache directory in place.
function refreshFiles(source, dest, backup, undo) {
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
  for (const rel of collectFiles(source)) {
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
}

function upgrade() {
  const argv = process.argv.slice(2);
  if (argv.some(arg => !/^(--dry-run|--profile=[^/\\]+)$/.test(arg))) throw new Error('Expected --dry-run or --profile=NAME');
  let profile = argv.find(arg => arg.startsWith('--profile='))?.slice(10);
  if (!profile) {
    const candidates = listProfiles().profiles.filter(p => p.hasPackage &&
      detectState(p.dir,readJsonSafe(p.packageFile).value) !== 'clean');
    if (candidates.length === 1) profile = candidates[0].name;
  }
  const plan = runCutover({profile,dryRun:true});
  if (!plan.ok) throw new Error(plan.error);
  profile = plan.profile.name;
  const refresh = plan.stateBefore === 'switched' && !plan.changes.length && plan.link.status === 'unchanged';
  const agy = agyClientDir();
  const mounted = lstatOrNull(agy)?.isSymbolicLink() && samePath(agy,AGY_PLUGIN_SOURCE);
  const updateAgy = !mounted && (!matches(AGY_PLUGIN_SOURCE,agy) || plan.agyClient.removed.length > 0);
  const updateCodex = !matches(CODEX_PLUGIN_SOURCE,cache);
  const summary = {profile,action:refresh?'refresh':'switch',updateAgy,updateCodex};
  if (argv.includes('--dry-run')) return {...summary,dryRun:true};
  if (plan.stateBefore === 'mixed') throw new Error('Mixed legacy and unified dependencies: resolve the conflicting profile before switching');
  if (plan.agyClient.error || plan.link.status === 'conflict') throw new Error('Installation target conflict');
  if (refresh && updateAgy && lstatOrNull(agy)?.isSymbolicLink()) throw new Error('Unexpected AGY junction');
  if (lstatOrNull(cache)?.isSymbolicLink()) throw new Error('Unexpected Codex cache junction');
  const backups = join(dshHome(),'backups');
  if (updateCodex || updateAgy || !refresh) {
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
    if (updateCodex && existsSync(cache)) {
      const manifest = readJsonSafe(join(cache,'.codex-plugin','plugin.json')).value;
      if (manifest?.name !== plugin || manifest.version !== BRIDGE_VERSION) throw new Error('Unexpected cached plugin');
      const saved = join(summary.backup,'codex');
      copyTree(cache,saved);
      refreshFiles(CODEX_PLUGIN_SOURCE,cache,saved,undo);
    } else if (updateCodex) {
      preserve('codex',cache);
      try {
        installCodex();
      } catch (codexErr) {
        if (codexErr && codexErr.code === 'ENOENT') {
          summary.updateCodex = false;
          summary.codexSkipped = 'codex-cli-not-found';
        } else {
          throw codexErr;
        }
      }
    }
    if (!refresh) {
      const switched = runCutover({profile});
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
    if (!samePath(depLinkPath(plan.profile.dir),PLUGIN_SOURCE) ||
        !matches(AGY_PLUGIN_SOURCE,agy) || (!summary.codexSkipped && !matches(CODEX_PLUGIN_SOURCE,cache))) {
      throw new Error('Installed plugin verification failed');
    }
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
