export const sourceFile = 'scan/selected.ts';
export const decoyFile = 'scan/decoy.ts';
export const ignoredFile = 'scan/ignored/private.ts';
export const healthyFile = 'fault/healthy.txt';
export const unreadableFile = 'fault/unreadable.txt';
export const markerPath = 'src/omp-market.txt';
export const deliveryPath = 'src/vfs-delivery.txt';
export const ancestry = 'vfs-original\n';
export const faultMarker = 'OMPVFS_READ_FAULT';
export const goUse = 'vfs_use.go';
export const goOriginal = 'vfs_original.go';
export const goDependency = 'example.invalid/ompfixturedep';
export const goDependencyInstall = `go mod edit -require=${goDependency}@v0.0.0 -replace=${goDependency}=./tools/vfs-go-dep && go mod vendor`;

export const sources: Record<string, string> = {
  '.gitignore': '.omp/\nscan/ignored/\npressure/\nnode_modules/\nvendor/\n',
  [markerPath]: ancestry,
  [deliveryPath]: ancestry,
  [sourceFile]: 'mark("original");\nconst untouched = \'mark("original")\';\n',
  [decoyFile]: '// mark("original") is not a call.\n',
  [healthyFile]: `${faultMarker} healthy known match\n`,
  [unreadableFile]: `${faultMarker} unreadable known match\n`,
  'go.mod': 'module example.invalid/ompvfs\n\ngo 1.22\n',
  [goOriginal]: 'package ompvfs\n\nconst VfsSignal = "original"\n',
  [goUse]: `package ompvfs\n\nimport dep "${goDependency}"\n\nvar VfsUse = VfsSignal + dep.VfsDependency()\n`,
  'tools/vfs-go-dep/go.mod': `module ${goDependency}\n\ngo 1.22\n`,
  'tools/vfs-go-dep/signal.go': 'package vfsdep\n\nfunc VfsDependency() string { return "installed-local-go-dependency" }\n',
  'vfs-probe.cjs': String.raw`const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const http = require('node:http');
const { Worker } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const marker = 'src/omp-market.txt';
const identity = () => {
  const info = fs.statSync('.', { bigint: true });
  return { cwd: fs.realpathSync('.'), dev: String(info.dev), ino: String(info.ino), pid: process.pid, ppid: process.ppid };
};
const [action, value, seed] = process.argv.slice(2);
if (action === 'identity') console.log('VFS_ROOT ' + JSON.stringify(identity()));
else if (action === 'pressure' || action === 'pressure-read') {
  const path = 'pressure/' + seed + '.bin';
  const size = Number(value);
  const chunk = Buffer.allocUnsafe(256 * 1024);
  assert(Number.isSafeInteger(size) && size > 0 && size % chunk.length === 0);
  const hash = createHash('sha256');
  fs.mkdirSync('pressure', { recursive: true });
  const fd = fs.openSync(path, action === 'pressure' ? 'wx' : 'r');
  try {
    let word = seed === 'alpha' ? 0x43d3b53a : 0xb76caf32;
    for (let off = 0; off < size; off += chunk.length) {
      if (action === 'pressure') {
        for (let i = 0; i < chunk.length; i += 4) {
          word ^= word << 13; word ^= word >>> 17; word ^= word << 5;
          chunk.writeUInt32LE(word >>> 0, i);
        }
        assert.equal(fs.writeSync(fd, chunk, 0, chunk.length, off), chunk.length);
      } else assert.equal(fs.readSync(fd, chunk, 0, chunk.length, off), chunk.length);
      hash.update(chunk);
    }
    assert.equal(fs.fstatSync(fd).size, size);
  } finally { fs.closeSync(fd); }
  console.log('VFS_PRESSURE ' + JSON.stringify({ action, path, size, sha256: hash.digest('hex'), ...identity() }));
} else if (action === 'worker') {
  const worker = new Worker(String.raw` + '`' + String.raw`
    const { parentPort, threadId } = require('node:worker_threads');
    const fs = require('node:fs');
    parentPort.postMessage({ threadId, pid: process.pid, cwd: fs.realpathSync('.'), marker: fs.readFileSync('src/omp-market.txt', 'utf8') });
  ` + '`' + String.raw`, { eval: true });
  worker.once('message', value => console.log('VFS_WORKER ' + JSON.stringify({ child: identity(), worker: value })));
  worker.once('exit', code => assert.equal(code, 0));
} else if (action === 'background') {
  const fd = fs.openSync(seed, 'wx');
  try {
    const child = spawn(process.execPath, [__filename, 'writer', value], {
      cwd: process.cwd(), stdio: ['ignore', fd, fd], detached: true, windowsHide: true,
    });
    child.once('error', error => { console.error(error); process.exitCode = 1; });
    child.once('spawn', () => {
      console.log('VFS_WRITER_STARTED ' + JSON.stringify({ writerPid: child.pid, ...identity() }));
      child.unref();
    });
  } finally { fs.closeSync(fd); }
} else if (action === 'writer-log') {
  process.stdout.write(fs.readFileSync(value, 'utf8'));
} else if (action === 'writer') {
  const endpoint = new URL(value);
  endpoint.searchParams.set('pid', String(process.pid));
  const fd = fs.openSync('src/vfs-delivery.txt', 'r+');
  const stage = kind => {
    const { promise, resolve, reject } = Promise.withResolvers();
    endpoint.searchParams.set('stage', kind);
    http.get(endpoint, { signal: AbortSignal.timeout(25_000) }, response => {
      response.resume();
      response.once('end', () => response.statusCode === 200 ? resolve() : reject(Error('Gate refused: ' + response.statusCode)));
      response.once('error', reject);
    }).once('error', reject);
    return promise;
  };
  (async () => {
    try {
      console.log('VFS_WRITER_READY ' + JSON.stringify(identity()));
      await stage('write');
      const bytes = Buffer.from('post-tool-return\n');
      fs.ftruncateSync(fd, 0);
      assert.equal(fs.writeSync(fd, bytes, 0, bytes.length, 0), bytes.length);
      await stage('close');
    } finally { fs.closeSync(fd); }
    console.log('VFS_WRITER_DONE');
    await stage('ack');
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else throw Error('Unknown native probe: ' + action);
`,
};
