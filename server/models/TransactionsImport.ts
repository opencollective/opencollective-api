import { mapValues, omit, uniq } from 'lodash';
import { Plaid } from 'plaid';
import type {
  BelongsToGetAssociationMixin,
  CreationOptional,
  ForeignKey,
  HasManyCreateAssociationMixin,
  HasManyGetAssociationsMixin,
  InferAttributes,
  InferCreationAttributes,
  Transaction as SequelizeTransaction,
  WhereOptions,
} from 'sequelize';
import { z } from 'zod';

import ActivityTypes from '../constants/activities';
import { Service } from '../constants/connected-account';
import { formatZodError } from '../lib/errors';
import { disconnectGoCardlessAccount } from '../lib/gocardless/connect';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import { disconnectPlaidAccount } from '../lib/plaid/connect';
import sequelize, { DataTypes } from '../lib/sequelize';

import Activity from './Activity';
import Collective from './Collective';
import ConnectedAccount from './ConnectedAccount';
import { ModelWithPublicId } from './ModelWithPublicId';
import TransactionsImportRow from './TransactionsImportRow';
import UploadedFile from './UploadedFile';
import User from './User';

// For some reason `CreationOptional` is not enough to make fields optional
type CreationAttributes = InferCreationAttributes<
  TransactionsImport,
  {
    omit:
      | 'id'
      | 'settings'
      | 'data'
      | 'lastSyncAt'
      | 'createdAt'
      | 'updatedAt'
      | 'deletedAt'
      | 'UploadedFileId'
      | 'ConnectedAccountId';
  }
>;

export const TransactionsImportTypes = ['CSV', 'MANUAL', 'PLAID', 'GOCARDLESS'] as const;

const settingsSchema = z
  .object({
    assignments: z.record(z.string(), z.array(z.number())).optional(),
    /** Balance/clearing accounting category per bank sub-account, keyed like `assignments` (accountId) */
    balanceAccountingCategories: z.record(z.string(), z.number()).optional(),
    csvConfig: z.record(z.string(), z.unknown()).optional(),
  })
  .optional();

type TransactionsImportSettings = z.infer<typeof settingsSchema>;

const dataSchema = z
  .object({
    lockedAt: z.string().optional(),
    plaid: z
      .object({
        lastSyncCursor: z.string().optional(),
        syncAttempt: z.number().optional(),
        lastSyncErrorMessage: z.string().optional(),
        availableAccounts: z
          .array(
            z.object({
              accountId: z.string(),
              mask: z.string(),
              name: z.string(),
              officialName: z.string(),
              subtype: z.nativeEnum(Plaid.AccountSubtype),
              type: z.nativeEnum(Plaid.AccountType),
            }),
          )
          .optional(),
      })
      .optional(),
    gocardless: z
      .object({
        requisition: z.object({ id: z.string(), accounts: z.array(z.string()) }),
        institution: z.object({
          id: z.string(),
          name: z.string(),
        }),
        accountsMetadata: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
          }),
        ),
        /** Per-account sync state, used to sync accounts independently and respect GoCardless rate limits */
        accountsSyncState: z
          .record(
            z.string(),
            z.object({
              /** Last time transactions were successfully fetched for this account */
              lastSyncAt: z.string().optional(),
              /** GoCardless rate limit: don't try to sync this account before this date */
              rateLimitedUntil: z.string().optional(),
              /** Last error message, if the last sync attempt failed */
              lastErrorMessage: z.string().optional(),
            }),
          )
          .optional(),
      })
      .optional(),
  })
  .optional();

type TransactionsImportData = z.infer<typeof dataSchema>;

// A custom error type for when a transaction import is locked
export class TransactionsImportLockedError extends Error {
  constructor() {
    super('This import is already locked');
    this.name = 'TransactionsImportLockedError';
  }
}

class TransactionsImport extends ModelWithPublicId<
  EntityShortIdPrefix.TransactionsImport,
  InferAttributes<TransactionsImport>,
  CreationAttributes
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.TransactionsImport;
  public static readonly tableName = 'TransactionsImports' as const;

  declare public id: CreationOptional<number>;
  declare public CollectiveId: ForeignKey<Collective['id']>;
  declare public UploadedFileId: ForeignKey<UploadedFile['id']> | null;
  declare public ConnectedAccountId: ForeignKey<ConnectedAccount['id']> | null;
  declare public source: string;
  declare public name: string;
  declare public type: (typeof TransactionsImportTypes)[number];
  declare public settings: TransactionsImportSettings | null;
  declare public data: TransactionsImportData | null;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: Date | null;
  declare public lastSyncAt: Date | null;

  declare public collective?: Collective;
  declare public getCollective: BelongsToGetAssociationMixin<Collective>;
  declare public importRows?: TransactionsImportRow[];
  declare public getImportRows: HasManyGetAssociationsMixin<TransactionsImportRow>;
  declare public createImportRow: HasManyCreateAssociationMixin<TransactionsImportRow>;
  declare public connectedAccount?: ConnectedAccount;
  declare public getConnectedAccount: BelongsToGetAssociationMixin<ConnectedAccount>;

  static async createWithActivity(
    remoteUser: User,
    collective: Collective,
    attributes: Omit<Parameters<typeof TransactionsImport.create>[0], 'CollectiveId'>,
    { UserTokenId, transaction }: { UserTokenId?: number; transaction?: SequelizeTransaction } = {},
  ): Promise<TransactionsImport> {
    const runWithTransaction = async (transaction: SequelizeTransaction) => {
      const importInstance = await TransactionsImport.create(
        {
          ...attributes,
          CollectiveId: collective.id,
        },
        { transaction },
      );
      await Activity.create({
        type: ActivityTypes.TRANSACTIONS_IMPORT_CREATED,
        CollectiveId: importInstance.CollectiveId,
        FromCollectiveId: remoteUser.CollectiveId,
        HostCollectiveId: collective.HostCollectiveId,
        UserId: remoteUser.id,
        UserTokenId,
        data: { TransactionsImportId: importInstance.id },
      });

      return importInstance;
    };

    if (transaction) {
      return runWithTransaction(transaction);
    } else {
      return sequelize.transaction(runWithTransaction);
    }
  }

  static async disconnectAll(
    collective: Collective,
    { transaction = undefined }: { transaction?: SequelizeTransaction } = {},
  ): Promise<{
    disconnected: TransactionsImport[];
    failures: Array<{ import: TransactionsImport; error: Error }>;
  }> {
    const disconnected = [];
    const failures = [];
    const imports = await TransactionsImport.findAll({
      where: { CollectiveId: collective.id },
      include: [{ association: 'connectedAccount', required: true }],
      transaction,
    });

    for (const importInstance of imports) {
      // Disconnect the provider
      try {
        // `connectedAccount` is always loaded: `required: true` include
        if (importInstance.connectedAccount!.service === Service.PLAID) {
          await disconnectPlaidAccount(importInstance.connectedAccount!);
        } else if (importInstance.connectedAccount!.service === Service.GOCARDLESS) {
          await disconnectGoCardlessAccount(importInstance.connectedAccount!);
        }

        await importInstance.connectedAccount!.destroy({ transaction });
        disconnected.push(importInstance);
      } catch (error) {
        failures.push({
          import: importInstance,
          error: { message: (error as Error).message, name: (error as Error).name },
        });
      }

      // Unlink the import from the connected account
      await importInstance.update({ ConnectedAccountId: null }, { transaction });
    }

    return { disconnected, failures };
  }

  async addRows(data, { transaction = undefined }: { transaction?: SequelizeTransaction } = {}) {
    return TransactionsImportRow.bulkCreate(
      data.map(row => ({ ...row, TransactionsImportId: this.id })),
      { transaction },
    );
  }

  /**
   * Locks the import to prevent it from being modified by other processes.
   */
  async lock<T = void>(callback: (importInstance: TransactionsImport) => Promise<T>): Promise<T> {
    // Lock
    try {
      await sequelize.transaction(async sqlTransaction => {
        await this.reload({ transaction: sqlTransaction, lock: true });
        if (this.data?.lockedAt) {
          throw new TransactionsImportLockedError();
        } else {
          await this.update(
            { data: { ...this.data, lockedAt: new Date().toISOString() } },
            { transaction: sqlTransaction },
          );
        }
      });
    } catch {
      throw new TransactionsImportLockedError();
    }

    try {
      return await callback(this);
    } finally {
      // Unlock
      await this.reload();
      await this.update({ data: omit(this.data, ['lockedAt']) });
    }
  }

  async getAllSourceIds({ where }: { where?: WhereOptions<TransactionsImportRow> } = {}): Promise<Set<string>> {
    const rows = await this.getImportRows({ where, attributes: ['sourceId'], raw: true });
    return new Set(rows.map(row => row.sourceId));
  }

  async getLastSyncedTransactionDate(): Promise<Date | null> {
    const lastSyncedTransaction = (await TransactionsImportRow.max('date', {
      where: { TransactionsImportId: this.id },
    })) as string;

    return lastSyncedTransaction ? new Date(lastSyncedTransaction) : null;
  }
}

TransactionsImport.init(
  {
    id: {
      type: DataTypes.INTEGER,
      allowNull: false,
      autoIncrement: true,
      primaryKey: true,
    },
    publicId: {
      type: DataTypes.STRING,
      unique: true,
    },
    CollectiveId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Collectives' },
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
      allowNull: false,
    },
    UploadedFileId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'UploadedFiles' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },
    ConnectedAccountId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'ConnectedAccounts' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },
    source: {
      type: DataTypes.STRING,
      allowNull: false,
      validate: {
        notEmpty: true,
      },
    },
    name: {
      type: DataTypes.STRING,
      allowNull: false,
      validate: {
        notEmpty: true,
      },
    },
    type: {
      type: DataTypes.ENUM(...TransactionsImportTypes),
      allowNull: false,
      validate: {
        isIn: {
          args: [TransactionsImportTypes],
          msg: `Transactions import type must be one of ${TransactionsImportTypes.join(', ')}`,
        },
      },
    },
    settings: {
      type: DataTypes.JSONB,
      allowNull: true,
      defaultValue: {},
      set(value: TransactionsImportSettings) {
        if (value?.assignments) {
          this.setDataValue('settings', { ...value, assignments: mapValues(value.assignments, uniq) });
        } else {
          this.setDataValue('settings', value);
        }
      },
      validate: {
        isValid(value: unknown) {
          const result = settingsSchema.safeParse(value);
          if (!result.success) {
            throw new Error(`Invalid transactions import settings:\n${formatZodError(result.error)}`);
          }
        },
      },
    },
    data: {
      type: DataTypes.JSONB,
      allowNull: true,
      defaultValue: {},
      validate: {
        isValid(value: unknown) {
          const result = dataSchema.safeParse(value);
          if (!result.success) {
            throw new Error(`Invalid transactions import data:\n${formatZodError(result.error)}`);
          }
        },
      },
    },
    lastSyncAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    createdAt: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    updatedAt: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    deletedAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
  },
  {
    sequelize,
    tableName: 'TransactionsImports',
    paranoid: true, // For soft-deletion
    timestamps: true,
  },
);

export default TransactionsImport;
