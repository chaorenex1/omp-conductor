import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise the real resolver in a fresh VM; registering the plugin in bun test
// would change the imports of unrelated tests and miss preload ordering bugs.
test('concurrent native workspaces get single-use, owner-bound receipts from the actual handles', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-receipt-'));
  try {
    const git = (args: string[]) => execFileSync('git', args, { cwd: root });
    git(['init', '-q', '--template=']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base', '--allow-empty']);
    const cwd = join(import.meta.dir, '..');
    const run = Bun.spawnSync([process.execPath, '--preload', join(cwd, 'tests/fixtures/observe.ts'), '-e', `
      import { nativeWorkspace } from '@oh-my-pi/pi-coding-agent/task/isolation-runner';
      import { parseIsolationBackend } from '@oh-my-pi/pi-coding-agent/task/worktree';
      import { takeIsolation } from './tests/fixtures/isolation.ts';
      import assert from 'node:assert/strict';
      const requests = ['rcopy', process.platform === 'darwin' ? 'projfs' : 'apfs'];
      const receipts = await Promise.all(requests.map(async requested => {
        const id = 'Receipt-' + crypto.randomUUID();
        const workspace = await nativeWorkspace(parseIsolationBackend(requested))(process.env.RECEIPT_ROOT, id);
        try {
          assert.equal(takeIsolation(workspace.dir, 'wrong-member'), undefined);
          const receipt = takeIsolation(workspace.dir, id);
          assert.equal(takeIsolation(workspace.dir, id), undefined);
          return receipt;
        } finally { await workspace.cleanup(); }
      }));
      console.log(JSON.stringify(receipts));
    `], { cwd, env: { ...process.env, RECEIPT_ROOT: root } });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const [direct, fallback] = JSON.parse(run.stdout.toString());
    expect(direct).toEqual({ requestedBackend: 'rcopy', actualBackend: 'rcopy', fellBack: false, fallbackReason: null });
    expect(fallback.requestedBackend).toBe(process.platform === 'darwin' ? 'projfs' : 'apfs');
    expect(fallback.fellBack).toBe(true);
    expect(fallback.actualBackend).not.toBe(fallback.requestedBackend);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
