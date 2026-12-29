import { strict as assert } from 'node:assert';
import { expertActor, json, type Fixture, type Turn } from './p0-driver.ts';
import { object, rows } from './p1-live-driver.ts';

export function assertWireAccess(f: Fixture, turn: Turn) {
  const { actor, tools, wire, text } = turn;
  const main = actor === 'Main', coordinator = actor === 'Coordinator';
  const expert = !main && !coordinator;
  const binding = main ? {
    allow: ['task', 'board', 'board_query', 'supervise', 'todo'],
    deny: ['project', 'ticket', 'group', 'handoff', 'edit', 'team_todo'],
    instructions: [/you do not implement tickets/i, /use native `task` with exactly one item/i],
  } : coordinator ? {
    allow: ['task', 'board', 'board_query', 'project', 'ticket', 'group', 'supervise', 'team_todo', 'bash'],
    deny: ['handoff', 'edit'],
    instructions: [/maintain ticket records separately from execution/i, /unless the user explicitly says not to commit/i,
      /after calling Git, verify the actual new commit ID/i],
  } : {
    allow: ['board', 'board_query', 'project', 'handoff', 'team_todo'],
    deny: ['ticket', 'group', 'supervise'],
    instructions: [/own the work described in your native task and shared context/i,
      /these are your only project actions/i, /three-way merges write the submitted changes to the real worktree immediately/i],
  };
  for (const name of binding.allow) assert(tools.includes(name), `${actor} wire omits ${name}: ${tools}`);
  for (const name of [...binding.deny, 'review_check', 'goal', 'git_commit', 'workspace_writeback']) {
    assert(!tools.includes(name), `${actor} wire exposes ${name}: ${tools}`);
  }
  if (expert) {
    assert.equal(expertActor(text), actor, 'The expert must receive its own native task description');
    assert.doesNotMatch(text, /^\s*\{"ticket":/m, 'Native input contains an injected ticket record');
  }
  const instructions = wire.instructions.join('\n');
  if (expert) {
    assert.match(instructions, /^Current team expert: [^\r\n]+\.\r?$/m);
    const source = /^Expert role source: (\{[^\r\n]+\})\.\r?$/m.exec(instructions);
    assert(source, `${actor} wire omits its native role source`);
    const { kind, name, source: provenance, digest } = json(source[1]!);
    assert.equal(kind, 'task', `${actor} was dispatched as an explicitly named Agent`);
    assert.equal(name, 'task');
    assert.equal(provenance, 'bundled');
    assert.match(String(digest), /^[a-f0-9]{64}$/);
  }
  assert.doesNotMatch(instructions, /task\(\{auto:true\}\)|retireFailedDrafts|awaitSnapshot|review_check|\/reconcile stage/i);
  const matched = binding.instructions.map(pattern => {
    const match = instructions.match(pattern);
    assert(match, `${actor} wire omits capability instruction ${pattern}`);
    return match[0];
  });
  const recorded: Turn['wire']['functions'] = [];
  const schema = (name: string, native = false) => {
    const definition = wire.functions.find(tool => tool.name === name);
    assert(definition, `${actor} is missing ${name} wire definition`);
    if (!native) assert.equal(definition.strict, false, `${actor} ${name} must opt out of provider argument completion`);
    recorded.push(definition);
    const root = object(definition.parameters);
    return { root, props: object(root.properties), description: definition.description ?? '' };
  };
  const actions = (fields: unknown, expected: string[]) => {
    assert.deepEqual((object(fields).enum as string[]).slice().sort(), expected.slice().sort());
  };
  const overview = schema('board').props;
  for (const key of ['view', 'cursor', 'limit', 'detailPath', 'detailVersion', 'detailOffset', 'batchId', 'attemptId']) {
    assert(!Object.hasOwn(overview, key), `${actor} startup read exposes ${key}`);
  }
  const { props: query, description: boardDescription } = schema('board_query');
  actions(query.action, ['view', 'receipt', 'changes', 'inputs', 'conflicts', 'plan', 'plans', 'history', 'report', 'diagnostics',
    ...(main ? ['recovery'] : coordinator ? ['roles'] : [])]);
  actions(query.view, ['changes', 'inputs', 'conflicts']);
  assert.equal(object(query.limit).maximum, 50);
  assert.equal(object(query.executionId).type, 'string');
  assert.equal(object(query.attemptId).type, 'string');
  assert.equal(object(query.key).type, 'string');
  assert.equal(object(query.batchId).type, 'string');
  assert.match(boardDescription, /reportDetail.*board_query/);
  assert.match(boardDescription, /not execution or handoff report history/);

  if (!expert) {
    const { props: task } = schema('task', true);
    assert.equal(object(task.context).type, 'string');
    const item = object(object(task.tasks).items);
    const fields = object(item.properties);
    for (const key of ['name', 'agent', 'task', 'solutionSpace']) assert.equal(object(fields[key]).type, 'string');
    if (coordinator) assert(!Array.isArray(item.required) || !item.required.includes('agent'), 'The coordinator cannot omit the Agent for a temporary task');
    for (const key of ['ids', 'goal', 'resume', 'auto']) assert(!Object.hasOwn(task, key));
    const { props: supervise } = schema('supervise');
    actions(supervise.action, ['feedback', 'inspect', 'report']);
    actions(supervise.decision, ['confirm', 'adjust']);
    assert.equal(object(supervise.goalId).type, 'string');
    assert.equal(object(supervise.reportId).type, 'integer');
    const variants = rows(object(supervise.git).anyOf);
    assert(variants.some(variant => object(object(variant.properties).state).const === 'committed'));
  }
  if (!main) {
    const { props: project } = schema('project');
    actions(project.action, expert ? ['view', 'history'] : ['baseline', 'create', 'update', 'view', 'history', 'complete']);
    for (const key of ['approval', 'commit', 'batchIds', 'userPaths', 'ticketId', 'candidateDecision']) {
      assert(!Object.hasOwn(project, key));
    }
    if (coordinator) {
      const conditions = object(project.conditions);
      const fields = object(object(conditions.items).properties);
      for (const key of ['id', 'text']) assert.equal(object(fields[key]).type, 'string');
      assert.equal(object(object(fields.memberNames).items).type, 'string');
      assert.equal(object(object(project.removeConditions).items).type, 'string');
    } else {
      for (const key of ['conditions', 'removeConditions']) assert(!Object.hasOwn(project, key));
    }
    const todo = schema('team_todo').props;
    actions(todo.op, ['init', 'append', 'start', 'done', 'rm', 'abandon', 'view']);
    const revision = object(todo.revision);
    assert.equal(revision.type, 'integer');
    assert(revision.minimum === 1 || revision.exclusiveMinimum === 0);
    assert.equal(object(todo.itemId).type, 'string');
    for (const key of ['action', 'group', 'ticket', 'ownerKey', 'attemptId', 'detailVersion']) assert(!Object.hasOwn(todo, key));
  }
  if (coordinator) {
    const ticket = schema('ticket').props;
    actions(ticket.action, ['cancel', 'create', 'revise', 'status']);
    assert.equal(object(ticket.expectedRecordRev).minimum, 0);
    const spec = object(object(ticket.spec).properties);
    for (const key of ['access', 'resources', 'submissionCheck', 'criteria', 'outputs', 'dependsOn']) assert(!Object.hasOwn(spec, key));
    for (const key of ['executionIds', 'attemptIds', 'handoffIds']) assert.equal(object(object(spec[key]).items).type, 'string');
    const group = schema('group').props;
    actions(group.action, ['create', 'revise', 'pause', 'resume', 'discard']);
    assert.equal(object(object(group.memberNames).items).type, 'string');
    for (const key of ['to', 'text', 'conflictId', 'reportId', 'decisionId', 'resolution']) assert(!Object.hasOwn(group, key));
  }
  if (expert) {
    const { props: handoff, description } = schema('handoff');
    actions(handoff.outcome, ['ready', 'submit', 'blocked']);
    for (const key of ['paths', 'changeIds']) assert.equal(object(object(handoff[key]).items).type, 'string');
    for (const key of ['share', 'outputs', 'results']) assert(!Object.hasOwn(handoff, key));
    assert.match(description, /real worktree/i);
  }
  f.evidence.note('provider-wire-role-observed', { actor, tools, matched, functions: recorded });
}
