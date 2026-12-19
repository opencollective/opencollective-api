import { expect } from 'chai';
import { DatabaseError } from 'sequelize';
import sinon from 'sinon';

import { DATABASE_ERROR_PUBLIC_MESSAGE } from '../../../server/lib/database-errors';
import errors from '../../../server/lib/errors';
import * as SentryLib from '../../../server/lib/sentry';
import errorHandler from '../../../server/middleware/error-handler';
import { sequelize } from '../../../server/models';

const callErrorHandler = (err: Error, req = {}) => {
  const res = { headersSent: false, header: sinon.stub(), status: sinon.stub(), send: sinon.stub() };
  res.status.returns(res);
  errorHandler(err, req as never, res as never, sinon.stub<unknown[], void>());
  return { status: res.status.firstCall.args[0], body: JSON.parse(JSON.stringify(res.send.firstCall.args[0])) };
};

describe('server/middleware/error-handler', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('does not leak database errors (message, SQL, parameters)', async () => {
    const dbError = await sequelize.query('SELECT * FROM "Orders" WHERE id = 99999999999::integer').catch(e => e);
    expect(dbError).to.be.instanceOf(DatabaseError);

    const { status, body } = callErrorHandler(dbError);
    expect(status).to.eq(500);
    expect(body.error.message).to.eq(DATABASE_ERROR_PUBLIC_MESSAGE);
    expect(JSON.stringify(body)).to.not.include('out of range');
    expect(JSON.stringify(body)).to.not.include('Orders');
  });

  it('returns other errors as-is', () => {
    const { status, body } = callErrorHandler(new errors.BadRequest('Invalid amount'));
    expect(status).to.eq(400);
    expect(body.error.message).to.eq('Invalid amount');
  });

  describe('Sentry reporting', () => {
    // Shape of the errors thrown by `raw-body` (via `http-errors`) in `express.json` / `express.urlencoded`
    const makeBodyParserError = (message: string, type: string) =>
      Object.assign(new Error(message), { name: 'BadRequestError', status: 400, statusCode: 400, expose: true, type });

    it('does not report requests aborted by the client', () => {
      const reportErrorToSentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
      const req = { method: 'POST', originalUrl: '/graphql/v2' };
      const { status } = callErrorHandler(makeBodyParserError('request aborted', 'request.aborted'), req);
      expect(status).to.eq(400);
      expect(reportErrorToSentryStub).to.not.have.been.called;
    });

    it('does not report known errors', () => {
      const reportErrorToSentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
      const { status } = callErrorHandler(new errors.Unauthorized('Invalid Personal Token (Api Key)'));
      expect(status).to.eq(401);
      expect(reportErrorToSentryStub).to.not.have.been.called;
    });

    it('reports unknown errors when the response was already sent, but not known ones', () => {
      const reportErrorToSentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
      const res = { headersSent: true };
      const next = sinon.stub();
      errorHandler(new errors.NotFound('Not found'), {} as never, res as never, next);
      expect(reportErrorToSentryStub).to.not.have.been.called;
      const unknownError = new Error('Something broke');
      errorHandler(unknownError, {} as never, res as never, next);
      expect(reportErrorToSentryStub).to.have.been.calledOnce;
      expect(next).to.have.been.calledTwice;
      expect(next.secondCall.args[0]).to.eq(unknownError);
    });

    it('still reports other unknown errors', () => {
      const reportErrorToSentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
      const { status } = callErrorHandler(new Error('Something broke'));
      expect(status).to.eq(500);
      expect(reportErrorToSentryStub).to.have.been.calledOnce;
    });

    it('does not report malformed JSON bodies, and returns a 400', () => {
      const reportErrorToSentryStub = sandbox.stub(SentryLib, 'reportErrorToSentry');
      const req = { method: 'POST', originalUrl: '/graphql/v2' };
      const parseError = makeBodyParserError(
        `Unexpected token '@', "@/tmp/file.json" is not valid JSON`,
        'entity.parse.failed',
      );
      const { status } = callErrorHandler(parseError, req);
      expect(status).to.eq(400);
      expect(reportErrorToSentryStub).to.not.have.been.called;
    });
  });
});
