import { plugin } from 'bun';
import type * as MainModule from '@oh-my-pi/pi-coding-agent/main';
import { setInitializationApproval } from '../src/host/route.ts';
import { assertWorkspaceAvailable } from '../src/workspace/workspace.ts';
import { assertWorkspaceProtocol } from '../src/storage/workspace-store.ts';
import { worktreeCapabilities } from '../src/publication/worktree-capabilities.ts';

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
          setInitializationApproval(process.env.OMP_CONDUCTOR_P0_INIT_APPROVAL);
          delete process.env.OMP_CONDUCTOR_P0_INIT_APPROVAL;
          await original.runRootCommand(args, argv, { ...deps, settings });
        } finally {
          close();
        }
      };
      return { loader: 'object', exports: { ...original, runRootCommand } };
    });
  },
});
