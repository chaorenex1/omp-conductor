import type { Fragment } from '../collaboration/contribution-replay.ts';
import { externalFiles, type ExternalInput } from './external-input.ts';

/** A verified external delta supplies coordinates to the merge, never a team author or selectable draft. */
export function externalLineage(input: ExternalInput): Fragment[] {
  const files = externalFiles(input);
  const team = input.recovery?.fragments ?? [];
  if (!files.length) return team;
  return [...team, { id: input.revision, callId: input.revision, revision: 1, seq: 0, status: 'unknown', files,
    attemptId: null, ticketId: null, member: null, specRev: null, prerequisites: [] }];
}
