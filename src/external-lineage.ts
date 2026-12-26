import type { Fragment } from './contribution-replay.ts';
import type { ExternalInput } from './external-input.ts';

/** A verified external delta supplies coordinates to the merge, never a team author or selectable draft. */
export function externalLineage(input: ExternalInput): Fragment {
  return { id: input.revision, callId: input.revision, revision: 1, seq: 0, status: 'unknown', files: input.files,
    attemptId: null, ticketId: null, member: null, specRev: null, prerequisites: [] };
}
