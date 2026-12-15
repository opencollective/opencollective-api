import { expect } from 'chai';
import config from 'config';
import moment from 'moment';
import { createSandbox, SinonStub } from 'sinon';
import { v4 as uuid } from 'uuid';

import { getProgram, main } from '../../../scripts/uploaded-files/record-existing-files';
import * as awsS3 from '../../../server/lib/awsS3';
import logger from '../../../server/lib/logger';
import models, { sequelize } from '../../../server/models';
import UploadedFile from '../../../server/models/UploadedFile';
import {
  fakeCollective,
  fakeComment,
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

  // Raw queries: the models would not take every spelling
  const setText = (
    table: 'Collectives' | 'Comments' | 'ExpenseAttachedFiles' | 'ExpenseItems',
    column: 'backgroundImage' | 'html' | 'url',
    id: number,
    value: string,
  ) => sequelize.query(`UPDATE "${table}" SET "${column}" = :value WHERE "id" = :id`, { replacements: { id, value } });

  /** A URL used by a deleted expense item and by a live attached file (group A), with where it is referenced */
  const fakeURLUsedByDeletedItemAndAttachedFile = async () => {
    const url = fakeRootURL();
    const item = await fakeExpenseItem({ url });
    await softDelete('ExpenseItems', item.id, daysAgo(10));
    const attachedFile = await fakeExpenseAttachedFile({ url });
    const references = [
      { source: 'ExpenseAttachedFiles.url', sourceId: attachedFile.id },
      { source: 'ExpenseItems.url', sourceId: item.id },
    ];
    return { url, attachedFile, references };
  };

  /** Same, with the soft-deleted `EXPENSE_ITEM` row that the previous version of the script recorded */
  const fakeSoftDeletedItemFileUsedByAttachedFile = async () => {
    const { url, references } = await fakeURLUsedByDeletedItemAndAttachedFile();
    const data = { recordedFrom: 'scripts/uploaded-files/record-existing-files.ts' };
    const file = await fakeUploadedFile({ url, kind: 'EXPENSE_ITEM', data });
    await file.destroy();
    return { file, references };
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
    const { url, attachedFile, references } = await fakeURLUsedByDeletedItemAndAttachedFile();

    const summary = await main({ dryRun: false });

    expect(summary.recorded).to.deep.eq([{ url, kind: 'EXPENSE_ATTACHED_FILE', deletedAt: null, references }]);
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
    const draft = await fakeExpense({ status: 'DRAFT', items: [], data: { attachedFiles: [{ url: draftFile }] } });
    const staleFile = fakeRootURL();
    const submitted = await fakeExpense({ status: 'APPROVED', items: [], data: { invoiceFile: { url: staleFile } } });

    const summary = await main({ dryRun: false });

    expect(summary.recorded).to.deep.eq([
      {
        url: draftFile,
        kind: 'EXPENSE_ATTACHED_FILE',
        deletedAt: null,
        references: [{ source: 'Expenses.data.attachedFiles[].url', sourceId: draft.id }],
      },
    ]);
    expect(summary.skipped).to.deep.eq([
      {
        url: staleFile,
        reason: 'onlyStaleDraftCopies',
        references: [{ source: 'Expenses.data.invoiceFile.url', sourceId: submitted.id }],
      },
    ]);
    expect(await findFile(staleFile)).to.be.null;
  });

  it('only fixes the URLs of rich text fields with --onlyLongText, looking at all their references', async () => {
    const image = fakeRootURL();
    const update = await fakeUpdate({ html: `<p><img src="${image}" /></p>` });
    const item = await fakeExpenseItem({ url: image });
    await softDelete('ExpenseItems', item.id, daysAgo(10));
    const attachedFile = fakeRootURL();
    await fakeExpenseAttachedFile({ url: attachedFile });

    const longTextSummary = await main({ dryRun: true, onlyLongText: true });
    expect(longTextSummary.recorded).to.deep.eq([
      {
        url: image,
        kind: 'UPDATE',
        deletedAt: null,
        references: [
          { source: 'ExpenseItems.url', sourceId: item.id },
          { source: 'Updates.html', sourceId: update.id },
        ],
      },
    ]);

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
    const missingAttachedFile = await fakeExpenseAttachedFile({ url: missingURL });
    getFileInfoFromS3.withArgs(missingURL).rejects(notFoundError());
    const failingURL = fakeRootURL();
    await fakeExpenseAttachedFile({ url: failingURL });
    getFileInfoFromS3.withArgs(failingURL).rejects(new Error('S3 is down'));
    const url = fakeRootURL();
    await fakeExpenseAttachedFile({ url });

    const summary = await main({ dryRun: false });

    expect(summary.skipped).to.deep.eq([
      {
        url: missingURL,
        reason: 'missingOnS3',
        references: [{ source: 'ExpenseAttachedFiles.url', sourceId: missingAttachedFile.id }],
      },
    ]);
    expect(summary.errors.map(error => [error.url, error.error.message])).to.deep.eq([[failingURL, 'S3 is down']]);
    expect(summary.recorded.map(file => file.url)).to.deep.eq([url]);
    expect(await findFile(missingURL)).to.be.null;
    expect(await findFile(failingURL)).to.be.null;
  });

  it('restores a soft-deleted item file used by a live attached file, as an attached file', async () => {
    const { file, references } = await fakeSoftDeletedItemFileUsedByAttachedFile();

    const summary = await main({ dryRun: false });

    expect(summary.restored).to.deep.eq([
      {
        id: file.id,
        url: file.getDataValue('url'),
        previousKind: 'EXPENSE_ITEM',
        kind: 'EXPENSE_ATTACHED_FILE',
        references,
      },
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
    const { file } = await fakeSoftDeletedItemFileUsedByAttachedFile();
    const { url: newURL } = await fakeURLUsedByDeletedItemAndAttachedFile();
    const filesCount = await models.UploadedFile.count({ paranoid: false });

    const summary = await main({ dryRun: true });

    expect(summary.restored.map(restored => restored.id)).to.deep.eq([file.id]);
    expect(summary.recorded.map(recorded => recorded.url)).to.deep.eq([newURL]);
    await expectUnchanged(file);
    expect(await models.UploadedFile.count({ paranoid: false })).to.eq(filesCount);
  });

  it('only reports the files to restore with --no-restore', async () => {
    const { file, references } = await fakeSoftDeletedItemFileUsedByAttachedFile();

    const summary = await main({ dryRun: false, restore: false });

    expect(summary.notRestored).to.deep.eq([
      { id: file.id, url: file.getDataValue('url'), reason: 'restoreDisabled', references },
    ]);
    expect(summary.restored).to.be.empty;
    await expectUnchanged(file);
  });

  it('does not restore a file missing on S3', async () => {
    const { file, references } = await fakeSoftDeletedItemFileUsedByAttachedFile();
    getFileInfoFromS3.withArgs(file.getDataValue('url')).rejects(notFoundError());

    const summary = await main({ dryRun: false });

    expect(summary.notRestored).to.deep.eq([
      { id: file.id, url: file.getDataValue('url'), reason: 'missingOnS3', references },
    ]);
    await expectUnchanged(file);
  });

  it('reports a deleted export used by a live expense file, without restoring it nor changing its kind', async () => {
    const file = await fakeUploadedFile({ kind: 'TRANSACTIONS_CSV_EXPORT' });
    await file.destroy();
    const attachedFile = await fakeExpenseAttachedFile({ url: file.getDataValue('url') });

    const summary = await main({ dryRun: false });

    expect(summary.notRestored).to.deep.eq([
      {
        id: file.id,
        url: file.getDataValue('url'),
        reason: 'kindMismatch',
        references: [{ source: 'ExpenseAttachedFiles.url', sourceId: attachedFile.id }],
      },
    ]);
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

  it('does not restore an expense file only used by rich text', async () => {
    const file = await fakeUploadedFile({ kind: 'EXPENSE_ITEM' });
    await file.destroy();
    const grant = await fakeExpense({ type: 'GRANT', items: [] });
    const html = `<p><img src="${file.getDataValue('url')}" /></p>`;
    const grantItem = await fakeExpenseItem({ ExpenseId: grant.id, description: html });
    const logs = sandbox.spy(logger, 'warn');

    const summary = await main({ dryRun: false });

    const references = [{ source: 'ExpenseItems.description', sourceId: grantItem.id }];
    expect(summary.notRestored).to.deep.eq([
      { id: file.id, url: file.getDataValue('url'), reason: 'noExactReference', references },
    ]);
    expect(summary.restored).to.be.empty;
    expect(getFileInfoFromS3.called).to.be.false;
    await expectUnchanged(file);
    const notRestoredLogs = logs.args.map(args => String(args[0])).filter(log => log.startsWith('Not restoring'));
    expect(notRestoredLogs).to.have.length(1);
    expect(notRestoredLogs[0]).to.include(`#${file.id}`);
    expect(notRestoredLogs[0]).to.include(`ExpenseItems.description #${grantItem.id}`);
  });

  describe('owner of the recorded files', () => {
    it('is the creator of an expense item, not of the rich text that uses the same file', async () => {
      const url = fakeRootURL();
      const html = `<p><img src="${url}" /></p>`;
      const comment = await fakeComment({ html });
      const grantItem = await fakeExpenseItem({ description: html }); // Rich text too, of the same kind
      const item = await fakeExpenseItem({ url });

      const summary = await main({ dryRun: false });

      expect(summary.recorded.map(file => [file.url, file.kind])).to.deep.eq([[url, 'EXPENSE_ITEM']]);
      const file = await findFile(url);
      expect(file.CreatedByUserId).to.eq(item.CreatedByUserId);
      expect([comment.CreatedByUserId, grantItem.CreatedByUserId]).to.not.include(item.CreatedByUserId);
    });

    it('is left empty when only rich text uses the file', async () => {
      const url = fakeRootURL();
      const comment = await fakeComment({ html: `<p><img src="${url}" /></p>` });

      const summary = await main({ dryRun: false });

      expect(summary.recorded.map(file => [file.url, file.kind])).to.deep.eq([[url, 'COMMENT']]);
      expect(comment.CreatedByUserId).to.be.a('number');
      expect((await findFile(url)).CreatedByUserId).to.be.null;
    });
  });

  describe('URLs of the same S3 object', () => {
    // S3 decodes the key from the path of the URL: these spellings point at the same objects
    const fakeSpellings = (extension: string) => {
      const folder = uuid();
      return {
        encoded: fakeOpenCollectiveS3URL({ key: `${folder}/sc%61n%281%29.${extension}` }),
        plain: fakeOpenCollectiveS3URL({ key: `${folder}/scan(1).${extension}` }),
      };
    };

    it('does not record a URL whose object has a row with another URL, deleted or not', async () => {
      const ofLiveFile = fakeSpellings('pdf');
      const liveFile = await fakeUploadedFile({ kind: 'EXPENSE_ATTACHED_FILE', url: ofLiveFile.plain });
      const attachedFile = await fakeExpenseAttachedFile({ url: ofLiveFile.encoded });
      const ofDeletedFile = fakeSpellings('png');
      const deletedFile = await fakeUploadedFile({ kind: 'EXPENSE_ITEM', url: ofDeletedFile.encoded });
      await deletedFile.destroy();
      const item = await fakeExpenseItem({ url: ofDeletedFile.plain });
      const logs = sandbox.spy(logger, 'warn');

      const summary = await main({ dryRun: false });

      expect(summary.skipped).to.have.deep.members([
        {
          url: ofLiveFile.encoded,
          reason: 'sameKeyAsUploadedFile',
          uploadedFileIds: [liveFile.id],
          references: [{ source: 'ExpenseAttachedFiles.url', sourceId: attachedFile.id }],
        },
        {
          url: ofDeletedFile.plain,
          reason: 'sameKeyAsUploadedFile',
          uploadedFileIds: [deletedFile.id],
          references: [{ source: 'ExpenseItems.url', sourceId: item.id }],
        },
      ]);
      expect(summary.recorded).to.be.empty;
      expect(summary.restored).to.be.empty;
      expect(getFileInfoFromS3.called).to.be.false;
      expect(await models.UploadedFile.count({ paranoid: false })).to.eq(2);
      await expectUnchanged(deletedFile);
      const notRecordedLogs = logs.args.map(args => String(args[0])).filter(log => log.startsWith('Not recording'));
      expect(notRecordedLogs).to.have.length(2);
      expect(notRecordedLogs.find(log => log.includes(`#${liveFile.id} ${ofLiveFile.plain}`))).to.exist;
      expect(notRecordedLogs.find(log => log.includes(`#${deletedFile.id} ${ofDeletedFile.encoded} (deleted)`))).to
        .exist;
    });

    it('records one URL per object, the first used outside rich text, else the first, in dry run too', async () => {
      // Its encoded URL comes first, but only a comment uses it
      const ofComment = fakeSpellings('png');
      const comment = await fakeComment({ html: `<p><img src="${ofComment.encoded}" /></p>` });
      const attachedFile = await fakeExpenseAttachedFile({ url: ofComment.plain });
      // Both used outside rich text
      const ofItems = fakeSpellings('pdf');
      const encodedItem = await fakeExpenseItem({ url: ofItems.encoded });
      const plainItem = await fakeExpenseItem({ url: ofItems.plain });

      const dryRunSummary = await main({ dryRun: true });
      const summary = await main({ dryRun: false });

      expect(summary.recorded.map(file => file.url)).to.have.members([ofComment.plain, ofItems.encoded]);
      expect(summary.skipped).to.have.deep.members([
        {
          url: ofComment.encoded,
          reason: 'sameKeyAsAnotherURL',
          recordedURL: ofComment.plain,
          references: [{ source: 'Comments.html', sourceId: comment.id }],
        },
        {
          url: ofItems.plain,
          reason: 'sameKeyAsAnotherURL',
          recordedURL: ofItems.encoded,
          references: [{ source: 'ExpenseItems.url', sourceId: plainItem.id }],
        },
      ]);
      expect(dryRunSummary.recorded).to.have.deep.members(summary.recorded);
      expect(dryRunSummary.skipped).to.have.deep.members(summary.skipped);
      expect((await findFile(ofComment.plain)).CreatedByUserId).to.eq(attachedFile.CreatedByUserId);
      expect((await findFile(ofItems.encoded)).CreatedByUserId).to.eq(encodedItem.CreatedByUserId);
      expect(await findFile(ofComment.encoded)).to.be.null;
      expect(await findFile(ofItems.plain)).to.be.null;
      const checkedOnS3 = getFileInfoFromS3.args.map(args => args[0]);
      expect(checkedOnS3).to.not.include(ofComment.encoded);
      expect(checkedOnS3).to.not.include(ofItems.plain);
    });

    it('records the URL of a live reference, even in rich text, over one only used by a deleted item', async () => {
      // Its encoded URL comes first, but only a deleted item uses it
      const { encoded, plain } = fakeSpellings('pdf');
      const item = await fakeExpenseItem({ url: encoded });
      await softDelete('ExpenseItems', item.id, daysAgo(10));
      const comment = await fakeComment({ html: `<p><img src="${plain}" /></p>` });
      const logs = sandbox.spy(logger, 'info');

      const summary = await main({ dryRun: false });

      const commentReferences = [{ source: 'Comments.html', sourceId: comment.id }];
      expect(summary.recorded).to.deep.eq([
        { url: plain, kind: 'COMMENT', deletedAt: null, references: commentReferences },
      ]);
      expect(summary.skipped).to.deep.eq([
        {
          url: encoded,
          reason: 'sameKeyAsAnotherURL',
          recordedURL: plain,
          references: [{ source: 'ExpenseItems.url', sourceId: item.id }],
        },
      ]);
      expect((await findFile(plain)).CreatedByUserId).to.be.null;
      expect(await findFile(encoded)).to.be.null;
      const notRecordedLogs = logs.args.map(args => String(args[0])).filter(log => log.startsWith('Not recording'));
      expect(notRecordedLogs).to.have.length(1);
      expect(notRecordedLogs[0]).to.include(`${encoded} from ExpenseItems.url #${item.id}`);
      expect(notRecordedLogs[0]).to.include(`${plain} is the URL to record for its S3 object`);
    });
  });

  describe('URLs whose path S3 reads differently', () => {
    it('does not record a URL whose path S3 reads as the key of another object, and reports it', async () => {
      const folder = `expense-invoice/${uuid()}`;
      const invoiceURL = fakeOpenCollectiveS3URL({ key: `${folder}/invoice.pdf` });
      await fakeUploadedFile({ kind: 'EXPENSE_INVOICE', url: invoiceURL });
      // `new URL()` resolves the dot segments, encoded or not, and reads `\` as `/`
      const keys = [`${folder}/x/../invoice.pdf`, `${folder}/x/%2E%2E/invoice.pdf`, `${folder}\\invoice.pdf`];
      const urls = keys.map(key => fakeOpenCollectiveS3URL({ key }));
      const comment = await fakeComment();
      await setText('Comments', 'html', comment.id, urls.map(url => `<img src="${url}" />`).join(''));
      const logs = sandbox.spy(logger, 'warn');

      const summary = await main({ dryRun: false });

      const references = [{ source: 'Comments.html', sourceId: comment.id }];
      expect(summary.skipped).to.have.deep.members(urls.map(url => ({ url, reason: 'unreadableURL', references })));
      expect(summary.recorded).to.be.empty;
      expect(summary.errors).to.be.empty;
      expect(getFileInfoFromS3.called).to.be.false;
      expect(await models.UploadedFile.count({ paranoid: false })).to.eq(1);
      const notRecordedLogs = logs.args.map(args => String(args[0])).filter(log => log.startsWith('Not recording'));
      expect(notRecordedLogs).to.have.length(3);
      for (const log of notRecordedLogs) {
        expect(log).to.include(`S3 reads its path as another key, "${folder}/invoice.pdf"`);
        expect(log).to.include(`The URL is to fix in Comments.html #${comment.id}`);
      }
    });

    it('does not record a URL whose path S3 cannot decode, nor picks it over another URL of its object', async () => {
      const folder = uuid();
      const malformedURL = fakeOpenCollectiveS3URL({ key: `${folder}/100%.pdf` }); // Comes before `%25` in URL order
      const encodedURL = fakeOpenCollectiveS3URL({ key: `${folder}/100%25.pdf` });
      const malformedItem = await fakeExpenseItem();
      await setText('ExpenseItems', 'url', malformedItem.id, malformedURL);
      const encodedItem = await fakeExpenseItem({ url: encodedURL });
      const logs = sandbox.spy(logger, 'warn');

      const summary = await main({ dryRun: false });

      expect(summary.recorded).to.deep.eq([
        {
          url: encodedURL,
          kind: 'EXPENSE_ITEM',
          deletedAt: null,
          references: [{ source: 'ExpenseItems.url', sourceId: encodedItem.id }],
        },
      ]);
      expect(summary.skipped).to.deep.eq([
        {
          url: malformedURL,
          reason: 'unreadableURL',
          references: [{ source: 'ExpenseItems.url', sourceId: malformedItem.id }],
        },
      ]);
      expect(summary.errors).to.be.empty;
      expect(getFileInfoFromS3.args).to.deep.eq([[encodedURL]]);
      expect(await findFile(malformedURL)).to.be.null;
      const notRecordedLogs = logs.args.map(args => String(args[0])).filter(log => log.startsWith('Not recording'));
      expect(notRecordedLogs).to.have.length(1);
      expect(notRecordedLogs[0]).to.include(`${malformedURL}: S3 cannot read its path`);
      expect(notRecordedLogs[0]).to.include(`ExpenseItems.url #${malformedItem.id}`);
    });
  });

  describe('on AWS', () => {
    const bucket = 'oc-test-files';
    const canonicalURL = (key: string) => `https://${bucket}.s3.us-west-1.amazonaws.com/${key}`;

    beforeEach(() => {
      sandbox.stub(config, 'aws').value({ s3: { bucket } });
    });

    it('records a file referenced with other spellings of its URL under its canonical URL, saying where', async () => {
      const key = `${uuid()}/an%20image.png`;
      const collective = await fakeCollective();
      const legacyURL = `http://${bucket}.s3-us-west-1.amazonaws.com/${key}`;
      await setText('Collectives', 'backgroundImage', collective.id, legacyURL);
      const comment = await fakeComment();
      await setText('Comments', 'html', comment.id, `<img src="https://s3.amazonaws.com/${bucket}/${key}" />`);
      const logs = sandbox.spy(logger, 'info');

      const summary = await main({ dryRun: false });

      const url = canonicalURL(key);
      const references = [
        { source: 'Collectives.backgroundImage', sourceId: collective.id },
        { source: 'Comments.html', sourceId: comment.id },
      ];
      expect(summary.recorded).to.deep.eq([{ url, kind: 'ACCOUNT_BANNER', deletedAt: null, references }]);
      expect(getFileInfoFromS3.args).to.deep.eq([[url]]); // HEAD on the canonical URL
      const file = await findFile(url);
      expect(file.kind).to.eq('ACCOUNT_BANNER');
      expect(file.CreatedByUserId).to.be.null;
      const recordedLogs = logs.args.map(args => String(args[0])).filter(log => log.startsWith('Recorded'));
      expect(recordedLogs).to.have.length(1);
      expect(recordedLogs[0]).to.include(url);
      expect(recordedLogs[0]).to.include(`Collectives.backgroundImage #${collective.id}, Comments.html #${comment.id}`);
      await collective.reload();
      expect(collective.backgroundImage).to.eq(legacyURL); // The references are left as written
    });

    it('restores a soft-deleted banner used with another spelling of its URL', async () => {
      const key = `${uuid()}.png`;
      const file = await fakeUploadedFile({ kind: 'ACCOUNT_BANNER', url: canonicalURL(key) });
      await file.destroy();
      const collective = await fakeCollective();
      await setText(
        'Collectives',
        'backgroundImage',
        collective.id,
        `https://s3-us-west-1.amazonaws.com/${bucket}/${key}`,
      );

      const summary = await main({ dryRun: false });

      expect(summary.restored.map(restored => [restored.id, restored.url, restored.kind])).to.deep.eq([
        [file.id, canonicalURL(key), 'ACCOUNT_BANNER'],
      ]);
      expect(getFileInfoFromS3.args).to.deep.eq([[canonicalURL(key)]]);
      await file.reload({ paranoid: false });
      expect(file.deletedAt).to.be.null;
    });

    it('does not restore a soft-deleted expense file used with other spellings of its URL only', async () => {
      const key = `${uuid()}.pdf`;
      const file = await fakeUploadedFile({ kind: 'EXPENSE_ITEM', url: canonicalURL(key) });
      await file.destroy();
      const otherSpellings = [
        `http://${bucket}.s3.us-west-1.amazonaws.com/${key}`,
        `https://${bucket}.s3-us-west-1.amazonaws.com/${key}`,
      ];
      const items = [];
      for (const url of otherSpellings) {
        const item = await fakeExpenseItem();
        await sequelize.query(`UPDATE "ExpenseItems" SET "url" = :url WHERE "id" = :id`, {
          replacements: { id: item.id, url },
        });
        items.push(item);
      }

      const summary = await main({ dryRun: false });

      expect(summary.notRestored).to.deep.eq([
        {
          id: file.id,
          url: canonicalURL(key),
          reason: 'noExactReference',
          references: items.map(item => ({ source: 'ExpenseItems.url', sourceId: item.id })),
        },
      ]);
      expect(summary.restored).to.be.empty;
      expect(getFileInfoFromS3.called).to.be.false;
      await expectUnchanged(file);
    });

    it('records the URL that a live reference outside rich text spells as stored, whatever the URL order', async () => {
      // Two objects with two URLs each: a live item uses one as stored, a live draft the other with another host
      const folder = uuid();
      const ofEncodedItem = { encoded: `${folder}/a%281%29.pdf`, plain: `${folder}/a(1).pdf` };
      const ofPlainItem = { encoded: `${folder}/b%281%29.pdf`, plain: `${folder}/b(1).pdf` };
      const otherHost = (key: string) => `http://${bucket}.s3.us-west-1.amazonaws.com/${key}`;
      const draft = await fakeExpense({
        status: 'DRAFT',
        items: [],
        data: { items: [{ url: otherHost(ofEncodedItem.plain) }, { url: otherHost(ofPlainItem.encoded) }] },
      });
      const encodedItem = await fakeExpenseItem({ url: canonicalURL(ofEncodedItem.encoded) });
      const plainItem = await fakeExpenseItem({ url: canonicalURL(ofPlainItem.plain) }); // Comes last in URL order

      const summary = await main({ dryRun: false });

      expect(summary.recorded.map(file => file.url)).to.have.members([
        canonicalURL(ofEncodedItem.encoded),
        canonicalURL(ofPlainItem.plain),
      ]);
      const draftReferences = [{ source: 'Expenses.data.items[].url', sourceId: draft.id }];
      expect(summary.skipped).to.have.deep.members([
        {
          url: canonicalURL(ofEncodedItem.plain),
          reason: 'sameKeyAsAnotherURL',
          recordedURL: canonicalURL(ofEncodedItem.encoded),
          references: draftReferences,
        },
        {
          url: canonicalURL(ofPlainItem.encoded),
          reason: 'sameKeyAsAnotherURL',
          recordedURL: canonicalURL(ofPlainItem.plain),
          references: draftReferences,
        },
      ]);
      expect((await findFile(canonicalURL(ofEncodedItem.encoded))).CreatedByUserId).to.eq(encodedItem.CreatedByUserId);
      expect((await findFile(canonicalURL(ofPlainItem.plain))).CreatedByUserId).to.eq(plainItem.CreatedByUserId);
      expect(await findFile(canonicalURL(ofPlainItem.encoded))).to.be.null;
    });

    it('takes the owner of a recorded file only from a reference that spells its URL as stored', async () => {
      // Only an attached file uses it, with another host spelling
      const attachedFileKey = `${uuid()}.pdf`;
      const attachedFile = await fakeExpenseAttachedFile();
      const attachedFileURL = `https://${bucket}.s3-us-west-1.amazonaws.com/${attachedFileKey}`;
      await setText('ExpenseAttachedFiles', 'url', attachedFile.id, attachedFileURL);
      // Two items use it: the first one with another host spelling, the second one as stored
      const itemKey = `${uuid()}.pdf`;
      const otherSpellingItem = await fakeExpenseItem();
      const otherSpellingURL = `http://${bucket}.s3.us-west-1.amazonaws.com/${itemKey}`;
      await setText('ExpenseItems', 'url', otherSpellingItem.id, otherSpellingURL);
      const storedSpellingItem = await fakeExpenseItem({ url: canonicalURL(itemKey) });

      const summary = await main({ dryRun: false });

      expect(summary.recorded.map(file => [file.url, file.kind])).to.have.deep.members([
        [canonicalURL(attachedFileKey), 'EXPENSE_ATTACHED_FILE'],
        [canonicalURL(itemKey), 'EXPENSE_ITEM'],
      ]);
      expect(attachedFile.CreatedByUserId).to.be.a('number');
      expect((await findFile(canonicalURL(attachedFileKey))).CreatedByUserId).to.be.null;
      expect(otherSpellingItem.id).to.be.below(storedSpellingItem.id); // The first in the references
      expect(otherSpellingItem.CreatedByUserId).to.not.eq(storedSpellingItem.CreatedByUserId);
      expect((await findFile(canonicalURL(itemKey))).CreatedByUserId).to.eq(storedSpellingItem.CreatedByUserId);
    });

    it('ignores the URLs of other buckets and hosts', async () => {
      const key = `${uuid()}.png`;
      const otherURLs = [
        `https://${bucket}-archive.s3.us-west-1.amazonaws.com/${key}`,
        `https://x${bucket}.s3-us-west-1.amazonaws.com/${key}`,
        `https://s3.amazonaws.com/${bucket}-archive/${key}`,
        `https://example.com/${bucket}/${key}`,
      ];
      for (const url of otherURLs) {
        await setText('Collectives', 'backgroundImage', (await fakeCollective()).id, url);
      }

      const summary = await main({ dryRun: false });

      expect(summary.recorded).to.be.empty;
      expect(getFileInfoFromS3.called).to.be.false;
      expect(await models.UploadedFile.count({ paranoid: false })).to.eq(0);
    });
  });
});
