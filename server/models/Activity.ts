import {
  CreateOptions,
  CreationOptional,
  ForeignKey,
  InferAttributes,
  InferCreationAttributes,
  Model,
  ModelStatic,
  NonAttribute,
  Transaction,
} from 'sequelize';
import type { MakeNullishOptional } from 'sequelize/types/utils';

import ActivityTypes from '../constants/activities';
import dispatch from '../lib/notifications';
import { trackActivityDispatch, waitAllActivityDispatches } from '../lib/notifications/activity-dispatch-tracker';
import type { ActivityCreationCheck } from '../lib/notifications/typed-activity';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import sequelize, { DataTypes } from '../lib/sequelize';

import Collective from './Collective';
import Expense from './Expense';
import { ModelWithPublicId } from './ModelWithPublicId';

class Activity extends ModelWithPublicId<
  EntityShortIdPrefix.Activity,
  InferAttributes<Activity>,
  InferCreationAttributes<Activity>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Activity;
  public static readonly tableName = 'Activities' as const;

  declare public readonly id: CreationOptional<number>;
  declare public type: ActivityTypes | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Activity.data is a free-form JSONB payload deep-read across activity dispatch, email templates and GraphQL resolvers; narrowing it would cascade errors without a full payload schema
  declare public data: CreationOptional<(Record<string, any> & { notify?: boolean }) | null>;
  declare public CollectiveId: CreationOptional<number | null>;
  declare public Collective?: NonAttribute<Collective>;
  declare public FromCollectiveId: CreationOptional<number | null>;
  declare public HostCollectiveId: CreationOptional<number | null>;
  declare public UserId: CreationOptional<number | null>;
  declare public UserTokenId: CreationOptional<number | null>;
  declare public TransactionId: CreationOptional<number | null>;
  declare public ExpenseId: ForeignKey<Expense['id']> | null;
  declare public OrderId: CreationOptional<number | null>;
  declare public createdAt: CreationOptional<Date>;

  public static waitAllDispatch = waitAllActivityDispatches;

  /**
   * `data` must be the one declared for the `type`, see `ActivityDataByType`. Declared as a method so that `Activity`
   * stays assignable to `ModelStatic<Model>`.
   */
  declare static create: {
    create<M extends Model, O extends CreateOptions = CreateOptions>(
      this: ModelStatic<M>,
      values?: MakeNullishOptional<M['_creationAttributes']> & ActivityCreationCheck,
      options?: O,
    ): Promise<O extends { returning: false } | { ignoreDuplicates: true } ? void : M>;
  }['create'];
}

const scheduleActivityDispatch = (
  activity: Activity,
  { transaction, onlyAwaitEmails = true }: { transaction?: Transaction | null; onlyAwaitEmails?: boolean } = {},
) => {
  const runDispatch = () => dispatch(activity, { onlyAwaitEmails });

  if (transaction) {
    transaction.afterCommit(() => {
      trackActivityDispatch(runDispatch());
    });
  } else {
    const dispatchPromise = runDispatch();
    trackActivityDispatch(dispatchPromise);
    return dispatchPromise;
  }
};

Activity.init(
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
    type: DataTypes.STRING,

    data: DataTypes.JSONB,

    CollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
    },

    FromCollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
    },

    HostCollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
    },

    UserId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
    },

    UserTokenId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'UserTokens',
        key: 'id',
      },
    },

    TransactionId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Transactions',
        key: 'id',
      },
    },

    ExpenseId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Expenses',
        key: 'id',
      },
    },

    OrderId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Orders',
        key: 'id',
      },
    },

    createdAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
  },
  {
    sequelize,
    updatedAt: false,
    hooks: {
      async afterCreate(activity, options) {
        if (activity.data?.notify !== false) {
          scheduleActivityDispatch(activity, { transaction: options.transaction });
        }
      },
    },
  },
);

export default Activity;
