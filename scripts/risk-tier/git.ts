/** Reads changes from local git history. */

import { execFileSync } from 'node:child_process';

import type { ChangedFile } from './classify.ts';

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
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      flush();
      file = { filename: header[2], status: 'modified', additions: 0, deletions: 0 };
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
    } else if (line.startsWith('rename from ')) {
      file.previousFilename = line.slice('rename from '.length);
      file.status = 'renamed';
    } else if (line.startsWith('rename to ')) {
      file.filename = line.slice('rename to '.length);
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

export const DIFF_ARGS = ['-M', '-U0', '--no-color', '--no-ext-diff'];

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
