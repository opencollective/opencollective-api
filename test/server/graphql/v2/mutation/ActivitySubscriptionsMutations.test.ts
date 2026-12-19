import { expect } from 'chai';
import gql from 'fake-tag';
import type { GraphQLObjectType } from 'graphql';

import ActivityTypes from '../../../../../server/constants/activities';
import Channels from '../../../../../server/constants/channels';
import schemaV2 from '../../../../../server/graphql/v2/schema';
import models, { Collective } from '../../../../../server/models';
import { fakeActiveHost, fakeCollective, fakeNotification, fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, makeRequest, resetTestDB } from '../../../../utils';

const setEmailNotificationMutation = gql`
  mutation SetEmailNotification($type: ActivityAndClassesType!, $account: AccountReferenceInput, $active: Boolean!) {
    setEmailNotification(type: $type, account: $account, active: $active) {
      id
      type
      active
      account {
        legacyId
        slug
        name
      }
    }
  }
`;

const PRIVATE_ACCOUNT_MESSAGE = 'This account is private. You must be a member to view it.';

describe('server/graphql/v2/mutation/ActivitySubscriptionsMutations', () => {
  let randomUser, hostAdmin, collectiveAdmin, privateHost, privateCollective, publicCollective;

  before(async () => {
    await resetTestDB();
    randomUser = await fakeUser();
    hostAdmin = await fakeUser();
    collectiveAdmin = await fakeUser();
    privateHost = await fakeActiveHost({ isPrivate: true, admin: hostAdmin.collective });
    privateCollective = await fakeCollective({
      HostCollectiveId: privateHost.id,
      isPrivate: true,
      approvedAt: new Date(),
      admin: collectiveAdmin.collective,
    });
    publicCollective = await fakeCollective();
  });

  describe('setEmailNotification', () => {
    const variables = (account, active = false) => ({
      type: 'COLLECTIVE_EXPENSE_CREATED',
      account: account && { legacyId: account.id },
      active,
    });

    it('must be logged in', async () => {
      const result = await graphqlQueryV2(setEmailNotificationMutation, variables(publicCollective));
      expect(result.errors).to.exist;
      expect(result.errors[0].extensions.code).to.eq('Unauthorized');
    });

    it('only people who can see a private account can turn off a notification for it', async () => {
      for (const account of [privateCollective, privateHost]) {
        const result = await graphqlQueryV2(setEmailNotificationMutation, variables(account), randomUser);
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
        expect(result.data.setEmailNotification).to.be.null;
        expect(await models.Notification.count({ where: { UserId: randomUser.id, CollectiveId: account.id } })).to.eq(
          0,
        );
      }
    });

    it('only people who can see a private account can turn on a notification for it', async () => {
      const result = await graphqlQueryV2(setEmailNotificationMutation, variables(privateCollective, true), randomUser);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.eq(PRIVATE_ACCOUNT_MESSAGE);
    });

    it('lets an admin of the private account set its notifications', async () => {
      const result = await graphqlQueryV2(setEmailNotificationMutation, variables(privateCollective), collectiveAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.setEmailNotification.active).to.be.false;
      expect(result.data.setEmailNotification.account.legacyId).to.eq(privateCollective.id);
      expect(result.data.setEmailNotification.account.name).to.eq(privateCollective.name);

      const resultTurnOn = await graphqlQueryV2(
        setEmailNotificationMutation,
        variables(privateCollective, true),
        collectiveAdmin,
      );
      expect(resultTurnOn.errors).to.not.exist;
      expect(
        await models.Notification.count({ where: { UserId: collectiveAdmin.id, CollectiveId: privateCollective.id } }),
      ).to.eq(0);
    });

    it('lets an admin of the fiscal host set notifications for a private hosted account', async () => {
      const result = await graphqlQueryV2(setEmailNotificationMutation, variables(privateCollective), hostAdmin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.setEmailNotification.account.legacyId).to.eq(privateCollective.id);
    });

    it('lets any logged in user set notifications for a public account', async () => {
      const result = await graphqlQueryV2(setEmailNotificationMutation, variables(publicCollective), randomUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.setEmailNotification.active).to.be.false;
      expect(result.data.setEmailNotification.account.legacyId).to.eq(publicCollective.id);
    });

    it('works without an account', async () => {
      const mutation = gql`
        mutation SetEmailNotification($type: ActivityAndClassesType!, $active: Boolean!) {
          setEmailNotification(type: $type, active: $active) {
            id
            active
          }
        }
      `;
      const result = await graphqlQueryV2(mutation, { type: 'COLLECTIVE_EXPENSE_CREATED', active: false }, randomUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.setEmailNotification.active).to.be.false;
    });
  });

  describe('ActivitySubscription.account', () => {
    const resolveAccount = async (notification, user): Promise<Collective | null> => {
      await user.populateRoles();
      const { resolve } = (schemaV2.getType('ActivitySubscription') as GraphQLObjectType).getFields().account;
      return resolve(notification, {}, makeRequest(user), null) as Promise<Collective | null>;
    };

    const fakeEmailNotification = (user, account) =>
      fakeNotification({
        UserId: user.id,
        CollectiveId: account.id,
        channel: Channels.EMAIL,
        type: ActivityTypes.COLLECTIVE_EXPENSE_PAID,
        active: false,
      });

    it('is null for an existing setting when the user cannot see the private account', async () => {
      const notification = await fakeEmailNotification(randomUser, privateCollective);
      expect(await resolveAccount(notification, randomUser)).to.be.null;
    });

    it('returns the private account to people who can see it', async () => {
      const notification = await fakeEmailNotification(collectiveAdmin, privateCollective);
      expect((await resolveAccount(notification, collectiveAdmin)).id).to.eq(privateCollective.id);
      expect((await resolveAccount(notification, hostAdmin)).id).to.eq(privateCollective.id);
    });

    it('returns public accounts', async () => {
      const notification = await fakeEmailNotification(randomUser, publicCollective);
      expect((await resolveAccount(notification, randomUser)).id).to.eq(publicCollective.id);
    });
  });
});
