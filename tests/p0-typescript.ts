import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Fixture } from './p0-driver.ts';

const version = '4.3.4';
const artifact = `typescript-language-server-${version}.tgz`;
const integrity = 'sha512-0pQ4ffAarsf10VwFhyyyqNJhuDd4r6f4dSsQN38WdbQ3WVxqi08p/bI//v1VnOV5CSVd4AeOUY/jfJYheHTQPQ==';

export class OfflineLspUnavailable extends Error {}

export async function prepareTypeScriptLsp(fixture: Fixture) {
  const shim = Bun.which('npm');
  const windows = process.platform === 'win32';
  const cache = process.env.npm_config_cache ?? process.env.NPM_CONFIG_CACHE ??
    (windows ? (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'npm-cache')) : join(homedir(), '.npm'));
  if (!shim || !cache) throw new OfflineLspUnavailable('The local npm archive cache is unavailable. No download was attempted.');
  const fromNpm = createRequire(windows ? join(dirname(shim), 'node_modules/npm/bin/npm-cli.js') : realpathSync(shim));
  const npmCache: { get(cache: string, key: string): Promise<{ data: Buffer; integrity: string }> } = fromNpm('cacache');
  let archive: { data: Buffer; integrity: string };
  try {
    archive = await npmCache.get(join(cache, '_cacache'), `make-fetch-happen:request-cache:https://registry.npmjs.org/typescript-language-server/-/${artifact}`);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new OfflineLspUnavailable(`The pinned ${artifact} is not in the local npm cache. No download was attempted.`);
    }
    throw error;
  }
  assert.equal(String(archive.integrity), integrity, 'Cached TypeScript LSP artifact integrity mismatch');
  const unpacked = join(fixture.dir, 'lsp');
  const tarball = join(fixture.dir, artifact);
  mkdirSync(unpacked);
  writeFileSync(tarball, archive.data);
  // The pinned npm archive contains a bundled CLI without dependencies. Extract
  // just the published executable and its manifest; no npm install or lifecycle.
  const tar: { x(options: { file: string; cwd: string; strip: number; strict: boolean }, entries: string[]): Promise<void> } = fromNpm('tar');
  await tar.x({ file: tarball, cwd: unpacked, strip: 1, strict: true }, ['package/lib/cli.mjs', 'package/package.json']);
  const bundled = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8'));
  const typescript = fileURLToPath(import.meta.resolve('typescript/package.json'));
  const tsPackage = JSON.parse(readFileSync(typescript, 'utf8'));
  assert.equal(bundled.version, version);
  writeFileSync(join(fixture.profile, 'lsp.json'), JSON.stringify({ servers: {
    'typescript-native': { disabled: true },
    'typescript-language-server': { command: fixture.node, args: [join(unpacked, 'lib', 'cli.mjs'), '--stdio'],
      initOptions: { disableAutomaticTypingAcquisition: true, tsserver: { path: join(dirname(typescript), 'lib', 'tsserver.js') } } },
  } }));
  fixture.evidence.note('offline-language-server', { version, integrity, typescript: tsPackage.version });
}
