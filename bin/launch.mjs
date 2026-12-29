import { accessSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function prepare(bin, cli) {
  const { backend, driver, enabled, target } = await import(pathToFileURL(join(bin, 'workspace-component.mjs')).href);
  const asset = path => join(bin, '..', path);
  const pkg = JSON.parse(readFileSync(asset('package.json'), 'utf8'));
  const args = process.argv.slice(2);
  if (args[0] === '--version' || args[0] === '-v') {
    console.log(`OMP Conductor ${pkg.version}`);
    process.exit(0);
  }
  const extension = asset('src/host/extension.ts');
  const instructions = asset('prompts/main.md');
  const flags = ['--trusted-extension', extension, '--append-system-prompt', instructions];
  // The Windows terminal supervisor relaunches the same command with our prefix.
  if (process.connected && args.at(-2) === '__omp_supervised' && flags.every((value, i) => args[i] === value)) {
    args.splice(0, flags.length);
  }
  const options = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
  const help = options.includes('--help') || options.includes('-h');
  if (help) {
    const usage = readFileSync(asset('prompts/commands/launch.md'), 'utf8');
    console.log(usage.trim().replace('{{target}}', target).replace('{{backend}}', backend ?? 'unsupported').replace('{{driver}}', driver));
  }
  if (options.some(arg => /^--(?:native|(?:no-)?layerfs|approve-init)(?:=|$)/.test(arg))) {
    console.error('Conductor uses directory mounts and requires an existing Git commit; legacy mode and initialization options are not supported.');
    process.exit(2);
  }
  if (!enabled && !help) {
    console.error(`Shared-workspace publication is unavailable on ${target}.`);
    process.exit(2);
  }
  accessSync(extension);
  accessSync(instructions);
  if (options.some(a => /^--(?:system-prompt(?:-template)?|append-system-prompt|extension|trusted-extension|config|hook|no-extensions)(=|$)|^-e/.test(a))) {
    console.error('Conductor manages its extension and prompt. To replace them, launch omp directly.');
    process.exit(2);
  }
  if (options.some(a => /^--(?:acp|fork|restore|import-session|agent-name)(=|$)/.test(a))) {
    console.error('Conductor does not support alternative session entry points.');
    process.exit(2);
  }
  if ((options.includes('-p') || options.includes('--print')) && !options.includes('--wait-async')) flags.push('--wait-async');
  const cwdIndex = options.findIndex(arg => arg === '--cwd' || arg.startsWith('--cwd='));
  const cwdArg = cwdIndex < 0 ? '.' : options[cwdIndex] === '--cwd' ? options[cwdIndex + 1] : options[cwdIndex].slice(6);
  if (!cwdArg || options.filter(arg => arg === '--cwd' || arg.startsWith('--cwd=')).length > 1) {
    console.error('请提供唯一的 --cwd 项目目录。');
    process.exit(2);
  }
  const root = realpathSync.native(resolve(cwdArg));
  process.env.OMP_CONDUCTOR_ROOT = root;
  if (cwdIndex >= 0) args.splice(cwdIndex, options[cwdIndex] === '--cwd' ? 2 : 1);
  flags.push('--cwd', root);

  delete process.env.PI_CONFIG_FILES;
  const version = pkg.dependencies['@oh-my-pi/pi-coding-agent'];
  if (JSON.parse(readFileSync(new URL('../package.json', pathToFileURL(cli)), 'utf8')).version !== version) {
    console.error(`Shared workspaces require the pinned OMP ${version} host.`);
    process.exit(2);
  }
  return [...flags, ...args];
}
