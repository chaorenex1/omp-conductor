import type { Board } from './model.ts';

type Suffix = 'Team' | 'Expert' | 'Branch';

export class NamingError extends Error {}

export function roleName(input: string, suffix: Suffix): string {
  const trimmed = input.trim();
  const counter = suffix === 'Branch' ? '' : trimmed.match(/(?:Team|Expert)((?:-\d+)+)$/)?.[1] ?? '';
  const parts = trimmed.slice(0, trimmed.length - counter.length).split(/[-_\s]+/).filter(Boolean);
  const name = parts.map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');
  const stem = name.toLowerCase().endsWith(suffix.toLowerCase()) ? name.slice(0, -suffix.length) : name;
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(stem) || stem.length + suffix.length > (suffix === 'Expert' ? 48 : 32)) {
    throw new NamingError(`Use a descriptive PascalCase name ending in ${suffix} (up to ${suffix === 'Expert' ? 48 : 32} letters or digits).`);
  }
  return stem + suffix + counter;
}

export function rosterIncludes(names: readonly string[], expert: string, actual: string) {
  return names.some(name => name === actual || name === expert || name === `${expert}Expert` || `${name}Expert` === expert);
}

export function mainBranchId(board: Board): string {
  const mounted = board.groups?.find(group => group.kind === 'main');
  if (mounted) return mounted.groupId;
  const team = board.workspace?.teamName;
  return team ? team.replace(/Team(?:-\d+)*$/, '') + 'Main' : 'main';
}
