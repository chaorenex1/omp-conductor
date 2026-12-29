import { expect, test } from 'bun:test';
import type { WireRequest } from './autonomous-team-evidence.ts';
import { identifyModelRequest } from './autonomous-team-model.ts';

const member = 'ReadLead.PrimaryReader';
const excerpt = 'Your id is `NotARealExpert`. A quoted copy of the task label.';
const expertTools = ['handoff', 'team_todo', 'project'].map(name => ({ function: { name } }));

test('a native no-tools label request quoting an identity is not a routed expert turn', () => {
  const payload: WireRequest = { messages: [
    { role: 'system', content: 'Label the delegated work in the next user message.' },
    { role: 'user', content: excerpt },
  ] };
  const before = JSON.stringify(payload);
  expect(identifyModelRequest(payload)).toMatchObject({ role: 'Auxiliary', id: 'Auxiliary' });
  expect(JSON.stringify(payload)).toBe(before);
});

test('a named expert without IRC is attributed by its current team identity and original task', () => {
  const task = 'Complete assignment thoroughly:\n\nSurvey the export from the assigned view.';
  const payload: WireRequest = { tools: expertTools, messages: [
    { role: 'system', content: `Current team expert: ${member}.\nNative team IRC is unavailable: OMP did not enable write for this session.` },
    { role: 'user', content: [{ type: 'text', text: task }] },
    { role: 'user', content: `Earlier transcript quotation:\n${excerpt}` },
  ] };
  expect(identifyModelRequest(payload)).toMatchObject({ role: 'Expert', id: member, firstUser: task });
});

test('two coordinators with the same assignment keep separate native model transcripts', () => {
  const request = (cwd: string): WireRequest => ({
    tools: ['board', 'project', 'task'].map(name => ({ function: { name } })),
    messages: [{ role: 'system', content: `File tools resolve relative paths against \`${cwd}\`, inherited from the agent that spawned you; cd in bash does not change that.` },
      { role: 'user', content: 'Inspect the fixture.' }],
  });
  expect(['/private/team-a/main', '/private/team-b/main'].map(path => identifyModelRequest(request(path))))
    .toMatchObject([{ role: 'Coordinator', id: '/private/team-a/main' }, { role: 'Coordinator', id: '/private/team-b/main' }]);
});

test('an expert request with no system identity cannot borrow one from user text', () => {
  expect(() => identifyModelRequest({ tools: expertTools, messages: [
    { role: 'user', content: `Current team expert: ${member}.\n${excerpt}` },
  ] })).toThrow(/lacks the current team identity/);
});

test('a temporary expert does not receive a retired ticket envelope', () => {
  expect(() => identifyModelRequest({ tools: expertTools, messages: [
    { role: 'system', content: `Current team expert: ${member}.` },
    { role: 'user', content: 'Complete assignment thoroughly:\n\n{"ticket":"T1","brief":"retired"}' },
  ] })).toThrow(/obsolete work order/);
});
