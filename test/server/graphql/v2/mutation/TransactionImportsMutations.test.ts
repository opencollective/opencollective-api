import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { Plaid } from 'plaid';
import sinon from 'sinon';

import { Service } from '../../../../../server/constants/connected-account';
import OrderStatuses from '../../../../../server/constants/order-status';
import PlatformConstants from '../../../../../server/constants/platform';
import { idEncode } from '../../../../../server/graphql/v2/identifiers';
import { sessionCache } from '../../../../../server/lib/cache';
import * as GoCardlessConnect from '../../../../../server/lib/gocardless/connect';
import { EntityPublicId, EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import * as PlaidClient from '../../../../../server/lib/plaid/client';
import twoFactorAuthLib from '../../../../../server/lib/two-factor-authentication';
import models, { ConnectedAccount } from '../../../../../server/models';
import { makePlaidClientStub, PlaidClientStub } from '../../../../mocks/plaid';
import {
  fakeAccountingCategory,
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  fakeOrder,
  fakePlatformSubscription,
  fakeTransactionsImport,
  fakeTransactionsImportRow,
  fakeUploadedFile,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetCaches } from '../../../../utils';

describe('server/graphql/v2/mutation/TransactionImportsMutations', () => {
  let platform;
  let sandbox: sinon.SinonSandbox;
  let stubPlaidAPI: PlaidClientStub;

  before(async () => {
    sandbox = sinon.createSandbox();

    // Create platform profile if needed to make sure we can have root users
    platform = await models.Collective.findByPk(PlatformConstants.PlatformCollectiveId);
    if (!platform) {
      platform = await fakeCollective({ id: PlatformConstants.PlatformCollectiveId });
    }
  });

  beforeEach(async () => {
    // Stub plaid
    stubPlaidAPI = makePlaidClientStub(sandbox);
    sandbox
      .stub(PlaidClient, 'getPlaidClient')
      .returns(stubPlaidAPI as unknown as ReturnType<typeof PlaidClient.getPlaidClient>);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('importTransactions', () => {
    const IMPORT_TRANSACTIONS_MUTATION = gql`
      mutation ImportTransactions($id: NonEmptyString!, $data: [TransactionsImportRowCreateInput!]!) {
        importTransactions(id: $id, data: $data) {
          id
        }
      }
    `;

    const rows = [
      {
        sourceId: 'row-1',
        description: 'Row 1',
        date: '2024-01-01T00:00:00Z',
        amount: { valueInCents: 1000, currency: 'USD' },
      },
      {
        sourceId: 'row-2',
        description: 'Row 2',
        date: '2024-01-02T00:00:00Z',
        amount: { valueInCents: 2000, currency: 'USD' },
      },
    ];

    afterEach(async () => {
      await resetCaches();
    });

    it('counts the imported rows against the hourly rows limit', async () => {
      const user = await fakeUser();
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: user.CollectiveId });
      const result = await graphqlQueryV2(
        IMPORT_TRANSACTIONS_MUTATION,
        { id: idEncode(transactionsImport.id, 'transactions-import'), data: rows },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(await sessionCache.get(`transactions-imports-rows-${user.id}`)).to.eq(2);
    });

    it('rejects a malformed amount without counting the rows or the import', async () => {
      const user = await fakeUser();
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: user.CollectiveId });
      const result = await graphqlQueryV2(
        IMPORT_TRANSACTIONS_MUTATION,
        {
          id: idEncode(transactionsImport.id, 'transactions-import'),
          data: [rows[0], { ...rows[1], amount: { currency: 'USD' } }],
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.include('You must either set a `value` or a `valueInCents`');
      expect(await sessionCache.get(`transactions-imports-rows-${user.id}`)).to.be.undefined;
      expect(await sessionCache.get(`transactions-imports-${user.id}`)).to.be.undefined;
    });

    it('rejects a missing currency without counting the rows or the import', async () => {
      const user = await fakeUser();
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: user.CollectiveId });
      const result = await graphqlQueryV2(
        IMPORT_TRANSACTIONS_MUTATION,
        {
          id: idEncode(transactionsImport.id, 'transactions-import'),
          data: [rows[0], { ...rows[1], amount: { valueInCents: 2000 } }],
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.eq('A currency is required for the amount of row row-2');
      expect(await sessionCache.get(`transactions-imports-rows-${user.id}`)).to.be.undefined;
      expect(await sessionCache.get(`transactions-imports-${user.id}`)).to.be.undefined;
    });

    it('gives the rows back when the imports per hour limit is reached', async () => {
      const user = await fakeUser();
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: user.CollectiveId });
      await sessionCache.set(`transactions-imports-${user.id}`, config.limits.transactionsImports.perHourPerUser, 3600);
      const result = await graphqlQueryV2(
        IMPORT_TRANSACTIONS_MUTATION,
        { id: idEncode(transactionsImport.id, 'transactions-import'), data: rows },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.eq('You have reached the limit of transactions imports per hour');
      expect(await sessionCache.get(`transactions-imports-rows-${user.id}`)).to.eq(0);
    });
  });

  describe('deleteTransactionsImport', () => {
    const DELETE_TRANSACTIONS_IMPORT_MUTATION = gql`
      mutation DeleteTransactionsImport($id: NonEmptyString!) {
        deleteTransactionsImport(id: $id)
      }
    `;

    it('should return an error if the transactions import does not exist', async () => {
      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const result = await graphqlQueryV2(
        DELETE_TRANSACTIONS_IMPORT_MUTATION,
        { id: idEncode(9999, 'transactions-import') },
        remoteUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Import not found');
    });

    it('must be an admin of the account', async () => {
      const remoteUser = await fakeUser();
      const transactionsImport = await fakeTransactionsImport();
      const result = await graphqlQueryV2(
        DELETE_TRANSACTIONS_IMPORT_MUTATION,
        { id: idEncode(transactionsImport.id, 'transactions-import') },
        remoteUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('You need to be an admin of the account to delete an import');
    });

    it('should delete a transactions import and all its rows', async () => {
      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const transactionsImport = await fakeTransactionsImport({ type: 'MANUAL' });
      const row = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });
      const otherImportRow = await fakeTransactionsImportRow();
      await transactionsImport.collective.addUserWithRole(remoteUser, 'ADMIN');
      const result = await graphqlQueryV2(
        DELETE_TRANSACTIONS_IMPORT_MUTATION,
        { id: idEncode(transactionsImport.id, 'transactions-import') },
        remoteUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.deleteTransactionsImport).to.be.true;

      await row.reload({ paranoid: false });
      expect(row.deletedAt).to.not.be.null;

      await otherImportRow.reload({ paranoid: false });
      expect(otherImportRow.deletedAt).to.be.null;
    });

    it('should delete associated uploaded file for CSV imports', async () => {
      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const uploadedFile = await fakeUploadedFile();
      const transactionsImport = await fakeTransactionsImport({ type: 'CSV', UploadedFileId: uploadedFile.id });
      await transactionsImport.collective.addUserWithRole(remoteUser, 'ADMIN');
      const result = await graphqlQueryV2(
        DELETE_TRANSACTIONS_IMPORT_MUTATION,
        { id: idEncode(transactionsImport.id, 'transactions-import') },
        remoteUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.deleteTransactionsImport).to.be.true;
      await uploadedFile.reload({ paranoid: false });
      expect(uploadedFile.deletedAt).to.not.be.null;
    });

    it('if the account is plaid, 2FA must be required and connected account must me deleted', async () => {
      // Stub methods
      const twoFactorStub = sandbox.stub(twoFactorAuthLib, 'enforceForAccount').resolves();
      stubPlaidAPI.item.remove = sandbox.stub().resolves({});

      // Call the mutation
      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const connectedAccount = await fakeConnectedAccount({ service: Service.PLAID });
      const transactionsImport = await fakeTransactionsImport({
        type: 'PLAID',
        ConnectedAccountId: connectedAccount.id,
      });
      await transactionsImport.collective.addUserWithRole(remoteUser, 'ADMIN');
      const result = await graphqlQueryV2(
        DELETE_TRANSACTIONS_IMPORT_MUTATION,
        { id: idEncode(transactionsImport.id, 'transactions-import') },
        remoteUser,
      );

      // Check results
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.deleteTransactionsImport).to.be.true;
      expect(stubPlaidAPI.item.remove).to.have.been.calledOnce;
      const deletedAccount = await ConnectedAccount.findByPk(connectedAccount.id);
      expect(deletedAccount).to.be.null;

      // Check that the transactions import was deleted
      await transactionsImport.reload({ paranoid: false });
      expect(transactionsImport.deletedAt).to.not.be.null;

      // Check 2FA
      expect(twoFactorStub).to.have.been.calledOnce;
    });
  });

  describe('editTransactionsImport', () => {
    const EDIT_TRANSACTIONS_IMPORT_MUTATION = gql`
      mutation EditTransactionsImport($id: NonEmptyString!, $name: NonEmptyString, $source: NonEmptyString) {
        editTransactionsImport(id: $id, name: $name, source: $source) {
          id
          name
          source
        }
      }
    `;

    it('should return an error if the transactions import does not exist', async () => {
      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const result = await graphqlQueryV2(
        EDIT_TRANSACTIONS_IMPORT_MUTATION,
        { id: idEncode(9999, 'transactions-import'), name: 'New Name' },
        remoteUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Import not found');
    });

    it('must be an admin of the account', async () => {
      const remoteUser = await fakeUser();
      const transactionsImport = await fakeTransactionsImport();
      const result = await graphqlQueryV2(
        EDIT_TRANSACTIONS_IMPORT_MUTATION,
        { id: idEncode(transactionsImport.id, 'transactions-import'), name: 'New Name' },
        remoteUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('You need to be an admin of the account to edit an import');
    });

    it('should edit a transactions import', async () => {
      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const transactionsImport = await fakeTransactionsImport();
      await transactionsImport.collective.addUserWithRole(remoteUser, 'ADMIN');
      const result = await graphqlQueryV2(
        EDIT_TRANSACTIONS_IMPORT_MUTATION,
        { id: idEncode(transactionsImport.id, 'transactions-import'), name: 'New Name', source: 'New Source' },
        remoteUser,
      );
      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.editTransactionsImport).to.containSubset({
        id: idEncode(transactionsImport.id, 'transactions-import'),
        name: 'New Name',
        source: 'New Source',
      });
    });

    it('accepts publicId when editing a transactions import', async () => {
      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const transactionsImport = await fakeTransactionsImport();
      await transactionsImport.collective.addUserWithRole(remoteUser, 'ADMIN');

      const publicId =
        `${EntityShortIdPrefix.TransactionsImport}_${transactionsImport.id}` as EntityPublicId<EntityShortIdPrefix.TransactionsImport>;
      await transactionsImport.update({ publicId });

      const result = await graphqlQueryV2(
        EDIT_TRANSACTIONS_IMPORT_MUTATION,
        { id: publicId, name: 'New Name 2', source: 'New Source 2' },
        remoteUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.editTransactionsImport.name).to.equal('New Name 2');
      expect(result.data.editTransactionsImport.source).to.equal('New Source 2');
    });

    it('stamps the balance accounting category when linking rows to orders and expenses', async () => {
      const remoteUser = await fakeUser();
      const host = await fakeActiveHost({ admin: remoteUser });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
      const transactionsImport = await fakeTransactionsImport({
        CollectiveId: host.id,
        type: 'PLAID',
        settings: { balanceAccountingCategories: { 'plaid-acc-1': category.id } },
      });
      const orderRow = await fakeTransactionsImportRow({
        TransactionsImportId: transactionsImport.id,
        accountId: 'plaid-acc-1',
      });
      const expenseRow = await fakeTransactionsImportRow({
        TransactionsImportId: transactionsImport.id,
        accountId: 'plaid-acc-1',
      });
      const order = await fakeOrder({ CollectiveId: collective.id, status: OrderStatuses.PAID });
      const expense = await fakeExpense({ CollectiveId: collective.id });

      const result = await graphqlQueryV2(
        gql`
          mutation UpdateTransactionsImportRows(
            $rows: [TransactionsImportRowUpdateInput!]!
            $action: TransactionsImportRowAction!
          ) {
            updateTransactionsImportRows(rows: $rows, action: $action) {
              rows {
                id
                status
              }
            }
          }
        `,
        {
          action: 'UPDATE_ROWS',
          rows: [
            { id: idEncode(orderRow.id, 'transactions-import-row'), order: { legacyId: order.id } },
            { id: idEncode(expenseRow.id, 'transactions-import-row'), expense: { legacyId: expense.id } },
          ],
        },
        remoteUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await Promise.all([order.reload(), expense.reload()]);
      expect(order.BalanceAccountingCategoryId).to.eq(category.id);
      expect(expense.BalanceAccountingCategoryId).to.eq(category.id);
    });

    it('can associate an expense to multiple import rows', async () => {
      const remoteUser = await fakeUser();
      const host = await fakeActiveHost({ admin: remoteUser });
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });

      // Create multiple import rows
      const row1 = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });
      const row2 = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });
      const row3 = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });

      // Create an expense
      const expense = await fakeExpense({ CollectiveId: transactionsImport.CollectiveId });

      // Update the rows to associate them with the expense
      const UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION = gql`
        mutation UpdateTransactionsImportRows(
          $rows: [TransactionsImportRowUpdateInput!]!
          $action: TransactionsImportRowAction!
        ) {
          updateTransactionsImportRows(rows: $rows, action: $action) {
            rows {
              id
              status
              expense {
                id
                legacyId
              }
            }
          }
        }
      `;

      const result = await graphqlQueryV2(
        UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION,
        {
          action: 'UPDATE_ROWS',
          rows: [
            { id: idEncode(row1.id, 'transactions-import-row'), expense: { legacyId: expense.id } },
            { id: idEncode(row2.id, 'transactions-import-row'), expense: { legacyId: expense.id } },
          ],
        },
        remoteUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.updateTransactionsImportRows.rows).to.have.length(2);

      // Verify all rows are now linked to the expense
      result.data.updateTransactionsImportRows.rows.forEach(row => {
        expect(row.status).to.equal('LINKED');
        expect(row.expense.legacyId).to.equal(expense.id);
      });

      // Verify the database state
      await Promise.all([row1.reload(), row2.reload()]);

      expect(row1.ExpenseId).to.equal(expense.id);
      expect(row2.ExpenseId).to.equal(expense.id);
      expect(row1.status).to.equal('LINKED');
      expect(row2.status).to.equal('LINKED');

      // Let's associate a new one with a separate mutation
      const result2 = await graphqlQueryV2(
        UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION,
        {
          action: 'UPDATE_ROWS',
          rows: [{ id: idEncode(row3.id, 'transactions-import-row'), expense: { legacyId: expense.id } }],
        },
        remoteUser,
      );

      result2.errors && console.error(result2.errors);
      expect(result2.errors).to.not.exist;

      await row3.reload();
      expect(row3.status).to.equal('LINKED');
      expect(row3.ExpenseId).to.equal(expense.id);
    });

    it('can associate an order to multiple import rows', async () => {
      const remoteUser = await fakeUser();
      const host = await fakeActiveHost({ admin: remoteUser });
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });

      // Create multiple import rows
      const row1 = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });
      const row2 = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });
      const row3 = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });

      // Create an order
      const order = await fakeOrder({ CollectiveId: transactionsImport.CollectiveId });

      // Update the rows to associate them with the order
      const UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION = gql`
        mutation UpdateTransactionsImportRows(
          $rows: [TransactionsImportRowUpdateInput!]!
          $action: TransactionsImportRowAction!
        ) {
          updateTransactionsImportRows(rows: $rows, action: $action) {
            rows {
              id
              status
              order {
                id
                legacyId
              }
            }
          }
        }
      `;

      const result = await graphqlQueryV2(
        UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION,
        {
          action: 'UPDATE_ROWS',
          rows: [
            { id: idEncode(row1.id, 'transactions-import-row'), order: { legacyId: order.id } },
            { id: idEncode(row2.id, 'transactions-import-row'), order: { legacyId: order.id } },
          ],
        },
        remoteUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.updateTransactionsImportRows.rows).to.have.length(2);

      // Verify all rows are now linked to the order
      result.data.updateTransactionsImportRows.rows.forEach(row => {
        expect(row.status).to.equal('LINKED');
        expect(row.order.legacyId).to.equal(order.id);
      });

      // Verify the database state
      await row1.reload();
      await row2.reload();

      expect(row1.OrderId).to.equal(order.id);
      expect(row2.OrderId).to.equal(order.id);
      expect(row1.status).to.equal('LINKED');
      expect(row2.status).to.equal('LINKED');

      // Let's associate a new one with a separate mutation
      const result2 = await graphqlQueryV2(
        UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION,
        {
          action: 'UPDATE_ROWS',
          rows: [{ id: idEncode(row3.id, 'transactions-import-row'), order: { legacyId: order.id } }],
        },
        remoteUser,
      );

      result2.errors && console.error(result2.errors);
      expect(result2.errors).to.not.exist;

      await row3.reload();
      expect(row3.OrderId).to.equal(order.id);
      expect(row3.status).to.equal('LINKED');
    });
  });

  describe('generateGoCardlessLink', () => {
    const GENERATE_GOCARDLESS_LINK_MUTATION = gql`
      mutation GenerateGoCardlessLink($input: GoCardlessLinkInput!, $host: AccountReferenceInput!) {
        generateGoCardlessLink(input: $input, host: $host) {
          id
          institutionId
          link
          redirect
        }
      }
    `;

    it('should generate a GoCardless link successfully', async () => {
      // Stub the GoCardless connect function
      const mockLink = {
        id: 'test-requisition-id',
        // eslint-disable-next-line camelcase
        institution_id: 'test-institution-id',
        link: 'https://ob.gocardless.com/psd2/start/test-id/test-institution',
        redirect: 'https://opencollective.com/services/gocardless/callback',
      };
      sandbox.stub(GoCardlessConnect, 'createGoCardlessLink').resolves(mockLink);

      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const host = await fakeActiveHost({ admin: remoteUser });
      await fakePlatformSubscription({
        CollectiveId: host.id,
        plan: { features: { OFF_PLATFORM_TRANSACTIONS: true } },
      });
      const result = await graphqlQueryV2(
        GENERATE_GOCARDLESS_LINK_MUTATION,
        {
          host: {
            legacyId: host.id,
          },
          input: {
            institutionId: 'test-institution-id',
            maxHistoricalDays: 90,
            accessValidForDays: 180,
            userLanguage: 'en',
          },
        },
        remoteUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.generateGoCardlessLink).to.containSubset({
        id: 'test-requisition-id',
        institutionId: 'test-institution-id',
        link: 'https://ob.gocardless.com/psd2/start/test-id/test-institution',
        redirect: 'https://opencollective.com/services/gocardless/callback',
      });
    });

    it('should handle GoCardless API errors', async () => {
      // Stub the GoCardless connect function to throw an error
      sandbox.stub(GoCardlessConnect, 'createGoCardlessLink').rejects(new Error('GoCardless API error'));

      const remoteUser = await fakeUser({ data: { isRoot: true } });
      const host = await fakeActiveHost({ admin: remoteUser });
      await fakePlatformSubscription({
        CollectiveId: host.id,
        plan: { features: { OFF_PLATFORM_TRANSACTIONS: true } },
      });
      const result = await graphqlQueryV2(
        GENERATE_GOCARDLESS_LINK_MUTATION,
        {
          host: {
            legacyId: host.id,
          },
          input: {
            institutionId: 'test-institution-id',
          },
        },
        remoteUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.include('GoCardless API error');
    });
  });

  describe('updateTransactionsImportRows - UNLINK', () => {
    const UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION = gql`
      mutation UpdateTransactionsImportRows(
        $rows: [TransactionsImportRowUpdateInput!]!
        $action: TransactionsImportRowAction!
      ) {
        updateTransactionsImportRows(rows: $rows, action: $action) {
          rows {
            id
            status
            expense {
              id
              legacyId
            }
            order {
              id
              legacyId
            }
          }
        }
      }
    `;

    it('should revert a row linked to an expense', async () => {
      const remoteUser = await fakeUser();
      const host = await fakeActiveHost({ admin: remoteUser });
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
      const row = await fakeTransactionsImportRow({
        TransactionsImportId: transactionsImport.id,
        status: 'LINKED',
      });
      const expense = await fakeExpense({
        CollectiveId: transactionsImport.CollectiveId,
        status: 'PAID',
      });
      await row.update({ ExpenseId: expense.id });

      const result = await graphqlQueryV2(
        UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION,
        {
          action: 'UNLINK',
          rows: [{ id: idEncode(row.id, 'transactions-import-row') }],
        },
        remoteUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.updateTransactionsImportRows.rows).to.have.length(1);
      expect(result.data.updateTransactionsImportRows.rows[0].status).to.equal('PENDING');
      expect(result.data.updateTransactionsImportRows.rows[0].expense).to.be.null;

      await row.reload();
      expect(row.status).to.equal('PENDING');
      expect(row.ExpenseId).to.be.null;

      // Verify expense still exists
      const expenseStillExists = await models.Expense.findByPk(expense.id);
      expect(expenseStillExists).to.not.be.null;
    });

    it('should revert a row linked to an order', async () => {
      const remoteUser = await fakeUser();
      const host = await fakeActiveHost({ admin: remoteUser });
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
      const row = await fakeTransactionsImportRow({
        TransactionsImportId: transactionsImport.id,
        status: 'LINKED',
      });
      const order = await fakeOrder({
        CollectiveId: transactionsImport.CollectiveId,
        status: OrderStatuses.PAID,
      });
      await row.update({ OrderId: order.id });

      const result = await graphqlQueryV2(
        UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION,
        {
          action: 'UNLINK',
          rows: [{ id: idEncode(row.id, 'transactions-import-row') }],
        },
        remoteUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.updateTransactionsImportRows.rows).to.have.length(1);
      expect(result.data.updateTransactionsImportRows.rows[0].status).to.equal('PENDING');
      expect(result.data.updateTransactionsImportRows.rows[0].order).to.be.null;

      await row.reload();
      expect(row.status).to.equal('PENDING');
      expect(row.OrderId).to.be.null;

      // Verify order still exists
      const orderStillExists = await models.Order.findByPk(order.id);
      expect(orderStillExists).to.not.be.null;
    });

    it('should return an error if no linked rows found', async () => {
      const remoteUser = await fakeUser();
      const host = await fakeActiveHost({ admin: remoteUser });
      const transactionsImport = await fakeTransactionsImport({ CollectiveId: host.id });
      const row = await fakeTransactionsImportRow({
        TransactionsImportId: transactionsImport.id,
        status: 'PENDING',
      });

      const result = await graphqlQueryV2(
        UPDATE_TRANSACTIONS_IMPORT_ROWS_MUTATION,
        {
          action: 'UNLINK',
          rows: [{ id: idEncode(row.id, 'transactions-import-row') }],
        },
        remoteUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Some rows are not linked');
    });
  });

  describe('setTransactionsImportAccountBalanceAccountingCategory', () => {
    const SET_BALANCE_CATEGORY_MUTATION = gql`
      mutation SetTransactionsImportAccountBalanceAccountingCategory(
        $transactionsImport: TransactionsImportReferenceInput!
        $importedAccountId: NonEmptyString!
        $accountingCategory: AccountingCategoryReferenceInput
      ) {
        setTransactionsImportAccountBalanceAccountingCategory(
          transactionsImport: $transactionsImport
          importedAccountId: $importedAccountId
          accountingCategory: $accountingCategory
        ) {
          id
          institutionAccounts {
            id
            balanceAccountingCategory {
              id
              code
            }
          }
        }
      }
    `;

    const fakePlaidImport = (hostId: number) =>
      fakeTransactionsImport({
        CollectiveId: hostId,
        type: 'PLAID',
        data: {
          plaid: {
            availableAccounts: [
              {
                accountId: 'plaid-acc-1',
                mask: '0444',
                name: 'Checking',
                officialName: 'Checking',
                subtype: Plaid.AccountSubtype.Checking,
                type: Plaid.AccountType.Depository,
              },
            ],
          },
        },
      });

    it('sets, exposes and unsets the category on a bank sub-account', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const transactionsImport = await fakePlaidImport(host.id);
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT', code: '1051' });

      const result = await graphqlQueryV2(
        SET_BALANCE_CATEGORY_MUTATION,
        {
          transactionsImport: { id: idEncode(transactionsImport.id, 'transactions-import-row') },
          importedAccountId: 'plaid-acc-1',
          accountingCategory: { id: idEncode(category.id, 'accounting-category') },
        },
        admin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const accounts = result.data.setTransactionsImportAccountBalanceAccountingCategory.institutionAccounts;
      expect(accounts[0].balanceAccountingCategory.code).to.eq('1051');
      await transactionsImport.reload();
      expect(transactionsImport.settings.balanceAccountingCategories).to.deep.eq({ 'plaid-acc-1': category.id });

      // Unset
      const unsetResult = await graphqlQueryV2(
        SET_BALANCE_CATEGORY_MUTATION,
        {
          transactionsImport: { id: idEncode(transactionsImport.id, 'transactions-import-row') },
          importedAccountId: 'plaid-acc-1',
          accountingCategory: null,
        },
        admin,
      );
      expect(unsetResult.errors).to.not.exist;
      await transactionsImport.reload();
      expect(transactionsImport.settings.balanceAccountingCategories).to.deep.eq({});
    });

    it('rejects invalid categories, unknown accounts and non-admins', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const transactionsImport = await fakePlaidImport(host.id);
      const category = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'BALANCE_ACCOUNT' });
      const importRef = { id: idEncode(transactionsImport.id, 'transactions-import-row') };

      // Wrong kind
      const expenseCategory = await fakeAccountingCategory({ CollectiveId: host.id, kind: 'EXPENSE' });
      const wrongKind = await graphqlQueryV2(
        SET_BALANCE_CATEGORY_MUTATION,
        {
          transactionsImport: importRef,
          importedAccountId: 'plaid-acc-1',
          accountingCategory: { id: idEncode(expenseCategory.id, 'accounting-category') },
        },
        admin,
      );
      expect(wrongKind.errors[0].message).to.eq('This accounting category is not a balance or clearing account');

      // Foreign category
      const foreignCategory = await fakeAccountingCategory({ kind: 'BALANCE_ACCOUNT' });
      const foreign = await graphqlQueryV2(
        SET_BALANCE_CATEGORY_MUTATION,
        {
          transactionsImport: importRef,
          importedAccountId: 'plaid-acc-1',
          accountingCategory: { id: idEncode(foreignCategory.id, 'accounting-category') },
        },
        admin,
      );
      expect(foreign.errors[0].message).to.eq('This accounting category is not allowed for this host');

      // Unknown account
      const unknownAccount = await graphqlQueryV2(
        SET_BALANCE_CATEGORY_MUTATION,
        {
          transactionsImport: importRef,
          importedAccountId: 'nope',
          accountingCategory: { id: idEncode(category.id, 'accounting-category') },
        },
        admin,
      );
      expect(unknownAccount.errors[0].message).to.eq('Account nope does not exist on this import');

      // Non-admin
      const randomUser = await fakeUser();
      const nonAdmin = await graphqlQueryV2(
        SET_BALANCE_CATEGORY_MUTATION,
        {
          transactionsImport: importRef,
          importedAccountId: 'plaid-acc-1',
          accountingCategory: { id: idEncode(category.id, 'accounting-category') },
        },
        randomUser,
      );
      expect(nonAdmin.errors[0].message).to.eq('You need to be an admin of the account to edit an import');
    });
  });
});
