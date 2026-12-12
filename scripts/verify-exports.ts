#!/usr/bin/env bun
// Packs the SDK and checks that every export target, wildcards included, is in the tarball.
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, posix } from 'path';

interface ExportEntry {
  types?: string;
  default?: string;
}

interface PackageJson {
  exports: Record<string, string | ExportEntry>;
  types?: string;
}

async function readPackedFiles(): Promise<Set<string>> {
  const scratch = mkdtempSync(join(tmpdir(), 'verify-exports-'));
  const filename = join(scratch, 'package.tgz');
  try {
    const result = Bun.spawnSync([
      process.execPath,
      'pm',
      'pack',
      '--ignore-scripts',
      '--filename',
      filename,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        result.stderr.toString().trim() || result.stdout.toString().trim(),
      );
    }
    const archive = new Bun.Archive(await Bun.file(filename).arrayBuffer());
    return new Set(
      [...(await archive.files()).keys()]
        .filter((path) => path.startsWith('package/'))
        .map((path) => path.slice('package/'.length)),
    );
  } finally {
    if (existsSync(filename)) unlinkSync(filename);
    rmdirSync(scratch);
  }
}

function findTargets(path: string): string[] {
  const wildcard = path.indexOf('*');
  if (wildcard === -1) {
    return existsSync(path) && statSync(path).isFile() ? [path] : [];
  }

  const parent = posix.dirname(path.slice(0, wildcard) + '_');
  if (!existsSync(parent)) return [];

  const [prefix, ...suffixes] = path
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // Every '*' in a target is replaced by the same subpath, which can contain slashes.
  const pattern = new RegExp(`^${prefix}(.*)${suffixes.join('(?:\\1)')}$`);
  return [...new Bun.Glob('**/*').scanSync({ cwd: parent, dot: true })]
    .map((file) => posix.join(parent, file))
    .filter((file) => pattern.test(file))
    .sort();
}

function checkTarget(
  target: string,
  extension: string,
  packed: Set<string>,
): string[] {
  if (!target.endsWith(extension)) {
    return [`Invalid extension: "${target}" must end with ${extension}`];
  }

  const path = target.slice(2);
  if (
    !target.startsWith('./') ||
    path.split('/').some((part) => part === '..' || part === '.')
  ) {
    return [`Invalid package-relative target: "${target}"`];
  }

  const matches = findTargets(path);
  if (matches.length === 0) return [`Missing: "${target}"`];
  return matches
    .filter((file) => !packed.has(file))
    .map((file) => `Not packed: "./${file}"`);
}

async function main(): Promise<void> {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as PackageJson;
  const packed = await readPackedFiles();
  const root = pkg.exports['.'];
  const rootTypes = typeof root === 'object' ? root.types : undefined;
  let errors = 0;

  if (pkg.types && rootTypes && pkg.types !== rootTypes) {
    console.log(
      `Mismatch: "types" field is "${pkg.types}" but exports["."].types is "${rootTypes}"`,
    );
    errors++;
  }

  for (const [name, value] of Object.entries(pkg.exports)) {
    const { types, default: runtime } =
      typeof value === 'string' ? { default: value } : value;
    const problems = [
      ...(types ? checkTarget(types, '.d.ts', packed) : []),
      ...(runtime ? checkTarget(runtime, '.js', packed) : []),
    ];
    errors += problems.length;
    console.log(`Export "${name}": ${problems.length ? 'invalid' : 'valid'}`);
    for (const problem of problems) console.log(`  ${problem}`);
  }

  console.log(errors ? `Found ${errors} error(s)` : 'All exports are valid!');
  if (errors) process.exitCode = 1;
}

await main().catch((error: unknown) => {
  console.error('Could not verify package exports:', error);
  process.exitCode = 1;
});
