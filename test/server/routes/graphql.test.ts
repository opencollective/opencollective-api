import { expect } from 'chai';
import config from 'config';
import type { Express } from 'express';
import { after, afterEach, before, beforeEach, describe, it } from 'mocha';
import sinon, { SinonSandbox, SinonStub } from 'sinon';
import supertest from 'supertest';

import PlatformConstants from '../../../server/constants/platform';
import * as QueryCostLib from '../../../server/graphql/cost';
import * as SentryLib from '../../../server/lib/sentry';
import * as SentryMetricsLib from '../../../server/lib/sentry/metrics';
import { User } from '../../../server/models';
import { fakeOrganization, fakeUser } from '../../test-helpers/fake-data';
import { startTestServer, stopTestServer } from '../../test-helpers/server';
import { resetTestDB } from '../../utils';

const nestFields = (fields: string[]): string => {
  if (!fields.length) {
    return '';
  } else if (fields.length === 1) {
    return fields[0];
  } else {
    return `${fields[0]} { ${nestFields(fields.slice(1))} }`;
  }
};

/**
 * Nest the fields described by the path, repeat times.
 */
const buildDeepQuery = (path: string, repeat: number, lastField = 'id'): string => {
  const fields = path.split('.');
  const allFields = [...Array(repeat).fill(fields).flat(), lastField];
  return nestFields(allFields);
};

/**
 * A valid query with about `nbValues` tokens: each value of the list is a token. Repeating a field instead
 * would make the validation abort on overlapping fields. The default is above the token limit of 2,000.
 */
const buildQueryWithManyTokens = (rootField: string, nbValues = 2100): string => {
  const isV1 = rootField.startsWith('Collective');
  const values = Array(nbValues)
    .fill(isV1 ? '"ADMIN"' : 'ADMIN')
    .join(' ');
  const membersField = isV1 ? `members(roles: [${values}]) { id }` : `members(role: [${values}]) { totalCount }`;
  return `query QueryWithManyTokens { ${rootField} { id ${membersField} } }`;
};

const buildQueryWithManyDirectives = (rootField: string): string => {
  return `query QueryWithManyDirectives { ${rootField} { ${Array(150).fill('id @include(if: true)').join(' ')} } }`;
};

describe('GraphQL Armor Protection Tests', () => {
  let app: Express, sandbox: SinonSandbox, reportMessageToSentry: SinonStub;

  /**
   * Requests made with the internal API key, so they don't consume the anonymous rate limit of the test IP
   * (10 requests per minute), which other test files rely on.
   */
  const request = (expressApp: Express) => {
    const agent = supertest(expressApp);
    const withApiKey = (test: supertest.Test) => test.query({ api_key: config.keys.opencollective.apiKey }); // eslint-disable-line camelcase
    return {
      get: (path: string) => withApiKey(agent.get(path)),
      post: (path: string) => withApiKey(agent.post(path)),
    };
  };

  before(async () => {
    app = await startTestServer();
    sandbox = sinon.createSandbox();
    reportMessageToSentry = sandbox.stub(SentryLib, 'reportMessageToSentry');
  });

  after(async () => {
    await stopTestServer();
    sandbox.restore();
  });

  beforeEach(() => {
    reportMessageToSentry.resetHistory();
  });

  /** Sentry reports of our own structural limits (opencollective/opencollective#9085) */
  const getStructuralLimitsReports = () =>
    reportMessageToSentry.getCalls().filter(call => call.args[0].startsWith('GraphQL structural limits exceeded'));

  const expectOneStructuralLimitsReport = (limit: string, mode: 'log-only' | 'reject') => {
    const reports = getStructuralLimitsReports();
    expect(reports).to.have.length(1);
    expect(reports[0].args[0]).to.equal(`GraphQL structural limits exceeded (${limit})`);
    expect(reports[0].args[1].tags).to.deep.equal({ mode });
  };

  describe('/graphql/v1', () => {
    it('should reject queries that are too deep', async () => {
      const deepQuery = `
        query DeepQuery {
          Collective(slug: "test") {
            members {
              nodes {
                account {
                  ${buildDeepQuery('members.nodes.account', 10)}
                }
              }
            }
          }
        }
      `;

      const response = await request(app).post('/graphql/v1').send({ query: deepQuery }).expect(400);

      expect(response.body.errors).to.exist;
      expect(response.body.errors[0].message).to.include('Query depth limit of 20 exceeded, found 35');
      expectOneStructuralLimitsReport('maxDepth', 'log-only');
    });

    // TODO
    // it('should reject queries exceeding cost limit', async () => {});

    it('should reject queries with too many aliases', async () => {
      const aliasesHeavyQuery = `
        query AliasesHeavyQuery {
          Collective(slug: "test") {
            ${Array(300)
              .fill(0)
              .map((_, i) => `field${i}: id`)
              .join('\n            ')}
          }
        }
      `;

      const response = await request(app).post('/graphql/v1').send({ query: aliasesHeavyQuery }).expect(400);

      expect(response.body.errors).to.exist;
      expect(response.body.errors[0].message).to.include('Aliases limit of 100 exceeded, found 300');
      expectOneStructuralLimitsReport('maxAliases', 'log-only');
    });

    it('should log queries exceeding token limit', async () => {
      // GraphQL Armor only logs these unless `GRAPHQL_REJECT_ON_MAX_COMPLEXITY` is set, and so do we in log-only mode
      const response = await request(app)
        .post('/graphql/v1')
        .send({ query: buildQueryWithManyTokens('Collective(slug: "test")') });

      expect(response.status).to.equal(200);
      expect(response.body.errors?.[0]?.message || '').to.not.include('Token limit');
      expectOneStructuralLimitsReport('maxTokens', 'log-only');
    });
  });

  describe('/graphql/v2', () => {
    it('should reject queries that are too deep', async () => {
      const deepQuery = `
        query DeepQuery {
          account(slug: "test") {
            childrenAccounts {
              nodes {
                ${buildDeepQuery('childrenAccounts.nodes', 10)}
              }
            }
          }
        }
      `;

      const response = await request(app).post('/graphql/v2').send({ query: deepQuery }).expect(400);

      expect(response.body.errors).to.exist;
      expect(response.body.errors[0].message).to.include('Query depth limit of 20 exceeded, found 24');
      expectOneStructuralLimitsReport('maxDepth', 'log-only');
    });

    // TODO
    // it('should reject queries exceeding cost limit', async () => {});

    it('should reject queries with too many aliases', async () => {
      const requestsWithManyAliases = `
        query RequestsWithManyAliases {
          account(slug: "test") {
            ${Array(300)
              .fill(0)
              .map((_, i) => `field${i}: id`)
              .join('\n            ')}
          }
        }
      `;

      const response = await request(app).post('/graphql/v2').send({ query: requestsWithManyAliases }).expect(400);

      expect(response.body.errors).to.exist;
      expect(response.body.errors[0].message).to.include('Aliases limit of 100 exceeded, found 300');
      expectOneStructuralLimitsReport('maxAliases', 'log-only');
    });

    it('should reject queries exceeding token limit', async () => {
      const paginationFields = `limit offset totalCount`;
      const baseAccountFields = `
        id
        name
        slug
        description
        longDescription
        imageUrl(height: 1000)
        backgroundImageUrl(height: 1000)
        legalName
        website
        twitterHandle
        githubHandle
        repositoryUrl
        socialLinks { type url }
        currency
        expensePolicy
        isVerified
        isIncognito
        createdAt
        updatedAt
        isArchived
        isFrozen
        isSuspended
        isActive
        isHost
        isAdmin
        settings
        categories
        stats { balance { valueInCents currency } }
        canHaveChangelogUpdates
        features { id }
        policies { EXPENSE_POLICIES { invoicePolicy receiptPolicy } }
        location { address country }
        emails
        tags
        supportedExpenseTypes
        transferwise { id availableCurrencies }
        payoutMethods { id type name data }
        paymentMethods { id type service }
        paymentMethodsWithPendingConfirmation { id type service }
        connectedAccounts { id service }
        oAuthApplications { ${paginationFields} nodes { id name } }
        virtualCards { ${paginationFields} nodes { id status } }
        virtualCardMerchants { ${paginationFields} nodes { id name } }
        activitySubscriptions { id channel }
        permissions { id }
        transactionReports { nodes { date } }
        transactions { ${paginationFields} nodes { id amount { valueInCents currency } } }
        orders { ${paginationFields} nodes { id amount { valueInCents currency } } }
        expenses { ${paginationFields} nodes { id amountV2 { valueInCents currency } } }
        conversations { ${paginationFields} nodes { id title } }
        conversationsTags { id tag }
        expensesTags { id tag }
        updates { ${paginationFields} nodes { id title } }
        paymentMethods { id type service }
        memberInvitations { id role }
        legalDocuments { id type }
      `;

      const nestedAccountFields = `
        ${baseAccountFields}
        members { ${paginationFields} nodes { account { ${baseAccountFields} } } }
        memberOf { ${paginationFields} nodes { account { ${baseAccountFields} } } }
        childrenAccounts { ${paginationFields} nodes { ${baseAccountFields} } }
        duplicatedFromAccount { ${baseAccountFields} }
        duplicatedAccounts { ${paginationFields} nodes { ${baseAccountFields} } }
      `;

      // The second (aliased) selection keeps the query above the token limit of 2,000
      const queryExceedingCostLimit = `
        query QueryExceedingCostLimit {
          accounts {
            ${paginationFields}
            nodes {
              ${nestedAccountFields}
            }
          }
          moreAccounts: accounts(offset: 10) {
            ${paginationFields}
            nodes {
              ${nestedAccountFields}
            }
          }
        }
      `;

      const response = await request(app).post('/graphql/v2').send({ query: queryExceedingCostLimit }).expect(200);

      // We're not yet throwing an error for this one
      expect(response.body.errors).to.not.exist;

      // But it's logged to Sentry, by GraphQL Armor (once per token above the limit) and by us (once).
      // This used to check for a `costLimit` report, which actually came from an earlier test.
      const reports = reportMessageToSentry.getCalls().map(call => call.args[0]);
      expect(reports).to.include('Query complexity is too high (maxTokens)');
      expectOneStructuralLimitsReport('maxTokens', 'log-only');
    });

    it('accepts queries between the old token limit (1,500) and the new one (2,000)', async () => {
      // The ExpensePage query of the frontend reached 1,572 tokens on 2026-12-18
      const query = buildQueryWithManyTokens('account(slug: "test")', 1600);
      const response = await request(app).post('/graphql/v2').send({ query }).expect(200);

      expect(response.body.errors?.[0]?.message || '').to.not.include('Token limit');
      const reports = reportMessageToSentry.getCalls().map(call => call.args[0]);
      expect(reports).to.not.include('Query complexity is too high (maxTokens)');
      expect(getStructuralLimitsReports()).to.have.length(0);
    });
  });

  describe('introspection', () => {
    it('ignores introspection queries for depth', async () => {
      const query = `{ __schema { types { fields { type { ${buildDeepQuery('ofType', 25, 'name')} } } } } }`;
      const response = await request(app).post('/graphql/v2').send({ query }).expect(200);
      expect(response.body.errors).to.not.exist;
      expect(getStructuralLimitsReports()).to.have.length(0);
    });
  });

  describe('rejection mode', () => {
    let rejectConfigStub: sinon.SinonStub;

    beforeEach(() => {
      rejectConfigStub = sinon.stub(config.graphql.structuralLimits, 'reject').value(true);
    });

    afterEach(() => {
      rejectConfigStub.restore();
    });

    const expectValidationError = (response: supertest.Response, message: string) => {
      const error = response.body.errors.find(
        (error: { message: string; extensions: { code: string } }) => error.message === message,
      );
      expect(error, `No error with message "${message}" in ${JSON.stringify(response.body.errors)}`).to.exist;
      expect(error.extensions.code).to.equal('GRAPHQL_VALIDATION_FAILED');
    };

    for (const [version, rootField] of [
      ['v1', 'Collective(slug: "test")'],
      ['v2', 'account(slug: "test")'],
    ]) {
      describe(`/graphql/${version}`, () => {
        it('should reject queries exceeding token limit with a 400', async () => {
          const response = await request(app)
            .post(`/graphql/${version}`)
            .send({ query: buildQueryWithManyTokens(rootField) })
            .expect(400);

          expect(response.body.errors).to.have.length(1);
          expectValidationError(response, 'Token limit of 2000 exceeded, found more than 2000.');
          expectOneStructuralLimitsReport('maxTokens', 'reject');
        });

        it('should reject queries with too many directives', async () => {
          const response = await request(app)
            .post(`/graphql/${version}`)
            .send({ query: buildQueryWithManyDirectives(rootField) })
            .expect(400);

          expectValidationError(response, 'Directives limit of 100 exceeded, found 150.');
          expectOneStructuralLimitsReport('maxDirectives', 'reject');
        });

        it('should reject queries with too many aliases', async () => {
          const query = `{ ${rootField} { ${Array(300)
            .fill(0)
            .map((_, i) => `field${i}: id`)
            .join(' ')} } }`;
          const response = await request(app).post(`/graphql/${version}`).send({ query }).expect(400);

          expectValidationError(response, 'Aliases limit of 100 exceeded, found 300.');
          expectOneStructuralLimitsReport('maxAliases', 'reject');
        });
      });
    }

    it('should not reject queries between the old token limit (1,500) and the new one (2,000)', async () => {
      const query = buildQueryWithManyTokens('account(slug: "test")', 1600);
      const response = await request(app).post('/graphql/v2').send({ query }).expect(200);

      expect(response.body.errors?.[0]?.message || '').to.not.include('Token limit');
      expect(getStructuralLimitsReports()).to.have.length(0);
    });

    it('should reject GET queries exceeding token limit', async () => {
      const query = buildQueryWithManyTokens('account(slug: "test")');
      // Spaces are sent as `+` rather than `%20`, to keep the URL below Node's maximum header size (16 KiB)
      const encodedQuery = encodeURIComponent(query).replace(/%20/g, '+');
      const response = await request(app).get(`/graphql/v2?query=${encodedQuery}`).expect(400);

      expectValidationError(response, 'Token limit of 2000 exceeded, found more than 2000.');
      expectOneStructuralLimitsReport('maxTokens', 'reject');
    });

    it('should reject queries that are too deep', async () => {
      const query = `{ account(slug: "test") { ${buildDeepQuery('childrenAccounts.nodes', 11)} } }`;
      const response = await request(app).post('/graphql/v2').send({ query }).expect(400);

      expectValidationError(response, 'Query depth limit of 20 exceeded, found 24.');
      expectOneStructuralLimitsReport('maxDepth', 'reject');
    });

    it('should reject queries that are too deep on GraphQL V1', async () => {
      const query = `{ Collective(slug: "test") { ${buildDeepQuery('parentCollective', 22)} } }`;
      const response = await request(app).post('/graphql/v1').send({ query }).expect(400);

      expectValidationError(response, 'Query depth limit of 20 exceeded, found 24.');
      expectOneStructuralLimitsReport('maxDepth', 'reject');
    });

    it('should report all exceeded limits in a single Sentry report', async () => {
      const query = `{ account(slug: "test") { ${buildDeepQuery('childrenAccounts.nodes', 11)} ${Array(150)
        .fill(0)
        .map((_, i) => `field${i}: id`)
        .join(' ')} } }`;
      const response = await request(app).post('/graphql/v2').send({ query }).expect(400);

      expectValidationError(response, 'Query depth limit of 20 exceeded, found 24.');
      expectValidationError(response, 'Aliases limit of 100 exceeded, found 150.');
      expectOneStructuralLimitsReport('maxDepth, maxAliases', 'reject');
    });

    it('should not reject queries within the limits', async () => {
      const response = await request(app).post('/graphql/v2').send({ query: '{ account(slug: "test") { id } }' });

      expect(response.status).to.equal(200);
      expect(getStructuralLimitsReports()).to.have.length(0);
    });
  });
});

describe('GraphQL server options (opencollective/opencollective#9086)', () => {
  let app;

  before(async () => {
    app = await startTestServer();
  });

  after(async () => {
    await stopTestServer();
  });

  const post = (path: string) => supertest(app).post(path).query({ api_key: config.keys.opencollective.apiKey }); // eslint-disable-line camelcase

  for (const [version, query] of [
    ['v1', '{ Collective(slug: "this-account-does-not-exist-9086") { id } }'],
    ['v2', '{ account(slug: "this-account-does-not-exist-9086", throwIfMissing: true) { id } }'],
  ]) {
    it(`does not include stack traces in error responses on /graphql/${version}`, async () => {
      const response = await post(`/graphql/${version}`).send({ query });
      expect(response.body.errors).to.not.be.empty;
      expect(JSON.stringify(response.body)).to.not.include('stacktrace');
    });

    it(`rejects batched requests on /graphql/${version}`, async () => {
      const response = await post(`/graphql/${version}`).send([
        { query: '{ __typename }' },
        { query: '{ __typename }' },
      ]);
      expect(response.status).to.equal(400);
      expect(response.text).to.include('Operation batching disabled');
    });
  }
});

describe('GraphQL query cost (opencollective/opencollective#9081)', () => {
  let app: Express,
    sandbox: SinonSandbox,
    reportMessageToSentry: SinonStub,
    reportErrorToSentry: SinonStub,
    recordGraphQLQueryCost: SinonStub;

  // Cost: 10 (paginated field) + 1 (nodes) + 50 (limit) x 1 (id) = 61
  const v2Query = 'query CostlyAccounts { accounts(limit: 50) { nodes { id } } }';
  // Cost: 1 (Collective) + 1 (id) + 1 (slug)
  const v1Query = 'query CostlyCollective { Collective(slug: "test") { id slug } }';

  // The internal API key bypasses the per-IP rate limit (10/min), which later test files would hit otherwise
  const post = (path: string) => supertest(app).post(path).query({ api_key: config.keys.opencollective.apiKey }); // eslint-disable-line camelcase

  const getCostReports = () =>
    reportMessageToSentry.getCalls().filter(call => call.args[0] === 'GraphQL query cost exceeded');

  before(async () => {
    app = await startTestServer();
  });

  after(async () => {
    await stopTestServer();
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    reportMessageToSentry = sandbox.stub(SentryLib, 'reportMessageToSentry');
    reportErrorToSentry = sandbox.stub(SentryLib, 'reportErrorToSentry');
    recordGraphQLQueryCost = sandbox.stub(SentryMetricsLib, 'recordGraphQLQueryCost');
    sandbox.stub(config.graphql.cost, 'max').value(50);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('defaults to log-only mode', () => {
    sandbox.restore();
    expect(config.graphql.cost.reject).to.be.false;
    expect(config.graphql.cost.max).to.equal(50_000_000);
  });

  describe('log-only mode', () => {
    it('returns the data and reports once to Sentry when over the maximum', async () => {
      const response = await post('/graphql/v2')
        .set('oc-application', 'test-client')
        .send({ query: v2Query })
        .expect(200);

      expect(response.body.errors).to.not.exist;
      expect(response.body.data.accounts.nodes).to.be.an('array');

      const reports = getCostReports();
      expect(reports).to.have.length(1);
      const { tags, extra, transactionName } = reports[0].args[1];
      expect(tags).to.deep.equal({ mode: 'log-only', client: 'test-client', apiVersion: 'v2' });
      expect(transactionName).to.equal('GraphQL query cost exceeded: CostlyAccounts');
      expect(extra).to.deep.include({ operationName: 'CostlyAccounts', operationType: 'query', cost: 61, max: 50 });
      expect(extra.fields).to.deep.equal([{ responseKey: 'accounts', fieldName: 'accounts', cost: 61 }]);
      expect(extra.client).to.deep.include({ id: 'test-client', application: 'test-client' });

      expect(recordGraphQLQueryCost).to.have.been.calledOnceWith({
        cost: 61,
        apiVersion: 'v2',
        operationName: 'CostlyAccounts',
        operationType: 'query',
        client: 'test-client',
        overMax: true,
      });
    });

    it('records the cost without reporting when under the maximum', async () => {
      sandbox.stub(config.graphql.cost, 'max').value(61);
      const response = await post('/graphql/v2').send({ query: v2Query }).expect(200);

      expect(response.body.errors).to.not.exist;
      expect(getCostReports()).to.have.length(0);
      expect(recordGraphQLQueryCost).to.have.been.calledOnceWith(
        sinon.match({ cost: 61, operationName: 'CostlyAccounts', client: 'unknown', overMax: false }),
      );
    });

    it('runs on GraphQL V1', async () => {
      sandbox.stub(config.graphql.cost, 'max').value(1);
      await post('/graphql/v1').send({ query: v1Query }).expect(200);

      expect(getCostReports()).to.have.length(1);
      expect(recordGraphQLQueryCost).to.have.been.calledOnceWith(
        sinon.match({ cost: 3, apiVersion: 'v1', operationName: 'CostlyCollective', overMax: true }),
      );
    });

    it('does not break the request when the analyzer throws', async () => {
      sandbox.stub(config.graphql.cost, 'reject').value(true);
      sandbox.stub(QueryCostLib, 'getQueryCost').throws(new Error('Analyzer crashed'));
      const response = await post('/graphql/v2').send({ query: v2Query }).expect(200);

      expect(response.body.errors).to.not.exist;
      expect(response.body.data.accounts.nodes).to.be.an('array');
      expect(reportErrorToSentry).to.have.been.calledOnce;
      expect(reportErrorToSentry.firstCall.args[0].message).to.equal('Analyzer crashed');
      expect(getCostReports()).to.have.length(0);
    });

    it('reports the cost functions that failed, without breaking the request (opencollective/opencollective#9088)', async () => {
      sandbox.stub(config.graphql.cost, 'reject').value(true);
      sandbox.stub(config.graphql.cost, 'max').value(1000);
      const costFunctionErrors = [
        { coordinate: 'Query.accounts', responseKey: 'accounts', property: 'weight' as const, message: 'Threw: Oops' },
      ];
      sandbox.stub(QueryCostLib, 'getQueryCost').returns({
        cost: 61,
        operationName: 'CostlyAccounts',
        operationType: 'query',
        fields: [],
        visitedNodes: 3,
        limitViolations: [],
        costFunctionErrors,
      });
      const response = await post('/graphql/v2').send({ query: v2Query }).expect(200);

      expect(response.body.errors).to.not.exist;
      const reports = reportMessageToSentry
        .getCalls()
        .filter(call => call.args[0].startsWith('GraphQL cost function failed'));
      expect(reports).to.have.length(1);
      expect(reports[0].args[0]).to.equal('GraphQL cost function failed: Query.accounts');
      expect(reports[0].args[1]).to.deep.include({ severity: 'error' });
      expect(reports[0].args[1].extra).to.deep.equal({ operationName: 'CostlyAccounts', costFunctionErrors });
      expect(getCostReports()).to.have.length(0);
      expect(recordGraphQLQueryCost).to.have.been.calledOnceWith(sinon.match({ cost: 61, overMax: false }));
    });

    it('does not break the request when the analysis fails', async () => {
      sandbox.stub(config.graphql.cost, 'reject').value(true);
      sandbox.stub(QueryCostLib, 'getQueryCost').returns({
        cost: Infinity,
        operationName: null,
        operationType: null,
        fields: [],
        visitedNodes: 0,
        error: 'Oops',
      } as unknown as ReturnType<typeof QueryCostLib.getQueryCost>);
      const response = await post('/graphql/v2').send({ query: v2Query }).expect(200);

      expect(response.body.errors).to.not.exist;
      expect(reportErrorToSentry).to.have.been.calledOnce;
      expect(reportErrorToSentry.firstCall.args[0].message).to.equal('GraphQL query cost analysis failed: Oops');
      expect(getCostReports()).to.have.length(0);
      expect(recordGraphQLQueryCost).to.not.have.been.called;
    });
  });

  describe('rejection mode', () => {
    beforeEach(() => {
      sandbox.stub(config.graphql.cost, 'reject').value(true);
    });

    it('rejects with a 400 stating the cost and the maximum', async () => {
      const response = await post('/graphql/v2').send({ query: v2Query }).expect(400);

      expect(response.body.data).to.not.exist;
      expect(response.body.errors).to.have.length(1);
      expect(response.body.errors[0].message).to.equal('Query cost of 61 exceeds the maximum of 50.');
      expect(response.body.errors[0].extensions).to.deep.include({
        code: 'GRAPHQL_VALIDATION_FAILED',
        cost: 61,
        maxCost: 50,
      });

      const reports = getCostReports();
      expect(reports).to.have.length(1);
      expect(reports[0].args[1].tags.mode).to.equal('reject');
    });

    it('rejects on GraphQL V1', async () => {
      sandbox.stub(config.graphql.cost, 'max').value(1);
      const response = await post('/graphql/v1').send({ query: v1Query }).expect(400);
      expect(response.body.errors[0].message).to.equal('Query cost of 3 exceeds the maximum of 1.');
    });

    it('rejects nested limits multiplying above the default maximum', async () => {
      sandbox.stub(config.graphql.cost, 'max').value(50_000_000);
      const nested = buildDeepQuery('childrenAccounts.nodes', 8);
      const query = `query DeeplyNested { accounts(limit: 1000) { nodes { ${nested} } } }`;
      const response = await post('/graphql/v2').send({ query }).expect(400);
      expect(response.body.errors[0].message).to.match(/^Query cost of \d+ exceeds the maximum of 50000000\.$/);
    });

    it('accepts queries under the maximum', async () => {
      sandbox.stub(config.graphql.cost, 'max').value(61);
      const response = await post('/graphql/v2').send({ query: v2Query }).expect(200);

      expect(response.body.errors).to.not.exist;
      expect(getCostReports()).to.have.length(0);
    });
  });
});

describe('GraphQL max limit (opencollective/opencollective#9087)', () => {
  let app: Express, sandbox: SinonSandbox, reportMessageToSentry: SinonStub, rootUser: User, user: User;

  const rootQuery = 'query BigPage { accounts(limit: 1001) { totalCount } }';
  const nestedQuery =
    'query NestedPage($limit: Int!) { accounts(limit: 1) { nodes { transactions(limit: $limit) { totalCount } } } }';

  // The internal API key bypasses the per-IP rate limit (10/min), which later test files would hit otherwise
  const post = (path: string) => supertest(app).post(path).query({ api_key: config.keys.opencollective.apiKey }); // eslint-disable-line camelcase

  const getLimitReports = () =>
    reportMessageToSentry.getCalls().filter(call => call.args[0] === 'GraphQL limit exceeded');

  before(async () => {
    await resetTestDB();
    app = await startTestServer();
    user = await fakeUser();
    rootUser = await fakeUser({ data: { isRoot: true } });
    const platform = await fakeOrganization({ id: PlatformConstants.PlatformCollectiveId, name: 'Platform' });
    await platform.addUserWithRole(rootUser, 'ADMIN');
  });

  after(async () => {
    await stopTestServer();
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    reportMessageToSentry = sandbox.stub(SentryLib, 'reportMessageToSentry');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('defaults to log-only mode', () => {
    expect(config.graphql.cost.maxLimit.reject).to.be.false;
  });

  describe('log-only mode', () => {
    it('returns the data and reports once to Sentry, naming the field', async () => {
      const response = await post('/graphql/v2')
        .set('oc-application', 'test-client')
        .send({ query: rootQuery })
        .expect(200);

      expect(response.body.errors).to.not.exist;
      expect(response.body.data.accounts.totalCount).to.be.a('number');

      const reports = getLimitReports();
      expect(reports).to.have.length(1);
      const { tags, extra, transactionName } = reports[0].args[1];
      expect(tags).to.deep.equal({ mode: 'log-only', client: 'test-client', apiVersion: 'v2' });
      expect(transactionName).to.equal('GraphQL limit exceeded: BigPage');
      expect(extra).to.deep.include({ operationName: 'BigPage', operationType: 'query' });
      expect(extra.limitViolations).to.deep.equal([
        { coordinate: 'Query.accounts', responseKey: 'accounts', limit: 1001, maxLimit: 1000, source: 'literal' },
      ]);
    });

    it('reports nested limits passed as variables', async () => {
      await post('/graphql/v2')
        .send({ query: nestedQuery, variables: { limit: 10_001 } })
        .expect(200);

      const reports = getLimitReports();
      expect(reports).to.have.length(1);
      expect(reports[0].args[1].extra.limitViolations).to.deep.equal([
        {
          coordinate: 'Account.transactions',
          responseKey: 'transactions',
          limit: 10_001,
          maxLimit: 10_000,
          source: 'variable',
        },
      ]);
    });

    it('does not report limits up to the maximum of the field', async () => {
      const response = await post('/graphql/v2')
        .send({ query: nestedQuery, variables: { limit: 10_000 } })
        .expect(200);

      expect(response.body.errors).to.not.exist;
      expect(getLimitReports()).to.have.length(0);
    });
  });

  describe('rejection mode', () => {
    beforeEach(() => {
      sandbox.stub(config.graphql.cost.maxLimit, 'reject').value(true);
    });

    it('rejects with a 400 naming the field and its maximum', async () => {
      const response = await post('/graphql/v2').send({ query: rootQuery }).expect(400);

      expect(response.body.data).to.not.exist;
      expect(response.body.errors).to.have.length(1);
      expect(response.body.errors[0].message).to.equal(
        'The limit of 1001 on "Query.accounts" exceeds its maximum of 1000, please adjust the limit.',
      );
      expect(response.body.errors[0].extensions).to.deep.include({
        code: 'GRAPHQL_VALIDATION_FAILED',
        limitViolations: [{ coordinate: 'Query.accounts', limit: 1001, maxLimit: 1000 }],
      });

      const reports = getLimitReports();
      expect(reports).to.have.length(1);
      expect(reports[0].args[1].tags.mode).to.equal('reject');
    });

    it('rejects nested limits passed as variables', async () => {
      const response = await post('/graphql/v2')
        .send({ query: nestedQuery, variables: { limit: 10_001 } })
        .expect(400);

      expect(response.body.errors[0].message).to.equal(
        'The limit of 10001 on "Account.transactions" exceeds its maximum of 10000, please adjust the limit.',
      );
    });

    it('accepts limits up to the maximum of the field', async () => {
      const response = await post('/graphql/v2')
        .send({ query: nestedQuery, variables: { limit: 10_000 } })
        .expect(200);

      expect(response.body.errors).to.not.exist;
    });

    it('does not depend on the cost rejection setting', async () => {
      expect(config.graphql.cost.reject).to.be.false;
      await post('/graphql/v2').send({ query: rootQuery }).expect(400);
    });

    it('rejects authenticated users', async () => {
      await post('/graphql/v2').set('Authorization', `Bearer ${user.jwt()}`).send({ query: rootQuery }).expect(400);
    });

    it('exempts root users', async () => {
      const response = await post('/graphql/v2')
        .set('Authorization', `Bearer ${rootUser.jwt()}`)
        .send({ query: rootQuery })
        .expect(200);

      expect(response.body.errors).to.not.exist;
      expect(getLimitReports()).to.have.length(0);
    });

    it('does not check GraphQL V1', async () => {
      // Fails in the resolver (unknown account), after the checks
      await post('/graphql/v1')
        .send({ query: '{ Collective(slug: "does-not-exist") { members(limit: 2000) { id } } }' })
        .expect(200);
      expect(getLimitReports()).to.have.length(0);
    });
  });
});

describe('GraphQL CSRF prevention', () => {
  const query = '{ __typename }';
  // So that the requests don't consume the anonymous rate limit of the test IP
  const internalApiKey = { ['api_key']: config.keys.opencollective.apiKey };
  let app: Express;

  before(async () => {
    await resetTestDB();
    app = await startTestServer();
  });

  after(async () => {
    await stopTestServer();
  });

  const get = (path: string) =>
    supertest(app)
      .get(path)
      .query({ query, ...internalApiKey });

  for (const path of ['/graphql', '/graphql/v2']) {
    it(`accepts a plain GET query on ${path}`, async () => {
      const response = await get(path).expect(200);
      expect(response.body.data.__typename).to.equal('Query');
    });
  }

  it('does not accept mutations with GET', async () => {
    await get('/graphql/v2').query({ query: 'mutation { __typename }' }).expect(405);
  });

  it('answers JSON to a plain GET query from a browser', async () => {
    const response = await get('/graphql/v2')
      .set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8')
      .expect(200)
      .expect('Content-Type', /application\/json/);
    expect(response.body.data.__typename).to.equal('Query');
  });

  for (const path of ['/graphql', '/graphql/v2']) {
    for (const cookie of [
      'accessTokenPayload=a.b; accessTokenSignature=c',
      'accessTokenPayload=a.b',
      'accessTokenSignature=c',
    ]) {
      it(`blocks a plain GET query on ${path} with session cookies (${cookie})`, async () => {
        const response = await get(path).set('Cookie', cookie).expect(400);
        expect(response.body.errors[0].message).to.include('Cross-Site Request Forgery');
      });
    }
  }

  for (const header of ['apollo-require-preflight', 'x-apollo-operation-name']) {
    it(`accepts a GET query with session cookies and the ${header} header`, async () => {
      await get('/graphql/v2')
        .set('Cookie', 'accessTokenPayload=a.b; accessTokenSignature=c')
        .set(header, 'x')
        .expect(200);
    });
  }

  it('still blocks POST requests that browsers send without a preflight', async () => {
    const response = await supertest(app)
      .post('/graphql/v2')
      .query(internalApiKey)
      .type('form')
      .send({ query })
      .expect(400);
    expect(response.body.errors[0].message).to.include('Cross-Site Request Forgery');
  });

  it('still blocks plain GET queries on v1', async () => {
    await get('/graphql/v1').expect(400);
  });

  it('serves a robots.txt that allows GraphQL v2 but not v1', async () => {
    const response = await supertest(app).get('/robots.txt').expect(200);
    expect(response.type).to.equal('text/plain');
    expect(response.text).to.include('Allow: /graphql\nDisallow: /graphql/v1\nDisallow: /\n');
  });
});
