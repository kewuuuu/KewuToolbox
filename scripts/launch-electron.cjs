const { spawn } = require('node:child_process');

// Codex/other Electron hosts may pass this flag to child processes. Remove it
// without relying on cmd.exe syntax, so the same scripts work on macOS.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require('electron'), ['.', ...process.argv.slice(2)], {
  env,
  stdio: 'inherit',
});
child.on('error', error => {
  console.error('Failed to launch Electron:', error.message);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
