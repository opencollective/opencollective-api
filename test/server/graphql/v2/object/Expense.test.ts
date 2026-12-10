import { expect } from 'chai';
import gql from 'fake-tag';

import ActivityTypes from '../../../../../server/constants/activities';
import FEATURE from '../../../../../server/constants/feature';
import roles from '../../../../../server/constants/roles';
import { KYCProviderName } from '../../../../../server/lib/kyc/providers';
import { Expense, TransactionsImportRow } from '../../../../../server/models';
import { KYCVerificationStatus } from '../../../../../server/models/KYCVerification';
import {
  fakeActiveHost,
  fakeActivity,
  fakeCollective,
  fakeExpense,
  fakeKYCVerification,
  fakeMember,
  fakeOrganization,
  fakeTransactionsImport,
  fakeTransactionsImportRow,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const expenseQuery = gql`
  query Expense($id: Int!) {
    expense(expense: { legacyId: $id }) {
      id
      approvedBy {
        legacyId
      }
    }
  }
`;

const expenseKycStatusQuery = gql`
  query ExpenseKYCStatus($id: Int!) {
    expense(expense: { legacyId: $id }) {
      id
      kycStatus {
        payee {
          status
        }
      }
    }
  }
`;

describe('server/graphql/v2/object/Expense', () => {
  before(resetTestDB);

  describe('approvedBy', () => {
    it('should return approvers', async () => {
      const user1 = await fakeUser();
      const user2 = await fakeUser();
      const user3 = await fakeUser();
      const expense = await fakeExpense();

      await fakeActivity({ ExpenseId: expense.id, UserId: user1.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({ ExpenseId: expense.id, UserId: user2.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({ ExpenseId: expense.id, UserId: user3.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });

      const result = await graphqlQueryV2(expenseQuery, { id: expense.id });
      expect(result.data.expense.approvedBy.length).to.eql(3);
      expect(result.data.expense.approvedBy[0].legacyId).to.eql(user1.collective!.id);
      expect(result.data.expense.approvedBy[1].legacyId).to.eql(user2.collective!.id);
      expect(result.data.expense.approvedBy[2].legacyId).to.eql(user3.collective!.id);
    });

    it('should return approvers after last unapproved state', async () => {
      const user1 = await fakeUser();
      const user2 = await fakeUser();
      const user3 = await fakeUser();
      const expense = await fakeExpense();

      await fakeActivity({ ExpenseId: expense.id, UserId: user1.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({ ExpenseId: expense.id, UserId: user2.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({ ExpenseId: expense.id, UserId: user3.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({
        ExpenseId: expense.id,
        UserId: user2.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_UNAPPROVED,
      });
      await fakeActivity({ ExpenseId: expense.id, UserId: user2.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });

      const result = await graphqlQueryV2(expenseQuery, { id: expense.id });
      expect(result.data.expense.approvedBy.length).to.eql(1);
      expect(result.data.expense.approvedBy[0].legacyId).to.eql(user2.collective!.id);
    });

    it('should return approvers after last re approval requested state', async () => {
      const user1 = await fakeUser();
      const user2 = await fakeUser();
      const user3 = await fakeUser();
      const expense = await fakeExpense();

      await fakeActivity({ ExpenseId: expense.id, UserId: user1.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({ ExpenseId: expense.id, UserId: user2.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({ ExpenseId: expense.id, UserId: user3.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({
        ExpenseId: expense.id,
        UserId: user2.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_RE_APPROVAL_REQUESTED,
      });
      await fakeActivity({ ExpenseId: expense.id, UserId: user2.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });

      const result = await graphqlQueryV2(expenseQuery, { id: expense.id });
      expect(result.data.expense.approvedBy.length).to.eql(1);
      expect(result.data.expense.approvedBy[0].legacyId).to.eql(user2.collective!.id);
    });

    it('should return approvers after last rejection state', async () => {
      const user1 = await fakeUser();
      const user2 = await fakeUser();
      const user3 = await fakeUser();
      const expense = await fakeExpense();

      await fakeActivity({ ExpenseId: expense.id, UserId: user1.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({ ExpenseId: expense.id, UserId: user2.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({ ExpenseId: expense.id, UserId: user3.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });
      await fakeActivity({
        ExpenseId: expense.id,
        UserId: user2.id,
        type: ActivityTypes.COLLECTIVE_EXPENSE_REJECTED,
      });
      await fakeActivity({ ExpenseId: expense.id, UserId: user2.id, type: ActivityTypes.COLLECTIVE_EXPENSE_APPROVED });

      const result = await graphqlQueryV2(expenseQuery, { id: expense.id });
      expect(result.data.expense.approvedBy.length).to.eql(1);
      expect(result.data.expense.approvedBy[0].legacyId).to.eql(user2.collective!.id);
    });
  });

  describe('kycStatus', () => {
    it('returns payee KYC status as VERIFIED for a verified individual', async () => {
      const admin = await fakeUser();
      const host = await fakeOrganization({
        admin,
        hasMoneyManagement: true,
        data: {
          isFirstPartyHost: true,
          features: { [FEATURE.KYC]: true },
        },
      });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: payee.collective!.id,
        CollectiveId: account.id,
      });

      await fakeKYCVerification({
        CollectiveId: payee.collective!.id,
        RequestedByCollectiveId: host.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.VERIFIED,
      });

      const result = await graphqlQueryV2(expenseKycStatusQuery, { id: expense.id }, admin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expense.kycStatus).to.exist;
      expect(result.data.expense.kycStatus.payee.status).to.equal('VERIFIED');
    });

    it('returns payee KYC status as PENDING when verification is not completed', async () => {
      const admin = await fakeUser();
      const host = await fakeOrganization({
        admin,
        hasMoneyManagement: true,
        data: {
          isFirstPartyHost: true,
          features: { [FEATURE.KYC]: true },
        },
      });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: payee.collective!.id,
        CollectiveId: account.id,
      });

      await fakeKYCVerification({
        CollectiveId: payee.collective!.id,
        RequestedByCollectiveId: host.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.PENDING,
      });

      const result = await graphqlQueryV2(expenseKycStatusQuery, { id: expense.id }, admin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expense.kycStatus).to.exist;
      expect(result.data.expense.kycStatus.payee.status).to.equal('PENDING');
    });

    it('returns payee KYC status as NOT_REQUESTED when there is no verification', async () => {
      const admin = await fakeUser();
      const host = await fakeOrganization({
        admin,
        hasMoneyManagement: true,
        data: {
          isFirstPartyHost: true,
          features: { [FEATURE.KYC]: true },
        },
      });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: payee.collective!.id,
        CollectiveId: account.id,
      });

      const result = await graphqlQueryV2(expenseKycStatusQuery, { id: expense.id }, admin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expense.kycStatus).to.exist;
      expect(result.data.expense.kycStatus.payee.status).to.equal('NOT_REQUESTED');
    });

    it('returns null kycStatus if host has no KYC feature', async () => {
      const admin = await fakeUser();
      const host = await fakeOrganization({
        admin,
        hasMoneyManagement: true,
      });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: payee.collective!.id,
        CollectiveId: account.id,
      });

      await fakeKYCVerification({
        CollectiveId: payee.collective!.id,
        RequestedByCollectiveId: host.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.VERIFIED,
      });

      const result = await graphqlQueryV2(expenseKycStatusQuery, { id: expense.id }, admin);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expense.kycStatus).to.be.null;
    });

    it('returns null kycStatus if user is not authenticated', async () => {
      const admin = await fakeUser();
      const host = await fakeOrganization({
        admin,
        hasMoneyManagement: true,
        data: {
          isFirstPartyHost: true,
          features: { [FEATURE.KYC]: true },
        },
      });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: payee.collective!.id,
        CollectiveId: account.id,
      });

      await fakeKYCVerification({
        CollectiveId: payee.collective!.id,
        RequestedByCollectiveId: host.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.VERIFIED,
      });

      const result = await graphqlQueryV2(expenseKycStatusQuery, { id: expense.id });
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expense.kycStatus).to.be.null;
    });

    it('returns null kycStatus if user is not a host admin', async () => {
      const admin = await fakeUser();
      const otherUser = await fakeUser();
      const host = await fakeOrganization({
        admin,
        hasMoneyManagement: true,
        data: {
          isFirstPartyHost: true,
          features: { [FEATURE.KYC]: true },
        },
      });
      const account = await fakeCollective({ HostCollectiveId: host.id });
      const payee = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: payee.collective!.id,
        CollectiveId: account.id,
      });

      await fakeKYCVerification({
        CollectiveId: payee.collective!.id,
        RequestedByCollectiveId: host.id,
        provider: KYCProviderName.MANUAL,
        status: KYCVerificationStatus.VERIFIED,
      });

      const result = await graphqlQueryV2(expenseKycStatusQuery, { id: expense.id }, otherUser);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expense.kycStatus).to.be.null;
    });
  });

  describe('transactionImportRow', () => {
    const transactionImportRowQuery = gql`
      query Expense($id: Int!) {
        expense(expense: { legacyId: $id }) {
          id
          transactionImportRow {
            id
          }
        }
      }
    `;

    it('host accountant can see the transaction import row', async () => {
      const hostAdmin = await fakeUser();
      const hostAccountant = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin.collective });
      await fakeMember({
        CollectiveId: host.id,
        MemberCollectiveId: hostAccountant.CollectiveId,
        role: roles.ACCOUNTANT,
      });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
      await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id, ExpenseId: expense.id });

      const result = await graphqlQueryV2(transactionImportRowQuery, { id: expense.id }, hostAccountant);
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.expense.transactionImportRow).to.not.be.null;
    });

    describe('when the account moves to another host', () => {
      const transactionImportRowWithImportQuery = gql`
        query Expense($id: Int!) {
          expense(expense: { legacyId: $id }) {
            id
            transactionImportRow {
              id
              publicId
              rawValue
              transactionsImport {
                id
                rows {
                  totalCount
                  nodes {
                    id
                    rawValue
                  }
                }
              }
            }
          }
        }
      `;

      let importOwnerAdmin,
        importOwnerAccountant,
        newHostAdmin,
        newHostAccountant,
        expense: Expense,
        row: TransactionsImportRow;

      before(async () => {
        [importOwnerAdmin, importOwnerAccountant, newHostAdmin, newHostAccountant] = await Promise.all([
          fakeUser(),
          fakeUser(),
          fakeUser(),
          fakeUser(),
        ]);
        const importOwner = await fakeActiveHost({ admin: importOwnerAdmin.collective });
        await fakeMember({
          CollectiveId: importOwner.id,
          MemberCollectiveId: importOwnerAccountant.CollectiveId,
          role: roles.ACCOUNTANT,
        });
        const newHost = await fakeActiveHost({ admin: newHostAdmin.collective });
        await fakeMember({
          CollectiveId: newHost.id,
          MemberCollectiveId: newHostAccountant.CollectiveId,
          role: roles.ACCOUNTANT,
        });

        const collective = await fakeCollective({ HostCollectiveId: importOwner.id, approvedAt: new Date() });
        expense = await fakeExpense({ CollectiveId: collective.id, status: 'PENDING' });
        const transactionsImport = await fakeTransactionsImport({ CollectiveId: importOwner.id });
        row = await fakeTransactionsImportRow({
          TransactionsImportId: transactionsImport.id,
          ExpenseId: expense.id,
          rawValue: { counterparty: 'Linked counterparty' },
        });
        await fakeTransactionsImportRow({
          TransactionsImportId: transactionsImport.id,
          rawValue: { counterparty: 'Other counterparty' },
        });

        // Admins and accountants of the import owner can see the row while it hosts the account
        for (const user of [importOwnerAdmin, importOwnerAccountant]) {
          const result = await graphqlQueryV2(transactionImportRowWithImportQuery, { id: expense.id }, user);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.expense.transactionImportRow.publicId).to.eq(row.publicId);
        }

        await collective.update({ HostCollectiveId: newHost.id, approvedAt: new Date() });
      });

      it('admins and accountants of the new host cannot see the row of an import owned by the previous host', async () => {
        for (const user of [newHostAdmin, newHostAccountant]) {
          const result = await graphqlQueryV2(transactionImportRowWithImportQuery, { id: expense.id }, user);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          expect(result.data.expense.transactionImportRow).to.be.null;
        }
      });

      it('admins and accountants of the import owner can see the row and its import', async () => {
        for (const user of [importOwnerAdmin, importOwnerAccountant]) {
          const result = await graphqlQueryV2(transactionImportRowWithImportQuery, { id: expense.id }, user);
          result.errors && console.error(result.errors);
          expect(result.errors).to.not.exist;
          const importRow = result.data.expense.transactionImportRow;
          expect(importRow.publicId).to.eq(row.publicId);
          expect(importRow.rawValue).to.deep.eq({ counterparty: 'Linked counterparty' });
          expect(importRow.transactionsImport.rows.totalCount).to.eq(2);
          expect(importRow.transactionsImport.rows.nodes.map(node => node.rawValue.counterparty)).to.have.members([
            'Linked counterparty',
            'Other counterparty',
          ]);
        }
      });
    });
  });
});
