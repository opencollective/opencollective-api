import { expect } from 'chai';
import { default as gql, default as gqlV1 } from 'fake-tag';
import moment from 'moment';
import { generateSecret, generateSync } from 'otplib';
import { createSandbox, SinonSandbox, SinonSpy } from 'sinon';

import { activities, expenseStatus, roles } from '../../../../../server/constants';
import OrderStatuses from '../../../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../../../server/constants/paymentMethods';
import PlatformConstants from '../../../../../server/constants/platform';
import POLICIES from '../../../../../server/constants/policies';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import VirtualCardProviders from '../../../../../server/constants/virtual-card-providers';
import { GraphQLProcessHostApplicationAction } from '../../../../../server/graphql/v2/enum';
import { idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import emailLib from '../../../../../server/lib/email';
import { crypto } from '../../../../../server/lib/encryption';
import {
  TwoFactorAuthenticationHeader,
  TwoFactorMethod,
} from '../../../../../server/lib/two-factor-authentication/lib';
import models, { Collective, Tier, User, UserTwoFactorMethod } from '../../../../../server/models';
import { HostApplicationStatus } from '../../../../../server/models/HostApplication';
import { VirtualCardStatus } from '../../../../../server/models/VirtualCard';
import * as stripeVirtualCardService from '../../../../../server/paymentProviders/stripe/virtual-cards';
import { randEmail } from '../../../../stores';
import {
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeEvent,
  fakeExpense,
  fakeHost,
  fakeHostApplication,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakeProject,
  fakeTier,
  fakeTransaction,
  fakeUser,
  fakeVendor,
  fakeVirtualCard,
} from '../../../../test-helpers/fake-data';
import {
  getOrCreatePlatformAccount,
  graphqlQuery,
  graphqlQueryV2,
  resetTestDB,
  waitForCondition,
} from '../../../../utils';

const APPLY_TO_HOST_MUTATION = gql`
  mutation ApplyToHost(
    $collective: AccountReferenceInput!
    $host: AccountReferenceInput!
    $message: String
    $applicationData: JSON
    $inviteMembers: [InviteMemberInput]
  ) {
    applyToHost(
      collective: $collective
      host: $host
      message: $message
      applicationData: $applicationData
      inviteMembers: $inviteMembers
    ) {
      id
      isActive
      currency
      ... on AccountWithHost {
        isApproved
        host {
          id
          slug
        }
      }
    }
  }
`;

const PROCESS_HOST_APPLICATION_MUTATION = gql`
  mutation ProcessHostApplication(
    $host: AccountReferenceInput!
    $account: AccountReferenceInput!
    $action: ProcessHostApplicationAction!
    $message: String
  ) {
    processHostApplication(host: $host, account: $account, action: $action, message: $message) {
      account {
        id
        isActive
        currency
        ... on AccountWithHost {
          approvedAt
          host {
            id
            slug
          }
        }
        childrenAccounts {
          nodes {
            id
            currency
            ... on AccountWithHost {
              approvedAt
              host {
                id
                slug
              }
            }
          }
        }
      }
      conversation {
        id
        slug
      }
    }
  }
`;

const PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION = gql`
  mutation ProcessHostApplicationByApplication(
    $hostApplication: HostApplicationReferenceInput!
    $action: ProcessHostApplicationAction!
    $message: String
  ) {
    processHostApplication(hostApplication: $hostApplication, action: $action, message: $message) {
      account {
        id
        ... on AccountWithHost {
          approvedAt
          host {
            id
            slug
          }
        }
      }
    }
  }
`;

const EDIT_COLLECTIVE_V1_MUTATION = gqlV1 /* GraphQL */ `
  mutation EditCollective($collective: CollectiveInputType!) {
    editCollective(collective: $collective) {
      id
    }
  }
`;

const REMOVE_HOST_MUTATION = gql`
  mutation UnhostAccount(
    $account: AccountReferenceInput!
    $message: String
    $messageForContributors: String
    $pauseContributions: Boolean
  ) {
    removeHost(
      account: $account
      message: $message
      messageForContributors: $messageForContributors
      pauseContributions: $pauseContributions
    ) {
      id
      slug
      name
      ... on AccountWithHost {
        host {
          id
        }
      }
    }
  }
`;

describe('server/graphql/v2/mutation/HostApplicationMutations', () => {
  let rootUser: User, hostOSC: Collective, hostAdminOSC: User, platform: Collective | null;

  before(async () => {
    await resetTestDB();
    platform = await getOrCreatePlatformAccount();
    hostAdminOSC = await fakeUser();
    hostOSC = await fakeActiveHost({
      admin: hostAdminOSC,
      name: 'Open Source Collective',
      slug: 'opensource',
      id: PlatformConstants.FiscalHostOSCCollectiveId,
      plan: 'start-plan-2021',
      settings: { apply: true },
      hasHosting: true,
    });
  });

  before(async () => {
    rootUser = await fakeUser({ data: { isRoot: true } });
    await fakeMember({ MemberCollectiveId: rootUser.CollectiveId, CollectiveId: platform!.id, role: roles.ADMIN });
  });

  describe('processHostApplication', () => {
    let host: Collective,
      collective: Collective,
      hostAdmin: User,
      application,
      collectiveAdmin: User,
      sandbox: SinonSandbox,
      children,
      sendEmailSpy: SinonSpy,
      tiersInDifferentCurrency: [Tier, ...Tier[]];
    const callProcessAction = (params, loggedInUser = null) => {
      return graphqlQueryV2(
        PROCESS_HOST_APPLICATION_MUTATION,
        {
          host: { slug: host.slug },
          account: { slug: collective.slug },
          ...params,
        },
        loggedInUser,
      );
    };

    before(async () => {
      sandbox = createSandbox();
      sendEmailSpy = sandbox.spy(emailLib, 'sendMessage');
      hostAdmin = await fakeUser();
      collectiveAdmin = await fakeUser();
      host = await fakeActiveHost({
        plan: 'start-plan-2021',
        admin: hostAdmin,
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
      });
      collective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        isActive: false,
        approvedAt: null,
        currency: 'VUV',
      });
      children = await Promise.all([
        fakeProject({ ParentCollectiveId: collective.id, currency: 'VUV' }),
        fakeEvent({ ParentCollectiveId: collective.id, currency: 'VUV' }),
      ]);
      application = await fakeHostApplication({
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        status: HostApplicationStatus.PENDING,
      });
      tiersInDifferentCurrency = await Promise.all([
        fakeTier({ CollectiveId: collective.id, currency: 'VUV' }),
        ...children.map(child => fakeTier({ CollectiveId: child.id, currency: 'VUV' })),
      ]);
    });

    after(() => {
      sandbox.restore();
    });

    afterEach(async () => {
      sendEmailSpy.resetHistory();
      await collective.reload(); // Load new values that may have changed during the test
      await application.reload(); // Load new values that may have changed during the test
    });

    describe('when the host is blocked for unpaid platform billing', () => {
      let blockedHost: Collective, blockedHostAdmin: User, blockedCollective: Collective;

      before(async () => {
        blockedHostAdmin = await fakeUser();
        blockedHost = await fakeActiveHost({
          admin: blockedHostAdmin,
          hasHosting: true,
          settings: { apply: true },
          data: { isBlockedForUnpaidPlatformBilling: true },
        });
        blockedCollective = await fakeCollective({
          HostCollectiveId: blockedHost.id,
          isActive: false,
          approvedAt: null,
        });
        await fakeHostApplication({
          CollectiveId: blockedCollective.id,
          HostCollectiveId: blockedHost.id,
          status: HostApplicationStatus.PENDING,
        });
      });

      ['APPROVE', 'REJECT'].forEach(action => {
        it(`rejects ${action} with a error`, async () => {
          const result = await graphqlQueryV2(
            PROCESS_HOST_APPLICATION_MUTATION,
            { host: { slug: blockedHost.slug }, account: { slug: blockedCollective.slug }, action },
            blockedHostAdmin,
          );
          expect(result.errors).to.exist;
        });
      });
    });

    describe('for all actions', () => {
      it('user must be logged in as a host admin', async () => {
        const randomUser = await fakeUser();
        const unauthorizedUsers = [null, randomUser, collectiveAdmin];

        const actionsDetails = GraphQLProcessHostApplicationAction['_values'];
        for (const actionDetails of actionsDetails) {
          const action = actionDetails.value;
          for (const unauthorizedUser of unauthorizedUsers) {
            const result = await callProcessAction({ action }, unauthorizedUser);
            expect(result.errors).to.exist;
            expect(result.errors![0]).to.exist;
            if (unauthorizedUser) {
              expect(result.errors![0].extensions.code).to.equal('Forbidden');
            } else {
              expect(result.errors![0].extensions.code).to.equal('Unauthorized');
            }
          }
        }
      });

      it('there must be an active application', async () => {
        // Initialize the collective to not have an active application
        await collective.update({ isActive: false, approvedAt: new Date(), HostCollectiveId: null });

        const actionsDetails = GraphQLProcessHostApplicationAction['_values'];
        for (const actionDetails of actionsDetails) {
          const action = actionDetails.value;
          const result = await callProcessAction({ action }, hostAdmin);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(`No application found for ${collective.slug} in ${host.slug}`);
        }
      });

      it('does not name a private account that the host admin cannot see', async () => {
        const privateOrganization = await fakeOrganization({ isPrivate: true });
        const result = await callProcessAction(
          { account: { legacyId: privateOrganization.id }, action: 'APPROVE' },
          hostAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq('This account is private. You must be a member to view it.');
      });

      it('goes on with the usual checks for a private account that the host admin can see', async () => {
        const privateHostAdmin = await fakeUser();
        const privateHost = await fakeActiveHost({ admin: privateHostAdmin, hasHosting: true, isPrivate: true });
        const privateCollective = await fakeCollective({
          HostCollectiveId: privateHost.id,
          isPrivate: true,
          isActive: false,
          approvedAt: null,
        });
        const result = await graphqlQueryV2(
          PROCESS_HOST_APPLICATION_MUTATION,
          { host: { slug: privateHost.slug }, account: { legacyId: privateCollective.id }, action: 'APPROVE' },
          privateHostAdmin,
        );

        // Private hosts do not receive applications
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq('This feature is not supported for your account');
      });

      it('cannot process application for already approved collective via hostApplication reference', async () => {
        const isolatedHostAdmin = await fakeUser();
        const isolatedCollectiveAdmin = await fakeUser();
        const isolatedHost = await fakeActiveHost({
          plan: 'start-plan-2021',
          admin: isolatedHostAdmin,
          currency: 'USD',
          hasHosting: true,
          settings: { apply: true },
        });
        const isolatedCollective = await fakeCollective({
          HostCollectiveId: isolatedHost.id,
          admin: isolatedCollectiveAdmin,
          isActive: true,
          approvedAt: new Date(),
        });
        const inconsistentPendingApplication = await fakeHostApplication({
          CollectiveId: isolatedCollective.id,
          HostCollectiveId: isolatedHost.id,
          status: HostApplicationStatus.PENDING,
        });

        const actionsDetails = GraphQLProcessHostApplicationAction['_values'];
        for (const actionDetails of actionsDetails) {
          const action = actionDetails.value;
          const result = await graphqlQueryV2(
            PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION,
            {
              hostApplication: {
                id: idEncode(inconsistentPendingApplication.id, IDENTIFIER_TYPES.HOST_APPLICATION),
              },
              action,
              message:
                action === 'REJECT' || action === 'SEND_PRIVATE_MESSAGE' || action === 'SEND_PUBLIC_MESSAGE'
                  ? 'test message required for reject / messaging actions'
                  : undefined,
            },
            isolatedHostAdmin,
          );
          expect(result.errors, `expected rejection for action ${action}`).to.exist;
          expect(result.errors![0].message).to.eq('This collective application has already been approved');
        }
      });

      it('returns NotFound when the hostApplication reference does not exist', async () => {
        const result = await graphqlQueryV2(
          PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION,
          {
            hostApplication: { id: idEncode(987654, IDENTIFIER_TYPES.HOST_APPLICATION) },
            action: 'REJECT',
            message: 'test message',
          },
          hostAdmin,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.eq('NotFound');
      });

      it('application must not be already approved', async () => {
        // Initialize the collective as "APPROVED"
        await collective.update({ isActive: true, approvedAt: new Date(), HostCollectiveId: host.id });
        await application.update({ status: 'APPROVED' });

        const actionsDetails = GraphQLProcessHostApplicationAction['_values'];
        for (const actionDetails of actionsDetails) {
          const action = actionDetails.value;
          const result = await callProcessAction({ action }, hostAdmin);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq('This collective application has already been approved');
        }
      });
    });

    describe('APPROVE', () => {
      it('approves a host application', async () => {
        const hostReplyToEmail = 'host-reply@example.com';
        await host.update({ data: { ...host.data, replyToEmail: hostReplyToEmail } });

        // Initialize the collective as "PENDING"
        await collective.update({ isActive: false, approvedAt: null, HostCollectiveId: host.id });
        await application.update({ status: 'PENDING' });

        // Call mutation
        const result = await callProcessAction({ action: 'APPROVE' }, hostAdmin);
        expect(result.errors).to.not.exist;

        // Check that the collective & its children are now active
        const resultData = result.data.processHostApplication;
        expect(resultData.account.isActive).to.be.true;
        expect(resultData.account.currency).to.eq(host.currency); // Updated to host's currency
        expect(resultData.account.host.slug).to.eq(host.slug);
        expect(resultData.account.childrenAccounts.nodes).to.have.length(children.length);
        for (const child of resultData.account.childrenAccounts.nodes) {
          expect(child.host.slug).to.eq(host.slug);
          expect(child.currency).to.eq(host.currency);
        }

        // Ensure all tiers are converted to the host's currency
        for (const tier of tiersInDifferentCurrency) {
          await tier.reload();
          expect(tier.currency).to.eq(host.currency);
        }

        // Ensure application gets updated
        await application.reload();
        expect(application.status).to.eq('APPROVED');

        // Test email
        await waitForCondition(() => sendEmailSpy.callCount === 1);
        expect(sendEmailSpy.callCount).to.eq(1);
        const [emailTo, subject, body, emailOptions] = sendEmailSpy.getCall(0).args;
        expect(emailTo).to.eq(collectiveAdmin.email);
        expect(subject).to.eq('🎉 Your Collective has been approved!');
        expect(body).to.include(`Hey ${collective.name}`);
        expect(body).to.include(`the money will be held by ${host.name}`);
        expect(emailOptions.replyTo).to.eq(hostReplyToEmail);
      });

      it('does not un-archive archived child projects/events when approving', async () => {
        // Create isolated host, collective and application for this test
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({
          HostCollectiveId: host.id,
          admin: collectiveAdmin,
          isActive: false,
          approvedAt: null,
        });
        const application = await fakeHostApplication({
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          status: HostApplicationStatus.PENDING,
        });

        // Create an archived project, an archived event, and a non-archived project as children
        const archivedProject = await fakeProject({
          ParentCollectiveId: collective.id,
          HostCollectiveId: host.id,
          isActive: false,
          deactivatedAt: new Date(),
        });
        const archivedEvent = await fakeEvent({
          ParentCollectiveId: collective.id,
          HostCollectiveId: host.id,
          isActive: false,
          deactivatedAt: new Date(),
        });
        const activeProject = await fakeProject({
          ParentCollectiveId: collective.id,
          HostCollectiveId: host.id,
          isActive: false,
          approvedAt: null,
          deactivatedAt: null,
        });

        // Verify pre-conditions
        expect(Boolean(archivedProject.deactivatedAt && !archivedProject.isActive)).to.be.true;
        expect(Boolean(archivedEvent.deactivatedAt && !archivedEvent.isActive)).to.be.true;
        expect(activeProject.deactivatedAt).to.be.null;

        // Approve the application
        const result = await graphqlQueryV2(
          PROCESS_HOST_APPLICATION_MUTATION,
          { host: { slug: host.slug }, account: { slug: collective.slug }, action: 'APPROVE' },
          hostAdmin,
        );
        expect(result.errors).to.not.exist;

        await Promise.all([
          archivedProject.reload(),
          archivedEvent.reload(),
          activeProject.reload(),
          application.reload(),
        ]);

        // The non-archived project should be approved and active
        expect(activeProject.HostCollectiveId).to.equal(host.id);
        expect(activeProject.isActive).to.be.true;
        expect(activeProject.approvedAt).to.not.be.null;
        expect(activeProject.deactivatedAt).to.be.null;

        // The archived children should have their host preserved but remain archived
        expect(archivedProject.HostCollectiveId).to.equal(host.id);
        expect(archivedProject.isActive).to.be.false;
        expect(archivedProject.deactivatedAt).to.not.be.null;
        expect(Boolean(archivedProject.deactivatedAt && !archivedProject.isActive)).to.be.true;

        expect(archivedEvent.HostCollectiveId).to.equal(host.id);
        expect(archivedEvent.isActive).to.be.false;
        expect(archivedEvent.deactivatedAt).to.not.be.null;
        expect(Boolean(archivedEvent.deactivatedAt && !archivedEvent.isActive)).to.be.true;

        expect(application.status).to.eq('APPROVED');

        // Drain the async approval email fired by approveApplication before afterEach resets the shared spy
        await waitForCondition(() => sendEmailSpy.callCount === 1);
      });

      it('sends a special template for OSC', async () => {
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({
          admin: collectiveAdmin,
          HostCollectiveId: hostOSC.id,
          isActive: false,
          approvedAt: null,
        });
        await fakeHostApplication({
          CollectiveId: collective.id,
          HostCollectiveId: hostOSC.id,
          status: HostApplicationStatus.PENDING,
        });
        const result = await graphqlQueryV2(
          PROCESS_HOST_APPLICATION_MUTATION,
          { host: { slug: hostOSC.slug }, account: { slug: collective.slug }, action: 'APPROVE' },
          hostAdminOSC,
        );
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await waitForCondition(() => sendEmailSpy.callCount === 1);
        const [to, subject, body] = sendEmailSpy.firstCall.args;
        expect(to).to.eq(collectiveAdmin.email);
        expect(subject).to.eq('Getting started with Open Source Collective');
        expect(body).to.include(`Hey ${collective.name} 👋`);
        expect(body).to.include(`Thanks for joining Open Source Collective`);
      });

      it('clears host-only policies set before the approval and keeps the other policies and data', async () => {
        const otherPolicy = {
          enabled: true,
          amountInCents: 0,
          appliesToHostedCollectives: false,
          appliesToSingleAdminCollectives: false,
        };
        const collective = await fakeCollective({
          HostCollectiveId: host.id,
          admin: await fakeUser(),
          isActive: false,
          approvedAt: null,
          data: {
            someOtherKey: 'value',
            policies: {
              [POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]: true,
              [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: otherPolicy,
            },
          },
        });
        await fakeHostApplication({
          CollectiveId: collective.id,
          HostCollectiveId: host.id,
          status: HostApplicationStatus.PENDING,
        });

        const result = await graphqlQueryV2(
          PROCESS_HOST_APPLICATION_MUTATION,
          { host: { slug: host.slug }, account: { slug: collective.slug }, action: 'APPROVE' },
          hostAdmin,
        );
        expect(result.errors).to.not.exist;

        await collective.reload();
        expect(collective.approvedAt).to.not.be.null;
        expect(collective.data.someOtherKey).to.eq('value');
        expect(collective.data.policies).to.deep.eq({
          [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: otherPolicy,
        });

        // Drain the async approval email fired by approveApplication before afterEach resets the shared spy
        await waitForCondition(() => sendEmailSpy.callCount === 1);
      });

      describe('balances and hosted accounts', () => {
        const fakePendingApplicant = async () => {
          const applicant = await fakeCollective({
            HostCollectiveId: host.id,
            admin: await fakeUser(),
            isActive: false,
            approvedAt: null,
            currency: 'USD',
          });
          const application = await fakeHostApplication({
            CollectiveId: applicant.id,
            HostCollectiveId: host.id,
            status: HostApplicationStatus.PENDING,
          });
          return { applicant, application };
        };

        const creditWithoutHost = (account: Collective, amount: number) =>
          fakeTransaction({
            CollectiveId: account.id,
            HostCollectiveId: null,
            type: 'CREDIT',
            kind: TransactionKind.EXPENSE,
            amount,
            netAmountInCollectiveCurrency: amount,
            amountInHostCurrency: amount,
          });

        const approve = (applicant: Collective) =>
          graphqlQueryV2(
            PROCESS_HOST_APPLICATION_MUTATION,
            { host: { slug: host.slug }, account: { slug: applicant.slug }, action: 'APPROVE' },
            hostAdmin,
          );

        it('cannot approve an applicant that holds a balance', async () => {
          const { applicant, application } = await fakePendingApplicant();
          await creditWithoutHost(applicant, 10000);

          const result = await approve(applicant);
          expect(result.errors).to.exist;
          expect(result.errors![0].extensions.code).to.eq('ValidationFailed');
          expect(result.errors![0].message).to.eq(
            `${applicant.name} (@${applicant.slug}) has a balance and cannot be approved`,
          );

          await Promise.all([applicant.reload(), application.reload()]);
          expect(applicant.isActive).to.be.false;
          expect(applicant.approvedAt).to.be.null;
          expect(application.status).to.eq(HostApplicationStatus.PENDING);
          expect(sendEmailSpy.callCount).to.eq(0);
        });

        for (const [type, fakeChild] of [
          ['project', fakeProject],
          ['event', fakeEvent],
        ] as const) {
          it(`cannot approve an applicant when one of its ${type}s holds a balance`, async () => {
            const { applicant, application } = await fakePendingApplicant();
            const otherChild = await fakeProject({
              ParentCollectiveId: applicant.id,
              isActive: false,
              approvedAt: null,
            });
            const child = await fakeChild({ ParentCollectiveId: applicant.id, isActive: false, approvedAt: null });
            await creditWithoutHost(child, 10000);
            expect(await applicant.getBalance()).to.eq(0);

            const result = await approve(applicant);
            expect(result.errors).to.exist;
            expect(result.errors![0].extensions.code).to.eq('ValidationFailed');
            expect(result.errors![0].message).to.eq(
              `${child.name} (@${child.slug}) has a balance and cannot be approved`,
            );

            await Promise.all([applicant, application, child, otherChild].map(entity => entity.reload()));
            expect(application.status).to.eq(HostApplicationStatus.PENDING);
            for (const account of [applicant, child, otherChild]) {
              expect(account.isActive).to.be.false;
              expect(account.approvedAt).to.be.null;
            }
          });
        }

        it('cannot approve an applicant while a payout to one of its projects is in progress', async () => {
          const { applicant } = await fakePendingApplicant();
          const project = await fakeProject({ ParentCollectiveId: applicant.id, isActive: false, approvedAt: null });
          await fakeExpense({ FromCollectiveId: project.id, status: expenseStatus.PROCESSING });

          const result = await approve(applicant);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(
            `${project.name} (@${project.slug}) has incoming payments in progress`,
          );
          await applicant.reload();
          expect(applicant.approvedAt).to.be.null;
        });

        it('cannot approve an applicant that was approved by another host in the meantime', async () => {
          const { applicant } = await fakePendingApplicant();
          const otherHost = await fakeActiveHost();
          const countInvitations = sandbox.stub(models.MemberInvitation, 'count').callsFake(async () => {
            const values = { HostCollectiveId: otherHost.id, isActive: true, approvedAt: new Date() };
            await models.Collective.update(values, { where: { id: applicant.id } });
            return 0;
          });

          const result = await approve(applicant);
          countInvitations.restore();
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq('This collective application has already been approved');
          await applicant.reload();
          expect(applicant.HostCollectiveId).to.eq(otherHost.id);
        });

        it('cannot approve an applicant that withdrew its application in the meantime', async () => {
          const { applicant, application } = await fakePendingApplicant();
          const countInvitations = sandbox.stub(models.MemberInvitation, 'count').callsFake(async () => {
            const account = await models.Collective.findByPk(applicant.id);
            await account!.changeHost(null);
            return 0;
          });

          const result = await approve(applicant);
          countInvitations.restore();
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq('This application has changed in the meantime, please try again');
          await Promise.all([applicant.reload(), application.reload()]);
          expect(applicant).to.include({ HostCollectiveId: null, isActive: false, approvedAt: null });
          expect(application.status).to.eq(HostApplicationStatus.EXPIRED);
        });

        it('cannot approve an applicant that hosts other accounts', async () => {
          const { applicant } = await fakePendingApplicant();
          await fakeCollective({ HostCollectiveId: applicant.id });

          const result = await approve(applicant);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.eq(`${applicant.name} (@${applicant.slug}) still hosts other accounts`);
          await applicant.reload();
          expect(applicant.approvedAt).to.be.null;
        });

        it('does not host the vendors of the applicant', async () => {
          const { applicant } = await fakePendingApplicant();
          const vendorValues = { ParentCollectiveId: applicant.id, HostCollectiveId: null, isActive: false };
          const vendors = [
            await fakeVendor(vendorValues),
            await fakeVendor({ ...vendorValues, deactivatedAt: new Date() }),
          ];

          const result = await approve(applicant);
          expect(result.errors).to.not.exist;
          for (const vendor of vendors) {
            await vendor.reload();
            expect(vendor).to.include({ HostCollectiveId: null, isActive: false, approvedAt: null });
          }

          // Drain the async approval email fired by approveApplication before afterEach resets the shared spy
          await waitForCondition(() => sendEmailSpy.callCount === 1);
        });

        it('approves an applicant whose transactions net to zero', async () => {
          const { applicant, application } = await fakePendingApplicant();
          const project = await fakeProject({ ParentCollectiveId: applicant.id, isActive: false, approvedAt: null });
          for (const account of [applicant, project]) {
            await creditWithoutHost(account, 5000);
            await fakeTransaction({ CollectiveId: account.id, HostCollectiveId: null, amount: -5000 });
          }
          expect(await applicant.getBalance()).to.eq(0);

          const result = await approve(applicant);
          expect(result.errors).to.not.exist;

          await Promise.all([applicant.reload(), application.reload(), project.reload()]);
          expect(applicant.isActive).to.be.true;
          expect(applicant.approvedAt).to.not.be.null;
          expect(project.HostCollectiveId).to.eq(host.id);
          expect(project.isActive).to.be.true;
          expect(application.status).to.eq(HostApplicationStatus.APPROVED);

          // Drain the async approval email fired by approveApplication before afterEach resets the shared spy
          await waitForCondition(() => sendEmailSpy.callCount === 1);
        });

        it('approves an applicant with a negative balance', async () => {
          const { applicant, application } = await fakePendingApplicant();
          const project = await fakeProject({ ParentCollectiveId: applicant.id, isActive: false, approvedAt: null });
          await fakeTransaction({ CollectiveId: applicant.id, HostCollectiveId: null, amount: -5000 });
          await fakeTransaction({ CollectiveId: project.id, HostCollectiveId: null, amount: -2000 });
          expect(await applicant.getBalance()).to.eq(-5000);

          const result = await approve(applicant);
          expect(result.errors).to.not.exist;

          await Promise.all([applicant.reload(), application.reload(), project.reload()]);
          expect(applicant.isActive).to.be.true;
          expect(applicant.HostCollectiveId).to.eq(host.id);
          expect(project.isActive).to.be.true;
          expect(application.status).to.eq(HostApplicationStatus.APPROVED);

          // Drain the async approval email fired by approveApplication before afterEach resets the shared spy
          await waitForCondition(() => sendEmailSpy.callCount === 1);
        });
      });
    });

    describe('REJECT', () => {
      it('rejects a host application', async () => {
        const hostReplyToEmail = 'host-reply@example.com';
        await host.update({ data: { ...host.data, replyToEmail: hostReplyToEmail } });

        // Initialize the collective as "PENDING"
        await collective.update({ isActive: false, approvedAt: null, HostCollectiveId: host.id });
        await application.update({ status: 'PENDING' });

        // Call mutation
        const result = await callProcessAction({ action: 'REJECT' }, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        // Check that the collective & its children are now active
        const resultData = result.data.processHostApplication;
        expect(resultData.account.isActive).to.be.false;
        expect(resultData.account.host).to.be.null;
        expect(resultData.account.childrenAccounts.nodes).to.have.length(children.length);
        for (const child of resultData.account.childrenAccounts.nodes) {
          expect(child.host).to.be.null;
        }

        // Ensure application gets updated
        await application.reload();
        expect(application.status).to.eq('REJECTED');

        // Test email
        await waitForCondition(() => sendEmailSpy.callCount === 1);
        const [emailTo, subject, body, emailOptions] = sendEmailSpy.getCall(0).args;
        expect(emailTo).to.eq(collectiveAdmin.email);
        expect(subject).to.eq(`Your application to ${host.name}`);
        expect(body).to.include(`Hello ${collective.name}`);
        expect(body).to.include(`Your application to be fiscally hosted by ${host.name} has been rejected`);
        expect(emailOptions.replyTo).to.eq(hostReplyToEmail);
      });
    });

    describe('customData', () => {
      const PROCESS_WITH_CUSTOM_DATA_MUTATION = gql`
        mutation ProcessHostApplicationWithCustomData(
          $host: AccountReferenceInput
          $account: AccountReferenceInput
          $hostApplication: HostApplicationReferenceInput
          $action: ProcessHostApplicationAction!
          $message: String
          $customData: JSON
        ) {
          processHostApplication(
            host: $host
            account: $account
            hostApplication: $hostApplication
            action: $action
            message: $message
            customData: $customData
          ) {
            hostApplication {
              id
              status
              customData
            }
          }
        }
      `;

      const createPendingApplication = async (customData = null) => {
        const pendingCollective = await fakeCollective({
          HostCollectiveId: host.id,
          admin: collectiveAdmin,
          isActive: false,
          approvedAt: null,
        });
        return fakeHostApplication({
          CollectiveId: pendingCollective.id,
          HostCollectiveId: host.id,
          status: HostApplicationStatus.PENDING,
          customData,
        });
      };

      it('merges customData into the application when approving', async () => {
        const pendingApplication = await createPendingApplication({ repositoryUrl: 'https://github.com/test/test' });
        const result = await graphqlQueryV2(
          PROCESS_WITH_CUSTOM_DATA_MUTATION,
          {
            hostApplication: { id: pendingApplication.publicId },
            action: 'APPROVE',
            customData: { reviewScore: 8, notes: '<b>Looks</b> good', checks: { kyc: true } },
          },
          hostAdmin,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.processHostApplication.hostApplication.status).to.eq('APPROVED');
        expect(result.data.processHostApplication.hostApplication.customData).to.deep.eq({
          repositoryUrl: 'https://github.com/test/test',
          reviewScore: 8,
          notes: 'Looks good', // HTML is stripped
          checks: { kyc: true },
        });

        await pendingApplication.reload();
        expect(pendingApplication.status).to.eq(HostApplicationStatus.APPROVED);
        expect(pendingApplication.customData).to.deep.eq({
          repositoryUrl: 'https://github.com/test/test',
          reviewScore: 8,
          notes: 'Looks good',
          checks: { kyc: true },
        });
      });

      it('merges customData into the application when rejecting', async () => {
        const pendingApplication = await createPendingApplication({ typeOfProject: 'CODE', reviewScore: 5 });
        const result = await graphqlQueryV2(
          PROCESS_WITH_CUSTOM_DATA_MUTATION,
          {
            hostApplication: { id: pendingApplication.publicId },
            action: 'REJECT',
            message: 'Not a fit',
            customData: { reviewScore: 2 },
          },
          hostAdmin,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await pendingApplication.reload();
        expect(pendingApplication.status).to.eq(HostApplicationStatus.REJECTED);
        expect(pendingApplication.customData).to.deep.eq({ typeOfProject: 'CODE', reviewScore: 2 });
      });

      it('requires a hostApplication reference', async () => {
        const pendingApplication = await createPendingApplication();
        const pendingCollective = (await models.Collective.findByPk(pendingApplication.CollectiveId))!;
        const result = await graphqlQueryV2(
          PROCESS_WITH_CUSTOM_DATA_MUTATION,
          {
            host: { slug: host.slug },
            account: { slug: pendingCollective.slug },
            action: 'APPROVE',
            customData: { reviewScore: 8 },
          },
          hostAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('You must provide a hostApplication reference to update customData');
        await pendingApplication.reload();
        expect(pendingApplication.status).to.eq(HostApplicationStatus.PENDING);
      });

      it('rejects invalid customData without processing the application', async () => {
        const pendingApplication = await createPendingApplication({ repositoryUrl: 'https://github.com/test/test' });
        const callWithCustomData = customData =>
          graphqlQueryV2(
            PROCESS_WITH_CUSTOM_DATA_MUTATION,
            { hostApplication: { id: pendingApplication.publicId }, action: 'APPROVE', customData },
            hostAdmin,
          );

        const notAnObject = await callWithCustomData(['a', 'b']);
        expect(notAnObject.errors![0].message).to.eq('customData must be an object');

        const protectedKey = await callWithCustomData({ validatedRepositoryInfo: { licenseSpdxId: 'MIT' } });
        expect(protectedKey.errors![0].message).to.eq(
          'customData cannot include the following keys: validatedRepositoryInfo',
        );

        const tooLarge = await callWithCustomData({ notes: 'x'.repeat(60e3) });
        expect(tooLarge.errors![0].message).to.match(/customData cannot exceed 50kB/);

        await pendingApplication.reload();
        expect(pendingApplication.status).to.eq(HostApplicationStatus.PENDING);
        expect(pendingApplication.customData).to.deep.eq({ repositoryUrl: 'https://github.com/test/test' });
      });

      it('must be a host admin', async () => {
        const pendingApplication = await createPendingApplication();
        const result = await graphqlQueryV2(
          PROCESS_WITH_CUSTOM_DATA_MUTATION,
          {
            hostApplication: { id: pendingApplication.publicId },
            action: 'SEND_PRIVATE_MESSAGE',
            message: 'Hello',
            customData: { reviewScore: 8 },
          },
          collectiveAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq('You need to be authenticated as a host admin to perform this action');
        await pendingApplication.reload();
        expect(pendingApplication.customData).to.be.null;
      });
    });
  });

  describe('applyToHost', () => {
    describe('two-factor authentication', () => {
      let secret: string;

      const addTotp = async (user: User) => {
        secret = generateSecret({ length: 64 });
        await UserTwoFactorMethod.create({
          UserId: user.id,
          method: TwoFactorMethod.TOTP,
          name: 'TOTP',
          data: { secret: crypto.encrypt(secret) },
        });
      };

      const apply = (user: User, host: Collective, collective: Collective, jwtPayload = null, code?: string) =>
        graphqlQueryV2(
          APPLY_TO_HOST_MUTATION,
          { host: { slug: host.slug }, collective: { slug: collective.slug } },
          user,
          jwtPayload,
          code ? { [TwoFactorAuthenticationHeader]: `totp ${code}` } : {},
        );

      const fakeOpenHost = (admin: User) =>
        fakeActiveHost({ currency: 'USD', hasHosting: true, settings: { apply: true }, admin });

      it('asks a host admin with 2FA for a code', async () => {
        const hostAdmin = await fakeUser();
        await addTotp(hostAdmin);
        const host = await fakeOpenHost(hostAdmin);
        const collective = await fakeCollective({ HostCollectiveId: null, admin: hostAdmin, currency: 'USD' });

        const result = await apply(hostAdmin, host, collective);
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.eq('2FA_REQUIRED');
        await collective.reload();
        expect(collective.HostCollectiveId).to.be.null;
        expect(await models.HostApplication.count({ where: { CollectiveId: collective.id } })).to.eq(0);
      });

      it('lets a host admin with a valid code apply', async () => {
        const hostAdmin = await fakeUser();
        await addTotp(hostAdmin);
        const host = await fakeOpenHost(hostAdmin);
        const collective = await fakeCollective({ HostCollectiveId: null, admin: hostAdmin, currency: 'USD' });

        const result = await apply(hostAdmin, host, collective, null, generateSync({ secret }));
        expect(result.errors).to.not.exist;
        expect(result.data.applyToHost.isApproved).to.be.true;
      });

      it('asks again even when the session already validated a code', async () => {
        const hostAdmin = await fakeUser();
        await addTotp(hostAdmin);
        const host = await fakeOpenHost(hostAdmin);
        const collective1 = await fakeCollective({ HostCollectiveId: null, admin: hostAdmin, currency: 'USD' });
        const collective2 = await fakeCollective({ HostCollectiveId: null, admin: hostAdmin, currency: 'USD' });
        const jwtPayload = { sessionId: 'host-admin-session' } as never;

        const result1 = await apply(hostAdmin, host, collective1, jwtPayload, generateSync({ secret }));
        expect(result1.errors).to.not.exist;

        const result2 = await apply(hostAdmin, host, collective2, jwtPayload);
        expect(result2.errors).to.exist;
        expect(result2.errors![0].extensions.code).to.eq('2FA_REQUIRED');
      });

      it('does not ask for a fresh code when the user does not administer the host', async () => {
        const admin = await fakeUser();
        await addTotp(admin);
        const host = await fakeOpenHost(await fakeUser());
        const collective1 = await fakeCollective({ HostCollectiveId: null, admin, currency: 'USD' });
        const collective2 = await fakeCollective({ HostCollectiveId: null, admin, currency: 'USD' });
        const jwtPayload = { sessionId: 'collective-admin-session' } as never;

        const result1 = await apply(admin, host, collective1, jwtPayload, generateSync({ secret }));
        expect(result1.errors).to.not.exist;
        expect(result1.data.applyToHost.isApproved).to.be.false;

        const result2 = await apply(admin, host, collective2, jwtPayload);
        expect(result2.errors).to.not.exist;
      });

      it('does not ask a host admin without 2FA for a code', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeOpenHost(hostAdmin);
        const collective = await fakeCollective({ HostCollectiveId: null, admin: hostAdmin, currency: 'USD' });

        const result = await apply(hostAdmin, host, collective);
        expect(result.errors).to.not.exist;
        expect(result.data.applyToHost.isApproved).to.be.true;
      });
    });
    describe('to a private account', () => {
      let adminUser, collective, privateOrganization;

      const applyToPrivateOrganization = remoteUser =>
        graphqlQueryV2(
          APPLY_TO_HOST_MUTATION,
          { host: { legacyId: privateOrganization.id }, collective: { slug: collective.slug } },
          remoteUser,
        );

      beforeEach(async () => {
        adminUser = await fakeUser();
        collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser });
        privateOrganization = await fakeOrganization({ isPrivate: true });
      });

      it('is only possible for people who can see it', async () => {
        const result = await applyToPrivateOrganization(adminUser);
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq('This account is private. You must be a member to view it.');
      });

      it('goes on with the usual checks for people who can see it', async () => {
        await fakeMember({
          CollectiveId: privateOrganization.id,
          MemberCollectiveId: adminUser.CollectiveId,
          role: roles.ACCOUNTANT,
        });
        const result = await applyToPrivateOrganization(adminUser);
        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          `You need to be an admin of ${privateOrganization.name} to turn it into a host`,
        );
      });
    });

    it('rejects GitHub validation with a repository URL that is not on GitHub', async () => {
      const host = await fakeHost({ settings: { apply: true } });
      const adminUser = await fakeUser();
      await fakeConnectedAccount({ CollectiveId: adminUser.CollectiveId, service: 'github', token: 'tok' });
      const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser });
      const result = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        {
          host: { slug: host.slug },
          collective: { slug: collective.slug },
          applicationData: { useGithubValidation: true, repositoryUrl: 'https://gitlab.com/test/test' },
        },
        adminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
      expect(result.errors![0].message).to.eq('A GitHub repository or organization URL is required');
    });

    it('rejects application when collective does not meet host minimum admin policy', async () => {
      const host = await fakeHost({
        data: {
          policies: {
            [POLICIES.COLLECTIVE_MINIMUM_ADMINS]: { numberOfAdmins: 3 },
          },
        },
      });
      const adminUser = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser });
      const result = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host.slug }, collective: { slug: collective.slug } },
        adminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Forbidden');
      expect(result.errors![0].message).to.eq('This host policy requires at least 3 admins for this account.');
    });

    it('allows application when invite members satisfy host minimum admin policy', async () => {
      const host = await fakeHost({
        settings: { apply: true },
        data: {
          policies: {
            [POLICIES.COLLECTIVE_MINIMUM_ADMINS]: { numberOfAdmins: 3 },
          },
        },
      });
      const adminUser = await fakeUser();
      const existingUserToInvite = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser });
      const result = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        {
          host: { slug: host.slug },
          collective: { slug: collective.slug },
          inviteMembers: [
            {
              memberAccount: { slug: existingUserToInvite.collective!.slug },
              role: 'ADMIN',
            },
            {
              memberInfo: { name: 'Another admin', email: randEmail() },
              role: 'ADMIN',
            },
          ],
        },
        adminUser,
      );
      expect(result.errors).to.not.exist;
    });

    it('needs to be an admin of the applying collective', async () => {
      const host = await fakeHost();
      const adminUser = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser });
      const mutationParams = { host: { slug: host.slug }, collective: { slug: collective.slug } };
      const resultUnauthenticated = await graphqlQueryV2(APPLY_TO_HOST_MUTATION, mutationParams);
      expect(resultUnauthenticated.errors).to.exist;
      expect(resultUnauthenticated.errors![0].extensions.code).to.equal('Unauthorized');

      const randomUser = await fakeUser();
      const resultUnauthorized = await graphqlQueryV2(APPLY_TO_HOST_MUTATION, mutationParams, randomUser);
      expect(resultUnauthorized.errors).to.exist;
      expect(resultUnauthorized.errors![0].message).to.eq('You need to be an Admin of the account');
      expect(resultUnauthorized.errors![0].extensions.code).to.equal('Forbidden');
    });

    it('returns a validation error when the account is not a collective or a fund', async () => {
      const host = await fakeHost();
      const adminUser = await fakeUser();
      const organization = await fakeOrganization({ admin: adminUser });
      const result = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host.slug }, collective: { slug: organization.slug } },
        adminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('Account must be a collective or a fund');
      expect(result.errors![0].extensions.code).to.equal('ValidationFailed');
    });

    it('applies to host and invite other admins', async () => {
      const host = await fakeHost({ settings: { apply: true } });
      const adminUser = await fakeUser();
      const existingUserToInvite = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser });
      const result = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        {
          host: { slug: host.slug },
          collective: { slug: collective.slug },
          inviteMembers: [
            // Existing user
            {
              memberAccount: { slug: existingUserToInvite.collective!.slug },
              role: 'ADMIN',
              description: 'An admin with existing account',
            },
            // New user
            {
              memberInfo: { name: 'Another admin', email: randEmail() },
              role: 'ADMIN',
              description: 'An admin with a new account',
            },
          ],
        },
        adminUser,
      );

      expect(result.errors).to.not.exist;

      // Check that the application was properly recorded
      const resultAccount = result.data.applyToHost;
      expect(resultAccount.isActive).to.be.false;
      expect(resultAccount.isApproved).to.be.false;
      expect(resultAccount.host.slug).to.eq(host.slug);
      const hostApplication = (await models.HostApplication.findOne({
        where: { CollectiveId: collective.id, HostCollectiveId: host.id },
      }))!;
      expect(hostApplication).to.exist;
      expect(hostApplication.status).to.eq('PENDING');
      const hostApplicationActivity = (await models.Activity.findOne({
        where: { type: activities.COLLECTIVE_APPLY, CollectiveId: collective.id },
      }))!;
      expect(hostApplicationActivity).to.exist;
      expect(hostApplicationActivity.data.host.slug).to.eq(host.slug);

      // Check that no-one was added directly as an admin
      const admins = await collective.getAdmins();
      expect(admins).to.have.length(1);
      expect(admins[0].id).to.eq(adminUser.CollectiveId);

      // Check that the other admins were invited
      const invitedAdmins = await models.MemberInvitation.findAll({
        order: [['id', 'ASC']],
        where: { CollectiveId: collective.id },
        include: [{ association: 'memberCollective' }],
      });

      expect(invitedAdmins).to.have.length(2);
      expect(invitedAdmins[0].memberCollective.slug).to.eq(existingUserToInvite.collective!.slug);
      expect(invitedAdmins[1].memberCollective.name).to.eq('Another admin');
      const memberInvitationActivities = await models.Activity.findAll({
        order: [['id', 'ASC']],
        where: { type: activities.COLLECTIVE_CORE_MEMBER_INVITED, CollectiveId: collective.id },
      });

      expect(memberInvitationActivities).to.have.length(2);
      expect(memberInvitationActivities[0].data.memberCollective.slug).to.eq(existingUserToInvite.collective!.slug);
      expect(memberInvitationActivities[1].data.memberCollective.name).to.eq('Another admin');
    });

    it('sanitizes the applicationData and the message', async () => {
      const host = await fakeHost({ settings: { apply: true } });
      const adminUser = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser });
      const result = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        {
          host: { slug: host.slug },
          collective: { slug: collective.slug },
          message: '  <p>We need a host</p><script>alert("xss")</script>  ',
          applicationData: {
            typeOfProject: '<b>CODE</b>',
            hasLegalEntity: true,
            ruleConfirmations: ['<i>copyright</i>'],
          },
        },
        adminUser,
      );
      expect(result.errors).to.not.exist;

      const hostApplication = (await models.HostApplication.findOne({
        where: { CollectiveId: collective.id, HostCollectiveId: host.id },
      }))!;
      expect(hostApplication).to.exist;
      expect(hostApplication.customData).to.deep.equal({
        typeOfProject: 'CODE',
        hasLegalEntity: true,
        ruleConfirmations: ['copyright'],
      });
      expect(hostApplication.message).to.equal('We need a host');
    });

    it('allows applying to multiple hosts and approving after withdraw/reject sets HostCollectiveId correctly', async () => {
      const host1Admin = await fakeUser();
      const host2Admin = await fakeUser();
      const host1 = await fakeActiveHost({
        plan: 'start-plan-2021',
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
        admin: host1Admin,
        hostFeePercent: 10,
        platformFeePercent: 5,
      });
      const host2 = await fakeActiveHost({
        plan: 'start-plan-2021',
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
        admin: host2Admin,
        hostFeePercent: 0,
        platformFeePercent: 0,
      });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: collectiveAdmin });
      const project = await fakeProject({ ParentCollectiveId: collective.id });

      // 1) Apply to host1 then host2 — we allow multiple applications (no guard).
      await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host1.slug }, collective: { slug: collective.slug } },
        collectiveAdmin,
      );
      await collective.reload();
      expect(collective.HostCollectiveId).to.eq(host1.id);

      await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host2.slug }, collective: { slug: collective.slug } },
        collectiveAdmin,
      );
      // Legacy behavior: HostCollectiveId is updated to the last application's host (not necessarily what we want long-term).
      await collective.reload();
      expect(collective.HostCollectiveId).to.eq(host2.id);

      // 2) Host2 rejects the application - HostCollectiveId set to null
      const appToHost2 = (await models.HostApplication.findOne({
        where: { CollectiveId: collective.id, HostCollectiveId: host2.id, status: HostApplicationStatus.PENDING },
      }))!;
      expect(appToHost2).to.exist;
      await graphqlQueryV2(
        PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION,
        {
          hostApplication: { id: idEncode(appToHost2.id, IDENTIFIER_TYPES.HOST_APPLICATION) },
          action: 'REJECT',
          message: 'Withdrawn',
        },
        host2Admin,
      );

      await collective.reload();
      expect(collective.HostCollectiveId).to.be.null;

      // 3) Approving the remaining (host1) application should still work and set HostCollectiveId to host1.
      const appToHost1 = (await models.HostApplication.findOne({
        where: { CollectiveId: collective.id, HostCollectiveId: host1.id, status: HostApplicationStatus.PENDING },
      }))!;
      expect(appToHost1).to.exist;

      const result = await graphqlQueryV2(
        PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION,
        {
          hostApplication: { id: idEncode(appToHost1.id, IDENTIFIER_TYPES.HOST_APPLICATION) },
          action: 'APPROVE',
        },
        host1Admin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.processHostApplication.account.host.id).to.eq(idEncode(host1.id, 'account'));
      await collective.reload();
      expect(collective.HostCollectiveId).to.eq(host1.id);
      expect(collective.approvedAt).to.not.be.null;

      // The account and its project take the fees of the host that approved them
      await project.reload();
      for (const account of [collective, project]) {
        expect(account).to.include({ hostFeePercent: 10, platformFeePercent: 5 });
      }
    });

    it('marks other hosts pending HostApplications EXPIRED when approving', async () => {
      const host1Admin = await fakeUser();
      const host2Admin = await fakeUser();
      const host1 = await fakeActiveHost({
        plan: 'start-plan-2021',
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
        admin: host1Admin,
      });
      const host2 = await fakeActiveHost({
        plan: 'start-plan-2021',
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
        admin: host2Admin,
      });
      const collectiveAdminForMultiApply = await fakeUser();
      const collectiveForMultiApply = await fakeCollective({
        HostCollectiveId: null,
        admin: collectiveAdminForMultiApply,
      });

      await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host1.slug }, collective: { slug: collectiveForMultiApply.slug } },
        collectiveAdminForMultiApply,
      );
      await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host2.slug }, collective: { slug: collectiveForMultiApply.slug } },
        collectiveAdminForMultiApply,
      );

      const appHost1 = (await models.HostApplication.findOne({
        where: {
          CollectiveId: collectiveForMultiApply.id,
          HostCollectiveId: host1.id,
          status: HostApplicationStatus.PENDING,
        },
      }))!;
      const appHost2 = (await models.HostApplication.findOne({
        where: {
          CollectiveId: collectiveForMultiApply.id,
          HostCollectiveId: host2.id,
          status: HostApplicationStatus.PENDING,
        },
      }))!;
      expect(appHost1).to.exist;
      expect(appHost2).to.exist;

      const approveOnHost1 = await graphqlQueryV2(
        PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION,
        {
          hostApplication: {
            id: idEncode(appHost1.id, IDENTIFIER_TYPES.HOST_APPLICATION),
          },
          action: 'APPROVE',
        },
        host1Admin,
      );
      expect(approveOnHost1.errors).to.not.exist;

      await appHost1.reload();
      await appHost2.reload();
      expect(appHost1.status).to.eq(HostApplicationStatus.APPROVED);
      expect(appHost2.status).to.eq(HostApplicationStatus.EXPIRED);

      await collectiveForMultiApply.reload();
      expect(collectiveForMultiApply.HostCollectiveId).to.eq(host1.id);
      expect(collectiveForMultiApply.approvedAt).to.not.be.null;
    });

    describe('with balances', () => {
      const creditWithoutHost = (account: Collective, amount: number) =>
        fakeTransaction({
          CollectiveId: account.id,
          HostCollectiveId: null,
          type: 'CREDIT',
          kind: TransactionKind.EXPENSE,
          amount,
          netAmountInCollectiveCurrency: amount,
          amountInHostCurrency: amount,
        });

      const fakeOpenHost = (admin?: User) =>
        fakeActiveHost({ currency: 'USD', hasHosting: true, settings: { apply: true }, ...(admin && { admin }) });

      it('cannot approve an application when the account received funds while it was pending', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeOpenHost(hostAdmin);
        const adminUser = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser, currency: 'USD' });

        const applyResult = await graphqlQueryV2(
          APPLY_TO_HOST_MUTATION,
          { host: { slug: host.slug }, collective: { slug: collective.slug } },
          adminUser,
        );
        expect(applyResult.errors).to.not.exist;
        expect(applyResult.data.applyToHost.isApproved).to.be.false;

        await creditWithoutHost(collective, 10000);

        const result = await graphqlQueryV2(
          PROCESS_HOST_APPLICATION_MUTATION,
          { host: { slug: host.slug }, account: { slug: collective.slug }, action: 'APPROVE' },
          hostAdmin,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(
          `${collective.name} (@${collective.slug}) has a balance and cannot be approved`,
        );

        await collective.reload();
        expect(collective.isActive).to.be.false;
        expect(collective.approvedAt).to.be.null;
      });

      it('cannot apply to a host when a project of the account holds a balance', async () => {
        const host = await fakeOpenHost();
        const adminUser = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser, currency: 'USD' });
        const project = await fakeProject({ ParentCollectiveId: collective.id, isActive: false, approvedAt: null });
        await creditWithoutHost(project, 10000);
        expect(await collective.getBalance()).to.eq(0);

        const result = await graphqlQueryV2(
          APPLY_TO_HOST_MUTATION,
          { host: { slug: host.slug }, collective: { slug: collective.slug } },
          adminUser,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.eq(`Unable to add host: ${project.name} still has a balance of $100.00`);

        // Nothing is applied: neither the account nor its project join the host
        await Promise.all([collective.reload(), project.reload()]);
        expect(collective.HostCollectiveId).to.be.null;
        expect(project.HostCollectiveId).to.be.null;
        const hostMembers = await models.Member.count({
          where: { CollectiveId: [collective.id, project.id], MemberCollectiveId: host.id, role: roles.HOST },
        });
        expect(hostMembers).to.eq(0);
        const application = await models.HostApplication.findOne({
          where: { CollectiveId: collective.id, HostCollectiveId: host.id },
        });
        expect(application).to.not.exist;
      });

      it('applies to a host with a zero balance and cascades the host to its projects', async () => {
        const host = await fakeOpenHost();
        const adminUser = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser, currency: 'USD' });
        const project = await fakeProject({ ParentCollectiveId: collective.id, isActive: false, approvedAt: null });
        await creditWithoutHost(project, 5000);
        await fakeTransaction({ CollectiveId: project.id, HostCollectiveId: null, amount: -5000 });

        const result = await graphqlQueryV2(
          APPLY_TO_HOST_MUTATION,
          { host: { slug: host.slug }, collective: { slug: collective.slug } },
          adminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.applyToHost.host.slug).to.eq(host.slug);

        await Promise.all([collective.reload(), project.reload()]);
        expect(collective.HostCollectiveId).to.eq(host.id);
        expect(project.HostCollectiveId).to.eq(host.id);
      });

      it('applies to a host with a negative balance', async () => {
        const host = await fakeOpenHost();
        const adminUser = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: null, admin: adminUser, currency: 'USD' });
        await fakeTransaction({ CollectiveId: collective.id, HostCollectiveId: null, amount: -5000 });

        const result = await graphqlQueryV2(
          APPLY_TO_HOST_MUTATION,
          { host: { slug: host.slug }, collective: { slug: collective.slug } },
          adminUser,
        );
        expect(result.errors).to.not.exist;

        await collective.reload();
        expect(collective.HostCollectiveId).to.eq(host.id);
      });
    });

    it('cannot apply to a new host when the account already has an active host', async () => {
      const adminUser = await fakeUser();
      const currentHost = await fakeActiveHost();
      const newHost = await fakeActiveHost({ settings: { apply: true } });
      const collective = await fakeCollective({
        HostCollectiveId: currentHost.id,
        admin: adminUser,
        isActive: true,
        approvedAt: new Date(),
      });

      const result = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: newHost.slug }, collective: { slug: collective.slug } },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.eq('ValidationFailed');
      expect(result.errors![0].message).to.eq(
        'This account already has an active host. It must leave its current host before applying to a new one.',
      );

      await collective.reload();
      expect(collective.HostCollectiveId).to.eq(currentHost.id);
      expect(collective.approvedAt).to.not.be.null;
      const hostMember = await models.Member.findOne({
        where: { CollectiveId: collective.id, MemberCollectiveId: currentHost.id, role: roles.HOST },
      });
      expect(hostMember).to.exist;
      const newApplication = await models.HostApplication.findOne({
        where: { CollectiveId: collective.id, HostCollectiveId: newHost.id },
      });
      expect(newApplication).to.not.exist;
    });

    it('expires the pending application when the collective withdraws it', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({
        plan: 'start-plan-2021',
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
        admin: hostAdmin,
      });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: collectiveAdmin });

      const applyResult = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host.slug }, collective: { slug: collective.slug } },
        collectiveAdmin,
      );
      expect(applyResult.errors).to.not.exist;
      const application = (await models.HostApplication.findOne({
        where: { CollectiveId: collective.id, HostCollectiveId: host.id },
      }))!;
      expect(application.status).to.eq(HostApplicationStatus.PENDING);

      // Withdraw the application (what the frontend sends)
      const withdrawResult = await graphqlQuery(
        EDIT_COLLECTIVE_V1_MUTATION,
        { collective: { id: collective.id, HostCollectiveId: null } },
        collectiveAdmin,
      );
      expect(withdrawResult.errors).to.not.exist;
      await application.reload();
      expect(application.status).to.eq(HostApplicationStatus.EXPIRED);

      // The host can no longer approve it
      const approveResult = await graphqlQueryV2(
        PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION,
        { hostApplication: { id: idEncode(application.id, IDENTIFIER_TYPES.HOST_APPLICATION) }, action: 'APPROVE' },
        hostAdmin,
      );
      expect(approveResult.errors).to.exist;
      await collective.reload();
      expect(collective.HostCollectiveId).to.be.null;
      expect(collective.approvedAt).to.be.null;
      expect(collective.isActive).to.be.false;
    });

    it('expires pending applications to other hosts when the collective is automatically approved', async () => {
      const host1Admin = await fakeUser();
      const host1 = await fakeActiveHost({
        plan: 'start-plan-2021',
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
        admin: host1Admin,
      });
      const collectiveAdmin = await fakeUser();
      // The collective admin is also an admin of host2, so the application to host2 is automatically approved
      const host2 = await fakeActiveHost({
        plan: 'start-plan-2021',
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
        admin: collectiveAdmin,
      });
      const collective = await fakeCollective({ HostCollectiveId: null, admin: collectiveAdmin });

      await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host1.slug }, collective: { slug: collective.slug } },
        collectiveAdmin,
      );
      const appHost1 = (await models.HostApplication.findOne({
        where: { CollectiveId: collective.id, HostCollectiveId: host1.id },
      }))!;
      expect(appHost1.status).to.eq(HostApplicationStatus.PENDING);

      const applyToHost2 = await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host2.slug }, collective: { slug: collective.slug } },
        collectiveAdmin,
      );
      expect(applyToHost2.errors).to.not.exist;
      await collective.reload();
      expect(collective.HostCollectiveId).to.eq(host2.id);
      expect(collective.approvedAt).to.not.be.null;
      await appHost1.reload();
      expect(appHost1.status).to.eq(HostApplicationStatus.EXPIRED);

      // After leaving host2, host1 can no longer approve the old application
      const removeResult = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        { account: { slug: collective.slug } },
        collectiveAdmin,
      );
      expect(removeResult.errors).to.not.exist;
      const approveResult = await graphqlQueryV2(
        PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION,
        { hostApplication: { id: idEncode(appHost1.id, IDENTIFIER_TYPES.HOST_APPLICATION) }, action: 'APPROVE' },
        host1Admin,
      );
      expect(approveResult.errors).to.exist;
      await collective.reload();
      expect(collective.HostCollectiveId).to.be.null;
      expect(collective.isActive).to.be.false;
    });

    it('marks the application REJECTED when the host rejects it', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({
        plan: 'start-plan-2021',
        currency: 'USD',
        hasHosting: true,
        settings: { apply: true },
        admin: hostAdmin,
      });
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: collectiveAdmin });
      await graphqlQueryV2(
        APPLY_TO_HOST_MUTATION,
        { host: { slug: host.slug }, collective: { slug: collective.slug } },
        collectiveAdmin,
      );
      const application = (await models.HostApplication.findOne({
        where: { CollectiveId: collective.id, HostCollectiveId: host.id },
      }))!;

      const rejectResult = await graphqlQueryV2(
        PROCESS_HOST_APPLICATION_BY_APPLICATION_MUTATION,
        { hostApplication: { id: idEncode(application.id, IDENTIFIER_TYPES.HOST_APPLICATION) }, action: 'REJECT' },
        hostAdmin,
      );
      expect(rejectResult.errors).to.not.exist;
      await application.reload();
      expect(application.status).to.eq(HostApplicationStatus.REJECTED);
    });
  });

  describe('removeHost', () => {
    let sandbox: SinonSandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => sandbox.restore());

    it('requires an account reference input', async () => {
      const result = await graphqlQueryV2(REMOVE_HOST_MUTATION, {});
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'Variable "$account" has invalid value: Expected a value of non-null type "AccountReferenceInput!" to be provided.',
      );
    });

    it("can't remove if unauthenticated", async () => {
      const result = await graphqlQueryV2(REMOVE_HOST_MUTATION, {
        account: {
          id: 'some id',
        },
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage hosted accounts.');
    });

    it("can't remove if not an admin", async () => {
      const randomUser = await fakeUser();
      const collective = await fakeCollective();
      const result = await graphqlQueryV2(REMOVE_HOST_MUTATION, { account: { legacyId: collective.id } }, randomUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only the host admin or the account admin can trigger this action');
    });

    it('results in error if account does not exist', async () => {
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: {
            legacyId: -1,
          },
        },
        rootUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Account Not Found');
    });

    it('only people who can see a private account can use it', async () => {
      const randomUser = await fakeUser();
      const privateOrganization = await fakeOrganization({ isPrivate: true });
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        { account: { legacyId: privateOrganization.id } },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('This account is private. You must be a member to view it.');
      expect(result.data).to.be.null;
    });

    it('is successful for the admin of a private account that does not have a host', async () => {
      const adminUser = await fakeUser();
      const privateOrganization = await fakeOrganization({ isPrivate: true, admin: adminUser });
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        { account: { legacyId: privateOrganization.id } },
        adminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.removeHost.slug).to.equal(privateOrganization.slug);
    });

    it('is successful if account already does not have a host', async () => {
      const collective = await fakeCollective({ HostCollectiveId: null });
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: {
            legacyId: collective.id,
          },
        },
        rootUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.removeHost.host).to.be.null;
    });

    it('removes the host from a hosted collective using a root user', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: {
            legacyId: collective.id,
          },
          message: 'root user',
        },
        rootUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.removeHost.host).to.be.null;

      const unhostingActivity = (await models.Activity.findOne({
        where: { type: activities.COLLECTIVE_UNHOSTED, CollectiveId: collective.id },
      }))!;
      expect(unhostingActivity).to.exist;
      expect(unhostingActivity.data.message).to.eq('root user');
      expect(unhostingActivity.data.collective.id).to.eq(collective.id);
      expect(unhostingActivity.data.host.id).to.eq(host.id);
    });

    it('pauses the contributions if requested', async () => {
      const host = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const stripePm = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      const transferableOrder = await fakeOrder(
        {
          status: OrderStatuses.ACTIVE,
          CollectiveId: collective.id,
          interval: 'month',
          subscription: { isManagedExternally: false, isActive: true },
          PaymentMethodId: stripePm.id,
        },
        {
          withSubscription: true,
        },
      );

      const nonTransferableOrder = await fakeOrder(
        {
          status: OrderStatuses.ACTIVE,
          CollectiveId: collective.id,
          interval: 'month',
          subscription: { isManagedExternally: true, isActive: true },
        },
        {
          withSubscription: true,
        },
      );

      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: { legacyId: collective.id },
          message: 'We are transitioning to a new host',
          messageForContributors: 'Hey folks, we are transitioning to a new host. Please bear with us.',
          pauseContributions: true,
        },
        rootUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.removeHost.host).to.be.null;

      const unhostingActivity = (await models.Activity.findOne({
        where: { type: activities.COLLECTIVE_UNHOSTED, CollectiveId: collective.id },
      }))!;
      expect(unhostingActivity).to.exist;
      expect(unhostingActivity.data.message).to.eq('We are transitioning to a new host');
      expect(unhostingActivity.data.collective.id).to.eq(collective.id);
      expect(unhostingActivity.data.host.id).to.eq(host.id);

      await nonTransferableOrder.reload();
      expect(nonTransferableOrder.status).to.eq(OrderStatuses.PAUSED);
      expect(nonTransferableOrder.data.messageForContributors).to.eq(
        'Hey folks, we are transitioning to a new host. Please bear with us.',
      );

      await transferableOrder.reload();
      expect(transferableOrder.status).to.eq(OrderStatuses.PAUSED);
    });

    it('validates if collective does not have a parent account', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const event = await fakeEvent({ ParentCollectiveId: collective.id });
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: {
            legacyId: event.id,
          },
          message: 'root user',
        },
        rootUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'Cannot unhost projects/events with a parent. Please unhost the parent instead.',
      );
    });

    it('does not remove the the host from a hosted collective with non-zero balance', async () => {
      const host = await fakeHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });

      await fakeTransaction({
        type: 'CREDIT',
        CollectiveId: collective.id,
        currency: 'USD',
        hostCurrency: 'USD',
        HostCollectiveId: host.id,
        createdAt: moment.utc().toDate(),
        kind: TransactionKind.CONTRIBUTION,
        amount: 3000,
        amountInHostCurrency: 3000,
        hostFeeInHostCurrency: -600,
        netAmountInCollectiveCurrency: 2400,
      });

      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: {
            legacyId: collective.id,
          },
          message: 'non-zero balance',
        },
        rootUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Unable to change host: you still have a balance of $24.00');
    });

    it('removes the host as a collective admin', async () => {
      const host = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: { legacyId: collective.id },
          message: 'removing as collective admin',
        },
        rootUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.removeHost.host).to.be.null;

      const unhostingActivity = (await models.Activity.findOne({
        where: { type: activities.COLLECTIVE_UNHOSTED, CollectiveId: collective.id },
      }))!;
      expect(unhostingActivity).to.exist;
      expect(unhostingActivity.data.message).to.eq('removing as collective admin');
      expect(unhostingActivity.data.collective.id).to.eq(collective.id);
      expect(unhostingActivity.data.host.id).to.eq(host.id);
    });

    describe('with a pending application', () => {
      it('withdraws it as a collective admin, without an unhosting activity', async () => {
        const host = await fakeActiveHost({ hasHosting: true, settings: { apply: true } });
        const collectiveAdmin = await fakeUser();
        const settings = { payoutsTwoFactorAuth: { enabled: false, rollingLimit: 1000000 } };
        const collective = await fakeCollective({ HostCollectiveId: null, admin: collectiveAdmin, settings });
        const applyResult = await graphqlQueryV2(
          APPLY_TO_HOST_MUTATION,
          { host: { slug: host.slug }, collective: { slug: collective.slug } },
          collectiveAdmin,
        );
        expect(applyResult.errors).to.not.exist;
        const application = (await models.HostApplication.findOne({
          where: { CollectiveId: collective.id, HostCollectiveId: host.id },
        }))!;
        expect(application.status).to.eq(HostApplicationStatus.PENDING);

        const result = await graphqlQueryV2(
          REMOVE_HOST_MUTATION,
          { account: { legacyId: collective.id } },
          collectiveAdmin,
        );

        expect(result.errors).to.not.exist;
        expect(result.data.removeHost.host).to.be.null;
        await collective.reload();
        expect(collective.HostCollectiveId).to.be.null;
        expect(collective.isActive).to.be.false;
        expect(collective.settings).to.deep.include(settings);
        await application.reload();
        expect(application.status).to.eq(HostApplicationStatus.EXPIRED);
        const hostMember = await models.Member.findOne({
          where: { CollectiveId: collective.id, MemberCollectiveId: host.id, role: roles.HOST },
        });
        expect(hostMember).to.be.null;
        // The account was never hosted: no "un-hosted" email
        const unhostingActivity = await models.Activity.findOne({
          where: { type: activities.COLLECTIVE_UNHOSTED, CollectiveId: collective.id },
        });
        expect(unhostingActivity).to.be.null;
      });

      it('withdraws an application to a private host as a collective admin', async () => {
        const host = await fakeActiveHost({ hasHosting: true, isPrivate: true });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({
          HostCollectiveId: host.id,
          approvedAt: null,
          isActive: false,
          admin: collectiveAdmin,
        });

        const result = await graphqlQueryV2(
          REMOVE_HOST_MUTATION,
          { account: { legacyId: collective.id } },
          collectiveAdmin,
        );

        expect(result.errors).to.not.exist;
        await collective.reload();
        expect(collective.HostCollectiveId).to.be.null;
      });

      it('cannot be withdrawn by someone who is not an admin', async () => {
        const host = await fakeActiveHost({ hasHosting: true });
        const collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: null, isActive: false });

        const result = await graphqlQueryV2(
          REMOVE_HOST_MUTATION,
          { account: { legacyId: collective.id } },
          await fakeUser(),
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Only the host admin or the account admin can trigger this action');
        await collective.reload();
        expect(collective.HostCollectiveId).to.eq(host.id);
      });
    });

    it('validates if user is admin of target host collective', async () => {
      const user = await fakeUser();
      await fakeCollective({ admin: user });

      const collectiveToBeUnhosted = await fakeCollective();
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: {
            legacyId: collectiveToBeUnhosted.id,
          },
          message: 'not admin of host',
        },
        user,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Only the host admin or the account admin can trigger this action');
    });

    it('removes the host from a hosted collective using host admin', async () => {
      const deleteCardMock = sandbox.stub(stripeVirtualCardService, 'deleteCard');
      deleteCardMock.resolves();

      const user = await fakeUser();
      const host = await fakeHost({ admin: user });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const stripeCreditCardPm = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
      });
      const paypalPm = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.PAYPAL,
        type: PAYMENT_METHOD_TYPE.SUBSCRIPTION,
      });
      const orderWithExternalSubscription = await fakeOrder(
        {
          CollectiveId: collective.id,
          status: OrderStatuses.ACTIVE,
          PaymentMethodId: paypalPm.id,
          subscription: { isManagedExternally: true },
        },
        { withSubscription: true },
      );
      const orderWithInternalSubscription = await fakeOrder(
        { CollectiveId: collective.id, status: OrderStatuses.ACTIVE, PaymentMethodId: stripeCreditCardPm.id },
        { withSubscription: true },
      );

      const virtualCard = await fakeVirtualCard({
        HostCollectiveId: host.id,
        CollectiveId: collective.id,
        provider: VirtualCardProviders.STRIPE,
      });
      const result = await graphqlQueryV2(
        REMOVE_HOST_MUTATION,
        {
          account: {
            legacyId: collective.id,
          },
          message: 'using host admin',
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.removeHost.host).to.be.null;

      const unhostingActivity = (await models.Activity.findOne({
        where: { type: activities.COLLECTIVE_UNHOSTED, CollectiveId: collective.id },
      }))!;
      expect(unhostingActivity).to.exist;
      expect(unhostingActivity.data.message).to.eq('using host admin');
      expect(unhostingActivity.data.collective.id).to.eq(collective.id);
      expect(unhostingActivity.data.host.id).to.eq(host.id);

      await orderWithExternalSubscription.reload();
      expect(orderWithExternalSubscription.status).to.eq(OrderStatuses.PAUSED);

      await orderWithInternalSubscription.reload();
      expect(orderWithInternalSubscription.status).to.eq(OrderStatuses.PAUSED);

      await virtualCard.reload();
      expect(virtualCard.data.status).to.eq(VirtualCardStatus.CANCELED);
    });

    it('does not remove hosting from a fiscal host that still hosts collectives', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });

      for (const result of [
        await graphqlQueryV2(REMOVE_HOST_MUTATION, { account: { legacyId: host.id } }, hostAdmin),
        await graphqlQuery(
          EDIT_COLLECTIVE_V1_MUTATION,
          { collective: { id: host.id, HostCollectiveId: null } },
          hostAdmin,
        ),
      ]) {
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          "You can't remove the host of a fiscal host that still hosts 1 other collectives. Unhost them first.",
        );
      }

      await host.reload();
      expect(host.HostCollectiveId).to.eq(host.id);
      expect(host.hasMoneyManagement).to.be.true;
      expect(host.hasHosting).to.be.true;

      await collective.reload();
      expect(collective.HostCollectiveId).to.eq(host.id);
    });

    it('removes the host from an independent collective that hosts itself', async () => {
      const admin = await fakeUser();
      const collective = await fakeCollective({ admin, HostCollectiveId: null, hasMoneyManagement: true });
      await collective.update({ HostCollectiveId: collective.id, approvedAt: new Date() });

      const result = await graphqlQueryV2(REMOVE_HOST_MUTATION, { account: { legacyId: collective.id } }, admin);

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.removeHost.host).to.be.null;
    });
  });
});
