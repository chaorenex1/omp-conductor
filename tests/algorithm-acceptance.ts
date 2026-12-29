// bun tests/algorithm-acceptance.ts --out <outside-worktree directory> [--scale smoke|20k|100k|1m|all] [--rounds N] [--sections range,capture,recovery] [--mount both|local|isolated|none]
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, mkdirSync, readdirSync, realpathSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backend, componentManifest, enabled, providerPath, target } from '../bin/workspace-component.mjs';
import { algorithmAcceptancePlan, object, type Event, type Section, type Stratum } from './algorithm-acceptance-plan.ts';

const usage = 'Usage: bun tests/algorithm-acceptance.ts --out <empty outside-worktree directory> [--scale smoke|20k|100k|1m|all] [--rounds 1..5] [--sections range,capture,recovery] [--mount both|local|isolated|none]';
const sections = ['range', 'capture', 'recovery'] as const;
const scales = { smoke: [128], '20k': [20_000], '100k': [100_000], '1m': [1_000_000], all: [20_000, 100_000, 1_000_000] };
const rawEvidenceTypes = { sample: true, failure: true, 'negative-control': true, 'first-use-cancellation': true, 'mounted-cache': true };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function options(args: string[]) {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!, value = args[i + 1];
    assert(['--out', '--scale', '--rounds', '--sections', '--mount'].includes(flag) && value && !value.startsWith('--') && !flags.has(flag), usage);
    flags.set(flag, value);
  }
  const out = flags.get('--out'), scale = flags.get('--scale') ?? 'smoke';
  assert(out && Object.hasOwn(scales, scale), usage);
  const count = flags.get('--rounds') ?? (scale === 'smoke' ? '1' : '3');
  assert(/^[1-5]$/.test(count), usage);
  const chosen = (flags.get('--sections') ?? sections.join(',')).split(',');
  assert(chosen.every(value => sections.includes(value as Section)) && new Set(chosen).size === chosen.length, usage);
  const mount = flags.get('--mount') ?? 'both';
  assert(mount === 'both' || mount === 'local' || mount === 'isolated' || mount === 'none', usage);
  return { out, scale: scale as keyof typeof scales, rounds: Number(count), sections: chosen as Section[], mount } as const;
}

function inside(parent: string, path: string) {
  const child = relative(parent, path);
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`));
}

function outsideWorktree(repo: string, path: string) {
  // Resolve the existing ancestor first, so a junction/symlink cannot redirect mkdir into the checkout.
  let ancestor = path;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  assert(!inside(repo, resolve(realpathSync.native(ancestor), relative(ancestor, path))), `Path must be outside the worktree: ${path}`);
}

function checkFault(name: string, xml: string) {
  const header = /<testsuites\b([^>]*)>/.exec(xml)?.[1];
  assert(header && /<\/testsuites>\s*$/.test(xml), 'Missing or incomplete Bun JUnit report');
  const escape: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
  const expected = name.replace(/[&<>"']/g, char => escape[char]!);
  let selected: 'passed' | 'skipped' | undefined;
  let count = 0, skipped = 0;
  for (const [, attributes, body = ''] of xml.matchAll(/<testcase\b([^<>]*?)(?:\/>|>([\s\S]*?)<\/testcase\s*>)/g)) {
    const reported = /\sname="([^"]*)"/.exec(attributes!)?.[1];
    assert(reported, 'Bun reported a fault test without a name');
    assert(!/<(?:failure|error)\b/.test(body), `Bun reported a failed fault test: ${reported}`);
    const ignored = /<skipped\b/.test(body);
    count++;
    if (ignored) skipped++;
    // Bun includes filtered siblings as skipped test cases even with an anchored name filter.
    if (reported !== expected) {
      assert(ignored, `Bun ran an unselected fault test: ${reported}`);
      continue;
    }
    assert(selected === undefined, `Bun reported the selected fault test more than once: ${name}`);
    selected = ignored ? 'skipped' : 'passed';
  }
  assert.equal(count, Number(/\stests="(\d+)"/.exec(header)?.[1]), 'Incomplete JUnit test cases');
  assert.equal(skipped, Number(/\sskipped="(\d+)"/.exec(header)?.[1]), 'Inconsistent JUnit skip count');
  assert(selected, `Bun did not report the exact selected fault test: ${name}`);
  if (selected === 'skipped') return `Bun skipped the selected fault test: ${name}`;
}

function timingStats(values: number[]) {
  if (!values.length) return { count: 0 };
  const sorted = values.toSorted((a, b) => a - b);
  const last = sorted.at(-1)!;
  if (sorted.length === 1) return { count: 1, max: last };
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return { count: sorted.length, median, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: last };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    console.log('For 100k use --sections range,capture; for 1m use --sections range. Requested sections without workloads make a run incomplete.');
    return;
  }
  const selected = options(args);
  const repo = realpathSync.native(resolve(import.meta.dir, '..'));
  const temp = realpathSync.native(tmpdir());
  const requested = resolve(selected.out);
  outsideWorktree(repo, requested);
  outsideWorktree(repo, temp);
  mkdirSync(requested, { recursive: true });
  const out = realpathSync.native(requested);
  outsideWorktree(repo, out);
  assert.equal(readdirSync(out).length, 0, `Archive directory must be empty: ${out}`);
  const archive = (name: string) => join(out, name);
  const json = (name: string, value: unknown) => writeFileSync(archive(name), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  const rawSamples = archive('samples.jsonl');
  writeFileSync(rawSamples, '', { flag: 'wx' });
  const config = archive('fixture.gitconfig');
  writeFileSync(config, '', { flag: 'wx' });
  // Tests use throwaway repositories. Inherited Git overrides must not redirect fixture writes.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_/i.test(key) && key !== 'OMP_CAPTURE_STORAGE_FIXTURE')),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config, TMPDIR: temp, TMP: temp, TEMP: temp, NO_COLOR: '1' };
  const plan = algorithmAcceptancePlan(scales[selected.scale], selected.scale === 'smoke', selected.rounds);
  const unsupportedSections = selected.sections.filter(section => !plan.some(job => job.section === section));
  const jobs: Array<{ id: string; section: Section; command: string[]; status: 'passed' | 'failed' | 'skipped';
    reason?: string; exitCode?: number; signal?: string | number | null; samples: number; stdout?: string; stderr?: string; junit?: string }> = [];
  const groups = new Map<string, { stratum: Stratum; valid: number; invalid: number; metrics: Map<string, number[]> }>();
  const platform = { target, backend, supportedProviderTarget: enabled, platform: process.platform, arch: process.arch,
    release: release(), bun: Bun.version, logicalCpus: cpus().length, cpu: cpus()[0]?.model,
    unixHeldHandleControl: process.platform === 'linux' || process.platform === 'darwin' ? 'applicable' : 'not-applicable; portable pinned-root and native retired-root controls apply',
    systemMemoryBytes: totalmem(), fixtureFilesystemMagic: statfsSync(temp).type, archiveFilesystemMagic: statfsSync(out).type,
    liveOptIn: process.env.OMP_CONDUCTOR_LIVE === '1', fixtureTemp: temp };
  let native: { status: 'not-requested' } | { status: 'matched'; manifest: object } |
    { status: 'unavailable'; reason: string } = { status: 'not-requested' };
  if (plan.some(job => job.native && selected.sections.includes(job.section) && !(job.mount && selected.mount === 'none'))) {
    try { native = { status: 'matched', manifest: componentManifest(providerPath()) }; }
    catch (error) { native = { status: 'unavailable', reason: errorText(error) }; }
  }
  json('plan.json', { selected, unsupportedSections, platform, native, jobs: plan.map(({ verify: _verify, verifyGrowth: _growth, ...job }) => job),
    scopes: { smoke: 'bounded workloads, not full-size evidence', range: 'logical algorithm only, not disk or provider throughput',
      capture: 'real files and production capture/discovery, not an installed package',
      recovery: 'real mounts, a separate TypeScript async cancellation control, and independent access/fault checks',
      scaleLimit: '20k mixed and 100k small are separate on-disk workloads; 1M is logical only' },
    measurement: { physicalWrites: 'unsupported by the gate; file lengths and logical bytes are not cumulative device writes',
      memory: 'host capacity is context only; process/cache/queue counters remain separately labeled by their producing drivers',
      cache: 'cache comparisons are per driver/workload; no machine-wide OS cache flush',
      range: 'Point gates bound total SQL work separately from returned or changed logical path rows, plus Merkle page bodies and hash work. SQLite rows examined internally are not measured. Multi-scale runs compare like phases against the smallest verified scale.',
      latencyTargets: 'not evaluated at this algorithm gate; installation and end-to-end targets are Step 19' } });
  for (const section of unsupportedSections) console.log(`SKIPPED ${section}: no ${selected.scale} workload scheduled for this section`);
  for (const job of plan) {
    const command = job.mount && selected.mount !== 'both' && selected.mount !== 'none' && job.args.includes('both')
      ? job.args.map(arg => arg === 'both' ? selected.mount : arg) : job.args;
    const junit = job.test ? `${job.id}.junit.xml` : undefined;
    const executable = junit ? [...command, '--reporter=junit', `--reporter-outfile=${archive(junit)}`] : command;
    const state: typeof jobs[number] = { id: job.id, section: job.section, command: [process.execPath, ...executable], status: 'skipped', samples: 0 };
    jobs.push(state);
    if (!selected.sections.includes(job.section)) state.reason = 'section not requested';
    else if (job.mount && (selected.mount === 'none' || (job.mode && selected.mount !== 'both' && job.mode !== selected.mount)))
      state.reason = 'mount mode not requested';
    else if (job.mount && !platform.liveOptIn) state.reason = 'real mount requires OMP_CONDUCTOR_LIVE=1';
    else if (job.native && native.status === 'unavailable') state.reason = native.reason;
    if (state.reason) { console.log(`SKIPPED ${job.id}: ${state.reason}`); continue; }
    const stdout = state.stdout = `${job.id}.stdout`, stderr = state.stderr = `${job.id}.stderr`;
    state.junit = junit;
    const events: Event[] = [];
    const accepted: Array<{ row: Event; stratum: Stratum; metrics: Record<string, number> }> = [];
    let skip: string | undefined;
    const failures: string[] = [];
    try {
      writeFileSync(archive(stdout), '', { flag: 'wx' });
      writeFileSync(archive(stderr), '', { flag: 'wx' });
      const child = Bun.spawn(state.command, { cwd: repo, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [exit, stdoutWrite, stderrWrite] = await Promise.allSettled([
        child.exited, Bun.write(archive(stdout), new Response(child.stdout)), Bun.write(archive(stderr), new Response(child.stderr)),
      ]);
      if (exit.status === 'rejected') throw exit.reason;
      state.exitCode = exit.value;
      state.signal = child.signalCode;
      if (stdoutWrite.status === 'rejected') throw stdoutWrite.reason;
      if (stderrWrite.status === 'rejected') throw stderrWrite.reason;
      if (state.exitCode !== 0 || state.signal) failures.push(`child exited ${state.exitCode}${state.signal ? ` (${state.signal})` : ''}`);
      if (job.test && junit) skip = checkFault(job.test, await Bun.file(archive(junit)).text());
      else {
        const text = await Bun.file(archive(stdout)).text();
        for (const [index, line] of text.split(/\r?\n/).entries()) {
          if (!line.trim()) continue;
          try { events.push(object(JSON.parse(line), 'event')); }
          catch (error) { failures.push(`stdout line ${index + 1}: ${errorText(error)}`); }
        }
        for (const row of events) {
          if (row.valid === false || row.type === 'failure' || row.status === 'failed' || row.status === 'fail')
            failures.push(JSON.stringify(row.failure ?? row.reason ?? row));
          if (row.type === 'skip' || row.status === 'skipped') skip = `driver skipped required evidence: ${JSON.stringify(row)}`;
        }
        job.verify!(events, selected.mount === 'local' || selected.mount === 'isolated' ? [selected.mount] : ['local', 'isolated'], accepted);
        assert.equal(accepted.length, events.filter(row => typeof row.type === 'string' && row.type !== 'failure' && Object.hasOwn(rawEvidenceTypes, row.type)).length,
          'A raw timing or fault-control observation was not independently validated');
        if (!failures.length && !skip) job.verifyGrowth?.(accepted);
      }
    } catch (error) { failures.push(errorText(error)); }
    state.status = failures.length ? 'failed' : skip ? 'skipped' : 'passed';
    state.reason = failures.length ? failures.join('; ') : skip;
    const normalized = new Map(accepted.map(sample => [sample.row, sample]));
    for (const row of events) {
      const sample = normalized.get(row);
      if (typeof row.type !== 'string' || !Object.hasOwn(rawEvidenceTypes, row.type)) continue;
      appendFileSync(rawSamples, `${JSON.stringify({ job: job.id, valid: state.status === 'passed' && !!sample,
        reason: state.reason, stratum: sample?.stratum, metrics: sample?.metrics, row })}\n`);
      state.samples++;
      if (!sample) continue;
      const { stratum, metrics } = sample;
      const key = JSON.stringify(stratum);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { stratum, valid: 0, invalid: 0, metrics: new Map() });
      if (state.status !== 'passed') { group.invalid++; continue; }
      group.valid++;
      for (const [metric, value] of Object.entries(metrics)) {
        const values = group.metrics.get(metric);
        if (values) values.push(value);
        else group.metrics.set(metric, [value]);
      }
    }
    console.log(`${state.status.toUpperCase()} ${job.id}${state.reason ? `: ${state.reason}` : ''}`);
  }
  const failed = jobs.filter(job => job.status === 'failed').length;
  const skipped = jobs.filter(job => job.status === 'skipped').length;
  const unrequestedMode = selected.mount !== 'both' && plan.some(job => job.mount && selected.sections.includes(job.section));
  const status = failed ? 'failed' : skipped || unrequestedMode || unsupportedSections.length ? 'incomplete' : 'passed';
  const rawSamplesCount = jobs.reduce((sum, job) => sum + job.samples, 0);
  const validSamples = [...groups.values()].reduce((sum, group) => sum + group.valid, 0);
  json('report.json', { status, unsupportedSections, platform, native, jobs, counts: { passed: jobs.length - failed - skipped, failed, skipped,
    rawSamples: rawSamplesCount, validSamples, invalidSamples: rawSamplesCount - validSamples },
    distributions: [...groups.values()].map(({ stratum, valid, invalid, metrics }) => ({ stratum, valid, invalid,
      timingsMs: Object.fromEntries([...metrics].map(([metric, values]) => [metric, { ...timingStats(values), unavailable: valid - values.length }])) })) });
  console.log(`${status.toUpperCase()}: ${archive('report.json')}`);
  process.exitCode = status === 'passed' ? 0 : status === 'failed' ? 1 : 2;
}

await main();
