#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { accessSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const asset = path => fileURLToPath(new URL(`../${path}`, import.meta.url));
const args = process.argv.slice(2);
const options = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
const modes = options.filter(arg => arg === '--layerfs' || arg.startsWith('--layerfs=') || arg === '--no-layerfs');
const [mode] = modes;
if (modes.length > 1 || (mode?.startsWith('--layerfs=') && !/^--layerfs=[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*$/i.test(mode))) {
  console.error('请选择一种模式：--layerfs（默认）、--layerfs=store/project 或 --no-layerfs。');
  process.exit(2);
}
if (mode) args.splice(args.indexOf(mode), 1);
if (mode === '--no-layerfs') delete process.env.OMP_CONDUCTOR_LAYERFS;
else if (mode) process.env.OMP_CONDUCTOR_LAYERFS = mode === '--layerfs' ? 'auto' : mode.slice('--layerfs='.length);
else process.env.OMP_CONDUCTOR_LAYERFS ||= 'auto';
const flags = [
  '--trusted-extension', asset('src/index.ts'),
  '--append-system-prompt', asset('prompts/main.md'),
  '--config', asset('conductor.yml'),
];
for (let i = 1; i < flags.length; i += 2) accessSync(flags[i]);
if (options.some(a => /^--(?:system-prompt(?:-template)?|append-system-prompt|no-tools|tools|extension|trusted-extension|config|hook|no-extensions)(=|$)|^-e/.test(a))) {
  console.error('Conductor 自行管理扩展、提示词和工具；其他运行模式请直接使用 omp。');
  process.exit(2);
}
if (options.includes('-p') || options.includes('--print')) flags.push('--wait-async');
const child = spawn('omp', [...flags, ...args], { stdio: 'inherit', shell: false });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1); });
