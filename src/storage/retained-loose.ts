import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { blobLimit } from './content-object-files.ts';

export type RetainedGitFormat = 'sha1' | 'sha256';
export const retainedGitOid = (format: RetainedGitFormat, oid: string): boolean =>
  oid.length === (format === 'sha1' ? 40 : 64) && /^[0-9a-f]+$/.test(oid);

type DecodedLooseBlob = { bytes: Buffer; digest: string };

export class InvalidRetainedLoose extends Error {}

/** Bound expansion and accept only one complete, canonical Git loose BLOB stream. */
export function decodeRetainedLoose(compressed: Uint8Array, format: RetainedGitFormat, oid: string, size?: number): DecodedLooseBlob {
  let decoded: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    decoded = inflateSync(compressed, { info: true, maxOutputLength: (size ?? blobLimit) + 12 }) as unknown as typeof decoded;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'Z_DATA_ERROR' && code !== 'Z_BUF_ERROR' && code !== 'Z_NEED_DICT' && code !== 'ERR_BUFFER_TOO_LARGE') throw error;
    throw new InvalidRetainedLoose('Invalid compressed Git BLOB stream.', { cause: error });
  }
  const { buffer, engine } = decoded;
  const end = buffer.indexOf(0, 5);
  if (engine.bytesWritten !== compressed.byteLength || end < 6 || end > 11 || buffer.toString('latin1', 0, 5) !== 'blob ') {
    throw new InvalidRetainedLoose('Invalid compressed Git BLOB stream.');
  }
  const bytes = buffer.subarray(end + 1);
  const length = bytes.length;
  if (length > blobLimit || (size !== undefined && size !== length) ||
      buffer.toString('latin1', 5, end) !== String(length) || createHash(format).update(buffer).digest('hex') !== oid) {
    throw new InvalidRetainedLoose('Git BLOB length or object ID does not match its proof.');
  }
  return { bytes, digest: createHash('sha256').update(bytes).digest('hex') };
}
