import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { componentManifest, filename, matchesWorkspaceProbe, target } from '../bin/workspace-component.mjs';
import type { Json } from './p0-driver.ts';

export const checkout = realpathSync.native(resolve(import.meta.dir, '..'));
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function inside(parent: string, path: string) {
  const rel = relative(parent, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function requireOutside(path: string, protectedDirs: string[]) {
  const chosen = resolve(path);
  let ancestor = chosen;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    assert.notEqual(parent, ancestor, `Cannot resolve an existing ancestor for ${chosen}`);
    ancestor = parent;
  }
  const canonical = resolve(realpathSync.native(ancestor), relative(ancestor, chosen));
  assert(!protectedDirs.some(dir => inside(dir, chosen) || inside(dir, canonical)),
    'Evidence, temporary repositories and inputs must stay outside the checkout and both installed packages');
  return canonical;
}

export function emptyEvidenceDir(path: string, protectedDirs: string[]) {
  const root = requireOutside(path, protectedDirs);
  mkdirSync(root, { recursive: true });
  requireOutside(root, protectedDirs);
  assert.equal(readdirSync(root).length, 0, `Evidence directory must be empty: ${root}`);
  return root;
}

export type InstalledPackage = { launcher: string; pkgDir: string; pkgEvidence: Json & { component: Json } };
type HostComponent = { version: string; contentSha256: string };
export type PackageProof = InstalledPackage['pkgEvidence'] & { launcher: string; archive: string; archiveSha256: string;
  installedContentSha256: string; installedFiles: number; dependencies: Record<string, HostComponent>; probe: string };

export function installedPackage(input: string): InstalledPackage {
  assert(['win32', 'linux', 'darwin'].includes(process.platform), `No supported native component for ${process.platform}`);
  const launcher = realpathSync.native(resolve(input));
  assert(basename(launcher) === 'omp-conductor.mjs' && !inside(checkout, launcher), 'Supply an installed package outside the source checkout');
  const pkgDir = dirname(dirname(launcher));
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as Json;
  assert.equal(pkg.name, '@chaorenex1/omp-conductor');
  assert.deepEqual(pkg.bin, { 'omp-conductor': 'bin/omp-conductor.mjs' });
  const component = join(pkgDir, 'native', 'workspace', 'dist', target, 'manifest.json');
  const extension = join(pkgDir, 'src', 'host', 'extension.ts');
  return { launcher, pkgDir, pkgEvidence: { name: pkg.name, version: pkg.version, launcherSha256: sha256(readFileSync(launcher)),
    ...(existsSync(extension) && { extensionSha256: sha256(readFileSync(extension)) }),
    component: JSON.parse(readFileSync(component, 'utf8')) as Json } };
}

function installedFiles(root: string, folder = root): string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) paths.push(...installedFiles(root, path));
    else {
      assert(entry.isFile(), `Unexpected link or non-regular package member: ${relative(root, path)}`);
      paths.push(relative(root, path).split(sep).join('/'));
    }
  }
  return paths;
}

function hostComponents(launcher: string, modules: string) {
  const scratch = Buffer.allocUnsafe(512 * 1024);
  function addFile(hash: Hash, path: string, name?: string) {
    const fd = openSync(path, 'r');
    try {
      const info = fstatSync(fd);
      assert(info.isFile(), `Not an installed host file: ${name ?? basename(path)}`);
      if (name !== undefined) hash.update(`${name}\0${info.size}\0`);
      for (let bytes; (bytes = readSync(fd, scratch, 0, scratch.length, null)) !== 0;) hash.update(scratch.subarray(0, bytes));
    } finally { closeSync(fd); }
  }
  const require = createRequire(launcher);
  const hostName = '@oh-my-pi/pi-coding-agent', nativesName = '@oh-my-pi/pi-natives';
  const dependencies: Record<string, HostComponent> = {};
  for (const name of [hostName, nativesName, '@oh-my-pi/pi-utils']) {
    const root = realpathSync.native(join(modules, name));
    const entry = realpathSync.native(Bun.resolveSync(name === hostName ? `${name}/cli.js` : name, dirname(launcher)));
    assert(inside(modules, root) && inside(root, entry), `Dependency ${name} resolves outside this installed dependency tree`);
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: unknown };
    assert(typeof version === 'string');
    if (name !== hostName) assert.equal(version, dependencies[hostName]!.version, `${name} must match the installed OMP host`);
    const digest = createHash('sha256');
    for (const path of installedFiles(root).sort()) addFile(digest, join(root, path), path);
    dependencies[name] = { version, contentSha256: digest.digest('hex') };
  }

  // Resolve the same platform leaf as the loader; on Windows this binary is
  // copied to the disposable cache before it is loaded.
  const loader = require.resolve(nativesName);
  const nativeRequire = createRequire(loader);
  const platformPackage = `${nativesName}-${target}`;
  const manifest = realpathSync.native(nativeRequire.resolve(`${platformPackage}/package.json`));
  const binaryName = `pi_natives.${target}.node`;
  const binary = realpathSync.native(join(dirname(manifest), binaryName));
  assert(inside(modules, manifest) && inside(dirname(manifest), binary), 'Platform addon resolves outside the installed dependency tree');
  const { version, name, main } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: unknown; name: unknown; main: unknown };
  assert.equal(version, dependencies[nativesName]!.version, 'Native binary and loader versions differ');
  assert.equal(name, platformPackage);
  assert.equal(main, `./${binaryName}`);
  const digest = createHash('sha256');
  // Include only the actual binary bytes in this proof, with no install path.
  addFile(digest, binary);
  dependencies[platformPackage] = { version: dependencies[nativesName]!.version, contentSha256: digest.digest('hex') };
  return dependencies;
}

export async function verifyInstallation(install: InstalledPackage, archiveInput: string, protectedDirs: string[]): Promise<PackageProof> {
  const { launcher, pkgDir, pkgEvidence } = install;
  const archive = realpathSync.native(requireOutside(archiveInput, protectedDirs));
  assert(lstatSync(archive).isFile() && basename(archive).endsWith('.tgz'), 'Supply the actual npm .tgz used for this installation');
  const archiveBytes = readFileSync(archive);
  assert(archiveBytes[0] === 0x1f && archiveBytes[1] === 0x8b, 'Expected a gzip-compressed npm tarball');
  const archiveSha256 = sha256(archiveBytes);
  const files = await new Bun.Archive(archiveBytes).files();
  const members = [...files.keys()].map(name => {
    assert(name.startsWith('package/') && name.split('/').every(part => part && part !== '.' && part !== '..' && !/[:\\]/.test(part)),
      'Unexpected npm tarball member path');
    return name.slice('package/'.length);
  }).sort();
  assert.deepEqual(installedFiles(pkgDir).sort(), members, 'The installed file set differs from the supplied archive');
  const dist = `native/workspace/dist/${target}`;
  for (const path of ['package.json', 'bin/omp-conductor.mjs', 'bin/bootstrap.ts', 'bin/shared-hooks.ts', 'bin/workspace-component.mjs',
    'src/host/extension.ts', 'src/storage/control-db.ts', 'prompts/main.md', 'prompts/coordinator.md', 'prompts/expert.md',
    `${dist}/manifest.json`, `${dist}/${filename}`]) assert(files.has(`package/${path}`), `Missing required package file: ${path}`);
  const installedContent = createHash('sha256');
  for (const path of members) {
    const installed = join(pkgDir, path);
    assert(inside(pkgDir, realpathSync.native(installed)), `Package member resolves outside the installation: ${path}`);
    const archived = new Uint8Array(await files.get(`package/${path}`)!.arrayBuffer());
    assert(readFileSync(installed).equals(archived), `Installed file differs from supplied archive: ${path}`);
    installedContent.update(`${path}\0${archived.byteLength}\0`).update(archived);
  }
  const modules = dirname(dirname(pkgDir));
  assert.equal(basename(modules), 'node_modules', 'Supply a package installed under node_modules');
  const dependencies = hostComponents(launcher, modules);
  const executable = join(pkgDir, dist, filename);
  assert.deepEqual(pkgEvidence.component, componentManifest(executable), 'Provider manifest does not match the installed provider');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|lang|systemdrive)$/i.test(key)));
  const probe = execFileSync(executable, ['--probe'], { cwd: pkgDir, env, encoding: 'utf8', timeout: 5_000 }).trim();
  assert(matchesWorkspaceProbe(probe), 'Installed workspace provider does not implement the expected shared protocol');
  return { ...pkgEvidence, launcher, archive, archiveSha256, installedContentSha256: installedContent.digest('hex'),
    installedFiles: members.length, dependencies, probe };
}
