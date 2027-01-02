import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox, SinonStub } from 'sinon';

import OrderStatuses from '../../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import roles from '../../../../../server/constants/roles';
import models from '../../../../../server/models';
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
      pausedPaypalSubscriptionsCount
      failedPaypalSubscriptionsCount
      frozenVirtualCardsCount
      failedVirtualCardsCount
      accounts {
        account {
          legacyId
        }
        pausedPaypalSubscriptionsCount
        failedPaypalSubscriptionsCount
        frozenVirtualCardsCount
        failedVirtualCardsCount
      }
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
  query Count($host: String!, $account: AccountReferenceInput!) {
    host(slug: $host) {
      blockableAccounts(account: $account) {
        activePaypalSubscriptionsCount
      }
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
    return result.data.blockAccountForHost;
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
    it('reports what was paused, and what could not be, for each account', async () => {
      const organization = await fakeOrganization({ admin: user.collective });
      await subscription();
      await subscription({ from: organization });
      const failing = await subscription({ from: organization });
      pauseOnPaypal.callsFake(async order => {
        if (order.id === failing.id) {
          throw new Error('PayPal is down');
        }
      });

      const result = await block({ relatedAccounts: [{ legacyId: organization.id }] });
      expect(result).to.deep.include({ pausedPaypalSubscriptionsCount: 2, failedPaypalSubscriptionsCount: 1 });
      expect(result.accounts).to.deep.eq([
        {
          account: { legacyId: user.CollectiveId },
          pausedPaypalSubscriptionsCount: 1,
          failedPaypalSubscriptionsCount: 0,
          frozenVirtualCardsCount: 0,
          failedVirtualCardsCount: 0,
        },
        {
          account: { legacyId: organization.id },
          pausedPaypalSubscriptionsCount: 1,
          failedPaypalSubscriptionsCount: 1,
          frozenVirtualCardsCount: 0,
          failedVirtualCardsCount: 0,
        },
      ]);
    });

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

    it('puts the subscription back on PayPal if it could not be paused in the database', async () => {
      const order = await subscription();
      const update = models.Subscription.prototype.update;
      let isFirst = true;
      // Fails once, after the order itself was saved as paused
      sandbox.stub(models.Subscription.prototype, 'update').callsFake(async function (this: any, ...args: [any]) {
        if (isFirst) {
          isFirst = false;
          throw new Error('Database is down');
        }
        return update.apply(this, args);
      });
      const result = await block();

      expect(result.failedPaypalSubscriptionsCount).to.eq(1);
      expect(pauseOnPaypal.callCount).to.eq(1);
      expect(resumeOnPaypal.callCount).to.eq(1);
      expect(await status(order)).to.eq(OrderStatuses.ACTIVE);
    });

    it('still resumes on unblock a subscription that could not be put back after a failed pause', async () => {
      const order = await subscription();
      const update = models.Subscription.prototype.update;
      let isFirst = true;
      sandbox.stub(models.Subscription.prototype, 'update').callsFake(async function (this: any, ...args: [any]) {
        if (isFirst) {
          isFirst = false;
          throw new Error('Database is down');
        }
        return update.apply(this, args);
      });
      resumeOnPaypal.rejects(new Error('PayPal is down'));
      await block();
      expect(await status(order)).to.eq(OrderStatuses.PAUSED);

      resumeOnPaypal.resolves({ resumed: true, shouldCancel: false });
      await unblock();
      expect(await status(order)).to.eq(OrderStatuses.ACTIVE);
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

    it('leaves those of a collective that has moved to another host since', async () => {
      const movedCollective = await fakeCollective({ HostCollectiveId: host.id });
      const toMoved = await subscription({ to: movedCollective });
      const toHosted = await subscription();
      await block();
      await movedCollective.update({ HostCollectiveId: (await fakeActiveHost()).id });
      await unblock();

      expect(await status(toMoved)).to.eq(OrderStatuses.PAUSED);
      expect(await status(toHosted)).to.eq(OrderStatuses.ACTIVE);
      expect(resumeOnPaypal.callCount).to.eq(1);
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

    it('resumes only what is left when unblocking again, until nothing is', async () => {
      const failing = await subscription();
      const working = await subscription();
      await block();
      resumeOnPaypal.callsFake(async order => {
        if (order.id === failing.id) {
          throw new Error('PayPal is down');
        }
        return { resumed: true, shouldCancel: false };
      });
      await unblock();
      expect(await status(working)).to.eq(OrderStatuses.ACTIVE);
      expect(await status(failing)).to.eq(OrderStatuses.PAUSED);
      resumeOnPaypal.resetHistory();

      const variables = { host: { legacyId: host.id }, account: { legacyId: user.CollectiveId } };
      const stillDown = await graphqlQueryV2(unblockMutation, variables, hostAdmin);
      expect(stillDown.data.unblockAccountForHost).to.include({ notResumedPaypalSubscriptionsCount: 1 });
      expect(resumeOnPaypal.callCount).to.eq(1);

      resumeOnPaypal.resolves({ resumed: true, shouldCancel: false });
      const recovered = await graphqlQueryV2(unblockMutation, variables, hostAdmin);
      expect(recovered.errors).to.not.exist;
      expect(recovered.data.unblockAccountForHost).to.include({ notResumedPaypalSubscriptionsCount: 0 });
      expect(await status(failing)).to.eq(OrderStatuses.ACTIVE);

      const nothingLeft = await graphqlQueryV2(unblockMutation, variables, hostAdmin);
      expect(nothingLeft.errors[0].message).to.eq('This account is not blocked');
    });

    it('only lets host admins unblock again', async () => {
      await subscription();
      await block();
      resumeOnPaypal.rejects(new Error('PayPal is down'));
      await unblock();
      const variables = { host: { legacyId: host.id }, account: { legacyId: user.CollectiveId } };
      const result = await graphqlQueryV2(unblockMutation, variables, user);
      expect(result.errors[0].message).to.eq('Only host admins can block accounts');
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

  describe('Host.blockableAccounts, activePaypalSubscriptionsCount', () => {
    const count = async (remoteUser, account = user.collective) => {
      const result = await graphqlQueryV2(
        countQuery,
        { host: host.slug, account: { legacyId: account.id } },
        remoteUser,
      );
      return result.errors ? null : result.data.host.blockableAccounts[0].activePaypalSubscriptionsCount;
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
