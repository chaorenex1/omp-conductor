import type { Json } from './p0-driver.ts';
import { asRow, asRows, num, point, str, teamFacts, type Launch, type TeamSnapshots, type TraceRow } from './team-trace-facts.ts';

type Point = { seq: number; tMs: number };
type Segment = { kind: string; start: Point; end: Point; elapsedMs: number; actor?: string; ref?: string; observation: string };

export function teamWaitChain<T extends string>(trace: readonly Json[], snapshots: TeamSnapshots, status: T) {
  const events = trace.filter((row): row is TraceRow => typeof row.event === 'string' && num(row.seq) !== undefined && num(row.tMs) !== undefined);
  const at = new Map<number, TraceRow>(), byEvent = new Map<string, TraceRow[]>();
  for (const row of events) {
    at.set(row.seq, row);
    const family = byEvent.get(row.event);
    if (family) family.push(row);
    else byEvent.set(row.event, [row]);
  }
  const of = (event: string) => byEvent.get(event) ?? [];
  const indexed = (event: string) => new Map(of(event).flatMap(row => typeof row.id === 'string' ? [[row.id, row] as const] : []));
  const segments: Segment[] = [];
  const causal: { from: number; to: number; reason: string }[] = [];
  const span = (kind: string, from: Point | undefined, to: Point | undefined, observation: string, actor?: string, ref?: string) => {
    if (!from || !to || from.seq >= to.seq || from.tMs > to.tMs) return;
    const segment = { kind, start: point(from), end: point(to), elapsedMs: to.tMs - from.tMs, actor, ref, observation };
    segments.push(segment);
    return segment;
  };
  const link = (from: Point | undefined, to: Point | undefined, reason: string) => {
    if (from && to && from.seq < to.seq) causal.push({ from: from.seq, to: to.seq, reason });
  };

  const launches: Launch[] = [];
  const pending = new Map<string, Launch>();
  for (const event of events) {
    const boundary = /^(rpc|pty|print)-(spawn|exit)$/.exec(event.event);
    if (!boundary) continue;
    const transport = boundary[1]!;
    if (boundary[2] === 'spawn') {
      const launch = { start: event };
      launches.push(launch);
      pending.set(transport, launch);
    } else {
      const launch = pending.get(transport);
      if (launch && (event.pid == null || launch.start?.pid == null || event.pid === launch.start.pid)) {
        launch.exit = event;
        pending.delete(transport);
      } else launches.push({ exit: event });
    }
  }
  const issued = indexed('tool-issued'), results = indexed('tool-result');
  const requests = indexed('scripted-model-request'), responses = indexed('scripted-model-response');
  for (const [id, request] of indexed('model-provider-request')) requests.set(id, request);
  for (const [id, response] of indexed('model-provider-response')) responses.set(id, response);
  const modelMainCalls = new Map<string, TraceRow[]>();
  for (const row of of('model-tool-issued')) {
    if (typeof row.captureId !== 'string' || typeof row.order !== 'number' || typeof row.wireToolCallId !== 'string') continue;
    const id = `model/${row.captureId}/tool/${row.order}`;
    const call = { ...row, id, source: 'real-model' };
    issued.set(id, call);
    if (row.actor === 'Main') {
      const matching = modelMainCalls.get(row.wireToolCallId);
      if (matching) matching.push(call);
      else modelMainCalls.set(row.wireToolCallId, [call]);
    }
  }
  const unlinkedModelResults: { seq: number; actor: unknown; callId: unknown; occurrence: unknown }[] = [];
  for (const row of of('model-tool-observed')) {
    if (typeof row.captureId !== 'string') continue;
    const id = `model/${row.captureId}/tool/${String(row.issuedAt)}`;
    const issue = issued.get(id);
    const linked = issue && issue.actor === row.actor && issue.wireToolCallId === row.callId && issue.name === row.name;
    if (!linked) unlinkedModelResults.push({ seq: row.seq, actor: row.actor, callId: row.callId, occurrence: row.occurrence });
    // Unmatched handoff replies still participate in the success-proof gate.
    if (!linked && row.name !== 'handoff') continue;
    const resultId = linked ? id : `model/${row.captureId}/unlinked/${row.seq}`;
    results.set(resultId, { ...row, id: resultId, text: row.output, error: typeof row.toolError === 'string', source: 'real-model' });
  }
  const requestRows = [...requests.values()], responseRows = [...responses.values()];
  const rpc = of('rpc-frame').map(row => ({ row, frame: asRow(row.frame) }));
  const facts = teamFacts(events, snapshots, launches, issued, results);
  const { jobForTool, ...domain } = facts;
  const toolBindings = [...issued.entries()].map(([id, row]) => {
    const actor = str(row.actor), job = jobForTool(row), response = responses.get(str(row.requestId) ?? id), result = results.get(id);
    const args = asRow(row.args);
    const meta = { id, label: row.label, tool: row.name, action: args?.action ?? args?.op, actor, path: args?.path,
      groupId: job?.groupId ?? args?.groupId, goalId: job?.goalId, runEpoch: job?.runEpoch, executionId: job?.executionId,
      attemptId: job?.attemptId, operationKey: args?.opKey, native: job?.native && { id: job.native.id, generation: job.native.generation },
      issued: point(row), received: result && point(result), error: result?.error,
      source: row.source ?? 'fixed-input', wireToolCallId: row.wireToolCallId ?? id, occurrence: result?.occurrence,
      providerRequestId: row.requestId ?? id };
    if (!result) return meta;
    const kind = row.name === 'handoff' ? 'handoff-round-trip' : row.name === 'task' ? 'native-task-dispatch-round-trip' : row.name === 'wait'
      ? 'native-wait-round-trip' : row.name === 'board' || row.name === 'board_query' ? 'board-round-trip' : 'tool-round-trip';
    span(kind, response ?? row, result, 'Driver response to returned tool result; includes unseparated host queue, execution and delivery.', actor, id);
    link(result, requests.get(String(result.receivedOn)), 'This tool result arrived in the next provider input.');
    return meta;
  });
  const modelSends = indexed('model-relay-send'), modelHeaders = indexed('model-relay-headers');
  for (const [id, request] of requests) {
    const response = responses.get(id), sent = modelSends.get(id);
    if (request.event === 'model-provider-request') {
      span('model-relay-preparation', request, sent, 'Decoded driver request to upstream relay send, including any fixture barrier.', str(request.actor), id);
      span('model-provider-wait', sent, response, 'Upstream send to the final streamed choice; includes loopback transport, not provider CPU time.', str(request.actor), id);
    } else span('scripted-model-wait', request, response,
      'Decoded request to loopback response; includes fixture barriers, not real model inference.', str(request.actor), id);
  }
  const barriers = indexed('fixture-barrier-start'), holds = indexed('fixture-hold-received');
  for (const row of of('fixture-barrier-end')) span('fixture-barrier', barriers.get(String(row.id)), row,
    'Fixture awaited its stated barrier; not native execution or an attribution to unobserved work.', undefined, str(row.label));
  for (const row of of('fixture-hold-replied')) span('fixture-hold', holds.get(String(row.id)), row,
    'Fixture held a callback response; its client may have been blocked.', undefined, String(row.pid));
  // A script consuming a result is a directed join. An independent event merely
  // occurring before the script issues another call is not a dependency.
  for (const row of of('fixture-consumed-tool-result')) {
    link(results.get(String(row.toolCallId)), row, 'The fixture explicitly consumed this different tool result.');
    link(row, responses.get(String(row.modelRequestId)), 'The requesting script proceeded after consuming that result.');
  }

  const actualToolSpans: Segment[] = [];
  const workTools = { read: true, write: true, edit: true, grep: true, find: true, ls: true, bash: true };
  const starts = new Map<string, { row: TraceRow; frame: Json }>();
  for (const { row, frame } of rpc) {
    const id = str(frame?.toolCallId);
    if (!frame || !id) continue;
    if (frame.type === 'tool_execution_start') starts.set(id, { row, frame });
    if (frame.type !== 'tool_execution_end') continue;
    const beginning = starts.get(id);
    starts.delete(id);
    if (!beginning || beginning.frame.toolName !== frame.toolName) continue;
    const sameWire = modelMainCalls.get(id)?.filter(call => call.seq < beginning.row.seq);
    const call = issued.get(id) ?? (sameWire?.length === 1 ? sameWire[0] : undefined);
    const captured = span('rpc-tool-activity', beginning.row, row,
      'Host tool lifecycle starts and ends on this RPC stream; not CPU time, error results may be non-executing.', str(call?.actor), id);
    if (captured && call && frame.isError === false && Object.hasOwn(workTools, String(frame.toolName))) actualToolSpans.push(captured);
    if (call) {
      link(responses.get(str(call.requestId) ?? id), beginning.row, 'RPC tool starts with the exact call ID sent by the driver.');
      link(row, results.get(String(call.id)), 'RPC tool end and provider result share the exact call ID.');
    }
  }

  for (const job of facts.jobs) {
    if (!job.dispatch || !job.entry || typeof job.callId !== 'string') continue;
    const start = responses.get(job.dispatchRequestId ?? job.callId) ?? at.get(job.dispatch.seq);
    span('expert-dispatch-to-entry', start, job.entry, 'Verified durable native generation/attempt and first expert provider request; not task acceptance.', job.actor, str(job.attemptId));
    link(job.entry, job.firstRead, 'First observed successful read from the same mounted attempt.');
    if (job.nativeTerminal && job.actor) {
      const end = responseRows.findLast(row => row.actor === job.actor && row.outcome === 'complete' &&
        row.seq > job.entry!.seq && row.seq < job.nativeTerminal!.seq);
      link(end, job.nativeTerminal, 'The matching native job generation later returned terminal status to its parent.');
      link(job.nativeTerminal, requests.get(String(job.nativeTerminal.receivedOn)), 'This native result arrived in the parent provider input.');
    }
  }

  const launchChains = launches.map(launch => {
    const { start, exit } = launch;
    const within = (row: TraceRow) => start && row.seq > start.seq && (!exit || row.seq < exit.seq);
    const ready = rpc.find(({ row, frame }) => frame?.type === 'ready' && within(row))?.row;
    const main = requestRows.find(row => row.actor === 'Main' && row.first === true && within(row));
    const coordinator = requestRows.find(row => row.actor === 'Coordinator' && row.first === true && within(row));
    const prior = start && events[start.seq - 2];
    const goal = start?.event === 'pty-spawn' && prior?.event === 'user-goal' && prior.via === 'pty-argv' ? prior : of('user-goal').find(within);
    const admissions = domain.nativeAccepted.filter(row => row.parent === 'Main' && row.seq > (start?.seq ?? Infinity) && (!exit || row.seq < exit.seq));
    if (admissions.length === 1 && coordinator) {
      const task = admissions[0]!;
      const taskCall = issued.get(String(task.toolCallId));
      span('coordinator-dispatch-to-provider-entry', responses.get(str(taskCall?.requestId) ?? String(task.toolCallId)), coordinator,
        'Unique Main native launch and authenticated coordinator role at the provider in this invocation.', 'Coordinator', task.id);
    }
    span('launcher-startup', start, ready, 'Launcher PID spawn to host RPC ready.');
    if (start && goal && start.seq < goal.seq) link(ready ?? start, goal, 'User goal submitted in this launcher invocation.');
    span('goal-to-main-entry', goal, main, 'User input to first observed Main provider request, not internal goal persistence.');
    const promptDone = rpc.find(({ row, frame }) => within(row) && frame?.type === 'prompt_result' &&
      (frame.id === 'initial-goal' || frame.id === 'p0-turn') && frame.status === 'completed');
    const settled = promptDone?.frame?.sessionSettled === true ? promptDone.row : rpc.find(({ row, frame }) => within(row) &&
      frame?.type === 'session_settled' && promptDone && row.seq > promptDone.row.seq)?.row;
    const mainDone = responseRows.findLast(row => within(row) && row.actor === 'Main' && row.outcome === 'complete' &&
      (!promptDone || row.seq < promptDone.row.seq));
    link(mainDone, promptDone?.row, 'Main loopback completion before confirmed host prompt result.');
    span('session-settlement', promptDone?.row, settled, 'Confirmed prompt result to host session settlement.');
    span('launcher-shutdown', settled ?? promptDone?.row ?? (start?.event === 'pty-spawn' ? mainDone : undefined), exit,
      'Observable session completion to process exit; not the unmount instant.');
    return { start: start && point(start), exit: exit && { ...point(exit), code: exit.exit ?? exit.exitCode, signal: exit.signal,
      timedOut: exit.timedOut, cancelled: exit.cancelled }, userGoal: goal && point(goal), ready: ready && point(ready),
      firstMain: main && point(main), firstCoordinator: coordinator && point(coordinator), exitConfirmed: Boolean(exit) };
  });

  const propagation = domain.handoffs.flatMap(received => {
    if (!('installedObservations' in received) || !received.installedObservations || !received.durable) return [];
    const { goalId, runEpoch } = received.durable;
    const groups = received.installedObservations.map(group => {
      const sampled = at.get(group.observed.seq);
      return { groupId: group.groupId, mountGeneration: group.mountGeneration, checkpointId: group.checkpointId,
        observation: group.observed, sampledBeforeReceipt: sampled ? sampled.seq < received.seq : undefined,
        receiptToObservationMs: sampled && sampled.seq > received.seq ? sampled.tMs - received.tMs : undefined };
    });
    const slowestObserved = groups.filter(group => group.receiptToObservationMs !== undefined)
      .reduce<(typeof groups)[number] | undefined>((slowest, group) => !slowest ||
        group.receiptToObservationMs! > slowest.receiptToObservationMs! ? group : slowest, undefined);
    const unconfirmed = [...new Set(domain.groupObservations.filter(group => group.goalId === goalId &&
      group.runEpoch === runEpoch && group.cwd).map(group => group.groupId))]
      .filter(id => !groups.some(group => group.groupId === id));
    return [{ toolCallId: received.toolCallId, batchId: received.batchId, target: received.receipt?.treeRef,
      groups, slowestObserved, unconfirmed, scope: 'First recorded matching installed group positions; polling and evidence collection are included.' }];
  });
  for (const proof of of('late-writer-proved-independent-progress')) {
    const release = of('late-writer-last-handle-released').find(row => row.busyId === proof.busyId && row.target === proof.target && row.seq > proof.seq);
    span('verified-busy-writer-delay', proof, release, 'The busy group remained behind an already published disjoint group until its last writable handle was closed.',
      undefined, str(proof.busyId));
    const catchup = release && domain.groupObservations.find(group => group.groupId === proof.busyId && group.head === proof.target &&
      group.syncedRev === proof.target && group.observed.seq > release.seq);
    span('busy-group-release-to-catchup-observation', release, catchup && at.get(catchup.observed.seq),
      'Last handle release to the first later observation of the exact published group revision.', undefined, str(proof.busyId));
  }
  const pinned = of('sqlite-catalog-reader-pinned'), released = of('sqlite-checkpoint-released');
  if (pinned.length === 1 && released.length === 1 && of('sqlite-checkpoint-blocked-with-successful-publication').some(row =>
    row.seq > pinned[0]!.seq && row.seq < released[0]!.seq)) {
    span('fixture-reader-pin-to-checkpoint-recovery', pinned[0], released[0],
      'A pinned reader obstructed a verified checkpoint while publication proceeded; not SQLite lock wait time.');
  }

  const cleanupCheck = of('team-cleanup-check').at(-1), cleanup = of('team-cleanup').at(-1);
  link(launches.at(-1)?.exit, cleanupCheck, 'Durable shutdown check ran after the last launcher exited.');
  span('fixture-cleanup', cleanupCheck, cleanup, 'After-exit evidence check to isolated daemon shutdown and guarded fixture removal.');

  // Charge only strictly ordered causal spans. Nested observations and parallel
  // peer branches remain visible but are not added to this completion chain.
  type Edge = { from: number; to: number; weight: number; segment?: Segment; reason?: string };
  const edges: Edge[] = [...causal.map(edge => ({ ...edge, weight: 0 })), ...segments.filter(segment => !['fixture-hold', 'fixture-barrier'].includes(segment.kind))
    .map(segment => ({ from: segment.start.seq, to: segment.end.seq, weight: segment.elapsedMs, segment }))];
  const best = new Map<number, { weight: number; edge: Edge }>();
  for (const edge of edges.sort((a, b) => a.to - b.to)) {
    const weight = edge.weight + (best.get(edge.from)?.weight ?? 0);
    if (!best.has(edge.to) || weight > best.get(edge.to)!.weight) best.set(edge.to, { weight, edge });
  }
  const chainTo = (end: number | undefined) => {
    const chain: { segment?: Segment; from: number; to: number; link?: string }[] = [];
    for (let seq = end; seq !== undefined;) {
      const edge = best.get(seq)?.edge;
      if (!edge) break;
      chain.push({ segment: edge.segment, from: edge.from, to: edge.to, link: edge.reason });
      seq = edge.from;
    }
    return chain.reverse();
  };
  const completionChain = chainTo(cleanup?.seq ?? launches.findLast(launch => launch.exit)?.exit?.seq);
  const perLaunch = launchChains.map(launch => {
    const chain = chainTo(launch.exit?.seq);
    const first = chain[0]?.from;
    return { ...launch, completionChain: chain,
      reachesObservedStart: first !== undefined && (first === launch.start?.seq || first === launch.userGoal?.seq) };
  });

  const overlaps: Json[] = [];
  for (let i = 0; i < actualToolSpans.length; i++) {
    const current = actualToolSpans[i]!;
    for (let j = 0; j < i; j++) {
      const prior = actualToolSpans[j]!;
      if (!prior.actor || !current.actor || prior.actor === current.actor) continue;
      const from = Math.max(prior.start.tMs, current.start.tMs), to = Math.min(prior.end.tMs, current.end.tMs);
      if (to > from) overlaps.push({ kind: 'rpc-tool-activity', from, to, elapsedMs: to - from, calls: [prior.ref, current.ref] });
    }
  }
  const holdEnds = indexed('fixture-hold-replied');
  for (const proof of of('integration-overlapping-write-windows')) {
    const writers = asRows(proof.writers);
    const witnessed = writers.flatMap(writer => {
      const callId = str(writer.toolCallId), call = callId && issued.get(callId);
      const prefix = of('integration-author-prefix-written').find(row => row.pid === writer.pid && row.actor === writer.actor && row.seq < proof.seq);
      const held = [...holds.values()].find(hold => hold.pid === writer.pid && prefix && hold.seq < prefix.seq);
      const end = held && holdEnds.get(String(held.id));
      return callId && call && call.name === 'bash' && call.actor === writer.actor && prefix && call.seq < prefix.seq &&
        end && end.pid === writer.pid && end.seq > proof.seq && end.status === 204 ?
        [{ prefix, end, callId, actor: writer.actor, pid: writer.pid }] : [];
    });
    if (witnessed.length < 2 || new Set(witnessed.map(writer => writer.pid)).size !== witnessed.length) continue;
    for (const writer of witnessed) {
      const actual = span('verified-mounted-tool-window', writer.prefix, writer.end,
        'Lower bound on the mounted authoring command: the child wrote verified bytes and retained its handle until the fixture released it.',
        str(writer.actor), writer.callId);
      if (actual) actualToolSpans.push(actual);
    }
    const from = Math.max(...witnessed.map(writer => writer.prefix.tMs)), to = Math.min(...witnessed.map(writer => writer.end.tMs));
    if (to > from) overlaps.push({ kind: 'verified-mounted-writer-overlap', from, to, elapsedMs: to - from, proof: proof.seq,
      scope: 'Native writers with independently verified written bytes and held open handles; not simultaneous CPU or write syscall time.',
      writers: witnessed.map(({ actor, callId, pid }) => ({ actor, callId, pid })) });
  }

  const unavailable: Record<string, string> = {
    internalQueueMountAndConflictTiming: 'Native preparation wait uses the host monotonic duration; separate host queue, mapping, conflict, and checkpoint intervals are not emitted.',
    publicationBoundaries: 'Handoff reply is observed separately from disk and group confirmations; actual write instant and watcher detection instant are not inferred.',
    nativeExpertToolStartEnd: 'Provider tool-result delivery is an envelope, not an execution interval. RPC lifecycle and verified writer windows cover only their observed calls.',
    exactPropagation: 'Group observation is an upper bound on when that group installed the matching revision, not an install timestamp.',
    releaseTiming: 'The post-exit shutdown certificate and absent paths verify retained resources, not the instant handles closed or mounts detached.',
    resourceCounters: 'See the separate per-invocation resource evidence for supported measurements.',
  };
  if (!facts.jobs.some(job => job.entry)) unavailable.nativeEntry = 'No unambiguous first expert provider request was bound to a durable native generation and attempt.';
  if (facts.receiptFailures.length) unavailable.handoffBindings = 'One or more successful handoffs lack an exact issuance and durable success proof.';
  if (unlinkedModelResults.length) unavailable.modelToolIssues = 'Some real-model tool results did not have a matching observed issue occurrence.';
  if (!actualToolSpans.length) unavailable.toolActivity = 'No exact successful tool lifecycle or verified mounted authoring window was observed.';
  if (!overlaps.length) unavailable.usefulOverlap = 'No overlapping measured tool intervals or independently verified native writer windows in this scenario.';
  if (!completionChain.some(edge => edge.segment && edge.segment.kind !== 'fixture-cleanup')) {
    unavailable.completionChain = 'The observations do not link the final exit or cleanup back to an attributable work span.';
  } else if (perLaunch.some(launch => !launch.reachesObservedStart)) {
    unavailable.fullCompletionChain = 'At least one invocation has a gap in its causal evidence; its ordered interval list is not a substitute.';
  }
  const envelopes = { 'scripted-model-wait': true, 'model-relay-preparation': true, 'tool-round-trip': true,
    'handoff-round-trip': true, 'native-task-dispatch-round-trip': true, 'native-wait-round-trip': true, 'board-round-trip': true };
  const longest = (spans: Segment[]) => spans.reduce<Segment | undefined>((best, span) =>
    !best || span.elapsedMs > best.elapsedMs ? span : best, undefined);
  const chainSpans = completionChain.flatMap(edge => edge.segment ?? []);
  const longestEnvelope = longest(chainSpans.filter(segment => Object.hasOwn(envelopes, segment.kind)));
  const longestAttributed = longest(chainSpans.filter(segment => !Object.hasOwn(envelopes, segment.kind)));
  const longestMeasuredToolActivity = longest(actualToolSpans);
  const firstSpawn = launches.find(launch => launch.start)?.start, lastExit = launches.at(-1)?.exit;
  const elapsedMs = firstSpawn && lastExit && lastExit.seq > firstSpawn.seq ? lastExit.tMs - firstSpawn.tMs : undefined;
  const verdict: T | 'failed' = domain.receiptFailures.length ? 'failed' : status;
  return { status: verdict, elapsedMs, scope: 'Elapsed time is first launcher spawn through final launcher exit, on one driver monotonic clock.',
    launchChains: perLaunch, ...domain,
    toolBindings, segments, completionChain, longestAttributed, longestEnvelope, longestMeasuredToolActivity, overlaps, propagation, unlinkedModelResults,
    attribution: 'Measured tool windows need not be on the final wait chain. An outer model or tool envelope is not counted as its own active work.',
    realModelRequests: [...modelSends.values()].map(send => {
      const id = String(send.id), headers = modelHeaders.get(id), response = responses.get(id);
      return { id, actor: send.actor, sent: point(send), headers: headers && { ...point(headers), status: headers.status },
        end: response && { ...point(response), finishReason: response.finishReason } };
    }),
    cleanup: { checked: cleanupCheck?.seq, result: cleanup }, unavailable };
}
