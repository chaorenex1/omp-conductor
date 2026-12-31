import { IrcBus } from '@oh-my-pi/pi-coding-agent/irc/bus';
import { INTERRUPTED_TURN_ERROR } from '@oh-my-pi/pi-coding-agent/session/exit-diagnostics';
import type { WakeJobUpdate } from '@oh-my-pi/pi-coding-agent/task/executor';
import type { AgentProgress, SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';

// Provider errors and stderr can contain request bodies, credentials and model output.
function cause(message: string) {
  const code = message.match(/\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH)\b/i);
  if (code) return code[0].toUpperCase();
  if (/stream (?:stalled|disconnected|interrupted)|stream timeout/i.test(message)) return 'stream stalled';
  if (message === INTERRUPTED_TURN_ERROR) return 'OMP turn interrupted';
  if (/worker .*exited mid-run/i.test(message)) return 'worker exited mid-run';
  if (/runtime limit exceeded/i.test(message)) return 'runtime limit exceeded';
  if (/request budget exceeded/i.test(message)) return 'request budget exceeded';
  if (/\b429\b|rate limit|quota/i.test(message)) return 'rate or quota limit';
  if (/\b(401|403)\b|unauthorized|authentication failed/i.test(message)) return 'authentication or access failure';
  if (/\b50[0234]\b|overloaded/i.test(message)) return 'service unavailable';
  if (/TLS handshake/i.test(message)) return 'TLS handshake failed';
  if (/timed? ?out/i.test(message)) return 'timeout';
  if (/socket|connection (?:reset|closed)/i.test(message)) return 'connection lost';
  return 'unclassified error';
}

export async function sendRuntimeAlert(from: string, to: string, body: string, irc: boolean, fallback: () => void) {
  if (irc) {
    // Like native wake relays, alerts interrupt wait but never solicit an automatic reply.
    const receipt = await IrcBus.global().send({ from, to, body, wakeRelay: true, localOnly: true }).catch(() => undefined);
    if (receipt && receipt.outcome !== 'failed') return;
  }
  fallback();
}

type Outcome = Pick<SingleResult, 'exitCode' | 'error' | 'aborted' | 'abortReason' | 'retryFailure' | 'requests' | 'durationMs' | 'resolvedModelIdentity'>;

/** One monitor per native invocation, including a fresh one for each later owner wake. */
export class RuntimeAlerts {
  private retry?: { since: number; attempt: number; max: number; summarized: boolean; cause: string };
  private failure?: AgentProgress['retryFailure'];
  private duration = 0;
  private requests = 0;
  private tools = 0;
  private lastOutput?: number;
  private lastLine?: string;
  private model?: string;
  private ended = false;
  private wakeJob?: { id: string; monitor: RuntimeAlerts };

  constructor(private readonly notify: (text: string) => void) {}

  private report(status: string) {
    const output = this.lastOutput === undefined ? 'no text or tools observed' :
      `last text or tool activity ${Math.max(0, this.duration - this.lastOutput)}ms ago`;
    const model = this.model && /^[\w./:+-]{1,120}$/.test(this.model) ? `; model ${this.model}` : '';
    this.notify(`${status}${model}; elapsed ${this.duration}ms; ${this.requests} requests; ${this.tools} tools; ${output}`);
  }

  progress(row: AgentProgress) {
    if (this.ended) return;
    this.duration = row.durationMs;
    this.requests = row.requests;
    this.model = row.resolvedModelIdentity ?? row.resolvedModel;
    const line = row.recentOutput[0];
    if (line && line !== this.lastLine || row.toolCount > this.tools) this.lastOutput = this.duration;
    this.lastLine = line;
    this.tools = row.toolCount;
    const state = row.retryState;
    if (state) {
      if (state.attempt === this.retry?.attempt) return;
      const previous = this.retry;
      const reason = cause(state.errorMessage);
      const since = previous?.since ?? this.duration;
      const summarize = previous && !previous.summarized &&
        (this.duration - since >= 120_000 || reason === 'stream stalled' && previous.cause !== reason);
      this.retry = { since, attempt: state.attempt, max: state.maxAttempts, summarized: Boolean(previous?.summarized || summarize), cause: reason };
      this.failure = undefined;
      if (!previous || summarize) {
        this.report(`retry ${state.attempt}/${state.maxAttempts}: ${reason}; scheduled delay ${state.delayMs}ms`);
      }
    } else if (row.retryFailure) {
      // The final result distinguishes exhaustion from cancellation and includes the exit status.
      this.failure = row.retryFailure;
    } else if (this.retry && row.status === 'running') {
      this.report(`recovered after ${this.retry.attempt} ${this.retry.attempt === 1 ? 'retry' : 'retries'}`);
      this.retry = undefined;
    }
  }

  finish(result?: Outcome, error?: unknown, signal?: AbortSignal) {
    if (this.ended) return;
    this.ended = true;
    this.lastLine = undefined;
    if (signal?.aborted && signal.reason !== INTERRUPTED_TURN_ERROR) return;
    const failure = result?.retryFailure ?? this.failure;
    const reason = result?.abortReason || result?.error || (error instanceof Error ? error.message : String(error ?? ''));
    if (/^cancelled by caller\b/i.test(reason)) return;
    this.duration = result?.durationMs ?? this.duration;
    this.requests = result?.requests ?? this.requests;
    this.model = result?.resolvedModelIdentity ?? this.model;
    if (failure && failure.errorMessage !== 'Retry cancelled') {
      const max = this.retry?.max;
      const label = max && failure.attempt >= max ? 'retries exhausted' : 'retry failed';
      this.report(`${label} (${failure.attempt}${max ? `/${max}` : ''}): ${cause(failure.errorMessage)}; ${result?.aborted ? 'aborted' : `exit ${result?.exitCode ?? 'unknown'}`}`);
    } else if (!result || result.aborted || result.exitCode || result.error) {
      const status = !result ? 'executor threw' : result.aborted ? 'unexpected abort' : `failed (exit ${result.exitCode})`;
      this.report(`${status}: ${cause(reason)}${this.retry ? `; last retry ${this.retry.attempt}/${this.retry.max}: ${this.retry.cause}` : ''}`);
    }
  }

  wake(update: WakeJobUpdate) {
    const { jobId, progress, state } = update;
    if (this.wakeJob?.id !== jobId) this.wakeJob = { id: jobId, monitor: new RuntimeAlerts(this.notify) };
    const { monitor } = this.wakeJob;
    monitor.progress(progress);
    if (state !== 'running') monitor.finish({ exitCode: state === 'completed' ? 0 : 1, aborted: progress.status === 'aborted',
      error: state === 'failed' ? update.text : undefined, durationMs: progress.durationMs, requests: progress.requests });
  }
}
