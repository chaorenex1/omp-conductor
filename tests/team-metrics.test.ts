import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveEvidence } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { startTeamMetrics } from './team-metrics.ts';

// A subprocess contract test for the preload, not an installed-team run.
// As with the installed launcher, Node starts Bun with the isolated profile.
for (const gap of ['none', 'before disk endpoint', 'second launch', 'final counters'] as const) test(gap === 'none'
  ? 'resource evidence attributes the Bun child, measures SQLite and I/O, and omits contents'
  : `resource evidence is partial without ${gap}`, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-team-metrics-')));
  try {
    const cwd = join(root, 'project');
    const control = join(cwd, '.omp', 'conductor');
    mkdirSync(control, { recursive: true });
    const heldControl = `${control}-held`;
    if (gap === 'before disk endpoint') {
      renameSync(control, heldControl);
      writeFileSync(control, 'not a control directory');
    }
    const evidence = new LiveEvidence(root, 'metrics-contract', 'local');
    const cli = join(root, 'host.ts');
    const launcher = join(root, 'launch.mjs');
    const notCli = join(root, 'other.ts');
    const marker = 'private-fixture-marker-é';
    const snapshot = JSON.stringify({ board: { marker } });
    const boardWire = JSON.stringify({ type: 'tool_execution_end', toolName: 'board', toolCallId: 'a', result: { marker } });
    writeFileSync(notCli, 'console.log("not the installed CLI");\n');
    writeFileSync(cli, `
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { Database } from 'bun:sqlite';
const marker = ${JSON.stringify(marker)};
const file = ${JSON.stringify(join(control, 'payload'))};
fs.writeFileSync(file, marker);
const body = fs.readFileSync(file);
const digest = createHash('sha256').update(body).digest('hex');
if (createHash('sha256').update(body).digest('hex') !== digest) process.exit(10);
const db = new Database(${JSON.stringify(join(control, 'state.db'))});
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS goals(id INTEGER, snapshot TEXT); DELETE FROM goals');
db.query('INSERT INTO goals VALUES(1,?)').run(JSON.stringify({ board: { marker } }));
const stored = db.query('SELECT id, snapshot FROM goals ORDER BY id DESC LIMIT 1').get();
if (JSON.parse(stored.snapshot).board.marker !== marker) process.exit(11);
const other = new Database(db.filename);
other.exec('PRAGMA busy_timeout = 0');
db.exec('BEGIN IMMEDIATE');
try { other.query('UPDATE goals SET id = 2').run(); process.exit(12); }
catch (error) { if (!String(error.code).startsWith('SQLITE_BUSY')) throw error; }
db.exec('ROLLBACK');
other.close();
db.query('PRAGMA wal_checkpoint(PASSIVE)').get();
db.close();
console.log(JSON.stringify({ type: 'ready' }));
for await (const line of createInterface({ input: process.stdin })) {
  if (JSON.parse(line).id !== 'initial-goal') process.exit(13);
  console.log(${JSON.stringify(boardWire)});
  console.log(JSON.stringify({ type: 'prompt_result', id: 'initial-goal', status: 'completed', agentInvoked: true, sessionSettled: true }));
}
`);
    writeFileSync(launcher, `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
const env = { ...process.env, OMP_CONDUCTOR_ROOT: process.cwd() };
const other = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(notCli)}], { env, stdio: 'ignore' });
const [otherExit] = await once(other, 'exit');
if (otherExit !== 0) process.exit(21);
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(cli)}], { env, stdio: 'inherit' });
const [exit] = await once(child, 'exit');
process.exitCode = exit ?? 22;
`);
    const node = Bun.which('node');
    if (!node) throw new Error('The fixture needs the same Node launcher as the installed workflow');
    const env: Record<string, string> = { HOME: root, PI_CODING_AGENT_DIR: root, TMPDIR: root, TMP: root, TEMP: root };
    for (const [key, value] of Object.entries(process.env)) {
      if (value && /^(path|pathext|systemroot|windir|systemdrive)$/i.test(key)) env[key] = value;
    }
    const metrics = startTeamMetrics({ cwd, env, evidence, installedCli: cli });
    const drive = () => liveRpc({ cwd, env, args: () => [node, launcher] }, evidence, 'Send the scripted fixture input.', { deadline: 5_000 });
    try {
      await metrics.ready;
      if (gap === 'before disk endpoint') {
        rmSync(control);
        renameSync(heldControl, control);
      }
      await drive();
      if (gap === 'second launch') {
        delete env.BUN_OPTIONS;
        await drive();
      }
      if (gap === 'final counters') {
        const file = readdirSync(evidence.dir).find(name => name.startsWith('team-resources-host-'));
        expect(file).toBeDefined();
        const path = join(evidence.dir, file!);
        const [start, ...samples] = readFileSync(path, 'utf8').trimEnd().split('\n');
        const last = samples.pop();
        expect(last && JSON.parse(last).type).toBe('exit');
        writeFileSync(path, [start, ...samples, ''].join('\n'));
      }
    } finally { await metrics.finish(); }
    const report = JSON.parse(readFileSync(join(evidence.dir, 'team-resources.json'), 'utf8'));
    expect(report.status).toBe(gap === 'none' ? 'observed' : 'partial');
    const [host] = report.processes;
    expect(host.start.probeRun).toBe(report.probeRun);
    expect(report.disk.endpoints).toEqual({ before: gap !== 'before disk endpoint', after: true });
    if (gap === 'before disk endpoint') expect(report.disk.growthLogicalBytes).toBeNull();
    if (gap === 'second launch') expect(report.invocations[1].missing).toContain('unique installed preload activation');
    if (gap === 'final counters') expect(report.invocations[0].missing).toContain('final host counters');
    expect(report.processes).toHaveLength(1);
    expect(report.launchTrace[0]).toMatchObject({ event: 'rpc-spawn', pid: host.start.ppid });
    expect(report.launchTrace[1]).toMatchObject({ event: 'rpc-exit', pid: host.start.ppid, exit: 0 });
    if (gap === 'final counters') expect(host.exit).toBeNull();
    else expect(host.exit).toMatchObject({ code: 0,
      fs: { read: { knownBytes: Buffer.byteLength(marker) }, write: { knownBytes: Buffer.byteLength(marker) } },
      hash: { digests: 2, repeatDigests: 1 },
      sqlite: { busyOrLocked: { calls: 1 } },
      snapshot: { rows: 1, lastBytes: Buffer.byteLength(snapshot), parse: { calls: 1 }, stringify: { calls: 1 } },
    });
    expect(host.checkpointResults[0]).toMatchObject({ busy: 0 });
    if (gap !== 'before disk endpoint') expect(report.disk.growthLogicalBytes).toBeGreaterThan(Buffer.byteLength(marker));
    expect(report.boardResponses[0]).toMatchObject({ frame: 'tool_execution_end', wireBytes: Buffer.byteLength(boardWire) });
    for (const file of readdirSync(evidence.dir).filter(name => name.startsWith('team-resources'))) {
      expect(readFileSync(join(evidence.dir, file), 'utf8')).not.toContain(marker);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 10_000);
