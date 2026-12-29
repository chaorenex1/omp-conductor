import { expect, test } from 'bun:test';
import { saveBranch, pushBranch } from '../src/workspace/branch-state.ts';
import { branchFixture } from './branch-fixture.ts';

const file = 'src/x.txt';

test('a conflicted push is atomic, replayable, and re-editing the disputed bytes retains new mainline work', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one');
    f.edit('main', file, initial.replace('center=0', 'center=2'));
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main-1');
    f.edit('one', file, initial.replace('center=0', 'center=1'));
    f.edit('one', 'notes.txt', 'independent');
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    const refused = await pushBranch(store, workspace, lease, 'one', 'submit-1');
    expect(refused).toMatchObject({ state: 'conflict', paths: [file], conflicts: [{ scope: 'main', path: file,
      content: { ours: { text: initial.replace('center=0', 'center=1') }, theirs: { text: initial.replace('center=0', 'center=2') } } }] });
    expect(f.working('main', 'notes.txt')).toBe(initial);
    expect(await pushBranch(store, workspace, lease, 'one', 'submit-1')).toEqual(refused);
    f.edit('main', file, initial.replace('center=0', 'center=2').replace('right=0', 'right=9'));
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main-2');
    f.edit('one', file, initial.replace('center=0', 'center=3'));
    await saveBranch(store, workspace, lease, 'one', 'Expert', [file], 'fix');
    const accepted = await pushBranch(store, workspace, lease, 'one', 'submit-2');
    expect(accepted.state).toBe('merged');
    expect(f.committed('main', file)).toBe(initial.replace('center=0', 'center=3').replace('right=0', 'right=9'));
    expect(f.working('main', 'notes.txt')).toBe('independent');
  } finally { f.close(); }
});

test('rewriting a contested span cannot overwrite a fresh mainline edit to that span', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one');
    f.edit('main', file, initial.replace('center=0', 'center=2'));
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main-1');
    f.edit('one', file, initial.replace('center=0', 'center=1'));
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    expect((await pushBranch(store, workspace, lease, 'one', 'submit-1')).state).toBe('conflict');
    f.edit('one', file, initial.replace('center=0', 'center=3'));
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'fix');
    const advanced = initial.replace('center=0', 'center=9');
    f.edit('main', file, advanced);
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main-2');
    expect((await pushBranch(store, workspace, lease, 'one', 'submit-2')).state).toBe('conflict');
    expect(f.committed('main', file)).toBe(advanced);
    expect(f.working('one', file)).toBe(initial.replace('center=0', 'center=3'));
    f.edit('one', file, initial.replace('center=0', 'center=4'));
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'fix-again');
    expect((await pushBranch(store, workspace, lease, 'one', 'submit-3')).state).toBe('merged');
    expect(f.committed('main', file)).toBe(initial.replace('center=0', 'center=4'));
  } finally { f.close(); }
});

test('an overlapping coordinator draft blocks the entire push without being committed', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one');
    const draft = initial.replace('center=0', 'center=2');
    f.edit('main', file, draft);
    f.edit('one', file, initial.replace('center=0', 'center=1'));
    f.edit('one', 'notes.txt', 'independent');
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    const refused = await pushBranch(store, workspace, lease, 'one', 'submit');
    expect(refused).toMatchObject({ state: 'conflict', paths: [file], conflicts: [{ scope: 'draft' }] });
    expect(f.committed('main', file)).toBe(initial);
    expect(f.working('main', file)).toBe(draft);
    expect(f.working('main', 'notes.txt')).toBe(initial);
  } finally { f.close(); }
});
