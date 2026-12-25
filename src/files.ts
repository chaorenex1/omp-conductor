import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { prompt } from './prompts.ts';

export interface FileRoute {
  branch: string;
  at: string;
  call(args: string[], input?: string): Promise<Record<string, unknown>>;
  writable(path: string): void;
}

const control = /[\x00-\x1f\x7f]/;
const globChars = /[*?[]/;
const braceAlternation = /\{[^}]*,[^}]*\}/;

function workspacePath(input: string): string {
  const path = input.replaceAll('\\', '/');
  if (!path || path.includes(':') || control.test(path) || !path.isWellFormed() ||
      path.startsWith('//') || /^~(?:\/|$)/.test(path)) {
    throw new Error('Use a workspace-relative path or a path starting at the LayerFS workspace root (/); host paths and URIs are unsupported.');
  }
  const parts = path.split('/');
  if (parts.includes('..')) throw new Error('Workspace paths cannot contain a .. component.');
  return `/${parts.filter(part => part && part !== '.').join('/')}`;
}

function textResult(text: string, notice?: string) {
  const content = [{ type: 'text' as const, text }];
  if (notice) content.push({ type: 'text', text: notice });
  return { content, details: null };
}

function shownPath(path: string): string {
  const relative = path.slice(1) || '.';
  return control.test(relative) ? JSON.stringify(relative) : relative;
}

function positioned(text: string): string[] {
  // On file calls `--` makes only the next positional literal, not the rest of the command.
  return text.startsWith('-') && text !== '-' ? ['--', text] : [text];
}

async function fileCall(route: FileRoute, op: string, args: string[], signal?: AbortSignal, input?: string) {
  signal?.throwIfAborted();
  const pin = op === 'write' || op === 'edit' ? [] : ['--at', route.at];
  const result = await route.call(['file', op, route.branch, ...args, ...pin], input);
  if (typeof result.error === 'string') {
    throw new Error(`LayerFS file.${op}: ${result.error}${typeof result.message === 'string' ? `: ${result.message}` : ''}`);
  }
  return result;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function lineSelection(input: string) {
  const [base, ...selectors] = input.split(':');
  const raw = selectors.includes('raw');
  const ranges = selectors.filter(selector => selector !== 'raw');
  if (selectors.length > ranges.length + Number(raw) || ranges.length > 1) {
    throw new Error('Read supports one line selector and optional :raw. Read disjoint ranges in separate calls.');
  }
  const path = workspacePath(base);
  const range = ranges[0];
  if (range === undefined) return { path, raw, start: 1, end: undefined, ranged: false };
  const match = /^(\d+)(?:([+-])(\d*))?$/.exec(range);
  if (!match) throw new Error('Use an inline line selector :N, :N-M, :N+count, or :N-, optionally with :raw. Tail and other selectors are unsupported.');
  const start = Number(match[1]);
  const [, , op, value] = match;
  const end = op === '-' ? (value ? Number(value) : undefined) : op === '+' ? start + Number(value) - 1 : start;
  if (!positive(start) || (end !== undefined && (!positive(end) || end < start))) {
    throw new Error('Read line numbers and counts must be positive safe integers in ascending order.');
  }
  return { path, raw, start, end, ranged: true };
}

function entryType(type: unknown): 'file' | 'dir' | 'symlink' {
  if (type === 'file' || type === 'dir' || type === 'symlink') return type;
  throw new Error('LayerFS returned an invalid file type.');
}

function listEntry(item: unknown): string {
  if (isRow(item)) {
    const type = entryType(item.type);
    return shownPath(item.path) + (type === 'dir' ? '/' : type === 'symlink' ? ' (symlink)' : '');
  }
  throw new Error('LayerFS returned an invalid path entry.');
}

function isRow(item: unknown): item is Record<string, unknown> & { path: string } {
  return typeof item === 'object' && item !== null && 'path' in item &&
    typeof item.path === 'string' && item.path.startsWith('/');
}

function pagedResult(answer: Record<string, unknown>, format: (item: unknown) => string, empty: string) {
  const { items, next_cursor: next, skipped_hidden: hidden, skipped_binary: binary } = answer;
  if (!Array.isArray(items) || (next != null && (typeof next !== 'string' || !next))) {
    throw new Error('LayerFS returned an invalid result page.');
  }
  const notices: string[] = [];
  if (next) notices.push(`More results are available. Repeat this request with cursor ${JSON.stringify(next)}.`);
  if (positive(hidden)) notices.push(`LayerFS visibility rules hid ${hidden} entries.`);
  if (positive(binary)) notices.push(`LayerFS skipped ${binary} binary files.`);
  return {
    ...textResult(items.length ? items.map(format).join('\n') : next ? 'No results on this page.' : empty, notices.join('\n')),
    details: next ? { next_cursor: next } : null,
  };
}

function pageArgs(limit: number, cursor?: string): string[] {
  return ['--limit', String(limit), '--detail', ...(cursor === undefined ? [] : ['--cursor', cursor])];
}

async function readFile(route: FileRoute, input: string, cursor: string | undefined, signal?: AbortSignal) {
  const { path, raw, start, end, ranged } = lineSelection(input);
  if (cursor !== undefined && (ranged || raw)) {
    throw new Error('Read cursors are for directory listings only; use a line selector to continue a text read.');
  }
  if (!ranged && !raw) {
    const type = path === '/' || cursor !== undefined ? 'dir' : entryType((await fileCall(route, 'stat', [path], signal)).type);
    if (type === 'dir') {
      const answer = await fileCall(route, 'list', [path, ...pageArgs(200, cursor)], signal);
      return pagedResult(answer, listEntry, 'Directory is empty in this LayerFS view.');
    }
    if (type === 'symlink') throw new Error('LayerFS read does not follow symbolic links. Use the workspace path of the target.');
  }
  const args = [path, '--line', String(start)];
  if (end !== undefined) args.push('--limit', String(end - start + 1));
  const answer = await fileCall(route, 'read', args, signal);
  if (answer.binary === true) throw new Error(`LayerFS reports ${shownPath(path)} is binary; read only supports UTF-8 text.`);
  const { text, next_line: next } = answer;
  if (typeof text !== 'string' || (next != null && (!positive(next) || next <= start))) {
    throw new Error('LayerFS returned an invalid text window.');
  }
  const notices: string[] = [];
  if (answer.line_truncated === true) notices.push('LayerFS cut a long line; this window does not contain its full text.');
  if (positive(next) && (end === undefined || next <= end)) {
    const selector = `${path}:${next}-${end ?? ''}${raw ? ':raw' : ''}`;
    notices.push(`This read is incomplete. Continue with path ${JSON.stringify(selector)} at the same snapshot.`);
  }
  const lines = raw || !text ? text : text.replace(/\n$/, '').split('\n')
    .map((line, i) => `${start + i}\t${line}`).join('\n');
  return textResult(lines, notices.join('\n') || (!raw && !lines ? 'No lines in the requested window.' : undefined));
}

function globPattern(input: string, base = '/'): string {
  const slashes = input.replaceAll('\\', '/');
  const absolute = workspacePath(input);
  if (absolute === '/' || braceAlternation.test(input)) {
    throw new Error('Use LayerFS globs (*, **, ?, or character classes); separate alternatives with semicolons instead of braces.');
  }
  if (slashes.startsWith('/')) return absolute;
  const relative = absolute.slice(1);
  if (base === '/' && !slashes.startsWith('./') && !relative.includes('/')) return relative;
  return (base === '/' ? '' : base) + absolute;
}

function searchPaths(input: string, gitignore: boolean | undefined) {
  if (gitignore) throw new Error('LayerFS does not apply .gitignore. Omit gitignore or set it to false; use a ;!glob exclusion instead.');
  const includes: string[] = [];
  let exclude: string | undefined;
  for (const part of input.split(';')) {
    const entry = part.trim();
    if (!entry) throw new Error('Search paths must be non-empty; separate entries with semicolons.');
    if (!entry.startsWith('!')) includes.push(entry);
    else {
      if (exclude !== undefined) throw new Error('LayerFS supports only one !glob exclusion per search.');
      exclude = globPattern(entry.slice(1));
    }
  }
  return { includes, exclude };
}

function mutationResult(op: string, path: string, answer: Record<string, unknown>) {
  const { commit, unchanged, merged, overwritten, overwritten_count } = answer;
  if (typeof commit !== 'string' || !commit) {
    throw new Error(`LayerFS file.${op} did not return a commit; the mutation outcome could not be confirmed.`);
  }
  const outcome = unchanged === true ? 'unchanged' : merged === true ? 'merged with concurrent changes' : 'committed';
  let notice: string | undefined;
  if (Array.isArray(overwritten) && overwritten.length) {
    notice = `LayerFS reported .lww overwrites: ${JSON.stringify(overwritten)}${positive(overwritten_count) && overwritten_count > overwritten.length ? ` (${overwritten_count} in total)` : ''}.`;
  }
  return { ...textResult(`${shownPath(path)}: ${outcome} (${commit}).`, notice), details: { commit } };
}

export function registerFiles(pi: ExtensionAPI, resolve: (ctx: ExtensionContext) => FileRoute): void {
  const z = pi.zod;
  const cursor = z.string().min(1).nullable().optional();
  const limit = z.number().int().min(1).max(1000).nullable().optional();

  pi.registerTool({
    name: 'read', label: 'Read LayerFS snapshot', loadMode: 'essential', approval: 'read',
    description: prompt('tools/read'),
    parameters: z.object({ path: z.string(), cursor }).strict(),
    async execute(_id, args, signal, _update, ctx) {
      return readFile(resolve(ctx), args.path, args.cursor ?? undefined, signal);
    },
  });

  pi.registerTool({
    name: 'glob', label: 'Glob LayerFS snapshot', loadMode: 'essential', approval: 'read',
    description: prompt('tools/glob'),
    parameters: z.object({ path: z.string().nullable().optional(), pattern: z.string().nullable().optional(), hidden: z.boolean().nullable().optional(), gitignore: z.boolean().nullable().optional(), limit, cursor }).strict(),
    async execute(_id, input, signal, _update, ctx) {
      const route = resolve(ctx);
      let { includes, exclude } = searchPaths(input.path ?? '.', input.gitignore ?? undefined);
      if (includes.some(path => braceAlternation.test(path))) {
        throw new Error('LayerFS does not support brace alternation; separate glob alternatives with semicolons.');
      }
      if (input.hidden === false) {
        if (exclude !== undefined) throw new Error('LayerFS cannot combine hidden:false with a !glob exclusion.');
        exclude = '.*';
      }
      let base = '/';
      if (input.pattern != null) {
        if (includes.length !== 1 || globChars.test(includes[0])) throw new Error('With pattern, path must name one literal directory.');
        base = workspacePath(includes[0]);
        includes = input.pattern.split(';').map(pattern => pattern.trim());
      } else if (includes.length === 1 && !globChars.test(includes[0])) {
        base = workspacePath(includes[0]);
        if (base !== '/') {
          const stat = await fileCall(route, 'stat', [base], signal);
          if (entryType(stat.type) !== 'dir') {
            if (exclude !== undefined || input.cursor != null) throw new Error('Exclusions and cursors require a directory or glob, not an exact file path.');
            return textResult(listEntry({ path: base, type: stat.type }));
          }
        }
        includes = ['**/*'];
      } else if (includes.length === 0) includes = ['*'];
      else if (includes.some(path => !globChars.test(path))) {
        throw new Error('Multiple glob paths must all be patterns. Search literal directories or files separately.');
      }
      const patterns = includes.flatMap(pattern => positioned(globPattern(pattern, base)));
      const args = [...patterns, base, ...pageArgs(input.limit ?? 200, input.cursor ?? undefined)];
      if (exclude !== undefined) args.push('--exclude', exclude);
      const answer = await fileCall(route, 'glob', args, signal);
      return pagedResult(answer, listEntry, 'No matching paths in this LayerFS view.');
    },
  });

  pi.registerTool({
    name: 'grep', label: 'Search LayerFS snapshot', loadMode: 'essential', approval: 'read',
    description: prompt('tools/grep'),
    parameters: z.object({ pattern: z.string(), path: z.string().nullable().optional(), case: z.boolean().nullable().optional(), gitignore: z.boolean().nullable().optional(), skip: z.number().int().nullable().optional(), limit, cursor }).strict(),
    async execute(_id, input, signal, _update, ctx) {
      const route = resolve(ctx);
      if (input.skip) throw new Error('LayerFS grep does not support skip offsets; use the result cursor.');
      if (!input.pattern || /[\x00\r\n]|(?:^|[^\\])(?:\\\\)*\\n/.test(input.pattern) || !input.pattern.isWellFormed()) {
        throw new Error('LayerFS grep requires a non-empty single-line regex.');
      }
      const { includes, exclude } = searchPaths(input.path ?? '.', input.gitignore ?? undefined);
      if (includes.some(path => braceAlternation.test(path))) {
        throw new Error('LayerFS does not support brace alternation in a grep path; search each glob separately.');
      }
      let paths: string[];
      let include: string | undefined;
      if (includes.some(path => globChars.test(path))) {
        if (includes.length !== 1) throw new Error('Grep supports one glob, or multiple literal files or directories, not a mixture.');
        include = globPattern(includes[0]);
        // A literal directory prefix narrows the scan and lets LayerFS report a missing directory.
        const prefix = include.slice(0, include.search(globChars));
        paths = [workspacePath(prefix.slice(0, prefix.lastIndexOf('/') + 1) || '/')];
      } else paths = includes.length ? includes.map(workspacePath) : ['/'];
      const args = [...positioned(input.pattern), ...paths, ...pageArgs(input.limit ?? 100, input.cursor ?? undefined)];
      if (input.case === false) args.push('--ignore-case');
      if (include !== undefined) args.push('--include', include);
      if (exclude !== undefined) args.push('--exclude', exclude);
      const answer = await fileCall(route, 'grep', args, signal);
      return pagedResult(answer, item => {
        if (!isRow(item) || !positive(item.line) || typeof item.text !== 'string') {
          throw new Error('LayerFS returned an invalid matching line.');
        }
        return `${shownPath(item.path)}:${item.line}:${item.text}${item.line_truncated === true ? ' [line truncated by LayerFS]' : ''}`;
      }, 'No matching text lines in this LayerFS view.');
    },
  });

  pi.registerTool({
    name: 'edit', label: 'Edit LayerFS file', loadMode: 'essential', approval: 'write',
    description: prompt('tools/edit'),
    parameters: z.object({ path: z.string(), old_string: z.string().min(1), new_string: z.string(), replace_all: z.boolean().optional() }).strict(),
    async execute(_id, input, signal, _update, ctx) {
      const route = resolve(ctx);
      const path = workspacePath(input.path);
      if (path === '/') throw new Error('Edit requires a file path, not the workspace root.');
      if ([input.old_string, input.new_string].some(text => text.includes('\0') || !text.isWellFormed())) {
        throw new Error('Edit requires valid Unicode text without NUL bytes.');
      }
      route.writable(path.slice(1));
      const args = [path, '--old-string', input.old_string, '--new-string', input.new_string];
      if (input.replace_all) args.push('--replace-all');
      return mutationResult('edit', path, await fileCall(route, 'edit', args, signal));
    },
  });

  pi.registerTool({
    name: 'write', label: 'Write LayerFS file or message a teammate', loadMode: 'essential', approval: 'write',
    description: prompt('tools/write'),
    parameters: z.object({ path: z.string(), content: z.string() }).strict(),
    async execute(_id, input, signal, _update, ctx) {
      const route = resolve(ctx);
      if (input.path.startsWith('agent://')) {
        if (!ctx.invokeTool) throw new Error('Native peer messaging is unavailable.');
        return ctx.invokeTool(input);
      }
      const path = workspacePath(input.path);
      if (path === '/') throw new Error('Write requires a file path, not the workspace root.');
      if (!input.content.isWellFormed()) throw new Error('Write requires valid Unicode text.');
      route.writable(path.slice(1));
      return mutationResult('write', path, await fileCall(route, 'write', [path], signal, input.content));
    },
  });
}
