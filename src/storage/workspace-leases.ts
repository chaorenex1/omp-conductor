import { closeSync, fstatSync, type BigIntStats } from 'node:fs';
import { join, parse } from 'node:path';
import { directoryIdentity, identity, stat } from '../baseline/baseline-git.ts';
import { PosixWorktree } from '../publication/posix-worktree.ts';
import { NtfsHandles } from '../publication/protected-ntfs.ts';

export function workspaceArtifactStamp(info: BigIntStats): string {
  return `${identity(info)}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function ntfsControlDirectory(nt: NtfsHandles, root: string, directory: string, rootIdentity: string) {
  const drive = parse(root).root;
  let parent = nt.drive(drive);
  for (const part of root.slice(drive.length).split('\\').filter(Boolean)) parent = nt.child(parent, part, part, true, 'read', false);
  if (parent.identity !== rootIdentity) throw new Error('Workspace root identity changed.');
  const omp = nt.child(parent, '.omp', '.omp', true, 'content-directory');
  return nt.child(omp, 'conductor', directory, true, 'content-directory');
}

export function checkpointDirectory(nt: NtfsHandles, root: string, directory: string, rootIdentity: string) {
  const control = ntfsControlDirectory(nt, root, directory, rootIdentity);
  return nt.child(control, 'checkpoints', join(directory, 'checkpoints'), true, 'content-directory');
}

export function assertNativeLeaseStopped(root: string, directory: string, name: string, journal: boolean): void {
  const parent = journal ? join(directory, 'checkpoints') : directory;
  const path = join(parent, name);
  const folder = stat(parent);
  if (!folder) return;
  if (!folder.isDirectory()) throw new Error('Unsafe native lease directory.');
  const lease = stat(path);
  if (!lease) return;
  if (!lease.isFile() || !lease.ino || lease.nlink !== 1n || lease.size !== 0n) throw new Error('Invalid native journal lease.');
  try {
    if (process.platform === 'win32') {
      const handles = new NtfsHandles();
      try {
        const rootIdentity = directoryIdentity(root);
        const dir = journal ? checkpointDirectory(handles, root, directory, rootIdentity) : ntfsControlDirectory(handles, root, directory, rootIdentity);
        const file = handles.child(dir, name, path, false, 'read');
        if (file.identity !== identity(lease) || handles.check(file, false) !== 0n) throw new Error('Replaced native journal lease.');
      } finally { handles.close(); }
    } else {
      const dir = new PosixWorktree(parent);
      try {
        const fd = dir.child(dir.rootFd, name, 'update');
        if (fd === undefined) throw new Error('Missing native journal lease.');
        try {
          if (workspaceArtifactStamp(fstatSync(fd, { bigint: true })) !== workspaceArtifactStamp(lease)) throw new Error('Replaced native journal lease.');
          dir.serialize(fd);
        } finally { closeSync(fd); }
      } finally { dir.close(); }
    }
  } catch (cause) { throw new Error(`Cannot prove that the native ${journal ? 'journal' : 'provider'} lease ${name} is unowned.`, { cause }); }
}
