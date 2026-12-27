import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { checkRegistry } from '../src/collaboration/check-registry.ts';
import type * as MainModule from '@oh-my-pi/pi-coding-agent/main';
import { setInitializationApproval } from '../src/host/route.ts';
import { assertWorkspaceAvailable } from '../src/workspace/workspace.ts';
import { assertWorkspaceProtocol } from '../src/storage/workspace-store.ts';
import { worktreeCapabilities } from '../src/publication/worktree-capabilities.ts';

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
setInitializationApproval(launchInput('--approve-init'));

// Keep OMP's CLI in charge of profile selection, argument parsing and the TUI.
// Load the settings SDK only after profile bootstrap, at the launch command boundary.
const main = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/main');
const toolViews = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/ui/tools/index');
const teamViews = import.meta.resolveSync('../src/ui/tool-presenters.ts');
plugin({
  name: 'conductor-global-settings',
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
      const { globalSession } = await import('./session.ts');
      const runRootCommand: typeof original.runRootCommand = async (args, argv, deps) => {
        const root = args.cwd ?? process.cwd();
        const { settings, isolated, close } = await globalSession(root, args.mode);
        try {
          const mode = process.env.OMP_CONDUCTOR_MODE = isolated ? 'isolated' : 'local';
          if (args.addDir?.length || args.mode === 'acp' || args.fork || args.restore) {
            throw new Error('Unsupported shared-workspace session entry or additional directory.');
          }
          assertWorkspaceProtocol(root, mode);
          await assertWorkspaceAvailable();
          const { issue, volume } = worktreeCapabilities(root);
          const required = process.platform === 'win32' ? 'NTFS' : process.platform === 'darwin' ? 'apfs' : undefined;
          if (issue || !volume || (required && volume.fileSystem !== required))
            throw new Error(`Workspace publication requires a verifiable ${required ?? 'POSIX'} root. ${issue?.reason ?? volume?.fileSystem ?? ''}`);
          await original.runRootCommand(args, argv, { ...deps, settings });
        } finally {
          close();
        }
      };
      return { loader: 'object', exports: { ...original, runRootCommand } };
    });
  },
});
