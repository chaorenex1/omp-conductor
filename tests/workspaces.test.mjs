import { expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeSeed, sweep } from '../bin/workspaces.mjs';

test('a folder without history gets an independent seed, never a Git repository in the original folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-launch-'));
  let seed;
  try {
    seed = nativeSeed(root);
    expect(existsSync(join(root, '.git'))).toBe(false);
    expect(execFileSync('git', ['ls-tree', 'HEAD'], { cwd: seed }).length).toBe(0);
    execFileSync('git', ['init', '-q'], { cwd: root });
    expect(nativeSeed(root)).toBe(seed);
    expect(nativeSeed(seed)).toBeUndefined();
  } finally {
    if (seed) rmSync(seed, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep leaves live or nonempty workspaces alone and retries abandoned empty directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-cleanup-'));
  const previous = process.env.OMP_CONDUCTOR_CLEANUP;
  sweep(root);
  const journal = process.env.OMP_CONDUCTOR_CLEANUP;
  try {
    const dead = spawnSync('node', ['-e', 'process.exit(0)']).pid;
    const base = join(root, 't123456789');
    const cwd = join(base, 'm');
    mkdirSync(cwd, { recursive: true });
    const receipt = join(journal, `${crypto.randomUUID()}.json`);
    const write = pid => writeFileSync(receipt, JSON.stringify({ id: 'group', pid, cwd }));
    write(process.pid);
    sweep(root);
    expect(existsSync(cwd)).toBe(true);
    write(dead);
    writeFileSync(join(cwd, 'proof'), 'do not discard');
    sweep(root);
    expect(existsSync(join(cwd, 'proof'))).toBe(true);
    rmSync(join(cwd, 'proof'));
    sweep(root);
    expect(existsSync(cwd)).toBe(false);
    expect(existsSync(receipt)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_CLEANUP;
    else process.env.OMP_CONDUCTOR_CLEANUP = previous;
  }
});
