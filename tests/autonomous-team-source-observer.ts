// This preload observes native placement in the disposable stock and installed runs.
// The only fault injection is replacing the named fixture definition after native preflight pins it.
import { strict as assert } from 'node:assert';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { threadId } from 'node:worker_threads';
import { plugin } from 'bun';

const { ACCEPTANCE_ROLE_MODULE: target, ACCEPTANCE_ROLE_TRACE: receipt, ACCEPTANCE_ROLE_RUN: comparison,
  ACCEPTANCE_REPLACEMENT_FILE: replacement, ACCEPTANCE_REPLACEMENT_TEXT: replacementText } = process.env;
assert(target && receipt && (comparison === 'stock' || comparison === 'managed'));
const modulePath = realpathSync.native(target);

// The worker uses its own module loader. Do not instrument unrelated workers.
globalThis.Worker = new Proxy(globalThis.Worker, {
  construct(WorkerClass, args, newTarget) {
    const [entry, options] = args;
    if (options?.argv?.includes('__omp_worker_subagent') || /[/\\]subagent-worker-entry\.ts$/.test(String(entry))) {
      const configured = options?.preload;
      const preloads = typeof configured === 'string' ? [configured] : configured ?? [];
      if (!preloads.includes(import.meta.path)) args[1] = { ...options, preload: [import.meta.path, ...preloads] };
    }
    return Reflect.construct(WorkerClass, args, newTarget);
  },
});

const record = (event: string, fields: object) => appendFileSync(receipt, JSON.stringify({ event, comparison, threadId, ...fields }) + '\n');
const observe = (member: string, cwd: string) => record('native-session-prompt', { member, cwd });
const replace = (source: string, anchor: string, next: string) => {
  assert.equal(source.split(anchor).length, 2, `Pinned acceptance boundary unavailable: ${anchor}`);
  return source.replace(anchor, next);
};
plugin({ name: 'installed-role-source-observer', setup(build) {
  const specifier = 'conductor-acceptance-role-observer';
  build.module(specifier, () => ({ loader: 'object', exports: { observe, replacePinned(roles: readonly string[]) {
    if (!roles.includes('source-replaceable')) return;
    assert(replacement && replacementText);
    const before = readFileSync(replacement, 'utf8');
    assert.notEqual(before, replacementText);
    writeFileSync(replacement, replacementText);
    record('definition-replaced-after-native-preflight', { name: 'source-replaceable', before, after: replacementText });
  } } }));
  build.onLoad({ filter: comparison === 'stock' ? /[/\\]task[/\\]executor\.ts$/ : /[/\\]src[/\\]host[/\\]route\.ts$/ }, ({ path }) => {
    if (realpathSync.native(path) !== modulePath) return;
    let source = readFileSync(path, 'utf8');
    if (comparison === 'stock') {
      const anchor = 'const inputs = spec.prompt;';
      source = replace(source, anchor, `${anchor}\nacceptanceObserve(inputs.id, inputs.cwd);`);
    } else {
      source = replace(source, 'export function routedPrompt(', 'function observedRoutedPrompt(');
      source = replace(source, 'export function pinNativeRoles(', 'function observedPinNativeRoles(');
      source += `
        export function routedPrompt(...args: Parameters<typeof observedRoutedPrompt>) {
          const prompt = observedRoutedPrompt(...args);
          if (prompt) acceptanceObserve(args[0], args[1]);
          return prompt;
        }
        export function pinNativeRoles(...args: Parameters<typeof observedPinNativeRoles>) {
          observedPinNativeRoles(...args);
          replacePinned(args[3].map(policy => policy.agent.name));
        }
      `;
    }
    return { loader: 'ts', contents: `${source}\nimport { observe as acceptanceObserve, replacePinned } from '${specifier}';` };
  });
} });
