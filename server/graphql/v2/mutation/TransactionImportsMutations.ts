import config from 'config';
import type { Request } from 'express';
import { GraphQLBoolean, GraphQLList, GraphQLNonNull, GraphQLObjectType } from 'graphql';
import { GraphQLJSONObject, GraphQLNonEmptyString } from 'graphql-scalars';
import GraphQLUpload from 'graphql-upload/GraphQLUpload.mjs';
import { isEmpty, keyBy, mapValues, omit, pick, truncate } from 'lodash';

import { applyBalanceAccountingCategoryFromImportRow } from '../../../lib/accounting/categorization/balance-accounts';
import { disconnectGoCardlessAccount } from '../../../lib/gocardless/connect';
import { GoCardlessRateLimitError, syncGoCardlessAccount } from '../../../lib/gocardless/sync';
import { disconnectPlaidAccount } from '../../../lib/plaid/connect';
import { requestPlaidAccountSync } from '../../../lib/plaid/sync';
import RateLimit from '../../../lib/rate-limit';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import {
  Collective,
  ConnectedAccount,
  Op,
  sequelize,
  TransactionsImport,
  TransactionsImportRow,
  UploadedFile,
} from '../../../models';
import { checkIsValidBalanceAccountingCategory } from '../../common/balance-accounting-categories';
import { checkRemoteUserCanUseTransactions } from '../../common/scope-check';
import { NotFound, RateLimitExceeded, Unauthorized, ValidationFailed } from '../../errors';
import {
  GraphQLTransactionsImportRowAction,
  TransactionsImportRowActionTypes,
} from '../enum/TransactionsImportRowAction';
import { TransactionsImportRowStatus } from '../enum/TransactionsImportRowStatus';
import { GraphQLTransactionsImportType } from '../enum/TransactionsImportType';
import {
  fetchAccountingCategoryWithReference,
  GraphQLAccountingCategoryReferenceInput,
  type GraphQLAccountingCategoryReferenceInputFields,
} from '../input/AccountingCategoryInput';
import {
  type AccountReferenceInput,
  fetchAccountsWithReferences,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import { type AmountInputType, getValueInCentsFromAmountInput } from '../input/AmountInput';
import { fetchExpenseWithReference } from '../input/ExpenseReferenceInput';
import { getDatabaseIdFromOrderReference } from '../input/OrderReferenceInput';
import { GraphQLTransactionsImportAssignmentInput } from '../input/TransactionsImportAssignmentInput';
import {
  fetchTransactionsImportWithReference,
  GraphQLTransactionsImportReferenceInput,
  type GraphQLTransactionsImportReferenceInputFields,
} from '../input/TransactionsImportReferenceInput';
import { GraphQLTransactionsImportRowCreateInput } from '../input/TransactionsImportRowCreateInput';
import { fetchTransactionsImportRowWithReference } from '../input/TransactionsImportRowReferenceInput';
import {
  GraphQLTransactionsImportRowUpdateInput,
  TransactionImportRowGraphQLType,
} from '../input/TransactionsImportRowUpdateInput';
import { GraphQLHost } from '../object/Host';
import { GraphQLTransactionsImport } from '../object/TransactionsImport';
import { GraphQLTransactionsImportRow } from '../object/TransactionsImportRow';

type CreateImportArgs = {
  account: AccountReferenceInput;
  source: string;
  name: string;
  type?: TransactionsImport['type'];
};

type EditImportArgs = {
  id: string;
  source?: string;
  name?: string;
  assignments?: { importedAccountId: string; accounts: AccountReferenceInput[] }[];
};

type SetBalanceCategoryArgs = {
  transactionsImport: GraphQLTransactionsImportReferenceInputFields;
  importedAccountId: string;
  accountingCategory?: GraphQLAccountingCategoryReferenceInputFields | null;
};

type ImportTransactionsArgs = {
  id: string;
  file?: Parameters<typeof UploadedFile.uploadGraphQl>[0];
  csvConfig?: Record<string, unknown>;
  data: {
    sourceId: string;
    description: string;
    date: Date;
    amount: AmountInputType;
    rawValue?: Record<string, string>;
    accountId?: string;
  }[];
};

const transactionImportsMutations = {
  syncTransactionsImport: {
    type: new GraphQLNonNull(GraphQLTransactionsImport),
    description: 'Manually request a sync for a transactions import (works for both Plaid and GoCardless)',
    args: {
      transactionImport: {
        type: new GraphQLNonNull(GraphQLTransactionsImportReferenceInput),
        description: 'The transactions import to sync',
      },
    },
    resolve: async (
      _: void,
      args: { transactionImport: GraphQLTransactionsImportReferenceInputFields },
      req: Request,
    ) => {
      checkRemoteUserCanUseTransactions(req);
      const transactionsImport = (await fetchTransactionsImportWithReference(args.transactionImport, {
        throwIfMissing: true,
      }))!;

      if (!req.remoteUser.isAdmin(transactionsImport.CollectiveId)) {
        throw new Unauthorized('You do not have permission to sync this import');
      }

      const connectedAccount = await transactionsImport.getConnectedAccount();
      if (!connectedAccount) {
        throw new Error('Connected account not found');
      }

      // Rate limiting based on the connected account ID
      const rateLimiter = new RateLimit(`syncTransactionsImport:${connectedAccount.id}`, 2, 5 * 60);
      if (!(await rateLimiter.registerCall())) {
        throw new RateLimitExceeded(
          'A sync was already requested for this account recently. Please wait a few minutes before trying again.',
        );
      }

      if (transactionsImport.type === 'PLAID') {
        // For Plaid, we request a sync which will trigger the webhook later
        await requestPlaidAccountSync(connectedAccount);
      } else if (transactionsImport.type === 'GOCARDLESS') {
        // For GoCardless, we sync immediately
        try {
          await syncGoCardlessAccount(connectedAccount, transactionsImport);
        } catch (e) {
          if (e instanceof GoCardlessRateLimitError) {
            throw new RateLimitExceeded(e.message, undefined, { retryAt: e.retryAt.toISOString() });
          }
          throw e;
        }
      } else {
        throw new Error(`Sync not supported for import type: ${transactionsImport.type}`);
      }

      return transactionsImport;
    },
  },
  createTransactionsImport: {
    type: new GraphQLNonNull(GraphQLTransactionsImport),
    description: 'Create a new import. To manually add transactions to it, use `importTransactions`.',
    args: {
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Account that will hold the import (usually the host)',
      },
      source: {
        type: new GraphQLNonNull(GraphQLNonEmptyString),
        description: 'Source of the import (e.g. "Bank of America", "Eventbrite", etc...)',
      },
      name: {
        type: new GraphQLNonNull(GraphQLNonEmptyString),
        description: 'Name of the import (e.g. "Contributions May 2021", "Tickets for Mautic Conference 2024")',
      },
      type: {
        type: new GraphQLNonNull(GraphQLTransactionsImportType),
        description: 'Type of the import',
      },
    },
    resolve: async (_: void, args: CreateImportArgs, req: Request) => {
      checkRemoteUserCanUseTransactions(req);
      const account = await fetchAccountWithReference(args.account, { loaders: req.loaders, throwIfMissing: true });
      if (!req.remoteUser.isAdminOfCollective(account)) {
        throw new Unauthorized('You need to be an admin of the account to create an import');
      } else if (!account.hasMoneyManagement) {
        throw new Error('Only host accounts can have imports');
      }

      // Create the import
      return TransactionsImport.createWithActivity(
        req.remoteUser,
        account,
        {
          source: args.source,
          name: args.name,
          type: args.type,
        },
        {
          UserTokenId: req.userToken?.id,
        },
      );
    },
  },
  editTransactionsImport: {
    type: new GraphQLNonNull(GraphQLTransactionsImport),
    description: 'Edit an import',
    args: {
      id: {
        type: new GraphQLNonNull(GraphQLNonEmptyString),
        description: 'ID of the import to edit',
      },
      source: {
        type: GraphQLNonEmptyString,
        description: 'Source of the import (e.g. "Bank of America", "Eventbrite", etc...)',
      },
      name: {
        type: GraphQLNonEmptyString,
        description: 'Name of the import (e.g. "Contributions May 2021", "Tickets for Mautic Conference 2024")',
      },
      assignments: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLTransactionsImportAssignmentInput)),
        description: 'Assignments for the import',
      },
    },
    resolve: async (_: void, args: EditImportArgs, req: Request) => {
      checkRemoteUserCanUseTransactions(req);
      const importInstance = await fetchTransactionsImportWithReference(
        { id: args.id },
        {
          include: [{ association: 'collective' }],
        },
      );

      if (!importInstance) {
        throw new NotFound('Import not found');
      } else if (!req.remoteUser.isAdminOfCollective(importInstance.collective)) {
        throw new Unauthorized('You need to be an admin of the account to edit an import');
      }

      const newValues: Partial<Pick<TransactionsImport, 'source' | 'name' | 'settings'>> = pick(args, [
        'source',
        'name',
      ]);
      if (args.assignments) {
        const loadedAssignments = await Promise.all(
          args.assignments.map(async assignment => ({
            ...assignment,
            accounts: await fetchAccountsWithReferences(assignment.accounts, {
              throwIfMissing: true,
              attributes: ['id', 'HostCollectiveId'],
            }),
          })),
        );

        if (
          loadedAssignments.some(assignment =>
            assignment.accounts.some(account => account.HostCollectiveId !== importInstance.collective!.id),
          )
        ) {
          throw new ValidationFailed('You can only assign accounts from the same host');
        }

        newValues['settings'] = {
          ...importInstance.settings,
          assignments: mapValues(keyBy(loadedAssignments, 'importedAccountId'), assignments =>
            assignments.accounts.map(account => account.id),
          ),
        };
      }

      if (!isEmpty(newValues)) {
        await importInstance.update(newValues);
      }

      return importInstance;
    },
  },
  setTransactionsImportAccountBalanceAccountingCategory: {
    type: new GraphQLNonNull(GraphQLTransactionsImport),
    description:
      'Set the balance/clearing accounting category used to attribute activity matched from a bank sub-account of this import. Scope: "transactions".',
    args: {
      transactionsImport: {
        type: new GraphQLNonNull(GraphQLTransactionsImportReferenceInput),
        description: 'Reference to the transactions import',
      },
      importedAccountId: {
        type: new GraphQLNonNull(GraphQLNonEmptyString),
        description: 'The bank sub-account id, as returned in `institutionAccounts`',
      },
      accountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'The balance/clearing accounting category to set. Pass null to unset.',
      },
    },
    resolve: async (_: void, args: SetBalanceCategoryArgs, req: Request) => {
      checkRemoteUserCanUseTransactions(req);

      const importInstance = (await fetchTransactionsImportWithReference(args.transactionsImport, {
        throwIfMissing: true,
        include: [{ association: 'collective' }],
      }))!;

      if (!req.remoteUser.isAdminOfCollective(importInstance.collective)) {
        throw new Unauthorized('You need to be an admin of the account to edit an import');
      }

      const validAccountIds =
        importInstance.type === 'PLAID'
          ? (importInstance.data?.plaid?.availableAccounts || []).map(account => account.accountId)
          : importInstance.type === 'GOCARDLESS'
            ? (importInstance.data?.gocardless?.accountsMetadata || []).map(account => account.id)
            : [];
      if (!validAccountIds.includes(args.importedAccountId)) {
        throw new ValidationFailed(`Account ${args.importedAccountId} does not exist on this import`);
      }

      const balanceAccountingCategories = { ...importInstance.settings?.balanceAccountingCategories };
      if (args.accountingCategory) {
        const accountingCategory = await fetchAccountingCategoryWithReference(args.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        });
        checkIsValidBalanceAccountingCategory(accountingCategory, importInstance.collective!);
        balanceAccountingCategories[args.importedAccountId] = accountingCategory!.id;
      } else {
        delete balanceAccountingCategories[args.importedAccountId];
      }

      await importInstance.update({
        settings: { ...importInstance.settings, balanceAccountingCategories },
      });

      return importInstance;
    },
  },
  importTransactions: {
    type: new GraphQLNonNull(GraphQLTransactionsImport),
    description: 'Import transactions, manually or from a CSV file',
    args: {
      id: {
        type: new GraphQLNonNull(GraphQLNonEmptyString),
        description: 'ID of the import to add transactions to',
      },
      file: {
        type: GraphQLUpload,
        description: 'Raw file from which the data was extracted',
      },
      csvConfig: {
        type: GraphQLJSONObject,
        description: 'Configuration of the CSV file',
      },
      data: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLTransactionsImportRowCreateInput))),
        description: 'Data to import',
      },
    },
    resolve: async (_: void, args: ImportTransactionsArgs, req: Request) => {
      checkRemoteUserCanUseTransactions(req);
      const importInstance = await fetchTransactionsImportWithReference(
        { id: args.id },
        {
          include: [{ association: 'collective' }],
        },
      );
      const maxRows = config.limits.transactionsImports.rowsPerHourPerUser;
      if (!importInstance) {
        throw new NotFound(`Import not found: ${args.id}`);
      } else if (!req.remoteUser.isAdminOfCollective(importInstance.collective)) {
        throw new Unauthorized('You need to be an admin of the account to import transactions');
      } else if (args.file && !args.csvConfig) {
        throw new ValidationFailed('You must provide a CSV configuration when importing from a file');
      } else if (args.data.length === 0) {
        throw new ValidationFailed('You must provide at least one row to import');
      } else if (args.data.length > maxRows) {
        throw new ValidationFailed(`You can import up to ${maxRows} at once`);
      } else if (['CSV', 'MANUAL'].includes(importInstance.type) === false) {
        throw new ValidationFailed('You can only import transactions in CSV or manually created imports');
      }

      // Convert the rows before the rate limits, so that malformed input is rejected without being counted
      const rows = args.data.map(row => {
        if (!row.amount.currency) {
          throw new ValidationFailed(`A currency is required for the amount of row ${row.sourceId}`);
        }

        return {
          ...row,
          sourceId: truncate(row.sourceId, { length: 255 }),
          description: truncate(row.description, { length: 255 }),
          amount: getValueInCentsFromAmountInput(row.amount),
          currency: row.amount.currency,
        };
      });

      // Rate rate limit on the number of rows imported per hour
      const rateLimitRows = new RateLimit(`transactions-imports-rows-${req.remoteUser.id}`, maxRows);
      if (!(await rateLimitRows.registerCall(args.data.length))) {
        throw new RateLimitExceeded('You have reached the limit of transactions imports rows per hour');
      }

      // Rate limit on the number of imports per hour
      const maxImportsPerHour = config.limits.transactionsImports.perHourPerUser;
      const rateLimit = new RateLimit(`transactions-imports-${req.remoteUser.id}`, maxImportsPerHour);
      if (!(await rateLimit.registerCall())) {
        await rateLimitRows.unregisterCall(args.data.length); // These rows were not imported
        throw new RateLimitExceeded('You have reached the limit of transactions imports per hour');
      }

      // Handle CSV
      let file: UploadedFile | undefined;
      if (args.file) {
        file = await UploadedFile.uploadGraphQl(await args.file, 'TRANSACTIONS_IMPORT', req.remoteUser);
      }

      return sequelize.transaction(async transaction => {
        if (file || args.csvConfig) {
          await importInstance.update(
            {
              UploadedFileId: file?.id,
              settings: { ...importInstance.settings, csvConfig: args.csvConfig },
              lastSyncAt: new Date(),
            },
            { transaction },
          );
        }

        await importInstance.addRows(rows, { transaction });

        return importInstance;
      });
    },
  },
  updateTransactionsImportRows: {
    type: new GraphQLNonNull(
      new GraphQLObjectType({
        name: 'TransactionsImportEditResponse',
        fields: {
          host: {
            type: GraphQLHost,
            description: 'The host account that owns the off-platform transactions',
          },
          rows: {
            type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLTransactionsImportRow))),
            // One per edited row
            extensions: { cost: { listSize: 100 } },
            description: 'The rows updated by the mutation',
          },
        },
      }),
    ),
    description: 'Update transactions import rows to set new values or perform actions on them',
    args: {
      rows: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLTransactionsImportRowUpdateInput))),
        description: 'Rows to update',
      },
      action: {
        type: new GraphQLNonNull(GraphQLTransactionsImportRowAction),
        description: 'Action to perform on all non-processed rows',
      },
    },
    resolve: async (
      _: void,
      args: {
        rows?: TransactionImportRowGraphQLType[];
        action: (typeof TransactionsImportRowActionTypes)[number];
      },
      req: Request,
    ) => {
      checkRemoteUserCanUseTransactions(req);

      if (!args.rows) {
        throw new ValidationFailed('You must provide a list of rows');
      } else if (!args.rows.length) {
        return { host: null, rows: [] };
      }

      const inputRows = await Promise.all(
        args.rows.map(row =>
          fetchTransactionsImportRowWithReference({ id: row.id }, { loaders: req.loaders, throwIfMissing: true }),
        ),
      );
      const inputRowIds = inputRows.map(row => row!.id);
      const importMetadata = (await TransactionsImportRow.findAll({
        raw: true,
        attributes: [
          [sequelize.fn('ARRAY_AGG', sequelize.col('TransactionsImportRow.id')), 'rowsIds'],
          [sequelize.fn('ARRAY_AGG', sequelize.col('import.id')), 'importsIds'],
          [sequelize.col('import.CollectiveId'), 'CollectiveId'],
          [sequelize.col('import.type'), 'type'],
        ],
        where: {
          id: inputRowIds,
        },
        include: [
          {
            association: 'import',
            required: false,
            attributes: [],
          },
        ],
        group: ['import.CollectiveId', 'import.type'],
      })) as unknown as Array<{
        rowsIds: number[];
        importsIds: number[];
        CollectiveId: number;
        type: TransactionsImport['type'];
      }>;

      // Infer the host from provided rows
      if (!importMetadata.length) {
        return { rows: [] };
      } else if (importMetadata.length > 1) {
        throw new ValidationFailed('All rows must belong to the same host and have the same import type');
      } else if (!req.remoteUser.isAdmin(importMetadata[0].CollectiveId)) {
        throw new Unauthorized('You need to be an admin of the host to update transactions imports');
      }

      const importType = importMetadata[0].type;
      const selectedRowIds = importMetadata[0].rowsIds;
      const hostId = importMetadata[0].CollectiveId;
      const balanceCategoryStamps: Array<() => Promise<void>> = [];
      await sequelize.transaction(async transaction => {
        // Update rows
        if (args.action === 'UPDATE_ROWS') {
          if (!selectedRowIds.length) {
            throw new ValidationFailed('You must provide at least one row to update');
          }

          await Promise.all(
            args.rows!.map(async (row, index) => {
              const rowId = inputRowIds[index];
              const where: Parameters<typeof TransactionsImportRow.update>[1]['where'] = {
                id: { [Op.in]: selectedRowIds, [Op.eq]: rowId },
              };
              let values: Parameters<typeof TransactionsImportRow.update>[0] = pick(row, [
                'sourceId',
                'description',
                'date',
                'note',
                'accountId',
              ]);
              if (row.amount) {
                values.amount = getValueInCentsFromAmountInput(row.amount);
                values.currency = row.amount.currency;
              }

              if (row.order) {
                const orderId = await getDatabaseIdFromOrderReference(row.order);
                const order = await req.loaders.Order.byId.load(orderId);
                const collective = order && (await req.loaders.Collective.byId.load(order.CollectiveId));
                if (!order || !collective || collective.HostCollectiveId !== hostId) {
                  throw new Unauthorized(`Order not found or not associated with the import: ${orderId}`);
                }

                values['OrderId'] = order.id;
                values['status'] = 'LINKED';
                balanceCategoryStamps.push(() => applyBalanceAccountingCategoryFromImportRow(order, inputRows[index]!));
              } else if (row.expense) {
                const expense = (await fetchExpenseWithReference(row.expense, {
                  loaders: req.loaders,
                  throwIfMissing: true,
                }))!;
                const [collective, fromCollective] = await req.loaders.Collective.byId.loadMany([
                  expense.CollectiveId,
                  expense.FromCollectiveId,
                ]);

                const isValidCollective = (c: Collective | Error): c is Collective => c && !(c instanceof Error);
                if (
                  !(isValidCollective(collective) && collective.HostCollectiveId === hostId) &&
                  !(isValidCollective(fromCollective) && fromCollective.HostCollectiveId === hostId)
                ) {
                  throw new Unauthorized(`This expense cannot be associated with the import: ${expense.id}`);
                }

                values['ExpenseId'] = expense.id;
                values['status'] = 'LINKED';
                balanceCategoryStamps.push(() =>
                  applyBalanceAccountingCategoryFromImportRow(expense, inputRows[index]!),
                );
              } else if (row.status) {
                values['status'] = row.status;
                where['status'] = { [Op.not]: TransactionsImportRowStatus.LINKED }; // Cannot change the status of a LINKED row
              }

              // For plaid imports, users can't change imported data
              if (importType === 'PLAID' || importType === 'GOCARDLESS') {
                values = omit(values, ['amount', 'date', 'sourceId', 'description', 'accountId']);
              }

              const [updatedCount] = await TransactionsImportRow.update(values, { where, transaction });
              if (!updatedCount) {
                throw new NotFound(`Row not found: ${row.id}`);
              }
            }),
          );
        } else if (args.action === 'DISMISS_ALL') {
          await TransactionsImportRow.update(
            { status: 'IGNORED' },
            {
              transaction,
              where: {
                id: { [Op.in]: selectedRowIds },
                status: { [Op.not]: ['LINKED', 'ON_HOLD'] },
                ExpenseId: null,
                OrderId: null,
              },
            },
          );
        } else if (args.action === 'RESTORE_ALL') {
          await TransactionsImportRow.update(
            { status: 'PENDING' },
            {
              transaction,
              where: {
                id: { [Op.in]: selectedRowIds },
                status: ['IGNORED', 'ON_HOLD'],
              },
            },
          );
        } else if (args.action === 'PUT_ON_HOLD_ALL') {
          await TransactionsImportRow.update(
            { status: 'ON_HOLD' },
            {
              transaction,
              where: {
                id: { [Op.in]: selectedRowIds },
                status: { [Op.not]: ['LINKED', 'ON_HOLD'] },
              },
            },
          );
        } else if (args.action === 'UNLINK') {
          // Load rows that are linked
          const rows = await TransactionsImportRow.findAll({
            where: {
              id: { [Op.in]: selectedRowIds },
              status: TransactionsImportRowStatus.LINKED,
            },
            transaction,
          });

          if (rows.length === 0 || rows.length !== selectedRowIds.length) {
            throw new ValidationFailed('Some rows are not linked');
          }

          // Unlink all rows (set ExpenseId/OrderId to null, status to PENDING)
          await TransactionsImportRow.update(
            {
              ExpenseId: null,
              OrderId: null,
              status: TransactionsImportRowStatus.PENDING,
            },
            {
              transaction,
              where: {
                id: { [Op.in]: selectedRowIds },
                status: TransactionsImportRowStatus.LINKED,
              },
            },
          );
        }

        // Update matching imports
        await TransactionsImport.update(
          { updatedAt: new Date() },
          { where: { id: { [Op.in]: importMetadata[0].importsIds }, CollectiveId: hostId }, transaction },
        );
      });

      await Promise.all(balanceCategoryStamps.map(stamp => stamp()));

      return {
        host: () => req.loaders.Collective.byId.load(hostId),
        rows: () => TransactionsImportRow.findAll({ where: { id: { [Op.in]: selectedRowIds } } }),
      };
    },
  },
  deleteTransactionsImport: {
    type: new GraphQLNonNull(GraphQLBoolean),
    description: 'Delete an import and all its associated rows',
    args: {
      id: {
        type: new GraphQLNonNull(GraphQLNonEmptyString),
        description: 'ID of the import to delete',
      },
    },
    resolve: async (_: void, args: { id: string }, req: Request) => {
      checkRemoteUserCanUseTransactions(req);
      const importInstance = await fetchTransactionsImportWithReference(
        { id: args.id },
        {
          include: [{ association: 'collective' }],
        },
      );
      if (!importInstance) {
        throw new NotFound('Import not found');
      } else if (!req.remoteUser.isAdminOfCollective(importInstance.collective)) {
        throw new Unauthorized('You need to be an admin of the account to delete an import');
      }

      let connectedAccount: ConnectedAccount | null | undefined;

      if (importInstance.ConnectedAccountId) {
        connectedAccount = await importInstance.getConnectedAccount({
          include: [{ association: 'collective', required: true }],
        });
        if (connectedAccount) {
          await twoFactorAuthLib.enforceForAccount(req, connectedAccount.collective!, { alwaysAskForToken: true }); // To match the permissions in deleteConnectedAccount
          if (importInstance.type === 'PLAID') {
            await disconnectPlaidAccount(connectedAccount);
          } else if (importInstance.type === 'GOCARDLESS') {
            await disconnectGoCardlessAccount(connectedAccount);
          }
        }
      }

      return sequelize.transaction(async transaction => {
        // Delete import
        await importInstance.destroy({ transaction });

        // Delete import rows
        await TransactionsImportRow.destroy({ transaction, where: { TransactionsImportId: importInstance.id } });

        // Delete uploaded files
        await UploadedFile.destroy({ transaction, where: { id: importInstance.UploadedFileId } });

        // Delete associated connected accounts
        if (connectedAccount) {
          await connectedAccount.destroy({ transaction });
          await ConnectedAccount.destroy({
            transaction,
            where: { data: { MirrorConnectedAccountId: connectedAccount!.id } },
          });
        }

        return true;
      });
    },
  },
};

export default transactionImportsMutations;
