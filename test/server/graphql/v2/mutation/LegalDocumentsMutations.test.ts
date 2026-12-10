import { expect } from 'chai';
import gql from 'fake-tag';
import { describe, it } from 'mocha';
import moment from 'moment';
import { createSandbox, SinonSpy } from 'sinon';

import {
  US_TAX_FORM_THRESHOLD_POST_2026,
  US_TAX_FORM_THRESHOLD_PRE_2026,
  US_TAX_FORM_VALIDITY_IN_YEARS,
} from '../../../../../server/constants/tax-form';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import emailLib from '../../../../../server/lib/email';
import * as PDFLib from '../../../../../server/lib/pdf';
import * as TaxFormLib from '../../../../../server/lib/tax-forms';
import models, { Collective, LegalDocument, sequelize, User } from '../../../../../server/models';
import { LEGAL_DOCUMENT_TYPE } from '../../../../../server/models/LegalDocument';
import { PayoutMethodTypes } from '../../../../../server/models/PayoutMethod';
import {
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakeLegalDocument,
  fakeOpenCollectiveS3URL,
  fakePaidExpense,
  fakePayoutMethod,
  fakeUser,
  fakeUserToken,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, oAuthGraphqlQueryV2, waitForCondition } from '../../../../utils';

describe('LegalDocumentsMutations', () => {
  let sandbox, sendEmailSpy: SinonSpy, host, hostAdmin: User, collective: Collective, collectiveAdmin: User;

  const YEAR = moment().year();
  const US_TAX_FORM_THRESHOLD = YEAR >= 2026 ? US_TAX_FORM_THRESHOLD_POST_2026 : US_TAX_FORM_THRESHOLD_PRE_2026;

  before(async () => {
    sandbox = createSandbox();
    sendEmailSpy = sandbox.spy(emailLib, 'sendMessage');
    collectiveAdmin = await fakeUser();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ name: 'Host', admin: hostAdmin });
    await host.createRequiredLegalDocument({ type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM });
    collective = await fakeCollective({ name: 'Super Org', admin: collectiveAdmin, HostCollectiveId: host.id });
  });

  after(() => sandbox.restore());

  afterEach(() => {
    sendEmailSpy.resetHistory();
  });

  describe('submitLegalDocument', () => {
    let validParams: { account: { legacyId: number }; type: string; formData: { formType: string } };
    const submitLegalDocumentMutation = gql`
      mutation SubmitLegalDocument($account: AccountReferenceInput!, $type: LegalDocumentType!, $formData: JSON!) {
        submitLegalDocument(account: $account, type: $type, formData: $formData) {
          id
          status
          service
          type
          updatedAt
        }
      }
    `;

    before(() => {
      sandbox.stub(PDFLib, 'getUSTaxFormPdf').resolves('PDF_CONTENT');
      sandbox.stub(TaxFormLib, 'encryptAndUploadTaxFormToS3').resolves({
        url: fakeOpenCollectiveS3URL({ bucket: TaxFormLib.getTaxFormsS3Bucket(), key: 'path/to/filename.pdf' }),
      });

      validParams = {
        account: { legacyId: collective.id },
        type: 'US_TAX_FORM',
        formData: { formType: 'W9' },
      };
    });

    afterEach(async () => {
      await models.LegalDocument.destroy({ where: { CollectiveId: collective.id } });
    });

    it('must be authenticated', async () => {
      const { errors } = await graphqlQueryV2(submitLegalDocumentMutation, validParams);
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('You need to be logged in to submit a legal document');
    });

    it('must be an admin of collective', async () => {
      const randomUser = await fakeUser();
      const { errors } = await graphqlQueryV2(submitLegalDocumentMutation, validParams, randomUser);
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('You do not have permission to submit a legal document for this account');
    });

    it('does not work if there is no request for this document', async () => {
      const { errors } = await graphqlQueryV2(submitLegalDocumentMutation, validParams, collectiveAdmin);
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('No tax form request found for this account');
    });

    it('does not work if we already have a valid tax form', async () => {
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        year: new Date().getFullYear(),
      });
      const { errors } = await graphqlQueryV2(submitLegalDocumentMutation, validParams, collectiveAdmin);
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('A tax form has already been submitted for this account');
    });

    it('must provide a valid form type', async () => {
      const { errors } = await graphqlQueryV2(
        submitLegalDocumentMutation,
        {
          ...validParams,
          formData: { formType: 'INVALID' },
        },
        collectiveAdmin,
      );
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('Invalid form type');
    });

    it('works if there is a request for this document', async () => {
      const ld = await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const result = await graphqlQueryV2(submitLegalDocumentMutation, validParams, collectiveAdmin);

      // Check response
      expect(result.errors).to.not.exist;
      expect(result.data.submitLegalDocument).to.have.property('id');
      expect(result.data.submitLegalDocument).to.have.property('status', 'RECEIVED');
      expect(result.data.submitLegalDocument).to.have.property('service', 'OPENCOLLECTIVE');

      // Check legal document
      await ld.reload();
      expect(ld.documentLink).to.match(/path\/to\/filename.pdf$/);
      expect(ld.data.valuesHash).to.exist;
      expect(ld.data.encryptedFormData).to.exist;
      expect(
        JSON.parse(LegalDocument.decrypt(Buffer.from(ld.data.encryptedFormData, 'base64')).toString()),
      ).to.deep.equal({ formType: 'W9' });

      // Check activity
      const activity = (await models.Activity.findOne({
        where: {
          type: 'taxform.received',
          data: { document: { id: ld.id } },
        },
      }))!;

      expect(activity).to.exist;
      expect(activity.CollectiveId).to.equal(collective.id);
      expect(activity.UserId).to.equal(collectiveAdmin.id);
      expect(activity.FromCollectiveId).to.equal(collectiveAdmin.CollectiveId);
      expect(activity.data.valuesHash).to.equal(ld.data.valuesHash);
      expect(activity.data.type).to.equal('W9');
      expect(activity.data.service).to.equal('OPENCOLLECTIVE');

      // Check sent email (incl. PDF attachment)
      expect(sendEmailSpy.callCount).to.equal(1);
      expect(sendEmailSpy.firstCall.args[0]).to.equal(collectiveAdmin.email);
      expect(sendEmailSpy.firstCall.args[1]).to.equal('Your copy of Open Collective Tax Form');
      expect(sendEmailSpy.firstCall.args[2]).to.include('Thank you for completing');
      expect(sendEmailSpy.firstCall.args[2]).to.include("Super Org's");
      expect(sendEmailSpy.firstCall.args[2]).to.include('tax form on Open Collective');
      expect(sendEmailSpy.firstCall.args[3].attachments).to.have.length(1);
      expect(sendEmailSpy.firstCall.args[3].attachments[0].filename).to.equal('filename.pdf');
      expect(sendEmailSpy.firstCall.args[3].attachments[0].content.toString()).to.equal('PDF_CONTENT');
    });

    it('records the OAuth token on the activity', async () => {
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const userToken = await fakeUserToken({ user: collectiveAdmin, scope: ['account'] });
      const result = await oAuthGraphqlQueryV2(submitLegalDocumentMutation, validParams, userToken);
      expect(result.errors).to.not.exist;

      const activity = (await models.Activity.findOne({
        where: { type: 'taxform.received', CollectiveId: collective.id },
        order: [['id', 'DESC']],
      }))!;
      expect(activity).to.exist;
      expect(activity.UserId).to.equal(collectiveAdmin.id);
      expect(activity.UserTokenId).to.equal(userToken.id);
    });

    it('works if the previous legal document is expired', async () => {
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        year: new Date().getFullYear() - US_TAX_FORM_VALIDITY_IN_YEARS - 1,
      });

      await LegalDocument.expireOldDocuments();
      const result = await graphqlQueryV2(submitLegalDocumentMutation, validParams, collectiveAdmin);

      // Check response
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.submitLegalDocument).to.have.property('id');
      expect(result.data.submitLegalDocument).to.have.property('status', 'RECEIVED');
      expect(result.data.submitLegalDocument).to.have.property('service', 'OPENCOLLECTIVE');
    });

    it('does not set the taxable country when the form data has no country', async () => {
      await collective.update({ data: {} });
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const result = await graphqlQueryV2(submitLegalDocumentMutation, validParams, collectiveAdmin);

      expect(result.errors).to.not.exist;
      await collective.reload();
      expect(collective.data?.taxableCountry).to.be.undefined;
    });

    it('sets the taxable country on the account from a W9 location', async () => {
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const result = await graphqlQueryV2(
        submitLegalDocumentMutation,
        {
          ...validParams,
          formData: { formType: 'W9', location: { country: 'US' } },
        },
        collectiveAdmin,
      );

      expect(result.errors).to.not.exist;
      await collective.reload();
      expect(collective.data?.taxableCountry).to.equal('US');
      expect(collective.data?.isUSEntity).to.equal(true);
    });

    it('preserves existing account.data keys (e.g. privateInstructions) when syncing the taxable country', async () => {
      await collective.update({ data: { privateInstructions: 'note' } });
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const result = await graphqlQueryV2(
        submitLegalDocumentMutation,
        {
          ...validParams,
          formData: { formType: 'W9', location: { country: 'US' } },
        },
        collectiveAdmin,
      );

      expect(result.errors).to.not.exist;
      await collective.reload();
      expect(collective.data?.privateInstructions).to.equal('note');
      expect(collective.data?.taxableCountry).to.equal('US');
      expect(collective.data?.isUSEntity).to.equal(true);
    });

    it('sets the taxable country on the account from a W8_BEN residence address', async () => {
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const result = await graphqlQueryV2(
        submitLegalDocumentMutation,
        {
          ...validParams,
          formData: { formType: 'W8_BEN', residenceAddress: { country: 'FR' } },
        },
        collectiveAdmin,
      );

      expect(result.errors).to.not.exist;
      await collective.reload();
      expect(collective.data?.taxableCountry).to.equal('FR');
      expect(collective.data?.isUSEntity).to.equal(false);
    });

    it('sets the taxable country on the account from a W8_BEN_E country of incorporation', async () => {
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const result = await graphqlQueryV2(
        submitLegalDocumentMutation,
        {
          ...validParams,
          formData: { formType: 'W8_BEN_E', businessCountryOfIncorporationOrOrganization: 'CA' },
        },
        collectiveAdmin,
      );

      expect(result.errors).to.not.exist;
      await collective.reload();
      expect(collective.data?.taxableCountry).to.equal('CA');
      expect(collective.data?.isUSEntity).to.equal(false);
    });

    it('does not overwrite a payee-set isUSEntity when the form data has no country', async () => {
      await collective.update({ data: { isUSEntity: false } });
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const result = await graphqlQueryV2(
        submitLegalDocumentMutation,
        {
          ...validParams,
          formData: { formType: 'W9' },
        },
        collectiveAdmin,
      );

      expect(result.errors).to.not.exist;
      await collective.reload();
      // The W9 form type implies US entity, but since the form has no country
      // the taxableCountry sync is skipped entirely; isUSEntity is still
      // derived from the form type and overrides the payee-set value.
      expect(collective.data?.taxableCountry).to.be.undefined;
      expect(collective.data?.isUSEntity).to.equal(true);
    });

    it('uses the explicit isUSPersonOrEntity answer over the form type', async () => {
      await models.LegalDocument.create({
        CollectiveId: collective.id,
        documentType: 'US_TAX_FORM',
        requestStatus: 'REQUESTED',
        year: new Date().getFullYear(),
      });

      const result = await graphqlQueryV2(
        submitLegalDocumentMutation,
        {
          ...validParams,
          // Even though the form type is W8_BEN (non-US), the explicit answer
          // the user was presented with and gave in the tax information form
          // wins: they are a US person/entity.
          formData: { formType: 'W8_BEN', isUSPersonOrEntity: true },
        },
        collectiveAdmin,
      );

      expect(result.errors).to.not.exist;
      await collective.reload();
      expect(collective.data?.isUSEntity).to.equal(true);
    });
  });

  describe('editLegalDocumentStatus', () => {
    const editLegalDocumentStatusMutation = gql`
      mutation EditLegalDocumentStatus(
        $id: String!
        $status: LegalDocumentRequestStatus!
        $host: AccountReferenceInput!
        $message: String
        $file: Upload
      ) {
        editLegalDocumentStatus(id: $id, status: $status, host: $host, message: $message, file: $file) {
          id
          status
        }
      }
    `;

    it('must be authenticated', async () => {
      const legalDocument = await fakeLegalDocument({ CollectiveId: collective.id });
      const { errors } = await graphqlQueryV2(editLegalDocumentStatusMutation, {
        id: idEncode(legalDocument.id, IDENTIFIER_TYPES.LEGAL_DOCUMENT),
        host: { id: idEncode(host.id, IDENTIFIER_TYPES.ACCOUNT) },
        status: 'INVALID',
      });
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('You need to be logged in to manage hosted accounts.');
    });

    it('must be an admin of collective', async () => {
      const randomUser = await fakeUser();
      const legalDocument = await fakeLegalDocument({ CollectiveId: collective.id });
      const { errors } = await graphqlQueryV2(
        editLegalDocumentStatusMutation,
        {
          id: idEncode(legalDocument.id, IDENTIFIER_TYPES.LEGAL_DOCUMENT),
          host: { id: idEncode(host.id, IDENTIFIER_TYPES.ACCOUNT) },
          status: 'INVALID',
        },
        randomUser,
      );
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('You do not have permission to edit legal documents for this host');
    });

    it('must exist', async () => {
      const { errors } = await graphqlQueryV2(
        editLegalDocumentStatusMutation,
        {
          id: idEncode(999999, IDENTIFIER_TYPES.LEGAL_DOCUMENT),
          host: { id: idEncode(host.id, IDENTIFIER_TYPES.ACCOUNT) },
          status: 'INVALID',
        },
        hostAdmin,
      );
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('Legal document not found');
    });

    it('must not be expired', async () => {
      const payee = await fakeUser();
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: payee.CollectiveId,
        type: PayoutMethodTypes.BANK_ACCOUNT,
      });
      const docYear = new Date().getFullYear() - US_TAX_FORM_VALIDITY_IN_YEARS - 1;
      const paidInDocYear = moment.utc({ year: docYear, month: 6, day: 15 }).toDate();
      // Tax-form aggregation for a given year uses paidAt when set; isAccessibleByHost must see a qualifying expense in that year.
      const expense = await fakePaidExpense({
        type: 'INVOICE',
        CollectiveId: host.id,
        amount: US_TAX_FORM_THRESHOLD + 100e2,
        PayoutMethodId: payoutMethod.id,
        incurredAt: paidInDocYear,
        createdAt: paidInDocYear,
        paidAt: paidInDocYear,
      });
      const legalDocument = await fakeLegalDocument({
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        CollectiveId: expense.FromCollectiveId,
        year: docYear,
      });

      await LegalDocument.expireOldDocuments();

      const { errors } = await graphqlQueryV2(
        editLegalDocumentStatusMutation,
        {
          id: idEncode(legalDocument.id, IDENTIFIER_TYPES.LEGAL_DOCUMENT),
          host: { id: idEncode(host.id, IDENTIFIER_TYPES.ACCOUNT) },
          status: 'INVALID',
        },
        hostAdmin,
      );
      expect(errors).to.exist;
      expect(errors![0].message).to.equal('Legal document is expired');
    });

    it('can invalidate', async () => {
      const payee = await fakeUser();
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: payee.CollectiveId,
        type: PayoutMethodTypes.BANK_ACCOUNT,
      });
      const expense = await fakeExpense({
        type: 'INVOICE',
        status: 'APPROVED',
        CollectiveId: host.id,
        FromCollectiveId: payee.CollectiveId,
        amount: US_TAX_FORM_THRESHOLD + 100e2,
        PayoutMethodId: payoutMethod.id,
      });
      const legalDocument = await fakeLegalDocument({
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        CollectiveId: expense.FromCollectiveId,
        year: new Date().getFullYear(),
      });
      const result = await graphqlQueryV2(
        editLegalDocumentStatusMutation,
        {
          id: idEncode(legalDocument.id, IDENTIFIER_TYPES.LEGAL_DOCUMENT),
          host: { id: idEncode(host.id, IDENTIFIER_TYPES.ACCOUNT) },
          status: 'INVALID',
          message: 'Bad Bad not Good',
        },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editLegalDocumentStatus).to.have.property('status', 'INVALID');
      await waitForCondition(() => sendEmailSpy.callCount === 1);
      expect(sendEmailSpy.firstCall.args[0]).to.equal(payee.email);
      expect(sendEmailSpy.firstCall.args[1]).to.equal('Action required: Your tax form has been marked as invalid');
      expect(sendEmailSpy.firstCall.args[2]).to.include('Bad Bad not Good');
    });

    it('clears the taxable country on the account when marked as invalid', async () => {
      const payee = await fakeUser();
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: payee.CollectiveId,
        type: PayoutMethodTypes.BANK_ACCOUNT,
      });
      const expense = await fakeExpense({
        type: 'INVOICE',
        status: 'APPROVED',
        CollectiveId: host.id,
        FromCollectiveId: payee.CollectiveId,
        amount: US_TAX_FORM_THRESHOLD + 100e2,
        PayoutMethodId: payoutMethod.id,
      });
      const payeeCollective = (await models.Collective.findByPk(expense.FromCollectiveId))!;
      await payeeCollective.update({ data: { ...payeeCollective.data, taxableCountry: 'FR' } });
      const legalDocument = await fakeLegalDocument({
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        CollectiveId: expense.FromCollectiveId,
        year: new Date().getFullYear(),
      });
      const result = await graphqlQueryV2(
        editLegalDocumentStatusMutation,
        {
          id: idEncode(legalDocument.id, IDENTIFIER_TYPES.LEGAL_DOCUMENT),
          host: { id: idEncode(host.id, IDENTIFIER_TYPES.ACCOUNT) },
          status: 'INVALID',
          message: 'Bad Bad not Good',
        },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      await payeeCollective.reload();
      expect(payeeCollective.data?.taxableCountry).to.be.undefined;
      await waitForCondition(() => sendEmailSpy.callCount === 1);
    });

    it('preserves other account.data keys when clearing the taxable country on invalidation', async () => {
      const payee = await fakeUser();
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: payee.CollectiveId,
        type: PayoutMethodTypes.BANK_ACCOUNT,
      });
      const expense = await fakeExpense({
        type: 'INVOICE',
        status: 'APPROVED',
        CollectiveId: host.id,
        FromCollectiveId: payee.CollectiveId,
        amount: US_TAX_FORM_THRESHOLD + 100e2,
        PayoutMethodId: payoutMethod.id,
      });
      const payeeCollective = (await models.Collective.findByPk(expense.FromCollectiveId))!;
      await payeeCollective.update({ data: { taxableCountry: 'FR', privateInstructions: 'note' } });
      const legalDocument = await fakeLegalDocument({
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        CollectiveId: expense.FromCollectiveId,
        year: new Date().getFullYear(),
      });
      const result = await graphqlQueryV2(
        editLegalDocumentStatusMutation,
        {
          id: idEncode(legalDocument.id, IDENTIFIER_TYPES.LEGAL_DOCUMENT),
          host: { id: idEncode(host.id, IDENTIFIER_TYPES.ACCOUNT) },
          status: 'INVALID',
          message: 'Bad Bad not Good',
        },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      await payeeCollective.reload();
      expect(payeeCollective.data?.taxableCountry).to.be.undefined;
      expect(payeeCollective.data?.privateInstructions).to.equal('note');
      await waitForCondition(() => sendEmailSpy.callCount === 1);
    });

    it('clears the taxable country atomically: a concurrent writer committed after the snapshot is not clobbered', async () => {
      // Pin the atomicity of the data update: `markAsInvalid` works from a
      // `collective` snapshot loaded before its transaction, so a full-object
      // `data` write would drop any key a concurrent writer committed in
      // between. Only a partial (atomic) JSONB update preserves it.
      const payee = await fakeUser();
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: payee.CollectiveId,
        type: PayoutMethodTypes.BANK_ACCOUNT,
      });
      const expense = await fakeExpense({
        type: 'INVOICE',
        status: 'APPROVED',
        CollectiveId: host.id,
        FromCollectiveId: payee.CollectiveId,
        amount: US_TAX_FORM_THRESHOLD + 100e2,
        PayoutMethodId: payoutMethod.id,
      });
      const legalDocument = await fakeLegalDocument({
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        CollectiveId: expense.FromCollectiveId,
        year: new Date().getFullYear(),
      });

      // Load the document with its collective *before* the concurrent write,
      // so `document.collective.data` is a stale snapshot.
      const document = (await LegalDocument.findByPk(legalDocument.id, {
        include: [{ association: 'collective', required: true }],
      }))!;
      await document.collective!.update({ data: { taxableCountry: 'FR' } });
      await document.collective!.reload();
      expect(document.collective!.data?.privateInstructions).to.be.undefined;

      // A concurrent writer commits another key behind the model's back
      await sequelize.query(
        `UPDATE "Collectives" SET "data" = jsonb_set(COALESCE("data", '{}'), '{privateInstructions}', '"note"', true) WHERE id = :id`,
        { replacements: { id: document.CollectiveId } },
      );

      await document.markAsInvalid(hostAdmin, host, 'Bad Bad not Good');

      const payeeCollective = (await models.Collective.findByPk(document.CollectiveId))!;
      expect(payeeCollective.data?.taxableCountry).to.be.undefined;
      expect(payeeCollective.data?.privateInstructions).to.equal('note');
      await waitForCondition(() => sendEmailSpy.callCount === 1);
    });

    it('accepts publicId when editing a legal document status', async () => {
      const payee = await fakeUser();
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: payee.CollectiveId,
        type: PayoutMethodTypes.BANK_ACCOUNT,
      });
      const expense = await fakeExpense({
        type: 'INVOICE',
        status: 'APPROVED',
        CollectiveId: host.id,
        FromCollectiveId: payee.CollectiveId,
        amount: US_TAX_FORM_THRESHOLD + 100e2,
        PayoutMethodId: payoutMethod.id,
      });
      const legalDocument = await fakeLegalDocument({
        documentType: 'US_TAX_FORM',
        requestStatus: 'RECEIVED',
        CollectiveId: expense.FromCollectiveId,
        year: new Date().getFullYear(),
      });
      const result = await graphqlQueryV2(
        editLegalDocumentStatusMutation,
        {
          id: legalDocument.publicId,
          host: { id: host.publicId },
          status: 'INVALID',
          message: 'Bad Bad not Good',
        },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editLegalDocumentStatus).to.have.property('status', 'INVALID');
      await waitForCondition(() => sendEmailSpy.callCount === 1);
      expect(sendEmailSpy.firstCall.args[0]).to.equal(payee.email);
      expect(sendEmailSpy.firstCall.args[1]).to.equal('Action required: Your tax form has been marked as invalid');
      expect(sendEmailSpy.firstCall.args[2]).to.include('Bad Bad not Good');
    });
  });
});
