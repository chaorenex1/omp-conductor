import { lstatSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { editInspect } from '@oh-my-pi/pi-natives';
import { splitPathAndSel } from '@oh-my-pi/pi-utils';
import { unwrapHashlineHeaderPath } from '@oh-my-pi/pi-coding-agent/tools/hashline-header-path';
import { expandDelimitedPathEntries, parseSearchPath, splitDelimitedPathEntry } from '@oh-my-pi/pi-coding-agent/tools/path-utils';
import { toPathList } from '@oh-my-pi/pi-coding-agent/utils/render-utils';
import type { EditMode } from '@oh-my-pi/pi-coding-agent/tools/details/edit';
import { checkPath, isControl } from './baseline-git.ts';
import type { Ticket } from './model.ts';

export type ToolIntent = { kind: 'read' | 'write'; paths: string[] | null } | { kind: 'message'; member: string };
const lspRead = { diagnostics: true, definition: true, references: true, hover: true, symbols: true,
  type_definition: true, implementation: true, status: true, capabilities: true };
const search = { glob: true, grep: true, find: true, ast_grep: true };
export const workspaceTools = ['read', ...Object.keys(search), 'lsp', 'write', 'edit', 'ast_edit', 'bash'];
export const workspaceWriteTools = { edit: true, ast_edit: true, bash: true };

function rootRelative(root: string, raw: string) {
  if (!raw || raw.trim() !== raw || /^[~@!'"`]|[\u0000-\u001f]|:\/\/|^[\\/]{2}|^[A-Za-z]:(?![\\/])/.test(raw) ||
      /[:]/.test(raw.replace(/^[A-Za-z]:/, '')) || raw.split(/[\\/]/).some(part =>
        part !== '..' && part !== '.' && /[. ]$/.test(part))) {
    throw new Error('Use a native Windows path inside the assigned workspace, without aliases or stream selectors.');
  }
  const full = resolve(root, raw);
  const local = relative(root, full);
  if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) throw new Error('Path is outside the assigned workspace.');
  const portable = local.replaceAll(sep, '/') || '.';
  if (portable === '.') return portable;
  checkPath(portable);
  if (isControl(portable)) throw new Error('Workspace control paths are not mounted inputs.');
  // WinFsp may not implement Bun's native final-path query. The session
  // separately verifies the mounted root; inspect each component without
  // resolving through a possible reparse point, even for a new leaf.
  let entry = root;
  for (const part of portable.split('/')) {
    entry = join(entry, part);
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error('Workspace aliases or reparse points are not authorized.');
  }
  return portable;
}

function list(raw: unknown): string[] {
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw) && raw.every(value => typeof value === 'string')) return raw;
  throw new Error('The native call does not identify workspace paths.');
}

function scoped(root: string, raw: string[], ticket: Ticket) {
  const checked = [...new Set(raw.map(path => rootRelative(root, path)))];
  const scope = ticket.resources.map(path => path.toLowerCase());
  if (!checked.length || checked.includes('.') || checked.some(path => {
    const key = path.toLowerCase();
    return !scope.some(parent => key === parent || key.startsWith(`${parent}/`));
  })) throw new Error(`The final native write path is outside duty ${ticket.id}.`);
  return checked;
}

export function messageTarget(raw: unknown) {
  if (typeof raw !== 'string' || !raw.startsWith('agent://')) return;
  const match = /^agent:\/\/([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\?progress)?$/.exec(raw);
  if (!match) throw new Error('Use one exact live team member address.');
  return match[1]!;
}

export async function nativeIntent(name: string, input: Record<string, unknown>, root: string, ticket: Ticket, mode?: EditMode): Promise<ToolIntent> {
  if (name === 'write') {
    const member = messageTarget(input.path);
    if (member) return { kind: 'message', member };
    if (typeof input.path !== 'string' || unwrapHashlineHeaderPath(input.path) !== input.path) {
      throw new Error('Workspace writes require one literal path, not a pasted bracketed path alias.');
    }
    return { kind: 'write', paths: scoped(root, [input.path], ticket) };
  }
  if (name === 'edit') {
    if (!mode || !['apply_patch', 'hashline', 'patch', 'replace', 'sloppy'].includes(mode)) throw new Error('Unverified native edit engine.');
    const inspection = editInspect(mode, JSON.stringify(input));
    const paths = new Set(inspection.paths);
    for (const op of inspection.fileOps) {
      paths.add(op.path);
      if (op.kind === 'move') {
        if (!op.to) throw new Error('The edit did not identify its move destination.');
        paths.add(op.to);
      }
    }
    return { kind: 'write', paths: scoped(root, [...paths], ticket) };
  }
  if (name === 'ast_edit') {
    const paths = list(input.paths);
    if (paths.some(path => /[;!*?{}\[\]]/.test(path))) throw new Error('AST writes require explicit workspace paths.');
    const targets = scoped(root, paths, ticket);
    return { kind: 'write', paths: targets };
  }
  if (name === 'bash') {
    if (input.name !== undefined || input.ready !== undefined) throw new Error('Named shell services are not tracked by the shared workspace.');
    return { kind: 'write', paths: null };
  }
  if (name === 'read') {
    const path = input.path;
    if (typeof path !== 'string' || /:\/\/|[?]|^www\./i.test(path)) throw new Error('Read verified local workspace paths only.');
    const parts = await splitDelimitedPathEntry(path, root) ?? [path];
    return { kind: 'read', paths: parts.map(part => rootRelative(root, splitPathAndSel(part).path)) };
  }
  if (Object.hasOwn(search, name)) {
    const pattern = name === 'find' || name === 'glob' ? input.pattern : undefined;
    const paths = list(input.path ?? input.paths ?? pattern ?? '.').flatMap(path => toPathList(path));
    for (const path of await expandDelimitedPathEntries(paths, root, { exclusionParts: true })) {
      const parsed = parseSearchPath(splitPathAndSel(path).path);
      rootRelative(root, parsed.basePath);
      if (parsed.glob?.split('/').includes('..')) throw new Error('Search pattern escapes its verified root.');
    }
    return { kind: 'read', paths: null };
  }
  if (name === 'lsp') {
    if (!Object.hasOwn(lspRead, String(input.action)) || input.apply === true || input.payload !== undefined) {
      throw new Error('This language-service action has no verified native write set.');
    }
    if (input.file !== undefined && input.file !== '*') rootRelative(root, parseSearchPath(list(input.file)[0]!).basePath);
    return { kind: 'read', paths: null };
  }
  throw new Error('This tool is not managed by the shared workspace.');
}