import { bytes, dispatch, item, stopped, withMain } from './git-baseline.ts';

const [root, name, ...paths] = process.argv.slice(2);
if (!root || !name || !paths.length) throw new Error('Missing disposable mounted recovery fixture arguments.');
await withMain(root, async main => {
  let contents: string[] | undefined;
  let baseline: unknown;
  await dispatch(main, [item(name)], async child => {
    contents = paths.map(path => bytes(child.ctx.cwd, path).toString('base64'));
    baseline = await child.execute('project', { action: 'baseline' });
  })[0]!;
  if (!contents) throw new Error('The mounted recovery turn never ran.');
  const workspace = await stopped(root, name);
  process.stdout.write(`${JSON.stringify({ contents, baseline, teamId: workspace.goalId, head: workspace.head })}\n`);
});
