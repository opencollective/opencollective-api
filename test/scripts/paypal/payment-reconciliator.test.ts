import { expect } from 'chai';
import { Command } from 'commander';
import { createSandbox } from 'sinon';

import { findMissingPaypalTransactions } from '../../../scripts/paypal/payment-reconciliator';
import * as PaypalApi from '../../../server/paymentProviders/paypal/api';
import { fakeHost } from '../../test-helpers/fake-data';
import { resetTestDB, seedDefaultVendors } from '../../utils';

const commandWithOptions = (options: Record<string, unknown>) =>
  ({ optsWithGlobals: () => options }) as unknown as Command;

describe('scripts/paypal/payment-reconciliator', () => {
  const sandbox = createSandbox();

  beforeEach(async () => {
    await resetTestDB();
    await seedDefaultVendors();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('transactions', () => {
    it('checks every page of the PayPal report', async () => {
      const host = await fakeHost({ currency: 'USD' });
      const stub = sandbox
        .stub(PaypalApi, 'paypalRequest')
        // eslint-disable-next-line camelcase
        .resolves({ total_pages: 3, transaction_details: [] });

      await findMissingPaypalTransactions(null, commandWithOptions({ hosts: [host.slug] }));

      const pages = stub.getCalls().map(call => new URLSearchParams(call.args[0].split('?')[1]).get('page'));
      expect(pages).to.deep.eq(['1', '2', '3']);
    });
  });
});
