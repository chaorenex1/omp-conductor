import { strict as assert } from 'node:assert';
import { expertAssignment, type Fixture, type Turn } from './p0-driver.ts';
import { object, rows, string } from './p1-live-driver.ts';

export interface ReviewAssignment {
  snapshotId: string;
  tree: string;
  check: string;
  owners: string[];
  name: string;
  member: string;
}

export function reviewAssignment(turn: Turn, criterion: string, expectedCheck: string): ReviewAssignment {
  const assignment = expertAssignment(turn.text);
  assert(assignment && typeof assignment.brief === 'string' && assignment.brief.startsWith('P0Actor_V:'),
    'The actual reviewer assignment did not contain its scheduled duty packet');
  assert.equal(assignment.access, 'inspect');
  assert.deepEqual(assignment.resources, []);
  assert.deepEqual(assignment.criteria, [criterion]);
  const review = object(assignment.review);
  const proof = object(review.proof);
  assert.deepEqual(proof.criteria, [criterion]);
  const checks = rows(proof.checks);
  assert.deepEqual(checks, [{ criterion, check: expectedCheck }]);
  const authorized = object(proof.repairOwners);
  assert.deepEqual(Object.keys(authorized), [criterion]);
  const owners = authorized[criterion];
  assert(Array.isArray(owners) && owners.length === 1, 'Fixture criterion must identify exactly one repair owner');
  return { snapshotId: string(review.snapshotId), tree: string(review.tree), check: string(checks[0]?.check),
    owners: owners.map(string), name: string(assignment.name), member: string(assignment.member) };
}

export function assertWireAccess(f: Fixture, turn: Turn, coordinatorName: string) {
  const { actor, tools, wire, text } = turn;
  const management = actor === 'Main' || actor === 'Coordinator';
  const binding = actor === 'Main' ? {
    allow: ['task', 'board', 'supervise'], deny: ['project', 'ticket', 'group', 'handoff', 'edit', 'review_check'],
    instructions: [/you do not implement tickets/i, /(?:not (?:delivery|a git commit)|verified .*delivery)/i],
  } : actor === 'Coordinator' ? {
    allow: ['task', 'board', 'project', 'ticket', 'group', 'supervise'], deny: ['handoff', 'edit', 'bash', 'review_check'],
    instructions: [/coordinate the shared.workspace goal/i, /do not repair, stage or commit the real repository/i],
  } : actor === 'V' ? {
    allow: ['board', 'read', 'group', 'handoff', 'review_check'], deny: ['project', 'ticket', 'task', 'supervise', 'edit', 'ast_edit', 'bash'],
    instructions: [/pinned independent checks/i, /never repair the candidate/i, /retain the returned .*evidenceRef/i],
  } : {
    allow: ['board', 'read', 'write', 'group', 'handoff'], deny: ['project', 'ticket', 'task', 'supervise', 'review_check'],
    instructions: [/scoped write access/i, /never write directly to the original worktree/i, /at most one selection/i],
  };
  const obsolete = ['role', 'reviewer', 'roleLabel', 'roleSource', 'taskSummary', 'reviewSummary', 'phase'];
  if (!management) {
    const assignment = object(expertAssignment(text));
    const name = string(assignment.name);
    assert.match(name, /^[A-Za-z][A-Za-z0-9]{0,31}$/);
    assert.equal(assignment.member, `${coordinatorName}.${name}`);
    for (const key of obsolete) assert(!Object.hasOwn(assignment, key), `Expert assignment exposes ${key}`);
  }
  for (const name of binding.allow) assert(tools.includes(name), `${actor} wire omits ${name}: ${tools}`);
  for (const name of binding.deny) assert(!tools.includes(name), `${actor} wire exposes unauthorized ${name}: ${tools}`);
  const instructionText = [...wire.instructions, text].join('\n');
  const matched = binding.instructions.map(pattern => {
    const match = instructionText.match(pattern);
    assert(match, `${actor} wire omits capability instruction ${pattern}`);
    return match[0];
  });
  const recorded: Turn['wire']['functions'] = [];
  const schema = (name: string) => {
    const definition = wire.functions.find(tool => tool.name === name);
    assert(definition, `${actor} is missing ${name} wire definition`);
    assert.equal(definition.strict, false, `${actor} ${name} must opt out of provider argument completion`);
    recorded.push(definition);
    const root = object(definition.parameters);
    assert.equal(root.type, 'object', `${name} must have an object wire envelope`);
    return { root, props: object(root.properties) };
  };
  const overview = schema('board').props;
  for (const key of ['view', 'cursor', 'limit', 'detailPath', 'detailVersion', 'detailOffset']) {
    assert(!Object.hasOwn(overview, key), `${actor} startup read exposes ${key}`);
  }
  const board = schema('board_query').props;
  assert.deepEqual(object(board.view).enum, ['changes', 'diff', 'inputs', 'disputes']);
  assert.equal(object(board.cursor).type, 'integer');
  assert.equal(object(board.limit).maximum, 50);
  assert.equal(object(board.attemptId).type, 'string');
  assert.equal(object(board.key).type, 'string');
  if (management) {
    const task = schema('task').props;
    assert.equal(object(task.name).type, 'string');
    assert.equal(object(task.auto).const, true);
    assert.equal(object(task.goal).type, 'string');
    assert.equal(object(task.resume).type, 'boolean');
    assert.equal(object(object(task.ids).items).type, 'string');
  }
  if (actor === 'Coordinator') {
    const project = schema('project').props;
    for (const action of ['prepare', 'finish', 'decide', 'retireFailedDrafts', 'rework']) assert((object(project.action).enum as unknown[]).includes(action));
    assert.equal(object(project.reviewTicketId).type, 'string');
    const check = object(object(object(project.reviewChecks).items).properties);
    assert.equal(object(check.criterion).type, 'string');
    assert.equal(object(check.check).type, 'string');
    const ticket = schema('ticket').props;
    assert((object(ticket.action).enum as unknown[]).includes('diagnose'));
    assert.equal(object(ticket.version).type, 'integer');
    const specSchema = object(ticket.spec);
    const spec = object(specSchema.properties);
    assert.equal(object(spec.name).type, 'string');
    assert(Array.isArray(specSchema.required) && specSchema.required.includes('name'));
    assert.deepEqual(object(spec.access).enum, ['inspect', 'produce']);
    assert.equal(object(spec.awaitSnapshot).type, 'boolean');
    for (const key of obsolete) assert(!Object.hasOwn(spec, key), `Ticket spec exposes ${key}`);
  }
  if (actor !== 'Main') {
    const group = schema('group').props;
    for (const action of ['review', 'consume', 'withdraw', 'resolve']) assert((object(group.action).enum as unknown[]).includes(action));
    assert.deepEqual(object(group.resolution).enum, ['designate', 'propose', 'confirm', 'apply']);
    assert.equal(object(group.generation).type, 'integer');
  }
  if (!management) {
    const handoff = schema('handoff').props;
    assert.deepEqual(object(handoff.outcome).enum, ['ready', 'submit', 'blocked', 'pass', 'reject']);
    for (const key of ['paths', 'changeIds', 'outputs']) assert.equal(object(object(handoff[key]).items).type, 'string');
    const criteria = object(object(object(handoff.results).items).properties);
    assert.equal(object(criteria.criterion).type, 'string');
    assert.equal(object(criteria.observed).type, 'string');
    assert.equal(object(object(criteria.evidence).items).type, 'string');
    assert.equal(object(object(criteria.producerTicketIds).items).type, 'string');
  }
  if (actor === 'V') {
    const check = schema('review_check');
    assert.deepEqual(check.root.required, ['check']);
    assert.deepEqual(Object.keys(check.props), ['check']);
  }
  f.evidence.note('provider-wire-role-observed', { actor, tools, matched, functions: recorded });
}
