import { expect } from 'chai';
import gql from 'fake-tag';

import OrderStatuses from '../../../../../server/constants/order-status';
import roles from '../../../../../server/constants/roles';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import models, { Collective, Tier, User } from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeMember,
  fakeOrder,
  fakeTier,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const CREATE_TIER_MUTATION = gql`
  mutation CreateTier($tier: TierCreateInput!, $account: AccountReferenceInput!) {
    createTier(tier: $tier, account: $account) {
      id
      legacyId
    }
  }
`;

const EDIT_TIER_MUTATION = gql`
  mutation EditTier($tier: TierUpdateInput!) {
    editTier(tier: $tier) {
      id
      legacyId
      name
    }
  }
`;

const DELETE_TIER_MUTATION = gql`
  mutation DeleteTier($tier: TierReferenceInput!, $stopRecurringContributions: Boolean) {
    deleteTier(tier: $tier, stopRecurringContributions: $stopRecurringContributions) {
      id
      legacyId
    }
  }
`;

const fakeTierCreateInput = {
  name: 'fake tier',
  type: 'TIER',
  amountType: 'FIXED',
  frequency: 'ONETIME',
  amount: {
    valueInCents: 1000,
    currency: 'USD',
  },
};

const HOST_ADMIN_UNAUTHORIZED = 'Only collective admins or host admins can edit tiers for an account';
const HOST_ADMIN_DELETE_UNAUTHORIZED = 'Only collective admins or host admins can delete tiers for an account';

describe('server/graphql/v2/mutation/TierMutations', () => {
  let adminUser: User;
  let memberUser: User;
  let collective: Collective;
  let existingTier: Tier;

  before(resetTestDB);
  before(async () => {
    adminUser = await fakeUser();
    collective = await fakeCollective({ admin: adminUser });
    memberUser = await fakeUser();
    existingTier = await fakeTier({ CollectiveId: collective.id, minimumAmount: 42 });
    await fakeMember({ CollectiveId: memberUser.id, MemberCollectiveId: collective.id, role: roles.MEMBER });
  });

  describe('createTierMutation', () => {
    it('validates if request user is logged in', async () => {
      const result = await graphqlQueryV2(CREATE_TIER_MUTATION, {
        account: { legacyId: collective.id },
        tier: fakeTierCreateInput,
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('validates if request user is not an admin', async () => {
      const result = await graphqlQueryV2(
        CREATE_TIER_MUTATION,
        { account: { legacyId: collective.id }, tier: fakeTierCreateInput },
        memberUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be authenticated to perform this action');
    });

    it('validates request tier input', async () => {
      const result = await graphqlQueryV2(
        CREATE_TIER_MUTATION,
        { account: { legacyId: collective.id }, tier: {} },
        adminUser,
      );
      expect(result.errors).to.exist;
    });

    it('allows host admin who is not collective admin', async () => {
      const hostAdminUser = await fakeUser();
      const collectiveAdminUser = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdminUser });
      const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });

      const result = await graphqlQueryV2(
        CREATE_TIER_MUTATION,
        {
          account: { legacyId: hostedCollective.id },
          tier: { ...fakeTierCreateInput, name: 'Host admin tier' },
        },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.createTier.legacyId).to.exist;
      const createdTier = (await models.Tier.findByPk(result.data.createTier.legacyId))!;
      expect(createdTier).to.exist;
      expect(createdTier.CollectiveId).to.equal(hostedCollective.id);
    });

    it('created if request user is admin and tier input is valid', async () => {
      const result = await graphqlQueryV2(
        CREATE_TIER_MUTATION,
        { account: { legacyId: collective.id }, tier: fakeTierCreateInput },
        adminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.createTier.legacyId).to.exist;

      const createdTier = await models.Tier.findByPk(result.data.createTier.legacyId);
      expect(createdTier).to.exist;
    });

    it('rejects flexible tiers with presets lower than minimum amount', async () => {
      const result = await graphqlQueryV2(
        CREATE_TIER_MUTATION,
        {
          account: { legacyId: collective.id },
          tier: {
            name: 'flexible tier',
            type: 'TIER',
            amountType: 'FLEXIBLE',
            frequency: 'YEARLY',
            minimumAmount: { valueInCents: 7000, currency: 'USD' },
            presets: [1000, 2500, 5000],
          },
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('minimum amount cannot be less than minimum suggested amounts');
    });

    it('Always creates tier with collective currency', async () => {
      collective = await fakeCollective({ admin: adminUser, currency: 'EUR' });
      await fakeMember({ CollectiveId: memberUser.id, MemberCollectiveId: collective.id, role: roles.MEMBER });

      const result = await graphqlQueryV2(
        CREATE_TIER_MUTATION,
        {
          account: { legacyId: collective.id },
          tier: {
            name: 'fake tier',
            type: 'TIER',
            amountType: 'FIXED',
            frequency: 'ONETIME',
            amount: {
              valueInCents: 1000,
              currency: 'USD',
            },
          },
        },
        adminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.createTier.legacyId).to.exist;

      const createdTier = (await models.Tier.findByPk(result.data.createTier.legacyId))!;
      expect(createdTier).to.exist;
      expect(createdTier.currency).to.eql('EUR');
    });

    it('rejects tier types when host has disabledTierTypes', async () => {
      const host = await fakeCollective({ admin: adminUser });
      const hostedCollective = await fakeCollective({
        admin: adminUser,
        HostCollectiveId: host.id,
        settings: {},
      });
      await host.update({ settings: { ...host.settings, disabledTierTypes: ['PRODUCT', 'SERVICE', 'TICKET'] } });

      const result = await graphqlQueryV2(
        CREATE_TIER_MUTATION,
        {
          account: { legacyId: hostedCollective.id },
          tier: {
            name: 'Product tier',
            type: 'PRODUCT',
            amountType: 'FIXED',
            frequency: 'ONETIME',
            amount: { valueInCents: 2000, currency: 'USD' },
          },
        },
        adminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('not allowed');
    });

    it('allows tier types when collective has allowedTierTypes override in data', async () => {
      const host = await fakeCollective({ admin: adminUser });
      const hostedCollective = await fakeCollective({
        admin: adminUser,
        HostCollectiveId: host.id,
      });
      await hostedCollective.update({ data: { ...hostedCollective.data, allowedTierTypes: ['PRODUCT'] } });
      await host.update({ settings: { ...host.settings, disabledTierTypes: ['PRODUCT', 'SERVICE', 'TICKET'] } });

      const result = await graphqlQueryV2(
        CREATE_TIER_MUTATION,
        {
          account: { legacyId: hostedCollective.id },
          tier: {
            name: 'Product tier',
            type: 'PRODUCT',
            amountType: 'FIXED',
            frequency: 'ONETIME',
            amount: { valueInCents: 2000, currency: 'USD' },
          },
        },
        adminUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.createTier.legacyId).to.exist;
    });
  });

  describe('editTierMutation', () => {
    it('preserves stored options when the input only changes the name', async () => {
      const tier = await fakeTier({
        CollectiveId: collective.id,
        type: 'TICKET',
        data: { singleTicket: true, requireAddress: true, invoiceTemplate: 'custom-template' },
      });

      const result = await graphqlQueryV2(
        EDIT_TIER_MUTATION,
        { tier: { id: idEncode(tier.id, IDENTIFIER_TYPES.TIER), name: 'Renamed ticket' } },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      await tier.reload();
      expect(tier.name).to.equal('Renamed ticket');
      expect(tier.data).to.deep.include({
        singleTicket: true,
        requireAddress: true,
        invoiceTemplate: 'custom-template',
      });
    });

    it('updates one option without erasing the others', async () => {
      const tier = await fakeTier({
        CollectiveId: collective.id,
        type: 'TICKET',
        data: { singleTicket: true, requireAddress: true, invoiceTemplate: 'custom-template' },
      });

      const result = await graphqlQueryV2(
        EDIT_TIER_MUTATION,
        { tier: { id: idEncode(tier.id, IDENTIFIER_TYPES.TIER), singleTicket: false } },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      await tier.reload();
      expect(tier.data).to.deep.include({
        singleTicket: false,
        requireAddress: true,
        invoiceTemplate: 'custom-template',
      });
    });

    let updateFields = {};
    before(() => {
      updateFields = {
        id: idEncode(existingTier.id, IDENTIFIER_TYPES.TIER),
        name: 'New name',
        singleTicket: true,
        invoiceTemplate: 'test-template',
      };
    });

    it('validates if request user is logged in', async () => {
      const result = await graphqlQueryV2(EDIT_TIER_MUTATION, { tier: updateFields });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('validates if request user is not an admin', async () => {
      const result = await graphqlQueryV2(EDIT_TIER_MUTATION, { tier: updateFields }, memberUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(HOST_ADMIN_UNAUTHORIZED);
    });

    it('allows host admin who is not collective admin', async () => {
      const hostAdminUser = await fakeUser();
      const collectiveAdminUser = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdminUser });
      const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
      const tier = await fakeTier({ CollectiveId: hostedCollective.id, minimumAmount: 42 });

      const result = await graphqlQueryV2(
        EDIT_TIER_MUTATION,
        {
          tier: {
            id: idEncode(tier.id, IDENTIFIER_TYPES.TIER),
            name: 'Host admin edit',
          },
        },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editTier.name).to.equal('Host admin edit');
    });

    it('validates request tier input', async () => {
      const result = await graphqlQueryV2(EDIT_TIER_MUTATION, { tier: {} }, adminUser);
      expect(result.errors).to.exist;
    });

    it('edited if request user is admin and tier input is valid', async () => {
      const result = await graphqlQueryV2(EDIT_TIER_MUTATION, { tier: updateFields }, adminUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.editTier.legacyId).to.exist;
      expect(result.data.editTier.name).to.equal('New name');

      const editedTier = (await models.Tier.findByPk(result.data.editTier.legacyId))!;
      expect(editedTier).to.exist;
      expect(editedTier.name).to.equal('New name');
      expect(editedTier.data?.singleTicket).to.equal(true);
      expect(editedTier.data?.invoiceTemplate).to.equal('test-template');

      // Partial updates: other fields must not have changed
      expect(editedTier.minimumAmount).to.equal(42);
      expect(editedTier.interval).to.equal(existingTier.interval);
    });

    it('accepts publicId in TierUpdateInput', async () => {
      const result = await graphqlQueryV2(
        EDIT_TIER_MUTATION,
        {
          tier: {
            id: existingTier.publicId,
            name: 'Public Id Tier',
          },
        },
        adminUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.editTier.name).to.equal('Public Id Tier');

      const editedTier = (await models.Tier.findByPk(result.data.editTier.legacyId))!;
      expect(editedTier).to.exist;
      expect(editedTier.name).to.equal('Public Id Tier');
    });

    it('does not update tier currency', async () => {
      collective = await fakeCollective({ admin: adminUser, currency: 'EUR' });

      memberUser = await fakeUser();
      existingTier = await fakeTier({ CollectiveId: collective.id, minimumAmount: 42, currency: 'EUR' });
      await fakeMember({ CollectiveId: memberUser.id, MemberCollectiveId: collective.id, role: roles.MEMBER });

      const result = await graphqlQueryV2(
        EDIT_TIER_MUTATION,
        {
          tier: {
            id: idEncode(existingTier.id, IDENTIFIER_TYPES.TIER),
            name: 'New name',
            amount: {
              valueInCents: 5000,
              currency: 'USD',
            },
          },
        },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editTier.legacyId).to.exist;
      expect(result.data.editTier.name).to.equal('New name');

      const editedTier = (await models.Tier.findByPk(result.data.editTier.legacyId))!;
      expect(editedTier).to.exist;
      expect(editedTier.name).to.equal('New name');

      // Partial updates: other fields must not have changed
      expect(editedTier.minimumAmount).to.equal(42);
      expect(editedTier.amount).to.equal(5000);
      expect(editedTier.currency).to.equal('EUR');
      expect(editedTier.interval).to.equal(existingTier.interval);
    });

    it('rejects changing tier type when host has disabledTierTypes', async () => {
      const host = await fakeCollective({ admin: adminUser });
      const hostedCollective = await fakeCollective({
        admin: adminUser,
        HostCollectiveId: host.id,
      });
      await host.update({ settings: { ...host.settings, disabledTierTypes: ['PRODUCT', 'SERVICE', 'TICKET'] } });

      const tier = await fakeTier({
        CollectiveId: hostedCollective.id,
        type: 'TIER',
        minimumAmount: 100,
      });

      const result = await graphqlQueryV2(
        EDIT_TIER_MUTATION,
        {
          tier: {
            id: idEncode(tier.id, IDENTIFIER_TYPES.TIER),
            name: 'Updated name',
            type: 'PRODUCT',
            amountType: 'FIXED',
            frequency: 'ONETIME',
            amount: { valueInCents: 3000, currency: 'USD' },
          },
        },
        adminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('not allowed');
    });
  });

  describe('deleteTierMutation', () => {
    it('validates if request user is logged in', async () => {
      const result = await graphqlQueryV2(DELETE_TIER_MUTATION, { tier: { legacyId: existingTier.id } });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('validates if request user is not an admin', async () => {
      const result = await graphqlQueryV2(DELETE_TIER_MUTATION, { tier: { legacyId: existingTier.id } }, memberUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(HOST_ADMIN_DELETE_UNAUTHORIZED);
    });

    it('validates request tier input', async () => {
      const result = await graphqlQueryV2(DELETE_TIER_MUTATION, { tier: {} }, adminUser);
      expect(result.errors).to.exist;
    });

    it('allows host admin who is not collective admin', async () => {
      const hostAdminUser = await fakeUser();
      const collectiveAdminUser = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdminUser });
      const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
      const tier = await fakeTier({ CollectiveId: hostedCollective.id });

      const result = await graphqlQueryV2(
        DELETE_TIER_MUTATION,
        { tier: { legacyId: tier.id }, stopRecurringContributions: false },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.deleteTier.legacyId).to.equal(tier.id);
      expect(await models.Tier.findByPk(tier.id)).to.not.exist;
    });

    it('deleted if request user is admin and tier input is valid', async () => {
      const result = await graphqlQueryV2(DELETE_TIER_MUTATION, { tier: { legacyId: existingTier.id } }, adminUser);
      expect(result.errors).to.not.exist;
      expect(result.data.deleteTier.legacyId).to.exist;

      const editedTier = await models.Tier.findByPk(result.data.deleteTier.legacyId);
      expect(editedTier).to.not.exist;
    });

    it('accepts publicId in TierReferenceInput', async () => {
      const tier = await fakeTier({ CollectiveId: collective.id });

      const result = await graphqlQueryV2(
        DELETE_TIER_MUTATION,
        { tier: { id: tier.publicId }, stopRecurringContributions: false },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.deleteTier.legacyId).to.equal(tier.id);

      const deletedTier = await models.Tier.findByPk(tier.id);
      expect(deletedTier).to.not.exist;
    });

    it('deletes tier stopping recurring contributions', async () => {
      const tierWithRecurringContributions = await fakeTier({ CollectiveId: collective.id });
      const order = await fakeOrder(
        {
          status: OrderStatuses.ACTIVE,
          CollectiveId: collective.id,
          TierId: tierWithRecurringContributions.id,
        },
        { withSubscription: true, withTransactions: true },
      );

      const result = await graphqlQueryV2(
        DELETE_TIER_MUTATION,
        { tier: { legacyId: tierWithRecurringContributions.id }, stopRecurringContributions: true },
        adminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.deleteTier.legacyId).to.exist;

      const editedTier = await models.Tier.findByPk(result.data.deleteTier.legacyId);
      expect(editedTier).to.not.exist;

      await order.reload();

      expect(order.status).to.equal(OrderStatuses.CANCELLED);
      // The subscription is deactivated asynchronously by `cron/10mn/00-handle-batch-subscriptions-update`, which
      // also calls the payment provider for externally managed subscriptions (see #8915)
      expect(order.data.needsAsyncDeactivation).to.be.true;
      await order.Subscription!.reload();
      expect(order.Subscription!.isActive).to.be.true;
    });
  });
});
