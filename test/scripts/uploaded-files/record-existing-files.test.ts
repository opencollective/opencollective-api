import { expect } from 'chai';
import moment from 'moment';
import { createSandbox, SinonStub } from 'sinon';
import { v4 as uuid } from 'uuid';

import { getProgram, main } from '../../../scripts/uploaded-files/record-existing-files';
import * as awsS3 from '../../../server/lib/awsS3';
import models, { sequelize } from '../../../server/models';
import UploadedFile from '../../../server/models/UploadedFile';
import {
  fakeExpense,
  fakeExpenseAttachedFile,
  fakeExpenseItem,
  fakeOpenCollectiveS3URL,
  fakeUpdate,
  fakeUploadedFile,
} from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('scripts/uploaded-files/record-existing-files', () => {
  const sandbox = createSandbox();
  let getFileInfoFromS3: SinonStub;

  beforeEach(async () => {
    await resetTestDB();
    getFileInfoFromS3 = sandbox.stub(awsS3, 'getFileInfoFromS3').resolves({
      ContentType: 'image/jpeg',
      ContentLength: 1234,
      LastModified: new Date('2022-01-01T00:00:00Z'),
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  const fakeRootURL = () => fakeOpenCollectiveS3URL({ key: `${uuid()}.jpg` });
  const daysAgo = (days: number) => moment().subtract(days, 'days').toDate();
  const findFile = (url: string) => models.UploadedFile.findOne({ where: { url }, paranoid: false });
  const notFoundError = () =>
    Object.assign(new Error('UnknownError'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });

  // Raw queries: the models' hooks must not touch the files
  const softDelete = (table: 'Expenses' | 'ExpenseItems', id: number, deletedAt: Date) =>
    sequelize.query(`UPDATE "${table}" SET "deletedAt" = :deletedAt WHERE "id" = :id`, {
      replacements: { id, deletedAt },
    });

  /** A URL used by a deleted expense item and by a live attached file (group A) */
  const fakeURLUsedByDeletedItemAndAttachedFile = async () => {
    const url = fakeRootURL();
    const item = await fakeExpenseItem({ url });
    await softDelete('ExpenseItems', item.id, daysAgo(10));
    const attachedFile = await fakeExpenseAttachedFile({ url });
    return { url, item, attachedFile };
  };

  /** Same, with the soft-deleted `EXPENSE_ITEM` row that the previous version of the script recorded */
  const fakeSoftDeletedItemFileUsedByAttachedFile = async () => {
    const { url } = await fakeURLUsedByDeletedItemAndAttachedFile();
    const data = { recordedFrom: 'scripts/uploaded-files/record-existing-files.ts' };
    const file = await fakeUploadedFile({ url, kind: 'EXPENSE_ITEM', data });
    await file.destroy();
    return file;
  };

  const expectUnchanged = async (file: UploadedFile) => {
    const reloaded = await models.UploadedFile.findByPk(file.id, { paranoid: false });
    expect(reloaded.kind).to.eq(file.kind);
    expect(reloaded.deletedAt).to.deep.eq(file.deletedAt);
    expect(reloaded.data).to.deep.eq(file.data);
  };

  it('keeps its options', () => {
    const parse = (...args: string[]) => getProgram().exitOverride().parse(args, { from: 'user' }).opts();
    expect(parse()).to.deep.eq({ restore: true, concurrency: '3' });
    expect(parse('--no-restore', '--onlySimple', '--concurrency', '5')).to.deep.eq({
      restore: false,
      onlySimple: true,
      concurrency: '5',
    });
  });

  it('records a file used by a deleted item and a live attached file as a live attached file', async () => {
    const { url, attachedFile } = await fakeURLUsedByDeletedItemAndAttachedFile();

    const summary = await main({ dryRun: false });

    expect(summary.recorded).to.deep.eq([{ url, kind: 'EXPENSE_ATTACHED_FILE', deletedAt: null }]);
    expect(summary.errors).to.be.empty;
    const file = await findFile(url);
    expect(file.kind).to.eq('EXPENSE_ATTACHED_FILE');
    expect(file.deletedAt).to.be.null;
    expect(file.CreatedByUserId).to.eq(attachedFile.CreatedByUserId);
    expect(file.fileSize).to.eq(1234);
    expect(file.data).to.deep.eq({ recordedFrom: 'scripts/uploaded-files/record-existing-files.ts' });
  });

  it('records a file whose references are all deleted, at their latest deletion', async () => {
    const url = fakeRootURL();
    const item = await fakeExpenseItem({ url });
    await softDelete('ExpenseItems', item.id, daysAgo(20));
    const attachedFile = await fakeExpenseAttachedFile({ url });
    const lastDeletion = daysAgo(3);
    await softDelete('Expenses', attachedFile.ExpenseId, lastDeletion);
    const otherItem = await fakeExpenseItem({ url });
    await softDelete('Expenses', otherItem.ExpenseId, daysAgo(10));

    const summary = await main({ dryRun: false });

    expect(summary.recorded).to.have.length(1);
    const file = await findFile(url);
    expect(file.kind).to.eq('EXPENSE_ATTACHED_FILE');
    expect(file.deletedAt.getTime()).to.eq(lastDeletion.getTime());
  });

  it('records a file of a draft, not a stale copy left by a submitted draft', async () => {
    const draftFile = fakeRootURL();
    await fakeExpense({ status: 'DRAFT', items: [], data: { attachedFiles: [{ url: draftFile }] } });
    const staleFile = fakeRootURL();
    await fakeExpense({ status: 'APPROVED', items: [], data: { invoiceFile: { url: staleFile } } });

    const summary = await main({ dryRun: false });

    expect(summary.recorded).to.deep.eq([{ url: draftFile, kind: 'EXPENSE_ATTACHED_FILE', deletedAt: null }]);
    expect(summary.skipped).to.deep.eq([{ url: staleFile, reason: 'onlyStaleDraftCopies' }]);
    expect(await findFile(staleFile)).to.be.null;
  });

  it('only fixes the URLs of rich text fields with --onlyLongText, looking at all their references', async () => {
    const image = fakeRootURL();
    await fakeUpdate({ html: `<p><img src="${image}" /></p>` });
    const item = await fakeExpenseItem({ url: image });
    await softDelete('ExpenseItems', item.id, daysAgo(10));
    const attachedFile = fakeRootURL();
    await fakeExpenseAttachedFile({ url: attachedFile });

    const longTextSummary = await main({ dryRun: true, onlyLongText: true });
    expect(longTextSummary.recorded).to.deep.eq([{ url: image, kind: 'UPDATE', deletedAt: null }]);

    const simpleSummary = await main({ dryRun: true, onlySimple: true });
    expect(simpleSummary.recorded.map(file => file.url)).to.have.members([image, attachedFile]);

    await expect(main({ dryRun: true, onlySimple: true, onlyLongText: true })).to.be.rejectedWith(
      'cannot be used together',
    );
  });

  it('ignores the URLs outside our bucket', async () => {
    const url = `https://another-bucket.s3.us-west-1.amazonaws.com/${uuid()}.jpg`;
    await fakeExpenseAttachedFile({ url });

    const summary = await main({ dryRun: false });

    expect(summary.recorded).to.be.empty;
    expect(getFileInfoFromS3.called).to.be.false;
    expect(await findFile(url)).to.be.null;
  });

  it('skips the files missing on S3 and reports other S3 errors without stopping', async () => {
    const missingURL = fakeRootURL();
    await fakeExpenseAttachedFile({ url: missingURL });
    getFileInfoFromS3.withArgs(missingURL).rejects(notFoundError());
    const failingURL = fakeRootURL();
    await fakeExpenseAttachedFile({ url: failingURL });
    getFileInfoFromS3.withArgs(failingURL).rejects(new Error('S3 is down'));
    const url = fakeRootURL();
    await fakeExpenseAttachedFile({ url });

    const summary = await main({ dryRun: false });

    expect(summary.skipped).to.deep.eq([{ url: missingURL, reason: 'missingOnS3' }]);
    expect(summary.errors.map(error => [error.url, error.error.message])).to.deep.eq([[failingURL, 'S3 is down']]);
    expect(summary.recorded.map(file => file.url)).to.deep.eq([url]);
    expect(await findFile(missingURL)).to.be.null;
    expect(await findFile(failingURL)).to.be.null;
  });

  it('restores a soft-deleted item file used by a live attached file, as an attached file', async () => {
    const file = await fakeSoftDeletedItemFileUsedByAttachedFile();

    const summary = await main({ dryRun: false });

    expect(summary.restored).to.deep.eq([
      { id: file.id, url: file.getDataValue('url'), previousKind: 'EXPENSE_ITEM', kind: 'EXPENSE_ATTACHED_FILE' },
    ]);
    const reloaded = await models.UploadedFile.findByPk(file.id, { paranoid: false });
    expect(reloaded.deletedAt).to.be.null;
    expect(reloaded.kind).to.eq('EXPENSE_ATTACHED_FILE');
    const marker = reloaded.data['restoredByRecordExistingFiles'];
    expect(marker.previousKind).to.eq('EXPENSE_ITEM');
    expect(new Date(marker.previousDeletedAt).getTime()).to.eq(file.deletedAt.getTime());
    expect(marker.at).to.be.a('string');
    expect(reloaded.data['recordedFrom']).to.eq(file.data['recordedFrom']); // Keeps the other data
  });

  it('writes nothing in dry run', async () => {
    const file = await fakeSoftDeletedItemFileUsedByAttachedFile();
    const { url: newURL } = await fakeURLUsedByDeletedItemAndAttachedFile();
    const filesCount = await models.UploadedFile.count({ paranoid: false });

    const summary = await main({ dryRun: true });

    expect(summary.restored.map(restored => restored.id)).to.deep.eq([file.id]);
    expect(summary.recorded.map(recorded => recorded.url)).to.deep.eq([newURL]);
    await expectUnchanged(file);
    expect(await models.UploadedFile.count({ paranoid: false })).to.eq(filesCount);
  });

  it('only reports the files to restore with --no-restore', async () => {
    const file = await fakeSoftDeletedItemFileUsedByAttachedFile();

    const summary = await main({ dryRun: false, restore: false });

    expect(summary.notRestored).to.deep.eq([{ id: file.id, url: file.getDataValue('url'), reason: 'restoreDisabled' }]);
    expect(summary.restored).to.be.empty;
    await expectUnchanged(file);
  });

  it('does not restore a file missing on S3', async () => {
    const file = await fakeSoftDeletedItemFileUsedByAttachedFile();
    getFileInfoFromS3.withArgs(file.getDataValue('url')).rejects(notFoundError());

    const summary = await main({ dryRun: false });

    expect(summary.notRestored).to.deep.eq([{ id: file.id, url: file.getDataValue('url'), reason: 'missingOnS3' }]);
    await expectUnchanged(file);
  });

  it('reports a deleted export used by a live expense file, without restoring it nor changing its kind', async () => {
    const file = await fakeUploadedFile({ kind: 'TRANSACTIONS_CSV_EXPORT' });
    await file.destroy();
    await fakeExpenseAttachedFile({ url: file.getDataValue('url') });

    const summary = await main({ dryRun: false });

    expect(summary.notRestored).to.deep.eq([{ id: file.id, url: file.getDataValue('url'), reason: 'kindMismatch' }]);
    expect(summary.restored).to.be.empty;
    expect(getFileInfoFromS3.called).to.be.false;
    await expectUnchanged(file);
  });

  it('restores the invoice of a live expense', async () => {
    const invoice = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' });
    await fakeExpense({ items: [], InvoiceFileId: invoice.id });
    await invoice.destroy();

    const summary = await main({ dryRun: false });

    expect(summary.restored.map(restored => [restored.id, restored.kind])).to.deep.eq([
      [invoice.id, 'EXPENSE_INVOICE'],
    ]);
    await invoice.reload({ paranoid: false });
    expect(invoice.deletedAt).to.be.null;
  });
});
