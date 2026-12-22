/** Reads changes from local git history. */

import { execFileSync } from 'node:child_process';

import type { ChangedFile } from './classify.ts';

/** Decodes a path that git wrote in C-style quotes (for `"`, `\\` and control characters). */
const unquotePath = (path: string): string => {
  if (!path.startsWith('"')) {
    return path;
  }

  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const bytes: number[] = [];
  const inner = path.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] !== '\\') {
      const char = String.fromCodePoint(inner.codePointAt(i)); // Whole characters, not UTF-16 halves
      bytes.push(...Buffer.from(char));
      i += char.length - 1;
    } else if (/[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(parseInt(inner.slice(i + 1, i + 4), 8)); // UTF-8 bytes of non-ASCII characters
      i += 3;
    } else {
      bytes.push(escapes[inner[i + 1]] ?? inner.charCodeAt(i + 1));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
};

/** Reads a path of a `diff --git`, `---` or `+++` line: quoted or not, without its `a/` or `b/` prefix. */
const stripSide = (path: string): string =>
  // Git ends `---`/`+++` paths that contain a space with a tab
  unquotePath(path.replace(/\t$/, '')).replace(/^[ab]\//, '');

/** The new path of a `diff --git a/<old> b/<new>` header, either side possibly quoted. */
const headerPath = (rest: string): string => {
  const quoted = /"(?:[^"\\]|\\.)*"$/.exec(rest);
  if (quoted) {
    return stripSide(quoted[0]);
  }
  // Unquoted paths can contain " b/": when both sides are the same path, split in the middle
  const half = (rest.length - 1) / 2;
  if (rest.startsWith('a/') && rest.slice(half + 1).startsWith('b/') && rest.slice(2, half) === rest.slice(half + 3)) {
    return rest.slice(half + 3);
  }
  const unquoted = /^(?:"(?:[^"\\]|\\.)*"|a\/.*?) (b\/.*)$/.exec(rest);
  return unquoted ? stripSide(unquoted[1]) : rest;
};

/** Parses `git diff`/`git log -p` output (with `-M`) into changed files. */
export const parseGitDiff = (output: string): ChangedFile[] => {
  const files: ChangedFile[] = [];
  let file: ChangedFile | null = null;
  let hunkLines: string[] = [];
  let inHunk = false;

  const flush = () => {
    if (file) {
      file.patch = hunkLines.join('\n');
      files.push(file);
    }
  };

  for (const line of output.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush();
      file = { filename: headerPath(line.slice('diff --git '.length)), status: 'modified', additions: 0, deletions: 0 };
      hunkLines = [];
      inHunk = false;
    } else if (!file) {
      continue;
    } else if (line.startsWith('@@')) {
      inHunk = true;
      hunkLines.push(line);
    } else if (inHunk) {
      if (line.startsWith('+')) {
        file.additions++;
      } else if (line.startsWith('-')) {
        file.deletions++;
      }
      hunkLines.push(line);
    } else if (line.startsWith('--- ') && line !== '--- /dev/null') {
      file.filename = stripSide(line.slice('--- '.length)); // The path of a removed file
    } else if (line.startsWith('+++ ') && line !== '+++ /dev/null') {
      file.filename = stripSide(line.slice('+++ '.length));
    } else if (line.startsWith('rename from ')) {
      file.previousFilename = unquotePath(line.slice('rename from '.length));
      file.status = 'renamed';
    } else if (line.startsWith('rename to ')) {
      file.filename = unquotePath(line.slice('rename to '.length));
    } else if (line.startsWith('new file mode')) {
      file.status = 'added';
    } else if (line.startsWith('deleted file mode')) {
      file.status = 'removed';
    }
  }

  flush();
  return files;
};

export const git = (args: string[]): string =>
  execFileSync('git', ['-c', 'core.quotepath=false', ...args], { encoding: 'utf8', maxBuffer: 1024 ** 3 });

// Explicit prefixes: `diff.noprefix` or `diff.mnemonicPrefix` in a git config would change them
export const DIFF_ARGS = ['-M', '-U0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];

export type Commit = { sha: string; author: string; subject: string; files: ChangedFile[] };

export const readCommits = (since: string, until: string | undefined): Commit[] => {
  const output = git([
    'log',
    'HEAD',
    '--no-merges',
    '-p',
    ...DIFF_ARGS,
    `--since=${since}`,
    ...(until ? [`--until=${until}`] : []),
    '--format=%x00COMMIT%x00%h%x00%an%x00%s',
  ]);
  return output
    .split('\u0000COMMIT\u0000')
    .filter(Boolean)
    .map(chunk => {
      const [sha, author, rest] = chunk.split('\u0000');
      const newline = rest.indexOf('\n');
      return { sha, author, subject: rest.slice(0, newline), files: parseGitDiff(rest.slice(newline + 1)) };
    });
};
