import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pushBranch, saveBranch } from '../src/workspace/branch-state.ts';
import { branchFixture } from './branch-fixture.ts';

const file = 'src/x.txt';

test('a write racing with mainline installation is compared again rather than overwritten', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one');
    f.seed('two');
    const expertText = initial.replace('left=0', 'left=1');
    f.edit('one', file, expertText);
    f.edit('one', 'notes.txt', 'also in the proposed commit');
    const saved = await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'save');

    const racingText = initial.replace('left=0', 'left=2');
    const install = workspace.switchView!;
    workspace.switchView = (group, ...args) => {
      workspace.switchView = install;
      f.edit(group, file, racingText);
      return install(group, ...args);
    };
    const result = await pushBranch(store, workspace, lease, 'one', 'submit');
    expect(result).toMatchObject({ state: 'conflict', paths: [file], conflicts: [
      { content: { base: { text: initial }, ours: { text: expertText }, theirs: { text: racingText } } },
    ] });
    expect(f.working('main', file)).toBe(racingText);
    expect(f.committed('main', file)).toBe(initial);
    expect(f.working('main', 'notes.txt')).toBe(initial);
    expect(f.working('two', file)).toBe(initial);
    expect(f.committed('one', file)).toBe(expertText);
    expect(f.committed('one', 'notes.txt')).toBe('also in the proposed commit');
    expect(store.view().groups!.find(group => group.groupId === 'one')!.head).toBe(saved.head);
    expect(readFileSync(join(f.root, file), 'utf8')).toBe(initial);
  } finally { f.close(); }
});
