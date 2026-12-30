import { readFileSync } from 'node:fs';

const templates = new Map<string, string>();

export function prompt(path: string, vars?: Record<string, string>): string {
  let text = templates.get(path);
  if (text === undefined) {
    text = readFileSync(new URL(`../../prompts/${path}.md`, import.meta.url), 'utf8').trim();
    templates.set(path, text);
  }
  return vars ? interpolate(text, vars) : text;
}

export function interpolate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{([\w-]+)\}\}/g, (_, key: string) => {
    if (!Object.hasOwn(vars, key)) throw new Error(`Missing prompt variable: ${key}`);
    return vars[key]!;
  });
}

const commonModules = ['collaboration/principles', 'collaboration/communication', 'collaboration/planning'];
const workModules = [
  'collaboration/coordination', 'collaboration/conflicts', 'collaboration/workspace', 'collaboration/handoff',
];

function assemble(paths: string[]) {
  return Array.from(new Set(paths), path => prompt(path)).join('\n\n');
}

export function mainPrompt(): string {
  return prompt('main', {
    recoveryQuery: prompt('tools/recovery-query'),
    principles: prompt('collaboration/principles'),
    communication: prompt('collaboration/communication'),
    assignments: prompt('collaboration/assignments'),
    supervision: prompt('collaboration/supervision'),
    delivery: prompt('collaboration/delivery'),
  });
}

export function sharedCoordinatorPrompt(): string {
  return assemble([
    'coordinator', ...commonModules, 'coordinator/workspace', 'collaboration/assignments', ...workModules,
    'collaboration/supervision', 'collaboration/delivery',
  ]);
}

export function sharedExpertPrompt(): string {
  return assemble(['expert', ...commonModules, ...workModules]);
}
