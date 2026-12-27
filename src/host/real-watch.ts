import { watch, type FSWatcher } from 'node:fs';
import { sep } from 'node:path';
import type { Board } from '../planning/model.ts';
import { settleRealInputs } from '../publication/external-input.ts';
import { realPathBoundary } from '../publication/real-files.ts';
import { pendingWritebackPaths } from '../publication/publication-state.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { ContributionError } from '../workspace/checkpoints.ts';

export function formatExternalPaths(paths: readonly string[]): string {
  const escaped = [...new Set(paths)].sort().map(path => path.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, char =>
    `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`));
  return `文件有变化：${escaped.join(', ')}`;
}

const namespaceOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

export interface RealWatcher {
  flush(): void;
  refresh(board: Board): void;
  close(): void;
}

export function watchRealInputs(store: WorkspaceStore, lease: WorkspaceLease,
  callbacks: { wake: () => void; notice?: (text: string) => void | Promise<void> }, from?: number): RealWatcher {
  const baseline = store.baseline();
  let excluded = realPathBoundary(baseline);
  let mountRoot: string | undefined;
  // Only new confirmations in this owner run are eligible for notifications.
  // The startup scan still compares against the durable last confirmed state.
  let cursor = from ?? store.view().realInputs?.length ?? 0;
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let restartDelay = 100;
  let retryDelay = 50;
  let delayed = false;
  let closed = false;
  let full = true;
  let issued = '';
  let blockedHead: string | undefined;
  const paths = new Set<string>();
  const namespaces = new Set<string>();
  const waiting = new Set<string>();
  let reservationKey: string | undefined;

  const notice = (text: string) => {
    // The host inbox is advisory. Never put delivery on the sync or dispatch path.
    void Promise.resolve().then(() => closed ? undefined : callbacks.notice?.(text)).catch(() => {});
  };
  const readBoard = () => {
    try { return store.view(); }
    catch {
      const message = 'The real workspace binding is unavailable; file changes cannot be verified.';
      if (issued !== message) notice(message);
      issued = message;
    }
  };
  const publish = (board: Board) => {
    const log = board.realInputs ?? [];
    if (log.length <= cursor) return;
    const changes = log.slice(cursor);
    cursor = log.length;
    const external = changes.flatMap(step => step.writebackId ? [] : step.files.map(file => file.path));
    if (external.length) notice(formatExternalPaths(external));
    callbacks.wake();
  };
  const schedule = (delay: number) => {
    if (closed || timer && !delayed) return;
    clearTimeout(timer);
    delayed = delay > 15;
    timer = setTimeout(scan, delay);
    timer.unref();
  };
  function scan() {
    timer = undefined;
    delayed = false;
    if (closed) return;
    const board = readBoard();
    if (!board || board.closed || board.workspace?.recovery || board.delivery?.state === 'pending') return;
    const batch = full ? undefined : [...paths];
    const directories = full ? undefined : [...namespaces];
    full = false;
    paths.clear();
    namespaces.clear();
    if (batch?.length === 0 && !directories?.length) return;
    try {
      const { issues, deferred, reservations } = settleRealInputs(store, { lease, paths: batch, namespaces: directories }, baseline);
      if (!batch) waiting.clear();
      for (const path of deferred) waiting.add(path);
      if (deferred.length) reservationKey = reservations;
      blockedHead = undefined;
      const errors = issues.filter(issue => !issue.excluded).map(issue => `${JSON.stringify(issue.path || '.')}: ${issue.reason}`).sort().join('\n');
      if (errors && issued !== errors) notice(`Some real workspace paths could not be verified:\n${errors}`);
      issued = errors;
      for (const issue of issues) if (issue.retry) {
        if (directories?.includes(issue.path)) {
          namespaces.add(issue.path);
          // Keep the event names needed to determine whether an endpoint was missing.
          for (const path of batch ?? []) if (path === issue.path || namespaceOf(path) === issue.path) paths.add(path);
        } else if (issue.path) paths.add(issue.path);
        else full = true;
      }
      if (paths.size || namespaces.size || full) {
        schedule(retryDelay);
        retryDelay = Math.min(retryDelay * 2, 1000);
      } else retryDelay = 50;
    } catch (error) {
      if (batch) for (const path of batch) paths.add(path); else full = true;
      for (const dir of directories ?? []) namespaces.add(dir);
      if (error instanceof ContributionError && error.code === 'REAL_INPUT_RACE') {
        schedule(15);
      } else {
        const message = error instanceof ContributionError ? error.message : 'Real workspace reconciliation failed.';
        if (issued !== message) notice(message);
        issued = message;
        blockedHead = board.workspace?.head;
      }
    }
    const verified = readBoard();
    if (verified) publish(verified);
  }
  function disconnected() {
    if (closed || reconnect) return;
    const previous = watcher;
    watcher = undefined;
    full = true;
    schedule(0);
    reconnect = setTimeout(() => {
      reconnect = undefined;
      subscribe();
    }, restartDelay);
    reconnect.unref();
    restartDelay = Math.min(restartDelay * 2, 2000);
    previous?.close();
  }
  function subscribe() {
    try {
      watcher = watch(baseline.root, { recursive: true, persistent: false }, (event, name) => {
        const path = name?.split(sep).join('/');
        const marker = path?.match(/^(.+)\/\.git$/i)?.[1];
        if (!path) full = true;
        else if (marker && !excluded(marker)) paths.add(marker);
        else if (excluded(path)) return;
        else {
          paths.add(path);
          if (event === 'rename') namespaces.add(namespaceOf(path));
        }
        retryDelay = 50;
        schedule(15);
      });
      watcher.on('error', disconnected);
      watcher.on('close', disconnected);
      restartDelay = 100;
      // Subscribe first so writes made during initial/recovery reconciliation
      // are queued for a second path verification instead of being lost.
      full = true;
      schedule(0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const message = `Real workspace watcher unavailable${code ? ` (${code})` : ''}.`;
      if (issued !== message) notice(message);
      issued = message;
      disconnected();
    }
  }
  subscribe();
  return {
    flush() {
      clearTimeout(timer);
      scan();
    },
    refresh(board: Board) {
      if (closed) return;
      const currentMount = board.workspace?.provider?.state === 'mounted' ? board.workspace.provider.mountRoot : undefined;
      if (currentMount !== mountRoot) {
        mountRoot = currentMount;
        excluded = realPathBoundary(baseline, mountRoot);
      }
      publish(board);
      if (board.closed || board.workspace?.recovery || board.delivery?.state === 'pending') return;
      let released = false;
      if (waiting.size) {
        const key = store.read((state, db) => JSON.stringify([...pendingWritebackPaths(state, db)].sort()));
        if (reservationKey !== key) {
          for (const path of waiting) paths.add(path);
          waiting.clear();
          reservationKey = undefined;
          released = true;
        }
      }
      // A structural merge failure waits for a new target or a real event.
      // Do not discard its queued paths or continually rescan an unchanged tree.
      if ((!timer || released) && (!blockedHead || blockedHead !== board.workspace?.head) &&
        (paths.size || namespaces.size || full && watcher)) schedule(15);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(reconnect);
      watcher?.close();
    },
  };
}
