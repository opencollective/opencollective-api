import { expect } from 'chai';
import gql from 'fake-tag';

import { CollectiveType } from '../../../../../server/constants/collectives';
import ExpenseStatuses from '../../../../../server/constants/expense-status';
import FEATURE from '../../../../../server/constants/feature';
import MemberRoles from '../../../../../server/constants/roles';
import { KYCProviderName } from '../../../../../server/lib/kyc/providers';
import { EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import { Collective } from '../../../../../server/models';
import { KYCVerificationStatus } from '../../../../../server/models/KYCVerification';
import {
  fakeActiveHost,
  fakeCollective,
  fakeEvent,
  fakeExpense,
  fakeIncognitoProfile,
  fakeKYCVerification,
  fakeMember,
  fakeOrganization,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const individualQuery = gql`
  query Individual($forAccountSlug: String!) {
    me {
      id
      name
      slug
      contributorProfiles(forAccount: { slug: $forAccountSlug }) {
        account {
          id
          name
          legalName
          slug
          type
          imageUrl(height: 192)
          isIncognito
          ... on Individual {
            email
            isGuest
          }
          location {
            address
            country
            structured
          }
          ... on AccountWithHost {
            host {
              id
              slug
              name
              imageUrl(height: 64)
            }
          }
        }
      }
    }
  }
`;

describe('server/graphql/v2/object/Individual', () => {
  before(resetTestDB);

  let user, host: Collective, collective: Collective;
  beforeEach(async () => {
    user = await fakeUser();
    host = await fakeActiveHost();
    collective = await fakeCollective({ HostCollectiveId: host.id });
  });

  describe('contributorProfiles', () => {
    it('returns empty if user is not logged in', async () => {
      const result = await graphqlQueryV2(
        gql`
        query Individual {
          account(slug: "${user.collective.slug}") {
            slug
            ... on Individual {
              contributorProfiles(forAccount: { slug: "${collective.slug}" }) {
                account {
                  slug
                }
              }
            }
          }
        }
      `,
        { forAccount: { slug: collective.slug } },
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.account.slug).to.eq(user.collective.slug);
      expect(result.data.account.contributorProfiles).to.be.an('array').that.is.empty;
    });

    it('returns empty if user is not the admin of the Individual account', async () => {
      const otherUser = await fakeUser();
      const result = await graphqlQueryV2(
        gql`
        query Individual {
          account(slug: "${user.collective.slug}") {
            slug
            ... on Individual {
              contributorProfiles(forAccount: { slug: "${collective.slug}" }) {
                account {
                  slug
                }
              }
            }
          }
        }
      `,
        { forAccount: { slug: collective.slug } },
        otherUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.account.slug).to.eq(user.collective.slug);
      expect(result.data.account.contributorProfiles).to.be.an('array').that.is.empty;
    });

    it('returns the Individual profile of the user', async () => {
      const result = await graphqlQueryV2(individualQuery, { forAccountSlug: collective.slug }, user);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.me.contributorProfiles).to.have.length(1);
      expect(result.data.me.contributorProfiles[0].account.slug).to.eq(user.collective.slug);
    });

    it('returns existing incognito profile of the user', async () => {
      const incognitoProfile = await fakeCollective({
        type: CollectiveType.USER,
        isActive: false,
        isIncognito: true,
        admin: user,
      });
      const result = await graphqlQueryV2(individualQuery, { forAccountSlug: collective.slug }, user);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.me.contributorProfiles).to.have.length(2);
      expect(result.data.me.contributorProfiles[0].account.slug).to.eq(user.collective.slug);
      expect(result.data.me.contributorProfiles[1].account.slug).to.eq(incognitoProfile.slug);
      expect(result.data.me.contributorProfiles[1].account.isIncognito).to.be.true;
    });

    it('returns the collectives profile hosted by the same organziation', async () => {
      // Adding unrelated collective
      await fakeCollective({ admin: user });
      const anotherCollective = await fakeCollective({ HostCollectiveId: host.id, admin: user });
      const result = await graphqlQueryV2(individualQuery, { forAccountSlug: collective.slug }, user);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.me.contributorProfiles).to.have.length(2);
      expect(result.data.me.contributorProfiles[0].account.slug).to.eq(user.collective.slug);
      expect(result.data.me.contributorProfiles[1].account.slug).to.eq(anotherCollective.slug);
    });

    it('returns the children collective profile hosted by the same organziation', async () => {
      // Add unrelated event
      const unrelatedCollective = await fakeCollective({ admin: user });
      await fakeEvent({ ParentCollectiveId: unrelatedCollective.id });
      const anotherCollective = await fakeCollective({ HostCollectiveId: host.id, admin: user });
      const event = await fakeEvent({ ParentCollectiveId: anotherCollective.id });
      const result = await graphqlQueryV2(individualQuery, { forAccountSlug: collective.slug }, user);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.me.contributorProfiles).to.have.length(3);
      expect(result.data.me.contributorProfiles[0].account.slug).to.eq(user.collective.slug);
      expect(result.data.me.contributorProfiles[1].account.slug).to.eq(anotherCollective.slug);
      expect(result.data.me.contributorProfiles[2].account.slug).to.eq(event.slug);
    });
  });

  describe('email', () => {
    const emailQuery = gql`
      query IndividualEmail($slug: String!) {
        account(slug: $slug) {
          ... on Individual {
            email
          }
        }
      }
    `;

    it('returns null when not logged in', async () => {
      const result = await graphqlQueryV2(emailQuery, { slug: user.collective.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.be.null;
    });

    it('returns null for another user', async () => {
      const otherUser = await fakeUser();
      const result = await graphqlQueryV2(emailQuery, { slug: user.collective.slug }, otherUser);
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.be.null;
    });

    it('returns the email for the user themselves', async () => {
      const result = await graphqlQueryV2(emailQuery, { slug: user.collective.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.equal(user.email);
    });

    it('returns the primary email for a host admin when the user contributed incognito', async () => {
      const hostAdmin = await fakeUser();
      await host.addUserWithRole(hostAdmin, MemberRoles.ADMIN);
      const incognitoProfile = await fakeIncognitoProfile(user);
      await fakeMember({
        CollectiveId: collective.id,
        MemberCollectiveId: incognitoProfile.id,
        role: MemberRoles.BACKER,
      });

      const result = await graphqlQueryV2(emailQuery, { slug: user.collective.slug }, hostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.equal(user.email);
    });

    it('always returns null for an incognito account email, even to a host admin', async () => {
      const hostAdmin = await fakeUser();
      await host.addUserWithRole(hostAdmin, MemberRoles.ADMIN);
      const incognitoProfile = await fakeIncognitoProfile(user);
      await fakeMember({
        CollectiveId: collective.id,
        MemberCollectiveId: incognitoProfile.id,
        role: MemberRoles.BACKER,
      });

      const result = await graphqlQueryV2(emailQuery, { slug: incognitoProfile.slug }, hostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.be.null;
    });

    it('does not leak an incognito account email to an admin of the incognito profile outside a host relationship', async () => {
      const caller = await fakeUser();
      const incognitoProfile = await fakeIncognitoProfile(user);
      await fakeMember({
        CollectiveId: incognitoProfile.id,
        MemberCollectiveId: caller.CollectiveId,
        role: MemberRoles.ADMIN,
      });

      const result = await graphqlQueryV2(emailQuery, { slug: incognitoProfile.slug }, caller);
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.be.null;
    });

    it('does not return the primary email to a collective admin through an incognito membership', async () => {
      const collectiveAdmin = await fakeUser();
      await collective.addUserWithRole(collectiveAdmin, MemberRoles.ADMIN);
      const incognitoProfile = await fakeIncognitoProfile(user);
      await fakeMember({
        CollectiveId: collective.id,
        MemberCollectiveId: incognitoProfile.id,
        role: MemberRoles.BACKER,
      });

      const result = await graphqlQueryV2(emailQuery, { slug: user.collective.slug }, collectiveAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.be.null;
    });

    it('returns the email for a host admin when the user received a paid expense after their collective was unhosted', async () => {
      const hostAdmin = await fakeUser();
      await host.addUserWithRole(hostAdmin, MemberRoles.ADMIN);
      const formerCollective = await fakeCollective({ HostCollectiveId: null });
      await fakeExpense({
        HostCollectiveId: host.id,
        CollectiveId: formerCollective.id,
        FromCollectiveId: user.collective.id,
        status: ExpenseStatuses.PAID,
      });

      const result = await graphqlQueryV2(emailQuery, { slug: user.collective.slug }, hostAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.equal(user.email);
    });

    it('does not return the email to a host accountant after the collective was unhosted', async () => {
      const accountant = await fakeUser();
      await host.addUserWithRole(accountant, MemberRoles.ACCOUNTANT);
      const formerCollective = await fakeCollective({ HostCollectiveId: null });
      await fakeExpense({
        HostCollectiveId: host.id,
        CollectiveId: formerCollective.id,
        FromCollectiveId: user.collective.id,
        status: ExpenseStatuses.PAID,
      });

      const result = await graphqlQueryV2(emailQuery, { slug: user.collective.slug }, accountant);
      expect(result.errors).to.not.exist;
      expect(result.data.account.email).to.be.null;
    });
  });

  describe('emailWaitingForValidation', () => {
    const emailWaitingForValidationQuery = gql`
      query Individual($slug: String!) {
        account(slug: $slug) {
          ... on Individual {
            emailWaitingForValidation
          }
        }
      }
    `;

    it('returns error if user is not logged in', async () => {
      const result = await graphqlQueryV2(emailWaitingForValidationQuery, { slug: user.collective.slug });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('returns null when querying another user account', async () => {
      const otherUser = await fakeUser({ emailWaitingForValidation: 'pending@test.com' });
      const result = await graphqlQueryV2(emailWaitingForValidationQuery, { slug: otherUser.collective!.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.emailWaitingForValidation).to.be.null;
    });

    it('returns the pending email for the logged-in user', async () => {
      await user.update({ emailWaitingForValidation: 'newemail@test.com' });
      const result = await graphqlQueryV2(emailWaitingForValidationQuery, { slug: user.collective.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.emailWaitingForValidation).to.equal('newemail@test.com');
    });

    it('returns null if there is no pending email', async () => {
      const result = await graphqlQueryV2(emailWaitingForValidationQuery, { slug: user.collective.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.emailWaitingForValidation).to.be.null;
    });
  });

  describe('account query with publicId', () => {
    it('can fetch an Individual account by publicId', async () => {
      const publicId = `${EntityShortIdPrefix.Collective}_${user.collective.id}`;
      await user.collective.update({ publicId });

      const result = await graphqlQueryV2(
        gql`
          query Individual($id: String!) {
            account(id: $id) {
              ... on Individual {
                id
                legacyId
                slug
              }
            }
          }
        `,
        { id: publicId },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.account.legacyId).to.equal(user.collective.id);
      expect(result.data.account.slug).to.equal(user.collective.slug);
    });
  });

  describe('isLimited', () => {
    const isLimitedQuery = gql`
      query Individual($slug: String!) {
        account(slug: $slug) {
          ... on Individual {
            isLimited
          }
        }
      }
    `;

    it('returns false for a normal user', async () => {
      const result = await graphqlQueryV2(isLimitedQuery, { slug: user.collective.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.account.isLimited).to.be.false;
    });

    it('returns true for a limited user', async () => {
      const limitedUser = await fakeUser();
      await limitedUser.update({ data: { features: { [FEATURE.ALL]: false } as Record<FEATURE, boolean> } });
      const result = await graphqlQueryV2(isLimitedQuery, { slug: limitedUser.collective!.slug });
      expect(result.errors).to.not.exist;
      expect(result.data.account.isLimited).to.be.true;
    });
  });

  describe('isRoot', () => {
    const isRootQuery = gql`
      query Individual($slug: String!) {
        account(slug: $slug) {
          ... on Individual {
            isRoot
          }
        }
      }
    `;

    it('throws error if user is not logged in', async () => {
      const result = await graphqlQueryV2(isRootQuery, { slug: user.collective.slug });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('throws error when querying another user account', async () => {
      const otherUser = await fakeUser();
      const result = await graphqlQueryV2(isRootQuery, { slug: otherUser.collective!.slug }, user);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only visible to the logged in user');
    });

    it('returns false for a non-root user querying themselves', async () => {
      const result = await graphqlQueryV2(isRootQuery, { slug: user.collective.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.isRoot).to.be.false;
    });

    it('returns false for a platform admin without the isRoot data flag', async () => {
      const platformAdmin = await fakeUser();
      await fakeMember({
        CollectiveId: 1,
        MemberCollectiveId: platformAdmin.CollectiveId,
        role: MemberRoles.ADMIN,
      });
      const result = await graphqlQueryV2(isRootQuery, { slug: platformAdmin.collective!.slug }, platformAdmin);
      expect(result.errors).to.not.exist;
      expect(result.data.account.isRoot).to.be.false;
    });

    it('returns false for a user with the isRoot data flag but not a platform admin', async () => {
      const nonAdminUser = await fakeUser({ data: { isRoot: true } });
      const result = await graphqlQueryV2(isRootQuery, { slug: nonAdminUser.collective!.slug }, nonAdminUser);
      expect(result.errors).to.not.exist;
      expect(result.data.account.isRoot).to.be.false;
    });

    it('returns true for a root user querying themselves', async () => {
      const rootUser = await fakeUser({ data: { isRoot: true } });
      await fakeMember({
        CollectiveId: 1,
        MemberCollectiveId: rootUser.CollectiveId,
        role: MemberRoles.ADMIN,
      });
      const result = await graphqlQueryV2(isRootQuery, { slug: rootUser.collective!.slug }, rootUser);
      expect(result.errors).to.not.exist;
      expect(result.data.account.isRoot).to.be.true;
    });
  });

  describe('hasTwoFactorAuth', () => {
    const hasTwoFactorAuthQuery = gql`
      query Individual($slug: String!) {
        account(slug: $slug) {
          ... on Individual {
            hasTwoFactorAuth
          }
        }
      }
    `;

    let userWith2FA, userWithout2FA, rootUser;

    before(async () => {
      userWith2FA = await fakeUser(null, null, { enable2FA: true });
      userWithout2FA = await fakeUser();
      rootUser = await fakeUser({ data: { isRoot: true } });
      await fakeMember({ CollectiveId: 1, MemberCollectiveId: rootUser.CollectiveId, role: MemberRoles.ADMIN });
    });

    it('is returned to the user', async () => {
      for (const [remoteUser, expected] of [
        [userWith2FA, true],
        [userWithout2FA, false],
      ]) {
        const result = await graphqlQueryV2(hasTwoFactorAuthQuery, { slug: remoteUser.collective.slug }, remoteUser);
        expect(result.errors).to.not.exist;
        expect(result.data.account.hasTwoFactorAuth).to.equal(expected);
      }
    });

    it('is returned to root', async () => {
      for (const [target, expected] of [
        [userWith2FA, true],
        [userWithout2FA, false],
      ]) {
        const result = await graphqlQueryV2(hasTwoFactorAuthQuery, { slug: target.collective.slug }, rootUser);
        expect(result.errors).to.not.exist;
        expect(result.data.account.hasTwoFactorAuth).to.equal(expected);
      }
    });

    it('is null for other users and when logged out', async () => {
      const notRoot = await fakeUser({ data: { isRoot: true } }); // the flag alone, without being admin of the platform
      for (const remoteUser of [undefined, userWithout2FA, notRoot]) {
        const result = await graphqlQueryV2(hasTwoFactorAuthQuery, { slug: userWith2FA.collective.slug }, remoteUser);
        expect(result.errors).to.not.exist;
        expect(result.data.account.hasTwoFactorAuth).to.be.null;
      }
    });
  });

  describe('user-specific fields on an account without a user (incognito profile)', () => {
    const fieldsQuery = gql`
      query Individual($slug: String!) {
        account(slug: $slug) {
          ... on Individual {
            hasTwoFactorAuth
            requiresProfileCompletion
            hasSeenLatestChangelogEntry
          }
        }
      }
    `;

    const oAuthAuthorizationsQuery = gql`
      query Individual($slug: String!) {
        account(slug: $slug) {
          ... on Individual {
            oAuthAuthorizations {
              totalCount
              nodes {
                id
              }
            }
          }
        }
      }
    `;

    it('returns null for anonymous users and for the owner', async () => {
      const incognitoProfile = await fakeIncognitoProfile(user);
      for (const remoteUser of [undefined, user]) {
        const result = await graphqlQueryV2(fieldsQuery, { slug: incognitoProfile.slug }, remoteUser);
        expect(result.errors).to.not.exist;
        expect(result.data.account.hasTwoFactorAuth).to.be.null;
        expect(result.data.account.requiresProfileCompletion).to.be.null;
        expect(result.data.account.hasSeenLatestChangelogEntry).to.be.null;
      }
    });

    it('returns an empty oAuthAuthorizations collection for the owner', async () => {
      const incognitoProfile = await fakeIncognitoProfile(user);
      const result = await graphqlQueryV2(oAuthAuthorizationsQuery, { slug: incognitoProfile.slug }, user);
      expect(result.errors).to.not.exist;
      expect(result.data.account.oAuthAuthorizations.totalCount).to.equal(0);
      expect(result.data.account.oAuthAuthorizations.nodes).to.be.empty;
    });
  });

  describe('kycVerifications', () => {
    // Each test creates its own accounts, so they can share one clean database
    before(async () => {
      await resetTestDB();
    });

    const query = gql`
      query KYCVerificationTest(
        $slug: String!
        $limit: Int
        $offset: Int
        $requestedByAccounts: [AccountReferenceInput!]
      ) {
        account(slug: $slug) {
          ... on Individual {
            kycVerifications(limit: $limit, offset: $offset, requestedByAccounts: $requestedByAccounts) {
              limit
              offset
              totalCount

              nodes {
                status
              }
            }
          }
        }
      }
    `;

    it('returns error if user is not authenticated', async () => {
      const user = await fakeUser();

      const result = await graphqlQueryV2(query, { slug: user.collective!.slug });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage KYC.');
    });

    it('returns error if user is the individual', async () => {
      const user = await fakeUser();

      const result = await graphqlQueryV2(query, { slug: user.collective!.slug }, user);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You are authenticated but forbidden to perform this action');
    });

    it('returns individual kyc verifications', async () => {
      const admin = await fakeUser();
      const user = await fakeUser();
      const org = await fakeOrganization({ admin });

      await fakeKYCVerification({
        RequestedByCollectiveId: org.id,
        CollectiveId: user.CollectiveId,
        status: KYCVerificationStatus.REVOKED,
      });

      await fakeKYCVerification({
        RequestedByCollectiveId: org.id,
        CollectiveId: user.CollectiveId,
        status: KYCVerificationStatus.FAILED,
      });

      const result = await graphqlQueryV2(
        query,
        { slug: user.collective!.slug, requestedByAccounts: [{ slug: org.slug }] },
        admin,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.account.kycVerifications.totalCount).to.eql(2);
    });
  });

  describe('kycStatus', () => {
    // Each test creates its own accounts, so they can share one clean database
    before(async () => {
      await resetTestDB();
    });

    const query = gql`
      query KYCStatusTest($slug: String!, $requestedByAccount: AccountReferenceInput!) {
        account(slug: $slug) {
          ... on Individual {
            kycStatus(requestedByAccount: $requestedByAccount) {
              manual {
                status
                verifiedAt
                providerData {
                  ... on ManualKYCProviderData {
                    notes
                  }
                }
                verifiedData {
                  legalName
                  legalAddress
                }
              }
            }
          }
        }
      }
    `;

    it('returns error if user is not authenticated', async () => {
      const user = await fakeUser();
      const org = await fakeOrganization();

      const result = await graphqlQueryV2(query, {
        slug: user.collective!.slug,
        requestedByAccount: { slug: org.slug },
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage KYC.');
    });

    it('returns error if user is the individual', async () => {
      const user = await fakeUser();
      const org = await fakeOrganization();

      const result = await graphqlQueryV2(
        query,
        { slug: user.collective!.slug, requestedByAccount: { slug: org.slug } },
        user,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You are authenticated but forbidden to perform this action');
    });

    it('returns latest verification status per provider', async () => {
      const user = await fakeUser();
      const admin = await fakeUser();
      const org = await fakeOrganization({ admin });
      const otherOrg = await fakeOrganization();

      await fakeKYCVerification({
        CollectiveId: user.collective!.id,
        RequestedByCollectiveId: org.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.VERIFIED,
        data: {
          legalName: 'Legal name 1',
          legalAddress: 'Legal address 1',
        },
        providerData: {
          notes: '',
        },
      });

      await fakeKYCVerification({
        CollectiveId: user.collective!.id,
        RequestedByCollectiveId: org.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.VERIFIED,
        data: {
          legalName: 'Legal name 2',
          legalAddress: 'Legal address 2',
        },
        providerData: {
          notes: 'updated',
        },
      });

      await fakeKYCVerification({
        CollectiveId: user.collective!.id,
        RequestedByCollectiveId: otherOrg.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.VERIFIED,
        data: {
          legalName: 'Legal name other org',
          legalAddress: 'Legal address 2',
        },
        providerData: {
          notes: 'updated',
        },
      });

      const result = await graphqlQueryV2(
        query,
        { slug: user.collective!.slug, requestedByAccount: { slug: org.slug } },
        admin,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.account.kycStatus.manual.verifiedData.legalName).to.equal('Legal name 2');
      expect(result.data.account.kycStatus.manual.verifiedData.legalAddress).to.equal('Legal address 2');
      expect(result.data.account.kycStatus.manual.providerData.notes).to.equal('updated');
    });

    it('returns null for missing verification status', async () => {
      const user = await fakeUser();
      const admin = await fakeUser();
      const org = await fakeOrganization();
      const otherOrg = await fakeOrganization({ admin });

      await fakeKYCVerification({
        CollectiveId: user.collective!.id,
        RequestedByCollectiveId: org.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.VERIFIED,
      });

      const result = await graphqlQueryV2(
        query,
        { slug: user.collective!.slug, requestedByAccount: { slug: otherOrg.slug } },
        admin,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.account.kycStatus.manual).to.be.null;
    });

    it('returns null for revoked verification status', async () => {
      const user = await fakeUser();
      const admin = await fakeUser();
      const org = await fakeOrganization({ admin });

      await fakeKYCVerification({
        CollectiveId: user.collective!.id,
        RequestedByCollectiveId: org.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.REVOKED,
      });

      const result = await graphqlQueryV2(
        query,
        { slug: user.collective!.slug, requestedByAccount: { slug: org.slug } },
        admin,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.account.kycStatus.manual).to.be.null;
    });
  });
});
