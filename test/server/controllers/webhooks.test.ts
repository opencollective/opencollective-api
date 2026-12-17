import { expect } from 'chai';
import type express from 'express';
import { createSandbox } from 'sinon';

import { stripeWebhook } from '../../../server/controllers/webhooks';
import * as SentryLib from '../../../server/lib/sentry';
import { OrderLockedError } from '../../../server/models/Order';
import paymentProviders from '../../../server/paymentProviders';

describe('server/controllers/webhooks', () => {
  describe('stripeWebhook', () => {
    const sandbox = createSandbox();
    afterEach(() => sandbox.restore());

    const callWebhook = async () => {
      const req = { body: { id: 'evt_test', type: 'charge.dispute.closed' } } as express.Request;
      const res = { sendStatus: sandbox.stub() };
      const next = sandbox.stub();
      await stripeWebhook(req, res as unknown as express.Response, next);
      return { res, next };
    };

    it('asks Stripe to deliver the event again when the order is being processed elsewhere', async () => {
      sandbox.stub(paymentProviders.stripe, 'webhook').rejects(new OrderLockedError());
      const reportError = sandbox.stub(SentryLib, 'reportErrorToSentry');

      const { res, next } = await callWebhook();

      expect(res.sendStatus.calledOnceWith(409)).to.be.true;
      expect(next.called).to.be.false;
      expect(reportError.called).to.be.false;
    });

    it('reports other errors', async () => {
      const error = new Error('Something went wrong');
      sandbox.stub(paymentProviders.stripe, 'webhook').rejects(error);
      const reportError = sandbox.stub(SentryLib, 'reportErrorToSentry');

      const { res, next } = await callWebhook();

      expect(res.sendStatus.called).to.be.false;
      expect(next.calledOnceWith(error)).to.be.true;
      expect(reportError.calledOnce).to.be.true;
    });
  });
});
