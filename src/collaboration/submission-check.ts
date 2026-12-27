import { addAbortListener } from 'node:events';
import { isAbsolute } from 'node:path';
import { Process } from '@oh-my-pi/pi-natives';
import { digest } from '../baseline/baseline-git.ts';
import { attemptSuperseded } from '../planning/control.ts';
import type { Board } from '../planning/model.ts';
import { executions } from '../planning/plan.ts';
import { checkRegistry } from './check-registry.ts';

export interface SubmissionCheckProof {
  name: string;
  definitionDigest: string;
  candidateTree: string;
  outcome: 'passed';
}

export interface CheckRequirement {
  name: string;
  definitionDigest?: string;
  awaitingDefinition?: true;
  scope: 'candidate' | 'development';
  ticketId?: string;
  ticketVersion?: number;
}

declare module '../planning/model.ts' {
  interface Board { requiredChecks?: CheckRequirement[] }
}

type CheckEvidence = {
  batchId: string;
  candidateTree: string;
  historical: boolean;
};

export interface PublicCheckRequirement extends CheckRequirement {
  status: 'missing_definition' | 'missing_evidence' | 'historical_evidence_only' | 'evidence_recorded';
  evidence: CheckEvidence[];
}

/** A sealed receipt proves the checked snapshot under the issuer's condition versions. */
export function publicRequiredChecks(board: Board): PublicCheckRequirement[] {
  if (!board.requiredChecks?.length) return [];
  const index = new Map<string, { evidence: CheckEvidence; executionId: string; version: number }[]>();
  for (const { name, definitionDigest } of board.requiredChecks) {
    if (definitionDigest) index.set(`${name}\0${definitionDigest}`, []);
  }
  if (index.size && board.sealedBatches?.length) {
    const issuers = new Map(executions(board).map(execution => [execution.id, execution]));
    for (const batch of board.sealedBatches) {
      if (!batch.checks.length) continue;
      const { batchId, producerAttemptId, ticketId, ticketVersion } = batch;
      const issuer = issuers.get(ticketId);
      const origin = issuer && (issuer.active?.attemptId === producerAttemptId ? issuer.active :
        issuer.history.find(attempt => attempt.attemptId === producerAttemptId));
      const historical = batch.historical === true || batch.issuerSuperseded === true ||
        batch.goalRevision === undefined || !batch.conditionRevisions ||
        !issuer || origin?.goalRevision === undefined || !origin.conditionRevisions || attemptSuperseded(board, issuer, origin);
      for (const proof of batch.checks) {
        index.get(`${proof.name}\0${proof.definitionDigest}`)?.push({
          evidence: { batchId, candidateTree: proof.candidateTree, historical },
          executionId: ticketId, version: ticketVersion,
        });
      }
    }
  }
  return board.requiredChecks.map(requirement => {
    const { name, definitionDigest, ticketId, ticketVersion } = requirement;
    const evidence: CheckEvidence[] = [];
    if (definitionDigest) {
      for (const proof of index.get(`${name}\0${definitionDigest}`)!) {
        if ((!ticketId || ticketId === proof.executionId) && (ticketVersion === undefined || ticketVersion === proof.version)) {
          evidence.push(proof.evidence);
        }
      }
    }
    const status = requirement.awaitingDefinition || !definitionDigest ? 'missing_definition' :
      !evidence.length ? 'missing_evidence' : evidence.every(proof => proof.historical) ? 'historical_evidence_only' : 'evidence_recorded';
    return { ...requirement, status, evidence };
  });
}

const safeName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const checkTimeout = 20_000;

export class SubmissionCheckError extends Error {
  readonly code = 'CHECK_FAILED';
  constructor(message: string) { super(`CHECK_FAILED: ${message}`); }
}

export function submissionCheckDefinition(name: string) {
  if (!safeName.test(name)) return;
  const registry = checkRegistry.current;
  if (!registry || !Object.hasOwn(registry, name)) return;
  const argv = registry[name];
  if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string' && !arg.includes('\0'))) return;
  const executable = argv[0] as string;
  // A rooted Windows path without a drive still depends on cwd; only native executables may launch without a shell.
  if (!isAbsolute(executable) || (process.platform === 'win32' && !/^[a-z]:[/\\][^:]*\.exe$/i.test(executable))) return;
  return { argv: argv as string[], digest: digest(JSON.stringify(argv)) };
}

export function requireCheckDefinition(name: string, boundDigest?: string) {
  const definition = submissionCheckDefinition(name);
  if (!definition) throw new SubmissionCheckError(`Configured executable for ${name} is unavailable.`);
  if (!boundDigest) throw new SubmissionCheckError(`Required check ${name} has no verified bound definition.`);
  if (boundDigest !== definition.digest) throw new SubmissionCheckError(`Configured executable for ${name} differs from its bound definition.`);
  return definition;
}

export async function runSubmissionChecks(requirements: readonly CheckRequirement[], cwd: string, candidateTree: string,
  signal?: AbortSignal): Promise<SubmissionCheckProof[]> {
  const definitions = new Map<string, { argv: string[]; digest: string }>();
  for (const { name, definitionDigest } of requirements) {
    definitions.set(name, requireCheckDefinition(name, definitionDigest));
  }
  const proofs: SubmissionCheckProof[] = [];
  if (!definitions.size) return proofs;
  const deadline = AbortSignal.timeout(checkTimeout);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
  for (const [name, { argv, digest: definitionDigest }] of definitions) {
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
    if (exitCode !== 0) throw new SubmissionCheckError(`Submission check ${name} exited with status ${exitCode}.`);
    requireCheckDefinition(name, definitionDigest);
    proofs.push({ name, definitionDigest, candidateTree, outcome: 'passed' });
  }
  return proofs;
}
