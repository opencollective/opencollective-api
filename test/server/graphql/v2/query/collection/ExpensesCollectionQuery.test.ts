import { expect } from 'chai';
import gql from 'fake-tag';
import { differenceBy, times } from 'lodash';
import moment from 'moment';
import { createSandbox, SinonSandbox } from 'sinon';

import ActivityTypes from '../../../../../../server/constants/activities';
import { CollectiveType } from '../../../../../../server/constants/collectives';
import ExpenseStatuses from '../../../../../../server/constants/expense-status';
import roles from '../../../../../../server/constants/roles';
import {
  US_TAX_FORM_THRESHOLD_POST_2026,
  US_TAX_FORM_THRESHOLD_PRE_2026,
} from '../../../../../../server/constants/tax-form';
import * as libcurrency from '../../../../../../server/lib/currency';
import { KYCProviderName } from '../../../../../../server/lib/kyc/providers';
import * as SqlSearchLib from '../../../../../../server/lib/sql-search';
import models, { Collective, Expense, sequelize, User } from '../../../../../../server/models';
import { CommentMainRole } from '../../../../../../server/models/Comment';
import { KYCVerificationStatus } from '../../../../../../server/models/KYCVerification';
import { LEGAL_DOCUMENT_TYPE } from '../../../../../../server/models/LegalDocument';
import PayoutMethod, { PayoutMethodTypes } from '../../../../../../server/models/PayoutMethod';
import {
  fakeActiveHost,
  fakeActivity,
  fakeCollective,
  fakeComment,
  fakeEvent,
  fakeExpense,
  fakeHost,
  fakeKYCVerification,
  fakeLegalDocument,
  fakeMember,
  fakeOrganization,
  fakePayoutMethod,
  fakePrivateHost,
  fakePrivateOrganization,
  fakeProject,
  fakeTransaction,
  fakeUser,
  fakeVendor,
  randStr,
} from '../../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../../utils';

const US_TAX_FORM_THRESHOLD =
  moment().get('year') >= 2026 ? US_TAX_FORM_THRESHOLD_POST_2026 : US_TAX_FORM_THRESHOLD_PRE_2026;

const expensesQuery = gql`
  query Expenses(
    $fromAccount: AccountReferenceInput
    $account: AccountReferenceInput
    $host: AccountReferenceInput
    $status: [ExpenseStatusFilter]
    $kycStatus: ExpenseKYCStatusFilter
    $searchTerm: String
    $customData: JSON
    $chargeHasReceipts: Boolean
    $includeChildrenExpenses: Boolean = false
    $activity: ExpenseActivityFilter
  ) {
    expenses(
      fromAccount: $fromAccount
      account: $account
      host: $host
      status: $status
      kycStatus: $kycStatus
      searchTerm: $searchTerm
      customData: $customData
      chargeHasReceipts: $chargeHasReceipts
      includeChildrenExpenses: $includeChildrenExpenses
      activity: $activity
    ) {
      totalCount
      totalAmount {
        amountsByCurrency {
          valueInCents
          currency
        }
        amount(currency: USD) {
          valueInCents
          currency
        }
      }
      nodes {
        id
        legacyId
        status
        type
        amount
        description
        tags
        payee {
          name
          slug
        }
      }
    }
  }
`;

const expensesVisibilityQuery = gql`
  query ExpensesVisibility(
    $account: AccountReferenceInput
    $accounts: [AccountReferenceInput]
    $host: AccountReferenceInput
    $fromAccount: AccountReferenceInput
    $createdByAccount: AccountReferenceInput
  ) {
    expenses(
      account: $account
      accounts: $accounts
      host: $host
      fromAccount: $fromAccount
      createdByAccount: $createdByAccount
      limit: 100
    ) {
      totalCount
      totalAmount {
        amountsByCurrency {
          valueInCents
          currency
        }
      }
      nodes {
        description
        amount
        currency
      }
      payees(limit: 100) {
        totalCount
        nodes {
          slug
        }
      }
    }
  }
`;

const accountExpensesVisibilityQuery = gql`
  query AccountExpensesVisibility($slug: String!, $direction: ExpenseDirection) {
    account(slug: $slug) {
      expenses(direction: $direction, limit: 100) {
        totalCount
        nodes {
          description
        }
      }
    }
  }
`;

/** Asserts that the count and the amounts of a collection only cover the expenses listed in its nodes */
const expectCountsToMatchNodes = expenses => {
  expect(expenses.totalCount).to.eq(expenses.nodes.length);
  const amountsByCurrency = {};
  expenses.nodes.forEach(node => {
    amountsByCurrency[node.currency] = (amountsByCurrency[node.currency] || 0) + node.amount;
  });
  expect(
    Object.fromEntries(expenses.totalAmount.amountsByCurrency.map(amount => [amount.currency, amount.valueInCents])),
  ).to.deep.eq(amountsByCurrency);
};

const expensesKycQuery = gql`
  query ExpensesKyc($host: AccountReferenceInput, $status: [ExpenseStatusFilter], $kycStatus: ExpenseKYCStatusFilter) {
    expenses(host: $host, status: $status, kycStatus: $kycStatus) {
      totalCount
      nodes {
        legacyId
      }
    }
  }
`;

/** Create a fake host */
const fakeHostWithRequiredLegalDocument = async (hostData = {}) => {
  const host = await fakeHost(hostData);
  await models.RequiredLegalDocument.create({
    HostCollectiveId: host.id,
    documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
  });
  return host;
};

describe('server/graphql/v2/collection/ExpenseCollection', () => {
  let sandbox;

  beforeEach(() => {
    sandbox = createSandbox();
    sandbox.stub(libcurrency, 'loadFxRatesMap').resolves({
      latest: {
        USD: { USD: 1 },
        GBP: { USD: 1.1 },
      },
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('It aggregates total amount', async () => {
    const collective = await fakeCollective();
    const queryParams = { account: { legacyId: collective.id } };

    await fakeExpense({
      amount: 12000,
      currency: 'USD',
      type: 'RECEIPT',
      CollectiveId: collective.id,
      status: 'PENDING',
    });
    await fakeExpense({ amount: 5000, currency: 'GBP', type: 'RECEIPT', CollectiveId: collective.id, status: 'PAID' });
    await fakeExpense({
      amount: 5000,
      currency: 'GBP',
      type: 'RECEIPT',
      CollectiveId: collective.id,
      status: 'APPROVED',
    });

    const result = await graphqlQueryV2(expensesQuery, queryParams);
    expect(result.data.expenses.totalAmount.amountsByCurrency).to.have.deep.members([
      { valueInCents: 12000, currency: 'USD' },
      { valueInCents: 10000, currency: 'GBP' },
    ]);

    expect(result.data.expenses.totalAmount.amount).to.eql({ valueInCents: 23000, currency: 'USD' });
  });

  describe('Filter on basic status', () => {
    let expenses, collective: Collective;

    before(async () => {
      collective = await fakeCollective();
      expenses = await Promise.all([
        fakeExpense({ type: 'RECEIPT', CollectiveId: collective.id, status: 'PENDING' }),
        fakeExpense({ type: 'RECEIPT', CollectiveId: collective.id, status: 'APPROVED' }),
        fakeExpense({ type: 'RECEIPT', CollectiveId: collective.id, status: 'ERROR' }),
        fakeExpense({ type: 'RECEIPT', CollectiveId: collective.id, status: 'REJECTED' }),
        fakeExpense({ type: 'RECEIPT', CollectiveId: collective.id, status: 'PAID' }),
      ]);
    });

    it('Filter on basic statuses (PENDING, APPROVED...etc)', async () => {
      const queryParams = { account: { legacyId: collective.id } };

      // All status
      let result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.data.expenses.totalCount).to.eq(expenses.length);

      result = await graphqlQueryV2(expensesQuery, { ...queryParams, status: 'ERROR' });
      expect(result.data.expenses.totalCount).to.eq(1);

      result = await graphqlQueryV2(expensesQuery, { ...queryParams, status: 'REJECTED' });
      expect(result.data.expenses.totalCount).to.eq(1);
    });

    it('returns a typed error (not reported to Sentry) when READY_TO_PAY is combined with other statuses', async () => {
      const queryParams = { account: { legacyId: collective.id }, status: ['READY_TO_PAY', 'PENDING'] };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].message).to.eq('READY_TO_PAY cannot be combined with other statuses');
      expect(result.errors![0].extensions.code).to.eq('BadRequest');
    });
  });

  describe('Invalid input', () => {
    it('returns a typed error (not reported to Sentry) when the account reference is empty', async () => {
      const result = await graphqlQueryV2(expensesQuery, { host: {} });
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].message).to.eq('Please provide an id or a slug');
      expect(result.errors![0].extensions.code).to.eq('BadRequest');
    });
  });

  describe('Filter by accounts', async () => {
    let expenses: Expense[];

    const expenseQuery = gql`
      query Expenses(
        $createdByAccount: AccountReferenceInput
        $account: AccountReferenceInput
        $host: AccountReferenceInput
        $fromAccount: AccountReferenceInput
      ) {
        expenses(createdByAccount: $createdByAccount, account: $account, host: $host, fromAccount: $fromAccount) {
          nodes {
            id
            legacyId
            account {
              legacyId
            }
            payee {
              legacyId
            }
            createdByAccount {
              legacyId
            }
          }
        }
      }
    `;

    before(async () => {
      expenses = await Promise.all(times(3, () => fakeExpense()));
    });

    it('with createdByAccount', async () => {
      const result = await graphqlQueryV2(expenseQuery, {
        createdByAccount: { legacyId: expenses[0].fromCollective.id },
      });
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.nodes.length).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenses[0].id);
    });

    it('with createdByAccount, returns nothing for a profile without a user', async () => {
      const userlessProfile = await fakeCollective({ type: CollectiveType.USER, HostCollectiveId: null });
      const result = await graphqlQueryV2(expenseQuery, { createdByAccount: { legacyId: userlessProfile.id } });
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.nodes).to.have.length(0);
    });

    describe('with account', () => {
      describe('children expenses', () => {
        it('are not returned by default', async () => {
          const parentCollective = await fakeCollective();
          const childCollective = await fakeProject({ ParentCollectiveId: parentCollective.id });
          await fakeExpense({ type: 'RECEIPT', CollectiveId: childCollective.id, status: 'APPROVED' });
          const result = await graphqlQueryV2(expensesQuery, { account: { legacyId: parentCollective.id } });
          expect(result.data.expenses.totalCount).to.eq(0);
        });

        it('are returned if includeChildrenExpenses is true', async () => {
          const parentCollective = await fakeCollective();
          const childCollective = await fakeProject({ ParentCollectiveId: parentCollective.id });
          await fakeExpense({ type: 'RECEIPT', CollectiveId: childCollective.id, status: 'APPROVED' });
          const result = await graphqlQueryV2(expensesQuery, {
            account: { legacyId: parentCollective.id },
            includeChildrenExpenses: true,
          });
          expect(result.data.expenses.totalCount).to.eq(1);
        });
      });
    });

    describe('with fromAccount (payee)', () => {
      describe('children expenses', () => {
        it('are not returned by default', async () => {
          const parentCollective = await fakeCollective();
          const childCollective = await fakeProject({ ParentCollectiveId: parentCollective.id });
          await fakeExpense({ type: 'RECEIPT', FromCollectiveId: childCollective.id, status: 'APPROVED' });
          const result = await graphqlQueryV2(expensesQuery, { fromAccount: { legacyId: parentCollective.id } });
          expect(result.data.expenses.totalCount).to.eq(0);
        });

        it('are returned if includeChildrenExpenses is true', async () => {
          const parentCollective = await fakeCollective();
          const childCollective = await fakeProject({ ParentCollectiveId: parentCollective.id });
          await fakeExpense({ type: 'RECEIPT', FromCollectiveId: childCollective.id, status: 'APPROVED' });
          const result = await graphqlQueryV2(expensesQuery, {
            fromAccount: { legacyId: parentCollective.id },
            includeChildrenExpenses: true,
          });
          expect(result.data.expenses.totalCount).to.eq(1);
        });
      });
    });
  });

  describe('Expense collection visibility for private organizations', () => {
    let privateHost: Collective;
    let privateCollective: Collective;
    let privateCollective2: Collective;
    let publicCollective: Collective;
    let submitterUser: User;
    let privateHostAdminUser: User;
    let privateCollectiveAdminUser: User;
    let privateCollective2AdminUser;
    let randomUser: User;
    let publicHost;
    let publicHostAdminUser: User;
    let publicCollectiveAdminUser: User;
    let privatePayee;
    let privatePayeeAdminUser: User;

    before(async () => {
      privateHostAdminUser = await fakeUser();
      privateHost = await fakePrivateHost({ admin: privateHostAdminUser.collective });
      privateCollectiveAdminUser = await fakeUser();
      privateCollective = await fakeCollective({
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        approvedAt: new Date(),
        admin: privateCollectiveAdminUser.collective,
      });
      privateCollective2AdminUser = await fakeUser();
      privateCollective2 = await fakeCollective({
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        approvedAt: new Date(),
        admin: privateCollective2AdminUser.collective,
      });
      publicHostAdminUser = await fakeUser();
      publicHost = await fakeActiveHost({ admin: publicHostAdminUser.collective });
      publicCollectiveAdminUser = await fakeUser();
      publicCollective = await fakeCollective({
        HostCollectiveId: publicHost.id,
        approvedAt: new Date(),
        admin: publicCollectiveAdminUser.collective,
      });
      submitterUser = await fakeUser();
      randomUser = await fakeUser();

      await fakeExpense({
        CollectiveId: privateCollective.id,
        FromCollectiveId: submitterUser.CollectiveId,
        UserId: submitterUser.id,
        description: 'Expense to private collective 1',
      });
      await fakeExpense({
        CollectiveId: privateCollective2.id,
        FromCollectiveId: submitterUser.CollectiveId,
        UserId: submitterUser.id,
        description: 'Expense to private collective 2',
      });
      await fakeExpense({
        CollectiveId: publicCollective.id,
        FromCollectiveId: submitterUser.CollectiveId,
        UserId: submitterUser.id,
        description: 'Expense to public collective',
      });

      privatePayeeAdminUser = await fakeUser();
      privatePayee = await fakePrivateOrganization({ admin: privatePayeeAdminUser.collective });
      await fakeExpense({
        CollectiveId: publicCollective.id,
        FromCollectiveId: privatePayee.id,
        UserId: submitterUser.id,
        status: ExpenseStatuses.PAID,
        description: 'Expense from private org to public collective',
      });
    });

    describe('when listing expenses from an individual', () => {
      const queryFromSubmitterProfile = () => ({
        fromAccount: { legacyId: submitterUser.CollectiveId },
      });

      it('user can see own submitted expenses to private organization', async () => {
        const result = await graphqlQueryV2(expensesQuery, queryFromSubmitterProfile(), submitterUser);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.expenses.nodes.map(n => n.description);
        expect(descriptions).to.include.members([
          'Expense to private collective 1',
          'Expense to private collective 2',
          'Expense to public collective',
        ]);
      });

      it('host admins can see expenses to private organizations', async () => {
        const result = await graphqlQueryV2(expensesQuery, queryFromSubmitterProfile(), privateHostAdminUser);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.expenses.nodes.map(n => n.description);
        expect(descriptions).to.include.members([
          'Expense to private collective 1',
          'Expense to private collective 2',
          'Expense to public collective',
        ]);
      });

      it('collective admins can see expenses to private collective', async () => {
        const result = await graphqlQueryV2(expensesQuery, queryFromSubmitterProfile(), privateCollectiveAdminUser);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.expenses.nodes.map(n => n.description);
        expect(descriptions).to.include.members(['Expense to private collective 1', 'Expense to public collective']);
        expect(descriptions).to.not.include('Expense to private collective 2');
      });

      it("random user can't see expenses to private organizations", async () => {
        const result = await graphqlQueryV2(expensesQuery, queryFromSubmitterProfile(), randomUser);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.expenses.nodes.map(n => n.description);
        expect(descriptions).to.eql(['Expense to public collective']);
      });

      it("admin of other collective under same host can't see expenses to private collective", async () => {
        const result = await graphqlQueryV2(expensesQuery, queryFromSubmitterProfile(), privateCollectiveAdminUser);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.expenses.nodes.map(n => n.description);
        expect(descriptions).to.not.include('Expense to private collective 2');
      });

      it("unauthenticated can't see expenses to private organizations", async () => {
        const result = await graphqlQueryV2(expensesQuery, queryFromSubmitterProfile(), null);
        expect(result.errors).to.not.exist;
        const descriptions = result.data.expenses.nodes.map(n => n.description);
        expect(descriptions).to.eql(['Expense to public collective']);
      });
    });

    describe('private organizations', () => {
      const privateExpenseForbiddenMessage =
        'One or more of the accounts are private. You must be a member to view them.';

      it("can't be queried by random user (account, host, fromAccount)", async () => {
        for (const variables of [
          { account: { legacyId: privateCollective.id } },
          { host: { legacyId: privateHost.id } },
          { fromAccount: { legacyId: privateCollective.id } },
        ]) {
          const result = await graphqlQueryV2(expensesQuery, variables, randomUser);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(privateExpenseForbiddenMessage);
        }
      });

      it("can't be queried by unauthenticated (account, host, fromAccount)", async () => {
        for (const variables of [
          { account: { legacyId: privateCollective.id } },
          { host: { legacyId: privateHost.id } },
          { fromAccount: { legacyId: privateCollective.id } },
        ]) {
          const result = await graphqlQueryV2(expensesQuery, variables, null);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(privateExpenseForbiddenMessage);
        }
      });

      it("can't be queried by other collective admin under same host", async () => {
        const result = await graphqlQueryV2(
          expensesQuery,
          { account: { legacyId: privateCollective2.id } },
          privateCollectiveAdminUser,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(privateExpenseForbiddenMessage);
      });

      it('can be queried by collective admin', async () => {
        const result = await graphqlQueryV2(
          expensesQuery,
          { account: { legacyId: privateCollective.id } },
          privateCollectiveAdminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.nodes.map(n => n.description)).to.include('Expense to private collective 1');
      });

      it('can be queried by host admin', async () => {
        const result = await graphqlQueryV2(
          expensesQuery,
          { host: { legacyId: privateHost.id } },
          privateHostAdminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.nodes.map(n => n.description)).to.include.members([
          'Expense to private collective 1',
          'Expense to private collective 2',
        ]);
      });

      it('does not list expenses with a private payee on a public collective to viewers without access', async () => {
        for (const user of [null, randomUser, privateCollectiveAdminUser]) {
          const result = await graphqlQueryV2(expensesQuery, { account: { legacyId: publicCollective.id } }, user);
          expect(result.errors).to.not.exist;
          expect(result.data.expenses.nodes.map(n => n.description)).to.deep.eq(['Expense to public collective']);
          expect(result.data.expenses.totalCount).to.eq(1);
        }
      });

      it('lists expenses with a private payee on a public collective to viewers with access to the payee', async () => {
        const result = await graphqlQueryV2(
          expensesQuery,
          { account: { legacyId: publicCollective.id } },
          privatePayeeAdminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.eq(2);
        const expense = result.data.expenses.nodes.find(
          n => n.description === 'Expense from private org to public collective',
        );
        expect(expense.payee.slug).to.eq(privatePayee.slug);
      });
    });

    describe('when the payee of an expense is private', () => {
      const privatePayeeExpense = 'Expense from private org to public collective';
      let privatePayeeAccountantUser: User;
      let otherPublicCollective;

      before(async () => {
        privatePayeeAccountantUser = await fakeUser();
        await fakeMember({
          CollectiveId: privatePayee.id,
          MemberCollectiveId: privatePayeeAccountantUser.CollectiveId,
          role: roles.ACCOUNTANT,
        });
        otherPublicCollective = await fakeCollective({ HostCollectiveId: publicHost.id, approvedAt: new Date() });
        await fakeExpense({
          CollectiveId: otherPublicCollective.id,
          FromCollectiveId: privatePayee.id,
          UserId: submitterUser.id,
          description: 'Expense from private org to other public collective',
        });
      });

      it('is not listed to viewers without access, whatever the scope of the query', async () => {
        for (const user of [null, randomUser, privateCollectiveAdminUser]) {
          for (const variables of [
            { account: { legacyId: publicCollective.id } },
            { accounts: [{ legacyId: publicCollective.id }, { legacyId: otherPublicCollective.id }] },
            { host: { legacyId: publicHost.id } },
            { createdByAccount: { legacyId: submitterUser.CollectiveId } },
          ]) {
            const result = await graphqlQueryV2(expensesVisibilityQuery, variables, user);
            expect(result.errors).to.not.exist;
            const descriptions = result.data.expenses.nodes.map(n => n.description);
            expect(descriptions).to.include('Expense to public collective');
            expect(descriptions).to.not.include(privatePayeeExpense);
            expect(descriptions).to.not.include('Expense from private org to other public collective');
            expectCountsToMatchNodes(result.data.expenses);
          }
        }
      });

      it('is listed to the admins and accountants of the payee', async () => {
        for (const user of [privatePayeeAdminUser, privatePayeeAccountantUser]) {
          for (const variables of [
            { account: { legacyId: publicCollective.id } },
            { host: { legacyId: publicHost.id } },
            { fromAccount: { legacyId: privatePayee.id } },
            { createdByAccount: { legacyId: submitterUser.CollectiveId } },
          ]) {
            const result = await graphqlQueryV2(expensesVisibilityQuery, variables, user);
            expect(result.errors).to.not.exist;
            expect(result.data.expenses.nodes.map(n => n.description)).to.include(privatePayeeExpense);
            expectCountsToMatchNodes(result.data.expenses);
          }
        }
      });

      it('is listed to the admins of the paying account and of its host', async () => {
        for (const [user, variables] of [
          [publicCollectiveAdminUser, { account: { legacyId: publicCollective.id } }],
          [publicCollectiveAdminUser, { host: { legacyId: publicHost.id } }],
          [publicCollectiveAdminUser, { createdByAccount: { legacyId: submitterUser.CollectiveId } }],
          [publicHostAdminUser, { account: { legacyId: publicCollective.id } }],
          [publicHostAdminUser, { host: { legacyId: publicHost.id } }],
          [publicHostAdminUser, { createdByAccount: { legacyId: submitterUser.CollectiveId } }],
        ] as const) {
          const result = await graphqlQueryV2(expensesVisibilityQuery, variables, user);
          expect(result.errors).to.not.exist;
          expect(result.data.expenses.nodes.map(n => n.description)).to.include(privatePayeeExpense);
          expectCountsToMatchNodes(result.data.expenses);
        }
      });

      it('is only listed for the accounts on which the viewer has a role', async () => {
        const result = await graphqlQueryV2(
          expensesVisibilityQuery,
          { accounts: [{ legacyId: publicCollective.id }, { legacyId: otherPublicCollective.id }] },
          publicCollectiveAdminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.nodes.map(n => n.description)).to.have.members([
          'Expense to public collective',
          privatePayeeExpense,
        ]);
        expectCountsToMatchNodes(result.data.expenses);
      });

      it('is listed to the admins of the parent or of the host of the payee', async () => {
        const thirdPublicCollective = await fakeCollective();
        const privatePayeeProject = await fakeProject({ ParentCollectiveId: privatePayee.id, isPrivate: true });
        await fakeExpense({
          CollectiveId: thirdPublicCollective.id,
          FromCollectiveId: privatePayeeProject.id,
          description: 'Expense from a project of the private org',
        });
        await fakeExpense({
          CollectiveId: thirdPublicCollective.id,
          FromCollectiveId: privateCollective.id,
          description: 'Expense from private collective 1',
        });

        const getDescriptions = async (user: User | null) => {
          const variables = { account: { legacyId: thirdPublicCollective.id } };
          const result = await graphqlQueryV2(expensesVisibilityQuery, variables, user);
          expect(result.errors).to.not.exist;
          expectCountsToMatchNodes(result.data.expenses);
          return result.data.expenses.nodes.map(n => n.description);
        };

        expect(await getDescriptions(privatePayeeAdminUser)).to.deep.eq(['Expense from a project of the private org']);
        expect(await getDescriptions(privateHostAdminUser)).to.deep.eq(['Expense from private collective 1']);
        expect(await getDescriptions(privateCollectiveAdminUser)).to.deep.eq(['Expense from private collective 1']);
        expect(await getDescriptions(privateCollective2AdminUser)).to.deep.eq([]);
        expect(await getDescriptions(randomUser)).to.deep.eq([]);
        expect(await getDescriptions(null)).to.deep.eq([]);
      });

      it('is listed to root users', async () => {
        const rootUser = await fakeUser({ data: { isRoot: true } });
        await fakeMember({ CollectiveId: 1, MemberCollectiveId: rootUser.CollectiveId, role: roles.ADMIN });
        const result = await graphqlQueryV2(
          expensesVisibilityQuery,
          { account: { legacyId: publicCollective.id } },
          rootUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.nodes.map(n => n.description)).to.include(privatePayeeExpense);
        expectCountsToMatchNodes(result.data.expenses);
      });
    });

    describe('payees', () => {
      let privateOnlyPayeeUser: User;
      const getPayeeSlugs = result => result.data.expenses.payees.nodes.map(n => n.slug);

      before(async () => {
        privateOnlyPayeeUser = await fakeUser();
        await fakeExpense({
          CollectiveId: privateCollective2.id,
          FromCollectiveId: privateOnlyPayeeUser.CollectiveId,
          UserId: privateOnlyPayeeUser.id,
          description: 'Other expense to private collective 2',
        });
      });

      it('does not include a private payee for viewers without access', async () => {
        for (const user of [null, randomUser, privateCollectiveAdminUser]) {
          for (const variables of [
            { account: { legacyId: publicCollective.id } },
            { host: { legacyId: publicHost.id } },
          ]) {
            const result = await graphqlQueryV2(expensesVisibilityQuery, variables, user);
            expect(result.errors).to.not.exist;
            expect(getPayeeSlugs(result)).to.deep.eq([submitterUser.collective.slug]);
            expect(result.data.expenses.payees.totalCount).to.eq(1);
          }
        }
      });

      it('includes a private payee for viewers with access to it or to the paying account', async () => {
        for (const user of [privatePayeeAdminUser, publicCollectiveAdminUser, publicHostAdminUser]) {
          for (const variables of [
            { account: { legacyId: publicCollective.id } },
            { host: { legacyId: publicHost.id } },
          ]) {
            const result = await graphqlQueryV2(expensesVisibilityQuery, variables, user);
            expect(result.errors).to.not.exist;
            expect(getPayeeSlugs(result)).to.include.members([submitterUser.collective.slug, privatePayee.slug]);
          }
        }
      });

      it('is scoped to the payee or to the submitter of the query', async () => {
        for (const variables of [
          { fromAccount: { legacyId: submitterUser.CollectiveId } },
          { createdByAccount: { legacyId: submitterUser.CollectiveId } },
        ]) {
          const result = await graphqlQueryV2(expensesVisibilityQuery, variables, null);
          expect(result.errors).to.not.exist;
          expect(result.data.expenses.nodes.map(n => n.description)).to.deep.eq(['Expense to public collective']);
          expect(getPayeeSlugs(result)).to.deep.eq([submitterUser.collective.slug]);
          expect(result.data.expenses.payees.totalCount).to.eq(1);
        }

        const resultAsPayeeAdmin = await graphqlQueryV2(
          expensesVisibilityQuery,
          { createdByAccount: { legacyId: submitterUser.CollectiveId } },
          privatePayeeAdminUser,
        );
        expect(resultAsPayeeAdmin.errors).to.not.exist;
        expect(getPayeeSlugs(resultAsPayeeAdmin)).to.have.members([submitterUser.collective.slug, privatePayee.slug]);
      });

      it('does not include payees whose expenses are all on private accounts the viewer cannot see', async () => {
        const variables = { fromAccount: { legacyId: privateOnlyPayeeUser.CollectiveId } };
        for (const user of [null, randomUser, privateCollectiveAdminUser]) {
          const result = await graphqlQueryV2(expensesVisibilityQuery, variables, user);
          expect(result.errors).to.not.exist;
          expect(result.data.expenses.nodes).to.deep.eq([]);
          expect(getPayeeSlugs(result)).to.deep.eq([]);
          expect(result.data.expenses.payees.totalCount).to.eq(0);
        }

        for (const user of [privateOnlyPayeeUser, privateCollective2AdminUser, privateHostAdminUser]) {
          const result = await graphqlQueryV2(expensesVisibilityQuery, variables, user);
          expect(result.errors).to.not.exist;
          expect(result.data.expenses.nodes.map(n => n.description)).to.deep.eq([
            'Other expense to private collective 2',
          ]);
          expect(getPayeeSlugs(result)).to.deep.eq([privateOnlyPayeeUser.collective.slug]);
        }
      });

      it('follows the same rules as the expenses when listing the payees of a host', async () => {
        const variables = { host: { legacyId: privateHost.id } };
        const resultAsHostAdmin = await graphqlQueryV2(expensesVisibilityQuery, variables, privateHostAdminUser);
        expect(resultAsHostAdmin.errors).to.not.exist;
        expect(getPayeeSlugs(resultAsHostAdmin)).to.include.members([
          submitterUser.collective.slug,
          privateOnlyPayeeUser.collective.slug,
        ]);

        const resultAsCollectiveAdmin = await graphqlQueryV2(
          expensesVisibilityQuery,
          variables,
          privateCollectiveAdminUser,
        );
        expect(resultAsCollectiveAdmin.errors).to.not.exist;
        expect(getPayeeSlugs(resultAsCollectiveAdmin)).to.include(submitterUser.collective.slug);
        expect(getPayeeSlugs(resultAsCollectiveAdmin)).to.not.include(privateOnlyPayeeUser.collective.slug);
      });
    });

    describe('when listing the expenses of a host', () => {
      let privateHostAccountantUser: User;
      let privateCollectiveAccountantUser: User;

      before(async () => {
        privateHostAccountantUser = await fakeUser();
        await fakeMember({
          CollectiveId: privateHost.id,
          MemberCollectiveId: privateHostAccountantUser.CollectiveId,
          role: roles.ACCOUNTANT,
        });
        privateCollectiveAccountantUser = await fakeUser();
        await fakeMember({
          CollectiveId: privateCollective.id,
          MemberCollectiveId: privateCollectiveAccountantUser.CollectiveId,
          role: roles.ACCOUNTANT,
        });
      });

      it('only host admins and accountants can list the expenses of every hosted account', async () => {
        for (const user of [privateHostAdminUser, privateHostAccountantUser]) {
          const result = await graphqlQueryV2(expensesVisibilityQuery, { host: { legacyId: privateHost.id } }, user);
          expect(result.errors).to.not.exist;
          const descriptions = result.data.expenses.nodes.map(n => n.description);
          expect(descriptions).to.include.members([
            'Expense to private collective 1',
            'Expense to private collective 2',
          ]);
          expectCountsToMatchNodes(result.data.expenses);
        }
      });

      it('admins and accountants of a hosted account only list the expenses of their own account', async () => {
        for (const user of [privateCollectiveAdminUser, privateCollectiveAccountantUser]) {
          const result = await graphqlQueryV2(expensesVisibilityQuery, { host: { legacyId: privateHost.id } }, user);
          expect(result.errors).to.not.exist;
          const descriptions = result.data.expenses.nodes.map(n => n.description);
          expect(descriptions).to.include('Expense to private collective 1');
          expect(descriptions).to.not.include('Expense to private collective 2');
          expectCountsToMatchNodes(result.data.expenses);
        }
      });

      it('lists the expenses of a public host to everyone', async () => {
        for (const user of [null, randomUser, privateCollectiveAdminUser]) {
          const result = await graphqlQueryV2(
            expensesVisibilityQuery,
            { host: { legacyId: publicCollective.HostCollectiveId } },
            user,
          );
          expect(result.errors).to.not.exist;
          const descriptions = result.data.expenses.nodes.map(n => n.description);
          expect(descriptions).to.include('Expense to public collective');
          expectCountsToMatchNodes(result.data.expenses);
        }
      });
    });

    describe('when listing the expenses of the private host account', () => {
      before(async () => {
        await fakeExpense({
          CollectiveId: privateHost.id,
          FromCollectiveId: submitterUser.CollectiveId,
          UserId: submitterUser.id,
          description: 'Expense to private host',
        });
        await fakeExpense({
          CollectiveId: privateCollective.id,
          FromCollectiveId: privateHost.id,
          UserId: privateHostAdminUser.id,
          description: 'Expense from private host to private collective 1',
        });
        await fakeExpense({
          CollectiveId: (await fakeCollective()).id,
          FromCollectiveId: privateHost.id,
          UserId: privateHostAdminUser.id,
          description: 'Expense from private host to another collective',
        });
      });

      it('host admins list the expenses of the host account', async () => {
        const result = await graphqlQueryV2(
          expensesVisibilityQuery,
          { account: { legacyId: privateHost.id } },
          privateHostAdminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.nodes.map(n => n.description)).to.deep.eq(['Expense to private host']);
        expectCountsToMatchNodes(result.data.expenses);

        const resultFromAccount = await graphqlQueryV2(
          accountExpensesVisibilityQuery,
          { slug: privateHost.slug },
          privateHostAdminUser,
        );
        expect(resultFromAccount.errors).to.not.exist;
        expect(resultFromAccount.data.account.expenses.nodes.map(n => n.description)).to.have.members([
          'Expense to private host',
          'Expense from private host to private collective 1',
          'Expense from private host to another collective',
        ]);
      });

      it('admins of a hosted account do not list the expenses of the host account', async () => {
        const result = await graphqlQueryV2(
          expensesVisibilityQuery,
          { account: { legacyId: privateHost.id } },
          privateCollectiveAdminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.nodes.map(n => n.description)).to.deep.eq([]);
        expectCountsToMatchNodes(result.data.expenses);

        for (const direction of ['RECEIVED', null]) {
          const resultFromAccount = await graphqlQueryV2(
            accountExpensesVisibilityQuery,
            { slug: privateHost.slug, direction },
            privateCollectiveAdminUser,
          );
          expect(resultFromAccount.errors).to.not.exist;
          const descriptions = resultFromAccount.data.account.expenses.nodes.map(n => n.description);
          expect(descriptions).to.not.include('Expense to private host');
          expect(resultFromAccount.data.account.expenses.totalCount).to.eq(descriptions.length);
        }
      });

      it('admins of a hosted account only list what the host account submitted to their own account', async () => {
        for (const direction of ['SUBMITTED', null]) {
          const result = await graphqlQueryV2(
            accountExpensesVisibilityQuery,
            { slug: privateHost.slug, direction },
            privateCollectiveAdminUser,
          );
          expect(result.errors).to.not.exist;
          expect(result.data.account.expenses.nodes.map(n => n.description)).to.deep.eq([
            'Expense from private host to private collective 1',
          ]);
          expect(result.data.account.expenses.totalCount).to.eq(1);
        }
      });
    });
  });

  describe('lastCommentBy filters', () => {
    const expensesLastCommentQuery = gql`
      query ExpensesLastComment(
        $host: AccountReferenceInput
        $fromAccount: AccountReferenceInput
        $lastCommentBy: [LastCommentBy]
        $searchTerm: String
      ) {
        expenses(host: $host, fromAccount: $fromAccount, lastCommentBy: $lastCommentBy, searchTerm: $searchTerm) {
          totalCount
          nodes {
            legacyId
          }
        }
      }
    `;

    it('NON_FROM_ACCOUNT_ADMIN: returns expenses whose last comment is not authored by an admin of the expense payee', async () => {
      const payeeAdmin = await fakeUser();
      const payeeCollective = await fakeCollective({ admin: payeeAdmin });
      const submitterUser = await fakeUser();
      const outsider = await fakeUser();
      const payerCollective = await fakeCollective();
      await fakeExpense({ items: [] }); // Noise: unrelated expense

      const expenseWithOutsiderReply = await fakeExpense({
        FromCollectiveId: payeeCollective.id,
        CollectiveId: payerCollective.id,
        UserId: submitterUser.id,
        items: [],
        status: ExpenseStatuses.PENDING,
      });
      await fakeComment({
        ExpenseId: expenseWithOutsiderReply.id,
        CollectiveId: payerCollective.id,
        CreatedByUserId: outsider.id,
        FromCollectiveId: outsider.CollectiveId,
        mainCommenterRole: CommentMainRole.PUBLIC,
      });

      const expenseWithPayeeAdminReply = await fakeExpense({
        FromCollectiveId: payeeCollective.id,
        CollectiveId: payerCollective.id,
        UserId: submitterUser.id,
        items: [],
        status: ExpenseStatuses.PENDING,
      });
      await fakeComment({
        ExpenseId: expenseWithPayeeAdminReply.id,
        CollectiveId: payerCollective.id,
        CreatedByUserId: payeeAdmin.id,
        FromCollectiveId: payeeAdmin.CollectiveId,
        mainCommenterRole: CommentMainRole.FROM_COLLECTIVE_ADMIN,
      });

      // Expense with no comments - should not appear in the filter
      await fakeExpense({
        FromCollectiveId: payeeCollective.id,
        CollectiveId: payerCollective.id,
        UserId: submitterUser.id,
        items: [],
        status: ExpenseStatuses.PENDING,
      });

      const result = await graphqlQueryV2(
        expensesLastCommentQuery,
        {
          fromAccount: { legacyId: payeeCollective.id },
          lastCommentBy: ['NON_FROM_ACCOUNT_ADMIN'],
        },
        payeeAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes.map(n => n.legacyId)).to.deep.eq([expenseWithOutsiderReply.id]);
    });

    it('NON_FROM_ACCOUNT_ADMIN: returns empty results when caller cannot comment on expenses', async () => {
      const payeeAdmin = await fakeUser();
      const payeeCollective = await fakeCollective({ admin: payeeAdmin });
      const outsider = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: payeeCollective.id,
        items: [],
        status: ExpenseStatuses.PENDING,
      });

      await fakeComment({
        ExpenseId: expense.id,
        CollectiveId: expense.CollectiveId,
        CreatedByUserId: outsider.id,
        FromCollectiveId: outsider.CollectiveId,
        mainCommenterRole: CommentMainRole.PUBLIC,
      });

      const result = await graphqlQueryV2(
        expensesLastCommentQuery,
        {
          fromAccount: { legacyId: payeeCollective.id },
          lastCommentBy: ['NON_FROM_ACCOUNT_ADMIN'],
        },
        outsider,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(0);
      expect(result.data.expenses.nodes).to.deep.eq([]);
    });

    it('returns empty results when caller is not logged in', async () => {
      const result = await graphqlQueryV2(expensesLastCommentQuery, {
        lastCommentBy: ['NON_HOST_ADMIN'],
      });

      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(0);
      expect(result.data.expenses.nodes).to.deep.eq([]);
    });

    it('NON_HOST_ADMIN: host admin can filter unreplied expenses', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const submitter = await fakeUser();
      const outsider = await fakeUser();

      const expenseWithOutsiderReply = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: submitter.CollectiveId,
        UserId: submitter.id,
        HostCollectiveId: host.id,
        items: [],
        status: ExpenseStatuses.APPROVED,
      });
      await fakeComment({
        ExpenseId: expenseWithOutsiderReply.id,
        CollectiveId: collective.id,
        CreatedByUserId: outsider.id,
        FromCollectiveId: outsider.CollectiveId,
        mainCommenterRole: CommentMainRole.PUBLIC,
      });

      const expenseWithHostAdminReply = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: submitter.CollectiveId,
        UserId: submitter.id,
        HostCollectiveId: host.id,
        items: [],
        status: ExpenseStatuses.APPROVED,
      });
      await fakeComment({
        ExpenseId: expenseWithHostAdminReply.id,
        CollectiveId: collective.id,
        CreatedByUserId: hostAdmin.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        mainCommenterRole: CommentMainRole.HOST_ADMIN,
      });

      const result = await graphqlQueryV2(
        expensesLastCommentQuery,
        { host: { legacyId: host.id }, lastCommentBy: ['NON_HOST_ADMIN'] },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseWithOutsiderReply.id);
    });

    it('expense submitter can filter by lastCommentBy on their own expenses', async () => {
      const submitter = await fakeUser();
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });

      const expense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: submitter.CollectiveId,
        UserId: submitter.id,
        HostCollectiveId: host.id,
        items: [],
        status: ExpenseStatuses.PENDING,
      });
      await fakeComment({
        ExpenseId: expense.id,
        CollectiveId: collective.id,
        CreatedByUserId: hostAdmin.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        mainCommenterRole: CommentMainRole.HOST_ADMIN,
      });

      const result = await graphqlQueryV2(
        expensesLastCommentQuery,
        {
          fromAccount: { legacyId: submitter.CollectiveId },
          lastCommentBy: ['HOST_ADMIN'],
        },
        submitter,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expense.id);
    });

    it('expense submitter can filter by lastCommentBy on expenses they submitted for a vendor', async () => {
      const submitter = await fakeUser();
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const vendor = await fakeVendor({ ParentCollectiveId: host.id });

      const expense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: vendor.id,
        UserId: submitter.id,
        HostCollectiveId: host.id,
        items: [],
        status: ExpenseStatuses.PENDING,
      });
      await fakeComment({
        ExpenseId: expense.id,
        CollectiveId: collective.id,
        CreatedByUserId: hostAdmin.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        mainCommenterRole: CommentMainRole.HOST_ADMIN,
      });

      const result = await graphqlQueryV2(
        expensesLastCommentQuery,
        { fromAccount: { legacyId: vendor.id }, lastCommentBy: ['HOST_ADMIN'] },
        submitter,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expense.id);
    });

    it('HOST_ADMIN: remains stable after admin membership is removed (regression for #8801)', async () => {
      // formerAdmin comments on the expense, then gets removed as host admin
      const formerAdmin = await fakeUser();
      // activeAdmin stays as admin and will run the query
      const activeAdmin = await fakeUser();
      const host = await fakeHost({ admin: activeAdmin });
      await fakeMember({ MemberCollectiveId: formerAdmin.CollectiveId, CollectiveId: host.id, role: roles.ADMIN });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const submitter = await fakeUser();

      const expense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: submitter.CollectiveId,
        UserId: submitter.id,
        HostCollectiveId: host.id,
        items: [],
        status: ExpenseStatuses.PENDING,
      });

      // formerAdmin comments - role is captured at creation time
      await fakeComment({
        ExpenseId: expense.id,
        CollectiveId: collective.id,
        CreatedByUserId: formerAdmin.id,
        FromCollectiveId: formerAdmin.CollectiveId,
        mainCommenterRole: CommentMainRole.HOST_ADMIN,
      });

      // Remove formerAdmin from the host - simulates the bug scenario
      await models.Member.destroy({
        where: { MemberCollectiveId: formerAdmin.CollectiveId, CollectiveId: host.id },
      });

      // activeAdmin queries using the HOST_ADMIN filter
      const result = await graphqlQueryV2(
        expensesLastCommentQuery,
        { host: { legacyId: host.id }, lastCommentBy: ['HOST_ADMIN'] },
        activeAdmin,
      );

      // Even after formerAdmin's membership removal, the stored role keeps the expense in the queue
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expense.id);
    });

    it('does not fail when combined with searchTerm (duplicate include regression)', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const submitter = await fakeUser();
      const outsider = await fakeUser();

      const expense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: submitter.CollectiveId,
        UserId: submitter.id,
        HostCollectiveId: host.id,
        description: 'Unreplied expense for search',
        items: [],
        status: ExpenseStatuses.APPROVED,
      });
      await fakeComment({
        ExpenseId: expense.id,
        CollectiveId: collective.id,
        CreatedByUserId: outsider.id,
        FromCollectiveId: outsider.CollectiveId,
        mainCommenterRole: CommentMainRole.PUBLIC,
      });

      const result = await graphqlQueryV2(
        expensesLastCommentQuery,
        {
          host: { legacyId: host.id },
          lastCommentBy: ['NON_HOST_ADMIN'],
          searchTerm: 'Unreplied',
        },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expense.id);
    });

    it('does not fail without host filter for non-root users (duplicate collective include regression)', async () => {
      const payeeAdmin = await fakeUser();
      const payeeCollective = await fakeCollective({ admin: payeeAdmin });
      const submitterUser = await fakeUser();
      const outsider = await fakeUser();
      const payerCollective = await fakeCollective();

      const expense = await fakeExpense({
        FromCollectiveId: payeeCollective.id,
        CollectiveId: payerCollective.id,
        UserId: submitterUser.id,
        items: [],
        status: ExpenseStatuses.PENDING,
      });
      await fakeComment({
        ExpenseId: expense.id,
        CollectiveId: payerCollective.id,
        CreatedByUserId: outsider.id,
        FromCollectiveId: outsider.CollectiveId,
        mainCommenterRole: CommentMainRole.PUBLIC,
      });

      const result = await graphqlQueryV2(
        expensesLastCommentQuery,
        {
          fromAccount: { legacyId: payeeCollective.id },
          lastCommentBy: ['NON_FROM_ACCOUNT_ADMIN'],
        },
        payeeAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expense.id);
    });
  });

  describe('Filter by custom data', () => {
    it('Needs to be logged in', async () => {
      const result = await graphqlQueryV2(expensesQuery, { customData: { key: 'value' } });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You need to be logged in to filter by customData');
    });

    it('Needs to filter by account, fromAccount or host', async () => {
      const user = await fakeUser();
      const result = await graphqlQueryV2(expensesQuery, { customData: { key: 'value' } }, user);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq(
        'You need to filter by at least one of fromAccount, account, host or fromHost to filter by customData',
      );
    });

    it('Needs to be an admin of account, fromAccount or host', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective();
      const testAccount = async (accountKey: string) => {
        const args = { [accountKey]: { legacyId: collective.id }, customData: { key: 'value' } };
        const result = await graphqlQueryV2(expensesQuery, args, user);
        expect(result.errors, `Should not be allowed for ${accountKey}`).to.exist;
        expect(result.errors![0].message).to.eq(
          'You need to be an admin of the fromAccount, account, host or fromHost to filter by customData',
        );
      };

      await testAccount('account');
      await testAccount('fromAccount');
      await testAccount('host');
    });

    it('Can filter using a simple field', async () => {
      const randomValue = randStr();
      await fakeExpense({ data: { customData: { myKey: 'anotherValue', anotherKey: 42 } } }); // To make sure it's not returned
      const expense = await fakeExpense({ data: { customData: { myKey: randomValue, anotherKey: 42 } } });
      const result = await graphqlQueryV2(
        expensesQuery,
        { fromAccount: { legacyId: expense.FromCollectiveId }, customData: { myKey: randomValue } },
        expense.User,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.nodes.length).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expense.id);
    });

    it('Can filter using a nested value', async () => {
      const randomValue = randStr();
      await fakeExpense({ data: { customData: { myKey: 'anotherValue', anotherKey: 42 } } }); // To make sure it's not returned
      const expense = await fakeExpense({
        data: { customData: { myKey: { nestedKey: randomValue }, anotherKey: 42 } },
      });
      const result = await graphqlQueryV2(
        expensesQuery,
        { fromAccount: { legacyId: expense.FromCollectiveId }, customData: { myKey: { nestedKey: randomValue } } },
        expense.User,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.nodes.length).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expense.id);
    });

    it('Payload needs to be a valid object', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user });
      const testInvalidPayload = async payload => {
        const args = { fromAccount: { legacyId: collective.id }, customData: payload };
        const result = await graphqlQueryV2(expensesQuery, args, user);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('Expense custom data must be an object');
      };

      await testInvalidPayload('invalid');
      await testInvalidPayload(42);
      await testInvalidPayload(true);
    });

    it('Payload cannot be too large', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user });
      const payload = { key: 'a'.repeat(10001) };
      const args = { fromAccount: { legacyId: collective.id }, customData: payload };
      const result = await graphqlQueryV2(expensesQuery, args, user);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Expense custom data cannot exceed 10kB. Current size: 10.011kB');
    });
  });

  describe('Ready to Pay filter', () => {
    let expensesReadyToPay: [Expense, Expense, Expense, Expense], otherPayoutMethod: PayoutMethod, host: Collective;

    before(async () => {
      host = await fakeHostWithRequiredLegalDocument();
      otherPayoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
      const collectiveWithoutBalance = await fakeCollective({ HostCollectiveId: host.id });
      const baseExpenseData = {
        type: 'RECEIPT',
        CollectiveId: collective.id,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: otherPayoutMethod.id,
      };
      const expenseWithTaxFormData = {
        ...baseExpenseData,
        amount: US_TAX_FORM_THRESHOLD + 1,
        type: 'INVOICE',
        description: 'Not ready (tax form)',
      };

      // Add balance to the collective
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000000 });

      // Create expenses
      expensesReadyToPay = await Promise.all([
        fakeExpense({ ...baseExpenseData, description: 'Ready (receipt)', type: 'RECEIPT' }),
        fakeExpense({ ...baseExpenseData, description: 'Ready (invoice)', type: 'INVOICE' }),
        fakeExpense({ ...expenseWithTaxFormData, description: 'Ready (invoice, submitted tax form)' }),
        fakeExpense({
          ...baseExpenseData,
          description: 'Ready (enough balance in different currency)',
          amount: 1000000,
          currency: 'SEK',
          type: 'INVOICE',
        }),
      ]);

      await fakeLegalDocument({
        year: expensesReadyToPay[2].incurredAt.getFullYear(),
        CollectiveId: expensesReadyToPay[2].FromCollectiveId,
        requestStatus: 'RECEIVED',
        documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
      });
      await fakeLegalDocument({
        year: expensesReadyToPay[3].incurredAt.getFullYear(),
        CollectiveId: expensesReadyToPay[3].FromCollectiveId,
        requestStatus: 'RECEIVED',
        documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
      });

      const expenseWithoutEnoughBalanceInDifferentCurrency = await fakeExpense({
        ...baseExpenseData,
        description: 'Ready (not enough balance in different currency)',
        amount: 800000,
        currency: 'GBP',
        type: 'INVOICE',
      });
      const expensesNotReadyToPay = await Promise.all([
        // Not ready to pay because of their status
        fakeExpense({ ...baseExpenseData, description: 'Not ready (status)', status: 'PENDING' }),
        fakeExpense({ ...baseExpenseData, description: 'Not ready (status)', status: 'REJECTED' }),
        fakeExpense({ ...baseExpenseData, description: 'Not ready (status)', status: 'PROCESSING' }),
        fakeExpense({ ...baseExpenseData, description: 'Not ready (status)', status: 'ERROR' }),
        fakeExpense({ ...baseExpenseData, description: 'Not ready (status)', status: 'PAID' }),
        fakeExpense({ ...baseExpenseData, description: 'Not ready (status)', status: 'SCHEDULED_FOR_PAYMENT' }),
        // Not ready to pay because of the balance
        fakeExpense({
          ...baseExpenseData,
          description: 'Not ready (balance)',
          CollectiveId: collectiveWithoutBalance.id,
        }),
        // Not ready to pay because of the tax form
        // -- No tax form submitted
        fakeExpense({ ...expenseWithTaxFormData }),
        // Tax form submitted last year
        fakeExpense({ ...expenseWithTaxFormData, description: 'Not ready (tax form submitted for last year) [NRLY]' }),
        expenseWithoutEnoughBalanceInDifferentCurrency,
      ]);

      // Add a tax form from last year on expense
      const expenseWithOutdatedTaxForm = expensesNotReadyToPay.find(({ description }) => description.includes('NRLY'))!;
      await fakeLegalDocument({
        year: expenseWithOutdatedTaxForm.incurredAt.getFullYear() - 4,
        CollectiveId: expenseWithOutdatedTaxForm.FromCollectiveId,
        requestStatus: 'RECEIVED',
        documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
      });
      // Make sure the last expense is not failing due to missing tax file
      await fakeLegalDocument({
        year: expenseWithoutEnoughBalanceInDifferentCurrency.incurredAt.getFullYear(),
        CollectiveId: expenseWithoutEnoughBalanceInDifferentCurrency.FromCollectiveId,
        requestStatus: 'RECEIVED',
        documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
      });

      await models.LegalDocument.expireOldDocuments();
    });

    beforeEach(() => {
      sandbox.restore();
      sandbox.stub(libcurrency, 'loadFxRatesMap').resolves({
        latest: {
          USD: { USD: 1 },
          SEK: { USD: 0.09 },
          GBP: { USD: 1.5 },
        },
      });
    });

    it('Only returns expenses that are ready to pay', async () => {
      const queryParams = { host: { legacyId: host.id }, status: 'READY_TO_PAY' };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(expensesReadyToPay.length);

      const missingExpenses = differenceBy(
        expensesReadyToPay,
        result.data.expenses.nodes,
        e => e['legacyId'] || e['id'],
      );
      if (missingExpenses.length) {
        throw new Error(`Missing expenses: ${missingExpenses.map(e => JSON.stringify(e['info']))}`);
      }
    });

    it('Includes v3 collective expenses when v2 balance would be insufficient', async () => {
      // Collective on budget v3: v3 excludes HostCollectiveId=null transactions, v2 includes all
      // Add DEBIT with HostCollectiveId=null to reduce v2 balance but not v3
      // Result: v2 balance = $200, v3 balance = $1000. Expense $500 would fail with v2, pass with v3
      const v3Collective = await fakeCollective({
        HostCollectiveId: host.id,
        currency: 'USD',
        data: { budgetVersion: 'v3' },
      });
      const fromCollective = await fakeCollective();
      await fakeTransaction(
        {
          type: 'CREDIT',
          CollectiveId: v3Collective.id,
          FromCollectiveId: fromCollective.id,
          HostCollectiveId: host.id,
          amount: 100000,
          netAmountInCollectiveCurrency: 100000,
          amountInHostCurrency: 100000,
        },
        { createDoubleEntry: true },
      );
      await fakeTransaction(
        {
          type: 'DEBIT',
          amount: -80000,
          CollectiveId: v3Collective.id,
          FromCollectiveId: fromCollective.id,
          HostCollectiveId: null,
          netAmountInCollectiveCurrency: -80000,
          amountInHostCurrency: -80000,
          hostCurrency: 'USD',
        },
        { createDoubleEntry: true },
      );
      const v3Expense = await fakeExpense({
        CollectiveId: v3Collective.id,
        type: 'RECEIPT',
        status: 'APPROVED',
        amount: 50000,
        currency: 'USD',
        PayoutMethodId: otherPayoutMethod.id,
        description: 'Ready (v3 collective, sufficient v3 balance)',
      });
      const queryParams = { host: { legacyId: host.id }, status: 'READY_TO_PAY' };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const readyExpenseIds = result.data.expenses.nodes.map(e => e.legacyId || e.id);
      expect(readyExpenseIds).to.include(v3Expense.id);
    });
  });

  describe('KYC filters', () => {
    beforeEach(async () => {
      await resetTestDB();
    });

    it('does not return READY_TO_PAY expense with pending KYC, but returns not-requested and verified', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHostWithRequiredLegalDocument({ admin: hostAdmin.collective });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000000 });

      const pendingKycPayee = await fakeUser();
      const noKycPayee = await fakeUser();
      const verifiedKycPayee = await fakeUser();

      const expenseWithPendingKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: pendingKycPayee.CollectiveId,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        description: 'Ready to pay - pending kyc',
      });
      const expenseWithNoKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: noKycPayee.CollectiveId,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        description: 'Ready to pay - no kyc requested',
      });
      const expenseWithVerifiedKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: verifiedKycPayee.CollectiveId,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
        description: 'Ready to pay - verified kyc',
      });

      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: pendingKycPayee.CollectiveId,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.PENDING,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: verifiedKycPayee.CollectiveId,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      const result = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'READY_TO_PAY' },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const ids = result.data.expenses.nodes.map(n => n.legacyId);
      expect(ids).to.not.include(expenseWithPendingKyc.id);
      expect(ids).to.include(expenseWithNoKyc.id);
      expect(ids).to.include(expenseWithVerifiedKyc.id);
    });

    it('applies the admin KYC rollup to organization payees for READY_TO_PAY', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHostWithRequiredLegalDocument({ admin: hostAdmin.collective });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000000 });

      // Org payee with one admin who has a PENDING admin KYC → should NOT be ready.
      const orgPendingAdmin = await fakeOrganization();
      const pendingAdmin = await fakeUser();
      await fakeMember({
        CollectiveId: orgPendingAdmin.id,
        MemberCollectiveId: pendingAdmin.collective!.id,
        role: roles.ADMIN,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: pendingAdmin.collective!.id,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.PENDING,
      });

      // Org payee with one admin who has VERIFIED admin KYC → ready.
      const orgVerifiedAdmin = await fakeOrganization();
      const verifiedAdmin = await fakeUser();
      await fakeMember({
        CollectiveId: orgVerifiedAdmin.id,
        MemberCollectiveId: verifiedAdmin.collective!.id,
        role: roles.ADMIN,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: verifiedAdmin.collective!.id,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      // Org payee with no admin KYC requests → ready (NOT_REQUESTED rollup).
      const orgNoAdminKyc = await fakeOrganization();
      const noKycAdmin = await fakeUser();
      await fakeMember({
        CollectiveId: orgNoAdminKyc.id,
        MemberCollectiveId: noKycAdmin.collective!.id,
        role: roles.ADMIN,
      });

      const expensePending = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: orgPendingAdmin.id,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });
      const expenseVerified = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: orgVerifiedAdmin.id,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });
      const expenseNoKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: orgNoAdminKyc.id,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });

      const result = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'READY_TO_PAY' },
        hostAdmin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const ids = result.data.expenses.nodes.map(n => n.legacyId);
      expect(ids).to.not.include(expensePending.id);
      expect(ids).to.include(expenseVerified.id);
      expect(ids).to.include(expenseNoKyc.id);
    });

    it('returns ON_HOLD organization payee expenses when any admin KYC is pending', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD', approvedAt: new Date() });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000000 });

      const orgPendingAdmin = await fakeOrganization();
      const pendingAdmin = await fakeUser();
      await fakeMember({
        CollectiveId: orgPendingAdmin.id,
        MemberCollectiveId: pendingAdmin.collective!.id,
        role: roles.ADMIN,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: pendingAdmin.collective!.id,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.PENDING,
      });
      const orgVerifiedAdmin = await fakeOrganization();
      const verifiedAdmin = await fakeUser();
      await fakeMember({
        CollectiveId: orgVerifiedAdmin.id,
        MemberCollectiveId: verifiedAdmin.collective!.id,
        role: roles.ADMIN,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: verifiedAdmin.collective!.id,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      const expensePending = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: orgPendingAdmin.id,
        status: 'APPROVED',
        onHold: false,
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });
      const expenseVerified = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: orgVerifiedAdmin.id,
        status: 'APPROVED',
        onHold: false,
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });

      const result = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'ON_HOLD' },
        hostAdmin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const ids = result.data.expenses.nodes.map(n => n.legacyId);
      expect(ids).to.include(expensePending.id);
      expect(ids).to.not.include(expenseVerified.id);
    });

    it('applies the admin KYC rollup to the kycStatus filter for organization payees', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD', approvedAt: new Date() });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000000 });

      const orgPendingAdmin = await fakeOrganization();
      const pendingAdmin = await fakeUser();
      await fakeMember({
        CollectiveId: orgPendingAdmin.id,
        MemberCollectiveId: pendingAdmin.collective!.id,
        role: roles.ADMIN,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: pendingAdmin.collective!.id,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.PENDING,
      });
      const orgVerifiedAdmin = await fakeOrganization();
      const verifiedAdmin = await fakeUser();
      await fakeMember({
        CollectiveId: orgVerifiedAdmin.id,
        MemberCollectiveId: verifiedAdmin.collective!.id,
        role: roles.ADMIN,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: verifiedAdmin.collective!.id,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      const expensePending = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: orgPendingAdmin.id,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });
      const expenseVerified = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: orgVerifiedAdmin.id,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });

      const verifiedResult = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'APPROVED', kycStatus: 'VERIFIED' },
        hostAdmin,
      );
      verifiedResult.errors && console.error(verifiedResult.errors);
      expect(verifiedResult.errors).to.not.exist;
      const verifiedIds = verifiedResult.data.expenses.nodes.map(n => n.legacyId);
      expect(verifiedIds).to.include(expenseVerified.id);
      expect(verifiedIds).to.not.include(expensePending.id);

      const pendingResult = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'APPROVED', kycStatus: 'PENDING' },
        hostAdmin,
      );
      pendingResult.errors && console.error(pendingResult.errors);
      expect(pendingResult.errors).to.not.exist;
      const pendingIds = pendingResult.data.expenses.nodes.map(n => n.legacyId);
      expect(pendingIds).to.include(expensePending.id);
      expect(pendingIds).to.not.include(expenseVerified.id);
    });

    it('only returns expenses of the host when filtering by kycStatus', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const otherHost = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
      const otherHostCollective = await fakeCollective({ HostCollectiveId: otherHost.id, approvedAt: new Date() });

      const expensesByStatus: Record<string, Expense> = {};
      for (const status of [KYCVerificationStatus.PENDING, KYCVerificationStatus.VERIFIED]) {
        const org = await fakeOrganization();
        const admin = (await fakeUser()).collective!;
        await fakeMember({ CollectiveId: org.id, MemberCollectiveId: admin.id, role: roles.ADMIN });
        await fakeKYCVerification({
          provider: KYCProviderName.MANUAL,
          CollectiveId: admin.id,
          RequestedByCollectiveId: host.id,
          status,
        });
        const hostExpense = await fakeExpense({
          CollectiveId: collective.id,
          FromCollectiveId: org.id,
          status: 'APPROVED',
        });
        await fakeExpense({ CollectiveId: otherHostCollective.id, FromCollectiveId: org.id, status: 'APPROVED' });
        expensesByStatus[status] = hostExpense;
      }

      for (const kycStatus of ['PENDING', 'VERIFIED']) {
        const result = await graphqlQueryV2(
          expensesKycQuery,
          { host: { legacyId: host.id }, status: 'APPROVED', kycStatus },
          hostAdmin,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.eq(1);
        expect(result.data.expenses.nodes.map(n => n.legacyId)).to.deep.eq([expensesByStatus[kycStatus].id]);
      }
    });

    it('filters expenses by kycStatus argument for host admins', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD', approvedAt: new Date() });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000000 });

      const pendingKycPayee = await fakeUser();
      const noKycPayee = await fakeUser();
      const verifiedKycPayee = await fakeUser();

      const expenseWithPendingKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: pendingKycPayee.CollectiveId,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });
      const expenseWithNoKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: noKycPayee.CollectiveId,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });
      const expenseWithVerifiedKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: verifiedKycPayee.CollectiveId,
        status: 'APPROVED',
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });

      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: pendingKycPayee.CollectiveId,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.PENDING,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: verifiedKycPayee.CollectiveId,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      const verifiedResult = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'APPROVED', kycStatus: 'VERIFIED' },
        hostAdmin,
      );
      verifiedResult.errors && console.error(verifiedResult.errors);
      expect(verifiedResult.errors).to.not.exist;
      const verifiedIds = verifiedResult.data.expenses.nodes.map(n => n.legacyId);
      expect(verifiedIds).to.include(expenseWithVerifiedKyc.id);
      expect(verifiedIds).to.not.include(expenseWithPendingKyc.id);
      expect(verifiedIds).to.not.include(expenseWithNoKyc.id);

      const pendingResult = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'APPROVED', kycStatus: 'PENDING' },
        hostAdmin,
      );
      pendingResult.errors && console.error(pendingResult.errors);
      expect(pendingResult.errors).to.not.exist;
      const pendingIds = pendingResult.data.expenses.nodes.map(n => n.legacyId);
      expect(pendingIds).to.include(expenseWithPendingKyc.id);
      expect(pendingIds).to.not.include(expenseWithNoKyc.id);
      expect(pendingIds).to.not.include(expenseWithVerifiedKyc.id);
    });

    it('returns expenses with pending kyc when filtering by ON_HOLD for host admins', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD', approvedAt: new Date() });
      await fakeTransaction({ type: 'CREDIT', CollectiveId: collective.id, amount: 1000000 });

      const pendingKycPayee = await fakeUser();
      const onHoldPayee = await fakeUser();
      const verifiedKycPayee = await fakeUser();

      const expenseWithPendingKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: pendingKycPayee.CollectiveId,
        status: 'APPROVED',
        onHold: false,
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });
      const expenseOnHold = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: onHoldPayee.CollectiveId,
        status: 'APPROVED',
        onHold: true,
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });
      const expenseWithVerifiedKyc = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        FromCollectiveId: verifiedKycPayee.CollectiveId,
        status: 'APPROVED',
        onHold: false,
        amount: 1000,
        currency: 'USD',
        PayoutMethodId: payoutMethod.id,
      });

      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: pendingKycPayee.CollectiveId,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.PENDING,
      });
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: verifiedKycPayee.CollectiveId,
        RequestedByCollectiveId: host.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      const result = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'ON_HOLD' },
        hostAdmin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const ids = result.data.expenses.nodes.map(n => n.legacyId);
      expect(ids).to.include(expenseWithPendingKyc.id);
      expect(ids).to.include(expenseOnHold.id);
      expect(ids).to.not.include(expenseWithVerifiedKyc.id);
    });

    it('returns exactly the host expenses that are on hold or from a payee with pending KYC when filtering by ON_HOLD', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const otherHost = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });
      const otherHostCollective = await fakeCollective({ HostCollectiveId: otherHost.id, approvedAt: new Date() });
      const kyc = (CollectiveId: number, status: KYCVerificationStatus, RequestedByCollectiveId = host.id) =>
        fakeKYCVerification({ provider: KYCProviderName.MANUAL, CollectiveId, RequestedByCollectiveId, status });
      const expense = (FromCollectiveId: number, values: Partial<Expense> = {}) =>
        fakeExpense({ CollectiveId: collective.id, FromCollectiveId, status: 'APPROVED', onHold: false, ...values });

      const pendingPayee = (await fakeUser()).collective!;
      await kyc(pendingPayee.id, KYCVerificationStatus.PENDING);
      const pendingAndVerifiedPayee = (await fakeUser()).collective!;
      await kyc(pendingAndVerifiedPayee.id, KYCVerificationStatus.PENDING);
      await kyc(pendingAndVerifiedPayee.id, KYCVerificationStatus.VERIFIED);
      const pendingWithOtherHostPayee = (await fakeUser()).collective!;
      await kyc(pendingWithOtherHostPayee.id, KYCVerificationStatus.PENDING, otherHost.id);
      const orgWithPendingAdmin = await fakeOrganization();
      const pendingAdmin = (await fakeUser()).collective!;
      await fakeMember({
        CollectiveId: orgWithPendingAdmin.id,
        MemberCollectiveId: pendingAdmin.id,
        role: roles.ADMIN,
      });
      await kyc(pendingAdmin.id, KYCVerificationStatus.PENDING);
      const orgWithPendingAndVerifiedAdmin = await fakeOrganization();
      const pendingAndVerifiedAdmin = (await fakeUser()).collective!;
      await fakeMember({
        CollectiveId: orgWithPendingAndVerifiedAdmin.id,
        MemberCollectiveId: pendingAndVerifiedAdmin.id,
        role: roles.ADMIN,
      });
      await kyc(pendingAndVerifiedAdmin.id, KYCVerificationStatus.PENDING);
      await kyc(pendingAndVerifiedAdmin.id, KYCVerificationStatus.VERIFIED);
      const orgWithPendingNonAdmin = await fakeOrganization();
      const pendingNonAdmin = (await fakeUser()).collective!;
      await fakeMember({
        CollectiveId: orgWithPendingNonAdmin.id,
        MemberCollectiveId: pendingNonAdmin.id,
        role: roles.MEMBER,
      });
      await kyc(pendingNonAdmin.id, KYCVerificationStatus.PENDING);
      const plainPayee = (await fakeUser()).collective!;

      const expected = await Promise.all([
        expense(pendingPayee.id),
        expense(pendingPayee.id, { status: 'PAID' }),
        expense(orgWithPendingAdmin.id),
        expense(plainPayee.id, { onHold: true }),
        expense(pendingPayee.id, { onHold: true }),
      ]);
      await Promise.all([
        expense(pendingAndVerifiedPayee.id),
        expense(orgWithPendingAndVerifiedAdmin.id),
        expense(orgWithPendingNonAdmin.id),
        expense(pendingWithOtherHostPayee.id),
        expense(plainPayee.id),
        expense(plainPayee.id, { onHold: true }).then(e => e.destroy()),
        expense(pendingPayee.id).then(e => e.destroy()),
        // Another host's expenses, from a payee pending with this host or on hold
        expense(pendingPayee.id, { CollectiveId: otherHostCollective.id }),
        expense(plainPayee.id, { CollectiveId: otherHostCollective.id, onHold: true }),
      ]);

      const result = await graphqlQueryV2(
        expensesKycQuery,
        { host: { legacyId: host.id }, status: 'ON_HOLD' },
        hostAdmin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(expected.length);
      expect(result.data.expenses.nodes.map(n => n.legacyId)).to.have.members(expected.map(e => e.id));
    });
  });

  describe('Activity filter', () => {
    let user1: User,
      user2: User,
      user3: User,
      expenseCreator,
      collective: Collective,
      expense1: Expense,
      expense2: Expense,
      expense3: Expense,
      expense4: Expense,
      expense5: Expense;

    before(async () => {
      user1 = await fakeUser();
      user2 = await fakeUser();
      user3 = await fakeUser();
      expenseCreator = await fakeUser();
      collective = await fakeCollective();

      expense1 = await fakeExpense({ CollectiveId: collective.id, UserId: expenseCreator.id, status: 'PENDING' });
      expense2 = await fakeExpense({ CollectiveId: collective.id, UserId: expenseCreator.id, status: 'PENDING' });
      expense3 = await fakeExpense({ CollectiveId: collective.id, UserId: expenseCreator.id, status: 'PENDING' });
      expense4 = await fakeExpense({ CollectiveId: collective.id, UserId: expenseCreator.id, status: 'PENDING' });
      expense5 = await fakeExpense({ CollectiveId: collective.id, UserId: expenseCreator.id, status: 'PENDING' });

      // User1 interacts with expense1 (approved)
      await fakeActivity({
        ExpenseId: expense1.id,
        UserId: user1.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
      });

      // User1 interacts with expense2 (rejected)
      await fakeActivity({
        ExpenseId: expense2.id,
        UserId: user1.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_REJECTED,
      });

      // User2 interacts with expense1 (updated)
      await fakeActivity({
        ExpenseId: expense1.id,
        UserId: user2.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_UPDATED,
      });

      // User2 interacts with expense3 (approved)
      await fakeActivity({
        ExpenseId: expense3.id,
        UserId: user2.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
      });

      // User3 interacts with expense4 (approved)
      await fakeActivity({
        ExpenseId: expense4.id,
        UserId: user3.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
      });

      // Expense2: rejected by user1, then later approved by user2, then paid
      await fakeActivity({
        ExpenseId: expense2.id,
        UserId: user2.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
      });
      await fakeActivity({
        ExpenseId: expense2.id,
        UserId: user2.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_PAID,
      });

      // Expense5: rejected by user2
      await fakeActivity({
        ExpenseId: expense5.id,
        UserId: user2.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_REJECTED,
      });
    });

    it('Returns all expenses that user1 interacted with', async () => {
      const queryParams = {
        account: { legacyId: collective.id },
        activity: { individual: { legacyId: user1.collective!.id } },
      };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(2);
      const expenseIds = result.data.expenses.nodes.map(e => e.legacyId);
      expect(expenseIds).to.include(expense1.id);
      expect(expenseIds).to.include(expense2.id);
      expect(expenseIds).to.not.include(expense3.id);
      expect(expenseIds).to.not.include(expense4.id);
      expect(expenseIds).to.not.include(expense5.id);
    });

    it('Returns all expenses that user2 interacted with', async () => {
      const queryParams = {
        account: { legacyId: collective.id },
        activity: { individual: { legacyId: user2.collective!.id } },
      };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.not.exist;
      // user2 should have interacted with: expense1 (updated), expense2 (approved+paid), expense3 (approved), expense5 (rejected)
      const expenseIds = result.data.expenses.nodes.map(e => e.legacyId);
      expect(expenseIds).to.include(expense1.id); // Updated by user2
      expect(expenseIds).to.include(expense2.id); // Approved and paid by user2
      expect(expenseIds).to.include(expense3.id); // Approved by user2
      expect(expenseIds).to.include(expense5.id); // Rejected by user2
      // Verify we get at least the 4 expected expenses
      // (may be more if there are auto-created activities we're not accounting for)
      expect(result.data.expenses.totalCount).to.be.at.least(4);
      // expense4 should NOT be included as it only has user3's approval
      expect(expenseIds).to.not.include(expense4.id);
    });

    it('Returns all expenses that have been rejected (even if later approved/paid)', async () => {
      const queryParams = {
        account: { legacyId: collective.id },
        activity: { type: ['COLLECTIVE_EXPENSE_REJECTED'] },
      };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(2);
      const expenseIds = result.data.expenses.nodes.map(e => e.legacyId);
      expect(expenseIds).to.include(expense2.id); // Rejected then approved/paid
      expect(expenseIds).to.include(expense5.id); // Rejected
      expect(expenseIds).to.not.include(expense1.id);
      expect(expenseIds).to.not.include(expense3.id);
      expect(expenseIds).to.not.include(expense4.id);
    });

    it('Returns all expenses approved by user2', async () => {
      const queryParams = {
        account: { legacyId: collective.id },
        activity: {
          individual: { legacyId: user2.collective!.id },
          type: ['COLLECTIVE_EXPENSE_APPROVED'],
        },
      };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(2);
      const expenseIds = result.data.expenses.nodes.map(e => e.legacyId);
      expect(expenseIds).to.include(expense2.id);
      expect(expenseIds).to.include(expense3.id);
      expect(expenseIds).to.not.include(expense1.id);
      expect(expenseIds).to.not.include(expense4.id);
      expect(expenseIds).to.not.include(expense5.id);
    });

    it('Returns all expenses approved by user3', async () => {
      const queryParams = {
        account: { legacyId: collective.id },
        activity: {
          individual: { legacyId: user3.collective!.id },
          type: ['COLLECTIVE_EXPENSE_APPROVED'],
        },
      };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expense4.id);
    });

    it('Returns expenses filtered by multiple activity types', async () => {
      const queryParams = {
        account: { legacyId: collective.id },
        activity: {
          type: ['COLLECTIVE_EXPENSE_APPROVED', 'COLLECTIVE_EXPENSE_REJECTED'],
        },
      };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.not.exist;
      // Should include expenses with APPROVED or REJECTED activities:
      // expense1 (approved by user1), expense2 (rejected+approved), expense3 (approved), expense4 (approved), expense5 (rejected)
      const expenseIds = result.data.expenses.nodes.map(e => e.legacyId);
      expect(expenseIds).to.include(expense1.id); // Approved by user1
      expect(expenseIds).to.include(expense2.id); // Rejected by user1, approved by user2
      expect(expenseIds).to.include(expense3.id); // Approved by user2
      expect(expenseIds).to.include(expense4.id); // Approved by user3
      expect(expenseIds).to.include(expense5.id); // Rejected by user2
      // Verify we get at least the 5 expected expenses
      // (may be more if there are auto-created activities we're not accounting for)
      expect(result.data.expenses.totalCount).to.be.at.least(5);
    });

    it('Counts an expense once even when it has several matching activities', async () => {
      const user = await fakeUser();
      const otherCollective = await fakeCollective({ currency: 'USD' });
      const expense = await fakeExpense({
        CollectiveId: otherCollective.id,
        amount: 100000,
        currency: 'USD',
        status: 'PENDING',
      });
      for (let i = 0; i < 3; i++) {
        await fakeActivity({ ExpenseId: expense.id, UserId: user.id, type: ActivityTypes.COLLECTIVE_EXPENSE_UPDATED });
      }

      const result = await graphqlQueryV2(expensesQuery, {
        account: { legacyId: otherCollective.id },
        activity: { individual: { legacyId: user.CollectiveId }, type: ['COLLECTIVE_EXPENSE_UPDATED'] },
      });
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.nodes.map(e => e.legacyId)).to.deep.eq([expense.id]);
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.totalAmount.amount.valueInCents).to.eq(100000);
    });

    describe('Error checks', () => {
      it('Throws error when individual account is not found', async () => {
        const queryParams = {
          account: { legacyId: collective.id },
          activity: { individual: { legacyId: 999999 } },
        };
        const result = await graphqlQueryV2(expensesQuery, queryParams);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('Account Not Found');
      });

      it('Throws error when individual account is not a user account', async () => {
        const nonUserCollective = await fakeCollective();
        const queryParams = {
          account: { legacyId: collective.id },
          activity: { individual: { legacyId: nonUserCollective.id } },
        };
        const result = await graphqlQueryV2(expensesQuery, queryParams);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('User not found');
      });

      it('Throws error when activity type is invalid', async () => {
        const queryParams = {
          account: { legacyId: collective.id },
          activity: { type: ['INVALID_ACTIVITY_TYPE'] },
        };
        const result = await graphqlQueryV2(expensesQuery, queryParams);
        expect(result.errors).to.exist;
        // GraphQL validation error happens before resolver
        expect(result.errors![0].message).to.include('Variable "$activity" has invalid value');
      });

      it('Throws error when multiple invalid activity types are provided', async () => {
        const queryParams = {
          account: { legacyId: collective.id },
          activity: { type: ['INVALID_TYPE_1', 'INVALID_TYPE_2'] },
        };
        const result = await graphqlQueryV2(expensesQuery, queryParams);
        expect(result.errors).to.exist;
        // GraphQL validation error happens before resolver
        expect(result.errors![0].message).to.include('Variable "$activity" has invalid value');
      });

      it('Throws error when activity type is not an expense-related activity', async () => {
        const queryParams = {
          account: { legacyId: collective.id },
          activity: { type: ['COLLECTIVE_CREATED'] },
        };
        const result = await graphqlQueryV2(expensesQuery, queryParams);
        expect(result.errors).to.exist;
        // This should reach the resolver and throw the custom error
        expect(result.errors![0].message).to.include('Invalid activity type');
        expect(result.errors![0].message).to.include('collective.created');
      });
    });
  });

  describe('Search Expenses', () => {
    let hostAdminUser: User, ownerUser: User, randomUser: User, expenseOne: Expense, expenseTwo: Expense;
    let collective: Collective, host: Collective;

    before(async () => {
      await resetTestDB();

      // Create data
      ownerUser = await fakeUser();
      hostAdminUser = await fakeUser();
      randomUser = await fakeUser();
      const collectiveAdminUser = await fakeUser();
      host = await fakeCollective({ admin: hostAdminUser.collective });
      collective = await fakeCollective({ admin: collectiveAdminUser.collective, HostCollectiveId: host.id });
      expenseOne = await fakeExpense({
        FromCollectiveId: ownerUser.collective!.id,
        CollectiveId: collective.id,
        description: 'This is an expense by OpenCollective',
        tags: ['invoice', 'expense', 'opencollective'],
      });
      expenseTwo = await fakeExpense({
        FromCollectiveId: hostAdminUser.collective!.id,
        CollectiveId: collective.id,
        description: 'This is another expense by engineering',
        tags: ['engineering', 'software', 'payout'],
      });
    });

    it('searches in description', async () => {
      const result = await graphqlQueryV2(expensesQuery, { searchTerm: 'OpenCollective' }, randomUser);
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseOne.id);
    });

    it('searches in tags', async () => {
      const result = await graphqlQueryV2(expensesQuery, { searchTerm: 'payout' }, randomUser);
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseTwo.id);
    });

    it('searches in payee name', async () => {
      const result = await graphqlQueryV2(expensesQuery, { searchTerm: ownerUser.collective!.name }, randomUser);
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseOne.id);
    });

    it('searches in payee slug', async () => {
      const slug = hostAdminUser.collective!.slug;
      const result = await graphqlQueryV2(expensesQuery, { searchTerm: slug }, randomUser);
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseTwo.id);
    });

    it('searches in Wise transfer ids above Number.MAX_SAFE_INTEGER with exact digits', async () => {
      const bigTransferId = '9223372036854775807';
      const adjacentTransferId = '9223372036854775806';
      const bigExpense = await fakeExpense({
        FromCollectiveId: ownerUser.collective!.id,
        CollectiveId: expenseOne.CollectiveId,
        description: 'Big Wise transfer',
        data: { transfer: { id: bigTransferId } },
      });
      await fakeExpense({
        FromCollectiveId: ownerUser.collective!.id,
        CollectiveId: expenseOne.CollectiveId,
        description: 'Adjacent Wise transfer',
        data: { transfer: { id: adjacentTransferId } },
      });

      const result = await graphqlQueryV2(expensesQuery, { searchTerm: bigTransferId }, randomUser);
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(bigExpense.id);
    });

    it('searches in legacy numeric Wise transfer ids stored as JSON numbers', async () => {
      const transferId = 2147483648;
      const legacyExpense = await fakeExpense({
        FromCollectiveId: ownerUser.collective!.id,
        CollectiveId: expenseOne.CollectiveId,
        description: 'Legacy numeric Wise transfer',
        data: { transfer: { id: transferId } },
      });

      const result = await graphqlQueryV2(expensesQuery, { searchTerm: String(transferId) }, randomUser);
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(legacyExpense.id);
    });

    describe('platform-wide search', () => {
      const expectLoginRequired = result => {
        expect(result.errors).to.exist;
        expect(result.errors[0].extensions.code).to.eq('Unauthorized');
        expect(result.errors[0].message).to.eq(
          'You must be logged in to search expenses across all accounts. Pass `account` or `host` to search the expenses of specific accounts.',
        );
      };

      it('requires unauthenticated users to pass an account scope', async () => {
        expectLoginRequired(await graphqlQueryV2(expensesQuery, { searchTerm: 'OpenCollective' }));
        expectLoginRequired(await graphqlQueryV2(expensesQuery, { searchTerm: 'OpenCollective', status: ['PAID'] }));
      });

      it('allows logged-in users to search across all accounts', async () => {
        const result = await graphqlQueryV2(expensesQuery, { searchTerm: 'OpenCollective' }, randomUser);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.eq(1);
        expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseOne.id);
      });

      it('allows unauthenticated users to search the expenses of an account, a payee or a host', async () => {
        const scopes = [
          { account: { legacyId: collective.id } },
          { fromAccount: { legacyId: ownerUser.collective!.id } },
          { host: { legacyId: host.id } },
        ];
        for (const scope of scopes) {
          const result = await graphqlQueryV2(expensesQuery, { ...scope, searchTerm: 'OpenCollective' });
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.expenses.totalCount).to.eq(1);
          expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseOne.id);
        }
      });

      it('still allows unauthenticated users to list expenses across all accounts without a search term', async () => {
        const result = await graphqlQueryV2(expensesQuery, {});
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.be.gte(2);
      });
    });
  });

  describe('chargeHasReceipts', () => {
    it('Returns virtual card expenses with receipts', async () => {
      const collective = await fakeCollective();
      await fakeExpense({ type: 'INVOICE', CollectiveId: collective.id }); // random Expense
      const virtualCardWithReceipt = await fakeExpense({
        type: 'CHARGE',
        CollectiveId: collective.id,
        items: [{ description: 'item 1', amount: 1000, currency: 'USD', url: 'http://example.com' }],
      });

      await fakeExpense({
        type: 'CHARGE',
        CollectiveId: collective.id,
        items: [
          {
            description: 'item 1',
            amount: 1000,
            currency: 'USD',
            url: null,
          },
        ],
      });

      const queryParams = { account: { legacyId: collective.id }, chargeHasReceipts: true };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(virtualCardWithReceipt.id);
    });

    it('Returns virtual card expenses without receipts', async () => {
      const collective = await fakeCollective();
      await fakeExpense({ type: 'INVOICE', CollectiveId: collective.id }); // random Expense
      const virtualCardWithoutReceipt = await fakeExpense({
        type: 'CHARGE',
        CollectiveId: collective.id,
        items: [{ description: 'item 1', amount: 1000, currency: 'USD', url: null }],
      });

      await fakeExpense({
        type: 'CHARGE',
        CollectiveId: collective.id,
        items: [
          {
            description: 'item 1',
            amount: 1000,
            currency: 'USD',
            url: 'http://example.com',
          },
        ],
      });

      const queryParams = { account: { legacyId: collective.id }, chargeHasReceipts: false };
      const result = await graphqlQueryV2(expensesQuery, queryParams);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(virtualCardWithoutReceipt.id);
    });
  });

  describe('hostContext filter', () => {
    const expensesWithHostContextQuery = gql`
      query ExpensesWithHostContext(
        $host: AccountReferenceInput
        $hostContext: HostContext
        $account: AccountReferenceInput
      ) {
        expenses(host: $host, hostContext: $hostContext, account: $account) {
          totalCount
          nodes {
            id
            legacyId
            account {
              legacyId
              slug
            }
          }
        }
      }
    `;

    let host: Collective,
      hostChild: Collective,
      hostedCollective: Collective,
      hostedCollectiveChild,
      platformTipsAccount,
      expenseOnHost: Expense,
      expenseOnHostChild: Expense,
      expenseOnHostedCollective: Expense,
      expenseOnHostedCollectiveChild: Expense,
      expenseOnPlatformTips: Expense;

    before(async () => {
      // Create a host account with money management
      host = await fakeActiveHost();

      // Create a child account (event) directly under the host
      hostChild = await fakeEvent({
        ParentCollectiveId: host.id,
        HostCollectiveId: host.id,
        approvedAt: new Date(),
      });

      // Create a hosted collective (not a child of host)
      hostedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        approvedAt: new Date(),
      });

      // Create a child account under the hosted collective
      hostedCollectiveChild = await fakeProject({
        ParentCollectiveId: hostedCollective.id,
        HostCollectiveId: host.id,
        approvedAt: new Date(),
      });

      // Create expenses for each account
      expenseOnHost = await fakeExpense({
        CollectiveId: host.id,
        status: 'APPROVED',
        description: 'Expense on host',
      });

      expenseOnHostChild = await fakeExpense({
        CollectiveId: hostChild.id,
        status: 'APPROVED',
        description: 'Expense on host child',
      });

      expenseOnHostedCollective = await fakeExpense({
        CollectiveId: hostedCollective.id,
        status: 'APPROVED',
        description: 'Expense on hosted collective',
      });

      expenseOnHostedCollectiveChild = await fakeExpense({
        CollectiveId: hostedCollectiveChild.id,
        status: 'APPROVED',
        description: 'Expense on hosted collective child',
      });

      // Per-host platform-tips account: a hosted child of the host (ParentCollectiveId =
      // HostCollectiveId = host). Its settlement expense is grouped with the host's own activity
      // (INTERNAL / Organization), not with hosted collectives (HOSTED), via the normal parent-based
      // grouping — no special-casing.
      platformTipsAccount = await fakeCollective({
        type: CollectiveType.PLATFORM,
        ParentCollectiveId: host.id,
        HostCollectiveId: host.id,
        isActive: true,
      });
      expenseOnPlatformTips = await fakeExpense({
        CollectiveId: platformTipsAccount.id,
        HostCollectiveId: host.id,
        type: 'SETTLEMENT',
        status: 'APPROVED',
        description: 'Platform tips settlement',
      });
    });

    it('should return all expenses when hostContext is ALL', async () => {
      const result = await graphqlQueryV2(expensesWithHostContextQuery, {
        host: { legacyId: host.id },
        hostContext: 'ALL',
      });

      expect(result.errors).to.not.exist;
      // Verify all expected expenses are included
      const expenseIds = result.data.expenses.nodes.map(node => node.legacyId);
      expect(expenseIds).to.include(expenseOnHost.id);
      expect(expenseIds).to.include(expenseOnHostChild.id);
      expect(expenseIds).to.include(expenseOnHostedCollective.id);
      expect(expenseIds).to.include(expenseOnHostedCollectiveChild.id);
    });

    it('should return only expenses from host and its children when hostContext is INTERNAL', async () => {
      const result = await graphqlQueryV2(expensesWithHostContextQuery, {
        host: { legacyId: host.id },
        hostContext: 'INTERNAL',
      });

      expect(result.errors).to.not.exist;
      // Verify host/internal expenses ARE included
      const expenseIds = result.data.expenses.nodes.map(node => node.legacyId);
      expect(expenseIds).to.include(expenseOnHost.id);
      expect(expenseIds).to.include(expenseOnHostChild.id);
      // The platform-owned (platform-tips) settlement is grouped with the Organization
      expect(expenseIds).to.include(expenseOnPlatformTips.id);
      // Verify hosted collective expenses are NOT included
      expect(expenseIds).to.not.include(expenseOnHostedCollective.id);
      expect(expenseIds).to.not.include(expenseOnHostedCollectiveChild.id);
    });

    it('should return only expenses from hosted accounts (excluding host) when hostContext is HOSTED', async () => {
      const result = await graphqlQueryV2(expensesWithHostContextQuery, {
        host: { legacyId: host.id },
        hostContext: 'HOSTED',
      });

      expect(result.errors).to.not.exist;
      // Verify hosted collective expenses ARE included
      const expenseIds = result.data.expenses.nodes.map(node => node.legacyId);
      expect(expenseIds).to.include(expenseOnHostedCollective.id);
      expect(expenseIds).to.include(expenseOnHostedCollectiveChild.id);
      // Verify host/internal expenses are NOT included
      expect(expenseIds).to.not.include(expenseOnHost.id);
      expect(expenseIds).to.not.include(expenseOnHostChild.id);
      // The platform-owned (platform-tips) settlement is NOT a hosted collective
      expect(expenseIds).to.not.include(expenseOnPlatformTips.id);
    });

    it('should return all host expenses when hostContext is not set (default behavior)', async () => {
      const result = await graphqlQueryV2(expensesWithHostContextQuery, {
        host: { legacyId: host.id },
      });

      expect(result.errors).to.not.exist;
      // Verify all expected expenses are included
      const expenseIds = result.data.expenses.nodes.map(node => node.legacyId);
      expect(expenseIds).to.include(expenseOnHost.id);
      expect(expenseIds).to.include(expenseOnHostChild.id);
      expect(expenseIds).to.include(expenseOnHostedCollective.id);
      expect(expenseIds).to.include(expenseOnHostedCollectiveChild.id);
    });

    describe('edge cases', () => {
      it('should include paid expenses where HostCollectiveId is set directly on expense', async () => {
        // When an expense is paid, HostCollectiveId is set directly on the expense
        const paidExpenseOnHostedCollective = await fakeExpense({
          CollectiveId: hostedCollective.id,
          HostCollectiveId: host.id,
          status: 'PAID',
          description: 'Paid expense on hosted collective',
        });

        const result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'HOSTED',
        });

        expect(result.errors).to.not.exist;
        const expenseIds = result.data.expenses.nodes.map(node => node.legacyId);
        expect(expenseIds).to.include(paidExpenseOnHostedCollective.id);

        // Cleanup
        await paidExpenseOnHostedCollective.destroy();
      });

      it('should NOT include expenses from unapproved hosted collectives', async () => {
        // Create an unapproved collective
        const unapprovedCollective = await fakeCollective({
          HostCollectiveId: host.id,
          approvedAt: null,
        });
        const expenseOnUnapproved = await fakeExpense({
          CollectiveId: unapprovedCollective.id,
          status: 'APPROVED',
          description: 'Expense on unapproved collective',
        });

        const result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'ALL',
        });

        expect(result.errors).to.not.exist;
        const expenseIds = result.data.expenses.nodes.map(node => node.legacyId);
        // Unapproved collective's expenses should NOT be included
        expect(expenseIds).to.not.include(expenseOnUnapproved.id);

        // Cleanup
        await expenseOnUnapproved.destroy();
        await unapprovedCollective.destroy();
      });
    });

    describe('combining host, account, and hostContext', () => {
      it('should return expenses for specific hosted account when combined with hostContext HOSTED', async () => {
        const result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'HOSTED',
          account: { legacyId: hostedCollective.id },
        });

        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.eq(1);
        expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseOnHostedCollective.id);
      });

      it('should return expenses for host account when combined with hostContext INTERNAL', async () => {
        const result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'INTERNAL',
          account: { legacyId: host.id },
        });

        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.eq(1);
        expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseOnHost.id);
      });

      it('should return expenses for host child account when combined with hostContext INTERNAL', async () => {
        const result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'INTERNAL',
          account: { legacyId: hostChild.id },
        });

        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.eq(1);
        expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseOnHostChild.id);
      });

      it('should throw error when account is a hosted collective but hostContext is INTERNAL', async () => {
        const result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'INTERNAL',
          account: { legacyId: hostedCollective.id },
        });

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include(
          'When hostContext is INTERNAL, each account must be the fiscal host or a direct child collective',
        );
      });

      it('should throw error when account is the host but hostContext is HOSTED', async () => {
        const result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'HOSTED',
          account: { legacyId: host.id },
        });

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include(
          'When hostContext is HOSTED, accounts cannot be the fiscal host or its direct children',
        );
      });

      it('should throw error when account is a host child but hostContext is HOSTED', async () => {
        const result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'HOSTED',
          account: { legacyId: hostChild.id },
        });

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include(
          'When hostContext is HOSTED, accounts cannot be the fiscal host or its direct children',
        );
      });

      it('should allow any hosted account when hostContext is ALL', async () => {
        // Test with host account
        let result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'ALL',
          account: { legacyId: host.id },
        });
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.eq(1);

        // Test with hosted collective
        result = await graphqlQueryV2(expensesWithHostContextQuery, {
          host: { legacyId: host.id },
          hostContext: 'ALL',
          account: { legacyId: hostedCollective.id },
        });
        expect(result.errors).to.not.exist;
        expect(result.data.expenses.totalCount).to.eq(1);
      });
    });
  });

  describe('fromHost filter', () => {
    const expensesFromHostQuery = gql`
      query ExpensesFromHost(
        $fromHost: AccountReferenceInput
        $hostContext: HostContext
        $fromAccount: AccountReferenceInput
        $host: AccountReferenceInput
      ) {
        expenses(fromHost: $fromHost, hostContext: $hostContext, fromAccount: $fromAccount, host: $host) {
          totalCount
          nodes {
            legacyId
          }
        }
      }
    `;

    let host: Collective,
      hostChild,
      hostedPayee,
      hostedPayeeChild,
      payer,
      expensePayeeHost: Expense,
      expensePayeeHostChild: Expense,
      expensePayeeHosted: Expense,
      expensePayeeHostedChild: Expense;

    before(async () => {
      host = await fakeActiveHost();
      hostChild = await fakeEvent({
        ParentCollectiveId: host.id,
        HostCollectiveId: host.id,
        approvedAt: new Date(),
      });
      hostedPayee = await fakeCollective({
        HostCollectiveId: host.id,
        approvedAt: new Date(),
      });
      hostedPayeeChild = await fakeProject({
        ParentCollectiveId: hostedPayee.id,
        HostCollectiveId: host.id,
        approvedAt: new Date(),
      });

      payer = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });

      expensePayeeHost = await fakeExpense({
        CollectiveId: payer.id,
        FromCollectiveId: host.id,
        status: 'APPROVED',
        description: 'Payee is host',
      });

      expensePayeeHostChild = await fakeExpense({
        CollectiveId: payer.id,
        FromCollectiveId: hostChild.id,
        status: 'APPROVED',
        description: 'Payee is host child',
      });

      expensePayeeHosted = await fakeExpense({
        CollectiveId: payer.id,
        FromCollectiveId: hostedPayee.id,
        status: 'APPROVED',
        description: 'Payee is hosted collective',
      });

      expensePayeeHostedChild = await fakeExpense({
        CollectiveId: payer.id,
        FromCollectiveId: hostedPayeeChild.id,
        status: 'APPROVED',
        description: 'Payee is hosted collective child',
      });
    });

    it('should return all expenses where payee is under fromHost when hostContext is ALL', async () => {
      const result = await graphqlQueryV2(expensesFromHostQuery, {
        fromHost: { legacyId: host.id },
        hostContext: 'ALL',
      });

      expect(result.errors).to.not.exist;
      const expenseIds = result.data.expenses.nodes.map(n => n.legacyId);
      expect(expenseIds).to.include(expensePayeeHost.id);
      expect(expenseIds).to.include(expensePayeeHostChild.id);
      expect(expenseIds).to.include(expensePayeeHosted.id);
      expect(expenseIds).to.include(expensePayeeHostedChild.id);
    });

    it('should return only expenses whose payee is host or host child when hostContext is INTERNAL', async () => {
      const result = await graphqlQueryV2(expensesFromHostQuery, {
        fromHost: { legacyId: host.id },
        hostContext: 'INTERNAL',
      });

      expect(result.errors).to.not.exist;
      const expenseIds = result.data.expenses.nodes.map(n => n.legacyId);
      expect(expenseIds).to.include(expensePayeeHost.id);
      expect(expenseIds).to.include(expensePayeeHostChild.id);
      expect(expenseIds).to.not.include(expensePayeeHosted.id);
      expect(expenseIds).to.not.include(expensePayeeHostedChild.id);
    });

    it('should return only expenses whose payee is a hosted account when hostContext is HOSTED', async () => {
      const result = await graphqlQueryV2(expensesFromHostQuery, {
        fromHost: { legacyId: host.id },
        hostContext: 'HOSTED',
      });

      expect(result.errors).to.not.exist;
      const expenseIds = result.data.expenses.nodes.map(n => n.legacyId);
      expect(expenseIds).to.include(expensePayeeHosted.id);
      expect(expenseIds).to.include(expensePayeeHostedChild.id);
      expect(expenseIds).to.not.include(expensePayeeHost.id);
      expect(expenseIds).to.not.include(expensePayeeHostChild.id);
    });

    it('should reject host and fromHost together', async () => {
      const result = await graphqlQueryV2(expensesFromHostQuery, {
        host: { legacyId: host.id },
        fromHost: { legacyId: host.id },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('host and fromHost cannot be used together');
    });
  });

  describe('Filter by action account (paidByAccount, approvedByAccount, rejectedByAccount, invitedByAccount)', () => {
    const expensesByActionQuery = gql`
      query Expenses(
        $account: AccountReferenceInput
        $host: AccountReferenceInput
        $paidByAccount: AccountReferenceInput
        $approvedByAccount: AccountReferenceInput
        $rejectedByAccount: AccountReferenceInput
        $invitedByAccount: AccountReferenceInput
        $status: [ExpenseStatusFilter]
      ) {
        expenses(
          account: $account
          host: $host
          paidByAccount: $paidByAccount
          approvedByAccount: $approvedByAccount
          rejectedByAccount: $rejectedByAccount
          invitedByAccount: $invitedByAccount
          status: $status
        ) {
          totalCount
          nodes {
            legacyId
          }
        }
      }
    `;

    let approver: User, payer: User, rejecter: User, inviter: User, collective: Collective, host: Collective;
    let expenseApprovedByApprover: Expense,
      expensePaidByPayer: Expense,
      expenseRejectedByRejecter: Expense,
      expenseInvitedByInviter: Expense;

    before(async () => {
      approver = await fakeUser();
      payer = await fakeUser();
      rejecter = await fakeUser();
      inviter = await fakeUser();
      host = await fakeActiveHost();
      collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: new Date() });

      expenseApprovedByApprover = await fakeExpense({
        CollectiveId: collective.id,
        status: 'APPROVED',
      });
      expensePaidByPayer = await fakeExpense({
        CollectiveId: collective.id,
        status: 'PAID',
      });
      expenseRejectedByRejecter = await fakeExpense({
        CollectiveId: collective.id,
        status: 'REJECTED',
      });
      expenseInvitedByInviter = await fakeExpense({
        CollectiveId: collective.id,
        status: 'PENDING',
      });

      // Create Activity records
      await fakeActivity({
        ExpenseId: expenseApprovedByApprover.id,
        UserId: approver.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
        HostCollectiveId: host.id,
      });
      await fakeActivity({
        ExpenseId: expensePaidByPayer.id,
        UserId: payer.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_PAID,
        HostCollectiveId: host.id,
      });
      await fakeActivity({
        ExpenseId: expenseRejectedByRejecter.id,
        UserId: rejecter.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_REJECTED,
        HostCollectiveId: host.id,
      });
      await fakeActivity({
        ExpenseId: expenseInvitedByInviter.id,
        UserId: inviter.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_INVITE_DRAFTED,
        HostCollectiveId: host.id,
      });
    });

    it('filters expenses by approvedByAccount', async () => {
      const result = await graphqlQueryV2(expensesByActionQuery, {
        account: { legacyId: collective.id },
        approvedByAccount: { legacyId: approver.collective!.id },
      });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseApprovedByApprover.id);
    });

    it('filters expenses by paidByAccount', async () => {
      const result = await graphqlQueryV2(expensesByActionQuery, {
        account: { legacyId: collective.id },
        paidByAccount: { legacyId: payer.collective!.id },
      });
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expensePaidByPayer.id);
    });

    it('filters expenses by rejectedByAccount', async () => {
      const result = await graphqlQueryV2(expensesByActionQuery, {
        account: { legacyId: collective.id },
        rejectedByAccount: { legacyId: rejecter.collective!.id },
      });
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseRejectedByRejecter.id);
    });

    it('filters expenses by invitedByAccount', async () => {
      const result = await graphqlQueryV2(expensesByActionQuery, {
        account: { legacyId: collective.id },
        invitedByAccount: { legacyId: inviter.collective!.id },
      });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(1);
      expect(result.data.expenses.nodes[0].legacyId).to.eq(expenseInvitedByInviter.id);
    });

    it('returns no results when filtering by account that did not perform the action', async () => {
      const result = await graphqlQueryV2(expensesByActionQuery, {
        account: { legacyId: collective.id },
        paidByAccount: { legacyId: approver.collective!.id },
      });
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(0);
      expect(result.data.expenses.nodes).to.have.length(0);
    });

    it('returns multiple expenses when same account performed the action on multiple expenses', async () => {
      const anotherExpense = await fakeExpense({
        CollectiveId: collective.id,
        status: 'APPROVED',
      });
      await fakeActivity({
        ExpenseId: anotherExpense.id,
        UserId: approver.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
        HostCollectiveId: host.id,
      });

      const result = await graphqlQueryV2(expensesByActionQuery, {
        account: { legacyId: collective.id },
        approvedByAccount: { legacyId: approver.collective!.id },
      });
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(2);
      const legacyIds = result.data.expenses.nodes.map(n => n.legacyId);
      expect(legacyIds).to.include(expenseApprovedByApprover.id);
      expect(legacyIds).to.include(anotherExpense.id);
    });

    it('scopes results to HostCollectiveId when host filter is provided', async () => {
      const otherHost = await fakeHost();
      const otherCollective = await fakeCollective({ HostCollectiveId: otherHost.id, approvedAt: new Date() });
      const expenseOnOtherHost = await fakeExpense({
        CollectiveId: otherCollective.id,
        status: 'APPROVED',
        HostCollectiveId: otherHost.id,
      });

      // Same approver approves an expense on a different host
      await fakeActivity({
        ExpenseId: expenseOnOtherHost.id,
        UserId: approver.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
        HostCollectiveId: otherHost.id,
      });

      // Filtering by the original host should NOT return the expense on the other host
      const resultOriginalHost = await graphqlQueryV2(expensesByActionQuery, {
        host: { legacyId: host.id },
        approvedByAccount: { legacyId: approver.collective!.id },
      });
      expect(resultOriginalHost.errors).to.not.exist;
      const originalHostIds = resultOriginalHost.data.expenses.nodes.map(n => n.legacyId);
      expect(originalHostIds).to.include(expenseApprovedByApprover.id);
      expect(originalHostIds).to.not.include(expenseOnOtherHost.id);

      // Filtering by the other host should return only the expense on that host
      const resultOtherHost = await graphqlQueryV2(expensesByActionQuery, {
        host: { legacyId: otherHost.id },
        approvedByAccount: { legacyId: approver.collective!.id },
      });
      expect(resultOtherHost.errors).to.not.exist;
      expect(resultOtherHost.data.expenses.totalCount).to.eq(1);
      expect(resultOtherHost.data.expenses.nodes[0].legacyId).to.eq(expenseOnOtherHost.id);
    });

    it('can combine multiple action account filters', async () => {
      // An expense both approved by approver and later paid by payer
      const expenseApprovedAndPaid = await fakeExpense({
        CollectiveId: collective.id,
        status: 'PAID',
      });
      await fakeActivity({
        ExpenseId: expenseApprovedAndPaid.id,
        UserId: approver.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED,
        HostCollectiveId: host.id,
      });
      await fakeActivity({
        ExpenseId: expenseApprovedAndPaid.id,
        UserId: payer.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_PAID,
        HostCollectiveId: host.id,
      });

      // Filtering by both approvedByAccount AND paidByAccount should return only the combined expense
      const result = await graphqlQueryV2(expensesByActionQuery, {
        account: { legacyId: collective.id },
        approvedByAccount: { legacyId: approver.collective!.id },
        paidByAccount: { legacyId: payer.collective!.id },
      });
      expect(result.errors).to.not.exist;
      const legacyIds = result.data.expenses.nodes.map(n => n.legacyId);
      expect(legacyIds).to.include(expenseApprovedAndPaid.id);
      // The expense only approved (not paid by payer) should not appear
      expect(legacyIds).to.not.include(expenseApprovedByApprover.id);
    });
  });

  describe('ON hold filter', () => {
    it('does not require on-hold or KYC when ON_HOLD is combined with other statuses (e.g. INCOMPLETE)', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      const collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD', approvedAt: new Date() });

      const expenseIncomplete = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        status: ExpenseStatuses.INCOMPLETE,
      });

      const expenseOnHold = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        status: ExpenseStatuses.APPROVED,
        onHold: true,
      });

      const expenseApproved = await fakeExpense({
        type: 'RECEIPT',
        CollectiveId: collective.id,
        status: ExpenseStatuses.APPROVED,
        onHold: false,
      });

      const result = await graphqlQueryV2(
        expensesQuery,
        { host: { legacyId: host.id }, status: ['INCOMPLETE', 'ON_HOLD'] },
        hostAdmin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const ids = result.data.expenses.nodes.map(n => n.legacyId);
      expect(ids).to.include(expenseIncomplete.id);
      expect(ids).to.not.include(expenseOnHold.id);
      expect(ids).to.not.include(expenseApproved.id);
    });
  });
});

describe('server/graphql/v2/collection/ExpenseCollection - searchTerm', () => {
  const searchQuery = gql`
    query SearchExpenses(
      $host: AccountReferenceInput
      $account: AccountReferenceInput
      $status: [ExpenseStatusFilter]
      $hostContext: HostContext
      $tag: [String]
      $searchTerm: String
    ) {
      expenses(
        host: $host
        account: $account
        status: $status
        hostContext: $hostContext
        tag: $tag
        searchTerm: $searchTerm
        limit: 100
      ) {
        totalCount
        nodes {
          legacyId
        }
      }
    }
  `;

  // Number of expenses a host must have paid for its searches to use the search arms
  const MIN_HOST_EXPENSES = 5000;

  let sandbox: SinonSandbox,
    hostAdmin: User,
    randomUser: User,
    host: Collective,
    collective: Collective,
    payee: User,
    submitter: User;
  let fromPayee: Expense, fromSubmitter: Expense, mentioningSubmitterEmail: Expense, onOtherHost: Expense;

  /**
   * Runs the search with the search arms, then with the regular conditions, and expects the same expenses from both.
   * - `withSearchArms: false` is for searches that never use the search arms.
   * - `withMinScope: true` keeps the minimum number of expenses of the host, which the fixtures do not reach.
   */
  const expectSearchResults = async (
    variables,
    expectedExpenses,
    { withSearchArms = true, withMinScope = false, remoteUser = hostAdmin } = {},
  ) => {
    const expectedIds = expectedExpenses.map(expense => expense.id).sort();
    const search = async () => {
      const result = await graphqlQueryV2(searchQuery, variables, remoteUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expenses.totalCount).to.eq(expectedIds.length);
      expect(result.data.expenses.nodes.map(node => node.legacyId).sort()).to.deep.eq(expectedIds);
    };

    const originalBuildSearchArms = SqlSearchLib.buildSearchArms;
    const buildSearchArms = sandbox
      .stub(SqlSearchLib, 'buildSearchArms')
      .callsFake((searchTerm, options) =>
        originalBuildSearchArms(searchTerm, withMinScope ? options : { ...options, minScope: undefined }),
      );
    await search();
    if (withSearchArms) {
      expect(await buildSearchArms.lastCall.returnValue).to.exist;
    } else {
      expect(buildSearchArms.called && (await buildSearchArms.lastCall.returnValue)).to.not.be.ok;
    }

    buildSearchArms.restore();
    const withoutSearchArms = sandbox.stub(SqlSearchLib, 'buildSearchArms').resolves(null);
    await search();
    withoutSearchArms.restore();
  };

  before(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    randomUser = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collective = await fakeCollective({
      HostCollectiveId: host.id,
      name: 'Search Recipient',
      slug: 'search-recipient',
    });
    payee = await fakeUser(
      { email: 'quentin.payee@example.com' },
      { name: "Quentin O'Search", slug: 'quentin-search' },
    );
    submitter = await fakeUser(
      { email: 'zoltan.submitter@example.com' },
      { name: 'Zoltan Submitter', slug: 'zoltan-submitter' },
    );
    const vendor = await fakeOrganization({ name: 'Wonderful Vendor', slug: 'wonderful-vendor' });
    const otherUser = await fakeUser(null, { name: 'Someone Else', slug: 'someone-else' });
    const otherHost = await fakeActiveHost();
    const collectiveOnOtherHost = await fakeCollective({ HostCollectiveId: otherHost.id });

    // Submitted by the payee, not paid yet: the expense does not reference the host
    fromPayee = await fakeExpense({
      UserId: payee.id,
      FromCollectiveId: payee.CollectiveId,
      CollectiveId: collective.id,
      status: ExpenseStatuses.APPROVED,
      amount: 98765432,
      description: 'Flight to the conference',
      tags: ['travel'],
    });
    // Submitted by someone for a vendor, paid by the host
    fromSubmitter = await fakeExpense({
      UserId: submitter.id,
      FromCollectiveId: vendor.id,
      CollectiveId: collective.id,
      HostCollectiveId: host.id,
      status: ExpenseStatuses.PAID,
      amount: 4500,
      description: 'Invoice on behalf of quentin',
      tags: ['hosting'],
      reference: 'REF2026X',
      data: { transfer: { id: 40500021 }, transaction_id: 'PAYPALTX42' }, // eslint-disable-line camelcase
    });
    mentioningSubmitterEmail = await fakeExpense({
      UserId: otherUser.id,
      FromCollectiveId: otherUser.CollectiveId,
      CollectiveId: collective.id,
      status: ExpenseStatuses.PENDING,
      amount: 700,
      description: 'Refund for zoltan.submitter@example.com',
      tags: ['refund'],
      data: { transactionId: 'CARDTX42', batchGroup: { id: 'BATCH42' } },
    });
    onOtherHost = await fakeExpense({
      UserId: payee.id,
      FromCollectiveId: payee.CollectiveId,
      CollectiveId: collectiveOnOtherHost.id,
      status: ExpenseStatuses.APPROVED,
      amount: 98765432,
      description: 'Flight to the conference',
      tags: ['travel'],
    });
    const deletedExpense = await fakeExpense({
      UserId: payee.id,
      FromCollectiveId: payee.CollectiveId,
      CollectiveId: collective.id,
      status: ExpenseStatuses.APPROVED,
      description: 'Flight to the conference',
    });
    await deletedExpense.destroy();

    await hostAdmin.populateRoles({ force: true });
  });

  beforeEach(() => {
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  const hostScope = () => ({ host: { legacyId: host.id } });

  it('searches the name and slug of the payee, of the collective and of the submitter', async () => {
    await expectSearchResults({ ...hostScope(), searchTerm: 'quentin' }, [fromPayee, fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: "Quentin O'Search" }, [fromPayee]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'quentin-search' }, [fromPayee]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'wonderful vendor' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'zoltan' }, [fromSubmitter, mentioningSubmitterEmail]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'Zoltan Submitter' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'zoltan-submitter' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'search recipient' }, [
      fromPayee,
      fromSubmitter,
      mentioningSubmitterEmail,
    ]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'search-recipient' }, [
      fromPayee,
      fromSubmitter,
      mentioningSubmitterEmail,
    ]);
  });

  it('searches the description, the tags and the structured data', async () => {
    await expectSearchResults({ ...hostScope(), searchTerm: 'to the conference' }, [fromPayee]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'hosting' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'HOSTING' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'host' }, []); // Tags are matched exactly
    await expectSearchResults({ ...hostScope(), searchTerm: 'REF2026X' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'PAYPALTX42' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'CARDTX42' }, [mentioningSubmitterEmail]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'BATCH42' }, [mentioningSubmitterEmail]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'BATCH4' }, []); // Structured data is matched exactly
    await expectSearchResults({ ...hostScope(), searchTerm: 'no expense matches this' }, []);
  });

  it('searches the email of the submitter for host admins only', async () => {
    const searchTerm = submitter.email;
    await expectSearchResults({ ...hostScope(), searchTerm }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'nobody@example.com' }, []);
    // For other users, an email is a text like any other
    await expectSearchResults({ ...hostScope(), searchTerm }, [mentioningSubmitterEmail], { remoteUser: randomUser });
    await expectSearchResults({ ...hostScope(), searchTerm }, [mentioningSubmitterEmail], { remoteUser: null });
  });

  it('searches exact slugs', async () => {
    await expectSearchResults({ ...hostScope(), searchTerm: '@quentin-search' }, [fromPayee]);
    await expectSearchResults({ ...hostScope(), searchTerm: '@zoltan-submitter' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: '@wonderful-vendor' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: '@search-recipient' }, [
      fromPayee,
      fromSubmitter,
      mentioningSubmitterEmail,
    ]);
    await expectSearchResults({ ...hostScope(), searchTerm: '@quentin' }, []);
  });

  it('searches amounts, IDs and structured data by number', async () => {
    await expectSearchResults({ ...hostScope(), searchTerm: '987654.32' }, [fromPayee]);
    await expectSearchResults({ ...hostScope(), searchTerm: '45' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: '45.00' }, [fromSubmitter]);
    // A Wise transfer ID, which does not fit in an integer column as an amount in cents
    await expectSearchResults({ ...hostScope(), searchTerm: '40500021' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), searchTerm: '0040500021' }, [fromSubmitter]);
    // Too large for an ID and for an amount
    await expectSearchResults({ ...hostScope(), searchTerm: '99999999999' }, []);

    const withKnownId = await fakeExpense({ id: 987654321, CollectiveId: collective.id, status: 'APPROVED' });
    await expectSearchResults({ ...hostScope(), searchTerm: '987654321' }, [withKnownId]);
    await expectSearchResults({ ...hostScope(), searchTerm: '#987654321' }, [withKnownId], { withSearchArms: false });
    await withKnownId.destroy();
  });

  it('uses the regular conditions for public IDs', async () => {
    const options = { withSearchArms: false };
    await expectSearchResults({ ...hostScope(), searchTerm: fromPayee.publicId }, [fromPayee], options);
    await expectSearchResults({ ...hostScope(), searchTerm: payee.collective!.publicId }, [fromPayee], options);
    await expectSearchResults({ ...hostScope(), searchTerm: submitter.collective!.publicId }, [fromSubmitter], options);
    await expectSearchResults({ ...hostScope(), searchTerm: submitter.publicId }, [fromSubmitter], options);
  });

  it('applies the other conditions of the query to the matches', async () => {
    await expectSearchResults({ ...hostScope(), status: ['PAID'], searchTerm: 'quentin' }, [fromSubmitter]);
    await expectSearchResults({ ...hostScope(), status: ['PAID', 'PENDING'], searchTerm: 'zoltan' }, [
      fromSubmitter,
      mentioningSubmitterEmail,
    ]);
    await expectSearchResults({ ...hostScope(), hostContext: 'HOSTED', searchTerm: 'quentin' }, [
      fromPayee,
      fromSubmitter,
    ]);
    // Draft expenses are not listed for unauthenticated users
    const draft = await fakeExpense({ CollectiveId: collective.id, status: 'DRAFT', description: 'Draft for quentin' });
    await expectSearchResults({ ...hostScope(), searchTerm: 'quentin' }, [fromPayee, fromSubmitter, draft]);
    await expectSearchResults({ ...hostScope(), searchTerm: 'quentin' }, [fromPayee, fromSubmitter], {
      remoteUser: null,
    });
    await draft.destroy();
  });

  it('uses the regular conditions when the search is not in all the expenses of a host', async () => {
    const options = { withSearchArms: false };
    const searchTerm = 'quentin';
    await expectSearchResults({ searchTerm: "Quentin O'Search" }, [fromPayee, onOtherHost], options);
    await expectSearchResults(
      { account: { legacyId: collective.id }, searchTerm },
      [fromPayee, fromSubmitter],
      options,
    );
    await expectSearchResults(
      { ...hostScope(), account: { legacyId: collective.id }, searchTerm },
      [fromPayee, fromSubmitter],
      options,
    );
    await expectSearchResults({ ...hostScope(), status: ['APPROVED'], searchTerm }, [fromPayee], options);
    await expectSearchResults({ ...hostScope(), tag: ['travel'], searchTerm }, [fromPayee], options);
    await expectSearchResults({ ...hostScope(), tag: null, searchTerm }, [], options);
    await expectSearchResults({ ...hostScope(), hostContext: 'INTERNAL', searchTerm }, [], options);
  });

  it('uses the regular conditions until the host has paid enough expenses', async () => {
    const options = { withMinScope: true };
    const searchTerm = 'quentin';
    const addPaidExpenses = async (count: number, status = 'PAID') => {
      await sequelize.query(
        `
        INSERT INTO "Expenses" ("UserId", "FromCollectiveId", "CollectiveId", "HostCollectiveId", "status", "currency", "amount", "description", "legacyPayoutMethod", "incurredAt", "createdAt", "updatedAt")
        SELECT :UserId, :FromCollectiveId, :CollectiveId, :HostCollectiveId, :status, 'USD', 1000, 'Generated expense', 'other', NOW(), NOW(), NOW()
        FROM generate_series(1, :count)
        `,
        {
          replacements: {
            UserId: hostAdmin.id,
            FromCollectiveId: hostAdmin.CollectiveId,
            CollectiveId: collective.id,
            HostCollectiveId: host.id,
            status,
            count,
          },
        },
      );
    };

    // `fromSubmitter` is the only expense paid by the host so far
    await expectSearchResults({ ...hostScope(), searchTerm }, [fromPayee, fromSubmitter], {
      ...options,
      withSearchArms: false,
    });

    // Draft and spam expenses do not count
    await addPaidExpenses(MIN_HOST_EXPENSES - 2);
    await addPaidExpenses(5, 'SPAM');
    await expectSearchResults({ ...hostScope(), searchTerm }, [fromPayee, fromSubmitter], {
      ...options,
      withSearchArms: false,
    });

    await addPaidExpenses(1);
    await expectSearchResults({ ...hostScope(), searchTerm }, [fromPayee, fromSubmitter], options);
  });
});
