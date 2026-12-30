import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRegistry } from '../src/collaboration/check-registry.ts';
import type * as MainModule from '@oh-my-pi/pi-coding-agent/main';

if (Bun.isMainThread && process.env.OMP_CONDUCTOR_ROOT) process.chdir(process.env.OMP_CONDUCTOR_ROOT);

// Consume only explicit operator inputs, before OMP parses the remaining argv.
function launchInput(name: string) {
  let value: string | undefined;
  for (let i = 2; i < process.argv.length && process.argv[i] !== '--'; i++) {
    const arg = process.argv[i]!;
    if (arg !== name && !arg.startsWith(`${name}=`)) continue;
    if (value !== undefined || arg.length <= name.length + 1) throw new Error(`Expected one ${name}=<value>.`);
    value = arg.slice(name.length + 1);
    process.argv.splice(i--, 1);
  }
  return value;
}

const checks = launchInput('--checks-file');
if (checks) {
  if (!isAbsolute(checks) || (process.platform === 'win32' && !/^(?:[a-z]:|[/\\]{2})/i.test(checks))) {
    throw new Error('--checks-file requires an absolute path to a trusted JSON file.');
  }
  const raw = readFileSync(checks, 'utf8');
  if (raw.length > 32_767) throw new Error('Check registry is too large.');
  let registry;
  try { registry = JSON.parse(raw); } catch { throw new Error('Invalid check registry JSON.'); }
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) throw new Error('Expected a check registry object.');
  checkRegistry.current = registry;
}

const extension = fileURLToPath(new URL('../src/host/extension.ts', import.meta.url));
const main = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/main');
const toolViews = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/ui/tools/index');
const teamViews = import.meta.resolveSync('../src/ui/tool-presenters.ts');
plugin({
  name: 'conductor-launch',
  setup(build) {
    // Detached transcripts have no extension instance. Install their views in
    // the host's own registry after OMP registers its built-ins, only in the UI.
    build.module(toolViews, () => ({ loader: 'js', contents: `
      import ${JSON.stringify(`${toolViews}?conductor-original`)};
      import ${JSON.stringify(teamViews)};
    ` }));
    build.module(main, async () => {
      // Loading the unwrapped module under the registered URL would recurse.
      const original: typeof MainModule = await import(`${main}?conductor-original`);
      const runRootCommand: typeof original.runRootCommand = async (args, argv, deps) => {
        if (args.noTools || args.export || args.help) {
          delete process.env.OMP_CONDUCTOR_ROOT;
          return original.runRootCommand(args, argv, deps);
        }
        // Only an operator-supplied trusted list selects OMP's exclusive mode.
        const paths = args.trustedExtensions?.length ? args.trustedExtensions : (args.extensions ??= []);
        if (!paths.includes(extension)) paths.push(extension);
        return original.runRootCommand(args, argv, deps);
      };
      return { loader: 'object', exports: { ...original, runRootCommand } };
    });
  },
});
