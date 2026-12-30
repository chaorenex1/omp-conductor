import { Database, type Statement } from 'bun:sqlite';
import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';

export interface WorkspaceSignal {
  readonly goalId: string;
  readonly runEpoch: number;
  readonly type: 'board' | 'report' | 'sync-target' | 'branch-available' | 'branch-terminal' | 'authority';
  readonly seq: number;
  readonly groupId?: string;
}

type Binding = Pick<WorkspaceSignal, 'goalId' | 'runEpoch'>;
type SignalListener = (signal: WorkspaceSignal) => void;
const writes = new WeakMap<Database, number>();

export function initializeWorkspaceSignals(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_signals (
    goal_id TEXT NOT NULL, epoch INTEGER NOT NULL, type TEXT NOT NULL, group_id TEXT NOT NULL,
    seq INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(goal_id, epoch, type, group_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS workspace_signals_seq ON workspace_signals(seq);`);
}

/** Advances a coalesced watermark as part of the transaction recording the underlying fact. */
export function noteWorkspaceSignal(db: Database, binding: Binding, type: WorkspaceSignal['type'], groupId = ''): void {
  db.run(`INSERT INTO workspace_signals(goal_id,epoch,type,group_id,seq,version)
    VALUES (?,?,?,?,(SELECT COALESCE(MAX(seq),0)+1 FROM workspace_signals),1)
    ON CONFLICT(goal_id,epoch,type,group_id) DO UPDATE SET seq=excluded.seq,version=version+1`,
  [binding.goalId, binding.runEpoch, type, groupId]);
  writes.set(db, workspaceSignalWrites(db) + 1);
}

export function workspaceSignalWrites(db: Database): number { return writes.get(db) ?? 0; }

export function workspaceSignalVersion(db: Database, { goalId, runEpoch }: Binding,
  type: WorkspaceSignal['type'], groupId = ''): number {
  return db.query<{ version: number }, [string, number, string, string]>(
    'SELECT version FROM workspace_signals WHERE goal_id=? AND epoch=? AND type=? AND group_id=?',
  ).get(goalId, runEpoch, type, groupId)?.version ?? 0;
}

const subscribers = new Map<string, WorkspaceSignalFeed>();
const pageSize = 128;
const repairMs = 1_000;

type SignalRow = Omit<WorkspaceSignal, 'groupId'> & { groupId: string | null };
interface SignalSource {
  db: Database;
  version: Statement<{ data_version: number }, []>;
  latest: Statement<{ seq: number }, []>;
  pending: Statement<SignalRow, [number, number]>;
}

function sourceFor(file: string): SignalSource {
  const db = new Database(file, { readonly: true, strict: true });
  try {
    return {
      db,
      version: db.query<{ data_version: number }, []>('PRAGMA data_version'),
      latest: db.query<{ seq: number }, []>('SELECT COALESCE(MAX(seq),0) AS seq FROM workspace_signals'),
      pending: db.query<SignalRow, [number, number]>(`SELECT goal_id AS goalId, epoch AS runEpoch,
        type, seq, NULLIF(group_id,'') AS groupId FROM workspace_signals WHERE seq>? ORDER BY seq LIMIT ?`),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

class WorkspaceSignalFeed {
  readonly listeners = new Set<SignalListener>();
  private source?: SignalSource;
  private watcher?: FSWatcher;
  private repair?: ReturnType<typeof setInterval>;
  private queued?: ReturnType<typeof setTimeout>;
  private version?: number;
  private cursor = 0;
  private more = false;

  constructor(private readonly file: string) {}

  start(): void {
    this.connectWatcher();
    this.pull(true);
    // File notifications may arrive before SQLite publishes the WAL commit, or be
    // dropped on disconnect. Repair only checks this connection's data_version.
    this.repair = setInterval(() => {
      this.connectWatcher();
      this.pull();
    }, repairMs);
    this.repair.unref();
  }

  private connectWatcher(): void {
    if (this.watcher) return;
    const dbName = basename(this.file);
    try {
      const watcher = watch(dirname(this.file), { persistent: false }, (_kind, name) => {
        if (!name || name === dbName || name === `${dbName}-wal` || name === `${dbName}-journal`) this.kick(12);
      });
      const disconnected = () => {
        if (this.watcher !== watcher) return;
        this.watcher = undefined;
        this.kick();
      };
      watcher.on('error', () => { disconnected(); watcher.close(); });
      watcher.on('close', disconnected);
      this.watcher = watcher;
    } catch { /* The lightweight repair tick retries a disconnected directory watch. */ }
  }

  kick(delay = 0): void {
    if (this.queued || !this.listeners.size) return;
    this.queued = setTimeout(() => {
      this.queued = undefined;
      this.pull();
    }, delay);
    this.queued.unref();
  }

  private pull(initial = false): void {
    if (!this.listeners.size) return;
    try {
      const source = this.source ??= sourceFor(this.file);
      const version = source.version.get()!.data_version;
      if (version === this.version && !this.more) return;
      this.version = version;
      if (initial) this.cursor = source.latest.get()!.seq;
      else {
        const rows = source.pending.all(this.cursor, pageSize);
        this.more = rows.length === pageSize;
        for (const { goalId, runEpoch, type, seq, groupId } of rows) {
          this.cursor = seq;
          const signal = groupId ? { goalId, runEpoch, type, seq, groupId } : { goalId, runEpoch, type, seq };
          for (const listener of this.listeners) {
            try { listener(signal); }
            catch { /* One observer cannot keep the others from seeing committed facts. */ }
          }
        }
      }
      // Recheck only our connection, including commits made during delivery.
      if (this.source === source && (this.more || source.version.get()!.data_version !== version)) this.kick();
    } catch {
      this.source?.db.close();
      this.source = undefined;
      this.version = undefined;
    }
  }

  stop(): void {
    clearInterval(this.repair);
    clearTimeout(this.queued);
    const watcher = this.watcher;
    this.watcher = undefined;
    watcher?.close();
    this.source?.db.close();
    this.source = undefined;
  }
}

/** Register before loading the authoritative projection. Reopen by reading that projection again. */
export function watchWorkspaceSignals(file: string, notify: SignalListener): () => void {
  let feed = subscribers.get(file);
  const start = !feed;
  if (!feed) subscribers.set(file, feed = new WorkspaceSignalFeed(file));
  const listener = (signal: WorkspaceSignal) => notify(signal);
  feed.listeners.add(listener);
  if (start) feed.start();
  return () => {
    if (!feed.listeners.delete(listener) || feed.listeners.size) return;
    subscribers.delete(file);
    feed.stop();
  };
}

/** Called only after the writer's SQLite transaction commits. */
export function announceWorkspaceCommit(file: string): void { subscribers.get(file)?.kick(); }
