import { expect } from 'chai';
import type { Request } from 'express';
import { cloneDeep } from 'lodash';
import moment from 'moment';
import nock from 'nock';

import { expenseStatus } from '../../../../server/constants';
import { CollectiveType } from '../../../../server/constants/collectives';
import FEATURE from '../../../../server/constants/feature';
import { EXPENSE_PERMISSION_ERROR_CODES } from '../../../../server/constants/permissions';
import PlatformConstants from '../../../../server/constants/platform';
import POLICIES from '../../../../server/constants/policies';
import { TransactionKind } from '../../../../server/constants/transaction-kind';
import { allowContextPermission, PERMISSION_TYPE } from '../../../../server/graphql/common/context-permissions';
import {
  approveExpense,
  assertPayeeHasSamePrivacyAsAccount,
  canApprove,
  canAttachReceipts,
  canComment,
  canDeleteExpense,
  canEditExpense,
  canEditExpenseAccountingCategory,
  canEditExpenseTags,
  canEditItemDescription,
  canEditItems,
  canEditPaidBy,
  canEditPayee,
  canEditPayoutMethod,
  canEditTitle,
  canEditType,
  canMarkAsPaid,
  canMarkAsUnpaid,
  canPayExpense,
  canReject,
  canSeeDraftKey,
  canSeeExpenseAttachments,
  canSeeExpenseDraftPayoutMethod,
  canSeeExpenseDraftPrivateDetails,
  canSeeExpenseInvoiceInfo,
  canSeeExpensePayeeLocation,
  canSeeExpensePayoutMethodPrivateDetails,
  canUnapprove,
  canUnschedulePayment,
  canVerifyDraftExpense,
  checkHasBalanceToPayExpense,
  getExpenseAmountInDifferentCurrency,
  isAccountHolderNameAndLegalNameMatch,
  markExpenseAsIncomplete,
  markExpenseAsSpam,
  moveExpenses,
  rejectExpense,
  requestExpenseReApproval,
  unapproveExpense,
} from '../../../../server/graphql/common/expenses';
import { createTransactionsFromPaidExpense } from '../../../../server/lib/transactions';
import models, { Collective, Expense } from '../../../../server/models';
import PayoutMethod, { PayoutMethodTypes } from '../../../../server/models/PayoutMethod';
import {
  fakeCollective,
  fakeCurrencyExchangeRate,
  fakeEvent,
  fakeExpense,
  fakeHost,
  fakePayoutMethod,
  fakePlatformSubscription,
  fakeProject,
  fakeTransaction,
  fakeUser,
  fakeVendor,
  fakeVirtualCard,
  multiple,
} from '../../../test-helpers/fake-data';
import {
  getApolloErrorCode,
  getOrCreatePlatformAccount,
  makeRequest,
  nockFixerRates,
  resetCaches,
  resetTestDB,
} from '../../../utils';

describe('server/graphql/common/expenses', () => {
  const contextShape = {
    name: null,
    expense: null,
    collective: null,
    host: null,
    collectiveAdmin: null,
    req: {
      public: null,
      randomUser: null,
      collectiveAdmin: null,
      collectiveAccountant: null,
      hostAdmin: null,
      hostAccountant: null,
      limitedHostAdmin: null,
      expenseOwner: null,
      platformAdmin: null,
    },
  };

  type ContextRequests = typeof contextShape.req;

  /**
   * Some tests set context permissions on the request map itself (the same object is passed to
   * both `allowContextPermission` and the permission helpers).
   */
  const withContextPermissions = (reqs: ContextRequests) => reqs as ContextRequests & Request;

  /**
   * Use this object to store different test contexts.
   * `runForAllContexts` will pick this to make sure test assertions check all contexts.
   */
  const contexts = {
    normal: cloneDeep(contextShape),
    selfHosted: cloneDeep(contextShape),
    virtualCard: cloneDeep(contextShape),
    manuallyCreatedVirtualCardCharge: cloneDeep(contextShape),
    settlement: cloneDeep(contextShape),
    platformBilling: cloneDeep(contextShape),
    collectiveWithSpecialPayoutPolicy: cloneDeep(contextShape),
  };

  const prepareContext = async ({ host = undefined, collective = undefined, name = undefined } = {}) => {
    const platformAdmin = await fakeUser();
    const platformCollective = await getOrCreatePlatformAccount();
    await platformCollective.addUserWithRole(platformAdmin, 'ADMIN');

    const randomUser = await fakeUser();
    const collectiveAdmin = await fakeUser();
    const collectiveAccountant = await fakeUser();
    const hostAdmin = await fakeUser();
    const hostAccountant = await fakeUser();
    const limitedHostAdmin = await fakeUser();
    const expenseOwner = await fakeUser();
    const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
    collective = collective || (await fakeCollective({ HostCollectiveId: host?.id }));
    const expense = await fakeExpense({
      CollectiveId: collective!.id,
      FromCollectiveId: expenseOwner.CollectiveId,
      PayoutMethodId: payoutMethod.id,
      UserId: expenseOwner.id,
    });
    await collective!.addUserWithRole(collectiveAdmin, 'ADMIN');
    await collective!.addUserWithRole(collectiveAccountant, 'ACCOUNTANT');
    await collective!.host.addUserWithRole(hostAdmin, 'ADMIN');
    await collective!.host.addUserWithRole(hostAccountant, 'ACCOUNTANT');

    await Promise.all(
      [
        randomUser,
        collectiveAdmin,
        collectiveAccountant,
        hostAdmin,
        hostAccountant,
        limitedHostAdmin,
        expenseOwner,
        platformAdmin,
      ].map(u => u.populateRoles()),
    );

    await limitedHostAdmin.update({ data: { features: { ALL: false } } } as Parameters<
      typeof limitedHostAdmin.update
    >[0]);

    return {
      name,
      expense,
      collective,
      host: collective!.host,
      collectiveAdmin,
      isSelfHosted: collective!.host.id === collective!.id,
      req: {
        public: makeRequest(),
        randomUser: makeRequest(randomUser),
        collectiveAdmin: makeRequest(collectiveAdmin),
        hostAdmin: makeRequest(hostAdmin),
        limitedHostAdmin: makeRequest(limitedHostAdmin),
        expenseOwner: makeRequest(expenseOwner),
        collectiveAccountant: makeRequest(collectiveAccountant),
        hostAccountant: makeRequest(hostAccountant),
        platformAdmin: makeRequest(platformAdmin),
      },
    };
  };

  before(async () => {
    await resetTestDB();
    const platform = await getOrCreatePlatformAccount();

    // The most common pattern: a collective + fiscal host
    contexts.normal = await prepareContext({ name: 'normal' });

    // Virtual card
    contexts.virtualCard = await prepareContext({ name: 'virtualCard' });
    const virtualCard = await fakeVirtualCard({ CollectiveId: contexts.virtualCard.collective!.id });
    await contexts.virtualCard.expense!.update({ type: 'CHARGE', VirtualCardId: virtualCard.id });

    // Manually created virtual card charge
    contexts.manuallyCreatedVirtualCardCharge = await prepareContext({ name: 'manuallyCreatedVirtualCardCharge' });
    await contexts.manuallyCreatedVirtualCardCharge.expense!.update({
      type: 'CHARGE',
      data: { isManualVirtualCardCharge: true },
    });

    // A self-hosted collective
    const selfHostedCollective = await fakeCollective({
      hasMoneyManagement: true,
      isActive: true,
      HostCollectiveId: null,
    });
    await selfHostedCollective.update({ HostCollectiveId: selfHostedCollective.id });
    selfHostedCollective.host = selfHostedCollective;
    contexts.selfHosted = await prepareContext({
      name: 'selfHosted',
      host: selfHostedCollective,
      collective: selfHostedCollective,
    });

    // A host with loose expense permissions
    contexts.collectiveWithSpecialPayoutPolicy = await prepareContext({ name: 'collectiveWithSpecialPayoutPolicy' });
    const updatedCollective = await contexts.collectiveWithSpecialPayoutPolicy.collective!.update({
      data: { policies: { [POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]: true } },
    });
    contexts.collectiveWithSpecialPayoutPolicy.expense!.collective = updatedCollective;

    contexts.settlement = await prepareContext({
      name: 'settlement',
    });
    await contexts.settlement.expense!.update({
      type: 'SETTLEMENT',
      FromCollectiveId: platform.id,
    });
    contexts.settlement.expense!.fromCollective = await Collective.findByPk(platform.id);

    contexts.platformBilling = await prepareContext({
      name: 'platformBilling',
    });

    await contexts.platformBilling.expense!.update({
      type: 'PLATFORM_BILLING',
      FromCollectiveId: platform.id,
    });

    contexts.platformBilling.expense!.fromCollective = platform;
  });

  beforeEach(async () => {
    await contexts.settlement.expense!.update({ type: 'SETTLEMENT' });
    await contexts.virtualCard.expense!.update({ type: 'CHARGE' });
    await contexts.platformBilling.expense!.update({ type: 'PLATFORM_BILLING' });
    await contexts.manuallyCreatedVirtualCardCharge.expense!.update({
      type: 'CHARGE',
      data: { isManualVirtualCardCharge: true },
    });
  });

  /**
   * A helper to run the same test on all contexts, to make sure they behave the same way
   * @param {(context: typeof contexts[keyof typeof contexts]) => Promise<void>} fn - The function to run for each context
   * @param {Partial<typeof contexts[keyof typeof contexts]>} options - The options to filter the contexts
   * @returns {Promise<void>}
   */
  const runForAllContexts = async (fn, options: { except?: unknown } = {}) => {
    for (const key in contexts) {
      if (contexts[key] !== options.except) {
        try {
          await fn(contexts[key]);
        } catch (e) {
          // Add context information to error message
          (e as Error).message = `Error in context ${key}: ${(e as Error).message}`;
          throw e;
        }
      }
    }
  };

  /** A helper to run the same test on all contexts, to make sure they behave the same way */
  const runEachForAllContexts = (fn, options: { except?: unknown } = {}) => {
    for (const key in contexts) {
      if (contexts[key] !== options.except) {
        fn(key);
      }
    }
  };

  const checkAllPermissions = async (fn, context) => {
    const { req, expense } = context;
    const promises = {};
    for (const key in req) {
      promises[key] = await Promise.resolve(fn(req[key], expense));
    }
    return promises;
  };

  const isPlatformGeneratedContext = context => ['settlement', 'platformBilling'].includes(context.name);

  /** Billed host / submitter cannot mutate platform invoices; only a platform admin can. */
  const platformGeneratedMutationPermissions = {
    public: false,
    randomUser: false,
    collectiveAdmin: false,
    collectiveAccountant: false,
    hostAdmin: false,
    hostAccountant: false,
    expenseOwner: false,
    limitedHostAdmin: false,
    platformAdmin: true,
  };

  /** Settlement approval is done by the billed fiscal host; amount edits stay platform-admin-only. */
  const settlementApprovePermissions = {
    ...platformGeneratedMutationPermissions,
    hostAdmin: true,
  };

  describe('canSeeExpenseAttachments', () => {
    describe('can see only with the allowed roles or host admin', () => {
      runEachForAllContexts(key => {
        it(key, async () => {
          const context = contexts[key];
          expect(await checkAllPermissions(canSeeExpenseAttachments, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: true,
            collectiveAccountant: true,
            hostAdmin: true,
            hostAccountant: true,
            limitedHostAdmin: false,
            expenseOwner: true,
            platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
          });
        });
      });
    });
  });

  describe('canSeeExpensePayoutMethodPrivateDetails', () => {
    describe('can see only with the allowed roles', () => {
      runEachForAllContexts(key => {
        it(key, async () => {
          const context = contexts[key];
          expect(await checkAllPermissions(canSeeExpensePayoutMethodPrivateDetails, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin:
              ['collectiveWithSpecialPayoutPolicy', 'selfHosted', 'virtualCard'].includes(context.name) &&
              context.name !== 'manuallyCreatedVirtualCardCharge',
            collectiveAccountant: context.name === 'selfHosted',
            hostAdmin: true,
            hostAccountant: true,
            expenseOwner: true,
            limitedHostAdmin: false,
            platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
          });
        });
      });
    });
  });

  describe('canSeeExpensePayoutMethodPrivateDetails: host resolution', () => {
    /** Creates a fiscal host with an admin and an accountant */
    const setupHost = async () => {
      const host = await fakeHost();
      const hostAdmin = await fakeUser();
      const hostAccountant = await fakeUser();
      await host.addUserWithRole(hostAdmin, 'ADMIN');
      await host.addUserWithRole(hostAccountant, 'ACCOUNTANT');
      await Promise.all([hostAdmin.populateRoles(), hostAccountant.populateRoles()]);
      return { host, hostAdmin, hostAccountant };
    };

    it('lets host admins and accountants see payout details on a project that inherits its host from its parent', async () => {
      const { host, hostAdmin, hostAccountant } = await setupHost();
      const parent = await fakeCollective({ HostCollectiveId: host.id });
      const project = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: null,
      });
      const expense = await fakeExpense({ CollectiveId: project.id });

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAdmin), expense)).to.be.true;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAccountant), expense)).to.be.true;
    });

    it('lets host admins and accountants see payout details on an event that inherits its host', async () => {
      const { host, hostAdmin, hostAccountant } = await setupHost();
      const parent = await fakeCollective({ HostCollectiveId: host.id });
      const event = await fakeCollective({
        type: CollectiveType.EVENT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: null,
      });
      const expense = await fakeExpense({ CollectiveId: event.id });

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAdmin), expense)).to.be.true;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAccountant), expense)).to.be.true;
    });

    it('lets host admins and accountants see payout details on an archived project', async () => {
      const { host, hostAdmin, hostAccountant } = await setupHost();
      const parent = await fakeCollective({ HostCollectiveId: host.id });
      const project = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: parent.id,
        HostCollectiveId: null,
        isActive: false,
        approvedAt: null,
        deactivatedAt: new Date(),
      });
      const expense = await fakeExpense({ CollectiveId: project.id });

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAdmin), expense)).to.be.true;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAccountant), expense)).to.be.true;
    });

    it('does not grant host permissions to admins or accountants while the host application is still pending', async () => {
      const { host, hostAdmin, hostAccountant } = await setupHost();
      const collective = await fakeCollective({
        HostCollectiveId: host.id,
        isActive: false,
        approvedAt: null,
      });
      const expense = await fakeExpense({ CollectiveId: collective.id });

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAdmin), expense)).to.be.false;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAccountant), expense)).to.be.false;
    });

    it('only lets the host that managed a paid expense see its payout details once the account changed hosts', async () => {
      const previousHost = await fakeHost();
      const newHost = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: previousHost.id });
      const expense = await fakeExpense({
        CollectiveId: collective.id,
        HostCollectiveId: previousHost.id,
        status: expenseStatus.PAID,
      });
      await collective.update({ HostCollectiveId: newHost.id, approvedAt: new Date(), isActive: true });

      const previousHostAdmin = await fakeUser();
      const newHostAdmin = await fakeUser();
      await previousHost.addUserWithRole(previousHostAdmin, 'ADMIN');
      await newHost.addUserWithRole(newHostAdmin, 'ADMIN');
      await Promise.all([previousHostAdmin.populateRoles(), newHostAdmin.populateRoles()]);

      // Reload the account so that the expense sees the new host
      expense.collective = await Collective.findByPk(collective.id);

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(previousHostAdmin), expense)).to.be.true;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(newHostAdmin), expense)).to.be.false;
    });
  });

  describe('canSeeExpensePayoutMethodPrivateDetails: charge without a virtual card', () => {
    it('has the same permissions as the other types of expenses', async () => {
      const [hostAdmin, collectiveAdmin, payee] = await Promise.all([fakeUser(), fakeUser(), fakeUser()]);
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
      const payoutMethod = await fakePayoutMethod({ CollectiveId: payee.CollectiveId });
      const expense = await fakeExpense({
        type: 'CHARGE',
        CollectiveId: collective.id,
        FromCollectiveId: payee.CollectiveId,
        UserId: payee.id,
        PayoutMethodId: payoutMethod.id,
      });
      await Promise.all([hostAdmin.populateRoles(), collectiveAdmin.populateRoles(), payee.populateRoles()]);

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(payee), expense)).to.be.true;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAdmin), expense)).to.be.true;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(collectiveAdmin), expense)).to.be.false;
    });
  });

  describe('canSeeExpensePayoutMethodPrivateDetails: payout method of a vendor', () => {
    it('is visible to the host only, for all the types of expenses', async () => {
      const [hostAdmin, collectiveAdmin, submitter] = await Promise.all([fakeUser(), fakeUser(), fakeUser()]);
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
      const vendor = await fakeVendor({ ParentCollectiveId: host.id });
      const payoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
      await Promise.all([hostAdmin.populateRoles(), collectiveAdmin.populateRoles(), submitter.populateRoles()]);

      for (const type of ['INVOICE', 'CHARGE'] as const) {
        // Until the payee submits it, a draft has its author as `FromCollectiveId`
        const draft = await fakeExpense({
          status: expenseStatus.DRAFT,
          type,
          CollectiveId: collective.id,
          UserId: submitter.id,
          FromCollectiveId: submitter.CollectiveId,
          PayoutMethodId: payoutMethod.id,
        });
        expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(submitter), draft)).to.be.false;
        expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(collectiveAdmin), draft)).to.be.false;
        expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAdmin), draft)).to.be.true;

        // Same once the vendor is deleted
        await vendor.destroy();
        expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(submitter), draft)).to.be.false;
        expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAdmin), draft)).to.be.true;
        await vendor.restore();
      }
    });

    it('follows the usual permissions if it belongs to another deleted account', async () => {
      const submitter = await fakeUser();
      const deletedAccount = await fakeCollective({ deletedAt: new Date() });
      const payoutMethod = await fakePayoutMethod({ CollectiveId: deletedAccount.id });
      const draft = await fakeExpense({
        UserId: submitter.id,
        FromCollectiveId: submitter.CollectiveId,
        PayoutMethodId: payoutMethod.id,
        status: expenseStatus.DRAFT,
      });
      await submitter.populateRoles();

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(submitter), draft)).to.be.true;
    });

    it('is visible to the host of the vendor, not to another one', async () => {
      const [hostAdmin, otherHostAdmin, submitter] = await Promise.all([fakeUser(), fakeUser(), fakeUser()]);
      const host = await fakeHost({ admin: hostAdmin });
      const otherHost = await fakeHost({ admin: otherHostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: otherHost.id });
      const vendor = await fakeVendor({ ParentCollectiveId: host.id });
      const payoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
      const expenseValues = {
        CollectiveId: collective.id,
        UserId: submitter.id,
        FromCollectiveId: vendor.id,
        PayoutMethodId: payoutMethod.id,
      };
      const pendingExpense = await fakeExpense({ ...expenseValues, status: expenseStatus.PENDING });
      const paidExpense = await fakeExpense({
        ...expenseValues,
        status: expenseStatus.PAID,
        HostCollectiveId: host.id,
      });
      await Promise.all([hostAdmin.populateRoles(), otherHostAdmin.populateRoles()]);

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(otherHostAdmin), pendingExpense)).to.be.false;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(otherHostAdmin), paidExpense)).to.be.false;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(hostAdmin), paidExpense)).to.be.true;

      // Same once the vendor is deleted
      await vendor.destroy();
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(otherHostAdmin), pendingExpense)).to.be.false;
      await vendor.restore();

      // Each host sees the details of its own vendors
      await vendor.update({ ParentCollectiveId: otherHost.id });
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(otherHostAdmin), pendingExpense)).to.be.true;
    });
  });

  describe('canSeeExpensePayoutMethodPrivateDetails: COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS policy', () => {
    const policyData = { policies: { [POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]: true } };

    /** Creates an account with the policy enabled, and returns a fresh request for its admin */
    const setup = async (accountValues = {}) => {
      const host = await fakeHost();
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: host.id, data: policyData, ...accountValues });
      await collective.addUserWithRole(collectiveAdmin, 'ADMIN');
      await collectiveAdmin.populateRoles();
      return { host, collective, collectiveAdmin, getReq: () => makeRequest(collectiveAdmin) };
    };

    it('lets collective admins see payout details of the expenses managed by the host that approved the account', async () => {
      const { host, collective, getReq } = await setup();
      const pendingExpense = await fakeExpense({
        CollectiveId: collective.id,
        HostCollectiveId: null,
        status: expenseStatus.PENDING,
      });
      const paidExpense = await fakeExpense({
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        status: expenseStatus.PAID,
      });

      expect(await canSeeExpensePayoutMethodPrivateDetails(getReq(), pendingExpense)).to.be.true;
      expect(await canSeeExpensePayoutMethodPrivateDetails(getReq(), paidExpense)).to.be.true;
    });

    it('lets collective admins see payout details of the expenses of projects and events', async () => {
      const { collective, collectiveAdmin } = await setup();
      const project = await fakeProject({ ParentCollectiveId: collective.id });
      const event = await fakeEvent({ ParentCollectiveId: collective.id });
      const projectExpense = await fakeExpense({ CollectiveId: project.id, status: expenseStatus.PENDING });
      const eventExpense = await fakeExpense({ CollectiveId: event.id, status: expenseStatus.PENDING });

      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(collectiveAdmin), projectExpense)).to.be.true;
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(collectiveAdmin), eventExpense)).to.be.true;
    });

    it('does not apply while the host application is still pending', async () => {
      const { collective, getReq } = await setup({ isActive: false, approvedAt: null });
      const expense = await fakeExpense({
        CollectiveId: collective.id,
        HostCollectiveId: null,
        status: expenseStatus.PENDING,
      });

      expect(await canSeeExpensePayoutMethodPrivateDetails(getReq(), expense)).to.be.false;
    });

    it('does not apply to expenses paid by a previous host', async () => {
      const { collective, getReq } = await setup();
      const previousHost = await fakeHost();
      const previousHostAdmin = await fakeUser();
      await previousHost.addUserWithRole(previousHostAdmin, 'ADMIN');
      await previousHostAdmin.populateRoles();
      const expense = await fakeExpense({
        CollectiveId: collective.id,
        HostCollectiveId: previousHost.id,
        status: expenseStatus.PAID,
      });

      expect(await canSeeExpensePayoutMethodPrivateDetails(getReq(), expense)).to.be.false;
      // The host that paid the expense keeps its access
      expect(await canSeeExpensePayoutMethodPrivateDetails(makeRequest(previousHostAdmin), expense)).to.be.true;
    });
  });

  describe('canSeeExpenseInvoiceInfo', () => {
    it('can see only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        expect(await checkAllPermissions(canSeeExpenseInvoiceInfo, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: true,
          collectiveAccountant: true,
          hostAdmin: true,
          hostAccountant: true,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });

    describe('when the payee account was deleted', () => {
      it('does not recognise the submitter nor the former payee admins as owners, without crashing', async () => {
        const submitter = await fakeUser();
        const payeeAdmin = await fakeUser();
        const payee = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin: payeeAdmin });
        const expense = await fakeExpense({ UserId: submitter.id, FromCollectiveId: payee.id });
        await payee.destroy();
        const reloadedExpense = await models.Expense.findByPk(expense.id);
        expect(await canSeeExpenseInvoiceInfo(makeRequest(submitter), reloadedExpense)).to.be.false;
        expect(await canSeeExpenseInvoiceInfo(makeRequest(payeeAdmin), reloadedExpense)).to.be.false;
      });
    });
  });

  describe('canSeeExpensePayeeLocation', () => {
    it('can see only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        expect(await checkAllPermissions(canSeeExpensePayeeLocation, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: true,
          collectiveAccountant: true,
          hostAdmin: true,
          hostAccountant: true,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });
  });

  describe('canSeeExpenseDraftPrivateDetails', () => {
    it('can see only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        expect(await checkAllPermissions(canSeeExpenseDraftPrivateDetails, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: true,
          collectiveAccountant: true,
          hostAdmin: true,
          hostAccountant: true,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });

    it('can see if context permission is set (in case user provided the correct draft key', async () => {
      // Using a new context to make sure we don't pollute another request's context
      const context = await prepareContext();
      const { req, expense } = context;
      allowContextPermission(
        withContextPermissions(req),
        PERMISSION_TYPE.SEE_EXPENSE_DRAFT_PRIVATE_DETAILS,
        expense.id,
      );
      expect(await canSeeExpenseDraftPrivateDetails(withContextPermissions(req), expense)).to.be.true;
    });
  });

  describe('canSeeExpenseDraftPayoutMethod', () => {
    it('has the same rules as the payout method of a submitted expense', async () => {
      await runForAllContexts(async context => {
        const expectedPermissions = await checkAllPermissions(canSeeExpensePayoutMethodPrivateDetails, context);
        expect(await checkAllPermissions(canSeeExpenseDraftPayoutMethod, context)).to.deep.equal(expectedPermissions);
      });
    });

    it('can also be seen by the invited payee, and with the correct draft key', async () => {
      const { req, expense } = await prepareContext();
      const payee = await fakeUser();
      await payee.populateRoles();
      await expense.update({ status: 'DRAFT', data: { payee: payee.collective!.minimal } });
      expect(await canSeeExpenseDraftPayoutMethod(makeRequest(payee), expense)).to.be.true;

      expect(await canSeeExpenseDraftPayoutMethod(req.public, expense)).to.be.false;
      allowContextPermission(req.public, PERMISSION_TYPE.SEE_EXPENSE_DRAFT_PRIVATE_DETAILS, expense.id);
      expect(await canSeeExpenseDraftPayoutMethod(req.public, expense)).to.be.true;
    });
  });

  describe('canEditExpense', () => {
    it('only if not processing, paid or scheduled for payment', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;
        const isVirtualCard = expense.type === 'CHARGE';
        const isPlatformGenerated = isPlatformGeneratedContext(context);
        const editorReq = isPlatformGenerated ? req.platformAdmin : req.hostAdmin;
        await expense.update({ status: 'PENDING' });
        expect(await canEditExpense(editorReq, expense)).to.be.true;
        if (isPlatformGenerated) {
          expect(await canEditExpense(req.hostAdmin, expense)).to.be.false;
        }
        await expense.update({ status: 'APPROVED' });
        expect(await canEditExpense(editorReq, expense)).to.be.true;
        if (isPlatformGenerated) {
          expect(await canEditExpense(req.hostAdmin, expense)).to.be.false;
        }
        await expense.update({ status: 'ERROR' });
        expect(await canEditExpense(editorReq, expense)).to.be.true;
        await expense.update({ status: 'REJECTED' });
        expect(await canEditExpense(editorReq, expense)).to.be.true;
        await expense.update({ status: 'PROCESSING' });

        // Can still edit processing/paid expenses if it's a virtual card
        if (isVirtualCard) {
          expect(await canEditExpense(req.hostAdmin, expense)).to.be.true;
          await expense.update({ status: 'PAID' });
          expect(await canEditExpense(req.hostAdmin, expense)).to.be.true;
        } else {
          expect(await canEditExpense(editorReq, expense)).to.be.false;
          await expense.update({ status: 'PAID' });
          expect(await canEditExpense(editorReq, expense)).to.be.false;
        }

        await expense.update({ status: 'DRAFT' });
        expect(await canEditExpense(editorReq, expense)).to.be.true;
        if (isPlatformGenerated) {
          expect(await canEditExpense(req.hostAdmin, expense)).to.be.false;
        }
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await canEditExpense(editorReq, expense)).to.be.false;
      });
    });

    it('can edit virtual card charges', async () => {
      await contexts.virtualCard.expense!.update({ status: 'PROCESSING' });
      expect(await checkAllPermissions(canEditExpense, contexts.virtualCard)).to.deep.equal({
        public: false,
        randomUser: false,
        collectiveAdmin: true,
        collectiveAccountant: false,
        hostAdmin: true,
        hostAccountant: false,
        expenseOwner: true,
        limitedHostAdmin: false,
        platformAdmin: false,
      });
    });

    it('can edit expense if user is the draft payee', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        const expensePayee = await fakeUser();
        await expensePayee.populateRoles();
        await expense.update({ status: 'DRAFT', data: { payee: { id: expensePayee.collective!.id } } });
        if (isPlatformGeneratedContext(context)) {
          expect(await canEditExpense(makeRequest(expensePayee), expense)).to.be.false;
          expect(await canEditExpense(context.req.platformAdmin, expense)).to.be.true;
        } else {
          expect(await canEditExpense(makeRequest(expensePayee), expense)).to.be.true;
        }
      });
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        await context.expense.update({ status: 'REJECTED' });
        expect(await checkAllPermissions(canEditExpense, contexts.normal)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: true,
          collectiveAccountant: false,
          hostAdmin: true,
          hostAccountant: false,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: false,
        });
      });
    });
  });

  describe('canEditExpenseTags', () => {
    it('only if not processing, paid, draft or scheduled for payment', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;

        // Can always edit tags if collective admin
        for (const status of Object.values(expenseStatus)) {
          await expense.update({ status });
          expect(await canEditExpenseTags(req.hostAdmin, expense)).to.be.true;
        }

        // But owner can't update them if it's paid
        await expense.update({ status: 'PAID' });
        expect(await canEditExpenseTags(req.expenseOwner, expense)).to.be.false;
      });
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });
        expect(await checkAllPermissions(canEditExpenseTags, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: true,
          collectiveAccountant: false,
          hostAdmin: true,
          hostAccountant: false,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });
  });

  describe('canEditExpenseAccountingCategory', () => {
    it('denies new host admin when expense was paid by a different host (collective changed hosts)', async () => {
      const oldHost = await fakeHost();
      const newHost = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: oldHost.id });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const expense = await fakeExpense({
        CollectiveId: collective.id,
        HostCollectiveId: oldHost.id,
        status: 'PAID',
        PayoutMethodId: payoutMethod.id,
      });

      await fakePlatformSubscription({
        CollectiveId: oldHost.id,
        plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
      });
      await fakePlatformSubscription({
        CollectiveId: newHost.id,
        plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
      });

      const oldHostAdmin = await fakeUser();
      const newHostAdmin = await fakeUser();
      await oldHost.addUserWithRole(oldHostAdmin, 'ADMIN');
      await newHost.addUserWithRole(newHostAdmin, 'ADMIN');
      await Promise.all([oldHostAdmin, newHostAdmin].map(u => u.populateRoles()));

      await collective.update({ HostCollectiveId: newHost.id });
      await expense.reload({ include: [{ association: 'collective' }] });

      expect(await canEditExpenseAccountingCategory(makeRequest(oldHostAdmin), expense)).to.be.true;

      expect(await canEditExpenseAccountingCategory(makeRequest(newHostAdmin), expense)).to.be.false;

      expect(
        await getApolloErrorCode(canEditExpenseAccountingCategory(makeRequest(newHostAdmin), expense, { throw: true })),
      ).to.equal(EXPENSE_PERMISSION_ERROR_CODES.EXPENSE_BELONGS_TO_DIFFERENT_HOST);
    });
  });

  describe('canEditTitle', () => {
    it('only if expense is in PENDING, APPROVED, or INCOMPLETE status', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;
        const isPlatformGenerated = isPlatformGeneratedContext(context);
        const editorReq = isPlatformGenerated ? req.platformAdmin : req.expenseOwner;

        // Expense owner can edit title only in specific statuses
        await expense.update({ status: 'PAID' });
        expect(await canEditTitle(editorReq, expense)).to.be.false;
        await expense.update({ status: 'PROCESSING' });
        expect(await canEditTitle(editorReq, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canEditTitle(editorReq, expense)).to.be.false;
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await canEditTitle(editorReq, expense)).to.be.false;

        // Expense owner can edit in allowed statuses
        await expense.update({ status: 'PENDING' });
        expect(await canEditTitle(editorReq, expense)).to.be.true;
        await expense.update({ status: 'INCOMPLETE' });
        expect(await canEditTitle(editorReq, expense)).to.be.true;
        if (isPlatformGenerated) {
          expect(await canEditTitle(req.expenseOwner, expense)).to.be.false;
          expect(await canEditTitle(req.hostAdmin, expense)).to.be.false;
        }
      });
    });

    it('only with the allowed roles in PENDING status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });
        expect(await checkAllPermissions(canEditTitle, context)).to.deep.equal(
          isPlatformGeneratedContext(context)
            ? platformGeneratedMutationPermissions
            : {
                public: false,
                randomUser: false,
                collectiveAdmin: true,
                collectiveAccountant: false,
                hostAdmin: context.isSelfHosted,
                hostAccountant: false,
                expenseOwner: true,
                limitedHostAdmin: false,
                platformAdmin: false,
              },
        );
      });
    });

    it('only with the allowed roles in APPROVED status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'APPROVED' });
        expect(await checkAllPermissions(canEditTitle, context)).to.deep.equal(
          isPlatformGeneratedContext(context)
            ? platformGeneratedMutationPermissions
            : {
                public: false,
                randomUser: false,
                collectiveAdmin: true,
                collectiveAccountant: false,
                hostAdmin: true,
                hostAccountant: false,
                expenseOwner: true,
                limitedHostAdmin: false,
                platformAdmin: false,
              },
        );
      });
    });

    it('only with the allowed roles in INCOMPLETE status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'INCOMPLETE' });
        expect(await checkAllPermissions(canEditTitle, context)).to.deep.equal(
          isPlatformGeneratedContext(context)
            ? platformGeneratedMutationPermissions
            : {
                public: false,
                randomUser: false,
                collectiveAdmin: true,
                collectiveAccountant: false,
                hostAdmin: true,
                hostAccountant: false,
                expenseOwner: true,
                limitedHostAdmin: false,
                platformAdmin: false,
              },
        );
      });
    });
  });

  describe('canEditType', () => {
    it('only with the allowed roles in PENDING status and of type INVOICE or RECEIPT', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        const isVirtualCard = expense.type === 'CHARGE';

        if (isVirtualCard) {
          await expense.update({ status: 'PENDING' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: false,
            collectiveAccountant: false,
            hostAdmin: false,
            hostAccountant: false,
            expenseOwner: false,
            limitedHostAdmin: false,
            platformAdmin: false,
          });
        } else {
          await expense.update({ status: 'PENDING', type: 'RECEIPT' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: true,
            collectiveAccountant: false,
            hostAdmin: context.isSelfHosted,
            hostAccountant: false,
            expenseOwner: true,
            limitedHostAdmin: false,
            platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
          });

          await expense.update({ status: 'PENDING', type: 'INVOICE' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: true,
            collectiveAccountant: false,
            hostAdmin: context.isSelfHosted,
            hostAccountant: false,
            expenseOwner: true,
            limitedHostAdmin: false,
            platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
          });

          await expense.update({ status: 'PENDING', type: 'UNCLASSIFIED' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: false,
            collectiveAccountant: false,
            hostAdmin: false,
            hostAccountant: false,
            expenseOwner: false,
            limitedHostAdmin: false,
            platformAdmin: false,
          });
        }
      });
    });

    it('only with the allowed roles in APPROVED status and of type INVOICE or RECEIPT', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;

        if (['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type)) {
          // A virtual card is never supposed to be in an APPROVED state...
          await expense.update({ status: 'APPROVED' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: false,
            collectiveAccountant: false,
            hostAdmin: false,
            hostAccountant: false,
            expenseOwner: false,
            limitedHostAdmin: false,
            platformAdmin: false,
          });
        } else {
          await expense.update({ status: 'APPROVED', type: 'RECEIPT' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: context.isSelfHosted,
            collectiveAccountant: false,
            hostAdmin: true,
            hostAccountant: false,
            expenseOwner: true,
            limitedHostAdmin: false,
            platformAdmin: false,
          });

          await expense.update({ status: 'APPROVED', type: 'INVOICE' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: context.isSelfHosted,
            collectiveAccountant: false,
            hostAdmin: true,
            hostAccountant: false,
            expenseOwner: true,
            limitedHostAdmin: false,
            platformAdmin: false,
          });

          await expense.update({ status: 'APPROVED', type: 'UNCLASSIFIED' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: false,
            collectiveAccountant: false,
            hostAdmin: false,
            hostAccountant: false,
            expenseOwner: false,
            limitedHostAdmin: false,
            platformAdmin: false,
          });
        }
      });
    });

    it('only with the allowed roles in INCOMPLETE status and of type INVOICE or RECEIPT', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;

        const isVirtualCard = expense.type === 'CHARGE';

        if (isVirtualCard) {
          await expense.update({ status: 'INCOMPLETE' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: false,
            collectiveAccountant: false,
            hostAdmin: false,
            hostAccountant: false,
            expenseOwner: false,
            limitedHostAdmin: false,
            platformAdmin: false,
          });
        } else {
          await expense.update({ status: 'INCOMPLETE', type: 'RECEIPT' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: context.isSelfHosted,
            collectiveAccountant: false,
            hostAdmin: true,
            hostAccountant: false,
            expenseOwner: true,
            limitedHostAdmin: false,
            platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
          });

          await expense.update({ status: 'INCOMPLETE', type: 'INVOICE' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: context.isSelfHosted,
            collectiveAccountant: false,
            hostAdmin: true,
            hostAccountant: false,
            expenseOwner: true,
            limitedHostAdmin: false,
            platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
          });

          await expense.update({ status: 'INCOMPLETE', type: 'UNCLASSIFIED' });
          expect(await checkAllPermissions(canEditType, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: false,
            collectiveAccountant: false,
            hostAdmin: false,
            hostAccountant: false,
            expenseOwner: false,
            limitedHostAdmin: false,
            platformAdmin: false,
          });
        }
      });
    });
  });

  describe('canEditPaidBy', () => {
    it('only if expense is in PENDING, APPROVED, or INCOMPLETE status', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;

        // Cannot edit paidBy in disallowed statuses
        await expense.update({ status: 'PAID' });
        expect(await canEditPaidBy(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'PROCESSING' });
        expect(await canEditPaidBy(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canEditPaidBy(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await canEditPaidBy(req.expenseOwner, expense)).to.be.false;

        // Can edit paidBy in allowed statuses
        if (!['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type)) {
          await expense.update({ status: 'PENDING' });
          expect(await canEditPaidBy(req.expenseOwner, expense)).to.be.true;
          await expense.update({ status: 'INCOMPLETE' });
          expect(await canEditPaidBy(req.expenseOwner, expense)).to.be.true;
        } else {
          await expense.update({ status: 'PENDING' });
          expect(await canEditPaidBy(req.expenseOwner, expense)).to.be.false;
          await expense.update({ status: 'INCOMPLETE' });
          expect(await canEditPaidBy(req.expenseOwner, expense)).to.be.false;
        }
      });
    });

    it('only with the allowed roles in PENDING status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });

        expect(await checkAllPermissions(canEditPaidBy, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: !['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type),
          collectiveAccountant: false,
          hostAdmin: context.isSelfHosted,
          hostAccountant: false,
          expenseOwner: !['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type),
          limitedHostAdmin: false,
          platformAdmin: false,
        });
      });
    });

    it('only with the allowed roles in APPROVED status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'APPROVED' });

        expect(await checkAllPermissions(canEditPaidBy, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: context.isSelfHosted,
          collectiveAccountant: false,
          hostAdmin: !['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type),
          hostAccountant: false,
          expenseOwner: false,
          limitedHostAdmin: false,
          platformAdmin: false,
        });
      });
    });

    it('only with the allowed roles in INCOMPLETE status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'INCOMPLETE' });

        expect(await checkAllPermissions(canEditPaidBy, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: context.isSelfHosted,
          collectiveAccountant: false,
          hostAdmin: !['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type),
          hostAccountant: false,
          expenseOwner: !['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type),
          limitedHostAdmin: false,
          platformAdmin: false,
        });
      });
    });
  });

  describe('canEditPayee', () => {
    it('only if expense is in one of the allowed status', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;

        // Cannot edit payee in disallowed statuses
        await expense.update({ status: 'PAID' });
        expect(await canEditPayee(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'PROCESSING' });
        expect(await canEditPayee(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canEditPayee(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await canEditPayee(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'INCOMPLETE' });
        expect(await canEditPayee(req.expenseOwner, expense)).to.be.true;

        // Can edit payee only in PENDING status
        await expense.update({ status: 'APPROVED' });
        expect(await canEditPayee(req.expenseOwner, expense)).to.be.true;
        await expense.update({ status: 'PENDING' });
        expect(await canEditPayee(req.expenseOwner, expense)).to.be.true;
      });
    });

    it('only the expense owner can edit the payee', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });

        expect(await checkAllPermissions(canEditPayee, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: false,
          collectiveAccountant: false,
          hostAdmin: false,
          hostAccountant: false,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });
  });

  describe('canEditPayoutMethod', () => {
    it('only if expense is in PENDING or INCOMPLETE status', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;

        // Cannot edit payout method in disallowed statuses
        await expense.update({ status: 'PAID' });
        expect(await canEditPayoutMethod(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'PROCESSING' });
        expect(await canEditPayoutMethod(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canEditPayoutMethod(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await canEditPayoutMethod(req.expenseOwner, expense)).to.be.false;

        // Can edit payout method in allowed statuses
        await expense.update({ status: 'APPROVED' });
        expect(await canEditPayoutMethod(req.expenseOwner, expense)).to.be.true;
        await expense.update({ status: 'PENDING' });
        expect(await canEditPayoutMethod(req.expenseOwner, expense)).to.be.true;
        await expense.update({ status: 'INCOMPLETE' });
        expect(await canEditPayoutMethod(req.expenseOwner, expense)).to.be.true;
      });
    });

    it('only the expense owner can edit the payout method', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });

        expect(await checkAllPermissions(canEditPayoutMethod, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: false,
          collectiveAccountant: false,
          hostAdmin: false,
          hostAccountant: false,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });
  });

  describe('canEditItems', () => {
    it('only if expense is in PENDING, APPROVED, or INCOMPLETE status', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;
        const isPlatformGenerated = isPlatformGeneratedContext(context);
        const editorReq = isPlatformGenerated ? req.platformAdmin : req.expenseOwner;

        // Cannot edit items in disallowed statuses
        await expense.update({ status: 'PAID' });
        expect(await canEditItems(editorReq, expense)).to.be.false;
        await expense.update({ status: 'PROCESSING' });
        expect(await canEditItems(editorReq, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canEditItems(editorReq, expense)).to.be.false;
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await canEditItems(editorReq, expense)).to.be.false;

        // Owner can edit items in PENDING, APPROVED or INCOMPLETE statuses
        await expense.update({ status: 'PENDING' });
        expect(await canEditItems(editorReq, expense)).to.be.true;
        await expense.update({ status: 'INCOMPLETE' });
        expect(await canEditItems(editorReq, expense)).to.be.true;
        await expense.update({ status: 'APPROVED' });
        expect(await canEditItems(editorReq, expense)).to.be.true;

        if (isPlatformGenerated) {
          expect(await canEditItems(req.expenseOwner, expense)).to.be.false;
          expect(await canEditItems(req.hostAdmin, expense)).to.be.false;
          expect(await canEditItems(req.collectiveAdmin, expense)).to.be.false;
        } else {
          expect(await canEditItems(req.hostAdmin, expense)).to.be.true;
        }
      });
    });

    it('only with the allowed roles in PENDING status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });

        expect(await checkAllPermissions(canEditItems, context)).to.deep.equal(
          isPlatformGeneratedContext(context)
            ? platformGeneratedMutationPermissions
            : {
                public: false,
                randomUser: false,
                collectiveAdmin: true,
                collectiveAccountant: false,
                hostAdmin: context.isSelfHosted,
                hostAccountant: false,
                expenseOwner: true,
                limitedHostAdmin: false,
                platformAdmin: false,
              },
        );
      });
    });

    it('only with the allowed roles in APPROVED status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'APPROVED' });
        expect(await checkAllPermissions(canEditItems, context)).to.deep.equal(
          isPlatformGeneratedContext(context)
            ? platformGeneratedMutationPermissions
            : {
                public: false,
                randomUser: false,
                collectiveAdmin: context.isSelfHosted,
                collectiveAccountant: false,
                hostAdmin: true,
                hostAccountant: false,
                expenseOwner: true,
                limitedHostAdmin: false,
                platformAdmin: false,
              },
        );
      });
    });

    it('only with the allowed roles in INCOMPLETE status', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'INCOMPLETE' });

        expect(await checkAllPermissions(canEditItems, context)).to.deep.equal(
          isPlatformGeneratedContext(context)
            ? platformGeneratedMutationPermissions
            : {
                public: false,
                randomUser: false,
                collectiveAdmin: context.isSelfHosted,
                collectiveAccountant: false,
                hostAdmin: true,
                hostAccountant: false,
                expenseOwner: true,
                limitedHostAdmin: false,
                platformAdmin: false,
              },
        );
      });
    });
  });

  describe('canAttachReceipts', () => {
    it('only if expense is of type CHARGE and in PAID or PROCESSING status', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;

        // Cannot attach receipts in disallowed statuses
        await expense.update({ status: 'PENDING' });
        expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'APPROVED' });
        expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'INCOMPLETE' });
        expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.false;

        const isVirtualCard = expense.type === 'CHARGE';
        if (isVirtualCard) {
          // Can attach receipts in allowed statuses if it is a virtual card
          await expense.update({ status: 'PAID' });
          expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.true;
          await expense.update({ status: 'PROCESSING' });
          expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.true;
        } else {
          // But not if it is not a virtual card
          await expense.update({ status: 'PAID' });
          expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.false;
          await expense.update({ status: 'PROCESSING' });
          expect(await canAttachReceipts(req.expenseOwner, expense)).to.be.false;
        }
      });
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PAID' });

        const isVirtualCard = expense.type === 'CHARGE';

        expect(await checkAllPermissions(canAttachReceipts, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: isVirtualCard,
          collectiveAccountant: false,
          hostAdmin: isVirtualCard,
          hostAccountant: false,
          expenseOwner: isVirtualCard,
          limitedHostAdmin: false,
          platformAdmin: false,
        });
      });
    });
  });

  describe('canEditItemDescription', () => {
    it('only if expense is of type CHARGE and in PAID or PROCESSING status', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;

        // Cannot edit item description in disallowed statuses
        await expense.update({ status: 'PENDING' });
        expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'APPROVED' });
        expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.false;
        await expense.update({ status: 'INCOMPLETE' });
        expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.false;

        const isVirtualCard = expense.type === 'CHARGE';

        if (isVirtualCard) {
          // Can edit item description in allowed statuses
          await expense.update({ status: 'PAID' });
          expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.true;
          await expense.update({ status: 'PROCESSING' });
          expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.true;
        } else {
          // But not if it is not a CHARGE
          await expense.update({ status: 'PAID' });
          expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.false;
          await expense.update({ status: 'PROCESSING' });
          expect(await canEditItemDescription(req.expenseOwner, expense)).to.be.false;
        }
      });
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PAID' });
        const isVirtualCard = expense.type === 'CHARGE';

        expect(await checkAllPermissions(canEditItemDescription, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: isVirtualCard,
          collectiveAccountant: false,
          hostAdmin: isVirtualCard,
          hostAccountant: false,
          expenseOwner: isVirtualCard,
          limitedHostAdmin: false,
          platformAdmin: false,
        });
      });
    });
  });

  describe('canDeleteExpense', () => {
    it('only if rejected', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;
        await expense.update({ status: 'PENDING' });
        expect(await canDeleteExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'APPROVED' });
        expect(await canDeleteExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'PROCESSING' });
        expect(await canDeleteExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'ERROR' });
        expect(await canDeleteExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'PAID' });
        expect(await canDeleteExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canDeleteExpense(req.hostAdmin, expense)).to.be.true;
      });
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'REJECTED' });
        expect(await checkAllPermissions(canDeleteExpense, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: true,
          collectiveAccountant: false,
          hostAdmin: true,
          hostAccountant: false,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });

    it('can delete PENDING and DRAFT expenses if the user is the owner', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });
        expect(await checkAllPermissions(canDeleteExpense, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: false,
          collectiveAccountant: false,
          hostAdmin: false,
          hostAccountant: false,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });

      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'DRAFT' });
        expect(await checkAllPermissions(canDeleteExpense, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: true,
          collectiveAccountant: false,
          hostAdmin: true,
          hostAccountant: false,
          expenseOwner: true,
          limitedHostAdmin: false,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });

    it('lets collective and host admins delete DRAFT expenses when called with { throw: true }', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;
        await expense.update({ status: 'DRAFT' });
        expect(await canDeleteExpense(req.collectiveAdmin, expense, { throw: true })).to.be.true;
        expect(await canDeleteExpense(req.hostAdmin, expense, { throw: true })).to.be.true;
        expect(await getApolloErrorCode(canDeleteExpense(req.randomUser, expense, { throw: true }))).to.equal(
          'MINIMAL_CONDITION_NOT_MET',
        );
      });
    });
  });

  describe('canPayExpense', () => {
    it('only if approved or error', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;
        await expense.update({ status: 'PENDING' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'APPROVED' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.eq(context.expense.type !== 'CHARGE');
        await expense.update({ status: 'PROCESSING' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'ERROR' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.eq(context.expense.type !== 'CHARGE');
        await expense.update({ status: 'PAID' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.be.false;
      });
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'APPROVED' });
        expect(await checkAllPermissions(canPayExpense, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: context.isSelfHosted ? true : false,
          hostAdmin: expense.type !== 'CHARGE',
          expenseOwner: false,
          limitedHostAdmin: false,
          collectiveAccountant: false,
          hostAccountant: false,
          platformAdmin: false,
        });
      });
    });

    it('only by the host that manages the payee if it is a vendor, the other hosts can record a payment', async () => {
      const [hostAdmin, otherHostAdmin] = await Promise.all([fakeUser(), fakeUser()]);
      const host = await fakeHost({ admin: hostAdmin });
      const otherHost = await fakeHost({ admin: otherHostAdmin });
      const vendor = await fakeVendor({ ParentCollectiveId: host.id });
      const payoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
      const [expense, otherHostExpense] = await Promise.all(
        [host, otherHost].map(async ({ id }) =>
          fakeExpense({
            CollectiveId: (await fakeCollective({ HostCollectiveId: id })).id,
            FromCollectiveId: vendor.id,
            PayoutMethodId: payoutMethod.id,
            status: 'APPROVED',
          }),
        ),
      );
      await Promise.all([hostAdmin.populateRoles(), otherHostAdmin.populateRoles()]);

      expect(await canPayExpense(makeRequest(hostAdmin), expense)).to.be.true;
      expect(await canPayExpense(makeRequest(otherHostAdmin), otherHostExpense)).to.be.false;
      expect(await canMarkAsPaid(makeRequest(otherHostAdmin), otherHostExpense)).to.be.true;
    });
  });

  describe('canMarkAsPaid', () => {
    it('only if approved or error', async () => {
      await runForAllContexts(async context => {
        const { expense, req } = context;
        await expense.update({ status: 'PENDING' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'APPROVED' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.eq(context.expense.type !== 'CHARGE');
        await expense.update({ status: 'PROCESSING' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'ERROR' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.eq(context.expense.type !== 'CHARGE');
        await expense.update({ status: 'PAID' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.be.false;
        await expense.update({ status: 'REJECTED' });
        expect(await canPayExpense(req.hostAdmin, expense)).to.be.false;
      });
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'APPROVED' });
        await expense.reload();
        expect(await checkAllPermissions(canMarkAsPaid, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: context.isSelfHosted ? true : false,
          hostAdmin: expense.type !== 'CHARGE' || !!expense.data?.isManualVirtualCardCharge,
          expenseOwner: false,
          limitedHostAdmin: false,
          collectiveAccountant: false,
          hostAccountant: false,
          platformAdmin: false,
        });
      });
    });
  });

  describe('when the host is blocked for unpaid platform billing', () => {
    let host: Collective, collective: Collective, hostAdmin, req: Request, expense;

    before(async () => {
      host = await fakeHost();
      collective = await fakeCollective({ HostCollectiveId: host.id });
      hostAdmin = await fakeUser();
      await host.addUserWithRole(hostAdmin, 'ADMIN');
      await hostAdmin.populateRoles();
      req = makeRequest(hostAdmin);
      expense = await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED', type: 'INVOICE' });
    });

    const setBlocked = async isBlocked => {
      await host.update({ data: { ...host.data, isBlockedForUnpaidPlatformBilling: isBlocked } });
      expense.host = undefined;
      expense.collective = await models.Collective.findByPk(collective.id, { include: [{ association: 'host' }] });
    };

    beforeEach(async () => {
      await setBlocked(true);
    });

    afterEach(async () => {
      await setBlocked(false);
    });

    it('cannot pay a regular expense', async () => {
      await expense.update({ type: 'INVOICE' });
      expect(await canPayExpense(req, expense)).to.be.false;
      expect(await canMarkAsPaid(req, expense)).to.be.false;
    });

    it('throws when canMarkAsPaid is called with { throw: true }', async () => {
      await expense.update({ type: 'INVOICE' });
      let error;
      try {
        await canMarkAsPaid(req, expense, { throw: true });
      } catch (e) {
        error = e;
      }
      expect(error).to.exist;
      expect(error.message).to.include('Host cannot pay expenses');
    });

    it('can still pay settlements and platform bills owed to the platform', async () => {
      await expense.update({ type: 'SETTLEMENT' });
      expect(await canPayExpense(req, expense)).to.be.true;
      await expense.update({ type: 'PLATFORM_BILLING' });
      expect(await canPayExpense(req, expense)).to.be.true;
    });

    it('can pay a regular expense once unblocked', async () => {
      await setBlocked(false);
      await expense.update({ type: 'INVOICE' });
      expect(await canPayExpense(req, expense)).to.be.true;
    });
  });

  describe('canApprove', () => {
    it('only if pending or rejected', async () => {
      const { expense, req } = contexts.normal;
      await expense!.update({ status: 'PENDING' });
      expect(await canApprove(req.hostAdmin, expense)).to.be.true;
      await expense!.update({ status: 'APPROVED' });
      expect(await canApprove(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PROCESSING' });
      expect(await canApprove(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'ERROR' });
      expect(await canApprove(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PAID' });
      expect(await canApprove(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'REJECTED' });
      expect(await canApprove(req.hostAdmin, expense)).to.be.true;
    });
    it('lets the billed host approve a settlement, including against a per-host platform-tips account', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost();
      await host.addUserWithRole(hostAdmin, 'ADMIN');
      await hostAdmin.populateRoles();

      const platformAccount = await fakeCollective({
        type: CollectiveType.PLATFORM,
        ParentCollectiveId: host.id,
        HostCollectiveId: host.id,
        isActive: true,
      });
      const expense = await fakeExpense({
        CollectiveId: platformAccount.id,
        HostCollectiveId: host.id,
        type: 'SETTLEMENT',
        status: 'PENDING',
      });

      expect(await canApprove(makeRequest(hostAdmin), expense)).to.be.true;
    });
    it('lets a platform admin approve a settlement billed against the per-host platform-tips account', async () => {
      const platform = await getOrCreatePlatformAccount();
      const platformAdmin = await fakeUser();
      await platform.addUserWithRole(platformAdmin, 'ADMIN');
      await platformAdmin.populateRoles();

      const host = await fakeHost();
      const platformAccount = await fakeCollective({
        type: CollectiveType.PLATFORM,
        ParentCollectiveId: host.id,
        HostCollectiveId: host.id,
        isActive: true,
      });
      const expense = await fakeExpense({
        CollectiveId: platformAccount.id,
        HostCollectiveId: host.id,
        type: 'SETTLEMENT',
        status: 'PENDING',
      });

      expect(await canApprove(makeRequest(platformAdmin), expense)).to.be.true;
    });
    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });
        expect(await checkAllPermissions(canApprove, context)).to.deep.equal(
          context.name === 'settlement'
            ? settlementApprovePermissions
            : isPlatformGeneratedContext(context)
              ? platformGeneratedMutationPermissions
              : {
                  public: false,
                  randomUser: false,
                  collectiveAdmin: context.expense.type !== 'CHARGE',
                  hostAdmin:
                    context.expense.type !== 'CHARGE' || Boolean(context.expense.data?.isManualVirtualCardCharge),
                  expenseOwner: false,
                  limitedHostAdmin: false,
                  collectiveAccountant: false,
                  hostAccountant: false,
                  platformAdmin: false,
                },
        );
      });
    });

    it('throws informative error if options.throw is set', async () => {
      const { expense, req } = contexts.normal;
      await expense!.update({ status: 'PENDING' });
      expect(await getApolloErrorCode(canApprove(req.public, expense, { throw: true }))).to.be.equal(
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_USER_FEATURE,
      );
      expect(await getApolloErrorCode(canApprove(req.expenseOwner, expense, { throw: true }))).to.be.equal(
        EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
      );

      await expense!.update({ status: 'APPROVED' });
      expect(await getApolloErrorCode(canApprove(req.public, expense, { throw: true }))).to.be.equal(
        EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
      );
    });

    describe('enforces EXPENSE_AUTHOR_CANNOT_APPROVE policy', () => {
      let newExpense: Expense;
      before(async () => {
        const { expense, collective, collectiveAdmin } = contexts.normal;
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        newExpense = await fakeExpense({
          CollectiveId: collective!.id,
          FromCollectiveId: collectiveAdmin!.CollectiveId,
          PayoutMethodId: payoutMethod.id,
          UserId: collectiveAdmin!.id,
        });

        await expense!.update({ status: 'PENDING' });
      });

      beforeEach(async () => {
        const { collective } = contexts.normal;
        await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: false, amountInCents: 0 },
        });
        await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: false, amountInCents: 0 },
        });
        await newExpense.update({ amount: 10e2 });
      });

      it('by collective policy', async () => {
        const { collective, req } = contexts.normal;
        newExpense.collective = await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true, amountInCents: 0 },
        });
        expect(await getApolloErrorCode(canApprove(req.collectiveAdmin, newExpense, { throw: true }))).to.be.equal(
          EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE,
        );
        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.false;

        newExpense.collective = await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true, amountInCents: 20e2 },
        });

        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.true;

        await newExpense.update({ amount: 20e2 });

        expect(await getApolloErrorCode(canApprove(req.collectiveAdmin, newExpense, { throw: true }))).to.be.equal(
          EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE,
        );
        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.false;
      });

      it('by host policy', async () => {
        const { req, collective } = contexts.normal;
        await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: false, amountInCents: 0 },
        });
        collective!.host = await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 0,
            appliesToHostedCollectives: true,
          },
        });
        newExpense.collective = collective;

        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.true;

        newExpense.collective!.host = await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 0,
            appliesToHostedCollectives: true,
            appliesToSingleAdminCollectives: true,
          },
        });

        expect(await getApolloErrorCode(canApprove(req.collectiveAdmin, newExpense, { throw: true }))).to.be.equal(
          EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE,
        );
        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.false;

        newExpense.collective!.host = await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 20e2,
            appliesToHostedCollectives: true,
            appliesToSingleAdminCollectives: true,
          },
        });

        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.true;

        await newExpense.update({ amount: 20e2 });

        expect(await getApolloErrorCode(canApprove(req.collectiveAdmin, newExpense, { throw: true }))).to.be.equal(
          EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE,
        );
        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.false;
      });

      it('by collective uses the stricter collective threshold when host policy applies', async () => {
        const { req, collective } = contexts.normal;
        await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true, amountInCents: 10e2 },
        } as Parameters<typeof collective.setPolicies>[0]);
        collective!.host = await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 20e2,
            appliesToHostedCollectives: true,
            appliesToSingleAdminCollectives: true,
          },
        });
        newExpense.collective = collective;

        expect(await getApolloErrorCode(canApprove(req.collectiveAdmin, newExpense, { throw: true }))).to.be.equal(
          EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE,
        );
        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.false;
      });

      it('by a single-admin collective falls back to the collective policy when the host exempts single-admin collectives', async () => {
        const { req, collective } = contexts.normal;
        await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true, amountInCents: 20e2 },
        });
        collective!.host = await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 10e2,
            appliesToHostedCollectives: true,
            appliesToSingleAdminCollectives: false,
          },
        });
        newExpense.collective = collective;

        await newExpense.update({ amount: 10e2 });

        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.true;

        await newExpense.update({ amount: 20e2 });

        expect(await getApolloErrorCode(canApprove(req.collectiveAdmin, newExpense, { throw: true }))).to.be.equal(
          EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE,
        );
        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.false;
      });

      it('allows the author to approve when no policy is enabled', async () => {
        const { req, collective } = contexts.normal;
        await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: false, amountInCents: 0 },
        });
        collective!.host = await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: false, amountInCents: 0 },
        });
        newExpense.collective = collective;
        await newExpense.update({ UserId: req.collectiveAdmin!.remoteUser.id, amount: 100e2 });

        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.true;
      });

      it('does not apply a host policy that is not enabled for hosted collectives', async () => {
        const { req, collective } = contexts.normal;
        await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: false, amountInCents: 0 },
        });
        collective!.host = await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 0,
            appliesToHostedCollectives: false,
            appliesToSingleAdminCollectives: true,
          },
        });
        newExpense.collective = collective;
        await newExpense.update({ UserId: req.collectiveAdmin!.remoteUser.id, amount: 100e2 });

        expect(await canApprove(req.collectiveAdmin, newExpense)).to.be.true;
      });

      it('allows a fiscal-host admin to approve an expense authored by someone else', async () => {
        const { req, collective } = contexts.normal;
        await collective!.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true, amountInCents: 0 },
        });
        collective!.host = await collective!.host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 0,
            appliesToHostedCollectives: true,
            appliesToSingleAdminCollectives: true,
          },
        });
        newExpense.collective = collective;
        await newExpense.update({ UserId: req.collectiveAdmin!.remoteUser.id, amount: 100e2 });

        expect(await canApprove(req.hostAdmin, newExpense)).to.be.true;
      });

      it('by a fiscal-host admin author on the host itself applies the host policy', async () => {
        const hostAdmin = await fakeUser();
        const selfHostedAccount = await fakeCollective({ isActive: true, HostCollectiveId: null, admin: hostAdmin });
        await selfHostedAccount.update({ HostCollectiveId: selfHostedAccount.id, approvedAt: new Date() });
        await hostAdmin.populateRoles();
        selfHostedAccount.host = selfHostedAccount;

        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const selfHostedExpense = await fakeExpense({
          CollectiveId: selfHostedAccount.id,
          FromCollectiveId: hostAdmin.CollectiveId,
          PayoutMethodId: payoutMethod.id,
          UserId: hostAdmin.id,
          status: 'PENDING',
          amount: 20e2,
        });
        selfHostedExpense.collective = selfHostedAccount;

        // The account is its own host, so its policy applies even when not enabled for hosted collectives.
        await selfHostedAccount.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 10e2,
            appliesToHostedCollectives: false,
            appliesToSingleAdminCollectives: false,
          },
        });

        await selfHostedExpense.update({ amount: 5e2 });
        expect(await canApprove(makeRequest(hostAdmin), selfHostedExpense)).to.be.true;

        await selfHostedExpense.update({ amount: 10e2 });
        expect(
          await getApolloErrorCode(canApprove(makeRequest(hostAdmin), selfHostedExpense, { throw: true })),
        ).to.be.equal(EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE);
        expect(await canApprove(makeRequest(hostAdmin), selfHostedExpense)).to.be.false;
      });

      it('applies the collective policy to a dual host/collective admin author when the host policy exempts single-admin collectives', async () => {
        const dualRoleAdmin = await fakeUser();
        const host = await fakeHost();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: dualRoleAdmin });
        await host.addUserWithRole(dualRoleAdmin, 'ADMIN');
        await dualRoleAdmin.populateRoles({ force: true });
        collective.host = host;

        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          CollectiveId: collective.id,
          FromCollectiveId: dualRoleAdmin.CollectiveId,
          PayoutMethodId: payoutMethod.id,
          UserId: dualRoleAdmin.id,
          status: 'PENDING',
          amount: 10e2,
        });
        expense.collective = collective;

        await collective.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true, amountInCents: 10e2 },
        } as Parameters<typeof collective.setPolicies>[0]);
        await host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 0,
            appliesToHostedCollectives: true,
            appliesToSingleAdminCollectives: false,
          },
        });

        expect(await getApolloErrorCode(canApprove(makeRequest(dualRoleAdmin), expense, { throw: true }))).to.be.equal(
          EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE,
        );
        expect(await canApprove(makeRequest(dualRoleAdmin), expense)).to.be.false;
      });

      it('applies the host policy to projects and events using the admins of their parent collective', async () => {
        const host = await fakeHost();
        await host.setPolicies({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: {
            enabled: true,
            amountInCents: 0,
            appliesToHostedCollectives: true,
            appliesToSingleAdminCollectives: false,
          },
        });

        const author = await fakeUser();
        const otherAdmin = await fakeUser();
        const parent = await fakeCollective({ HostCollectiveId: host.id, admin: [author, otherAdmin] });
        await author.populateRoles({ force: true });

        // Projects and events have no admin members of their own: their admins are the ones of the parent
        const project = await fakeProject({ ParentCollectiveId: parent.id });
        const event = await fakeEvent({ ParentCollectiveId: parent.id });

        for (const account of [parent, project, event]) {
          const expense = await fakeExpense({
            CollectiveId: account.id,
            FromCollectiveId: author.CollectiveId,
            UserId: author.id,
            status: 'PENDING',
            amount: 10e2,
          });

          expect(
            await getApolloErrorCode(canApprove(makeRequest(author), expense, { throw: true })),
            `${account.type} expense`,
          ).to.be.equal(EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE);
          expect(await canApprove(makeRequest(author), expense)).to.be.false;
        }
      });

      describe('with an expense in another currency', () => {
        before(async () => {
          await resetCaches();
          nockFixerRates({ GBP: { USD: 1.25 }, JPY: { USD: 0.0067 } });
        });

        after(async () => {
          nock.cleanAll();
          await resetCaches();
        });

        it('compares the policy limit with the expense amount converted to the host currency', async () => {
          const collectiveAdmin = await fakeUser();
          const host = await fakeHost({ currency: 'USD' });
          const collective = await fakeCollective({
            currency: 'USD',
            HostCollectiveId: host.id,
            admin: collectiveAdmin,
          });
          await collectiveAdmin.populateRoles({ force: true });
          await collective.setPolicies({
            [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true, amountInCents: 1000e2 },
          } as Parameters<typeof collective.setPolicies>[0]);

          const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
          const createExpense = async (amount: number, currency: string) => {
            const expense = await fakeExpense({
              CollectiveId: collective.id,
              FromCollectiveId: collectiveAdmin.CollectiveId,
              PayoutMethodId: payoutMethod.id,
              UserId: collectiveAdmin.id,
              status: 'PENDING',
              amount,
              currency,
            });
            expense.collective = collective;
            return expense;
          };

          // 900 GBP = 1125 USD, above the 1000 USD limit
          const gbpExpense = await createExpense(900e2, 'GBP');
          expect(
            await getApolloErrorCode(canApprove(makeRequest(collectiveAdmin), gbpExpense, { throw: true })),
          ).to.equal(EXPENSE_PERMISSION_ERROR_CODES.AUTHOR_CANNOT_APPROVE);
          expect(await canApprove(makeRequest(collectiveAdmin), gbpExpense)).to.be.false;

          // 1500 JPY = 10 USD, below the 1000 USD limit
          const jpyExpense = await createExpense(1500e2, 'JPY');
          expect(await canApprove(makeRequest(collectiveAdmin), jpyExpense)).to.be.true;

          // A failed conversion returns false instead of throwing
          const failingReq = makeRequest(collectiveAdmin);
          failingReq.loaders.CurrencyExchangeRate.convert.load = () => Promise.reject(new Error('FX unavailable'));
          expect(await canApprove(failingReq, jpyExpense)).to.be.false;
        });
      });
    });

    describe('manually created virtual card charges', () => {
      it('allows host admins to approve', async () => {
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PENDING' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.hostAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.true;
      });

      it('does not allow other roles to approve', async () => {
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PENDING' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.collectiveAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.expenseOwner,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.randomUser,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.public,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
      });

      it('only allows approval when status is PENDING, REJECTED, or INCOMPLETE', async () => {
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PENDING' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.hostAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.true;
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'REJECTED' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.hostAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.true;
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'INCOMPLETE' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.hostAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.true;
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'APPROVED' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.hostAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PAID' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canApprove(
            contexts.manuallyCreatedVirtualCardCharge.req.hostAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
      });
    });
  });

  describe('platform-generated expenses (PLATFORM_BILLING, SETTLEMENT)', () => {
    const types = ['PLATFORM_BILLING', 'SETTLEMENT'];

    types.forEach(type => {
      describe(type, () => {
        const getContext = () => (type === 'PLATFORM_BILLING' ? contexts.platformBilling : contexts.settlement);

        ['PENDING', 'APPROVED', 'INCOMPLETE', 'DRAFT'].forEach(status => {
          it(`lets only the platform admin edit the expense in ${status}`, async () => {
            const { expense } = getContext();
            await expense!.update({ status });
            expect(await checkAllPermissions(canEditExpense, getContext())).to.deep.equal(
              platformGeneratedMutationPermissions,
            );
          });

          it(`lets only the platform admin edit items in ${status}`, async () => {
            const { expense } = getContext();
            await expense!.update({ status });
            expect(await checkAllPermissions(canEditItems, getContext())).to.deep.equal(
              platformGeneratedMutationPermissions,
            );
          });

          it(`lets only the platform admin edit the title in ${status}`, async () => {
            const { expense } = getContext();
            await expense!.update({ status });
            expect(await checkAllPermissions(canEditTitle, getContext())).to.deep.equal(
              platformGeneratedMutationPermissions,
            );
          });
        });

        ['PENDING', 'REJECTED', 'INCOMPLETE'].forEach(status => {
          if (type === 'PLATFORM_BILLING') {
            it(`lets only the platform admin approve in ${status}`, async () => {
              const { expense } = getContext();
              await expense!.update({ status });
              expect(await checkAllPermissions(canApprove, getContext())).to.deep.equal(
                platformGeneratedMutationPermissions,
              );
            });
          } else {
            it(`lets the billed host or platform admin approve in ${status}`, async () => {
              const { expense } = getContext();
              await expense!.update({ status });
              expect(await checkAllPermissions(canApprove, getContext())).to.deep.equal(settlementApprovePermissions);
            });
          }
        });

        if (type === 'SETTLEMENT') {
          it('does not let the billed host edit after changing status to PENDING (the production attack)', async () => {
            const { expense, req } = getContext();
            await expense!.update({ status: 'APPROVED' });
            expect(await canEditItems(req.hostAdmin, expense)).to.be.false;
            expect(await canEditItems(req.collectiveAdmin, expense)).to.be.false;
            expect(await canEditExpense(req.hostAdmin, expense)).to.be.false;
            expect(await canEditExpense(req.collectiveAdmin, expense)).to.be.false;

            await expense!.update({ status: 'PENDING' });
            expect(await canEditItems(req.hostAdmin, expense)).to.be.false;
            expect(await canEditExpense(req.hostAdmin, expense)).to.be.false;
            expect(await canApprove(req.hostAdmin, expense)).to.be.true;
            expect(await canApprove(req.collectiveAdmin, expense)).to.be.false;
            expect(await canApprove(req.platformAdmin, expense)).to.be.true;
          });
        } else {
          it('does not let the billed host edit or approve after changing status to PENDING (the production attack)', async () => {
            const { expense, req } = getContext();
            await expense!.update({ status: 'APPROVED' });
            expect(await canEditItems(req.hostAdmin, expense)).to.be.false;
            expect(await canEditItems(req.collectiveAdmin, expense)).to.be.false;
            expect(await canEditExpense(req.hostAdmin, expense)).to.be.false;
            expect(await canEditExpense(req.collectiveAdmin, expense)).to.be.false;

            await expense!.update({ status: 'PENDING' });
            expect(await canApprove(req.hostAdmin, expense)).to.be.false;
            expect(await canApprove(req.collectiveAdmin, expense)).to.be.false;
            expect(await canApprove(req.platformAdmin, expense)).to.be.true;
          });
        }

        it('throws MINIMAL_CONDITION_NOT_MET when the billed host tries to edit', async () => {
          const { expense, req } = getContext();
          await expense!.update({ status: 'APPROVED' });
          expect(await getApolloErrorCode(canEditExpense(req.hostAdmin, expense, { throw: true }))).to.equal(
            EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
          );
          expect(await getApolloErrorCode(canEditItems(req.hostAdmin, expense, { throw: true }))).to.equal(
            EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
          );
          expect(await getApolloErrorCode(canEditTitle(req.collectiveAdmin, expense, { throw: true }))).to.equal(
            EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
          );

          await expense!.update({ status: 'PENDING' });
          if (type === 'PLATFORM_BILLING') {
            expect(await getApolloErrorCode(canApprove(req.hostAdmin, expense, { throw: true }))).to.equal(
              EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
            );
            expect(await getApolloErrorCode(canApprove(req.collectiveAdmin, expense, { throw: true }))).to.equal(
              EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
            );
          } else {
            expect(await canApprove(req.hostAdmin, expense)).to.be.true;
            expect(await getApolloErrorCode(canApprove(req.collectiveAdmin, expense, { throw: true }))).to.equal(
              EXPENSE_PERMISSION_ERROR_CODES.MINIMAL_CONDITION_NOT_MET,
            );
          }
        });

        it('still forbids platform admins from editing paid or processing expenses', async () => {
          const { expense, req } = getContext();
          await expense!.update({ status: 'PAID' });
          expect(await canEditExpense(req.platformAdmin, expense)).to.be.false;
          expect(await canEditItems(req.platformAdmin, expense)).to.be.false;
          expect(await getApolloErrorCode(canEditExpense(req.platformAdmin, expense, { throw: true }))).to.equal(
            EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
          );

          await expense!.update({ status: 'PROCESSING' });
          expect(await canEditExpense(req.platformAdmin, expense)).to.be.false;
          await expense!.update({ status: 'SCHEDULED_FOR_PAYMENT' });
          expect(await canEditExpense(req.platformAdmin, expense)).to.be.false;
        });

        it('does not let the billed host approve an already-approved expense', async () => {
          const { expense, req } = getContext();
          await expense!.update({ status: 'APPROVED' });
          expect(await canApprove(req.hostAdmin, expense)).to.be.false;
          expect(await canApprove(req.platformAdmin, expense)).to.be.false;
          expect(await getApolloErrorCode(canApprove(req.platformAdmin, expense, { throw: true }))).to.equal(
            EXPENSE_PERMISSION_ERROR_CODES.UNSUPPORTED_STATUS,
          );
        });
      });
    });

    it('does not let a self-hosted billed admin edit items or approve', async () => {
      const platform = await getOrCreatePlatformAccount();
      const platformAdmin = await fakeUser();
      await platform.addUserWithRole(platformAdmin, 'ADMIN');
      await platformAdmin.populateRoles();

      const billedAdmin = await fakeUser();
      const billedHost = await fakeCollective({
        hasMoneyManagement: true,
        isActive: true,
        HostCollectiveId: null,
        admin: billedAdmin.collective,
      });
      await billedHost.update({ HostCollectiveId: billedHost.id });
      await billedAdmin.populateRoles();

      const expense = await fakeExpense({
        type: 'PLATFORM_BILLING',
        status: 'APPROVED',
        CollectiveId: billedHost.id,
        FromCollectiveId: platform.id,
        amount: 170323,
      });

      const billedReq = makeRequest(billedAdmin);
      const platformReq = makeRequest(platformAdmin);

      expect(await canEditExpense(billedReq, expense)).to.be.false;
      expect(await canEditItems(billedReq, expense)).to.be.false;
      expect(await canEditTitle(billedReq, expense)).to.be.false;
      expect(await canApprove(billedReq, expense)).to.be.false;

      await expense.update({ status: 'PENDING' });
      expect(await canApprove(billedReq, expense)).to.be.false;
      expect(await canApprove(platformReq, expense)).to.be.true;
      expect(await canEditItems(platformReq, expense)).to.be.true;
    });
  });

  describe('canReject', () => {
    it('only if pending', async () => {
      const { expense, req } = contexts.normal;
      await expense!.update({ status: 'PENDING' });
      expect(await canReject(req.hostAdmin, expense)).to.be.true;
      await expense!.update({ status: 'APPROVED' });
      expect(await canReject(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PROCESSING' });
      expect(await canReject(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'ERROR' });
      expect(await canReject(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PAID' });
      expect(await canReject(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'REJECTED' });
      expect(await canReject(req.hostAdmin, expense)).to.be.false;
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PENDING' });
        await expense.reload();
        const isRejectableCharge = expense.type === 'CHARGE' && Boolean(expense.data?.isManualVirtualCardCharge);
        expect(await checkAllPermissions(canReject, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin:
            !['PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type) &&
            (expense.type !== 'CHARGE' || isRejectableCharge),
          hostAdmin:
            !['PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type) &&
            (expense.type !== 'CHARGE' || isRejectableCharge),
          expenseOwner: false,
          limitedHostAdmin: false,
          collectiveAccountant: false,
          hostAccountant: false,
          platformAdmin: ['SETTLEMENT', 'PLATFORM_BILLING'].includes(expense.type),
        });
      });
    });

    describe('manually created virtual card charges', () => {
      it('allows host admins to reject', async () => {
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PENDING' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canReject(
            contexts.manuallyCreatedVirtualCardCharge.req.hostAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.true;
      });

      it('allows collective admins to reject', async () => {
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PENDING' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canReject(
            contexts.manuallyCreatedVirtualCardCharge.req.collectiveAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.true;
      });

      it('does not allow other roles to reject', async () => {
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PENDING' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canReject(
            contexts.manuallyCreatedVirtualCardCharge.req.expenseOwner,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        expect(
          await canReject(
            contexts.manuallyCreatedVirtualCardCharge.req.randomUser,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        expect(
          await canReject(
            contexts.manuallyCreatedVirtualCardCharge.req.public,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
      });

      it('does not allow rejection of non-manually-created charges', async () => {
        await contexts.virtualCard.expense!.update({ status: 'PENDING' });
        await contexts.virtualCard.expense!.reload();
        expect(await canReject(contexts.virtualCard.req.hostAdmin, contexts.virtualCard.expense)).to.be.false;
      });
    });
  });

  describe('canUnapprove', () => {
    it('only if approved', async () => {
      const { expense, req } = contexts.normal;
      await expense!.update({ status: 'PENDING' });
      expect(await canUnapprove(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'APPROVED' });
      expect(await canUnapprove(req.hostAdmin, expense)).to.be.true;
      await expense!.update({ status: 'PROCESSING' });
      expect(await canUnapprove(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'ERROR' });
      expect(await canUnapprove(req.hostAdmin, expense)).to.be.true;
      await expense!.update({ status: 'PAID' });
      expect(await canUnapprove(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'REJECTED' });
      expect(await canUnapprove(req.hostAdmin, expense)).to.be.false;
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'APPROVED' });
        expect(await checkAllPermissions(canUnapprove, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: !['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type),
          hostAdmin: !['CHARGE', 'PLATFORM_BILLING', 'SETTLEMENT'].includes(expense.type),
          expenseOwner: false,
          limitedHostAdmin: false,
          collectiveAccountant: false,
          hostAccountant: false,
          platformAdmin: false,
        });
      });
    });
  });

  describe('status transitions with concurrent updates', () => {
    const loadStaleExpense = async (status: string) => {
      const { expense } = contexts.normal;
      await expense!.reload(); // Other tests update the row directly, bypassing this instance
      await expense!.update({ status, data: { ...expense!.data, isLocked: false } });
      return models.Expense.findByPk(expense!.id);
    };

    for (const [name, action] of [
      ['unapproveExpense', unapproveExpense],
      ['requestExpenseReApproval', requestExpenseReApproval],
    ] as const) {
      describe(name, () => {
        it('does not revert an expense that was paid concurrently', async () => {
          const staleExpense = (await loadStaleExpense('APPROVED'))!;
          // Simulate a concurrent payment that completed after the expense was loaded
          await models.Expense.update({ status: 'PAID' }, { where: { id: staleExpense.id } });

          await expect(action(contexts.normal.req.hostAdmin, staleExpense)).to.be.rejectedWith(
            /The status of this expense changed \(PAID\)/,
          );
          await contexts.normal.expense!.reload();
          expect(contexts.normal.expense!.status).to.eq('PAID');
        });

        it('does not update an expense that is being paid', async () => {
          const staleExpense = (await loadStaleExpense('APPROVED'))!;
          // Simulate a concurrent payment that is in progress (see `lockExpense`)
          await models.Expense.update(
            { data: { ...staleExpense.data, isLocked: true } },
            { where: { id: staleExpense.id } },
          );

          await expect(action(contexts.normal.req.hostAdmin, staleExpense)).to.be.rejectedWith(
            /currently being processed/,
          );
          await contexts.normal.expense!.reload();
          expect(contexts.normal.expense!.status).to.eq('APPROVED');
        });

        it('updates the status when there is no concurrent update', async () => {
          const staleExpense = await loadStaleExpense('APPROVED');
          const result = await action(contexts.normal.req.hostAdmin, staleExpense);
          expect(result.status).to.eq('PENDING');
          await contexts.normal.expense!.reload();
          expect(contexts.normal.expense!.status).to.eq('PENDING');
        });
      });
    }

    it('approveExpense does not override a concurrent status change', async () => {
      const staleExpense = (await loadStaleExpense('PENDING'))!;
      await models.Expense.update({ status: 'REJECTED' }, { where: { id: staleExpense.id } });
      await expect(approveExpense(contexts.normal.req.hostAdmin, staleExpense)).to.be.rejectedWith(
        /The status of this expense changed \(REJECTED\)/,
      );
      await contexts.normal.expense!.reload();
      expect(contexts.normal.expense!.status).to.eq('REJECTED');
    });

    it('is a no-op when a concurrent request already made the same transition', async () => {
      const staleExpense = (await loadStaleExpense('APPROVED'))!;
      await models.Expense.update({ status: 'PENDING' }, { where: { id: staleExpense.id } });
      const countActivities = () =>
        models.Activity.count({ where: { ExpenseId: staleExpense.id, type: 'collective.expense.unapproved' } });
      const activitiesBefore = await countActivities();

      const result = await unapproveExpense(contexts.normal.req.hostAdmin, staleExpense);
      expect(result.status).to.eq('PENDING');
      expect(await countActivities()).to.eq(activitiesBefore);
    });

    it('markExpenseAsIncomplete does not override a concurrent payment', async () => {
      const staleExpense = (await loadStaleExpense('APPROVED'))!;
      await models.Expense.update({ status: 'PAID' }, { where: { id: staleExpense.id } });
      await expect(markExpenseAsIncomplete(contexts.normal.req.hostAdmin, staleExpense)).to.be.rejectedWith(
        /The status of this expense changed \(PAID\)/,
      );
      await contexts.normal.expense!.reload();
      expect(contexts.normal.expense!.status).to.eq('PAID');
    });

    it('markExpenseAsSpam does not override a concurrent status change, nor limit the submitter', async () => {
      const staleExpense = (await loadStaleExpense('REJECTED'))!;
      await models.Expense.update({ status: 'APPROVED' }, { where: { id: staleExpense.id } });
      await expect(markExpenseAsSpam(contexts.normal.req.hostAdmin, staleExpense)).to.be.rejectedWith(
        /The status of this expense changed \(APPROVED\)/,
      );
      await contexts.normal.expense!.reload();
      expect(contexts.normal.expense!.status).to.eq('APPROVED');
      const submitter = (await models.User.findByPk(contexts.normal.expense!.UserId))!;
      expect(submitter.data?.features?.USE_EXPENSES).to.not.eq(false);
    });

    it('rejectExpense does not override a concurrent status change', async () => {
      const staleExpense = (await loadStaleExpense('PENDING'))!;
      await models.Expense.update({ status: 'PAID' }, { where: { id: staleExpense.id } });
      await expect(rejectExpense(contexts.normal.req.hostAdmin, staleExpense)).to.be.rejectedWith(
        /The status of this expense changed \(PAID\)/,
      );
      await contexts.normal.expense!.reload();
      expect(contexts.normal.expense!.status).to.eq('PAID');
    });

    it('approveExpense refuses an expense whose content changed since it was loaded', async () => {
      const { collective, req } = contexts.normal;
      const changes = [
        { amount: 200_00 },
        { currency: 'EUR' },
        { CollectiveId: (await fakeCollective()).id },
        { FromCollectiveId: (await fakeUser()).CollectiveId },
        { PayoutMethodId: (await fakePayoutMethod()).id },
      ];
      for (const change of changes) {
        const staleExpense = await fakeExpense({ CollectiveId: collective!.id, status: 'PENDING', amount: 100_00 });
        await models.Expense.update(change as Partial<Expense>, { where: { id: staleExpense.id } });
        await expect(approveExpense(req.hostAdmin, staleExpense), JSON.stringify(change)).to.be.rejectedWith(
          /This expense changed while processing the request/,
        );
        await staleExpense.reload();
        expect(staleExpense.status).to.eq('PENDING');
      }
    });

    it('moveExpenses refuses an expense that was approved, moved or is being paid since it was loaded', async () => {
      const { collective, req } = contexts.normal;
      const [project, otherProject] = await multiple(fakeProject, 2, { ParentCollectiveId: collective!.id });
      const changes = [
        { values: { status: 'APPROVED' }, error: /The status of this expense changed \(APPROVED\)/ },
        { values: { CollectiveId: otherProject.id }, error: /This expense changed while processing the request/ },
        { values: { data: { isLocked: true } }, error: /currently being processed/ },
      ];
      for (const { values, error } of changes) {
        const staleExpense = await fakeExpense({ CollectiveId: collective!.id, status: 'PENDING' });
        await models.Expense.update(values as Partial<Expense>, { where: { id: staleExpense.id } });
        await expect(moveExpenses(req.hostAdmin, [staleExpense], project)).to.be.rejectedWith(error);
        await staleExpense.reload();
        expect(staleExpense.CollectiveId).to.not.eq(project.id);
      }
    });
  });

  describe('canMarkAsUnpaid', () => {
    it('only if paid', async () => {
      const { expense, req } = contexts.normal;
      await expense!.update({ status: 'PENDING' });
      expect(await canMarkAsUnpaid(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'APPROVED' });
      expect(await canMarkAsUnpaid(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PROCESSING' });
      expect(await canMarkAsUnpaid(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'ERROR' });
      expect(await canMarkAsUnpaid(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PAID' });
      expect(await canMarkAsUnpaid(req.hostAdmin, expense)).to.be.true;
      await expense!.update({ status: 'REJECTED' });
      expect(await canMarkAsUnpaid(req.hostAdmin, expense)).to.be.false;
    });

    it('only by the current host of the account', async () => {
      const oldHostAdmin = await fakeUser();
      const newHostAdmin = await fakeUser();
      const oldHost = await fakeHost({ admin: oldHostAdmin });
      const newHost = await fakeHost({ admin: newHostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: oldHost.id });
      const expense = await fakeExpense({ CollectiveId: collective.id, HostCollectiveId: oldHost.id, status: 'PAID' });
      await Promise.all([oldHostAdmin, newHostAdmin].map(u => u.populateRoles()));
      expect(await canMarkAsUnpaid(makeRequest(oldHostAdmin), expense)).to.be.true;

      await collective.update({ HostCollectiveId: newHost.id, approvedAt: new Date() });
      await expense.reload({ include: [{ association: 'collective' }] });
      expect(await canMarkAsUnpaid(makeRequest(oldHostAdmin), expense)).to.be.false;
      expect(await canMarkAsUnpaid(makeRequest(newHostAdmin), expense)).to.be.false;
      expect(await getApolloErrorCode(canMarkAsUnpaid(makeRequest(oldHostAdmin), expense, { throw: true }))).to.equal(
        EXPENSE_PERMISSION_ERROR_CODES.EXPENSE_BELONGS_TO_DIFFERENT_HOST,
      );
    });

    it('only by root if the payee is hosted by another fiscal host, even for trusted hosts', async () => {
      const hostAdmin = await fakeUser();
      const rootUser = await fakeUser({ data: { isRoot: true } });
      const host = await fakeHost({ admin: hostAdmin, data: { isTrustedHost: true, isFirstPartyHost: true } });
      await host.addUserWithRole(rootUser, 'ADMIN');
      await (await getOrCreatePlatformAccount()).addUserWithRole(rootUser, 'ADMIN');
      await Promise.all([hostAdmin, rootUser].map(u => u.populateRoles()));
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeCollective({ HostCollectiveId: (await fakeHost()).id });
      const expense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: payee.id,
        HostCollectiveId: host.id,
        status: 'PAID',
      });

      expect(await canMarkAsUnpaid(makeRequest(hostAdmin), expense)).to.be.false;
      expect(await getApolloErrorCode(canMarkAsUnpaid(makeRequest(hostAdmin), expense, { throw: true }))).to.equal(
        EXPENSE_PERMISSION_ERROR_CODES.EXPENSE_BELONGS_TO_DIFFERENT_HOST,
      );
      expect(await canMarkAsUnpaid(makeRequest(rootUser), expense)).to.be.true;
    });

    it('by the host if the payee is on the same host, has no host or is its own host', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      await hostAdmin.populateRoles();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const payees = [
        await fakeCollective({ HostCollectiveId: host.id }),
        await fakeCollective({ HostCollectiveId: null }),
        await fakeHost(),
      ];
      for (const payee of payees) {
        const expense = await fakeExpense({
          CollectiveId: collective.id,
          FromCollectiveId: payee.id,
          HostCollectiveId: host.id,
          status: 'PAID',
        });
        expect(await canMarkAsUnpaid(makeRequest(hostAdmin), expense)).to.be.true;
      }
    });

    describe('only with the allowed roles', () => {
      runEachForAllContexts(key => {
        it(key, async () => {
          const context = contexts[key];
          const { expense } = context;
          await expense.update({ status: 'PAID' });
          const isVirtualCard = expense.type === 'CHARGE';
          expect(await checkAllPermissions(canMarkAsUnpaid, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: isVirtualCard ? false : context.isSelfHosted,
            hostAdmin: !isVirtualCard
              ? !['SETTLEMENT', 'PLATFORM_BILLING'].includes(expense.type)
              : Boolean(expense.data?.isManualVirtualCardCharge),
            expenseOwner: false,
            limitedHostAdmin: false,
            collectiveAccountant: false,
            hostAccountant: false,
            platformAdmin: ['SETTLEMENT', 'PLATFORM_BILLING'].includes(expense.type),
          });
        });
      });
    });

    describe('not if the expense is a virtual card', () => {
      let expense;
      before(async () => {
        expense = contexts.virtualCard.expense;
        await expense!.update({ status: 'PAID', type: 'CHARGE' });
      });
      for (const [c] of Object.entries(contexts.virtualCard.req)) {
        it(c, async () => {
          const userReq = contexts.virtualCard.req[c];
          expect(await canMarkAsUnpaid(userReq, expense)).to.be.false;
        });
      }
    });

    describe('manually created virtual card charges', () => {
      it('allows host admins to mark as unpaid', async () => {
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PAID' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canMarkAsUnpaid(
            contexts.manuallyCreatedVirtualCardCharge.req.hostAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.true;
      });

      it('does not allow other roles to mark as unpaid', async () => {
        await contexts.manuallyCreatedVirtualCardCharge.expense!.update({ status: 'PAID' });
        await contexts.manuallyCreatedVirtualCardCharge.expense!.reload();
        expect(
          await canMarkAsUnpaid(
            contexts.manuallyCreatedVirtualCardCharge.req.collectiveAdmin,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        expect(
          await canMarkAsUnpaid(
            contexts.manuallyCreatedVirtualCardCharge.req.expenseOwner,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        expect(
          await canMarkAsUnpaid(
            contexts.manuallyCreatedVirtualCardCharge.req.randomUser,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
        expect(
          await canMarkAsUnpaid(
            contexts.manuallyCreatedVirtualCardCharge.req.public,
            contexts.manuallyCreatedVirtualCardCharge.expense,
          ),
        ).to.be.false;
      });
    });
  });

  describe('canComment', () => {
    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'PAID' });
        expect(await checkAllPermissions(canComment, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: true,
          hostAdmin: true,
          expenseOwner: true,
          limitedHostAdmin: false,
          collectiveAccountant: true,
          hostAccountant: true,
          platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
        });
      });
    });

    it('allows the submitter to comment when the payee is a vendor', async () => {
      const { collective, host, req } = contexts.normal;
      const submitter = await fakeUser();
      const vendor = await fakeVendor({ ParentCollectiveId: host!.id });
      const expense = await fakeExpense({
        CollectiveId: collective!.id,
        FromCollectiveId: vendor.id,
        UserId: submitter.id,
        status: 'APPROVED',
      });

      expect(await canComment(makeRequest(submitter), expense)).to.be.true;
      expect(await canComment(req.randomUser, expense)).to.be.false;
      // Submitting on behalf of a vendor must not grant ownership over the payee
      expect(await canEditPayee(makeRequest(submitter), expense)).to.be.false;
    });
  });

  describe('canUnschedulePayment', () => {
    it('only if scheduled for payment', async () => {
      const { expense, req } = contexts.normal;
      await expense!.update({ status: 'PENDING' });
      expect(await canUnschedulePayment(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'APPROVED' });
      expect(await canUnschedulePayment(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PROCESSING' });
      expect(await canUnschedulePayment(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'ERROR' });
      expect(await canUnschedulePayment(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PAID' });
      expect(await canUnschedulePayment(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'REJECTED' });
      expect(await canUnschedulePayment(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'SCHEDULED_FOR_PAYMENT' });
      expect(await canUnschedulePayment(req.hostAdmin, expense)).to.be.true;
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(async context => {
        const { expense } = context;
        await expense.update({ status: 'SCHEDULED_FOR_PAYMENT' });
        expect(await checkAllPermissions(canUnschedulePayment, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: context.isSelfHosted,
          hostAdmin: true,
          expenseOwner: false,
          limitedHostAdmin: false,
          collectiveAccountant: false,
          hostAccountant: false,
          platformAdmin: false,
        });
      });
    });

    it('make sure legal name is validated against the account holder name', async () => {
      expect(isAccountHolderNameAndLegalNameMatch('Evil Corp, Inc', 'Evil Corp, Inc.')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('François', 'Francois')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('Sudharaka Palamakumbura', 'Palamakumbura Sudharaka')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('Sudharaka', 'Palamakumbura Sudharaka')).to.be.false;
      expect(isAccountHolderNameAndLegalNameMatch('Evil Corp, Inc', 'Evil Corp, Inc.')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('Evil Corp Inc', 'Evil Corp, Inc.')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch(' Evil   Corp,    Inc.', '   Evil Corp   Inc')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('François Dêaccènt', 'Francois DeAccEnt')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('Sudharaka Palamakumbura', 'Palamakumbura Sudharaka')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('Sudharaka Palamakumbura', 'Sudharaka Palamakumbura')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('JHipster Inc.', 'JHipster Inc. 501(c)(3)')).to.be.true;
      expect(isAccountHolderNameAndLegalNameMatch('JHipster Inc. 501(c)(3)', 'JHipster Inc.')).to.be.true;
    });
  });

  describe('assertPayeeHasSamePrivacyAsAccount', () => {
    const MESSAGE = 'Expenses between a private account and a public account are not allowed.';
    const build = (type: CollectiveType, isPrivate: boolean, id = 4242) =>
      models.Collective.build({ id, type, isPrivate });
    const privateOrganization = build(CollectiveType.ORGANIZATION, true);
    const publicOrganization = build(CollectiveType.ORGANIZATION, false);
    const privateCollective = build(CollectiveType.COLLECTIVE, true);
    const publicCollective = build(CollectiveType.COLLECTIVE, false);

    it('accepts payees with the same privacy as the account', () => {
      expect(() => assertPayeeHasSamePrivacyAsAccount(publicOrganization, publicCollective, 'INVOICE')).to.not.throw();
      expect(() =>
        assertPayeeHasSamePrivacyAsAccount(privateOrganization, privateCollective, 'INVOICE'),
      ).to.not.throw();
      expect(() => assertPayeeHasSamePrivacyAsAccount(publicCollective, publicOrganization, 'GRANT')).to.not.throw();
    });

    it('refuses to mix private and public accounts', () => {
      expect(() => assertPayeeHasSamePrivacyAsAccount(privateOrganization, publicCollective, 'INVOICE')).to.throw(
        MESSAGE,
      );
      expect(() => assertPayeeHasSamePrivacyAsAccount(publicOrganization, privateCollective, 'INVOICE')).to.throw(
        MESSAGE,
      );
      expect(() => assertPayeeHasSamePrivacyAsAccount(privateCollective, publicCollective, 'RECEIPT')).to.throw(
        MESSAGE,
      );
      expect(() => assertPayeeHasSamePrivacyAsAccount(publicCollective, privateCollective, 'GRANT')).to.throw(MESSAGE);
    });

    it('accepts individuals on any account', () => {
      for (const isPrivate of [true, false]) {
        const individual = build(CollectiveType.USER, isPrivate);
        expect(() => assertPayeeHasSamePrivacyAsAccount(individual, publicCollective, 'INVOICE')).to.not.throw();
        expect(() => assertPayeeHasSamePrivacyAsAccount(individual, privateCollective, 'INVOICE')).to.not.throw();
      }
    });

    it('lets the platform bill private accounts, and nothing else', () => {
      const platform = build(CollectiveType.ORGANIZATION, false, PlatformConstants.PlatformCollectiveId);
      expect(() =>
        assertPayeeHasSamePrivacyAsAccount(platform, privateOrganization, 'PLATFORM_BILLING'),
      ).to.not.throw();
      expect(() => assertPayeeHasSamePrivacyAsAccount(platform, privateOrganization, 'INVOICE')).to.throw(MESSAGE);
      expect(() =>
        assertPayeeHasSamePrivacyAsAccount(publicOrganization, privateOrganization, 'PLATFORM_BILLING'),
      ).to.throw(MESSAGE);
    });
  });

  describe('canVerifyDraftExpense', () => {
    it('only if DRAFT/UNVERIFIED', async () => {
      const { expense, req } = contexts.normal;
      await expense!.update({ status: 'DRAFT' });
      expect(await canVerifyDraftExpense(req.hostAdmin, expense)).to.be.true;
      await expense!.update({ status: 'UNVERIFIED' });
      expect(await canVerifyDraftExpense(req.hostAdmin, expense)).to.be.true;
      await expense!.update({ status: 'APPROVED' });
      expect(await canVerifyDraftExpense(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PROCESSING' });
      expect(await canVerifyDraftExpense(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'ERROR' });
      expect(await canVerifyDraftExpense(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'PAID' });
      expect(await canVerifyDraftExpense(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'REJECTED' });
      expect(await canVerifyDraftExpense(req.hostAdmin, expense)).to.be.false;
      await expense!.update({ status: 'SCHEDULED_FOR_PAYMENT' });
      expect(await canVerifyDraftExpense(req.hostAdmin, expense)).to.be.false;
    });

    it('only with the allowed roles', async () => {
      await runForAllContexts(
        async context => {
          const { expense } = context;
          await expense.update({ status: 'DRAFT' });
          expect(await checkAllPermissions(canVerifyDraftExpense, context)).to.deep.equal({
            public: false,
            randomUser: false,
            collectiveAdmin: true,
            hostAdmin: true,
            expenseOwner: true,
            limitedHostAdmin: false,
            collectiveAccountant: false,
            hostAccountant: false,
            platformAdmin: ['settlement', 'platformBilling'].includes(context.name),
          });
        },
        {
          except: contexts.virtualCard,
        },
      );
    });
  });

  describe('canSeeDraftKey', () => {
    it('can not be seen if the expense is not a DRAFT', async () => {
      await runForAllContexts(async context => {
        await context.expense.update({ status: 'PENDING' });
        expect(await checkAllPermissions(canSeeDraftKey, context)).to.deep.equal({
          public: false,
          randomUser: false,
          collectiveAdmin: false,
          collectiveAccountant: false,
          hostAdmin: false,
          hostAccountant: false,
          expenseOwner: false,
          limitedHostAdmin: false,
          platformAdmin: false,
        });
      });
    });

    it('can only be seen by host admin', async () => {
      let context = contexts.normal;
      await context.expense!.update({ status: 'DRAFT' });
      expect(await checkAllPermissions(canSeeDraftKey, context)).to.deep.equal({
        public: false,
        randomUser: false,
        collectiveAdmin: false,
        collectiveAccountant: false,
        hostAdmin: true,
        hostAccountant: false,
        expenseOwner: false,
        limitedHostAdmin: false,
        platformAdmin: false,
      });

      context = contexts.selfHosted;
      await context.expense!.update({ status: 'DRAFT' });
      expect(await checkAllPermissions(canSeeDraftKey, context)).to.deep.equal({
        public: false,
        randomUser: false,
        collectiveAdmin: true,
        collectiveAccountant: false,
        hostAdmin: true,
        hostAccountant: false,
        expenseOwner: false,
        limitedHostAdmin: false,
        platformAdmin: false,
      });
    });
  });

  describe('getExpenseAmountInDifferentCurrency', () => {
    describe('Wise', () => {
      it('returns the amount in expense currency', async () => {
        const payoutMethod = await fakePayoutMethod({
          service: 'TRANSFERWISE',
          type: PayoutMethodTypes.BANK_ACCOUNT,
        } as Parameters<typeof fakePayoutMethod>[0]);
        const expense = await fakeExpense({ PayoutMethodId: payoutMethod.id, amount: 1000, currency: 'EUR' });
        const amount = await getExpenseAmountInDifferentCurrency(expense, 'EUR', contexts.normal.req.public);
        expect(amount).to.deep.eq({
          value: 1000,
          currency: 'EUR',
          exchangeRate: null,
        });
      });

      describe('converts the amount to collective currency', () => {
        let expense;

        before(async () => {
          const payoutMethod = await fakePayoutMethod({
            service: 'TRANSFERWISE',
            type: PayoutMethodTypes.BANK_ACCOUNT,
          } as Parameters<typeof fakePayoutMethod>[0]);
          const collective = await fakeCollective({ currency: 'USD' });
          expense = await fakeExpense({
            PayoutMethodId: payoutMethod.id,
            CollectiveId: collective.id,
            amount: 1000,
            currency: 'EUR',
          });
        });

        it('when there is no data (uses the mocked 1.1)', async () => {
          const amount = await getExpenseAmountInDifferentCurrency(expense, 'USD', contexts.normal.req.public);
          expect(amount).to.deep.eq({
            value: 1100,
            currency: 'USD',
            exchangeRate: {
              date: amount.exchangeRate!.date, // We don't really care about the date
              fromCurrency: 'EUR',
              isApproximate: true,
              source: 'OPENCOLLECTIVE',
              toCurrency: 'USD',
              value: 1.1,
            },
          });
        });

        it('when there is data', async () => {
          await expense.update({
            data: {
              transfer: {
                sourceCurrency: 'USD', // Host currency
                targetCurrency: 'EUR', // Expense/Payout method currency
                rate: 1.4,
              },
            },
          });

          const amount = await getExpenseAmountInDifferentCurrency(expense, 'USD', contexts.normal.req.public);
          expect(amount).to.deep.eq({
            value: 714, // 1 * (1 / 1.4)
            currency: 'USD',
            exchangeRate: {
              date: amount.exchangeRate!.date, // We don't really care about the date
              fromCurrency: 'EUR',
              isApproximate: false,
              source: 'WISE',
              toCurrency: 'USD',
              value: 1 / 1.4,
            },
          });
        });
      });
    });

    describe('PayPal', async () => {
      let expense: Expense;

      before(async () => {
        const payoutMethod = await fakePayoutMethod({ service: 'PAYPAL', type: PayoutMethodTypes.PAYPAL } as Parameters<
          typeof fakePayoutMethod
        >[0]);
        const collective = await fakeCollective({ currency: 'USD' });
        expense = await fakeExpense({
          PayoutMethodId: payoutMethod.id,
          CollectiveId: collective.id,
          amount: 1000,
          currency: 'EUR',
        });
      });

      describe('converts the amount to collective currency', () => {
        it('when there is no data (uses the mocked 1.1)', async () => {
          const amount = await getExpenseAmountInDifferentCurrency(expense, 'USD', contexts.normal.req.public);
          expect(amount).to.deep.eq({
            value: 1100,
            currency: 'USD',
            exchangeRate: {
              date: amount.exchangeRate!.date, // We don't really care about the date
              fromCurrency: 'EUR',
              isApproximate: true,
              source: 'OPENCOLLECTIVE',
              toCurrency: 'USD',
              value: 1.1,
            },
          });
        });

        it('when there is data', async () => {
          await expense.update({
            data: {
              /* eslint-disable camelcase */
              currency_conversion: {
                from_amount: { currency: 'EUR', value: 1000 },
                to_amount: { currency: 'USD', value: 1600 },
                exchange_rate: 1.6,
              },
              /* eslint-enable camelcase */
            },
          });

          const amount = await getExpenseAmountInDifferentCurrency(expense, 'USD', contexts.normal.req.public);
          expect(amount).to.deep.eq({
            value: 1600,
            currency: 'USD',
            exchangeRate: {
              date: amount.exchangeRate!.date, // We don't really care about the date
              fromCurrency: 'EUR',
              isApproximate: false,
              source: 'PAYPAL',
              toCurrency: 'USD',
              value: 1.6,
            },
          });
        });
      });
    });

    describe('Manual', async () => {
      let expense: Expense;

      before(async () => {
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const collective = await fakeCollective({ currency: 'USD' });
        expense = await fakeExpense({
          PayoutMethodId: payoutMethod.id,
          CollectiveId: collective.id,
          amount: 1000,
          currency: 'EUR',
        });
      });

      describe('converts the amount to collective currency', () => {
        it('when there is no data (uses the mocked 1.1)', async () => {
          const amount = await getExpenseAmountInDifferentCurrency(expense, 'USD', contexts.normal.req.public);
          expect(amount).to.deep.eq({
            value: 1100,
            currency: 'USD',
            exchangeRate: {
              date: amount.exchangeRate!.date, // We don't really care about the date
              fromCurrency: 'EUR',
              isApproximate: true,
              source: 'OPENCOLLECTIVE',
              toCurrency: 'USD',
              value: 1.1,
            },
          });
        });

        it("when it's paid and the expense currency matches the host currency", async () => {
          await createTransactionsFromPaidExpense(expense.collective!.host, expense, undefined, 1.6);
          await expense.update({ status: 'PAID' });

          const amount = await getExpenseAmountInDifferentCurrency(expense, 'USD', contexts.normal.req.public);
          expect(amount).to.deep.eq({
            value: 1600,
            currency: 'USD',
            exchangeRate: null,
          });
        });
      });
    });

    describe('Paid expenses', () => {
      it('does not reuse the expense to host FX rate for a currency that is not the host one', async () => {
        const host = await fakeHost({ currency: 'USD' });
        const collective = await fakeCollective({ currency: 'USD', HostCollectiveId: host.id });
        const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
        const expense = await fakeExpense({
          PayoutMethodId: payoutMethod.id,
          CollectiveId: collective.id,
          amount: 1000,
          currency: 'EUR',
        });
        await createTransactionsFromPaidExpense(host, expense, undefined, 1.6);
        await expense.update({ status: 'PAID' });

        const amount = await getExpenseAmountInDifferentCurrency(expense, 'GBP', makeRequest());
        expect(amount).to.deep.eq({
          value: 1100, // Falls back on the mocked 1.1 internal rate, not on the 1.6 EUR->USD rate
          currency: 'GBP',
          exchangeRate: {
            date: amount.exchangeRate!.date,
            fromCurrency: 'EUR',
            isApproximate: true,
            source: 'OPENCOLLECTIVE',
            toCurrency: 'GBP',
            value: 1.1,
          },
        });
      });

      it('converts the expense to host FX rate with the recorded rate when the account currency is requested', async () => {
        const host = await fakeHost({ currency: 'USD' });
        const collective = await fakeCollective({ currency: 'GBP', HostCollectiveId: host.id });
        const expense = await fakeExpense({
          CollectiveId: collective.id,
          amount: 10000,
          currency: 'EUR',
          status: 'PAID',
        });
        const common = {
          ExpenseId: expense.id,
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          kind: TransactionKind.EXPENSE,
          currency: 'GBP' as const,
          hostCurrency: 'USD' as const,
          hostCurrencyFxRate: 1.25, // GBP -> USD
          data: { expenseToHostFxRate: 1.1 }, // EUR -> USD
        };
        await fakeTransaction({ ...common, type: 'DEBIT', amount: -8800, amountInHostCurrency: -11000 });
        await fakeTransaction({ ...common, type: 'CREDIT', amount: 8800, amountInHostCurrency: 11000 });

        const amount = await getExpenseAmountInDifferentCurrency(expense, 'GBP', makeRequest());
        expect(amount.value).to.eq(8800);
        expect(amount.currency).to.eq('GBP');
        expect(amount.exchangeRate!.fromCurrency).to.eq('EUR');
        expect(amount.exchangeRate!.toCurrency).to.eq('GBP');
        expect(amount.exchangeRate!.value).to.be.closeTo(0.88, 0.00001);
        expect(amount.exchangeRate!.isApproximate).to.be.false;
      });
    });
  });

  describe('checkHasBalanceToPayExpense', () => {
    let host: Collective, collective: Collective, payoutMethod: PayoutMethod;
    before(async () => {
      host = await fakeHost({ currency: 'USD' });
      collective = await fakeCollective({ currency: 'USD', HostCollectiveId: host.id });
      payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      await fakeTransaction({
        type: 'CREDIT',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        amount: 1000 * 100,
      });
      await models.UsdExchangeRate.destroy({ where: { currency: ['BRL', 'EUR'] } });
      await Promise.all([
        fakeCurrencyExchangeRate({ from: 'USD', to: 'BRL', rate: 5.0, createdAt: moment().subtract(3, 'days') }),
        fakeCurrencyExchangeRate({ from: 'USD', to: 'BRL', rate: 5.1, createdAt: moment().subtract(2, 'days') }),
        fakeCurrencyExchangeRate({ from: 'USD', to: 'BRL', rate: 5.2, createdAt: moment().subtract(1, 'days') }),
        fakeCurrencyExchangeRate({ from: 'USD', to: 'BRL', rate: 5.1, createdAt: moment() }),
        fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 1, createdAt: moment().subtract(3, 'days') }),
        fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 1.1, createdAt: moment().subtract(2, 'days') }),
        fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 1.15, createdAt: moment().subtract(1, 'days') }),
        fakeCurrencyExchangeRate({ from: 'USD', to: 'EUR', rate: 1.05, createdAt: moment() }),
      ]);
    });

    it('throws if the collective has not enough balance to cover for the expense', async () => {
      const expense = await fakeExpense({
        currency: 'USD',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        PayoutMethodId: payoutMethod.id,
        FromCollectiveId: payoutMethod.CollectiveId,
        amount: 100001,
      });

      await expect(checkHasBalanceToPayExpense(host, expense, payoutMethod)).to.be.rejectedWith(
        'Collective does not have enough funds to pay this expense. Current balance: $1,000.00, Expense amount: $1,000.01',
      );
    });

    it('resolves if the collective has not enough balance to cover for the expense - but its a settlement', async () => {
      const expense = await fakeExpense({
        currency: 'USD',
        type: 'SETTLEMENT',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        PayoutMethodId: payoutMethod.id,
        FromCollectiveId: payoutMethod.CollectiveId,
        amount: 100001,
      });

      await expect(checkHasBalanceToPayExpense(host, expense, payoutMethod)).to.be.fulfilled;
    });

    it('throws if the collective has not enough balance to cover for the exchange rate variance', async () => {
      let expense = await fakeExpense({
        currency: 'BRL',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        PayoutMethodId: payoutMethod.id,
        FromCollectiveId: payoutMethod.CollectiveId,
        amount: 500000,
      });

      await expect(checkHasBalanceToPayExpense(host, expense, payoutMethod)).to.be.rejectedWith(
        'Collective does not have enough funds to pay this expense. Current balance: $1,000.00, Expense amount: R$5,000.00. For expenses submitted in a different currency than the collective, an error margin is applied to accommodate for fluctuations. The maximum amount that can be paid is R$4,936.70',
      );

      expense = await fakeExpense({
        currency: 'EUR',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        PayoutMethodId: payoutMethod.id,
        FromCollectiveId: payoutMethod.CollectiveId,
        amount: 500000,
      });

      await expect(checkHasBalanceToPayExpense(host, expense, payoutMethod)).to.be.rejectedWith(
        'Collective does not have enough funds to pay this expense. Current balance: $1,000.00, Expense amount: €5,000.00. For expenses submitted in a different currency than the collective, an error margin is applied to accommodate for fluctuations. The maximum amount that can be paid is €920.90',
      );
    });

    it('resolves if the collective has not enough balance to cover for the exchange rate variance - but its a settlement', async () => {
      let expense = await fakeExpense({
        currency: 'BRL',
        type: 'SETTLEMENT',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        PayoutMethodId: payoutMethod.id,
        FromCollectiveId: payoutMethod.CollectiveId,
        amount: 500000,
      });

      await expect(checkHasBalanceToPayExpense(host, expense, payoutMethod)).to.be.fulfilled;

      expense = await fakeExpense({
        currency: 'EUR',
        type: 'SETTLEMENT',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        PayoutMethodId: payoutMethod.id,
        FromCollectiveId: payoutMethod.CollectiveId,
        amount: 500000,
      });

      await expect(checkHasBalanceToPayExpense(host, expense, payoutMethod)).to.be.fulfilled;
    });
  });
});
