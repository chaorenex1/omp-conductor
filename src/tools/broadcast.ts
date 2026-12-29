import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { IrcBus } from '@oh-my-pi/pi-coding-agent/irc/bus';
import { prompt } from '../resources/prompts.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import type { DirectoryTeam } from './directory.ts';
import { response } from './response.ts';

export function registerBroadcast(pi: ExtensionAPI, role: 'main' | 'coordinator',
  directory: (ctx: ExtensionContext) => DirectoryTeam[]) {
  const z = pi.zod;
  const scopes = role === 'main' ? ['all', 'coordinators'] as const : ['experts', 'coordinators'] as const;
  const parameters = z.object({ scope: z.enum(scopes), message: z.string().trim().min(1) }).strict();
  pi.registerTool<typeof parameters>({
    name: 'team_broadcast', label: 'Team broadcast', loadMode: 'essential', approval: 'write', strict: false, parameters,
    description: prompt('tools/team-broadcast', { scopes: role === 'main'
      ? 'Use `all` for all coordinators and experts or `coordinators` for all coordinators.'
      : 'Use `experts` for your own experts or `coordinators` for the other coordinators.' }),
    ...toolDisplay('team_broadcast'),
    async execute(_call, args, signal, _update, ctx) {
      const { scope, message } = parameters.parse(args);
      signal?.throwIfAborted();
      const teams = directory(ctx);
      const from = ctx.agent.id;
      const self = `agent://${from}`;
      if (role === 'coordinator' && !teams.some(team => team.coordinator?.address === self)) {
        throw new Error('Only an active project coordinator may broadcast.');
      }
      const targets = new Set<string>();
      for (const team of teams) {
        const lead = team.coordinator?.address;
        if (scope !== 'experts' && lead && lead !== self) targets.add(lead);
        if (scope === 'all' || scope === 'experts' && lead === self) {
          for (const expert of team.experts) if (expert.address) targets.add(expert.address);
        }
      }
      // Use native broadcast legs, not direct requests: no reply debt or wake-turn relay.
      const bus = IrcBus.global();
      const recipients = await Promise.all(Array.from(targets, async address => {
        const to = address.slice('agent://'.length);
        const { outcome, error } = await bus.send({ from, to, body: message, broadcast: true, localOnly: true });
        return { address, outcome, error };
      }));
      const failed = recipients.filter(row => row.outcome === 'failed').length;
      const delivered = recipients.length - failed;
      const state = !recipients.length ? 'empty' : !failed ? 'sent' : delivered ? 'partial' : 'failed';
      return { ...response({ state, scope, delivered, failed, recipients }), isError: failed > 0 };
    },
  });
}
