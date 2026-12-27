import { expect, test } from 'bun:test';
import type { WireMessage } from './autonomous-team-evidence.ts';
import { ModelToolHistory } from './autonomous-team-model-history.ts';

const id = 'call-reused-by-provider';
const assistant = (name: string, args: string): WireMessage => ({
  role: 'assistant', tool_calls: [{ id, function: { name, arguments: args } }],
});
const result = (value: { output: string } | { error: string }): WireMessage => ({
  role: 'tool', tool_call_id: id, content: JSON.stringify(value),
});

test('a shared provider ID retains actor-specific issuance and each later occurrence', () => {
  const comparison = new ModelToolHistory();
  const outside = new ModelToolHistory();
  const oldArgs = '{"path":"src/y.txt"}';
  const outsideArgs = '{"path":"src/outside.txt"}';
  const newArgs = '{"path":"user.txt"}';
  comparison.begin([]).recordIssued([{ id, name: 'read', arguments: oldArgs, order: 4 }]);
  outside.begin([]).recordIssued([{ id, name: 'read', arguments: outsideArgs, order: 12 }]);
  const old = [assistant('read', oldArgs), result({ output: 'other\n' })];
  expect(comparison.begin(old).observed.map(action => [action.occurrence, action.issuedAt])).toEqual([[0, 4]]);
  expect(outside.begin([assistant('read', outsideArgs), result({ output: 'outside-unchanged\n' })])
    .observed.map(action => [action.occurrence, action.issuedAt])).toEqual([[0, 12]]);
  const firstTry = comparison.begin(old);
  expect(firstTry.observed).toEqual([]);
  firstTry.recordIssued([{ id, name: 'read', arguments: newArgs, order: 20 }]);
  comparison.begin(old).recordIssued([{ id, name: 'read', arguments: newArgs, order: 22 }]);
  const afterChange = comparison.begin([...old, assistant('read', newArgs), result({ output: 'initial\n' })]).observed;
  expect(afterChange.map(action => [action.occurrence, action.issuedAt, action.output])).toEqual([[1, 20, 'initial\n']]);
});

test('a later successful receipt cannot turn its earlier reused ID into a success', () => {
  const history = new ModelToolHistory();
  const args = '{"outcome":"submit"}';
  const earlier = [assistant('handoff', args), result({ output: '{"state":"aborted","disposition":"blocked"}' })];
  const later = result({ output: '{"state":"succeeded","attemptId":"attempt-1","opKey":"second"}' });
  expect(history.begin([...earlier, assistant('handoff', args), later]).observed.map(action => action.succeeded)).toEqual([false, true]);
  expect(history.begin([...earlier, assistant('handoff', args), later]).observed).toEqual([]);

  const concurrent = new ModelToolHistory();
  const batch: WireMessage = { role: 'assistant', tool_calls: [
    { id, function: { name: 'handoff', arguments: args } }, { id, function: { name: 'handoff', arguments: args } },
  ] };
  expect(concurrent.begin([batch, result({ error: 'aborted' }), later]).observed).toEqual([]);
});

test('native task admission and native completion stay distinct from project handoff receipts', () => {
  const history = new ModelToolHistory();
  const task = { tasks: [{ name: 'Primary', agent: 'source-restricted', task: 'Inspect the fixture.' }] };
  const admission = 'Native launch accepted';
  const completion = '<task-result id="FixtureLead.Primary" agent="source-restricted" status="completed">Read the fixture.</task-result>';
  const actions = history.begin([
    assistant('task', JSON.stringify(task)), result({ output: admission }),
    assistant('wait', '{}'), result({ output: completion }),
  ]).observed;
  expect(actions.map(action => [action.name, action.args, action.output, action.receipt])).toEqual([
    ['task', task, admission, undefined], ['wait', {}, completion, undefined],
  ]);
});

test('different tool input cannot borrow issuance from a retry reusing the call ID', () => {
  const history = new ModelToolHistory();
  const abandoned = '{"path":"src/y.txt"}';
  const executed = '{"path":"user.txt"}';
  history.begin([]).recordIssued([{ id, name: 'read', arguments: abandoned, order: 4 }]);
  const [action] = history.begin([assistant('read', executed), result({ output: 'initial\n' })]).observed;
  expect(action).toMatchObject({ succeeded: true, output: 'initial\n', issuedAt: undefined });
});
