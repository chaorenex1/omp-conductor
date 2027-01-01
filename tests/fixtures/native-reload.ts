import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentSession, SessionManager } from '@oh-my-pi/pi-coding-agent';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { initializeExtensions } from '@oh-my-pi/pi-coding-agent/modes/runtime-init';
import { getBundledAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
import { prepareNativeTaskJob, stageNativeTaskItems } from '../../src/host/route.ts';

const cwd = process.env.OMP_CONDUCTOR_ROOT!;
const agentDir = process.env.PI_CODING_AGENT_DIR!;
writeFileSync(join(agentDir, 'config.yml'), JSON.stringify({ task: { batch: true, workerThreads: 0 },
  async: { maxJobs: 1 }, startup: { checkUpdate: false, setupWizard: false } }));
const sessionManager = SessionManager.inMemory(cwd);
const { session } = await createAgentSession({ cwd, agentDir, sessionManager, settings: await Settings.init({ cwd }),
  enableMCP: false, disableExtensionDiscovery: true,
  additionalExtensionPaths: [fileURLToPath(new URL('../../src/host/extension.ts', import.meta.url))] });
const jobs = session.asyncJobManager!;
const errors: string[] = [];
const hold = Promise.withResolvers<string>();
const item = (name: string) => ({ name, task: 'Inspect the repository', solutionSpace: 'Read only' });
const tool = (name: string) => {
  const found = session.agent.state.tools.find(tool => tool.name === name);
  assert(found, `Missing ${name}: ${errors.join('; ')}`);
  return found;
};
async function starting() {
  const result = await tool('board').execute('board-state', {});
  assert(!result.isError, JSON.stringify(result.content));
  const { details } = result;
  assert(details && typeof details === 'object' && 'starting' in details);
  return details.starting;
}
function queue(name: string, rejectSibling = false) {
  const first = item(name);
  const items = rejectSibling ? [first, item('RejectedTeam')] : [first];
  const agent = getBundledAgent('task')!;
  stageNativeTaskItems(sessionManager.getSessionId(), name, items, items.map(() => ({ agent })), task => task.task!);
  const registered = prepareNativeTaskJob(first, name)!;
  const id = jobs.register('task', name, ({ signal }) => {
    const stopped = Promise.withResolvers<string>();
    signal.addEventListener('abort', () => stopped.resolve('Stopped before admission'), { once: true });
    return stopped.promise;
  }, { ownerId: 'Main', agentId: name, toolCallId: name, queued: true });
  const job = jobs.getJob(id)!;
  registered(job);
  if (rejectSibling) prepareNativeTaskJob(items[1]!, 'RejectedTeam')!(undefined);
  return job;
}
try {
  await initializeExtensions(session, { reportRuntimeError: error => errors.push(error.error),
    reportSendError: (_, error) => errors.push(error.message) });
  const busy = jobs.register('bash', 'occupied', () => hold.promise, { ownerId: 'Main' });
  const refused = await tool('task').execute('no-slots', { context: 'Read only', tasks: [item('LeftTeam'), item('RightTeam')] });
  assert(refused.isError && JSON.stringify(refused.content).includes('Background job limit'), JSON.stringify(refused.content));
  assert.equal(await starting(), false, 'Rejected batch still appears to be starting');
  hold.resolve('Done');
  await jobs.getJob(busy)!.promise;
  const first = queue('QueuedTeam', true);
  assert.equal(await starting(), true);
  for (let i = 0; i < 2; i++) {
    const previous = session.extensionRunner!.getRegisteredTool('board');
    const reload = await session.reloadAll(() => session.reloadSources(true));
    assert.deepEqual(reload.errors, []);
    assert.notEqual(session.extensionRunner!.getRegisteredTool('board'), previous);
    assert.deepEqual((await session.reloadSubagents()).failed, []);
    assert.deepEqual(errors, []);
    assert.equal(first.status, 'running', 'Reload cancelled a coordinator');
    assert.equal(await starting(), true);
  }
  assert(jobs.cancel(first.id, { ownerId: 'Main' }));
  await first.promise;
  assert.equal(await starting(), false, 'Cancelled queue entry or rejected sibling still pending');
  const last = queue('AfterReloadTeam');
  assert.equal(await starting(), true);
  await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'shutdown' });
  assert.equal(last.status, 'cancelled', 'Real shutdown lost the original job manager');
  assert.deepEqual(errors, []);
} finally {
  hold.resolve('Done');
  await session.dispose();
}
process.exit(0);
