import { expect } from 'chai';
import config from 'config';
import moment from 'moment';
import { createSandbox } from 'sinon';
import { v4 as uuid } from 'uuid';

import { getProgram, main } from '../../../scripts/uploaded-files/trash-legacy-files-in-db';
import { FileKind } from '../../../server/constants/file-kind';
import models, { sequelize } from '../../../server/models';
import {
  fakeAgreement,
  fakeCollective,
  fakeComment,
  fakeExpense,
  fakeExpenseAttachedFile,
  fakeExpenseItem,
  fakeExportRequest,
  fakeOpenCollectiveS3URL,
  fakeTransactionsImport,
  fakeUpdate,
  fakeUploadedFile,
} from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('scripts/uploaded-files/trash-legacy-files-in-db', () => {
  const parse = (...args: string[]) => getProgram().exitOverride().parse(args, { from: 'user' }).opts();

  it('defaults to 60 days', () => {
    expect(parse().olderThan).to.eq(60);
  });

  it('reads the number of days passed to --olderThan', () => {
    expect(parse('--olderThan', '30').olderThan).to.eq(30);
  });

  it('refuses --olderThan without a valid number of days', () => {
    expect(() => parse('--olderThan')).to.throw();
    expect(() => parse('--olderThan', 'abc')).to.throw();
  });

  describe('main', () => {
    beforeEach(resetTestDB);

    const daysAgo = (days: number) => moment().subtract(days, 'days').toDate();

    /** A file uploaded before the grace period of 60 days */
    const fakeOldFile = (kind: FileKind, values: Parameters<typeof fakeUploadedFile>[0] = {}) =>
      fakeUploadedFile({ kind, createdAt: daysAgo(100), ...values });

    // Raw queries: the models' hooks must not touch the files
    const softDelete = (table: 'Expenses' | 'ExpenseItems', id: number, deletedAt: Date) =>
      sequelize.query(`UPDATE "${table}" SET "deletedAt" = :deletedAt WHERE "id" = :id`, {
        replacements: { id, deletedAt },
      });

    const expectKept = async (...files: Array<{ id: number }>) => {
      for (const file of files) {
        const reloaded = await models.UploadedFile.findByPk(file.id, { paranoid: false });
        expect(reloaded.deletedAt, `File #${file.id} should be kept`).to.be.null;
      }
    };

    const expectTrashed = async (...files: Array<{ id: number }>) => {
      for (const file of files) {
        const reloaded = await models.UploadedFile.findByPk(file.id, { paranoid: false });
        expect(reloaded.deletedAt, `File #${file.id} should be trashed`).to.be.a('date');
        expect(reloaded.data['deletedByTrashLegacyFilesInDbAt']).to.be.a('string');
      }
    };

    it('keeps a file used by a reference of another kind, trashes an unused one', async () => {
      const usedByItem = await fakeOldFile('EXPENSE_ATTACHED_FILE');
      await fakeExpenseItem({ url: usedByItem.getDataValue('url') });
      const unused = await fakeOldFile('EXPENSE_ATTACHED_FILE');

      const result = await main({ olderThan: 60, dryRun: false });

      expect(result.map(file => file.id)).to.deep.eq([unused.id]);
      await expectKept(usedByItem);
      await expectTrashed(unused);
    });

    it('keeps the files of invoices and drafts, stale draft copies included', async () => {
      const invoice = await fakeOldFile('EXPENSE_INVOICE');
      await fakeExpense({ items: [], InvoiceFileId: invoice.id });
      const draftItem = await fakeOldFile('EXPENSE_ITEM');
      const draftAttachedFile = await fakeOldFile('EXPENSE_ATTACHED_FILE');
      const draftInvoice = await fakeOldFile('EXPENSE_INVOICE');
      await fakeExpense({
        status: 'DRAFT',
        items: [],
        data: {
          items: [{ url: draftItem.getDataValue('url') }],
          attachedFiles: [{ url: draftAttachedFile.getDataValue('url') }],
          invoiceFile: { url: draftInvoice.getDataValue('url') },
        },
      });
      const staleInvoice = await fakeOldFile('EXPENSE_INVOICE');
      await fakeExpense({
        status: 'PENDING',
        items: [],
        data: { invoiceFile: { url: staleInvoice.getDataValue('url') } },
      });

      const result = await main({ olderThan: 60, dryRun: false });

      expect(result).to.be.empty;
      await expectKept(invoice, draftItem, draftAttachedFile, draftInvoice, staleInvoice);
    });

    it('keeps the files of references deleted during the grace period', async () => {
      const recentItemFile = await fakeOldFile('EXPENSE_ITEM');
      const recentItem = await fakeExpenseItem({ url: recentItemFile.getDataValue('url') });
      await softDelete('ExpenseItems', recentItem.id, daysAgo(5));
      const oldItemFile = await fakeOldFile('EXPENSE_ITEM');
      const oldItem = await fakeExpenseItem({ url: oldItemFile.getDataValue('url') });
      await softDelete('ExpenseItems', oldItem.id, daysAgo(100));
      const itemOfOldExpenseFile = await fakeOldFile('EXPENSE_ITEM');
      const itemOfOldExpense = await fakeExpenseItem({ url: itemOfOldExpenseFile.getDataValue('url') });
      await softDelete('Expenses', itemOfOldExpense.ExpenseId, daysAgo(100));

      const oldExpenseInvoice = await fakeOldFile('EXPENSE_INVOICE');
      const oldExpense = await fakeExpense({ items: [], InvoiceFileId: oldExpenseInvoice.id });
      await softDelete('Expenses', oldExpense.id, daysAgo(100));
      const liveExpenseInvoice = await fakeOldFile('EXPENSE_INVOICE');
      await fakeExpense({ items: [], InvoiceFileId: liveExpenseInvoice.id });
      const recentExpenseInvoice = await fakeOldFile('EXPENSE_INVOICE');
      const recentExpense = await fakeExpense({ items: [], InvoiceFileId: recentExpenseInvoice.id });
      await softDelete('Expenses', recentExpense.id, daysAgo(5));

      const result = await main({ olderThan: 60, dryRun: false });

      expect(result.map(file => file.id)).to.have.members([
        oldItemFile.id,
        itemOfOldExpenseFile.id,
        oldExpenseInvoice.id,
      ]);
      await expectKept(recentItemFile, liveExpenseInvoice, recentExpenseInvoice);
      await expectTrashed(oldItemFile, itemOfOldExpenseFile, oldExpenseInvoice);
    });

    it('keeps the files of attached files while their expense is not deleted', async () => {
      const liveFile = await fakeOldFile('EXPENSE_ATTACHED_FILE');
      await fakeExpenseAttachedFile({ url: liveFile.getDataValue('url') });
      const oldFile = await fakeOldFile('EXPENSE_ATTACHED_FILE');
      const oldAttachedFile = await fakeExpenseAttachedFile({ url: oldFile.getDataValue('url') });
      await softDelete('Expenses', oldAttachedFile.ExpenseId, daysAgo(100));

      const result = await main({ olderThan: 60, dryRun: false });

      expect(result.map(file => file.id)).to.deep.eq([oldFile.id]);
      await expectKept(liveFile);
    });

    it('keeps the files of agreements, transactions imports, exports and rich text', async () => {
      const agreementFile = await fakeOldFile('AGREEMENT_ATTACHMENT');
      await fakeAgreement({ UploadedFileId: agreementFile.id });
      const unusedAgreementFile = await fakeOldFile('AGREEMENT_ATTACHMENT'); // Never trashed by this script
      const agreementFileOfAnotherKind = await fakeOldFile('COMMENT');
      await fakeAgreement({ UploadedFileId: agreementFileOfAnotherKind.id });
      const importFile = await fakeOldFile('TRANSACTIONS_IMPORT');
      await fakeTransactionsImport({ UploadedFileId: importFile.id });
      const importFileOfAnotherKind = await fakeOldFile('UPDATE');
      await fakeTransactionsImport({ UploadedFileId: importFileOfAnotherKind.id });
      const exportFile = await fakeOldFile('TRANSACTIONS_CSV_EXPORT');
      await fakeExportRequest({ UploadedFileId: exportFile.id });
      const updateImage = await fakeOldFile('UPDATE');
      await fakeUpdate({ html: `<p>Hello <img src="${updateImage.getDataValue('url')}" /></p>` });

      const result = await main({ olderThan: 60, dryRun: false });

      expect(result).to.be.empty;
      await expectKept(
        agreementFile,
        unusedAgreementFile,
        agreementFileOfAnotherKind,
        importFile,
        importFileOfAnotherKind,
        exportFile,
        updateImage,
      );
    });

    it('keeps the recent files and the files outside our bucket', async () => {
      const recentFile = await fakeUploadedFile({ kind: 'EXPENSE_ITEM', createdAt: daysAgo(5) });
      const otherBucketFile = await fakeOldFile('EXPENSE_ITEM', {
        url: fakeOpenCollectiveS3URL({ bucket: 'another-bucket', key: `${uuid()}.png` }),
      });

      const result = await main({ olderThan: 60, dryRun: false });

      expect(result).to.be.empty;
      await expectKept(recentFile, otherBucketFile);
    });

    it('writes nothing in dry run', async () => {
      const unused = await fakeOldFile('EXPENSE_ITEM');

      const result = await main({ olderThan: 60, dryRun: true });

      expect(result.map(file => file.id)).to.deep.eq([unused.id]);
      await unused.reload({ paranoid: false });
      expect(unused.deletedAt).to.be.null;
      expect(unused.data?.['deletedByTrashLegacyFilesInDbAt']).to.be.undefined;
    });

    describe('on AWS', () => {
      const sandbox = createSandbox();
      const bucket = 'oc-test-files';
      const canonicalURL = (key: string) => `https://${bucket}.s3.us-west-1.amazonaws.com/${key}`;

      beforeEach(() => {
        sandbox.stub(config, 'aws').value({ s3: { bucket } });
      });

      afterEach(() => {
        sandbox.restore();
      });

      // Raw queries: the models would not take every spelling
      const setText = (
        table: 'Collectives' | 'Comments',
        column: 'backgroundImage' | 'html',
        id: number,
        value: string,
      ) =>
        sequelize.query(`UPDATE "${table}" SET "${column}" = :value WHERE "id" = :id`, { replacements: { id, value } });

      it('keeps the files referenced with another spelling of their URL, not with the URL of another bucket', async () => {
        const bannerKey = `${uuid()}.png`;
        const banner = await fakeOldFile('ACCOUNT_BANNER', { url: canonicalURL(bannerKey) });
        const collective = await fakeCollective();
        const legacyBannerURL = `http://${bucket}.s3-us-west-1.amazonaws.com/${bannerKey}`;
        await setText('Collectives', 'backgroundImage', collective.id, legacyBannerURL);
        const commentImageKey = `${uuid()}.png`;
        const commentImage = await fakeOldFile('COMMENT', { url: canonicalURL(commentImageKey) });
        const comment = await fakeComment();
        const legacyCommentImageURL = `https://s3.amazonaws.com/${bucket}/${commentImageKey}`;
        await setText('Comments', 'html', comment.id, `<p><img src="${legacyCommentImageURL}" /></p>`);
        const draftFileKey = `${uuid()}.pdf`;
        const draftFile = await fakeOldFile('EXPENSE_ATTACHED_FILE', { url: canonicalURL(draftFileKey) });
        await fakeExpense({
          status: 'DRAFT',
          items: [],
          data: { attachedFiles: [{ url: `//${bucket}.s3.amazonaws.com/${draftFileKey}` }] },
        });

        const otherBucketKey = `${uuid()}.png`;
        const usedByOtherBuckets = await fakeOldFile('ACCOUNT_BANNER', { url: canonicalURL(otherBucketKey) });
        const otherCollective = await fakeCollective();
        const archiveURL = `https://${bucket}-archive.s3-us-west-1.amazonaws.com/${otherBucketKey}`;
        await setText('Collectives', 'backgroundImage', otherCollective.id, archiveURL);
        const otherComment = await fakeComment();
        const otherCommentHTML = `<img src="https://s3.amazonaws.com/x${bucket}/${otherBucketKey}" />`;
        await setText('Comments', 'html', otherComment.id, otherCommentHTML);

        const result = await main({ olderThan: 60, dryRun: false });

        expect(result.map(file => file.id)).to.deep.eq([usedByOtherBuckets.id]);
        await expectKept(banner, commentImage, draftFile);
        await expectTrashed(usedByOtherBuckets);
        await collective.reload();
        expect(collective.backgroundImage).to.eq(legacyBannerURL); // The references are left as written
      });
    });
  });
});
