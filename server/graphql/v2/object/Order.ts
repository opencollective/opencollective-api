import type express from 'express';
import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';
import { GraphQLDateTime, GraphQLJSON } from 'graphql-scalars';
import { get, pick, round } from 'lodash';

import { PAYMENT_METHOD_SERVICE } from '../../../constants/paymentMethods';
import roles from '../../../constants/roles';
import { canSeeIncognitoProfile } from '../../../lib/incognito';
import { getHostFeePercent } from '../../../lib/payments';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { assertCanSeeAccount, canSeeAllPrivateAccounts, canSeeTransaction } from '../../../lib/private-accounts';
import { getDashboardObjectIdURL } from '../../../lib/stripe';
import type { Activity } from '../../../models';
import models from '../../../models';
import { CommentType } from '../../../models/Comment';
import { allowContextPermission, getContextPermission, PERMISSION_TYPE } from '../../common/context-permissions';
import * as OrdersLib from '../../common/orders';
import { enforceScope } from '../../common/scope-check';
import { PRIVATE_ORDER_ACTIVITIES } from '../../loaders/order';
import { GraphQLActivityCollection } from '../collection/ActivityCollection';
import { CommentCollection } from '../collection/CommentCollection';
import { GraphQLContributionFrequency, GraphQLOrderStatus } from '../enum';
import { idEncode } from '../identifiers';
import { GraphQLChronologicalOrderInput } from '../input/ChronologicalOrderInput';
import { GraphQLAccount } from '../interface/Account';
import { CollectionArgs } from '../interface/Collection';
import { GraphQLTransaction } from '../interface/Transaction';

import { GraphQLAccountingCategory } from './AccountingCategory';
import { GraphQLAmount } from './Amount';
import { GraphQLManualPaymentProvider } from './ManualPaymentProvider';
import { GraphQLMemberOf } from './Member';
import GraphQLOrderPermissions from './OrderPermissions';
import { GraphQLOrderTax } from './OrderTax';
import { GraphQLPaymentMethod } from './PaymentMethod';
import { GraphQLTaxInfo } from './TaxInfo';
import { GraphQLTier } from './Tier';
import { GraphQLTransactionsImportRow } from './TransactionsImportRow';

const GraphQLOrderPendingTierChange: GraphQLObjectType = new GraphQLObjectType({
  name: 'OrderPendingTierChange',
  description:
    'A tier change requested on a recurring contribution. It takes effect once a charge pays for the new tier, typically on the next charge date.',
  fields: () => ({
    tier: {
      type: GraphQLTier,
      description: 'The tier the contribution will move to. Null if the tier was deleted.',
      resolve: (pendingTierChange, _, req) => req.loaders.Tier.byId.load(pendingTierChange.TierId),
    },
    requestedAt: {
      type: new GraphQLNonNull(GraphQLDateTime),
      resolve: pendingTierChange => new Date(pendingTierChange.requestedAt),
    },
  }),
});

const GraphQLPendingOrderFromAccountInfo = new GraphQLObjectType({
  name: 'PendingOrderFromAccountInfo',
  fields: () => ({
    name: {
      type: GraphQLString,
    },
    email: {
      type: GraphQLString,
    },
  }),
});

const GraphQLPendingOrderData = new GraphQLObjectType({
  name: 'PendingOrderData',
  fields: () => ({
    expectedAt: {
      type: GraphQLDateTime,
    },
    paymentMethod: {
      type: GraphQLString,
    },
    ponumber: {
      type: GraphQLString,
    },
    memo: {
      type: GraphQLString,
    },
    fromAccountInfo: {
      type: GraphQLPendingOrderFromAccountInfo,
    },
  }),
});

export const GraphQLOrder: GraphQLObjectType = new GraphQLObjectType({
  name: 'Order',
  description: 'Order model',
  fields: () => {
    return {
      id: {
        type: new GraphQLNonNull(GraphQLString),
        resolve(order) {
          if (isEntityMigratedToPublicId(EntityShortIdPrefix.Order, order.createdAt)) {
            return order.publicId;
          } else {
            return idEncode(order.id, 'order');
          }
        },
      },
      publicId: {
        type: new GraphQLNonNull(GraphQLString),
        description: `The resource public id (ie: ${EntityShortIdPrefix.Order}_xxxxxxxx)`,
      },
      legacyId: {
        type: new GraphQLNonNull(GraphQLInt),
        deprecationReason: '2026-02-25: use publicId',
        resolve(order) {
          return order.id;
        },
      },
      description: {
        type: GraphQLString,
        resolve(order) {
          return order.description;
        },
      },
      amount: {
        type: new GraphQLNonNull(GraphQLAmount),
        description: 'Base order amount (without platform tip)',
        resolve(order) {
          // We remove Platform Tip from totalAmount
          const value = order.totalAmount - order.platformTipAmount;
          return { value, currency: order.currency };
        },
      },
      taxAmount: {
        type: GraphQLAmount,
        description: 'Tax amount',
        resolve(order) {
          if (order.taxAmount) {
            return { value: order.taxAmount, currency: order.currency };
          }
        },
      },
      totalAmount: {
        type: new GraphQLNonNull(GraphQLAmount),
        description: 'Total order amount, including all taxes and platform tip',
        resolve(order) {
          return { value: order.totalAmount, currency: order.currency };
        },
      },
      quantity: {
        type: GraphQLInt,
      },
      status: {
        type: GraphQLOrderStatus,
        resolve(order) {
          return order.status;
        },
      },
      frequency: {
        type: GraphQLContributionFrequency,
        async resolve(order, _, req) {
          const subscription = order.SubscriptionId && (await req.loaders.Subscription.byId.load(order.SubscriptionId));
          if (!subscription) {
            return 'ONETIME';
          }
          if (subscription.interval === 'month') {
            return 'MONTHLY';
          } else if (subscription.interval === 'year') {
            return 'YEARLY';
          }
        },
      },
      nextChargeDate: {
        type: GraphQLDateTime,
        async resolve(order, _, req) {
          const subscription = order.SubscriptionId && (await req.loaders.Subscription.byId.load(order.SubscriptionId));
          return subscription?.nextChargeDate;
        },
      },
      lastChargedAt: {
        type: GraphQLDateTime,
        async resolve(order, _, req) {
          if (order.SubscriptionId) {
            const subscription = await req.loaders.Subscription.byId.load(order.SubscriptionId);
            return subscription?.lastChargedAt;
          } else {
            return req.loaders.Order.lastChargedAt.load(order.id);
          }
        },
      },
      tier: {
        type: GraphQLTier,
        resolve(order, args, req) {
          if (order.tier) {
            return order.tier;
          }
          if (order.TierId) {
            return req.loaders.Tier.byId.load(order.TierId);
          }
        },
      },
      pendingTierChange: {
        type: GraphQLOrderPendingTierChange,
        description:
          'A tier change waiting for a payment to take effect (e.g. upgrade to a more expensive tier). Only visible to the admins of the contributor, the collective and its host.',
        async resolve(order, _, req) {
          if (!order.data?.pendingTierChange || !OrdersLib.validateOrderScope(req)) {
            return null;
          }

          const [fromCollective, collective] = await Promise.all([
            req.loaders.Collective.byId.load(order.FromCollectiveId),
            req.loaders.Collective.byId.load(order.CollectiveId),
          ]);
          if (
            req.remoteUser?.isAdminOfCollectiveOrHost(fromCollective) ||
            req.remoteUser?.isAdminOfCollectiveOrHost(collective)
          ) {
            return order.data.pendingTierChange;
          }

          return null;
        },
      },
      fromAccount: {
        type: GraphQLAccount,
        async resolve(order, _, req) {
          const collective = order.collective || (await req.loaders.Collective.byId.load(order.CollectiveId));
          const hostCollectiveId = collective?.HostCollectiveId;
          if (req.remoteUser?.hasRole([roles.ACCOUNTANT, roles.ADMIN], hostCollectiveId)) {
            allowContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, order.FromCollectiveId);
            allowContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_LOCATION, order.FromCollectiveId);
          }

          // Orders are guarded above, but we still add this layer of protection just in case
          const fromCollective = await req.loaders.Collective.byId.load(order.FromCollectiveId);
          if (!fromCollective) {
            return null;
          }

          await assertCanSeeAccount(req, fromCollective);
          return fromCollective;
        },
      },
      toAccount: {
        type: GraphQLAccount,
        resolve(order, _, req) {
          return req.loaders.Collective.byId.load(order.CollectiveId);
        },
      },
      transactions: {
        description: 'Transactions for this order ordered by createdAt ASC. Scope: "transactions".',
        type: new GraphQLNonNull(new GraphQLList(GraphQLTransaction)),
        // Grows with each charge of a recurring contribution
        extensions: { cost: { listSize: 200 } },
        async resolve(order, _, req) {
          enforceScope(req, 'transactions');
          const transactions = await req.loaders.Transaction.byOrderId.load(order.id);
          const canSee = await Promise.all(transactions.map(transaction => canSeeTransaction(req, transaction)));
          return transactions.filter((transaction, index) => canSee[index]);
        },
      },
      createdAt: {
        type: GraphQLDateTime,
        resolve(order) {
          return order.createdAt;
        },
      },
      updatedAt: {
        type: GraphQLDateTime,
        resolve(order) {
          return order.updatedAt;
        },
      },
      totalDonations: {
        type: new GraphQLNonNull(GraphQLAmount),
        description:
          'WARNING: Total amount donated between collectives, though there will be edge cases especially when looking on the Order level, as the order id is not used in calculating this.',
        async resolve(order, args, req) {
          const value = await req.loaders.Transaction.totalAmountDonatedFromTo.load({
            FromCollectiveId: order.FromCollectiveId,
            CollectiveId: order.CollectiveId,
            currency: order.currency,
          });
          return { value, currency: order.currency };
        },
      },
      totalContributed: {
        type: new GraphQLNonNull(GraphQLAmount),
        description: 'Total amount contributed with this order.',
        async resolve(order, args, req) {
          const value = await req.loaders.Order.totalContributed.load(order.id);
          return { value, currency: order.currency };
        },
      },
      paymentMethod: {
        type: GraphQLPaymentMethod,
        resolve(order, _, req) {
          if (order.PaymentMethodId) {
            return req.loaders.PaymentMethod.byId.load(order.PaymentMethodId);
          }
        },
      },
      manualPaymentProvider: {
        type: GraphQLManualPaymentProvider,
        async resolve(order, _, req) {
          if (order.ManualPaymentProviderId) {
            return req.loaders.ManualPaymentProvider.byId.load(order.ManualPaymentProviderId);
          }
        },
      },
      paymentReference: {
        type: GraphQLString,
        description:
          'The payment reference the contributor was asked to use for a manual payment (e.g. in the bank transfer communication). Only visible to the host admins and accountants, and to the contributor.',
        async resolve(order, _, req) {
          if (!order.data?.paymentReference || !(await OrdersLib.canSeeOrderPaymentReference(req, order))) {
            return null;
          }

          return order.data.paymentReference;
        },
      },
      paymentProcessorUrl: {
        type: GraphQLString,
        /**
         * @param {import("../../../models/Order").default} order
         */
        async resolve(order, _, req) {
          const collective = order.collective || (await req.loaders.Collective.byId.load(order.CollectiveId));

          const hostCollectiveId = collective?.HostCollectiveId;
          if (!req.remoteUser || !req.remoteUser.hasRole([roles.ACCOUNTANT, roles.ADMIN], hostCollectiveId)) {
            return null;
          }

          /**
           * @type {import("../../../models/PaymentMethod")}
           */
          let pm;
          if (order.PaymentMethodId) {
            pm = await req.loaders.PaymentMethod.byId.load(order.PaymentMethodId);
          }

          if (pm?.service === PAYMENT_METHOD_SERVICE.STRIPE) {
            const stripePaymentIntentId = get(order, 'data.stripePaymentIntent.id');
            if (!stripePaymentIntentId) {
              return null;
            }

            const stripeAccountId = pm.data?.stripeAccount;

            return getDashboardObjectIdURL(stripePaymentIntentId, stripeAccountId);
          }

          return null;
        },
      },
      hostFeePercent: {
        type: GraphQLFloat,
        description: 'Host fee percent attached to the Order.',
        async resolve(order, _, req) {
          return await getHostFeePercent(order, { loaders: req.loaders });
        },
      },
      paymentProcessorFee: {
        type: GraphQLAmount,
        description: 'Payment processor fee attached to manually Added Funds.',
        async resolve(order) {
          if (order.data?.paymentProcessorFee) {
            return { value: order.data.paymentProcessorFee, currency: order.currency };
          }
        },
      },
      platformTipAmount: {
        type: GraphQLAmount,
        description: 'Platform Tip attached to the Order.',
        resolve(order) {
          return { value: order.platformTipAmount, currency: order.currency };
        },
      },
      platformTipEligible: {
        type: GraphQLBoolean,
      },
      tags: {
        type: new GraphQLNonNull(new GraphQLList(GraphQLString)),
        resolve(order) {
          return order.tags || [];
        },
      },
      tax: {
        type: GraphQLTaxInfo,
        async resolve(order, _, req) {
          if (order.data?.tax) {
            return {
              id: order.data.tax.id,
              type: order.data.tax.id,
              percentage: order.data.tax.percentage,
              rate: round(order.data.tax.percentage / 100, 4),
              hasTaxIdNumber: Boolean(order.data.tax.idNumber),
              idNumber: async () =>
                (await OrdersLib.canSeeOrderTaxIdNumber(req, order)) ? order.data.tax.idNumber : null,
            };
          }
        },
      },
      taxes: {
        type: new GraphQLNonNull(new GraphQLList(GraphQLOrderTax)),
        // Deprecated, returns at most one tax
        extensions: { cost: { listSize: 1 } },
        deprecationReason: '2023-04-13: Please use `tax` instead.',
        resolve(order) {
          if (order.data?.tax) {
            return [
              {
                type: order.data.tax.id,
                percentage: order.data.tax.percentage,
                rate: round(order.data.tax.percentage / 100, 4),
              },
            ];
          } else {
            return [];
          }
        },
      },
      membership: {
        type: GraphQLMemberOf,
        description:
          'This represents a MemberOf relationship (ie: Collective backed by an Individual) attached to the Order.',
        async resolve(order) {
          return models.Member.findOne({
            where: {
              MemberCollectiveId: order.FromCollectiveId,
              CollectiveId: order.CollectiveId,
              role: roles.BACKER,
              TierId: order.TierId,
            },
          });
        },
      },
      permissions: {
        type: new GraphQLNonNull(GraphQLOrderPermissions),
        description: 'The permissions given to current logged in user for this order',
        async resolve(order) {
          return order; // Individual fields are set by OrderPermissions resolvers
        },
      },
      accountingCategory: {
        type: GraphQLAccountingCategory,
        description: 'The accounting category attached to this order',
        async resolve(order, _, req) {
          if (order.AccountingCategoryId) {
            return req.loaders.AccountingCategory.byId.load(order.AccountingCategoryId);
          }
        },
      },
      balanceAccountingCategory: {
        type: GraphQLAccountingCategory,
        description:
          'The balance/clearing accounting category the funds were received through (only visible to host admins and accountants)',
        async resolve(order, _, { loaders, remoteUser }) {
          if (!order.BalanceAccountingCategoryId) {
            return null;
          }
          const collective = order.collective || (await loaders.Collective.byId.load(order.CollectiveId));
          if (remoteUser?.hasRole([roles.ACCOUNTANT, roles.ADMIN], collective?.HostCollectiveId)) {
            return loaders.AccountingCategory.byId.load(order.BalanceAccountingCategoryId);
          }
          return null;
        },
      },
      activities: {
        // We're not paginating yet, but already using the collection type to introduce it without breaking changes in the future
        type: new GraphQLNonNull(GraphQLActivityCollection),
        extensions: { cost: { listSize: 100 } },
        description: 'The list of activities (ie. approved, edited, etc) for this Order ordered by date ascending',
        async resolve(order, _, req) {
          let activities = await req.loaders.Order.activities.load(order.id);
          if (!(await OrdersLib.canSeeOrderPrivateActivities(req, order))) {
            activities = activities.filter((activity: Activity) => !PRIVATE_ORDER_ACTIVITIES.includes(activity.type));
          }

          return {
            nodes: activities,
            totalCount: activities.length,
            limit: activities.length,
            offset: 0,
          };
        },
      },
      data: {
        type: GraphQLJSON,
        description: 'Data related to the order',
        resolve(order) {
          // There used to be some public values allowed (thegivingblock, ORDER_PUBLIC_DATA_FIELDS), but not anymore
          return pick(order.data, []);
        },
      },
      customData: {
        type: GraphQLJSON,
        description:
          'Custom data related to the order, based on the fields described by tier.customFields. Must be authenticated as an admin of the fromAccount or toAccount (returns null otherwise)',
        async resolve(order, _, req) {
          if (!OrdersLib.validateOrderScope(req)) {
            return null;
          }

          const [fromCollective, collective] = await Promise.all([
            req.loaders.Collective.byId.load(order.FromCollectiveId),
            req.loaders.Collective.byId.load(order.CollectiveId),
          ]);

          const canSeeCustomData =
            req.remoteUser &&
            (req.remoteUser.isAdminOfCollective(collective) || req.remoteUser.isAdminOfCollective(fromCollective));

          if (canSeeCustomData) {
            return order.data?.customData || {};
          } else {
            return null;
          }
        },
      },
      memo: {
        type: GraphQLString,
        description:
          'Memo field which adds additional details about the order. For example in added funds this can be a note to mark what method (cheque, money order) the funds were received.',
        async resolve(order, _, req) {
          if (!OrdersLib.validateOrderScope(req)) {
            return null;
          }

          const collective = order.collective || (await req.loaders.Collective.byId.load(order.CollectiveId));
          const hostCollectiveId = collective?.HostCollectiveId;
          if (req.remoteUser && req.remoteUser.hasRole([roles.ACCOUNTANT, roles.ADMIN], hostCollectiveId)) {
            return order.data?.memo;
          } else {
            return null;
          }
        },
      },
      createdByAccount: {
        type: GraphQLAccount,
        description: 'The account who created this order',
        async resolve(order, _, req: express.Request) {
          if (!order.CreatedByUserId) {
            return null;
          }

          const user = await req.loaders.User.byId.load(order.CreatedByUserId);
          if (user && user.CollectiveId) {
            const [userCollective, fromCollective, toCollective] = await req.loaders.Collective.byId.loadMany([
              user.CollectiveId,
              order.FromCollectiveId,
              order.CollectiveId,
            ]);
            const hostCollectiveId = toCollective instanceof Error ? null : toCollective?.HostCollectiveId;
            const hasContextPermission =
              !(fromCollective instanceof Error) &&
              fromCollective?.data?.UserId === order.CreatedByUserId &&
              getContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, fromCollective.id);
            const isHostAdminOrAccountant = req.remoteUser?.hasRole([roles.ACCOUNTANT, roles.ADMIN], hostCollectiveId);
            if (
              userCollective &&
              !(userCollective instanceof Error) &&
              fromCollective &&
              !(fromCollective instanceof Error) &&
              (canSeeIncognitoProfile(req, fromCollective) || hasContextPermission || isHostAdminOrAccountant) &&
              // The user is only returned to people who can see both their profile and the contributor
              (await canSeeAllPrivateAccounts(req, [userCollective, fromCollective]))
            ) {
              return userCollective;
            }
          }
        },
      },
      processedAt: {
        type: GraphQLDateTime,
        description: 'Date the funds were received.',
        async resolve(order) {
          return order?.processedAt;
        },
      },
      pendingContributionData: {
        type: GraphQLPendingOrderData,
        description: 'Data about the pending contribution',
        async resolve(order, _, req) {
          if (!OrdersLib.validateOrderScope(req)) {
            return null;
          }

          const pendingContributionFields = ['expectedAt', 'paymentMethod', 'ponumber', 'fromAccountInfo', 'memo'];
          const fromCollective = await req.loaders.Collective.byId.load(order.FromCollectiveId);
          const collective = await req.loaders.Collective.byId.load(order.CollectiveId);
          if (
            req.remoteUser?.isAdminOfCollectiveOrHost(fromCollective) ||
            req.remoteUser?.isAdminOfCollectiveOrHost(collective)
          ) {
            return pick(order.data, pendingContributionFields);
          }
          return null;
        },
      },
      needsConfirmation: {
        type: GraphQLBoolean,
        description: 'Whether the order needs confirmation (3DSecure/SCA)',
        async resolve(order, _, req) {
          order.fromCollective =
            order.fromCollective || (await req.loaders.Collective.byId.load(order.FromCollectiveId));
          if (!req.remoteUser?.isAdminOfCollective(order.fromCollective)) {
            return null;
          }
          return Boolean(
            ['REQUIRE_CLIENT_CONFIRMATION', 'ERROR', 'PENDING'].includes(order.status) && order.data?.needsConfirmation,
          );
        },
      },
      comments: {
        type: CommentCollection,
        description: 'Returns the list of comments for this order, or `null` if user is not allowed to see them',
        args: {
          ...CollectionArgs,
          orderBy: {
            type: GraphQLChronologicalOrderInput,
            defaultValue: { field: 'createdAt', direction: 'ASC' },
          },
        },
        async resolve(order, { limit, offset, orderBy }, req) {
          if (!(await OrdersLib.canComment(req, order))) {
            return null;
          }

          const type = [CommentType.PRIVATE_NOTE];

          const { rows: nodes, count: totalCount } = await models.Comment.findAndCountAll({
            where: { OrderId: order.id, type },
            order: [[orderBy.field, orderBy.direction]],
            offset,
            limit,
          });

          return {
            offset,
            limit,
            totalCount,
            nodes,
          };
        },
      },
      transactionImportRow: {
        type: GraphQLTransactionsImportRow,
        description:
          '[Host admins only] If the order was associated with a transactions import row, this field will reference it',
        async resolve(order, _, req) {
          if (await OrdersLib.canSeeOrderTransactionImportRow(req, order)) {
            return req.loaders.TransactionsImportRow.byOrderId.load(order.id);
          }
        },
      },
    };
  },
});
