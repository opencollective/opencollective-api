import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import type { InferCreationAttributes } from 'sequelize';

import ActivityTypes from '../../../../../server/constants/activities';
import { CollectiveType } from '../../../../../server/constants/collectives';
import OrderStatuses from '../../../../../server/constants/order-status';
import PlatformConstants from '../../../../../server/constants/platform';
import { UseVendorPolicyValue } from '../../../../../server/constants/policies';
import MemberRoles from '../../../../../server/constants/roles';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import { crypto } from '../../../../../server/lib/encryption';
import { EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import models, { Collective, Expense, Member, User } from '../../../../../server/models';
import { LEGAL_DOCUMENT_TYPE } from '../../../../../server/models/LegalDocument';
import { PayoutMethodTypes } from '../../../../../server/models/PayoutMethod';
import {
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  fakeHost,
  fakeMemberInvitation,
  fakeOpenCollectiveS3URL,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakePayoutMethod,
  fakePrivateHost,
  fakeProject,
  fakeTransaction,
  fakeUser,
  fakeVendor,
  multiple,
} from '../../../../test-helpers/fake-data';
import { getMockFileUpload, graphqlQueryV2 } from '../../../../utils';

describe('server/graphql/v2/mutation/VendorMutations', () => {
  const vendorData = {
    name: 'Zorg',
    legalName: 'Zorg Inc',
    location: {
      country: 'FR',
      address: 'Zorg Planet, 123',
    },
    imageUrl: 'https://zorg.com/logo.png',
    vendorInfo: {
      taxType: 'VAT',
      taxId: 'FRXX999999999',
      taxFormUrl: 'https://zorg.com/taxform.pdf',
      notes: 'Zorg is a great vendor',
    },
  };

  let hostAdminUser: User, host: Collective;
  beforeEach(async () => {
    hostAdminUser = await fakeUser();
    host = await fakeHost({ admin: hostAdminUser });
    await host.createRequiredLegalDocument({ type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM } as unknown as Parameters<
      Collective['createRequiredLegalDocument']
    >[0]); // For allowing tax form upload
  });

  afterEach(async () => {
    await models.Collective.destroy({ where: { type: 'VENDOR', ParentCollectiveId: host.id }, force: true });
  });

  describe('createVendor', () => {
    const createVendorMutation = gql`
      mutation CreateVendorTest($host: AccountReferenceInput!, $vendor: VendorCreateInput!) {
        createVendor(host: $host, vendor: $vendor) {
          id
          legacyId
          type
          slug
          name
          imageUrl
        }
      }
    `;

    it('must be authenticated', async () => {
      const result = await graphqlQueryV2(createVendorMutation, {
        host: { legacyId: host.id },
        vendor: vendorData,
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You need to be logged in to manage hosted accounts/);
    });

    it('must be fiscal-host admin', async () => {
      const randomUser = await fakeUser();
      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: host.id },
          vendor: vendorData,
        },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You're not authorized to create a vendor for this host/);
    });

    it('must be a fiscal host', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser, hasMoneyManagement: false });
      const result = await graphqlQueryV2(
        createVendorMutation,
        { host: { legacyId: organization.id }, vendor: { name: 'Zorg' } },
        hostAdminUser,
      );
      expect(result.errors?.[0].message).to.eq('Vendors must be created under a fiscal host');
      expect(await models.Collective.count({ where: { ParentCollectiveId: organization.id } })).to.eq(0);
    });

    it('must be connected to tax forms to upload a legal document', async () => {
      const hostWithoutTaxForm = await fakeHost({ admin: hostAdminUser });
      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: hostWithoutTaxForm.id },
          vendor: vendorData,
        },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Host does not require tax forms/);
    });

    it('creates vendors as private when the fiscal host is private', async () => {
      const admin = await fakeUser();
      const privateHost = await fakePrivateHost({ admin });
      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: privateHost.id },
          vendor: { ...vendorData, vendorInfo: { ...vendorData.vendorInfo, taxFormUrl: null } },
        },
        admin,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor).to.exist;
      expect(vendor!.isPrivate).to.be.true;
      expect(vendor!.ParentCollectiveId).to.equal(privateHost.id);
    });

    it('creates a vendor account', async () => {
      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: host.id },
          vendor: vendorData,
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor).to.exist;
      expect(vendor!.type).to.equal('VENDOR');
      expect(vendor!.ParentCollectiveId).to.equal(host.id);
      expect(vendor!.slug).to.include(`${host.id}-zorg`);
      expect(vendor!.name).to.equal('Zorg');
      expect(vendor!.legalName).to.equal('Zorg Inc');
      expect(vendor!.image).to.equal('https://zorg.com/logo.png');
      expect(vendor!.data.vendorInfo).to.deep.equal(vendorData.vendorInfo);
      expect(vendor!.settings.VAT).to.deep.equal({ number: vendorData.vendorInfo.taxId, type: 'OWN' });

      const location = await vendor!.getLocation();
      expect(location.address).to.equal('Zorg Planet, 123');
    });

    it('rejects a tax form URL pointing to the tax forms bucket', async () => {
      const victim = await fakeCollective();
      const taxFormUrl = fakeOpenCollectiveS3URL({
        bucket: config.taxForms.aws.s3.bucket,
        key: `US_TAX_FORM/${new Date().getFullYear()}/Name-${victim.id}.pdf`,
      });
      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: host.id },
          vendor: { ...vendorData, vendorInfo: { ...vendorData.vendorInfo, taxFormUrl } },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Links to tax forms stored on the platform cannot be set manually');
      expect(await models.Collective.count({ where: { type: 'VENDOR', ParentCollectiveId: host.id } })).to.eq(0);
    });

    it('accepts publicId in AccountReferenceInput for host', async () => {
      const publicId = `${EntityShortIdPrefix.Collective}_${host.id}`;
      await host.update({ publicId } as Parameters<Collective['update']>[0]);

      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { id: publicId },
          vendor: vendorData,
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor).to.exist;
      expect(vendor!.ParentCollectiveId).to.equal(host.id);
    });

    it('creates a vendor account with an image', async () => {
      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: host.id },
          vendor: {
            ...vendorData,
            image: getMockFileUpload('images/camera.png'),
            backgroundImage: getMockFileUpload('images/camera.png'),
          },
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor).to.exist;
      expect(vendor!.image).to.match(/\/account-avatar\/.+\/camera.png/);
      expect(vendor!.backgroundImage).to.match(/\/account-banner\/.+\/camera.png/);
    });

    it('persists useVendorPolicy when provided', async () => {
      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: host.id },
          vendor: { ...vendorData, useVendorPolicy: 'ALL_SUBMITTERS' },
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor!.data.useVendorPolicy).to.equal('ALL_SUBMITTERS');
    });

    it('defaults useVendorPolicy to null (inherit from host) when not provided', async () => {
      const result = await graphqlQueryV2(
        createVendorMutation,
        { host: { legacyId: host.id }, vendor: vendorData },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor!.data.useVendorPolicy).to.be.null;
    });

    it('persists canBeUsedWithAccountIds for "host-only" state ([host])', async () => {
      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: host.id },
          vendor: { ...vendorData, canBeUsedWithAccounts: [{ legacyId: host.id }] },
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor!.data.canBeUsedWithAccountIds).to.deep.equal([host.id]);
    });

    it('persists canBeUsedWithAccountIds for specific collectives', async () => {
      const collectiveA = await fakeCollective({ HostCollectiveId: host.id });
      const collectiveB = await fakeCollective({ HostCollectiveId: host.id });

      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: host.id },
          vendor: {
            ...vendorData,
            canBeUsedWithAccounts: [{ legacyId: collectiveA.id }, { legacyId: collectiveB.id }],
          },
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor!.data.canBeUsedWithAccountIds).to.have.members([collectiveA.id, collectiveB.id]);
    });

    it('accepts the deprecated `visibleToAccounts` alias for backward compat', async () => {
      const collectiveA = await fakeCollective({ HostCollectiveId: host.id });

      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: host.id },
          vendor: { ...vendorData, visibleToAccounts: [{ legacyId: collectiveA.id }] },
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const vendor = await models.Collective.findByPk(result.data?.createVendor?.legacyId);
      expect(vendor!.data.canBeUsedWithAccountIds).to.deep.equal([collectiveA.id]);
    });

    it('blocks initial payout method when host requires 2FA for admins', async () => {
      const twoFactorHostAdmin = await fakeUser();
      const twoFactorHost = await fakeHost({
        admin: twoFactorHostAdmin,
        data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
      });

      const result = await graphqlQueryV2(
        createVendorMutation,
        {
          host: { legacyId: twoFactorHost.id },
          vendor: {
            name: 'New vendor',
            payoutMethod: {
              type: PayoutMethodTypes.PAYPAL,
              name: 'Attacker payout',
              data: { email: 'attacker-controlled@example.com', currency: 'USD' },
              isSaved: true,
            },
          },
        },
        twoFactorHostAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
    });
  });

  describe('editVendor', () => {
    const editVendorMutation = gql`
      mutation EditVendorTest($vendor: VendorEditInput!) {
        editVendor(vendor: $vendor) {
          legacyId
        }
      }
    `;

    it('must be authenticated', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id });
      const result = await graphqlQueryV2(editVendorMutation, {
        vendor: { legacyId: vendor.id },
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You need to be logged in to manage hosted accounts/);
    });

    it('must be fiscal-host admin', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id });
      const otherUser = await fakeUser();
      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: { legacyId: vendor.id },
        },
        otherUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You're not authorized to edit a vendor for this host/);
    });

    it('must be a vendor', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.COLLECTIVE, ParentCollectiveId: host.id });
      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: { legacyId: vendor.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Account is not a vendor/);
    });

    it('rejects a tax form URL pointing to the tax forms bucket', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        name: 'Original name',
        data: { vendorInfo: vendorData.vendorInfo },
      });
      const taxFormUrl = fakeOpenCollectiveS3URL({
        bucket: config.taxForms.aws.s3.bucket,
        key: `US_TAX_FORM/${new Date().getFullYear()}/Name-${vendor.id}.pdf`,
      });
      const result = await graphqlQueryV2(
        editVendorMutation,
        { vendor: { legacyId: vendor.id, name: 'New name', vendorInfo: { ...vendorData.vendorInfo, taxFormUrl } } },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Links to tax forms stored on the platform cannot be set manually');

      await vendor.reload();
      expect(vendor.name).to.equal('Original name');
      expect(vendor.data.vendorInfo!.taxFormUrl).to.equal(vendorData.vendorInfo.taxFormUrl);
      expect(await models.LegalDocument.count({ where: { CollectiveId: vendor.id } })).to.eq(0);
    });

    it('edits a vendor account', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { vendorInfo: vendorData.vendorInfo },
      });
      const newVendorData = {
        legacyId: vendor.id,
        name: 'Zorg 2',
        legalName: 'Zorg 2 Inc',
        location: {
          country: 'FR',
          address: 'Zorg Avenue, 1',
        },
        vendorInfo: {
          taxType: 'VAT',
          taxId: 'BE0411905847',
          notes: 'Zorg is still great vendor',
        },
        image: getMockFileUpload('images/camera.png'),
        backgroundImage: getMockFileUpload('images/camera.png'),
      };
      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: newVendorData,
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await vendor.reload();

      expect(result.data?.editVendor?.legacyId).to.equal(vendor.id);
      expect(vendor.type).to.equal('VENDOR');
      expect(vendor.name).to.equal('Zorg 2');
      expect(vendor.legalName).to.equal('Zorg 2 Inc');
      expect(vendor.settings.VAT).to.deep.equal({ number: newVendorData.vendorInfo.taxId, type: 'OWN' });
      expect(vendor.data.vendorInfo).to.deep.equal({ ...vendorData.vendorInfo, ...newVendorData.vendorInfo });
      expect(vendor.image).to.match(/\/account-avatar\/.+\/camera.png/);
      expect(vendor.backgroundImage).to.match(/\/account-banner\/.+\/camera.png/);

      const location = await vendor.getLocation();
      expect(location.address).to.equal('Zorg Avenue, 1');
    });

    it('saves the tax ID in settings when only vendorInfo is provided', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id, settings: {} });
      const result = await graphqlQueryV2(
        editVendorMutation,
        { vendor: { legacyId: vendor.id, vendorInfo: { taxType: 'VAT', taxId: 'BE0411905847' } } },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await vendor.reload();
      expect(vendor.settings.VAT).to.deep.equal({ number: 'BE0411905847', type: 'OWN' });
      expect(vendor.data.vendorInfo).to.deep.include({ taxType: 'VAT', taxId: 'BE0411905847' });
    });

    it('keeps a free-text tax type in vendorInfo only, never as a settings key', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id, settings: {} });
      const result = await graphqlQueryV2(
        editVendorMutation,
        { vendor: { legacyId: vendor.id, vendorInfo: { taxType: 'budget', taxId: '123' } } },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;

      await vendor.reload();
      expect(vendor.settings).to.not.have.property('budget');
      expect(vendor.data.vendorInfo).to.deep.include({ taxType: 'budget', taxId: '123' });
    });

    it('invalidates existing Payout Method and updates existing Expenses', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { vendorInfo: vendorData.vendorInfo },
      });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const existingPayoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
      const existingExpense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: vendor.id,
        PayoutMethodId: existingPayoutMethod.id,
        status: 'PENDING',
      });
      const existingPaidExpense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: vendor.id,
        PayoutMethodId: existingPayoutMethod.id,
        status: 'PAID',
      });
      const newVendorData = {
        legacyId: vendor.id,
        payoutMethod: {
          type: 'PAYPAL',
          name: 'Zorg Inc',
          data: { email: 'zorg@zorg.com', currency: 'USD' },
          isSaved: true,
        },
      };
      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: newVendorData,
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await existingPayoutMethod.reload();
      expect(existingPayoutMethod.isSaved).to.be.false;

      await existingExpense.reload();
      expect(existingExpense.PayoutMethodId).to.not.equal(existingPayoutMethod.id);

      await existingPaidExpense.reload();
      expect(existingPaidExpense.PayoutMethodId).to.equal(existingPayoutMethod.id);

      await models.PayoutMethod.destroy({ where: { CollectiveId: vendor.id }, force: true });
      await models.Expense.destroy({ where: { FromCollectiveId: vendor.id }, force: true });
    });

    it('keeps the payout method of the expenses of accounts that left the host', async () => {
      const activeHost = await fakeActiveHost({ admin: hostAdminUser });
      const vendor = await fakeVendor({ ParentCollectiveId: activeHost.id });
      const payoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
      const [hostedAccount, accountWithoutHost, accountWithNewHost] = await multiple(fakeCollective, 3, {
        HostCollectiveId: activeHost.id,
      });
      const project = await fakeProject({ ParentCollectiveId: hostedAccount.id });
      await project.update({ HostCollectiveId: null });
      const createExpense = (account: Collective) =>
        fakeExpense({
          CollectiveId: account.id,
          FromCollectiveId: vendor.id,
          PayoutMethodId: payoutMethod.id,
          status: 'APPROVED',
        });
      const expenseOfHost = await createExpense(activeHost);
      const expenseOfHostedAccount = await createExpense(hostedAccount);
      const expenseOfProject = await createExpense(project);
      const expenseWithoutHost = await createExpense(accountWithoutHost);
      const expenseWithNewHost = await createExpense(accountWithNewHost);
      await accountWithoutHost.changeHost(null, hostAdminUser);
      const newHost = await fakeActiveHost();
      await accountWithNewHost.changeHost(newHost.id, hostAdminUser, { shouldAutomaticallyApprove: true });

      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: {
            legacyId: vendor.id,
            payoutMethod: {
              type: 'PAYPAL',
              data: { email: 'new-address@example.com', currency: 'USD' },
              isSaved: true,
            },
          },
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const [newPayoutMethod] = await vendor.getPayoutMethods({ where: { isSaved: true } });
      expect(newPayoutMethod.id).to.not.equal(payoutMethod.id);
      const getPayoutMethodId = async (expense: Expense) => (await expense.reload()).PayoutMethodId;
      expect(await getPayoutMethodId(expenseOfHost)).to.equal(newPayoutMethod.id);
      expect(await getPayoutMethodId(expenseOfHostedAccount)).to.equal(newPayoutMethod.id);
      expect(await getPayoutMethodId(expenseOfProject)).to.equal(newPayoutMethod.id);
      expect(await getPayoutMethodId(expenseWithoutHost)).to.equal(payoutMethod.id);
      expect(await getPayoutMethodId(expenseWithNewHost)).to.equal(payoutMethod.id);
    });

    it('updates the data (e.g. currency) of an existing payout method when its id is provided', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { vendorInfo: vendorData.vendorInfo },
      });
      const existingPayoutMethod = await fakePayoutMethod({
        CollectiveId: vendor.id,
        type: PayoutMethodTypes.PAYPAL,
        isSaved: true,
        data: { email: 'zorg@zorg.com', currency: 'USD' },
      });

      const newVendorData = {
        legacyId: vendor.id,
        payoutMethod: {
          id: existingPayoutMethod.publicId,
          type: 'PAYPAL',
          name: null,
          data: { email: 'zorg@zorg.com', currency: 'AUD' },
        },
      };
      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: newVendorData,
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await existingPayoutMethod.reload();
      expect(existingPayoutMethod.currency).to.equal('AUD');
      expect((existingPayoutMethod.data as { currency: string }).currency).to.equal('AUD');
      expect(existingPayoutMethod.isSaved).to.be.true;

      await models.PayoutMethod.destroy({ where: { CollectiveId: vendor.id }, force: true });
    });

    it('blocks payout-method changes when host requires 2FA for admins', async () => {
      const createPayoutMethodMutation = gql`
        mutation CreatePayoutMethod($payoutMethod: PayoutMethodInput!, $account: AccountReferenceInput!) {
          createPayoutMethod(payoutMethod: $payoutMethod, account: $account) {
            id
          }
        }
      `;

      const editPayoutMethodMutation = gql`
        mutation EditPayoutMethod($payoutMethod: PayoutMethodInput!) {
          editPayoutMethod(payoutMethod: $payoutMethod) {
            id
          }
        }
      `;

      const twoFactorHostAdmin = await fakeUser();
      const twoFactorHost = await fakeHost({
        admin: twoFactorHostAdmin,
        data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
      });

      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: twoFactorHost.id,
      });

      const existingPayoutMethod = await fakePayoutMethod({
        CollectiveId: vendor.id,
        isSaved: true,
        type: PayoutMethodTypes.PAYPAL,
        data: { email: 'vendor-original@example.com', currency: 'USD' },
      });

      const approvedExpense = await fakeExpense({
        FromCollectiveId: vendor.id,
        PayoutMethodId: existingPayoutMethod.id,
        status: 'APPROVED',
      });

      const newPayoutMethodPayload = {
        type: PayoutMethodTypes.PAYPAL,
        name: 'Attacker payout',
        data: { email: 'attacker-controlled@example.com', currency: 'USD' },
        isSaved: true,
      };

      const createBlocked = await graphqlQueryV2(
        createPayoutMethodMutation,
        { payoutMethod: newPayoutMethodPayload, account: { legacyId: vendor.id } },
        twoFactorHostAdmin,
      );
      expect(createBlocked.errors).to.exist;
      expect(createBlocked.errors![0].message).to.equal('Two factor authentication must be configured');

      const editBlocked = await graphqlQueryV2(
        editPayoutMethodMutation,
        {
          payoutMethod: {
            id: idEncode(existingPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
            type: existingPayoutMethod.type,
            name: 'Renamed',
            data: existingPayoutMethod.data,
          },
        },
        twoFactorHostAdmin,
      );
      expect(editBlocked.errors).to.exist;
      expect(editBlocked.errors![0].message).to.equal('Two factor authentication must be configured');

      const editVendorResult = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: {
            legacyId: vendor.id,
            payoutMethod: newPayoutMethodPayload,
          },
        },
        twoFactorHostAdmin,
      );
      expect(editVendorResult.errors).to.exist;
      expect(editVendorResult.errors![0].message).to.equal('Two factor authentication must be configured');

      await existingPayoutMethod.reload();
      expect(existingPayoutMethod.isSaved).to.be.true;

      await approvedExpense.reload();
      expect(approvedExpense.PayoutMethodId).to.equal(existingPayoutMethod.id);

      await models.Expense.destroy({ where: { id: approvedExpense.id }, force: true });
      await models.PayoutMethod.destroy({ where: { CollectiveId: vendor.id }, force: true });
      await models.Collective.destroy({ where: { id: vendor.id }, force: true });
    });

    it('prevents selecting a payout method owned by another account', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { vendorInfo: vendorData.vendorInfo },
      });
      const otherAccount = await fakeCollective();
      const otherAccountPayoutMethod = await fakePayoutMethod({
        CollectiveId: otherAccount.id,
        type: PayoutMethodTypes.PAYPAL,
        isSaved: true,
        data: { email: 'other@example.com', currency: 'USD' },
      });
      const existingPayoutMethod = await fakePayoutMethod({ CollectiveId: vendor.id, isSaved: true });
      const pendingExpense = await fakeExpense({
        FromCollectiveId: vendor.id,
        PayoutMethodId: existingPayoutMethod.id,
        status: 'PENDING',
      });
      const paidExpense = await fakeExpense({
        FromCollectiveId: vendor.id,
        PayoutMethodId: existingPayoutMethod.id,
        status: 'PAID',
      });

      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: {
            legacyId: vendor.id,
            payoutMethod: {
              id: otherAccountPayoutMethod.publicId,
            },
          },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Payout method does not belong to this vendor/);

      // The pending expense should now use the other account's payout method
      await pendingExpense.reload();
      expect(pendingExpense.PayoutMethodId).to.equal(existingPayoutMethod.id);

      // Paid expenses should not be updated
      await paidExpense.reload();
      expect(paidExpense.PayoutMethodId).to.equal(existingPayoutMethod.id);

      await models.Expense.destroy({ where: { id: [pendingExpense.id, paidExpense.id] }, force: true });
      await models.PayoutMethod.destroy({
        where: { id: [existingPayoutMethod.id, otherAccountPayoutMethod.id] },
        force: true,
      });
    });

    it('rejects selecting a payout method that belongs to another vendor on a different host', async () => {
      const hostAAdmin = await fakeUser();
      const hostA = await fakeActiveHost({ admin: hostAAdmin });
      const vendorA = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: hostA.id,
      });

      const hostB = await fakeActiveHost({ admin: await fakeUser() });
      const vendorB = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: hostB.id,
      });

      const payoutMethodVendorA = await fakePayoutMethod({ CollectiveId: vendorA.id, isSaved: true });
      const payoutMethodVendorB = await fakePayoutMethod({ CollectiveId: vendorB.id, isSaved: true });

      const expenseA = await fakeExpense({
        FromCollectiveId: vendorA.id,
        CollectiveId: hostA.id,
        HostCollectiveId: hostA.id,
        PayoutMethodId: payoutMethodVendorA.id,
        status: 'PENDING',
      });

      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: {
            legacyId: vendorA.id,
            payoutMethod: {
              id: payoutMethodVendorB.publicId,
            },
          },
        },
        hostAAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Payout method does not belong to this vendor/);

      await expenseA.reload();
      expect(expenseA.PayoutMethodId).to.equal(payoutMethodVendorA.id);
      await payoutMethodVendorB.reload();
      expect(payoutMethodVendorB.CollectiveId).to.equal(vendorB.id);
      expect(payoutMethodVendorB.isSaved).to.be.true;

      await models.Expense.destroy({ where: { id: expenseA.id }, force: true });
      await models.PayoutMethod.destroy({
        where: { id: [payoutMethodVendorA.id, payoutMethodVendorB.id] },
        force: true,
      });
    });

    it('rejects selecting a payout method that belongs to another vendor on the same host', async () => {
      const sameHostAdmin = await fakeUser();
      const sharedHost = await fakeActiveHost({ admin: sameHostAdmin });
      const vendorOne = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: sharedHost.id });
      const vendorTwo = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: sharedHost.id });

      const vendorOnePm = await fakePayoutMethod({ CollectiveId: vendorOne.id, isSaved: true });
      const vendorTwoPm = await fakePayoutMethod({ CollectiveId: vendorTwo.id, isSaved: true });

      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: {
            legacyId: vendorOne.id,
            payoutMethod: { id: vendorTwoPm.publicId },
          },
        },
        sameHostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Payout method does not belong to this vendor/);

      await models.PayoutMethod.destroy({
        where: { id: [vendorOnePm.id, vendorTwoPm.id] },
        force: true,
      });
    });

    it('rejects selecting a payout method that belongs to a regular user (not a vendor)', async () => {
      const hostAdmin = await fakeUser();
      const someHost = await fakeActiveHost({ admin: hostAdmin });
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: someHost.id });

      const victimUser = await fakeUser();
      const victimPm = await fakePayoutMethod({
        CollectiveId: victimUser.CollectiveId,
        type: PayoutMethodTypes.BANK_ACCOUNT,
        isSaved: true,
        data: {
          accountHolderName: 'Victim',
          currency: 'USD',
          type: 'aba',
          details: { address: { country: 'US' }, accountNumber: '12345678', abartn: '026009593' },
        },
      });

      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: {
            legacyId: vendor.id,
            payoutMethod: { id: victimPm.publicId },
          },
        },
        hostAdmin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Payout method does not belong to this vendor/);

      await victimPm.reload();
      expect(victimPm.CollectiveId).to.equal(victimUser.CollectiveId);
      expect(victimPm.isSaved).to.be.true;

      await models.PayoutMethod.destroy({ where: { id: victimPm.id }, force: true });
    });

    it('updates useVendorPolicy when provided', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { useVendorPolicy: UseVendorPolicyValue.HOST_ADMINS },
      });

      const result = await graphqlQueryV2(
        editVendorMutation,
        { vendor: { legacyId: vendor.id, name: vendor.name, useVendorPolicy: 'ALL_SUBMITTERS' } },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await vendor.reload();
      expect(vendor.data.useVendorPolicy).to.equal('ALL_SUBMITTERS');
    });

    it('preserves existing useVendorPolicy when arg is not provided', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { useVendorPolicy: UseVendorPolicyValue.HOST_ADMINS },
      });

      const result = await graphqlQueryV2(
        editVendorMutation,
        { vendor: { legacyId: vendor.id, name: 'Renamed' } },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await vendor.reload();
      expect(vendor.data.useVendorPolicy).to.equal('HOST_ADMINS');
    });

    it('clears useVendorPolicy when explicitly set to null', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { useVendorPolicy: UseVendorPolicyValue.HOST_ADMINS },
      });

      const result = await graphqlQueryV2(
        editVendorMutation,
        { vendor: { legacyId: vendor.id, name: vendor.name, useVendorPolicy: null } },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await vendor.reload();
      expect(vendor.data.useVendorPolicy).to.be.null;
    });

    it('updates canBeUsedWithAccountIds when canBeUsedWithAccounts is provided', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { canBeUsedWithAccountIds: [host.id] },
      });
      const collectiveA = await fakeCollective({ HostCollectiveId: host.id });

      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: {
            legacyId: vendor.id,
            name: vendor.name,
            canBeUsedWithAccounts: [{ legacyId: collectiveA.id }],
          },
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await vendor.reload();
      expect(vendor.data.canBeUsedWithAccountIds).to.deep.equal([collectiveA.id]);
    });

    it('preserves existing canBeUsedWithAccountIds when canBeUsedWithAccounts is not provided', async () => {
      const collectiveA = await fakeCollective({ HostCollectiveId: host.id });
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { canBeUsedWithAccountIds: [collectiveA.id] },
      });

      const result = await graphqlQueryV2(
        editVendorMutation,
        { vendor: { legacyId: vendor.id, name: 'Renamed' } },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await vendor.reload();
      expect(vendor.data.canBeUsedWithAccountIds).to.deep.equal([collectiveA.id]);
    });

    it('accepts the deprecated `visibleToAccounts` alias for backward compat', async () => {
      const vendor = await fakeCollective({
        type: CollectiveType.VENDOR,
        ParentCollectiveId: host.id,
        data: { canBeUsedWithAccountIds: [host.id] },
      });
      const collectiveA = await fakeCollective({ HostCollectiveId: host.id });

      const result = await graphqlQueryV2(
        editVendorMutation,
        {
          vendor: {
            legacyId: vendor.id,
            name: vendor.name,
            visibleToAccounts: [{ legacyId: collectiveA.id }],
          },
        },
        hostAdminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      await vendor.reload();
      expect(vendor.data.canBeUsedWithAccountIds).to.deep.equal([collectiveA.id]);
    });
  });

  describe('deleteVendor', () => {
    const deleteVendorMutation = gql`
      mutation DeleteVendorTest($vendor: AccountReferenceInput!) {
        deleteVendor(vendor: $vendor)
      }
    `;

    it('must be authenticated', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id });
      const result = await graphqlQueryV2(deleteVendorMutation, {
        vendor: { legacyId: vendor.id },
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You need to be logged in to manage hosted accounts/);
    });

    it('must be fiscal-host admin', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id });
      const otherUser = await fakeUser();
      const result = await graphqlQueryV2(
        deleteVendorMutation,
        {
          vendor: { legacyId: vendor.id },
        },
        otherUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You're not authorized to delete this vendor/);
    });

    it('must be a vendor', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.COLLECTIVE, ParentCollectiveId: host.id });
      const result = await graphqlQueryV2(
        deleteVendorMutation,
        {
          vendor: { legacyId: vendor.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Account is not a vendor/);
    });

    it('must have no transactions associated to it', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id });
      await fakeTransaction({ CollectiveId: vendor.id });
      const result = await graphqlQueryV2(
        deleteVendorMutation,
        {
          vendor: { legacyId: vendor.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Cannot delete a vendor with transactions/);
    });

    it('deletes a vendor account', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id });
      const result = await graphqlQueryV2(
        deleteVendorMutation,
        {
          vendor: { legacyId: vendor.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data?.deleteVendor).to.be.true;
      expect(await models.Collective.findByPk(vendor.id)).to.not.exist;
    });
  });

  describe('convertOrganizationToVendor', () => {
    const convertOrganizationToVendorMutation = gql`
      mutation ConvertOrganizationToVendorTest($organization: AccountReferenceInput!, $host: AccountReferenceInput!) {
        convertOrganizationToVendor(organization: $organization, host: $host) {
          id
          legacyId
          type
          slug
          name
          isActive
        }
      }
    `;

    let rootUser: User;
    beforeEach(async () => {
      rootUser = await fakeUser({ data: { isRoot: true } });
      const platform =
        (await models.Collective.findByPk(PlatformConstants.PlatformCollectiveId)) ||
        (await fakeOrganization({ id: PlatformConstants.PlatformCollectiveId }));
      await platform.addUserWithRole(rootUser, 'ADMIN');
      await rootUser.populateRoles({ force: true });
    });

    const convert = (organization: Collective, targetHost: Collective | null, user: User) =>
      graphqlQueryV2(
        convertOrganizationToVendorMutation,
        { organization: { legacyId: organization.id }, host: { legacyId: targetHost!.id } },
        user,
      );

    const expectUnchanged = async (organization: Collective) => {
      const reloaded = await models.Collective.findByPk(organization.id);
      expect(reloaded!.type).to.equal(CollectiveType.ORGANIZATION);
    };

    it('must be authenticated', async () => {
      const organization = await fakeOrganization();
      const result = await graphqlQueryV2(convertOrganizationToVendorMutation, {
        organization: { legacyId: organization.id },
        host: { legacyId: host.id },
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You need to be logged in to manage hosted accounts/);
    });

    it('must be an admin of the host', async () => {
      const randomUser = await fakeUser();
      const organization = await fakeOrganization({ admin: randomUser });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You're not authorized to convert this organization/);
    });

    it('must be an organization', async () => {
      const collective = await fakeCollective({ type: CollectiveType.COLLECTIVE });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: collective.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Account is not an Organization/);
    });

    it('must not be hosted by another collective', async () => {
      const otherHost = await fakeHost({ admin: hostAdminUser });
      const hostedOrg = await fakeOrganization({ HostCollectiveId: otherHost.id });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: hostedOrg.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Organization is hosted by another collective/);
    });

    it('must not have transactions to a different fiscal host', async () => {
      const otherHost = await fakeHost({ admin: hostAdminUser });
      const organization = await fakeOrganization();
      await fakeTransaction({ FromCollectiveId: organization.id, HostCollectiveId: otherHost.id });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(
        /Cannot convert an organization with transactions to another fiscal-host/,
      );
    });

    it('must not have admins that are not admins of the new host', async () => {
      const alienAdmin = await fakeUser();
      const organization = await fakeOrganization({ admin: alienAdmin });
      await models.Member.create({
        CollectiveId: organization.id,
        MemberCollectiveId: hostAdminUser.CollectiveId,
        role: MemberRoles.ADMIN,
        CreatedByUserId: hostAdminUser.id,
      } as InferCreationAttributes<Member>);
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(
        /Cannot convert an organization with admins that are not admins of the new host/,
      );
    });

    it('ensures admins of the organization are also admins of the host', async () => {
      // hostAdminUser is admin of the host; add them as admin of the org too
      const organization = await fakeOrganization({ admin: hostAdminUser });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      // Should succeed because the only org admin is also a host admin
      expect(result.errors).to.not.exist;
      expect(result.data?.convertOrganizationToVendor).to.exist;
      expect(result.data.convertOrganizationToVendor.type).to.equal('VENDOR');
    });

    it('fails when organization has an admin who is not a host admin', async () => {
      const orgOnlyAdmin = await fakeUser();
      // orgOnlyAdmin is admin of the org but NOT of the host
      const organization = await fakeOrganization({ admin: orgOnlyAdmin });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(
        /Cannot convert an organization with admins that are not admins of the new host/,
      );
    });

    it('converts an organization to a vendor', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser, name: 'Acme Corp' });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;
      const vendor = result.data?.convertOrganizationToVendor;
      expect(vendor).to.exist;
      expect(vendor.type).to.equal('VENDOR');
      expect(vendor.isActive).to.be.false;
      expect(vendor.legacyId).to.equal(organization.id);

      // Confirm DB state
      const reloaded = await models.Collective.findByPk(organization.id);
      expect(reloaded!.type).to.equal(CollectiveType.VENDOR);
      expect(reloaded!.ParentCollectiveId).to.equal(host.id);
      expect(reloaded!.isActive).to.be.false;
      // Original props stored in data
      expect((reloaded!.data?.originalOrganizationProps as Record<string, unknown>)?.type).to.equal(
        CollectiveType.ORGANIZATION,
      );
    });

    it('removes all members and member invitations after conversion', async () => {
      const orgMember = await fakeUser();
      const invitedUser = await fakeUser();
      const organization = await fakeOrganization({ admin: hostAdminUser });
      // Add orgMember as a MEMBER (not admin) so we don't fail the alien-admins check
      await models.Member.create({
        CollectiveId: organization.id,
        MemberCollectiveId: orgMember.CollectiveId,
        role: MemberRoles.MEMBER,
        CreatedByUserId: hostAdminUser.id,
      } as InferCreationAttributes<Member>);
      // Create a pending member invitation for the organization
      await fakeMemberInvitation({
        CollectiveId: organization.id,
        MemberCollectiveId: invitedUser.CollectiveId,
        role: MemberRoles.MEMBER,
      });

      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;

      const remainingMembers = await models.Member.findAll({ where: { CollectiveId: organization.id } });
      expect(remainingMembers).to.have.length(0);

      const remainingInvitations = await models.MemberInvitation.findAll({ where: { CollectiveId: organization.id } });
      expect(remainingInvitations).to.have.length(0);
    });

    it('requires the caller to be an admin of the organization', async () => {
      const sharedAdmin = await fakeUser();
      await host.addUserWithRole(sharedAdmin, 'ADMIN');
      const organization = await fakeOrganization({ admin: sharedAdmin });

      const result = await convert(organization, host, hostAdminUser);
      expect(result.errors![0].message).to.match(/You're not authorized to convert this organization/);
      await expectUnchanged(organization);
    });

    it('lets root convert without being an admin of the organization', async () => {
      const sharedAdmin = await fakeUser();
      await host.addUserWithRole(sharedAdmin, 'ADMIN');
      await host.addUserWithRole(rootUser, 'ADMIN');
      const organization = await fakeOrganization({ admin: sharedAdmin });

      const result = await convert(organization, host, rootUser);
      expect(result.errors).to.not.exist;
    });

    it('refuses organizations without admins, even for root', async () => {
      await host.addUserWithRole(rootUser, 'ADMIN');
      const organization = await fakeOrganization({ CreatedByUserId: hostAdminUser.id });

      for (const user of [hostAdminUser, rootUser]) {
        const result = await convert(organization, host, user);
        expect(result.errors![0].message).to.match(/without admins. Please contact support/);
      }
      await expectUnchanged(organization);
    });

    it('requires the host to be an organization with money management', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser });
      const hosts = [
        await fakeCollective({ admin: hostAdminUser }),
        await fakeOrganization({ admin: hostAdminUser }),
        await models.Collective.findByPk(hostAdminUser.CollectiveId),
      ];

      for (const invalidHost of hosts) {
        const result = await convert(organization, invalidHost, hostAdminUser);
        expect(result.errors![0].message).to.match(/must be an organization with money management/);
      }
      await expectUnchanged(organization);
    });

    it('refuses organizations with money management', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser, hasMoneyManagement: true });
      const result = await convert(organization, host, hostAdminUser);
      expect(result.errors![0].message).to.match(/with money management or hosting/);
    });

    it('refuses organizations with saved payment methods', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser });
      await fakePaymentMethod({ CollectiveId: organization.id, saved: true });
      const result = await convert(organization, host, hostAdminUser);
      expect(result.errors![0].message).to.match(/saved payment methods/);
      await expectUnchanged(organization);
    });

    it('refuses organizations with connected accounts', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser });
      await fakeConnectedAccount({ CollectiveId: organization.id });
      const result = await convert(organization, host, hostAdminUser);
      expect(result.errors![0].message).to.match(/connected accounts/);
      await expectUnchanged(organization);
    });

    it('refuses organizations with active recurring contributions', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser });
      await fakeOrder({ FromCollectiveId: organization.id, interval: 'month', status: OrderStatuses.ACTIVE });
      const result = await convert(organization, host, hostAdminUser);
      expect(result.errors![0].message).to.match(/active recurring contributions/);
      await expectUnchanged(organization);
    });

    it('asks for a 2FA token when the user has 2FA enabled', async () => {
      const user = await fakeUser({ twoFactorAuthToken: crypto.encrypt('JBSWY3DPEHPK3PXP').toString() });
      await host.addUserWithRole(user, 'ADMIN');
      const organization = await fakeOrganization({ admin: user });
      const result = await convert(organization, host, user);
      expect(result.errors![0].extensions.code).to.equal('2FA_REQUIRED');
      await expectUnchanged(organization);
    });

    it('records an activity and the removed admins', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser });
      const result = await convert(organization, host, hostAdminUser);
      expect(result.errors).to.not.exist;

      const activity = await models.Activity.findOne({
        where: { type: ActivityTypes.ORGANIZATION_CONVERTED_TO_VENDOR, FromCollectiveId: organization.id },
      });
      expect(activity!.CollectiveId).to.equal(host.id);
      expect(activity!.UserId).to.equal(hostAdminUser.id);

      const reloaded = await models.Collective.findByPk(organization.id);
      expect(
        (reloaded!.data.originalOrganizationProps as Record<string, unknown>)['adminMemberCollectiveIds'],
      ).to.deep.equal([hostAdminUser.CollectiveId]);
    });

    it('allows conversion when the organization has no transactions', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data?.convertOrganizationToVendor.type).to.equal('VENDOR');
    });

    it('allows conversion when the organization has transactions only to the target host', async () => {
      const organization = await fakeOrganization({ admin: hostAdminUser });
      await fakeTransaction({ FromCollectiveId: organization.id, HostCollectiveId: host.id });
      const result = await graphqlQueryV2(
        convertOrganizationToVendorMutation,
        {
          organization: { legacyId: organization.id },
          host: { legacyId: host.id },
        },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data?.convertOrganizationToVendor.type).to.equal('VENDOR');
    });
  });
});
