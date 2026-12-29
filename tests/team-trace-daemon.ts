import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { probeDaemon } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { Process } from '@oh-my-pi/pi-natives';
import { processIdentity, processOwnerState } from '../src/storage/process-identity.ts';
import { asRow } from './team-trace-facts.ts';

type DaemonProcess = { pid: number; identity: string; source: 'daemon-worker-entry' | 'authenticated-endpoint' };
const shutdownTimeoutMs = 1_500;
const exitWaitMs = 2_500;

export class TeamDaemonObservation {
  readonly processes = new Map<string, DaemonProcess>();

  constructor(readonly directory: string, readonly evidenceDirectory: string) {}

  inScope() {
    return isAbsolute(this.directory) && process.env.OMP_DAEMON_DIR === this.directory && process.env.OMP_DAEMON_TCP === undefined;
  }

  readProcesses(final = false) {
    for (const file of readdirSync(this.evidenceDirectory)) {
      if (/^team-daemon-observer-error-\d+\.json$/.test(file)) {
        const fault = asRow(JSON.parse(readFileSync(join(this.evidenceDirectory, file), 'utf8')));
        const location = typeof fault?.location === 'string' && /^(?:team-trace-daemon-preload|process-identity)\.ts:\d+:\d+$/.test(fault.location)
          ? fault.location : undefined;
        const stage = typeof fault?.stage === 'string' && /^(capture-process-identity|write-process-witness|publish-process-witness)$/.test(fault.stage)
          ? fault.stage : undefined;
        const error = typeof fault?.error === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(fault.error) ? fault.error : undefined;
        const code = typeof fault?.code === 'string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(fault.code) ? fault.code : undefined;
        throw new Error(`Daemon process observer failed: ${[file, stage, error, code, location].filter(Boolean).join(' ')}`);
      }
      if (final && /^team-daemon-process-\d+-\d+\.json\.pending$/.test(file)) throw new Error(`Incomplete daemon process witness: ${file}`);
      const marker = /^team-daemon-process-(\d+)-([1-9]\d{0,19})\.json$/.exec(file);
      if (!marker) continue;
      const pid = Number(marker[1]), identity = marker[2]!;
      const data = asRow(JSON.parse(readFileSync(join(this.evidenceDirectory, file), 'utf8')));
      if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid || data?.event !== 'daemon-worker-entry' || data.directory !== this.directory ||
          data.pid !== pid || data.identity !== identity || typeof data.monotonicMs !== 'number' || !Number.isFinite(data.monotonicMs)) {
        throw new Error(`Invalid private daemon process witness: ${file}`);
      }
      const key = `${pid}/${identity}`;
      if (!this.processes.has(key)) this.processes.set(key, { pid, identity, source: 'daemon-worker-entry' });
    }
  }

  async requestShutdown() {
    if (!this.inScope()) throw new Error('Daemons outside the disposable runtime directory cannot be probed');
    const probe = await probeDaemon({ strict: true, awaitRestart: false });
    if (!probe) return { status: 'no-endpoint' };
    const { pid } = probe.welcome.daemon;
    try {
      if (pid === process.pid) throw new Error('The private daemon endpoint identified the driver process');
      let identity: string;
      try { identity = processIdentity(pid); }
      catch (error) {
        // A daemon may begin idle shutdown between hello and the OS sample.
        this.readProcesses();
        for (const observed of this.processes.values()) {
          if (observed.pid === pid && processOwnerState(pid, observed.identity) === 'stopped') return { status: 'already-exited', pid };
        }
        throw error;
      }
      this.processes.set(`${pid}/${identity}`, { pid, identity, source: 'authenticated-endpoint' });
      if (!this.inScope()) throw new Error('Private daemon scope changed after the authenticated hello');
      // Use the already authenticated connection. Disconnecting and probing
      // again can miss a daemon that has stopped accepting connections but has not exited.
      try {
        await probe.request({ op: 'shutdown' }, AbortSignal.timeout(shutdownTimeoutMs));
        return { status: 'acknowledged', pid };
      } catch {
        return { status: 'unconfirmed', pid };
      }
    } finally { probe.close(); }
  }

  waitForProcesses() {
    return Promise.allSettled(Array.from(this.processes.values(), async ({ pid, identity }) => {
      if (processOwnerState(pid, identity) === 'active') {
        const handle = Process.fromPid(pid);
        // The handle is only used to wait. Recheck the identity before waiting
        // so this cannot wait on a replacement that acquired the same PID.
        if (handle && processOwnerState(pid, identity) === 'active') await handle.waitForExit({ timeoutMs: exitWaitMs });
      }
      return { pid, state: processOwnerState(pid, identity) };
    }));
  }
}
