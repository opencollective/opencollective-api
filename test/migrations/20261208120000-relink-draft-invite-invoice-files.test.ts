import { expect } from 'chai';

// @ts-expect-error - migration uses module.exports interop
import migration from '../../migrations/20261208120000-relink-draft-invite-invoice-files'; // eslint-disable-line import/default
import { expenseStatus } from '../../server/constants';
import ExpenseTypes from '../../server/constants/expense-type';
import models, { sequelize } from '../../server/models';
import { fakeCollective, fakeExpense, fakeUploadedFile } from '../test-helpers/fake-data';
import { resetTestDB } from '../utils';

describe('migrations/20261208120000-relink-draft-invite-invoice-files', () => {
  before(async () => {
    await resetTestDB();
  });

  /** An invoice submitted from a draft invite, as it ends up when the inviter's invoice and reference are dropped */
  const fakeSubmittedDraftInvite = async ({
    invoiceFile = undefined,
    values = {},
    data = {},
  }: {
    invoiceFile?: Awaited<ReturnType<typeof fakeUploadedFile>>;
    values?: Record<string, unknown>;
    data?: Record<string, unknown>;
  } = {}) => {
    const inviter = await fakeCollective();
    const file = invoiceFile || (await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' }));
    const expense = await fakeExpense({
      type: ExpenseTypes.INVOICE,
      status: expenseStatus.PENDING,
      InvoiceFileId: null,
      reference: null,
      ...values,
      data: {
        invitedByCollectiveId: inviter.id,
        invoiceFile: { url: file.getDataValue('url') },
        reference: 'INV 042',
        ...data,
      },
    });
    return { expense, file };
  };

  const reload = (expense: { id: number }) => models.Expense.findByPk(expense.id, { paranoid: false });

  it('re-links the invoice file and restores the reference, idempotently, and reverts on down', async () => {
    const affected = await fakeSubmittedDraftInvite();
    const paid = await fakeSubmittedDraftInvite({ values: { status: expenseStatus.PAID } });

    // Left alone
    const deletedFile = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' });
    const withDeletedFile = await fakeSubmittedDraftInvite({ invoiceFile: deletedFile });
    await deletedFile.destroy();
    const otherFile = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' });
    const withInvoice = await fakeSubmittedDraftInvite({
      values: { InvoiceFileId: otherFile.id, reference: 'PAYEE-REF' },
    });
    const draft = await fakeSubmittedDraftInvite({ values: { status: expenseStatus.DRAFT } });
    const notInvited = await fakeSubmittedDraftInvite({ data: { invitedByCollectiveId: undefined } });
    const receipt = await fakeSubmittedDraftInvite({ values: { type: ExpenseTypes.RECEIPT } });
    const fileUsedElsewhere = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' });
    await fakeExpense({ type: ExpenseTypes.INVOICE, InvoiceFileId: fileUsedElsewhere.id });
    const withFileUsedElsewhere = await fakeSubmittedDraftInvite({ invoiceFile: fileUsedElsewhere });

    await migration.up(sequelize.getQueryInterface());
    await migration.up(sequelize.getQueryInterface()); // Idempotent

    for (const { expense, file } of [affected, paid]) {
      const updated = await reload(expense);
      expect(updated.InvoiceFileId).to.eq(file.id);
      expect(updated.reference).to.eq('INV 042');
    }

    expect((await reload(withDeletedFile.expense)).InvoiceFileId).to.be.null;
    expect((await reload(withDeletedFile.expense)).reference).to.eq('INV 042');
    expect((await reload(withInvoice.expense)).InvoiceFileId).to.eq(otherFile.id);
    expect((await reload(withInvoice.expense)).reference).to.eq('PAYEE-REF');
    expect((await reload(withFileUsedElsewhere.expense)).InvoiceFileId).to.be.null;
    for (const { expense } of [draft, notInvited, receipt]) {
      const untouched = await reload(expense);
      expect(untouched.InvoiceFileId).to.be.null;
      expect(untouched.reference).to.be.null;
    }

    await migration.down(sequelize.getQueryInterface());

    const reverted = await reload(affected.expense);
    expect(reverted.InvoiceFileId).to.be.null;
    expect(reverted.reference).to.be.null;
    expect(reverted.data).to.not.have.property('invoiceFileRelinkedFromDraft');
    expect(reverted.data).to.not.have.property('referenceRestoredFromDraft');
    expect((await reload(withInvoice.expense)).InvoiceFileId).to.eq(otherFile.id);
  });

  it('skips a file that several candidate expenses point to', async () => {
    const sharedFile = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' });
    const first = await fakeSubmittedDraftInvite({ invoiceFile: sharedFile });
    const second = await fakeSubmittedDraftInvite({ invoiceFile: sharedFile });

    await migration.up(sequelize.getQueryInterface());

    expect((await reload(first.expense)).InvoiceFileId).to.be.null;
    expect((await reload(second.expense)).InvoiceFileId).to.be.null;
    expect((await reload(first.expense)).reference).to.eq('INV 042'); // The reference is still restored
    await migration.down(sequelize.getQueryInterface());
  });

  it('keeps the values edited after the migration on down', async () => {
    const { expense, file } = await fakeSubmittedDraftInvite();
    const untouched = await fakeSubmittedDraftInvite();
    await migration.up(sequelize.getQueryInterface());
    expect((await reload(expense)).InvoiceFileId).to.eq(file.id);

    // The payee replaces the invoice and changes the reference
    const newFile = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' });
    await models.Expense.update(
      { InvoiceFileId: newFile.id, reference: 'PAYEE-REF' },
      { where: { id: expense.id }, hooks: false },
    );

    await migration.down(sequelize.getQueryInterface());

    const edited = await reload(expense);
    expect(edited.InvoiceFileId).to.eq(newFile.id);
    expect(edited.reference).to.eq('PAYEE-REF');
    expect(edited.data).to.not.have.property('invoiceFileRelinkedFromDraft');
    expect(edited.data).to.not.have.property('referenceRestoredFromDraft');
    const reverted = await reload(untouched.expense);
    expect(reverted.InvoiceFileId).to.be.null;
    expect(reverted.reference).to.be.null;
  });
});
