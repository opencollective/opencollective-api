/**
 * Run with `node --test scripts/risk-tier/*.test.ts`. Node's test runner rather than Mocha: the
 * classifier has no dependencies and Babel does not compile this ESM folder.
 */

/* eslint-disable camelcase -- Fixtures of the GitHub API */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChangedFile, RiskConfig, Tier } from './classify.ts';
import { classify, classifyFile, getAddedJsonKeys, globToRegExp, matchesAny, validateConfig } from './classify.ts';
import config from './config.ts';
import { parseGitDiff } from './git.ts';
import { fetchPullRequest, LABEL_PREFIX, syncLabels } from './github.ts';
import { formatReport } from './report.ts';

const file = (filename: string, patch = '@@ -1 +1 @@\n-a\n+b', extra: Partial<ChangedFile> = {}): ChangedFile => ({
  filename,
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch,
  ...extra,
});

const testConfig: RiskConfig = {
  defaultTier: 'medium',
  unreadableDiffTier: 'high',
  truncatedTier: 'critical',
  largeChange: { lines: 100, tier: 'high' },
  externalAuthorTier: 'high',
  rules: [
    { id: 'core', tier: 'critical', reason: 'Core', paths: ['src/core/**'] },
    { id: 'danger', tier: 'critical', reason: 'Danger', paths: ['src/**', '!src/fixtures/**'], pattern: /dangerous\(/ },
    { id: 'api', tier: 'high', reason: 'API', paths: ['src/api/*.ts'] },
    {
      id: 'new-key',
      tier: 'high',
      reason: 'New key',
      paths: ['package.json'],
      test: (_file, lines) => getAddedJsonKeys(lines).length > 0,
    },
    { id: 'docs', tier: 'low', reason: 'Docs', paths: ['**/*.md', 'test/**', 'src/fixtures/**'] },
  ],
};

describe('globToRegExp', () => {
  it('keeps `*` within a segment and lets `**` cross segments', () => {
    assert.ok(globToRegExp('src/*.ts').test('src/a.ts'));
    assert.ok(!globToRegExp('src/*.ts').test('src/a/b.ts'));
    assert.ok(globToRegExp('src/**').test('src/a/b.ts'));
    assert.ok(globToRegExp('src/**/b.ts').test('src/b.ts'));
    assert.ok(globToRegExp('src/**/b.ts').test('src/a/c/b.ts'));
    assert.ok(globToRegExp('**/*.md').test('README.md'));
    assert.ok(globToRegExp('**/*.md').test('docs/a/b.md'));
  });

  it('supports alternations, including an empty one, and escapes regex characters', () => {
    assert.ok(globToRegExp('src/{a,b}.ts').test('src/b.ts'));
    assert.ok(!globToRegExp('src/{a,b}.ts').test('src/c.ts'));
    assert.ok(globToRegExp('{,.github/}CODEOWNERS').test('CODEOWNERS'));
    assert.ok(globToRegExp('{,.github/}CODEOWNERS').test('.github/CODEOWNERS'));
    assert.ok(!globToRegExp('a.ts').test('abts'));
    assert.ok(globToRegExp('a+(b).ts').test('a+(b).ts'));
  });

  it('is anchored', () => {
    assert.ok(!globToRegExp('src/a.ts').test('other/src/a.ts'));
    assert.ok(!globToRegExp('src/a.ts').test('src/a.tsx'));
  });

  it('rejects unclosed braces', () => {
    assert.throws(() => globToRegExp('src/{a,b'), /Unclosed brace/);
  });
});

describe('matchesAny', () => {
  it('applies `!` exclusions', () => {
    assert.ok(matchesAny('src/a.ts', ['src/**', '!src/fixtures/**']));
    assert.ok(!matchesAny('src/fixtures/a.ts', ['src/**', '!src/fixtures/**']));
    assert.ok(!matchesAny('src/a.ts', ['!other/**']));
  });
});

describe('classifyFile', () => {
  it('uses the default tier when no rule matches', () => {
    assert.deepEqual(classifyFile(file('src/other.ts'), testConfig), {
      filename: 'src/other.ts',
      tier: 'medium',
      ruleIds: [],
    });
  });

  it('takes the highest matching rule', () => {
    const result = classifyFile(file('src/core/README.md'), testConfig);
    assert.equal(result.tier, 'critical');
    assert.deepEqual(result.ruleIds, ['core', 'docs']);
  });

  it('matches a rename on its old path, so moving a file out of a guarded folder is caught', () => {
    const renamed = file('src/moved.ts', '', {
      status: 'renamed',
      previousFilename: 'src/core/a.ts',
      additions: 0,
      deletions: 0,
    });
    const result = classifyFile(renamed, testConfig);
    assert.equal(result.tier, 'critical');
    assert.equal(result.previousFilename, 'src/core/a.ts');
  });

  it('applies content rules to added and removed lines, within their paths only', () => {
    assert.equal(classifyFile(file('src/new.ts', '@@ -0,0 +1 @@\n+dangerous()'), testConfig).tier, 'critical');
    assert.equal(classifyFile(file('src/new.ts', '@@ -1 +0,0 @@\n-dangerous()'), testConfig).tier, 'critical');
    assert.equal(classifyFile(file('src/new.ts', '@@ -1 +1 @@\n-safe()\n+safe()'), testConfig).tier, 'medium');
    assert.equal(classifyFile(file('src/fixtures/a.ts', '@@ -0,0 +1 @@\n+dangerous()'), testConfig).tier, 'low');
    assert.equal(classifyFile(file('lib/a.ts', '@@ -0,0 +1 @@\n+dangerous()'), testConfig).tier, 'medium');
  });

  it('raises the tier when a content rule cannot read the diff', () => {
    const result = classifyFile(
      file('src/big.ts', '', { patch: undefined, additions: 5000, deletions: 0 }),
      testConfig,
    );
    assert.equal(result.tier, 'high');
    assert.equal(result.unreadableDiff, true);
  });

  it('raises the tier for a removed file whose diff is unreadable', () => {
    const removed = file('src/big.ts', '', { patch: undefined, status: 'removed', additions: 0, deletions: 5000 });
    assert.equal(classifyFile(removed, testConfig).tier, 'high');
  });

  it('does not raise the tier for unreadable diffs of renames or files outside content rules', () => {
    const renamed = file('src/b.ts', '', {
      patch: undefined,
      status: 'renamed',
      previousFilename: 'src/a.ts',
      additions: 0,
      deletions: 0,
    });
    const image = file('assets/logo.png', '', { patch: undefined, additions: 0, deletions: 0 });
    assert.equal(classifyFile(renamed, testConfig).tier, 'medium');
    assert.equal(classifyFile(image, testConfig).tier, 'medium');
  });

  it('runs custom rules', () => {
    const bump = file('package.json', '@@ -1 +1 @@\n-    "lodash": "4.17.20",\n+    "lodash": "4.17.21",');
    const added = file('package.json', '@@ -1 +1,2 @@\n+    "left-pad": "1.0.0",');
    assert.equal(classifyFile(bump, testConfig).tier, 'medium');
    assert.equal(classifyFile(added, testConfig).tier, 'high');
  });
});

describe('classify', () => {
  it('is low for an empty pull request', () => {
    assert.equal(classify([], testConfig).tier, 'low');
  });

  it('takes the highest file tier', () => {
    const result = classify([file('test/a.ts'), file('src/api/a.ts'), file('docs/a.md')], testConfig);
    assert.equal(result.tier, 'high');
    assert.deepEqual(result.signals, []);
  });

  it('fails closed when the file list is truncated', () => {
    const result = classify([file('docs/a.md')], testConfig, { changedFiles: 4000 });
    assert.equal(result.tier, 'critical');
    assert.deepEqual(
      result.signals.map(signal => signal.id),
      ['truncated-file-list'],
    );
  });

  it('flags large changes, not counting low-tier files', () => {
    const big = (filename: string) => file(filename, '@@', { additions: 60, deletions: 0 });
    assert.equal(classify([big('test/a.ts'), big('test/b.ts')], testConfig).tier, 'low');
    const result = classify([big('src/a.ts'), big('src/b.ts')], testConfig);
    assert.equal(result.tier, 'high');
    assert.equal(result.changedLines, 120);
    assert.deepEqual(
      result.signals.map(signal => signal.id),
      ['large-change'],
    );
  });

  it('raises the tier for forks and for users outside the organization, not for bots', () => {
    const docs = [file('docs/a.md')];
    assert.equal(classify(docs, testConfig, { isFork: true }).tier, 'high');
    assert.equal(classify(docs, testConfig, { authorAssociation: 'CONTRIBUTOR', authorType: 'User' }).tier, 'high');
    assert.equal(classify(docs, testConfig, { authorAssociation: 'MEMBER', authorType: 'User' }).tier, 'low');
    assert.equal(classify(docs, testConfig, { authorAssociation: 'NONE', authorType: 'Bot' }).tier, 'low');
  });
});

describe('validateConfig', () => {
  const withRule = (rule: object): RiskConfig => ({ ...testConfig, rules: [rule as RiskConfig['rules'][number]] });

  it('rejects invalid tiers, duplicate ids and rules without paths', () => {
    assert.throws(
      () => validateConfig({ ...testConfig, defaultTier: 'severe' as Tier }),
      /Invalid tier for defaultTier/,
    );
    assert.throws(
      () => validateConfig(withRule({ id: 'a', tier: 'severe', reason: '', paths: ['a'] })),
      /Invalid tier/,
    );
    assert.throws(() => validateConfig(withRule({ id: 'a', tier: 'low', reason: '', paths: ['!a'] })), /no paths/);
    assert.throws(
      () => validateConfig({ ...testConfig, rules: [testConfig.rules[0], testConfig.rules[0]] }),
      /duplicate rule id/,
    );
  });

  it('accepts the API configuration', () => {
    validateConfig(config);
  });
});

describe('API configuration', () => {
  const tierOf = (filename: string, patch?: string) => classifyFile(file(filename, patch), config).tier;

  it('puts the ledger, authentication and the review rules in the critical tier', () => {
    for (const path of [
      'server/lib/budget.ts',
      'server/lib/payments.ts',
      'server/models/Transaction.ts',
      'server/lib/transactions/kind-priority.ts',
      'server/lib/auth.ts',
      'server/middleware/authentication.ts',
      'server/lib/two-factor-authentication/totp.ts',
      'server/graphql/common/scope-check.ts',
      'server/lib/private-accounts.ts',
      '.github/workflows/ci.yml',
      'scripts/risk-tier/config.ts',
      'CODEOWNERS',
      '.github/CODEOWNERS',
      'AGENTS.md',
    ]) {
      assert.equal(tierOf(path), 'critical', path);
    }
  });

  it('catches ledger writes and token signing moved to an unguarded file', () => {
    assert.equal(
      tierOf('server/lib/new-helper.ts', '@@ -0,0 +1 @@\n+  await models.Transaction.create({ amount });'),
      'critical',
    );
    assert.equal(
      tierOf('cron/daily/fix.ts', '@@ -0,0 +1 @@\n+  await sequelize.query(`UPDATE "Transactions" SET amount = 0`);'),
      'critical',
    );
    assert.equal(tierOf('server/lib/new-helper.ts', '@@ -0,0 +1 @@\n+  return jwt.sign(payload, secret);'), 'critical');
    assert.equal(tierOf('server/e2e/recipes.ts', '@@ -0,0 +1 @@\n+  await Transaction.create({ amount });'), 'low');
  });

  it('puts payments, permission checks, mutations and the data model in the high tier', () => {
    assert.equal(tierOf('server/paymentProviders/stripe/webhook.ts'), 'high');
    assert.equal(tierOf('server/graphql/v2/mutation/ExpenseMutations.ts'), 'high');
    assert.equal(tierOf('migrations/20261201000000-add-column.ts'), 'high');
    assert.equal(tierOf('server/models/Collective.ts'), 'high');
    assert.equal(tierOf('server/models/User.ts'), 'high');
    assert.equal(
      tierOf(
        'server/graphql/v2/object/Account.ts',
        '@@ -1 +0,0 @@\n-    if (!req.remoteUser?.isAdminOfCollective(account)) {',
      ),
      'high',
    );
  });

  it('leaves ordinary code at medium and tests and docs at low', () => {
    assert.equal(tierOf('server/graphql/v2/object/Account.ts'), 'medium');
    assert.equal(tierOf('server/lib/utils.ts'), 'medium');
    assert.equal(tierOf('test/server/lib/budget.test.ts'), 'low');
    assert.equal(tierOf('docs/private-organizations.md'), 'low');
    assert.equal(tierOf('server/graphql/schemaV2.graphql'), 'low');
  });
});

describe('parseGitDiff', () => {
  it('reads changed, added, removed, renamed and binary files', () => {
    const output = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1..2 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '+--- not a header',
      'diff --git a/src/new.ts b/src/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1 @@',
      '+added',
      'diff --git a/src/gone.ts b/src/gone.ts',
      'deleted file mode 100644',
      '--- a/src/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-removed',
      'diff --git a/src/core/old.ts b/src/moved.ts',
      'similarity index 100%',
      'rename from src/core/old.ts',
      'rename to src/moved.ts',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
    ].join('\n');

    const files = parseGitDiff(output);
    assert.deepEqual(
      files.map(({ filename, previousFilename, status, additions, deletions }) => ({
        filename,
        previousFilename,
        status,
        additions,
        deletions,
      })),
      [
        { filename: 'src/a.ts', previousFilename: undefined, status: 'modified', additions: 2, deletions: 1 },
        { filename: 'src/new.ts', previousFilename: undefined, status: 'added', additions: 1, deletions: 0 },
        { filename: 'src/gone.ts', previousFilename: undefined, status: 'removed', additions: 0, deletions: 1 },
        {
          filename: 'src/moved.ts',
          previousFilename: 'src/core/old.ts',
          status: 'renamed',
          additions: 0,
          deletions: 0,
        },
        { filename: 'logo.png', previousFilename: undefined, status: 'modified', additions: 0, deletions: 0 },
      ],
    );
    assert.equal(files[0].patch, '@@ -1 +1 @@\n-old\n+new\n+--- not a header');
    assert.equal(classify(files, testConfig).tier, 'critical');
  });
  it('reads quoted paths, and starts a new file at every header', () => {
    const output = [
      'diff --git "a/src/core/Model\\"Variant.ts" "b/src/core/Model\\"Variant.ts"',
      '--- "a/src/core/Model\\"Variant.ts"',
      '+++ "b/src/core/Model\\"Variant.ts"',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git "a/docs/caf\\303\\251\\tnotes.md" "b/docs/caf\\303\\251\\tnotes.md"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "b/docs/caf\\303\\251\\tnotes.md"',
      '@@ -0,0 +1 @@',
      '+added',
      'diff --git "a/src/core/a\\"b.ts" "b/src/c\\"d.ts"',
      'similarity index 100%',
      'rename from "src/core/a\\"b.ts"',
      'rename to "src/c\\"d.ts"',
      'diff --git "a/docs/\\"\u{1F600}.md" "b/docs/\\"\u{1F600}.md"',
      '@@ -1 +1 @@',
      '+x',
      'diff --git a/src/core/a b/file.ts b/src/core/a b/file.ts',
      'deleted file mode 100644',
      '--- a/src/core/a b/file.ts\t',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-x',
      'diff --git a/src/core/c b/mode.ts b/src/core/c b/mode.ts',
      'old mode 100644',
      'new mode 100755',
    ].join('\n');

    const files = parseGitDiff(output);
    assert.deepEqual(
      files.map(({ filename, previousFilename, additions }) => ({ filename, previousFilename, additions })),
      [
        { filename: 'src/core/Model"Variant.ts', previousFilename: undefined, additions: 1 },
        { filename: 'docs/café\tnotes.md', previousFilename: undefined, additions: 1 },
        { filename: 'src/c"d.ts', previousFilename: 'src/core/a"b.ts', additions: 0 },
        { filename: 'docs/"\u{1F600}.md', previousFilename: undefined, additions: 1 },
        { filename: 'src/core/a b/file.ts', previousFilename: undefined, additions: 0 },
        { filename: 'src/core/c b/mode.ts', previousFilename: undefined, additions: 0 },
      ],
    );
    assert.deepEqual(
      files.map(f => classifyFile(f, testConfig).tier),
      ['critical', 'low', 'critical', 'low', 'critical', 'critical'],
    );
  });
});

describe('formatReport', () => {
  it('escapes file names that would break the table', () => {
    const result = classify(
      [file('docs/a|b.md'), file('docs/c`d.md'), file('docs/e\\|f.md'), file('docs/g``h.md'), file('docs/i\\j.md')],
      testConfig,
    );
    assert.match(
      formatReport(result, testConfig),
      /`docs\/a\\\|b\.md`, `` docs\/c`d\.md ``, `docs\/e\\\\\|f\.md`, ``` docs\/g``h\.md ```, `docs\/i\\j\.md`/,
    );
  });

  it('lists signals, then rules from the highest tier with their files', () => {
    const result = classify([file('src/core/a.ts'), file('src/other.ts')], testConfig, { isFork: true });
    assert.equal(
      formatReport(result, testConfig),
      [
        '## Risk tier: critical',
        '',
        '| Signal | Tier | Reason |',
        '| --- | --- | --- |',
        '| `external-author` | high | Opened from a fork |',
        '',
        '| Rule | Tier | Reason | Files |',
        '| --- | --- | --- | --- |',
        '| `core` | critical | Core | `src/core/a.ts` |',
        '| `(default)` | medium | No rule matched | `src/other.ts` |',
        '',
      ].join('\n'),
    );
  });
});

type Call = { method: string; path: string; body?: unknown };

const fakeGitHub = (responses: Record<string, unknown>) => {
  const calls: Call[] = [];
  const request = async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, ...(body !== undefined && { body }) });
    const key = `${method} ${path}`;
    return key in responses ? { status: 200, data: responses[key] } : { status: 201, data: null };
  };
  return { calls, request };
};

describe('fetchPullRequest', () => {
  it('pages through the files and detects forks', async () => {
    const page = (count: number, offset: number) =>
      Array.from({ length: count }, (_, i) => ({
        filename: `f${offset + i}`,
        status: 'modified',
        additions: 1,
        deletions: 0,
      }));
    const { request } = fakeGitHub({
      'GET /repos/o/r/pulls/1': {
        labels: [{ name: 'risk > low' }],
        head: { repo: { full_name: 'someone/r' } },
        base: { repo: { full_name: 'o/r' } },
        author_association: 'CONTRIBUTOR',
        user: { type: 'User' },
        changed_files: 150,
      },
      'GET /repos/o/r/pulls/1/files?per_page=100&page=1': page(100, 0),
      'GET /repos/o/r/pulls/1/files?per_page=100&page=2': page(50, 100),
    });

    const { files, context, labels } = await fetchPullRequest(request, 'o/r', 1);
    assert.equal(files.length, 150);
    assert.deepEqual(labels, ['risk > low']);
    assert.deepEqual(context, {
      isFork: true,
      authorAssociation: 'CONTRIBUTOR',
      authorType: 'User',
      changedFiles: 150,
    });
  });

  it('treats a pull request whose fork was deleted as a fork', async () => {
    const { request } = fakeGitHub({
      'GET /repos/o/r/pulls/1': { labels: [], head: { repo: null }, base: { repo: { full_name: 'o/r' } }, user: {} },
      'GET /repos/o/r/pulls/1/files?per_page=100&page=1': [],
    });
    const { context } = await fetchPullRequest(request, 'o/r', 1);
    assert.equal(context.isFork, true);
  });
});

describe('syncLabels', () => {
  it('replaces other risk labels and creates the label if needed', async () => {
    const { calls, request } = fakeGitHub({});
    await syncLabels(request, 'o/r', 1, ['bug', `${LABEL_PREFIX}low`], 'critical');
    assert.deepEqual(
      calls.map(call => `${call.method} ${call.path}`),
      [
        'DELETE /repos/o/r/issues/1/labels/risk%20%3E%20low',
        'POST /repos/o/r/labels',
        'POST /repos/o/r/issues/1/labels',
      ],
    );
    assert.deepEqual(calls[2].body, { labels: ['risk > critical'] });
  });

  it('fails when GitHub refuses the label', async () => {
    const request = async (method: string, path: string, _body?: unknown, allowedStatuses: number[] = []) => {
      const status = 422;
      if (!allowedStatuses.includes(status)) {
        throw new Error(`GitHub ${method} ${path} failed with ${status}`);
      }
      return { status, data: null };
    };
    await assert.rejects(
      syncLabels(request, 'o/r', 1, [], 'high'),
      /POST \/repos\/o\/r\/issues\/1\/labels failed with 422/,
    );
  });

  it('does nothing when the label is already right', async () => {
    const { calls, request } = fakeGitHub({});
    await syncLabels(request, 'o/r', 1, ['bug', `${LABEL_PREFIX}high`], 'high');
    assert.deepEqual(calls, []);
  });
});
