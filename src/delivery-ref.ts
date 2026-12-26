export type RefRequest = { root: string; parent: string; commit: string; subject: string; signal: Int32Array; diagnostic: Uint8Array };
export const ready = 1, commitRef = 2, finished = 4, failed = 5;
const abortRef = 3;
export const waitMs = 120_000;

export function signal(target: Int32Array, state: number) {
  Atomics.store(target, 0, state);
  Atomics.notify(target, 0);
}

/** Prepare Git's HEAD-dereferencing CAS, then confirm the intended symbolic target under Git's locks. */
export function advanceDeliveryRef(root: string, parent: string, commit: string, subject: string, verify: () => void) {
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const diagnostic = new Uint8Array(new SharedArrayBuffer(8192));
  const worker = new Worker(new URL('./delivery-ref-worker.ts', import.meta.url), { name: 'conductor-git-reference' });
  const awaitChange = (expected: number) => {
    if (Atomics.wait(state, 0, expected, waitMs) === 'timed-out') throw new Error('Timed out waiting for the Git reference transaction; verify the actual Git state.');
    const result = Atomics.load(state, 0);
    if (result === failed) {
      const message = new TextDecoder().decode(diagnostic.subarray(0, diagnostic.indexOf(0))).trim();
      throw new Error(message || 'Git reference transaction failed.');
    }
    return result;
  };
  try {
    worker.postMessage({ root, parent, commit, subject, signal: state, diagnostic } satisfies RefRequest);
    if (awaitChange(0) !== ready) throw new Error('Git did not prepare the reference transaction.');
    try { verify(); }
    catch (error) {
      signal(state, abortRef);
      awaitChange(abortRef);
      throw error;
    }
    signal(state, commitRef);
    if (awaitChange(commitRef) !== finished) throw new Error('Git did not confirm the reference transaction.');
  } finally { worker.terminate(); }
}

