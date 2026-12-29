import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Json } from './p0-driver.ts';

export type TraceRow = Json & { seq: number; tMs: number; event: string };
export type Snapshot = Json & { seq: number };
export type TeamSnapshots = Record<'board' | 'files' | 'git', Snapshot[]>;
export type Launch = { start?: TraceRow; exit?: TraceRow };
const isRow = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
export const asRow = (value: unknown): Json | undefined => isRow(value) ? value : undefined;
export const asRows = (value: unknown): Json[] => Array.isArray(value) ? value.filter(isRow) : [];
export const str = (value: unknown) => typeof value === 'string' && value.length ? value : undefined;
export const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
export const point = ({ seq, tMs }: { seq: number; tMs: number }) => ({ seq, tMs });

const evidenceRef = (row: Snapshot) => ({ seq: row.seq, label: row.label });

function output(row?: TraceRow) {
  if (!row || row.error === true || typeof row.text !== 'string') return;
  const marker = row.text.lastIndexOf('\n{"conductorCollaboration":');
  try { return asRow(JSON.parse(marker < 0 ? row.text : row.text.slice(0, marker))); }
  catch { /* Native tools can return plain text. */ }
}

export function teamFacts(events: TraceRow[], snapshots: TeamSnapshots, launches: Launch[], issued: Map<string, TraceRow>, results: Map<string, TraceRow>) {
  const launchOf = (event: TraceRow) => launches.find(launch => launch.start && launch.start.seq <= event.seq &&
    (!launch.exit || event.seq <= launch.exit.seq));
  const boards = snapshots.board.map(row => ({ row, workspace: asRow(row.workspace), goal: str(asRow(row.workspace)?.goalId) }));
  const preparations = new Map<string, { row: Json; recorded: Snapshot; admitted?: Snapshot }>();
  const attempts = new Map<string, { row: Json; groupId: unknown; recorded: Snapshot }>();
  for (const { row, goal } of boards) {
    for (const preparation of [...asRows(asRow(row.jobActivity)?.items), ...asRows(row.preparations)]) {
      const id = str(preparation.id);
      if (!id || !str(preparation.goalId) || num(preparation.runEpoch) === undefined) continue;
      const prev = preparations.get(id);
      preparations.set(id, { row: preparation, recorded: row,
        admitted: prev?.admitted ?? (preparation.phase === 'admitted' ? row : undefined) });
    }
    for (const execution of asRows(row.executions)) {
      for (const attempt of [...asRows(execution.history), ...asRows(execution.attempts), ...asRows([execution.active])]) {
        const id = str(attempt.attemptId);
        if (id && goal) attempts.set(`${goal}/${id}`, { row: attempt, groupId: execution.groupId, recorded: row });
      }
    }
  }
  const entries = events.filter(row => (row.event === 'scripted-model-request' || row.event === 'model-provider-request') && row.first === true);
  const reads = [...results.values()].filter(row => {
    const path = str(asRow(row.args)?.path);
    return row.name === 'read' && row.error !== true && path && !isAbsolute(path) && !/^[a-z][\w+.-]*:/i.test(path) &&
      !path.split(/[/\\]/).includes('..');
  });
  const terminal = [
    ...[...results.values()].flatMap(row => row.name === 'wait' && typeof row.text === 'string'
      ? [...row.text.matchAll(/<task-result id="([^"]+)"[^>\r\n]*\bstatus="([^"]+)"/g)].map(match => ({ row, id: match[1], status: match[2] })) : []),
    ...events.flatMap(row => row.event === 'native-task-result-delivery' ? [{ row, id: str(row.nativeId), status: str(row.status) }] : []),
  ].sort((a, b) => a.row.seq - b.row.seq);
  const registered = [...results.values()].flatMap(row => row.name === 'task' && row.error !== true && typeof row.text === 'string'
    ? [...row.text.matchAll(/`([^`]+)` \(job `([^`]+)`\)/g)].map(match => ({ row, member: match[1], id: match[2] })) : []);
  const nativeDispatch = new Map<string, TraceRow[]>();
  for (const row of issued.values()) {
    const id = str(row.wireToolCallId ?? row.id);
    if (!id || row.name !== 'task' || row.actor !== 'Coordinator') continue;
    const matching = nativeDispatch.get(id);
    if (matching) matching.push(row);
    else nativeDispatch.set(id, [row]);
  }
  const candidates = [...preparations.values()].map(({ row, recorded, admitted }) => {
    const { id, goalId, runEpoch, callId, attemptId, executionId, group: groupId, member, name, phase, stage, outstanding } = row;
    const native = asRow(row.native);
    const attempt = typeof attemptId === 'string' && attempts.get(`${goalId}/${attemptId}`) || undefined;
    const exactAttempt = asRow(attempt?.row.nativeJob);
    const dispatches = typeof callId === 'string' ? nativeDispatch.get(callId) : undefined;
    const dispatch = dispatches?.length === 1 ? dispatches[0] : undefined;
    const jobIndex = num(row.itemIndex);
    const tasks = asRow(dispatch?.args)?.tasks;
    const instruction = Array.isArray(tasks) && jobIndex !== undefined ? asRow(tasks[jobIndex]) : undefined;
    const actor = dispatch && str(instruction?.name)?.trim() === name && typeof instruction?.task === 'string'
      ? dispatch.source === 'real-model' ? str(member) : /\bP0Actor_([A-Za-z0-9_]+):/.exec(instruction.task)?.[1] : undefined;
    const admissionVerified = str(attemptId) !== undefined && num(row.admittedAt) !== undefined && exactAttempt?.id === native?.id &&
      num(exactAttempt?.generation) !== undefined && exactAttempt?.generation === native?.generation && attempt?.groupId === groupId &&
      (attempt?.row.runEpoch === undefined || attempt.row.runEpoch === runEpoch);
    const acceptance = dispatch && registered.find(item => item.row.id === dispatch.id && item.id === native?.id &&
      (item.member === member || item.member === name));
    return { id, goalId, runEpoch, callId, executionId, attemptId, groupId, member, actor, name, phase, stage, outstanding,
      admissionVerified, waitMs: row.waitMs, waitEnded: row.waitEndedAt !== undefined, hostEvents: row.events, blocker: row.blocker,
      native, cancelledJob: row.cancelledJob, attempt, dispatch, acceptance, observed: evidenceRef(recorded), admitted: admitted && evidenceRef(admitted) };
  });
  const jobs = candidates.map(({ dispatch, attempt, acceptance, ...job }) => {
    const ownLaunch = dispatch && launchOf(dispatch);
    // A repeated actor name or native job ID is not a correlation key. A unique admitted task call in this launcher is required.
    const first = job.admissionVerified && dispatch && ownLaunch && job.actor &&
      candidates.filter(other => other.admissionVerified && other.actor === job.actor && other.dispatch && launchOf(other.dispatch) === ownLaunch).length === 1
      ? entries.find(entry => entry.actor === job.actor && entry.seq > dispatch.seq && launchOf(entry) === ownLaunch) : undefined;
    const firstRead = first && reads.find(read => read.actor === job.actor && read.seq > first.seq && launchOf(read) === ownLaunch &&
      !entries.some(next => next.actor === job.actor && next.seq > first.seq && next.seq < read.seq));
    const mounted = attempt && { cwd: attempt.row.cwd, mountGeneration: attempt.row.generation,
      inputVersions: attempt.row.inputVersions, rootIdentity: attempt.row.rootIdentity, observed: evidenceRef(attempt.recorded) };
    const jobTerminal = dispatch && ownLaunch && terminal.find(observation => observation.row.actor === dispatch.actor && observation.id === job.native?.id &&
      observation.status === job.native?.status && observation.row.seq > dispatch.seq && launchOf(observation.row) === ownLaunch &&
      !candidates.some(other => other.id !== job.id && other.native?.id === job.native?.id && other.dispatch && launchOf(other.dispatch) === ownLaunch));
    return { ...job, dispatch: dispatch && point(dispatch), dispatchRequestId: str(dispatch?.requestId),
      acceptance: acceptance && point(acceptance.row), launch: ownLaunch?.start?.seq,
      entry: first && point(first), firstRead: firstRead && { ...point(firstRead), toolCallId: firstRead.id, path: asRow(firstRead.args)?.path },
      nativeTerminal: jobTerminal && { ...point(jobTerminal.row), status: jobTerminal.status, receivedOn: jobTerminal.row.receivedOn }, mount: mounted };
  });
  const jobForTool = (row: TraceRow) => {
    const candidates = jobs.filter(job => job.entry && job.actor === row.actor && job.entry.seq <= row.seq && job.launch === launchOf(row)?.start?.seq &&
      !entries.some(next => next.actor === row.actor && next.seq > job.entry!.seq && next.seq <= row.seq));
    return candidates.length === 1 ? candidates[0] : undefined;
  };

  const groupSources = [...snapshots.board, ...events.filter(row => row.event === 'durable-group-observed')]
    .sort((a, b) => a.seq - b.seq);
  const groups = groupSources.flatMap(row => asRows(row.groups).flatMap(group => {
    const workspace = asRow(row.workspace), goal = str(workspace?.goalId);
    const id = str(group.groupId);
    if (!id || !goal) return [];
    const view = asRow(group.view);
    const cwd = str(group.cwd) ?? (view?.epoch === workspace?.runEpoch && view?.generation === group.mountGeneration ? str(view?.cwd) : undefined);
    return [{ groupId: id, goalId: goal, runEpoch: workspace?.runEpoch, head: group.head, syncedRev: group.syncedRev, target: workspace?.head,
      checkpointId: group.checkpointId, mountGeneration: group.mountGeneration, cwd, state: group.state,
      observed: { ...evidenceRef(row), stream: row.event === 'durable-group-observed' ? 'trace' : 'board' } }];
  }));
  const handoffIds = new Set<string>();
  for (const [id, issue] of issued) if (issue.name === 'handoff') handoffIds.add(id);
  for (const [id, result] of results) if (result.name === 'handoff') handoffIds.add(id);
  const observedHandoffs = [...handoffIds].map(toolCallId => {
    const issue = issued.get(toolCallId), result = results.get(toolCallId);
    const receipt = output(result);
    const request = issue?.name === 'handoff' ? issue : undefined;
    const bound = request && jobForTool(request);
    const args = asRow(request?.args);
    const expectedAttemptId = str(bound?.attemptId);
    const argumentOpKey = args?.opKey;
    const expectedOpKey = request && (argumentOpKey === undefined ? str(request.wireToolCallId ?? request.id) :
      typeof argumentOpKey === 'string' ? argumentOpKey : undefined);
    const succeeded = receipt?.state === 'succeeded' || result?.succeeded === true;
    const mismatches: string[] = [];
    if (succeeded && expectedAttemptId !== undefined && receipt?.attemptId !== expectedAttemptId) mismatches.push('issuing attempt');
    if (succeeded && expectedOpKey !== undefined && receipt?.opKey !== expectedOpKey) mismatches.push('issued operation key');
    if (succeeded && typeof args?.outcome === 'string' && receipt?.outcome !== args.outcome) mismatches.push('issued outcome');
    const issueBound = succeeded && typeof bound?.goalId === 'string' && Number.isSafeInteger(bound.runEpoch) &&
      expectedAttemptId !== undefined && expectedOpKey !== undefined && !mismatches.length;
    const exit = request && launchOf(request)?.exit;
    const exitCode = exit?.exit ?? exit?.exitCode;
    const interrupted = exit && (exit.signal || exit.cancelled || exit.timedOut || (typeof exitCode === 'number' && exitCode !== 0));
    const response = succeeded ? 'succeeded' : result?.error === true || receipt?.state === 'aborted' ? 'rejected'
      : result ? 'non-success-response' : interrupted ? 'interrupted' : 'no-result-observed';
    return { ...point(result ?? issue!), toolCallId, outcome: args?.outcome, response, actor: result?.actor ?? request?.actor, label: request?.label,
      argumentOpKey, expectedOpKey, expectedAttemptId, receipt, error: result?.error, issueBound, mismatches, goalId: bound?.goalId, runEpoch: bound?.runEpoch,
      attemptId: receipt?.attemptId, opKey: receipt?.opKey, batchId: receipt?.batchId, evidence: args?.evidence };
  }).sort((a, b) => a.seq - b.seq);
  const durableReceipts = boards.flatMap(({ row, goal }) => asRows(row.receipts).map(receipt => {
    const { attemptId, opKey, kind, state, result, runEpoch, expectedRevision, payloadDigest, authRev, mountGeneration, publishedRevision } = receipt;
    return { attemptId, opKey, kind, state, result, runEpoch, expectedRevision, payloadDigest, authRev, mountGeneration, publishedRevision,
      goalId: goal, observed: evidenceRef(row) };
  }));
  const publications = boards.flatMap(({ row, goal }) => [...asRows(row.publications), ...asRows(row.sealedBatches)].flatMap(batch =>
    typeof batch.batchId === 'string' ? [{ ...batch, goalId: goal, observed: evidenceRef(row) }] : []));
  const handoffs = observedHandoffs.map(received => {
    const { synchronization: _observedSync, ...returned } = received.receipt ?? {};
    const durable = received.issueBound ? durableReceipts.findLast(row => {
      if (row.attemptId !== received.expectedAttemptId || row.opKey !== received.expectedOpKey || row.goalId !== received.goalId ||
          row.runEpoch !== received.runEpoch || row.state !== 'succeeded' || (row.kind !== 'handoff' && row.kind !== 'contribution')) return false;
      const result = asRow(row.result);
      if (!result) return false;
      // Consumer synchronization can be retried after the reply. The success
      // envelope and the durable operation result itself must match exactly.
      const { synchronization: _durableSync, ...saved } = result;
      return isDeepStrictEqual(returned, { ...saved, state: row.state, attemptId: row.attemptId, opKey: row.opKey });
    }) : undefined;
    const target = str(received.receipt?.treeRef);
    if (received.receipt?.disposition !== 'published' || !target || !durable?.goalId) return { ...received, durable };
    const installed = new Map<string, (typeof groups)[number]>();
    for (const group of groups) {
      if (group.goalId === durable.goalId && (group.runEpoch === durable.runEpoch || durable.runEpoch === undefined) && group.cwd &&
          group.head === target && group.syncedRev === target && !installed.has(group.groupId)) installed.set(group.groupId, group);
    }
    return { ...received, durable, installedObservations: [...installed.values()] };
  });
  const goals = boards.flatMap(({ row, workspace, goal }) => row.goalPlan || row.goalHistory || row.feedback || row.completion || row.goalCompletions
    ? [{ goalId: goal, runEpoch: workspace?.runEpoch, coordinator: asRow(row.members)?.coordinator ?? workspace?.coordinatorMember,
      effective: row.goal, goalPlan: row.goalPlan, goalHistory: row.goalHistory, feedback: row.feedback, completion: row.completion ?? row.goalCompletions,
      snapshot: evidenceRef(row) }] : []);
  const plans = boards.flatMap(({ row, workspace, goal }) => asRows(row.plans).map(plan => ({ ...plan, goalId: goal,
    runEpoch: plan.runEpoch ?? workspace?.runEpoch, observed: evidenceRef(row) })));
  const syncStatus = boards.flatMap(({ row, goal }) => asRows(row.syncStatus).map(sync => ({ ...sync, goalId: goal, observed: evidenceRef(row) })));
  const mountedEvidence = events.filter(row => ['provider-mount-observed', 'historical-mounted-node', 'verified-integration-node-result',
    'external-input-settled-before-native-reads', 'publication-settled-before-consumer-reads', 'installed-native-id-reuse-probe',
    'late-writer-native-terminal-handle-retained', 'late-writer-proved-independent-progress', 'late-writer-last-handle-released',
    'observer-gap-confirmed', 'observer-gap-durable-input', 'sqlite-checkpoint-blocked-with-successful-publication', 'sqlite-checkpoint-released'].includes(row.event))
    .map(row => ({ event: row.event, seq: row.seq }));
  const receiptFailures = handoffs.flatMap(row => {
    if (row.response !== 'succeeded' || row.durable) return [];
    const reasons = [...row.mismatches];
    if (row.expectedAttemptId === undefined || !row.goalId || !Number.isSafeInteger(row.runEpoch)) reasons.push('unverified issuing attempt');
    if (row.expectedOpKey === undefined) reasons.push('unverified operation key');
    if (row.issueBound) reasons.push('no exact durable success receipt');
    return [{ toolCallId: row.toolCallId, reasons }];
  });
  return { jobs, jobForTool, goals, plans, groupObservations: groups, syncStatus, publications, handoffs, receiptFailures, durableReceipts, mountedEvidence,
    nativeAccepted: registered.map(({ row, member, id }) => ({ ...point(row), toolCallId: row.id, parent: row.actor, member, id })),
    nativeTerminals: terminal.map(({ row, id, status }) => ({ ...point(row), toolCallId: row.id, receivedOn: row.receivedOn, parent: row.actor, id, status })),
    fileObservations: snapshots.files.map(row => ({ ...evidenceRef(row), root: row.root, paths: Object.keys(asRow(row.files) ?? {}) })),
    git: { before: snapshots.git[0], final: snapshots.git.at(-1), observations: snapshots.git.map(evidenceRef) } };
}
