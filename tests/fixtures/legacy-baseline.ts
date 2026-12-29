import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InitializationJournal, InitializationPlan } from '../../src/baseline/baseline-legacy.ts';
import { digest, git, identity, inspectRepository, optionalFile, stat } from '../../src/baseline/baseline-git.ts';
import type { BaseEntry } from '../../src/baseline/baseline.ts';

const subject = 'Initial project baseline';
const message = `${subject}\n\nRecord the approved starting files for this project.\n`;

/** Model a historical approval; the fixture arranges the checked-out Git state separately. */
export function legacyInitializationPlan(root: string, include: BaseEntry[] = []): InitializationPlan {
  const state = inspectRepository(root);
  const index = state.repository && optionalFile(state.repository.indexPath);
  const who = 'Baseline Fixture <fixture@example.invalid>';
  const plan: Omit<InitializationPlan, 'digest'> = {
    kind: state.kind === 'unmanaged' ? 'unmanaged' : 'unborn',
    root: state.root, rootIdentity: state.rootIdentity, gitIdentity: state.repository?.gitIdentity ?? null,
    targetRef: state.targetRef ?? 'refs/heads/main', author: who, committer: who, message,
    index: index ? digest(index) : null, include, exclude: [], blockers: [],
    ignore: { before: null, after: null, append: '', identity: null },
  };
  return { ...plan, digest: digest(JSON.stringify(plan)) };
}

export function writeLegacyInitialization(plan: InitializationPlan, { sealed = false } = {}): InitializationJournal {
  const state = inspectRepository(plan.root);
  const journal: InitializationJournal = { version: 1, plan, gitIdentity: state.repository?.gitIdentity };
  if (sealed) {
    if (state.kind !== 'existing') throw new Error('A sealed fixture requires an existing HEAD.');
    const { indexPath, worktree } = state.repository;
    const index = optionalFile(indexPath);
    if (!index) throw new Error('A sealed fixture requires a Git index.');
    const tree = git(worktree, ['rev-parse', `${state.head}^{tree}`]).text();
    journal.candidate = { head: state.head, tree, index: digest(index), indexIdentity: identity(stat(indexPath)!) };
    journal.postHook = 'done';
    journal.receipt = { plan: plan.digest, targetRef: state.targetRef, head: state.head, tree, subject };
  }
  const directory = join(state.root, '.omp', 'conductor');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'initialization.json'), JSON.stringify(journal));
  return journal;
}
