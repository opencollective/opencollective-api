/**
 * Prints the Mocha test files of one CI shard, one per line.
 *
 * Usage: node scripts/ci/list-test-shard.mts <shardIndex> <shardCount> [--only <dir>] [--exclude <dir>]...
 *   e.g. node scripts/ci/list-test-shard.mts 2 4 --exclude test/server/graphql
 *
 * Files are spread with a greedy bin-packing on their size (a cheap proxy for their duration), so that
 * every shard gets a similar amount of work. The split is deterministic: every shard computes the same
 * assignment, and together the shards run exactly the files a plain `mocha` run would.
 *
 * Runs with Node's built-in type stripping (no Babel), so it must only import `node:` modules.
 */
import fs from 'node:fs';
import path from 'node:path';

// Keep in sync with `.mocharc.json` (`extension`, `ignore`)
const TEST_ROOT = 'test';
const EXTENSIONS = ['.js', '.ts'];
const IGNORED_DIRS = ['test/dbdumps', 'test/mocks', 'test/nocks', 'test/stores', 'test/test-helpers'];
const IGNORED_FILES = ['test/utils.ts'];

const parseArgs = (argv: string[]) => {
  const [indexArg, countArg, ...rest] = argv;
  const index = Number(indexArg);
  const count = Number(countArg);
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || count < 1 || index > count) {
    throw new Error('Usage: list-test-shard.mts <shardIndex> <shardCount> [--only <dir>] [--exclude <dir>]...');
  }

  const only: string[] = [];
  const exclude: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i + 1];
    if (!value) {
      throw new Error(`Missing value for ${rest[i]}`);
    } else if (rest[i] === '--only') {
      only.push(path.normalize(value));
    } else if (rest[i] === '--exclude') {
      exclude.push(path.normalize(value));
    } else {
      throw new Error(`Unknown option ${rest[i]}`);
    }
  }

  return { index, count, only, exclude };
};

const isUnder = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);

const listFiles = (dir: string): string[] => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return IGNORED_DIRS.some(ignored => isUnder(fullPath, ignored)) ? [] : listFiles(fullPath);
    } else if (EXTENSIONS.includes(path.extname(entry.name)) && !IGNORED_FILES.includes(fullPath)) {
      return [fullPath];
    } else {
      return [];
    }
  });
};

const main = () => {
  const { index, count, only, exclude } = parseArgs(process.argv.slice(2));
  const files = listFiles(TEST_ROOT)
    .filter(file => !only.length || only.some(dir => isUnder(file, dir)))
    .filter(file => !exclude.some(dir => isUnder(file, dir)))
    .map(file => ({ file, size: fs.statSync(file).size }))
    .sort((a, b) => b.size - a.size || a.file.localeCompare(b.file));

  const shards = Array.from({ length: count }, () => ({ size: 0, files: [] as string[] }));
  for (const { file, size } of files) {
    const lightest = shards.reduce((min, shard) => (shard.size < min.size ? shard : min));
    lightest.size += size;
    lightest.files.push(file);
  }

  // Keep a stable, readable order within the shard
  process.stdout.write(`${shards[index - 1].files.sort().join('\n')}\n`);
};

main();
