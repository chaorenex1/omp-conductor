import { strict as assert } from 'node:assert';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';

const [, , root, teamId, main, text] = process.argv;
assert(root && teamId && main && text, 'Expected root, team ID, Main session and feedback');
const store = openWorkspaceStore(root, teamId);
try {
  const startedAt = performance.timeOrigin + performance.now();
  const record = submitUserFeedback(store, main, text, 'direction');
  console.log(JSON.stringify({ pid: process.pid, feedbackId: record.feedbackId, startedAt,
    committedBy: performance.timeOrigin + performance.now() }));
} finally {
  store.close();
}
