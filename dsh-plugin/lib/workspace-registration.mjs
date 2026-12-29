import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathComparisonKey, resolveCanonicalPath } from './core/workspace-policy.mjs';

function directoryIdentity(root) {
  if (!path.isAbsolute(root) || root.length > 256 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(root)) return null;
  const info = resolveCanonicalPath(root);
  const key = pathComparisonKey(root);
  if (!info.ok || key !== pathComparisonKey(info.canonicalPath) ||
      key === pathComparisonKey(path.parse(root).root) || key === pathComparisonKey(os.homedir())) return null;
  const stat = fs.statSync(root, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() ? [stat.dev, stat.ino].join(':') : null;
}

/* A fresh Cordis proxy can refer to the same registry. */
function identity(service) {
  return service?.[Symbol.for('cordis.original')] ?? service;
}

/* Only the authenticated Codex transport receives offers. No model-facing
 * tool, CLI flag or request body can grant trust. The registry outlives DSH. */
export function createWorkspaceRegistration(adapter, now = Date.now) {
  const pending = new Map();
  const registry = () => adapter.getService('workspaceRegistry');
  function offer(root, owner) {
    const service = registry();
    const directory = directoryIdentity(root);
    if (!directory || typeof service?.create !== 'function' || !owner) return null;
    for (const [id, item] of pending) if (item.expiry <= now()) pending.delete(id);
    if (pending.size >= 128) return null;
    const id = randomUUID();
    pending.set(id, { root, owner, directory, service: identity(service), expiry: now() + 120_000 });
    return { id, root };
  }
  async function accept(id, root, owner) {
    const item = pending.get(id);
    if (!item || item.owner !== owner || item.root !== root) return false;
    pending.delete(id);
    const valid = () => item.expiry > now() && identity(registry()) === item.service &&
      directoryIdentity(root) === item.directory;
    if (!valid()) return false;
    const match = await adapter.ensureWorkspace(root, { autoRegister: false, awaitRegistry: true });
    if (!match.ok || !valid()) return false;
    if (match.source !== 'host') await registry().create(root, path.basename(root));
    return identity(registry()) === item.service && directoryIdentity(root) === item.directory;
  }
  return { offer, accept };
}
