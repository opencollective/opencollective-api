/**
 * The two corpora of opencollective/opencollective#9086, run over HTTP with every protection in rejection mode
 * (query cost, maximum limits, structural limits), as production will run once GraphQL Armor is removed:
 *
 * - Abusive queries must be rejected with a 400, by one of our own limits.
 * - Safe queries must pass: the most expensive operations known from production, with the variables they use at
 *   most. Their costs were measured in production (Sentry metric `graphql_query_cost`, December 2026). The
 *   frontend's own operations are checked by the frontend CI (opencollective/opencollective#9084).
 *
 * Every abusive query is valid against the schema, so that it is rejected for its shape and never for a typo.
 */
import fs from 'fs';
import path from 'path';

import { expect } from 'chai';
import config from 'config';
import { parse, validate } from 'graphql';
import { after, afterEach, before, beforeEach, describe, it } from 'mocha';
import sinon from 'sinon';
import supertest from 'supertest';

import { getQueryCost } from '../../../../server/graphql/cost';
import { getQueryCostSettings } from '../../../../server/graphql/cost/settings';
import schemaV1 from '../../../../server/graphql/v1/schema';
import schemaV2 from '../../../../server/graphql/v2/schema';
import * as SentryLib from '../../../../server/lib/sentry';
import { startTestServer, stopTestServer } from '../../../test-helpers/server';

type ApiVersion = 'v1' | 'v2';

type CorpusQuery = {
  name: string;
  apiVersion: ApiVersion;
  query: string;
  variables?: Record<string, unknown>;
};

const repeat = (count: number, build: (index: number) => string, separator = ' ') =>
  Array.from({ length: count }, (_, index) => build(index)).join(separator);

const ABUSIVE: CorpusQuery[] = [
  {
    // Every limit is within its maximum, the nesting multiplies them
    name: 'nested collections, each within its maximum limit',
    apiVersion: 'v2',
    query: `{
      accounts(limit: 1000) { nodes { transactions(limit: 1000) { nodes { fromAccount {
        transactions(limit: 1000) { nodes { id } }
      } } } } }
    }`,
  },
  {
    // As received in production, from the frontend's URL parameters (OC-API-8AC)
    name: 'limit far above the maximum of its field',
    apiVersion: 'v2',
    query: 'query TransactionsPage($limit: Int!) { transactions(limit: $limit) { nodes { id } } }',
    variables: { limit: 1_000_000_000 },
  },
  {
    // A curl client asked for the stats of 116 accounts at once (OC-API-8AE)
    name: 'aliases of an aggregate, above the alias limit',
    apiVersion: 'v2',
    query: `{ ${repeat(
      116,
      i =>
        `a${i}: account(slug: "account-${i}") { stats { totalAmountReceived(dateFrom: "2025-01-01T00:00:00Z") { valueInCents } } }`,
    )} }`,
  },
  {
    // A different `dateFrom` for each alias, so that the loader cannot share the work between them
    name: 'daily time series aliased under the alias limit, on every account of a page',
    apiVersion: 'v2',
    query: `{ accounts(limit: 1000) { nodes { stats { ${repeat(
      90,
      i =>
        `s${i}: totalAmountReceivedTimeSeries(timeUnit: DAY, dateFrom: "20${10 + (i % 15)}-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z") { nodes { date } }`,
    )} } } } }`,
  },
  {
    name: 'deep nesting of children accounts',
    apiVersion: 'v2',
    query: `{ account(slug: "test") { ${'childrenAccounts { nodes { '.repeat(12)}id${' } }'.repeat(12)} } }`,
  },
  {
    name: 'fragments that double at every level',
    apiVersion: 'v2',
    query: `{ accounts(limit: 100) { nodes { ...F0 } } }
      ${repeat(
        25,
        i =>
          `fragment F${i} on Account { id ${i < 24 ? `members(limit: 2) { nodes { account { ...F${i + 1} ...F${i + 1} } } }` : ''} }`,
        '\n',
      )}`,
  },
  {
    name: 'more tokens than the token limit',
    apiVersion: 'v2',
    query: `{ account(slug: "test") { members(role: [${repeat(2100, () => 'ADMIN')}]) { totalCount } } }`,
  },
  {
    name: 'more directives than the directive limit',
    apiVersion: 'v2',
    query: `{ account(slug: "test") { ${repeat(150, () => 'id @include(if: true)')} } }`,
  },
  {
    name: 'nested members on GraphQL V1',
    apiVersion: 'v1',
    query: `{ Collective(slug: "test") { members(limit: 1000) { member {
      members(limit: 1000) { member { members(limit: 1000) { id } } }
    } } } }`,
  },
  {
    name: 'more aliases than the alias limit on GraphQL V1',
    apiVersion: 'v1',
    query: `{ Collective(slug: "test") { ${repeat(150, i => `a${i}: id`)} } }`,
  },
];

const readSafeQuery = (file: string) => fs.readFileSync(path.join(__dirname, 'corpora/safe', file), 'utf8');

const SAFE: CorpusQuery[] = [
  {
    // Production max: 2,855,880 (`limit: 10000`, the maximum of `Query.transactions`)
    name: 'frontend TransactionsPage at the maximum limit',
    apiVersion: 'v2',
    query: readSafeQuery('frontend-TransactionsPage.graphql'),
    variables: { slug: 'test', limit: 10_000, offset: 0 },
  },
  {
    // Production: 167,890 on every call
    name: 'frontend ExpensePage',
    apiVersion: 'v2',
    query: fs.readFileSync(path.join(__dirname, '../cost/fixtures/ExpensePage.graphql'), 'utf8'),
    variables: { legacyExpenseId: 1 },
  },
  {
    // The largest frontend query: 1,572 tokens as sent by Apollo Client, above the former token limit of 1,500
    name: 'frontend ExpensePage as sent, with __typename',
    apiVersion: 'v2',
    query: readSafeQuery('frontend-ExpensePage.graphql'),
    variables: { legacyExpenseId: 1 },
  },
  {
    // Production max: 2,910,014 (a full export, `limit: 10000`)
    name: 'rest HostTransactions export at the maximum limit',
    apiVersion: 'v2',
    query: readSafeQuery('rest-HostTransactions.graphql'),
    variables: {
      slug: 'test',
      limit: 10_000,
      includeHost: true,
      hasAccountingCategoryField: true,
      hasBalanceAccountingCategoryField: true,
      hasTransactionImportRowField: true,
    },
  },
  {
    // Production max: 1,860,016 (`limit: 1000`, the maximum of `Account.members`)
    name: 'rest Contributors export at the maximum limit',
    apiVersion: 'v2',
    query: readSafeQuery('rest-Contributors.graphql'),
    variables: { slug: 'test', limit: 1000, offset: 0 },
  },
];

/** Messages of our own limits. Schema validation errors share the `GRAPHQL_VALIDATION_FAILED` code, not these. */
const OUR_REJECTION_MESSAGES = [
  /^Query cost (of \d+ )?exceeds the maximum/,
  /^The limit of \d+ on ".+" exceeds its maximum/,
  /^(Query depth|Aliases|Directives|Token) limit of \d+ exceeded/,
];

const isOurRejection = (error: { message: string; extensions?: { code?: string } }) =>
  error.extensions?.code === 'GRAPHQL_VALIDATION_FAILED' &&
  OUR_REJECTION_MESSAGES.some(regex => regex.test(error.message));

describe('server/graphql/protection/corpora (opencollective/opencollective#9086)', () => {
  let app, sandbox: sinon.SinonSandbox;

  // The internal API key bypasses the per-IP rate limit (10/min), which later test files would hit otherwise
  const post = (apiVersion: ApiVersion) =>
    supertest(app).post(`/graphql/${apiVersion}`).query({ api_key: config.keys.opencollective.apiKey }); // eslint-disable-line camelcase

  before(async () => {
    app = await startTestServer();
  });

  after(async () => {
    await stopTestServer();
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(SentryLib, 'reportMessageToSentry');
    sandbox.stub(config.graphql.cost, 'reject').value(true);
    sandbox.stub(config.graphql.cost.maxLimit, 'reject').value(true);
    sandbox.stub(config.graphql.structuralLimits, 'reject').value(true);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('abusive queries are rejected', () => {
    for (const { name, apiVersion, query, variables } of ABUSIVE) {
      it(`${name} (${apiVersion})`, async () => {
        const schemaErrors = validate(apiVersion === 'v1' ? schemaV1 : schemaV2, parse(query));
        expect(schemaErrors.map(error => error.message)).to.deep.equal([]);

        const response = await post(apiVersion).send({ query, variables });
        expect(response.status).to.equal(400);
        const errors = response.body.errors || [];
        expect(errors.some(isOurRejection), `Not rejected by our limits: ${JSON.stringify(errors)}`).to.be.true;
      });
    }
  });

  describe('safe queries pass', () => {
    for (const { name, apiVersion, query, variables } of SAFE) {
      it(`${name} (${apiVersion})`, async () => {
        const { cost } = getQueryCost(apiVersion === 'v1' ? schemaV1 : schemaV2, parse(query), { variables });
        expect(cost).to.be.below(getQueryCostSettings().max);

        const response = await post(apiVersion).send({ query, variables });
        const validationErrors = (response.body.errors || []).filter(
          error => error.extensions?.code === 'GRAPHQL_VALIDATION_FAILED',
        );
        expect(validationErrors).to.deep.equal([]);
        expect(response.status).to.equal(200);
      });
    }
  });
});
