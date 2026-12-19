import { expect } from 'chai';
import gql from 'fake-tag';
import sinon, { createSandbox } from 'sinon';

import OrderStatuses from '../../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import { idEncode } from '../../../../../server/graphql/v2/identifiers';
import * as GoCardlessConnect from '../../../../../server/lib/gocardless/connect';
import * as paypal from '../../../../../server/lib/paypal';
import * as PlaidConnect from '../../../../../server/lib/plaid/connect';
import models, { Collective, ConnectedAccount, User } from '../../../../../server/models';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeOrder,
  fakePaymentMethod,
  fakeTransaction,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import * as utils from '../../../../utils';
import { graphqlQueryV2 } from '../../../../utils';

describe('server/graphql/v2/mutation/ConnectedAccountMutations', () => {
  const sandbox = createSandbox();
  beforeEach(async () => {
    await utils.resetTestDB();
  });

  afterEach(() => sandbox.restore());

  describe('setConnectedAccountBalanceAccountingCategory', () => {
    const setBalanceCategoryMutation = gql`
      mutation SetConnectedAccountBalanceAccountingCategory(
        $connectedAccount: ConnectedAccountReferenceInput!
        $accountingCategory: AccountingCategoryReferenceInput
      ) {
        setConnectedAccountBalanceAccountingCategory(
          connectedAccount: $connectedAccount
          accountingCategory: $accountingCategory
        ) {
          id
          balanceAccountingCategory {
            id
            code
          }
        }
      }
    `;

    it('sets and unsets the category on a supported connected account', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const connectedAccount = await fakeConnectedAccount({ CollectiveId: host.id, service: 'stripe' });
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'CLEARING_ACCOUNT' });

      const result = await graphqlQueryV2(
        setBalanceCategoryMutation,
        {
          connectedAccount: { legacyId: connectedAccount.id },
          accountingCategory: { id: idEncode(category.id, 'accounting-category') },
        },
        admin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.setConnectedAccountBalanceAccountingCategory.balanceAccountingCategory.code).to.eq(
        category.code,
      );
      await connectedAccount.reload();
      expect(connectedAccount.data.BalanceAccountingCategoryId).to.eq(category.id);

      // Unset
      const unsetResult = await graphqlQueryV2(
        setBalanceCategoryMutation,
        { connectedAccount: { legacyId: connectedAccount.id }, accountingCategory: null },
        admin,
      );
      expect(unsetResult.errors).to.not.exist;
      await connectedAccount.reload();
      expect(connectedAccount.data.BalanceAccountingCategoryId).to.be.null;
    });

    it('keeps the category in sync across all wise connected accounts', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const firstWise = await fakeConnectedAccount({ CollectiveId: host.id, service: 'transferwise' });
      const secondWise = await fakeConnectedAccount({ CollectiveId: host.id, service: 'transferwise' });
      const otherHostWise = await fakeConnectedAccount({ service: 'transferwise' });
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'CLEARING_ACCOUNT' });

      const result = await graphqlQueryV2(
        setBalanceCategoryMutation,
        {
          connectedAccount: { legacyId: firstWise.id },
          accountingCategory: { id: idEncode(category.id, 'accounting-category') },
        },
        admin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await Promise.all([firstWise.reload(), secondWise.reload(), otherHostWise.reload()]);
      expect(firstWise.data.BalanceAccountingCategoryId).to.eq(category.id);
      expect(secondWise.data.BalanceAccountingCategoryId).to.eq(category.id);
      expect(otherHostWise.data?.BalanceAccountingCategoryId).to.not.exist;

      // Unset propagates too
      const unsetResult = await graphqlQueryV2(
        setBalanceCategoryMutation,
        { connectedAccount: { legacyId: secondWise.id }, accountingCategory: null },
        admin,
      );
      expect(unsetResult.errors).to.not.exist;
      await Promise.all([firstWise.reload(), secondWise.reload()]);
      expect(firstWise.data.BalanceAccountingCategoryId).to.be.null;
      expect(secondWise.data.BalanceAccountingCategoryId).to.be.null;
    });

    it('rejects unsupported services, foreign categories, non-balance kinds and non-admins', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
      const categoryRef = { id: idEncode(category.id, 'accounting-category') };

      // Unsupported service
      const plaidAccount = await fakeConnectedAccount({ CollectiveId: host.id, service: 'plaid' });
      const unsupportedResult = await graphqlQueryV2(
        setBalanceCategoryMutation,
        { connectedAccount: { legacyId: plaidAccount.id }, accountingCategory: categoryRef },
        admin,
      );
      expect(unsupportedResult.errors![0].message).to.eq(
        'Balance accounting categories are not supported for plaid connected accounts',
      );

      const stripeAccount = await fakeConnectedAccount({ CollectiveId: host.id, service: 'stripe' });

      // Foreign category
      const otherHostCategory = await fakeAccountingCategory({ kind: 'BALANCE_ACCOUNT' });
      const foreignResult = await graphqlQueryV2(
        setBalanceCategoryMutation,
        {
          connectedAccount: { legacyId: stripeAccount.id },
          accountingCategory: { id: idEncode(otherHostCategory.id, 'accounting-category') },
        },
        admin,
      );
      expect(foreignResult.errors![0].message).to.eq('This accounting category is not allowed for this host');

      // Non-balance kind
      const expenseCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
      const wrongKindResult = await graphqlQueryV2(
        setBalanceCategoryMutation,
        {
          connectedAccount: { legacyId: stripeAccount.id },
          accountingCategory: { id: idEncode(expenseCategory.id, 'accounting-category') },
        },
        admin,
      );
      expect(wrongKindResult.errors![0].message).to.eq('This accounting category is not a balance or clearing account');

      // Non-admin
      const randomUser = await fakeUser();
      const nonAdminResult = await graphqlQueryV2(
        setBalanceCategoryMutation,
        { connectedAccount: { legacyId: stripeAccount.id }, accountingCategory: categoryRef },
        randomUser,
      );
      expect(nonAdminResult.errors![0].message).to.eq("You don't have permission to edit this collective");
    });
  });

  describe('createConnectedAccount', () => {
    const createConnectedAccountMutation = gql`
      mutation CreateConnectedAccount(
        $connectedAccount: ConnectedAccountCreateInput!
        $account: AccountReferenceInput!
      ) {
        createConnectedAccount(connectedAccount: $connectedAccount, account: $account) {
          id
          legacyId
          settings
          service
        }
      }
    `;
    let user: User, collective: Collective;
    beforeEach(async () => {
      user = await fakeUser();
      collective = await fakeActiveHost({
        plan: 'start-plan-2021',
        admin: user.collective,
        settings: { features: { paypalPayouts: true } },
      });
    });

    beforeEach(() => {
      sandbox.stub(paypal, 'validateConnectedAccount').resolves();
      sandbox.stub(paypal, 'setupPaypalWebhookForHost').resolves();
    });

    it('should create a new connected account', async () => {
      const connectedAccount = {
        token: 'fakeToken',
        service: 'paypal',
      };

      const result = await graphqlQueryV2(
        createConnectedAccountMutation,
        {
          connectedAccount,
          account: { legacyId: collective.id },
        },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data).to.exist;
      expect(result.data.createConnectedAccount).to.exist;

      const createdConnectedAccount = (await models.ConnectedAccount.findByPk(
        result.data.createConnectedAccount.legacyId,
      ))!;
      expect(createdConnectedAccount.toJSON()).to.deep.include(connectedAccount);
      expect(paypal.validateConnectedAccount).to.have.been.calledOnce;
      expect(paypal.setupPaypalWebhookForHost).to.have.been.calledOnce;
    });

    it('should fail if token already exists', async () => {
      const connectedAccount = {
        token: 'fakeToken',
        service: 'paypal',
      };

      await graphqlQueryV2(
        createConnectedAccountMutation,
        {
          connectedAccount,
          account: { legacyId: collective.id },
        },
        user,
      );

      const result = await graphqlQueryV2(
        createConnectedAccountMutation,
        {
          connectedAccount,
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
      expect(result.errors![0].message).to.include('This token is already being used');
    });

    it('should fail if the host already has a PayPal payments account', async () => {
      await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: 'paypal',
        clientId: 'app-A',
        token: 'token-A',
      });

      const result = await graphqlQueryV2(
        createConnectedAccountMutation,
        {
          connectedAccount: { clientId: 'app-B', token: 'token-B', service: 'paypal' },
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
      expect(result.errors![0].message).to.eq(
        'This host already has a PayPal account connected. Disconnect it before connecting a new one.',
      );
      expect(paypal.setupPaypalWebhookForHost).to.not.have.been.called;
      expect(await models.ConnectedAccount.count({ where: { CollectiveId: collective.id, service: 'paypal' } })).to.eq(
        1,
      );
    });

    it('should allow a PayPal payments account when the host only has deleted or payee PayPal accounts', async () => {
      const deletedAccount = await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: 'paypal',
        clientId: 'app-A',
        token: 'token-A',
      });
      await deletedAccount.destroy();
      // "Log in with PayPal" payee account (see `connectPaypalPayoutMethod`): no clientId
      await fakeConnectedAccount({ CollectiveId: collective.id, service: 'paypal', clientId: null, token: 'payee' });

      const result = await graphqlQueryV2(
        createConnectedAccountMutation,
        {
          connectedAccount: { clientId: 'app-B', token: 'token-B', service: 'paypal' },
          account: { legacyId: collective.id },
        },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(paypal.setupPaypalWebhookForHost).to.have.been.calledOnce;
    });

    it('should fail if service is not supported (e.g. transferwise)', async () => {
      const result = await graphqlQueryV2(
        createConnectedAccountMutation,
        {
          connectedAccount: { token: 'fakeToken', service: 'transferwise' },
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      expect(result.errors![0].message).to.include('Only PayPal is supported');
    });

    it('should fail if token is not valid', async () => {
      (paypal.validateConnectedAccount as sinon.SinonStub).rejects();
      const setupWebhookStub = paypal.setupPaypalWebhookForHost as sinon.SinonStub;
      const connectedAccount = {
        token: 'fakeToken',
        service: 'paypal',
      };

      const result = await graphqlQueryV2(
        createConnectedAccountMutation,
        {
          connectedAccount,
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
      expect(result.errors![0].message).to.include('The Client ID and Token are not a valid combination');
      expect(setupWebhookStub).to.not.have.been.called;
    });
  });

  describe('deleteConnectedAccount', () => {
    const deleteConnectedAccountMutation = gql`
      mutation DeleteConnectedAccount($connectedAccount: ConnectedAccountReferenceInput!) {
        deleteConnectedAccount(connectedAccount: $connectedAccount) {
          id
        }
      }
    `;

    let user: User, collective: Collective, connectedAccount: ConnectedAccount;
    beforeEach(async () => {
      user = await fakeUser();
      collective = await fakeCollective({
        admin: user.collective,
      });
      connectedAccount = await fakeConnectedAccount({ CollectiveId: collective.id });
    });

    it('should soft delete the connected account', async () => {
      const result = await graphqlQueryV2(
        deleteConnectedAccountMutation,
        {
          connectedAccount: {
            legacyId: connectedAccount.id,
          },
        },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data).to.exist;

      const createdConnectedAccount = (await models.ConnectedAccount.findByPk(connectedAccount.id, {
        paranoid: false,
      }))!;
      expect(createdConnectedAccount).to.not.be.null;
      expect(createdConnectedAccount.deletedAt).to.not.be.null;
    });

    it('should fail if the connected account is being mirrored by another organization', async () => {
      connectedAccount = await fakeConnectedAccount({ service: 'transferwise', CollectiveId: collective.id });
      // Create a mirror connected account that references the original via data.MirrorConnectedAccountId
      await fakeConnectedAccount({
        data: { MirrorConnectedAccountId: connectedAccount.id },
      });

      const result = await graphqlQueryV2(
        deleteConnectedAccountMutation,
        {
          connectedAccount: {
            legacyId: connectedAccount.id,
          },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include(
        'This connected account is being mirrored by other organization(s). Please disconnect mirrors before removing this account.',
      );

      // Verify the account was NOT deleted
      const stillExists = (await models.ConnectedAccount.findByPk(connectedAccount.id))!;
      expect(stillExists).to.not.be.null;
      expect(stillExists.deletedAt).to.be.null;
    });

    describe('should disconnect on 3rd party services', () => {
      it('with Plaid', async () => {
        sandbox.stub(PlaidConnect, 'disconnectPlaidAccount').resolves();
        const connectedAccount = await fakeConnectedAccount({ service: 'plaid' });
        await connectedAccount.collective!.addUserWithRole(user, 'ADMIN');
        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: connectedAccount.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(PlaidConnect.disconnectPlaidAccount).to.have.been.calledOnce;
        const deletedAccount = await models.ConnectedAccount.findByPk(connectedAccount.id);
        expect(deletedAccount).to.be.null;
      });

      it('with Stripe - no active recurring contributions', async () => {
        const host = await fakeActiveHost();
        await host.addUserWithRole(user, 'ADMIN');
        const stripeAccount = await fakeConnectedAccount({ service: 'stripe', CollectiveId: host.id });

        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: stripeAccount.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const deletedAccount = (await models.ConnectedAccount.findByPk(stripeAccount.id, { paranoid: false }))!;
        expect(deletedAccount.deletedAt).to.not.be.null;
      });

      it('with Stripe - fails when there are active recurring contributions', async () => {
        const host = await fakeActiveHost();
        await host.addUserWithRole(user, 'ADMIN');
        const stripeAccount = await fakeConnectedAccount({ service: 'stripe', CollectiveId: host.id });

        // Create an active recurring order via a Stripe payment method hosted by this host
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id });
        const pm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        await fakeOrder(
          { CollectiveId: hostedCollective.id, PaymentMethodId: pm.id, status: OrderStatuses.ACTIVE },
          { withSubscription: true },
        );

        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: stripeAccount.id } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
        expect(result.errors![0].message).to.include(
          'There are active contributions based on this payment provider. Please contact support to disconnect it.',
        );

        // Verify the account was NOT deleted
        const stillExists = (await models.ConnectedAccount.findByPk(stripeAccount.id))!;
        expect(stillExists).to.not.be.null;
        expect(stillExists.deletedAt).to.be.null;
      });

      it('with Stripe - succeeds when the only ERROR order is a one-time contribution (no subscription)', async () => {
        const host = await fakeActiveHost();
        await host.addUserWithRole(user, 'ADMIN');
        const stripeAccount = await fakeConnectedAccount({ service: 'stripe', CollectiveId: host.id });
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id });
        const pm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        await fakeOrder(
          { CollectiveId: hostedCollective.id, PaymentMethodId: pm.id, status: OrderStatuses.ERROR, interval: null },
          { withSubscription: false },
        );

        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: stripeAccount.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const deletedAccount = (await models.ConnectedAccount.findByPk(stripeAccount.id, { paranoid: false }))!;
        expect(deletedAccount.deletedAt).to.not.be.null;
      });

      it('with Stripe - fails when an ERROR order has an active subscription', async () => {
        const host = await fakeActiveHost();
        await host.addUserWithRole(user, 'ADMIN');
        const stripeAccount = await fakeConnectedAccount({ service: 'stripe', CollectiveId: host.id });
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id });
        const pm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        await fakeOrder(
          { CollectiveId: hostedCollective.id, PaymentMethodId: pm.id, status: OrderStatuses.ERROR },
          { withSubscription: true },
        );

        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: stripeAccount.id } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
        const stillExists = (await models.ConnectedAccount.findByPk(stripeAccount.id))!;
        expect(stillExists).to.not.be.null;
        expect(stillExists.deletedAt).to.be.null;
      });

      it('with Stripe - succeeds when an ERROR order has an inactive subscription', async () => {
        const host = await fakeActiveHost();
        await host.addUserWithRole(user, 'ADMIN');
        const stripeAccount = await fakeConnectedAccount({ service: 'stripe', CollectiveId: host.id });
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id });
        const pm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.STRIPE,
          type: PAYMENT_METHOD_TYPE.CREDITCARD,
        });
        await fakeOrder(
          {
            CollectiveId: hostedCollective.id,
            PaymentMethodId: pm.id,
            status: OrderStatuses.ERROR,
            subscription: { isActive: false },
          },
          { withSubscription: true },
        );

        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: stripeAccount.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const deletedAccount = (await models.ConnectedAccount.findByPk(stripeAccount.id, { paranoid: false }))!;
        expect(deletedAccount.deletedAt).to.not.be.null;
      });

      it('with PayPal - no active recurring contributions', async () => {
        const host = await fakeActiveHost();
        await host.addUserWithRole(user, 'ADMIN');
        const paypalAccount = await fakeConnectedAccount({ service: 'paypal', CollectiveId: host.id });

        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: paypalAccount.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        const deletedAccount = (await models.ConnectedAccount.findByPk(paypalAccount.id, { paranoid: false }))!;
        expect(deletedAccount.deletedAt).to.not.be.null;
      });

      it('with PayPal - fails when there are active recurring contributions', async () => {
        const host = await fakeActiveHost();
        await host.addUserWithRole(user, 'ADMIN');
        const paypalAccount = await fakeConnectedAccount({ service: 'paypal', CollectiveId: host.id });

        // Create an active recurring order via a PayPal payment method hosted by this host
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id });
        const pm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
        });
        await fakeOrder(
          { CollectiveId: hostedCollective.id, PaymentMethodId: pm.id, status: OrderStatuses.ACTIVE },
          { withSubscription: true },
        );

        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: paypalAccount.id } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
        expect(result.errors![0].message).to.include(
          'There are active contributions based on this payment provider. Please contact support to disconnect it.',
        );

        // Verify the account was NOT deleted
        const stillExists = (await models.ConnectedAccount.findByPk(paypalAccount.id))!;
        expect(stillExists).to.not.be.null;
        expect(stillExists.deletedAt).to.be.null;
      });

      it('with PayPal - fails when collectives that moved still have subscriptions charged by this host', async () => {
        const host = await fakeActiveHost();
        await host.addUserWithRole(user, 'ADMIN');
        const paypalAccount = await fakeConnectedAccount({ service: 'paypal', CollectiveId: host.id });

        // The collective moved to another host, but its PayPal subscription is still charged on this host's account
        const otherHost = await fakeActiveHost();
        const movedCollective = await fakeCollective({ HostCollectiveId: otherHost.id });
        const pm = await fakePaymentMethod({
          service: PAYMENT_METHOD_SERVICE.PAYPAL,
          type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
        });
        const order = await fakeOrder(
          {
            CollectiveId: movedCollective.id,
            PaymentMethodId: pm.id,
            status: OrderStatuses.ACTIVE,
            subscription: { paypalSubscriptionId: 'I-MOVED', isActive: true, isManagedExternally: true },
          },
          { withSubscription: true },
        );
        await fakeTransaction({
          OrderId: order.id,
          CollectiveId: movedCollective.id,
          HostCollectiveId: host.id,
          kind: TransactionKind.CONTRIBUTION,
          type: 'CREDIT',
          amount: 1000,
        });

        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: paypalAccount.id } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
        expect(await models.ConnectedAccount.findByPk(paypalAccount.id)).to.not.be.null;
      });

      it('with GoCardless', async () => {
        sandbox.stub(GoCardlessConnect, 'disconnectGoCardlessAccount').resolves();
        const connectedAccount = await fakeConnectedAccount({ service: 'gocardless' });
        await connectedAccount.collective!.addUserWithRole(user, 'ADMIN');
        const result = await graphqlQueryV2(
          deleteConnectedAccountMutation,
          { connectedAccount: { legacyId: connectedAccount.id } },
          user,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(GoCardlessConnect.disconnectGoCardlessAccount).to.have.been.calledOnce;
        const deletedAccount = await models.ConnectedAccount.findByPk(connectedAccount.id);
        expect(deletedAccount).to.be.null;
      });
    });
  });
});
