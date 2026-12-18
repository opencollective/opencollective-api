import type { CreationOptional, ForeignKey, InferAttributes, InferCreationAttributes } from 'sequelize';

import type { FrozenVirtualCard } from '../lib/moderation/blocked-virtual-cards';
import sequelize, { DataTypes, Model } from '../lib/sequelize';

import type Collective from './Collective';
import type User from './User';

/**
 * An account blocked by a fiscal host. `SourceCollectiveId` is the account the host picked: blocking it can block
 * related accounts too, and they are all unblocked together.
 */
class FiscalHostBlockedAccount extends Model<
  InferAttributes<FiscalHostBlockedAccount>,
  InferCreationAttributes<FiscalHostBlockedAccount>
> {
  public static readonly tableName = 'FiscalHostBlockedAccounts' as const;

  declare public id: CreationOptional<number>;
  declare public HostCollectiveId: ForeignKey<Collective['id']>;
  declare public CollectiveId: ForeignKey<Collective['id']>;
  declare public SourceCollectiveId: ForeignKey<Collective['id']>;
  declare public CreatedByUserId: ForeignKey<User['id']> | null;
  declare public reason: string;
  /**
   * To undo what came with the block:
   * - `isNotified`: the account was emailed about it, so it is told when it is lifted
   * - `pausedOrderIds`: the PayPal subscriptions it paused, to be resumed
   * - `frozenCards`: the virtual cards it froze, to be put back as they were
   * - `pendingResume`: once lifted, what could not be resumed yet, to retry
   */
  declare public data: CreationOptional<{
    isNotified?: boolean;
    pausedOrderIds?: number[];
    frozenCards?: FrozenVirtualCard[];
    pendingResume?: { orderIds: number[]; frozenCards: FrozenVirtualCard[] };
  } | null>;

  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date | null>;
}

// A function, as Sequelize mutates attribute definitions: columns can't share an object
const collectiveReference = () => ({
  type: DataTypes.INTEGER,
  allowNull: false,
  references: { model: 'Collectives', key: 'id' },
});

FiscalHostBlockedAccount.init(
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    HostCollectiveId: collectiveReference(),
    CollectiveId: collectiveReference(),
    SourceCollectiveId: collectiveReference(),
    CreatedByUserId: { type: DataTypes.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' } },
    reason: { type: DataTypes.TEXT, allowNull: false, validate: { len: [1, 1000] } },
    data: { type: DataTypes.JSONB, allowNull: true },
    createdAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    updatedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    deletedAt: { type: DataTypes.DATE },
  },
  {
    sequelize,
    paranoid: true,
    tableName: 'FiscalHostBlockedAccounts',
  },
);

export default FiscalHostBlockedAccount;
