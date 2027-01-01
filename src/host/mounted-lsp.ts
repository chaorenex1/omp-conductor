import { resolve } from 'node:path';
import { directoryIdentity, fold } from '../baseline/baseline-git.ts';

interface Binding {
  cwd: string;
  rootIdentity: string;
  epoch: number;
  generation: number;
  diskIdentity: string;
}
type Release = () => Promise<void>;
type Disposer = { release: Release; detach: () => void };
type Root = Binding & { members: number; draining?: Promise<void> };
interface MountedLanguageState {
  roots: Map<string, Root>;
  disposers: Map<string, Disposer>;
  drain?: (cwd: string) => Promise<void>;
}
// The trusted extension and native preload have separate loaders in the same worker.
const key = Symbol.for('omp-conductor.shared.mounted-lsp');
const host = globalThis as typeof globalThis & { [key]?: MountedLanguageState };
const state: MountedLanguageState = host[key] ??= { roots: new Map(), disposers: new Map() };
const { roots, disposers } = state;

/** Called by the pinned OMP client module in its own worker, only if it is loaded. */
export function bindMountedLanguageDrain(close: (cwd: string) => Promise<void>) {
  state.drain = close;
}

export async function retainMountedLanguageSession(sid: string, binding: Binding): Promise<Release> {
  const cwd = fold(resolve(binding.cwd));
  let root = roots.get(cwd);
  // Join synchronously unless the previous owners have already started a drain.
  while (root?.draining) {
    await root.draining;
    root = roots.get(cwd);
  }
  if (disposers.has(sid)) throw new Error('A mounted language session is already registered.');
  if (root && (root.rootIdentity !== binding.rootIdentity || root.epoch !== binding.epoch ||
      root.generation !== binding.generation || root.diskIdentity !== binding.diskIdentity)) {
    throw new Error('Mounted language sessions have different workspace identities.');
  }
  if (!root) roots.set(cwd, root = { ...binding, members: 0 });
  const mounted = root;
  mounted.members++;
  let released: Promise<void> | undefined;
  const detach = () => {
    if (disposers.get(sid) === disposer) disposers.delete(sid);
  };
  const release = () => released ??= (async () => {
    detach();
    if (--mounted.members !== 0) return;
    const close = state.drain;
    if (!close) { roots.delete(cwd); return; }
    mounted.draining = Promise.resolve().then(() => {
      if (directoryIdentity(binding.cwd) !== binding.diskIdentity) {
        throw new Error(`Cannot release language servers for a changed mounted root: ${binding.cwd}`);
      }
      return close(binding.cwd);
    });
    try { await mounted.draining; }
    finally { roots.delete(cwd); }
  })();
  const disposer = { release, detach };
  disposers.set(sid, disposer);
  return release;
}

export function mountedLanguageDisposer(sid: string) {
  return disposers.get(sid);
}
