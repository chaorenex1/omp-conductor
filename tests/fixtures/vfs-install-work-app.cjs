const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { test } = require('node:test');
const { report } = require('./node_modules/.fanout-output/src.js');

const out = 'node_modules/.fanout-output';
test('fanout compiler output resolves the local dependency and consumes this group source', () => {
  const index = process.env.VFS_FANOUT_INDEX;
  assert(/^[0-9]$/.test(index));
  const suffix = index.padStart(2, '0');
  const goSource = readFileSync('../../fanout_token.go', 'utf8');
  const marker = /^const FanoutTag = "(FANOUT_MARK_[0-9]{2})"$/m.exec(goSource)?.[1];
  assert.equal(marker, `FANOUT_MARK_${suffix}`);
  const result = report(marker);
  assert.equal(result, `installed-offline-v1:FANOUT_MARK_${suffix}`);
  const payload = readFileSync('node_modules/omp-vfs-offline-dependency/shared.bin');
  assert.equal(createHash('sha256').update(payload).digest('hex'), process.env.VFS_FANOUT_PAYLOAD);
  writeFileSync(`${out}/branch.txt`, result + '\n', { flag: 'wx' });
  writeFileSync(`${out}/slot-${suffix}.txt`, `independent-slot-${suffix}\n`, { flag: 'wx' });
  writeFileSync(`${out}/shared-copy.bin`, payload, { flag: 'wx' });
});
