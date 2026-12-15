import { expect } from 'chai';
import gql from 'fake-tag';
import httpMocks from 'node-mocks-http';
import { createSandbox } from 'sinon';

import { expenseStatus } from '../../../../../server/constants';
import ExpenseTypes from '../../../../../server/constants/expense-type';
import * as FilesController from '../../../../../server/controllers/files';
import { generateLoaders } from '../../../../../server/graphql/loaders';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import * as awsS3 from '../../../../../server/lib/awsS3';
import models, { Collective, Expense, UploadedFile, User } from '../../../../../server/models';
import { randEmail } from '../../../../stores';
import { fakeCollective, fakeExpense, fakeUploadedFile, fakeUser, randStr } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const SHARED_INVOICE_FILE_ERROR =
  'This invoice file is already used by another expense. Please upload the invoice again.';

const createExpenseMutation = gql`
  mutation CreateExpense($expense: ExpenseCreateInput!, $account: AccountReferenceInput!) {
    createExpense(expense: $expense, account: $account) {
      id
    }
  }
`;

const editExpenseMutation = gql`
  mutation EditExpense($expense: ExpenseUpdateInput!) {
    editExpense(expense: $expense) {
      id
      description
    }
  }
`;

const deleteExpenseMutation = gql`
  mutation DeleteExpense($expense: ExpenseReferenceInput!) {
    deleteExpense(expense: $expense) {
      id
    }
  }
`;

const expenseQuery = gql`
  query Expense($expense: ExpenseReferenceInput!) {
    expense(expense: $expense) {
      invoiceFile {
        publicId
      }
    }
  }
`;

const fakeInvoiceFile = (uploader: User) =>
  fakeUploadedFile({ kind: 'EXPENSE_INVOICE', fileType: 'application/pdf', CreatedByUserId: uploader.id });

const fakeInvoice = (values: Record<string, unknown>) =>
  fakeExpense({ type: ExpenseTypes.INVOICE, status: expenseStatus.PENDING, ...values });

const expenseReference = (expense: Expense) => ({ id: idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE) });

const createInvoice = (submitter: User, account: Collective, invoiceFile: UploadedFile) =>
  graphqlQueryV2(
    createExpenseMutation,
    {
      account: { legacyId: account.id },
      expense: {
        type: ExpenseTypes.INVOICE,
        description: 'Consulting',
        payee: { legacyId: submitter.CollectiveId },
        payeeLocation: { address: '123 Potatoes street', country: 'BE' },
        payoutMethod: { type: 'PAYPAL', data: { email: randEmail(), currency: 'USD' } },
        items: [{ description: 'Consulting', amount: 4200 }],
        invoiceFile: { url: invoiceFile.url },
      },
    },
    submitter,
  );

const editInvoice = (submitter: User, expense: Expense, changes: Record<string, unknown>) =>
  graphqlQueryV2(editExpenseMutation, { expense: { ...expenseReference(expense), ...changes } }, submitter);

/** A draft that another user sent to `invitee`, with an invoice file provided with the invitation */
const fakeInvoiceDraft = async (invitee: User) => {
  const inviter = await fakeUser();
  const invitationInvoiceFile = await fakeInvoiceFile(inviter);
  return fakeInvoice({
    status: expenseStatus.DRAFT,
    UserId: inviter.id,
    data: {
      draftKey: randStr('draft-key-'),
      payee: invitee.collective!.minimal,
      invoiceFile: { url: invitationInvoiceFile.getDataValue('url') },
    },
  });
};

const submitDraft = (invitee: User, draft: Expense, changes: Record<string, unknown>) =>
  editInvoice(invitee, draft, {
    payee: { legacyId: invitee.CollectiveId },
    payoutMethod: { type: 'OTHER', data: { content: 'Send cash', currency: 'USD' } },
    ...changes,
  });

/** The HTTP status of `GET /api/files/:id` for this user */
const fetchFile = async (file: UploadedFile, user: User): Promise<number> => {
  await user.populateRoles({ force: true });
  const request = httpMocks.createRequest({
    method: 'GET',
    url: `/api/files/${file.publicId}`,
    params: { uploadedFileId: file.publicId },
  });
  request.remoteUser = user;
  request.loaders = generateLoaders({ remoteUser: user });
  const response = httpMocks.createResponse();
  await FilesController.getFile(request, response);
  return response.statusCode;
};

describe('server/graphql/v2/mutation/ExpenseMutations - invoice files', () => {
  const sandbox = createSandbox();

  before(async () => {
    await resetTestDB();
    sandbox.stub(awsS3, 'getSignedGetURL').resolves('https://signed.example.com/invoice.pdf');
  });

  after(() => sandbox.restore());

  describe('an invoice file that two expenses share (legacy data)', () => {
    /**
     * `expense` is pending, its submitter can edit and delete it; `otherExpense` is paid, in another collective. The
     * API refuses to link a file to a second expense, so the second link is made in the database.
     */
    const fakeSharedInvoiceFile = async () => {
      const submitter = await fakeUser();
      const otherSubmitter = await fakeUser();
      const otherCollectiveAdmin = await fakeUser();
      const otherCollective = await fakeCollective({ admin: otherCollectiveAdmin });
      const invoiceFile = await fakeInvoiceFile(otherSubmitter);
      const otherExpense = await fakeInvoice({
        status: expenseStatus.PAID,
        UserId: otherSubmitter.id,
        CollectiveId: otherCollective.id,
        InvoiceFileId: invoiceFile.id,
      });
      const expense = await fakeInvoice({ UserId: submitter.id, InvoiceFileId: invoiceFile.id });
      return { submitter, otherCollectiveAdmin, invoiceFile, expense, otherExpense };
    };

    it('stays available to the other expense when an expense that uses it is deleted', async () => {
      const { submitter, otherCollectiveAdmin, invoiceFile, expense, otherExpense } = await fakeSharedInvoiceFile();

      const result = await graphqlQueryV2(deleteExpenseMutation, { expense: expenseReference(expense) }, submitter);

      expect(result.errors).to.not.exist;
      await expense.reload({ paranoid: false });
      expect(expense.deletedAt).to.exist;
      expect(expense.InvoiceFileId).to.eq(invoiceFile.id);
      expect((await invoiceFile.reload({ paranoid: false })).deletedAt).to.be.null;
      expect((await otherExpense.reload()).InvoiceFileId).to.eq(invoiceFile.id);
      expect(await fetchFile(invoiceFile, otherCollectiveAdmin)).to.eq(307);
      expect(await fetchFile(invoiceFile, await fakeUser())).to.eq(403);
    });

    it('stays available to the other expense when an expense that uses it gets a new invoice', async () => {
      const { submitter, otherCollectiveAdmin, invoiceFile, expense, otherExpense } = await fakeSharedInvoiceFile();
      const newInvoiceFile = await fakeInvoiceFile(submitter);

      const result = await editInvoice(submitter, expense, { invoiceFile: { url: newInvoiceFile.url } });

      expect(result.errors).to.not.exist;
      expect((await expense.reload()).InvoiceFileId).to.eq(newInvoiceFile.id);
      expect((await invoiceFile.reload({ paranoid: false })).deletedAt).to.be.null;
      expect((await otherExpense.reload()).InvoiceFileId).to.eq(invoiceFile.id);
      expect(await fetchFile(invoiceFile, otherCollectiveAdmin)).to.eq(307);
    });

    it('stays available to the other expense when an expense that uses it removes its invoice', async () => {
      const { submitter, otherCollectiveAdmin, invoiceFile, expense, otherExpense } = await fakeSharedInvoiceFile();

      const result = await editInvoice(submitter, expense, { invoiceFile: null });

      expect(result.errors).to.not.exist;
      expect((await expense.reload()).InvoiceFileId).to.be.null;
      expect((await invoiceFile.reload({ paranoid: false })).deletedAt).to.be.null;
      expect((await otherExpense.reload()).InvoiceFileId).to.eq(invoiceFile.id);
      expect(await fetchFile(invoiceFile, otherCollectiveAdmin)).to.eq(307);
    });

    it('can still be saved again as the invoice of an expense that uses it', async () => {
      // Both expenses belong to the same submitter (e.g. an expense duplicated with its invoice), who can read the file
      const submitter = await fakeUser();
      const invoiceFile = await fakeInvoiceFile(submitter);
      const expense = await fakeInvoice({ UserId: submitter.id, InvoiceFileId: invoiceFile.id });
      const duplicate = await fakeInvoice({ UserId: submitter.id, InvoiceFileId: invoiceFile.id });

      const result = await editInvoice(submitter, duplicate, {
        description: 'Consulting, second month',
        invoiceFile: { url: invoiceFile.url },
      });

      expect(result.errors).to.not.exist;
      expect(result.data.editExpense.description).to.eq('Consulting, second month');
      expect((await duplicate.reload()).InvoiceFileId).to.eq(invoiceFile.id);
      expect((await expense.reload()).InvoiceFileId).to.eq(invoiceFile.id);
    });
  });

  it('keeps the invoice of a deleted expense, for when the expense is restored', async () => {
    const submitter = await fakeUser();
    const invoiceFile = await fakeInvoiceFile(submitter);
    const expense = await fakeInvoice({ UserId: submitter.id, InvoiceFileId: invoiceFile.id });
    const deletion = await graphqlQueryV2(deleteExpenseMutation, { expense: expenseReference(expense) }, submitter);
    expect(deletion.errors).to.not.exist;

    const deletedExpense = await models.Expense.findByPk(expense.id, { paranoid: false });
    expect(deletedExpense.deletedAt).to.exist;
    await deletedExpense.restore();

    const result = await graphqlQueryV2(expenseQuery, { expense: expenseReference(expense) }, submitter);
    expect(result.errors).to.not.exist;
    expect(result.data.expense.invoiceFile.publicId).to.eq(invoiceFile.publicId);
  });

  describe('refuses to link an invoice file that another expense uses', () => {
    for (const isOtherExpenseDeleted of [false, true]) {
      const otherExpenseLabel = isOtherExpenseDeleted ? 'a deleted expense' : 'another expense';

      /** The submitter can read the file: they submitted the other expense and uploaded the file */
      const fakeInvoiceFileOfAnotherExpense = async () => {
        const submitter = await fakeUser();
        const invoiceFile = await fakeInvoiceFile(submitter);
        const otherExpense = await fakeInvoice({ UserId: submitter.id, InvoiceFileId: invoiceFile.id });
        if (isOtherExpenseDeleted) {
          await otherExpense.destroy();
        }
        return { submitter, invoiceFile };
      };

      it(`when creating an expense, if ${otherExpenseLabel} uses it`, async () => {
        const { submitter, invoiceFile } = await fakeInvoiceFileOfAnotherExpense();
        const collective = await fakeCollective();

        const result = await createInvoice(submitter, collective, invoiceFile);

        expect(result.errors).to.exist;
        expect(result.errors[0].extensions.code).to.eq('ValidationFailed');
        expect(result.errors[0].message).to.eq(SHARED_INVOICE_FILE_ERROR);
        expect(await models.Expense.count({ where: { CollectiveId: collective.id }, paranoid: false })).to.eq(0);
        expect(await models.Expense.count({ where: { InvoiceFileId: invoiceFile.id }, paranoid: false })).to.eq(1);
      });

      it(`when editing an expense, if ${otherExpenseLabel} uses it`, async () => {
        const { submitter, invoiceFile } = await fakeInvoiceFileOfAnotherExpense();
        const ownInvoiceFile = await fakeInvoiceFile(submitter);
        const expense = await fakeInvoice({
          UserId: submitter.id,
          description: 'Consulting',
          InvoiceFileId: ownInvoiceFile.id,
        });

        const result = await editInvoice(submitter, expense, {
          description: 'Consulting, second month',
          invoiceFile: { url: invoiceFile.url },
        });

        expect(result.errors).to.exist;
        expect(result.errors[0].extensions.code).to.eq('ValidationFailed');
        expect(result.errors[0].message).to.eq(SHARED_INVOICE_FILE_ERROR);
        await expense.reload();
        expect(expense.description).to.eq('Consulting');
        expect(expense.InvoiceFileId).to.eq(ownInvoiceFile.id);
      });

      it(`when an invitee submits a draft with their own invoice file, if ${otherExpenseLabel} uses it`, async () => {
        const { submitter: invitee, invoiceFile } = await fakeInvoiceFileOfAnotherExpense();
        const draft = await fakeInvoiceDraft(invitee);

        const result = await submitDraft(invitee, draft, { invoiceFile: { url: invoiceFile.url } });

        expect(result.errors).to.exist;
        expect(result.errors[0].extensions.code).to.eq('ValidationFailed');
        // Not the message about the invoice file provided with the invitation
        expect(result.errors[0].message).to.eq(SHARED_INVOICE_FILE_ERROR);
        await draft.reload();
        expect(draft.status).to.eq(expenseStatus.DRAFT);
        expect(draft.InvoiceFileId).to.be.null;
      });
    }

    it('when expenses are created at the same time with it', async () => {
      const submitter = await fakeUser();
      const invoiceFile = await fakeInvoiceFile(submitter);
      const collective = await fakeCollective();

      const results = await Promise.all([1, 2, 3].map(() => createInvoice(submitter, collective, invoiceFile)));

      expect(results.filter(result => !result.errors)).to.have.length(1);
      const failures = results.filter(result => result.errors);
      expect(failures).to.have.length(2);
      for (const failure of failures) {
        expect(failure.errors[0].message).to.eq(SHARED_INVOICE_FILE_ERROR);
      }
      expect(await models.Expense.count({ where: { InvoiceFileId: invoiceFile.id }, paranoid: false })).to.eq(1);
      expect(await models.Expense.count({ where: { CollectiveId: collective.id }, paranoid: false })).to.eq(1);
    });

    describe('but first checks that the user can read the file', () => {
      const fakeInvoiceFileOfSomeoneElse = async () => {
        const otherSubmitter = await fakeUser();
        const invoiceFile = await fakeInvoiceFile(otherSubmitter);
        await fakeInvoice({ UserId: otherSubmitter.id, InvoiceFileId: invoiceFile.id });
        return invoiceFile;
      };

      it('when creating an expense', async () => {
        const invoiceFile = await fakeInvoiceFileOfSomeoneElse();
        const submitter = await fakeUser();

        const result = await createInvoice(submitter, await fakeCollective(), invoiceFile);

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq('Invalid expense invoice file url');
      });

      it('when editing an expense', async () => {
        const invoiceFile = await fakeInvoiceFileOfSomeoneElse();
        const submitter = await fakeUser();
        const expense = await fakeInvoice({ UserId: submitter.id });

        const result = await editInvoice(submitter, expense, { invoiceFile: { url: invoiceFile.url } });

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq('Invalid expense invoice file url');
        expect((await expense.reload()).InvoiceFileId).to.be.null;
      });
    });
  });
});
