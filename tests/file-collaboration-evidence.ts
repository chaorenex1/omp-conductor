// bun tests/file-collaboration-evidence.ts <sessions-directory>
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

type Entry = Record<string, unknown>;
type Read = { by: string; path: string; started: number; ended: number };
type Submission = { by: string; outcome: 'ready' | 'submit'; batch: string; paths: string[]; ended: number };

const fields = (value: unknown): Entry => value && typeof value === 'object' ? value as Entry : {};
const agentId = /^[\w-]+(?:\.[\w-]+)*$/;
const at = (time: number) => new Date(time).toISOString();

function projectPath(value: unknown) {
  if (typeof value !== 'string' || !value || /[:\x00-\x1f]/.test(value)) return;
  const path = posix.normalize(value.replaceAll('\\', '/'));
  if (!path.startsWith('/') && path !== '.' && path !== '..' && !path.startsWith('../')) return path;
}

function *runDirectories(dir: string): Generator<string> {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = new Set(entries.filter(e => e.isFile()).map(e => e.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '__advisor') continue;
    const path = join(dir, entry.name);
    if (files.has(`${entry.name}.jsonl`)) yield path;
    else yield* runDirectories(path);
  }
}

function expertTranscripts(dir: string) {
  const files = new Map<string, string>();
  // OMP stores native descendants under their parent's transcript stem. Only the
  // coordinator's direct children are experts in this scenario, not Main or the advisor.
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const coordinator = entry.name;
    if (!entry.isDirectory() || coordinator === '__advisor' || !agentId.test(coordinator) ||
      !entries.some(e => e.isFile() && e.name === `${coordinator}.jsonl`)) continue;
    const parent = join(dir, coordinator);
    for (const child of readdirSync(parent, { withFileTypes: true })) {
      if (!child.isFile() || !child.name.endsWith('.jsonl')) continue;
      const address = child.name.slice(0, -6);
      if (!address.startsWith(`${coordinator}.`) || !agentId.test(address) || address.split('.').at(-1) === '__advisor') continue;
      files.set(address, join(parent, child.name));
    }
  }
  return files;
}

function *completedCalls(path: string) {
  const calls = new Map<string, { name: string; input: Entry; started: number }>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let entry: Entry;
    try { entry = fields(JSON.parse(line)); } catch { continue; } // A live transcript may end in a partial line.
    if (entry.type !== 'message' || typeof entry.timestamp !== 'string') continue;
    const time = Date.parse(entry.timestamp);
    if (!Number.isFinite(time)) continue;
    const message = fields(entry.message);
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        const { type, id, name, arguments: input } = fields(block);
        if (type === 'toolCall' && typeof id === 'string' && (name === 'read' || name === 'write' || name === 'handoff')) {
          calls.set(id, { name, input: fields(input), started: time });
        }
      }
    } else if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      const call = calls.get(message.toolCallId);
      if (!call || call.name !== message.toolName || typeof message.isError !== 'boolean' || time < call.started) continue;
      calls.delete(message.toolCallId);
      const diagnostic = message.isError && Array.isArray(message.content) ? fields(message.content.at(-1)) : {};
      yield { ...call, ended: time, error: message.isError, details: fields(message.details),
        diagnostic: diagnostic.type === 'text' && typeof diagnostic.text === 'string' ? diagnostic.text : '' };
    }
  }
}

function evidence(dir: string) {
  const deliveries: { at: string; from: string; to: string }[] = [];
  const submissions: { at: string; by: string; outcome: Submission['outcome']; paths: string[];
    peerReads: { at: string; by: string; path: string; evidence: 'same-path-only' }[] }[] = [];
  const failures: { at: string; by: string; tool: string; reason: string; target?: string }[] = [];
  for (const run of runDirectories(dir)) {
    const experts = expertTranscripts(run);
    const reads: Read[] = [];
    const handoffs: Submission[] = [];
    for (const [by, path] of experts) {
      for (const { name, input, started, ended, error, details, diagnostic } of completedCalls(path)) {
        const time = at(ended);
        const fail = (reason: string, target?: string) => failures.push({ at: time, by, tool: name, reason, target });
        if (name === 'write') {
          if (typeof input.path !== 'string' || !input.path.startsWith('agent://')) continue;
          if (error) {
            const address = input.path.slice('agent://'.length).split('?')[0]!;
            fail('tool-error', agentId.test(address) ? address : undefined);
            continue;
          }
          const { op, from, to, receipts } = fields(details.message);
          if (details.touchesNoFiles === true && op === 'send' && from === by && typeof to === 'string' &&
            to !== by && experts.has(to) && Array.isArray(receipts) && receipts.some(value => {
              const receipt = fields(value);
              return receipt.to === to && (receipt.outcome === 'injected' || receipt.outcome === 'woken');
            })) {
            deliveries.push({ at: time, from: by, to });
          }
        } else if (name === 'read') {
          const file = projectPath(fields(details.readTarget).path);
          if (error) {
            const requested = input.path;
            const target = typeof requested === 'string' && /^skill:\/\/[\w-]+$/.test(requested) ? requested : file ?? projectPath(requested);
            const reason = /\bUNSTABLE_READ\b/.test(diagnostic) ? 'UNSTABLE_READ'
              : diagnostic === 'Read verified local workspace paths only.' ? 'local-workspace-only' : 'tool-error';
            fail(reason, target);
          } else if (file && !details.isDirectory) reads.push({ by, path: file, started, ended });
        } else {
          const { outcome } = input;
          if (error) fail('tool-error');
          else if (details.state === 'aborted' || details.disposition === 'recovery_required' ||
            details.disposition === 'aborted_partial' || (outcome !== 'blocked' && details.disposition === 'blocked')) {
            fail('handoff-not-completed');
          } else if ((outcome === 'ready' || outcome === 'submit') && outcome === details.outcome &&
            details.state === 'succeeded' && details.disposition === 'published' && details.worktreeApplied === true &&
            typeof details.batchId === 'string' && Array.isArray(details.paths)) {
            const paths = details.paths.flatMap(value => projectPath(value) ?? []);
            if (paths.length) handoffs.push({ by, outcome, batch: details.batchId, paths, ended });
          }
        }
      }
    }
    const seen = new Set<string>();
    reads.sort((a, b) => a.ended - b.ended);
    for (const { by, outcome, batch, paths, ended } of handoffs.sort((a, b) => a.ended - b.ended)) {
      if (seen.has(batch)) continue; // An op-key replay returns the original publication receipt.
      seen.add(batch);
      const peerReads = reads.filter(read => read.by !== by && read.started > ended && paths.includes(read.path))
        .map(read => ({ at: at(read.ended), by: read.by, path: read.path, evidence: 'same-path-only' as const }));
      submissions.push({ at: at(ended), by, outcome, paths, peerReads });
    }
  }
  const chronological = (a: { at: string }, b: { at: string }) => a.at.localeCompare(b.at);
  return {
    deliveries: deliveries.sort(chronological),
    submissions: submissions.sort(chronological),
    failures: failures.sort(chronological),
    contentProof: 'Unavailable: publication receipts list paths, not the published bytes. Peer reads only show later access to those paths.',
  };
}

const [dir, ...extra] = process.argv.slice(2);
if (!dir || extra.length) {
  console.error('Usage: bun tests/file-collaboration-evidence.ts <sessions-directory>');
  process.exitCode = 1;
} else {
  try { console.log(JSON.stringify(evidence(dir), null, 2)); }
  catch { console.error('Could not read the OMP sessions directory.'); process.exitCode = 1; }
}
