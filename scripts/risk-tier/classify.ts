/**
 * Deterministic risk classification of a pull request, from the files it changes.
 *
 * Pure functions only: no I/O, no dependencies. `index.ts` feeds it from the GitHub API or from
 * local git history. Runs with Node's native TypeScript support, so keep to erasable syntax (no
 * enums, namespaces or parameter properties) and import types with `import type`.
 */

export const TIERS = ['low', 'medium', 'high', 'critical'] as const;
export type Tier = (typeof TIERS)[number];

export type ChangedFile = {
  /** Path after the change. */
  filename: string;
  /** Path before a rename or copy. */
  previousFilename?: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  additions: number;
  deletions: number;
  /** Unified diff hunks. GitHub omits it for binary files and very large diffs. */
  patch?: string;
};

export type PullRequestContext = {
  /** True when the head branch lives in a fork. */
  isFork?: boolean;
  /** GitHub `author_association` of the PR author (`OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, ...). */
  authorAssociation?: string;
  /** GitHub account type of the PR author (`User` or `Bot`). */
  authorType?: string;
  /** Number of changed files GitHub reports for the PR, to detect a truncated file list. */
  changedFiles?: number;
};

type RuleBase = {
  /** Stable identifier, shown in the summary. */
  id: string;
  tier: Tier;
  /** Why this rule exists, shown in the summary. */
  reason: string;
};

/** Matches files by path. A rename matches on its old path too. A `!` prefix excludes paths. */
type PathRule = RuleBase & {
  paths: string[];
};

/** Matches files in scope whose added or removed lines match `pattern`. */
type ContentRule = RuleBase & {
  paths: string[];
  pattern: RegExp;
};

/** Matches files in scope for which `test` returns true. */
type CustomRule = RuleBase & {
  paths: string[];
  test: (file: ChangedFile, changedLines: ChangedLines) => boolean;
};

type Rule = PathRule | ContentRule | CustomRule;

export type RiskConfig = {
  /** Tier of a file that no rule matches. */
  defaultTier: Tier;
  rules: Rule[];
  /** Minimum tier when a content rule applies to a file whose diff GitHub did not return. */
  unreadableDiffTier: Tier;
  /** Minimum tier when the PR changes more files than GitHub lists (3000). */
  truncatedTier: Tier;
  /** Minimum tier when the lines changed outside low-tier files reach `lines`. */
  largeChange: { lines: number; tier: Tier };
  /** Minimum tier for PRs from forks or from users outside the organization. */
  externalAuthorTier: Tier;
};

type ChangedLines = { added: string[]; removed: string[] };

type FileResult = {
  filename: string;
  previousFilename?: string;
  tier: Tier;
  /** Ids of the rules that matched, highest tier first. Empty when the default tier applied. */
  ruleIds: string[];
  /** Set when a content rule could not read the diff of this file. */
  unreadableDiff?: boolean;
};

type Signal = { id: string; tier: Tier; reason: string };

export type Classification = {
  tier: Tier;
  files: FileResult[];
  /** PR-level reasons that raised the tier, on top of the files. */
  signals: Signal[];
  /** Lines added and removed outside low-tier files. */
  changedLines: number;
};

/** GitHub lists at most this many files for a pull request. */
const GITHUB_FILES_LIMIT = 3000;

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

export const tierRank = (tier: Tier): number => TIERS.indexOf(tier);

const maxTier = (...tiers: Tier[]): Tier =>
  tiers.reduce((max, tier) => (tierRank(tier) > tierRank(max) ? tier : max), 'low' as Tier);

const globCache = new Map<string, RegExp>();

/**
 * Converts a glob to an anchored regex. Patterns are paths from the repository root:
 * `*` and `?` stay within a path segment, `**` crosses segments, `{a,b}` is an alternation.
 */
export const globToRegExp = (glob: string): RegExp => {
  const cached = globCache.get(glob);
  if (cached) {
    return cached;
  }

  let source = '';
  let inBraces = false;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      const followedBySlash = glob[i + 2] === '/';
      source += followedBySlash ? '(?:.*/)?' : '.*';
      i += followedBySlash ? 2 : 1;
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '{' && !inBraces) {
      inBraces = true;
      source += '(?:';
    } else if (char === '}' && inBraces) {
      inBraces = false;
      source += ')';
    } else if (char === ',' && inBraces) {
      source += '|';
    } else {
      source += char.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
    }
  }

  if (inBraces) {
    throw new Error(`Unclosed brace in glob: ${glob}`);
  }

  const regex = new RegExp(`^${source}$`);
  globCache.set(glob, regex);
  return regex;
};

/** True when `path` matches a glob of the list and no `!`-prefixed exclusion. */
export const matchesAny = (path: string, globs: string[]): boolean => {
  const excluded = globs.some(glob => glob.startsWith('!') && globToRegExp(glob.slice(1)).test(path));
  return !excluded && globs.some(glob => !glob.startsWith('!') && globToRegExp(glob).test(path));
};

/** Added and removed lines of a unified diff, without the `+`/`-` marker. */
const getChangedLines = (patch: string | undefined): ChangedLines => {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of (patch || '').split('\n')) {
    if (line.startsWith('+')) {
      added.push(line.slice(1));
    } else if (line.startsWith('-')) {
      removed.push(line.slice(1));
    }
  }
  return { added, removed };
};

const isContentRule = (rule: Rule): rule is ContentRule => 'pattern' in rule;
const isCustomRule = (rule: Rule): rule is CustomRule => 'test' in rule;

const filePaths = (file: ChangedFile): string[] =>
  file.previousFilename && file.previousFilename !== file.filename
    ? [file.filename, file.previousFilename]
    : [file.filename];

export const classifyFile = (file: ChangedFile, config: RiskConfig): FileResult => {
  const paths = filePaths(file);
  const changedLines = getChangedLines(file.patch);
  const matched: Rule[] = [];
  let unreadableDiff = false;

  for (const rule of config.rules) {
    if (!paths.some(path => matchesAny(path, rule.paths))) {
      continue;
    }

    if (isContentRule(rule) || isCustomRule(rule)) {
      // A diff GitHub did not return cannot be proven safe: the caller raises the tier instead.
      // Removed files and files with no changed lines (pure renames) have nothing to read.
      if (file.patch === undefined && file.status !== 'removed' && file.additions + file.deletions > 0) {
        unreadableDiff = true;
        continue;
      }

      const matches = isContentRule(rule)
        ? [...changedLines.added, ...changedLines.removed].some(line => {
            rule.pattern.lastIndex = 0; // Patterns with the `g` flag keep state between calls
            return rule.pattern.test(line);
          })
        : rule.test(file, changedLines);
      if (!matches) {
        continue;
      }
    }

    matched.push(rule);
  }

  matched.sort((a, b) => tierRank(b.tier) - tierRank(a.tier));
  const ruleTier = matched.length ? maxTier(...matched.map(rule => rule.tier)) : config.defaultTier;
  const tier = unreadableDiff ? maxTier(ruleTier, config.unreadableDiffTier) : ruleTier;

  return {
    filename: file.filename,
    ...(paths.length > 1 && { previousFilename: file.previousFilename }),
    tier,
    ruleIds: [...new Set(matched.map(rule => rule.id))],
    ...(unreadableDiff && { unreadableDiff }),
  };
};

export const classify = (
  files: ChangedFile[],
  config: RiskConfig,
  context: PullRequestContext = {},
): Classification => {
  validateConfig(config);

  const results = files.map(file => classifyFile(file, config));
  const signals: Signal[] = [];

  const changedLines = files.reduce(
    (total, file, index) => (results[index].tier === 'low' ? total : total + file.additions + file.deletions),
    0,
  );

  if (results.some(result => result.unreadableDiff)) {
    signals.push({
      id: 'unreadable-diff',
      tier: config.unreadableDiffTier,
      reason: 'GitHub did not return the diff of a file that content rules inspect',
    });
  }

  if (
    files.length >= GITHUB_FILES_LIMIT ||
    (context.changedFiles !== undefined && context.changedFiles > files.length)
  ) {
    signals.push({
      id: 'truncated-file-list',
      tier: config.truncatedTier,
      reason: `GitHub lists at most ${GITHUB_FILES_LIMIT} files, so some changes were not inspected`,
    });
  }

  if (changedLines >= config.largeChange.lines) {
    signals.push({
      id: 'large-change',
      tier: config.largeChange.tier,
      reason: `${changedLines} lines changed outside low-risk files (threshold: ${config.largeChange.lines})`,
    });
  }

  if (isExternalAuthor(context)) {
    signals.push({
      id: 'external-author',
      tier: config.externalAuthorTier,
      reason: context.isFork ? 'Opened from a fork' : 'Opened by a user outside the organization',
    });
  }

  const tier = maxTier(...results.map(result => result.tier), ...signals.map(signal => signal.tier));
  return { tier, files: results, signals, changedLines };
};

/**
 * Forks are external. So are users without a trusted association; bots are exempt since opening a
 * branch in the repository already requires write access.
 */
const isExternalAuthor = (context: PullRequestContext): boolean => {
  if (context.isFork) {
    return true;
  } else if (context.authorAssociation === undefined || context.authorType === 'Bot') {
    return false;
  } else {
    return !TRUSTED_ASSOCIATIONS.has(context.authorAssociation);
  }
};

export const validateConfig = (config: RiskConfig): void => {
  const isTier = (value: unknown): value is Tier => TIERS.includes(value as Tier);
  const tierFields = {
    defaultTier: config.defaultTier,
    unreadableDiffTier: config.unreadableDiffTier,
    truncatedTier: config.truncatedTier,
    'largeChange.tier': config.largeChange?.tier,
    externalAuthorTier: config.externalAuthorTier,
  };
  for (const [field, value] of Object.entries(tierFields)) {
    if (!isTier(value)) {
      throw new Error(`Invalid tier for ${field}: ${String(value)}`);
    }
  }

  const ids = new Set<string>();
  for (const rule of config.rules) {
    if (!rule.id || ids.has(rule.id)) {
      throw new Error(`Missing or duplicate rule id: ${rule.id}`);
    } else if (!isTier(rule.tier)) {
      throw new Error(`Invalid tier for rule ${rule.id}: ${String(rule.tier)}`);
    } else if (!rule.paths?.some(glob => !glob.startsWith('!'))) {
      throw new Error(`Rule ${rule.id} has no paths`);
    }
    ids.add(rule.id);
    rule.paths.forEach(glob => globToRegExp(glob.replace(/^!/, ''))); // Throws on invalid globs
  }
};

/**
 * Keys added to a JSON object in a diff, such as a new dependency or npm script in `package.json`.
 * A key whose value changes appears on both sides and is not reported.
 */
export const getAddedJsonKeys = ({ added, removed }: ChangedLines): string[] => {
  const keyRegex = /^\s*"([^"]+)"\s*:/;
  const keysOf = (lines: string[]) =>
    lines.map(line => keyRegex.exec(line)?.[1]).filter((key): key is string => Boolean(key));
  const removedKeys = new Set(keysOf(removed));
  return keysOf(added).filter(key => !removedKeys.has(key));
};
