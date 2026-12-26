import { readFileSync } from 'node:fs';
import type { SharedAssignment } from './plan.ts';

const templates = new Map<string, string>();

export function prompt(path: string, vars?: Record<string, string>): string {
  let text = templates.get(path);
  if (text === undefined) {
    text = readFileSync(new URL(`../prompts/${path}.md`, import.meta.url), 'utf8').trim();
    templates.set(path, text);
  }
  return vars === undefined ? text : text.replace(/\{\{([\w-]+)\}\}/g, (match, key) =>
    Object.hasOwn(vars, key) ? vars[key] : match);
}

export function coordinatorPrompt(native: boolean): string {
  const sections = [
    prompt('coordinator/role'),
    prompt('coordinator/workflow'),
    prompt('coordinator/loop'),
  ];
  if (native) sections.push(prompt('coordinator/native'), prompt('collaboration/native-todo'));
  else sections.push(prompt('collaboration/local'), prompt('coordinator/todo'), prompt('collaboration/todo'));
  sections.push(prompt('collaboration/evidence'));
  return sections.join('\n\n');
}

export function specialistPrompt(
  phase: 'work' | 'review' | 'verify', access: 'inspect' | 'produce', native: boolean,
): string {
  const duty = phase === 'work'
    ? prompt('templates/work', { scope: prompt(`templates/${access}`) })
    : prompt(`templates/${phase}`);
  const sections = [
    duty,
    prompt(native ? 'collaboration/native-todo' : 'collaboration/todo'),
    prompt('collaboration/messages'),
    prompt('collaboration/evidence'),
    prompt(native ? 'collaboration/native' : 'collaboration/local'),
  ];
  if (native && phase !== 'work') sections.push(prompt('templates/group-acceptance'));
  if (!native) sections.push(prompt('collaboration/handoff-todo'));
  sections.push(prompt('collaboration/handoff'));
  return sections.join('\n\n');
}

export function sharedExpertPrompt(attempt: SharedAssignment, access: 'inspect' | 'produce'): string {
  const duty = attempt.review ? 'review' : access;
  return `${prompt(`templates/shared-${duty}-p1`)}\n\n${prompt('tools/shared-p1')}`;
}
