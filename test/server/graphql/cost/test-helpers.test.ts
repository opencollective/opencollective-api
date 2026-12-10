import { expect } from 'chai';
import config from 'config';
import { afterEach, beforeEach, describe, it } from 'mocha';
import sinon from 'sinon';

import { graphqlQuery, graphqlQueryV2 } from '../../../utils';

/** The cost check of the GraphQL test helpers, see opencollective/opencollective#9086 */
describe('server/graphql/cost test helpers', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('fails on a V2 query above the maximum cost, naming the operation', async () => {
    // Cost: 10 (paginated field) + 1 (nodes) + 50 (limit) x 1 (id) = 61
    sandbox.stub(config.graphql.cost, 'max').value(60);
    const query = 'query CostlyAccounts($limit: Int) { accounts(limit: $limit) { nodes { id } } }';
    await expect(graphqlQueryV2(query, { limit: 50 })).to.be.rejectedWith(
      'Query cost of 61 (CostlyAccounts) exceeds the maximum of 60.',
    );
  });

  it('fails on a V1 query above the maximum cost', async () => {
    sandbox.stub(config.graphql.cost, 'max').value(1);
    await expect(graphqlQuery('{ Collective(slug: "test") { id slug } }')).to.be.rejectedWith(
      /^Query cost of \d+ \(anonymous operation\) exceeds the maximum of 1\./,
    );
  });

  it('runs queries at the maximum cost', async () => {
    sandbox.stub(config.graphql.cost, 'max').value(61);
    const query = 'query CostlyAccounts($limit: Int) { accounts(limit: $limit) { nodes { id } } }';
    const result = await graphqlQueryV2(query, { limit: 50 });
    expect(result.errors).to.not.exist;
  });

  it('leaves syntax errors to the execution', async () => {
    sandbox.stub(config.graphql.cost, 'max').value(1);
    const result = await graphqlQueryV2('{ accounts {');
    expect(result.errors[0].message).to.include('Syntax Error');
  });
});
