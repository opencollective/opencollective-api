import { expect } from 'chai';

import { activities } from '../../../../../server/constants';
import ExpenseStatus from '../../../../../server/constants/expense-status';
import ExpenseType from '../../../../../server/constants/expense-type';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import { Expense, User } from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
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

const DRAFT_KEY = 'draft-routing-key';
const DRAFT_EDIT_NOT_AUTHOR_ERROR =
  'Only the author of a draft expense can save changes without submitting it. Use `isDraftEdit: false` to submit it.';
const PAYEE_LOCATION = { address: '123 Draft Street', country: 'FR', structured: { address1: '123 Draft Street' } };

/**
 * A draft as `draftExpenseAndInviteUser` creates it: items only in `data.items` (no item rows),
 * with a EUR item on a USD expense to make sure the currency and FX rate are kept.
 */
const createDraft = async ({
  payee,
  RecurringExpenseId,
  onHost = false,
}: {
  payee?: Record<string, unknown>;
  RecurringExpenseId?: number;
  /** Creates the draft on the host itself, so its admins are also admins of the collective */
  onHost?: boolean;
} = {}) => {
  const author = await fakeUser();
  const invitee = await fakeUser();
  const hostAdmin = await fakeUser();
  const collectiveAdmin = await fakeUser();
  const host = await fakeActiveHost({ admin: hostAdmin, currency: 'USD' });
  const collective = onHost
    ? host
    : await fakeCollective({ HostCollectiveId: host.id, currency: 'USD', admin: collectiveAdmin });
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

      expect(result.errors?.[0].message).to.equal(DRAFT_EDIT_NOT_AUTHOR_ERROR);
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
  });
});
