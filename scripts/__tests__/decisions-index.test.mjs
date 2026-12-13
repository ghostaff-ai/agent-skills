// Unit tests for scripts/decisions-index.js.
//
// The failure this exists to prevent: an index or a `--for` report that quietly
// stops describing the decisions — a block the parser misreads, or a Binds glob
// that matches nothing, so a reviewer is never shown the decision it guards.
//
// Run with: node --test scripts/__tests__/decisions-index.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseBlock, splitBinds, globToRegExp, validate, render, forDiff, due } = require('../decisions-index.js');

test('parseBlock reads the block only above the first ## heading', () => {
  const text = '# T\n\n**Summary:** do X\n**Binds:** a/**\n\n## Context\n\n**Summary:** quoted, not ours\n';
  const { fields, title } = parseBlock(text);
  assert.equal(title, 'T');
  assert.equal(fields.Summary, 'do X');
  assert.equal(fields.Binds, 'a/**');
});

test('splitBinds trims and strips backticks', () => {
  assert.deepEqual(splitBinds(' `a/**`, b/c.ts ,'), ['a/**', 'b/c.ts']);
  assert.deepEqual(splitBinds(undefined), []);
});

test('globToRegExp: ** spans directories, * stays in a segment, bare dir binds its contents', () => {
  assert.ok(globToRegExp('functions/src/**').test('functions/src/a/b.ts'));
  assert.ok(globToRegExp('packages/**/models/*.ts').test('packages/shared/src/models/x.ts'));
  assert.ok(globToRegExp('**/x.ts').test('x.ts'));
  assert.ok(!globToRegExp('packages/*.ts').test('packages/a/b.ts'));
  assert.ok(globToRegExp('firestore.rules').test('firestore.rules'));
  assert.ok(globToRegExp('functions/src').test('functions/src/index.ts'));
  assert.ok(!globToRegExp('functions/src').test('functions/srcx/index.ts'));
});

test('validate: summary required, date shape, globs must match a tracked file', () => {
  const files = ['a/b.ts'];
  const errs = validate(
    [
      { file: 'ok.md', Summary: 's', binds: ['a/**'], Recheck: '2027-01-01' },
      { file: 'nosum.md', binds: [] },
      { file: 'baddate.md', Summary: 's', binds: [], Recheck: 'soon' },
      { file: 'deadglob.md', Summary: 's', binds: ['z/**'] },
    ],
    files,
  );
  assert.equal(errs.length, 3);
  assert.match(errs.join('\n'), /nosum\.md: missing/);
  assert.match(errs.join('\n'), /baddate\.md: Recheck/);
  assert.match(errs.join('\n'), /deadglob\.md: Binds glob "z\/\*\*"/);
});

test('render escapes pipes and links each decision', () => {
  const out = render([{ file: 'a.md', slug: 'a', Summary: 'x | y', binds: ['p/**'] }]);
  assert.match(out, /\| \[a\]\(a\.md\) \| x \\\| y \| `p\/\*\*` \|  \|/);
});

test('forDiff and due select the right decisions', () => {
  const ds = [
    { file: 'a.md', Summary: 'a', binds: ['functions/**'], Recheck: '2026-01-01' },
    { file: 'b.md', Summary: 'b', binds: ['apps/**'], Recheck: '2099-01-01' },
    { file: 'c.md', Summary: 'c', binds: [] },
  ];
  assert.deepEqual(forDiff(ds, ['functions/src/x.ts']).map((x) => x.d.file), ['a.md']);
  assert.deepEqual(due(ds, '2026-12-13').map((d) => d.file), ['a.md']);
});
