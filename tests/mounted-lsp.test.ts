import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directoryIdentity } from '../src/baseline/baseline-git.ts';
import { bindMountedLanguageDrain, mountedLanguageDisposer, retainMountedLanguageSession } from '../src/host/mounted-lsp.ts';

test('a mounted language root drains only after the last local session and can be readmitted after disposal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-lsp-'));
  try {
    const alpha = join(root, 'alpha'), beta = join(root, 'beta');
    for (const cwd of [alpha, beta]) mkdirSync(cwd);
    const binding = (cwd: string, rootIdentity: string) => ({ cwd, epoch: 1, generation: 1, rootIdentity, diskIdentity: directoryIdentity(cwd) });
    const group = binding(alpha, 'instance:alpha');
    const observed: string[] = [];
    const gate = Promise.withResolvers<void>();
    bindMountedLanguageDrain(async cwd => {
      observed.push(cwd);
      if (cwd === alpha) await gate.promise;
    });
    const first = await retainMountedLanguageSession('Expert', group);
    const peer = await retainMountedLanguageSession('Peer', group);
    const other = await retainMountedLanguageSession('Other', binding(beta, 'other:beta'));
    expect(mountedLanguageDisposer('Main')).toBeUndefined();
    mountedLanguageDisposer('Expert')!.detach();
    const successor = await retainMountedLanguageSession('Expert', group);
    await first();
    expect(mountedLanguageDisposer('Expert')?.release).toBe(successor);
    expect(observed).toEqual([]);
    await successor();
    expect(observed).toEqual([]);
    const joining = retainMountedLanguageSession('Joining', group);
    const retiringPeer = peer();
    const joined = await joining;
    expect(observed).toEqual([]);
    await retiringPeer;
    const disposal = joined();
    const revival = retainMountedLanguageSession('Expert', group).then(release => {
      observed.push('revived');
      return release;
    });
    await other();
    expect(observed).toEqual([alpha, beta]);
    gate.resolve();
    await disposal;
    await (await revival)();
    await first();
    expect(observed).toEqual([alpha, beta, 'revived', alpha]);
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test('an old session cannot stop language servers at a replaced root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-lsp-'));
  try {
    const cwd = join(root, 'mounted');
    mkdirSync(cwd);
    const observed: string[] = [];
    bindMountedLanguageDrain(async path => { observed.push(path); });
    const old = { cwd, rootIdentity: 'old:branch', epoch: 1, generation: 1, diskIdentity: directoryIdentity(cwd) };
    const release = await retainMountedLanguageSession('old-expert', old);
    renameSync(cwd, join(root, 'retired'));
    mkdirSync(cwd);
    const next = { cwd, rootIdentity: 'new:branch', epoch: 2, generation: 2, diskIdentity: directoryIdentity(cwd) };
    await expect(retainMountedLanguageSession('new-expert', next)).rejects.toThrow('different workspace identities');
    await expect(release()).rejects.toThrow('changed mounted root');
    expect(observed).toEqual([]);
    const releaseNext = await retainMountedLanguageSession('new-expert', next);
    await releaseNext();
    expect(observed).toEqual([cwd]);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
