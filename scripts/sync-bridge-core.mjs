// Only these transport-independent modules move from the mainline to the dual bridge.
import { copyFileSync, readFileSync, realpathSync, existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
if (args.some(arg => arg !== '--write')) throw new Error('Expected --write or no flags');
const source = fileURLToPath(new URL('../dsh-plugin/lib/core/',import.meta.url));
const repo = realpathSync(fileURLToPath(new URL('../../dsh-agy-bridge/',import.meta.url)));
if (JSON.parse(readFileSync(join(repo,'package.json'),'utf8')).name !== 'dsh-agy-bridge-workspace') {
  throw new Error('Unexpected destination checkout');
}
const target = join(repo,'dsh-plugin','lib');
if (realpathSync(target) !== target) throw new Error('Unexpected library junction');
for (const name of ['host-progress.mjs','wait-contract.mjs']) {
  const src = join(source,name);
  const dest = join(target,name);
  if (lstatSync(dest,{throwIfNoEntry:false})?.isSymbolicLink()) throw new Error('Unexpected link: '+dest);
  const matches = () => existsSync(dest) &&
    readFileSync(src,'utf8').replaceAll('\r\n','\n') === readFileSync(dest,'utf8').replaceAll('\r\n','\n');
  if (!matches() && args.includes('--write')) copyFileSync(src,dest);
  const ok = matches();
  console.log(name,ok?'OK':'DIFF');
  if (!ok) process.exitCode = 1;
}
