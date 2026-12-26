import { plugin } from 'bun';
import type * as MainModule from '@oh-my-pi/pi-coding-agent/main';
import { nativeSeed, sweep } from './workspaces.mjs';
import { setInitializationApproval } from '../src/shared-route.ts';
import { assertWorkspaceAvailable } from '../src/workspace.ts';
import { assertWorkspaceProtocol } from '../src/workspace-store.ts';
import { assertLegacyProtocol } from '../src/store.ts';
import { worktreeCapabilities } from '../src/worktree-capabilities.ts';

// Keep OMP's CLI in charge of profile selection, argument parsing and the TUI.
// Load the settings SDK only after profile bootstrap, at the launch command boundary.
const main = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/main');
plugin({
  name: 'conductor-global-settings',
  setup(build) {
    build.module(main, async () => {
      // Loading the unwrapped module under the registered URL would recurse.
      const original: typeof MainModule = await import(`${main}?conductor-original`);
      const { globalSession } = await import('./session.ts');
      const runRootCommand: typeof original.runRootCommand = async (args, argv, deps) => {
        const root = args.cwd ?? process.cwd();
        const { settings, isolated, close } = await globalSession(root, args.mode);
        try {
          const mode = process.env.OMP_CONDUCTOR_MODE = isolated ? 'isolated' : 'local';
          if (process.env.OMP_CONDUCTOR_P0 === '1') {
            if (args.addDir?.length || args.mode === 'acp' || args.fork || args.restore) {
              throw new Error('Unsupported shared-workspace session entry or additional directory.');
            }
            assertWorkspaceProtocol(root, mode);
            await assertWorkspaceAvailable();
            if (process.env.OMP_CONDUCTOR_P1 === '1') {
              const { issue, volume } = worktreeCapabilities(root);
              const required = process.platform === 'win32' ? 'NTFS' : process.platform === 'darwin' ? 'apfs' : undefined;
              if (issue || !volume || (required && volume.fileSystem !== required))
                throw new Error(`Workspace publication requires a verifiable ${required ?? 'POSIX'} root. ${issue?.reason ?? volume?.fileSystem ?? ''}`);
            }
            setInitializationApproval(process.env.OMP_CONDUCTOR_P0_INIT_APPROVAL);
            delete process.env.OMP_CONDUCTOR_P0_INIT_APPROVAL;
          } else {
            assertLegacyProtocol(root);
          }
          if (process.env.OMP_CONDUCTOR_P0 !== '1' && isolated) {
            sweep(root);
            const seed = nativeSeed(root);
            if (seed) {
              process.env.OMP_CONDUCTOR_SEED = '1';
              args.cwd = seed;
              (args.addDir ??= []).push(root);
              await settings.reloadForCwd(seed);
              console.error(`使用私有 Git 空仓启动；项目目录：${root}`);
            }
          }
          await original.runRootCommand(args, argv, { ...deps, settings });
        } finally {
          close();
        }
      };
      return { loader: 'object', exports: { ...original, runRootCommand } };
    });
  },
});
