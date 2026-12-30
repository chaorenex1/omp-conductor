import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function prepare(bin, cli) {
  const { backend, driver, target } = await import(pathToFileURL(join(bin, 'workspace-component.mjs')).href);
  const asset = path => join(bin, '..', path);
  const pkg = JSON.parse(readFileSync(asset('package.json'), 'utf8'));
  const args = process.argv.slice(2);
  if (args[0] === '--version' || args[0] === '-v') {
    console.log(`OMP Conductor ${pkg.version}`);
    process.exit(0);
  }
  const options = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
  const help = options.includes('--help') || options.includes('-h');
  if (help) {
    const usage = readFileSync(asset('prompts/commands/launch.md'), 'utf8');
    console.log(usage.trim().replace('{{target}}', target).replace('{{backend}}', backend ?? 'unsupported').replace('{{driver}}', driver));
  }
  // Bun starts in bin to avoid loading project preloads. Restore the caller's
  // directory before OMP resolves subcommands, relative paths and --cwd.
  process.env.OMP_CONDUCTOR_ROOT = process.cwd();
  const version = pkg.dependencies['@oh-my-pi/pi-coding-agent'];
  if (JSON.parse(readFileSync(new URL('../package.json', pathToFileURL(cli)), 'utf8')).version !== version) {
    console.error(`Shared workspaces require the pinned OMP ${version} host.`);
    process.exit(2);
  }
  return args;
}
