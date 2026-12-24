import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { generateSecret, generateSync } from 'otplib';
import sinon, { SinonSpy } from 'sinon';

import { CollectiveType } from '../../../../../server/constants/collectives';
import OrderStatuses from '../../../../../server/constants/order-status';
import { PlatformSubscriptionTiers } from '../../../../../server/constants/plans';
import MemberRoles from '../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import emailLib from '../../../../../server/lib/email';
import { crypto } from '../../../../../server/lib/encryption';
import { notify } from '../../../../../server/lib/notifications/email';
import * as sentryLib from '../../../../../server/lib/sentry';
import { TwoFactorAuthenticationHeader } from '../../../../../server/lib/two-factor-authentication/lib';
import models, { Collective, PlatformSubscription, User } from '../../../../../server/models';
import { randEmail } from '../../../../stores';
import {
  fakeCollective,
  fakeOrganization,
  fakePlatformSubscription,
  fakeProject,
  fakeUser,
  fakeVendor,
  randStr,
} from '../../../../test-helpers/fake-data';
import * as utils from '../../../../utils';

const createOrgMutation = gql`
  mutation CreateOrganization(
    $individual: IndividualCreateInput
    $organization: OrganizationCreateInput!
    $inviteMembers: [InviteMemberInput]
    $captcha: CaptchaInputType
    $roleDescription: String
    $hasMoneyManagement: Boolean
    $hasHosting: Boolean
  ) {
    createOrganization(
      individual: $individual
      organization: $organization
      inviteMembers: $inviteMembers
      captcha: $captcha
      roleDescription: $roleDescription
      hasMoneyManagement: $hasMoneyManagement
      hasHosting: $hasHosting
    ) {
      id
      name
      slug
      description
      website
      legacyId
    }
  }
`;

describe('server/graphql/v2/mutation/OrganizationMutations', () => {
  before('reset db', async () => {
    await utils.resetTestDB();
  });

  describe('createOrganization', () => {
    it('creates an organization using existing logged-in user', async () => {
      const user = await fakeUser();

      const variables = {
        organization: {
          name: 'Test Organization',
          slug: randStr('test-org-'),
          description: 'This is a test organization',
          website: 'https://test.org',
        },
        inviteMembers: [
          {
            memberInfo: { name: randStr('Invitee'), email: randEmail() },
            role: 'ADMIN',
          },
        ],
        roleDescription: 'President',
      };

      const result = await utils.graphqlQueryV2(createOrgMutation, variables, user);
      result.errors && console.error(result.errors);
      expect(result.data.createOrganization).to.exist;

      const createdOrg = (await models.Collective.findByPk(result.data.createOrganization.legacyId))!;
      expect(createdOrg.name).to.equal(variables.organization.name);
      expect(createdOrg.slug).to.equal(variables.organization.slug);
      expect(createdOrg.description).to.equal(variables.organization.description);
      expect(createdOrg.CreatedByUserId).to.equal(user.id);

      const [admin] = await createdOrg.getMembers({ where: { role: 'ADMIN' } });
      expect(admin).to.exist;
      expect(admin.MemberCollectiveId).to.equal(user.collective!.id);
      expect(admin.description).to.equal(variables.roleDescription);
      expect(admin.role).to.equal('ADMIN');

      const invitation = (await models.MemberInvitation.findOne({ where: { CollectiveId: createdOrg.id } }))!;
      expect(invitation).to.exist;
      expect(invitation.CreatedByUserId).to.equal(user.id);
    });

    it('creates an organization with a location', async () => {
      const user = await fakeUser();
      const variables = {
        organization: {
          name: 'Located Organization',
          slug: randStr('located-org-'),
          countryISO: 'FR',
          location: {
            address: '12 opensource avenue\n75000 Paris',
            structured: { address1: '12 opensource avenue', city: 'Paris', postalCode: '75000' },
          },
        },
      };

      const result = await utils.graphqlQueryV2(createOrgMutation, variables, user);
      expect(result.errors).to.not.exist;

      const createdOrg = (await models.Collective.findByPk(result.data.createOrganization.legacyId))!;
      expect(createdOrg.countryISO).to.equal('FR');
      const location = await createdOrg.getLocation();
      expect(location).to.exist;
      expect(location.country).to.equal('FR');
      expect(location.address).to.equal(variables.organization.location.address);
      expect(location.structured).to.deep.equal(variables.organization.location.structured);
    });

    it('uses the country from the location when provided', async () => {
      const user = await fakeUser();
      const variables = {
        organization: {
          name: 'Located Organization',
          slug: randStr('located-org-'),
          location: { country: 'BE', structured: { address1: 'Rue de la Loi 16', city: 'Brussels' } },
        },
      };

      const result = await utils.graphqlQueryV2(createOrgMutation, variables, user);
      expect(result.errors).to.not.exist;

      const createdOrg = (await models.Collective.findByPk(result.data.createOrganization.legacyId))!;
      expect(createdOrg.countryISO).to.equal('BE');
      const location = await createdOrg.getLocation();
      expect(location.country).to.equal('BE');
      expect(location.structured).to.deep.equal(variables.organization.location.structured);
    });

    it('does not create a location when none is provided', async () => {
      const user = await fakeUser();
      const variables = { organization: { name: 'No Location Org', slug: randStr('no-loc-org-'), countryISO: 'US' } };
      const result = await utils.graphqlQueryV2(createOrgMutation, variables, user);
      expect(result.errors).to.not.exist;
      const createdOrg = (await models.Collective.findByPk(result.data.createOrganization.legacyId))!;
      expect(createdOrg.countryISO).to.equal('US');
      expect(await createdOrg.getLocation()).to.be.null;
    });

    // Creating a payee organization from the expense flow sends no captcha (OC-API-89Y)
    it('does not report to Sentry when a logged-in user creates an organization without captcha', async () => {
      const sandbox = sinon.createSandbox();
      try {
        sandbox.stub(config, 'env').value('production');
        const reportMessageSpy = sandbox.spy(sentryLib, 'reportMessageToSentry');
        const user = await fakeUser();
        const variables = { organization: { name: 'Payee Organization', slug: randStr('payee-org-') } };

        const result = await utils.graphqlQueryV2(createOrgMutation, variables, user);
        expect(result.errors).to.not.exist;
        expect(result.data.createOrganization.slug).to.equal(variables.organization.slug);
        expect(reportMessageSpy).to.not.have.been.called;
      } finally {
        sandbox.restore();
      }
    });

    // oficonsortium/opencollective-security#457 (create mutations spread the input settings)
    it('does not store internal flags passed in settings', async () => {
      const user = await fakeUser();
      const variables = {
        organization: {
          name: 'Test Organization',
          slug: randStr('test-org-'),
          description: 'This is a test organization',
          settings: {
            tos: 'https://example.com/tos',
            isPlatformRevenueDirectlyCollected: false,
            newPlatformTipsLedger: true,
            budget: { version: 'v3' },
          },
        },
      };

      const result = await utils.graphqlQueryV2(createOrgMutation, variables, user);
      expect(result.errors).to.not.exist;
      const createdOrg = (await models.Collective.findByPk(result.data.createOrganization.legacyId))!;
      expect(createdOrg.settings.tos).to.eq('https://example.com/tos');
      expect(createdOrg.settings).to.not.have.property('isPlatformRevenueDirectlyCollected');
      expect(createdOrg.settings).to.not.have.property('newPlatformTipsLedger');
      expect(createdOrg.settings).to.not.have.property('budget');
      expect(createdOrg.data?.budgetVersion).to.be.undefined;
      expect(createdOrg.data?.isPlatformRevenueDirectlyCollected).to.be.undefined;
      expect(createdOrg.hasNewPlatformTipsLedger()).to.be.false;
    });

    it('returns a SLUG_USED error when the slug is used by a deleted account', async () => {
      const user = await fakeUser();
      const deletedAccount = await fakeCollective();
      await deletedAccount.destroy();

      const variables = { organization: { name: 'Test Organization', slug: deletedAccount.slug, description: 'Test' } };
      const result = await utils.graphqlQueryV2(createOrgMutation, variables, user);
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('SLUG_USED');
      expect(result.errors![0].message).to.match(/is already taken/);
    });

    it('fails if user is not logged in', async () => {
      const variables = {
        organization: {
          name: 'Test Organization',
          slug: randStr('test-org-'),
          description: 'This is a test organization',
          website: 'https://test.org',
        },
      };

      const result = await utils.graphqlQueryV2(createOrgMutation, variables);
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      expect(result.errors![0].message).to.match(/You need to be logged in/);
      expect(result.data.createOrganization).to.be.null;
    });

    it('fails if user is not logged in, even when an individual is provided', async () => {
      const variables = {
        individual: {
          name: randStr('New User'),
          legalName: randStr('New User Legal'),
          email: randEmail(),
        },
        organization: {
          name: 'New Organization',
          slug: randStr('new-org-'),
          description: 'This is a new organization',
          website: 'https://new.org',
        },
        roleDescription: 'Founder',
      };

      const result = await utils.graphqlQueryV2(createOrgMutation, variables);
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      expect(result.data.createOrganization).to.be.null;

      const user = await models.User.findOne({ where: { email: variables.individual.email } });
      expect(user).to.not.exist;
    });

    it('does not bind an existing user as organization creator or admin when unauthenticated (#268)', async () => {
      const victim = await fakeUser();
      const sendEmailSpy = sinon.spy(emailLib, 'send');
      const variables = {
        individual: {
          name: randStr('Attacker'),
          legalName: randStr('Attacker Legal'),
          email: victim.email,
        },
        organization: {
          name: 'Attacker Organization',
          slug: randStr('attacker-org-'),
          description: 'This is an attacker organization',
          website: 'https://attacker.org',
        },
        inviteMembers: [
          {
            memberInfo: { name: randStr('Invitee'), email: randEmail() },
            role: 'ADMIN',
          },
        ],
        roleDescription: 'Founder',
      };

      const countRows = async () => ({
        collectives: await models.Collective.count(),
        members: await models.Member.count(),
        invitations: await models.MemberInvitation.count(),
        activities: await models.Activity.count(),
      });

      try {
        const before = await countRows();
        const result = await utils.graphqlQueryV2(createOrgMutation, variables);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
        expect(result.errors![0].message).to.match(/You need to be logged in/);
        expect(await countRows()).to.deep.equal(before);
        expect(sendEmailSpy.called).to.be.false;

        const createdOrg = await models.Collective.findOne({ where: { slug: variables.organization.slug } });
        expect(createdOrg).to.not.exist;
      } finally {
        sendEmailSpy.restore();
      }
    });

    describe('with money management at creation', () => {
      const defaultNewPricing = config.features.newPricing;
      let notifyCollectiveSpy: SinonSpy;

      before(() => {
        config.features.newPricing = true;
      });

      after(() => {
        config.features.newPricing = defaultNewPricing;
      });

      beforeEach(() => {
        notifyCollectiveSpy = sinon.spy(notify, 'collective');
      });

      afterEach(() => {
        notifyCollectiveSpy.restore();
      });

      it('dispatches money management notifications after the transaction commits', async () => {
        const user = await fakeUser();
        const variables = {
          organization: {
            name: 'Money Management Org',
            slug: randStr('mm-org-'),
            description: 'Organization with money management',
            website: 'https://mm.org',
            countryISO: 'US',
            legalName: 'Money Management Org Legal',
            currency: 'USD',
          },
          roleDescription: 'President',
          hasMoneyManagement: true,
        };

        const result = await utils.graphqlQueryV2(createOrgMutation, variables, user);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.createOrganization).to.exist;

        const createdOrg = (await models.Collective.findByPk(result.data.createOrganization.legacyId))!;
        expect(createdOrg.hasMoneyManagement).to.be.true;

        const activatedMoneyManagementCalls = notifyCollectiveSpy
          .getCalls()
          .filter(call => call.args[0].type === 'activated.moneyManagement');
        expect(activatedMoneyManagementCalls).to.have.lengthOf(1);
        expect(activatedMoneyManagementCalls[0].args[1]).to.deep.include({
          collectiveId: createdOrg.id,
          template: 'activated.moneyManagement',
        });

        const platformSubscriptionCalls = notifyCollectiveSpy
          .getCalls()
          .filter(call => call.args[0].type === 'platform.subscription.updated');
        expect(platformSubscriptionCalls).to.have.lengthOf(1);
        expect(platformSubscriptionCalls[0].args[0].CollectiveId).to.equal(createdOrg.id);
      });
    });
  });

  describe('editOrganizationMoneyManagementAndHosting', () => {
    const mutation = gql`
      mutation EditOrganizationMoneyManagementAndHosting(
        $organization: AccountReferenceInput!
        $hasMoneyManagement: Boolean
        $hasHosting: Boolean
      ) {
        editOrganizationMoneyManagementAndHosting(
          organization: $organization
          hasMoneyManagement: $hasMoneyManagement
          hasHosting: $hasHosting
        ) {
          id
          legacyId
          hasMoneyManagement
          hasHosting
        }
      }
    `;

    let adminUser: User, orgWithAdmin: Collective, twoFAUser: User, orgFor2FA: Collective, secretFor2FA: string;

    beforeEach(async () => {
      adminUser = await fakeUser();
      orgWithAdmin = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        admin: adminUser,
        HostCollectiveId: null,
        hasHosting: false,
      });

      // User with 2FA enabled
      twoFAUser = await fakeUser({}, {}, { enable2FA: true });
      orgFor2FA = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        admin: twoFAUser,
        HostCollectiveId: null,
        hasHosting: false,
      });
      secretFor2FA = crypto.decrypt(twoFAUser.twoFactorAuthToken);
    });

    it('requires authentication', async () => {
      const result = await utils.graphqlQueryV2(mutation, {
        organization: { legacyId: orgWithAdmin.id },
        hasMoneyManagement: true,
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You need to be logged in/);
    });

    it('requires admin privileges', async () => {
      const randomUser = await fakeUser();
      const result = await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: true },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You are authenticated but forbidden to perform this action/);
    });

    it('activates money management with 2FA', async () => {
      const totpCode = generateSync({ secret: secretFor2FA });
      const result = await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasMoneyManagement: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totpCode}` },
      );
      expect(result.errors).to.not.exist;
      expect(result.data.editOrganizationMoneyManagementAndHosting.hasMoneyManagement).to.be.true;
      const org = (await models.Collective.findByPk(orgFor2FA.id))!;
      expect(org.hasMoneyManagement).to.be.true;
      // Activity logged
      const activity = await models.Activity.findOne({
        where: { CollectiveId: org.id, type: 'activated.moneyManagement' },
      });
      expect(activity).to.exist;
    });

    it('requires 2FA when enabled on user', async () => {
      const result = await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasMoneyManagement: true },
        twoFAUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Two-factor authentication required');
      expect(result.errors![0].extensions.code).to.equal('2FA_REQUIRED');
    });

    it('deactivates money management (only when hosting not active)', async () => {
      // First activate money management
      const totp1 = generateSync({ secret: secretFor2FA });
      await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasMoneyManagement: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp1}` },
      );
      const totp2 = generateSync({ secret: secretFor2FA });
      const result = await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasMoneyManagement: false },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp2}` },
      );
      expect(result.errors).to.not.exist;
      expect(result.data.editOrganizationMoneyManagementAndHosting.hasMoneyManagement).to.be.false;
      const org = (await models.Collective.findByPk(orgFor2FA.id))!;
      expect(org.hasMoneyManagement).to.be.false;
      const activity = await models.Activity.findOne({
        where: { CollectiveId: org.id, type: 'deactivated.moneyManagement' },
      });
      expect(activity).to.exist;
    });

    it('does not activate hosting if money management is disabled', async () => {
      const totpCode = generateSync({ secret: secretFor2FA });
      const result = await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasHosting: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totpCode}` },
      );
      expect(result.errors).to.not.exist;
      expect(result.data.editOrganizationMoneyManagementAndHosting.hasHosting).to.be.false;
      const org = (await models.Collective.findByPk(orgFor2FA.id))!;
      expect(org.hasHosting).to.be.false;
    });

    it('activates hosting only after money management active', async () => {
      // Activate money management
      const totp1 = generateSync({ secret: secretFor2FA });
      await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasMoneyManagement: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp1}` },
      );
      // Activate hosting
      const totp2 = generateSync({ secret: secretFor2FA });
      const result = await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasHosting: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp2}` },
      );
      expect(result.errors).to.not.exist;
      expect(result.data.editOrganizationMoneyManagementAndHosting.hasHosting).to.be.true;
      const org = (await models.Collective.findByPk(orgFor2FA.id))!;
      expect(org.hasHosting).to.be.true;
      const activity = await models.Activity.findOne({
        where: { CollectiveId: org.id, type: 'activated.hosting' },
      });
      expect(activity).to.exist;
    });

    it('fails to deactivate money management while hosting active', async () => {
      // Activate money management & hosting
      const totp1 = generateSync({ secret: secretFor2FA });
      await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasMoneyManagement: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp1}` },
      );
      const totp2 = generateSync({ secret: secretFor2FA });
      await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasHosting: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp2}` },
      );
      const totp3 = generateSync({ secret: secretFor2FA });
      const result = await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasMoneyManagement: false },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp3}` },
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Can't deactive money management/);
    });

    it('fails to deactivate money management while still hosting other accounts', async () => {
      await orgWithAdmin.activateMoneyManagement({ remoteUser: adminUser });
      await fakeProject({ ParentCollectiveId: orgWithAdmin.id }); // Not counted: it belongs to the organization
      const hostedCollective = await fakeCollective({ HostCollectiveId: orgWithAdmin.id });
      await fakeVendor({ ParentCollectiveId: hostedCollective.id, HostCollectiveId: orgWithAdmin.id }); // Not counted
      const variables = { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: false };

      const refusedResult = await utils.graphqlQueryV2(mutation, variables, adminUser);
      expect(refusedResult.errors).to.exist;
      expect(refusedResult.errors![0].message).to.equal(
        "You can't deactivate money management while still hosting 1 other accounts. Unhost them first.",
      );

      await hostedCollective.changeHost(null);
      const result = await utils.graphqlQueryV2(mutation, variables, adminUser);
      expect(result.errors).to.not.exist;
      expect(result.data.editOrganizationMoneyManagementAndHosting.hasMoneyManagement).to.be.false;
    });

    it('fails to deactivate hosting while still hosting collectives', async () => {
      // Activate money management & hosting
      const totp1 = generateSync({ secret: secretFor2FA });
      await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasMoneyManagement: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp1}` },
      );
      const totp2 = generateSync({ secret: secretFor2FA });
      await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasHosting: true },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp2}` },
      );
      // Create a hosted collective
      await fakeCollective({ HostCollectiveId: orgFor2FA.id });
      const totp3 = generateSync({ secret: secretFor2FA });
      const result = await utils.graphqlQueryV2(
        mutation,
        { organization: { legacyId: orgFor2FA.id }, hasHosting: false },
        twoFAUser,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${totp3}` },
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You can't deactivate hosting while still hosting/);
    });

    describe('with new pricing enabled', () => {
      const defaultNewPricing = config.features.newPricing;
      before(() => {
        config.features.newPricing = true;
      });

      after(() => {
        config.features.newPricing = defaultNewPricing;
      });

      it('creates a platform subscription when activating money management', async () => {
        const result = await utils.graphqlQueryV2(
          mutation,
          { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: true },
          adminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editOrganizationMoneyManagementAndHosting.hasMoneyManagement).to.be.true;

        const subscription = (await PlatformSubscription.getCurrentSubscription(orgWithAdmin.id))!;
        expect(subscription).to.exist;
        expect(subscription.plan.id).to.equal(PlatformSubscriptionTiers[0].id);
      });

      it('terminates the platform subscription when deactivating money management', async () => {
        await utils.graphqlQueryV2(
          mutation,
          { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: true },
          adminUser,
        );
        expect(await PlatformSubscription.getCurrentSubscription(orgWithAdmin.id)).to.exist;

        const result = await utils.graphqlQueryV2(
          mutation,
          { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: false },
          adminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editOrganizationMoneyManagementAndHosting.hasMoneyManagement).to.be.false;
        expect(await PlatformSubscription.getCurrentSubscription(orgWithAdmin.id)).to.not.exist;
      });

      it('replaces an existing platform subscription when activating money management', async () => {
        const previous = await fakePlatformSubscription({
          CollectiveId: orgWithAdmin.id,
          plan: PlatformSubscriptionTiers[0],
          period: [{ value: new Date('2026-04-01'), inclusive: true }, null],
        });

        const result = await utils.graphqlQueryV2(
          mutation,
          { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: true },
          adminUser,
        );

        expect(result.errors).to.not.exist;
        expect(result.data.editOrganizationMoneyManagementAndHosting.hasMoneyManagement).to.be.true;

        const current = (await PlatformSubscription.getCurrentSubscription(orgWithAdmin.id))!;
        expect(current).to.exist;
        expect(current.id).to.not.equal(previous.id);
        expect(current.plan.id).to.equal(PlatformSubscriptionTiers[0].id);

        await previous.reload();
        expect(previous.endDate).to.not.be.null;
      });

      it('creates a platform subscription when re-activating after deactivation', async () => {
        await utils.graphqlQueryV2(
          mutation,
          { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: true },
          adminUser,
        );
        await utils.graphqlQueryV2(
          mutation,
          { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: false },
          adminUser,
        );
        expect(await PlatformSubscription.getCurrentSubscription(orgWithAdmin.id)).to.not.exist;

        const result = await utils.graphqlQueryV2(
          mutation,
          { organization: { legacyId: orgWithAdmin.id }, hasMoneyManagement: true },
          adminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editOrganizationMoneyManagementAndHosting.hasMoneyManagement).to.be.true;
        expect(await PlatformSubscription.getCurrentSubscription(orgWithAdmin.id)).to.exist;
      });
    });
  });

  describe('convertOrganizationToCollective', () => {
    const convertOrganizationToCollectiveMutation = gql`
      mutation ConvertOrganizationToCollective($organization: AccountReferenceInput!) {
        convertOrganizationToCollective(organization: $organization) {
          id
          legacyId
          type
          slug
          name
        }
      }
    `;

    it('requires authentication', async () => {
      const organization = await fakeCollective({ type: CollectiveType.ORGANIZATION });

      const result = await utils.graphqlQueryV2(convertOrganizationToCollectiveMutation, {
        organization: { legacyId: organization.id },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You need to be logged in/);
    });

    it('requires admin privileges', async () => {
      const adminUser = await fakeUser();
      const randomUser = await fakeUser();
      const organization = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin: adminUser });

      const result = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/forbidden/);
    });

    it('successfully converts an organization to a collective', async () => {
      const user = await fakeUser();
      const organization = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin: user });

      expect(organization.type).to.equal(CollectiveType.ORGANIZATION);

      const result = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.convertOrganizationToCollective.type).to.equal('COLLECTIVE');

      // Verify in database
      await organization.reload();
      expect(organization.type).to.equal(CollectiveType.COLLECTIVE);

      // Check activity
      const activity = (await models.Activity.findOne({
        where: {
          UserId: user.id,
          type: 'organization.convertedToCollective',
          CollectiveId: organization.id,
        },
      }))!;

      expect(activity).to.exist;
      expect(activity.data.collective).to.exist;
    });

    it('allows root users to convert any organization', async () => {
      const adminUser = await fakeUser();
      const organization = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin: adminUser });
      const rootUser = await fakeUser({ data: { isRoot: true } });

      const platform = (await models.Collective.findByPk(1))!;
      await models.Member.create({
        MemberCollectiveId: rootUser.CollectiveId,
        CollectiveId: platform.id,
        role: MemberRoles.ADMIN,
        CreatedByUserId: rootUser.id,
      });

      const result = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        rootUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.convertOrganizationToCollective.type).to.equal('COLLECTIVE');

      await organization.reload();
      expect(organization.type).to.equal(CollectiveType.COLLECTIVE);
    });

    it('rejects conversion if account is not an organization', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ type: CollectiveType.COLLECTIVE, admin: user });

      const result = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: collective.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Mutation only available to ORGANIZATION/);
    });

    it('rejects conversion if organization has hosting activated', async () => {
      const user = await fakeUser();
      const organization = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        admin: user,
        HostCollectiveId: null,
      });

      // Activate money management and hosting
      await organization.activateMoneyManagement({ remoteUser: user });
      await organization.activateHosting();

      const result = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Organization should not have Hosting activated/);
    });

    it('rejects conversion if organization has a non-zero balance', async () => {
      const user = await fakeUser();
      const organization = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        admin: user,
        HostCollectiveId: null,
      });

      // Create a transaction to give the organization a non-zero balance
      const host = await fakeCollective({ type: CollectiveType.ORGANIZATION });
      const order = await models.Order.create({
        CollectiveId: organization.id,
        FromCollectiveId: user.CollectiveId,
        CreatedByUserId: user.id,
        totalAmount: 1000,
        currency: 'USD',
        status: OrderStatuses.PAID,
      });
      await models.Transaction.create({
        CollectiveId: organization.id,
        HostCollectiveId: host.id,
        OrderId: order.id,
        amount: 1000, // cents
        currency: 'USD',
        type: 'CREDIT',
        CreatedByUserId: user.id,
        description: 'Test deposit',
        isRefund: false,
        kind: TransactionKind.CONTRIBUTION,
        amountInHostCurrency: 1000,
        netAmountInCollectiveCurrency: 0,
        netAmountInHostCurrency: 0,
        platformFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        paymentProcessorFeeInHostCurrency: 0,
        hostCurrency: 'USD',
      });

      await organization.reload();

      // Assert the balance is exactly 1000
      const balance = await organization.getBalance();
      expect(balance).to.equal(1000);

      const result = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Organization should have a zero balance/);
    });

    it('rejects conversion if organization has money management activated', async () => {
      const user = await fakeUser();
      const organization = await fakeCollective({
        type: CollectiveType.ORGANIZATION,
        admin: user,
        HostCollectiveId: null,
      });

      // Activate money management only
      await organization.activateMoneyManagement({ remoteUser: user });

      const result = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Organization should not have Money Management activated/);
    });

    it('rejects conversion if organization hosts other accounts', async () => {
      const user = await fakeUser();
      const organization = await fakeOrganization({ admin: user });
      await fakeCollective({ HostCollectiveId: organization.id });

      const result = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Organization should not host other accounts/);
    });

    it('enforces 2FA when enabled on account', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret).toString();
      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });

      const organization = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin: user });

      // Try without 2FA token
      const resultWithout2FA = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        user,
      );

      expect(resultWithout2FA.errors).to.exist;
      expect(resultWithout2FA.errors![0].extensions.code).to.equal('2FA_REQUIRED');

      // Try with valid 2FA token
      const twoFactorAuthenticatorCode = generateSync({ secret });

      const resultWith2FA = await utils.graphqlQueryV2(
        convertOrganizationToCollectiveMutation,
        { organization: { legacyId: organization.id } },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `totp ${twoFactorAuthenticatorCode}`,
        },
      );

      expect(resultWith2FA.errors).to.not.exist;
      expect(resultWith2FA.data.convertOrganizationToCollective.type).to.equal('COLLECTIVE');
    });

    describe('with new pricing enabled', () => {
      before(() => {
        config.features.newPricing = true;
      });

      after(() => {
        config.features.newPricing = false;
      });

      it('converts successfully when no active plan subscription exists', async () => {
        const user = await fakeUser();
        const organization = await fakeCollective({ type: CollectiveType.ORGANIZATION, admin: user });

        const result = await utils.graphqlQueryV2(
          convertOrganizationToCollectiveMutation,
          { organization: { legacyId: organization.id } },
          user,
        );

        expect(result.errors).to.not.exist;
        expect(result.data.convertOrganizationToCollective.type).to.equal('COLLECTIVE');
      });
    });
  });
});
