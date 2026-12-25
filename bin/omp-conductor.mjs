#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { accessSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { sweep } from './workspaces.mjs';
import { fileURLToPath } from 'node:url';

const asset = path => fileURLToPath(new URL(`../${path}`, import.meta.url));
const args = process.argv.slice(2);
const options = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length);
const help = options.includes('--help') || options.includes('-h');
if (help) console.log(`omp-conductor [OMP 参数]
需要 Bun ≥1.4.4。启动时读取当前 OMP profile 全局设置 task.isolation.enabled：
  开启：原生隔离，需要 Git。交付至私有版本库，/export-team 绝对路径 导出到空目录。
  关闭：本地模式，直接修改项目目录。恢复未完成项目时开关须与原模式一致。
/team 查看团队。隔离模式不自动安装依赖，不支持符号链接、嵌套仓库和稀疏检出。`);
if (options.some(arg => /^--(?:native|(?:no-)?layerfs)(?:=|$)/.test(arg))) {
  console.error('已移除模式参数。请在 OMP 全局设置中选择 task.isolation.enabled 后重新启动。');
  process.exit(2);
}
const flags = [
  '--trusted-extension', asset('src/index.ts'),
  '--append-system-prompt', asset('prompts/main.md'),
];
for (let i = 1; i < flags.length; i += 2) accessSync(flags[i]);
if (options.some(a => /^--(?:system-prompt(?:-template)?|append-system-prompt|no-tools|tools|extension|trusted-extension|config|hook|no-extensions)(=|$)|^-e/.test(a))) {
  console.error('Conductor 自行管理扩展、提示词和工具；其他运行模式请直接使用 omp。');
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
const runtime = ['--no-env-file', '--no-install', '--preload', asset('bin/bootstrap.ts'), '--preload', asset('bin/observe.ts')];
const cli = fileURLToPath(import.meta.resolve('@oh-my-pi/pi-coding-agent/cli.js'));
const child = spawn('bun', [...runtime, cli, ...flags, ...args], { cwd: asset('bin'), stdio: 'inherit', shell: false });
child.on('error', error => {
  console.error(error.code === 'ENOENT' ? '需要 Bun ≥1.4.4，请确认 bun 在 PATH 中。' : error.message);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
  if (!help) sweep(root, false);
});
