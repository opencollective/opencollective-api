import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect } from 'chai';
import config from 'config';
import moment from 'moment';
import { createSandbox, SinonStub } from 'sinon';
import { v4 as uuid } from 'uuid';

import { getProgram, main } from '../../../scripts/uploaded-files/empty-trash';
import * as awsS3 from '../../../server/lib/awsS3';
import { sequelize } from '../../../server/models';
import {
  fakeExpenseAttachedFile,
  fakeExpenseItem,
  fakeOpenCollectiveS3URL,
  fakeUploadedFile,
} from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('scripts/uploaded-files/empty-trash', () => {
  const parse = (...args: string[]) => getProgram().exitOverride().parse(args, { from: 'user' }).opts();

  it('has a grace period of 60 days for the references', () => {
    expect(parse()).to.deep.eq({ olderThan: 60, concurrency: 3 });
    expect(parse('--olderThan', '30', '--concurrency', '5')).to.deep.eq({ olderThan: 30, concurrency: 5 });
    expect(() => parse('--olderThan', 'abc')).to.throw();
  });

  describe('main', () => {
    const sandbox = createSandbox();
    let outputDir: string;
    let s3Objects: Array<{ Key: string; LastModified: Date }>;
    let listFilesInS3: SinonStub;
    let permanentlyDeleteFileFromS3: SinonStub;

    beforeEach(async () => {
      await resetTestDB();
      outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-trash-'));
      s3Objects = [];
      listFilesInS3 = sandbox.stub(awsS3, 'listFilesInS3').callsFake(async () => s3Objects);
      permanentlyDeleteFileFromS3 = sandbox.stub(awsS3, 'permanentlyDeleteFileFromS3').resolves();
    });

    afterEach(() => {
      sandbox.restore();
      fs.rmSync(outputDir, { recursive: true, force: true });
    });

    const run = (options: Partial<Parameters<typeof main>[0]> = {}) => main({ dryRun: false, outputDir, ...options });
    const deleted = () => permanentlyDeleteFileFromS3.getCalls().map(({ args }) => args[1]);
    const monthsAgo = (months: number) => moment().subtract(months, 'months').toDate();
    const daysAgo = (days: number) => moment().subtract(days, 'days').toDate();

    /** A key like the ones of the uploads */
    const newKey = (fileName = `${uuid()}.pdf`) => `expense-item/${uuid()}/${fileName}`;
    const uploadURL = (key: string) => awsS3.getS3URL(config.aws.s3.bucket, key);

    /** Adds an object to the trash, moved there 2 years ago unless said otherwise. Returns its key in the trash. */
    const addTrashedObject = (key: string, trashType: awsS3.TrashType = 'deleted', lastModified = monthsAgo(24)) => {
      const trashKey = awsS3.getS3TrashKey(key, trashType);
      s3Objects.push({ Key: trashKey, LastModified: lastModified });
      return trashKey;
    };

    const fakeFile = async (key: string, { url = uploadURL(key), deleted = false } = {}) => {
      const file = await fakeUploadedFile({ url, kind: 'EXPENSE_ITEM', createdAt: monthsAgo(30) });
      if (deleted) {
        await file.destroy();
      }

      return file;
    };

    it('deletes the files trashed more than 20 months ago that nothing needs anymore', async () => {
      const deletedFileKey = newKey();
      await fakeFile(deletedFileKey, { deleted: true });
      const deletedFile = addTrashedObject(deletedFileKey, 'deleted');
      const neverRecorded = addTrashedObject(newKey(), 'neverRecorded');
      const oldItemKey = newKey();
      const oldItem = await fakeExpenseItem({ url: uploadURL(oldItemKey) });
      await sequelize.query(`UPDATE "Expenses" SET "deletedAt" = :deletedAt WHERE "id" = :id`, {
        replacements: { id: oldItem.ExpenseId, deletedAt: daysAgo(100) },
      });
      const usedLongAgo = addTrashedObject(oldItemKey, 'neverRecorded');
      addTrashedObject(newKey(), 'deleted', monthsAgo(19));

      const summary = await run();

      expect(listFilesInS3.firstCall.args).to.deep.eq([config.aws.s3.bucket, 'trash/']);
      expect(permanentlyDeleteFileFromS3.alwaysCalledWith(config.aws.s3.bucket)).to.be.true;
      expect(deleted()).to.have.members([deletedFile, neverRecorded, usedLongAgo]);
      expect(summary.deleted).to.have.members([deletedFile, neverRecorded, usedLongAgo]);
      expect(summary.recent).to.eq(1);
      expect(summary.kept).to.be.empty;
      expect(summary.errors).to.be.empty;
    });

    it('keeps an old trashed file whose original has a live row, whatever its URL, and reports it', async () => {
      const key = newKey('Invoice (2).pdf');
      // Recorded again from a URL that encodes the parentheses (`streamToS3`), after a first row was deleted
      await fakeFile(key, { deleted: true });
      await fakeFile(key, {
        url: fakeOpenCollectiveS3URL({ key: key.replace('(2)', '%282%29').replaceAll(' ', '%20') }),
      });
      const trashKey = addTrashedObject(key, 'deleted');

      const summary = await run();

      expect(permanentlyDeleteFileFromS3.called).to.be.false;
      expect(summary.kept).to.deep.eq([{ key: trashKey, originalKey: key, reason: 'recorded', references: [] }]);
    });

    it('keeps an old trashed file whose original a reference uses, and reports it', async () => {
      const itemKey = newKey();
      await fakeFile(itemKey, { deleted: true });
      const item = await fakeExpenseItem({ url: uploadURL(itemKey) });
      const itemTrashKey = addTrashedObject(itemKey, 'deleted');
      const attachedFileKey = `${uuid()}.pdf`;
      const attachedFile = await fakeExpenseAttachedFile({ url: uploadURL(attachedFileKey) });
      const deletion = daysAgo(5); // During the grace period
      await sequelize.query(`UPDATE "Expenses" SET "deletedAt" = :deletion WHERE "id" = :id`, {
        replacements: { id: attachedFile.ExpenseId, deletion },
      });
      const attachedFileTrashKey = addTrashedObject(attachedFileKey, 'neverRecorded');

      const summary = await run();

      expect(permanentlyDeleteFileFromS3.called).to.be.false;
      expect(summary.kept).to.eqInAnyOrder([
        { key: itemTrashKey, originalKey: itemKey, reason: 'inUse', references: [`ExpenseItems.url #${item.id}`] },
        {
          key: attachedFileTrashKey,
          originalKey: attachedFileKey,
          reason: 'inUse',
          references: [
            `ExpenseAttachedFiles.url #${attachedFile.id} (deleted on ${moment.utc(deletion).format('YYYY-MM-DD')})`,
          ],
        },
      ]);

      // Once the grace period is over
      const summaryWithShorterGracePeriod = await run({ olderThan: 3 });
      expect(summaryWithShorterGracePeriod.deleted).to.deep.eq([attachedFileTrashKey]);
    });

    it('never deletes the files outside the trash folders', async () => {
      const otherFile = `trash/other/${uuid()}.pdf`;
      s3Objects.push({ Key: otherFile, LastModified: monthsAgo(24) });

      const summary = await run();

      expect(permanentlyDeleteFileFromS3.called).to.be.false;
      expect(summary.unknown).to.deep.eq([otherFile]);
    });

    it('deletes nothing in dry run, and reports what it would delete', async () => {
      const unused = addTrashedObject(newKey(), 'neverRecorded');
      const usedKey = newKey();
      await fakeFile(usedKey);
      const used = addTrashedObject(usedKey, 'deleted');

      const summary = await run({ dryRun: true });

      expect(permanentlyDeleteFileFromS3.called).to.be.false;
      expect(summary.toDelete).to.deep.eq([unused]);
      expect(summary.deleted).to.be.empty;
      expect(summary.kept.map(object => object.key)).to.deep.eq([used]);
      const report = JSON.parse(fs.readFileSync(path.join(outputDir, 'empty-trash.json'), 'utf8'));
      expect(report.toDelete).to.deep.eq([unused]);
    });

    it('goes on when a file cannot be deleted, and reports it', async () => {
      const [first, failing, last] = [newKey(), newKey(), newKey()].map(key => addTrashedObject(key, 'neverRecorded'));
      permanentlyDeleteFileFromS3.callsFake(async (bucket: string, key: string) => {
        if (key === failing) {
          throw new Error('Access Denied');
        }
      });

      const summary = await run({ concurrency: 1 });

      expect(permanentlyDeleteFileFromS3.callCount).to.eq(3);
      expect(summary.deleted).to.have.members([first, last]);
      expect(summary.errors).to.deep.eq([{ key: failing, error: 'Access Denied' }]);
    });
  });
});
