import type { FileDelta, Fragment } from '../collaboration/contribution-replay.ts';
import { externalFiles, type ExternalInput } from './external-input.ts';

/** A verified external delta supplies coordinates to the merge, never a team author or selectable draft. */
export function inputFragment(revision: string, files: FileDelta[]): Fragment {
  return { id: revision, callId: revision, revision: 1, seq: 0, status: 'unknown', files,
    attemptId: null, ticketId: null, member: null, specRev: null, prerequisites: [] };
}

export function externalLineage(input: ExternalInput): Fragment[] {
  const files = externalFiles(input);
  const team = input.recovery?.fragments ?? input.writeback?.fragments ?? [];
  return files.length ? [...team, inputFragment(input.revision, files)] : [...team];
}
