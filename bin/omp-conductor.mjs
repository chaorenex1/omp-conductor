#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { accessSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { backend, driver, enabled, target } from './workspace-component.mjs';
import { fileURLToPath } from 'node:url';

const asset = path => fileURLToPath(new URL(`../${path}`, import.meta.url));
const args = process.argv.slice(2);
const options = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length);
const help = options.includes('--help') || options.includes('-h');
if (help) {
  const usage = readFileSync(asset('prompts/commands/launch.md'), 'utf8');
  console.log(usage.trim().replace('{{target}}', target).replace('{{backend}}', backend ?? 'unsupported').replace('{{driver}}', driver));
}
if (options.some(arg => /^--(?:native|(?:no-)?layerfs)(?:=|$)/.test(arg))) {
  console.error('已移除模式参数。请在 OMP 全局设置中选择 task.isolation.enabled 后重新启动。');
  process.exit(2);
}
if (!enabled && !help) {
  console.error(`Shared-workspace publication is unavailable on ${target}.`);
  process.exit(2);
}
if (!help && backend !== 'winfsp')
  console.error(`Conductor · ${target} · 自动落盘使用协作锁，不能阻止其他程序写入。交件期间请勿同时修改工作树。`);
const extension = asset('src/host/extension.ts');
const instructions = asset('prompts/main.md');
accessSync(extension);
accessSync(instructions);
const flags = ['--trusted-extension', extension, '--append-system-prompt', instructions];
if (options.some(a => /^--(?:system-prompt(?:-template)?|append-system-prompt|no-tools|tools|extension|trusted-extension|config|hook|no-extensions)(=|$)|^-e/.test(a))) {
  console.error('Conductor 自行管理扩展、提示词和工具；其他运行模式请直接使用 omp。');
  process.exit(2);
}
if (options.some(a => /^--(?:add-dir|acp|fork|restore|import-session|agent-name)(=|$)/.test(a))) {
  console.error('Shared workspaces do not accept additional directories or alternative session entry points.');
  process.exit(2);
}
if (options.includes('-p') || options.includes('--print')) flags.push('--wait-async');
const cwdIndex = options.findIndex(arg => arg === '--cwd' || arg.startsWith('--cwd='));
const cwdArg = cwdIndex < 0 ? '.' : options[cwdIndex] === '--cwd' ? options[cwdIndex + 1] : options[cwdIndex].slice(6);
if (!cwdArg || options.filter(arg => arg === '--cwd' || arg.startsWith('--cwd=')).length > 1) {
  console.error('请提供唯一的 --cwd 项目目录。');
  process.exit(2);
}
const root = realpathSync.native(resolve(cwdArg));
process.env.OMP_CONDUCTOR_ROOT = root;
delete process.env.OMP_CONDUCTOR_MODE;
if (cwdIndex >= 0) args.splice(cwdIndex, options[cwdIndex] === '--cwd' ? 2 : 1);
flags.push('--cwd', root);

// Start Bun outside the user's checkout so its bunfig.toml can't inject preloads.
// OMP selects the active profile before the preload supplies global-only settings.
delete process.env.PI_CONFIG_FILES;
const runtime = ['--no-env-file', '--no-install', '--preload', asset('bin/bootstrap.ts'),
  '--preload', asset('bin/shared-hooks.ts')];
const cliUrl = import.meta.resolve('@oh-my-pi/pi-coding-agent/cli.js');
if (JSON.parse(readFileSync(new URL('../package.json', cliUrl), 'utf8')).version !== '19.8.14') {
  console.error('Shared workspaces require the pinned OMP 19.8.14 host.');
  process.exit(2);
}
const cli = fileURLToPath(cliUrl);
const child = spawn('bun', [...runtime, cli, ...flags, ...args], { cwd: asset('bin'), stdio: 'inherit', shell: false });
child.on('error', error => {
  console.error(error.code === 'ENOENT' ? '需要 Bun ≥1.4.4，请确认 bun 在 PATH 中。' : error.message);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
});
