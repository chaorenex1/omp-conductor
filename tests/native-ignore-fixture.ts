import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { git, nul } from '../src/baseline/baseline-git.ts';

const executable = process.argv[2] && realpathSync(resolve(process.argv[2]));
assert(executable, 'Pass the compiled tests/native-ignore.cpp executable.');

const hex = (bytes: string | Buffer) => Buffer.from(bytes).toString('hex');
const add = (dir: string, bytes: string | Buffer) => `+${hex(dir)} ${hex(bytes)}\n`;
const query = (path: string) => path.endsWith('/') ? `d${hex(path.slice(0, -1))}\n` : `f${hex(path)}\n`;

function native(ignoreCase: boolean, input: string) {
  const result = Bun.spawnSync([executable!, String(ignoreCase)], {
    stdin: Buffer.from(input), stdout: 'pipe', stderr: 'pipe', timeout: 3_000, windowsHide: true,
  });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString();
}

type Batch = { rules: Record<string, string | Buffer>; paths: string[] };

function parity(label: string, ignoreCase: boolean, batches: Batch[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'omp-native-ignore-')));
  try {
    const metadata = join(root, '.git');
    mkdirSync(join(metadata, 'objects'), { recursive: true });
    mkdirSync(join(metadata, 'refs'));
    writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/fixture\n');
    writeFileSync(join(metadata, 'config'), `[core]\nignoreCase = ${ignoreCase}\nexcludesFile =\n`);
    const cases: { path: string; pattern: string }[] = [];
    let input = '';
    for (const { rules, paths } of batches) {
      for (const [dir, bytes] of Object.entries(rules)) {
        mkdirSync(join(root, dir), { recursive: true });
        writeFileSync(join(root, dir, '.gitignore'), bytes);
        input += add(dir, bytes);
      }
      for (const directory of [false, true]) {
        const selected = paths.filter(path => path.endsWith('/') === directory);
        const names = directory ? selected.map(path => path.slice(0, -1)) : selected;
        if (!names.length) continue;
        const created: string[] = [];
        try {
          // Git matches a trailing separator as part of its check-ignore input. Use actual
          // directories to exercise the virtual provider's path + directory-bit contract.
          if (directory) for (const path of names) {
            const first = mkdirSync(join(root, path), { recursive: true });
            if (first) created.push(first);
          }
          const result = git(root, ['check-ignore', '--no-index', '--verbose', '--non-matching', '-z', '--stdin'], { input: nul(names) });
          assert(result.code === 0 || result.code === 1, result.detail);
          const fields = result.out.toString('latin1').split('\0');
          assert.equal(fields.length, names.length * 4 + 1, result.detail);
          for (const [index, path] of selected.entries()) {
            const pattern = fields[4 * index + 2]!;
            assert.equal(fields[4 * index + 3], Buffer.from(names[index]!).toString('latin1'));
            cases.push({ path, pattern });
            input += query(path);
          }
        } finally {
          for (const path of created.reverse()) rmSync(path, { recursive: true, force: true });
        }
      }
    }
    const actual = native(ignoreCase, input);
    assert.equal(actual.length, cases.length);
    for (const [index, { path, pattern }] of cases.entries()) {
      const expected = pattern && pattern[0] !== '!' ? '1' : '0';
      assert.equal(actual[index], expected, `${label} (${ignoreCase}): ${JSON.stringify(path)} with rule ${JSON.stringify(pattern)}`);
    }
    console.log(`PASS ${label}: ${cases.length} Git comparisons (core.ignoreCase=${ignoreCase})`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const rootRules = Buffer.concat([
  Buffer.from('\ufeff/root.txt\r\n#comment\n #not-comment\n\\#literal\n\\!literal\nlead\\ space\nplain   \n' +
    'space\\    \nspace2\\ \\ \ntrailing\\\\   \nwith-tab\t\n!\n/\n' +
    'dir-only/\n/stop/\n!/stop/leaf\nbase.toml\npkg/cache/\n!pkg/cache/keep\n*.log\n!keep.log\n' +
    '/docs/**/latest?.md\n/has/*/middle/**/suffix\n/quoted/\\*.out\n[!0-9].inv\n[^0-9].inv2\n' +
    '[]a].right\n[ab-].dash\n[\\-].escaped\n[[:digit:]].digit\n[[:alnum:]].alnum\n[[:space:]].white\n' +
    '[[:upper:]].upper\n[[:lower:]].lower\n[[:not-a-class:]].broken\n[unclosed\n[[:bad].almost\n' +
    '??.utf8\n/[A-C].range\n/[A].class\n\\J.escapedCase\nRootCase\nÉ.nonAscii\n' +
    'nul-entry\0junk\n[a'), Buffer.of(0xff), Buffer.from('].raw\nlast-line\r'),
]);

const grammar = [
  'z', '/z', 'z/', '/x/z', '/x/z/', '/a**/z', '/x/a**/z', '/*a**/z', '/a**\\/z',
  '/**/z', '/**/**/z', '/**/x/a*/z', '/x/**', '/x/**/', '/x/*/z', '/**/x/*/z',
  '/x/***/z', '/x/*a*/z', '/x/a?b/[zp]', '/x/[*]/z', '/x/[]a]/z', '/x/**/z/*/p',
  '/x/[*a]*/**/[[:alpha:]]', '/x/**/z/**/**/p', '/x/**/*', '/x/\\*/z',
];
const leaves = [
  'a', 'z', 'z/', 'z/q', 'az', 'x', 'x/', 'x/a', 'x/z', 'x/z/', 'x/z/q', 'p/x/z', 'a/z', 'az/z',
  'a/u/z', 'az/u/z', 'x/a/z', 'x/ax/z', 'x/ax/q/z', 'x/a/q/z', 'x/a/b/z', 'x/za/z', 'x/y/z',
  'x/y/q/z', 'x/ab/z', 'x/axb/z', 'x/ayb/p', 'x/a/q/y', 'x/a/q/1', 'x/*/z', 'x/]/z',
  'x/z/p', 'x/y/z/p', 'x/a/z/y/p', 'x/a/z/y/q/p', 'a/x/y/z',
];

for (const ignoreCase of [false, true]) {
  parity('bytes, ordering and parent rules', ignoreCase, [{
    rules: {
      'pkg/deep': '!local.tmp\n/unignored\n',
      'pkg/cache': '!keep\n',
      'pkg': '\ufeff!/keep.log\n*.tmp\n*.log\n!keep.log\n/local.txt\nopen/**/old.tmp\n',
      'stop': '!leaf\n',
      '': rootRules,
    },
    paths: [
      'root.txt', 'pkg/root.txt', 'comment', ' #not-comment', '#literal', '!literal', 'lead space',
      'plain', 'plain ', 'space', 'space ', 'space  ', 'space2  ', 'space2 ', 'with-tab\t',
      ...(process.platform === 'win32' ? [] : ['trailing\\']),
      'dir-only', 'dir-only/', 'dir-only/child', 'deep/dir-only/file', 'stop/', 'stop/leaf',
      'pkg/cache/keep', 'pkg/cache-parent/keep', 'pkg/local.txt', 'pkg/deep/local.txt', 'pkg/deep/local.tmp',
      'pkg/deep/another.tmp', 'pkg/deep/one.log', 'pkg/deep/keep.log', 'pkg/deep/unignored',
      'base.toml', 'deep/base.toml', 'keep.log', 'deep/drop.log', 'pkg/keep.log',
      'pkg/open/old.tmp', 'pkg/open/a/b/old.tmp', 'pkg/open/a/keep.tmp2',
      'docs/latestA.md', 'docs/a/b/latest2.md', 'docs/latest.md', 'a/docs/latestA.md',
      'has/a/middle/suffix', 'has/a/middle/q/r/suffix', 'has/a/b/middle/suffix',
      'quoted/*.out', 'quoted/normal.out', 'a.inv', '5.inv', 'a.inv2', '5.inv2', '].right', 'a.right',
      '-.dash', 'b.dash', '-.escaped', '3.digit', 'A.digit', '3.alnum', 'z.alnum', '_.alnum',
      ' .white', '\t.white', '\x0b.white', 'X.upper', 'x.upper', 'x.lower', 'X.lower',
      'x.broken', '[unclosed', 'b.almost', 'é.utf8', 'e.utf8', '漢.utf8',
      'a.range', 'B.range', 'a.class', 'A.class', 'J.escapedCase', 'j.escapedCase',
      'RootCase', 'ROOTCASE', 'É.nonAscii', 'é.nonAscii', 'nul-entry', 'nul-entryjunk', 'a.raw', 'b.raw', 'last-line',
    ],
  }]);
  parity('anchored wildcard transitions', ignoreCase, [{
    rules: Object.fromEntries(grammar.map((pattern, index) => [`pattern-${index}`, pattern])),
    paths: grammar.flatMap((_, index) => leaves.map(path => `pattern-${index}/${path}`)),
  }]);
  parity('reloading scopes changes live classification', ignoreCase, [
    { rules: { '': 'out/\n', 'out': '!keep.o\n' }, paths: ['out/', 'out/keep.o', 'out/drop.o'] },
    { rules: { '': 'out/*\n!out/\n' }, paths: ['out/', 'out/keep.o', 'out/drop.o'] },
    { rules: { 'out': '' }, paths: ['out/keep.o', 'out/drop.o'] },
    { rules: { '': '' }, paths: ['out/keep.o', 'out/drop.o'] },
  ]);
}

// Do not run the backtracking Git oracle on the deliberately ambiguous negative case.
const repeated = 'a'.repeat(180);
assert.equal(native(false, add('', `${'a*'.repeat(64)}b[0-9]*end`) + query(`${repeated}b7end`) + query(`${repeated}bZend`)), '10');
console.log('PASS ambiguous positive and negative wildcard matches');
