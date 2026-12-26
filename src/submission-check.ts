import { addAbortListener } from 'node:events';
import { isAbsolute } from 'node:path';
import { Process } from '@oh-my-pi/pi-natives';
import { digest } from './baseline-git.ts';
import type { Ticket } from './model.ts';

export interface SubmissionCheckProof {
  name: string;
  candidateTree: string;
  outcome: 'passed';
}

type CheckTicket = Pick<Ticket, 'submissionCheck' | 'submissionCheckDigest'> & Partial<Pick<Ticket, 'id' | 'active' | 'version'>>;
type FailedCheck = { name: string; candidateTree: string; exitCode: number; tickets: { ticketId: string; attemptId: string; version: number }[] };
const safeName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const checkTimeout = 20_000;

export class SubmissionCheckError extends Error {
  readonly code = 'CHECK_FAILED';
  constructor(message: string, readonly failure?: FailedCheck) { super(`CHECK_FAILED: ${message}`); }
}

export function submissionCheckDefinition(name: string) {
  if (!safeName.test(name)) return;
  const raw = process.env.OMP_CONDUCTOR_P0_CHECKS;
  if (!raw || raw.length > 32_767) return;
  let registry: Record<string, unknown>;
  try { registry = JSON.parse(raw); } catch { return; }
  if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Object.hasOwn(registry, name)) return;
  const argv = registry[name];
  if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string' && !arg.includes('\0'))) return;
  const executable = argv[0] as string;
  // A rooted Windows path without a drive still depends on cwd; only native executables may launch without a shell.
  if (!isAbsolute(executable) || (process.platform === 'win32' && !/^[a-z]:[/\\][^:]*\.exe$/i.test(executable))) return;
  return { argv: argv as string[], digest: digest(JSON.stringify(argv)) };
}

export async function runSubmissionChecks(tickets: readonly CheckTicket[], cwd: string, candidateTree: string,
  signal?: AbortSignal): Promise<SubmissionCheckProof[]> {
  const definitions = new Map<string, { argv: string[]; digest: string }>();
  for (const { submissionCheck: name, submissionCheckDigest } of tickets) {
    if (name === undefined) continue;
    const existing = definitions.get(name);
    const definition = existing ?? submissionCheckDefinition(name);
    if (!definition || definition.digest !== submissionCheckDigest) {
      throw new SubmissionCheckError('A submission check is unavailable or differs from the ticket plan. Ask the coordinator to verify the launcher configuration.');
    }
    definitions.set(name, definition);
  }
  const proofs: SubmissionCheckProof[] = [];
  if (!definitions.size) return proofs;
  const deadline = AbortSignal.timeout(checkTimeout);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
  for (const [name, { argv }] of definitions) {
    let exitCode: number;
    try {
      stop.throwIfAborted();
      // Output can contain candidate data, control sequences or local paths. Never collect or return it.
      const child = Bun.spawn(argv, { cwd, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true });
      const processRef = Process.fromPid(child.pid);
      using subscription = addAbortListener(stop, () => {
        if (!processRef?.killTree()) child.kill('SIGKILL');
      });
      exitCode = await child.exited;
    } catch {
      if (!stop.aborted) throw new SubmissionCheckError(`Submission check ${name} could not start or complete.`);
      exitCode = -1;
    }
    if (signal?.aborted) throw new SubmissionCheckError(`Submission check ${name} was cancelled.`);
    if (deadline.aborted) throw new SubmissionCheckError(`Submission check ${name} timed out.`);
    if (exitCode !== 0) throw new SubmissionCheckError(`Submission check ${name} exited with status ${exitCode}.`, {
      name, candidateTree, exitCode, tickets: tickets.flatMap(ticket => ticket.submissionCheck === name && ticket.id &&
        ticket.active?.attemptId && ticket.version !== undefined ?
        [{ ticketId: ticket.id, attemptId: ticket.active.attemptId, version: ticket.version }] : []),
    });
    proofs.push({ name, candidateTree, outcome: 'passed' });
  }
  return proofs;
}
