import { isAbsolute } from 'node:path';
import { fold, relativePosix } from '../baseline/baseline-git.ts';
import type { DiscoverySource } from '../host/discovery-wire.ts';
import type { Board } from '../planning/model.ts';

export type RealDiscoveryCursor = Pick<DiscoverySource, 'rootIdentity' | 'volume' | 'journal' | 'rules'> & { cursor: string };
type BoundCursor = RealDiscoveryCursor & { boundary: string };

declare module './workspace-store.ts' {
  interface WorkspaceState { realDiscoveryCursor?: BoundCursor }
}

const position = /^(?:0|[1-9]\d{0,19})$/;
const validPosition = (cursor: string) => position.test(cursor) && BigInt(cursor) <= 0xffff_ffff_ffff_ffffn;
const validKey = (value: string) => typeof value === 'string' && value.length > 0 && value.length <= 256;

function boundary(board: Board): string {
  const { root, repository, provider } = board.workspace!;
  const paths = new Set<string>();
  for (const location of [repository?.gitDir, repository?.commonDir, repository?.indexPath,
    provider?.state === 'mounted' ? provider.mountRoot : undefined]) {
    if (!location) continue;
    const path = relativePosix(root, location);
    if (path && path !== '..' && !path.startsWith('../') && !isAbsolute(path)) paths.add(fold(path));
  }
  return JSON.stringify([...paths].sort());
}

export function sameDiscoveryRoot(root: string, nativeRoot: string): boolean {
  // Some POSIX providers can attest the device/inode pair but not Bun's
  // birth-time suffix. The collector still checks its full identity on disk.
  return root === nativeRoot || process.platform !== 'win32' && /^\d+:\d+$/.test(nativeRoot) && root.startsWith(`${nativeRoot}:`);
}

export function readRealDiscoveryCursor(board: Board): RealDiscoveryCursor | undefined {
  const saved = board.workspace?.realDiscoveryCursor;
  if (!saved || saved.rootIdentity !== board.workspace?.rootIdentity || saved.rules !== 1 ||
      !validKey(saved.volume) || !validKey(saved.journal) || typeof saved.cursor !== 'string' || !validPosition(saved.cursor) ||
      saved.boundary !== boundary(board)) return;
  const { rootIdentity, volume, journal, rules, cursor } = saved;
  return { rootIdentity, volume, journal, rules, cursor };
}

export function discoveryCheckpoint(board: Board, { source, from, cursor, gap }: {
  source: DiscoverySource; from: string; cursor: string; gap?: string;
}): { continuous: boolean; cursor?: BoundCursor } {
  const rootIdentity = board.workspace?.rootIdentity;
  const { volume, journal, rules } = source;
  if (!rootIdentity || !sameDiscoveryRoot(rootIdentity, source.rootIdentity) || rules !== 1 ||
      !validKey(volume) || !validKey(journal) || !validPosition(cursor) ||
      from && (!validPosition(from) || !gap && BigInt(cursor) < BigInt(from))) return { continuous: false };
  const saved = readRealDiscoveryCursor(board);
  const prior = saved?.volume === volume && saved?.journal === journal ? saved : undefined;
  if (prior && BigInt(cursor) < BigInt(prior.cursor)) return { continuous: false };
  const continuous = !gap && prior?.cursor === from;
  return { continuous, ...(continuous || gap ? { cursor: { rootIdentity, volume, journal, rules, cursor, boundary: boundary(board) } } : {}) };
}
