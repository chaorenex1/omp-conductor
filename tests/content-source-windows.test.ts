import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, directoryIdentity, git } from '../src/baseline/baseline-git.ts';
import { blobLimit, streamLoose, streamLooseAsync, type ContentWindowVisit } from '../src/storage/content-object-files.ts';
import { streamGitBlob, streamGitBlobAsync, type GitBlobSource } from '../src/storage/git-blob-sources.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-source-windows-'));
  const bytes = Buffer.allocUnsafe(5 * blobLimit + 37);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i + (i >>> 8)) % 251;
  return { root, bytes, [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

function selection() {
  const start = blobLimit - 19;
  const bytes = Buffer.alloc(53);
  let next = 0;
  const visit: ContentWindowVisit = (window, offset) => {
    expect(offset).toBe(next);
    expect(window.length).toBeLessThanOrEqual(blobLimit);
    next += window.length;
    const first = Math.max(start, offset), last = Math.min(start + bytes.length, next);
    if (first < last) window.copy(bytes, first - start, first - offset, last - offset);
  };
  return {
    visit,
    verify(expected: Buffer) {
      expect(next).toBe(expected.length);
      expect(bytes.equals(expected.subarray(start, start + bytes.length))).toBeTrue();
    },
  };
}

async function failure(action: () => void | Promise<void>): Promise<Error> {
  try { await action(); }
  catch (error) { if (error instanceof Error) return error; throw error; }
  throw new Error('Source read unexpectedly succeeded.');
}

for (const mode of ['sync', 'async'] as const) {
  const loose = mode === 'sync' ? streamLoose : streamLooseAsync;
  const gitBlob = mode === 'sync' ? streamGitBlob : streamGitBlobAsync;

  test(`${mode} loose windows reject corrupt skipped bytes and a same-byte path replacement`, async () => {
    using f = fixture();
    const path = join(f.root, 'base');
    const id = digest(f.bytes);
    writeFileSync(path, f.bytes);
    const clean = selection();
    await loose(path, id, f.bytes.length, clean.visit);
    clean.verify(f.bytes);

    const corrupt = Buffer.from(f.bytes);
    corrupt[corrupt.length - 1] ^= 0x01;
    writeFileSync(path, corrupt);
    const selected = selection();
    const error = await failure(() => loose(path, id, f.bytes.length, selected.visit));
    expect(error.message).toMatch(/Corrupt Conductor loose object \(digest\)/);
    selected.verify(f.bytes);

    writeFileSync(path, f.bytes);
    const stop = new AbortController();
    const reason = new Error('Cancel from the first borrowed window');
    let windows = 0;
    expect(await failure(() => loose(path, id, f.bytes.length, () => {
      windows++;
      stop.abort(reason);
    }, { signal: stop.signal }))).toBe(reason);
    expect(windows).toBe(1);

    const replacement = selection();
    const changed = await failure(() => loose(path, id, f.bytes.length, (window, offset) => {
      replacement.visit(window, offset);
      if (offset === 0) {
        renameSync(path, join(f.root, 'original'));
        writeFileSync(path, f.bytes);
      }
    }));
    expect(changed.message).toMatch(/Conductor loose object changed during read/);
    replacement.verify(f.bytes);
  });

  test(`${mode} Git windows read one bounded pass and reject corrupt skipped bytes`, async () => {
    using f = fixture();
    const format = mode === 'sync' ? 'sha1' : 'sha256';
    git(f.root, ['init', '--quiet', `--object-format=${format}`, '--template=']).check();
    const common = realpathSync(join(f.root, '.git'));
    const oid = git(f.root, ['hash-object', '-w', '--stdin'], { input: f.bytes }).text();
    const source: GitBlobSource = { oid, digest: digest(f.bytes), size: f.bytes.length,
      object_format: format, common_dir: common, common_identity: directoryIdentity(common) };
    let seen = 0;
    const clean = selection();
    await gitBlob(source, clean.visit, { onBytes: count => { seen += count; } });
    clean.verify(f.bytes);
    expect(seen).toBe(f.bytes.length);

    const corrupt = Buffer.from(f.bytes);
    corrupt[corrupt.length - 1] ^= 0x01;
    // Git's own object ID is valid, but its skipped suffix does not match the Conductor digest.
    const wrong = { ...source, oid: git(f.root, ['hash-object', '-w', '--stdin'], { input: corrupt }).text() };
    const selected = selection();
    const error = await failure(() => gitBlob(wrong, selected.visit));
    expect(error.message).toContain(`Corrupt Git blob ${wrong.oid} for Conductor object ${source.digest}`);
    selected.verify(f.bytes);

    const stop = new AbortController();
    const reason = new Error('Cancel from the first borrowed window');
    let windows = 0;
    expect(await failure(() => gitBlob(source, () => {
      windows++;
      stop.abort(reason);
    }, { signal: stop.signal }))).toBe(reason);
    expect(windows).toBe(1);

    const moved = selection();
    const changed = await failure(() => gitBlob(source, (window, offset) => {
      moved.visit(window, offset);
      if (offset + window.length === source.size) {
        renameSync(join(common, 'objects', oid.slice(0, 2), oid.slice(2)), join(f.root, 'original-blob'));
      }
    }));
    expect(changed.message).toMatch(/The Git object storage changed during read/);
    moved.verify(f.bytes);
  });
}

test('Git windows reject a packed source version changed after its final bytes', () => {
  using f = fixture();
  git(f.root, ['init', '--quiet', '--object-format=sha1', '--template=']).check();
  const common = realpathSync(join(f.root, '.git'));
  const oid = git(f.root, ['hash-object', '-w', '--stdin'], { input: f.bytes }).text();
  const prefix = join(common, 'objects', 'pack', 'pack');
  const pack = git(f.root, ['pack-objects', prefix], { input: `${oid}\n` }).text();
  git(f.root, ['prune-packed']).check();
  const source: GitBlobSource = { oid, digest: digest(f.bytes), size: f.bytes.length,
    object_format: 'sha1', common_dir: common, common_identity: directoryIdentity(common) };
  const selected = selection();
  const changedTime = new Date('2000-01-01T00:00:00Z');
  expect(() => streamGitBlob(source, (window, offset) => {
    selected.visit(window, offset);
    if (offset + window.length === source.size) utimesSync(`${prefix}-${pack}.pack`, changedTime, changedTime);
  })).toThrow(/The Git object storage changed during read/);
  selected.verify(f.bytes);
});
