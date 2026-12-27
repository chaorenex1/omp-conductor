// Fault-only installed-entry preload. Replace one real relay response, not product state.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const arm = process.env.CONDUCTOR_STALE_GENERATION_ARM;
if (!arm) throw new Error('Generation fault requires an isolated fixture marker.');
const post = BroadcastChannel.prototype.postMessage;
BroadcastChannel.prototype.postMessage = function (message: unknown) {
  const reply = message as { id?: string; value?: { views?: Record<string, { generation: number }> } } | null;
  const views = reply?.value?.views;
  if (reply?.id && views && existsSync(arm)) {
    const groupId = readFileSync(arm, 'utf8');
    const view = views[groupId];
    if (view && Object.keys(views).length === 1 && Number.isSafeInteger(view.generation) && view.generation > 0) {
      const { generation: actual } = view;
      const stale = actual - 1;
      unlinkSync(arm);
      writeFileSync(`${arm}.seen`, JSON.stringify({ groupId, actual, stale, pid: process.pid }) + '\n');
      return post.call(this, { ...reply, value: { ...reply.value, views: { [groupId]: { ...view, generation: stale } } } });
    }
  }
  return post.call(this, message);
};
