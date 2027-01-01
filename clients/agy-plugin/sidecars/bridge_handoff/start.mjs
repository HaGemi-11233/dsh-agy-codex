// The desktop owns this process and supplies the local conversation service.
// No web UI, listening socket, credentials on disk, or MCP stdio dependency.
import { createHandoffMonitor } from '../../bin/lib/quick-handoff.mjs';

const monitor = createHandoffMonitor();
const parent = process.ppid;
let closing = false;
const timer = setInterval(() => {
  // If the host exits abruptly, don't leave a helper attached to the editor.
  try {
    if (process.ppid !== parent) return void shutdown();
    process.kill(parent, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return void shutdown();
  }
  // start() is a no-op while attached. Also handles a late desktop window.
  start();
}, 30000);

function start() {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) void monitor.start();
}
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  await monitor.stop();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
start();
