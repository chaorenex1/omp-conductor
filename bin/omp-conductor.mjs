#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { accessSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { sweep } from './workspaces.mjs';
import { backend, driver, enabled, source, target } from './workspace-component.mjs';
import { fileURLToPath } from 'node:url';

const asset = path => fileURLToPath(new URL(`../${path}`, import.meta.url));
const args = process.argv.slice(2);
const options = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length);
if (!source && enabled && process.env.OMP_CONDUCTOR_P0 !== '1' && process.env.OMP_CONDUCTOR_P1 !== '1')
  process.env.OMP_CONDUCTOR_P2 = '1';
const p2 = process.env.OMP_CONDUCTOR_P2 === '1';
if (p2) process.env.OMP_CONDUCTOR_P1 = '1';
const p1 = process.env.OMP_CONDUCTOR_P1 === '1';
if (p1) process.env.OMP_CONDUCTOR_P0 = '1';
const shared = process.env.OMP_CONDUCTOR_P0 === '1';
const phase = p2 ? 'P2' : p1 ? 'P1' : 'P0';
const help = options.includes('--help') || options.includes('-h');
if (help) console.log(shared ? `omp-conductor [OMP options]
Shared workspace ${phase} · ${target} · ${backend}. Requires Bun ≥1.4.4, Git and ${driver}.
Both execution modes use shared branch views. Keep the same OMP profile isolation setting when resuming.
${p2 ? 'Handoffs write to the real worktree. Finish commits verified team changes to the local branch only. /team shows progress; /reconcile checks interrupted work; /export-team exports the verified tree.'
      : p1 ? 'Eligible handoffs publish to the real worktree. Finish verifies the Git candidate without creating a commit. /team shows progress.'
      : 'Handoffs create verified previews without updating the real worktree.'}` : `omp-conductor [OMP 参数]
传统工作区协议 · ${target}。需要 Bun ≥1.4.4。启动时读取当前 OMP profile 全局设置 task.isolation.enabled：
  开启：原生隔离，需要 Git。交付至私有版本库，/export-team 绝对路径 导出到空目录。
  关闭：本地模式，直接修改项目目录。恢复未完成项目时开关须与原模式一致。
/team 查看团队。隔离模式不自动安装依赖，不支持符号链接、嵌套仓库和稀疏检出。`);
if (options.some(arg => /^--(?:native|(?:no-)?layerfs)(?:=|$)/.test(arg))) {
  console.error('已移除模式参数。请在 OMP 全局设置中选择 task.isolation.enabled 后重新启动。');
  process.exit(2);
}
if (p1 && !enabled) {
  console.error(`Shared-workspace publication is unavailable on ${target}.`);
  process.exit(2);
}
if (!help && !shared && !source) console.error(`Conductor · ${target} · 传统工作区协议，未启用共享工作区。`);
if (p1 && backend !== 'winfsp')
  console.error(`Conductor · ${target} · 自动落盘使用协作锁，不能阻止其他程序写入。交件期间请勿同时修改工作树。`);
const flags = [
  '--trusted-extension', asset(shared ? 'src/shared-host.ts' : 'src/index.ts'),
  '--append-system-prompt', asset(p1 ? 'prompts/shared-main-p1.md' : shared ? 'prompts/shared-main.md' : 'prompts/main.md'),
];
for (let i = 1; i < flags.length; i += 2) accessSync(flags[i]);
if (options.some(a => /^--(?:system-prompt(?:-template)?|append-system-prompt|no-tools|tools|extension|trusted-extension|config|hook|no-extensions)(=|$)|^-e/.test(a))) {
  console.error('Conductor 自行管理扩展、提示词和工具；其他运行模式请直接使用 omp。');
  process.exit(2);
}
if (shared && options.some(a => /^--(?:add-dir|acp|fork|restore|import-session|agent-name)(=|$)/.test(a))) {
  console.error(`Shared-workspace ${phase} does not accept additional directories or alternative session entry points.`);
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
delete process.env.OMP_CONDUCTOR_SEED;
delete process.env.OMP_CONDUCTOR_CLEANUP;
if (cwdIndex >= 0) args.splice(cwdIndex, options[cwdIndex] === '--cwd' ? 2 : 1);
flags.push('--cwd', root);

// Start Bun outside the user's checkout so its bunfig.toml can't inject preloads.
// OMP selects the active profile before the preload supplies global-only settings.
delete process.env.PI_CONFIG_FILES;
const runtime = ['--no-env-file', '--no-install', '--preload', asset('bin/bootstrap.ts'),
  '--preload', asset(shared ? 'bin/shared-hooks.ts' : 'bin/observe.ts')];
const cliUrl = import.meta.resolve('@oh-my-pi/pi-coding-agent/cli.js');
if (shared && JSON.parse(readFileSync(new URL('../package.json', cliUrl), 'utf8')).version !== '19.8.14') {
  console.error(`Shared-workspace ${phase} requires the pinned OMP 19.8.14 host.`);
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
  if (!help && !shared && code === 0) sweep(root, false);
});
