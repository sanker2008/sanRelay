import { spawn } from 'node:child_process';

const [executable, workspace, port, tokenFile] = process.argv.slice(2);
const environment = { ...process.env };
if (process.platform === 'win32') {
  // The separately launched CLI cannot reuse another process's registered app runtime.
  delete environment.CODEX_WINDOWS_REGISTERED_CORE;
  delete environment.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY;
}
const server = spawn(executable, [
  // This applies only after every client has unsubscribed and the turn is idle.
  // Keep the user's global configuration unchanged while releasing unused MCP runtimes sooner.
  '-c', 'thread_unload_delay_secs=15',
  'app-server', '--listen', 'ws://127.0.0.1:' + port,
  '--ws-auth', 'capability-token', '--ws-token-file', tokenFile,
], { cwd: workspace, env: environment, stdio: 'ignore', windowsHide: true });

// The IPC pipe closes when the LAN service exits, including Windows Stop-Process.
process.on('disconnect', () => server.kill());
server.once('error', () => {
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
server.once('exit', (code) => {
  process.exitCode = code ?? 1;
  if (process.connected) process.disconnect();
});
