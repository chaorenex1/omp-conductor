import guidance from '../../prompts/guidance.json';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { editInspect } from '@oh-my-pi/pi-natives';
import { splitPathAndSel } from '@oh-my-pi/pi-utils';
import { unwrapHashlineHeaderPath } from '@oh-my-pi/pi-coding-agent/tools/hashline-header-path';
import { expandDelimitedPathEntries, parseSearchPath, splitDelimitedPathEntry } from '@oh-my-pi/pi-coding-agent/tools/path-utils';
import { toPathList } from '@oh-my-pi/pi-coding-agent/utils/render-utils';
import type { EditMode } from '@oh-my-pi/pi-coding-agent/tools/details/edit';
import { checkPath, isControl } from '../baseline/baseline-git.ts';

export type ToolIntent = { kind: 'read' | 'write'; paths: string[] | null } |
  { kind: 'skill'; path: string } | { kind: 'message'; member: string } | { kind: 'host' };
const lspRead = { diagnostics: true, definition: true, references: true, hover: true, symbols: true,
  type_definition: true, implementation: true, status: true, capabilities: true, reload: true };
const search = { glob: true, grep: true, find: true, ast_grep: true };
const queries = { web_search: true, recall: true, think: true };

function rootRelative(root: string, raw: string) {
  if (!raw || raw.trim() !== raw || /^[~@!'"`]|[\u0000-\u001f]|:\/\/|^[\\/]{2}|^[A-Za-z]:(?![\\/])/.test(raw) ||
      /[:]/.test(raw.replace(/^[A-Za-z]:/, '')) || raw.split(/[\\/]/).some(part =>
        part !== '..' && part !== '.' && /[. ]$/.test(part))) {
    throw new Error(guidance.localPath);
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

function writablePaths(root: string, raw: Iterable<string>) {
  const paths = [...new Set(Array.from(raw, path => rootRelative(root, path)))];
  if (!paths.length || paths.includes('.')) throw new Error('The native write must identify a file in the mounted view.');
  return paths;
}

export interface JobCancellationTarget { path: string; id: string }

export function jobCancellationTarget(input: Record<string, unknown>): JobCancellationTarget | undefined {
  const path = input.path;
  if (typeof path !== 'string' || !/^\s*proc:/i.test(path)) return;
  const match = /^proc:\/\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/kill$/.exec(path);
  if (match?.[0] !== path || !Object.hasOwn(input, 'path') || !Object.hasOwn(input, 'content') ||
      input.content !== '' || Object.keys(input).length !== 2) {
    throw new Error('Cancel an exact native job with write({ path: "proc://<id>/kill", content: "" }).');
  }
  return { path, id: match[1]! };
}

export function messageTarget(raw: unknown) {
  if (typeof raw !== 'string' || !raw.startsWith('agent://')) return;
  const match = /^agent:\/\/([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\?progress)?$/.exec(raw);
  if (!match) throw new Error(guidance.liveMember);
  return match[1]!;
}

export async function nativeIntent(name: string, input: Record<string, unknown>, root: string, mode?: EditMode,
  opaque = false): Promise<ToolIntent> {
  // An extension overriding a built-in does not inherit its known read or write set.
  if (opaque) return { kind: 'write', paths: null };
  if (name === 'wait' || name === 'yield') return { kind: 'host' };
  if (Object.hasOwn(queries, name)) return { kind: 'read', paths: null };
  if (name === 'write') {
    const member = messageTarget(input.path);
    if (member) return { kind: 'message', member };
    if (typeof input.path !== 'string' || unwrapHashlineHeaderPath(input.path) !== input.path) {
      throw new Error('Workspace writes require one literal path, not a pasted bracketed path alias.');
    }
    return { kind: 'write', paths: writablePaths(root, [input.path]) };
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
    return { kind: 'write', paths: writablePaths(root, paths) };
  }
  if (name === 'ast_edit') {
    const paths = list(input.paths);
    if (paths.some(path => /[;!*?{}\[\]]/.test(path))) throw new Error('AST writes require explicit workspace paths.');
    const targets = writablePaths(root, paths);
    return { kind: 'write', paths: targets };
  }
  if (name === 'bash') {
    if (input.name !== undefined || input.ready !== undefined) throw new Error('Named shell services are not tracked by the shared workspace.');
    return { kind: 'write', paths: null };
  }
  if (name === 'read') {
    const path = input.path;
    if (typeof path === 'string' && path.startsWith('skill://')) {
      // Only the bare name and its SKILL.md alias name skill instructions.
      // OMP translates extra read arguments into selectors, so accept only path.
      const match = /^skill:\/\/(?=[^/]{1,64}(?:\/|$))([\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*)(?:\/SKILL\.md)?$/u.exec(path);
      const skill = match?.[1];
      if (match?.[0] === path && skill && skill === skill.toLowerCase() && skill === skill.normalize('NFKC') &&
          Object.hasOwn(input, 'path') && Object.keys(input).length === 1) return { kind: 'skill', path };
      throw new Error(guidance.verifiedPath);
    }
    if (typeof path !== 'string' || /:\/\/|[?]|^www\./i.test(path)) throw new Error(guidance.verifiedPath);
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
    const action = String(input.action);
    if (typeof input.file === 'string' && input.file !== '*') {
      const source = rootRelative(root, action === 'diagnostics' ? parseSearchPath(input.file).basePath : input.file);
      if (action === 'rename_file' && typeof input.new_name === 'string') {
        const destination = /[\\/]/.test(input.new_name) ? input.new_name : join(dirname(source), input.new_name);
        writablePaths(root, [source, destination]);
      }
    }
    // Server-supplied workspace edits and raw requests can address files
    // outside the mount. Permit queries and previews, not unguarded applies.
    const preview = (action === 'rename' || action === 'rename_file') && input.apply === false ||
      action === 'code_actions' && input.apply !== true;
    if ((!Object.hasOwn(lspRead, action) && !preview) || input.payload !== undefined) {
      throw new Error('This language-service action has no verified native write set.');
    }
    return { kind: 'read', paths: null };
  }
  // Tool availability comes from OMP. Any unmodelled action may write;
  // record its entire mounted before/after window instead of assuming reads.
  return { kind: 'write', paths: null };
}