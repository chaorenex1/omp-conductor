import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepare } from '../bin/launch.mjs';

// OMP's worker threads and daemon re-enter this executable. Only the foreground
// launch owns Conductor's arguments; the task hook supplies worker preloads.
const bin = join(dirname(process.execPath), '..', '..', 'bin');
const cli = Bun.resolveSync('@oh-my-pi/pi-coding-agent/cli.js', bin);
// The host re-execs [executable, ...execArgv, Bun.main, ...args] for a
// supervised terminal, or [executable, Bun.main, worker] for subprocesses.
// The compiled loader already consumed the runtime options and entry.
const supervised = process.connected && process.argv.at(-2) === '__omp_supervised';
const entry = supervised ? process.argv.indexOf(Bun.main, 2) : process.argv[2] === Bun.main ? 2 : -1;
if (entry >= 2) process.argv.splice(2, entry - 1);
if (Bun.isMainThread && !process.argv[2]?.startsWith('__omp_worker_')) {
  const args = await prepare(bin, cli);
  process.chdir(bin);
  process.argv.splice(2, process.argv.length - 2, ...args);
  // Keep these modules on disk: the host and its Conductor extension must share
  // one module registry, and shared-hooks patches the installed OMP sources.
  await import(pathToFileURL(join(bin, 'bootstrap.ts')).href);
  await import(pathToFileURL(join(bin, 'shared-hooks.ts')).href);
}
// Only the entry is compiled. PI_COMPILED would also tell OMP to resolve
// extension imports from its own (absent) bundled virtual module registry.
Bun.plugin({
  name: 'conductor-cli-entry',
  setup(build) {
    build.onLoad({ filter: /[/\\]pi-coding-agent[/\\]src[/\\]cli\.ts$/ }, ({ path }) => {
      if (path !== cli) return;
      const source = readFileSync(path, 'utf8');
      const marker = 'const isProcessEntry = import.meta.main || process.env.PI_COMPILED === "true";';
      if (!source.includes(marker)) throw new Error('Unsupported OMP CLI entry.');
      return { loader: 'ts', contents: source.replace(marker, 'const isProcessEntry = true;') };
    });
  },
});
await import(pathToFileURL(cli).href);
