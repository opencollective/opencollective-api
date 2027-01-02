import { expect } from 'chai';

import { activities } from '../../../../../server/constants';
import ExpenseStatus from '../../../../../server/constants/expense-status';
import ExpenseType from '../../../../../server/constants/expense-type';
import FEATURE from '../../../../../server/constants/feature';
import { DRAFT_CURRENCY_CHANGE_WITHOUT_ITEMS_MESSAGE } from '../../../../../server/graphql/common/expenses';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import { Expense, User } from '../../../../../server/models';
import { ExpenseLockableFields } from '../../../../../server/models/Expense';
import PayoutMethod, { PayoutMethodTypes } from '../../../../../server/models/PayoutMethod';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeCollective,
  fakePayoutMethod,
  fakePlatformSubscription,
  fakeRecurringExpense,
  fakeUser,
  randEmail,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const editExpenseMutation = `
  mutation EditDraftExpense($expense: ExpenseUpdateInput!, $draftKey: String, $isDraftEdit: Boolean) {
    editExpense(expense: $expense, draftKey: $draftKey, isDraftEdit: $isDraftEdit) {
      id
      status
    }
  }
`;

const draftQuery = `
  query DraftExpense($expense: ExpenseReferenceInput!) {
    expense(expense: $expense) {
      id
      draft
    }
  }
`;

const DRAFT_KEY = 'draft-routing-key';
const DRAFT_EDIT_NOT_AUTHOR_ERROR =
  'Only the author of a draft expense can change its payee, payout method or payee location without submitting it. Use `isDraftEdit: false` to submit it.';
const PAYEE_LOCATION = { address: '123 Draft Street', country: 'FR', structured: { address1: '123 Draft Street' } };

/**
 * A draft as `draftExpenseAndInviteUser` creates it: items only in `data.items` (no item rows),
 * with a EUR item on a USD expense to make sure the currency and FX rate are kept.
 */
const createDraft = async ({
  payee,
  RecurringExpenseId,
  onHost = false,
  collectiveAdmins = [],
}: {
  payee?: Record<string, unknown>;
  RecurringExpenseId?: number;
  /** Creates the draft on the host itself, so its admins are also admins of the collective */
  onHost?: boolean;
  /** Additional admins of the collective */
  collectiveAdmins?: User[];
} = {}) => {
  const author = await fakeUser();
  const invitee = await fakeUser();
  const hostAdmin = await fakeUser();
  const collectiveAdmin = await fakeUser();
  const host = await fakeActiveHost({ admin: hostAdmin, currency: 'USD' });
  const collective = onHost
    ? host
    : await fakeCollective({
        HostCollectiveId: host.id,
        currency: 'USD',
        admin: [collectiveAdmin, ...collectiveAdmins],
      });
  const incurredAt = new Date('2025-01-01T00:00:00Z');
  const draft = await Expense.create({
    UserId: author.id,
    lastEditedById: author.id,
    CollectiveId: collective.id,
    FromCollectiveId: author.CollectiveId,
    RecurringExpenseId,
    status: ExpenseStatus.DRAFT,
    type: ExpenseType.INVOICE,
    currency: 'USD',
    amount: 2500 + 1100,
    description: 'Draft service',
    incurredAt,
    data: {
      draftKey: DRAFT_KEY,
      payee: payee || invitee.collective.minimal,
      payeeLocation: PAYEE_LOCATION,
      items: [
        {
          description: 'Service in USD',
          amount: 2500,
          currency: 'USD',
          expenseCurrencyFxRate: 1,
          expenseCurrencyFxRateSource: null,
          incurredAt,
        },
        {
          description: 'Service in EUR',
          amount: 1000,
          currency: 'EUR',
          expenseCurrencyFxRate: 1.1,
          expenseCurrencyFxRateSource: 'USER',
          incurredAt,
        },
      ],
    },
  });

  return { author, invitee, hostAdmin, collectiveAdmin, host, collective, draft };
};

const submitInput = (draft: Expense, payeeCollectiveId: number) => ({
  id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE),
  payee: { legacyId: payeeCollectiveId },
  payoutMethod: { type: 'OTHER', data: { content: 'Send it to my bank', currency: 'USD' } },
});

const editDescription = async (
  draft: Expense,
  user: User | null,
  { isDraftEdit, draftKey }: { isDraftEdit?: boolean; draftKey?: string } = {},
) => {
  const expense = { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE), description: 'Updated draft service' };
  return graphqlQueryV2(editExpenseMutation, { expense, isDraftEdit, draftKey }, user);
};

/** The items of a draft are read from `data.items` (e.g. by the website's draft form) */
const expectDraftItems = (draft: Expense, expectedItems: Array<Record<string, unknown>>) => {
  expect(draft.data.items).to.have.length(expectedItems.length);
  expectedItems.forEach((expectedItem, index) => expect(draft.data.items[index]).to.deep.include(expectedItem));
};

const INITIAL_DRAFT_ITEMS = [
  { description: 'Service in USD', amount: 2500, currency: 'USD', expenseCurrencyFxRate: 1 },
  {
    description: 'Service in EUR',
    amount: 1000,
    currency: 'EUR',
    expenseCurrencyFxRate: 1.1,
    expenseCurrencyFxRateSource: 'USER',
  },
];

/**
 * Reads the items of the draft through GraphQL (`Expense.draft`) and turns them into an items input the way the website
 * does (`reconcile.ts` then `getItemsInput` in opencollective-frontend), ids included.
 */
const getDraftItemsInputLikeTheWebsite = async (draft: Expense, user: User) => {
  const result = await graphqlQueryV2(
    draftQuery,
    { expense: { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE) } },
    user,
  );
  expect(result.errors).to.not.exist;
  const draftItems = result.data.expense.draft.items as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
  expect(draftItems).to.have.length(2);
  return draftItems.map(item => {
    const currency = item.amountV2?.currency ?? item.currency;
    return {
      id: item.id,
      description: item.description,
      incurredAt: item.incurredAt,
      url: null,
      amountV2: {
        valueInCents: item.amountV2?.valueInCents ?? item.amount,
        currency,
        exchangeRate:
          currency === 'USD'
            ? null
            : {
                source: 'USER',
                value: item.expenseCurrencyFxRate,
                fromCurrency: currency,
                toCurrency: 'USD',
                date: item.incurredAt,
              },
      },
    };
  });
};

const expectStillDraft = async (draft: Expense) => {
  await draft.reload();
  expect(draft.status).to.equal(ExpenseStatus.DRAFT);
  expect(draft.data.draftKey).to.equal(DRAFT_KEY);
  expect(await draft.getActivities({ where: { type: activities.COLLECTIVE_EXPENSE_CREATED } })).to.have.length(0);
};

const expectSubmitted = async (draft: Expense) => {
  await draft.reload();
  expect(draft.status).to.equal(ExpenseStatus.PENDING);
  expect(draft.data.draftKey).to.be.undefined;
  expect(await draft.getActivities({ where: { type: activities.COLLECTIVE_EXPENSE_CREATED } })).to.have.length(1);
};

describe('server/graphql/v2/mutation/ExpenseMutations (editExpense on drafts)', () => {
  before(async () => {
    await resetTestDB();
  });

  describe('routing', () => {
    it('keeps a draft as a draft when its author edits it (not the invited payee)', async () => {
      const { author, draft } = await createDraft();
      const result = await editDescription(draft, author);

      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.status).to.equal('DRAFT');
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Updated draft service');
    });

    it('keeps a draft as a draft when its author edits it with isDraftEdit (not the invited payee)', async () => {
      const { author, draft } = await createDraft();
      const result = await editDescription(draft, author, { isDraftEdit: true });

      expect(result.errors).to.not.exist;
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Updated draft service');
    });

    it('keeps a draft as a draft when its author is also the invited payee and passes isDraftEdit', async () => {
      const author = await fakeUser();
      const { draft } = await createDraft({ payee: author.collective.minimal });
      await draft.update({ UserId: author.id, FromCollectiveId: author.CollectiveId });
      const result = await graphqlQueryV2(
        editExpenseMutation,
        {
          expense: { ...submitInput(draft, author.CollectiveId), description: 'Updated draft service' },
          isDraftEdit: true,
        },
        author,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.status).to.equal('DRAFT');
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Updated draft service');
      expect(draft.data.payee).to.deep.include({ id: author.CollectiveId });
    });

    it('submits a draft when its author is also the invited payee and does not pass isDraftEdit', async () => {
      const author = await fakeUser();
      const { draft } = await createDraft({ payee: author.collective.minimal });
      await draft.update({ UserId: author.id, FromCollectiveId: author.CollectiveId });
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, author.CollectiveId) },
        author,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.status).to.equal('PENDING');
      await expectSubmitted(draft);
    });

    it('submits a draft when the invitee edits it without isDraftEdit', async () => {
      const { invitee, draft } = await createDraft();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, invitee.CollectiveId) },
        invitee,
      );

      expect(result.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.FromCollectiveId).to.equal(invitee.CollectiveId);
      expect(draft.UserId).to.equal(invitee.id);
    });

    it('does not submit a draft when the invitee edits it with isDraftEdit', async () => {
      const { invitee, draft } = await createDraft();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, invitee.CollectiveId), isDraftEdit: true },
        invitee,
      );

      expect(result.errors?.[0].message).to.equal(DRAFT_EDIT_NOT_AUTHOR_ERROR);
      await expectStillDraft(draft);
      expect(draft.FromCollectiveId).to.not.equal(invitee.CollectiveId);
      expect(draft.PayoutMethodId).to.be.null;
    });

    for (const field of ['payee', 'payoutMethod', 'payeeLocation'] as const) {
      it(`refuses ${field} from the invitee with isDraftEdit, even if they can edit the expense`, async () => {
        const invitee = await fakeUser();
        const { draft } = await createDraft({ payee: invitee.collective.minimal, collectiveAdmins: [invitee] });
        const values = {
          ...submitInput(draft, invitee.CollectiveId),
          payeeLocation: { address: 'Somewhere', country: 'BE' },
        };
        const result = await graphqlQueryV2(
          editExpenseMutation,
          { expense: { id: values.id, [field]: values[field] }, isDraftEdit: true },
          invitee,
        );

        expect(result.errors?.[0].message).to.equal(DRAFT_EDIT_NOT_AUTHOR_ERROR);
        await expectStillDraft(draft);
      });
    }

    it('keeps a draft as a draft when an invitee who is also a collective admin edits other fields with isDraftEdit', async () => {
      const invitee = await fakeUser();
      const { draft } = await createDraft({ payee: invitee.collective.minimal, collectiveAdmins: [invitee] });
      const result = await editDescription(draft, invitee, { isDraftEdit: true });

      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.status).to.equal('DRAFT');
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Updated draft service');
      expect(draft.amount).to.equal(3600);
      expectDraftItems(draft, INITIAL_DRAFT_ITEMS);
    });

    it('lets an invitee who is also a collective admin edit only the tags or accounting category of a draft', async () => {
      const invitee = await fakeUser();
      const { draft, host } = await createDraft({ payee: invitee.collective.minimal, collectiveAdmins: [invitee] });
      await fakePlatformSubscription({
        CollectiveId: host.id,
        plan: { features: { [FEATURE.CHART_OF_ACCOUNTS]: true } },
      });
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
      const expenseId = idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE);
      const accountingCategory = { id: idEncode(category.id, 'accounting-category') };
      for (const expense of [
        { id: expenseId, tags: ['draft-tag'] },
        { id: expenseId, accountingCategory },
      ]) {
        const result = await graphqlQueryV2(editExpenseMutation, { expense, isDraftEdit: true }, invitee);
        expect(result.errors).to.not.exist;
      }

      await expectStillDraft(draft);
      expect(draft.tags).to.deep.equal(['draft-tag']);
      expect(draft.AccountingCategoryId).to.equal(category.id);
      expectDraftItems(draft, INITIAL_DRAFT_ITEMS);
    });

    it('submits a draft when a logged-out user has the draft key', async () => {
      const email = randEmail();
      const { draft } = await createDraft({ payee: { email, name: 'Invited payee' } });
      const result = await graphqlQueryV2(
        editExpenseMutation,
        {
          expense: {
            id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE),
            payee: { email, name: 'Invited payee' },
            payoutMethod: { type: 'OTHER', data: { content: 'Send it to my bank', currency: 'USD' } },
          },
          draftKey: DRAFT_KEY,
        },
        null,
      );

      expect(result.errors).to.not.exist;
      await expectSubmitted(draft);
      const payeeUser = await User.findOne({ where: { email } });
      expect(draft.UserId).to.equal(payeeUser!.id);
    });

    it('does not submit a draft when a logged-out user has the draft key and passes isDraftEdit', async () => {
      const { draft } = await createDraft();
      const result = await editDescription(draft, null, { isDraftEdit: true, draftKey: DRAFT_KEY });

      expect(result.errors?.[0].message).to.equal('You need to be logged in to edit an expense');
      await expectStillDraft(draft);
    });

    it('keeps a recurring draft as a draft when its author passes isDraftEdit', async () => {
      const author = await fakeUser();
      const recurringExpense = await fakeRecurringExpense({ FromCollectiveId: author.CollectiveId });
      const { draft } = await createDraft({
        payee: author.collective.minimal,
        RecurringExpenseId: recurringExpense.id,
      });
      await draft.update({ UserId: author.id, FromCollectiveId: author.CollectiveId });
      const result = await editDescription(draft, author, { isDraftEdit: true });

      expect(result.errors).to.not.exist;
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Updated draft service');
    });

    it('submits a recurring draft when its author does not pass isDraftEdit', async () => {
      const author = await fakeUser();
      const recurringExpense = await fakeRecurringExpense({ FromCollectiveId: author.CollectiveId });
      const { draft } = await createDraft({
        payee: author.collective.minimal,
        RecurringExpenseId: recurringExpense.id,
      });
      await draft.update({ UserId: author.id, FromCollectiveId: author.CollectiveId });
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, author.CollectiveId) },
        author,
      );

      expect(result.errors).to.not.exist;
      await expectSubmitted(draft);
    });

    it('keeps a draft as a draft when an admin of the collective and its host edits its items', async () => {
      const { hostAdmin, draft } = await createDraft({ onHost: true });
      const result = await graphqlQueryV2(
        editExpenseMutation,
        {
          expense: {
            id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE),
            items: [
              {
                description: 'Fixed by the host',
                incurredAt: '2025-01-01T00:00:00Z',
                amountV2: { valueInCents: 4200, currency: 'USD' },
              },
            ],
          },
          isDraftEdit: true,
        },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.status).to.equal('DRAFT');
      await expectStillDraft(draft);
      expect(draft.amount).to.equal(4200);
      const items = await draft.getItems();
      expect(items).to.have.length(1);
      expect(items[0].amount).to.equal(4200);
      expectDraftItems(draft, [{ description: 'Fixed by the host', amount: 4200, currency: 'USD' }]);
      expect(draft.data.items[0]).to.not.have.property('id'); // `Expense.draft` exposes it, clients send it back
    });

    it('keeps the items of a draft in data.items when an admin of the collective and its host edits its title', async () => {
      const { hostAdmin, invitee, draft } = await createDraft({ onHost: true });
      const result = await editDescription(draft, hostAdmin, { isDraftEdit: true });

      expect(result.errors).to.not.exist;
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Updated draft service');
      expect(draft.amount).to.equal(3600);
      expectDraftItems(draft, INITIAL_DRAFT_ITEMS);

      // The invitee can still submit it, with the same items
      const submitResult = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, invitee.CollectiveId) },
        invitee,
      );
      expect(submitResult.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.amount).to.equal(3600);
      const items = await draft.getItems({ order: [['order', 'ASC']] });
      expect(items).to.have.length(2);
      expect(items[1]).to.deep.include({ amount: 1000, currency: 'EUR', expenseCurrencyFxRate: 1.1 });
    });

    it('lets the invitee submit the items read from a draft edited by an admin of the collective and its host', async () => {
      const { hostAdmin, invitee, draft } = await createDraft({ onHost: true });
      expect((await editDescription(draft, hostAdmin, { isDraftEdit: true })).errors).to.not.exist;

      const items = await getDraftItemsInputLikeTheWebsite(draft, invitee);
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { ...submitInput(draft, invitee.CollectiveId), items } },
        invitee,
      );

      expect(result.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.amount).to.equal(3600);
      const rows = await draft.getItems({ order: [['order', 'ASC']] });
      expect(rows.map(item => item.description)).to.deep.equal(['Service in USD', 'Service in EUR']);
      expect(rows[1]).to.deep.include({ amount: 1000, currency: 'EUR', expenseCurrencyFxRate: 1.1 });
    });

    it('lets the author save the items read from a draft edited by an admin of the collective and its host', async () => {
      const { hostAdmin, author, invitee, draft } = await createDraft({ onHost: true });
      expect((await editDescription(draft, hostAdmin, { isDraftEdit: true })).errors).to.not.exist;

      const items = await getDraftItemsInputLikeTheWebsite(draft, author);
      items[0].amountV2.valueInCents = 3000;
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE), items }, isDraftEdit: true },
        author,
      );

      expect(result.errors).to.not.exist;
      await expectStillDraft(draft);
      expect(draft.amount).to.equal(4100);
      expectDraftItems(draft, [{ ...INITIAL_DRAFT_ITEMS[0], amount: 3000 }, INITIAL_DRAFT_ITEMS[1]]);

      // Then the invitee submits it as the website does, with the items read from the draft
      const submitResult = await graphqlQueryV2(
        editExpenseMutation,
        {
          expense: {
            ...submitInput(draft, invitee.CollectiveId),
            items: await getDraftItemsInputLikeTheWebsite(draft, invitee),
          },
        },
        invitee,
      );
      expect(submitResult.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.amount).to.equal(4100);
      expect(await draft.getItems()).to.have.length(2);
    });

    it('refuses a currency change without items from an admin of the collective and its host', async () => {
      const { hostAdmin, draft } = await createDraft({ onHost: true });
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE), currency: 'EUR' }, isDraftEdit: true },
        hostAdmin,
      );

      expect(result.errors?.[0].message).to.equal(DRAFT_CURRENCY_CHANGE_WITHOUT_ITEMS_MESSAGE);
      await expectStillDraft(draft);
      expect(draft.currency).to.equal('USD');
      expectDraftItems(draft, INITIAL_DRAFT_ITEMS);
    });

    for (const isDraftEdit of [true, false]) {
      it(`requires to be an admin of the payee to add a payout method, with isDraftEdit: ${isDraftEdit}`, async () => {
        const { hostAdmin, author, draft } = await createDraft();
        const result = await graphqlQueryV2(
          editExpenseMutation,
          {
            expense: {
              id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE),
              payoutMethod: { type: 'OTHER', data: { content: 'Set by the host', currency: 'USD' } },
            },
            isDraftEdit,
          },
          hostAdmin,
        );

        expect(result.errors?.[0].message).to.equal("You don't have permission to add a payout method to this account");
        await expectStillDraft(draft);
        expect(draft.PayoutMethodId).to.be.null;
        expect(await PayoutMethod.count({ where: { CollectiveId: author.CollectiveId } })).to.equal(0);
      });
    }

    it('does not submit a draft for the invitee with a payout method of its author', async () => {
      const { author, invitee, draft } = await createDraft();
      const authorPayoutMethod = await fakePayoutMethod({ CollectiveId: author.CollectiveId });
      await draft.update({ PayoutMethodId: authorPayoutMethod.id });

      const submitResult = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: invitee.CollectiveId } } },
        invitee,
      );
      expect(submitResult.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.FromCollectiveId).to.equal(invitee.CollectiveId);
      expect(draft.PayoutMethodId).to.be.null;
    });

    it("keeps a payout method of the new payee's host when the invitee submits without one", async () => {
      const payeeHost = await fakeActiveHost();
      const payeeAdmin = await fakeUser();
      const payee = await fakeCollective({ HostCollectiveId: payeeHost.id, approvedAt: new Date(), admin: payeeAdmin });
      const { draft } = await createDraft({ payee: payee.minimal });
      const hostPayoutMethod = await fakePayoutMethod({
        CollectiveId: payeeHost.id,
        type: PayoutMethodTypes.BANK_ACCOUNT,
      });
      await draft.update({ PayoutMethodId: hostPayoutMethod.id });

      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE), payee: { legacyId: payee.id } } },
        payeeAdmin,
      );
      expect(result.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.FromCollectiveId).to.equal(payee.id);
      expect(draft.PayoutMethodId).to.equal(hostPayoutMethod.id);
    });

    it('keeps a receipt draft whose items have no file when an admin of the collective and its host edits its title', async () => {
      const { hostAdmin, invitee, draft } = await createDraft({ onHost: true });
      await draft.update({ type: ExpenseType.RECEIPT });
      const result = await editDescription(draft, hostAdmin, { isDraftEdit: true });

      expect(result.errors).to.not.exist;
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Updated draft service');
      expectDraftItems(draft, INITIAL_DRAFT_ITEMS);

      // The files are still required to submit it
      const submitResult = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, invitee.CollectiveId) },
        invitee,
      );
      expect(submitResult.errors?.[0].message).to.equal('Some items are missing a file');
      await expectStillDraft(draft);

      // Also when submitting the same item rows, unchanged
      const rows = await draft.getItems({ order: [['order', 'ASC']] });
      const items = rows.map(row => ({
        id: row.publicId,
        description: row.description,
        incurredAt: row.incurredAt,
        url: null,
        amountV2: {
          valueInCents: row.amount,
          currency: row.currency,
          exchangeRate:
            row.currency === 'USD'
              ? null
              : {
                  source: 'USER',
                  value: row.expenseCurrencyFxRate,
                  fromCurrency: row.currency,
                  toCurrency: 'USD',
                  date: row.incurredAt,
                },
        },
      }));
      const unchangedSubmitResult = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { ...submitInput(draft, invitee.CollectiveId), items } },
        invitee,
      );
      expect(unchangedSubmitResult.errors?.[0].message).to.equal('Some items are missing a file');
      await expectStillDraft(draft);
      expect(await draft.getItems()).to.have.length(2);
    });

    it('keeps a draft as a draft when the invitee edits fields the regular permissions allow with isDraftEdit', async () => {
      const { invitee, draft } = await createDraft();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        {
          expense: {
            id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE),
            privateMessage: 'A note from the invitee',
            invoiceInfo: 'VAT number 123',
          },
          isDraftEdit: true,
        },
        invitee,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.status).to.equal('DRAFT');
      await expectStillDraft(draft);
      expect(draft.privateMessage).to.equal('A note from the invitee');
      expect(draft.invoiceInfo).to.equal('VAT number 123');
      expect(draft.FromCollectiveId).to.not.equal(invitee.CollectiveId);
      expect(draft.amount).to.equal(3600);
      expectDraftItems(draft, INITIAL_DRAFT_ITEMS);
    });

    it('does not let a collective admin (not author, not host admin) edit a draft', async () => {
      const { collectiveAdmin, draft } = await createDraft();
      const result = await editDescription(draft, collectiveAdmin, { isDraftEdit: true });

      expect(result.errors?.[0].message).to.equal("You don't have permission to edit this expense");
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Draft service');
    });
  });

  describe('submitting with missing fields', () => {
    it('returns a validation error when the payee is missing', async () => {
      const { invitee, draft } = await createDraft();
      const result = await editDescription(draft, invitee);

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('A payee is required to submit this draft expense');
      expect(result.errors![0].extensions!.code).to.equal('ValidationFailed');
      await expectStillDraft(draft);
    });

    it('keeps the items, amount, currency and FX rates of the draft when items are missing', async () => {
      const { invitee, draft } = await createDraft();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, invitee.CollectiveId) },
        invitee,
      );

      expect(result.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.amount).to.equal(3600);
      expect(draft.currency).to.equal('USD');
      const items = await draft.getItems({ order: [['order', 'ASC']] });
      expect(items.map(item => item.description)).to.deep.equal(['Service in USD', 'Service in EUR']);
      expect(items[0]).to.deep.include({ amount: 2500, currency: 'USD', expenseCurrencyFxRate: 1 });
      expect(items[1]).to.deep.include({
        amount: 1000,
        currency: 'EUR',
        expenseCurrencyFxRate: 1.1,
        expenseCurrencyFxRateSource: 'USER',
      });
    });

    it('keeps the payee location of the draft when payeeLocation is missing', async () => {
      const { invitee, draft } = await createDraft();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, invitee.CollectiveId) },
        invitee,
      );

      expect(result.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.payeeLocation).to.deep.equal(PAYEE_LOCATION);
      expect(draft.data.payeeLocation).to.deep.equal(PAYEE_LOCATION);
    });

    it('uses the saved location of the payee when payeeLocation is missing', async () => {
      const { invitee, draft } = await createDraft();
      const inviteeLocation = { address: '1 Payee Avenue', country: 'BE', structured: { address1: '1 Payee Avenue' } };
      await invitee.collective.setLocation(inviteeLocation);
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: submitInput(draft, invitee.CollectiveId) },
        invitee,
      );

      expect(result.errors).to.not.exist;
      await expectSubmitted(draft);
      expect(draft.payeeLocation).to.deep.equal(inviteeLocation);
    });

    it('returns a validation error when changing the currency without items', async () => {
      const { invitee, draft } = await createDraft();
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { ...submitInput(draft, invitee.CollectiveId), currency: 'EUR' } },
        invitee,
      );

      expect(result.errors?.[0].message).to.equal(DRAFT_CURRENCY_CHANGE_WITHOUT_ITEMS_MESSAGE);
      await expectStillDraft(draft);
      expect(draft.currency).to.equal('USD');
    });
  });

  describe('locked amount', () => {
    const createDraftWithLockedAmount = async () => {
      const result = await createDraft();
      await result.draft.update({
        data: { ...result.draft.data, lockedFields: [ExpenseLockableFields.AMOUNT] },
      });
      return result;
    };

    it('refuses an author save that changes the total of a draft with a locked amount', async () => {
      const { author, draft } = await createDraftWithLockedAmount();
      const items = [{ description: 'More expensive', amountV2: { valueInCents: 9900, currency: 'USD' } }];
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE), items }, isDraftEdit: true },
        author,
      );

      expect(result.errors?.[0].message).to.equal('Amount cannot be edited');
      await expectStillDraft(draft);
      expect(draft.amount).to.equal(3600);
      expectDraftItems(draft, INITIAL_DRAFT_ITEMS);
    });

    it('lets the author save other fields and items with the same total on a draft with a locked amount', async () => {
      const { author, draft } = await createDraftWithLockedAmount();
      expect((await editDescription(draft, author, { isDraftEdit: true })).errors).to.not.exist;

      const items = [{ description: 'Same total', amountV2: { valueInCents: 3600, currency: 'USD' } }];
      const result = await graphqlQueryV2(
        editExpenseMutation,
        { expense: { id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE), items }, isDraftEdit: true },
        author,
      );

      expect(result.errors).to.not.exist;
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Updated draft service');
      expect(draft.amount).to.equal(3600);
      expectDraftItems(draft, [{ description: 'Same total', amount: 3600, currency: 'USD' }]);
    });
  });
});
