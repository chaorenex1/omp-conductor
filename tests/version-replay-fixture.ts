import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import type { Tree, TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { withContentReader, withContentWriter } from '../src/storage/content-objects.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';

export const directory = 0o040000;
export const regular = 0o100644;
export const executable = 0o100755;
export const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

export type Image = Map<string, ImageEntry>;
export type ImageEntry = { path: string; mode: number; bytes: Buffer | null; fileId?: string; baseFileId?: string };
export type Change = ImageEntry | { remove: string };
export const dir = (path: string, fileId?: string): ImageEntry => ({ path, mode: directory, bytes: null, fileId });
export const file = (path: string, bytes: string | Buffer, fileId?: string, mode = regular): ImageEntry =>
  ({ path, mode, bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), fileId });
const ordered = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

// The model owns full byte images. It does not use overlays, tombstones, logs, snapshots, or a product digest.
export function editImage(before: Image, ...changes: Change[]): Image {
  const after = new Map(before);
  for (const change of changes) {
    if ('remove' in change) {
      after.delete(change.remove);
      for (const path of after.keys()) if (path.startsWith(`${change.remove}/`)) after.delete(path);
    } else {
      const parent = change.path.lastIndexOf('/');
      if (parent !== -1) assert.equal(after.get(change.path.slice(0, parent))?.mode, directory, change.path);
      assert(after.get(change.path)?.mode !== directory || change.mode === directory, `Remove directory ${change.path} first`);
      after.set(change.path, change);
    }
  }
  return after;
}

const objects = new WeakMap<Buffer, string>();
function contentId(bytes: Buffer): string {
  let digest = objects.get(bytes);
  if (!digest) objects.set(bytes, digest = sha256(bytes));
  return digest;
}

export function entry({ path, mode, bytes, fileId, baseFileId }: ImageEntry): TreeEntry {
  return { path, mode, object: bytes === null ? null : contentId(bytes), size: bytes?.length ?? 0,
    ...(fileId === undefined ? {} : { fileId }), ...(baseFileId === undefined ? {} : { baseFileId }) };
}

export const tree = (image: Image): Tree => new Map([...image].map(([path, value]) => [path, entry(value)]));

export function interruptedAdditions(): ImageEntry[] {
  return [dir('feature'), ...Array.from({ length: 273 }, (_, n) =>
    file(`feature/f-${n.toString().padStart(3, '0')}.txt`, `bytes ${n}\n`))];
}

export function saveBodies(root: string, values: Iterable<ImageEntry>): void {
  withContentWriter(root, (write, flush) => {
    for (const { bytes } of values) if (bytes !== null) write({ bytes, size: bytes.length, object: contentId(bytes) });
    flush();
  });
}

export function assertTree(root: string, actual: Tree, expected: Image, label: string): string {
  assert.equal(actual.size, expected.size, `${label}: path count`);
  const proof = createHash('sha256');
  withContentReader(root, reader => {
    const read = new Map<string, Buffer>();
    for (const model of [...expected.values()].sort(ordered)) {
      const { path, mode, object, size, fileId, baseFileId } = entry(model);
      const got = actual.get(path);
      assert(got, `${label}: missing ${path}`);
      assert.deepEqual([got.path, got.mode, got.object, got.size, got.fileId, got.baseFileId],
        [path, mode, object, size, fileId, baseFileId], `${label}: metadata differs at ${path}`);
      proof.update(JSON.stringify([path, mode, size, fileId ?? null, baseFileId ?? null]));
      if (object !== null) {
        let bytes = read.get(object);
        if (!bytes) read.set(object, bytes = reader.read(object, size));
        assert(bytes.equals(model.bytes!), `${label}: bytes differ at ${path}`);
        proof.update(bytes);
      }
    }
  });
  return proof.digest('hex');
}

export function tempReplay() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omp-version-replay-')));
  return { root, [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

export function seedReplay(root: string, image: Image, capture?: { legacyCapture: true }) {
  for (const { path, bytes } of [...image.values()].sort(ordered)) {
    const name = join(root, path);
    if (bytes === null) mkdirSync(name, { recursive: true });
    else {
      mkdirSync(dirname(name), { recursive: true });
      writeFileSync(name, bytes);
    }
  }
  git(root, ['init', '-b', 'fixture', '--template=']).check();
  git(root, ['-c', 'core.autocrlf=false', 'add', '-f', '--', '.']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Replay fixture']).check();
  const baseline = prepareBaseline(root, capture);
  const store = openWorkspaceStore(root);
  try {
    store.start('Version replay storage proof');
    const lease = store.claimCoordinator('version-replay');
    store.setBaseline(baseline, lease);
    return { baseline, store, lease };
  } catch (error) {
    store.close();
    throw error;
  }
}
