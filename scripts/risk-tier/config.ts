/**
 * Risk tiers of the API. See README.md for how tiers are computed and used.
 *
 * A file takes the highest tier among the rules that match it, or `defaultTier` when none does.
 * The pull request takes the highest tier among its files and the PR-level signals.
 * Keep `critical` narrow (money movement, authentication and the rules that guard them), and
 * check a change with `node scripts/risk-tier/index.ts backtest` before merging it.
 */

import type { RiskConfig } from './classify.ts';
import { getAddedJsonKeys } from './classify.ts';

/**
 * Code that content rules inspect: anywhere a guarded call could be moved to. The e2e fixtures are
 * left out of production builds (`build:server`).
 */
const SERVER_CODE = ['{server,cron,scripts,migrations}/**/*.{js,ts}', '!server/e2e/**'];

const config: RiskConfig = {
  defaultTier: 'medium',
  unreadableDiffTier: 'high',
  truncatedTier: 'critical',
  largeChange: { lines: 1500, tier: 'high' },
  externalAuthorTier: 'high',
  rules: [
    // ---- Critical ----------------------------------------------------------------------------
    {
      id: 'ledger',
      tier: 'critical',
      reason: 'Ledger writes and balance computation',
      paths: [
        'server/models/{Transaction,TransactionSettlement}.ts',
        'server/lib/{budget,payments,refunds,transactions}.ts',
        'server/lib/transactions/**',
        'server/paymentProviders/utils.ts',
      ],
    },
    {
      id: 'ledger-write',
      tier: 'critical',
      reason: 'Creates, changes or deletes ledger transactions',
      paths: SERVER_CODE,
      pattern:
        /\bTransaction\.(create|bulkCreate|update|destroy|createDoubleEntry|createFromPayload|createFromContributionPayload)\b|\b(UPDATE|DELETE\s+FROM|INSERT\s+INTO)\s+"?Transactions\b/i,
    },
    {
      id: 'authentication',
      tier: 'critical',
      reason: 'Sign-in, sessions, tokens and 2FA',
      paths: [
        'server/lib/{auth,encryption}.ts',
        'server/lib/{oauth,two-factor-authentication}/**',
        'server/middleware/authentication.ts',
        'server/controllers/users.ts',
        'server/models/{UserToken,PersonalToken,Application,OAuthAuthorizationCode,UserTwoFactorMethod}.ts',
      ],
    },
    {
      id: 'authentication-primitives',
      tier: 'critical',
      reason: 'Signs or verifies tokens, or hashes secrets',
      paths: SERVER_CODE,
      pattern:
        /\bjwt\.(sign|verify|decode)\b|\bjsonwebtoken\b|\bcrypto\.(createHmac|timingSafeEqual|createSign|createVerify)\b|\bbcrypt\b/,
    },
    {
      id: 'authorization-core',
      tier: 'critical',
      reason: 'Shared permission, OAuth scope and private account checks',
      paths: [
        'server/graphql/common/{scope-check,context-permissions}.ts',
        'server/lib/{user-permissions,private-accounts}.ts',
        'server/constants/oauth-scopes.ts',
      ],
    },
    {
      id: 'ci-and-review-policy',
      tier: 'critical',
      reason: 'CI, review rules and agent instructions: they decide how every other change is checked',
      paths: [
        '.github/**',
        '{,.github/,docs/}CODEOWNERS',
        'scripts/risk-tier/**',
        '**/{AGENTS,CLAUDE}.md',
        '{.agents,.claude}/**',
        'keys/**',
      ],
    },

    // ---- High --------------------------------------------------------------------------------
    {
      id: 'payments',
      tier: 'high',
      reason: 'Payment processors, payouts and recurring charges',
      paths: [
        'server/paymentProviders/**',
        'server/lib/{stripe,paypal,transferwise,virtual-cards,subscriptions,recurring-contributions,currency,platform-subscriptions,hostlib,merge-accounts,wise-id}.ts',
        'server/lib/{stripe,plaid,gocardless,security,kyc,tax-forms}/**',
        'server/controllers/{transferwise,connectedAccounts,webhooks}.ts',
        'server/lib/{webhooks,trusted-webhook-providers}.ts',
      ],
    },
    {
      id: 'permissions',
      tier: 'high',
      reason: 'Adds or removes a permission, OAuth scope, 2FA or private account check',
      paths: SERVER_CODE,
      pattern:
        /\b(isRoot|isAdminOf|isAdminOfCollective|isAdminOfCollectiveOrHost|hasRole|isMemberOf|isAccountantOfCollective|enforceScope|checkScope|rejectOAuthAndPersonalTokenAuth|checkRemoteUserCanUse\w*|assertCanSee\w*|canSee\w*PrivateAccount\w*)\b|twoFactorAuthLib|require-scope-check/,
    },
    {
      id: 'raw-sql',
      tier: 'high',
      reason: 'Raw SQL: injection and ledger reads',
      paths: SERVER_CODE,
      pattern: /\bsequelize\.(query|literal)\(|\bsql\.(raw|lit)\(|\bsql`|\bFROM\s+"?Transactions\b/,
    },
    {
      id: 'write-surface',
      tier: 'high',
      reason: 'GraphQL mutations and shared resolver logic',
      paths: [
        'server/graphql/v2/mutation/**',
        'server/graphql/v1/mutations{,.js}',
        'server/graphql/v1/mutations/**',
        'server/graphql/common/**',
      ],
    },
    {
      id: 'request-handling',
      tier: 'high',
      reason: 'Routing, middleware, request limits and user input handling',
      paths: [
        'server/{routes,env,index}.ts',
        'server/middleware/**',
        'server/controllers/**',
        'server/graphql/{protection,cost}/**',
        'server/lib/{express,rate-limit,sanitize-html,url-validation,uploaded-files,redirect-cookie,request-utils,check-captcha,recaptcha,turnstile}.ts',
      ],
    },
    {
      id: 'data-model',
      tier: 'high',
      reason: 'Database schema, models and production data scripts',
      paths: ['migrations/**', 'server/models/**', 'sql/**', 'scripts/{ledger,fixes}/**'],
    },
    {
      id: 'runtime',
      tier: 'high',
      reason: 'Scheduled jobs and runtime configuration',
      paths: ['cron/**', 'config/**', 'Procfile', '.npmrc', '.husky/**', 'scripts/postinstall.sh'],
    },
    {
      id: 'new-package-entry',
      tier: 'high',
      reason: 'Adds a dependency or an npm script',
      paths: ['package.json'],
      test: (_file, changedLines) => getAddedJsonKeys(changedLines).length > 0,
    },

    // ---- Low ---------------------------------------------------------------------------------
    {
      id: 'tests-and-docs',
      tier: 'low',
      reason: 'Tests, e2e fixtures, documentation and generated schema dumps',
      paths: [
        'test/**',
        'docs/**',
        '**/*.md',
        '**/*.snap',
        'server/graphql/schemaV{1,2}.graphql',
        'server/e2e/**',
        '{.vscode,.devcontainer}/**',
        '{codecov,crowdin}.yml',
        '.git-blame-ignore-revs',
      ],
    },
  ],
};

export default config;
