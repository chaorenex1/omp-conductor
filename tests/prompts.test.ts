import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prompt, rolePrompt } from '../src/resources/prompts.ts';
import { assertInstructions, InstalledFixture, LiveEvidence } from './autonomous-team-evidence.ts';
import { call, Driver, rpc, type Turn } from './p0-driver.ts';

const main = rolePrompt('main');
const coordinator = rolePrompt('coordinator');
const expert = rolePrompt('expert');
const unrendered = /\{\{|\{%|^@\.\/|\u00a7/m;

test('system prompts assign decisions to the right role without embedding tool manuals', () => {
  for (const text of [main, coordinator, expert]) {
    expect(text).not.toMatch(unrendered);
    expect(text).not.toMatch(/`supervise`|`team_broadcast`|\?progress/);
    expect(text).toContain('agent://');
    expect(text).not.toMatch(/\w+\(\{|\b(?:opKey|detailPath|planRev|commit\.draft|attemptId|detailOffset)\b/);
    expect(text.split(prompt('collaboration/principles'))).toHaveLength(2);
  }
  const dispatch = prompt('collaboration/dispatch');
  expect(main.split(dispatch)).toHaveLength(2);
  expect(coordinator.split(dispatch)).toHaveLength(2);
  expect(expert).not.toContain(dispatch);
  expect(main).toMatch(/independent coordinators.*batch or separate calls/);
  expect(main).toContain('omit `tasks[].name`');
  expect(main).toMatch(/resumed assignment, refresh the brief/);
  expect(main).toMatch(/by default, commit verified work.*local repository/i);
  expect(main).toMatch(/you decide when to commit/i);
  expect(main).toContain('Respect no-commit instructions');
  expect(main).toMatch(/verify .*Git commit independently/i);
  expect(main).not.toMatch(/team_todo|mounted branch|`project`|`handoff`/);
  for (const text of [coordinator, expert]) {
    expect(text).toContain('team_todo');
    expect(text).not.toContain('`reconcile`');
  }
  expect(coordinator).toContain('not verbatim user instructions');
  expect(expert).toContain('your team\'s current goal');
  expect(coordinator).toMatch(/dispatch through native `task` even for one expert/i);
  expect(coordinator).toMatch(/independent review/i);
  expect(coordinator).toMatch(/Main owns local Git commits.*unless Main explicitly assigns/i);
  expect(expert).toContain('`handoff`');
  expect(expert).toMatch(/stale.*preserve drafts/);
  expect(expert).not.toMatch(/`group`|`ticket`/);
});

test('retained evidence and user approvals are distinct from notices', () => {
  const text = 'Keep {{value}} and {% if role %} as written.\n\n\nDo not change this quote.';
  expect(prompt('events/user-feedback', { id: '5', text })).toEndWith(text);
  expect(prompt('events/approve-recovery-discard')).toMatch(/exact discard digest/);
  expect(prompt('events/expert-goal-revision-notice', { revision: '19' })).toMatch(/revoked at revision 19.*does not reopen this attempt/);
  expect(coordinator).toContain("Main's advice is not user authorization");
  expect(prompt('commands/feedback')).toContain('/feedback <team-name>');
  expect(prompt('commands/reconcile')).toContain('status [<team-name>]');
});

function checkTools({ actor, wire, tools }: Turn) {
  const byName = new Map(wire.functions.map(tool => [tool.name, tool]));
  const description = (name: string) => {
    const text = byName.get(name)?.description;
    if (!text) throw new Error(`${actor} missing ${name} description`);
    expect(text).not.toMatch(unrendered);
    return text;
  };
  const schema = (name: string) => JSON.stringify(byName.get(name)?.parameters);
  const board = description('board');
  const query = description('board_query');
  expect(query).toContain('reportAvailable:false');
  expect(query).toContain('continuation.next');
  for (const [action, available] of [['recovery', actor === 'Main'], ['roles', actor === 'Coordinator'], ['delivery', actor !== 'Scout']] as const) {
    expect(query.includes(`action:"${action}"`)).toBe(available);
    expect(schema('board_query').includes(`"${action}"`)).toBe(available);
  }
  expect(board.includes('tool.board(')).toBe(tools.includes('eval'));
  expect(tools).not.toContain('supervise');
  expect(tools).not.toContain('team_broadcast');
  expect(board.includes('agent://all')).toBe(actor === 'Main' && board.includes('direct IRC'));
  if (actor === 'Scout') {
    expect(board).not.toContain('`write`');
    expect(description('project')).not.toMatch(/`deliver`|`create`|`update`|commit\.draft/);
    expect(description('handoff')).toMatch(/paths:\[\].*already saved/);
    expect(description('handoff')).toContain('opKey');
    return;
  }
  if (actor === 'Main') {
    expect(tools).not.toContain('project');
    expect(description('reconcile')).toContain('digest');
  } else {
    expect(description('project')).toContain('`deliver`');
    expect(description('project').includes('commit.draft')).toBe(tools.includes('eval'));
    expect(description('project')).not.toContain('?progress');
    expect(description('project').includes('members.main.address')).toBe(board.includes('direct IRC'));
  }
}

test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1')('native model requests separate Main, coordinator and read-only expert prompts and schemas', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-prompt-'));
  const fixture = new InstalledFixture(new LiveEvidence(root, 'roles'));
  fixture.env.OMP_DAEMON_DIR = join(fixture.dir, 'daemon');
  const constraint = 'Review without committing.';
  const upstream = `${constraint} Choose the review method.`;
  const downstream = `${constraint} Check the saved input for missing fields.`;
  const driver = new Driver(fixture, turn => {
    if (turn.index === 0) {
      const role = turn.actor === 'Scout' ? 'Expert' : turn.actor;
      if (role !== 'Main' && role !== 'Coordinator' && role !== 'Expert') throw new Error(`Unexpected role ${role}`);
      const sent = assertInstructions(fixture, role, turn.wire.instructions);
      checkTools(turn);
      if (role === 'Main') return call('task', { context: upstream,
        tasks: [{ task: 'Coordinate a read-only review.', solutionSpace: 'Select a reviewer.' }] });
      const brief = role === 'Coordinator' ? upstream : downstream;
      expect(sent).toContain(`⁂ Context\n${brief}`);
      expect(sent).not.toContain(role === 'Coordinator' ? downstream : upstream);
      expect(turn.text).not.toContain(brief);
      if (role === 'Coordinator') return call('task', { context: downstream,
        tasks: [{ agent: 'scout', task: 'P0Actor_Scout: Review the input.', solutionSpace: 'Read only.' }] });
    }
    if (turn.previous?.error) throw new Error(`${turn.actor}: ${turn.previous.text}`);
    if (turn.index === 1) return call('wait');
  });
  try {
    await rpc(driver, 'Review the fixture. Do not commit.');
    expect([...driver.entered].sort()).toEqual(['Coordinator', 'Main', 'Scout']);
  } finally {
    driver.stop();
    fixture.clean();
    rmSync(root, { recursive: true, force: true });
  }
}, 35000);
