import { expect, test } from 'bun:test';
import { sharedCoordinatorPrompt, sharedExpertPrompt } from '../src/resources/prompts.ts';

test('coordination distinguishes accepted batches from delivery and interpolates the parent literally', () => {
  const parent = 'Main-{{initialization}}-$&';
  const instructions = sharedCoordinatorPrompt(parent);
  expect(instructions).toContain(`agent://${parent}`);
  expect(instructions).toContain('A published batch is not a Git commit');
  expect(instructions).toContain('Nothing is pushed');
  expect(instructions).toContain('at most 32 ASCII letters or digits');
  expect(instructions).toContain('awaitSnapshot:true');
  expect(instructions).toContain('agent://<Parent.Name>');
  expect(instructions).toContain('supervise({action:"resolve",reportId');
  expect(instructions).not.toContain('board.roles');
});

test('expert prompts share ticket instructions and expose only the assigned capabilities', () => {
  const producer = sharedExpertPrompt('produce', false);
  const reader = sharedExpertPrompt('inspect', false);
  const reviewer = sharedExpertPrompt('inspect', true);
  expect(producer).toContain('Make changes only within the listed resources');
  expect(producer).toContain('outcome:"ready"');
  expect(reader).toContain('Do not write files or run commands');
  expect(reviewer).toContain('review.snapshotId');
  expect(reviewer).toContain('review_check(');
  for (const instructions of [producer, reader, reviewer]) {
    expect(instructions).toContain('The coordinator defines your work in the ticket brief');
    expect(instructions).toContain('Write instructions and evidence in English');
    expect(instructions).toContain('Use the exact live names shown by `board`');
  }
  for (const instructions of [producer, reader]) expect(instructions).not.toContain('review_check(');
  for (const instructions of [reader, reviewer]) expect(instructions).not.toContain('outcome:"ready"');
});
