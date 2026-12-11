import { expect } from 'chai';
import config from 'config';
import { afterEach, beforeEach, describe, it } from 'mocha';
import sinon from 'sinon';

import { structuralLimitsTokenMiddleware } from '../../../../server/graphql/protection/structural-limits-plugin';
import * as SentryLib from '../../../../server/lib/sentry';

/** A valid query with more than 1,500 tokens */
const QUERY_WITH_MANY_TOKENS = `query QueryWithManyTokens { account(slug: "test") { members(role: [${Array(1600)
  .fill('ADMIN')
  .join(' ')}]) { totalCount } } }`;

describe('server/graphql/protection/structural-limits-plugin', () => {
  describe('structuralLimitsTokenMiddleware', () => {
    let sandbox: sinon.SinonSandbox;
    let reportMessageToSentry: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      reportMessageToSentry = sandbox.stub(SentryLib, 'reportMessageToSentry');
    });

    afterEach(() => {
      sandbox.restore();
    });

    const runMiddleware = (req: Record<string, unknown>) => {
      const res = { status: sandbox.stub(), json: sandbox.stub() };
      res.status.returns(res);
      const next = sandbox.stub();
      structuralLimitsTokenMiddleware(req as never, res as never, next);
      return { res, next };
    };

    // GraphQL Armor rejects these queries before Apollo reaches the hooks of our plugin, so the middleware is the
    // only place where they get reported (opencollective/opencollective#9086)
    it('reports queries exceeding the token limit in log-only mode, and lets them through', () => {
      sandbox.stub(config.graphql.structuralLimits, 'reject').value(false);
      const { res, next } = runMiddleware({
        method: 'POST',
        body: { query: QUERY_WITH_MANY_TOKENS, operationName: 'QueryWithManyTokens' },
      });

      expect(next.calledOnce).to.be.true;
      expect(res.status.called).to.be.false;
      expect(reportMessageToSentry.calledOnce).to.be.true;
      const [message, params] = reportMessageToSentry.firstCall.args;
      expect(message).to.equal('GraphQL structural limits exceeded (maxTokens)');
      expect(params.tags).to.deep.equal({ mode: 'log-only' });
      expect(params.extra.operationName).to.equal('QueryWithManyTokens');
    });

    it('reports and rejects queries exceeding the token limit in rejection mode', () => {
      sandbox.stub(config.graphql.structuralLimits, 'reject').value(true);
      const { res, next } = runMiddleware({ method: 'GET', query: { query: QUERY_WITH_MANY_TOKENS } });

      expect(next.called).to.be.false;
      expect(res.status.calledOnceWith(400)).to.be.true;
      expect(res.json.firstCall.args[0].errors[0].extensions).to.deep.equal({
        code: 'GRAPHQL_VALIDATION_FAILED',
        limit: 'maxTokens',
      });
      expect(reportMessageToSentry.calledOnce).to.be.true;
      expect(reportMessageToSentry.firstCall.args[1].tags).to.deep.equal({ mode: 'reject' });
    });

    it('does not report queries within the limit', () => {
      const { next } = runMiddleware({ method: 'POST', body: { query: '{ account(slug: "test") { id } }' } });
      expect(next.calledOnce).to.be.true;
      expect(reportMessageToSentry.called).to.be.false;
    });

    it('ignores requests without a query', () => {
      const { next } = runMiddleware({ method: 'POST', body: {} });
      expect(next.calledOnce).to.be.true;
      expect(reportMessageToSentry.called).to.be.false;
    });
  });
});
