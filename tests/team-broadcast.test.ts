import { expect, test } from 'bun:test';
import { IrcBus } from '@oh-my-pi/pi-coding-agent/irc/bus';
import { executeSend } from '@oh-my-pi/pi-coding-agent/irc/messaging';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';

test('native IRC reaches both teams from Main, but a coordinator announces directly to its own experts', async () => {
  const registry = new AgentRegistry();
  const previous = IrcBus.existing();
  const bus = new IrcBus(registry);
  const main = `Main${crypto.randomUUID()}`;
  const left = `${main}.SearchTeam`, right = `${main}.DocsTeam`;
  const first = `${left}.AuthorExpert`, second = `${left}.ReviewerExpert`, other = `${right}.ReaderExpert`;
  const delivered: [string, string][] = [];
  const members = [main, left, right, first, second, other];
  const detach = members.map(id => {
    registry.register({ id, displayName: id, kind: id === main ? 'main' : 'sub', session: null,
      parentId: id === main ? undefined : id.slice(0, id.lastIndexOf('.')) });
    return bus.attachReceiver(id, message => { delivered.push([id, message.body]); });
  });
  const send = (senderId: string, to: string, message: string) => executeSend({ registry, senderId }, { to, message });
  IrcBus.installGlobal(bus);
  try {
    expect((await send(left, 'all', 'Wrong audience')).isError).toBeTrue();
    expect(delivered).toEqual([]);
    await send(main, 'all', 'Preserve user edits');
    expect(delivered.splice(0).sort()).toEqual(members.slice(1).map((id): [string, string] => [id, 'Preserve user edits']).sort());
    for (const to of [first, second]) await send(left, to, 'Review the search branch');
    expect(delivered.splice(0)).toEqual([[first, 'Review the search branch'], [second, 'Review the search branch']]);
    await send(first, left, 'The empty input case failed');
    await send(left, main, 'The empty input case failed');
    await send(main, left, 'Keep the previous behavior');
    expect(delivered).toEqual([[left, 'The empty input case failed'], [main, 'The empty input case failed'], [left, 'Keep the previous behavior']]);
  } finally {
    for (const stop of detach) stop();
    if (previous) IrcBus.installGlobal(previous);
    else IrcBus.resetGlobalForTests();
  }
});
