import { expect } from 'chai';
import config from 'config';
import { QueryTypes } from 'sequelize';
import { createSandbox } from 'sinon';
import { v4 as uuid } from 'uuid';

import { SUPPORTED_FILE_KINDS } from '../../../server/constants/file-kind';
import {
  FILE_KINDS_BY_PRIORITY,
  FileReference,
  getFileKindFromReferences,
  getFileReferencesQuery,
  getKindToRestore,
  isProtectedFileKind,
  sqlIsFileReferenceInUse,
  sqlIsLiveFileReference,
} from '../../../server/lib/uploaded-files';
import models, { sequelize } from '../../../server/models';
import {
  fakeCollective,
  fakeExpense,
  fakeOpenCollectiveS3URL,
  fakeUpdate,
  fakeUploadedFile,
} from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('server/lib/uploaded-files', () => {
  describe('FILE_KINDS_BY_PRIORITY', () => {
    it('lists every kind once, expense kinds first', () => {
      expect(FILE_KINDS_BY_PRIORITY).to.have.members([...SUPPORTED_FILE_KINDS]);
      expect(FILE_KINDS_BY_PRIORITY).to.have.length(SUPPORTED_FILE_KINDS.length);
      expect(FILE_KINDS_BY_PRIORITY.slice(0, 4)).to.deep.eq([
        'EXPENSE_INVOICE',
        'EXPENSE_ATTACHED_FILE',
        'EXPENSE_ITEM',
        'TRANSACTIONS_CSV_EXPORT',
      ]);
    });
  });

  describe('getFileKindFromReferences', () => {
    it('keeps the current kind when a reference has it', () => {
      expect(getFileKindFromReferences(['EXPENSE_INVOICE', 'EXPENSE_ITEM'], 'EXPENSE_ITEM')).to.eq('EXPENSE_ITEM');
      expect(getFileKindFromReferences(['UPDATE', 'EXPENSE_ITEM'], 'UPDATE')).to.eq('UPDATE');
    });

    it('picks the most important kind otherwise, whatever the order', () => {
      expect(getFileKindFromReferences(['EXPENSE_ITEM', 'EXPENSE_ATTACHED_FILE'], 'COMMENT')).to.eq(
        'EXPENSE_ATTACHED_FILE',
      );
      expect(getFileKindFromReferences(['EXPENSE_ATTACHED_FILE', 'EXPENSE_ITEM'])).to.eq('EXPENSE_ATTACHED_FILE');
      expect(getFileKindFromReferences(['EXPENSE_ITEM', 'EXPENSE_INVOICE', 'EXPENSE_ATTACHED_FILE'])).to.eq(
        'EXPENSE_INVOICE',
      );
      expect(getFileKindFromReferences(['UPDATE', 'TRANSACTIONS_CSV_EXPORT', 'ACCOUNT_AVATAR'])).to.eq(
        'TRANSACTIONS_CSV_EXPORT',
      );
    });

    it('returns null without references', () => {
      expect(getFileKindFromReferences([], 'EXPENSE_ITEM')).to.be.null;
    });
  });

  describe('getKindToRestore', () => {
    it('keeps the kind of the file when a live reference has it', () => {
      expect(getKindToRestore('EXPENSE_INVOICE', ['EXPENSE_INVOICE'])).to.eq('EXPENSE_INVOICE');
      expect(getKindToRestore('TRANSACTIONS_CSV_EXPORT', ['TRANSACTIONS_CSV_EXPORT'])).to.eq('TRANSACTIONS_CSV_EXPORT');
    });

    it('changes the kind only between expense kinds', () => {
      expect(getKindToRestore('EXPENSE_ITEM', ['EXPENSE_ATTACHED_FILE'])).to.eq('EXPENSE_ATTACHED_FILE');
      expect(getKindToRestore('EXPENSE_ATTACHED_FILE', ['EXPENSE_ITEM', 'COMMENT'])).to.eq('EXPENSE_ITEM');
      expect(getKindToRestore('TRANSACTIONS_CSV_EXPORT', ['EXPENSE_ATTACHED_FILE'])).to.be.null;
      expect(getKindToRestore('AGREEMENT_ATTACHMENT', ['EXPENSE_INVOICE'])).to.be.null;
      expect(getKindToRestore('EXPENSE_ITEM', ['UPDATE'])).to.be.null;
    });

    it('returns null without live references', () => {
      expect(getKindToRestore('EXPENSE_ITEM', [])).to.be.null;
    });
  });

  describe('isProtectedFileKind', () => {
    it('matches the kinds whose URL the model replaces with an /api/files one', () => {
      for (const kind of SUPPORTED_FILE_KINDS) {
        const file = models.UploadedFile.build({ kind, url: fakeOpenCollectiveS3URL({ key: `${uuid()}.png` }) });
        expect(isProtectedFileKind(kind), kind).to.eq(file.url.startsWith(`${config.host.website}/api/files/`));
      }

      expect(isProtectedFileKind('EXPENSE_ITEM')).to.be.true;
      expect(isProtectedFileKind('COMMENT')).to.be.false;
    });
  });

  describe('SQL conditions', () => {
    it('only accept SQL names', () => {
      expect(sqlIsLiveFileReference('ref')).to.eq('(ref."deletedAt" IS NULL AND NOT ref."isStaleDraftCopy")');
      expect(sqlIsFileReferenceInUse('ref', 'since')).to.eq('(ref."deletedAt" IS NULL OR ref."deletedAt" >= :since)');
      expect(() => sqlIsLiveFileReference('ref; DROP TABLE x')).to.throw('Invalid SQL name');
      expect(() => sqlIsFileReferenceInUse('ref', 'since OR TRUE')).to.throw('Invalid SQL name');
    });
  });

  describe('getFileReferencesQuery', () => {
    const sandbox = createSandbox();

    before(resetTestDB);

    afterEach(() => {
      sandbox.restore();
    });

    const getReferences = async (): Promise<FileReference[]> => {
      const { sql, replacements } = getFileReferencesQuery();
      return sequelize.query<FileReference>(`SELECT * FROM (${sql}) ref ORDER BY "source", "url"`, {
        type: QueryTypes.SELECT,
        replacements,
      });
    };

    it('refuses to run without a bucket, as no reference could be found', () => {
      sandbox.stub(config, 'aws').value({ s3: { bucket: null } });
      expect(() => getFileReferencesQuery()).to.throw('No S3 bucket is configured');
    });

    // Written without the models, which would clean these values up
    const setJSON = (table: 'Collectives' | 'Expenses', column: 'settings' | 'data', id: number, value: unknown) =>
      sequelize.query(`UPDATE "${table}" SET "${column}" = :value::jsonb WHERE "id" = :id`, {
        replacements: { id, value: JSON.stringify(value) },
      });

    const setText = (table: 'Collectives' | 'Updates', column: 'backgroundImage' | 'html', id: number, value: string) =>
      sequelize.query(`UPDATE "${table}" SET "${column}" = :value WHERE "id" = :id`, { replacements: { id, value } });

    it('reads JSON and HTML values, and ignores what is malformed or outside our bucket', async () => {
      const image = fakeOpenCollectiveS3URL({ key: `${uuid()}.png` });
      const receiptImage = fakeOpenCollectiveS3URL({ key: `${uuid()}.png` });
      const draftFile = fakeOpenCollectiveS3URL({ key: `${uuid()}.pdf` });
      const otherBucketImage = `https://other-bucket.s3.us-west-1.amazonaws.com/${uuid()}.png`;
      const update = await fakeUpdate({ html: `<p><img src="${image}" /> <img src="${otherBucketImage}" /></p>` });
      const collective = await fakeCollective();
      await setJSON('Collectives', 'settings', collective.id, {
        invoice: { templates: { default: 'not an object', alternative: { embeddedImage: receiptImage } } },
      });
      await setJSON('Collectives', 'settings', (await fakeCollective()).id, {
        invoice: { templates: 'not an object' },
      });
      const draft = await fakeExpense({ status: 'DRAFT', items: [] });
      await setJSON('Expenses', 'data', draft.id, {
        items: [{ url: draftFile }, 'not an object', null],
        attachedFiles: { url: 'not an array' },
      });
      const expense = await fakeExpense({ items: [] });
      await setJSON('Expenses', 'data', expense.id, { items: 'not an array', attachedFiles: [42], invoiceFile: [] });
      await setJSON('Expenses', 'data', (await fakeExpense({ items: [] })).id, 'not an object');

      const references = await getReferences();
      expect(references.map(ref => [ref.source, ref.url, ref.kind, ref.sourceId])).to.deep.eq([
        [
          'Collectives.settings.invoice.templates.*.embeddedImage',
          receiptImage,
          'RECEIPT_EMBEDDED_IMAGE',
          collective.id,
        ],
        ['Expenses.data.items[].url', draftFile, 'EXPENSE_ITEM', draft.id],
        ['Updates.html', image, 'UPDATE', update.id],
      ]);
      expect(references.map(ref => ref.isStaleDraftCopy)).to.deep.eq([false, false, false]);
      expect(references.map(ref => ref.deletedAt)).to.deep.eq([null, null, null]);
      expect(references.map(ref => ref.isStoredSpelling)).to.deep.eq([true, true, true]);
    });

    it('does not read the AWS spellings of our URLs with a local S3 server', async () => {
      const collective = await fakeCollective();
      const awsURL = `https://${config.aws.s3.bucket}.s3-us-west-1.amazonaws.com/${uuid()}.png`;
      await setText('Collectives', 'backgroundImage', collective.id, awsURL);

      const references = await getReferences();
      expect(references.filter(ref => ref.source === 'Collectives.backgroundImage')).to.be.empty;
    });

    describe('on AWS', () => {
      const bucket = 'oc-test.files'; // With a dot, to check that it only matches a dot
      const canonicalPrefix = `https://${bucket}.s3.us-west-1.amazonaws.com/`;

      beforeEach(async () => {
        await resetTestDB();
        sandbox.stub(config, 'aws').value({ s3: { bucket } });
      });

      /** All the spellings of our bucket's URLs, the canonical one first */
      const ourPrefixes = [
        canonicalPrefix,
        `http://${bucket}.s3.us-west-1.amazonaws.com/`,
        `https://${bucket}.s3-us-west-1.amazonaws.com/`,
        `http://${bucket}.s3-us-west-1.amazonaws.com/`,
        `https://${bucket}.s3.amazonaws.com/`,
        `//${bucket}.s3.amazonaws.com/`,
        `https://s3.us-west-1.amazonaws.com/${bucket}/`,
        `https://s3-us-west-1.amazonaws.com/${bucket}/`,
        `https://s3.amazonaws.com/${bucket}/`,
        `http://s3.amazonaws.com/${bucket}/`,
        `HTTPS://${bucket.toUpperCase()}.S3-US-WEST-1.AMAZONAWS.COM/`,
        `Http://S3.Amazonaws.Com/${bucket}/`,
      ];

      const otherPrefixes = [
        `https://${bucket}-archive.s3.us-west-1.amazonaws.com/`,
        `https://x${bucket}.s3.us-west-1.amazonaws.com/`,
        `https://s3.us-west-1.amazonaws.com/${bucket}-archive/`,
        `https://s3.amazonaws.com/x${bucket}/`,
        `https://s3.amazonaws.com/${bucket.toUpperCase()}/`, // S3 reads a bucket name in a path as written
        `https://oc-testxfiles.s3.amazonaws.com/${bucket}/`, // Named like ours if a dot matched anything
        `https://s3.amazonaws.com/oc-testxfiles/${bucket}/`,
        `https://${bucket}.s3.eu-west-1.amazonaws.com/`,
        `https://${bucket}.s3.us-west-1.amazonaws.com.example.com/`,
        `https://${bucket}.s3.us-west-1.amazonaws.com@example.com/`,
        `https://example.com/${bucket}/`,
        `ftp://${bucket}.s3.amazonaws.com/`,
      ];

      // The key is left as written, percent-encoding included
      const withKeys = (prefixes: string[]) => prefixes.map(prefix => ({ prefix, key: `${uuid()}/an%20image.png` }));

      it('reads the URLs of our bucket in all their spellings as UploadedFiles stores them, not the others', async () => {
        const ours = withKeys(ourPrefixes);
        const all = [...ours, ...withKeys(otherPrefixes)];
        for (const { prefix, key } of all) {
          await setText('Collectives', 'backgroundImage', (await fakeCollective()).id, `${prefix}${key}`);
        }
        const update = await fakeUpdate();
        const html = all.map(({ prefix, key }) => `<p><img src="${prefix}${key}" /></p>`).join('');
        await setText('Updates', 'html', update.id, html);
        const draft = await fakeExpense({ status: 'DRAFT', items: [] });
        await setJSON('Expenses', 'data', draft.id, {
          items: all.map(({ prefix, key }) => ({ url: `${prefix}${key}` })),
        });

        const references = await getReferences();
        const expectedURLs = ours.map(({ key }) => `${canonicalPrefix}${key}`).sort();
        for (const source of ['Collectives.backgroundImage', 'Updates.html', 'Expenses.data.items[].url']) {
          const urls = references.filter(ref => ref.source === source).map(ref => ref.url);
          expect(urls.sort(), source).to.deep.eq(expectedURLs);
        }
        expect(references).to.have.length(3 * ours.length);

        // Only the references written with the stored scheme and host spell the URL as stored
        const writtenPrefixes = new Map(ours.map(({ prefix, key }) => [`${canonicalPrefix}${key}`, prefix]));
        for (const ref of references) {
          const writtenPrefix = writtenPrefixes.get(ref.url);
          expect(ref.isStoredSpelling, `${ref.source}: ${writtenPrefix}`).to.eq(writtenPrefix === canonicalPrefix);
        }
      });

      it('reads the foreign keys with the URL of their UploadedFiles row', async () => {
        const invoice = await fakeUploadedFile({ kind: 'EXPENSE_INVOICE', url: `${canonicalPrefix}${uuid()}.pdf` });
        const expense = await fakeExpense({ items: [], InvoiceFileId: invoice.id });

        const references = await getReferences();
        expect(
          references.map(ref => [ref.source, ref.url, ref.isStoredSpelling, ref.UploadedFileId, ref.sourceId]),
        ).to.deep.eq([['Expenses.InvoiceFileId', invoice.getDataValue('url'), true, invoice.id, expense.id]]);
      });
    });
  });
});
