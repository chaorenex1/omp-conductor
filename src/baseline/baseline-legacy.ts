import { join } from 'node:path';
import { safeControl, type BaseEntry, type Exclusion } from './baseline-files.ts';
import { digest, optionalFile, type RepositoryState } from './baseline-git.ts';

export type InitializationPlan = {
  digest: string;
  kind: 'unborn' | 'unmanaged';
  root: string;
  rootIdentity: string;
  gitIdentity: string | null;
  targetRef: string;
  author: string | null;
  committer: string | null;
  message: string;
  index: string | null;
  include: BaseEntry[];
  exclude: Exclusion[];
  blockers: string[];
  ignore: { before: string | null; after: string | null; append: string; identity: string | null };
};

export type InitializationReceipt = { plan: string; targetRef: string; head: string; tree: string; subject: string };

export type InitializationJournal = {
  version: 1;
  plan: InitializationPlan;
  gitIdentity?: string;
  candidate?: { head: string; tree: string; index: string; indexIdentity: string };
  postHook?: 'started' | 'done';
  receipt?: InitializationReceipt;
};

/** Old stopped attempts can be inspected, but their Git effects are never resumed. */
export function initializationJournal(state: RepositoryState): InitializationJournal | undefined {
  const raw = optionalFile(join(safeControl(state.root, false), 'initialization.json'));
  if (!raw) return;
  const journal = JSON.parse(raw.toString()) as InitializationJournal;
  if (journal.version !== 1 || journal.plan.root !== state.root || journal.plan.rootIdentity !== state.rootIdentity) {
    throw new Error('Git initialization intent does not belong to this working tree');
  }
  const { digest: recorded, ...plan } = journal.plan;
  if (recorded !== digest(JSON.stringify(plan))) throw new Error('Invalid Git initialization approval record');
  return journal;
}
