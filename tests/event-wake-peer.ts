import { strict as assert } from 'node:assert';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';

const [, , root, mode, main, text] = process.argv;
assert(root && main && text && (mode === 'local' || mode === 'isolated'), 'Expected root, mode, Main session and feedback');
const store = openWorkspaceStore(root, mode);
try {
  const startedAt = performance.timeOrigin + performance.now();
  const record = submitUserFeedback(store, main, text, 'direction');
  console.log(JSON.stringify({ pid: process.pid, feedbackId: record.feedbackId, startedAt,
    committedBy: performance.timeOrigin + performance.now() }));
} finally {
  store.close();
}
