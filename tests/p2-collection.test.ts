import { expect, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, git } from '../src/baseline-git.ts';
import { prepareBaseline } from '../src/baseline.ts';
import { contributionObjects } from '../src/contribution-replay.ts';
import { PosixWorktree } from '../src/posix-worktree.ts';
import { collectWorkspaceObjects } from '../src/workspace-collection.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/workspace-store.ts';

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('scoped POSIX collection keeps the archive, rejects stale approval and excludes aliases', () => {
  const worktree = mkdtempSync(join(tmpdir(), 'conductor-posix-collection-'));
  const previous = process.env.OMP_CONDUCTOR_P2;
  let store: WorkspaceStore | undefined;
  try {
    const root = join(worktree, 'project');
    mkdirSync(root);
    writeFileSync(join(root, 'source.txt'), 'archived project data\n');
    git(worktree, ['init', '-b', 'fixture', '--template=']).check();
    git(worktree, ['add', '--', 'project']).check();
    git(worktree, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'initial']).check();
    process.env.OMP_CONDUCTOR_P2 = '1';
    store = openWorkspaceStore(root, 'local');
    store.start('Closed project');
    const baseline = prepareBaseline(root);
    store.setBaseline(baseline);
    const archive = store;
    archive.mutate(board => {
      board.closed = true;
      board.delivery = { state: 'no_change', freezeId: 'fixture', key: 'finish', input: { action: 'finish', message: 'Closed project' },
        commit: baseline.head, parent: baseline.head, startingCommit: baseline.head, tree: baseline.headTree.tree,
        targetRef: baseline.targetRef, repository: baseline.repository.worktree, pushed: false };
    });
    const objects = contributionObjects(root);
    const objectDir = join(root, '.omp', 'conductor', 'objects');
    const contents = Buffer.from('disconnected object');
    const orphan = join(objectDir, objects.write(contents));
    const hardlink = join(objectDir, objects.write(Buffer.from('aliased inode')));
    linkSync(hardlink, join(worktree, 'retained-link'));
    const target = join(worktree, 'symlink-target');
    const targetBytes = 'externally owned object';
    writeFileSync(target, targetBytes);
    const symlink = join(objectDir, digest(targetBytes));
    symlinkSync(target, symlink);

    const lock = new PosixWorktree(baseline.repository.worktree);
    try {
      lock.serialize();
      expect(() => collectWorkspaceObjects(archive)).toThrow('Cannot acquire the worktree publication lock');
    } finally { lock.close(); }
    const preview = collectWorkspaceObjects(archive);
    expect(preview).toMatchObject({ candidates: 1, bytes: contents.length });
    writeFileSync(`${orphan}.replacement`, contents);
    renameSync(`${orphan}.replacement`, orphan);
    expect(() => collectWorkspaceObjects(archive, preview.approval)).toThrow('changed');
    expect(readFileSync(orphan)).toEqual(contents);
    const fresh = collectWorkspaceObjects(archive);
    expect(collectWorkspaceObjects(archive, fresh.approval)).toEqual({ collected: 1 });
    expect(existsSync(orphan)).toBe(false);
    expect(readFileSync(hardlink, 'utf8')).toBe('aliased inode');
    expect(readFileSync(symlink, 'utf8')).toBe(targetBytes);
    const original = baseline.entries.find(entry => entry.path === 'source.txt')!;
    expect(objects.read(original).toString()).toBe('archived project data\n');
  } finally {
    store?.close();
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_P2;
    else process.env.OMP_CONDUCTOR_P2 = previous;
    rmSync(worktree, { recursive: true, force: true });
  }
});
