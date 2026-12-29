// Shared only by opt-in view experiments. Tool results always come from the real CLI.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Step = { name: string; args: object };
export function response(id: string, action?: Step) {
  const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ id, model: 'driver',
    object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const delta = action ? { tool_calls: [{ index: 0, id, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.args) } }] }
    : { content: `view complete ${id}` };
  return new Response(chunk({ role: 'assistant' }) + chunk(delta) + chunk({}, action ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

export function environment(dir: string, mode: string) {
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val && /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|lang|term|shell|programfiles.*|systemdrive|localappdata|appdata|number_of_processors)$/i.test(key)) env[key] = val;
  }
  return { ...env, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: join(dir, 'profile'), PI_EDIT_VARIANT: 'replace',
    OMP_DAEMON_IDLE_GRACE_MS: '100', OMP_DAEMON_RESUME_LEASE_GRACE_MS: '100',
    OMP_CONDUCTOR_ROOT: join(dir, 'project'), VIEW_PROBE_DIR: dir, VIEW_PROBE_MODE: mode, PI_OFFLINE: '1', OMP_AUTH_ENCRYPT: '0' };
}

export function launchArgs(dir: string, extension: string, rpc = true) {
  const repo = resolve(import.meta.dir, '..');
  const cli = fileURLToPath(import.meta.resolve('@oh-my-pi/pi-coding-agent/cli.js'));
  return [process.execPath, '--no-env-file', '--no-install', '--preload', join(repo, 'bin/bootstrap.ts'),
    '--preload', join(import.meta.dir, 'view-probe-preload.ts'), cli, ...(rpc ? ['--mode', 'rpc'] : []),
    '--cwd', join(dir, 'project'), '--model', 'tprobe/driver', '--no-title', '--no-context-files', '--trusted-extension', extension];
}

export function cleanup(root: string) {
  // The private daemon briefly retains its mapped Windows addon after CLI
  // exit. Node's rm supports bounded backoff on EPERM during that interval.
  execFileSync('node', ['-e', `require('node:fs').rmSync(process.argv[1], { recursive: true, maxRetries: 12, retryDelay: 100 })`, root]);
  assert(!existsSync(root));
}
