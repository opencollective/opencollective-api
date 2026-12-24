import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect } from 'chai';
import config from 'config';
import moment from 'moment';
import { createSandbox, SinonStub } from 'sinon';
import { v4 as uuid } from 'uuid';

import { getProgram, main } from '../../../scripts/uploaded-files/trash-legacy-files-in-s3';
import * as awsS3 from '../../../server/lib/awsS3';
import models, { sequelize } from '../../../server/models';
import {
  fakeCollective,
  fakeExpense,
  fakeExpenseAttachedFile,
  fakeExpenseItem,
  fakeOpenCollectiveS3URL,
  fakeUploadedFile,
} from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

/** The real listing, for the test with the S3 server */
const listFilesInS3 = awsS3.listFilesInS3;

describe('scripts/uploaded-files/trash-legacy-files-in-s3', () => {
  const parse = (...args: string[]) => getProgram().exitOverride().parse(args, { from: 'user' }).opts();

  it('keeps its options, --ignoreDeprecation included, and adds a grace period of 60 days', () => {
    expect(parse()).to.deep.eq({ concurrency: 3, olderThan: 60 });
    expect(
      parse('--ignoreDeprecation', '--ignoreCache', '--includeSoftDeleted', '--onlyRootFolder', '--concurrency', '5'),
    ).to.deep.eq({
      ignoreDeprecation: true,
      ignoreCache: true,
      includeSoftDeleted: true,
      onlyRootFolder: true,
      concurrency: 5,
      olderThan: 60,
    });
    expect(parse('--olderThan', '30').olderThan).to.eq(30);
  });

  it('refuses invalid numbers', () => {
    expect(() => parse('--olderThan', 'abc')).to.throw();
    expect(() => parse('--concurrency', '0')).to.throw();
  });

  describe('main', () => {
    const sandbox = createSandbox();
    let outputDir: string;
    let s3Objects: Array<{ Key: string; LastModified: Date }>;
    let listFilesInS3Stub: SinonStub;
    let trashObjectFromS3: SinonStub;

    beforeEach(async () => {
      await resetTestDB();
      outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trash-legacy-files-in-s3-'));
      s3Objects = [];
      listFilesInS3Stub = sandbox.stub(awsS3, 'listFilesInS3').callsFake(async () => s3Objects);
      trashObjectFromS3 = sandbox.stub(awsS3, 'trashObjectFromS3').resolves();
    });

    afterEach(() => {
      sandbox.restore();
      fs.rmSync(outputDir, { recursive: true, force: true });
    });

    const daysAgo = (days: number) => moment().subtract(days, 'days').toDate();
    const run = (options: Partial<Parameters<typeof main>[0]> = {}) =>
      main({ dryRun: false, ignoreCache: true, outputDir, ...options });
    const trashed = () => trashObjectFromS3.getCalls().map(({ args }) => ({ key: args[0].key, trashType: args[1] }));

    /** Adds an object to the bucket, modified long ago unless said otherwise */
    const addObject = (key: string, lastModified = daysAgo(100)): string => {
      s3Objects.push({ Key: key, LastModified: lastModified });
      return key;
    };

    /** A key like the ones of the uploads */
    const newKey = (fileName = `${uuid()}.pdf`) => `expense-item/${uuid()}/${fileName}`;

    /** URLs of `uploadToS3` (`getS3URL`): `encodeURIComponent` on the last segment, which keeps `(` and `)` */
    const uploadURL = (key: string) => awsS3.getS3URL(config.aws.s3.bucket, key);

    /** URLs of `streamToS3` (`@aws-sdk/lib-storage`): every segment encoded, `(` and `)` included */
    const streamURL = (key: string) => {
      const encode = (segment: string) =>
        encodeURIComponent(segment).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
      return fakeOpenCollectiveS3URL({ key: key.split('/').map(encode).join('/') });
    };

    // Raw queries: the models' hooks must not touch the files
    const softDelete = (table: 'Expenses' | 'ExpenseItems' | 'UploadedFiles', id: number, deletedAt: Date) =>
      sequelize.query(`UPDATE "${table}" SET "deletedAt" = :deletedAt WHERE "id" = :id`, {
        replacements: { id, deletedAt },
      });

    /** A row for `key`, soft-deleted on `deletedAt` if given */
    const fakeFile = async (
      key: string,
      { url = uploadURL(key), deletedAt }: { url?: string; deletedAt?: Date } = {},
    ) => {
      const file = await fakeUploadedFile({ url, kind: 'EXPENSE_ITEM', createdAt: daysAgo(100) });
      if (deletedAt) {
        await softDelete('UploadedFiles', file.id, deletedAt);
      }

      return file;
    };

    const day = (date: Date) => moment.utc(date).format('YYYY-MM-DD');

    it('never trashes a soft-deleted file that a live expense item or attached file uses, and reports it', async () => {
      const itemKey = addObject(newKey());
      const itemFile = await fakeFile(itemKey, { deletedAt: daysAgo(90) });
      const item = await fakeExpenseItem({ url: uploadURL(itemKey) });
      const attachedFileKey = addObject(`${uuid()}.pdf`);
      const attachedFileFile = await fakeFile(attachedFileKey, { deletedAt: daysAgo(90) });
      const attachedFile = await fakeExpenseAttachedFile({ url: uploadURL(attachedFileKey) });

      const summary = await run({ includeSoftDeleted: true });

      expect(trashObjectFromS3.called).to.be.false;
      expect(summary.toTrash).to.be.empty;
      expect(summary.inUse).to.eqInAnyOrder([
        {
          key: itemKey,
          deletedFileIds: [itemFile.id],
          hasLiveReference: true,
          references: [`ExpenseItems.url #${item.id}`],
        },
        {
          key: attachedFileKey,
          deletedFileIds: [attachedFileFile.id],
          hasLiveReference: true,
          references: [`ExpenseAttachedFiles.url #${attachedFile.id}`],
        },
      ]);
    });

    it('keeps a soft-deleted file used by an expense deleted during the grace period', async () => {
      const recentKey = addObject(newKey());
      const recentFile = await fakeFile(recentKey, { deletedAt: daysAgo(90) });
      const recentItem = await fakeExpenseItem({ url: uploadURL(recentKey) });
      const recentDeletion = daysAgo(5);
      await softDelete('Expenses', recentItem.ExpenseId, recentDeletion);
      const oldKey = addObject(newKey());
      const oldFile = await fakeFile(oldKey, { deletedAt: daysAgo(90) });
      const oldItem = await fakeExpenseItem({ url: uploadURL(oldKey) });
      await softDelete('Expenses', oldItem.ExpenseId, daysAgo(100));

      const summary = await run({ includeSoftDeleted: true });

      expect(trashed()).to.deep.eq([{ key: oldKey, trashType: 'deleted' }]);
      expect(summary.trashed).to.deep.eq([{ key: oldKey, trashType: 'deleted', deletedFileIds: [oldFile.id] }]);
      expect(summary.inUse).to.deep.eq([
        {
          key: recentKey,
          deletedFileIds: [recentFile.id],
          hasLiveReference: false,
          references: [`ExpenseItems.url #${recentItem.id} (deleted on ${day(recentDeletion)})`],
        },
      ]);

      // With a shorter grace period
      trashObjectFromS3.resetHistory();
      await run({ includeSoftDeleted: true, olderThan: 3 });
      expect(trashed()).to.have.deep.members([
        { key: recentKey, trashType: 'deleted' },
        { key: oldKey, trashType: 'deleted' },
      ]);
    });

    it('trashes a soft-deleted file that nothing uses as `deleted`, only with --includeSoftDeleted', async () => {
      const key = addObject(newKey());
      const file = await fakeFile(key, { deletedAt: daysAgo(90) });

      const summary = await run();

      expect(trashObjectFromS3.called).to.be.false;
      expect(summary.toTrash).to.be.empty;
      expect(summary.softDeleted).to.deep.eq([{ key, deletedFileIds: [file.id] }]);

      const summaryWithSoftDeleted = await run({ includeSoftDeleted: true });

      expect(trashObjectFromS3.firstCall.args).to.deep.eq([{ bucket: config.aws.s3.bucket, key }, 'deleted']);
      expect(summaryWithSoftDeleted.trashed).to.deep.eq([{ key, trashType: 'deleted', deletedFileIds: [file.id] }]);
      expect(summaryWithSoftDeleted.softDeleted).to.be.empty;
    });

    it('keeps a file whose last uploaded file was deleted during the grace period, even with --includeSoftDeleted', async () => {
      // Two rows for one key, the last one deleted 5 days ago
      const recentKey = addObject(newKey('Receipt (1).pdf'));
      const firstFile = await fakeFile(recentKey, { url: uploadURL(recentKey), deletedAt: daysAgo(90) });
      const lastDeletion = daysAgo(5);
      const lastFile = await fakeFile(recentKey, { url: streamURL(recentKey), deletedAt: lastDeletion });
      const oldKey = addObject(newKey());
      const oldFile = await fakeFile(oldKey, { deletedAt: daysAgo(90) });

      const summary = await run({ includeSoftDeleted: true });

      expect(trashed()).to.deep.eq([{ key: oldKey, trashType: 'deleted' }]);
      expect(summary.recentlyDeleted).to.deep.eq([
        { key: recentKey, deletedFileIds: [firstFile.id, lastFile.id], lastDeletedAt: lastDeletion },
      ]);
      expect(summary.softDeleted).to.be.empty;
      const report = JSON.parse(fs.readFileSync(path.join(outputDir, 'files-to-delete.json'), 'utf8'));
      expect(report.recentlyDeleted[0].lastDeletedAt).to.eq(lastDeletion.toISOString());

      // Without --includeSoftDeleted, the files deleted before the grace period are reported apart
      const summaryWithoutSoftDeleted = await run();
      expect(summaryWithoutSoftDeleted.softDeleted).to.deep.eq([{ key: oldKey, deletedFileIds: [oldFile.id] }]);
      expect(summaryWithoutSoftDeleted.recentlyDeleted.map(object => object.key)).to.deep.eq([recentKey]);

      // With a shorter grace period
      trashObjectFromS3.resetHistory();
      const summaryWithShorterGracePeriod = await run({ includeSoftDeleted: true, olderThan: 3 });
      expect(trashed()).to.have.deep.members([
        { key: recentKey, trashType: 'deleted' },
        { key: oldKey, trashType: 'deleted' },
      ]);
      expect(summaryWithShorterGracePeriod.recentlyDeleted).to.be.empty;
    });

    it('never trashes a file that has a live row, used or not', async () => {
      const unusedKey = addObject(`${uuid()}.png`);
      await fakeFile(unusedKey);
      const usedKey = addObject(newKey());
      await fakeFile(usedKey);
      await fakeExpenseItem({ url: uploadURL(usedKey) });

      const summary = await run({ includeSoftDeleted: true });

      expect(trashObjectFromS3.called).to.be.false;
      expect(summary.recorded).to.eq(2);
      expect(summary.inUse).to.be.empty;
    });

    it('never trashes a file that has no row but is referenced, and reports it', async () => {
      const itemKey = addObject(newKey());
      const item = await fakeExpenseItem({ url: uploadURL(itemKey) });
      const avatarKey = addObject(`${uuid()}.png`);
      const collective = await fakeCollective({ image: uploadURL(avatarKey) });
      // A copy left in the data of a submitted draft does not make the file needed, but it is not deleted either
      const staleDraftKey = addObject(newKey());
      const expense = await fakeExpense({
        status: 'PENDING',
        items: [],
        data: { items: [{ url: uploadURL(staleDraftKey) }] },
      });

      const summary = await run();

      expect(trashObjectFromS3.called).to.be.false;
      expect(summary.inUse).to.eqInAnyOrder([
        { key: itemKey, deletedFileIds: [], hasLiveReference: true, references: [`ExpenseItems.url #${item.id}`] },
        {
          key: avatarKey,
          deletedFileIds: [],
          hasLiveReference: true,
          references: [`Collectives.image #${collective.id}`],
        },
        {
          key: staleDraftKey,
          deletedFileIds: [],
          hasLiveReference: false,
          references: [`Expenses.data.items[].url #${expense.id} (stale draft copy)`],
        },
      ]);
    });

    it('trashes a file that has no row and no reference in use as `neverRecorded`', async () => {
      const unusedKey = addObject(newKey());
      const oldReferenceKey = addObject(newKey());
      const oldItem = await fakeExpenseItem({ url: uploadURL(oldReferenceKey) });
      await softDelete('ExpenseItems', oldItem.id, daysAgo(100));
      await fakeFile(newKey()); // Not in the bucket

      const summary = await run();

      expect(trashed()).to.have.deep.members([
        { key: unusedKey, trashType: 'neverRecorded' },
        { key: oldReferenceKey, trashType: 'neverRecorded' },
      ]);
      expect(summary.trashed).to.have.deep.members([
        { key: unusedKey, trashType: 'neverRecorded', deletedFileIds: [] },
        { key: oldReferenceKey, trashType: 'neverRecorded', deletedFileIds: [] },
      ]);
      expect(summary.errors).to.be.empty;
    });

    it('matches the rows and references of a key with parentheses, whether their URL encodes them or not', async () => {
      const fileName = 'Receipt (1).pdf';
      // Uploaded with `uploadToS3`
      const uploadedKey = addObject(newKey(fileName));
      await fakeFile(uploadedKey, { url: uploadURL(uploadedKey) });
      // Uploaded with `streamToS3`
      const streamedKey = addObject(newKey(fileName));
      await fakeFile(streamedKey, { url: streamURL(streamedKey) });
      // Two rows for one key: a soft-deleted one with `(`, a live one with `%28`
      const twoRowsKey = addObject(newKey(fileName));
      await fakeFile(twoRowsKey, { url: uploadURL(twoRowsKey), deletedAt: daysAgo(90) });
      await fakeFile(twoRowsKey, { url: streamURL(twoRowsKey) });
      // A soft-deleted row with `(`, used by an item with `%28`
      const referencedKey = addObject(newKey(fileName));
      const referencedFile = await fakeFile(referencedKey, { url: uploadURL(referencedKey), deletedAt: daysAgo(90) });
      const item = await fakeExpenseItem({ url: streamURL(referencedKey) });

      expect(uploadURL(uploadedKey)).to.match(/\/Receipt%20\(1\)\.pdf$/);
      expect(streamURL(streamedKey)).to.match(/\/Receipt%20%281%29\.pdf$/);

      const summary = await run({ includeSoftDeleted: true });

      expect(trashObjectFromS3.called).to.be.false;
      expect(summary.recorded).to.eq(3);
      expect(summary.inUse).to.deep.eq([
        {
          key: referencedKey,
          deletedFileIds: [referencedFile.id],
          hasLiveReference: true,
          references: [`ExpenseItems.url #${item.id}`],
        },
      ]);
    });

    it('matches keys with a literal `%`, and trashes them under their exact key', async () => {
      const recordedKey = addObject(newKey('100% refund.pdf')); // `100%25%20refund.pdf` in its URL
      await fakeFile(recordedKey);
      const folderKey = addObject(`legacy-100%/${uuid()}.pdf`); // `getS3URL` leaves folders as they are
      await models.UploadedFile.create(
        { url: uploadURL(folderKey), kind: 'EXPENSE_ITEM', fileType: 'application/pdf' },
        { validate: false },
      );
      const encodedLookingKey = addObject(newKey('%41%42 50%off.pdf'));
      const unrecordedKey = addObject(newKey('50%off.pdf'));

      const summary = await run();

      expect(uploadURL(folderKey)).to.contain('/legacy-100%/');
      expect(summary.recorded).to.eq(2);
      expect(trashed()).to.have.deep.members([
        { key: encodedLookingKey, trashType: 'neverRecorded' },
        { key: unrecordedKey, trashType: 'neverRecorded' },
      ]);
    });

    it('leaves alone the recent files, the files in the trash and the ignored files', async () => {
      addObject(newKey(), daysAgo(3));
      addObject(`trash/neverRecorded/${newKey()}`);
      addObject('robots.txt');

      const summary = await run({ includeSoftDeleted: true });

      expect(trashObjectFromS3.called).to.be.false;
      expect(summary.toTrash).to.be.empty;
    });

    it('only looks at the files at the root of the bucket with --onlyRootFolder', async () => {
      const rootKey = addObject(`${uuid()}.png`);
      addObject(newKey());

      const summary = await run({ onlyRootFolder: true });

      expect(trashed()).to.deep.eq([{ key: rootKey, trashType: 'neverRecorded' }]);
      expect(summary.toTrash.map(object => object.key)).to.deep.eq([rootKey]);
    });

    it('trashes nothing in dry run, and reports what it would trash', async () => {
      const deletedKey = addObject(newKey());
      const deletedFile = await fakeFile(deletedKey, { deletedAt: daysAgo(90) });
      const unrecordedKey = addObject(newKey());

      const summary = await run({ dryRun: true, includeSoftDeleted: true });

      expect(trashObjectFromS3.called).to.be.false;
      expect(summary.trashed).to.be.empty;
      const toTrash = [
        { key: deletedKey, trashType: 'deleted', deletedFileIds: [deletedFile.id] },
        { key: unrecordedKey, trashType: 'neverRecorded', deletedFileIds: [] },
      ];
      expect(summary.toTrash).to.have.deep.members(toTrash);
      const report = JSON.parse(fs.readFileSync(path.join(outputDir, 'files-to-delete.json'), 'utf8'));
      expect(report.toTrash).to.have.deep.members(toTrash);
    });

    it('goes on when a file cannot be trashed, and reports it', async () => {
      const [firstKey, failingKey, lastKey] = [newKey(), newKey(), newKey()].map(key => addObject(key));
      const goneKey = addObject(newKey()); // E.g. trashed by a previous run, still in the cache
      trashObjectFromS3.callsFake(async ({ key }: awsS3.S3ObjectLocation) => {
        if (key === failingKey) {
          throw new Error('Access Denied');
        } else if (key === goneKey) {
          throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
        }
      });

      const summary = await run({ concurrency: 1 });

      expect(trashObjectFromS3.callCount).to.eq(4);
      expect(summary.trashed.map(object => object.key)).to.have.members([firstKey, lastKey]);
      expect(summary.missing).to.deep.eq([goneKey]);
      expect(summary.errors).to.deep.eq([{ key: failingKey, error: 'Access Denied' }]);
      const report = JSON.parse(fs.readFileSync(path.join(outputDir, 'files-to-delete.json'), 'utf8'));
      expect(report.errors).to.deep.eq(summary.errors);
    });

    it('creates the output folder, and lists the bucket again only with --ignoreCache', async () => {
      const nestedOutputDir = path.join(outputDir, 'missing', 'folder');
      const key = addObject(newKey());

      await run({ dryRun: true, ignoreCache: false, outputDir: nestedOutputDir });
      s3Objects = [];
      const fromCache = await run({ dryRun: true, ignoreCache: false, outputDir: nestedOutputDir });

      expect(listFilesInS3Stub.calledOnce).to.be.true;
      expect(fromCache.toTrash.map(object => object.key)).to.deep.eq([key]);
      expect(fs.existsSync(path.join(nestedOutputDir, 's3-files.json'))).to.be.true;

      const listedAgain = await run({ dryRun: true, ignoreCache: true, outputDir: nestedOutputDir });
      expect(listFilesInS3Stub.calledTwice).to.be.true;
      expect(listedAgain.toTrash).to.be.empty;
    });

    /** The objects as `listFilesInS3` gives them, with every field */
    const withAllFields = (objects: typeof s3Objects) =>
      objects.map(object => ({
        ...object,
        ETag: `"${uuid()}"`,
        ChecksumAlgorithm: ['CRC64NVME'],
        Size: 1234,
        StorageClass: 'STANDARD',
      }));

    it('caches only the key and the date of the objects, without indentation', async () => {
      const key = addObject(newKey());
      listFilesInS3Stub.callsFake(async () => withAllFields(s3Objects));

      await run({ dryRun: true, ignoreCache: false });

      const cache = fs.readFileSync(path.join(outputDir, 's3-files.json'), 'utf8');
      expect(cache).to.eq(JSON.stringify([{ Key: key, LastModified: s3Objects[0].LastModified }]));
    });

    it('reads the cache of a previous version, with every field of the objects, indented', async () => {
      const oldKey = newKey();
      const recentKey = newKey();
      const listing = withAllFields([
        { Key: oldKey, LastModified: daysAgo(100) },
        { Key: recentKey, LastModified: daysAgo(3) },
      ]);
      fs.writeFileSync(path.join(outputDir, 's3-files.json'), JSON.stringify(listing, null, 2));

      const summary = await run({ dryRun: true, ignoreCache: false });

      expect(listFilesInS3Stub.called).to.be.false;
      // The recent object is left alone: its date is read from the cache
      expect(summary.toTrash).to.deep.eq([{ key: oldKey, trashType: 'neverRecorded', deletedFileIds: [] }]);
    });

    describe('with the S3 server', () => {
      before(function () {
        if (!awsS3.checkS3Configured()) {
          this.skip();
        }
      });

      it('matches a file uploaded with streamToS3, whose URL encodes its parentheses, then trashes it', async () => {
        const bucket = config.aws.s3.bucket;
        const folder = `test-trash-legacy-files-in-s3/${uuid()}/`;
        const key = `${folder}Export (1) 100%.csv`;
        const trashKey = awsS3.getS3TrashKey(key, 'deleted');
        try {
          const upload = awsS3.streamToS3({ Bucket: bucket, Key: key, Body: 'a,b\n', ContentType: 'text/csv' });
          const { Location } = await upload.done();
          expect(Location).to.contain('/Export%20%281%29%20100%25.csv');
          const file = await fakeUploadedFile({ url: Location, kind: 'TRANSACTIONS_CSV_EXPORT' });
          // The objects of this test, as if they were uploaded long ago
          listFilesInS3Stub.callsFake(async () =>
            (await listFilesInS3(bucket, folder)).map(object => ({ ...object, LastModified: daysAgo(100) })),
          );
          // Without Glacier, which the local S3 server does not have
          trashObjectFromS3.callsFake((object: awsS3.S3ObjectLocation, trashType: awsS3.TrashType) =>
            awsS3.moveObjectInS3(object, awsS3.getS3TrashKey(object.key, trashType)),
          );

          const summary = await run({ includeSoftDeleted: true });

          expect(summary.recorded).to.eq(1);
          expect(trashObjectFromS3.called).to.be.false;

          await softDelete('UploadedFiles', file.id, daysAgo(90)); // Before the grace period
          const summaryOnceDeleted = await run({ includeSoftDeleted: true });

          expect(summaryOnceDeleted.trashed).to.deep.eq([{ key, trashType: 'deleted', deletedFileIds: [file.id] }]);
          expect(await listFilesInS3(bucket, folder)).to.be.empty;
          expect((await listFilesInS3(bucket, awsS3.getS3TrashKey(folder, 'deleted'))).map(o => o.Key)).to.deep.eq([
            trashKey,
          ]);
        } finally {
          // Wherever a failure left the object
          const folders = [
            folder,
            awsS3.getS3TrashKey(folder, 'deleted'),
            awsS3.getS3TrashKey(folder, 'neverRecorded'),
          ];
          for (const prefix of folders) {
            for (const object of await listFilesInS3(bucket, prefix)) {
              await awsS3.permanentlyDeleteFileFromS3(bucket, object.Key);
            }
          }
        }
      });
    });
  });
});
