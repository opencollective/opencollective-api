import { expect } from 'chai';
import { Request } from 'express';
import { useFakeTimers } from 'sinon';

import { roles } from '../../../../server/constants';
import { CollectiveType } from '../../../../server/constants/collectives';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../server/constants/paymentMethods';
import POLICIES from '../../../../server/constants/policies';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import { canDownloadInvoice, canRefund, canReject } from '../../../../server/graphql/common/transactions';
import models, { Collective, PaymentMethod, Transaction, User } from '../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeEvent,
  fakeOrder,
  fakePaymentMethod,
  fakeTransaction,
  fakeUser,
  fakeUserToken,
} from '../../../test-helpers/fake-data';
import { makeRequest } from '../../../utils';

describe('server/graphql/common/transactions', () => {
  let collective: Collective,
    collectiveAdmin,
    collectiveAccountant,
    fromCollectiveAccountant,
    hostAdmin,
    hostAccountant,
    contributor: User,
    randomUser,
    transaction: Transaction,
    refundTransaction: Transaction,
    manualPaymentTransaction: Transaction,
    internalTransferTransaction: Transaction;

  let publicReq: Request,
    randomUserReq: Request,
    fromCollectiveAccountantReq: Request,
    collectiveAdminReq: Request,
    collectiveAccountantReq: Request,
    hostAdminReq: Request,
    hostAccountantReq: Request,
    rootAdminReq: Request,
    contributorReq: Request,
    timer,
    oldTransaction: Transaction,
    addedFundTransaction: Transaction;

  before(async () => {
    randomUser = await fakeUser();
    collectiveAdmin = await fakeUser();
    hostAdmin = await fakeUser();
    fromCollectiveAccountant = await fakeUser();
    collectiveAccountant = await fakeUser();
    hostAccountant = await fakeUser();
    const rootAdmin = await fakeUser({ data: { isRoot: true } });
    contributor = await fakeUser({}, { name: 'Contributor' });
    collective = await fakeCollective({ name: 'Collective' });
    const order = await fakeOrder({ FromCollectiveId: contributor.CollectiveId, CollectiveId: collective.id });
    const creditCard = await fakePaymentMethod({
      service: PAYMENT_METHOD_SERVICE.STRIPE,
      type: PAYMENT_METHOD_TYPE.CREDITCARD,
      name: '4242',
    });
    transaction = await fakeTransaction({
      description: 'Contribution',
      CollectiveId: collective.id,
      FromCollectiveId: contributor.CollectiveId,
      HostCollectiveId: collective.HostCollectiveId,
      kind: TransactionKind.CONTRIBUTION,
      amount: 100000,
      OrderId: order.id,
      PaymentMethodId: creditCard.id,
    });
    refundTransaction = await fakeTransaction({
      description: 'Refund of Contribution',
      FromCollectiveId: collective.id,
      CollectiveId: contributor.CollectiveId,
      HostCollectiveId: collective.HostCollectiveId,
      kind: TransactionKind.CONTRIBUTION,
      amount: 100000,
      OrderId: order.id,
      isRefund: true,
      PaymentMethodId: creditCard.id,
    });
    addedFundTransaction = await fakeTransaction({
      description: 'Added Funds',
      FromCollectiveId: contributor.CollectiveId,
      CollectiveId: collective.id,
      HostCollectiveId: collective.HostCollectiveId,
      amount: 100000,
      kind: TransactionKind.ADDED_FUNDS,
      OrderId: order.id,
    });
    manualPaymentTransaction = await fakeTransaction({
      description: 'Manual payment',
      FromCollectiveId: contributor.CollectiveId,
      CollectiveId: collective.id,
      HostCollectiveId: collective.HostCollectiveId,
      PaymentMethodId: null,
      amount: 100000,
      kind: TransactionKind.CONTRIBUTION,
      OrderId: order.id,
    });
    internalTransferTransaction = await fakeTransaction({
      description: 'Internal transfer',
      FromCollectiveId: contributor.CollectiveId,
      CollectiveId: collective.id,
      HostCollectiveId: collective.HostCollectiveId,
      PaymentMethodId: null,
      amount: 100000,
      kind: TransactionKind.BALANCE_TRANSFER,
      OrderId: order.id,
    });
    timer = useFakeTimers({ now: new Date('2020-07-23 0:0').getTime(), toFake: ['Date'] });
    oldTransaction = await fakeTransaction({
      CollectiveId: collective.id,
      FromCollectiveId: contributor.CollectiveId,
      HostCollectiveId: collective.HostCollectiveId,
      kind: TransactionKind.CONTRIBUTION,
      amount: 100000,
      OrderId: order.id,
      PaymentMethodId: creditCard.id,
    });
    timer.restore();

    await collective.addUserWithRole(collectiveAdmin, 'ADMIN');
    await collective.host!.addUserWithRole(hostAdmin, 'ADMIN');
    await contributor.collective!.addUserWithRole(fromCollectiveAccountant, 'ACCOUNTANT');
    await collective.addUserWithRole(collectiveAccountant, 'ACCOUNTANT');
    await collective.host!.addUserWithRole(hostAccountant, 'ACCOUNTANT');

    await collectiveAdmin.populateRoles();
    await hostAdmin.populateRoles();
    await rootAdmin.populateRoles();
    await collectiveAccountant.populateRoles();
    await hostAccountant.populateRoles();
    await fromCollectiveAccountant.populateRoles();

    rootAdmin.rolesByCollectiveId![1] = [roles.ADMIN];

    publicReq = makeRequest();
    randomUserReq = makeRequest(randomUser);
    collectiveAdminReq = makeRequest(collectiveAdmin);
    hostAdminReq = makeRequest(hostAdmin);
    rootAdminReq = makeRequest(rootAdmin);
    contributorReq = makeRequest(contributor);
    collectiveAccountantReq = makeRequest(collectiveAccountant);
    fromCollectiveAccountantReq = makeRequest(fromCollectiveAccountant);
    hostAccountantReq = makeRequest(hostAccountant);
  });

  describe('canRefund', () => {
    it('requires root scope for cross-account refunds', async () => {
      const userToken = await fakeUserToken({ user: rootAdminReq.remoteUser, scope: ['transactions'] });
      const req = makeRequest(rootAdminReq.remoteUser, undefined, undefined, {}, userToken);
      expect(await canRefund(transaction, undefined, req)).to.be.false;
      expect(await canReject(transaction, undefined, req)).to.be.false;

      await userToken.update({ scope: ['transactions', 'root'] });
      expect(await canRefund(transaction, undefined, req)).to.be.true;
      expect(await canReject(transaction, undefined, req)).to.be.true;
    });

    it('allows host-admin refunds without root scope, even for a root user', async () => {
      const root = await fakeUser({ data: { isRoot: true } });
      await collective.host!.addUserWithRole(root, roles.ADMIN);
      await root.populateRoles();
      root.rolesByCollectiveId![1] = [roles.ADMIN];
      const userToken = await fakeUserToken({ user: root, scope: ['transactions'] });
      const req = makeRequest(root, undefined, undefined, {}, userToken);

      expect(await canRefund(oldTransaction, undefined, req)).to.be.true;
    });

    it('can refund if root or host admin of the collective receiving the contribution', async () => {
      expect(await canRefund(transaction, undefined, publicReq)).to.be.false;
      expect(await canRefund(transaction, undefined, randomUserReq)).to.be.false;
      expect(await canRefund(transaction, undefined, collectiveAccountantReq)).to.be.false;
      expect(await canRefund(transaction, undefined, hostAccountantReq)).to.be.false;
      expect(await canRefund(transaction, undefined, contributorReq)).to.be.false;
      expect(await canRefund(transaction, undefined, fromCollectiveAccountantReq)).to.be.false;
      expect(await canRefund(transaction, undefined, hostAdminReq)).to.be.true;
      expect(await canRefund(transaction, undefined, rootAdminReq)).to.be.true;
      expect(await canRefund(oldTransaction, undefined, hostAdminReq)).to.be.true;
      expect(await canRefund(oldTransaction, undefined, rootAdminReq)).to.be.true;
      expect(await canRefund(addedFundTransaction, undefined, rootAdminReq)).to.be.true;
      expect(await canRefund(addedFundTransaction, undefined, hostAdminReq)).to.be.true;
      expect(await canRefund(manualPaymentTransaction, undefined, hostAdminReq)).to.be.true;
    });

    it('can refund as admin of the receiving collective only if transaction < 30 days old', async () => {
      expect(await canRefund(transaction, undefined, collectiveAdminReq)).to.be.true;
      expect(await canRefund(oldTransaction, undefined, collectiveAdminReq)).to.be.false;
    });

    it('cannot refund as admin of receiving collective if the transaction is of kind ADDED_FUNDS', async () => {
      expect(await canRefund(addedFundTransaction, undefined, collectiveAdminReq)).to.be.false;
    });

    it('cannot refund as admin of receiving collective if the transaction is a manual payment', async () => {
      expect(await canRefund(manualPaymentTransaction, undefined, collectiveAdminReq)).to.be.false;
    });

    it('cannot refund internal transfers (BALANCE_TRANSFER), regardless of role', async () => {
      expect(await canRefund(internalTransferTransaction, undefined, publicReq)).to.be.false;
      expect(await canRefund(internalTransferTransaction, undefined, randomUserReq)).to.be.false;
      expect(await canRefund(internalTransferTransaction, undefined, collectiveAdminReq)).to.be.false;
      expect(await canRefund(internalTransferTransaction, undefined, hostAdminReq)).to.be.false;
      expect(await canRefund(internalTransferTransaction, undefined, rootAdminReq)).to.be.false;
    });
  });

  describe('canRefund when accounts change host', () => {
    let hostA: Collective,
      hostB: Collective,
      hostAAdmin: User,
      hostBAdmin: User,
      rootUser: User,
      creditCard: PaymentMethod;

    const fakeContribution = async (
      CollectiveId: number,
      FromCollectiveId: number,
      PaymentMethodId = creditCard.id,
    ) => {
      const order = await fakeOrder({ FromCollectiveId, CollectiveId });
      const collective = (await models.Collective.findByPk(CollectiveId))!;
      const transaction = await fakeTransaction(
        {
          CollectiveId,
          FromCollectiveId,
          HostCollectiveId: collective.HostCollectiveId,
          kind: TransactionKind.CONTRIBUTION,
          amount: 10000,
          OrderId: order.id,
          PaymentMethodId,
        },
        { createDoubleEntry: true },
      );
      return models.Transaction.findByPk(transaction.id);
    };

    const moveToHost = (account, host) => account.update({ HostCollectiveId: host.id, approvedAt: new Date() });

    before(async () => {
      hostAAdmin = await fakeUser();
      hostBAdmin = await fakeUser();
      rootUser = await fakeUser({ data: { isRoot: true } });
      hostA = await fakeActiveHost({ admin: hostAAdmin });
      hostB = await fakeActiveHost({ admin: hostBAdmin });
      creditCard = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      await hostAAdmin.populateRoles();
      await hostBAdmin.populateRoles();
      await rootUser.populateRoles();
      rootUser.rolesByCollectiveId![1] = [roles.ADMIN];
    });

    it('only the current host of the receiving account can refund its contributions', async () => {
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: hostA.id, admin: collectiveAdmin });
      const contributor = await fakeUser();
      const credit = (await fakeContribution(collective.id, contributor.CollectiveId))!;
      await collectiveAdmin.populateRoles();

      // Contributors without a host are not checked
      expect((await credit.getOppositeTransaction()).HostCollectiveId).to.be.null;
      expect(await canRefund(credit, undefined, makeRequest(hostAAdmin))).to.be.true;
      expect(await canRefund(credit, undefined, makeRequest(collectiveAdmin))).to.be.true;

      await moveToHost(collective, hostB);
      expect(await canRefund(credit, undefined, makeRequest(hostAAdmin))).to.be.false;
      expect(await canRefund(credit, undefined, makeRequest(hostBAdmin))).to.be.false;
      expect(await canRefund(credit, undefined, makeRequest(collectiveAdmin))).to.be.false;
      expect(await canReject(credit, undefined, makeRequest(hostAAdmin))).to.be.false;
      expect(await canRefund(credit, undefined, makeRequest(rootUser))).to.be.true;
    });

    it('only the current host of the contributing account can refund its contributions', async () => {
      const fund = await fakeCollective({ type: CollectiveType.FUND, HostCollectiveId: hostA.id });
      const collective = await fakeCollective({ HostCollectiveId: hostA.id });
      const credit = (await fakeContribution(collective.id, fund.id, null))!;
      expect((await credit.getOppositeTransaction()).HostCollectiveId).to.eq(hostA.id);
      expect(await canRefund(credit, undefined, makeRequest(hostAAdmin))).to.be.true;

      await moveToHost(fund, hostB);
      expect(await canRefund(credit, undefined, makeRequest(hostAAdmin))).to.be.false;
      expect(await canRefund(credit, undefined, makeRequest(hostBAdmin))).to.be.false;
      expect(await canRefund(credit, undefined, makeRequest(rootUser))).to.be.true;

      // Same thing if the fund comes back to its first host
      await moveToHost(fund, hostA);
      expect(await canRefund(credit, undefined, makeRequest(hostAAdmin))).to.be.false;
    });

    it('hosts cannot refund a contribution made before the contributing account joined its current host', async () => {
      const fund = await fakeCollective({ HostCollectiveId: null, approvedAt: null, isActive: false });
      const collective = await fakeCollective({ HostCollectiveId: hostA.id });
      const credit = (await fakeContribution(collective.id, fund.id))!;
      expect(await canRefund(credit, undefined, makeRequest(hostAAdmin))).to.be.true;

      await moveToHost(fund, hostB);
      expect(await canRefund(credit, undefined, makeRequest(hostAAdmin))).to.be.false;
      expect(await canRefund(credit, undefined, makeRequest(rootUser))).to.be.true;
      const newCredit = (await fakeContribution(collective.id, fund.id))!;
      expect(await canRefund(newCredit, undefined, makeRequest(hostAAdmin))).to.be.true;

      // Not checked for an account that is its own host
      await moveToHost(fund, fund);
      expect(await canRefund(credit, undefined, makeRequest(hostAAdmin))).to.be.true;
    });

    it('collective admins follow the policy of the host that received the contribution', async () => {
      const collectiveAdmin = await fakeUser();
      const host = await fakeActiveHost({ data: { policies: { [POLICIES.COLLECTIVE_ADMINS_CAN_REFUND]: false } } });
      const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
      const contributor = await fakeUser();
      const credit = (await fakeContribution(collective.id, contributor.CollectiveId))!;
      await collectiveAdmin.populateRoles();
      expect(await canRefund(credit, undefined, makeRequest(collectiveAdmin))).to.be.false;

      // Moving to a host that allows it does not apply to the contributions received by the former host
      await moveToHost(collective, hostA);
      const reloadedCredit = await models.Transaction.findByPk(credit.id);
      expect(await canRefund(reloadedCredit, undefined, makeRequest(collectiveAdmin))).to.be.false;
    });

    it('hosts can refund contributions to and from their own account, and to the events of their collectives', async () => {
      const collective = await fakeCollective({ HostCollectiveId: hostA.id });
      const event = await fakeEvent({ ParentCollectiveId: collective.id, approvedAt: null });
      const contributor = await fakeUser();
      const toHost = await fakeContribution(hostA.id, contributor.CollectiveId);
      const fromHost = (await fakeContribution(collective.id, hostA.id, null))!;
      const toEvent = await fakeContribution(event.id, contributor.CollectiveId);
      expect((await fromHost.getOppositeTransaction()).HostCollectiveId).to.eq(hostA.id);

      const req = makeRequest(hostAAdmin);
      expect(await canRefund(toHost, undefined, req)).to.be.true;
      expect(await canRefund(fromHost, undefined, req)).to.be.true;
      expect(await canRefund(toEvent, undefined, req)).to.be.true;
    });
  });

  describe('canReject', () => {
    it('can reject if root or host admin of the collective receiving the contribution', async () => {
      expect(await canReject(transaction, undefined, publicReq)).to.be.false;
      expect(await canReject(transaction, undefined, randomUserReq)).to.be.false;
      expect(await canReject(transaction, undefined, collectiveAccountantReq)).to.be.false;
      expect(await canReject(transaction, undefined, hostAccountantReq)).to.be.false;
      expect(await canReject(transaction, undefined, contributorReq)).to.be.false;
      expect(await canReject(transaction, undefined, fromCollectiveAccountantReq)).to.be.false;
      expect(await canReject(transaction, undefined, hostAdminReq)).to.be.true;
      expect(await canReject(transaction, undefined, rootAdminReq)).to.be.true;
      expect(await canReject(oldTransaction, undefined, hostAdminReq)).to.be.true;
      expect(await canReject(oldTransaction, undefined, rootAdminReq)).to.be.true;
      expect(await canReject(addedFundTransaction, undefined, rootAdminReq)).to.be.true;
      expect(await canReject(addedFundTransaction, undefined, hostAdminReq)).to.be.true;
      expect(await canReject(manualPaymentTransaction, undefined, hostAdminReq)).to.be.true;
    });

    it('can reject as admin of the receiving collective only if transaction < 30 days old', async () => {
      expect(await canReject(transaction, undefined, collectiveAdminReq)).to.be.true;
      expect(await canReject(oldTransaction, undefined, collectiveAdminReq)).to.be.false;
    });

    it('cannot Reject as admin of receiving collective if the transaction is of kind ADDED_FUNDS', async () => {
      expect(await canReject(addedFundTransaction, undefined, collectiveAdminReq)).to.be.false;
    });

    it('cannot Reject as admin of receiving collective if the transaction is a manual payment', async () => {
      expect(await canRefund(manualPaymentTransaction, undefined, collectiveAdminReq)).to.be.false;
    });

    it('cannot reject internal transfers (BALANCE_TRANSFER), regardless of role', async () => {
      expect(await canReject(internalTransferTransaction, undefined, hostAdminReq)).to.be.false;
      expect(await canReject(internalTransferTransaction, undefined, rootAdminReq)).to.be.false;
    });
  });

  describe('canDownloadInvoice', () => {
    it('can download invoice if donator or host admin of the collective receiving the contribution', async () => {
      expect(await canDownloadInvoice(transaction, undefined, publicReq)).to.be.false;
      expect(await canDownloadInvoice(transaction, undefined, randomUserReq)).to.be.false;
      expect(await canDownloadInvoice(transaction, undefined, collectiveAdminReq)).to.be.false;
      expect(await canDownloadInvoice(transaction, undefined, contributorReq)).to.be.true;
      expect(await canDownloadInvoice(transaction, undefined, hostAccountantReq)).to.be.false;
      expect(await canDownloadInvoice(transaction, undefined, collectiveAccountantReq)).to.be.false;
      expect(await canDownloadInvoice(transaction, undefined, fromCollectiveAccountantReq)).to.be.true;
      expect(await canDownloadInvoice(transaction, undefined, hostAdminReq)).to.be.true;
      expect(await canDownloadInvoice(transaction, undefined, rootAdminReq)).to.be.false;
    });

    it('can download invoice for refunds if contributor or host admin of the collective receiving the contribution', async () => {
      expect(await canDownloadInvoice(refundTransaction, undefined, publicReq)).to.be.false;
      expect(await canDownloadInvoice(refundTransaction, undefined, randomUserReq)).to.be.false;
      expect(await canDownloadInvoice(refundTransaction, undefined, collectiveAdminReq)).to.be.false;
      expect(await canDownloadInvoice(refundTransaction, undefined, contributorReq)).to.be.true;
      expect(await canDownloadInvoice(refundTransaction, undefined, hostAccountantReq)).to.be.false;
      expect(await canDownloadInvoice(refundTransaction, undefined, collectiveAccountantReq)).to.be.false;
      expect(await canDownloadInvoice(refundTransaction, undefined, fromCollectiveAccountantReq)).to.be.true;
      expect(await canDownloadInvoice(refundTransaction, undefined, hostAdminReq)).to.be.true;
      expect(await canDownloadInvoice(refundTransaction, undefined, rootAdminReq)).to.be.false;
    });

    it('returns false for OAuth token without transactions scope even when role checks pass', async () => {
      const userToken = await fakeUserToken({ user: contributor, scope: ['email'] });
      const contributorOAuthReq = makeRequest(contributor, undefined, undefined, undefined, userToken);

      expect(await canDownloadInvoice(transaction, undefined, contributorOAuthReq)).to.be.false;
      expect(await canDownloadInvoice(refundTransaction, undefined, contributorOAuthReq)).to.be.false;
    });
  });
});
