import { expect } from 'chai';
import gql from 'fake-tag';

import ActivityTypes from '../../../../../server/constants/activities';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import { EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import models, { Collective, User } from '../../../../../server/models';
import ManualPaymentProvider, { ManualPaymentProviderTypes } from '../../../../../server/models/ManualPaymentProvider';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeCollective,
  fakeManualPaymentProvider,
  fakeOrder,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION = gql`
  mutation CreateManualPaymentProvider(
    $host: AccountReferenceInput!
    $manualPaymentProvider: ManualPaymentProviderCreateInput!
  ) {
    createManualPaymentProvider(host: $host, manualPaymentProvider: $manualPaymentProvider) {
      id
      type
      name
      instructions
      icon
      accountDetails
      referenceTemplate
      isArchived
      balanceAccountingCategory {
        id
        code
      }
    }
  }
`;

const UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION = gql`
  mutation UpdateManualPaymentProvider(
    $manualPaymentProvider: ManualPaymentProviderReferenceInput!
    $input: ManualPaymentProviderUpdateInput!
  ) {
    updateManualPaymentProvider(manualPaymentProvider: $manualPaymentProvider, input: $input) {
      id
      type
      name
      instructions
      icon
      accountDetails
      referenceTemplate
      isArchived
      balanceAccountingCategory {
        id
        code
      }
    }
  }
`;

const DELETE_MANUAL_PAYMENT_PROVIDER_MUTATION = gql`
  mutation DeleteManualPaymentProvider($manualPaymentProvider: ManualPaymentProviderReferenceInput!) {
    deleteManualPaymentProvider(manualPaymentProvider: $manualPaymentProvider) {
      id
      isArchived
    }
  }
`;

const REORDER_MANUAL_PAYMENT_PROVIDERS_MUTATION = gql`
  mutation ReorderManualPaymentProviders(
    $host: AccountReferenceInput!
    $type: ManualPaymentProviderType!
    $providers: [ManualPaymentProviderReferenceInput!]!
  ) {
    reorderManualPaymentProviders(host: $host, type: $type, providers: $providers) {
      id
      name
    }
  }
`;

describe('server/graphql/v2/mutation/ManualPaymentProviderMutations', () => {
  let host: Collective, hostAdmin: User, randomUser: User;

  before(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    randomUser = await fakeUser();
  });

  describe('createManualPaymentProvider', () => {
    it('requires authentication', async () => {
      const result = await graphqlQueryV2(CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION, {
        host: { legacyId: host.id },
        manualPaymentProvider: {
          type: 'BANK_TRANSFER',
          name: 'Test Provider',
          instructions: '<p>Transfer to our account</p>',
        },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('requires host admin permission', async () => {
      const result = await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: host.id },
          manualPaymentProvider: {
            type: 'BANK_TRANSFER',
            name: 'Test Provider',
            instructions: '<p>Transfer to our account</p>',
          },
        },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('validates that account is a host', async () => {
      const collective = await fakeCollective();
      const collectiveAdmin = await fakeUser();
      await collective.addUserWithRole(collectiveAdmin, 'ADMIN');

      const result = await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: collective.id },
          manualPaymentProvider: {
            type: 'BANK_TRANSFER',
            name: 'Test Provider',
            instructions: '<p>Transfer to our account</p>',
          },
        },
        collectiveAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('Only hosts can have manual payment providers');
    });

    it('creates a manual payment provider', async () => {
      const result = await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: host.id },
          manualPaymentProvider: {
            type: 'BANK_TRANSFER',
            name: 'Wire Transfer',
            instructions: '<p>Please wire to our bank</p>',
            icon: 'Landmark',
            accountDetails: { bankName: 'Test Bank', accountNumber: '123456' },
          },
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const provider = result.data.createManualPaymentProvider;
      expect(provider.type).to.equal('BANK_TRANSFER');
      expect(provider.name).to.equal('Wire Transfer');
      expect(provider.instructions).to.equal('<p>Please wire to our bank</p>');
      expect(provider.icon).to.equal('Landmark');
      expect(provider.accountDetails).to.deep.equal({ bankName: 'Test Bank', accountNumber: '123456' });
      expect(provider.isArchived).to.be.false;

      // Verify it was saved in the database
      const savedProvider = (await models.ManualPaymentProvider.findOne({
        where: { CollectiveId: host.id, name: 'Wire Transfer' },
      }))!;
      expect(savedProvider).to.exist;
      expect(savedProvider.type).to.equal('BANK_TRANSFER');
      expect(savedProvider.data).to.deep.equal({
        accountDetails: { bankName: 'Test Bank', accountNumber: '123456' },
      });

      // Verify MANUAL_PAYMENT_PROVIDER_CREATED activity was created
      const activity = (await models.Activity.findOne({
        where: {
          type: ActivityTypes.MANUAL_PAYMENT_PROVIDER_CREATED,
          CollectiveId: host.id,
          UserId: hostAdmin.id,
        },
        order: [['createdAt', 'DESC']],
      }))!;
      expect(activity).to.exist;
      expect(activity.HostCollectiveId).to.equal(host.id);
      expect(activity.data?.manualPaymentProvider).to.deep.include({
        id: savedProvider.id,
        name: 'Wire Transfer',
        type: 'BANK_TRANSFER',
      });
    });

    it('creates a provider with OTHER type', async () => {
      const result = await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: host.id },
          manualPaymentProvider: {
            type: 'OTHER',
            name: 'Cash Payment',
            instructions: '<p>Bring cash to our office</p>',
          },
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const provider = result.data.createManualPaymentProvider;
      expect(provider.type).to.equal('OTHER');
      expect(provider.name).to.equal('Cash Payment');
    });

    it('increments order for new providers', async () => {
      const newHost = await fakeActiveHost({ admin: hostAdmin });

      // Create first provider
      await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: newHost.id },
          manualPaymentProvider: {
            type: 'BANK_TRANSFER',
            name: 'Provider 1',
            instructions: '<p>Instructions 1</p>',
          },
        },
        hostAdmin,
      );

      // Create second provider
      await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: newHost.id },
          manualPaymentProvider: {
            type: 'BANK_TRANSFER',
            name: 'Provider 2',
            instructions: '<p>Instructions 2</p>',
          },
        },
        hostAdmin,
      );

      const providers = await models.ManualPaymentProvider.findAll({
        where: { CollectiveId: newHost.id },
        order: [['order', 'ASC']],
      });

      expect(providers).to.have.length(2);
      expect(providers[0].name).to.equal('Provider 1');
      expect(providers[0].order).to.equal(1);
      expect(providers[1].name).to.equal('Provider 2');
      expect(providers[1].order).to.equal(2);
    });
  });

  describe('balanceAccountingCategory', () => {
    it('can be set at creation and updated/unset later', async () => {
      const balanceCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
      const createResult = await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: host.id },
          manualPaymentProvider: {
            type: 'BANK_TRANSFER',
            name: 'Chase Bank',
            instructions: '<p>Wire us</p>',
            balanceAccountingCategory: { id: idEncode(balanceCategory.id, 'accounting-category') },
          },
        },
        hostAdmin,
      );

      createResult.errors && console.error(createResult.errors);
      expect(createResult.errors).to.not.exist;
      expect(createResult.data.createManualPaymentProvider.balanceAccountingCategory.code).to.eq(balanceCategory.code);

      // Unset
      const providerId = createResult.data.createManualPaymentProvider.id;
      const unsetResult = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        { manualPaymentProvider: { id: providerId }, input: { balanceAccountingCategory: null } },
        hostAdmin,
      );
      unsetResult.errors && console.error(unsetResult.errors);
      expect(unsetResult.errors).to.not.exist;
      expect(unsetResult.data.updateManualPaymentProvider.balanceAccountingCategory).to.be.null;

      // Set again through update
      const setResult = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: providerId },
          input: { balanceAccountingCategory: { id: idEncode(balanceCategory.id, 'accounting-category') } },
        },
        hostAdmin,
      );
      setResult.errors && console.error(setResult.errors);
      expect(setResult.errors).to.not.exist;
      expect(setResult.data.updateManualPaymentProvider.balanceAccountingCategory.code).to.eq(balanceCategory.code);
    });

    it('rejects categories that are not balance/clearing accounts', async () => {
      const expenseCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
      const result = await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: host.id },
          manualPaymentProvider: {
            type: 'BANK_TRANSFER',
            name: 'Chase Bank',
            instructions: '<p>Wire us</p>',
            balanceAccountingCategory: { id: idEncode(expenseCategory.id, 'accounting-category') },
          },
        },
        hostAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('This accounting category is not a balance or clearing account');
    });
  });

  describe('referenceTemplate', () => {
    it('defaults to {contributionId}, can be set at creation, updated and reset', async () => {
      const createResult = await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: host.id },
          manualPaymentProvider: {
            type: 'BANK_TRANSFER',
            name: 'Bank with reference',
            instructions: '<p>Reference: {reference}</p>',
            referenceTemplate: ' {collective} donation <b>{contributionId}</b> ',
          },
        },
        hostAdmin,
      );

      createResult.errors && console.error(createResult.errors);
      expect(createResult.errors).to.not.exist;
      expect(createResult.data.createManualPaymentProvider.referenceTemplate).to.eq(
        '{collective} donation {contributionId}',
      );

      const providerId = createResult.data.createManualPaymentProvider.id;
      const updateResult = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        { manualPaymentProvider: { id: providerId }, input: { referenceTemplate: 'OC-{contributionId}' } },
        hostAdmin,
      );
      updateResult.errors && console.error(updateResult.errors);
      expect(updateResult.errors).to.not.exist;
      expect(updateResult.data.updateManualPaymentProvider.referenceTemplate).to.eq('OC-{contributionId}');

      // Updating other fields keeps the template
      const otherUpdateResult = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        { manualPaymentProvider: { id: providerId }, input: { name: 'Renamed' } },
        hostAdmin,
      );
      expect(otherUpdateResult.errors).to.not.exist;
      expect(otherUpdateResult.data.updateManualPaymentProvider.referenceTemplate).to.eq('OC-{contributionId}');

      // Reset to default
      const resetResult = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        { manualPaymentProvider: { id: providerId }, input: { referenceTemplate: null } },
        hostAdmin,
      );
      expect(resetResult.errors).to.not.exist;
      expect(resetResult.data.updateManualPaymentProvider.referenceTemplate).to.eq('{contributionId}');
      const dbProvider = await models.ManualPaymentProvider.findOne({ where: { name: 'Renamed' } });
      expect(dbProvider!.referenceTemplate).to.be.null;
    });

    it('rejects templates that use {reference}', async () => {
      const result = await graphqlQueryV2(
        CREATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          host: { legacyId: host.id },
          manualPaymentProvider: {
            type: 'OTHER',
            name: 'Recursive',
            instructions: '<p>Pay us</p>',
            referenceTemplate: 'REF {reference}',
          },
        },
        hostAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('cannot contain the {reference} variable');
    });
  });

  describe('updateManualPaymentProvider', () => {
    let provider;

    before(async () => {
      provider = await fakeManualPaymentProvider({
        CollectiveId: host.id,
        name: 'Original Name',
        instructions: '<p>Original instructions</p>',
      });
    });

    it('requires authentication', async () => {
      const result = await graphqlQueryV2(UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION, {
        manualPaymentProvider: { id: idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
        input: { name: 'Updated Name' },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('requires host admin permission', async () => {
      const result = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          input: { name: 'Updated Name' },
        },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Forbidden');
    });

    it('cannot update an archived provider', async () => {
      const archivedProvider = await fakeManualPaymentProvider({
        CollectiveId: host.id,
        archivedAt: new Date(),
      });

      const result = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: idEncode(archivedProvider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          input: { name: 'New Name' },
        },
        hostAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('Cannot update an archived manual payment provider');
    });

    it('updates provider fields', async () => {
      const result = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          input: {
            name: 'Updated Name',
            instructions: '<p>Updated instructions</p>',
            icon: 'CreditCard',
            accountDetails: { newField: 'newValue' },
          },
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const updated = result.data.updateManualPaymentProvider;
      expect(updated.name).to.equal('Updated Name');
      expect(updated.instructions).to.equal('<p>Updated instructions</p>');
      expect(updated.icon).to.equal('CreditCard');
      expect(updated.accountDetails).to.deep.equal({ newField: 'newValue' });

      // Verify MANUAL_PAYMENT_PROVIDER_UPDATED activity was created
      const activity = (await models.Activity.findOne({
        where: {
          type: ActivityTypes.MANUAL_PAYMENT_PROVIDER_UPDATED,
          CollectiveId: host.id,
          UserId: hostAdmin.id,
        },
        order: [['createdAt', 'DESC']],
      }))!;
      expect(activity).to.exist;
      expect(activity.data).to.deep.equal({
        previousData: {
          id: provider.id,
          name: 'Original Name',
          type: provider.type,
          instructions: '<p>Original instructions</p>',
          icon: 'Landmark',
          data: null,
          referenceTemplate: null,
          order: 0,
          archivedAt: null,
        },
        newData: {
          id: provider.id,
          name: 'Updated Name',
          type: provider.type,
          instructions: '<p>Updated instructions</p>',
          icon: 'CreditCard',
          data: { accountDetails: { newField: 'newValue' } },
          referenceTemplate: null,
          order: 0,
          archivedAt: null,
        },
      });
    });

    it('accepts publicId in ManualPaymentProviderReferenceInput', async () => {
      const publicId = `${EntityShortIdPrefix.ManualPaymentProvider}_${provider.id}`;
      await provider.update({ publicId });

      const result = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: publicId },
          input: {
            name: 'Updated Name 2',
          },
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.updateManualPaymentProvider.name).to.equal('Updated Name 2');
    });

    it('allows partial updates', async () => {
      const testProvider = await fakeManualPaymentProvider({
        CollectiveId: host.id,
        name: 'Test Provider',
        instructions: '<p>Test instructions</p>',
        icon: 'Landmark',
      });

      const result = await graphqlQueryV2(
        UPDATE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: idEncode(testProvider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          input: { name: 'Only Name Changed' },
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      const updated = result.data.updateManualPaymentProvider;
      expect(updated.name).to.equal('Only Name Changed');
      expect(updated.instructions).to.equal('<p>Test instructions</p>');
      expect(updated.icon).to.equal('Landmark');
    });
  });

  describe('deleteManualPaymentProvider', () => {
    it('requires authentication', async () => {
      const provider = await fakeManualPaymentProvider({ CollectiveId: host.id });

      const result = await graphqlQueryV2(DELETE_MANUAL_PAYMENT_PROVIDER_MUTATION, {
        manualPaymentProvider: { id: idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('requires host admin permission', async () => {
      const provider = await fakeManualPaymentProvider({ CollectiveId: host.id });

      const result = await graphqlQueryV2(
        DELETE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
        },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Forbidden');
    });

    it('deletes provider when no orders reference it', async () => {
      const provider = await fakeManualPaymentProvider({ CollectiveId: host.id });

      const result = await graphqlQueryV2(
        DELETE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      // Verify it was deleted (soft delete)
      const deletedProvider = await models.ManualPaymentProvider.findByPk(provider.id);
      expect(deletedProvider).to.be.null;

      // Verify MANUAL_PAYMENT_PROVIDER_DELETED activity was created
      const activity = (await models.Activity.findOne({
        where: {
          type: ActivityTypes.MANUAL_PAYMENT_PROVIDER_DELETED,
          CollectiveId: host.id,
          UserId: hostAdmin.id,
        },
        order: [['createdAt', 'DESC']],
      }))!;
      expect(activity).to.exist;
      expect(activity.data?.manualPaymentProvider).to.deep.include({
        id: provider.id,
        name: provider.name,
        type: provider.type,
      });
    });

    it('archives provider when orders reference it', async () => {
      const provider = await fakeManualPaymentProvider({ CollectiveId: host.id });

      // Create an order that references this provider
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      await fakeOrder({ CollectiveId: collective.id, ManualPaymentProviderId: provider.id });

      const result = await graphqlQueryV2(
        DELETE_MANUAL_PAYMENT_PROVIDER_MUTATION,
        {
          manualPaymentProvider: { id: idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      expect(result.data.deleteManualPaymentProvider.isArchived).to.be.true;

      // Verify it was archived, not deleted
      const archivedProvider = (await models.ManualPaymentProvider.findByPk(provider.id))!;
      expect(archivedProvider).to.exist;
      expect(archivedProvider.archivedAt).to.not.be.null;

      // Verify MANUAL_PAYMENT_PROVIDER_ARCHIVED activity was created
      const activity = (await models.Activity.findOne({
        where: {
          type: ActivityTypes.MANUAL_PAYMENT_PROVIDER_ARCHIVED,
          CollectiveId: host.id,
          UserId: hostAdmin.id,
        },
        order: [['createdAt', 'DESC']],
      }))!;
      expect(activity).to.exist;
      expect(activity.data?.manualPaymentProvider).to.deep.include({
        id: provider.id,
        name: provider.name,
        type: provider.type,
      });
    });
  });

  describe('reorderManualPaymentProviders', () => {
    let provider1: ManualPaymentProvider, provider2: ManualPaymentProvider, provider3: ManualPaymentProvider;

    before(async () => {
      // Create providers in order
      provider1 = await fakeManualPaymentProvider({
        CollectiveId: host.id,
        type: ManualPaymentProviderTypes.BANK_TRANSFER,
        name: 'Provider A',
        order: 0,
      });
      provider2 = await fakeManualPaymentProvider({
        CollectiveId: host.id,
        type: ManualPaymentProviderTypes.BANK_TRANSFER,
        name: 'Provider B',
        order: 1,
      });
      provider3 = await fakeManualPaymentProvider({
        CollectiveId: host.id,
        type: ManualPaymentProviderTypes.BANK_TRANSFER,
        name: 'Provider C',
        order: 2,
      });
    });

    it('requires authentication', async () => {
      const result = await graphqlQueryV2(REORDER_MANUAL_PAYMENT_PROVIDERS_MUTATION, {
        host: { legacyId: host.id },
        type: 'BANK_TRANSFER',
        providers: [
          { id: idEncode(provider3.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          { id: idEncode(provider1.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          { id: idEncode(provider2.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
        ],
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('requires host admin permission', async () => {
      const result = await graphqlQueryV2(
        REORDER_MANUAL_PAYMENT_PROVIDERS_MUTATION,
        {
          host: { legacyId: host.id },
          type: 'BANK_TRANSFER',
          providers: [
            { id: idEncode(provider3.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
            { id: idEncode(provider1.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
            { id: idEncode(provider2.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          ],
        },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Forbidden');
    });

    it('reorders providers', async () => {
      const result = await graphqlQueryV2(
        REORDER_MANUAL_PAYMENT_PROVIDERS_MUTATION,
        {
          host: { legacyId: host.id },
          type: 'BANK_TRANSFER',
          providers: [
            { id: idEncode(provider3.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
            { id: idEncode(provider1.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
            { id: idEncode(provider2.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          ],
        },
        hostAdmin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;

      // Reload providers and verify new order
      await provider1.reload();
      await provider2.reload();
      await provider3.reload();

      expect(provider3.order).to.equal(0);
      expect(provider1.order).to.equal(1);
      expect(provider2.order).to.equal(2);
    });

    it('rejects when the list includes a manual payment provider from another host', async () => {
      const otherHostAdmin = await fakeUser();
      const otherHost = await fakeActiveHost({ admin: otherHostAdmin });
      const foreignProvider = await fakeManualPaymentProvider({
        CollectiveId: otherHost.id,
        type: ManualPaymentProviderTypes.BANK_TRANSFER,
        name: 'Foreign host provider',
        order: 5,
      });

      const initialOrders = {
        p1: provider1.order,
        p2: provider2.order,
        p3: provider3.order,
        foreign: foreignProvider.order,
      };

      const result = await graphqlQueryV2(
        REORDER_MANUAL_PAYMENT_PROVIDERS_MUTATION,
        {
          host: { legacyId: host.id },
          type: 'BANK_TRANSFER',
          providers: [
            { id: idEncode(provider1.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
            { id: idEncode(foreignProvider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
            { id: idEncode(provider2.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER) },
          ],
        },
        hostAdmin,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
      expect(result.errors![0].message).to.include('do not belong to the host');

      await provider1.reload();
      await provider2.reload();
      await provider3.reload();
      await foreignProvider.reload();

      expect(provider1.order).to.equal(initialOrders.p1);
      expect(provider2.order).to.equal(initialOrders.p2);
      expect(provider3.order).to.equal(initialOrders.p3);
      expect(foreignProvider.order).to.equal(initialOrders.foreign);
    });
  });
});
