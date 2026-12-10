import { expect } from 'chai';
import config from 'config';
import type { Request, Response } from 'express';
import moment from 'moment';
import sinon from 'sinon';

import { US_TAX_FORM_THRESHOLD_POST_2026, US_TAX_FORM_THRESHOLD_PRE_2026 } from '../../../server/constants/tax-form';
import LegalDocumentsController from '../../../server/controllers/legal-documents';
import { idEncode } from '../../../server/graphql/v2/identifiers';
import * as LibS3 from '../../../server/lib/awsS3';
import RateLimit from '../../../server/lib/rate-limit';
import { getTaxFormsS3Bucket } from '../../../server/lib/tax-forms';
import { TwoFactorAuthenticationHeader } from '../../../server/lib/two-factor-authentication/lib';
import TOTPLib from '../../../server/lib/two-factor-authentication/totp';
import { Collective, LegalDocument, RequiredLegalDocument, sequelize, User } from '../../../server/models';
import { LEGAL_DOCUMENT_TYPE } from '../../../server/models/LegalDocument';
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
import { makeRequest } from '../../utils';

const YEAR = moment().get('year');
const US_TAX_FORM_THRESHOLD = YEAR >= 2026 ? US_TAX_FORM_THRESHOLD_POST_2026 : US_TAX_FORM_THRESHOLD_PRE_2026;

const getResStub = () => {
  return {
    send: sinon.stub().returnsThis(),
    status: sinon.stub().returnsThis(),
    set: sinon.stub().returnsThis(),
  };
};

describe('server/controllers/legal-documents', () => {
  let sandbox;

  before(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('download', () => {
    it('should return 401 if not logged in', async () => {
      const req = makeRequest() as unknown as Request;
      const res = getResStub();
      await LegalDocumentsController.download(req, res as unknown as Response);
      expect(res.status.calledOnce).to.be.true;
      expect(res.send.calledOnce).to.be.true;
      expect(res.status.firstCall.args[0]).to.equal(401);
      expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Unauthorized' });
    });

    it('should return 400 if invalid id', async () => {
      const req = makeRequest(await fakeUser()) as unknown as Request;
      const res = getResStub();
      req.params = { id: 'invalid-id' };
      await LegalDocumentsController.download(req, res as unknown as Response);
      expect(res.status.calledOnce).to.be.true;
      expect(res.send.calledOnce).to.be.true;
      expect(res.status.firstCall.args[0]).to.equal(400);
      expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Invalid id' });
    });

    it('should return 404 if legal document not found', async () => {
      const req = makeRequest(await fakeUser()) as unknown as Request;
      const res = getResStub();
      req.params = { id: idEncode(12346789, 'legal-document') };
      await LegalDocumentsController.download(req, res as unknown as Response);
      expect(res.status.calledOnce).to.be.true;
      expect(res.send.calledOnce).to.be.true;
      expect(res.status.firstCall.args[0]).to.equal(404);
      expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Legal document not found' });
    });

    it('should return 403 if not admin of collective', async () => {
      const randomUser = await fakeUser();
      await randomUser.populateRoles();
      const legalDocument = await fakeLegalDocument();
      const req = makeRequest(randomUser) as unknown as Request;
      const res = getResStub();
      req.params = { id: idEncode(legalDocument.id, 'legal-document') };
      await LegalDocumentsController.download(req, res as unknown as Response);
      expect(res.status.calledOnce).to.be.true;
      expect(res.send.calledOnce).to.be.true;
      expect(res.status.firstCall.args[0]).to.equal(403);
      expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Unauthorized' });
    });

    it('should return 403 even if admin of collective', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user });
      await user.populateRoles();
      const legalDocument = await fakeLegalDocument({
        CollectiveId: collective.id,
        documentLink: fakeOpenCollectiveS3URL({ bucket: getTaxFormsS3Bucket(), key: 'file.pdf' }),
      });
      const req = makeRequest(user) as unknown as Request;
      const res = getResStub();
      req.params = { id: idEncode(legalDocument.id, 'legal-document') };
      await LegalDocumentsController.download(req, res as unknown as Response);
      expect(res.status.calledOnce).to.be.true;
      expect(res.send.calledOnce).to.be.true;
      expect(res.status.firstCall.args[0]).to.equal(403);
      expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Unauthorized' });
    });

    it('should return 403 even if admin of a host that do not have access to the document', async () => {
      const user = await fakeUser();
      const anotherHost = await fakeActiveHost({ admin: user });
      await user.populateRoles();

      // Connect host to the tax form system
      await RequiredLegalDocument.create({
        HostCollectiveId: anotherHost.id,
        documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
      });

      // Add a legal document somewhere else
      const legalDocument = await fakeLegalDocument({
        documentLink: fakeOpenCollectiveS3URL({ bucket: config.taxForms.aws.s3.bucket, key: 'file.pdf' }),
      });
      const req = makeRequest(user) as unknown as Request;
      const res = getResStub();
      req.params = { id: idEncode(legalDocument.id, 'legal-document') };
      await LegalDocumentsController.download(req, res as unknown as Response);
      expect(res.status.calledOnce).to.be.true;
      expect(res.send.calledOnce).to.be.true;
      expect(res.status.firstCall.args[0]).to.equal(403);
      expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Unauthorized' });
    });

    describe('with the right permissions', () => {
      let hostAdmin: User, host: Collective, payee: User, legalDocument: LegalDocument;

      before(async () => {
        hostAdmin = await fakeUser({ twoFactorAuthToken: 'test' });
        host = await fakeActiveHost({ admin: hostAdmin, data: { REQUIRE_2FA_FOR_ADMINS: true } });
        const collective = await fakeCollective({ HostCollectiveId: host.id, isActive: true });
        await hostAdmin.populateRoles();
        await RequiredLegalDocument.create({
          HostCollectiveId: host.id,
          documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
        });

        // Add a payee an an expense subject to tax form
        payee = await fakeUser();
        const payoutMethod = await fakePayoutMethod({
          type: PayoutMethodTypes.OTHER,
          CollectiveId: payee.CollectiveId,
        });

        await fakeExpense({
          type: 'INVOICE',
          CollectiveId: collective.id,
          FromCollectiveId: payee.CollectiveId,
          PayoutMethodId: payoutMethod.id, // Need to make sure we're not using PayPal, as PayPal expenses are not subject to tax form
          status: 'APPROVED',
          amount: US_TAX_FORM_THRESHOLD + 100e2,
          currency: 'USD',
        });

        // Add a legal document
        legalDocument = await fakeLegalDocument({
          CollectiveId: payee.CollectiveId,
          documentLink: fakeOpenCollectiveS3URL({
            bucket: config.taxForms.aws.s3.bucket,
            key: `US_TAX_FORM/${YEAR}/Payee-${payee.CollectiveId}.pdf`,
          }),
        });
      });

      it('should return 403 if document cannot be downloaded', async () => {
        const externallyHostedLegalDocument = await fakeLegalDocument({
          documentLink: 'https://example.com', // Not a S3 link => cannot download
          CollectiveId: payee.CollectiveId,
        });

        const req = makeRequest(hostAdmin) as unknown as Request;
        const res = getResStub();
        req.params = { id: idEncode(externallyHostedLegalDocument.id, 'legal-document') };
        await LegalDocumentsController.download(req, res as unknown as Response);
        expect(res.status.calledOnce).to.be.true;
        expect(res.send.calledOnce).to.be.true;
        expect(res.status.firstCall.args[0]).to.equal(403);
        expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Document cannot be downloaded' });
      });

      describe('rejects documents linked to a file that belongs to another account', () => {
        const downloadWithValid2FA = async (documentId: number) => {
          const req = makeRequest(hostAdmin) as unknown as Request;
          req.headers[TwoFactorAuthenticationHeader] = `totp 123456`;
          req.params = { id: idEncode(documentId, 'legal-document') };
          const res = getResStub();
          await LegalDocumentsController.download(req, res as unknown as Response);
          return res;
        };

        beforeEach(() => {
          sandbox.stub(TOTPLib, 'validateToken').resolves(true);
        });

        it('when the S3 key targets another account', async () => {
          const victim = await fakeCollective();
          const getFileStub = sandbox.stub(LibS3, 'getFileWithMetadataFromS3');
          const foreignKeys = [
            `US_TAX_FORM/${YEAR}/Name-${victim.id}.pdf`,
            `US_TAX_FORM/${YEAR}/Name-${victim.id}_${'a'.repeat(64)}.pdf`,
            `US_TAX_FORM/${YEAR}/Fake-${payee.CollectiveId}-${victim.id}.pdf`,
            `US_TAX_FORM/${YEAR}/Fake-1${payee.CollectiveId}.pdf`,
            `US_TAX_FORM_2022_Name.pdf`, // Legacy format, only allowed on old documents
            `other/${YEAR}/Fake-${payee.CollectiveId}.pdf`,
          ];

          for (const key of foreignKeys) {
            const doc = await fakeLegalDocument({
              CollectiveId: payee.CollectiveId,
              year: YEAR - 1 - foreignKeys.indexOf(key), // Unique constraint on year/collective
              documentLink: fakeOpenCollectiveS3URL({ bucket: config.taxForms.aws.s3.bucket, key }),
            });
            expect(await doc.canDownload(), key).to.be.false;
            const res = await downloadWithValid2FA(doc.id);
            expect(res.status.firstCall.args[0], key).to.equal(403);
            expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Document cannot be downloaded' });
          }

          expect(getFileStub.called).to.be.false;
        });

        it('when the S3 object metadata targets another account', async () => {
          sandbox.stub(LibS3, 'getFileWithMetadataFromS3').resolves({
            body: LegalDocument.encrypt(Buffer.from('content')),
            metadata: { collectiveid: `${payee.CollectiveId + 1}` },
          });
          const res = await downloadWithValid2FA(legalDocument.id);
          expect(res.status.firstCall.args[0]).to.equal(403);
          expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Document cannot be downloaded' });
          expect(res.set.called).to.be.false;
        });

        it('when the S3 object metadata targets another account, on documents created before 2025-01-10', async () => {
          // Old documents are not bound to their owner by the key, the S3 metadata check is what protects them
          const setCreatedAt = (createdAt: Date) =>
            sequelize.query('UPDATE "LegalDocuments" SET "createdAt" = :createdAt WHERE id = :id', {
              replacements: { createdAt, id: legalDocument.id },
            });
          const originalCreatedAt = legalDocument.createdAt;
          const originalLink = legalDocument.documentLink;
          await setCreatedAt(new Date('2024-06-01'));
          await legalDocument.update({
            documentLink: fakeOpenCollectiveS3URL({
              bucket: config.taxForms.aws.s3.bucket,
              key: 'US_TAX_FORM/2024/Name.pdf',
            }),
          });
          try {
            await legalDocument.reload();
            expect(await legalDocument.canDownload()).to.be.true;
            sandbox.stub(LibS3, 'getFileWithMetadataFromS3').resolves({
              body: LegalDocument.encrypt(Buffer.from('content')),
              metadata: { collectiveid: `${payee.CollectiveId + 1}` },
            });
            const res = await downloadWithValid2FA(legalDocument.id);
            expect(res.status.firstCall.args[0]).to.equal(403);
            expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Document cannot be downloaded' });
            expect(res.set.called).to.be.false;
          } finally {
            await legalDocument.update({ documentLink: originalLink });
            await setCreatedAt(originalCreatedAt);
            await legalDocument.reload();
          }
        });

        it('accepts S3 object metadata from an account merged into the document owner', async () => {
          const mergedAccount = await fakeCollective();
          await mergedAccount.update({ data: { mergedIntoCollectiveId: payee.CollectiveId } });
          await mergedAccount.destroy();
          sandbox.stub(LibS3, 'getFileWithMetadataFromS3').resolves({
            body: LegalDocument.encrypt(Buffer.from('content')),
            metadata: { collectiveid: `${mergedAccount.id}` },
          });
          const res = await downloadWithValid2FA(legalDocument.id);
          expect(res.set.calledWith('Content-Type', 'application/pdf')).to.be.true;
        });

        it('accepts matching S3 object metadata', async () => {
          sandbox.stub(LibS3, 'getFileWithMetadataFromS3').resolves({
            body: LegalDocument.encrypt(Buffer.from('content')),
            metadata: { collectiveid: `${payee.CollectiveId}` },
          });
          const res = await downloadWithValid2FA(legalDocument.id);
          expect(res.set.calledWith('Content-Type', 'application/pdf')).to.be.true;
          expect(res.send.firstCall.args[0].toString()).to.equal('content');
        });
      });

      it('throws if 2FA is not enabled on the admin account', async () => {
        const hostAdminWithout2FA = await fakeUser();
        await host.addUserWithRole(hostAdminWithout2FA, 'ADMIN');
        await hostAdminWithout2FA.populateRoles();

        const req = makeRequest(hostAdminWithout2FA) as unknown as Request;
        const res = getResStub();
        req.params = { id: idEncode(legalDocument.id, 'legal-document') };
        await LegalDocumentsController.download(req, res as unknown as Response);
        expect(res.status.calledOnce).to.be.true;
        expect(res.send.calledOnce).to.be.true;
        expect(res.status.firstCall.args[0]).to.equal(403);
        expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Two-factor authentication required' });
      });

      it('must provide 2FA', async () => {
        const encryptedContent = LegalDocument.encrypt(Buffer.from('content'));
        sandbox.stub(LibS3, 'getFileWithMetadataFromS3').resolves({ body: encryptedContent, metadata: {} });
        const req = makeRequest(hostAdmin) as unknown as Request;
        const res = getResStub();
        req.params = { id: idEncode(legalDocument.id, 'legal-document') };
        await LegalDocumentsController.download(req, res as unknown as Response);
        expect(res.status.calledOnce).to.be.true;
        expect(res.send.calledOnce).to.be.true;
        expect(res.status.firstCall.args[0]).to.equal(401);
        expect(res.send.firstCall.args[0]).to.deep.equal({
          authenticationOptions: {},
          message: 'Two-factor authentication required',
          supportedMethods: ['totp', 'recovery_code'],
        });
      });

      it('should reject invalid 2FA codes', async () => {
        const encryptedContent = LegalDocument.encrypt(Buffer.from('content'));
        sandbox.stub(LibS3, 'getFileWithMetadataFromS3').resolves({ body: encryptedContent, metadata: {} });
        const req = makeRequest(hostAdmin) as unknown as Request;
        req.headers[TwoFactorAuthenticationHeader] = `totp 123456`;
        const res = getResStub();
        req.params = { id: idEncode(legalDocument.id, 'legal-document') };
        await LegalDocumentsController.download(req, res as unknown as Response);
        expect(res.status.calledOnce).to.be.true;
        expect(res.send.calledOnce).to.be.true;
        expect(res.status.firstCall.args[0]).to.equal(401);
        expect(res.send.firstCall.args[0]).to.deep.equal({ message: 'Two-factor authentication code is invalid' });
      });

      it('should decrypt and download file when valid 2FA is provided', async () => {
        const encryptedContent = LegalDocument.encrypt(Buffer.from('content'));
        sandbox.stub(LibS3, 'getFileWithMetadataFromS3').resolves({ body: encryptedContent, metadata: {} });
        const req = makeRequest(hostAdmin) as unknown as Request;
        sandbox.stub(TOTPLib, 'validateToken').resolves(true);
        req.headers[TwoFactorAuthenticationHeader] = `totp 123456`;
        const res = getResStub();
        req.params = { id: idEncode(legalDocument.id, 'legal-document') };
        await LegalDocumentsController.download(req, res as unknown as Response);
        expect(res.set.calledOnce).to.be.true;
        expect(res.send.calledOnce).to.be.true;
        expect(res.set.firstCall.args[0]).to.equal('Content-Type');
        expect(res.set.firstCall.args[1]).to.equal('application/pdf');
        expect(res.send.firstCall.args[0].toString()).to.equal('content');
      });

      describe('rate limiting', () => {
        let rateLimit: RateLimit;

        beforeEach(async () => {
          sandbox.stub(config.limits.taxForms, 'downloadPerHour').value(2);
          sandbox
            .stub(LibS3, 'getFileWithMetadataFromS3')
            .resolves({ body: LegalDocument.encrypt(Buffer.from('content')), metadata: {} });
          rateLimit = new RateLimit(`legal-document-download-${hostAdmin.id}`, 2);
          await rateLimit.reset();
        });

        afterEach(() => rateLimit.reset());

        const download = async (twoFactorCode?: string) => {
          const req = makeRequest(hostAdmin) as unknown as Request;
          if (twoFactorCode) {
            req.headers[TwoFactorAuthenticationHeader] = `totp ${twoFactorCode}`;
          }
          req.params = { id: idEncode(legalDocument.id, 'legal-document') };
          const res = getResStub();
          await LegalDocumentsController.download(req, res as unknown as Response);
          return res;
        };

        it('limits concurrent downloads', async () => {
          sandbox.stub(TOTPLib, 'validateToken').resolves(true);
          const responses = await Promise.all(Array.from({ length: 5 }, () => download('123456')));
          expect(responses.filter(res => res.set.calledWith('Content-Type', 'application/pdf'))).to.have.length(2);
          expect(responses.filter(res => res.status.calledWith(429))).to.have.length(3);
        });

        it('does not count requests that fail the 2FA check', async () => {
          const res = await download();
          expect(res.status.firstCall.args[0]).to.equal(401);
          expect(await rateLimit.getCallsCount()).to.equal(0);
        });
      });
    });
  });
});
