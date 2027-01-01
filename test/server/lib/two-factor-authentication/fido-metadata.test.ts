import { expect } from 'chai';
import sinon from 'sinon';

import logger from '../../../../server/lib/logger';
import * as sentryLib from '../../../../server/lib/sentry';
import { updateCachedFidoMetadata } from '../../../../server/lib/two-factor-authentication/fido-metadata';

describe('server/lib/two-factor-authentication/fido-metadata', () => {
  let sandbox: sinon.SinonSandbox;
  let clock: sinon.SinonFakeTimers;
  let testIndex = 0;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // Far enough in the future for the cached metadata to be due for an update, and for any backoff set by
    // an earlier test (or by the server startup) to be over. The server startup may have downloaded the live
    // metadata, whose `nextUpdate` is usually the 1st of next month: up to a month away, so 30 days is not enough.
    const oneDay = 24 * 60 * 60 * 1000;
    clock = sinon.useFakeTimers({ now: Date.now() + (365 + testIndex++) * oneDay, toFake: ['Date'] });
  });

  afterEach(() => {
    clock.restore();
    sandbox.restore();
  });

  describe('updateCachedFidoMetadata', () => {
    it('warns instead of reporting when the download is refused, and backs off before retrying', async () => {
      const fetchStub = sandbox
        .stub(global, 'fetch')
        .callsFake(async () => new Response('', { status: 429, statusText: 'Too Many Requests' }));
      const reportErrorToSentry = sandbox.stub(sentryLib, 'reportErrorToSentry');
      const warn = sandbox.stub(logger, 'warn');

      await updateCachedFidoMetadata();
      expect(fetchStub).to.have.been.calledOnce;
      expect(warn).to.have.been.calledWithMatch('Failed to download FIDO metadata: 429 Too Many Requests');
      expect(reportErrorToSentry).to.not.have.been.called;

      // Within the backoff window: no new download
      await updateCachedFidoMetadata();
      expect(fetchStub).to.have.been.calledOnce;

      // After the backoff window: tries again
      clock.tick(60 * 60 * 1000 + 1);
      await updateCachedFidoMetadata();
      expect(fetchStub).to.have.been.calledTwice;
    });

    it('warns instead of reporting when the server cannot be reached', async () => {
      sandbox.stub(global, 'fetch').rejects(new TypeError('fetch failed'));
      const reportErrorToSentry = sandbox.stub(sentryLib, 'reportErrorToSentry');
      const warn = sandbox.stub(logger, 'warn');

      await updateCachedFidoMetadata();
      expect(warn).to.have.been.calledWithMatch('Failed to download FIDO metadata: fetch failed');
      expect(reportErrorToSentry).to.not.have.been.called;
    });

    it('warns instead of reporting when reading the body fails, like a timeout mid-download', async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new Error('The operation was aborted due to timeout'));
        },
      });
      sandbox.stub(global, 'fetch').callsFake(async () => new Response(body, { status: 200 }));
      const reportErrorToSentry = sandbox.stub(sentryLib, 'reportErrorToSentry');
      const warn = sandbox.stub(logger, 'warn');

      await updateCachedFidoMetadata();
      expect(warn).to.have.been.calledWithMatch('Failed to download FIDO metadata: The operation was aborted');
      expect(reportErrorToSentry).to.not.have.been.called;
    });

    it('still reports unexpected errors, like an invalid metadata payload', async () => {
      sandbox.stub(global, 'fetch').callsFake(async () => new Response('not a JWT', { status: 200 }));
      const reportErrorToSentry = sandbox.stub(sentryLib, 'reportErrorToSentry');

      await updateCachedFidoMetadata();
      expect(reportErrorToSentry).to.have.been.calledOnce;
    });
  });
});
