import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox, match, SinonSandbox } from 'sinon';

import { frequencies } from '../../../../../server/constants';
import ActivityTypes from '../../../../../server/constants/activities';
import PlatformConstants from '../../../../../server/constants/platform';
import VirtualCardProviders from '../../../../../server/constants/virtual-card-providers';
import { VirtualCardLimitIntervals } from '../../../../../server/constants/virtual-cards';
import stripe from '../../../../../server/lib/stripe';
import models, { Collective, sequelize, User } from '../../../../../server/models';
import { VirtualCardStatus } from '../../../../../server/models/VirtualCard';
import * as stripeVirtualCards from '../../../../../server/paymentProviders/stripe/virtual-cards';
import {
  fakeCollective,
  fakeHost,
  fakeTransaction,
  fakeUser,
  fakeVirtualCard,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const DELETE_VIRTUAL_CARD_MUTATION = gql`
  mutation DeleteVirtualCard($virtualCard: VirtualCardReferenceInput!) {
    deleteVirtualCard(virtualCard: $virtualCard)
  }
`;

const EDIT_VIRTUAL_CARD_MUTATION = gql`
  mutation EditVirtualCard(
    $virtualCard: VirtualCardReferenceInput!
    $name: String
    $assignee: AccountReferenceInput
    $limitAmount: AmountInput
    $limitInterval: VirtualCardLimitInterval
  ) {
    editVirtualCard(
      virtualCard: $virtualCard
      name: $name
      assignee: $assignee
      limitAmount: $limitAmount
      limitInterval: $limitInterval
    ) {
      name
      assignee {
        legacyId
      }
      spendingLimitAmount
      spendingLimitInterval
    }
  }
`;

const REQUEST_VIRTUAL_CARD_MUTATION = gql`
  mutation RequestVirtualCard($account: AccountReferenceInput!, $spendingLimitInterval: VirtualCardLimitInterval) {
    requestVirtualCard(
      account: $account
      purpose: "Test purpose"
      notes: "Test notes"
      spendingLimitAmount: { valueInCents: 50000 }
      spendingLimitInterval: $spendingLimitInterval
    )
  }
`;

const CREATE_VIRTUAL_CARD_MUTATION = gql`
  mutation CreateVirtualCard(
    $name: String!
    $assignee: AccountReferenceInput!
    $account: AccountReferenceInput!
    $limitAmount: AmountInput!
    $limitInterval: VirtualCardLimitInterval!
  ) {
    createVirtualCard(
      name: $name
      assignee: $assignee
      account: $account
      limitAmount: $limitAmount
      limitInterval: $limitInterval
    ) {
      id
      name
      account {
        legacyId
      }
      assignee {
        legacyId
      }
      spendingLimitAmount
      spendingLimitInterval
    }
  }
`;

// Same document and variables shape as `AssignVirtualCardModal` in opencollective-frontend
const ASSIGN_NEW_VIRTUAL_CARD_MUTATION = gql`
  mutation AssignNewVirtualCard(
    $virtualCard: VirtualCardInput!
    $account: AccountReferenceInput!
    $assignee: AccountReferenceInput!
  ) {
    assignNewVirtualCard(virtualCard: $virtualCard, account: $account, assignee: $assignee) {
      id
      name
      last4
      data
    }
  }
`;

// Same query as `collectiveMembersQuery` in opencollective-frontend, used by the modal to pick the assignee
const COLLECTIVE_MEMBERS_QUERY = gql`
  query CollectiveMembers($slug: String!) {
    account(slug: $slug) {
      id
      members(role: ADMIN) {
        nodes {
          id
          account {
            id
            name
            imageUrl
            slug
          }
        }
      }
    }
  }
`;

const PAUSE_VIRTUAL_CARD_MUTATION = gql`
  mutation PauseVirtualCard($virtualCard: VirtualCardReferenceInput!) {
    pauseVirtualCard(virtualCard: $virtualCard) {
      id
      name
      last4
      status
    }
  }
`;

const RESUME_VIRTUAL_CARD_MUTATION = gql`
  mutation ResumeVirtualCard($virtualCard: VirtualCardReferenceInput!) {
    resumeVirtualCard(virtualCard: $virtualCard) {
      id
      name
      last4
      status
    }
  }
`;

const PRIVATE_CARD_DATA = { cardNumber: '4111111111114242', cvv: 'FAKESECRET_q3r4s5t6u7v8w9x0y1z2' };

const expectPublicVirtualCardSnapshot = (snapshot, virtualCard) => {
  expect(snapshot).to.include({
    id: virtualCard.id,
    name: virtualCard.name,
    last4: virtualCard.last4,
    provider: virtualCard.provider,
    CollectiveId: virtualCard.CollectiveId,
    HostCollectiveId: virtualCard.HostCollectiveId,
  });
  expect(snapshot).to.not.have.property('privateData');
  expect(snapshot).to.not.have.property('cardNumber');
  expect(snapshot).to.not.have.property('cvv');
};

describe('server/graphql/v2/mutation/VirtualCardMutations', () => {
  describe('deleteVirtualCard', () => {
    let hostAdminUser: User, collectiveAdminUser: User, host: Collective, collective: Collective;
    let sandbox: SinonSandbox;

    beforeEach(resetTestDB);
    beforeEach(async () => {
      hostAdminUser = await fakeUser();
      collectiveAdminUser = await fakeUser();
      host = await fakeHost({ admin: hostAdminUser });
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
    });

    beforeEach(() => {
      sandbox = createSandbox();
    });
    afterEach(() => {
      sandbox.restore();
    });

    it('validates request user is authenticated', async () => {
      const result = await graphqlQueryV2(DELETE_VIRTUAL_CARD_MUTATION, { virtualCard: {} });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage virtual cards.');
    });

    it('validates request has permission to edit card', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const user = await fakeUser();
      const result = await graphqlQueryV2(
        DELETE_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
        },
        user,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(`You don't have permission to edit this Virtual Card`);
    });

    it('validates virtual card exist', async () => {
      const result = await graphqlQueryV2(
        DELETE_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: 'does-not-exist',
          },
        },
        hostAdminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Could not find Virtual Card');
    });

    it('deletes card using host admin', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      sandbox.stub(stripeVirtualCards, 'deleteCard').resolves();

      const result = await graphqlQueryV2(
        DELETE_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
        },
        hostAdminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.deleteVirtualCard).to.equal(true);

      await virtualCard.reload();
      expect(virtualCard.data.status).to.eq(VirtualCardStatus.CANCELED);

      const activity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_DELETED },
      }))!;
      expect(activity).to.exist;
      expect(activity.data.virtualCard.id).to.equal(virtualCard.id);
      expect(activity.data.deletedBy.id).to.equal(hostAdminUser.id);
    });

    it('deletes card using collective admin', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      sandbox.stub(stripeVirtualCards, 'deleteCard').resolves();

      const result = await graphqlQueryV2(
        DELETE_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
        },
        collectiveAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.deleteVirtualCard).to.equal(true);

      await virtualCard.reload();
      expect(virtualCard.data.status).to.eq(VirtualCardStatus.CANCELED);

      const activity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_DELETED },
      }))!;
      expect(activity).to.exist;
      expect(activity.data.virtualCard.id).to.equal(virtualCard.id);
      expect(activity.data.deletedBy.id).to.equal(collectiveAdminUser.id);
    });
  });

  describe('editVirtualCard', () => {
    let hostAdminUser: User, collectiveAdminUser: User, host: Collective, collective: Collective;
    let sandbox: SinonSandbox;

    beforeEach(resetTestDB);
    beforeEach(async () => {
      hostAdminUser = await fakeUser();
      collectiveAdminUser = await fakeUser();
      host = await fakeHost({ admin: hostAdminUser });
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
    });

    beforeEach(() => {
      sandbox = createSandbox();
    });
    afterEach(() => {
      sandbox.restore();
    });

    it('requires authenticated user', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const result = await graphqlQueryV2(EDIT_VIRTUAL_CARD_MUTATION, {
        virtualCard: {
          id: virtualCard.id,
        },
        name: 'Test Virtual Card!',
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage virtual cards.');
    });

    it('fails to update name if user is not admin of card host or collective', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const user = await fakeUser();

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          name: 'Test Virtual Card!',
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(`You don't have permission to update this Virtual Card`);
    });

    it('edits virtual card name using host admin user', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          name: 'Test Virtual Card!',
        },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editVirtualCard.name).to.equal('Test Virtual Card!');

      await virtualCard.reload();
      expect(virtualCard.name).to.equal('Test Virtual Card!');
    });

    it('edits virtual card name using collective admin user', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          name: 'Test Virtual Card!',
        },
        collectiveAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editVirtualCard.name).to.equal('Test Virtual Card!');

      await virtualCard.reload();
      expect(virtualCard.name).to.equal('Test Virtual Card!');
    });

    it('fails to update assignee if user is not admin of card host or collective', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const assignee = await fakeUser();
      const user = await fakeUser();

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          assignee: {
            legacyId: assignee.collective!.id,
          },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(`You don't have permission to update this Virtual Card`);
    });

    it('edits virtual card assignee using host admin user', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const assignee = await fakeUser();

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          assignee: {
            legacyId: assignee.collective!.id,
          },
        },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editVirtualCard.assignee.legacyId).to.equal(assignee.collective!.id);

      await virtualCard.reload();
      expect(virtualCard.UserId).to.equal(assignee.id);
    });

    it('edits virtual card assignee using collective admin user', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const assignee = await fakeUser();

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          assignee: {
            legacyId: assignee.collective!.id,
          },
        },
        collectiveAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editVirtualCard.assignee.legacyId).to.equal(assignee.collective!.id);

      await virtualCard.reload();
      expect(virtualCard.UserId).to.equal(assignee.id);
    });

    it('fails to update limit if user is not admin of card host', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          limitAmount: {
            valueInCents: 10000,
          },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        collectiveAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(`You don't have permission to update this Virtual Card's limit`);
    });

    it('rejects host admin without 2FA when editing a limit on a host that requires 2FA', async () => {
      await host.update({ data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } } });
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });
      const updateVirtualCardLimitStub = sandbox.stub(stripeVirtualCards, 'updateVirtualCardLimit').resolves();

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: { id: virtualCard.id },
          limitAmount: { valueInCents: 10000 },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
      expect(updateVirtualCardLimitStub.called).to.equal(false);
    });

    it('enforces the host 2FA policy when the host admin also admins the collective', async () => {
      await host.update({ data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } } });
      const weakCollective = await fakeCollective({ HostCollectiveId: host.id, admin: hostAdminUser });
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: weakCollective.id,
        provider: VirtualCardProviders.STRIPE,
      });
      const updateVirtualCardLimitStub = sandbox.stub(stripeVirtualCards, 'updateVirtualCardLimit').resolves();

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: { id: virtualCard.id },
          limitAmount: { valueInCents: 10000 },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
      expect(updateVirtualCardLimitStub.called).to.equal(false);
    });

    it('validates limit is less than maximum monthly limit', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
        spendingLimitInterval: frequencies.MONTHLY,
      });

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          limitAmount: {
            valueInCents: 600000,
          },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(`Limit for interval should not exceed 5000 USD`);
    });

    it('edits virtual card limit using host admin user', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
        spendingLimitInterval: frequencies.MONTHLY,
      });

      sandbox.stub(stripeVirtualCards, 'updateVirtualCardLimit').resolves();

      const result = await graphqlQueryV2(
        EDIT_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
          limitAmount: {
            valueInCents: 150000,
          },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editVirtualCard.spendingLimitAmount).to.equal(150000);
    });
  });

  describe('assignNewVirtualCard', () => {
    let hostAdminUser: User, collectiveAdminUser: User, host: Collective, collective: Collective;
    let sandbox: SinonSandbox;

    const stripeCard = {
      id: 'ic_assignNewVirtualCardTest',
      object: 'issuing.card',
      type: 'virtual',
      last4: '4242',
      number: '4242424242424242',
      cvc: '123',
      // eslint-disable-next-line camelcase
      exp_month: 12,
      // eslint-disable-next-line camelcase
      exp_year: 2030,
      currency: 'usd',
      status: 'active',
      // eslint-disable-next-line camelcase
      spending_controls: { spending_limits: [{ amount: 100000, interval: 'monthly' }] },
    };

    // Variables built the same way as `AssignVirtualCardModal.onSubmit` in opencollective-frontend
    const getModalVariables = async ({ cardNumber = '4242  4242  4242  4242', cvv = '123' } = {}) => {
      const membersResult = await graphqlQueryV2(COLLECTIVE_MEMBERS_QUERY, { slug: collective.slug }, hostAdminUser);
      expect(membersResult.errors).to.not.exist;
      const assignee = membersResult.data.account.members.nodes[0].account;
      const expiryDate = '12/2030';
      return {
        virtualCard: {
          privateData: {
            cardNumber: cardNumber.replace(/\s+/g, ''),
            cvv,
            expiryDate,
            expireDate: expiryDate,
          },
          provider: 'STRIPE',
          name: 'Assigned card',
        },
        assignee: { id: assignee.id },
        account: { legacyId: collective.id },
      };
    };

    beforeEach(resetTestDB);
    beforeEach(async () => {
      hostAdminUser = await fakeUser();
      collectiveAdminUser = await fakeUser();
      // The platform host uses the default Stripe client, which lets us stub the Stripe API calls
      host = await fakeHost({ id: PlatformConstants.PlatformCollectiveId, admin: hostAdminUser });
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
    });

    beforeEach(() => {
      sandbox = createSandbox();
      sandbox.stub(stripe.issuing.cards, 'list').resolves({ data: [stripeCard] } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
      sandbox.stub(stripe.issuing.cards, 'retrieve').resolves(stripeCard as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    });
    afterEach(() => {
      sandbox.restore();
    });

    it('requires host admin', async () => {
      const variables = await getModalVariables();
      const result = await graphqlQueryV2(ASSIGN_NEW_VIRTUAL_CARD_MUTATION, variables, collectiveAdminUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(`You don't have permission to edit this collective`);
    });

    it('assigns an existing Stripe card with the variables sent by the frontend', async () => {
      const variables = await getModalVariables();
      const result = await graphqlQueryV2(ASSIGN_NEW_VIRTUAL_CARD_MUTATION, variables, hostAdminUser);

      expect(result.errors).to.not.exist;
      const virtualCard = (await models.VirtualCard.findByPk(stripeCard.id))!;
      expect(virtualCard).to.exist;
      // `id` resolves to the public id outside of tests, see `isEntityMigratedToPublicId`
      expect([virtualCard.id, virtualCard.publicId]).to.include(result.data.assignNewVirtualCard.id);
      expect(result.data.assignNewVirtualCard).to.deep.include({ name: 'Assigned card', last4: '4242' });
      expect(result.data.assignNewVirtualCard.data).to.include({ id: stripeCard.id, status: 'active' });
      expect(result.data.assignNewVirtualCard.data).to.not.have.property('number');
      expect(result.data.assignNewVirtualCard.data).to.not.have.property('cvc');

      expect(virtualCard).to.include({
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        UserId: collectiveAdminUser.id,
        provider: VirtualCardProviders.STRIPE,
        spendingLimitAmount: 100000,
        spendingLimitInterval: VirtualCardLimitIntervals.MONTHLY,
        currency: 'USD',
      });

      const activity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_ADDED, CollectiveId: collective.id },
      }))!;
      expect(activity).to.exist;
      expect(activity.UserId).to.equal(hostAdminUser.id);
    });

    it('rejects a card that does not match the Stripe card', async () => {
      const variables = await getModalVariables({ cvv: '999' });
      const result = await graphqlQueryV2(ASSIGN_NEW_VIRTUAL_CARD_MUTATION, variables, hostAdminUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Could not find a Stripe Card matching the submitted card');
      expect(await models.VirtualCard.count()).to.equal(0);
    });
  });

  describe('createVirtualCard', () => {
    let hostAdminUser: User, collectiveAdminUser, host, collective;
    let sandbox;

    beforeEach(resetTestDB);
    beforeEach(async () => {
      hostAdminUser = await fakeUser();
      collectiveAdminUser = await fakeUser();
      host = await fakeHost({ admin: hostAdminUser });
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
    });

    beforeEach(() => {
      sandbox = createSandbox();
    });
    afterEach(() => {
      sandbox.restore();
    });

    it('requires authenticated user', async () => {
      const result = await graphqlQueryV2(CREATE_VIRTUAL_CARD_MUTATION, {
        name: 'Test Virtual Card!',
        account: {
          legacyId: collective.id,
        },
        assignee: {
          legacyId: collectiveAdminUser.id,
        },
        limitAmount: {
          valueInCents: 50000,
        },
        limitInterval: VirtualCardLimitIntervals.MONTHLY,
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage virtual cards.');
    });

    it('fails to update name if user is not admin of host collective', async () => {
      const result = await graphqlQueryV2(
        CREATE_VIRTUAL_CARD_MUTATION,
        {
          name: 'Test Virtual Card!',
          account: {
            legacyId: collective.id,
          },
          assignee: {
            legacyId: collectiveAdminUser.id,
          },
          limitAmount: {
            valueInCents: 50000,
          },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        collectiveAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(`You don't have permission to edit this collective`);
    });

    it('fails with a clear error when the account has no active host', async () => {
      const hostlessCollective = await fakeCollective({ HostCollectiveId: null, admin: collectiveAdminUser });
      const result = await graphqlQueryV2(
        CREATE_VIRTUAL_CARD_MUTATION,
        {
          name: 'Test Virtual Card!',
          account: { legacyId: hostlessCollective.id },
          assignee: { legacyId: collectiveAdminUser.collective.id },
          limitAmount: { valueInCents: 50000 },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
      expect(result.errors![0].message).to.equal('This account does not have an active host');
    });

    it('checks that the user is a host admin before the limit and currency', async () => {
      const result = await graphqlQueryV2(
        CREATE_VIRTUAL_CARD_MUTATION,
        {
          name: 'Test Virtual Card!',
          account: { legacyId: collective.id },
          assignee: { legacyId: collectiveAdminUser.collective.id },
          limitAmount: { valueInCents: 2000000000, currency: host.currency === 'USD' ? 'EUR' : 'USD' },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        collectiveAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(`You don't have permission to edit this collective`);
    });

    it('creates virtual card using host admin user', async () => {
      sandbox
        .stub(stripeVirtualCards, 'createVirtualCard')
        .withArgs(
          match.has('id', host.id),
          match.has('id', collective.id),
          collectiveAdminUser.id,
          'Test Virtual Card!',
          50000,
          VirtualCardLimitIntervals.MONTHLY,
        )
        .resolves({
          id: 1,
          name: 'Test Virtual Card!',
          UserId: collectiveAdminUser.id,
          HostCollectiveId: host.id,
          CollectiveId: collective.id,
          spendingLimitAmount: 50000,
          spendingLimitInterval: VirtualCardLimitIntervals.MONTHLY,
          provider: VirtualCardProviders.STRIPE,
        });

      const result = await graphqlQueryV2(
        CREATE_VIRTUAL_CARD_MUTATION,
        {
          name: 'Test Virtual Card!',
          account: {
            legacyId: collective.id,
          },
          assignee: {
            legacyId: collectiveAdminUser.collective.id,
          },
          limitAmount: {
            valueInCents: 50000,
          },
          limitInterval: VirtualCardLimitIntervals.MONTHLY,
        },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.createVirtualCard.name).to.equal('Test Virtual Card!');
      expect(result.data.createVirtualCard.spendingLimitAmount).to.equal(50000);
      expect(result.data.createVirtualCard.spendingLimitInterval).to.equal(VirtualCardLimitIntervals.MONTHLY);
    });
  });

  describe('resumeVirtualCard', () => {
    let hostAdminUser: User, host: Collective, collective: Collective;
    let sandbox: SinonSandbox;

    beforeEach(resetTestDB);
    beforeEach(async () => {
      hostAdminUser = await fakeUser();
      host = await fakeHost({
        admin: hostAdminUser,
        data: { policies: { REQUIRE_2FA_FOR_ADMINS: true } },
      });
      collective = await fakeCollective({ HostCollectiveId: host.id });
    });

    beforeEach(() => {
      sandbox = createSandbox();
    });
    afterEach(() => {
      sandbox.restore();
    });

    it('rejects host admin without 2FA when host requires 2FA for admins', async () => {
      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
        data: { status: VirtualCardStatus.INACTIVE, pauseReason: 'MANUAL' },
      });
      const resumeCardStub = sandbox.stub(stripeVirtualCards, 'resumeCard').resolves();

      const result = await graphqlQueryV2(
        RESUME_VIRTUAL_CARD_MUTATION,
        {
          virtualCard: {
            id: virtualCard.id,
          },
        },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Two factor authentication must be configured');
      expect(resumeCardStub.called).to.equal(false);

      await virtualCard.reload();
      expect(virtualCard.data.status).to.equal(VirtualCardStatus.INACTIVE);
    });
  });

  describe('requestVirtualCard', () => {
    let collectiveAdminUser: User, host: Collective, collective: Collective;

    beforeEach(resetTestDB);
    beforeEach(async () => {
      collectiveAdminUser = await fakeUser();
      host = await fakeHost({
        admin: await fakeUser(),
        settings: { virtualcards: { requestcard: true } },
      });
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
    });

    const giveBalanceToCollective = async () => {
      await fakeTransaction({
        type: 'CREDIT',
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        amount: 5000,
      });
      await sequelize.query(`REFRESH MATERIALIZED VIEW "TransactionBalances"`);
      await sequelize.query(`REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"`);
    };

    it('rejects when host disabled virtual card requests in settings', async () => {
      await host.update({
        settings: { ...host.settings, virtualcards: { ...host.settings?.virtualcards, requestcard: false } },
      });

      const result = await graphqlQueryV2(
        REQUEST_VIRTUAL_CARD_MUTATION,
        { account: { legacyId: collective.id } },
        collectiveAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Virtual card requests are not available for this account');
      expect(await models.VirtualCardRequest.count()).to.equal(0);
    });

    it('rejects when collective has no balance', async () => {
      const result = await graphqlQueryV2(
        REQUEST_VIRTUAL_CARD_MUTATION,
        { account: { legacyId: collective.id } },
        collectiveAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Virtual card requests are not available for this account');
      expect(await models.VirtualCardRequest.count()).to.equal(0);
    });

    it('creates a pending request when the feature is available', async () => {
      await giveBalanceToCollective();

      const result = await graphqlQueryV2(
        REQUEST_VIRTUAL_CARD_MUTATION,
        { account: { legacyId: collective.id } },
        collectiveAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.requestVirtualCard).to.equal(true);

      const pending = await models.VirtualCardRequest.findOne({ where: { CollectiveId: collective.id } });
      expect(pending).to.exist;

      const activity = await models.Activity.findOne({ where: { type: ActivityTypes.VIRTUAL_CARD_REQUESTED } });
      expect(activity).to.exist;
    });

    it('allows any limit interval by default', async () => {
      await giveBalanceToCollective();

      const result = await graphqlQueryV2(
        REQUEST_VIRTUAL_CARD_MUTATION,
        { account: { legacyId: collective.id }, spendingLimitInterval: VirtualCardLimitIntervals.YEARLY },
        collectiveAdminUser,
      );

      expect(result.errors).to.not.exist;
      const pending = (await models.VirtualCardRequest.findOne({ where: { CollectiveId: collective.id } }))!;
      expect(pending.spendingLimitInterval).to.equal(VirtualCardLimitIntervals.YEARLY);
    });

    it('rejects limit intervals that the host does not allow', async () => {
      await giveBalanceToCollective();
      await host.update({
        settings: {
          ...host.settings,
          virtualcards: {
            ...host.settings?.virtualcards,
            allowedSpendingLimitIntervals: {
              [VirtualCardLimitIntervals.ALL_TIME]: true,
              [VirtualCardLimitIntervals.DAILY]: false,
              [VirtualCardLimitIntervals.MONTHLY]: false,
              [VirtualCardLimitIntervals.PER_AUTHORIZATION]: false,
              [VirtualCardLimitIntervals.WEEKLY]: false,
              [VirtualCardLimitIntervals.YEARLY]: false,
            },
          },
        },
      });

      const result = await graphqlQueryV2(
        REQUEST_VIRTUAL_CARD_MUTATION,
        { account: { legacyId: collective.id }, spendingLimitInterval: VirtualCardLimitIntervals.MONTHLY },
        collectiveAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'The MONTHLY limit interval is not available for virtual card requests from this host',
      );
      expect(await models.VirtualCardRequest.count()).to.equal(0);
    });

    it('allows limit intervals that the host kept enabled', async () => {
      await giveBalanceToCollective();
      await host.update({
        settings: {
          ...host.settings,
          virtualcards: {
            ...host.settings?.virtualcards,
            allowedSpendingLimitIntervals: {
              [VirtualCardLimitIntervals.ALL_TIME]: true,
              [VirtualCardLimitIntervals.DAILY]: false,
              [VirtualCardLimitIntervals.MONTHLY]: false,
              [VirtualCardLimitIntervals.PER_AUTHORIZATION]: false,
              [VirtualCardLimitIntervals.WEEKLY]: false,
              [VirtualCardLimitIntervals.YEARLY]: false,
            },
          },
        },
      });

      const result = await graphqlQueryV2(
        REQUEST_VIRTUAL_CARD_MUTATION,
        { account: { legacyId: collective.id }, spendingLimitInterval: VirtualCardLimitIntervals.ALL_TIME },
        collectiveAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.requestVirtualCard).to.equal(true);
      const pending = (await models.VirtualCardRequest.findOne({ where: { CollectiveId: collective.id } }))!;
      expect(pending.spendingLimitInterval).to.equal(VirtualCardLimitIntervals.ALL_TIME);
    });
  });

  describe('pauseVirtualCard', () => {
    let hostAdminUser: User, collectiveAdminUser: User, host: Collective, collective: Collective;
    let sandbox: SinonSandbox;

    beforeEach(resetTestDB);
    beforeEach(async () => {
      hostAdminUser = await fakeUser();
      collectiveAdminUser = await fakeUser();
      host = await fakeHost({ admin: hostAdminUser });
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
    });

    beforeEach(() => {
      sandbox = createSandbox();
      sandbox.stub(stripeVirtualCards, 'pauseCard').resolves();
    });
    afterEach(() => {
      sandbox.restore();
    });

    const createCard = (overrides = {}) =>
      fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
        name: 'Ops card',
        last4: '4242',
        privateData: PRIVATE_CARD_DATA,
        ...overrides,
      });

    it('requires authenticated user', async () => {
      const virtualCard = await createCard();
      const result = await graphqlQueryV2(PAUSE_VIRTUAL_CARD_MUTATION, { virtualCard: { id: virtualCard.id } });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage virtual cards.');
    });

    it('validates request has permission to pause card', async () => {
      const virtualCard = await createCard();
      const user = await fakeUser();
      const result = await graphqlQueryV2(PAUSE_VIRTUAL_CARD_MUTATION, { virtualCard: { id: virtualCard.id } }, user);

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal("You don't have permission to pause this Virtual Card");
    });

    it('validates virtual card exist', async () => {
      const result = await graphqlQueryV2(
        PAUSE_VIRTUAL_CARD_MUTATION,
        { virtualCard: { id: 'does-not-exist' } },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Could not find Virtual Card');
    });

    it('rejects pausing a canceled card', async () => {
      const virtualCard = await createCard({ data: { status: VirtualCardStatus.CANCELED } });
      const result = await graphqlQueryV2(
        PAUSE_VIRTUAL_CARD_MUTATION,
        { virtualCard: { id: virtualCard.id } },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('This Virtual Card cannot be paused');
    });

    it('pauses card using host admin and stores a public virtual card snapshot on the activity', async () => {
      const virtualCard = await createCard();
      const result = await graphqlQueryV2(
        PAUSE_VIRTUAL_CARD_MUTATION,
        { virtualCard: { id: virtualCard.id } },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.pauseVirtualCard.status).to.equal('INACTIVE');

      await virtualCard.reload();
      expect(virtualCard.data.status).to.eq(VirtualCardStatus.INACTIVE);
      expect(virtualCard.data.pauseReason).to.eq('MANUAL');

      const activity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED },
      }))!;
      expectPublicVirtualCardSnapshot(activity.data.virtualCard, virtualCard);
      expect(activity.UserId).to.equal(hostAdminUser.id);
    });

    it('pauses card using collective admin and does not persist privateData on the activity', async () => {
      const virtualCard = await createCard();
      const result = await graphqlQueryV2(
        PAUSE_VIRTUAL_CARD_MUTATION,
        { virtualCard: { id: virtualCard.id } },
        collectiveAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.pauseVirtualCard.status).to.equal('INACTIVE');

      const activity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED },
      }))!;
      expectPublicVirtualCardSnapshot(activity.data.virtualCard, virtualCard);
      expect(activity.UserId).to.equal(collectiveAdminUser.id);
    });
  });

  describe('resumeVirtualCard', () => {
    let hostAdminUser: User, collectiveAdminUser: User, host: Collective, collective: Collective;
    let sandbox: SinonSandbox;

    beforeEach(resetTestDB);
    beforeEach(async () => {
      hostAdminUser = await fakeUser();
      collectiveAdminUser = await fakeUser();
      host = await fakeHost({ admin: hostAdminUser });
      collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdminUser });
    });

    beforeEach(() => {
      sandbox = createSandbox();
      sandbox.stub(stripeVirtualCards, 'resumeCard').resolves();
    });
    afterEach(() => {
      sandbox.restore();
    });

    const createPausedCard = (overrides = {}) =>
      fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
        name: 'Ops card',
        last4: '4242',
        privateData: PRIVATE_CARD_DATA,
        data: { status: VirtualCardStatus.INACTIVE, pauseReason: 'MANUAL' },
        ...overrides,
      });

    it('requires authenticated user', async () => {
      const virtualCard = await createPausedCard();
      const result = await graphqlQueryV2(RESUME_VIRTUAL_CARD_MUTATION, { virtualCard: { id: virtualCard.id } });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage virtual cards.');
    });

    it('rejects collective admin', async () => {
      const virtualCard = await createPausedCard();
      const result = await graphqlQueryV2(
        RESUME_VIRTUAL_CARD_MUTATION,
        { virtualCard: { id: virtualCard.id } },
        collectiveAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal("You don't have permission to edit this Virtual Card");
    });

    it('validates virtual card exist', async () => {
      const result = await graphqlQueryV2(
        RESUME_VIRTUAL_CARD_MUTATION,
        { virtualCard: { id: 'does-not-exist' } },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Could not find Virtual Card');
    });

    it('rejects resuming a canceled card', async () => {
      const virtualCard = await createPausedCard({ data: { status: VirtualCardStatus.CANCELED } });
      const result = await graphqlQueryV2(
        RESUME_VIRTUAL_CARD_MUTATION,
        { virtualCard: { id: virtualCard.id } },
        hostAdminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('This Virtual Card cannot be activated');
    });

    it('resumes card using host admin and stores a public virtual card snapshot on the activity', async () => {
      const virtualCard = await createPausedCard();
      const result = await graphqlQueryV2(
        RESUME_VIRTUAL_CARD_MUTATION,
        { virtualCard: { id: virtualCard.id } },
        hostAdminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.resumeVirtualCard.status).to.equal('ACTIVE');

      await virtualCard.reload();
      expect(virtualCard.data.status).to.eq(VirtualCardStatus.ACTIVE);
      expect(virtualCard.data).to.not.have.property('pauseReason');

      const activity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_RESUMED },
      }))!;
      expectPublicVirtualCardSnapshot(activity.data.virtualCard, virtualCard);
      expect(activity.UserId).to.equal(hostAdminUser.id);
    });
  });
});
