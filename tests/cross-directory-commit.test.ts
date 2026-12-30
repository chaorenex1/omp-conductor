import { expect, test } from 'bun:test';
import type { AgentToolResult } from '@oh-my-pi/pi-agent-core';
import { ChangeJournal } from '@oh-my-pi/pi-coding-agent/commit/selective/journal';
import { createCommitPrelude } from '@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { cfgCommitEnabled } from '@oh-my-pi/pi-coding-agent/tools/settings';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { deliverTeam } from '../src/publication/team-delivery.ts';
import { saveBranch } from '../src/workspace/branch-state.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { deliveryRepository, deliveryTeam, type DeliveryTeam } from './fixtures/team-delivery.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || !['win32', 'linux', 'darwin'].includes(process.platform));
const actor = 'GitProofCoordinator';
const bytes = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const text = ({ content }: AgentToolResult<unknown>) => {
  const first = content[0];
  if (first?.type !== 'text') throw new Error('Expected textual output from the native commit prelude');
  return first.text;
};

type MountedCommit = {
  head: string | null;
  index: () => Buffer;
  invoke: (params: Record<string, unknown>) => Promise<AgentToolResult<unknown>>;
  deliver: (path: string, after: string) => Promise<void>;
};

async function withMountedCommit(root: string, run: (mainline: MountedCommit) => Promise<void>) {
  let team: DeliveryTeam | undefined;
  let mount: Workspace | undefined;
  try {
    const { store, lease, baseline } = team = deliveryTeam(root, actor);
    const provider = mount = await mountWorkspace(baseline, lease.runEpoch, {
      instance: crypto.randomUUID(), teamId: lease.goalId, onSpawn() {},
    });
    const { cwd } = await recoverGroup(store, provider, 'main');
    expect(cwd).not.toBe(root);
    const artifacts = join(baseline.repository.gitDir, 'fixture-session');
    const journal = ChangeJournal.at(artifacts);
    const settings = Settings.isolated();
    cfgCommitEnabled.override(settings, true);
    const session = { cwd, settings, hasUI: false, getSessionFile: () => null, getSessionSpawns: () => null,
      getAgentId: () => actor, getArtifactsDir: () => artifacts };
    const prelude = createCommitPrelude(session);
    await run({
      head: baseline.head,
      index: () => readFileSync(baseline.repository.indexPath),
      invoke: (params: Record<string, unknown>) => prelude.invoke(params, { session, toolCallId: `fixture-${params.action}` }),
      deliver: async (path: string, after: string) => {
        const file = join(cwd, path);
        const before = bytes(cwd, path);
        writeFileSync(file, after);
        journal.recordChange({ agent: actor, tool: 'write', path: file, before, after });
        expect(await saveBranch(store, provider, lease, 'main', actor, [path], `save-${path}`))
          .toMatchObject({ state: 'saved', paths: [path] });
        expect(await deliverTeam(store, lease, [path], `deliver-${path}`))
          .toMatchObject({ state: 'delivered', written: [path], remaining: [] });
      },
    });
  } finally {
    try { await mount?.close(); }
    finally {
      team?.store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
}

function fixtureRepository(files: Record<string, string>, stage: Record<string, string>, work: Record<string, string>) {
  return deliveryRepository({ '.gitignore': '/.omp/\n', ...files }, root => {
    for (const [key, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'],
      ['core.autocrlf', 'false'], ['commit.gpgsign', 'false'], ['core.hooksPath', '.git/empty-hooks']]) {
      git(root, ['config', key, value]).check();
    }
    for (const [path, value] of Object.entries(stage)) writeFileSync(join(root, path), value);
    git(root, ['add', '--', ...Object.keys(stage)]).check();
    for (const [path, value] of Object.entries(work)) writeFileSync(join(root, path), value);
  });
}

live('native cross-directory commit selects only the delivered unit in a mixed file', async () => {
  const mixed = 'mixed.txt';
  const gap = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const document = (stage = 'base', team = 'base', work = 'base') =>
    [`stage=${stage}`, ...gap.map(line => `first-${line}`), `team=${team}`, ...gap.map(line => `last-${line}`), `work=${work}`, ''].join('\n');
  const root = fixtureRepository({ [mixed]: document(), 'staged.txt': 'old staged\n', 'work.txt': 'old work\n' },
    { [mixed]: document('private'), 'staged.txt': 'unrelated staged\n' },
    { [mixed]: document('private', 'base', 'private'), 'work.txt': 'unrelated unstaged\n', 'local.txt': 'untracked\n' });
  await withMountedCommit(root, async mainline => {
    const startIndex = mainline.index();
    const staged = git(root, ['ls-files', '--stage', '--', 'staged.txt']).check();
    const unstaged = git(root, ['diff', '--', 'work.txt']).check();
    const untracked = git(root, ['ls-files', '--others', '--exclude-standard']).check();
    const ref = git(root, ['symbolic-ref', 'HEAD']).text();
    await mainline.deliver(mixed, document('private', 'delivered', 'private'));
    expect(mainline.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
    expect(mainline.index()).toEqual(startIndex);
    expect(bytes(root, mixed)).toBe(document('private', 'delivered', 'private'));

    const { invoke } = mainline;
    const opened = await invoke({ action: 'draft', repo: root });
    const { id: draft } = opened.details as { id: string };
    expect(text(opened)).toContain('Unrecorded:');
    expect(text(await invoke({ action: 'diff', draft }))).toBe('Nothing selected.');
    const shown = text(await invoke({ action: 'show', draft, path: mixed }));
    expect(shown).toContain('+stage=private');
    expect(shown).toContain('+work=private');
    const unit = /^  (\d+[a-z]+) · unrecorded\n    -team=base\n    \+team=delivered$/m.exec(shown)?.[1];
    expect(unit, shown).toBeDefined();
    await invoke({ action: 'take', draft, path: mixed, units: [unit!] });
    const preview = text(await invoke({ action: 'diff', draft }));
    expect(preview).toContain('+team=delivered');
    expect(preview).not.toContain('private');

    const { details } = await invoke({ action: 'commit', draft, subject: 'Deliver the approved unit' });
    const head = git(root, ['rev-parse', 'HEAD']).text();
    expect(details).toMatchObject({ receipt: { sha: head, parent: mainline.head, paths: [mixed] } });
    expect(git(root, ['rev-list', '--parents', '-1', 'HEAD']).text()).toBe(`${head} ${mainline.head}`);
    expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe(ref);
    expect(git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).text()).toBe(mixed);
    expect(git(root, ['show', `HEAD:${mixed}`]).check().toString('utf8')).toBe(document('base', 'delivered'));
    expect(git(root, ['show', `:${mixed}`]).check().toString('utf8')).toBe(document('private', 'delivered'));
    expect(bytes(root, mixed)).toBe(document('private', 'delivered', 'private'));
    expect(git(root, ['ls-files', '--stage', '--', 'staged.txt']).check()).toEqual(staged);
    expect(git(root, ['diff', '--', 'work.txt']).check()).toEqual(unstaged);
    expect(git(root, ['ls-files', '--others', '--exclude-standard']).check()).toEqual(untracked);
    expect(bytes(root, 'local.txt')).toBe('untracked\n');
  });
}, 30_000);

live('native cross-directory selection leaves net-zero and inseparable work uncommitted', async () => {
  const path = 'combined.txt';
  const root = fixtureRepository({ [path]: 'team=old; user=old\n', 'staged.txt': 'on HEAD\n' },
    { 'staged.txt': 'staged only\n' }, { 'staged.txt': 'on HEAD\n' });
  await withMountedCommit(root, async mainline => {
    const before = mainline.index();
    const { invoke } = mainline;
    const empty = (await invoke({ action: 'draft', repo: root })).details as { id: string };
    await expect(invoke({ action: 'commit', draft: empty.id, subject: 'No worktree change' }))
      .rejects.toThrow(/Nothing to commit: .* has no changes against HEAD/);
    expect(mainline.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
    expect(mainline.index()).toEqual(before);

    writeFileSync(join(root, path), 'team=old; user=private\n');
    await mainline.deliver(path, 'team=delivered; user=old\n');
    expect(bytes(root, path)).toBe('team=delivered; user=private\n');
    const { id: draft } = (await invoke({ action: 'draft', repo: root })).details as { id: string };
    await invoke({ action: 'take', draft, path, grep: 'team=delivered' });
    expect(text(await invoke({ action: 'diff', draft }))).toContain('+team=delivered; user=private');
    // A matching line selects the whole unit, so do not commit this preview.
    await invoke({ action: 'drop', draft, path });
    await expect(invoke({ action: 'commit', draft, subject: 'Only the team portion' }))
      .rejects.toThrow(/Nothing selected/);
    expect(mainline.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
    expect(mainline.index()).toEqual(before);
    expect(bytes(root, path)).toBe('team=delivered; user=private\n');
  });
}, 30_000);
