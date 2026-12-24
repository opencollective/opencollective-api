/**
 * Fields of a draft expense edited by its author (`editExpense` routed to `editExpenseDraft`) must be stored where
 * `submitExpenseDraft` and the frontend read them, for invite drafts (`draftExpenseAndInviteUser`) and recurring
 * drafts (`RecurringExpense.createNextExpense`). See opencollective/opencollective#9267.
 */
import { expect } from 'chai';
import gql from 'fake-tag';
import type { SinonSandbox } from 'sinon';
import { createSandbox } from 'sinon';

import { expenseStatus } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import ExpenseTypes from '../../../../../server/constants/expense-type';
import FEATURE from '../../../../../server/constants/feature';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import emailLib from '../../../../../server/lib/email';
import models, { Collective, Expense, sequelize, User } from '../../../../../server/models';
import type AccountingCategory from '../../../../../server/models/AccountingCategory';
import PayoutMethod, { PayoutMethodTypes } from '../../../../../server/models/PayoutMethod';
import { RecurringExpenseIntervals } from '../../../../../server/models/RecurringExpense';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakePayoutMethod,
  fakePlatformSubscription,
  fakeUser,
  fakeVendor,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const editExpenseMutation = gql`
  mutation EditExpenseDraft($expense: ExpenseUpdateInput!, $isDraftEdit: Boolean!, $draftKey: String) {
    editExpense(expense: $expense, isDraftEdit: $isDraftEdit, draftKey: $draftKey) {
      id
      publicId
      status
    }
  }
`;

const draftExpenseAndInviteUserMutation = gql`
  mutation DraftExpenseAndInviteUser($expense: ExpenseInviteDraftInput!, $account: AccountReferenceInput!) {
    draftExpenseAndInviteUser(expense: $expense, account: $account, skipInvite: true) {
      id
      publicId
    }
  }
`;

const draftQuery = gql`
  query DraftExpense($expense: ExpenseReferenceInput!, $draftKey: String) {
    expense(expense: $expense, draftKey: $draftKey) {
      id
      draft
    }
  }
`;

const encodeExpense = (expense: Expense) => idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE);
const encodeCategory = (category: AccountingCategory) => idEncode(category.id, IDENTIFIER_TYPES.ACCOUNTING_CATEGORY);
const encodePayoutMethod = (pm: PayoutMethod) => idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD);
const EUR_ITEMS = [{ amount: 2000, incurredAt: '2026-01-01T00:00:00.000Z', description: 'Item EUR' }];
const NEW_LOCATION = { address: 'New street', country: 'BE' };

describe('server/graphql/v2/mutation/ExpenseMutations (draft edits)', () => {
  let sandbox: SinonSandbox;
  let host: Collective, collective: Collective;
  let category1: AccountingCategory, category2: AccountingCategory, otherHostCategory: AccountingCategory;

  const editDraft = (expense: Expense, values: Record<string, unknown>, user: User, isDraftEdit = true) =>
    graphqlQueryV2(editExpenseMutation, { isDraftEdit, expense: { id: encodeExpense(expense), ...values } }, user);

  before(async () => {
    await resetTestDB();
    sandbox = createSandbox();
    sandbox.stub(emailLib, 'sendMessage').resolves();
    host = await fakeActiveHost({ currency: 'USD' });
    await fakePlatformSubscription({
      CollectiveId: host.id,
      plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
    });
    collective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD', approvedAt: new Date() });
    category1 = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
    category2 = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
    otherHostCategory = await fakeAccountingCategory({ kind: 'EXPENSE' });
  });

  after(() => sandbox.restore());

  describe('invite draft, edited by its author', () => {
    let inviter: User, invitee: User;

    before(async () => {
      inviter = await fakeUser({ data: { limits: { draftExpenses: 'bypass' } } });
      invitee = await fakeUser();
    });

    const createInviteDraft = async (values: Record<string, unknown> = {}, account = collective) => {
      const result = await graphqlQueryV2(
        draftExpenseAndInviteUserMutation,
        {
          account: { legacyId: account.id },
          expense: {
            description: 'Invite draft',
            type: 'INVOICE',
            payee: { legacyId: invitee.CollectiveId },
            items: [{ amount: 1000, incurredAt: '2026-01-01', description: 'Item' }],
            payeeLocation: { address: 'Old street', country: 'FR' },
            payoutMethod: { type: 'OTHER', data: { content: 'Old payout content', currency: 'USD' } },
            customData: { field: 'old' },
            ...values,
          },
        },
        inviter,
      );
      expect(result.errors).to.not.exist;
      return models.Expense.findOne({ where: { publicId: result.data.draftExpenseAndInviteUser.publicId } });
    };

    describe('creation', () => {
      it('stores the accounting category', async () => {
        const draft = await createInviteDraft({ accountingCategory: { id: encodeCategory(category1) } });
        expect(draft.status).to.eq(expenseStatus.DRAFT);
        expect(draft.AccountingCategoryId).to.eq(category1.id);
        expect(draft.data.valuesByRole.submitter.accountingCategory.id).to.eq(category1.id);
      });

      it('rejects an accounting category of another host', async () => {
        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            account: { legacyId: collective.id },
            expense: {
              description: 'Invite draft',
              type: 'INVOICE',
              payee: { legacyId: invitee.CollectiveId },
              items: [{ amount: 1000, incurredAt: '2026-01-01', description: 'Item' }],
              accountingCategory: { id: encodeCategory(otherHostCategory) },
            },
          },
          inviter,
        );
        expect(result.errors?.[0].message).to.eq('This accounting category is not allowed for this host');
      });

      it('stores the payee location, custom data and the details of a new payout method', async () => {
        const draft = await createInviteDraft();
        expect(draft.data.payeeLocation).to.deep.equal({ address: 'Old street', country: 'FR' });
        expect(draft.data.customData).to.deep.equal({ field: 'old' });
        expect(draft.data.payoutMethod).to.deep.include({ type: 'OTHER' });
        expect(draft.PayoutMethodId).to.be.null;
      });

      it('stores an existing payout method of a payee the author is an admin of', async () => {
        const organization = await fakeCollective({
          type: CollectiveType.ORGANIZATION,
          admin: inviter,
          HostCollectiveId: null,
        });
        const organizationPayoutMethod = await fakePayoutMethod({ CollectiveId: organization.id, isSaved: true });
        const draft = await createInviteDraft({
          payee: { legacyId: organization.id },
          payoutMethod: { id: encodePayoutMethod(organizationPayoutMethod) },
        });
        expect(draft.PayoutMethodId).to.eq(organizationPayoutMethod.id);
        expect(draft.data.payoutMethod).to.be.null;
      });

      it('uses the saved payout method of a vendor payee, like for expenses', async () => {
        const hostAdmin = await fakeUser({ data: { limits: { draftExpenses: 'bypass' } } });
        await host.addUserWithRole(hostAdmin, 'ADMIN');
        const vendor = await fakeVendor({ ParentCollectiveId: host.id });
        const vendorPayoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
        const expense = {
          description: 'Vendor invite draft',
          type: 'INVOICE',
          payee: { legacyId: vendor.id },
          items: [{ amount: 1000, incurredAt: '2026-01-01', description: 'Item' }],
        };
        const nbPayoutMethods = await models.PayoutMethod.count({ where: { CollectiveId: vendor.id } });

        for (const payoutMethod of [
          { id: encodePayoutMethod(vendorPayoutMethod) },
          { type: 'OTHER', data: { content: 'New vendor payout content', currency: 'USD' } },
        ]) {
          const result = await graphqlQueryV2(
            draftExpenseAndInviteUserMutation,
            { account: { legacyId: collective.id }, expense: { ...expense, payoutMethod } },
            hostAdmin,
          );
          expect(result.errors).to.not.exist;
          const draft = await models.Expense.findOne({
            where: { publicId: result.data.draftExpenseAndInviteUser.publicId },
          });
          expect(draft.PayoutMethodId).to.eq(vendorPayoutMethod.id);
          expect(draft.data.payoutMethod).to.be.null;
        }
        expect(await models.PayoutMethod.count({ where: { CollectiveId: vendor.id } })).to.eq(nbPayoutMethods);
      });

      it('rejects an existing payout method of a payee the author is not an admin of', async () => {
        const inviteePayoutMethod = await fakePayoutMethod({ CollectiveId: invitee.CollectiveId, isSaved: true });
        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            account: { legacyId: collective.id },
            expense: {
              description: 'Invite draft',
              type: 'INVOICE',
              payee: { legacyId: invitee.CollectiveId },
              items: [{ amount: 1000, incurredAt: '2026-01-01', description: 'Item' }],
              payoutMethod: { id: encodePayoutMethod(inviteePayoutMethod) },
            },
          },
          inviter,
        );
        expect(result.errors?.[0].message).to.eq("You don't have the permission to use this payout method.");
      });

      it('rejects a currency that the account does not support', async () => {
        const eurCollective = await fakeCollective({
          HostCollectiveId: host.id,
          currency: 'EUR',
          approvedAt: new Date(),
        });
        const result = await graphqlQueryV2(
          draftExpenseAndInviteUserMutation,
          {
            account: { legacyId: eurCollective.id },
            expense: {
              description: 'Invite draft',
              type: 'INVOICE',
              payee: { legacyId: invitee.CollectiveId },
              currency: 'GBP',
              items: [{ amount: 1000, incurredAt: '2026-01-01', description: 'Item' }],
            },
          },
          inviter,
        );
        expect(result.errors?.[0].message).to.eq('Multi-currency expenses are not enabled for this account');
      });
    });

    it('stores a new payout method', async () => {
      const draft = await createInviteDraft();
      const result = await editDraft(
        draft,
        { payoutMethod: { type: 'OTHER', data: { content: 'New payout content', currency: 'USD' } } },
        inviter,
      );
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.payoutMethod).to.deep.include({ data: { content: 'New payout content', currency: 'USD' } });
      expect(draft.PayoutMethodId).to.be.null;
    });

    it('rejects an existing payout method of a payee the author is not an admin of', async () => {
      const draft = await createInviteDraft();
      const inviteePayoutMethod = await fakePayoutMethod({ CollectiveId: invitee.CollectiveId, isSaved: true });
      const result = await editDraft(draft, { payoutMethod: { id: encodePayoutMethod(inviteePayoutMethod) } }, inviter);
      expect(result.errors?.[0].message).to.eq("You don't have the permission to use this payout method.");
      await draft.reload();
      expect(draft.PayoutMethodId).to.be.null;
    });

    it('stores the payee location', async () => {
      const draft = await createInviteDraft();
      const result = await editDraft(draft, { payeeLocation: NEW_LOCATION }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.payeeLocation).to.deep.equal(NEW_LOCATION);
    });

    it('stores the currency with the items', async () => {
      const draft = await createInviteDraft();
      const result = await editDraft(draft, { currency: 'EUR', items: EUR_ITEMS }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.currency).to.eq('EUR');
      expect(draft.data.items[0].currency).to.eq('EUR');
    });

    it('stores only one of two edits made at the same time', async () => {
      const draft = await createInviteDraft();
      // Both edits read the draft before one of them is stored
      const startTransaction = sequelize.transaction.bind(sequelize);
      const bothReady = Promise.withResolvers<void>();
      const transactionStub = sandbox.stub(sequelize, 'transaction').callsFake(async (...args) => {
        if (transactionStub.callCount === 2) {
          bothReady.resolve();
        }
        await bothReady.promise;
        return startTransaction(...args);
      });
      const results = await Promise.all(
        ['Edit 1', 'Edit 2'].map(description => editDraft(draft, { description }, inviter)),
      ).finally(() => transactionStub.restore());
      const failedIndex = results.findIndex(result => result.errors);
      expect(results.filter(result => result.errors)).to.have.length(1);
      expect(results[failedIndex].errors?.[0].message).to.eq(
        'This draft was modified while you were editing it. Please reload the page and try again.',
      );
      await draft.reload();
      expect(draft.description).to.eq(`Edit ${2 - failedIndex}`);
    });

    it('rejects a currency change without the items', async () => {
      const draft = await createInviteDraft();
      const result = await editDraft(draft, { currency: 'EUR' }, inviter);
      expect(result.errors?.[0].message).to.eq('The items must be provided when changing the currency of a draft');
      await draft.reload();
      expect(draft.currency).to.eq('USD');
    });

    it('rejects a currency that the account does not support', async () => {
      const eurCollective = await fakeCollective({
        HostCollectiveId: host.id,
        currency: 'EUR',
        approvedAt: new Date(),
      });
      const draft = await createInviteDraft({}, eurCollective);
      const result = await editDraft(draft, { currency: 'GBP', items: EUR_ITEMS }, inviter);
      expect(result.errors?.[0].message).to.eq('Multi-currency expenses are not enabled for this account');
      await draft.reload();
      expect(draft.currency).to.eq('EUR');
      expect(draft.data.items[0].currency).to.eq('EUR');
    });

    it('stores the accounting category', async () => {
      const draft = await createInviteDraft();
      const result = await editDraft(draft, { accountingCategory: { id: encodeCategory(category2) } }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.AccountingCategoryId).to.eq(category2.id);
      expect(draft.data.valuesByRole.submitter.accountingCategory.id).to.eq(category2.id);
    });

    it('stores the accounting category when edited without `isDraftEdit` (category pill)', async () => {
      const draft = await createInviteDraft();
      const result = await editDraft(draft, { accountingCategory: { id: encodeCategory(category2) } }, inviter, false);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.status).to.eq(expenseStatus.DRAFT);
      expect(draft.AccountingCategoryId).to.eq(category2.id);
    });

    it('removes the accounting category', async () => {
      const draft = await createInviteDraft({ accountingCategory: { id: encodeCategory(category1) } });
      const result = await editDraft(draft, { accountingCategory: null }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.AccountingCategoryId).to.be.null;
      expect(draft.data.valuesByRole.submitter.accountingCategory).to.be.null;
    });

    it('rejects an accounting category of another host', async () => {
      const draft = await createInviteDraft();
      const result = await editDraft(draft, { accountingCategory: { id: encodeCategory(otherHostCategory) } }, inviter);
      expect(result.errors?.[0].message).to.eq('This accounting category is not allowed for this host');
      await draft.reload();
      expect(draft.AccountingCategoryId).to.be.null;
    });

    it('stores the custom data', async () => {
      const draft = await createInviteDraft();
      const result = await editDraft(draft, { customData: { field: 'new' } }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.customData).to.deep.equal({ field: 'new' });
    });

    it('switches the payee between two existing accounts', async () => {
      const draft = await createInviteDraft();
      const otherInvitee = await fakeUser();
      const previousDraftKey = draft.data.draftKey;
      const result = await editDraft(draft, { payee: { legacyId: otherInvitee.CollectiveId } }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.payee.id).to.eq(otherInvitee.CollectiveId);
      expect(draft.data.payee.slug).to.eq(otherInvitee.collective.slug);
      expect(draft.data.draftKey).to.exist.and.not.eq(previousDraftKey);
    });

    it('resets the payout method when the payee changes', async () => {
      const draft = await createInviteDraft();
      const inviteePayoutMethod = await fakePayoutMethod({ CollectiveId: invitee.CollectiveId, isSaved: true });
      await draft.update({ PayoutMethodId: inviteePayoutMethod.id });
      const otherInvitee = await fakeUser();
      const result = await editDraft(draft, { payee: { legacyId: otherInvitee.CollectiveId } }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.payee.id).to.eq(otherInvitee.CollectiveId);
      expect(draft.PayoutMethodId).to.be.null;
      expect(draft.data.payoutMethod).to.be.null;
    });

    it("doesn't show the previous invitee's payout details to the new one", async () => {
      const draft = await createInviteDraft({ payee: { name: 'Jane', email: 'jane@example.com' } });
      expect(draft.data.payoutMethod).to.deep.include({ type: 'OTHER' });
      const result = await editDraft(draft, { payee: { name: 'Bob', email: 'bob@example.com' } }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.payee.email).to.eq('bob@example.com');
      expect(draft.data.payoutMethod).to.be.null;

      const queryResult = await graphqlQueryV2(draftQuery, {
        expense: { id: encodeExpense(draft) },
        draftKey: draft.data.draftKey,
      });
      expect(queryResult.errors).to.not.exist;
      expect(queryResult.data.expense.draft.payee.email).to.eq('bob@example.com');
      expect(queryResult.data.expense.draft.payoutMethod).to.not.exist;
    });

    it('keeps the payout method details given with a new payee', async () => {
      const draft = await createInviteDraft({ payee: { name: 'Jane', email: 'jane@example.com' } });
      const result = await editDraft(
        draft,
        {
          payee: { name: 'Bob', email: 'bob@example.com' },
          payoutMethod: { type: 'OTHER', data: { content: 'Bob payout content', currency: 'USD' } },
        },
        inviter,
      );
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.payoutMethod).to.deep.include({ data: { content: 'Bob payout content', currency: 'USD' } });
    });

    it('rejects a new payee without an email or an account', async () => {
      for (const initialPayee of [{ legacyId: invitee.CollectiveId }, { name: 'Jane', email: 'jane@example.com' }]) {
        const draft = await createInviteDraft({ payee: initialPayee });
        const previousDraftKey = draft.data.draftKey;
        const result = await editDraft(draft, { payee: { name: 'Nobody' } }, inviter);
        expect(result.errors?.[0].message).to.eq('An email is required to invite a payee');
        await draft.reload();
        expect(draft.data.draftKey).to.eq(previousDraftKey);
      }
    });

    it('keeps the payee and the draft key when the same account is given', async () => {
      const draft = await createInviteDraft();
      const previousDraftKey = draft.data.draftKey;
      const result = await editDraft(draft, { payee: { slug: invitee.collective.slug } }, inviter);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.payee.id).to.eq(invitee.CollectiveId);
      expect(draft.data.draftKey).to.eq(previousDraftKey);
    });

    it('rejects a switch to a private account the author cannot see', async () => {
      const draft = await createInviteDraft();
      const privateHost = await fakeActiveHost({ isPrivate: true });
      const result = await editDraft(draft, { payee: { legacyId: privateHost.id } }, inviter);
      expect(result.errors).to.exist;
      await draft.reload();
      expect(draft.data.payee.id).to.eq(invitee.CollectiveId);
    });

    it('keeps the edited currency, accounting category and custom data when the invitee submits', async () => {
      const draft = await createInviteDraft();
      const editResult = await editDraft(
        draft,
        {
          currency: 'EUR',
          items: EUR_ITEMS,
          accountingCategory: { id: encodeCategory(category2) },
          customData: { field: 'new' },
          payeeLocation: NEW_LOCATION,
        },
        inviter,
      );
      expect(editResult.errors).to.not.exist;

      // The invitee submits without sending these fields again
      const submitResult = await editDraft(
        draft,
        { payee: { legacyId: invitee.CollectiveId }, items: EUR_ITEMS },
        invitee,
        false,
      );
      expect(submitResult.errors).to.not.exist;
      await draft.reload();
      expect(draft.status).to.eq(expenseStatus.PENDING);
      expect(draft.currency).to.eq('EUR');
      expect(draft.AccountingCategoryId).to.eq(category2.id);
      expect(draft.data.customData).to.deep.equal({ field: 'new' });
      // `payeeLocation` on submit: opencollective/opencollective#9266
    });
  });

  describe('recurring draft, edited by its author', () => {
    let author: User, pm1: PayoutMethod, pm2: PayoutMethod;

    before(async () => {
      author = await fakeUser();
      pm1 = await fakePayoutMethod({
        CollectiveId: author.CollectiveId,
        type: PayoutMethodTypes.OTHER,
        isSaved: true,
        data: { content: 'PM1', currency: 'USD' },
      });
      pm2 = await fakePayoutMethod({
        CollectiveId: author.CollectiveId,
        type: PayoutMethodTypes.OTHER,
        isSaved: true,
        data: { content: 'PM2', currency: 'USD' },
      });
    });

    const createRecurringDraft = async () => {
      const original = await fakeExpense({
        status: expenseStatus.PAID,
        type: ExpenseTypes.INVOICE,
        currency: 'USD',
        amount: 1000,
        items: [{ amount: 1000, currency: 'USD', description: 'Monthly' }],
        CollectiveId: collective.id,
        FromCollectiveId: author.CollectiveId,
        UserId: author.id,
        PayoutMethodId: pm1.id,
        AccountingCategoryId: category1.id,
        payeeLocation: { address: 'Old street', country: 'FR' },
        data: { customData: { field: 'old' } },
      });
      const recurring = await models.RecurringExpense.createFromExpense(original, RecurringExpenseIntervals.MONTH);
      const draft = await recurring.createNextExpense();
      expect(draft.status).to.eq(expenseStatus.DRAFT);
      expect(draft.PayoutMethodId).to.eq(pm1.id);
      expect(draft.AccountingCategoryId).to.eq(category1.id);
      return draft;
    };

    it('stores another payout method of the payee', async () => {
      const draft = await createRecurringDraft();
      const result = await editDraft(draft, { payoutMethod: { id: encodePayoutMethod(pm2) } }, author);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.PayoutMethodId).to.eq(pm2.id);
    });

    it('creates a new payout method on the payee', async () => {
      const draft = await createRecurringDraft();
      const result = await editDraft(
        draft,
        { payoutMethod: { type: 'OTHER', data: { content: 'PM3', currency: 'USD' }, isSaved: false } },
        author,
      );
      expect(result.errors).to.not.exist;
      await draft.reload();
      const payoutMethod = await models.PayoutMethod.findByPk(draft.PayoutMethodId);
      expect(payoutMethod.CollectiveId).to.eq(author.CollectiveId);
      expect(payoutMethod.data).to.deep.include({ content: 'PM3' });
      expect(draft.data.payoutMethod).to.be.null;
    });

    it('rejects a payout method that does not belong to the payee', async () => {
      const draft = await createRecurringDraft();
      const otherPayoutMethod = await fakePayoutMethod({ isSaved: true });
      const result = await editDraft(draft, { payoutMethod: { id: encodePayoutMethod(otherPayoutMethod) } }, author);
      expect(result.errors?.[0].message).to.eq("You don't have the permission to use this payout method.");
      await draft.reload();
      expect(draft.PayoutMethodId).to.eq(pm1.id);
    });

    it('rejects a payout method of another account administered by the author', async () => {
      const draft = await createRecurringDraft();
      const organization = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin: author });
      const organizationPayoutMethod = await fakePayoutMethod({ CollectiveId: organization.id, isSaved: true });
      const result = await editDraft(
        draft,
        { payoutMethod: { id: encodePayoutMethod(organizationPayoutMethod) } },
        author,
      );
      expect(result.errors?.[0].message).to.eq('This payout method cannot be used for this collective');
      await draft.reload();
      expect(draft.PayoutMethodId).to.eq(pm1.id);
    });

    it("doesn't leave a new payout method behind when the edit is rejected", async () => {
      const draft = await createRecurringDraft();
      const nbPayoutMethods = await models.PayoutMethod.count({ where: { CollectiveId: author.CollectiveId } });
      const result = await editDraft(
        draft,
        {
          payoutMethod: { type: 'OTHER', data: { content: 'PM3', currency: 'USD' }, isSaved: false },
          customData: { field: 'x'.repeat(20e3) },
        },
        author,
      );
      expect(result.errors?.[0].message).to.match(/Expense custom data cannot exceed 10kB/);
      expect(await models.PayoutMethod.count({ where: { CollectiveId: author.CollectiveId } })).to.eq(nbPayoutMethods);
      await draft.reload();
      expect(draft.PayoutMethodId).to.eq(pm1.id);
    });

    it('rejects a payee change', async () => {
      const draft = await createRecurringDraft();
      const otherUser = await fakeUser();
      const result = await editDraft(draft, { payee: { legacyId: otherUser.CollectiveId } }, author);
      expect(result.errors?.[0].message).to.eq('The payee of a recurring expense cannot be changed');
      await draft.reload();
      expect(draft.data.payee.id).to.eq(author.CollectiveId);
    });

    it('accepts its own payee', async () => {
      const draft = await createRecurringDraft();
      const result = await editDraft(
        draft,
        { payee: { slug: author.collective.slug }, description: 'New description' },
        author,
      );
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.description).to.eq('New description');
    });

    it('stores the payee location', async () => {
      const draft = await createRecurringDraft();
      const result = await editDraft(draft, { payeeLocation: NEW_LOCATION }, author);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.payeeLocation).to.deep.equal(NEW_LOCATION);
    });

    it('stores the currency with the items', async () => {
      const draft = await createRecurringDraft();
      const result = await editDraft(draft, { currency: 'EUR', items: EUR_ITEMS }, author);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.currency).to.eq('EUR');
      expect(draft.data.items[0].currency).to.eq('EUR');
    });

    it('stores the accounting category', async () => {
      const draft = await createRecurringDraft();
      const result = await editDraft(draft, { accountingCategory: { id: encodeCategory(category2) } }, author);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.AccountingCategoryId).to.eq(category2.id);
      expect(draft.data.valuesByRole.submitter.accountingCategory.id).to.eq(category2.id);
    });

    it('rejects an accounting category of another host', async () => {
      const draft = await createRecurringDraft();
      const result = await editDraft(draft, { accountingCategory: { id: encodeCategory(otherHostCategory) } }, author);
      expect(result.errors?.[0].message).to.eq('This accounting category is not allowed for this host');
      await draft.reload();
      expect(draft.AccountingCategoryId).to.eq(category1.id);
    });

    it('stores the custom data', async () => {
      const draft = await createRecurringDraft();
      const result = await editDraft(draft, { customData: { field: 'new' } }, author);
      expect(result.errors).to.not.exist;
      await draft.reload();
      expect(draft.data.customData).to.deep.equal({ field: 'new' });
    });

    it('keeps the edited payout method, currency, accounting category and custom data when the author submits', async () => {
      const draft = await createRecurringDraft();
      const editResult = await editDraft(
        draft,
        {
          payoutMethod: { id: encodePayoutMethod(pm2) },
          currency: 'EUR',
          items: EUR_ITEMS,
          accountingCategory: { id: encodeCategory(category2) },
          customData: { field: 'new' },
          payeeLocation: NEW_LOCATION,
        },
        author,
      );
      expect(editResult.errors).to.not.exist;

      // The author submits without sending these fields again
      const submitResult = await editDraft(
        draft,
        { payee: { legacyId: author.CollectiveId }, items: EUR_ITEMS },
        author,
        false,
      );
      expect(submitResult.errors).to.not.exist;
      await draft.reload();
      expect(draft.status).to.eq(expenseStatus.PENDING);
      expect(draft.PayoutMethodId).to.eq(pm2.id);
      expect(draft.currency).to.eq('EUR');
      expect((await draft.getItems()).map(item => item.currency)).to.deep.equal(['EUR']);
      expect(draft.AccountingCategoryId).to.eq(category2.id);
      expect(draft.data.customData).to.deep.equal({ field: 'new' });
      // `payeeLocation` on submit: opencollective/opencollective#9266
    });
  });
});
