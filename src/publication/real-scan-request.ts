import { lstatSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import { directoryIdentity, identity } from '../baseline/baseline-git.ts';
import type { DiscoveryCandidate, DiscoverySource } from '../host/discovery-wire.ts';
import type { Board } from '../planning/model.ts';
import { controlLocation } from '../storage/control-db.ts';
import type { RealIndexCatalogue } from '../storage/real-index.ts';
import { readVersionRefs, type VersionRefs } from '../storage/version-refs.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import type { RealInputSettlement } from './external-input.ts';
import type { ScanTiming } from './scan-timing.ts';

export function realScanAuthorization(board: Board): string {
  const ws = board.workspace!;
  const coordinator = ws.coordinator;
  return JSON.stringify([ws.goalId, ws.runEpoch, ws.root, ws.rootIdentity, ws.baselineId,
    coordinator?.session, coordinator?.pid, coordinator?.identity, ws.recovery, ws.epochReady, ws.provider,
    board.closed, board.control?.mode, board.delivery?.state]);
}

export function realScanReservation(board: Board): string {
  return JSON.stringify([board.publicationReservationVersion ?? 0, board.publicationPending?.batchId]);
}

function scanAuthority(board: Board, source: Database | VersionRefs) {
  const ws = board.workspace!;
  const refs = 'query' in source ? readVersionRefs(source, board) : source;
  return [realScanAuthorization(board), realScanReservation(board), refs, ws.inputHistory, ws.realIndex];
}

export function realScanAuthority(board: Board, source: Database | VersionRefs): string {
  return JSON.stringify(scanAuthority(board, source));
}

export function realInputScanAuthority(board: Board, refs: VersionRefs, discovery?: DiscoveryBatch): string {
  const binding = scanAuthority(board, refs);
  return JSON.stringify(discovery ? [...binding, board.workspace!.realDiscoveryCursor] : binding);
}

export type InputScanScope = {
  points: readonly string[];
  subtrees: readonly string[];
  namespaces: readonly string[];
  memberships: readonly string[];
  identities: readonly string[];
  allDirectories?: boolean;
};

export type InputScanRebase = {
  scan: string;
  refs: VersionRefs;
  indexSequence: number;
  identitySequence: number;
  historyBatch: string;
  scope: InputScanScope;
  settlement: RealInputSettlement;
  expanded: string[];
  namespaces?: string[];
  catalogue?: RealIndexCatalogue;
};

export type DiscoveryBatch = {
  source: DiscoverySource;
  from: string;
  cursor: string;
  candidates: readonly DiscoveryCandidate[];
  gap?: string;
};

export type ControlSource = { root: string; rootIdentity: string; file: string; databaseIdentity: string };
export type InputScanRequest = ControlSource & {
  scan: string;
  goalId: string;
  operation: 'sample' | 'discard';
  authority: string;
  authorization?: string;
  reservation?: string;
  paths?: readonly string[];
  namespaces?: readonly string[];
  watermark?: number;
  discovery?: DiscoveryBatch;
  confirmDiscovery?: boolean;
  deferEmptyDiscovery?: boolean;
  measure?: boolean;
  rebase?: InputScanRebase;
};

export type InputScanReply = {
  settlement: RealInputSettlement; expanded: string[]; namespaces?: string[]; scope?: InputScanScope;
  prepared?: string; index?: string; timing?: ScanTiming;
  emptyDiscovery?: true; discoveryCovered?: true; catalogue?: RealIndexCatalogue;
};

export function controlSource(root: string, rootIdentity: string): ControlSource {
  const { file } = controlLocation(root);
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || info.ino === 0n || directoryIdentity(root) !== rootIdentity) {
    throw new ContributionError('STALE_WORKSPACE', 'The real root or control database identity changed.');
  }
  return { root, rootIdentity, file, databaseIdentity: identity(info) };
}

export function checkedControlSource(expected: ControlSource): void {
  const actual = controlSource(expected.root, expected.rootIdentity);
  if (actual.file !== expected.file || actual.databaseIdentity !== expected.databaseIdentity) {
    throw new ContributionError('STALE_WORKSPACE', 'The control database was replaced during real reconciliation.');
  }
}
