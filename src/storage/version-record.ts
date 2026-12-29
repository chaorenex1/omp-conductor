import { checkPath, directoryMode, isControl } from '../baseline/baseline-git.ts';
import type { TreeEntry } from '../collaboration/contribution-replay.ts';
import { ContributionError } from '../workspace/contribution-error.ts';

export type PackedEntry = [mode: number, object: string | null, size: number, fileId: string | null, baseFileId: string | null];
export const hashPattern = /^[a-f0-9]{64}$/;
export const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const corrupt = (revision: string, reason: string) => new ContributionError('AUDIT_UNKNOWN', `Version ${revision}: ${reason}.`);

export function checkedPath(path: string): void {
  checkPath(path);
  if (isControl(path) || Buffer.from(path).toString() !== path) throw new Error(`Invalid indexed workspace path ${JSON.stringify(path)}`);
}
export const encode = (entry: TreeEntry | undefined): PackedEntry | null => entry
  ? [entry.mode, entry.object, entry.size, entry.fileId ?? null, entry.baseFileId ?? null] : null;
export function decode(path: string, entry: PackedEntry): TreeEntry {
  const [mode, object, size, fileId, baseFileId] = entry;
  return { path, mode, object, size, ...(fileId !== null && { fileId }), ...(baseFileId !== null && { baseFileId }) };
}
export function validEntry(entry: PackedEntry | null): boolean {
  if (entry === null) return true;
  if (!Array.isArray(entry) || entry.length !== 5) return false;
  const [mode, object, size, id, baseId] = entry;
  return (id === null || typeof id === 'string') && (baseId === null || typeof baseId === 'string') &&
    (mode === directoryMode ? object === null && size === 0 : (mode === 0o100644 || mode === 0o100755) &&
      typeof object === 'string' && hashPattern.test(object) && Number.isSafeInteger(size) && size >= 0);
}
