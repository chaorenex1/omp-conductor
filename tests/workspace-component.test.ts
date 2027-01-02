import { expect, test } from 'bun:test';
import { backend, discoveryFenceProtocol, enabled, matchesWorkspaceProbe } from '../bin/workspace-component.mjs';
import { decodeWorkspaceStatsPayload } from '../src/workspace/workspace.ts';

const beforeGitBaseline = `content-objects+collect-v3+discovery-fence-v${discoveryFenceProtocol}+mapping-attestation-v2+retained-sources-v1+directory-mount-v1+writer-release-v1+mount-idle-v1`;
const gitBaseline = `${beforeGitBaseline}+git-baseline-v1`;
const ephemeralIgnore = `${gitBaseline}+ephemeral-ignore-v1`;
const temporaryPool = `${ephemeralIgnore}+temporary-pool-v1`;
const unifiedBudget = `${temporaryPool}+unified-budget-v1`;
const liveCheckpoint = `${unifiedBudget}+live-checkpoint-status-v1`;
const temporarySharing = `${liveCheckpoint}+temporary-sharing-v1`;

test.skipIf(!enabled)('requires ABI 18 and the complete platform-specific capabilities', () => {
  const windows = process.platform === 'win32';
  const elevated = '+elevated-workspace-v1+writer-release-v1';
  const previous = temporarySharing.replace('+collect-v3+', '+collect-v2+');
  const ordinary = `${temporarySharing}+content-delta-v1`;
  const managed = ordinary.replace('+writer-release-v1', elevated);
  expect(matchesWorkspaceProbe(`OMP-WORKSPACE 18 ${backend} 1 ${managed.replace('elevated-workspace', 'mount-manager')}`)).toBe(false);
  const current = windows ? managed : ordinary;
  for (const incomplete of [beforeGitBaseline, gitBaseline, ephemeralIgnore, temporaryPool, unifiedBudget, liveCheckpoint,
    temporarySharing, previous, `${previous}+content-delta-v1`]) {
    const capability = windows ? incomplete.replace('+writer-release-v1', elevated) : incomplete;
    expect(matchesWorkspaceProbe(`OMP-WORKSPACE 18 ${backend} 1 ${capability}`)).toBe(false);
  }
  expect(matchesWorkspaceProbe(`OMP-WORKSPACE 18 ${backend} 1 ${windows ? ordinary : managed}`)).toBe(false);
  expect(matchesWorkspaceProbe(`OMP-WORKSPACE 18 ${backend} 1 ${current}+extra`)).toBe(false);
  expect(matchesWorkspaceProbe(`OMP-WORKSPACE 17 ${backend} 1 ${previous}`)).toBe(false);
  expect(matchesWorkspaceProbe(`OMP-WORKSPACE 17 ${backend} 1 ${current}`)).toBe(false);
  expect(matchesWorkspaceProbe(`OMP-WORKSPACE 18 ${backend} 1 ${current}`)).toBe(true);
});

test('stats distinguish exact uint64 max from larger sparse totals and retain held-handle and budget data', () => {
  const fields = Buffer.alloc(99 * 8);
  fields.writeBigUInt64LE(3n, 13 * 8); // viewHandles
  fields.writeBigUInt64LE(6n, 14 * 8); // viewHandlesPeak
  fields.writeBigUInt64LE(32768n, 72 * 8); // temporaryReusedBytes
  fields.writeBigUInt64LE(4096n, 73 * 8); // privatePayloadBytes
  fields.writeBigUInt64LE(8192n, 74 * 8); // privatePayloadPeakBytes
  fields.writeBigUInt64LE(1n, 77 * 8); // dedupIndexEntries
  fields.writeBigUInt64LE(131072n, 87 * 8); // dedupCompareBytes
  fields.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, 89 * 8); // dedupUniqueBytes: exactly UINT64_MAX, high = 0
  fields.writeBigUInt64LE(1n, 91 * 8); // dedupUniquePeakBytes: UINT64_MAX + 2
  fields.writeBigUInt64LE(1n, 92 * 8);
  fields.writeBigUInt64LE(3n, 93 * 8); // dedupMatchedBytes: crossed the boundary twice
  fields.writeBigUInt64LE(2n, 94 * 8);
  fields.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, 95 * 8); // unavailable physical allocation
  fields.writeBigUInt64LE(16384n, 96 * 8); // physical allocation high water
  fields.writeBigUInt64LE(2097152n, 97 * 8); // gitWindowFileBytes
  fields.writeBigUInt64LE(67108864n, 98 * 8); // gitWindowFilePeakBytes
  const samples = Buffer.alloc(7 * 12); // No path samples.
  const budget = Buffer.alloc((8 + 5 * 17) * 8);
  budget.writeBigUInt64LE(83886080n);
  budget.writeBigUInt64LE(8192n, 8 * 8); // current.usedBytes
  budget.writeBigUInt64LE(4096n, 9 * 8); // current.reservedBytes
  budget.writeBigUInt64LE(2048n, 10 * 8); // current.pinnedBytes
  budget.writeBigUInt64LE(7n, 12 * 8); // current.sequence
  budget.writeBigUInt64LE(4096n, 16 * 8); // current.byClass.privatePayload.usedBytes
  const stats = decodeWorkspaceStatsPayload(Buffer.concat([fields, Buffer.of(2), samples, budget]));
  expect(stats).toMatchObject({
    viewHandles: 3, viewHandlesPeak: 6,
    temporaryReusedBytes: 32768,
    privatePayloadBytes: 4096, privatePayloadPeakBytes: 8192,
    dedupIndexEntries: 1, dedupCompareBytes: 131072,
    dedupUniqueBytes: '18446744073709551615',
    dedupUniquePeakBytes: '18446744073709551617',
    dedupMatchedBytes: '36893488147419103235',
    temporaryAllocatedBytes: null, temporaryAllocatedHighWaterBytes: 16384, temporaryMemoryBacked: true,
    gitWindowFileBytes: 2097152, gitWindowFilePeakBytes: 67108864,
    budget: {
      limitBytes: 83886080,
      current: {
        usedBytes: 8192, reservedBytes: 4096, pinnedBytes: 2048, sequence: 7,
        byClass: { privatePayload: { usedBytes: 4096 } },
      },
    },
  });
});
