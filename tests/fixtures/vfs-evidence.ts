import assert from 'node:assert/strict';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, hostname, platform, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import type { InstalledPackage, PackageProof } from '../team-acceptance-install.ts';

export type VfsInputs = {
  caseId: string;
  out: string;
  candidate?: string;
  candidateArchive?: string;
  previous?: string;
};

type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number };
type RunResult = { exitCode: number; stdout: Buffer; stderr: Buffer };
export type VfsCaseContext = Readonly<VfsInputs> & {
  readonly installation?: Readonly<{ install: InstalledPackage; proof: PackageProof }>;
  record(name: string, observed: unknown): void;
  run(name: string, cmd: string[], options?: RunOptions): Promise<RunResult>;
};

export function hostIdentity() {
  const kernel = release();
  return { hostname: hostname(), platform: platform(), arch: arch(), kernel,
    environment: process.platform === 'linux' && /microsoft|wsl/i.test(kernel) ? (/wsl2/i.test(kernel) ? 'WSL2' : 'WSL') : 'native',
    bun: Bun.version, cpu: cpus()[0]?.model ?? null, logicalCpus: cpus().length, memoryBytes: totalmem(), tempDirectory: tmpdir() };
}

export function writeEvidence(path: string, body: unknown) {
  const json = JSON.stringify(body, null, 2);
  assert(json !== undefined, `No JSON evidence for ${path}`);
  writeFileSync(path, `${json}\n`, { flag: 'wx' });
}

function checkName(name: string) {
  assert(/^[a-z0-9][a-z0-9._-]*$/i.test(name), `Invalid evidence name: ${name}`);
}

export async function launchToFiles(cmd: string[], stdoutPath: string, stderrPath: string, options: RunOptions = {}) {
  // Exclusive creation also claims the initially empty case directory for its only worker.
  const stdout = openSync(stdoutPath, 'wx');
  try {
    const stderr = openSync(stderrPath, 'wx');
    try {
      const child = Bun.spawn(cmd, { cwd: options.cwd, env: options.env, stdin: 'ignore', stdout, stderr, windowsHide: true,
        signal: options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs) });
      const code = await child.exited;
      return { code, signal: child.signalCode ?? null };
    } finally { closeSync(stderr); }
  } finally { closeSync(stdout); }
}

export function vfsEvidence(input: VfsInputs) {
  const observations = new Map<string, string>();
  const commands = new Map<string, string>();
  for (const name of ['observations', 'commands']) mkdirSync(join(input.out, name));
  const ctx: VfsCaseContext = {
    ...input,
    record(name, observed) {
      checkName(name);
      const file = `observations/${name}.json`;
      writeEvidence(join(input.out, file), observed);
      observations.set(name, file);
    },
    async run(name, cmd, options = {}) {
      checkName(name);
      assert(cmd.length > 0, 'Evidence command is empty');
      const directory = `commands/${name}`;
      const path = join(input.out, directory);
      mkdirSync(path);
      writeEvidence(join(path, 'command.json'), { argv: cmd, cwd: options.cwd ?? process.cwd() });
      commands.set(name, directory);
      try {
        const stdout = join(path, 'stdout.log');
        const stderr = join(path, 'stderr.log');
        const { code: exitCode, signal } = await launchToFiles(cmd, stdout, stderr, options);
        writeEvidence(join(path, 'exit.json'), { exitCode, signal });
        return { exitCode, stdout: readFileSync(stdout), stderr: readFileSync(stderr) };
      } catch (error) {
        writeEvidence(join(path, 'error.json'), evidenceError(error));
        throw error;
      }
    },
  };
  return { ctx: Object.freeze(ctx), observations, commands };
}

export function evidenceError(error: unknown): unknown {
  if (!(error instanceof Error)) return { message: String(error) };
  const { name, message, stack, cause } = error;
  const details = { name, message, stack, ...('code' in error && { code: error.code }) };
  if (error instanceof AggregateError) return { ...details, errors: error.errors.map(evidenceError) };
  return cause === undefined ? details : { ...details, cause: String(cause) };
}
