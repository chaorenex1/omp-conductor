// node tests/view-filesystem.live.mjs. Also runs on stdin (node --input-type=module)
// in a disposable Linux container without a bind mount, network or OMP installation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const root = mkdtempSync(join(tmpdir(), 'conductor-io-'));
const base = join(root, 'base');
const text = f => readFileSync(f, 'utf8');
const put = (f, data) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, data); };
function copyTo(view, paths) {
  for (const path of paths) {
    mkdirSync(dirname(join(view, path)), { recursive: true });
    copyFileSync(join(base, path), join(view, path));
  }
}
function external(cwd, args) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 5000 });
  if (result.error) throw result.error;
  return result;
}
function refresh(view, edits) {
  const conflicts = [];
  for (const [file, before, after] of edits) {
    const path = join(view, file);
    const actual = existsSync(path) ? text(path) : null;
    if (actual === after) continue;
    if (actual !== before) { conflicts.push(file); continue; }
    // Compare then rename requires a separate writer lease. This fixture owns
    // the directory exclusively; the jobs test covers the unleased race.
    if (after === null) unlinkSync(path);
    else { put(path + '.next', after); renameSync(path + '.next', path); }
  }
  return conflicts;
}
function dependencies() {
  const view = join(root, 'projected');
  const files = {
    'run.cjs': `const {readFileSync,readdirSync}=require('node:fs');
const locale=readFileSync('locale','utf8');
const msg=require('./messages/'+locale+'.cjs');
const plugins=readdirSync('plugins').filter(x=>x.endsWith('.cjs')).sort().map(x=>require('./plugins/'+x));
console.log([msg,...plugins].join('/'));`,
    locale: 'zh', 'messages/zh.cjs': "module.exports='hello'", 'messages/en.cjs': "module.exports='other'",
    'plugins/a.cjs': "module.exports='feature_A'", 'plugins/b.cjs': "module.exports='feature_B'",
    'docs/dormant.txt': 'feature_C',
  };
  for (const [path, value] of Object.entries(files)) put(join(base, path), value);
  const entry = () => external(view, ['run.cjs']);
  const search = dir => {
    const r = external(dir, ['-e', `const fs=require('node:fs'); for(const f of fs.readdirSync('.',{recursive:true}).sort())
      if(fs.statSync(f).isFile() && fs.readFileSync(f,'utf8').includes('feature_')) console.log(f);`]);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim().split(/\r?\n/).map(f=>f.replaceAll('\\','/')).sort();
  };
  copyTo(view, ['run.cjs', 'locale', 'plugins/a.cjs']);
  const missing = entry();
  assert.notEqual(missing.status, 0); assert.match(missing.stderr, /MODULE_NOT_FOUND/);
  copyTo(view, ['messages/zh.cjs']);
  const silent = entry();
  assert.equal(silent.status, 0); assert.equal(silent.stdout.trim(), 'hello/feature_A');
  assert.deepEqual(search(view), ['plugins/a.cjs']);
  copyTo(view, ['plugins/b.cjs']);
  assert.equal(entry().stdout.trim(), 'hello/feature_A/feature_B');
  assert.equal(search(view).length, 2);
  put(join(view, 'plugins/a.cjs'), "module.exports='feature_PRIVATE'");
  const missingFiles = Object.keys(files).filter(path => !existsSync(join(view, path)));
  copyTo(view, missingFiles);
  assert.deepEqual(search(view), search(base));
  assert.equal(entry().stdout.trim(), 'hello/feature_PRIVATE/feature_B');
  const changes = [['locale', 'zh', 'en'], ['plugins/b.cjs', files['plugins/b.cjs'], null],
    ['plugins/c.cjs', null, "module.exports='feature_NEW'"], ['plugins/a.cjs', files['plugins/a.cjs'], null]];
  assert.deepEqual(refresh(view, changes), ['plugins/a.cjs']);
  assert.deepEqual(refresh(view, changes), ['plugins/a.cjs']);
  assert.equal(entry().stdout.trim(), 'other/feature_PRIVATE/feature_NEW');
  assert.equal(external(base, ['run.cjs']).stdout.trim(), 'hello/feature_A/feature_B');
  return { missing: 'MODULE_NOT_FOUND', incompleteButSuccessful: silent.stdout.trim(), complete: search(base), refreshed: entry().stdout.trim() };
}
function boundaries() {
  // All escape targets are synthetic canaries in the same disposable root.
  const view = join(root, 'links'), outside = join(root, 'control'), target = join(outside, 'canary');
  mkdirSync(view); put(target, 'base');
  symlinkSync(outside, join(view, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  linkSync(target, join(view, 'hard'));
  const paths = [target, '../control/canary', 'alias/canary', 'hard'];
  for (const [i, path] of paths.entries()) {
    const r = external(view, ['-e', `require('node:fs').writeFileSync(process.argv[1],process.argv[2])`, path, `via${i}`]);
    assert.equal(r.status, 0, r.stderr); assert.equal(text(target), `via${i}`);
  }
  assert.equal(realpathSync(join(view, 'alias/canary')), realpathSync(target));
  assert.equal(realpathSync(join(view, 'hard')), resolve(view, 'hard'));
  assert.equal(statSync(target).nlink, 2);
  // Replacing an entry breaks a hard link. Ordinary in-place writes above do not.
  function replaceOpen(name) {
    const path = join(view, name), stage = join(view, 'tmp');
    const fd = openSync(path, 'r');
    let blocked;
    try {
      const prior = fstatSync(fd, { bigint: true }).ino;
      put(stage, 'next');
      try { renameSync(stage, path); }
      catch (err) {
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        blocked = err.code;
      }
      assert.equal(text(fd), 'via3');
      assert.equal(text(path), blocked ? 'via3' : 'next');
      assert.equal(fstatSync(fd, { bigint: true }).ino, prior);
      assert.equal(text(target), 'via3');
    } finally { closeSync(fd); }
    if (blocked) renameSync(stage, path);
    assert.equal(text(path), 'next'); assert.equal(text(target), 'via3');
    return blocked ?? 'old descriptor, new path';
  }
  put(join(view, 'plain'), 'via3');
  const openHandle = { hard: replaceOpen('hard'), plain: replaceOpen('plain') };
  assert.equal(statSync(target).nlink, 1);
  put(join(view, 'Case.txt'), 'case');
  return { writesReachedCanary: paths.slice(1).concat('absolute'), openHandle, reopened: 'next',
    caseFolded: existsSync(join(view, 'case.txt')), linkKind: process.platform === 'win32' ? 'junction' : 'symlink' };
}
function measure() {
  const bytes = 4096;
  const files = Array.from({length: 384}, (_, i) => `bucket${i%8}/source${i}.txt`);
  const content = i => String(i).padEnd(bytes, 'x');
  files.forEach((f, i) => put(join(base, f), content(i)));
  const focus = files.slice(0, 16);
  const delta = focus.slice(0, 4).map((path, i) => [path, content(i), content(1000 + i)]);
  const samples = { full: [], sparse: [], refresh: [] };
  function record(key, op) {
    const start = performance.now(); op(); samples[key].push(+(performance.now() - start).toFixed(3));
  }
  for (let i = 0; i < 3; ++i) {
    const full = join(root, `full${i}`), sparse = join(root, `sparse${i}`);
    const order = i % 2 ? ['sparse', 'full'] : ['full', 'sparse'];
    for (const key of order) record(key, () => key === 'full' ? copyTo(full, files) : copyTo(sparse, focus));
    let conflicts;
    record('refresh', () => { conflicts = refresh(sparse, delta); });
    assert.deepEqual(conflicts, []);
    for (const [path, before, after] of delta) { assert.equal(text(join(full, path)), before); assert.equal(text(join(sparse, path)), after); }
    assert.equal(readdirSync(full, { recursive: true }).filter(p=>p.endsWith('.txt')).length, files.length);
    assert.equal(readdirSync(sparse, { recursive: true }).filter(p=>p.endsWith('.txt')).length, focus.length);
  }
  const medianMs = Object.fromEntries(Object.entries(samples).map(([k, s]) => [k, [...s].sort((a,b)=>a-b)[1]]));
  return { files: [files.length, focus.length, delta.length], bytesPerFile: bytes, samplesMs: samples, medianMs };
}
try {
  console.log(JSON.stringify({ platform: process.platform, node: process.version, dependencies: dependencies(), boundaries: boundaries(), materialization: measure() }, null, 2));
} finally { rmSync(root, {recursive:true, maxRetries:3}); }
