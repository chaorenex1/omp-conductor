import { expect, test } from 'bun:test';
import { sharedCoordinatorPrompt, sharedExpertPrompt } from '../src/resources/prompts.ts';

test('coordination distinguishes accepted batches from delivery and interpolates the parent literally', () => {
  const parent = 'Main-{{initialization}}-$&';
  const instructions = sharedCoordinatorPrompt(parent);
  expect(instructions).toContain(`agent://${parent}`);
  expect(instructions).toContain('A published batch is not a Git commit');
  expect(instructions).toContain('Nothing is pushed');
});

test('only producers receive write duties and only reviewers receive candidate verdict instructions', () => {
  const producer = sharedExpertPrompt('produce', false);
  const reader = sharedExpertPrompt('inspect', false);
  const reviewer = sharedExpertPrompt('inspect', true);
  expect(producer).toContain('Make changes only within the listed resources');
  expect(producer).toContain('outcome:"ready"');
  expect(reader).toContain('Do not write files or run commands');
  expect(reviewer).toContain('review.snapshotId');
  expect(reviewer).toContain('review_check(');
  for (const role of [producer, reader]) expect(role).not.toContain('review_check(');
  for (const role of [reader, reviewer]) expect(role).not.toContain('outcome:"ready"');
});
