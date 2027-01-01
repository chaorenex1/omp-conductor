import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The compiled runtime resolves packages from the installed bin directory, not its virtual entry.
function resolvePackage(name, bin) {
  return typeof Bun === 'undefined' ? fileURLToPath(import.meta.resolve(name)) : Bun.resolveSync(name, bin);
}

function packageVersion(entry) {
  return JSON.parse(readFileSync(new URL('../package.json', pathToFileURL(entry)), 'utf8')).version;
}

export function ompVersion(bin, cli = resolvePackage('@oh-my-pi/pi-coding-agent/cli.js', bin)) {
  const version = packageVersion(cli);
  for (const name of ['@oh-my-pi/pi-natives', '@oh-my-pi/pi-utils']) {
    const installed = packageVersion(resolvePackage(name, bin));
    if (installed !== version) {
      throw new Error(`OMP ${version} requires ${name} ${version}, found ${installed}. Update all three OMP packages together.`);
    }
  }
  return version;
}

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
  ompVersion(bin, cli);
  return args;
}
