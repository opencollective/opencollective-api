/**
 * Story tests for private organizations: full visibility scenarios covering
 * contributor flow, expense flow, updates, conversations, and role revocation.
 *
 * Each step asserts both data correctness and privacy enforcement.
 */

import { expect } from 'chai';
import gql from 'fake-tag';

import { CollectiveType } from '../../server/constants/collectives';
import MemberRoles from '../../server/constants/roles';
import { invalidateContributorsCache } from '../../server/lib/contributors';
import models, { Collective, User } from '../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeComment,
  fakeConversation,
  fakeExpense,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakeTier,
  fakeTransaction,
  fakeUpdate,
  fakeUser,
  fakeVendor,
} from '../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../utils';

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const accountQuery = gql`
  query Account($slug: String!) {
    account(slug: $slug) {
      id
      slug
      name
    }
  }
`;

const transactionsQuery = gql`
  query Transactions($slug: String!) {
    transactions(account: [{ slug: $slug }]) {
      totalCount
      nodes {
        id
        type
      }
    }
  }
`;

const ordersQuery = gql`
  query Orders($slug: String!) {
    orders(account: { slug: $slug }) {
      totalCount
      nodes {
        id
      }
    }
  }
`;

const expensesQuery = gql`
  query Expenses($slug: String!) {
    expenses(account: { slug: $slug }) {
      totalCount
      nodes {
        id
      }
    }
  }
`;

const updatesQuery = gql`
  query Updates($slug: String!) {
    account(slug: $slug) {
      id
      updates {
        totalCount
        nodes {
          id
        }
      }
    }
  }
`;

const conversationsQuery = gql`
  query Conversations($slug: String!) {
    account(slug: $slug) {
      id
      conversations {
        totalCount
        nodes {
          id
        }
      }
    }
  }
`;

const membersQuery = gql`
  query Members($slug: String!, $role: [MemberRole], $orderByTotalContributed: OrderDirection) {
    account(slug: $slug) {
      slug
      members(role: $role, orderByTotalContributed: $orderByTotalContributed) {
        totalCount
        nodes {
          role
          account {
            slug
            name
            description
            isPrivate
            type
          }
        }
      }
    }
  }
`;

const expensePayeeQuery = gql`
  query ExpensePayee($id: String!) {
    expense(expense: { id: $id }) {
      id
      payee {
        slug
      }
    }
  }
`;

const expensePayeeDataQuery = gql`
  query ExpensePayeeData($id: String!) {
    expense(expense: { id: $id }) {
      id
      payee {
        slug
        name
        stats {
          id
        }
        memberOf {
          totalCount
        }
        childrenAccounts {
          totalCount
        }
        expensesTags {
          tag
        }
        conversationsTags {
          tag
        }
        conversations {
          totalCount
        }
        updates {
          totalCount
        }
        transactionReports {
          timeUnit
        }
        ... on AccountWithHost {
          summary {
            expenseCount
          }
        }
        ... on AccountWithContributions {
          totalFinancialContributors
          tiers {
            totalCount
          }
          contributors {
            totalCount
          }
          activeContributors {
            totalCount
          }
        }
      }
    }
  }
`;

const expensePayeeMembersQuery = gql`
  query ExpensePayeeMembers($id: String!) {
    expense(expense: { id: $id }) {
      id
      payee {
        slug
        members {
          totalCount
        }
      }
    }
  }
`;

const expensePayeeParentQuery = gql`
  query ExpensePayeeParent($id: String!) {
    expense(expense: { id: $id }) {
      id
      payee {
        slug
        parentAccount {
          slug
        }
        duplicatedFromAccount {
          slug
        }
        duplicatedAccounts {
          totalCount
        }
        ... on AccountWithParent {
          parent {
            slug
          }
        }
      }
    }
  }
`;

const expensesWithPayeeQuery = gql`
  query ExpensesWithPayee($slug: String!) {
    expenses(account: { slug: $slug }, orderBy: { field: CREATED_AT, direction: ASC }) {
      totalCount
      nodes {
        id
        payee {
          slug
        }
      }
    }
  }
`;

const expenseCommentsQuery = gql`
  query ExpenseComments($id: String!) {
    expense(expense: { id: $id }) {
      id
      comments {
        nodes {
          id
          fromAccount {
            slug
          }
        }
      }
    }
  }
`;

const contributorsQuery = gql`
  query Contributors($slug: String!) {
    account(slug: $slug) {
      slug
      ... on AccountWithContributions {
        contributors {
          totalCount
          nodes {
            name
            collectiveSlug
            isAdmin
            isBacker
            account {
              slug
              name
              description
              isPrivate
              type
            }
          }
        }
      }
    }
  }
`;

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

async function setupPrivateOrg() {
  await resetTestDB();

  // Users
  const randomUser = await fakeUser();
  const hostAdmin = await fakeUser();
  const hostAccountant = await fakeUser();
  const collectiveAdmin = await fakeUser();

  // Private fiscal host
  const privateHost = await fakeActiveHost({
    isPrivate: true,
    admin: hostAdmin.collective,
  });
  await fakeMember({
    CollectiveId: privateHost.id,
    MemberCollectiveId: hostAccountant.CollectiveId,
    role: MemberRoles.ACCOUNTANT,
  });

  // Private collective under the host
  const privateCollective = await fakeCollective({
    HostCollectiveId: privateHost.id,
    isPrivate: true,
    approvedAt: new Date(),
    admin: collectiveAdmin.collective,
  });

  // Public control
  const publicHost = await fakeActiveHost();
  const publicCollective = await fakeCollective({ HostCollectiveId: publicHost.id });

  return {
    randomUser,
    hostAdmin,
    hostAccountant,
    collectiveAdmin,
    privateHost,
    privateCollective,
    publicHost,
    publicCollective,
  };
}

function expectForbiddenError(result: any) {
  expect(result.errors, `Expected Forbidden error, got: ${JSON.stringify(result.data)}`).to.have.length.greaterThan(0);
  const code = result.errors[0].extensions?.code;
  expect(code).to.eq('Forbidden');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('test/stories/private-organization', () => {
  describe('Scenario 1: Contributor flow', () => {
    let ctx: Awaited<ReturnType<typeof setupPrivateOrg>>;
    before(async function () {
      this.timeout(60_000);
      ctx = await setupPrivateOrg();

      // Create order and transaction on the private collective
      await fakeOrder({ CollectiveId: ctx.privateCollective.id }, { withTransactions: false });
      await fakeTransaction({
        CollectiveId: ctx.privateCollective.id,
        HostCollectiveId: ctx.privateHost.id,
        type: 'CREDIT',
        amount: 5000,
        currency: 'USD',
      });
    });

    it('random users cannot see the private collective', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: ctx.privateCollective.slug }, ctx.randomUser);
      expectForbiddenError(result);
    });

    it('unauthenticated users cannot see the private collective', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: ctx.privateCollective.slug });
      expectForbiddenError(result);
    });

    it('random users cannot see transactions on the private collective', async () => {
      const result = await graphqlQueryV2(transactionsQuery, { slug: ctx.privateCollective.slug }, ctx.randomUser);
      expectForbiddenError(result);
    });

    it('random users cannot see orders on the private collective', async () => {
      const result = await graphqlQueryV2(ordersQuery, { slug: ctx.privateCollective.slug }, ctx.randomUser);
      expectForbiddenError(result);
    });

    it('host admin can see the private collective and its transactions', async () => {
      const accountResult = await graphqlQueryV2(accountQuery, { slug: ctx.privateCollective.slug }, ctx.hostAdmin);
      expect(accountResult.errors).to.be.undefined;
      expect(accountResult.data.account.slug).to.eq(ctx.privateCollective.slug);

      const txResult = await graphqlQueryV2(transactionsQuery, { slug: ctx.privateCollective.slug }, ctx.hostAdmin);
      expect(txResult.errors).to.be.undefined;
      expect(txResult.data.transactions.totalCount).to.be.gte(1);
    });

    it('host accountant can see the private collective and its transactions', async () => {
      const txResult = await graphqlQueryV2(
        transactionsQuery,
        { slug: ctx.privateCollective.slug },
        ctx.hostAccountant,
      );
      expect(txResult.errors).to.be.undefined;
    });

    it('public accounts are not affected', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: ctx.publicCollective.slug });
      expect(result.errors).to.be.undefined;
      expect(result.data.account.slug).to.eq(ctx.publicCollective.slug);
    });
  });

  describe('Scenario 2: Expense flow', () => {
    let ctx: Awaited<ReturnType<typeof setupPrivateOrg>>;
    before(async function () {
      this.timeout(60_000);
      ctx = await setupPrivateOrg();
      await fakeExpense({ CollectiveId: ctx.privateCollective.id, status: 'PENDING' });
    });

    it('random users cannot see expenses on the private collective', async () => {
      const result = await graphqlQueryV2(expensesQuery, { slug: ctx.privateCollective.slug }, ctx.randomUser);
      expectForbiddenError(result);
    });

    it('collective admin can see expenses', async () => {
      const result = await graphqlQueryV2(expensesQuery, { slug: ctx.privateCollective.slug }, ctx.collectiveAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.expenses.totalCount).to.be.gte(1);
    });

    it('host admin can see expenses on hosted private collectives', async () => {
      const result = await graphqlQueryV2(expensesQuery, { slug: ctx.privateCollective.slug }, ctx.hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.expenses.totalCount).to.be.gte(1);
    });
  });

  describe('Scenario 3: Updates and conversations', () => {
    let ctx: Awaited<ReturnType<typeof setupPrivateOrg>>;

    before(async function () {
      this.timeout(60_000);
      ctx = await setupPrivateOrg();
      await fakeUpdate({ CollectiveId: ctx.privateCollective.id, publishedAt: new Date() });
      await fakeConversation({ CollectiveId: ctx.privateCollective.id });
    });

    it('random users cannot access updates on the private collective', async () => {
      const result = await graphqlQueryV2(updatesQuery, { slug: ctx.privateCollective.slug }, ctx.randomUser);
      expectForbiddenError(result);
    });

    it('random users cannot access conversations on the private collective', async () => {
      const result = await graphqlQueryV2(conversationsQuery, { slug: ctx.privateCollective.slug }, ctx.randomUser);
      expectForbiddenError(result);
    });

    it('collective admin can access updates', async () => {
      const result = await graphqlQueryV2(updatesQuery, { slug: ctx.privateCollective.slug }, ctx.collectiveAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.account.updates.totalCount).to.be.gte(1);
    });

    it('host admin can access conversations', async () => {
      const result = await graphqlQueryV2(conversationsQuery, { slug: ctx.privateCollective.slug }, ctx.hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.account.conversations.totalCount).to.be.gte(1);
    });
  });

  describe('Scenario 4: Role revocation', () => {
    let ctx: Awaited<ReturnType<typeof setupPrivateOrg>>;
    let formerAdmin: any;
    let membershipId: number;

    before(async function () {
      this.timeout(60_000);
      ctx = await setupPrivateOrg();

      // Create a user that will have admin role, then lose it
      formerAdmin = await fakeUser();
      const membership = await fakeMember({
        CollectiveId: ctx.privateCollective.id,
        MemberCollectiveId: formerAdmin.CollectiveId,
        role: MemberRoles.ADMIN,
      });
      membershipId = membership.id;
    });

    it('former admin can access private collective before role removal', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: ctx.privateCollective.slug }, formerAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.account.slug).to.eq(ctx.privateCollective.slug);
    });

    it('former admin cannot access private collective after role removal', async () => {
      // Remove the membership
      await models.Member.destroy({ where: { id: membershipId } });

      // Refresh roles
      formerAdmin.rolesByCollectiveId = null;

      const result = await graphqlQueryV2(accountQuery, { slug: ctx.privateCollective.slug }, formerAdmin);
      expectForbiddenError(result);
    });
  });

  describe('Scenario 5: isPrivate inheritance', () => {
    let ctx: Awaited<ReturnType<typeof setupPrivateOrg>>;

    before(async function () {
      this.timeout(60_000);
      ctx = await setupPrivateOrg();
    });

    it('new collectives created under a private host inherit isPrivate=true', async () => {
      const newCollective = await fakeCollective({
        HostCollectiveId: ctx.privateHost.id,
        approvedAt: new Date(),
      });

      expect(newCollective.isPrivate).to.be.true;
    });

    it('collectives under a public host are not private', async () => {
      const newCollective = await fakeCollective({ HostCollectiveId: ctx.publicHost.id });
      expect(newCollective.isPrivate).to.be.false;
    });
  });

  describe('Scenario 6: members and contributors on public collectives', () => {
    let privateOrg: Collective, publicCollective: Collective, orgAdmin: User;

    before(async function () {
      this.timeout(60_000);
      await resetTestDB();

      orgAdmin = await fakeUser();
      privateOrg = await fakeOrganization({
        isPrivate: true,
        slug: 'secret-private-org-members',
        name: 'Secret Private Org',
        description: 'This description should be hidden from non-members',
        admin: orgAdmin.collective,
      });

      publicCollective = await fakeCollective({
        slug: 'public-collective-with-private-backer',
        name: 'Public Collective',
      });

      await fakeMember({
        CollectiveId: publicCollective.id,
        MemberCollectiveId: privateOrg.id,
        role: MemberRoles.BACKER,
      });

      await invalidateContributorsCache(publicCollective.id);
    });

    it('blocks direct anonymous access to the private org', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: privateOrg.slug });
      expectForbiddenError(result);
    });

    it('does not expose private org via anonymous Account.members', async () => {
      const result = await graphqlQueryV2(membersQuery, {
        slug: publicCollective.slug,
        role: ['BACKER'],
      });
      expect(result.errors).to.be.undefined;
      expect(result.data.account.members.totalCount).to.eq(0);
      expect(result.data.account.members.nodes).to.be.empty;
    });

    it('does not expose private org via anonymous Account.contributors', async () => {
      const result = await graphqlQueryV2(contributorsQuery, { slug: publicCollective.slug });
      expect(result.errors).to.be.undefined;
      const leaked = result.data.account.contributors.nodes.find(n => n.collectiveSlug === privateOrg.slug);
      expect(leaked, 'private org should not appear in contributors').to.be.undefined;
      expect(result.data.account.contributors.nodes.every(n => n.account?.slug !== privateOrg.slug)).to.be.true;
    });

    it('does not expose private admin org via anonymous Account.members', async () => {
      const adminOrg = await fakeOrganization({
        isPrivate: true,
        slug: 'secret-private-admin-org',
        name: 'Secret Private Admin Org',
      });
      const publicCollective2 = await fakeCollective({
        slug: 'public-collective-with-private-admin',
      });
      await fakeMember({
        CollectiveId: publicCollective2.id,
        MemberCollectiveId: adminOrg.id,
        role: MemberRoles.ADMIN,
      });

      const result = await graphqlQueryV2(membersQuery, {
        slug: publicCollective2.slug,
        role: ['ADMIN'],
      });
      expect(result.errors).to.be.undefined;
      expect(result.data.account.members.nodes.find(n => n.account?.slug === adminOrg.slug)).to.be.undefined;
    });

    it('allows private org admins to see their org in Account.members', async () => {
      const result = await graphqlQueryV2(membersQuery, { slug: publicCollective.slug, role: ['BACKER'] }, orgAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.account.members.totalCount).to.eq(1);
      expect(result.data.account.members.nodes[0].account.slug).to.eq(privateOrg.slug);
      expect(result.data.account.members.nodes[0].account.name).to.eq(privateOrg.name);
    });

    it('allows private org admins to see their org in Account.contributors', async () => {
      const result = await graphqlQueryV2(contributorsQuery, { slug: publicCollective.slug }, orgAdmin);
      expect(result.errors).to.be.undefined;
      const contributor = result.data.account.contributors.nodes.find(n => n.account?.slug === privateOrg.slug);
      expect(contributor, 'private org admin should see their org in contributors').to.exist;
      expect(contributor.account.name).to.eq(privateOrg.name);
      expect(contributor.collectiveSlug).to.eq(privateOrg.slug);
    });
  });

  describe('Scenario 7: teammates with a private profile', () => {
    let hostAdmin: User,
      otherHostAdmin: User,
      collectiveAdmin: User,
      otherCollectiveAdmin: User,
      siblingAdmin: User,
      projectAdmin: User,
      randomUser: User;
    let privateHost, privateCollective, privateProject, expense;

    const getMemberSlugs = result => result.data.account.members.nodes.map(node => node.account?.slug ?? null);

    before(async function () {
      this.timeout(60_000);
      await resetTestDB();

      // People invited to a private account get a private profile
      const fakeUserWithPrivateProfile = () => fakeUser({}, { isPrivate: true });
      hostAdmin = await fakeUserWithPrivateProfile();
      otherHostAdmin = await fakeUserWithPrivateProfile();
      collectiveAdmin = await fakeUserWithPrivateProfile();
      otherCollectiveAdmin = await fakeUserWithPrivateProfile();
      siblingAdmin = await fakeUserWithPrivateProfile();
      projectAdmin = await fakeUserWithPrivateProfile();
      randomUser = await fakeUser();

      privateHost = await fakeActiveHost({ isPrivate: true });
      privateCollective = await fakeCollective({
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        approvedAt: new Date(),
      });
      const siblingCollective = await fakeCollective({
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        approvedAt: new Date(),
      });

      privateProject = await fakeCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: privateCollective.id,
        HostCollectiveId: privateHost.id,
        isPrivate: true,
        approvedAt: new Date(),
      });

      const memberships: Array<[{ id: number }, User]> = [
        [privateHost, hostAdmin],
        [privateHost, otherHostAdmin],
        [privateCollective, collectiveAdmin],
        [privateCollective, otherCollectiveAdmin],
        [siblingCollective, siblingAdmin],
        [privateProject, projectAdmin],
      ];
      for (const [account, user] of memberships) {
        await fakeMember({ CollectiveId: account.id, MemberCollectiveId: user.CollectiveId, role: MemberRoles.ADMIN });
      }

      expense = await fakeExpense({
        CollectiveId: privateCollective.id,
        FromCollectiveId: otherCollectiveAdmin.CollectiveId,
        UserId: otherCollectiveAdmin.id,
        status: 'PENDING',
      });
    });

    it('admins of a private collective see their teammates in its members', async () => {
      const result = await graphqlQueryV2(membersQuery, { slug: privateCollective.slug }, collectiveAdmin);
      expect(result.errors).to.be.undefined;
      expect(getMemberSlugs(result)).to.include.members([
        collectiveAdmin.collective.slug,
        otherCollectiveAdmin.collective.slug,
      ]);
    });

    it('admins of a private host see the other admins in its members', async () => {
      const result = await graphqlQueryV2(membersQuery, { slug: privateHost.slug, role: ['ADMIN'] }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.account.members.totalCount).to.eq(2);
      expect(getMemberSlugs(result)).to.have.members([hostAdmin.collective.slug, otherHostAdmin.collective.slug]);
    });

    it('admins of a private host see the admins of a hosted collective in its members', async () => {
      const result = await graphqlQueryV2(membersQuery, { slug: privateCollective.slug, role: ['ADMIN'] }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.account.members.totalCount).to.eq(2);
      expect(getMemberSlugs(result)).to.have.members([
        collectiveAdmin.collective.slug,
        otherCollectiveAdmin.collective.slug,
      ]);
    });

    it('admins of a private collective see their teammates in the members of its projects', async () => {
      const result = await graphqlQueryV2(membersQuery, { slug: privateProject.slug }, collectiveAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.account.members.totalCount).to.eq(3);
      expect(getMemberSlugs(result)).to.have.members([
        collectiveAdmin.collective.slug,
        otherCollectiveAdmin.collective.slug,
        projectAdmin.collective.slug,
      ]);
    });

    it('teammates are also listed when the members are ordered by total contributed', async () => {
      const result = await graphqlQueryV2(
        membersQuery,
        { slug: privateCollective.slug, orderByTotalContributed: 'DESC' },
        collectiveAdmin,
      );
      expect(result.errors).to.be.undefined;
      expect(result.data.account.members.totalCount).to.eq(2);
      expect(getMemberSlugs(result)).to.have.members([
        collectiveAdmin.collective.slug,
        otherCollectiveAdmin.collective.slug,
      ]);
    });

    it('admins of a project do not see the admins of its parent in its members', async () => {
      const result = await graphqlQueryV2(membersQuery, { slug: privateProject.slug }, projectAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.account.members.totalCount).to.eq(1);
      expect(getMemberSlugs(result)).to.deep.eq([projectAdmin.collective.slug]);
    });

    it('admins of a hosted collective see the admins of the host in its members', async () => {
      for (const remoteUser of [collectiveAdmin, siblingAdmin]) {
        const result = await graphqlQueryV2(membersQuery, { slug: privateHost.slug, role: ['ADMIN'] }, remoteUser);
        expect(result.errors).to.be.undefined;
        expect(result.data.account.members.totalCount).to.eq(2);
        expect(getMemberSlugs(result)).to.have.members([hostAdmin.collective.slug, otherHostAdmin.collective.slug]);
      }
    });

    it('admins of a hosted collective see the host admins who comment on its expenses', async () => {
      await fakeComment({
        ExpenseId: expense.id,
        CollectiveId: privateCollective.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        CreatedByUserId: hostAdmin.id,
      });

      const result = await graphqlQueryV2(expenseCommentsQuery, { id: expense.publicId }, collectiveAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.expense.comments.nodes.map(comment => comment.fromAccount?.slug)).to.deep.eq([
        hostAdmin.collective.slug,
      ]);
    });

    it('other users cannot list the members of the private collective', async () => {
      for (const remoteUser of [siblingAdmin, randomUser, undefined]) {
        const result = await graphqlQueryV2(membersQuery, { slug: privateCollective.slug }, remoteUser);
        expectForbiddenError(result);
      }
    });

    it('admins of a private collective see the payee of an expense submitted by a teammate', async () => {
      const result = await graphqlQueryV2(expensePayeeQuery, { id: expense.publicId }, collectiveAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.expense.payee.slug).to.eq(otherCollectiveAdmin.collective.slug);
    });

    it('admins of the private host see the payee of an expense submitted by an admin of a hosted collective', async () => {
      const result = await graphqlQueryV2(expensePayeeQuery, { id: expense.publicId }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.expense.payee.slug).to.eq(otherCollectiveAdmin.collective.slug);
    });

    it('the submitter sees the payee of their own expense', async () => {
      const result = await graphqlQueryV2(expensePayeeQuery, { id: expense.publicId }, otherCollectiveAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.expense.payee.slug).to.eq(otherCollectiveAdmin.collective.slug);
    });

    it('other users cannot see the expense', async () => {
      for (const remoteUser of [siblingAdmin, randomUser, undefined]) {
        const result = await graphqlQueryV2(expensePayeeQuery, { id: expense.publicId }, remoteUser);
        expectForbiddenError(result);
      }
    });
  });

  describe('Scenario 8: payee of the expenses that people manage', () => {
    let hostAdmin: User,
      hostAccountant: User,
      collectiveAdmin: User,
      collectiveAccountant: User,
      projectAdmin: User,
      payeeCollectiveAdmin: User,
      otherCollectiveAdmin: User,
      privateIndividual: User,
      randomUser: User;
    let privateHost, hostVendor, privateCollective, privateProject, payeeCollective, payeeProject;
    let expenseFromIndividual, expenseFromCollective, expenseFromProject, projectExpense;

    before(async function () {
      this.timeout(60_000);
      await resetTestDB();

      const fakeUserWithPrivateProfile = () => fakeUser({}, { isPrivate: true });
      hostAdmin = await fakeUserWithPrivateProfile();
      hostAccountant = await fakeUserWithPrivateProfile();
      collectiveAdmin = await fakeUserWithPrivateProfile();
      collectiveAccountant = await fakeUserWithPrivateProfile();
      projectAdmin = await fakeUserWithPrivateProfile();
      payeeCollectiveAdmin = await fakeUserWithPrivateProfile();
      otherCollectiveAdmin = await fakeUserWithPrivateProfile();
      privateIndividual = await fakeUserWithPrivateProfile(); // No role on any account
      randomUser = await fakeUser();

      privateHost = await fakeActiveHost({ isPrivate: true });
      hostVendor = await fakeVendor({ ParentCollectiveId: privateHost.id, isPrivate: true });
      const fakeHostedCollective = (data = {}) =>
        fakeCollective({ HostCollectiveId: privateHost.id, isPrivate: true, approvedAt: new Date(), ...data });
      privateCollective = await fakeHostedCollective();
      payeeCollective = await fakeHostedCollective();
      const otherCollective = await fakeHostedCollective();
      privateProject = await fakeHostedCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: privateCollective.id,
      });

      const memberships: Array<[{ id: number }, User, MemberRoles]> = [
        [privateHost, hostAdmin, MemberRoles.ADMIN],
        [privateHost, hostAccountant, MemberRoles.ACCOUNTANT],
        [privateCollective, collectiveAdmin, MemberRoles.ADMIN],
        [privateCollective, collectiveAccountant, MemberRoles.ACCOUNTANT],
        [privateProject, projectAdmin, MemberRoles.ADMIN],
        [payeeCollective, payeeCollectiveAdmin, MemberRoles.ADMIN],
        [otherCollective, otherCollectiveAdmin, MemberRoles.ADMIN],
      ];
      for (const [account, user, role] of memberships) {
        await fakeMember({ CollectiveId: account.id, MemberCollectiveId: user.CollectiveId, role });
      }

      // Some data on the collective that gets paid
      payeeProject = await fakeHostedCollective({
        type: CollectiveType.PROJECT,
        ParentCollectiveId: payeeCollective.id,
        data: { duplicatedFromCollectiveId: payeeCollective.id, duplicatedToCollectiveIds: [payeeCollective.id] },
      });
      await fakeTier({ CollectiveId: payeeCollective.id });
      await fakeExpense({ CollectiveId: payeeCollective.id, tags: ['internal'], status: 'PENDING' });
      await fakeConversation({ CollectiveId: payeeCollective.id, tags: ['internal'] });
      await fakeUpdate({ CollectiveId: payeeCollective.id, publishedAt: new Date() });
      await fakeMember({
        CollectiveId: payeeCollective.id,
        MemberCollectiveId: (await fakeUser()).CollectiveId,
        role: MemberRoles.BACKER,
      });

      expenseFromIndividual = await fakeExpense({
        CollectiveId: privateCollective.id,
        FromCollectiveId: privateIndividual.CollectiveId,
        UserId: privateIndividual.id,
        status: 'PENDING',
      });
      expenseFromCollective = await fakeExpense({
        CollectiveId: privateCollective.id,
        FromCollectiveId: payeeCollective.id,
        UserId: payeeCollectiveAdmin.id,
        status: 'PENDING',
      });
      expenseFromProject = await fakeExpense({
        CollectiveId: privateCollective.id,
        FromCollectiveId: payeeProject.id,
        UserId: payeeCollectiveAdmin.id,
        status: 'PENDING',
      });
      projectExpense = await fakeExpense({
        CollectiveId: privateProject.id,
        FromCollectiveId: privateIndividual.CollectiveId,
        UserId: privateIndividual.id,
        status: 'PENDING',
      });
    });

    it('admins and accountants of the account and of its host see who the payee is', async () => {
      for (const remoteUser of [collectiveAdmin, collectiveAccountant, hostAdmin, hostAccountant]) {
        const result = await graphqlQueryV2(expensePayeeQuery, { id: expenseFromIndividual.publicId }, remoteUser);
        expect(result.errors).to.be.undefined;
        expect(result.data.expense.payee.slug).to.eq(privateIndividual.collective.slug);

        const otherResult = await graphqlQueryV2(expensePayeeQuery, { id: expenseFromCollective.publicId }, remoteUser);
        expect(otherResult.errors).to.be.undefined;
        expect(otherResult.data.expense.payee.slug).to.eq(payeeCollective.slug);
      }
    });

    it('admins of the parent see who the payee of an expense of the project is', async () => {
      for (const remoteUser of [collectiveAdmin, collectiveAccountant, projectAdmin]) {
        const result = await graphqlQueryV2(expensePayeeQuery, { id: projectExpense.publicId }, remoteUser);
        expect(result.errors).to.be.undefined;
        expect(result.data.expense.payee.slug).to.eq(privateIndividual.collective.slug);
      }
    });

    it('the payees are returned in the list of expenses of the account', async () => {
      for (const remoteUser of [collectiveAdmin, collectiveAccountant, hostAdmin, hostAccountant]) {
        const result = await graphqlQueryV2(expensesWithPayeeQuery, { slug: privateCollective.slug }, remoteUser);
        expect(result.errors).to.be.undefined;
        expect(result.data.expenses.nodes.map(node => node.payee.slug)).to.deep.eq([
          privateIndividual.collective.slug,
          payeeCollective.slug,
          payeeProject.slug,
        ]);
      }
    });

    it('other users cannot see the expenses', async () => {
      for (const remoteUser of [otherCollectiveAdmin, randomUser, undefined]) {
        for (const expense of [expenseFromIndividual, expenseFromCollective, expenseFromProject, projectExpense]) {
          const result = await graphqlQueryV2(expensePayeeQuery, { id: expense.publicId }, remoteUser);
          expectForbiddenError(result);
        }
      }

      // The admins of the project do not manage the expenses of its parent
      const result = await graphqlQueryV2(expensePayeeQuery, { id: expenseFromIndividual.publicId }, projectAdmin);
      expectForbiddenError(result);
    });

    it('the data of the payee account stays with the people who can see this account', async () => {
      for (const remoteUser of [collectiveAdmin, collectiveAccountant]) {
        const result = await graphqlQueryV2(expensePayeeDataQuery, { id: expenseFromCollective.publicId }, remoteUser);
        expect(result.errors).to.be.undefined;
        expect(result.data.expense.payee).to.deep.eq({
          slug: payeeCollective.slug,
          name: payeeCollective.name,
          stats: null,
          memberOf: { totalCount: 0 },
          childrenAccounts: { totalCount: 0 },
          expensesTags: [],
          conversationsTags: [],
          conversations: { totalCount: 0 },
          updates: { totalCount: 0 },
          transactionReports: null,
          summary: null,
          totalFinancialContributors: 0,
          tiers: { totalCount: 0 },
          contributors: { totalCount: 0 },
          activeContributors: { totalCount: 0 },
        });

        const membersResult = await graphqlQueryV2(
          expensePayeeMembersQuery,
          { id: expenseFromCollective.publicId },
          remoteUser,
        );
        expectForbiddenError(membersResult);
      }
    });

    it('the accounts linked to the payee are returned to the people who can see them', async () => {
      for (const remoteUser of [collectiveAdmin, collectiveAccountant]) {
        const result = await graphqlQueryV2(expensePayeeParentQuery, { id: expenseFromProject.publicId }, remoteUser);
        expect(result.errors).to.be.undefined;
        expect(result.data.expense.payee).to.deep.eq({
          slug: payeeProject.slug,
          parentAccount: null,
          parent: null,
          duplicatedFromAccount: null,
          duplicatedAccounts: { totalCount: 0 },
        });
      }

      for (const remoteUser of [hostAdmin, hostAccountant]) {
        const result = await graphqlQueryV2(expensePayeeParentQuery, { id: expenseFromProject.publicId }, remoteUser);
        expect(result.errors).to.be.undefined;
        expect(result.data.expense.payee).to.deep.eq({
          slug: payeeProject.slug,
          parentAccount: { slug: payeeCollective.slug },
          parent: { slug: payeeCollective.slug },
          duplicatedFromAccount: { slug: payeeCollective.slug },
          duplicatedAccounts: { totalCount: 1 },
        });
      }
    });

    it('the admins of a project still get its parent', async () => {
      const result = await graphqlQueryV2(expensePayeeParentQuery, { id: projectExpense.publicId }, projectAdmin);
      expect(result.errors).to.be.undefined;

      const projectQuery = gql`
        query Project($slug: String!) {
          account(slug: $slug) {
            slug
            ... on AccountWithParent {
              parent {
                slug
              }
            }
          }
        }
      `;
      const projectResult = await graphqlQueryV2(projectQuery, { slug: privateProject.slug }, projectAdmin);
      expect(projectResult.errors).to.be.undefined;
      expect(projectResult.data.account.parent.slug).to.eq(privateCollective.slug);
    });

    it('the children of a private account are listed to the people who manage it', async () => {
      const childrenQuery = gql`
        query Children($slug: String!, $accountType: [AccountType]) {
          account(slug: $slug) {
            slug
            childrenAccounts(accountType: $accountType) {
              totalCount
              nodes {
                slug
              }
            }
          }
        }
      `;

      // Admins of a hosted collective can see their fiscal host, not its vendors
      const hostResult = await graphqlQueryV2(
        childrenQuery,
        { slug: privateHost.slug, accountType: ['VENDOR'] },
        collectiveAdmin,
      );
      expect(hostResult.errors).to.be.undefined;
      expect(hostResult.data.account.childrenAccounts).to.deep.eq({ totalCount: 0, nodes: [] });

      for (const remoteUser of [hostAdmin, hostAccountant]) {
        const result = await graphqlQueryV2(
          childrenQuery,
          { slug: privateHost.slug, accountType: ['VENDOR'] },
          remoteUser,
        );
        expect(result.errors).to.be.undefined;
        expect(result.data.account.childrenAccounts).to.deep.eq({ totalCount: 1, nodes: [{ slug: hostVendor.slug }] });
      }

      for (const remoteUser of [collectiveAdmin, collectiveAccountant, hostAdmin, hostAccountant]) {
        const result = await graphqlQueryV2(childrenQuery, { slug: privateCollective.slug }, remoteUser);
        expect(result.errors).to.be.undefined;
        expect(result.data.account.childrenAccounts).to.deep.eq({
          totalCount: 1,
          nodes: [{ slug: privateProject.slug }],
        });
      }
    });

    it('the people who can see the payee account get its data', async () => {
      for (const remoteUser of [hostAdmin, hostAccountant]) {
        const result = await graphqlQueryV2(expensePayeeDataQuery, { id: expenseFromCollective.publicId }, remoteUser);
        expect(result.errors).to.be.undefined;
        const payee = result.data.expense.payee;
        expect(payee.stats.id).to.be.a('string');
        expect(payee.childrenAccounts.totalCount).to.eq(1);
        expect(payee.expensesTags).to.deep.eq([{ tag: 'internal' }]);
        expect(payee.conversationsTags).to.deep.eq([{ tag: 'internal' }]);
        expect(payee.conversations.totalCount).to.eq(1);
        expect(payee.updates.totalCount).to.eq(1);
        expect(payee.transactionReports.timeUnit).to.eq('MONTH');
        expect(payee.summary.expenseCount).to.be.a('number');
        expect(payee.tiers.totalCount).to.eq(1);
        expect(payee.totalFinancialContributors).to.eq(1);

        const membersResult = await graphqlQueryV2(
          expensePayeeMembersQuery,
          { id: expenseFromCollective.publicId },
          remoteUser,
        );
        expect(membersResult.errors).to.be.undefined;
        expect(membersResult.data.expense.payee.members.totalCount).to.be.greaterThan(0);
      }
    });
  });
});
