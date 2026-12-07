import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox, SinonSandbox } from 'sinon';

import transferwise from '../../../../../server/paymentProviders/transferwise';
import { fakeActiveHost, fakeConnectedAccount, fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const transferWiseQuery = gql`
  query Host($slug: String!) {
    host(slug: $slug) {
      id
      transferwise {
        id
        balances {
          valueInCents
          currency
        }
      }
    }
  }
`;

describe('server/graphql/v2/object/TransferWise', () => {
  let sandbox: SinonSandbox;

  before(resetTestDB);
  beforeEach(() => {
    sandbox = createSandbox();
  });
  afterEach(() => {
    sandbox.restore();
  });

  const setupHostWithWise = async () => {
    const admin = await fakeUser();
    const host = await fakeActiveHost({ admin });
    await fakeConnectedAccount({ CollectiveId: host.id, service: 'transferwise' });
    return { host, admin };
  };

  describe('balances', () => {
    it('returns null for unauthenticated users', async () => {
      const { host } = await setupHostWithWise();
      const getAccountBalances = sandbox
        .stub(transferwise, 'getAccountBalances')
        .resolves([{ currency: 'USD', amount: { value: 100, currency: 'USD' } }] as any);

      const result = await graphqlQueryV2(transferWiseQuery, { slug: host.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.host.transferwise.balances).to.be.null;
      expect(getAccountBalances.called).to.be.false;
    });

    it('returns null for users who are not admins of the host', async () => {
      const { host } = await setupHostWithWise();
      const outsider = await fakeUser();
      const getAccountBalances = sandbox
        .stub(transferwise, 'getAccountBalances')
        .resolves([{ currency: 'USD', amount: { value: 100, currency: 'USD' } }] as any);

      const result = await graphqlQueryV2(transferWiseQuery, { slug: host.slug }, outsider);
      expect(result.errors).to.not.exist;
      expect(result.data.host.transferwise.balances).to.be.null;
      expect(getAccountBalances.called).to.be.false;
    });

    it('returns the balances for host admins', async () => {
      const { host, admin } = await setupHostWithWise();
      sandbox.stub(transferwise, 'getAccountBalances').resolves([
        { currency: 'USD', amount: { value: 100, currency: 'USD' } },
        { currency: 'EUR', amount: { value: 42.5, currency: 'EUR' } },
      ] as any);

      const result = await graphqlQueryV2(transferWiseQuery, { slug: host.slug }, admin);
      expect(result.errors).to.not.exist;
      expect(result.data.host.transferwise.balances).to.eql([
        { valueInCents: 10000, currency: 'USD' },
        { valueInCents: 4250, currency: 'EUR' },
      ]);
    });
  });

  describe('Account.transferwise', () => {
    const hasWiseQuery = gql`
      query HostWise($slug: String!) {
        host(slug: $slug) {
          id
          transferwise {
            id
          }
        }
      }
    `;

    it('is null when the host has no Wise account connected', async () => {
      const host = await fakeActiveHost();
      await fakeConnectedAccount({ CollectiveId: host.id, service: 'stripe' });
      const result = await graphqlQueryV2(hasWiseQuery, { slug: host.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.host.transferwise).to.be.null;
    });

    it('is null when the Wise account was deleted', async () => {
      const host = await fakeActiveHost();
      const connectedAccount = await fakeConnectedAccount({ CollectiveId: host.id, service: 'transferwise' });
      await connectedAccount.destroy();
      const result = await graphqlQueryV2(hasWiseQuery, { slug: host.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.host.transferwise).to.be.null;
    });

    it('is set when the host has a Wise account connected', async () => {
      const { host } = await setupHostWithWise();
      const result = await graphqlQueryV2(hasWiseQuery, { slug: host.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.host.transferwise).to.exist;
    });
  });

  describe('availableCurrencies', () => {
    const availableCurrenciesQuery = gql`
      query HostWiseCurrencies($slug: String!) {
        host(slug: $slug) {
          id
          first: transferwise {
            availableCurrencies
          }
          second: transferwise {
            availableCurrencies
          }
          third: transferwise {
            all: availableCurrencies(ignoreBlockedCurrencies: false)
          }
        }
      }
    `;

    it('fetches the currencies once per host and flag in a request', async () => {
      const { host } = await setupHostWithWise();
      const currencies = [{ code: 'EUR', minInvoiceAmount: 1 }];
      const allCurrencies = [...currencies, { code: 'BRL', minInvoiceAmount: 1 }];
      const getAvailableCurrencies = sandbox
        .stub(transferwise, 'getAvailableCurrencies')
        .callsFake(async (_host, ignoreBlockedCurrencies) => (ignoreBlockedCurrencies ? currencies : allCurrencies));

      const result = await graphqlQueryV2(availableCurrenciesQuery, { slug: host.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.host.first.availableCurrencies).to.eql(currencies);
      expect(result.data.host.second.availableCurrencies).to.eql(currencies);
      expect(result.data.host.third.all).to.eql(allCurrencies);
      expect(getAvailableCurrencies.callCount).to.eq(2);
      expect(getAvailableCurrencies.firstCall.args[0].id).to.eq(host.id);
      expect(getAvailableCurrencies.getCalls().map(call => call.args[1])).to.have.members([true, false]);
    });

    it('returns an empty list when Wise fails', async () => {
      const { host } = await setupHostWithWise();
      sandbox.stub(transferwise, 'getAvailableCurrencies').rejects(new Error('Wise is down'));
      const result = await graphqlQueryV2(availableCurrenciesQuery, { slug: host.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.host.first.availableCurrencies).to.eql([]);
      expect(result.data.host.third.all).to.eql([]);
    });
  });
});
