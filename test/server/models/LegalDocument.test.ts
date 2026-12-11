import { expect } from 'chai';
import config from 'config';
import moment from 'moment';
import sinon, { SinonSandbox, SinonSpy } from 'sinon';

import { CollectiveType } from '../../../server/constants/collectives';
import { SupportedCurrency } from '../../../server/constants/currencies';
import { US_TAX_FORM_THRESHOLD_POST_2026, US_TAX_FORM_THRESHOLD_PRE_2026 } from '../../../server/constants/tax-form';
import { getS3URL } from '../../../server/lib/awsS3';
import emailLib from '../../../server/lib/email';
import {
  disableActivityDispatchTracking,
  enableActivityDispatchTracking,
} from '../../../server/lib/notifications/activity-dispatch-tracker';
import models, { Collective as CollectiveModel, sequelize } from '../../../server/models';
import { LEGAL_DOCUMENT_REQUEST_STATUS, LEGAL_DOCUMENT_TYPE } from '../../../server/models/LegalDocument';
import { PayoutMethodTypes } from '../../../server/models/PayoutMethod';
import {
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakeLegalDocument,
  fakeOpenCollectiveS3URL,
  fakePayoutMethod,
  fakeUser,
} from '../../test-helpers/fake-data';
import * as utils from '../../utils';

const { LegalDocument, User, Collective } = models;

const YEAR = moment().year();
const US_TAX_FORM_THRESHOLD = YEAR >= 2026 ? US_TAX_FORM_THRESHOLD_POST_2026 : US_TAX_FORM_THRESHOLD_PRE_2026;

const createExpenseSubjectToTaxForm = async (payee, host) => {
  const payoutMethod = await fakePayoutMethod({
    CollectiveId: payee.id,
    type: PayoutMethodTypes.OTHER,
    data: { content: 'Send cash' },
  });

  return fakeExpense({
    type: 'INVOICE',
    FromCollectiveId: payee.id,
    CollectiveId: host.id,
    amount: US_TAX_FORM_THRESHOLD + 100e2,
    currency: 'USD',
    PayoutMethodId: payoutMethod.id,
  });
};

// Need a helper cause Sequelize doesn't allow to set createdAt directly
const updateLegalDocCreatedAt = async (legalDocument, date) => {
  legalDocument.set('createdAt', date, { raw: true });
  legalDocument.changed('createdAt', true);
  return legalDocument.save({ fields: ['createdAt'] });
};

describe('server/models/LegalDocument', () => {
  // globals to be set in the before hooks.
  let sandbox: SinonSandbox,
    emailSendMessageSpy: SinonSpy,
    hostCollective: CollectiveModel,
    user,
    userCollective: null | CollectiveModel;

  const documentData = {
    year: moment().year(),
  };

  const userData = {
    username: 'xdamman',
    email: 'xdamman@opencollective.com',
  };

  const hostCollectiveData = {
    slug: 'myhost',
    name: 'myhost',
    currency: 'USD' as SupportedCurrency,
    tags: ['#brusselstogether'],
    tiers: [
      {
        name: 'backer',
        range: [2, 100],
        interval: 'monthly',
      },
      {
        name: 'sponsor',
        range: [100, 100000],
        interval: 'yearly',
      },
    ],
  };

  before(() => {
    sandbox = sinon.createSandbox();
  });

  beforeEach(async () => {
    await utils.resetTestDB();
    hostCollective = await Collective.create(hostCollectiveData);
    user = await User.createUserWithCollective(userData);
    userCollective = await Collective.findByPk(user.CollectiveId);
    emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('documentLink', () => {
    it('it can set and save a new document_link', async () => {
      const expectedLink = 'https://drive.google.com/whatever';
      const doc = await LegalDocument.create({
        ...documentData,
        CollectiveId: userCollective.id,
        documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        documentLink: expectedLink,
      });

      expect(doc.documentLink).to.eq(expectedLink);
    });

    it('prefix the link with https:// if missing, and trims whitespace', async () => {
      const doc = await LegalDocument.create({
        ...documentData,
        CollectiveId: userCollective.id,
        documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        documentLink: '    drive.google.com/whatever  ',
      });

      expect(doc.documentLink).to.eq('https://drive.google.com/whatever');
    });

    it('needs to be a valid URL', async () => {
      await expect(
        LegalDocument.create({
          ...documentData,
          CollectiveId: userCollective.id,
          documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
          documentLink: 'not a valid link',
        }),
      ).to.be.rejectedWith('The document link is invalid');
    });
  });

  describe('canDownload', () => {
    const taxFormUrl = (key: string) => fakeOpenCollectiveS3URL({ bucket: config.taxForms.aws.s3.bucket, key });

    it('only accepts S3 links from the tax forms bucket that belong to the document owner', async () => {
      const owner = await fakeCollective();
      const other = await fakeCollective();
      const year = new Date().getFullYear();
      const build = (documentLink: string, attrs = {}) =>
        LegalDocument.build({ CollectiveId: owner.id, year, documentLink, ...attrs });

      // Valid
      expect(await build(taxFormUrl(`US_TAX_FORM/${year}/Name-${owner.id}.pdf`)).canDownload()).to.be.true;
      expect(await build(taxFormUrl(`US_TAX_FORM/${year - 1}/A-b/c-${owner.id}_${'f'.repeat(64)}.pdf`)).canDownload())
        .to.be.true;

      // Invalid
      expect(await build(null).canDownload()).to.be.false;
      expect(await build('https://drive.google.com/whatever').canDownload()).to.be.false;
      expect(await build(fakeOpenCollectiveS3URL({ key: `US_TAX_FORM/${year}/X-${owner.id}.pdf` })).canDownload()).to.be
        .false;
      expect(await build(taxFormUrl(`US_TAX_FORM/${year}/Name-${other.id}.pdf`)).canDownload()).to.be.false;
      expect(await build(taxFormUrl(`US_TAX_FORM/${year}/X-${owner.id}-${other.id}.pdf`)).canDownload()).to.be.false;
      expect(await build(taxFormUrl(`US_TAX_FORM/${year}/X-${owner.id}_zz-${other.id}.pdf`)).canDownload()).to.be.false;
      expect(await build(taxFormUrl(`US_TAX_FORM/${year}/X-1${owner.id}.pdf`)).canDownload()).to.be.false;
      expect(await build(taxFormUrl(`US_TAX_FORM/${year}/X-${owner.id}1.pdf`)).canDownload()).to.be.false;
      expect(await build(taxFormUrl(`US_TAX_FORM/${year}/X-${owner.id}.pdf.exe`)).canDownload()).to.be.false;
    });

    it('accepts files from accounts that were merged into the document owner', async () => {
      const year = new Date().getFullYear();
      const owner = await fakeCollective();
      const mergedDirectly = await fakeCollective();
      const mergedTransitively = await fakeCollective();
      const deletedNotMerged = await fakeCollective();
      const mergedElsewhere = await fakeCollective();
      await mergedDirectly.update({ data: { mergedIntoCollectiveId: owner.id } });
      await mergedDirectly.destroy();
      await mergedTransitively.update({ data: { mergedIntoCollectiveId: mergedDirectly.id } });
      await mergedTransitively.destroy();
      await deletedNotMerged.destroy();
      await mergedElsewhere.update({ data: { mergedIntoCollectiveId: deletedNotMerged.id } });
      await mergedElsewhere.destroy();
      const notDeleted = await fakeCollective({ data: { mergedIntoCollectiveId: owner.id } });

      const build = (keyCollectiveId: number) =>
        LegalDocument.build({
          CollectiveId: owner.id,
          year,
          documentLink: taxFormUrl(`US_TAX_FORM/${year}/Name-${keyCollectiveId}.pdf`),
        });

      expect(await build(mergedDirectly.id).canDownload()).to.be.true;
      expect(await build(mergedTransitively.id).canDownload()).to.be.true;
      expect(await build(deletedNotMerged.id).canDownload()).to.be.false;
      expect(await build(mergedElsewhere.id).canDownload()).to.be.false;
      expect(await build(notDeleted.id).canDownload()).to.be.false; // Must be marked as deleted by the merge
    });

    it('refuses links whose path would be read back as a different key, even on old documents', async () => {
      const owner = await fakeCollective();
      for (const documentLink of [
        taxFormUrl('US_TAX_FORM/2024/x/../../US_TAX_FORM/2023/Victim.pdf'),
        taxFormUrl('US_TAX_FORM/2024/x?/../Victim.pdf'),
        taxFormUrl('US_TAX_FORM/2024/x#/Victim.pdf'),
        taxFormUrl('US_TAX_FORM/2024/x%2F..%2FVictim.pdf'),
        taxFormUrl(`US_TAX_FORM/2025/x?/Name-${owner.id}.pdf`),
      ]) {
        const doc = LegalDocument.build({
          CollectiveId: owner.id,
          year: 2024,
          documentLink,
          createdAt: new Date('2024-06-01'),
        });
        expect(await doc.canDownload(), documentLink).to.be.false;
      }
    });

    it('stops following merge chains after too many hops, and on cycles', async () => {
      const year = new Date().getFullYear();
      const owner = await fakeCollective();

      // Chain of 11 merged accounts: account[0] -> account[1] -> ... -> account[10] -> owner
      const chain = [];
      for (let i = 0; i < 11; i++) {
        chain.push(await fakeCollective());
      }
      for (let i = 0; i < chain.length; i++) {
        const mergedIntoCollectiveId = i === chain.length - 1 ? owner.id : chain[i + 1].id;
        await chain[i].update({ data: { mergedIntoCollectiveId } });
        await chain[i].destroy();
      }

      // Cycle: a -> b -> a
      const a = await fakeCollective();
      const b = await fakeCollective();
      await a.update({ data: { mergedIntoCollectiveId: b.id } });
      await b.update({ data: { mergedIntoCollectiveId: a.id } });
      await a.destroy();
      await b.destroy();

      const build = (keyCollectiveId: number) =>
        LegalDocument.build({
          CollectiveId: owner.id,
          year,
          documentLink: taxFormUrl(`US_TAX_FORM/${year}/Name-${keyCollectiveId}.pdf`),
        });

      expect(await build(chain[1].id).canDownload()).to.be.true; // 10 hops
      expect(await build(chain[0].id).canDownload()).to.be.false; // 11 hops
      expect(await build(a.id).canDownload()).to.be.false;
    });

    describe('with virtual-hosted S3 URLs (production)', () => {
      let sandbox: sinon.SinonSandbox;

      beforeEach(() => {
        sandbox = sinon.createSandbox();
        sandbox.stub(config.aws.s3, 'endpoint').value(undefined);
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('binds the key to the document owner', async () => {
        const owner = await fakeCollective();
        const other = await fakeCollective();
        const year = new Date().getFullYear();
        const bucket = config.taxForms.aws.s3.bucket;
        const build = (documentLink: string, createdAt = new Date()) =>
          LegalDocument.build({ CollectiveId: owner.id, year, documentLink, createdAt });

        const ownLink = getS3URL(bucket, `US_TAX_FORM/${year}/Jane Doe-${owner.id}.pdf`);
        expect(ownLink).to.match(new RegExp(`^https://${bucket}\\.s3\\.[^/]+\\.amazonaws\\.com/`));
        expect(await build(ownLink).canDownload()).to.be.true;
        expect(await build(getS3URL(bucket, `US_TAX_FORM/${year}/A\\B-${owner.id}.pdf`)).canDownload()).to.be.true;
        expect(await build(getS3URL(bucket, `US_TAX_FORM/${year}/Name-${other.id}.pdf`)).canDownload()).to.be.false;
        expect(await build(getS3URL('another-bucket', `US_TAX_FORM/${year}/Name-${owner.id}.pdf`)).canDownload()).to.be
          .false;
        expect(
          await build(
            getS3URL(bucket, 'US_TAX_FORM/2024/x/../../US_TAX_FORM/2023/Victim.pdf'),
            new Date('2024-06-01'),
          ).canDownload(),
        ).to.be.false;
        expect(await build(getS3URL(bucket, 'US_TAX_FORM/2024/Jane Doe.pdf'), new Date('2024-06-01')).canDownload()).to
          .be.true;
      });

      it('refuses to set links to the tax forms bucket manually', () => {
        const bucket = config.taxForms.aws.s3.bucket;
        expect(() =>
          LegalDocument.assertManualDocumentLinkIsAllowed(getS3URL(bucket, 'US_TAX_FORM/2024/X-1.pdf')),
        ).to.throw('Links to tax forms stored on the platform cannot be set manually');
        expect(() =>
          LegalDocument.assertManualDocumentLinkIsAllowed(getS3URL('another-bucket', 'US_TAX_FORM/2024/X-1.pdf')),
        ).to.not.throw();
        expect(() =>
          LegalDocument.assertManualDocumentLinkIsAllowed('https://drive.google.com/whatever'),
        ).to.not.throw();
      });
    });

    it('memoizes the merge chain lookups', async () => {
      const owner = await fakeCollective();
      const merged = await fakeCollective();
      await merged.update({ data: { mergedIntoCollectiveId: owner.id } });
      await merged.destroy();
      const year = new Date().getFullYear();
      const doc = LegalDocument.build({
        CollectiveId: owner.id,
        year,
        documentLink: taxFormUrl(`US_TAX_FORM/${year}/Name-${merged.id}.pdf`),
      });

      const findByPkSpy = sinon.spy(models.Collective, 'findByPk');
      try {
        expect(await doc.canDownload()).to.be.true;
        expect(await doc.isOwnerOrMergedIntoOwner(merged.id)).to.be.true; // e.g. the controller's metadata check
        expect(await doc.canDownload()).to.be.true;
        expect(findByPkSpy.callCount).to.eq(1);
      } finally {
        findByPkSpy.restore();
      }
    });

    it('accepts keys without an account ID only on documents created before 2025-01-10', async () => {
      const owner = await fakeCollective();
      const keysWithoutAccountId = [
        'US_TAX_FORM_2022_Name.pdf', // Pre-2023 format
        'US_TAX_FORM_2022_A/B.pdf', // Pre-2023 format, with a `/` in the account name
        'US_TAX_FORM/2023/Jane%20Doe.pdf', // HelloWorks (2023 to Aug 2024)
        `US_TAX_FORM/2024/Jane%20Doe_${'ab12'.repeat(16)}.pdf`, // Internal system, before 2025-01-09
        'US_TAX_FORM/2024/Team-2024.pdf', // Name ending with digits, not an account ID
      ];

      for (const key of keysWithoutAccountId) {
        const build = (createdAt: Date) =>
          LegalDocument.build({ CollectiveId: owner.id, year: 2024, documentLink: taxFormUrl(key), createdAt });
        expect(await build(new Date('2024-06-01')).canDownload(), key).to.be.true;
        expect(await build(new Date('2025-01-09')).canDownload(), key).to.be.true;
        expect(await build(new Date()).canDownload(), key).to.be.false;
      }

      // Must still be a tax form from the tax forms bucket
      const oldDocument = (documentLink: string) =>
        LegalDocument.build({ CollectiveId: owner.id, year: 2024, documentLink, createdAt: new Date('2024-06-01') });
      expect(await oldDocument(taxFormUrl('other/file.pdf')).canDownload()).to.be.false;
      expect(await oldDocument(fakeOpenCollectiveS3URL({ key: 'US_TAX_FORM/2024/Name.pdf' })).canDownload()).to.be
        .false;
    });
  });

  describe('manuallyMarkTaxFormAsReceived', () => {
    it('rejects links to the tax forms bucket, even for the payee own tax forms', async () => {
      const user = await fakeUser();
      const payee = await fakeCollective({ type: CollectiveType.VENDOR });
      const victim = await fakeCollective();
      const year = new Date().getFullYear();
      for (const key of [
        `US_TAX_FORM/${year}/Name-${victim.id}.pdf`,
        `US_TAX_FORM/${year}/Name-${payee.id}.pdf`,
        `US_TAX_FORM/2024/Name-${payee.id}.pdf`, // Could match an ID-less key whose name ends with the payee ID
        'US_TAX_FORM/2024/Jane%20Doe.pdf',
      ]) {
        const link = fakeOpenCollectiveS3URL({ bucket: config.taxForms.aws.s3.bucket, key });
        await expect(LegalDocument.manuallyMarkTaxFormAsReceived(payee, user, link), key).to.be.rejectedWith(
          'Links to tax forms stored on the platform cannot be set manually',
        );
      }

      expect(await LegalDocument.count({ where: { CollectiveId: payee.id } })).to.eq(0);
    });

    it('does not allow changing the link of an old document to the tax forms bucket', async () => {
      const user = await fakeUser();
      const payee = await fakeCollective({ type: CollectiveType.VENDOR });
      const oldDocument = await fakeLegalDocument({
        CollectiveId: payee.id,
        year: 2024,
        requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED,
        createdAt: new Date('2024-06-01'),
      });
      const link = fakeOpenCollectiveS3URL({
        bucket: config.taxForms.aws.s3.bucket,
        key: 'US_TAX_FORM/2024/Victim.pdf',
      });

      await expect(LegalDocument.manuallyMarkTaxFormAsReceived(payee, user, link)).to.be.rejectedWith(
        'Links to tax forms stored on the platform cannot be set manually',
      );
      await oldDocument.reload();
      expect(oldDocument.documentLink).to.be.null;
      expect(oldDocument.requestStatus).to.eq(LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED);
    });

    it('accepts external links', async () => {
      const user = await fakeUser();
      const payee = await fakeCollective({ type: CollectiveType.VENDOR });
      const year = new Date().getFullYear();

      await LegalDocument.manuallyMarkTaxFormAsReceived(payee, user, 'https://drive.google.com/whatever');
      const externalDoc = await LegalDocument.findOne({ where: { CollectiveId: payee.id, year } });
      expect(externalDoc.documentLink).to.eq('https://drive.google.com/whatever');
      expect(externalDoc.requestStatus).to.eq(LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED);
      expect(await externalDoc.canDownload()).to.be.false;
    });
  });

  // I think this is the correct behaviour. We have to keep tax records for 7 years. Maybe this clashes with GDPR? For now it's only on the Open Source Collective which is US based. So I _think_ it's ok.
  // This assumes collectives will never be force deleted. If they are then the Legal Document model will fail its foreign key constraint when you try and load it.
  it('it will not be deleted if the user collective is soft deleted', async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    const doc = await LegalDocument.create(legalDoc);
    expect(doc.deletedAt).to.eq(null);

    await userCollective.destroy();

    // This would fail if the doc was deleted
    expect(doc.reload()).to.be.fulfilled;
  });

  it('it can be deleted without deleting the collectives it belongs to', async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    const doc = await LegalDocument.create(legalDoc);
    // Normally docs are soft deleted. This is just checking that worst case we don't accidentally delete collectives.
    await doc.destroy({ force: true });

    await userCollective.reload();

    expect(hostCollective.id).to.not.eq(null);
    expect(userCollective.id).to.not.eq(null);
  });

  it('can set and save a valid new request status', async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    const doc = await LegalDocument.create(legalDoc);

    expect(doc.requestStatus).to.eq(LEGAL_DOCUMENT_REQUEST_STATUS.NOT_REQUESTED);

    doc.requestStatus = LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED;
    await doc.save();
    await doc.reload();

    expect(doc.requestStatus).to.eq(LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED);
  });

  it('it will fail if attempting to set an invalid request status', async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    const doc = await LegalDocument.create(legalDoc);

    expect(doc.requestStatus).to.eq(LEGAL_DOCUMENT_REQUEST_STATUS.NOT_REQUESTED);

    doc.requestStatus = 'SCUTTLEBUTT' as LEGAL_DOCUMENT_REQUEST_STATUS;
    expect(doc.save()).to.be.rejected;
  });

  it('it can be found via its collective', async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    const doc = await LegalDocument.create(legalDoc);

    const retrievedDocs = await userCollective.getLegalDocuments();

    expect(retrievedDocs[0].id).to.eq(doc.id);
  });

  it('it can get its associated collective', async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    const doc = await LegalDocument.create(legalDoc);

    const retrievedCollective = await doc.getCollective();

    expect(retrievedCollective.id).to.eq(userCollective.id);
  });

  it("it can't be created if the year is less than 2015", async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    legalDoc.year = 2014;
    expect(LegalDocument.create(legalDoc)).to.be.rejected;
  });

  it("it can't be created if the year is null", async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    delete legalDoc.year;
    expect(LegalDocument.create(legalDoc)).to.be.rejected;
  });

  it('it enforces the composite unique constraint over year, CollectiveId and documentType', async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    await LegalDocument.create(legalDoc);
    expect(LegalDocument.create(legalDoc)).to.be.rejected;

    const user2 = await User.createUserWithCollective({ username: 'piet', email: 'piet@opencollective.com' });
    const user2Collective = await Collective.findByPk(user2.CollectiveId);

    const legalDoc2 = Object.assign({}, documentData, {
      CollectiveId: user2Collective.id,
    });
    expect(LegalDocument.create(legalDoc2)).to.be.fulfilled;

    const legalDoc3 = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
      year: 5000, // this test will fail in the year 5000.
    });
    expect(LegalDocument.create(legalDoc3)).to.be.fulfilled;

    // Ideally we'd test with a different documentType too but there's only one at the moment.
  });

  it("it can't be created if the CollectiveId is null", async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: null,
    });
    expect(LegalDocument.create(legalDoc)).to.be.rejected;
  });

  it('can be created and has expected values', async () => {
    const legalDoc = Object.assign({}, documentData, {
      CollectiveId: userCollective.id,
    });
    const doc = await LegalDocument.create(legalDoc);
    expect(doc.requestStatus).to.eq(LEGAL_DOCUMENT_REQUEST_STATUS.NOT_REQUESTED);
  });

  describe('sendRemindersForTaxForms', () => {
    let hostWithTaxForms;

    beforeEach(async () => {
      enableActivityDispatchTracking();
      hostWithTaxForms = await fakeActiveHost();
      await hostWithTaxForms.createRequiredLegalDocument({ type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM });
    });

    afterEach(() => {
      disableActivityDispatchTracking();
    });

    it('sends a first reminder after 3h if not completed yet', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);

      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(4, 'hours').toDate());

      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();

      expect(legalDocument.data?.firstReminderSentAt).to.exist;
      expect(legalDocument.data?.reminderSentAt).to.not.exist;

      const expectedSubject = `Action required: Submit tax form for ${payeeUser.collective.name}`;
      const email = await utils.waitForCondition(() =>
        emailSendMessageSpy.args.find(args => args[1] === expectedSubject),
      );
      expect(email[0]).to.equal(payeeUser.email);
      expect(emailSendMessageSpy.callCount).to.equal(1);

      // Running the job again doesn't send it twice
      await LegalDocument.sendRemindersForTaxForms();
      expect(emailSendMessageSpy.callCount).to.equal(1);
    });

    it('does not send the first reminder before 3h', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);
      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(2, 'hours').toDate());
      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();
      expect(legalDocument.data?.firstReminderSentAt).to.not.exist;
      expect(emailSendMessageSpy.callCount).to.equal(0);
    });

    it('sends the second reminder after 48h even if the first one was sent', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);
      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      const firstReminderSentAt = moment().subtract(2, 'days').toDate();
      await legalDocument.update({ data: { firstReminderSentAt } });
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(3, 'days').toDate());
      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();
      expect(legalDocument.data.firstReminderSentAt).to.equal(firstReminderSentAt.toISOString());
      expect(legalDocument.data.reminderSentAt).to.exist;
      await utils.waitForCondition(() => emailSendMessageSpy.callCount > 0);
      expect(emailSendMessageSpy.callCount).to.equal(1);
    });

    it('does not overwrite a tax form submitted while the reminder is being sent', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);
      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(4, 'hours').toDate());

      // Simulate the payee submitting their tax form while the email is being sent
      emailSendMessageSpy.restore();
      const sendMessageStub = sandbox.stub(emailLib, 'sendMessage').callsFake(async () => {
        await LegalDocument.update(
          {
            requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED,
            data: { valuesHash: 'xxx', encryptedFormData: 'yyy' },
          },
          { where: { id: legalDocument.id } },
        );
      });

      await LegalDocument.sendRemindersForTaxForms();
      expect(sendMessageStub.callCount).to.equal(1);
      await legalDocument.reload();
      expect(legalDocument.requestStatus).to.equal(LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED);
      expect(legalDocument.data.valuesHash).to.equal('xxx');
      expect(legalDocument.data.encryptedFormData).to.equal('yyy');
      expect(legalDocument.data.firstReminderSentAt).to.exist;
    });

    it('sends a reminder after 48h if not completed yet', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);

      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(3, 'days').toDate());

      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();

      expect(legalDocument.data?.reminderSentAt).to.exist;
      expect(legalDocument.data?.firstReminderSentAt).to.not.exist; // Too late for the first reminder

      // Check sent email
      await utils.waitForCondition(() => emailSendMessageSpy.callCount > 0);
      expect(emailSendMessageSpy.callCount).to.equal(1);
      const expectedSubject = `Action required: Submit tax form for ${payeeUser.collective.name}`;
      const email = await utils.waitForCondition(() =>
        emailSendMessageSpy.args.find(args => args[1] === expectedSubject),
      );
      expect(email).to.exist;
      expect(email[0]).to.equal(payeeUser.email);
      expect(email[1]).to.equal(expectedSubject);
      expect(email[2]).to.contain(`The button below will take you to your dashboard`);
      expect(email[2]).to.match(new RegExp(`href=".+/dashboard/${payeeUser.collective.slug}/tax-information"`));
      expect(email[3].isTransactional).to.be.true;
      expect(email[3].listId).to.equal(`${payeeUser.collective.slug}::taxform.request`);
      expect(email[3].accountSlug).to.equal(payeeUser.collective.slug);
    });

    it('skips reminder if the legal document has just been created', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);
      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();
      expect(legalDocument.data?.firstReminderSentAt).to.not.exist;
      expect(legalDocument.data?.reminderSentAt).to.not.exist;
      expect(emailSendMessageSpy.callCount).to.equal(0);
    });

    it('skips reminder if the legal document is too old', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);
      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(10, 'days').toDate());
      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();
      expect(legalDocument.data?.reminderSentAt).to.not.exist;
      expect(emailSendMessageSpy.callCount).to.equal(0);
    });

    it('skips reminder if the legal document is not required anymore', async () => {
      const payeeUser = await fakeUser();
      const expense = await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);
      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(3, 'days').toDate());
      await expense.destroy();
      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();
      expect(legalDocument.data?.reminderSentAt).to.not.exist;
      expect(emailSendMessageSpy.callCount).to.equal(0);
    });

    it('skips reminder if the legal document has been completed since', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);
      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      await legalDocument.update({ requestStatus: 'RECEIVED' });
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(3, 'days').toDate());
      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();
      expect(legalDocument.data?.reminderSentAt).to.not.exist;
      expect(emailSendMessageSpy.callCount).to.equal(0);
    });

    it('skips reminder if already sent', async () => {
      const payeeUser = await fakeUser();
      await createExpenseSubjectToTaxForm(payeeUser.collective, hostWithTaxForms);
      const legalDocument = await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser);
      const reminderSentAt = new Date();
      await legalDocument.update({ data: { reminderSentAt } });
      await updateLegalDocCreatedAt(legalDocument, moment().subtract(3, 'days').toDate());
      await LegalDocument.sendRemindersForTaxForms();
      await legalDocument.reload();
      expect(emailSendMessageSpy.callCount).to.equal(0);
      expect(legalDocument.data.reminderSentAt).to.equal(reminderSentAt.toISOString());
    });
  });

  describe('createExpenseActivitiesForTaxFormChange', () => {
    let hostWithTaxForms;

    beforeEach(async () => {
      enableActivityDispatchTracking();
      hostWithTaxForms = await fakeActiveHost();
      await hostWithTaxForms.createRequiredLegalDocument({ type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM });
    });

    afterEach(() => {
      disableActivityDispatchTracking();
    });

    const createHostedExpense = async (payee, host) => {
      const hostedCollective = await fakeCollective({ HostCollectiveId: host.id });
      return createExpenseSubjectToTaxForm(payee, hostedCollective);
    };

    it('fans out only to expenses under hosts that require tax forms', async () => {
      const hostWithoutTaxForms = await fakeActiveHost();
      const payeeUser = await fakeUser();
      const expenseUnderTaxHost = await createHostedExpense(payeeUser.collective, hostWithTaxForms);
      const expenseUnderOtherHost = await createHostedExpense(payeeUser.collective, hostWithoutTaxForms);

      await LegalDocument.createTaxFormRequestToCollectiveIfNone(payeeUser.collective, payeeUser, {
        HostCollectiveId: hostWithTaxForms.id,
        ExpenseId: expenseUnderTaxHost.id,
      });
      await models.Activity.waitAllDispatch();

      const taxHostActivities = await models.Activity.findAll({
        where: { type: 'collective.expense.updated', ExpenseId: expenseUnderTaxHost.id },
      });
      expect(taxHostActivities.length).to.be.greaterThan(0);
      expect(taxHostActivities[0].data.newData.taxFormStatus).to.equal('REQUESTED');

      const otherHostActivities = await models.Activity.findAll({
        where: { type: 'collective.expense.updated', ExpenseId: expenseUnderOtherHost.id },
      });
      expect(otherHostActivities).to.have.length(0);
    });

    it('only fans out to expenses counted in the document year, with the usual activity data', async () => {
      const payeeUser = await fakeUser();
      const currentYearExpense = await createHostedExpense(payeeUser.collective, hostWithTaxForms);
      const lastYearExpense = await createHostedExpense(payeeUser.collective, hostWithTaxForms);
      await lastYearExpense.update({ status: 'PAID', paidAt: moment().subtract(1, 'year').toDate() });
      // Unpaid expenses count toward the current year, like in the tax-form requirement check
      const unpaidOldExpense = await createHostedExpense(payeeUser.collective, hostWithTaxForms);
      await sequelize.query(`UPDATE "Expenses" SET "createdAt" = NOW() - INTERVAL '1 year' WHERE id = :id`, {
        replacements: { id: unpaidOldExpense.id },
      });
      const legalDocument = await fakeLegalDocument({
        CollectiveId: payeeUser.CollectiveId,
        year: new Date().getFullYear(),
      });

      await LegalDocument.createExpenseActivitiesForTaxFormChange(payeeUser.collective, legalDocument, {
        previousStatus: LEGAL_DOCUMENT_REQUEST_STATUS.REQUESTED,
        newStatus: LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED,
        user: payeeUser,
      });

      const lastYearActivities = await models.Activity.count({
        where: { type: 'collective.expense.updated', ExpenseId: lastYearExpense.id },
      });
      expect(lastYearActivities).to.equal(0);

      const unpaidOldExpenseActivities = await models.Activity.count({
        where: { type: 'collective.expense.updated', ExpenseId: unpaidOldExpense.id },
      });
      expect(unpaidOldExpenseActivities).to.equal(1);

      const activity = await models.Activity.findOne({
        where: { type: 'collective.expense.updated', ExpenseId: currentYearExpense.id },
      });
      expect(activity.UserId).to.equal(payeeUser.id);
      expect(activity.CollectiveId).to.equal(currentYearExpense.CollectiveId);
      expect(activity.FromCollectiveId).to.equal(payeeUser.CollectiveId);
      expect(activity.HostCollectiveId).to.equal(hostWithTaxForms.id);
      expect(activity.data).to.deep.include({ isSystem: true, notify: false });
      expect(activity.data.previousData).to.deep.equal({ taxFormStatus: 'REQUESTED' });
      expect(activity.data.newData).to.deep.equal({ taxFormStatus: 'RECEIVED' });
      expect(activity.data.taxForm.id).to.equal(legalDocument.id);
      expect(activity.data.expense.id).to.equal(currentYearExpense.id);
      expect(activity.data.expense.status).to.equal(currentYearExpense.status);
      expect(activity.data.collective.id).to.equal(currentYearExpense.CollectiveId);
      expect(activity.data.host.id).to.equal(hostWithTaxForms.id);
      expect(activity.data.fromCollective.id).to.equal(payeeUser.CollectiveId);
    });
  });
});
