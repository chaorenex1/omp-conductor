import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const protocol = 18;
export const collectionProtocol = 3;
const fenceProtocolFor = platform => platform === 'darwin' ? 0 : 1;
export const discoveryFenceProtocol = fenceProtocolFor(process.platform);
const capabilityFor = platform =>
  `content-objects+collect-v${collectionProtocol}+discovery-fence-v${fenceProtocolFor(platform)}+mapping-attestation-v2+retained-sources-v1+directory-mount-v1` +
  (platform === 'win32' ? '+elevated-workspace-v1' : '') +
  '+writer-release-v1+mount-idle-v1+git-baseline-v1+ephemeral-ignore-v1+temporary-pool-v1+unified-budget-v1+live-checkpoint-status-v1+temporary-sharing-v1+content-delta-v1';
export const target = `${process.platform}-${process.arch}`;
export const native = fileURLToPath(new URL('../native/workspace/', import.meta.url));
// An installation never searches
// PATH, the current project or a developer's build directory for its provider.
export const source = existsSync(join(native, 'core.hpp'));
function backendFor(platform) {
  return platform === 'win32' ? 'winfsp' : platform === 'linux' ? 'fuse3' : platform === 'darwin' ? 'macfuse' : undefined;
}
export const backend = backendFor(process.platform);
export const driver = backend === 'winfsp' ? 'WinFsp 2.x Core and Windows system SQLite' :
  backend === 'macfuse' ? 'macFUSE (allow it in Privacy & Security) and system SQLite' :
  'FUSE3, fusermount3, libcrypto, libsqlite3 and permission to use /dev/fuse';

export function matchesWorkspaceProbe(output) {
  const probe = /^OMP-WORKSPACE (\d+) (\w+) [1-9]\d* ([\w+-]+)$/.exec(output.trim());
  return probe?.[1] === String(protocol) && probe[2] === backend && probe[3] === capabilityFor(process.platform);
}
// Release decisions are code, not an opt-in bit supplied by a binary or a project.
const supported = /^(win32-x64|(?:darwin|linux)-(?:arm64|x64))$/;
export const enabled = supported.test(target);
export const filename = process.platform === 'win32' ? 'omp-workspace.exe' : 'omp-workspace';
export const dist = join(native, 'dist', target);
export const build = join(native, 'build', filename);

export class WorkspaceError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function regular(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new WorkspaceError('WORKSPACE_PROVIDER_MISSING',
    `Missing workspace component ${path}. ${source ? 'Run bun run build:workspace.' : 'Reinstall the matching Conductor package.'}`);
  return stat;
}

function machine(bytes, backend, arch) {
  if (bytes.length < 64) return false;
  const arm = arch === 'arm64';
  if (backend === 'winfsp') {
    const offset = bytes.readUInt32LE(60);
    return bytes.readUInt16LE() === 0x5a4d && offset + 6 <= bytes.length && bytes.readUInt32LE(offset) === 0x4550 &&
      bytes.readUInt16LE(offset + 4) === 0x8664;
  }
  if (backend === 'fuse3') return bytes.readUInt32LE() === 0x464c457f && bytes[4] === 2 && bytes[5] === 1 &&
    bytes.readUInt16LE(18) === (arm ? 183 : 62);
  return bytes.readUInt32LE() === 0xfeedfacf && bytes.readUInt32LE(4) === (arm ? 0x0100000c : 0x01000007);
}

export function componentManifest(path, platformTarget = target) {
  if (!supported.test(platformTarget))
    throw new WorkspaceError('WORKSPACE_PLATFORM', `No shared workspace provider for ${platformTarget}.`);
  const [platform, arch] = platformTarget.split('-');
  const backend = backendFor(platform);
  const stat = regular(path);
  if (stat.size > 64 * 1024 * 1024 || (platform !== 'win32' && !(stat.mode & 0o111)))
    throw new WorkspaceError('WORKSPACE_COMPONENT', `Invalid workspace executable or execute permission for ${platformTarget}.`);
  const bytes = readFileSync(path);
  if (!machine(bytes, backend, arch)) throw new WorkspaceError('WORKSPACE_ARCH', `Wrong workspace binary architecture or file format for ${platformTarget}.`);
  const capability = capabilityFor(platform);
  // The compiled probe token also travels in each executable. Verify it even
  // for cross-target staging and direct users that do not mount a probe volume.
  if (!bytes.includes(capability + '\0', 0, 'ascii')) throw new WorkspaceError('WORKSPACE_COMPONENT',
    `Workspace component capability mismatch for ${platformTarget}. ${source ? 'Run bun run build:workspace.' : 'Reinstall the matching Conductor package.'}`);
  return { platform, arch, backend, protocol, capability, enabled: true,
    sha256: createHash('sha256').update(bytes).digest('hex') };
}

export function packagedProvider(platformTarget) {
  const directory = join(native, 'dist', platformTarget);
  const exe = join(directory, platformTarget === 'win32-x64' ? 'omp-workspace.exe' : 'omp-workspace');
  const expected = componentManifest(exe, platformTarget);
  const path = join(directory, 'manifest.json');
  regular(path);
  const actual = JSON.parse(readFileSync(path, 'utf8'));
  for (const [field, value] of Object.entries(expected)) {
    if (actual?.[field] !== value) throw new WorkspaceError('WORKSPACE_COMPONENT',
      `Workspace component ${field} mismatch for ${platformTarget}. Reinstall the matching Conductor package.`);
  }
  return exe;
}

export function providerPath() {
  if (!source) return packagedProvider(target);
  componentManifest(build);
  return build;
}
