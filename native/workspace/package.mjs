import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { backend, build, componentManifest, dist, filename, native, packagedProvider, protocol, qualified, target } from '../../bin/workspace-component.mjs';

function probe(exe) {
  const result = execFileSync(exe, ['--probe'], { cwd: native, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'inherit'] });
  if (!new RegExp(`^OMP-WORKSPACE ${protocol} ${backend} [1-9]\\d*$`).test(result.trim()))
    throw new Error(`Unexpected provider probe for ${target}: ${result}`);
}

if (process.argv[2] === '--verify') {
  // A host-only probe must not allow a release missing another enabled platform.
  const staged = readdirSync(join(native, 'dist'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name);
  for (const name of new Set([...qualified, ...staged, target])) {
    const exe = packagedProvider(name);
    if (name === target) probe(exe);
  }
} else {
  const windows = process.platform === 'win32';
  execFileSync(windows ? 'cmd.exe' : 'sh', windows ? ['/d', '/c', 'build.cmd'] : ['build.sh'], { cwd: native, stdio: 'inherit' });
  const manifest = componentManifest(build);
  probe(build);
  mkdirSync(dist, { recursive: true });
  const packaged = join(dist, filename);
  copyFileSync(build, packaged);
  if (!windows) chmodSync(packaged, 0o755);
  writeFileSync(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`${target} ${backend} protocol ${protocol}: ${manifest.enabled ? 'shared' : 'preview only'}`);
}
