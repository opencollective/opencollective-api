import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import { activities } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import ExpenseStatus from '../../../../../server/constants/expense-status';
import ExpenseType from '../../../../../server/constants/expense-type';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import emailLib from '../../../../../server/lib/email';
import { Collective, Expense, PayoutMethod, User } from '../../../../../server/models';
import { PayoutMethodTypes } from '../../../../../server/models/PayoutMethod';
import {
  fakeActiveHost,
  fakeCollective,
  fakePayoutMethod,
  fakeUser,
  fakeVendor,
  randEmail,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const createExpenseMutation = gql`
  mutation CreateExpense($expense: ExpenseCreateInput!, $account: AccountReferenceInput!) {
    createExpense(expense: $expense, account: $account) {
      id
      legacyId
      status
      payee {
        legacyId
      }
      payoutMethod {
        id
      }
    }
  }
`;

const draftExpenseAndInviteUserMutation = gql`
  mutation DraftExpenseAndInviteUser($expense: ExpenseInviteDraftInput!, $account: AccountReferenceInput!) {
    draftExpenseAndInviteUser(expense: $expense, account: $account, skipInvite: true) {
      id
      legacyId
      status
    }
  }
`;

const editExpenseMutation = gql`
  mutation EditExpense($expense: ExpenseUpdateInput!, $draftKey: String, $isDraftEdit: Boolean) {
    editExpense(expense: $expense, draftKey: $draftKey, isDraftEdit: $isDraftEdit) {
      id
      status
      description
      payee {
        legacyId
      }
    }
  }
`;

const NOT_PAYEE_ADMIN_MESSAGE =
  'You must be an admin of the account (or of its fiscal host) to submit an expense in its name';

const items = [{ description: 'Grant', amount: 100e2 }];

/**
 * A cross-host grant: `grantCollective` (on `grantHost`) pays `payeeCollective`, which is hosted by `payeeHost`.
 * `payeeHostAdmin` is only an admin of `payeeHost`.
 */
const setupCrossHostGrant = async ({ approved = true }: { approved?: boolean } = {}) => {
  const payeeHostAdmin = await fakeUser();
  const payeeCollectiveAdmin = await fakeUser();
  const grantHost = await fakeActiveHost({ currency: 'USD' });
  const grantCollective = await fakeCollective({ HostCollectiveId: grantHost.id, currency: 'USD' });
  const payeeHost = await fakeActiveHost({ currency: 'USD', admin: payeeHostAdmin });
  const payeeCollective = await fakeCollective({
    HostCollectiveId: payeeHost.id,
    currency: 'USD',
    admin: payeeCollectiveAdmin,
    // A pending host application sets `HostCollectiveId` without `approvedAt`
    approvedAt: approved ? new Date() : (null as unknown as Date),
    isActive: approved,
  });
  const payeeHostPayoutMethod = await fakePayoutMethod({
    CollectiveId: payeeHost.id,
    type: PayoutMethodTypes.PAYPAL,
    data: { email: randEmail(), currency: 'USD' },
  });

  return {
    payeeHostAdmin,
    payeeCollectiveAdmin,
    grantHost,
    grantCollective,
    payeeHost,
    payeeCollective,
    payeeHostPayoutMethod,
  };
};

const createExpense = (user: User, collective: Collective, payee: Collective, payoutMethod: PayoutMethod) =>
  graphqlQueryV2(
    createExpenseMutation,
    {
      account: { legacyId: collective.id },
      expense: {
        description: 'Cross-host grant',
        type: 'INVOICE',
        payee: { legacyId: payee.id },
        payoutMethod: { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
        payeeLocation: { address: '123 Grant street', country: 'BE' },
        items,
      },
    },
    user,
  );

/** Creates a draft invite through the API, as the website does */
const createDraftInvite = async (author: User, collective: Collective, payee: Collective): Promise<Expense> => {
  const result = await graphqlQueryV2(
    draftExpenseAndInviteUserMutation,
    {
      account: { legacyId: collective.id },
      expense: {
        description: 'Cross-host grant',
        type: 'INVOICE',
        payee: { legacyId: payee.id },
        payeeLocation: { address: '123 Grant street', country: 'BE' },
        currency: 'USD',
        items: [{ ...items[0], incurredAt: '2026-12-01' }],
      },
    },
    author,
  );
  result.errors && console.error(result.errors);
  expect(result.errors).to.not.exist;
  return Expense.findByPk(result.data.draftExpenseAndInviteUser.legacyId);
};

const submitDraft = (
  user: User,
  draft: Expense,
  payee: Collective,
  payoutMethod: PayoutMethod,
  { draftKey, isDraftEdit }: { draftKey?: string; isDraftEdit?: boolean } = {},
) =>
  graphqlQueryV2(
    editExpenseMutation,
    {
      expense: {
        id: idEncode(draft.id, IDENTIFIER_TYPES.EXPENSE),
        description: 'Submitted cross-host grant',
        payee: { legacyId: payee.id },
        payoutMethod: { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
      },
      draftKey,
      isDraftEdit,
    },
    user,
  );

const expectSubmitted = async (draft: Expense, { payee, payoutMethod, submitter }) => {
  await draft.reload();
  expect(draft.status).to.equal(ExpenseStatus.PENDING);
  expect(draft.FromCollectiveId).to.equal(payee.id);
  expect(draft.PayoutMethodId).to.equal(payoutMethod.id);
  expect(draft.UserId).to.equal(submitter.id);
  expect(draft.data.draftKey).to.be.undefined;
  expect(await draft.getActivities({ where: { type: activities.COLLECTIVE_EXPENSE_CREATED } })).to.have.length(1);
};

const expectStillDraft = async (draft: Expense) => {
  const draftKey = draft.data.draftKey;
  await draft.reload();
  expect(draft.status).to.equal(ExpenseStatus.DRAFT);
  expect(draft.data.draftKey).to.equal(draftKey);
  expect(await draft.getActivities({ where: { type: activities.COLLECTIVE_EXPENSE_CREATED } })).to.have.length(0);
};

describe('server/graphql/v2/mutation/ExpenseMutations (host admins submitting for their hosted collectives)', () => {
  let sandbox;

  before(async () => {
    await resetTestDB();
    sandbox = createSandbox();
    sandbox.stub(emailLib, 'sendMessage').resolves();
  });

  after(() => sandbox.restore());

  describe('createExpense', () => {
    it('lets a host admin submit an expense in the name of a hosted collective', async () => {
      const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const result = await createExpense(payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod);

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.createExpense.status).to.equal(ExpenseStatus.PENDING);
      expect(result.data.createExpense.payee.legacyId).to.equal(payeeCollective.id);
      const expense = await Expense.findByPk(result.data.createExpense.legacyId);
      expect(expense.PayoutMethodId).to.equal(payeeHostPayoutMethod.id);
      expect(expense.UserId).to.equal(payeeHostAdmin.id);
    });

    it('still requires a payout method of the payee host for a cross-host expense', async () => {
      const { payeeHostAdmin, grantCollective, payeeCollective } = await setupCrossHostGrant();
      const ownPayoutMethod = await fakePayoutMethod({
        CollectiveId: payeeHostAdmin.CollectiveId,
        type: PayoutMethodTypes.PAYPAL,
        data: { email: randEmail(), currency: 'USD' },
      });
      const result = await createExpense(payeeHostAdmin, grantCollective, payeeCollective, ownPayoutMethod);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('This payout method cannot be used for this collective');
    });

    it('does not let a host admin submit for a collective that only applied to the host', async () => {
      const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant({
        approved: false,
      });
      const result = await createExpense(payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal(NOT_PAYEE_ADMIN_MESSAGE);
      expect(await Expense.count({ where: { FromCollectiveId: payeeCollective.id } })).to.equal(0);
    });

    it('does not let a host admin submit for a collective of another host', async () => {
      const { payeeHostAdmin, grantCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const otherCollective = await fakeCollective({ HostCollectiveId: (await fakeActiveHost()).id });
      const result = await createExpense(payeeHostAdmin, grantCollective, otherCollective, payeeHostPayoutMethod);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal(NOT_PAYEE_ADMIN_MESSAGE);
    });

    it('does not let a host admin submit in the name of a user', async () => {
      const { payeeHostAdmin, grantCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const user = await fakeUser();
      const result = await createExpense(payeeHostAdmin, grantCollective, user.collective, payeeHostPayoutMethod);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal(NOT_PAYEE_ADMIN_MESSAGE);
    });

    it('does not let a host admin submit in the name of its vendor to a collective of another host', async () => {
      const { payeeHostAdmin, grantCollective, payeeHost, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const vendor = await fakeVendor({ ParentCollectiveId: payeeHost.id });
      const result = await createExpense(payeeHostAdmin, grantCollective, vendor, payeeHostPayoutMethod);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Vendor must belong to the same Fiscal Host as the Collective');
    });
  });

  describe('completing a draft invite', () => {
    it('lets a host admin submit a draft they created for a hosted collective', async () => {
      const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const draft = await createDraftInvite(payeeHostAdmin, grantCollective, payeeCollective);

      const result = await submitDraft(payeeHostAdmin, draft, payeeCollective, payeeHostPayoutMethod);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.description).to.equal('Submitted cross-host grant');
      await expectSubmitted(draft, {
        payee: payeeCollective,
        payoutMethod: payeeHostPayoutMethod,
        submitter: payeeHostAdmin,
      });
    });

    it('never submits the draft of a host admin author with isDraftEdit', async () => {
      const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const draft = await createDraftInvite(payeeHostAdmin, grantCollective, payeeCollective);

      const result = await submitDraft(payeeHostAdmin, draft, payeeCollective, payeeHostPayoutMethod, {
        isDraftEdit: true,
      });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await expectStillDraft(draft);
      expect(draft.description).to.equal('Submitted cross-host grant');
    });

    it('lets a host admin who is not the author submit the draft without the draft key', async () => {
      const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const draft = await createDraftInvite(await fakeUser(), grantCollective, payeeCollective);

      const result = await submitDraft(payeeHostAdmin, draft, payeeCollective, payeeHostPayoutMethod);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await expectSubmitted(draft, {
        payee: payeeCollective,
        payoutMethod: payeeHostPayoutMethod,
        submitter: payeeHostAdmin,
      });
    });

    it('lets a host admin who is not the author submit the draft with the draft key', async () => {
      const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const draft = await createDraftInvite(await fakeUser(), grantCollective, payeeCollective);

      const result = await submitDraft(payeeHostAdmin, draft, payeeCollective, payeeHostPayoutMethod, {
        draftKey: draft.data.draftKey as string,
      });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await expectSubmitted(draft, {
        payee: payeeCollective,
        payoutMethod: payeeHostPayoutMethod,
        submitter: payeeHostAdmin,
      });
    });

    describe('when the payee only applied to the host', () => {
      it('does not let the host admin submit the draft without the draft key', async () => {
        const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant({
          approved: false,
        });
        const draft = await createDraftInvite(await fakeUser(), grantCollective, payeeCollective);

        const result = await submitDraft(payeeHostAdmin, draft, payeeCollective, payeeHostPayoutMethod);
        expect(result.errors).to.exist;
        await expectStillDraft(draft);
      });

      it('does not let the host admin submit the draft with the draft key', async () => {
        const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant({
          approved: false,
        });
        const draft = await createDraftInvite(await fakeUser(), grantCollective, payeeCollective);

        const result = await submitDraft(payeeHostAdmin, draft, payeeCollective, payeeHostPayoutMethod, {
          draftKey: draft.data.draftKey as string,
        });
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.equal(
          'User needs to be an admin of the payee (or its fiscal host) to submit an expense on their behalf',
        );
        await expectStillDraft(draft);
      });

      it('only saves the draft of a host admin author', async () => {
        const { payeeHostAdmin, grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant({
          approved: false,
        });
        const draft = await createDraftInvite(payeeHostAdmin, grantCollective, payeeCollective);

        await submitDraft(payeeHostAdmin, draft, payeeCollective, payeeHostPayoutMethod);
        await expectStillDraft(draft);
      });
    });

    it('does not let an admin of another host submit the draft', async () => {
      const { grantCollective, payeeCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const otherHostAdmin = await fakeUser();
      await fakeActiveHost({ admin: otherHostAdmin });
      const draft = await createDraftInvite(await fakeUser(), grantCollective, payeeCollective);

      const result = await submitDraft(otherHostAdmin, draft, payeeCollective, payeeHostPayoutMethod);
      expect(result.errors).to.exist;
      await expectStillDraft(draft);
    });

    it('does not let a host admin submit a draft for its vendor to a collective of another host', async () => {
      const { payeeHostAdmin, grantCollective, payeeHost, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const vendor = await fakeVendor({ ParentCollectiveId: payeeHost.id });
      const draft = await Expense.create({
        UserId: (await fakeUser()).id,
        lastEditedById: payeeHostAdmin.id,
        CollectiveId: grantCollective.id,
        FromCollectiveId: (await fakeUser()).CollectiveId,
        status: ExpenseStatus.DRAFT,
        type: ExpenseType.INVOICE,
        currency: 'USD',
        amount: 100e2,
        description: 'Cross-host grant',
        incurredAt: new Date(),
        data: { draftKey: 'vendor-draft-key', payee: { id: vendor.id, slug: vendor.slug } },
      });

      const result = await submitDraft(payeeHostAdmin, draft, vendor, payeeHostPayoutMethod, {
        draftKey: 'vendor-draft-key',
      });
      expect(result.errors).to.exist;
      await expectStillDraft(draft);
    });

    it('does not let a host admin submit a draft invite sent to a user', async () => {
      const { payeeHostAdmin, grantCollective, payeeHostPayoutMethod } = await setupCrossHostGrant();
      const invitee = await fakeUser();
      expect(invitee.collective.type).to.equal(CollectiveType.USER);
      const draft = await createDraftInvite(await fakeUser(), grantCollective, invitee.collective);

      const result = await submitDraft(payeeHostAdmin, draft, invitee.collective, payeeHostPayoutMethod);
      expect(result.errors).to.exist;
      await expectStillDraft(draft);
    });
  });
});
