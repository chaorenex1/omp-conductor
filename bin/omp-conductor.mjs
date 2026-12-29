#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { source, target } from './workspace-component.mjs';

const bin = fileURLToPath(new URL('.', import.meta.url));
const executable = process.platform === 'win32' ? 'omp-conductor.exe' : 'omp-conductor';
const app = join(bin, '..', 'runtime', target, executable);
let child;
if (source) {
  const { prepare } = await import('./launch.mjs');
  const cli = fileURLToPath(import.meta.resolve('@oh-my-pi/pi-coding-agent/cli.js'));
  const args = await prepare(bin, cli);
  // Never load bunfig.toml or preloads from the user's checkout.
  child = spawn('bun', ['--no-env-file', '--no-install', '--preload', join(bin, 'bootstrap.ts'),
    '--preload', join(bin, 'shared-hooks.ts'), cli, ...args], { cwd: bin, stdio: 'inherit' });
} else {
  child = spawn(app, process.argv.slice(2), { stdio: 'inherit' });
}
child.on('error', error => {
  console.error(error.code !== 'ENOENT' ? error.message : source ? '需要 Bun ≥1.4.4，请确认 bun 在 PATH 中。'
    : `缺少 ${target} 的 OMP Conductor 程序，请重新安装对应平台的发行包。`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
});
