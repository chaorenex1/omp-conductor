import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { backend, build, componentManifest, dist, filename, matchesWorkspaceProbe, native, packagedProvider, protocol, target } from '../../bin/workspace-component.mjs';

function probe(exe) {
  const result = execFileSync(exe, ['--probe'], { cwd: native, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'inherit'] });
  if (!matchesWorkspaceProbe(result))
    throw new Error(`Unexpected provider probe for ${target}: ${result}`);
}

if (process.argv[2] === '--stage-release') {
  // Docker has no mount device. Validate both formats and protocol tokens here;
  // --probe still runs on the target host before opening a workspace.
  for (const name of ['linux-x64', 'win32-x64']) {
    const dir = join(native, 'dist', name);
    const exe = join(dir, name === 'win32-x64' ? 'omp-workspace.exe' : 'omp-workspace');
    const manifest = componentManifest(exe, name);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    packagedProvider(name);
  }
} else if (process.argv[2] === '--verify') {
  if (!existsSync(join(native, '..', '..', 'runtime', target, process.platform === 'win32' ? 'omp-conductor.exe' : 'omp-conductor'))) {
    throw new Error('Do not pack the source checkout. Run npm run build and use the .tgz in dist/.');
  }
  // Validate every staged target; only execute the build for the host ABI.
  const staged = readdirSync(join(native, 'dist'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name);
  for (const name of new Set([target, ...staged])) {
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
  console.log(`${target} ${backend} protocol ${protocol}: shared`);
}
