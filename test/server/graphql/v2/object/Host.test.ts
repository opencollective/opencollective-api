import { expect } from 'chai';
import gql from 'fake-tag';
import { flatten } from 'lodash';
import moment from 'moment';
import { createSandbox, SinonSandbox } from 'sinon';

import { CollectiveType } from '../../../../../server/constants/collectives';
import { PlatformSubscriptionTiers, PlatformSubscriptionTierTypes } from '../../../../../server/constants/plans';
import MemberRoles from '../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import SQLQueries from '../../../../../server/lib/queries';
import models, {
  Collective,
  HostApplication,
  PlatformSubscription,
  sequelize,
  User,
} from '../../../../../server/models';
import { PayoutMethodTypes } from '../../../../../server/models/PayoutMethod';
import { BillingMonth } from '../../../../../server/models/PlatformSubscription';
import VirtualCard, { VirtualCardStatus } from '../../../../../server/models/VirtualCard';
import {
  fakeActiveHost,
  fakeCollective,
  fakeEvent,
  fakeExpense,
  fakeHostApplication,
  fakeLegalDocument,
  fakeMember,
  fakeMemberInvitation,
  fakePayoutMethod,
  fakeProject,
  fakeRequiredLegalDocument,
  fakeTransaction,
  fakeUploadedFile,
  fakeUser,
  fakeVirtualCard,
} from '../../../../test-helpers/fake-data';
import { createPrivateAccountFixture, PrivateAccountFixture } from '../../../../test-helpers/private-account-fixture';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const hostQuery = gql`
  query Host($slug: String!, $accounts: [AccountReferenceInput]) {
    host(slug: $slug) {
      id
      hostedAccountAgreements(accounts: $accounts) {
        totalCount
        nodes {
          id
          title
          attachment {
            name
          }
        }
      }
    }
  }
`;

describe('server/graphql/v2/object/Host', () => {
  describe('hostedAccountAgreements', () => {
    it('should return agreements with its hosted accounts', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const uploadedFile = await fakeUploadedFile({ fileName: 'my agreement.pdf' });
      await models.Agreement.create({
        title: 'test title',
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        UploadedFileId: uploadedFile.id,
      });

      const result = await graphqlQueryV2(hostQuery, { slug: host.slug }, hostAdmin);
      expect(result.data.host.hostedAccountAgreements.totalCount).to.eql(1);
      expect(result.data.host.hostedAccountAgreements.nodes).to.have.length(1);
      expect(result.data.host.hostedAccountAgreements.nodes[0].title).to.eql('test title');
      expect(result.data.host.hostedAccountAgreements.nodes[0].attachment).to.eql({
        name: 'my agreement.pdf',
      });
    });

    it('should filter agreements by hosted account slug', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const secondAccount = await fakeCollective({ HostCollectiveId: host.id });
      const uploadedFile = await fakeUploadedFile({ fileName: 'my agreement.pdf' });
      await models.Agreement.create({
        title: 'test title',
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        UploadedFileId: uploadedFile.id,
      });

      await models.Agreement.create({
        title: 'second test title',
        CollectiveId: secondAccount.id,
        HostCollectiveId: host.id,
      });

      const result = await graphqlQueryV2(
        hostQuery,
        {
          slug: host.slug,
          accounts: [
            {
              slug: account.slug,
            },
          ],
        },
        hostAdmin,
      );
      expect(result.data.host.hostedAccountAgreements.totalCount).to.eql(1);
      expect(result.data.host.hostedAccountAgreements.nodes).to.have.length(1);
      expect(result.data.host.hostedAccountAgreements.nodes[0].title).to.eql('test title');
      expect(result.data.host.hostedAccountAgreements.nodes[0].attachment).to.eql({
        name: 'my agreement.pdf',
      });

      const otherResult = await graphqlQueryV2(
        hostQuery,
        {
          slug: host.slug,
          accounts: [
            {
              slug: secondAccount.slug,
            },
          ],
        },
        hostAdmin,
      );
      expect(otherResult.data.host.hostedAccountAgreements.totalCount).to.eql(1);
      expect(otherResult.data.host.hostedAccountAgreements.nodes).to.have.length(1);
      expect(otherResult.data.host.hostedAccountAgreements.nodes[0].title).to.eql('second test title');
    });

    it('should filter agreements by hosted account slug or id', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const secondAccount = await fakeCollective({ HostCollectiveId: host.id });
      const uploadedFile = await fakeUploadedFile({ fileName: 'my agreement.pdf' });
      await models.Agreement.create({
        title: 'test title',
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        UploadedFileId: uploadedFile.id,
      });

      await models.Agreement.create({
        title: 'second test title',
        CollectiveId: secondAccount.id,
        HostCollectiveId: host.id,
      });

      const result = await graphqlQueryV2(
        hostQuery,
        {
          slug: host.slug,
          accounts: [
            {
              slug: account.slug,
            },
            {
              legacyId: secondAccount.id,
            },
          ],
        },
        hostAdmin,
      );
      expect(result.data.host.hostedAccountAgreements.totalCount).to.eql(2);
      expect(result.data.host.hostedAccountAgreements.nodes).to.have.length(2);
    });

    it('includes agreements of children accounts with includeChildren', async () => {
      const includeChildrenQuery = gql`
        query Host($slug: String!, $accounts: [AccountReferenceInput], $includeChildren: Boolean!) {
          host(slug: $slug) {
            id
            hostedAccountAgreements(accounts: $accounts, includeChildren: $includeChildren) {
              totalCount
              nodes {
                id
                title
              }
            }
          }
        }
      `;

      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const event = await fakeEvent({ ParentCollectiveId: account.id });
      const project = await fakeProject({ ParentCollectiveId: account.id });
      await models.Agreement.create({ title: 'parent agreement', CollectiveId: account.id, HostCollectiveId: host.id });
      await models.Agreement.create({ title: 'event agreement', CollectiveId: event.id, HostCollectiveId: host.id });
      await models.Agreement.create({
        title: 'project agreement',
        CollectiveId: project.id,
        HostCollectiveId: host.id,
      });

      const withChildren = await graphqlQueryV2(
        includeChildrenQuery,
        { slug: host.slug, accounts: [{ slug: account.slug }], includeChildren: true },
        hostAdmin,
      );
      const titles = withChildren.data.host.hostedAccountAgreements.nodes.map(n => n.title).sort();
      expect(titles).to.eql(['event agreement', 'parent agreement', 'project agreement']);

      const withoutChildren = await graphqlQueryV2(
        includeChildrenQuery,
        { slug: host.slug, accounts: [{ slug: account.slug }], includeChildren: false },
        hostAdmin,
      );
      const parentOnly = withoutChildren.data.host.hostedAccountAgreements.nodes.map(n => n.title);
      expect(parentOnly).to.eql(['parent agreement']);
    });

    it('resolves agreements when accounts are referenced by publicId', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      await account.reload();
      await models.Agreement.create({ title: 'pubid agreement', CollectiveId: account.id, HostCollectiveId: host.id });

      const result = await graphqlQueryV2(
        hostQuery,
        { slug: host.slug, accounts: [{ id: account.publicId }] },
        hostAdmin,
      );
      expect(result.errors).to.be.undefined;
      expect(result.data.host.hostedAccountAgreements.totalCount).to.eql(1);
      expect(result.data.host.hostedAccountAgreements.nodes[0].title).to.eql('pubid agreement');
    });
  });

  describe('hostedLegalDocuments', () => {
    const taxFormsQuery = gql`
      query HostTaxForms($slug: String!, $accounts: [AccountReferenceInput]) {
        host(slug: $slug) {
          id
          hostedLegalDocuments(type: US_TAX_FORM, account: $accounts, orderBy: { field: CREATED_AT, direction: DESC }) {
            totalCount
            nodes {
              id
              account {
                id
                legacyId
              }
            }
          }
        }
      }
    `;

    let sandbox: SinonSandbox;
    let host: Collective, hostAdmin: User, payee: Collective, otherPayee;

    const setup = async () => {
      hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      await fakeRequiredLegalDocument({ HostCollectiveId: host.id });
      const hostedCollective = await fakeCollective({ HostCollectiveId: host.id });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      payee = await fakeCollective({ type: CollectiveType.ORGANIZATION });
      otherPayee = await fakeCollective({ type: CollectiveType.ORGANIZATION });

      // Both payees have been paid by the host above the tax form threshold
      for (const fromCollective of [payee, otherPayee]) {
        await fakeExpense({
          FromCollectiveId: fromCollective.id,
          CollectiveId: hostedCollective.id,
          HostCollectiveId: host.id,
          PayoutMethodId: payoutMethod.id,
          amount: 1_000_000e2,
          status: 'PAID',
        });
        await fakeLegalDocument({ CollectiveId: fromCollective.id });
      }
    };

    before(resetTestDB);

    beforeEach(async () => {
      sandbox = createSandbox();
      await setup();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('returns legal documents for all accounts requiring one', async () => {
      const result = await graphqlQueryV2(taxFormsQuery, { slug: host.slug }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.hostedLegalDocuments.totalCount).to.eql(2);
    });

    it('only returns legal documents of the requested accounts', async () => {
      const result = await graphqlQueryV2(
        taxFormsQuery,
        { slug: host.slug, accounts: [{ id: payee.publicId }] },
        hostAdmin,
      );
      expect(result.errors).to.be.undefined;
      expect(result.data.host.hostedLegalDocuments.totalCount).to.eql(1);
      expect(result.data.host.hostedLegalDocuments.nodes[0].account.legacyId).to.eql(payee.id);
    });

    it('scopes the tax forms requirement query to the requested accounts', async () => {
      const spy = sandbox.spy(SQLQueries, 'getTaxFormsRequiredForAccounts');
      const result = await graphqlQueryV2(
        taxFormsQuery,
        { slug: host.slug, accounts: [{ id: payee.publicId }] },
        hostAdmin,
      );
      expect(result.errors).to.be.undefined;
      expect(spy).to.have.been.calledOnceWith({
        HostCollectiveId: host.id,
        CollectiveId: [payee.id],
        allTime: true,
      });
    });

    it('does not return legal documents of accounts that do not require a tax form for this host', async () => {
      const unrelatedAccount = await fakeCollective({ type: CollectiveType.ORGANIZATION });
      await fakeLegalDocument({ CollectiveId: unrelatedAccount.id });

      const result = await graphqlQueryV2(
        taxFormsQuery,
        { slug: host.slug, accounts: [{ id: unrelatedAccount.publicId }] },
        hostAdmin,
      );
      expect(result.errors).to.be.undefined;
      expect(result.data.host.hostedLegalDocuments.totalCount).to.eql(0);
    });
  });

  describe('hostedVirtualCards', () => {
    const query = gql`
      query Host(
        $slug: String!
        $status: [VirtualCardStatus]
        $collectiveAccountIds: [AccountReferenceInput]
        $withExpensesDateFrom: DateTime
        $withExpensesDateTo: DateTime
      ) {
        host(slug: $slug) {
          id
          hostedVirtualCards(
            orderBy: { direction: ASC }
            status: $status
            collectiveAccountIds: $collectiveAccountIds
            withExpensesDateFrom: $withExpensesDateFrom
            withExpensesDateTo: $withExpensesDateTo
          ) {
            totalCount
            nodes {
              id
              status
            }
          }
        }
      }
    `;

    it('returns all virtual cards', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const vc1 = await fakeVirtualCard({
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        data: {
          status: VirtualCardStatus.ACTIVE,
        },
      });

      const vc2 = await fakeVirtualCard({
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        data: {
          status: VirtualCardStatus.INACTIVE,
        },
      });

      const vc3 = await fakeVirtualCard({
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        data: {
          status: VirtualCardStatus.CANCELED,
        },
      });

      const result = await graphqlQueryV2(query, { slug: host.slug }, hostAdmin);
      expect(result.data.host.hostedVirtualCards.totalCount).to.eql(3);

      expect(result.data.host.hostedVirtualCards.nodes).to.deep.equal([
        {
          id: vc1.id,
          status: 'ACTIVE',
        },
        {
          id: vc2.id,
          status: 'INACTIVE',
        },
        {
          id: vc3.id,
          status: 'CANCELED',
        },
      ]);
    });

    it('filter virtual cards by status', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const vc1 = await fakeVirtualCard({
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        data: {
          status: VirtualCardStatus.ACTIVE,
        },
      });

      await fakeVirtualCard({
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        data: {
          status: VirtualCardStatus.INACTIVE,
        },
      });

      const vc3 = await fakeVirtualCard({
        CollectiveId: account.id,
        HostCollectiveId: host.id,
        data: {
          status: VirtualCardStatus.CANCELED,
        },
      });

      const result = await graphqlQueryV2(query, { slug: host.slug, status: ['ACTIVE', 'CANCELED'] }, hostAdmin);

      expect(result.data.host.hostedVirtualCards.totalCount).to.eql(2);

      expect(result.data.host.hostedVirtualCards.nodes).to.deep.equal([
        {
          id: vc1.id,
          status: 'ACTIVE',
        },
        {
          id: vc3.id,
          status: 'CANCELED',
        },
      ]);
    });

    describe('filter virtual cards by expense date', async () => {
      let hostAdmin: User, host: Collective, vc1: VirtualCard, vc2: VirtualCard, vc3: VirtualCard;
      before(async () => {
        hostAdmin = await fakeUser();
        host = await fakeActiveHost({ admin: hostAdmin });
        const account = await fakeCollective({ HostCollectiveId: host.id });
        vc1 = await fakeVirtualCard({
          CollectiveId: account.id,
          HostCollectiveId: host.id,
          data: {
            status: VirtualCardStatus.ACTIVE,
          },
        });

        await fakeExpense({
          VirtualCardId: vc1.id,
          createdAt: new Date(2021, 6, 15),
        });

        vc2 = await fakeVirtualCard({
          CollectiveId: account.id,
          HostCollectiveId: host.id,
          data: {
            status: VirtualCardStatus.INACTIVE,
          },
        });

        await fakeExpense({
          VirtualCardId: vc2.id,
          createdAt: new Date(2022, 6, 15),
        });

        vc3 = await fakeVirtualCard({
          CollectiveId: account.id,
          HostCollectiveId: host.id,
          data: {
            status: VirtualCardStatus.CANCELED,
          },
        });

        await fakeExpense({
          VirtualCardId: vc3.id,
          createdAt: new Date(2023, 6, 15),
        });
      });

      it('filters from start date', async () => {
        const result = await graphqlQueryV2(
          query,
          { slug: host.slug, withExpensesDateFrom: new Date(2021, 6, 15), withExpensesDateTo: null },
          hostAdmin,
        );

        expect(result.data.host.hostedVirtualCards.totalCount).to.eql(3);
        expect(result.data.host.hostedVirtualCards.nodes).to.deep.equal([
          {
            id: vc1.id,
            status: 'ACTIVE',
          },
          {
            id: vc2.id,
            status: 'INACTIVE',
          },
          {
            id: vc3.id,
            status: 'CANCELED',
          },
        ]);
      });

      it('filters one virtual card with start to end date', async () => {
        const result = await graphqlQueryV2(
          query,
          { slug: host.slug, withExpensesDateFrom: new Date(2021, 6, 15), withExpensesDateTo: new Date(2022, 6, 14) },
          hostAdmin,
        );

        expect(result.data.host.hostedVirtualCards.totalCount).to.eql(1);
        expect(result.data.host.hostedVirtualCards.nodes).to.deep.equal([
          {
            id: vc1.id,
            status: 'ACTIVE',
          },
        ]);
      });

      it('filters first virtual cards', async () => {
        const result = await graphqlQueryV2(
          query,
          { slug: host.slug, withExpensesDateFrom: new Date(2021, 6, 15), withExpensesDateTo: new Date(2022, 6, 15) },
          hostAdmin,
        );

        expect(result.data.host.hostedVirtualCards.totalCount).to.eql(2);
        expect(result.data.host.hostedVirtualCards.nodes).to.deep.equal([
          {
            id: vc1.id,
            status: 'ACTIVE',
          },
          {
            id: vc2.id,
            status: 'INACTIVE',
          },
        ]);
      });

      it('filters with end date only', async () => {
        const result = await graphqlQueryV2(
          query,
          { slug: host.slug, withExpensesDateFrom: null, withExpensesDateTo: new Date(2022, 6, 15) },
          hostAdmin,
        );

        expect(result.data.host.hostedVirtualCards.totalCount).to.eql(2);
        expect(result.data.host.hostedVirtualCards.nodes).to.deep.equal([
          {
            id: vc1.id,
            status: 'ACTIVE',
          },
          {
            id: vc2.id,
            status: 'INACTIVE',
          },
        ]);
      });

      it('filters last two virtual cards ', async () => {
        const result = await graphqlQueryV2(
          query,
          { slug: host.slug, withExpensesDateFrom: new Date(2022, 6, 15), withExpensesDateTo: new Date(2023, 6, 15) },
          hostAdmin,
        );

        expect(result.data.host.hostedVirtualCards.totalCount).to.eql(2);
        expect(result.data.host.hostedVirtualCards.nodes).to.deep.equal([
          {
            id: vc2.id,
            status: 'INACTIVE',
          },
          {
            id: vc3.id,
            status: 'CANCELED',
          },
        ]);
      });

      it('filters cards used on a specific date', async () => {
        const result = await graphqlQueryV2(
          query,
          { slug: host.slug, withExpensesDateFrom: new Date(2022, 6, 15), withExpensesDateTo: new Date(2022, 6, 15) },
          hostAdmin,
        );

        expect(result.data.host.hostedVirtualCards.totalCount).to.eql(1);
        expect(result.data.host.hostedVirtualCards.nodes).to.deep.equal([
          {
            id: vc2.id,
            status: 'INACTIVE',
          },
        ]);
      });
    });
  });

  describe('vendors', () => {
    const accountQuery = gql`
      query Host(
        $slug: String!
        $forAccount: AccountReferenceInput
        $searchTerm: String
        $canBeUsedWithAccounts: [AccountReferenceInput]
      ) {
        host(slug: $slug) {
          id
          vendors(forAccount: $forAccount, searchTerm: $searchTerm, canBeUsedWithAccounts: $canBeUsedWithAccounts) {
            totalCount
            nodes {
              id
              type
              name
              slug
            }
          }
        }
      }
    `;

    let hostAdmin: User,
      host,
      account: Collective,
      collectiveA: Collective,
      collectiveAProject: Collective,
      collectiveB: Collective,
      collectiveBEvent: Collective,
      vendor: Collective,
      knownVendor: Collective,
      vendorVisibleToCollectiveA: Collective,
      vendorVisibleToCollectiveAAndB: Collective;
    before(async () => {
      await resetTestDB();
      hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      account = await fakeCollective({ HostCollectiveId: host.id });
      collectiveA = await fakeCollective({ HostCollectiveId: host.id });
      collectiveAProject = await fakeProject({ HostCollectiveId: host.id, ParentCollectiveId: collectiveA.id });
      collectiveB = await fakeCollective({ HostCollectiveId: host.id });
      collectiveBEvent = await fakeEvent({ HostCollectiveId: host.id, ParentCollectiveId: collectiveB.id });
      vendor = await fakeCollective({
        ParentCollectiveId: host.id,
        type: CollectiveType.VENDOR,
        name: 'Vendor Dafoe',
        legalName: 'William James',
        data: {
          canBeUsedWithAccountIds: null,
        },
      });
      knownVendor = await fakeCollective({
        ParentCollectiveId: host.id,
        type: CollectiveType.VENDOR,
        name: 'Vendor 2',
        legalName: 'Bob Builder',
        data: {
          canBeUsedWithAccountIds: [],
        },
      });

      vendorVisibleToCollectiveA = await fakeCollective({
        ParentCollectiveId: host.id,
        type: CollectiveType.VENDOR,
        name: 'vendorVisibleToCollectiveA',
        data: {
          canBeUsedWithAccountIds: [collectiveA.id],
        },
      });

      vendorVisibleToCollectiveAAndB = await fakeCollective({
        ParentCollectiveId: host.id,
        type: CollectiveType.VENDOR,
        name: 'vendorVisibleToCollectiveAAndB',
        data: {
          canBeUsedWithAccountIds: [collectiveA.id, collectiveB.id],
        },
      });

      await fakeExpense({ CollectiveId: account.id, FromCollectiveId: knownVendor.id, status: 'PAID' });
    });

    it('should return all vendors if admin of Account', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: host.slug }, hostAdmin);

      expect(result.data.host.vendors.nodes).to.containSubset([{ slug: vendor.slug }, { slug: knownVendor.slug }]);
    });

    it('should publicly return vendors if host USE_VENDOR_POLICY is ALL_SUBMITTERS', async () => {
      const user = await fakeUser();
      let result = await graphqlQueryV2(accountQuery, { slug: host.slug }, user);
      expect(result.data.host.vendors.nodes).to.be.empty;

      await host.update({ data: { policies: { USE_VENDOR_POLICY: 'ALL_SUBMITTERS' } } });
      result = await graphqlQueryV2(accountQuery, { slug: host.slug }, user);
      expect(result.data.host.vendors.nodes).to.containSubset([{ slug: vendor.slug }, { slug: knownVendor.slug }]);
    });

    it('should return vendors ranked by the number of expenses submitted to specific account', async () => {
      const result = await graphqlQueryV2(
        accountQuery,
        { slug: host.slug, forAccount: { slug: account.slug } },
        hostAdmin,
      );

      expect(result.data.host.vendors.nodes).to.containSubset([{ slug: vendor.slug }, { slug: knownVendor.slug }]);
      expect(result.data.host.vendors.nodes[0]).to.include({ slug: knownVendor.slug });
    });

    it('should search vendor by searchTerm', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: host.slug, searchTerm: 'dafoe' }, hostAdmin);

      expect(result.data.host.vendors.nodes).to.have.length(1);
      expect(result.data.host.vendors.nodes[0]).to.include({ slug: vendor.slug });
    });

    it('should search vendor by publicId', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: host.slug, searchTerm: vendor.publicId }, hostAdmin);

      expect(result.data.host.vendors.nodes).to.have.length(1);
      expect(result.data.host.vendors.nodes[0]).to.include({ slug: vendor.slug });
    });

    it('non-admin: applies canBeUsedWithAccounts filter to results', async () => {
      const user = await fakeUser();

      let result = await graphqlQueryV2(accountQuery, { slug: host.slug, canBeUsedWithAccounts: [] }, user);

      expect(result.data.host.vendors.nodes.map(n => n.slug)).to.include.members([
        vendor.slug,
        knownVendor.slug,
        vendorVisibleToCollectiveA.slug,
        vendorVisibleToCollectiveAAndB.slug,
      ]);

      result = await graphqlQueryV2(accountQuery, { slug: host.slug }, user);

      expect(result.data.host.vendors.nodes.map(n => n.slug).sort()).to.deep.eq(
        [vendor.slug, knownVendor.slug, vendorVisibleToCollectiveA.slug, vendorVisibleToCollectiveAAndB.slug].sort(),
      );

      result = await graphqlQueryV2(
        accountQuery,
        { slug: host.slug, canBeUsedWithAccounts: [{ legacyId: collectiveA.id }] },
        user,
      );

      expect(result.data.host.vendors.nodes.map(n => n.slug).sort()).to.deep.eq(
        [vendor.slug, knownVendor.slug, vendorVisibleToCollectiveA.slug, vendorVisibleToCollectiveAAndB.slug].sort(),
      );

      result = await graphqlQueryV2(
        accountQuery,
        { slug: host.slug, canBeUsedWithAccounts: [{ legacyId: collectiveA.id }, { legacyId: collectiveB.id }] },
        user,
      );

      result.errors && console.error(result.errors);

      expect(result.data.host.vendors.nodes.map(n => n.slug).sort()).to.deep.eq(
        [vendor.slug, knownVendor.slug, vendorVisibleToCollectiveA.slug, vendorVisibleToCollectiveAAndB.slug].sort(),
      );

      result = await graphqlQueryV2(
        accountQuery,
        { slug: host.slug, canBeUsedWithAccounts: [{ legacyId: collectiveB.id }] },
        user,
      );

      expect(result.data.host.vendors.nodes.map(n => n.slug).sort()).to.deep.eq(
        [vendor.slug, knownVendor.slug, vendorVisibleToCollectiveAAndB.slug].sort(),
      );

      result = await graphqlQueryV2(
        accountQuery,
        { slug: host.slug, canBeUsedWithAccounts: [{ legacyId: collectiveAProject.id }] },
        user,
      );

      // same as visible to parent collectiveA
      expect(result.data.host.vendors.nodes.map(n => n.slug).sort()).to.deep.eq(
        [vendor.slug, knownVendor.slug, vendorVisibleToCollectiveA.slug, vendorVisibleToCollectiveAAndB.slug].sort(),
      );

      // same as visible to parent collectiveB
      result = await graphqlQueryV2(
        accountQuery,
        { slug: host.slug, canBeUsedWithAccounts: [{ legacyId: collectiveBEvent.id }] },
        user,
      );

      expect(result.data.host.vendors.nodes.map(n => n.slug).sort()).to.deep.eq(
        [vendor.slug, knownVendor.slug, vendorVisibleToCollectiveAAndB.slug].sort(),
      );
    });

    it('host admin: sees every vendor regardless of canBeUsedWithAccounts filter', async () => {
      const result = await graphqlQueryV2(
        accountQuery,
        { slug: host.slug, canBeUsedWithAccounts: [{ legacyId: collectiveB.id }] },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.host.vendors.nodes.map(n => n.slug).sort()).to.deep.eq(
        [vendor.slug, knownVendor.slug, vendorVisibleToCollectiveA.slug, vendorVisibleToCollectiveAAndB.slug].sort(),
      );
    });

    it('still accepts the deprecated `visibleToAccounts` filter alias', async () => {
      // Exercise the deprecated arg name through the filter path. Use a non-admin querier so the
      // filter actually narrows results — host admins now bypass the filter entirely.
      const user = await fakeUser();
      const deprecatedAliasQuery = gql`
        query HostVendorsLegacyAlias($slug: String!, $visibleToAccounts: [AccountReferenceInput]) {
          host(slug: $slug) {
            id
            vendors(visibleToAccounts: $visibleToAccounts) {
              nodes {
                slug
              }
            }
          }
        }
      `;

      const result = await graphqlQueryV2(
        deprecatedAliasQuery,
        { slug: host.slug, visibleToAccounts: [{ legacyId: collectiveB.id }] },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.host.vendors.nodes.map(n => n.slug).sort()).to.deep.eq(
        [vendor.slug, knownVendor.slug, vendorVisibleToCollectiveAAndB.slug].sort(),
      );
    });

    it('should return vendor by legal name if admin of Account', async () => {
      const result = await graphqlQueryV2(accountQuery, { slug: host.slug, searchTerm: 'Bob' }, hostAdmin);

      expect(result.data.host.vendors.nodes).to.containSubset([{ slug: knownVendor.slug }]);
    });

    it('should not return vendor by legal name if not admin of Account', async () => {
      const user = await fakeUser();
      await host.update({ data: { policies: { USE_VENDOR_POLICY: 'ALL_SUBMITTERS' } } });
      const result = await graphqlQueryV2(accountQuery, { slug: host.slug, searchTerm: 'Bob' }, user);

      expect(result.data.host.vendors.nodes).to.be.empty;
    });
  });

  describe('hostApplications search', () => {
    const hostApplicationsQuery = gql`
      query HostApplicationsSearch($slug: String!, $searchTerm: String) {
        host(slug: $slug) {
          hostApplications(searchTerm: $searchTerm, limit: 10, offset: 0) {
            totalCount
            nodes {
              id
              publicId
              account {
                publicId
                slug
                name
              }
            }
          }
        }
      }
    `;

    let hostAdmin: User,
      host: Collective,
      account: Collective,
      application: HostApplication,
      otherHostApplication: HostApplication;
    before(async () => {
      await resetTestDB();
      hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      account = await fakeCollective({ HostCollectiveId: host.id, name: 'Zebra Application Account' });
      application = await fakeHostApplication({ HostCollectiveId: host.id, CollectiveId: account.id });
      otherHostApplication = await fakeHostApplication();
    });

    const search = async searchTerm => {
      const result = await graphqlQueryV2(hostApplicationsQuery, { slug: host.slug, searchTerm }, hostAdmin);
      expect(result.errors).to.not.exist;
      return result.data.host.hostApplications;
    };

    it('finds applications by publicId', async () => {
      const hostApplications = await search(application.publicId);
      expect(hostApplications.totalCount).to.equal(1);
      expect(hostApplications.nodes[0].publicId).to.equal(application.publicId);
    });

    it('finds applications by the account publicId', async () => {
      const hostApplications = await search(account.publicId);
      expect(hostApplications.totalCount).to.equal(1);
      expect(hostApplications.nodes[0].publicId).to.equal(application.publicId);
    });

    it('finds applications by the account name', async () => {
      const hostApplications = await search('Zebra Application Account');
      expect(hostApplications.totalCount).to.equal(1);
      expect(hostApplications.nodes[0].publicId).to.equal(application.publicId);
    });

    it('finds applications by the account slug', async () => {
      const hostApplications = await search(`@${account.slug}`);
      expect(hostApplications.totalCount).to.equal(1);
      expect(hostApplications.nodes[0].publicId).to.equal(application.publicId);
    });

    it('finds applications by the account tags', async () => {
      await account.update({ tags: ['Searchable Tag'] });
      const hostApplications = await search('searchable tag');
      expect(hostApplications.totalCount).to.equal(1);
      expect(hostApplications.nodes[0].publicId).to.equal(application.publicId);
    });

    it('finds applications by legacy id', async () => {
      const hostApplications = await search(`#${application.id}`);
      expect(hostApplications.totalCount).to.equal(1);
      expect(hostApplications.nodes[0].publicId).to.equal(application.publicId);
    });

    it('does not find applications from other hosts by publicId', async () => {
      const hostApplications = await search(otherHostApplication.publicId);
      expect(hostApplications.totalCount).to.equal(0);
    });
  });

  describe('hostedAccounts search', () => {
    const hostedAccountsQuery = gql`
      query HostedAccountsSearch($slug: String!, $searchTerm: String) {
        host(slug: $slug) {
          hostedAccounts(searchTerm: $searchTerm, accountType: [COLLECTIVE]) {
            totalCount
            nodes {
              publicId
              slug
            }
          }
        }
      }
    `;

    let hostAdmin: User, host: Collective, hostedAccount: Collective;
    before(async () => {
      await resetTestDB();
      hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      hostedAccount = await fakeCollective({ HostCollectiveId: host.id });
    });

    it('finds hosted accounts by publicId', async () => {
      const result = await graphqlQueryV2(
        hostedAccountsQuery,
        { slug: host.slug, searchTerm: hostedAccount.publicId },
        hostAdmin,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.host.hostedAccounts.totalCount).to.equal(1);
      expect(result.data.host.hostedAccounts.nodes[0].publicId).to.equal(hostedAccount.publicId);
    });
  });

  describe('hostedAccounts visibility', () => {
    const hostedAccountsQuery = gql`
      query HostedAccountsVisibility($slug: String!, $accountType: [AccountType]) {
        host(slug: $slug) {
          hostedAccounts(limit: 100, accountType: $accountType) {
            totalCount
            currencies
            nodes {
              slug
            }
          }
        }
      }
    `;

    let fixture: PrivateAccountFixture, privateCollectiveOnPublicHost;
    before(async () => {
      await resetTestDB();
      fixture = await createPrivateAccountFixture();
      await fixture.privateCollective.update({ currency: 'USD' });
      await fixture.privateCollective2.update({ currency: 'EUR' });
      privateCollectiveOnPublicHost = await fakeCollective({
        HostCollectiveId: fixture.publicHost.id,
        isPrivate: true,
        currency: 'GBP',
      });
      await fixture.publicCollective.update({ currency: 'USD' });
    });

    const getHostedAccounts = async (host, user: User | null, accountType = ['COLLECTIVE']) => {
      const result = await graphqlQueryV2(hostedAccountsQuery, { slug: host.slug, accountType }, user);
      expect(result.errors).to.not.exist;
      return result.data.host.hostedAccounts;
    };

    it('lists every account hosted by a private host to its admins and accountants, and to root users', async () => {
      for (const user of [fixture.privateHostAdmin, fixture.privateHostAccountant, fixture.rootAdmin]) {
        const hostedAccounts = await getHostedAccounts(fixture.privateHost, user);
        expect(hostedAccounts.nodes.map(node => node.slug)).to.have.members([
          fixture.privateCollective.slug,
          fixture.privateCollective2.slug,
        ]);
        expect(hostedAccounts.totalCount).to.eq(2);
        expect(hostedAccounts.currencies).to.have.members(['USD', 'EUR']);
      }
    });

    it('only lists the accounts they have access to to the admins and accountants of a hosted account', async () => {
      for (const user of [fixture.privateCollectiveAdmin, fixture.privateCollectiveAccountant]) {
        const hostedAccounts = await getHostedAccounts(fixture.privateHost, user);
        expect(hostedAccounts.nodes.map(node => node.slug)).to.deep.eq([fixture.privateCollective.slug]);
        expect(hostedAccounts.totalCount).to.eq(1);
        expect(hostedAccounts.currencies).to.deep.eq(['USD']);

        // Including the projects and events of their account
        const children = await getHostedAccounts(fixture.privateHost, user, ['PROJECT', 'EVENT']);
        expect(children.nodes.map(node => node.slug)).to.have.members([
          fixture.privateProject.slug,
          fixture.privateEvent.slug,
        ]);
        expect(children.totalCount).to.eq(2);
      }

      const hostedAccounts = await getHostedAccounts(fixture.privateHost, fixture.privateCollectiveAdmin2);
      expect(hostedAccounts.nodes.map(node => node.slug)).to.deep.eq([fixture.privateCollective2.slug]);
      expect(hostedAccounts.totalCount).to.eq(1);
      expect(hostedAccounts.currencies).to.deep.eq(['EUR']);
    });

    it('lists the public accounts hosted by a public host to everyone', async () => {
      for (const user of [null, fixture.randomUser, fixture.privateCollectiveAdmin]) {
        const hostedAccounts = await getHostedAccounts(fixture.publicHost, user);
        expect(hostedAccounts.nodes.map(node => node.slug)).to.deep.eq([fixture.publicCollective.slug]);
        expect(hostedAccounts.totalCount).to.eq(1);
        expect(hostedAccounts.currencies).to.deep.eq(['USD']);
      }
    });

    it('lists the private accounts hosted by a public host to the viewers who have access to them', async () => {
      const publicHostAdmin = await fakeUser();
      await fixture.publicHost.addUserWithRole(publicHostAdmin, MemberRoles.ADMIN);
      const privateCollectiveAdmin = await fakeUser();
      await privateCollectiveOnPublicHost.addUserWithRole(privateCollectiveAdmin, MemberRoles.ADMIN);
      for (const user of [publicHostAdmin, privateCollectiveAdmin, fixture.rootAdmin]) {
        const hostedAccounts = await getHostedAccounts(fixture.publicHost, user);
        expect(hostedAccounts.nodes.map(node => node.slug)).to.have.members([
          fixture.publicCollective.slug,
          privateCollectiveOnPublicHost.slug,
        ]);
        expect(hostedAccounts.totalCount).to.eq(2);
        expect(hostedAccounts.currencies).to.have.members(['USD', 'GBP']);
      }
    });
  });

  describe('host stats visibility', () => {
    const hostStatsQuery = gql`
      query HostStatsVisibility($slug: String!) {
        host(slug: $slug) {
          hostStats {
            balance {
              valueInCents
            }
            totalAmountReceived {
              valueInCents
            }
          }
        }
      }
    `;

    const hostMetricsQuery = gql`
      query HostMetricsVisibility($slug: String!) {
        host(slug: $slug) {
          hostMetrics {
            totalMoneyManaged {
              valueInCents
            }
          }
        }
      }
    `;

    const hostMetricsTimeSeriesQuery = gql`
      query HostMetricsTimeSeriesVisibility(
        $slug: String!
        $accounts: [AccountReferenceInput!]
        $dateFrom: DateTime
        $dateTo: DateTime
      ) {
        host(slug: $slug) {
          hostMetricsTimeSeries(account: $accounts, timeUnit: YEAR, dateFrom: $dateFrom, dateTo: $dateTo) {
            totalReceived {
              nodes {
                amount {
                  valueInCents
                }
              }
            }
            totalMoneyManaged {
              nodes {
                amount {
                  valueInCents
                }
              }
            }
          }
        }
      }
    `;

    const forbiddenMessage =
      'This host is private. You need to be an admin or an accountant of the host to see its financial stats.';
    const sumNodes = nodes => nodes.reduce((total, node) => total + node.amount.valueInCents, 0);
    const queries = [hostStatsQuery, hostMetricsQuery, hostMetricsTimeSeriesQuery];

    let fixture: PrivateAccountFixture, getVariables;
    before(async () => {
      await resetTestDB();
      fixture = await createPrivateAccountFixture();
      const transactionParams = {
        type: 'CREDIT',
        kind: TransactionKind.ADDED_FUNDS,
        currency: 'USD',
        createdAt: new Date(),
      } as const;
      await fakeTransaction(
        {
          ...transactionParams,
          CollectiveId: fixture.privateCollective2.id,
          HostCollectiveId: fixture.privateHost.id,
          amount: 12345,
        },
        { createDoubleEntry: false },
      );
      await fakeTransaction(
        {
          ...transactionParams,
          CollectiveId: fixture.publicCollective.id,
          HostCollectiveId: fixture.publicHost.id,
          amount: 6789,
        },
        { createDoubleEntry: false },
      );

      getVariables = (host, account) => ({
        slug: host.slug,
        accounts: [{ slug: account.slug }],
        dateFrom: moment.utc().subtract(1, 'year').startOf('year').toISOString(),
        dateTo: moment.utc().add(1, 'year').startOf('year').toISOString(),
      });
    });

    it('gives the stats of a private host to its admins and accountants, and to root users', async () => {
      const variables = getVariables(fixture.privateHost, fixture.privateCollective2);
      for (const user of [fixture.privateHostAdmin, fixture.privateHostAccountant, fixture.rootAdmin]) {
        const stats = await graphqlQueryV2(hostStatsQuery, variables, user);
        expect(stats.errors).to.not.exist;
        expect(stats.data.host.hostStats.totalAmountReceived.valueInCents).to.be.at.least(12345);

        const metrics = await graphqlQueryV2(hostMetricsQuery, variables, user);
        expect(metrics.errors).to.not.exist;
        expect(metrics.data.host.hostMetrics.totalMoneyManaged.valueInCents).to.be.a('number');

        const timeSeries = await graphqlQueryV2(hostMetricsTimeSeriesQuery, variables, user);
        expect(timeSeries.errors).to.not.exist;
        expect(sumNodes(timeSeries.data.host.hostMetricsTimeSeries.totalReceived.nodes)).to.eq(12345);
        expect(sumNodes(timeSeries.data.host.hostMetricsTimeSeries.totalMoneyManaged.nodes)).to.eq(12345);
      }
    });

    it('does not give the stats of a private host to the admins and accountants of its hosted accounts', async () => {
      for (const user of [fixture.privateCollectiveAdmin, fixture.privateCollectiveAccountant]) {
        for (const account of [fixture.privateCollective2, fixture.privateCollective]) {
          for (const query of queries) {
            const result = await graphqlQueryV2(query, getVariables(fixture.privateHost, account), user);
            expect(result.errors).to.have.length(1);
            expect(result.errors[0].message).to.eq(forbiddenMessage);
            expect(result.data.host).to.be.null;
          }
        }
      }
    });

    it('gives the stats of a public host to everyone', async () => {
      const variables = getVariables(fixture.publicHost, fixture.publicCollective);
      for (const user of [null, fixture.randomUser, fixture.privateCollectiveAdmin]) {
        const stats = await graphqlQueryV2(hostStatsQuery, variables, user);
        expect(stats.errors).to.not.exist;
        expect(stats.data.host.hostStats.totalAmountReceived.valueInCents).to.be.at.least(6789);

        const metrics = await graphqlQueryV2(hostMetricsQuery, variables, user);
        expect(metrics.errors).to.not.exist;
        expect(metrics.data.host.hostMetrics.totalMoneyManaged.valueInCents).to.be.a('number');

        const timeSeries = await graphqlQueryV2(hostMetricsTimeSeriesQuery, variables, user);
        expect(timeSeries.errors).to.not.exist;
        expect(sumNodes(timeSeries.data.host.hostMetricsTimeSeries.totalReceived.nodes)).to.eq(6789);
        expect(sumNodes(timeSeries.data.host.hostMetricsTimeSeries.totalMoneyManaged.nodes)).to.eq(6789);
      }
    });

    describe('figures aggregated from all the hosted accounts', () => {
      const yearlyBudgetManagedQuery = gql`
        query HostYearlyBudgetManaged($slug: String!) {
          host(slug: $slug) {
            id
            stats {
              yearlyBudgetManaged {
                valueInCents
              }
            }
          }
        }
      `;

      const tagStatsQuery = gql`
        query HostTagStats($host: AccountReferenceInput!) {
          expenseTagStats(host: $host, limit: 100) {
            nodes {
              tag
            }
          }
          tagStats(host: $host, limit: 100) {
            nodes {
              tag
            }
          }
        }
      `;

      const getTags = result => ({
        expenses: result.data.expenseTagStats.nodes.map(node => node.tag),
        accounts: result.data.tagStats.nodes.map(node => node.tag),
      });

      before(async () => {
        await fixture.privateCollective2.update({ tags: ['private account tag'] });
        await fixture.publicCollective.update({ tags: ['public account tag'] });
        await fakeExpense({ CollectiveId: fixture.privateCollective2.id, tags: ['private expense tag'] });
        await fakeExpense({ CollectiveId: fixture.publicCollective.id, tags: ['public expense tag'] });
        await fakeExpense({ CollectiveId: fixture.privateHost.id, tags: ['private host expense tag'] });
        await fakeExpense({ CollectiveId: fixture.privateProject.id, tags: ['private project expense tag'] });
        await sequelize.query(`REFRESH MATERIALIZED VIEW "ExpenseTagStats"`);
        await sequelize.query(`REFRESH MATERIALIZED VIEW "CollectiveTagStats"`);
      });

      it('gives the yearly budget managed by a private host to its admins and accountants, and to root users', async () => {
        for (const user of [fixture.privateHostAdmin, fixture.privateHostAccountant, fixture.rootAdmin]) {
          const result = await graphqlQueryV2(yearlyBudgetManagedQuery, { slug: fixture.privateHost.slug }, user);
          expect(result.errors).to.not.exist;
          expect(result.data.host.stats.yearlyBudgetManaged.valueInCents).to.be.a('number');
        }
      });

      it('does not give the yearly budget managed by a private host to the admins of its hosted accounts', async () => {
        for (const user of [fixture.privateCollectiveAdmin, fixture.privateCollectiveAccountant]) {
          const result = await graphqlQueryV2(yearlyBudgetManagedQuery, { slug: fixture.privateHost.slug }, user);
          expect(result.errors).to.have.length(1);
          expect(result.errors[0].message).to.eq(forbiddenMessage);
        }
      });

      it('gives the yearly budget managed by a public host to everyone', async () => {
        for (const user of [null, fixture.randomUser]) {
          const result = await graphqlQueryV2(yearlyBudgetManagedQuery, { slug: fixture.publicHost.slug }, user);
          expect(result.errors).to.not.exist;
          expect(result.data.host.stats.yearlyBudgetManaged.valueInCents).to.be.a('number');
        }
      });

      it('gives the tags used on a private host to its admins and accountants, and to root users', async () => {
        for (const user of [fixture.privateHostAdmin, fixture.privateHostAccountant, fixture.rootAdmin]) {
          const result = await graphqlQueryV2(tagStatsQuery, { host: { slug: fixture.privateHost.slug } }, user);
          expect(result.errors).to.not.exist;
          expect(getTags(result).expenses).to.include('private expense tag');
          expect(getTags(result).accounts).to.include('private account tag');
        }
      });

      it('does not give the tags used on a private host to the admins of its hosted accounts', async () => {
        for (const user of [fixture.privateCollectiveAdmin, fixture.privateCollectiveAccountant]) {
          const result = await graphqlQueryV2(tagStatsQuery, { host: { slug: fixture.privateHost.slug } }, user);
          expect(result.errors).to.not.exist;
          expect(getTags(result)).to.deep.eq({ expenses: [], accounts: [] });
        }
      });

      it('gives the tags used on a public host to everyone', async () => {
        for (const user of [null, fixture.randomUser]) {
          const result = await graphqlQueryV2(tagStatsQuery, { host: { slug: fixture.publicHost.slug } }, user);
          expect(result.errors).to.not.exist;
          expect(getTags(result).expenses).to.include('public expense tag');
          expect(getTags(result).accounts).to.include('public account tag');
        }
      });

      describe('expense tags of an account', () => {
        const accountExpenseTagsQuery = gql`
          query AccountExpenseTags($account: AccountReferenceInput!) {
            expenseTagStats(account: $account, limit: 100) {
              nodes {
                tag
              }
            }
          }
        `;

        const getExpenseTags = async (account, user) => {
          const result = await graphqlQueryV2(accountExpenseTagsQuery, { account: { slug: account.slug } }, user);
          expect(result.errors).to.not.exist;
          return result.data.expenseTagStats.nodes.map(node => node.tag);
        };

        it('are given for a private account to the admins and accountants of the account, its parent and its host', async () => {
          const { privateCollective2, privateProject, privateHost } = fixture;
          for (const user of [fixture.privateCollectiveAdmin2, fixture.privateHostAdmin, fixture.rootAdmin]) {
            expect(await getExpenseTags(privateCollective2, user)).to.deep.eq(['private expense tag']);
          }
          for (const user of [fixture.privateCollectiveAdmin, fixture.privateCollectiveAccountant]) {
            expect(await getExpenseTags(privateProject, user)).to.deep.eq(['private project expense tag']);
          }
          for (const user of [fixture.privateHostAdmin, fixture.privateHostAccountant]) {
            expect(await getExpenseTags(privateHost, user)).to.deep.eq(['private host expense tag']);
          }
        });

        it('are not given for a private account to the other people who can see it', async () => {
          // The admins of a hosted collective can see their host
          for (const user of [fixture.privateCollectiveAdmin, fixture.privateCollectiveAccountant]) {
            expect(await getExpenseTags(fixture.privateHost, user)).to.be.empty;
          }

          // People invited to the team of an account can see it
          const invitedUser = await fakeUser();
          await fakeMemberInvitation({
            CollectiveId: fixture.privateCollective2.id,
            MemberCollectiveId: invitedUser.CollectiveId,
            role: MemberRoles.ADMIN,
          });
          expect(await getExpenseTags(fixture.privateCollective2, invitedUser)).to.be.empty;
        });

        it('are given for a public account to everyone', async () => {
          for (const user of [null, fixture.randomUser]) {
            expect(await getExpenseTags(fixture.publicCollective, user)).to.deep.eq(['public expense tag']);
          }
        });
      });

      describe('tags used on the platform', () => {
        const platformTagStatsQuery = gql`
          query PlatformTagStats($searchTerm: String) {
            tagStats(searchTerm: $searchTerm, limit: 1000) {
              nodes {
                tag
              }
            }
          }
        `;

        const getPlatformTags = async (searchTerm, user) => {
          const result = await graphqlQueryV2(platformTagStatsQuery, { searchTerm }, user);
          expect(result.errors).to.not.exist;
          return result.data.tagStats.nodes.map(node => node.tag);
        };

        it('only include the tags of public accounts', async () => {
          for (const user of [null, fixture.randomUser, fixture.privateHostAdmin, fixture.rootAdmin]) {
            const tags = await getPlatformTags(undefined, user);
            expect(tags).to.include('public account tag');
            expect(tags).to.not.include('private account tag');
          }
        });

        it('only include the tags of public accounts when searching accounts', async () => {
          for (const user of [null, fixture.randomUser, fixture.privateHostAdmin, fixture.rootAdmin]) {
            expect(await getPlatformTags(fixture.publicCollective.slug, user)).to.include('public account tag');
            expect(await getPlatformTags(fixture.privateCollective2.slug, user)).to.not.include('private account tag');
          }
        });
      });
    });
  });

  describe('platformSubscription', () => {
    const accountQuery = gql`
      query Host($slug: String!) {
        host(slug: $slug) {
          id
          ... on AccountWithPlatformSubscription {
            platformSubscription {
              startDate
              endDate
              plan {
                title
              }
            }
          }
        }
      }
    `;

    it('resolves to null if no subscription is active', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({
        admin: hostAdmin,
      });
      const result = await graphqlQueryV2(accountQuery, { slug: host.slug }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformSubscription).to.be.null;
    });

    it('resolves to current subscription with no end date', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({
        admin: hostAdmin,
      });
      const startDate = new Date(2025, 7, 8);
      await PlatformSubscription.createSubscription(host, startDate, { title: 'A plan' }, hostAdmin);
      const result = await graphqlQueryV2(accountQuery, { slug: host.slug }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformSubscription).to.eql({
        startDate: startDate,
        endDate: null,
        plan: {
          title: 'A plan',
        },
      });
    });

    it('resolves to current subscription with end date', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({
        admin: hostAdmin,
      });
      const startDate = moment.utc().startOf('day').toDate();
      const endDate = moment.utc(startDate).add('10', 'days').toDate();
      const subscription = await PlatformSubscription.createSubscription(
        host,
        startDate,
        { title: 'A plan' },
        hostAdmin,
      );
      await subscription.update({
        period: [
          subscription.start,
          {
            value: endDate,
            inclusive: true,
          },
        ],
      });
      const result = await graphqlQueryV2(accountQuery, { slug: host.slug }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformSubscription.startDate.toISOString()).to.eql(startDate.toISOString());
      expect(result.data.host.platformSubscription).to.eql({
        startDate: startDate,
        endDate: endDate,
        plan: {
          title: 'A plan',
        },
      });
    });
  });

  describe('platformBilling', () => {
    const accountQuery = gql`
      query Host($slug: String!, $billingPeriod: PlatformBillingPeriodInput) {
        host(slug: $slug) {
          id
          ... on AccountWithPlatformSubscription {
            platformBilling(billingPeriod: $billingPeriod) {
              billingPeriod {
                year
                month
              }
              utilization {
                activeCollectives
                expensesPaid
              }

              base {
                total {
                  valueInCents
                  currency
                }

                subscriptions {
                  startDate
                  endDate
                  title
                  amount {
                    valueInCents
                    currency
                  }
                }
              }

              crowdfunding {
                totalAmount {
                  valueInCents
                  currency
                }
                feePercent
                fee {
                  valueInCents
                  currency
                }
              }

              subscriptions {
                startDate
                endDate

                plan {
                  title
                }
              }
            }
          }
        }
      }
    `;

    const noCrowdfundingFee = {
      totalAmount: { currency: 'USD', valueInCents: 0 },
      feePercent: 0,
      fee: { currency: 'USD', valueInCents: 0 },
    };

    it('resolves to empty subscriptions if no subscription is active', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({
        admin: hostAdmin,
      });
      let result = await graphqlQueryV2(accountQuery, { slug: host.slug }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformBilling).to.eql({
        billingPeriod: {
          year: moment.utc().year(),
          month: BillingMonth[moment.utc().month()],
        },
        base: {
          subscriptions: [],
          total: { currency: 'USD', valueInCents: 0 },
        },
        crowdfunding: noCrowdfundingFee,
        utilization: {
          activeCollectives: 0,
          expensesPaid: 0,
        },
        subscriptions: [],
      });

      result = await graphqlQueryV2(
        accountQuery,
        {
          slug: host.slug,
          billingPeriod: {
            year: 2016,
            month: 'JANUARY',
          },
        },
        hostAdmin,
      );
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformBilling).to.eql({
        billingPeriod: {
          year: 2016,
          month: 'JANUARY',
        },
        base: {
          subscriptions: [],
          total: { currency: 'USD', valueInCents: 0 },
        },
        crowdfunding: noCrowdfundingFee,
        utilization: {
          activeCollectives: 0,
          expensesPaid: 0,
        },
        subscriptions: [],
      });
    });

    it('resolves to current subscriptions', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({
        admin: hostAdmin,
      });
      const startDate = new Date(Date.UTC(2016, 1, 1));
      const billingPeriod = {
        year: moment.utc(startDate).year(),
        month: BillingMonth[moment.utc(startDate).month()],
      };
      const sub = await PlatformSubscription.createSubscription(
        host,
        startDate,
        {
          ...PlatformSubscriptionTiers.find(t => t.id === 'basic-5'),
          // Use custom plan to ignore downgrade consolidation
          id: 'custom-1',
          basePlanId: 'custom',
          type: PlatformSubscriptionTierTypes.BASIC,
        },
        hostAdmin,
      );
      const [, subBillingEnd] = sub.overlapWith({ year: billingPeriod.year, month: BillingMonth.FEBRUARY });
      let result = await graphqlQueryV2(accountQuery, { slug: host.slug, billingPeriod }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformBilling).to.eql({
        billingPeriod: {
          year: billingPeriod.year,
          month: billingPeriod.month,
        },
        base: {
          total: {
            currency: 'USD',
            valueInCents: 6000,
          },
          subscriptions: [
            {
              title: 'Basic 5',
              amount: { currency: 'USD', valueInCents: 6000 },
              startDate: startDate,
              endDate: subBillingEnd,
            },
          ],
        },
        crowdfunding: noCrowdfundingFee,
        utilization: {
          activeCollectives: 0,
          expensesPaid: 0,
        },
        subscriptions: [
          {
            startDate: startDate,
            endDate: null,
            plan: {
              title: 'Basic 5',
            },
          },
        ],
      });

      const aNewSubscription = await PlatformSubscription.replaceCurrentSubscription(
        host,
        moment.utc(startDate).add('5', 'days').toDate(),
        {
          ...PlatformSubscriptionTiers.find(t => t.id === 'pro-20'),
          id: 'custom-2',
          basePlanId: 'custom',
          type: PlatformSubscriptionTierTypes.BASIC,
        },
        hostAdmin,
      );
      await sub.reload();

      result = await graphqlQueryV2(accountQuery, { slug: host.slug, billingPeriod }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformBilling).to.eql({
        billingPeriod: {
          year: billingPeriod.year,
          month: billingPeriod.month,
        },
        base: {
          total: {
            currency: 'USD',
            valueInCents: 27517,
          },
          subscriptions: [
            {
              title: 'Pro 20',
              amount: { currency: 'USD', valueInCents: 26483 },
              startDate: aNewSubscription.startDate,
              endDate: subBillingEnd,
            },
            {
              title: 'Basic 5',
              amount: { currency: 'USD', valueInCents: 1034 },
              startDate: startDate,
              endDate: sub.endDate,
            },
          ],
        },
        crowdfunding: noCrowdfundingFee,
        utilization: {
          activeCollectives: 0,
          expensesPaid: 0,
        },
        subscriptions: [
          {
            startDate: moment.utc(startDate).add('5', 'days').toDate(),
            endDate: null,
            plan: {
              title: 'Pro 20',
            },
          },
          {
            startDate: startDate,
            endDate: moment.utc(startDate).add('5', 'days').subtract(1, 'millisecond').toDate(),
            plan: {
              title: 'Basic 5',
            },
          },
        ],
      });

      await aNewSubscription.update({
        period: [aNewSubscription.start, { value: moment.utc(startDate).add('7', 'days').toDate(), inclusive: true }],
      });

      result = await graphqlQueryV2(accountQuery, { slug: host.slug, billingPeriod }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformBilling).to.eql({
        billingPeriod: {
          year: billingPeriod.year,
          month: billingPeriod.month,
        },
        base: {
          total: {
            currency: 'USD',
            valueInCents: 3241,
          },
          subscriptions: [
            {
              title: 'Pro 20',
              amount: { currency: 'USD', valueInCents: 2207 },
              startDate: aNewSubscription.startDate,
              endDate: aNewSubscription.endDate,
            },
            {
              title: 'Basic 5',
              amount: { currency: 'USD', valueInCents: 1034 },
              startDate: startDate,
              endDate: sub.endDate,
            },
          ],
        },
        crowdfunding: noCrowdfundingFee,
        utilization: {
          activeCollectives: 0,
          expensesPaid: 0,
        },
        subscriptions: [
          {
            startDate: moment.utc(startDate).add('5', 'days').toDate(),
            endDate: moment.utc(startDate).add('7', 'days').toDate(),
            plan: {
              title: 'Pro 20',
            },
          },
          {
            startDate: startDate,
            endDate: moment.utc(startDate).add('5', 'days').subtract(1, 'millisecond').toDate(),
            plan: {
              title: 'Basic 5',
            },
          },
        ],
      });

      const lastSub = await PlatformSubscription.createSubscription(
        host,
        moment.utc(startDate).add('10', 'days').toDate(),
        {
          ...PlatformSubscriptionTiers.find(t => t.id === 'discover-1'),
          id: 'custom-3',
          basePlanId: 'custom',
          type: PlatformSubscriptionTierTypes.BASIC,
        },
        hostAdmin,
      );

      result = await graphqlQueryV2(accountQuery, { slug: host.slug, billingPeriod }, hostAdmin);
      expect(result.errors).to.be.undefined;
      expect(result.data.host.platformBilling).to.eql({
        billingPeriod: {
          year: billingPeriod.year,
          month: billingPeriod.month,
        },
        base: {
          total: {
            currency: 'USD',
            valueInCents: 3241,
          },
          subscriptions: [
            {
              title: 'Discover 1',
              amount: { currency: 'USD', valueInCents: 0 },
              startDate: lastSub.startDate,
              endDate: subBillingEnd,
            },
            {
              title: 'Pro 20',
              amount: { currency: 'USD', valueInCents: 2207 },
              startDate: aNewSubscription.startDate,
              endDate: aNewSubscription.endDate,
            },
            {
              title: 'Basic 5',
              amount: { currency: 'USD', valueInCents: 1034 },
              startDate: startDate,
              endDate: sub.endDate,
            },
          ],
        },
        crowdfunding: noCrowdfundingFee,
        utilization: {
          activeCollectives: 0,
          expensesPaid: 0,
        },
        subscriptions: [
          {
            startDate: moment.utc(startDate).add('10', 'days').toDate(),
            endDate: null,
            plan: {
              title: 'Discover 1',
            },
          },
          {
            startDate: moment.utc(startDate).add('5', 'days').toDate(),
            endDate: moment.utc(startDate).add('7', 'days').toDate(),
            plan: {
              title: 'Pro 20',
            },
          },
          {
            startDate: startDate,
            endDate: moment.utc(startDate).add('5', 'days').subtract(1, 'millisecond').toDate(),
            plan: {
              title: 'Basic 5',
            },
          },
        ],
      });
    });
  });

  describe('reports access', () => {
    const hostReportsQuery = gql`
      query HostTransactionReports($slug: String!) {
        host(slug: $slug) {
          id
          hostTransactionsReports(timeUnit: MONTH) {
            timeUnit
          }
          hostContributionsReport(timeUnit: MONTH) {
            timeUnit
          }
          hostExpensesReport(timeUnit: MONTH) {
            timeUnit
          }
        }
      }
    `;

    let host: Collective, hostAccountant: User, randomUser: User;
    before(async () => {
      const hostAdmin = await fakeUser();
      host = await fakeActiveHost({ admin: hostAdmin });
      hostAccountant = await fakeUser();
      await fakeMember({
        CollectiveId: host.id,
        MemberCollectiveId: hostAccountant.CollectiveId,
        role: MemberRoles.ACCOUNTANT,
      });
      randomUser = await fakeUser();
    });

    it('allows an accountant of the host to see its transaction reports', async () => {
      const result = await graphqlQueryV2(hostReportsQuery, { slug: host.slug }, hostAccountant);
      expect(result.errors).to.not.exist;
      expect(result.data.host.hostTransactionsReports.timeUnit).to.eq('MONTH');
      expect(result.data.host.hostExpensesReport.timeUnit).to.eq('MONTH');
      expect(result.data.host.hostContributionsReport.timeUnit).to.eq('MONTH');
    });

    it('still denies a user without a role on the host', async () => {
      const result = await graphqlQueryV2(hostReportsQuery, { slug: host.slug }, randomUser);
      expect(result.errors).to.exist;
      expect(result.errors).to.have.length(3);
      result.errors!.map(error => {
        expect(error.message).to.include('admin or an accountant');
      });
      const paths = flatten(result.errors!.map(e => e.path));
      expect(paths).to.include('hostExpensesReport');
      expect(paths).to.include('hostTransactionsReports');
      expect(paths).to.include('hostContributionsReport');
    });
  });
});
