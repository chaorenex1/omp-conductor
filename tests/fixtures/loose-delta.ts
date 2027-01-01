import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { digest } from '../../src/baseline/baseline-git.ts';
import { writeContent } from '../../src/storage/content-objects.ts';

export function looseDelta(root: string, base: Buffer, offset: number, replacement: Buffer) {
  const baseObject = writeContent(root, base);
  const fragment = writeContent(root, replacement);
  const bytes = Buffer.from(base);
  replacement.copy(bytes, offset);
  const object = digest(bytes);
  const ranges = Buffer.alloc(49);
  ranges[0] = 1;
  ranges.writeBigUInt64LE(BigInt(offset), 1);
  ranges.writeBigUInt64LE(BigInt(replacement.length), 9);
  ranges.write(fragment, 17, 'hex');
  const seal = digest(Buffer.concat([Buffer.from(`D1\n${object}\n${bytes.length}\n0\n${baseObject}\n${base.length}\n${base.length}\n\n\n\n`), ranges]));
  using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
  catalog.run(`INSERT INTO content_deltas
    (digest,size,version,base_kind,base_digest,base_size,visible,git_pin,git_commit,git_oid,ranges,seal)
    VALUES (?,?,1,0,?,?,?,'','','',?,?)`, [object, bytes.length, baseObject, base.length, base.length, ranges, seal]);
  return { bytes, object, fragment };
}
