import { gitEnv } from '../baseline/baseline-git.ts';
import { commitRef, failed, finished, ready, signal, waitMs, type RefRequest } from './delivery-ref.ts';

self.onmessage = ({ data }: MessageEvent<RefRequest>) => { void run(data); };

async function run({ root, parent, commit, subject, signal: state, diagnostic }: RefRequest) {
  try {
    const proc = Bun.spawn(['git', '--no-optional-locks', '--no-replace-objects', '-c', 'user.useConfigOnly=true', 'update-ref', '--create-reflog',
      '-m', `commit: ${subject}`, '--stdin'], { cwd: root, env: gitEnv(), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    const stderr = new Response(proc.stderr).text();
    const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = '';
    async function response(expected: string) {
      let end: number;
      while ((end = buffered.indexOf('\n')) === -1) {
        const next = await reader.read();
        if (next.done) throw new Error((await stderr).trim() || `Git stopped before confirming ${expected}`);
        buffered += next.value;
      }
      const line = buffered.slice(0, end).trimEnd();
      buffered = buffered.slice(end + 1);
      if (line !== expected) throw new Error(`Git reference transaction: expected ${expected}, got ${line}`);
    }
    try {
      proc.stdin.write(`start\nupdate HEAD ${commit} ${parent}\nprepare\n`);
      proc.stdin.flush();
      await response('start: ok');
      await response('prepare: ok');
      signal(state, ready);
      Atomics.wait(state, 0, ready, waitMs);
      const action = Atomics.load(state, 0) === commitRef ? 'commit' : 'abort';
      proc.stdin.write(`${action}\n`);
      proc.stdin.end();
      await response(`${action}: ok`);
      if (await proc.exited !== 0) throw new Error((await stderr).trim() || 'Git reference transaction failed');
    } finally {
      // Closing Git's input without commit aborts the prepared transaction on any failure.
      try { proc.stdin.end(); } finally { await proc.exited; }
    }
    signal(state, finished);
  } catch (error) {
    new TextEncoder().encodeInto(error instanceof Error ? error.message : String(error), diagnostic.subarray(0, -1));
    signal(state, failed);
  }
}
