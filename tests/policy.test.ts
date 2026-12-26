import { expect, test } from 'bun:test';
import { catalog } from '../src/host/catalog.ts';

test('role discovery ignores unrelated prompt bullets and retains project specialists', () => {
  const roles = catalog('- `name`: param\n# Available Agents\n- `art-director` (tools: read): 审稿\n- `task`: worker');
  expect(Object.keys(roles)).toEqual(['art-director', 'task']);
});
