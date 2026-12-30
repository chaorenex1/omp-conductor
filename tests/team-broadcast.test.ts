import { expect, test } from 'bun:test';
import * as zod from '@oh-my-pi/omptype/zod';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { IrcBus } from '@oh-my-pi/pi-coding-agent/irc/bus';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { registerBroadcast } from '../src/tools/broadcast.ts';
import type { DirectoryTeam } from '../src/tools/directory.ts';

function sender(role: 'coordinator' | 'main', id: string, teams: DirectoryTeam[]) {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  const tools = new Map<string, Tool>();
  const pi = { zod, registerTool(tool: Tool) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI;
  registerBroadcast(pi, role, () => teams);
  const tool = tools.get('team_broadcast')!;
  const ctx = { agent: { id } } as ExtensionContext;
  return async (scope: string) => tool.execute('announce', { scope, message: 'Integration check moved' }, undefined, undefined, ctx);
}

test('broadcasts reject wider scopes and report empty or partial delivery without creating direct reply obligations', async () => {
  const registry = AgentRegistry.global();
  const bus = IrcBus.global();
  const lead = `Lead${crypto.randomUUID()}`;
  const member = (id: string) => ({ member: id, role: 'worker', address: `agent://${id}`, status: 'running' });
  const first = `${lead}.First`;
  const lost = `${lead}.Lost`;
  const team: DirectoryTeam = { teamId: 'one', goal: 'test', status: 'running', coordinator: member(lead),
    experts: [member(first), member(lost), { member: 'Retired', role: 'worker', status: 'done' }] };
  const send = sender('coordinator', lead, [team]);
  const main = sender('main', 'Main', [team]);
  const delivered: string[] = [];
  const ref = registry.register({ id: first, displayName: first, parentId: lead, kind: 'sub', session: null });
  const detach = bus.attachReceiver(first, message => { delivered.push(message.body); });
  try {
    await expect(send('all')).rejects.toThrow();
    await expect(main('experts')).rejects.toThrow();
    await expect(send('coordinators')).rejects.toThrow();
    expect((await sender('main', 'Main', [])('coordinators')).details)
      .toEqual({ scope: 'coordinators', state: 'empty', delivered: 0, failed: 0, recipients: [] });
    expect(await send('experts')).toMatchObject({ isError: true, details: { state: 'partial', delivered: 1, failed: 1,
      recipients: [{ address: `agent://${first}`, outcome: 'injected' }, { address: `agent://${lost}`, outcome: 'failed' }] } });
    expect(delivered).toEqual(['Integration check moved']);
    expect(bus.unansweredSends(lead, 0)).toEqual([]);
    delete team.coordinator!.address;
    await expect(send('experts')).rejects.toThrow(/active project coordinator/);
  } finally { detach(); registry.unregister(first, ref); }
});
