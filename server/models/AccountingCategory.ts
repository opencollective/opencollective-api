import { uniq } from 'lodash';
import type {
  BelongsToGetAssociationMixin,
  CreationOptional,
  ForeignKey,
  HasManyGetAssociationsMixin,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
} from 'sequelize';

import ActivityTypes from '../constants/activities';
import ExpenseTypes from '../constants/expense-type';
import { TransactionKind } from '../constants/transaction-kind';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import { optsSanitizeHtmlForSimplified, sanitizeHTML } from '../lib/sanitize-html';
import sequelize, { DataTypes } from '../lib/sequelize';

import Activity from './Activity';
import Collective from './Collective';
import Expense from './Expense';
import { ModelWithPublicId } from './ModelWithPublicId';
import Order from './Order';
import User from './User';

type AccountingCategoryCreationAttributes = InferCreationAttributes<
  AccountingCategory,
  { omit: 'id' | 'createdAt' | 'updatedAt' }
>;

type AccountingCategoryEditActivityData = {
  added?: Array<Partial<AccountingCategory>>;
  removed?: Array<Partial<AccountingCategory>>;
  edited?: Array<{ previousData: Partial<AccountingCategory>; newData: Partial<AccountingCategory> }>;
};

export enum BalanceSheetAccountingCategoryKind {
  BALANCE_ACCOUNT = 'BALANCE_ACCOUNT',
  CLEARING_ACCOUNT = 'CLEARING_ACCOUNT',
}

/** Accounting category kind is a subset of transaction kinds, plus balance-sheet account kinds */
export const AccountingCategoryKindList: readonly (
  TransactionKind | `${TransactionKind}` | BalanceSheetAccountingCategoryKind | `${BalanceSheetAccountingCategoryKind}`
)[] = [
  TransactionKind.ADDED_FUNDS,
  TransactionKind.CONTRIBUTION,
  TransactionKind.EXPENSE,
  BalanceSheetAccountingCategoryKind.BALANCE_ACCOUNT,
  BalanceSheetAccountingCategoryKind.CLEARING_ACCOUNT,
] as const;

export type AccountingCategoryKind = (typeof AccountingCategoryKindList)[number];

export enum AccountingCategoryAppliesTo {
  HOST = 'HOST',
  HOSTED_COLLECTIVES = 'HOSTED_COLLECTIVES',
}

class ExpenseTypesEnum extends DataTypes.ABSTRACT {
  key = `"enum_Expenses_type"`;
}

class AccountingCategory extends ModelWithPublicId<
  EntityShortIdPrefix.AccountingCategory,
  InferAttributes<AccountingCategory>,
  AccountingCategoryCreationAttributes
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.AccountingCategory;
  public static readonly tableName = 'AccountingCategories' as const;

  declare id: CreationOptional<number>;
  declare CollectiveId: ForeignKey<Collective['id']> | null;
  declare code: string;
  declare name: string;
  declare friendlyName?: string;
  declare kind?: AccountingCategoryKind;
  declare hostOnly: CreationOptional<boolean>;
  declare instructions?: string;
  declare expensesTypes?: Array<ExpenseTypes | `${ExpenseTypes}`>;
  declare appliesTo?: AccountingCategoryAppliesTo;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  // Associations
  declare getCollective: BelongsToGetAssociationMixin<Collective>;
  declare getExpenses: HasManyGetAssociationsMixin<Expense>;
  declare getOrders: HasManyGetAssociationsMixin<Order>;

  declare collective?: Collective;
  declare expenses?: Expense[];
  declare orders?: Order[];
  declare balanceExpenses?: Expense[];
  declare balanceOrders?: Order[];

  // Static methods
  public static async createEditActivity(
    collective: Collective,
    user: User,
    data: AccountingCategoryEditActivityData,
  ): Promise<void> {
    await Activity.create({
      type: ActivityTypes.ACCOUNTING_CATEGORIES_EDITED,
      UserId: user.id,
      CollectiveId: collective.id,
      HostCollectiveId: collective.HostCollectiveId,
      data,
    });
  }

  // Instance methods
  public isCompatibleWithExpenseType(expenseType: ExpenseTypes): boolean {
    return (
      this.kind === TransactionKind.EXPENSE && (!this.expensesTypes?.length || this.expensesTypes.includes(expenseType))
    );
  }

  // Getters
  get publicInfo(): NonAttribute<Partial<AccountingCategory>> {
    return {
      id: this.id,
      code: this.code,
      name: this.name,
      friendlyName: this.friendlyName,
      hostOnly: this.hostOnly,
      kind: this.kind,
      instructions: this.instructions,
      CollectiveId: this.CollectiveId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      expensesTypes: this.expensesTypes,
      appliesTo: this.appliesTo,
    };
  }
}

AccountingCategory.init(
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    publicId: {
      type: DataTypes.STRING,
      unique: true,
    },
    code: {
      type: DataTypes.STRING,
      allowNull: false,
      validate: {
        len: [1, 255],
      },
      set(value: string): void {
        this.setDataValue('code', value?.trim());
      },
    },
    name: {
      type: DataTypes.STRING,
      allowNull: false,
      validate: {
        len: [0, 255],
      },
      set(value: string): void {
        this.setDataValue('name', value?.trim());
      },
    },
    friendlyName: {
      type: DataTypes.STRING,
      allowNull: true,
      validate: {
        len: [0, 255],
      },
      set(value: string): void {
        this.setDataValue('friendlyName', value?.trim());
      },
    },
    hostOnly: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    instructions: {
      type: DataTypes.TEXT,
      allowNull: true,
      validate: {
        len: [0, 50000], // just to prevent people from putting a lot of text in there
      },
      set(instructions: string) {
        if (instructions) {
          this.setDataValue('instructions', sanitizeHTML(instructions, optsSanitizeHtmlForSimplified));
        } else {
          this.setDataValue('instructions', null);
        }
      },
    },
    kind: {
      type: DataTypes.ENUM(...Object.values(AccountingCategoryKindList)),
      allowNull: true,
    },
    expensesTypes: {
      type: DataTypes.ARRAY(new ExpenseTypesEnum()),
      allowNull: true,
      set(values: Array<ExpenseTypes | `${ExpenseTypes}`>): void {
        // Sequelize doesn't work with empty arrays ("cannot determine type of empty array"). We force `null` if it's empty
        this.setDataValue('expensesTypes', values?.length ? uniq(values).sort() : null);
      },
    },
    appliesTo: {
      type: DataTypes.ENUM(...Object.values(AccountingCategoryAppliesTo)),
      allowNull: true,
      defaultValue: null,
    },
    CollectiveId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Collectives' },
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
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
  },
  {
    sequelize,
    tableName: 'AccountingCategories',
    paranoid: false, // No soft-delete for this one
  },
);

export default AccountingCategory;
