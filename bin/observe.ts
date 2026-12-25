import { plugin } from 'bun';
import type * as WorktreeModule from '@oh-my-pi/pi-coding-agent/task/worktree';
import { observeIsolation } from '../src/isolation.ts';

// Only the pinned npm CLI loads this module. Use a distinct URL for the original
// implementation, without reading, rewriting or bundling any OMP source.
const worktree = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/task/worktree');
type Worktree = typeof WorktreeModule;
plugin({
  name: 'conductor-isolation',
  setup(build) {
    build.module(worktree, async () => {
      // A static import would load before plugin registration, bypassing the observer.
      const original: Worktree = await import(`${worktree}?conductor-original`);
      const api: Worktree = {
        ...original,
        async ensureIsolation(...args) {
          const handle = await original.ensureIsolation(...args);
          try {
            observeIsolation(handle.mergedDir, args[1], {
              requestedBackend: args[2] === undefined ? 'auto' : original.formatIsolationBackend(args[2]),
              actualBackend: original.formatIsolationBackend(handle.backend),
              fellBack: handle.fellBack,
              fallbackReason: handle.fellBack ? handle.fallbackReason : null,
            });
            return handle;
          } catch (error) {
            await original.cleanupIsolation(handle);
            throw error;
          }
        },
      };
      return { loader: 'object', exports: api };
    });
  },
});
