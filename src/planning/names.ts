import type { Board } from './model.ts';

type Suffix = 'Team' | 'Expert' | 'Branch';

export class NamingError extends Error {}

export function roleName(input: string, suffix: Suffix): string {
  const parts = input.trim().split(/[-_\s]+/).filter(Boolean);
  const name = parts.map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');
  const stem = name.toLowerCase().endsWith(suffix.toLowerCase()) ? name.slice(0, -suffix.length) : name;
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(stem) || stem.length + suffix.length > (suffix === 'Expert' ? 48 : 32)) {
    throw new NamingError(`Use a descriptive PascalCase name ending in ${suffix} (up to ${suffix === 'Expert' ? 48 : 32} letters or digits).`);
  }
  return stem + suffix;
}

export function rosterIncludes(names: readonly string[], expert: string) {
  return names.includes(expert) || names.some(name => name === `${expert}Expert` || `${name}Expert` === expert);
}

export function mainBranchId(board: Board): string {
  const mounted = board.groups?.find(group => group.kind === 'main');
  if (mounted) return mounted.groupId;
  const team = board.workspace?.teamName;
  return team ? team.replace(/Team$/, '') + 'Main' : 'main';
}
