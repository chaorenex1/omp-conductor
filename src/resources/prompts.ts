import { readFileSync } from 'node:fs';
import { render } from '@oh-my-pi/pi-utils/prompt';

const templates = new Map<string, string>();

export function prompt(path: string, context?: Record<string, unknown>): string {
  let text = templates.get(path);
  if (text === undefined) {
    text = readFileSync(new URL(`../../prompts/${path}.md`, import.meta.url), 'utf8').trim();
    templates.set(path, text);
  }
  return context ? render(text, context, { name: path }) : text;
}

export function rolePrompt(role: 'main' | 'coordinator' | 'expert'): string {
  return prompt('role', {
    role,
    instructions: prompt(role),
    principles: prompt('collaboration/principles'),
    dispatch: prompt('collaboration/dispatch'),
    planning: prompt('collaboration/planning'),
    communication: prompt('collaboration/communication'),
    workspace: prompt('collaboration/workspace'),
  });
}
