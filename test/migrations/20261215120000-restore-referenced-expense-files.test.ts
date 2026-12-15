import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { omit } from 'lodash';
import httpMocks from 'node-mocks-http';
import { QueryTypes } from 'sequelize';
import sinon from 'sinon';
import { v4 as uuid } from 'uuid';

// @ts-expect-error - migration uses module.exports interop
import migration from '../../migrations/20261215120000-restore-referenced-expense-files'; // eslint-disable-line import/default
import { expenseStatus } from '../../server/constants';
import ExpenseTypes from '../../server/constants/expense-type';
import { FileKind } from '../../server/constants/file-kind';
import * as FilesController from '../../server/controllers/files';
import { generateLoaders } from '../../server/graphql/loaders';
import * as awsS3 from '../../server/lib/awsS3';
import logger from '../../server/lib/logger';
import models, { Expense, sequelize, UploadedFile, User } from '../../server/models';
import {
  fakeCollective,
  fakeExpense,
  fakeExpenseAttachedFile,
  fakeExpenseItem,
  fakeOpenCollectiveS3URL,
  fakeUploadedFile,
  fakeUser,
} from '../test-helpers/fake-data';
import { expectNoErrorsFromResult, graphqlQueryV2, resetTestDB } from '../utils';

const MIGRATION_NAME = '20261215120000-restore-referenced-expense-files';

/** When the files got soft-deleted (by the scripts or the invoice destroy paths) */
const DELETED_AT = new Date('2025-06-01T12:34:56.789Z');

type Row = Record<string, unknown> & { id: number; data: Record<string, unknown> | null };

describe('migrations/20261215120000-restore-referenced-expense-files', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(async () => {
    await resetTestDB(); // The migration looks at the whole table
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  const up = () => migration.up(sequelize.getQueryInterface());
  const down = () => migration.down(sequelize.getQueryInterface());

  /** The rows as stored, deleted ones included */
  const getRows = (files?: Array<{ id: number }>): Promise<Row[]> =>
    sequelize.query<Row>(`SELECT * FROM "UploadedFiles" ${files ? 'WHERE "id" IN (:ids)' : ''} ORDER BY "id"`, {
      type: QueryTypes.SELECT,
      replacements: { ids: files?.map(file => file.id) ?? [] },
    });

  const reload = (file: { id: number }) => models.UploadedFile.findByPk(file.id, { paranoid: false });

  const urlOf = (file: UploadedFile) => file.getDataValue('url');

  /** A soft-deleted file of our bucket */
  const fakeDeletedFile = (values: Parameters<typeof fakeUploadedFile>[0] = {}) =>
    fakeUploadedFile({ fileType: 'application/pdf', deletedAt: DELETED_AT, ...values });

  /** A soft-deleted file outside our bucket, created without validation (the model only accepts our bucket) */
  const fakeDeletedFileOutsideOurBucket = (url: string) =>
    models.UploadedFile.create(
      { url, kind: 'EXPENSE_ITEM', fileName: 'receipt.pdf', fileType: 'application/pdf', deletedAt: DELETED_AT },
      { validate: false },
    );

  /**
   * Group A: a file attached to a live expense, that `record-existing-files.ts` recorded as a deleted `EXPENSE_ITEM`
   * because a deleted item used the same URL
   */
  const fakeGroupA = async ({ CollectiveId = undefined }: { CollectiveId?: number } = {}) => {
    const url = fakeOpenCollectiveS3URL({ key: `${uuid()}.jpg` });
    const expense = await fakeExpense({ CollectiveId, items: [] });
    await fakeExpenseAttachedFile({ ExpenseId: expense.id, url });
    const otherExpense = await fakeExpense({ items: [{ url }] });
    await otherExpense.destroy(); // Deletes its items
    const file = await fakeDeletedFile({
      kind: 'EXPENSE_ITEM',
      url,
      fileType: 'image/jpeg',
      data: { recordedFrom: 'scripts/uploaded-files/record-existing-files.ts' },
    });
    return { expense, file };
  };

  /** Group D: an item of a live expense whose `EXPENSE_ATTACHED_FILE` row `trash-legacy-files-in-db.ts` deleted */
  const fakeGroupD = async ({ CollectiveId = undefined }: { CollectiveId?: number } = {}) => {
    const url = fakeOpenCollectiveS3URL({ key: `expense-attached-file/${uuid()}/x.pdf` });
    const expense = await fakeExpense({ CollectiveId, items: [{ url }] });
    const file = await fakeDeletedFile({
      kind: 'EXPENSE_ATTACHED_FILE',
      url,
      data: { deletedByTrashLegacyFilesInDbAt: DELETED_AT.toISOString() } as UploadedFile['data'],
    });
    return { expense, file };
  };

  /** Group E: the invoice of a live expense, destroyed along with another expense that shared it */
  const fakeGroupE = async ({ CollectiveId = undefined }: { CollectiveId?: number } = {}) => {
    const file = await fakeDeletedFile({ kind: 'EXPENSE_INVOICE' });
    const expense = await fakeExpense({ CollectiveId, type: ExpenseTypes.INVOICE, InvoiceFileId: file.id, items: [] });
    const otherExpense = await fakeExpense({ type: ExpenseTypes.INVOICE, InvoiceFileId: file.id, items: [] });
    await otherExpense.destroy();
    return { expense, file };
  };

  /** What `up` records in `data.restoredByMigration` */
  const marker = (kind: FileKind, previousKind: FileKind) => ({
    migration: MIGRATION_NAME,
    kind,
    previousKind,
    previousDeletedAt: sinon.match((value: string) => new Date(value).getTime() === DELETED_AT.getTime()),
  });

  describe('up', () => {
    it('restores the deleted files that live expenses use', async () => {
      const groupA = await fakeGroupA();
      const groupD = await fakeGroupD();
      const groupE = await fakeGroupE();
      const startedAt = new Date();

      await up();

      const [fileA, fileD, fileE] = await Promise.all([groupA.file, groupD.file, groupE.file].map(reload));
      for (const file of [fileA, fileD, fileE]) {
        expect(file.deletedAt).to.be.null;
        expect(file.updatedAt).to.be.at.least(startedAt);
      }

      // Group A: attached to a live expense, its item is deleted
      expect(fileA.kind).to.eq('EXPENSE_ATTACHED_FILE');
      sinon.assert.match(fileA.data, {
        recordedFrom: 'scripts/uploaded-files/record-existing-files.ts',
        restoredByMigration: marker('EXPENSE_ATTACHED_FILE', 'EXPENSE_ITEM'),
      });

      // Group D: an item, no live attached file
      expect(fileD.kind).to.eq('EXPENSE_ITEM');
      sinon.assert.match(fileD.data, {
        deletedByTrashLegacyFilesInDbAt: DELETED_AT.toISOString(),
        restoredByMigration: marker('EXPENSE_ITEM', 'EXPENSE_ATTACHED_FILE'),
      });

      // Group E: the invoice of a live expense, without `data` before
      expect(fileE.kind).to.eq('EXPENSE_INVOICE');
      sinon.assert.match(fileE.data, { restoredByMigration: marker('EXPENSE_INVOICE', 'EXPENSE_INVOICE') });
      expect(Object.keys(fileE.data)).to.deep.eq(['restoredByMigration']);
    });

    it('keeps the kind of a file used as such, otherwise takes its highest-priority usage', async () => {
      /** A deleted file of `kind`, that live references use as `usages` */
      const fakeUsedFile = async (kind: FileKind, usages: FileKind[]) => {
        const file = await fakeDeletedFile({ kind });
        const url = urlOf(file);
        const expense = await fakeExpense({
          type: ExpenseTypes.INVOICE,
          InvoiceFileId: usages.includes('EXPENSE_INVOICE') ? file.id : null,
          items: usages.includes('EXPENSE_ITEM') ? [{ url }] : [],
        });
        if (usages.includes('EXPENSE_ATTACHED_FILE')) {
          await fakeExpenseAttachedFile({ ExpenseId: expense.id, url });
        }
        return file;
      };

      const cases: Array<{ kind: FileKind; usages: FileKind[]; expected: FileKind }> = [
        {
          kind: 'EXPENSE_INVOICE',
          usages: ['EXPENSE_ATTACHED_FILE', 'EXPENSE_ITEM'],
          expected: 'EXPENSE_ATTACHED_FILE',
        },
        { kind: 'EXPENSE_ITEM', usages: ['EXPENSE_ATTACHED_FILE', 'EXPENSE_ITEM'], expected: 'EXPENSE_ITEM' },
        { kind: 'EXPENSE_ITEM', usages: ['EXPENSE_INVOICE', 'EXPENSE_ATTACHED_FILE'], expected: 'EXPENSE_INVOICE' },
        { kind: 'EXPENSE_ATTACHED_FILE', usages: ['EXPENSE_INVOICE', 'EXPENSE_ITEM'], expected: 'EXPENSE_INVOICE' },
        {
          kind: 'EXPENSE_ATTACHED_FILE',
          usages: ['EXPENSE_INVOICE', 'EXPENSE_ATTACHED_FILE', 'EXPENSE_ITEM'],
          expected: 'EXPENSE_ATTACHED_FILE',
        },
      ];
      const files = [];
      for (const { kind, usages } of cases) {
        files.push(await fakeUsedFile(kind, usages));
      }

      await up();

      for (const [idx, { kind, usages, expected }] of cases.entries()) {
        const file = await reload(files[idx]);
        expect(file.deletedAt, `${kind} used as ${usages}`).to.be.null;
        expect(file.kind, `${kind} used as ${usages}`).to.eq(expected);
        sinon.assert.match(file.data, { restoredByMigration: marker(expected, kind) });
      }
    });

    it('restores the files that the data of live drafts uses, and ignores malformed data', async () => {
      const draftItem = await fakeDeletedFile({ kind: 'EXPENSE_ITEM' });
      const draftAttachedFile = await fakeDeletedFile({ kind: 'EXPENSE_ITEM' });
      const draftInvoice = await fakeDeletedFile({ kind: 'EXPENSE_ATTACHED_FILE' });
      await fakeExpense({
        status: expenseStatus.DRAFT,
        items: [],
        data: {
          items: [{ url: urlOf(draftItem) }, { description: 'No file' }],
          attachedFiles: [{ url: urlOf(draftAttachedFile) }],
          invoiceFile: { url: urlOf(draftInvoice) },
        },
      });

      // The API does not serve `data` once the expense is submitted, nor for deleted expenses
      const usedBySubmittedExpense = await fakeDeletedFile({ kind: 'EXPENSE_ATTACHED_FILE' });
      await fakeExpense({
        status: expenseStatus.PENDING,
        items: [],
        data: { attachedFiles: [{ url: urlOf(usedBySubmittedExpense) }] },
      });
      const usedByDeletedDraft = await fakeDeletedFile({ kind: 'EXPENSE_ITEM' });
      const deletedDraft = await fakeExpense({
        status: expenseStatus.DRAFT,
        items: [],
        data: { items: [{ url: urlOf(usedByDeletedDraft) }] },
      });
      await deletedDraft.destroy();

      // Fields of the wrong JSON type do not count as references, and do not make the migration fail
      const malformed = await fakeDeletedFile({ kind: 'EXPENSE_ITEM' });
      const url = urlOf(malformed);
      for (const data of [
        { items: { url } },
        { items: url },
        { items: [url, null, 42, [{ url }]] },
        { attachedFiles: { url } },
        { attachedFiles: 42 },
        { invoiceFile: url },
        { invoiceFile: [{ url }] },
        [{ items: [{ url }] }],
        url,
      ]) {
        await fakeExpense({ status: expenseStatus.DRAFT, items: [], data });
      }
      const leftAlone = await getRows([usedBySubmittedExpense, usedByDeletedDraft, malformed]);

      await up();

      for (const [file, kind] of [
        [draftItem, 'EXPENSE_ITEM'],
        [draftAttachedFile, 'EXPENSE_ATTACHED_FILE'],
        [draftInvoice, 'EXPENSE_INVOICE'],
      ] as const) {
        const restored = await reload(file);
        expect(restored.deletedAt).to.be.null;
        expect(restored.kind).to.eq(kind);
      }
      expect(await getRows([usedBySubmittedExpense, usedByDeletedDraft, malformed])).to.deep.eq(leftAlone);
    });

    it('leaves alone live rows, rows no live expense uses, other kinds and other buckets, and inserts nothing', async () => {
      // Already live, whatever their kind
      const live = await fakeUploadedFile({ kind: 'EXPENSE_ITEM' });
      await fakeExpense({ items: [{ url: urlOf(live) }] });
      const liveWithAnotherKind = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE' });
      await fakeExpenseAttachedFile({ url: urlOf(liveWithAnotherKind) });

      // Only used by deleted items or deleted expenses
      const usedByDeletedItem = await fakeDeletedFile({ kind: 'EXPENSE_ITEM' });
      const expense = await fakeExpense({ items: [] });
      await (await fakeExpenseItem({ ExpenseId: expense.id, url: urlOf(usedByDeletedItem) })).destroy();
      const invoiceOfDeletedExpense = await fakeDeletedFile({ kind: 'EXPENSE_INVOICE' });
      const deletedExpense = await fakeExpense({
        type: ExpenseTypes.INVOICE,
        InvoiceFileId: invoiceOfDeletedExpense.id,
        items: [],
      });
      const itemOfDeletedExpense = await fakeDeletedFile({ kind: 'EXPENSE_ITEM' });
      await fakeExpenseItem({ ExpenseId: deletedExpense.id, url: urlOf(itemOfDeletedExpense) });
      const attachedToDeletedExpense = await fakeDeletedFile({ kind: 'EXPENSE_ATTACHED_FILE' });
      await fakeExpenseAttachedFile({ ExpenseId: deletedExpense.id, url: urlOf(attachedToDeletedExpense) });
      await deletedExpense.destroy({ hooks: false }); // Its item is not deleted: the expense alone is enough

      // Other kinds are deleted on purpose, even when an expense uses the same URL
      const deletedExport = await fakeDeletedFile({ kind: 'TRANSACTIONS_CSV_EXPORT', fileType: 'text/csv' });
      await fakeExpenseAttachedFile({ url: urlOf(deletedExport) });

      // Outside our bucket: another host, another bucket, a bucket whose name starts like ours
      for (const url of [
        `https://www.dropbox.com/s/${uuid()}/receipt.pdf`,
        fakeOpenCollectiveS3URL({ bucket: 'another-bucket', key: `${uuid()}.pdf` }),
        fakeOpenCollectiveS3URL({ bucket: `${config.aws.s3.bucket}-archive`, key: `${uuid()}.pdf` }),
      ]) {
        const file = await fakeDeletedFileOutsideOurBucket(url);
        await fakeExpense({ items: [{ url: urlOf(file) }] });
      }

      // References without a row
      const urlsWithoutRow = [
        fakeOpenCollectiveS3URL({ key: `${uuid()}.pdf` }),
        fakeOpenCollectiveS3URL({ key: `expense-attached-file/${uuid()}/x.pdf` }),
        fakeOpenCollectiveS3URL({ key: `expense-invoice/${uuid()}/x.pdf` }),
      ];
      await fakeExpense({ items: [{ url: urlsWithoutRow[0] }] });
      await fakeExpenseAttachedFile({ url: urlsWithoutRow[1] });
      await fakeExpense({ status: expenseStatus.DRAFT, items: [], data: { invoiceFile: { url: urlsWithoutRow[2] } } });

      const before = await getRows();
      expect(before).to.have.length(10);

      await up();

      expect(await getRows()).to.deep.eq(before); // Same rows, same values
      expect(await models.UploadedFile.count({ paranoid: false })).to.eq(before.length);
    });

    it('changes nothing when it runs again', async () => {
      await fakeGroupA();
      await fakeGroupD();
      await fakeGroupE();

      await up();
      const afterFirstRun = await getRows();
      expect(afterFirstRun.map(row => row.deletedAt)).to.deep.eq([null, null, null]);

      await up();
      expect(await getRows()).to.deep.eq(afterFirstRun);
    });

    it('logs counts only', async () => {
      await fakeGroupA();
      await fakeGroupD();
      await fakeGroupE();
      const deletedExport = await fakeDeletedFile({ kind: 'TRANSACTIONS_CSV_EXPORT', fileType: 'text/csv' });
      await fakeExpenseAttachedFile({ url: urlOf(deletedExport) });
      const outside = await fakeDeletedFileOutsideOurBucket(`https://www.dropbox.com/s/${uuid()}/receipt.pdf`);
      await fakeExpense({ items: [{ url: urlOf(outside) }] });
      const info = sandbox.stub(logger, 'info');

      await up();

      const messages = info.args.map(args => String(args[0]));
      expect(messages.filter(message => message.startsWith(MIGRATION_NAME))).to.deep.eq([
        `${MIGRATION_NAME}: restored 3 expense files (EXPENSE_ATTACHED_FILE -> EXPENSE_ITEM: 1, ` +
          `EXPENSE_INVOICE -> EXPENSE_INVOICE: 1, EXPENSE_ITEM -> EXPENSE_ATTACHED_FILE: 1)`,
        `${MIGRATION_NAME}: left alone 2 deleted files that a live expense references ` +
          `(kind TRANSACTIONS_CSV_EXPORT: 1, outside our bucket: 1)`,
      ]);
    });

    it('recognizes the virtual-hosted URLs of our bucket when there is no custom endpoint', async () => {
      const pathStyle = await fakeGroupD();
      sandbox.stub(config.aws.s3, 'endpoint').value(undefined);
      const virtualHosted = await fakeGroupD();
      expect(urlOf(virtualHosted.file)).to.match(new RegExp(`^https://${config.aws.s3.bucket}\\.s3\\.us-west-1\\.`));

      await up();

      expect((await reload(virtualHosted.file)).deletedAt).to.be.null;
      expect((await reload(pathStyle.file)).deletedAt).to.deep.eq(DELETED_AT); // Not our bucket with this config
    });

    it('does nothing when S3 is not configured, outside production', async () => {
      await fakeGroupA();
      await fakeGroupE();
      sandbox.stub(config.aws.s3, 'bucket').value(null);
      sandbox.stub(config.aws.s3, 'endpoint').value(undefined);
      const warn = sandbox.stub(logger, 'warn');
      const before = await getRows();

      await up();

      expect(await getRows()).to.deep.eq(before);
      expect(warn).to.have.been.calledWith(`${MIGRATION_NAME}: S3 is not configured (no bucket), no file to restore`);
    });

    it('fails in production when S3 is not configured, so that it runs again once it is', async () => {
      await fakeGroupA();
      await fakeGroupE();
      sandbox.stub(config, 'env').value('production');
      sandbox.stub(config.aws.s3, 'bucket').value(null);
      sandbox.stub(config.aws.s3, 'endpoint').value(undefined);
      const before = await getRows();

      await expect(up()).to.be.rejectedWith(
        `${MIGRATION_NAME}: AWS_S3_BUCKET must be set to restore the expense files`,
      );

      expect(await getRows()).to.deep.eq(before);
    });
  });

  describe('down', () => {
    it('deletes again the files restored by up, except the ones changed since', async () => {
      const restored = [(await fakeGroupA()).file, (await fakeGroupD()).file, (await fakeGroupE()).file];
      const kindChangedSince = (await fakeGroupD()).file;
      const deletedAgainSince = (await fakeGroupA()).file;
      const live = await fakeUploadedFile({ kind: 'EXPENSE_ITEM' });
      await fakeExpense({ items: [{ url: urlOf(live) }] });
      const before = await getRows([...restored, live]);

      await up();
      await models.UploadedFile.update({ kind: 'EXPENSE_INVOICE' }, { where: { id: kindChangedSince.id } });
      await (await reload(deletedAgainSince)).destroy();
      const changedSince = await getRows([kindChangedSince, deletedAgainSince]);
      for (const row of changedSince) {
        expect(row.data).to.have.property('restoredByMigration');
      }

      await down();

      // As before `up` but for `updatedAt`: kind, `deletedAt` to the millisecond, `data` (NULL for group E)
      const omitUpdatedAt = (rows: Row[]) => rows.map(row => omit(row, 'updatedAt'));
      expect(omitUpdatedAt(await getRows(restored))).to.deep.eq(omitUpdatedAt(before.slice(0, 3)));
      expect(before[2].data).to.be.null;
      expect(await getRows([live])).to.deep.eq(before.slice(3));

      // Changed since `up`: they keep their current values, and lose the marker
      const kept = await getRows([kindChangedSince, deletedAgainSince]);
      for (const [idx, row] of kept.entries()) {
        expect(omit(row, ['data', 'updatedAt'])).to.deep.eq(omit(changedSince[idx], ['data', 'updatedAt']));
        expect(row.data).to.deep.eq(omit(changedSince[idx].data, 'restoredByMigration'));
      }
      expect(kept[0]).to.include({ kind: 'EXPENSE_INVOICE', deletedAt: null });
      expect(kept[1].deletedAt).to.be.above(DELETED_AT);

      // Nothing left to revert
      const afterDown = await getRows();
      await down();
      expect(await getRows()).to.deep.eq(afterDown);
    });
  });

  describe('API', () => {
    const expenseQuery = gql`
      query ExpenseFiles($id: String!) {
        expense(expense: { id: $id }) {
          attachedFiles {
            url
          }
          items {
            url
          }
          invoiceFile {
            url
          }
        }
      }
    `;

    /** GET /api/files/:id, as in `test/server/controllers/files.test.ts` */
    const requestFile = async (file: UploadedFile, remoteUser: User | null) => {
      const { publicId } = await reload(file);
      const request = httpMocks.createRequest({
        method: 'GET',
        url: `/api/files/${publicId}`,
        params: { uploadedFileId: publicId },
      });
      request.remoteUser = remoteUser;
      request.loaders = generateLoaders({ remoteUser });
      const response = httpMocks.createResponse();
      await FilesController.getFile(request, response);
      return response;
    };

    it('serves the restored files through /api/files again, to the admins of the expense only', async () => {
      const collectiveAdmin = await fakeUser();
      const otherUser = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin });
      const groupA = await fakeGroupA({ CollectiveId: collective.id });
      const groupD = await fakeGroupD({ CollectiveId: collective.id });
      const groupE = await fakeGroupE({ CollectiveId: collective.id });
      sandbox
        .stub(awsS3, 'getSignedGetURL')
        .callsFake(async ({ Bucket, Key }) => `${fakeOpenCollectiveS3URL({ bucket: Bucket, key: Key })}?signed`);

      const queryExpenseFiles = async (expense: Expense) => {
        const result = await graphqlQueryV2(expenseQuery, { id: expense.publicId }, collectiveAdmin);
        expectNoErrorsFromResult(result);
        return result.data.expense;
      };

      // Before: the files are not served through `/api/files`, and the invoice resolves to null
      expect((await queryExpenseFiles(groupA.expense)).attachedFiles).to.deep.eq([{ url: urlOf(groupA.file) }]);
      expect((await queryExpenseFiles(groupD.expense)).items).to.deep.eq([{ url: urlOf(groupD.file) }]);
      expect((await queryExpenseFiles(groupE.expense)).invoiceFile).to.be.null;
      for (const { file } of [groupA, groupD, groupE]) {
        expect((await requestFile(file, collectiveAdmin))._getStatusCode()).to.eq(403);
      }

      await up();

      const protectedUrl = async (file: UploadedFile) =>
        `${config.host.website}/api/files/${(await reload(file)).publicId}`;
      expect((await queryExpenseFiles(groupA.expense)).attachedFiles).to.deep.eq([
        { url: await protectedUrl(groupA.file) },
      ]);
      expect((await queryExpenseFiles(groupD.expense)).items).to.deep.eq([{ url: await protectedUrl(groupD.file) }]);
      expect((await queryExpenseFiles(groupE.expense)).invoiceFile).to.deep.eq({
        url: await protectedUrl(groupE.file),
      });

      for (const { file } of [groupA, groupD, groupE]) {
        const adminResponse = await requestFile(file, collectiveAdmin);
        expect(adminResponse._getStatusCode()).to.eq(307);
        expect(adminResponse._getRedirectUrl()).to.eq(`${urlOf(file)}?signed`);
        expect((await requestFile(file, otherUser))._getStatusCode()).to.eq(403);
        expect((await requestFile(file, null))._getStatusCode()).to.eq(403);
      }
    });
  });
});
