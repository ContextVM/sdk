import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

const verifier = join(import.meta.dir, 'verify-exports.ts');
const fixtures: string[] = [];

function verify(
  exports: object,
  files: Record<string, string>,
  fields: { files?: string[]; types?: string } = { files: ['dist/esm'] },
) {
  const root = mkdtempSync(join(tmpdir(), 'verify-exports-test-'));
  fixtures.push(root);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'export-fixture',
      version: '1.0.0',
      exports,
      ...fields,
    }),
  );
  for (const [file, contents] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return Bun.spawnSync([process.execPath, verifier], { cwd: root });
}

afterEach(() => {
  for (const root of fixtures.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test('rejects an existing export in a similarly named directory outside the package', () => {
  const path = 'dist/esm-other/index.js';
  const result = verify({ '.': `./${path}` }, { [path]: '' });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain(`Not packed: "./${path}"`);
});

test('rejects an export omitted by a nested npm ignore file', () => {
  const result = verify(
    { '.': './dist/esm/index.js' },
    { 'dist/esm/index.js': '', 'dist/esm/.npmignore': 'index.js\n' },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain(
    'Not packed: "./dist/esm/index.js"',
  );
});

test('accepts a packed export when the files field is absent', () => {
  expect(
    verify({ '.': './dist/esm/index.js' }, { 'dist/esm/index.js': '' }, {})
      .exitCode,
  ).toBe(0);
});

test('validates packed runtime and declaration files reached by a wildcard', () => {
  const result = verify(
    {
      './core/*': {
        types: './dist/esm/core/*.d.ts',
        default: './dist/esm/core/*.js',
      },
    },
    {
      'dist/esm/core/nested/example.js': '',
      'dist/esm/core/nested/example.d.ts': '',
    },
  );
  expect(result.exitCode).toBe(0);
});

test('rejects a wildcard export even when another matched file is packed', () => {
  const result = verify(
    { './core/*': './dist/esm/core/*.js' },
    {
      'dist/esm/core/index.js': '',
      'dist/esm/core/hidden.js': '',
      'dist/esm/core/.npmignore': 'hidden.js\n',
    },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain(
    'Not packed: "./dist/esm/core/hidden.js"',
  );
});

test('reports a missing concrete target and an unmatched wildcard', () => {
  const result = verify(
    { '.': './dist/esm/index.js', './core/*': './dist/esm/core/*.js' },
    {},
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain('Missing: "./dist/esm/index.js"');
  expect(result.stdout.toString()).toContain('Missing: "./dist/esm/core/*.js"');
});

test('reports extension errors and inconsistent root types', () => {
  const result = verify(
    { '.': { types: './dist/esm/index.ts', default: './dist/esm/index.cjs' } },
    { 'dist/esm/index.ts': '', 'dist/esm/index.cjs': '' },
    { files: ['dist/esm'], types: './dist/esm/index.d.ts' },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain('must end with .d.ts');
  expect(result.stdout.toString()).toContain('must end with .js');
  expect(result.stdout.toString()).toContain('Mismatch:');
});
