import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import { Evidence, Fixture, json, type Json } from './p0-driver.ts';
import { object, rows } from './p1-live-driver.ts';

export const nativeBan = 'No TODO tracking, no progress updates.';
export const quote = `Literal quotation for the fixture: ${nativeBan}`;
export const normalize = (text: string) => text.replaceAll('\r\n', '\n');
export const outputSchema = { type: 'object', properties: { observed: { type: 'string' } }, required: ['observed'], additionalProperties: false };

export class InstalledFixture extends Fixture {
  declare readonly evidence: LiveEvidence;
  plain = false;
  stockPreload?: string;
  structured = false;
  keepSessions = false;
  launcherOverride?: string;
  model = 'p0/driver';
  readonly packageRoot: string;
  readonly installedCli: string;

  constructor(evidence: LiveEvidence, config?: ConstructorParameters<typeof Fixture>[1]) {
    super(evidence, config);
    this.packageRoot = dirname(dirname(evidence.launcher));
    this.installedCli = createRequire(evidence.launcher).resolve('@oh-my-pi/pi-coding-agent/cli.js');
  }

  args(plain = this.plain) {
    const args = super.args(false);
    if (plain) args.splice(0, 2, process.execPath, '--no-env-file', '--no-install',
      ...(this.stockPreload ? ['--preload', this.stockPreload] : []), this.installedCli);
    else if (this.launcherOverride) args[1] = this.launcherOverride;
    args[args.indexOf('--model') + 1] = this.model;
    if (this.structured) args.push('--output-schema', JSON.stringify(outputSchema));
    if (this.keepSessions) args.splice(args.indexOf('--no-session'), 1, '--session-dir', join(this.dir, 'sessions'));
    return args;
  }

  promptAsset(path: string) {
    return normalize(readFileSync(join(this.packageRoot, 'prompts', path), 'utf8')).trim();
  }
}

// The entire project and profile are fixtures. Only the optional provider key is secret;
// reasoning and credential fields are excluded even if a provider echoes them in a payload.
export class LiveEvidence extends Evidence {
  readonly secret = process.env.OMP_CONDUCTOR_MODEL_KEY;

  cleanValue(value: unknown): unknown {
    if (typeof value === 'string') {
      return this.secret ? value.replaceAll(this.secret, '[REDACTED]') : value;
    }
    if (Array.isArray(value)) return value.filter(item => !item || typeof item !== 'object' ||
      !/^(thinking|reasoning|redacted_thinking)$/.test(String(Reflect.get(item, 'type')))).map(item => this.cleanValue(item));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) =>
      !/^(authorization|.*(?:credential|api[_-]?key|reasoning|thinking).*|(?:hostMain|parent|actor)?sid|session(?:Id|File)?)$/i.test(key))
      .map(([key, item]) => [key, this.cleanValue(item)]));
  }

  note(event: string, fields: Json = {}) { super.note(event, this.cleanValue(fields) as Json); }
  snapshot(name: 'board' | 'files' | 'git' | 'usage', row: Json) { super.snapshot(name, this.cleanValue(row) as Json); }
  saveStatus(status: string, details?: string) { super.saveStatus(status, this.cleanValue(details) as typeof details); }
  model(row: Json) {
    appendFileSync(join(this.dir, 'model.jsonl'), JSON.stringify(this.cleanValue({ seq: this.trace.length, ...row })) + '\n');
  }
}

export function assertInstructions(f: InstalledFixture, role: 'Main' | 'Coordinator' | 'Expert' | 'Plain', instructions: string[]) {
  const sent = normalize(instructions.join('\n\n'));
  const main = f.promptAsset('main.md');
  const coordinator = f.promptAsset('coordinator.md');
  const expert = f.promptAsset('expert.md');
  const planning = f.promptAsset('collaboration/planning.md');
  const roleAssets = [main.split(/^@\.\//m)[0]!.trim(), coordinator, expert];
  for (const [i, section] of roleAssets.entries()) {
    const expected = role === (['Main', 'Coordinator', 'Expert'] as const)[i];
    assert.equal(sent.split(section).length - 1, Number(expected), `${role}: wrong count of role instructions ${section.slice(0, 60)}`);
  }
  const count = (section: string) => sent.split(section).length - 1;
  if (role === 'Main') {
    for (const include of main.matchAll(/^@\.\/(.+\.md)\s*$/gm)) assert.equal(count(f.promptAsset(include[1]!)), 1, `Main includes ${include[1]}`);
    assert.equal(count(planning), 0);
  } else if (role === 'Plain') {
    assert.equal(count(planning), 0);
    assert(count(nativeBan) > 0, 'Unmodified native subagent prohibition absent');
  } else {
    assert.equal(count(nativeBan), 0, `${role}: native personal-TODO constraint still prohibits project targets`);
    assert.equal(count(planning), 1, `${role}: project planning instructions are duplicated or absent`);
    for (const section of ['communication', 'handoff']) assert.equal(count(f.promptAsset(`collaboration/${section}.md`)), 1);
  }
  return sent;
}

export function savedGoal(db: Database, format = currentGoalFormat) {
  const row = db.query<{ id: number; format: number; snapshot: string }, []>(
    'SELECT id, format, snapshot FROM goals ORDER BY id DESC LIMIT 1',
  ).get();
  assert(row, 'No durable goal in the installed launcher database');
  assert.equal(row.format, format);
  return { ...row, board: object(json(row.snapshot).board) };
}

export function readSavedBoard(f: Fixture) {
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  return savedGoal(db).board;
}

export function stoppedBoard(f: Fixture, label: string, format = currentGoalFormat) {
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  const row = savedGoal(db, format);
  const { board } = row;
  const workspace = object(board.workspace);
  const plans = rows(board.todos ?? []);
  const control: Json = board.control ? object(board.control) : {};
  const feedback = rows(control.feedback ?? []);
  const tickets = rows(board.tickets);
  const executions = rows(board.executions ?? []).map(({ id, name, groupId, history, active }) => ({
    id, name, groupId, attempts: [...rows(history), ...(active ? [object(active)] : [])],
  }));
  const receipts = db.query<{ attempt_id: string; key: string; payload: string }, [string]>(
    'SELECT attempt_id, key, payload FROM workspace_receipts WHERE goal_id = ? ORDER BY attempt_id, key',
  ).all(String(workspace.goalId)).map(({ attempt_id: attemptId, key, payload }) => {
    const { kind, state, result } = json(payload);
    return { attemptId, opKey: key, kind, state, result };
  });
  const goalPlan = board.goalPlan ? object(board.goalPlan) : undefined;
  const goal = goalPlan?.text ?? board.goal;
  f.evidence.snapshot('board', { label, format: row.format, databaseGoal: row.id, goal, goalPlan,
    ...(goal === board.goal ? {} : { historicalOriginal: board.goal }),
    workspace: { goalId: workspace.goalId, runEpoch: workspace.runEpoch, goalRev: workspace.goalRev, mode: workspace.mode },
    closed: board.closed, controlMode: control.mode, supervision: board.supervision, goalHistory: board.goalHistory,
    goalCompletions: board.goalCompletions, publications: board.publications, sealedBatches: board.sealedBatches,
    plans, tickets, executions, receipts, feedback });
  assert.equal(workspace.mode, f.evidence.mode);
  return { board, plans, tickets, workspace, receipts, feedback, executions };
}

export function modelConfig(f: InstalledFixture, endpoint: URL, modelId: string) {
  f.model = `p0/${modelId}`;
  const config = join(f.profile, 'config.yml');
  const before = json(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...before, modelRoles: { default: f.model, task: `${f.model}:off`, smol: f.model } }));
  writeFileSync(join(f.profile, 'models.yml'), JSON.stringify({ providers: { p0: {
    baseUrl: `${endpoint}v1`, api: 'openai-completions', auth: 'none',
    compat: { wrapToolResultJson: true, supportsStrictMode: true, supportsDeveloperRole: false },
    models: [{ id: modelId, name: 'Local acceptance model', contextWindow: 128000, maxTokens: 8192, supportsTools: true }],
  } } }));
}

export type WireMessage = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] };
export type WireRequest = { messages: WireMessage[]; tools?: { function?: { name?: string } }[] };
export function wireText(message: WireMessage): string {
  if (typeof message.content === 'string') return message.content;
  return Array.isArray(message.content) ? message.content.flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n') : '';
}