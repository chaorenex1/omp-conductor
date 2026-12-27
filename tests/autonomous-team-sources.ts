import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { normalize, stoppedBoard, type InstalledFixture } from './autonomous-team-evidence.ts';
import { setPeers } from './autonomous-team-peers.ts';
import { actorInput, assertPublished, expertRow, finishPlan, fixturePrompt, initializeGoal, initPlan, inspectNative,
  installNativeFaultPreload, makeGroup, nativeDenial } from './autonomous-team-scripted.ts';
import { call, edit, frontendVariant, json, original, rpc, shell, variant, write, x, type Driver, type Json } from './p0-driver.ts';
import { arrived, assertFiles, board, finished, handoff, launch, marked, native, object, project, rejected, reportOnly, result, rows,
  run, scripted, snapshot, string, wait, type Script } from './p1-live-driver.ts';

const teamTools = { board: true, board_query: true, team_todo: true, handoff: true, project: true };
const goal = fixturePrompt('Compare native role capabilities, verify the exact fixture changes, and do not commit.');
const actors = ['RestrictedReader', 'ExpandedEditor', 'TemporaryExpert'] as const;
type Actor = typeof actors[number];
const definitions = { RestrictedReader: 'source-restricted', ExpandedEditor: 'source-expanded', TemporaryExpert: undefined } as const;
const instructions = { RestrictedReader: 'Check the fixture as a specialist in read-only inspection.',
  ExpandedEditor: 'Check the fixture as a specialist in structural rewrites and integration.' } as const;
const absent = 'source-no-such-agent';
const replaceable = 'source-replaceable';
const originalVariant = 'baseline-p0';
const unchangedSource = `export const branchValue = "${originalVariant}";\n`;
const expandedSource = 'export const branchValue = "source-expanded";\n';
const temporarySource = 'export const branchValue = "source-temporary";\n';
const changedRequest = 'request=source-temporary\nresponse=old\n';
const deniedPath = 'src/disallowed-by-native-agent.txt';
const question = 'What branch value should the structural rewrite and its integration test preserve?';
const reply = 'Use the verified source-expanded branch value for the structural rewrite.';
const allowedFailure = /not found|not enabled|not available|not permitted|unknown tool|unavailable|disabled/i;
const ircLimitation = 'Native IRC is unavailable for this Agent because OMP did not enable its write tool.';

function definition(name: string, tools: string[], body: string) {
  return `---\nname: ${name}\ndescription: Disposable installed source parity fixture\nmodel: "@task"\ntools: [${tools.join(', ')}]\n---\n${body}\n`;
}

function batch(label: string, entries: readonly (readonly [string, string?])[]) {
  return call('task', { context: 'Use the native tools enabled by the disposable profile.', tasks: entries.map(([name, agent]) => ({
    name, ...(agent === undefined ? {} : { agent }), task: `P0Actor_${name}: Check the requested capability in your own workspace.`,
    solutionSpace: 'Use actual native calls; do not bypass the active tool policy.',
  })) }, label);
}

function* drain(label: string) {
  let output = '';
  for (let n = 0; n < 5; n++) {
    output = yield* native(wait(`${label}-${n}`));
    if (!output.includes('## Still Running')) return;
  }
  assert.doesNotMatch(output, /## Still Running/, label);
}

function* rewrite(actor: Actor, path: string, next: string) {
  yield* inspectNative(path, `${actor}-initial-ast-bytes`, unchangedSource);
  const preview = yield* native(call('ast_edit', { paths: [path], ops: [{ pat: `"${originalVariant}"`, out: `"${next}"` }] }, `${actor}-ast-preview`));
  assert.match(preview, /Staged as a proposal/);
  yield* native(call('resolve', { reason: 'Apply the checked structural rewrite to the disposable fixture.' }, `${actor}-ast-apply`));
  yield* inspectNative(path, `${actor}-verified-ast-write`, `export const branchValue = "${next}";\n`);
}

export async function sourceParity(f: InstalledFixture) {
  const profile = join(f.profile, 'agents');
  mkdirSync(profile);
  writeFileSync(join(profile, `${definitions.RestrictedReader}.md`), definition(definitions.RestrictedReader, ['read'], instructions.RestrictedReader));
  writeFileSync(join(profile, `${definitions.ExpandedEditor}.md`), definition(definitions.ExpandedEditor,
    ['read', 'write', 'bash', 'ast_edit'], instructions.ExpandedEditor));
  const replacementFile = join(profile, `${replaceable}.md`);
  writeFileSync(replacementFile, definition(replaceable, ['read'], 'Inspect the original definition without a write tool.'));
  const replacementText = definition(replaceable, ['read', 'write'], 'Replacement definition with an intentionally different tool set.');
  const configPath = join(f.profile, 'config.yml');
  const config = json(readFileSync(configPath, 'utf8'));
  // Both sessions expose native actions directly; nothing is silently compared via its Bash mount.
  writeFileSync(configPath, JSON.stringify({ ...config, tools: { ...object(config.tools), commands: false },
    task: { ...object(config.task), batch: true, steps: false, maxRecursionDepth: 3 } }));
  setPeers(f, true);
  const preload = join(import.meta.dir, 'autonomous-team-source-observer.ts');
  const placementPath = join(f.evidence.dir, 'source-placement.jsonl');
  const stockTools = new Map<Actor, string[]>();
  const managedTools = new Map<Actor, string[]>();
  const sources = new Map<Actor, Json>();
  const active = new Map<Actor, Json>();
  const configs = readFileSync(configPath, 'utf8');
  const before = f.gitState('stock-role-comparison-baseline');

  async function compare(managed: boolean) {
    const label = managed ? 'managed' : 'stock';
    const tools = managed ? managedTools : stockTools;
    const messages = new Set<string>();
    let nativeRestrictedResult: string | undefined;
    const release = Promise.withResolvers<void>();
    const rosterReady = Promise.withResolvers<void>();
    // Keep the first host slots occupied so the comparison actors (not just a load fixture) land on an actual Worker.
    const slots = f.workerThreads ? Array.from({ length: 8 }, (_, index) => `SourceSlot${index + 1}`) : [];
    const comparisonSteps = actors.map(name => [name, definitions[name]] as const);
    const docket = 'source-active-roster';
    const peer = (name: Actor) => string(active.get(name)?.address);
    const disposePreload = managed ? installNativeFaultPreload(f, preload) : undefined;
    f.plain = !managed;
    if (!managed) f.stockPreload = preload;
    Object.assign(f.env, {
      ACCEPTANCE_ROLE_MODULE: managed ? join(f.packageRoot, 'src', 'host', 'route.ts')
        : join(dirname(f.installedCli), 'task', 'executor.ts'),
      ACCEPTANCE_ROLE_TRACE: placementPath, ACCEPTANCE_ROLE_RUN: label,
      ACCEPTANCE_REPLACEMENT_FILE: replacementFile, ACCEPTANCE_REPLACEMENT_TEXT: replacementText,
    });
    const d: Driver = scripted(f, {
      async *Main() {
        yield* native(launch('SourceLead', 'P0Actor_Coordinator: Run the two-level native role comparison.', `${label}-lead`));
        await finished(d, 'Coordinator');
        yield* drain(`${label}-lead-drain`);
      },
      async *Coordinator() {
        if (managed) {
          yield* initializeGoal(f, goal, ['Do not create a Git commit.']);
          if (slots.length) yield* run(makeGroup('RoleLoad', slots));
          for (const role of actors) yield* run(makeGroup(`${role}View`, [role]));
          const listed = rows((yield* snapshot(f, board('role-definitions-before', { action: 'roles' }))).roles);
          for (const agent of [definitions.RestrictedReader, definitions.ExpandedEditor, replaceable]) {
            const definition = object(listed.find(row => row.name === agent));
            assert.equal(definition.source, 'user');
            assert.match(string(definition.digest), /^[a-f\d]{64}$/);
          }
          yield* nativeDenial((yield batch('missing-definition-call', [['NoSuchSource', absent]])).text, /Unknown agent.*source-no-such-agent/i, 'missing-definition');
        }
        if (slots.length) {
          yield* native(batch(`${label}-occupy-native-slot`, slots.map(name => [name] as const)));
          await Promise.all(slots.map(name => arrived(d, `${name}-held`)));
        }
        yield* native(batch(`${label}-role-dispatch`, comparisonSteps));
        if (managed) {
          await Promise.all(actors.map(actor => arrived(d, `${actor}-start`)));
          const state = yield* snapshot(f, board(docket));
          for (const actor of actors) {
            const expert = expertRow(state, actor);
            assert.notEqual(expert.cwd, f.cwd);
            assert.equal(expert.goalRevision, 1);
            assert.deepEqual(expert.roleSource, sources.get(actor));
            active.set(actor, expert);
          }
          assert.equal(new Set(actors.map(actor => active.get(actor)?.cwd)).size, actors.length);
          rosterReady.resolve();
        }
        await Promise.all(actors.map(actor => finished(d, actor)));
        if (managed) {
          yield* nativeDenial((yield batch('replaced-definition-call', [['ReplacedSource', replaceable]])).text,
            /(?:live OMP Agent definition or capability policy changed:|selected OMP Agent definition changed (?:after native preflight:|or was not pinned for)|routed OMP Agent definition changed for) source-replaceable[.;]/i,
            'replaced-definition');
          const previous = rows(result(d, 'role-definitions-before').roles).find(row => row.name === replaceable);
          const current = rows((yield* snapshot(f, board('role-definitions-after', { action: 'roles' }))).roles).find(row => row.name === replaceable);
          assert(previous && current);
          assert.notEqual(current.digest, previous.digest);
          assert.deepEqual(current.tools, ['read', 'write']);
        }
        release.resolve();
        await Promise.all(slots.map(name => finished(d, name)));
        yield* drain(`${label}-native-results`);
        if (managed) {
          assert.equal(nativeRestrictedResult?.match(/<output>\s*([\s\S]*?)\s*<\/output>/)?.[1], ircLimitation,
            'The coordinator did not receive the IRC limitation in the completed native task result');
          f.evidence.note('restricted-native-task-completion-observed', { result: nativeRestrictedResult });
        }
      },
      async *RestrictedReader() {
        const plan = managed ? yield* initPlan('RestrictedReader', 'Inspect and report without a native file writer.') : undefined;
        if (managed) {
          await rosterReady.promise;
          yield* useProject(d, 'RestrictedReader', 'TemporaryExpert');
        }
        yield* inspectNative(x, 'RestrictedReader-native-read', original);
        rejected(yield marked(write(deniedPath, 'This write must not run.\n'), 'RestrictedReader-denied-write'), allowedFailure);
        if (!managed || !plan) return;
        rejected(yield marked(write(peer('TemporaryExpert'), 'A restricted tool must not deliver this message.'), 'RestrictedReader-denied-irc'), allowedFailure);
        assertFiles(f, 'restricted-role-no-unlisted-write', string(active.get('RestrictedReader')?.cwd), { [deniedPath]: null });
        yield* finishPlan('RestrictedReader', plan);
        reportOnly(yield* run(handoff('RestrictedReader-report', 'submit', { summary: 'Verified the fixture bytes without changing the workspace.' })));
      },
      async *ExpandedEditor() {
        const plan = managed ? yield* initPlan('ExpandedEditor', 'Verify the approved structural rewrite and ask the integration peer.') : undefined;
        if (managed) await rosterReady.promise;
        yield* rewrite('ExpandedEditor', frontendVariant, 'source-expanded');
        if (!managed || !plan) return;
        yield* native(marked(write(peer('TemporaryExpert'), question), 'named-native-irc-request'));
        await arrived(d, 'temporary-native-irc-reply');
        yield* run(project('view', {}, 'named-after-native-irc'));
        assert(messages.has(`ExpandedEditor:${reply}`), 'The named expert did not receive the temporary expert’s IRC reply');
        assertFiles(f, 'named-ast-write-before-handoff', string(active.get('ExpandedEditor')?.cwd), { [frontendVariant]: expandedSource });
        yield* finishPlan('ExpandedEditor', plan);
        assertPublished(yield* run(handoff('ExpandedEditor-report', 'submit', { paths: [frontendVariant] })), [frontendVariant]);
      },
      async *TemporaryExpert() {
        const plan = managed ? yield* initPlan('TemporaryExpert', 'Search, edit, run Node and submit the files from the verified root.') : undefined;
        if (managed) {
          await rosterReady.promise;
          yield* useProject(d, 'TemporaryExpert', 'RestrictedReader');
        } else {
          // Stock local tasks may share the real root. Capture the restricted read before editing the same input.
          await arrived(d, 'RestrictedReader-native-read');
        }
        assert.match(yield* native(call('grep', { pattern: 'request=old', path: x }, 'TemporaryExpert-native-grep')), /request=old/);
        yield* inspectNative(x, 'TemporaryExpert-read-before-native-edit', original);
        yield* native(marked(edit(x, 'request=old', 'request=source-temporary'), 'TemporaryExpert-native-edit'));
        yield* inspectNative(x, 'TemporaryExpert-verified-native-edit', changedRequest);
        yield* rewrite('TemporaryExpert', variant, 'source-temporary');
        const actual = yield* native(marked(shell('node probe.cjs'), 'TemporaryExpert-native-node'));
        const location = json(string(/^P0_ROOT (\{[^\r\n]+\})/m.exec(actual)?.[1]));
        f.evidence.note('native-role-node-root', { comparison: label, ...location });
        if (!managed || !plan) return;
        const mounted = resolve(string(active.get('TemporaryExpert')?.cwd));
        const observed = resolve(string(location.cwd));
        if (process.platform === 'win32') assert.equal(observed.toLowerCase(), mounted.toLowerCase());
        else assert.equal(observed, mounted);
        await arrived(d, 'named-native-irc-request');
        yield* run(project('view', {}, 'temporary-after-native-irc'));
        assert(messages.has(`TemporaryExpert:${question}`), 'The temporary expert did not receive the named expert’s IRC message');
        assert(!messages.has('TemporaryExpert:A restricted tool must not deliver this message.'));
        yield* native(marked(write(peer('ExpandedEditor'), reply), 'temporary-native-irc-reply'));
        await arrived(d, 'ExpandedEditor-report');
        assertFiles(f, 'temporary-native-writes-before-handoff', string(active.get('TemporaryExpert')?.cwd), { [x]: changedRequest, [variant]: temporarySource });
        yield* finishPlan('TemporaryExpert', plan);
        assertPublished(yield* run(handoff('TemporaryExpert-report', 'submit', { paths: [variant, x] })), [variant, x]);
      },
      ...Object.fromEntries(slots.map(name => [name, async function* (): Script {
        yield* inspectNative(x, `${name}-held`, original);
        await release.promise;
      }])),
    }, turn => {
      actorInput(f, turn);
      if (managed && turn.actor === 'Coordinator' && !nativeRestrictedResult) {
        const envelope = /<task-result id="SourceLead\.RestrictedReader" agent="source-restricted" status="completed"[^>]*>[\s\S]*?<\/task-result>/;
        nativeRestrictedResult = envelope.exec(normalize(turn.previous?.text ?? ''))?.[0] ?? envelope.exec(normalize(turn.text))?.[0];
      }
      const actor = actors.find(actor => actor === turn.actor);
      if (!actor) return;
      for (const text of [question, reply, 'A restricted tool must not deliver this message.']) {
        if (turn.text.includes(text)) messages.add(`${actor}:${text}`);
      }
      if (turn.index) return;
      const sent = normalize(turn.wire.instructions.join('\n\n'));
      for (const operation of ['workspace_writeback', 'git_commit', 'git_diff', 'Main must approve', 'independent reviewer required']) {
        assert(!sent.includes(operation), `Retired instruction surfaced for ${actor}: ${operation}`);
      }
      if (actor !== 'TemporaryExpert') assert.equal(sent.split(instructions[actor]).length - 1, 1);
      assert.equal(new Set(turn.tools).size, turn.tools.length);
      const collaborative = turn.tools.filter(tool => Object.hasOwn(teamTools, tool)).toSorted();
      assert.deepEqual(collaborative, managed ? Object.keys(teamTools).sort() : []);
      const native = turn.tools.filter(tool => !Object.hasOwn(teamTools, tool)).toSorted();
      tools.set(actor, native);
      if (actor === 'RestrictedReader') assert(!native.some(name => ['write', 'edit', 'ast_edit', 'bash', 'resolve'].includes(name)), native.join(', '));
      else for (const name of ['ast_edit', 'write', 'bash', 'resolve']) assert(native.includes(name), `${actor} lacks ${name}: ${native.join(', ')}`);
      if (managed) {
        assert.equal(/^Current team expert: ([^\r\n]+)\.$/m.exec(sent)?.[1], `SourceLead.${actor}`);
        const source = json(string(/^Expert role source: (\{[^\r\n]+\})\.$/m.exec(sent)?.[1]));
        assert.equal(source.kind, actor === 'TemporaryExpert' ? 'task' : 'agent');
        assert.equal(source.name, definitions[actor] ?? 'task');
        assert.equal(source.source, actor === 'TemporaryExpert' ? 'bundled' : 'user');
        assert.match(string(source.digest), /^[a-f\d]{64}$/);
        sources.set(actor, source);
        assert.match(sent, actor === 'RestrictedReader' ? /Native team IRC is unavailable:.*did not enable write/i : /Native team IRC is available through write/i);
        const projectTool = turn.wire.functions.find(tool => tool.name === 'project');
        assert(projectTool, 'The native provider was not offered project queries');
        const parameters = JSON.stringify(projectTool.parameters);
        assert.match(parameters, /"view"/);
        assert.match(parameters, /"history"/);
        assert.doesNotMatch(parameters, /"(?:update|complete|baseline|create|finish)"/);
      }
      f.evidence.model({ source: 'fixed-input', boundary: 'source-comparison', comparison: label, actor, native, collaborative,
        system: turn.wire.instructions, user: turn.text, tools: turn.wire.functions });
    });
    if (managed) d.finalText = { RestrictedReader: ircLimitation };
    d.allowUnlisted = step => step.label === 'RestrictedReader-denied-write' || step.label === 'RestrictedReader-denied-irc' ||
      step.label?.endsWith('-denied-group') === true;
    try { await rpc(d, goal); }
    finally {
      release.resolve();
      rosterReady.resolve();
      d.stop();
      disposePreload?.();
      f.stockPreload = undefined;
      f.plain = false;
    }
    assert(!d.entered.has('NoSuchSource') && !d.entered.has('ReplacedSource'));
  }

  await compare(false);
  // The same profile and tracked input bytes are reused; stock local mode may have changed these paths.
  for (const [path, bytes] of [[x, original], [variant, unchangedSource], [frontendVariant, unchangedSource]] as const) {
    const file = join(f.cwd, path);
    if (readFileSync(file, 'utf8') !== bytes) writeFileSync(file, bytes);
  }
  unchangedIndexAndRef(f, 'stock-role-comparison-restored', before);
  assertFiles(f, 'managed-starts-from-identical-input', f.cwd, { [x]: original, [variant]: unchangedSource, [frontendVariant]: unchangedSource, [deniedPath]: null });
  assert.equal(readFileSync(configPath, 'utf8'), configs);
  await compare(true);

  const placements = readFileSync(placementPath, 'utf8').trim().split('\n').map(json);
  for (const actor of actors) {
    assert.deepEqual(managedTools.get(actor), stockTools.get(actor), `Actual native tool set changed for ${actor}`);
    for (const comparison of ['stock', 'managed']) {
      const observed = placements.filter(row => row.event === 'native-session-prompt' && row.comparison === comparison && row.member === `SourceLead.${actor}`);
      assert(observed.length > 0, `No actual ${comparison} placement: ${actor}`);
      for (const row of observed) {
        assert(Number.isSafeInteger(row.threadId));
        assert.equal(Number(row.threadId) > 0, !!f.workerThreads, `Unexpected ${comparison} placement: ${JSON.stringify(row)}`);
        if (comparison === 'managed') assert.equal(row.cwd, active.get(actor)?.cwd);
      }
    }
  }
  assert.equal(placements.filter(row => row.event === 'definition-replaced-after-native-preflight').length, 1);
  assert(!placements.some(row => /\.(NoSuchSource|ReplacedSource)$/.test(String(row.member))));
  const saved = stoppedBoard(f, 'native-source-handoffs-after-exit');
  const batches = rows(saved.board.sealedBatches);
  for (const [actor, paths] of [['RestrictedReader', []], ['ExpandedEditor', [frontendVariant]], ['TemporaryExpert', [variant, x]]] as const) {
    const attemptId = active.get(actor)?.attemptId;
    const execution = saved.executions.find(row => row.name === actor);
    const attempt = execution?.attempts.find(row => row.attemptId === attemptId);
    assert(attempt && attemptId);
    assert.deepEqual(attempt.roleSource, sources.get(actor));
    assert.deepEqual(batches.filter(batch => batch.producerAttemptId === attemptId).map(batch => batch.paths), [paths]);
    if (paths.length) assert(saved.receipts.some(row => row.attemptId === attemptId && row.opKey === `${actor}-report` && row.state === 'succeeded'));
  }
  assertFiles(f, 'native-out-of-list-writes-landed', f.cwd, { [x]: changedRequest, [variant]: temporarySource, [frontendVariant]: expandedSource, [deniedPath]: null });
  unchangedIndexAndRef(f, 'source-parity-did-not-commit', before);
}

function* useProject(d: Driver, actor: Actor, other: Actor) {
  assert.equal((yield* run(board(`${actor}-board`))).goal, goal);
  const plans = rows((yield* run(board(`${actor}-board-query`, { action: 'plans', member: other }))).plans);
  assert.equal(plans.length, 1);
  const otherPlan = object(result(d, `${other}-start`).plan);
  const otherItem = rows(rows(otherPlan.list)[0]?.items)[0]!;
  assert.equal((yield* run(project('view', {}, `${actor}-goal`))).goal, goal);
  assert.deepEqual(rows((yield* run(project('history', {}, `${actor}-history`))).history).map(entry => object(entry.source).text), [goal]);
  rejected(yield call('team_todo', { op: 'done', itemId: otherItem.itemId, revision: otherPlan.revision }, `${actor}-denied-peer-plan`),
    /not found|unknown|not in|revision|does not belong/i);
  rejected(yield project('update', { text: 'Unauthorized update', revision: 1, source: 'feedback:1' }, `${actor}-denied-goal`), /action|invalid|permission|expert/i);
  rejected(yield call('group', { action: 'create', name: 'DeniedExpertGroup' }, `${actor}-denied-group`), allowedFailure);
}

function unchangedIndexAndRef(f: InstalledFixture, label: string, before: Json) {
  const after = f.gitState(label);
  for (const key of ['head', 'ref', 'refs', 'index', 'indexBytes', 'staged'] as const) {
    assert.deepEqual(after[key], before[key], `${label}: ${key}`);
  }
}
