import { stat, git, gitEnv } from './baseline-git.ts';

// Invoked in its own Bun process so the synchronous baseline API can keep the
// index locked while confirming HEAD between Git's prepare and commit phases.
if (import.meta.main) {
  const [root, target, head, headLock, subject] = process.argv.slice(2);
  const proc = Bun.spawn(['git', '--no-optional-locks', '-c', 'user.useConfigOnly=true',
    'update-ref', '-m', `commit (initial): ${subject}`, '--stdin'], {
    cwd: root, env: gitEnv(), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  const error = new Response(proc.stderr).text();
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  async function response(expected: string) {
    while (!buffered.includes('\n')) {
      const next = await reader.read();
      if (next.done) throw new Error((await error).trim() || `Git stopped before ${expected}`);
      buffered += next.value;
    }
    const end = buffered.indexOf('\n');
    const line = buffered.slice(0, end).trimEnd();
    buffered = buffered.slice(end + 1);
    if (line !== expected) throw new Error(`Git reference transaction: expected ${expected}, got ${line}`);
  }
  try {
    proc.stdin.write(`start\noption no-deref\ncreate ${target} ${head}\nprepare\n`);
    proc.stdin.flush();
    await response('start: ok');
    await response('prepare: ok');
    // The files backend acquires this lock for the HEAD reflog when the
    // updated branch is still checked out. Other branches do not lock HEAD.
    if (!stat(headLock)?.isFile() || git(root, ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD']).text() !== target) {
      throw new Error('Cannot verify the locked initial Git target; the reference was not updated');
    }
    proc.stdin.write('commit\n');
    proc.stdin.end();
    await response('commit: ok');
    if (await proc.exited !== 0) throw new Error((await error).trim() || 'Git reference transaction failed');
  } catch (error) {
    try { proc.stdin.end(); } catch { /* Git may already have closed its input. */ }
    await proc.exited;
    throw error;
  }
}
