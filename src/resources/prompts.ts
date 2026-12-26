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

export function sharedCoordinatorPrompt(main: string): string {
  return [
    prompt('coordinator/workspace', { main, initialization: prompt('collaboration/initialization') }),
    prompt('coordinator/assignments'),
    prompt('collaboration/names'),
    prompt('collaboration/checkpoints'),
    prompt('collaboration/evidence'),
    prompt('coordinator/publication', { main }),
    prompt('collaboration/publication'),
    prompt('collaboration/delivery'),
  ].join('\n\n');
}

export function sharedExpertPrompt(access: 'inspect' | 'produce', review: boolean): string {
  const sections = [prompt('expert'), prompt(review ? 'expert/pinned-check' :
    access === 'produce' ? 'expert/production' : 'expert/inspection')];
  if (!review) {
    if (access === 'produce') sections.push(prompt('collaboration/publication'));
    sections.push(prompt('collaboration/agreements'));
  }
  sections.push(prompt('collaboration/messages'), prompt('collaboration/checkpoints'),
    prompt('collaboration/evidence'), prompt('collaboration/handoff'), prompt('collaboration/workspace-handoff'));
  return sections.join('\n\n');
}
