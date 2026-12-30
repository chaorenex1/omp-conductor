import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { git } from '../src/baseline/baseline-git.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { prepareStartupBaseline, registerProjectTool } from '../src/tools/project.ts';
import { reconcileWorkspace } from '../src/tools/recovery.ts';
import { confirmControlStopped } from '../src/planning/control.ts';
import { openNamedTeam, openWorkspaceStore } from '../src/storage/workspace-store.ts';

function projectTool(authority: Parameters<typeof registerProjectTool>[1]) {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  let tool: Tool;
  let call = 0;
  registerProjectTool({ zod, registerTool(item: Tool) { tool = item; } } as unknown as ExtensionAPI, authority);
  return async (input: unknown) => (await tool.execute(`project-${++call}`, tool.parameters.parse(input),
    undefined, undefined, {} as ExtensionContext)).details;
}

async function fixture(goal: string, exercise: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-no-delivery-'));
  try {
    writeFileSync(join(root, 'source.txt'), goal);
    await exercise(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

for (const stop of [false, true]) {
  test(`goal completion and ${stop ? 'user stop' : 'normal exit'} never freeze work or commit on reopen`, () => fixture('Original\n', async root => {
    const file = join(root, 'source.txt');
    git(root, ['init', '-b', 'feature', '--template=']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    git(root, ['add', '--', 'source.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'Initial']).check();
    const goal = 'Keep the latest working files';
    const store = openNamedTeam(root, 'PreserveWork', goal);
    try {
      const lease = store.claimCoordinator('owner');
      store.mutate(board => { board.hostMainSid = 'main'; board.workspace!.coordinatorMember = 'Lead'; }, lease);
      const owner = { root, store, lease };
      await prepareStartupBaseline(owner);
      const project = projectTool(() => owner);
      const original = await project({ action: 'baseline' });
      writeFileSync(file, 'Staged middle\n');
      git(root, ['add', '--', 'source.txt']).check();
      writeFileSync(file, 'Final worktree\n');
      const untracked = join(root, 'user.txt');
      writeFileSync(untracked, 'User-only change\n');
      const { indexPath } = store.baseline().repository;
      const index = readFileSync(indexPath);
      const head = git(root, ['rev-parse', 'HEAD']).text();
      const checkGit = () => {
        expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
        expect(readFileSync(indexPath)).toEqual(index);
        expect(readFileSync(file, 'utf8')).toBe('Final worktree\n');
        expect(readFileSync(untracked, 'utf8')).toBe('User-only change\n');
      };
      expect(await project({ action: 'baseline' })).toEqual(original);
      await project({ action: 'create', text: goal, source: 'startup' });
      for (const action of ['freeze', 'candidate', 'writeback', 'finish']) await expect(project({ action })).rejects.toThrow();
      await expect(project({ action: 'complete', revision: 1, commit: true })).rejects.toThrow();
      const completed = await project({ action: 'complete', revision: 1 });
      expect(completed).toMatchObject({ state: 'completed', completion: { revision: 1 } });
      expect(await project({ action: 'complete', revision: 1 })).toEqual(completed);
      expect(store.view()).toMatchObject({ closed: false });
      if (stop) {
        submitUserFeedback(store, 'main', 'Stop work without committing', 'stop');
        store.mutate(confirmControlStopped, lease);
      }
      checkGit();
      store.releaseCoordinator(lease);
      const other = openNamedTeam(root, 'InspectWork', 'Inspect unrelated work');
      const unrelated = other.view();
      const reopened = openWorkspaceStore(root, lease.goalId);
      try {
        await reconcileWorkspace(reopened);
        await reconcileWorkspace(reopened);
        expect(reopened.view().goalCompletions).toEqual([expect.objectContaining({ revision: 1 })]);
        expect(reopened.view().freeze).toBeUndefined();
        expect(reopened.view().delivery).toBeUndefined();
        expect(reopened.view().supervision?.final).toBeUndefined();
        expect(other.view()).toEqual(unrelated);
        checkGit();
      } finally { reopened.close(); other.close(); }
    } finally { store.close(); }
  }));
}

test.each([false, true])('startup does not initialize Git or create a first commit (existing .git: %s)', unborn => fixture('Needs Git\n', async root => {
  if (unborn) git(root, ['init', '-b', 'fixture', '--template=']).check();
  const goal = 'Track this project';
  const store = openNamedTeam(root, 'TrackProject', goal);
  try {
    const lease = store.claimCoordinator('owner');
    const owner = { root, store, lease };
    const project = projectTool(() => owner);
    if (unborn) {
      await prepareStartupBaseline(owner);
      expect(await project({ action: 'baseline' })).toMatchObject({ state: 'prepared', head: null, index: null });
    } else {
      await expect(prepareStartupBaseline(owner)).rejects.toThrow(/No Git baseline/);
      expect(await project({ action: 'baseline' })).toMatchObject({ state: 'baseline_unavailable' });
    }
    await expect(project({ action: 'baseline', approval: '0'.repeat(64) })).rejects.toThrow();
    store.releaseCoordinator(lease);
    await reconcileWorkspace(store);
    expect(store.view().workspace?.baselineId).toBe(unborn ? store.baseline().tree : undefined);
    expect(store.view().startupInitialization).toBeUndefined();
    expect(existsSync(join(root, '.git'))).toBe(unborn);
    if (unborn) {
      expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
      expect(existsSync(join(root, '.git', 'index'))).toBe(false);
    }
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('Needs Git\n');
  } finally { store.close(); }
}));
