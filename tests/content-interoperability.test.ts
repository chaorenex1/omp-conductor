import { expect, test } from 'bun:test';
import { strict as assert } from 'node:assert';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileMode } from '../src/baseline/baseline-files.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { initializeContentObjects, readContent, registerLooseContent, verifyContent, withContentReader, writeContent } from '../src/storage/content-objects.ts';
import { mountWorkspace, workspaceBackend } from '../src/workspace/workspace.ts';
import { posixP2, rejectedOperation, waitForReleasedWriters } from './p2-recovery-fixture.ts';
import { catalogCheckpoint, compareRange, contentBaseline, contentBoundary, contentBytes, contentCatalog, contentDigest,
  contentFixture, contentRow, contentWalBytes, looseContentPath } from './content-interoperability-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' ||
  !(posixP2 || (process.platform === 'win32' && process.arch === 'x64')));

function assertCatalogObject(root: string, digest: string, bytes: Buffer, kind: 0 | 1) {
  using db = contentCatalog(root);
  const row = contentRow(db, digest);
  assert(row);
  const { id, ...metadata } = row;
  expect(id).toBeGreaterThan(0);
  expect(metadata).toEqual({ digest, size: bytes.length, kind, bodyType: kind === 1 ? 'blob' : 'null', bodySize: kind === 1 ? bytes.length : null });
  const loose = looseContentPath(root, digest);
  if (kind === 0) assert(readFileSync(loose).equals(bytes), `wrong loose bytes: ${digest}`);
  else {
    expect(existsSync(loose)).toBe(false);
    const { body } = db.query<{ body: Uint8Array }, [string]>('SELECT body FROM content_objects WHERE digest = ?').get(digest)!;
    assert(bytes.equals(body), `wrong SQL BLOB bytes: ${digest}`);
  }
}

function sizes() {
  const largeMiB = Number(process.env.OMP_CONDUCTOR_CONTENT_LARGE_MIB ?? '2');
  assert(Number.isInteger(largeMiB) && largeMiB >= 1 && largeMiB <= 64, 'OMP_CONDUCTOR_CONTENT_LARGE_MIB must be 1–64');
  return [0, contentBoundary - 1, contentBoundary, contentBoundary + 1, largeMiB * 1024 * 1024 + 31];
}

test('independent SQL verifies the catalog columns, uniqueness, CHECK and WAL mode', () => {
  using fixture = contentFixture();
  initializeContentObjects(fixture.root);
  using db = contentCatalog(fixture.root);
  expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 1 });
  expect(() => db.query('SELECT kind FROM content_objects').get()).toThrow(/no such column/i);
  const columns = db.query('SELECT name, type, "notnull" AS required, pk FROM pragma_table_info(\'content_objects\') ORDER BY cid');
  expect(columns.all()).toEqual([
    { name: 'id', type: 'INTEGER', required: 0, pk: 1 },
    { name: 'digest', type: 'TEXT', required: 1, pk: 0 },
    { name: 'size', type: 'INTEGER', required: 1, pk: 0 },
    { name: 'full_kind', type: 'INTEGER', required: 1, pk: 0 },
    { name: 'body', type: 'BLOB', required: 0, pk: 0 },
  ]);
  const validBlob = contentDigest(Buffer.alloc(0));
  const validLoose = contentDigest(Buffer.from('no SQL body'));
  db.query('INSERT INTO content_objects(digest,size,full_kind,body) VALUES (?,0,1,zeroblob(0)), (?,11,0,NULL)').run(validBlob, validLoose);
  expect(contentRow(db, validBlob)).toMatchObject({ size: 0, kind: 1, bodyType: 'blob', bodySize: 0 });
  expect(contentRow(db, validLoose)).toMatchObject({ size: 11, kind: 0, bodyType: 'null', bodySize: null });
  const insert = db.query('INSERT INTO content_objects(digest,size,full_kind,body) VALUES (?,?,?,?)');
  expect(() => insert.run(validBlob, 0, 1, Buffer.alloc(0))).toThrow(/UNIQUE/i);
  const invalid = contentDigest(Buffer.from('invalid row'));
  for (const [size, kind, body] of [
    [-1, 0, null], [0, 2, null], [0, 0, new Uint8Array()], [0, 1, null], [1, 1, new Uint8Array()], [1, 1, 'x'],
  ] as const) expect(() => insert.run(invalid, size, kind, body)).toThrow(/CHECK/i);
  expect(contentRow(db, invalid)).toBeNull();
  const sourceColumns = db.query(`SELECT name, type, "notnull" AS required, pk
    FROM pragma_table_info('git_blob_sources') ORDER BY cid`).all();
  expect(sourceColumns).toEqual([
    { name: 'digest', type: 'TEXT', required: 1, pk: 1 },
    { name: 'size', type: 'INTEGER', required: 1, pk: 0 },
    ...['oid', 'object_format', 'common_dir', 'common_identity', 'verification'].map(name => ({ name, type: 'TEXT', required: 1, pk: 0 })),
  ]);
});

test('actual SQLITE_FULL rolls back the production BLOB batch and allows subsequent writes', async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'content-interoperability-full.ts')], {
    stdout: 'pipe', stderr: 'pipe', windowsHide: true, signal: AbortSignal.timeout(10_000),
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(exit, 0, `catalog quota fixture exited ${exit}\n${stdout}${stderr}`);
  expect(JSON.parse(stdout)).toMatchObject({ code: 'SQLITE_FULL', rollback: true, recovered: true });
}, 12_000);

live('Bun objects reach native ranges and native checkpoints reach Bun across the BLOB boundary', async () => {
  using fixture = contentFixture();
  const { root } = fixture;
  const input = new Map(sizes().map((size, i) => [`nested/base-${size}`, contentBytes(size, 920 + i)]));
  const baseline = contentBaseline(root, input);
  const workspace = await mountWorkspace(baseline, 1);
  try {
    assert.equal((await workspace.status()).backend, workspaceBackend);
    const native = await workspace.openView('native-writer', 1);
    const observer = await workspace.openView('independent-reader', 1);
    for (const [name, expected] of input) {
      const digest = contentDigest(expected);
      expect(baseline.entries.find(row => row.path === name)).toMatchObject({ object: digest, size: expected.length });
      assertCatalogObject(root, digest, expected, expected.length <= contentBoundary ? 1 : 0);
      const path = join(native.cwd, name);
      const fd = openSync(path, 'r');
      try {
        for (const [offset, length] of [
          [0, 0], [0, 23], [4_093, 31], [8_190, 41], [65_531, 37],
          [Math.max(0, expected.length - 7), 31], [expected.length, 19], [expected.length + 13, 19],
        ] as const) compareRange(fd, expected, offset, length);
      } finally { closeSync(fd); }
      assert(readFileSync(path).equals(expected), `Bun -> native full bytes: ${name}`);
    }
    expect(baseline.entries.find(row => row.path === 'nested')).toMatchObject({ object: null });
    using catalog = contentCatalog(root);
    const count = () => catalog.query<{ n: number }, []>('SELECT count(*) AS n FROM content_objects').get()!.n;
    expect(count()).toBe(input.size); // directory entries must not create objects

    const output = new Map(sizes().map((size, i) => [`native-${size}`, contentBytes(size, 940 + i)]));
    for (const [name, bytes] of output) writeFileSync(join(native.cwd, name), bytes);
    const fullEditPath = `nested/base-${contentBoundary}`;
    const deltaEditPath = `nested/base-${contentBoundary + 1}`;
    for (const [path, seed] of [[fullEditPath, 948], [deltaEditPath, 950]] as const) {
      const edited = Buffer.from(input.get(path)!);
      const patch = contentBytes(37, seed);
      const fd = openSync(join(native.cwd, path), 'r+');
      try { assert.equal(writeSync(fd, patch, 0, patch.length, 4093), patch.length); }
      finally { closeSync(fd); }
      patch.copy(edited, 4093);
      output.set(path, edited);
    }

    // Stage the native draft before Bun wins the CAS insert. FUSE may seal
    // the draft on close; other backends can wait until the checkpoint.
    const shared = contentBytes(contentBoundary - 17, 949);
    const sharedId = contentDigest(shared);
    output.set('shared-native', shared);
    const sharedFd = openSync(join(native.cwd, 'shared-native'), 'w');
    let winnerId: number;
    try {
      writeFileSync(sharedFd, shared);
      expect(contentRow(catalog, sharedId)).toBeNull();
      expect(writeContent(root, shared)).toBe(sharedId);
      const winner = contentRow(catalog, sharedId);
      assert(winner);
      winnerId = winner.id;
    } finally { closeSync(sharedFd); }
    await waitForReleasedWriters(workspace, 'native-writer');
    const saved = await workspace.checkpoint('native-writer');
    expect(contentRow(catalog, sharedId)?.id).toBe(winnerId);
    expect(saved.changes.map(row => row.path).sort()).toEqual([...output.keys()].sort());
    expect(count()).toBe(input.size + output.size - 1); // The empty digest was reused; D1 added its fragment instead of a full target.
    const frozen = await workspace.snapshotRoot!('frozen-content', saved.changes);
    for (const [name, bytes] of output) {
      const digest = contentDigest(bytes);
      expect(saved.changes.find(row => row.path === name)).toMatchObject({ object: digest, size: bytes.length });
      if (name === deltaEditPath) {
        const original = input.get(name)!;
        const delta = catalog.query<{ base: string; baseKind: number; visible: number; rangeBytes: number }, [string]>(`
          SELECT base_digest AS base, base_kind AS baseKind, visible, length(ranges) AS rangeBytes
          FROM content_deltas WHERE digest = ?`).get(digest);
        expect(delta).toEqual({ base: contentDigest(original), baseKind: 0, visible: original.length, rangeBytes: 49 });
        expect(contentRow(catalog, digest)).toBeNull();
        expect(existsSync(looseContentPath(root, digest))).toBeFalse();
        withContentReader(root, reader => {
          expect(reader.readRange(digest, bytes.length, 4089, 49)).toEqual(bytes.subarray(4089, 4138));
        });
      } else {
        assertCatalogObject(root, digest, bytes, bytes.length <= contentBoundary ? 1 : 0);
      }
      assert(readContent(root, digest, bytes.length).equals(bytes), `native -> Bun bytes: ${name}`);
      assert(readFileSync(join(frozen.cwd, name)).equals(bytes), `native snapshot bytes: ${name}`);
      const original = input.get(name);
      for (const path of [join(observer.cwd, name), join(root, name)]) {
        if (original) assert(readFileSync(path).equals(original), `checkpoint changed its original: ${path}`);
        else expect(existsSync(path)).toBe(false);
      }
    }
  } finally { await workspace.close(); }
}, 30_000);

live('native and Bun read repacked Git sources without writing CAS equivalents', async () => {
  using fixture = contentFixture();
  const { root } = fixture;
  const inputs = new Map(sizes().map((size, i) => [`git-source-${size}.bin`, contentBytes(size, 811 + i)]));
  const baseline = contentBaseline(root, inputs, 'git');
  git(root, ['repack', '-ad']).check();
  git(root, ['prune-packed']).check();
  const workspace = await mountWorkspace(baseline, 1);
  try {
    const view = await workspace.openView('git-source-reader', 1);
    using db = contentCatalog(root);
    for (const [path, bytes] of inputs) {
      const digest = contentDigest(bytes);
      const fd = openSync(join(view.cwd, path), 'r');
      try {
        for (const offset of [0, 4_093, 65_531, Math.max(0, bytes.length - 7), bytes.length]) {
          compareRange(fd, bytes, offset, 37);
        }
      } finally { closeSync(fd); }
      expect(readFileSync(join(view.cwd, path)).equals(bytes)).toBeTrue();
      expect(readContent(root, digest, bytes.length).equals(bytes)).toBeTrue();
      expect(contentRow(db, digest)).toBeNull();
      expect(existsSync(looseContentPath(root, digest))).toBeFalse();
    }
  } finally { await workspace.close(); }
}, 15_000);

live('native snapshot verification and Bun refuse incorrect authoritative locations without probing valid decoys', async () => {
  using fixture = contentFixture();
  const { root } = fixture;
  const anchor = Buffer.from('untouched healthy mounted content');
  const baseline = contentBaseline(root, new Map([['anchor', anchor]]));
  using catalog = contentCatalog(root);
  const legacy = contentBytes(22, 527);
  const legacyId = contentDigest(legacy);
  mkdirSync(join(root, '.omp', 'conductor', 'objects'), { recursive: true });
  writeFileSync(looseContentPath(root, legacyId), legacy);
  registerLooseContent(root, legacyId, legacy.length);
  assertCatalogObject(root, legacyId, legacy, 0);
  const workspace = await mountWorkspace(baseline, 1);
  try {
    const legacyView = await workspace.snapshotRoot!('legacy-loose', [{ path: 'legacy', object: legacyId, size: legacy.length, mode: fileMode }]);
    assert(readFileSync(join(legacyView.cwd, 'legacy')).equals(legacy));
    const broken = [
      { label: 'uncatalogued-loose', size: 211, damage: (digest: string) => catalog.query('DELETE FROM content_objects WHERE digest = ?').run(digest) },
      { label: 'truncated-blob', size: 4_237, damage: (digest: string) => {
        catalog.exec('PRAGMA ignore_check_constraints=ON');
        try { catalog.query('UPDATE content_objects SET body=substr(body,1,size-1) WHERE digest = ?').run(digest); }
        finally { catalog.exec('PRAGMA ignore_check_constraints=OFF'); }
      } },
      { label: 'altered-blob', size: 4_239, damage: (digest: string) => catalog.query('UPDATE content_objects SET body=zeroblob(size) WHERE digest = ?').run(digest) },
      { label: 'missing-loose', size: contentBoundary + 1, damage: (digest: string) => {
        // The valid bytes are elsewhere, not at the location authorized by the catalog.
        renameSync(looseContentPath(root, digest), join(root, '.omp', 'conductor', `${digest}.decoy`));
      } },
      { label: 'truncated-loose', size: contentBoundary + 3, damage: (digest: string, size: number) => truncateSync(looseContentPath(root, digest), size - 1) },
    ];
    const healthy = await workspace.openView('healthy', 1);
    for (const [i, { label, size, damage }] of broken.entries()) {
      const bytes = contentBytes(size, 530 + i);
      const digest = contentDigest(bytes);
      expect(writeContent(root, bytes)).toBe(digest);
      if (size <= contentBoundary) writeFileSync(looseContentPath(root, digest), bytes);
      damage(digest, size);
      expect(() => readContent(root, digest, size)).toThrow();
      expect(() => verifyContent(root, digest, size)).toThrow();
      const refused = await rejectedOperation(workspace.snapshotRoot!(label, [{ path: 'broken', object: digest, size, mode: fileMode }]));
      expect(refused).toMatchObject({ code: 'CHECKPOINT_CORRUPT' });
      expect(await rejectedOperation(workspace.snapshotStatus!(label))).toMatchObject({ code: 'NOT_FOUND' });
      if (size <= contentBoundary) assert(readFileSync(looseContentPath(root, digest)).equals(bytes), 'valid decoy was modified');
    }
    assert(readFileSync(join(healthy.cwd, 'anchor')).equals(anchor));
  } finally { await workspace.close(); }
}, 20_000);

live('an SQL reader pins object WAL but a still-open native file does not prevent truncation', async () => {
  using fixture = contentFixture();
  const { root } = fixture;
  const opened = contentBytes(contentBoundary, 151);
  const cold = contentBytes(contentBoundary - 1, 152);
  const baseline = contentBaseline(root, new Map([['opened', opened], ['cold', cold]]));
  const workspace = await mountWorkspace(baseline, 1);
  try {
    const view = await workspace.openView('wal-reader', 1);
    using checkpoint = contentCatalog(root);
    using active = contentCatalog(root);
    checkpoint.exec('PRAGMA busy_timeout=0');
    expect(catalogCheckpoint(checkpoint, 'TRUNCATE')).toEqual({ busy: 0, log: 0, checkpointed: 0 });
    const fd = openSync(join(view.cwd, 'opened'), 'r');
    try {
      compareRange(fd, opened, 4_093, 37);
      active.exec('BEGIN');
      try {
        expect(contentRow(active, contentDigest(opened))).toMatchObject({ size: opened.length });
        for (let seed = 321; seed <= 324; seed++) writeContent(root, contentBytes(55_123, seed));
        expect(contentWalBytes(root)).toBeGreaterThan(0);
        const blocked = catalogCheckpoint(checkpoint, 'PASSIVE');
        expect(blocked.log).toBeGreaterThan(blocked.checkpointed);
        expect(catalogCheckpoint(checkpoint, 'TRUNCATE').busy).toBe(1);
        compareRange(fd, opened, 8_189, 57);
      } finally { active.exec('ROLLBACK'); }
      expect(catalogCheckpoint(checkpoint, 'TRUNCATE')).toEqual({ busy: 0, log: 0, checkpointed: 0 });
      expect(contentWalBytes(root)).toBe(0);
      compareRange(fd, opened, opened.length - 13, 37);
      assert(readFileSync(join(view.cwd, 'cold')).equals(cold), 'cold native read after WAL truncation');
      const added = contentBytes(77_777, 325);
      const addedDigest = writeContent(root, added);
      const snapshot = await workspace.snapshotRoot!('after-truncate', [{ path: 'new', object: addedDigest, size: added.length, mode: fileMode }]);
      assert(readFileSync(join(snapshot.cwd, 'new')).equals(added), 'new catalog writes must reach the existing native mount');
    } finally { closeSync(fd); }
  } finally { await workspace.close(); }
}, 20_000);
