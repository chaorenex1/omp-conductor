import { readFileSync } from 'node:fs';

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

export function coordinatorPrompt(): string {
  return [
    prompt('coordinator/role'),
    prompt('coordinator/workflow'),
    prompt('coordinator/loop'),
    prompt('coordinator/layerfs'),
    prompt('collaboration/todo'),
    prompt('collaboration/evidence'),
  ].join('\n\n');
}

export function specialistPrompt(phase: 'work' | 'review' | 'verify', access: 'inspect' | 'produce', layered: boolean): string {
  const duty = phase === 'work'
    ? prompt('templates/work', { scope: prompt(`templates/${access}`) })
    : prompt(`templates/${phase}`);
  const sections = [duty, prompt('collaboration/todo'), prompt('collaboration/messages'), prompt('collaboration/evidence')];
  if (layered) {
    sections.push(prompt('collaboration/layerfs'), phase === 'work'
      ? prompt('collaboration/group-work') : prompt('templates/group-acceptance'));
  }
  sections.push(prompt('collaboration/handoff'));
  return sections.join('\n\n');
}
