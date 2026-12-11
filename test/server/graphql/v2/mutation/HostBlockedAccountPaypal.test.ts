import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox, SinonStub } from 'sinon';

import OrderStatuses from '../../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import roles from '../../../../../server/constants/roles';
import paypalSubscriptions from '../../../../../server/paymentProviders/paypal/subscription';
import {
  fakeActiveHost,
  fakeCollective,
  fakeIncognitoProfile,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakeUser,
  randStr,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const blockMutation = gql`
  mutation Block(
    $host: AccountReferenceInput!
    $account: AccountReferenceInput!
    $relatedAccounts: [AccountReferenceInput!]
    $pausePaypalSubscriptions: Boolean
  ) {
    blockAccountForHost(
      host: $host
      account: $account
      reason: "Fraud"
      relatedAccounts: $relatedAccounts
      pausePaypalSubscriptions: $pausePaypalSubscriptions
    ) {
      legacyId
    }
  }
`;

const unblockMutation = gql`
  mutation Unblock($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
    unblockAccountForHost(host: $host, account: $account) {
      notResumedPaypalSubscriptionsCount
      notResumedVirtualCardsCount
    }
  }
`;

const countQuery = gql`
  query Count($slug: String!, $host: AccountReferenceInput!) {
    account(slug: $slug) {
      activePaypalSubscriptionsCount(host: $host)
    }
  }
`;

describe('server/graphql/v2/mutation/FiscalHostBlockedAccount, PayPal subscriptions', () => {
  let host, hostAdmin, collective, user;
  let pauseOnPaypal: SinonStub, resumeOnPaypal: SinonStub;
  const sandbox = createSandbox();

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collective = await fakeCollective({ HostCollectiveId: host.id });
    user = await fakeUser();
    pauseOnPaypal = sandbox.stub(paypalSubscriptions, 'pauseSubscription').resolves();
    resumeOnPaypal = sandbox
      .stub(paypalSubscriptions, 'resumeSubscription')
      .resolves({ resumed: true, shouldCancel: false });
  });

  afterEach(() => sandbox.restore());

  const subscription = async ({
    from = user.collective,
    by = user,
    to = collective,
    service = PAYMENT_METHOD_SERVICE.PAYPAL,
    ...values
  }: any = {}) => {
    const paymentMethod = await fakePaymentMethod({
      service,
      type:
        service === PAYMENT_METHOD_SERVICE.PAYPAL ? PAYMENT_METHOD_TYPE.SUBSCRIPTION : PAYMENT_METHOD_TYPE.CREDITCARD,
      CollectiveId: from.id,
      token: service === PAYMENT_METHOD_SERVICE.PAYPAL ? randStr('I-') : undefined,
    });
    return fakeOrder(
      {
        CollectiveId: to.id,
        FromCollectiveId: from.id,
        CreatedByUserId: by.id,
        PaymentMethodId: paymentMethod.id,
        status: OrderStatuses.ACTIVE,
        ...values,
      },
      { withSubscription: true },
    );
  };

  const block = async (variables = {}, account = user.collective) => {
    const result = await graphqlQueryV2(
      blockMutation,
      { host: { legacyId: host.id }, account: { legacyId: account.id }, pausePaypalSubscriptions: true, ...variables },
      hostAdmin,
    );
    expect(result.errors).to.not.exist;
  };

  const unblock = async (account = user.collective) => {
    const result = await graphqlQueryV2(
      unblockMutation,
      { host: { legacyId: host.id }, account: { legacyId: account.id } },
      hostAdmin,
    );
    expect(result.errors).to.not.exist;
  };

  const status = async order => (await order.reload()).status;

  describe('when blocking', () => {
    it('leaves them running unless asked to pause them', async () => {
      const order = await subscription();
      await block({ pausePaypalSubscriptions: undefined });
      expect(await status(order)).to.eq(OrderStatuses.ACTIVE);
      expect(pauseOnPaypal.called).to.be.false;
    });

    it('pauses them on PayPal as the host, without mentioning the block', async () => {
      const order = await subscription();
      await block();

      expect(await status(order)).to.eq(OrderStatuses.PAUSED);
      expect(order.data.pausedBy).to.eq('HOST');
      expect(order.data.messageForContributors).to.eq('This contribution was paused by the fiscal host');
      expect(pauseOnPaypal.callCount).to.eq(1);
      expect(pauseOnPaypal.firstCall.args[1]).to.eq('This contribution was paused by the fiscal host');
    });

    it('only touches active PayPal subscriptions to this host', async () => {
      const otherHostCollective = await fakeCollective({ HostCollectiveId: (await fakeActiveHost()).id });
      const elsewhere = await subscription({ to: otherHostCollective });
      const card = await subscription({ service: PAYMENT_METHOD_SERVICE.STRIPE });
      const cancelled = await subscription({ status: OrderStatuses.CANCELLED });
      const otherUser = await fakeUser();
      const someoneElses = await subscription({ from: otherUser.collective, by: otherUser });
      await block();

      expect(await status(elsewhere)).to.eq(OrderStatuses.ACTIVE);
      expect(await status(card)).to.eq(OrderStatuses.ACTIVE);
      expect(await status(cancelled)).to.eq(OrderStatuses.CANCELLED);
      expect(await status(someoneElses)).to.eq(OrderStatuses.ACTIVE);
      expect(pauseOnPaypal.called).to.be.false;
    });

    it('includes those of the related accounts, and those the person set up for others', async () => {
      const organization = await fakeOrganization({ admin: user });
      const unticked = await fakeOrganization({ admin: user });
      const otherAdmin = await fakeUser();
      await unticked.addUserWithRole(otherAdmin, roles.ADMIN);

      const ofRelated = await subscription({ from: organization, by: otherAdmin });
      const setUpByThem = await subscription({ from: unticked, by: user });
      const setUpByOther = await subscription({ from: unticked, by: otherAdmin });
      await block({ relatedAccounts: [{ legacyId: organization.id }] });

      expect(await status(ofRelated)).to.eq(OrderStatuses.PAUSED);
      expect(await status(setUpByThem)).to.eq(OrderStatuses.PAUSED);
      expect(await status(setUpByOther)).to.eq(OrderStatuses.ACTIVE);
    });

    it('includes those of their incognito profile, whoever set them up', async () => {
      const incognito = await fakeIncognitoProfile(user);
      const setUpByThem = await subscription({ from: incognito });
      const setUpByOther = await subscription({ from: incognito, by: await fakeUser() });
      await block();

      expect(await status(setUpByThem)).to.eq(OrderStatuses.PAUSED);
      expect(await status(setUpByOther)).to.eq(OrderStatuses.PAUSED);
    });

    it('still blocks if PayPal fails, leaving that subscription as it is', async () => {
      const failing = await subscription();
      const working = await subscription();
      pauseOnPaypal.callsFake(async order => {
        if (order.id === failing.id) {
          throw new Error('PayPal is down');
        }
      });
      await block();

      expect(await status(failing)).to.eq(OrderStatuses.ACTIVE);
      expect(await status(working)).to.eq(OrderStatuses.PAUSED);
    });
  });

  describe('when unblocking', () => {
    it('resumes the incognito subscriptions too', async () => {
      const order = await subscription({ from: await fakeIncognitoProfile(user) });
      await block();
      await unblock();
      expect(await status(order)).to.eq(OrderStatuses.ACTIVE);
    });

    it('resumes the subscriptions that the block paused', async () => {
      const order = await subscription();
      const alreadyPaused = await subscription({ status: OrderStatuses.PAUSED, data: { pausedBy: 'HOST' } });
      await block();
      await unblock();

      expect(await status(order)).to.eq(OrderStatuses.ACTIVE);
      expect(await status(alreadyPaused)).to.eq(OrderStatuses.PAUSED);
      expect(resumeOnPaypal.callCount).to.eq(1);
    });

    it('leaves those that were paused by someone else since', async () => {
      const order = await subscription();
      await block();
      await order.reload();
      await order.update({ data: { ...order.data, pausedBy: 'USER' } });
      await unblock();

      expect(await status(order)).to.eq(OrderStatuses.PAUSED);
      expect(resumeOnPaypal.called).to.be.false;
    });

    it('keeps them paused if PayPal cannot resume them', async () => {
      const order = await subscription();
      await block();
      resumeOnPaypal.resolves({ resumed: false, shouldCancel: true });
      await unblock();
      expect(await status(order)).to.eq(OrderStatuses.PAUSED);
    });

    it('says how many subscriptions PayPal could not resume', async () => {
      await subscription();
      await block();
      resumeOnPaypal.rejects(new Error('PayPal is down'));
      const result = await graphqlQueryV2(
        unblockMutation,
        { host: { legacyId: host.id }, account: { legacyId: user.CollectiveId } },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.unblockAccountForHost).to.include({ notResumedPaypalSubscriptionsCount: 1 });
    });

    it('waits for the last block that applies to be lifted', async () => {
      const organization = await fakeOrganization({ admin: user });
      const order = await subscription();
      await block();
      await block({ relatedAccounts: [{ legacyId: user.CollectiveId }] }, organization);

      await unblock();
      expect(await status(order)).to.eq(OrderStatuses.PAUSED);

      await unblock(organization);
      expect(await status(order)).to.eq(OrderStatuses.ACTIVE);
    });
  });

  describe('Account.activePaypalSubscriptionsCount', () => {
    const count = async (remoteUser, account = user.collective) => {
      const result = await graphqlQueryV2(countQuery, { slug: account.slug, host: { legacyId: host.id } }, remoteUser);
      expect(result.errors).to.not.exist;
      return result.data.account.activePaypalSubscriptionsCount;
    };

    it('counts those that blocking the account would pause, for host admins only', async () => {
      await subscription();
      await subscription();
      await subscription({ service: PAYMENT_METHOD_SERVICE.STRIPE });
      await subscription({ from: await fakeIncognitoProfile(user) });

      expect(await count(hostAdmin)).to.eq(3);
      expect(await count(user)).to.be.null;
    });
  });
});
