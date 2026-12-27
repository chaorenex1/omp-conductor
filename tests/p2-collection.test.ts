import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { PosixWorktree } from '../src/publication/posix-worktree.ts';
import { collectWorkspaceObjects } from '../src/storage/workspace-collection.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin').each([3, 5, 6] as const)('POSIX collection protects format-%d archives', format => {
  const worktree = mkdtempSync(join(tmpdir(), 'conductor-posix-collection-'));
  let store: WorkspaceStore | undefined;
  try {
    const root = join(worktree, 'project');
    mkdirSync(root);
    writeFileSync(join(root, 'source.txt'), 'archived project data\n');
    git(worktree, ['init', '-b', 'fixture', '--template=']).check();
    git(worktree, ['add', '--', 'project']).check();
    git(worktree, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'initial']).check();
    store = openWorkspaceStore(root, 'local');
    store.start('Closed project');
    const baseline = prepareBaseline(root);
    store.setBaseline(baseline);
    const archive = store;
    const objects = contributionObjects(root);
    const legacyBytes = Buffer.from('evidence referenced only by the migrated archive');
    const legacyObject = objects.write(legacyBytes);
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
    if (format < 6) {
      db.run(`UPDATE goals SET format=?, snapshot=json_set(snapshot,'$.board.freeze',json(?))`,
        [format, JSON.stringify({ id: 'former-freeze', state: 'blocked', evidence: [legacyObject] })]);
      if (format === 3) db.exec(`UPDATE goals SET snapshot=json_set(json_remove(snapshot,'$.board.workspace.realRev'),
        '$.board.workspace.phase','P1','$.board.workspace.p2',json('true'))`);
    }
    const lease = archive.claimCoordinator('ArchiveLead');
    archive.mutate(board => {
      board.closed = true;
    }, lease);
    archive.releaseCoordinator(lease);
    if (format === 6) {
      db.run(`UPDATE goals SET format=6,snapshot=json_set(snapshot,'$.board.supervision',json(?),
        '$.board.executions',json('[{"id":"still-writing","active":{},"history":[]}]'))`,
        [JSON.stringify({ history: [], current: { evidence: [legacyObject] } })]);
      expect(() => collectWorkspaceObjects(archive)).toThrow('all writers');
      db.exec("UPDATE goals SET snapshot=json_remove(snapshot,'$.board.executions')");
    }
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
    db.exec('CREATE TABLE workspace_publication_plans (goal_id TEXT, batch_id TEXT, payload TEXT)');
    db.run('INSERT INTO workspace_publication_plans VALUES (?,?,?)', [lease.goalId, 'outstanding-writeback',
      JSON.stringify({ kind: 'writeback', state: 'applying' })]);
    expect(() => collectWorkspaceObjects(archive)).toThrow('all publication journals');
    db.exec("UPDATE workspace_publication_plans SET payload=json_set(payload,'$.state','aborted')");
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
    expect(readFileSync(join(objectDir, legacyObject))).toEqual(legacyBytes);
    const original = baseline.entries.find(entry => entry.path === 'source.txt')!;
    expect(objects.read(original).toString()).toBe('archived project data\n');
  } finally {
    store?.close();
    rmSync(worktree, { recursive: true, force: true });
  }
});
