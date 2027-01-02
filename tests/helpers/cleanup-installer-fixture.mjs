import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Installer fixtures can mount the actual checkout. Never send a tree
// containing a junction to a recursive remover, even after a failed install.
export function cleanupInstallerFixture(root) {
  const dir = path.resolve(root);
  if (path.dirname(dir) !== path.resolve(os.tmpdir()) ||
      !/^(?:dsh-drift-matrix|tri-cutover-p2d)-[a-zA-Z0-9]{6}$/.test(path.basename(dir))) {
    throw new Error('Unexpected installer fixture root');
  }
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe installer fixture root');

  function removeDirectory(folder) {
    for (const item of fs.readdirSync(folder)) {
      const file = path.join(folder, item);
      const entry = fs.lstatSync(file);
      if (entry.isSymbolicLink() || !entry.isDirectory()) fs.unlinkSync(file);
      else removeDirectory(file);
    }
    fs.rmdirSync(folder);
  }
  removeDirectory(dir);
}
