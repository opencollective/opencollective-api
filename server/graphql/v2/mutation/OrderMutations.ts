import config from 'config';
import type express from 'express';
import { GraphQLBoolean, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import {
  cloneDeep,
  difference,
  flatten,
  get,
  groupBy,
  isEmpty,
  isNil,
  isNull,
  isUndefined,
  keyBy,
  keys,
  mapValues,
  omit,
  omitBy,
  pick,
  uniq,
  uniqBy,
} from 'lodash';
import { CreationAttributes } from 'sequelize';

import { roles } from '../../../constants';
import activities from '../../../constants/activities';
import { CollectiveType } from '../../../constants/collectives';
import { Service } from '../../../constants/connected-account';
import type { SupportedCurrency } from '../../../constants/currencies';
import FEATURE from '../../../constants/feature';
import OrderStatuses from '../../../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../constants/paymentMethods';
import { getBalanceAccountingCategoryIdForImportRow } from '../../../lib/accounting/categorization/balance-accounts';
import { applyContributionAccountingCategoryRules } from '../../../lib/accounting/categorization/contribution-rules';
import { checkFeatureAccess } from '../../../lib/allowed-features';
import { purgeAllCachesForAccount, purgeCacheForCollective } from '../../../lib/cache';
import { checkCaptcha } from '../../../lib/check-captcha';
import { roundCentsAmount } from '../../../lib/currency';
import logger from '../../../lib/logger';
import {
  assertNotBlockedByHost,
  assertNotBlockedByHostForRequester,
  logContributionFromBlockedAccount,
} from '../../../lib/moderation/blocked-accounts';
import {
  createOrderUpdatedActivity,
  moveBackerMembership,
  syncBackerMembershipTier,
} from '../../../lib/order-tier-change';
import { isBalanceOnlyCollectiveType } from '../../../lib/payments';
import { getHostPaypalAccount } from '../../../lib/paypal';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import { optsSanitizeHtmlForSimplified, sanitizeHTML } from '../../../lib/sanitize-html';
import { checkGuestContribution, checkOrdersLimit } from '../../../lib/security/limit';
import { orderFraudProtection } from '../../../lib/security/order';
import { reportErrorToSentry } from '../../../lib/sentry';
import stripe, { convertToStripeAmount, sanitizeStripeError } from '../../../lib/stripe';
import {
  updateOrderSubscription,
  updatePaymentMethodForSubscription,
  updateSubscriptionDetails,
} from '../../../lib/subscriptions';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import { canUseFeature } from '../../../lib/user-permissions';
import models, { Op, Order, sequelize } from '../../../models';
import type Collective from '../../../models/Collective';
import { MigrationLogType } from '../../../models/MigrationLog';
import type PaymentMethod from '../../../models/PaymentMethod';
import type Tier from '../../../models/Tier';
import type Transaction from '../../../models/Transaction';
import {
  isPaypalSubscriptionPaymentMethod,
  updateSubscriptionWithPaypal,
} from '../../../paymentProviders/paypal/subscription';
import { getPaypalHostForOrder } from '../../../paymentProviders/paypal/subscription-host';
import { checkIsValidBalanceAccountingCategory } from '../../common/balance-accounting-categories';
import { checkReceiveFinancialContributions } from '../../common/features';
import * as OrdersLib from '../../common/orders';
import { checkRemoteUserCanRoot, checkRemoteUserCanUseOrders, checkScope } from '../../common/scope-check';
import {
  BadRequest,
  FeatureNotAllowedForUser,
  Forbidden,
  NotFound,
  Unauthorized,
  ValidationFailed,
} from '../../errors';
import {
  assertCanSeeOrderRecipient,
  confirmOrder as confirmOrderLegacy,
  createOrder as createOrderLegacy,
  getOrderTaxInfoFromTaxInput,
} from '../../v1/mutations/orders';
import { getIntervalFromContributionFrequency } from '../enum/ContributionFrequency';
import { GraphQLProcessOrderAction } from '../enum/ProcessOrderAction';
import { TierFrequencyKey } from '../enum/TierFrequency';
import {
  fetchAccountingCategoryWithReference,
  GraphQLAccountingCategoryReferenceInput,
  type GraphQLAccountingCategoryReferenceInputFields,
} from '../input/AccountingCategoryInput';
import {
  type AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import {
  type AmountInputType,
  assertAmountInputCurrency,
  getValueInCentsFromAmountInput,
  GraphQLAmountInput,
} from '../input/AmountInput';
import { GraphQLGuestInfoInput, GraphQLGuestInfoInputFields } from '../input/GuestInfoInput';
import {
  GraphQLOrderCreateInput,
  GraphQLPendingOrderCreateInput,
  GraphQLPendingOrderEditInput,
} from '../input/OrderCreateInput';
import {
  fetchOrdersWithReferences,
  fetchOrderWithReference,
  getDatabaseIdFromOrderReference,
  GraphQLOrderReferenceInput,
  type OrderReferenceInputGraphQLType,
} from '../input/OrderReferenceInput';
import { GraphQLOrderUpdateInput } from '../input/OrderUpdateInput';
import { getLegacyPaymentMethodFromPaymentMethodInput } from '../input/PaymentMethodInput';
import {
  fetchPaymentMethodWithReference,
  GraphQLPaymentMethodReferenceInput,
} from '../input/PaymentMethodReferenceInput';
import GraphQLStripePaymentIntentInput, {
  GraphQLStripePaymentIntentInputFields,
} from '../input/StripePaymentIntentInput';
import type { TaxInput } from '../input/TaxInput';
import { fetchTierWithReference, GraphQLTierReferenceInput } from '../input/TierReferenceInput';
import {
  fetchTransactionsImportRowWithReference,
  type GraphQLTransactionsImportRowReferenceInputFields,
} from '../input/TransactionsImportRowReferenceInput';
import { GraphQLAccount } from '../interface/Account';
import { UncategorizedValue } from '../object/AccountingCategory';
import { GraphQLOrder } from '../object/Order';
import { GraphQLStripeError } from '../object/StripeError';
import GraphQLStripePaymentIntent from '../object/StripePaymentIntent';

const GraphQLOrderWithPayment = new GraphQLObjectType({
  name: 'OrderWithPayment',
  fields: () => ({
    order: {
      type: new GraphQLNonNull(GraphQLOrder),
      description: 'The order created',
    },
    guestToken: {
      type: GraphQLString,
      description: 'If donating as a guest, this will contain your guest token to confirm your order',
    },
    stripeError: {
      type: GraphQLStripeError,
      description:
        'This field will be set if the order was created but there was an error with Stripe during the payment',
    },
  }),
});

type TaxValues = { amount?: AmountInputType; rate?: number; percentage?: number };

type TierReference = { id?: string; legacyId?: number; isCustom?: boolean };

type CreateOrderArgs = {
  order: {
    quantity?: number;
    amount: AmountInputType;
    frequency: string;
    fromAccount?: AccountReferenceInput;
    fromAccountInfo?: { name?: string; email?: string };
    toAccount: AccountReferenceInput;
    guestInfo?: GraphQLGuestInfoInputFields;
    paymentMethod?: Record<string, unknown> & { stripePaymentIntentId?: string };
    platformTipAmount?: AmountInputType;
    tax?: TaxInput;
    taxes?: TaxInput[];
    tier?: TierReference;
    data?: Record<string, unknown>;
    customData?: Record<string, unknown>;
    context?: Record<string, unknown>;
    isBalanceTransfer?: boolean;
    tags?: string[];
  };
};

type CancelOrderArgs = {
  order: OrderReferenceInputGraphQLType;
  reason?: string;
  reasonCode?: string;
  removeAsContributor?: boolean;
  messageForContributor?: string;
};

type UpdateOrderArgs = {
  order: OrderReferenceInputGraphQLType;
  paymentMethod?: Parameters<typeof fetchPaymentMethodWithReference>[0];
  paypalSubscriptionId?: string;
  tier?: TierReference;
  amount?: AmountInputType;
  platformTipAmount?: AmountInputType;
};

type UpdateOrderAccountingCategoryArgs = {
  order: OrderReferenceInputGraphQLType;
  accountingCategory?: GraphQLAccountingCategoryReferenceInputFields;
};

type ConfirmOrderArgs = {
  order: OrderReferenceInputGraphQLType;
  guestToken?: string;
};

type ProcessPendingOrderArgs = {
  order: OrderReferenceInputGraphQLType & {
    amount?: AmountInputType;
    tax?: TaxInput;
    paymentProcessorFee?: AmountInputType;
    platformTip?: AmountInputType;
    hostFeePercent?: number;
    processedAt?: Date;
    transactionsImportRow?: GraphQLTransactionsImportRowReferenceInputFields;
  };
  action: 'MARK_AS_PAID' | 'MARK_AS_EXPIRED';
};

type MoveOrdersArgs = {
  orders: OrderReferenceInputGraphQLType[];
  fromAccount?: AccountReferenceInput;
  tier?: TierReference;
  makeIncognito?: boolean;
  force?: boolean;
};

type PendingOrderFields = {
  amount: AmountInputType & { currency?: SupportedCurrency };
  fromAccountInfo?: { name?: string; email?: string };
  tax?: TaxInput;
  tier?: TierReference;
  description?: string;
  memo?: string;
  ponumber?: string;
  paymentMethod?: NonNullable<Order['data']>['paymentMethod'];
  expectedAt?: Date;
  hostFeePercent?: number;
  accountingCategory?: GraphQLAccountingCategoryReferenceInputFields;
};

type CreatePendingOrderArgs = {
  order: PendingOrderFields & { fromAccount: AccountReferenceInput; toAccount: AccountReferenceInput };
};

type EditPendingOrderArgs = {
  order: PendingOrderFields &
    OrderReferenceInputGraphQLType & { fromAccount?: AccountReferenceInput; platformTipAmount?: AmountInputType };
};

type StartResumeOrdersProcessArgs = {
  account: AccountReferenceInput;
  message?: string;
};

const getTaxAmount = (baseAmount: number, tax: TaxValues | undefined, currency: SupportedCurrency) => {
  if (tax) {
    if (tax.amount) {
      return getValueInCentsFromAmountInput(tax.amount);
    } else if (tax.rate) {
      return roundCentsAmount(tax.rate * baseAmount, currency);
    } else if (tax.percentage) {
      return roundCentsAmount((tax.percentage / 100) * baseAmount, currency);
    }
  }

  return 0;
};

/**
 * Computes the total amount for an order
 * @param {number} baseAmount
 * @param {number} platformTipAmount
 * @param {OrderTaxInput | TaxInput | OrderTax} taxInput
 * @param {SupportedCurrency} currency
 */
const getTotalAmountForOrderInput = (
  baseAmount: number,
  platformTipAmount: number | null,
  tax: TaxValues | undefined,
  currency: SupportedCurrency,
) => {
  if (tax) {
    baseAmount += getTaxAmount(baseAmount, tax, currency);
  }

  if (platformTipAmount) {
    baseAmount += platformTipAmount;
  }

  return baseAmount;
};

const getOrderBaseAmount = (order: Order) => {
  return order.totalAmount - (order.taxAmount || 0) - (order.platformTipAmount || 0);
};

/**
 * Whether host admins can record pending contributions from this account without root access: it must be the host
 * itself, an account approved by the host, one of its vendors, or the host must be allowed to add funds from any
 * account.
 */
const canHostRecordContributionFromAccount = (host: Collective, fromAccount: Collective): boolean => {
  return (
    fromAccount.id === host.id ||
    (fromAccount.HostCollectiveId === host.id && Boolean(fromAccount.approvedAt)) ||
    (fromAccount.type === CollectiveType.VENDOR && fromAccount.ParentCollectiveId === host.id) ||
    Boolean(!host.isPrivate && (host.data?.allowAddFundsFromAllAccounts || host.data?.isTrustedHost))
  );
};

/** Whether the order was created by an admin of the host on behalf of an account that the user does not administer */
const isCreatedByHostAdminForAnotherAccount = async (
  order: Order,
  host: Collective,
  account: Collective,
): Promise<boolean> => {
  const creator = order.CreatedByUserId ? await models.User.findByPk(order.CreatedByUserId) : null;
  if (!creator) {
    return false;
  }

  await creator.populateRoles();
  return creator.isAdminOfCollective(host) && !creator.isAdminOfCollective(account);
};

/**
 * A wrapper around `getOrderTaxInfoFromTaxInput` that will throw if the tax rate is out of bounds or if the
 * tax amount doesn't match the tax percentage.
 */
const getOrderTaxInfo = (
  taxInput: TaxInput | undefined,
  quantity: number,
  orderAmount: AmountInputType,
  fromAccount: Collective,
  toAccount: Collective,
  host: Collective,
  currency: SupportedCurrency,
) => {
  let taxInfo, taxAmount;
  if (taxInput) {
    if (taxInput.rate < 0 || taxInput.rate > 1) {
      throw new ValidationFailed('Tax rate must be between 0 and 1');
    }

    const grossAmount = quantity * getValueInCentsFromAmountInput(orderAmount);
    taxInfo = getOrderTaxInfoFromTaxInput(taxInput, fromAccount, toAccount, host);
    taxAmount = getTaxAmount(grossAmount, taxInput, currency);
    const taxAmountFromInput = taxInput.amount && getValueInCentsFromAmountInput(taxInput.amount);
    if (taxInfo.percentage && taxAmountFromInput) {
      const amountDiff = Math.abs(taxAmountFromInput - taxAmount);
      if (amountDiff > 1) {
        // We tolerate a diff by 1 cent to account for rounding. Example: with a contribution of 12$, 15% tax, the gross amount
        // is $10.43 and the tax amount could be rounded either to $1.56 (14.95%) or $1.57 (15.05%). When that happens, the most important
        // is to make sure that we respect the total amount of the order.
        throw new Error(`Tax amount doesn't match tax percentage. Expected ${taxAmount}, got ${taxAmountFromInput}`);
      }
    }
  }

  return { taxInfo, taxAmount };
};

const orderMutations = {
  createOrder: {
    type: new GraphQLNonNull(GraphQLOrderWithPayment),
    description: 'To submit a new order. Scope: "orders".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLOrderCreateInput),
      },
    },
    async resolve(_: void, args: CreateOrderArgs, req: express.Request) {
      // Ok for non-authenticated users, we only check scope
      if (!checkScope(req, 'orders')) {
        throw new Unauthorized('The User Token is not allowed for operations in scope "orders".');
      }

      if ((args.order.taxes?.length as number) > 1) {
        throw new Error('Attaching multiple taxes is not supported yet');
      }

      const { order } = args;
      const tax = order.tax || order.taxes?.[0];
      const platformTip = order.platformTipAmount;
      const platformTipAmount = platformTip ? getValueInCentsFromAmountInput(platformTip) : 0;
      if (platformTipAmount < 0) {
        throw new ValidationFailed('Platform tip amount cannot be negative');
      }
      const loadersParams = { loaders: req.loaders, throwIfMissing: true };
      const loadAccount = (account: AccountReferenceInput) => fetchAccountWithReference(account, loadersParams);
      const tier = order.tier && (await fetchTierWithReference(order.tier, loadersParams));
      const fromCollective = order.fromAccount && (await loadAccount(order.fromAccount));
      const collective = await loadAccount(order.toAccount);
      await assertCanSeeOrderRecipient(req, collective, { fromCollective, isBalanceTransfer: order.isBalanceTransfer });
      const expectedCurrency = (tier && tier.currency) || collective.currency;

      let paymentMethod;
      if (order.isBalanceTransfer && !order.paymentMethod) {
        if (!req.remoteUser?.isAdminOfCollectiveOrHost(fromCollective)) {
          throw new Forbidden("You don't have permission to transfer the balance of this account");
        }
        const internalTransferPaymentMethod = await fromCollective!.getOrCreateInternalPaymentMethod();
        paymentMethod = internalTransferPaymentMethod;
      } else {
        paymentMethod = await getLegacyPaymentMethodFromPaymentMethodInput(order.paymentMethod);
      }

      if (order.paymentMethod?.stripePaymentIntentId) {
        (paymentMethod as Record<string, unknown>).stripePaymentIntentId = order.paymentMethod.stripePaymentIntentId;
      }

      // Ensure amounts are provided with the right currency
      ['platformTipAmount', 'amount', 'tax.amount'].forEach(field => {
        const amount = get(order, field);
        if (amount) {
          assertAmountInputCurrency(amount, expectedCurrency, { name: field });
        }
      });

      const amountInCents = getValueInCentsFromAmountInput(order.amount);
      const quantity = order.quantity ?? 1;
      if (!Number.isInteger(quantity) || quantity < 1) {
        throw new ValidationFailed('Quantity must be at least 1');
      }
      const legacyOrderObj = {
        quantity,
        amount: amountInCents,
        currency: expectedCurrency,
        interval: getIntervalFromContributionFrequency(order.frequency),
        taxAmount: tax && getTaxAmount(amountInCents * quantity, tax, expectedCurrency),
        tax: tax,
        paymentMethod,
        fromCollective: fromCollective && { id: fromCollective.id },
        fromAccountInfo: order.fromAccountInfo,
        collective: { id: collective.id },
        totalAmount: getTotalAmountForOrderInput(amountInCents * quantity, platformTipAmount, tax, expectedCurrency),
        data: order.data, // We're filtering data before saving it (see `ORDER_PUBLIC_DATA_FIELDS`)
        customData: order.customData,
        isBalanceTransfer: order.isBalanceTransfer,
        tier: tier && { id: tier.id },
        guestInfo: order.guestInfo,
        context: order.context,
        tags: order.tags,
        platformTipAmount,
      };

      // Check 2FA for non-guest contributions
      if (req.remoteUser) {
        const isUsingBalance = paymentMethod?.service === 'opencollective' && paymentMethod?.type === 'collective';
        // This covers the case where the user is transfering balance between their own collectives
        const isCollectiveRelated =
          fromCollective?.id === collective.ParentCollectiveId || fromCollective?.ParentCollectiveId === collective.id;
        const onlyAskOnLogin = isUsingBalance && !isCollectiveRelated ? false : true;
        await twoFactorAuthLib.enforceForAccount(req, fromCollective, { onlyAskOnLogin });
      }

      const result = await createOrderLegacy(legacyOrderObj, req);
      return { ...pick(result, ['order', 'stripeError']), guestToken: result.order.data?.guestToken };
    },
  },
  cancelOrder: {
    type: GraphQLOrder,
    description: 'Cancel an order. Scope: "orders".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLOrderReferenceInput),
        description: 'Object matching the OrderReferenceInput (id)',
      },
      reason: {
        type: GraphQLString,
        description: 'Reason for cancelling subscription',
      },
      reasonCode: {
        type: GraphQLString,
        description: 'Category for cancelling subscription',
      },
      removeAsContributor: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Remove the contributor from the collective public profile. Host admins only.',
      },
      messageForContributor: {
        type: GraphQLString,
        description: 'Optional message to send to the contributor. Host admins only.',
      },
    },
    async resolve(_: void, args: CancelOrderArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      const order = await fetchOrderWithReference(args.order, {
        throwIfMissing: false,
        include: [
          { association: 'paymentMethod' },
          { model: models.Subscription },
          { model: models.Collective, as: 'collective' },
          { model: models.Collective, as: 'fromCollective' },
          { model: models.Tier, as: 'Tier', required: false },
        ],
      });

      if (!order) {
        throw new NotFound('Recurring contribution not found');
      }

      const isHostAdmin = await OrdersLib.isOrderHostAdmin(req, order);
      const hasHostOptions = Boolean(args.removeAsContributor || args.messageForContributor);
      if (hasHostOptions && !isHostAdmin) {
        throw new Forbidden('Only host admins can use these options');
      }

      await OrdersLib.canCancelOrder(req, order, { throw: true });

      if (args.removeAsContributor && !(await OrdersLib.canRemoveContributorFromOrder(req, order))) {
        throw new Forbidden("You don't have permission to remove contributor from the collective");
      } else if (!order.Subscription) {
        throw new Error('This contribution is not a recurring contribution');
      }

      const host = order.collective!.HostCollectiveId
        ? await req.loaders.Collective.byId.load(order.collective!.HostCollectiveId)
        : null;
      const messageForContributor = isHostAdmin
        ? OrdersLib.sanitizeMessageForContributor(args.messageForContributor)
        : null;

      // Check 2FA
      await twoFactorAuthLib.enforceForAccount(req, isHostAdmin && host ? host : order.fromCollective, {
        onlyAskOnLogin: true,
      });

      const previousStatus = order.status;
      await sequelize.transaction(async transaction => {
        await order.update(
          {
            status: OrderStatuses.CANCELLED,
            // Drop pending async pause/reactivation so the batch cron does not revive the cancelled subscription
            data: { ...omit(order.data, ['needsAsyncReactivation', 'needsAsyncPause']), previousStatus },
          },
          { transaction },
        );

        if (isHostAdmin && args.removeAsContributor) {
          await models.Member.destroy({
            where: {
              MemberCollectiveId: order.FromCollectiveId,
              CollectiveId: order.CollectiveId,
              role: roles.BACKER,
            },
            transaction,
          });
        }

        // `deactivate` can perform an external PayPal call. If it fails, the function will throw and the transaction will be rolled back.
        if (order.Subscription!.isActive) {
          await order.Subscription!.deactivate(isHostAdmin ? 'Cancelled by host admin' : undefined, host!, transaction);
        } else if (previousStatus === OrderStatuses.PAUSED && order.Subscription!.paypalSubscriptionId) {
          // Paused contributions are only suspended on PayPal, where they can be activated again: cancel them there too
          const paypalHost = await getPaypalHostForOrder(order);
          if (paypalHost && (await getHostPaypalAccount(paypalHost))) {
            await order.Subscription!.deactivate('Cancelled while paused', paypalHost, transaction).catch(error => {
              // Not found: the host has connected another PayPal account since
              if (get(error, 'metadata.status') !== 404) {
                throw error;
              }
            });
          }
        }
      });

      // The SUBSCRIPTION_CANCELED activity sends the user-facing email for this
      // host-driven cancel flow. The follow-up CONTRIBUTOR_REMOVED_BY_HOST activity
      // is recorded for the timeline / webhooks only — it has no email template,
      // so the contributor doesn't receive duplicate notifications.
      const cancelFlowHostAction = isHostAdmin
        ? {
            cancel: true,
            refund: false,
            removeAsContributor: Boolean(args.removeAsContributor),
          }
        : undefined;

      await models.Activity.create({
        type: activities.SUBSCRIPTION_CANCELED,
        CollectiveId: order.CollectiveId,
        FromCollectiveId: order.FromCollectiveId,
        HostCollectiveId: order.collective!.HostCollectiveId,
        OrderId: order.id,
        UserId: req.remoteUser.id,
        UserTokenId: req.userToken?.id,
        data: {
          subscription: order.Subscription,
          collective: order.collective!.minimal,
          user: req.remoteUser.minimal,
          fromCollective: order.fromCollective!.minimal,
          host: host?.minimal,
          reason: args.reason,
          reasonCode: args.reasonCode,
          order: order.info,
          tier: order.Tier?.info,
          previousStatus,
          messageForContributors: messageForContributor,
          messageSource: isHostAdmin ? 'HOST' : 'CONTRIBUTOR',
          hostAction: cancelFlowHostAction,
        },
      });

      if (isHostAdmin && args.removeAsContributor) {
        await models.Activity.create({
          type: activities.CONTRIBUTOR_REMOVED_BY_HOST,
          CollectiveId: order.CollectiveId,
          FromCollectiveId: order.FromCollectiveId,
          HostCollectiveId: order.collective!.HostCollectiveId,
          OrderId: order.id,
          UserId: req.remoteUser.id,
          UserTokenId: req.userToken?.id,
          data: {
            collective: order.collective!.minimal,
            host: host?.minimal,
            user: req.remoteUser.minimal,
            fromCollective: order.fromCollective!.minimal,
            order: order.info,
            messageForContributors: messageForContributor,
            messageSource: 'HOST',
            hostAction: cancelFlowHostAction,
          },
        });
      }

      if (isHostAdmin) {
        purgeCacheForCollective(order.fromCollective!.slug);
        purgeCacheForCollective(order.collective!.slug);
      }

      return order.reload();
    },
  },
  updateOrder: {
    type: GraphQLOrder,
    description: `Update an Order's amount, tier, or payment method. Scope: "orders".`,
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLOrderReferenceInput),
        description: 'Reference to the Order to update',
      },
      paymentMethod: {
        type: GraphQLPaymentMethodReferenceInput,
        description: 'Reference to a Payment Method to update the order with',
      },
      paypalSubscriptionId: {
        type: GraphQLString,
        description: 'To update the order with a PayPal subscription',
      },
      tier: {
        type: GraphQLTierReferenceInput,
        description: 'Reference to a Tier to update the order with',
      },
      amount: {
        type: GraphQLAmountInput,
        description: 'New amount to charge the contributor, excluding the platform tip. Includes taxes if any.',
      },
      platformTipAmount: {
        type: GraphQLAmountInput,
        description:
          'Platform tip for this order. Omit or pass null to keep the current tip; provide a value (including zero) to update it.',
      },
    },
    async resolve(_: void, args: UpdateOrderArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      const decodedId = await getDatabaseIdFromOrderReference(args.order, { loaders: req.loaders });
      const haveDetailsChanged = !isUndefined(args.amount) || !isUndefined(args.tier) || !isNil(args.platformTipAmount);
      const hasPaymentMethodChanged = !isUndefined(args.paymentMethod) || Boolean(args.paypalSubscriptionId);

      let order = await models.Order.findOne({
        where: { id: decodedId },
        include: [
          { model: models.Subscription, required: true },
          { association: 'collective', required: true },
          { association: 'fromCollective', required: true },
          { association: 'paymentMethod' },
          { association: 'Tier' },
        ],
      });

      if (!order) {
        throw new ValidationFailed('This order does not seem to exist');
      }
      if (!req.remoteUser.isAdminOfCollective(order.fromCollective)) {
        checkRemoteUserCanRoot(req, { rootOnlyMessage: "You don't have permission to update this order" });
      }
      if (!order.Subscription!.isActive && order.status !== OrderStatuses.PAUSED) {
        throw new Error('Order must be active to be updated');
      } else if (args.paypalSubscriptionId && args.paymentMethod) {
        throw new Error('paypalSubscriptionId and paymentMethod are mutually exclusive');
      } else if (haveDetailsChanged && !isUndefined(args.paymentMethod)) {
        // For non-paypal contributions, there's no transaction/rollback strategy if updating the payment method fails
        // after updating the order. We could end up with partially migrated subscriptions
        // if we allow changing both at the same time.
        throw new Error(
          'Amount and payment method cannot be updated at the same time, please update one after the other',
        );
      } else if (order.status === OrderStatuses.PAUSED) {
        if (order.data?.needsAsyncDeactivation || order.data?.needsAsyncPause || order.data?.needsAsyncReactivation) {
          throw new Error('This order is currently being synchronized, please try again later');
        } else if (
          !['AVAILABLE', 'ACTIVE'].includes(await checkReceiveFinancialContributions(order.collective!, req))
        ) {
          throw new Error(
            'This order cannot be updated because the collective is not able to receive financial contributions',
          );
        }
      }

      // Blocked contributors can't change their contribution. Cancelling it remains possible.
      if (!req.remoteUser.isAdmin(order.collective.HostCollectiveId)) {
        await assertNotBlockedByHost(order.collective.HostCollectiveId, {
          user: req.remoteUser,
          accounts: [order.fromCollective],
        });
      }

      // Check 2FA
      await twoFactorAuthLib.enforceForAccount(req, order.fromCollective!, { onlyAskOnLogin: true });

      // Check before updating the details below, so a rejected payment method change doesn't leave a partial update
      if (hasPaymentMethodChanged && isBalanceOnlyCollectiveType(order.fromCollective!.type)) {
        throw new ValidationFailed('Changing the payment method is not allowed for this contribution');
      }

      // PayPal bills via the external subscription plan; amount/tier changes must go through PayPal approval.
      if (haveDetailsChanged && isPaypalSubscriptionPaymentMethod(order.paymentMethod) && !args.paypalSubscriptionId) {
        throw new ValidationFailed(
          'To change the amount or tier for a PayPal subscription, you must complete the PayPal approval flow.',
        );
      }

      let detailsUpdate: Awaited<ReturnType<typeof updateSubscriptionDetails>> | undefined;

      // Update details (eg. amount, tier)
      if (haveDetailsChanged) {
        // The permissions of the user on the account that owns the payment method may have changed since the order was created
        const paymentMethodAccount = await order.paymentMethod?.getCollective();
        if (paymentMethodAccount && !req.remoteUser.isAdminOfCollectiveOrHost(paymentMethodAccount)) {
          checkRemoteUserCanRoot(req, { rootOnlyMessage: "You don't have permission to use this payment method" });
        }

        // When the tier is not provided, keep targeting the current one, or the pending one if an upgrade is waiting
        // for a payment (see `server/lib/order-tier-change.ts`).
        const tier =
          isNull(args.tier) || args.tier?.isCustom
            ? null
            : args.tier
              ? await fetchTierWithReference(args.tier, { throwIfMissing: true })
              : (order.data?.pendingTierChange && (await models.Tier.findByPk(order.data.pendingTierChange.TierId))) ||
                order.Tier;

        const expectedCurrency = order.currency;
        if (!isUndefined(args.amount)) {
          assertAmountInputCurrency(args.amount, expectedCurrency, { name: 'amount' });
        }
        if (!isNil(args.platformTipAmount)) {
          assertAmountInputCurrency(args.platformTipAmount, expectedCurrency, { name: 'platformTipAmount' });
        }

        // `args.amount` (when provided) is the post-tax total excluding the platform tip — i.e. it matches `Order.amount`.
        // When not provided, fall back to the order's existing amount under the same convention.
        const amountWithoutTip = !isUndefined(args.amount)
          ? getValueInCentsFromAmountInput(args.amount, { expectedCurrency })
          : order.totalAmount - order.platformTipAmount;
        const platformTipAmount = isNil(args.platformTipAmount)
          ? order.platformTipAmount
          : getValueInCentsFromAmountInput(args.platformTipAmount, { expectedCurrency });
        if (platformTipAmount < 0) {
          throw new ValidationFailed('Platform tip amount cannot be negative');
        }
        const newTotalAmount = amountWithoutTip + platformTipAmount;
        detailsUpdate = await updateSubscriptionDetails(order, tier, newTotalAmount, platformTipAmount, {
          remoteUser: req.remoteUser,
        });
      }

      if (hasPaymentMethodChanged) {
        const previousOrderStatus = order.status;
        if (args.paypalSubscriptionId) {
          // Update from PayPal subscription ID
          try {
            order = await updateSubscriptionWithPaypal(req.remoteUser, order, args.paypalSubscriptionId);
          } catch (error) {
            // Restore original subscription if it was modified
            if (detailsUpdate) {
              await updateOrderSubscription(
                order,
                detailsUpdate.previousOrderValues,
                detailsUpdate.previousSubscriptionValues,
                {
                  onUpdate:
                    detailsUpdate.tierChange === 'APPLIED'
                      ? transaction =>
                          syncBackerMembershipTier(order, detailsUpdate.requestedTierId, detailsUpdate.previousTierId, {
                            transaction,
                          })
                      : undefined,
                },
              );
            }

            reportErrorToSentry(error as Error, { req });
            throw error;
          }
        } else {
          // Update payment method
          const newPaymentMethod = await fetchPaymentMethodWithReference(args.paymentMethod!);
          order = await updatePaymentMethodForSubscription(req.remoteUser, order, newPaymentMethod);
        }

        // Create resume activity if the order was previously paused
        if (previousOrderStatus === OrderStatuses.PAUSED) {
          try {
            await order.createResumeActivity(req.remoteUser, { UserTokenId: req.userToken?.id });
          } catch (error) {
            reportErrorToSentry(error as Error, { req });
          }
        }
      }

      // Audit trail for amount/tier changes
      if (detailsUpdate) {
        const changedFields = Object.keys(omit(detailsUpdate.previousOrderValues, ['data']));
        if (changedFields.length || detailsUpdate.tierChange !== 'NONE') {
          await createOrderUpdatedActivity(order, {
            user: req.remoteUser,
            UserTokenId: req.userToken?.id,
            changes: {
              previousValues: pick(detailsUpdate.previousOrderValues, changedFields),
              newValues: pick(order.dataValues, changedFields),
              tierChange: detailsUpdate.tierChange,
              previousTierId: detailsUpdate.previousTierId,
              requestedTierId: detailsUpdate.requestedTierId,
              pendingTierChange: order.data?.pendingTierChange ?? null,
              paypalSubscriptionId: args.paypalSubscriptionId ?? null,
            },
          });
        }

        if (detailsUpdate.tierChange === 'APPLIED') {
          purgeCacheForCollective(order.collective!.slug);
        }
      }

      return order;
    },
  },
  updateOrderBalanceAccountingCategory: {
    type: new GraphQLNonNull(GraphQLOrder),
    description: 'Update the balance/clearing accounting category of an order. Scope: "orders".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLOrderReferenceInput),
        description: 'Reference to the Order to update',
      },
      accountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'The balance/clearing accounting category to set. Pass null to unset.',
      },
    },
    async resolve(_: void, args: UpdateOrderAccountingCategoryArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      const order = (await fetchOrderWithReference(args.order, {
        throwIfMissing: true,
        include: [{ association: 'collective', required: true, include: [{ association: 'host', required: true }] }],
      }))!;
      if (!req.remoteUser.isAdmin(order.collective!.HostCollectiveId)) {
        throw new Unauthorized('Only host admins can update the balance accounting category of an order');
      }

      let accountingCategory = null;
      if (args.accountingCategory) {
        accountingCategory = await fetchAccountingCategoryWithReference(args.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        });
        checkIsValidBalanceAccountingCategory(accountingCategory, order.collective!.host!);
      }

      return order.update({ BalanceAccountingCategoryId: accountingCategory?.id || null });
    },
  },
  updateOrderAccountingCategory: {
    type: new GraphQLNonNull(GraphQLOrder),
    description: 'Update the accounting category of an order. Scope: "orders".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLOrderReferenceInput),
        description: 'Reference to the Order to update',
      },
      accountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'Reference to the Accounting Category to update the order with',
      },
    },
    async resolve(_: void, args: UpdateOrderAccountingCategoryArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      // Load order
      const order = (await fetchOrderWithReference(args.order, {
        throwIfMissing: true,
        include: [
          { association: 'collective', required: true, include: [{ association: 'host', required: true }] },
          { association: 'accountingCategory', required: false },
        ],
      }))!;
      if (!req.remoteUser.isAdmin(order.collective!.HostCollectiveId)) {
        throw new Unauthorized('Only host admins can update the accounting category of an order');
      } else if (!order.collective!.isActive) {
        throw new ValidationFailed('The collective is not active');
      }

      // Load accounting category
      let newAccountingCategory = null;
      if (args.accountingCategory === undefined) {
        throw new ValidationFailed('accountingCategory is required');
      } else if (args.accountingCategory) {
        newAccountingCategory = await fetchAccountingCategoryWithReference(args.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        });
      }

      // Check validity
      OrdersLib.checkCanUseAccountingCategoryForOrder(
        newAccountingCategory,
        order.collective!.host!,
        order.collective!,
      );

      // Trigger update
      const previousAccountingCategory = order.accountingCategory;
      if (previousAccountingCategory?.id !== newAccountingCategory?.id) {
        const valuesByRole = {
          ...(order.data?.valuesByRole ?? {}),
          ...{
            hostAdmin: {
              accountingCategory: newAccountingCategory?.id
                ? newAccountingCategory?.publicInfo
                : { code: UncategorizedValue },
            },
          },
        };
        await order.update({
          AccountingCategoryId: newAccountingCategory?.id || null,
          data: {
            ...order.data,
            valuesByRole,
          },
        });
        await models.Activity.create({
          type: activities.ORDER_UPDATED,
          UserId: req.remoteUser.id,
          CollectiveId: order.CollectiveId,
          FromCollectiveId: req.remoteUser.CollectiveId,
          OrderId: order.id,
          HostCollectiveId: order.collective!.HostCollectiveId,
          data: {
            previousData: { accountingCategory: previousAccountingCategory?.publicInfo || null },
            newData: { accountingCategory: newAccountingCategory?.publicInfo || null },
          },
        });
      }

      return order;
    },
  },
  confirmOrder: {
    type: new GraphQLNonNull(GraphQLOrderWithPayment),
    description: 'Confirm an order (strong customer authentication). Scope: "orders".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLOrderReferenceInput),
      },
      guestToken: {
        type: GraphQLString,
        description: 'If the order was made as a guest, you can use this field to authenticate',
      },
    },
    async resolve(_: void, args: ConfirmOrderArgs, req: express.Request) {
      // Ok for non-authenticated users, we only check scope
      if (!checkScope(req, 'orders')) {
        throw new Unauthorized('The User Token is not allowed for operations in scope "orders".');
      }

      const baseOrder = await fetchOrderWithReference(args.order);
      const updatedOrder = await confirmOrderLegacy(baseOrder, req.remoteUser, args.guestToken);
      return {
        order: updatedOrder,
        stripeError: sanitizeStripeError(updatedOrder.stripeError),
        guestToken: args.guestToken,
      };
    },
  },
  processPendingOrder: {
    type: new GraphQLNonNull(GraphQLOrder),
    description: 'A mutation for the host to approve or reject an order. Scope: "orders".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLOrderUpdateInput),
        description: 'The order to process',
      },
      action: {
        type: new GraphQLNonNull(GraphQLProcessOrderAction),
        description: 'The action to take on the order',
      },
    },
    async resolve(_: void, args: ProcessPendingOrderArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      let order = (await fetchOrderWithReference(args.order))!;
      let fromAccount = await req.loaders.Collective.byId.load(order.FromCollectiveId);
      const toAccount = await req.loaders.Collective.byId.load(order.CollectiveId);
      await assertCanSeeAccount(req, toAccount);
      if (toAccount.deactivatedAt) {
        throw new ValidationFailed(`${toAccount.name} has been archived`);
      }

      const host = (await toAccount.getHostCollective({ loaders: req.loaders }))!;

      if (!req.remoteUser?.isAdminOfCollective(host)) {
        throw new Unauthorized('Only host admins can process pending contributions');
      }

      // Enforce 2FA
      await twoFactorAuthLib.enforceForAccount(req, host, { onlyAskOnLogin: true });

      // To call once the order is locked: the contribution or its collective may have been moved to another host
      // since the checks above
      const assertHostUnchanged = async () => {
        const currentToAccount = await models.Collective.findByPk(order.CollectiveId, {
          attributes: ['id', 'HostCollectiveId'],
        });
        if (currentToAccount?.id !== toAccount.id || currentToAccount.HostCollectiveId !== host.id) {
          throw new Unauthorized('Only host admins can process pending contributions');
        }
      };

      if (args.action === 'MARK_AS_PAID') {
        // Mark the contribution as paid only once, even when several requests to do so run at the same time
        await order.lock(
          async () => {
            // Reload to see changes made by a request that held the lock before this one, and to keep the lock flag in
            // `order.data`, which is written below
            await order.reload();
            await assertHostUnchanged();
            // The contributor, or its host, may have been changed since the order was loaded
            fromAccount = await models.Collective.findByPk(order.FromCollectiveId);

            if (!(await OrdersLib.canMarkAsPaid(req, order))) {
              throw new ValidationFailed(
                order.interval || order.SubscriptionId
                  ? 'Recurring contributions cannot be marked as paid'
                  : `Only pending/expired contributions can be marked as paid, this one is ${order.status}`,
              );
            }

            // Check the tier before writing anything
            if (order.TierId) {
              const tierForValidation = await req.loaders.Tier.byId.load(order.TierId);
              OrdersLib.assertTierBelongsToAccount(tierForValidation, toAccount);
            }

            // The source of a pending contribution may have left the host since it was created. Contributors that
            // never hold a balance with a host (users, vendors) are not concerned. Contributions created by a host admin for
            // an account they do not administer must come from an account the host can add funds from, like in `createOrder`.
            const isSourceHostedOrHostable =
              Boolean(fromAccount.HostCollectiveId) ||
              ![CollectiveType.USER, CollectiveType.VENDOR].includes(fromAccount.type);
            if (
              isSourceHostedOrHostable &&
              ((order.data?.isPendingContribution && !canHostRecordContributionFromAccount(host, fromAccount)) ||
                (!order.data?.isPendingContribution &&
                  !OrdersLib.canAddFundsFromAccount(fromAccount, host, req) &&
                  (await isCreatedByHostAdminForAnotherAccount(order, host, fromAccount))))
            ) {
              checkRemoteUserCanRoot(req, {
                rootOnlyMessage:
                  "You don't have the permission to mark contributions from this account as paid. Please contact support@opencollective.com if you want to enable this.",
              });
            }

            // Edits are saved before `markAsPaid`, which cannot run in the same DB transaction. Keep what we need
            // to put them back if it fails without recording the payment.
            let restoreEdits: (() => Promise<void>) | null = null;
            const hasChanges = !isEmpty(difference(keys(args.order), ['id', 'legacyId', 'publicId']));
            if (hasChanges) {
              const originalOrderValues = cloneDeep(order.dataValues);
              const { amount, paymentProcessorFee, platformTip, hostFeePercent, processedAt, tax } = args.order;

              // Ensure amounts are provided with the right currency
              ['amount', 'paymentProcessorFee', 'platformTip', 'tax.amount'].forEach(field => {
                if (!isNil(get(args.order, field))) {
                  assertAmountInputCurrency(get(args.order, field), order.currency, { name: field });
                }
              });

              if (!isNil(amount)) {
                const amountInCents = getValueInCentsFromAmountInput(amount);
                const platformTipInCents = platformTip ? getValueInCentsFromAmountInput(platformTip) : 0;
                if (platformTipInCents < 0) {
                  throw new ValidationFailed('Platform tip amount cannot be negative');
                }
                const totalAmount = amountInCents + platformTipInCents;
                order.set('totalAmount', totalAmount);
              }
              if (!isNil(paymentProcessorFee)) {
                if (!order.data) {
                  order.set('data', {});
                }

                const paymentProcessorFeeInCents = getValueInCentsFromAmountInput(paymentProcessorFee);
                if (paymentProcessorFeeInCents < 0) {
                  throw new ValidationFailed('Payment processor fee cannot be negative');
                }
                order.set('data', { ...order.data, paymentProcessorFee: paymentProcessorFeeInCents });
              }
              // Read the base amount before `taxAmount` or `platformTipAmount` change: without a new amount, it stays the same
              const existingBaseAmount = getOrderBaseAmount(order);
              if (!isNil(tax)) {
                const quantity = 1; // Not supported yet by OrderUpdateInput
                const { taxInfo, taxAmount } = getOrderTaxInfo(
                  args.order.tax,
                  quantity,
                  args.order.amount ?? { valueInCents: existingBaseAmount },
                  fromAccount,
                  toAccount,
                  host,
                  order.currency,
                );
                order.set('taxAmount', taxAmount);
                order.set('data', { ...order.data, tax: taxInfo });
              }
              if (!isNil(platformTip)) {
                const platformTipInCents = getValueInCentsFromAmountInput(platformTip);
                if (platformTipInCents < 0) {
                  throw new ValidationFailed('Platform tip amount cannot be negative');
                }
                order.set('platformTipAmount', platformTipInCents);
              }
              if (!isNil(hostFeePercent)) {
                order.set('data', { ...order.data, hostFeePercent });
              }

              if (!isNil(processedAt)) {
                order.set('processedAt', processedAt);
              }

              // Re-compute total amount
              let baseAmount;
              if (!isNil(args.order.amount)) {
                baseAmount = getValueInCentsFromAmountInput(args.order.amount);
                if (isNil(tax) && order.data?.tax) {
                  // The stored tax applies to the new amount
                  order.set('taxAmount', getTaxAmount(baseAmount, order.data.tax, order.currency));
                }
              } else {
                baseAmount = existingBaseAmount;
              }
              order.set(
                'totalAmount',
                getTotalAmountForOrderInput(
                  baseAmount,
                  order.platformTipAmount,
                  args.order.tax || order.data?.tax,
                  order.currency,
                ),
              );

              // Same rule as for adding funds from this account, as its balance is held by its own host
              if (
                order.totalAmount > originalOrderValues.totalAmount &&
                (await fromAccount.getHostCollective()) &&
                !OrdersLib.canAddFundsFromAccount(fromAccount, host, req)
              ) {
                throw new ValidationFailed(
                  'The total cannot be higher than the one chosen by this contributor, whose balance is held by another fiscal host',
                );
              }

              // The payment processor fee is taken from the contribution, it cannot be higher than it
              if ((order.data?.paymentProcessorFee as number) > order.totalAmount - (order.platformTipAmount || 0)) {
                throw new ValidationFailed('Payment processor fee cannot be higher than the contribution amount');
              }

              // Link transactions import row
              let transactionsImportRow:
                Awaited<ReturnType<typeof fetchTransactionsImportRowWithReference>> | undefined;
              if (args.order.transactionsImportRow) {
                transactionsImportRow = (await fetchTransactionsImportRowWithReference(
                  args.order.transactionsImportRow,
                  {
                    throwIfMissing: true,
                  },
                ))!;
                if (transactionsImportRow.isProcessed()) {
                  throw new ValidationFailed('This import row has already been processed');
                }

                const transactionsImport = await transactionsImportRow.getImport();
                if (!transactionsImport) {
                  throw new NotFound('TransactionsImport not found');
                } else if (transactionsImport.CollectiveId !== host.id) {
                  throw new ValidationFailed('This import does not belong to the host');
                }

                // Default the balance accounting category from the bank sub-account the row belongs to
                if (!order.BalanceAccountingCategoryId) {
                  order.set(
                    'BalanceAccountingCategoryId',
                    getBalanceAccountingCategoryIdForImportRow(transactionsImportRow, transactionsImport),
                  );
                }
              }

              const previousOrderValues = pick(originalOrderValues, order.changed() || []);
              const previousImportRowValues =
                transactionsImportRow && pick(transactionsImportRow, ['OrderId', 'status']);
              await sequelize.transaction(async transaction => {
                await order.save({ transaction });
                if (transactionsImportRow) {
                  await transactionsImportRow.update({ OrderId: order.id, status: 'LINKED' }, { transaction });
                }
              });

              const orderId = order.id;
              restoreEdits = async () => {
                await sequelize.transaction(async transaction => {
                  await models.Order.update(previousOrderValues, { where: { id: orderId }, transaction });
                  if (transactionsImportRow) {
                    await transactionsImportRow.update(previousImportRowValues, { transaction });
                  }
                });
              };
            }

            try {
              if (getOrderBaseAmount(order) <= 0) {
                throw new ValidationFailed('Amount should be greater than 0');
              }
              order = await order.markAsPaid(req.remoteUser);
            } catch (error) {
              // Only put the edits back if no payment was recorded: otherwise they match the ledger
              if (restoreEdits && !(await models.Transaction.count({ where: { OrderId: order.id } }))) {
                try {
                  await restoreEdits();
                } catch (restoreError) {
                  reportErrorToSentry(restoreError as Error, { req, extra: { orderId: order.id } });
                }
              }
              throw error;
            }
          },
          // Wait for a concurrent request to finish, to report the status it left the order in
          { retries: 10, retryDelay: 500 },
        );

        const tier = order.TierId && (await req.loaders.Tier.byId.load(order.TierId));
        await models.Activity.create({
          type: activities.ORDER_PENDING_RECEIVED,
          UserId: req.remoteUser.id,
          CollectiveId: order.CollectiveId,
          FromCollectiveId: order.FromCollectiveId,
          OrderId: order.id,
          HostCollectiveId: host.id,
          data: {
            order: { ...order.info, ...pick(order.data, ['expectedAt', 'memo']) },
            fromAccountInfo: order.data.fromAccountInfo,
            fromCollective: fromAccount.info,
            host: host.info,
            toCollective: toAccount.info,
            tierName: tier?.name,
            isPendingContribution: order.data.isPendingContribution,
          },
        });

        return order;
      } else if (args.action === 'MARK_AS_EXPIRED') {
        // Under the same lock as `MARK_AS_PAID`, so that a contribution that was just paid is not marked as expired
        await order.lock(
          async () => {
            await order.reload();
            await assertHostUnchanged();
            if (!(await OrdersLib.canMarkAsExpired(req, order))) {
              throw new ValidationFailed(
                `Only pending contributions can be marked as expired, this one is ${order.status}`,
              );
            }

            await order.markAsExpired(req.remoteUser);
          },
          { retries: 10, retryDelay: 500 },
        );

        return order;
      } else {
        throw new BadRequest(`Unknown action ${args.action}`);
      }
    },
  },
  moveOrders: {
    type: new GraphQLNonNull(new GraphQLList(GraphQLOrder)),
    // One per moved order
    extensions: { cost: { listSize: 100 } },
    description: '[Root only] A mutation to move orders from one account to another',
    args: {
      orders: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLOrderReferenceInput))),
        description: 'The orders to move',
      },
      fromAccount: {
        type: GraphQLAccountReferenceInput,
        description: 'The account to move the orders to. Set to null to keep existing',
      },
      tier: {
        type: GraphQLTierReferenceInput,
        description:
          'The tier to move the orders to. Set to null to keep existing. Pass { id: "custom" } to reference the custom tier (/donate)',
      },
      makeIncognito: {
        type: GraphQLBoolean,
        description: 'If true, the orders will be moved to the incognito account of "fromAccount"',
      },
      force: {
        type: GraphQLBoolean,
        description:
          'Bypass the tier amount validation when moving orders to a tier that does not match their amount (root only, for data repair)',
      },
    },
    async resolve(_: void, args: MoveOrdersArgs, req: express.Request) {
      checkRemoteUserCanRoot(req);

      // Always enforce 2FA for root actions
      await twoFactorAuthLib.validateRequest(req, { requireTwoFactorAuthEnabled: true });

      if (!args.orders.length) {
        return [];
      } else if (!args.fromAccount && !args.tier) {
        throw new ValidationFailed('You must specify a "fromAccount" or a "tier" for the update');
      }

      // -- Load everything --
      let fromAccount: Collective | undefined, tier: Tier | 'custom' | undefined;
      if (args.fromAccount) {
        fromAccount = await fetchAccountWithReference(args.fromAccount, { throwIfMissing: true });
        if (args.makeIncognito) {
          fromAccount = await fromAccount.getOrCreateIncognitoProfile();
          if (!fromAccount) {
            throw new ValidationFailed('Could not create incognito profile for this account');
          }
        }
      } else if (args.makeIncognito) {
        throw new ValidationFailed('Not supported: Cannot make orders incognito if no account is specified');
      }

      if (args.tier) {
        if (args.tier.isCustom) {
          tier = 'custom';
        } else {
          tier = (await fetchTierWithReference(args.tier, { throwIfMissing: true }))!;
        }
      }

      const orders = await fetchOrdersWithReferences(args.orders, {
        include: [
          { association: 'paymentMethod' },
          { association: 'fromCollective', attributes: ['id', 'slug', 'HostCollectiveId'] },
          { association: 'collective', attributes: ['id', 'slug', 'HostCollectiveId'] },
        ],
      });

      // -- Some sanity checks to prevent issues --
      const isAddedFund = (order: Order) =>
        order.paymentMethod?.service === PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE &&
        order.paymentMethod.type === PAYMENT_METHOD_TYPE.HOST;
      const paymentMethodIds = uniq(
        orders
          .filter(order => !isAddedFund(order))
          .map(order => order.PaymentMethodId)
          .filter(Boolean) as number[],
      );
      const ordersIds = orders.map(order => order.id);

      for (const order of orders) {
        if (fromAccount) {
          await assertNotBlockedByHostForRequester(
            order.collective!.HostCollectiveId,
            { accounts: [fromAccount] },
            req,
          );

          if (isAddedFund(order)) {
            if (get(order, 'fromCollective.HostCollectiveId', null) !== get(fromAccount, 'HostCollectiveId', null)) {
              throw new ValidationFailed(
                `Moving Added Funds when the current source Account has a different Fiscal Host than the new source Account is not supported.`,
              );
            }
          }
        }

        const isUpdatingPaymentMethod = Boolean(fromAccount);

        if (isUpdatingPaymentMethod && !isAddedFund(order)) {
          // Payment method can't be ACCOUNT_BALANCE - we're not ready to transfer these
          if (order.paymentMethod?.service === PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE) {
            throw new ValidationFailed(
              `Order #${order.id} has an unsupported payment method (${order.paymentMethod.service}/${order.paymentMethod.type})`,
            );
          }

          // When moving the payment method for an order, we must make sure it's not used by other orders we're not moving
          const zombieOrders = await models.Order.findAll({
            where: { PaymentMethodId: paymentMethodIds, id: { [Op.notIn]: ordersIds } },
          });

          if (zombieOrders.length) {
            const zombiePaymentMethodsIds = uniq(zombieOrders.map(o => `#${o.PaymentMethodId}`)).join(', ');
            const zombieOrdersIds = zombieOrders.map(o => `#${o.id}`).join(', ');
            throw new ValidationFailed(
              `Can't move selected orders because the payment methods (${zombiePaymentMethodsIds}) are still used by other orders (${zombieOrdersIds})`,
            );
          }
        }

        // Can't move to another collective tier
        if (tier && tier !== 'custom' && orders.some(o => o.CollectiveId !== tier.CollectiveId)) {
          throw new ValidationFailed(`Can't move orders to a different collective tier`);
        }

        // The order amount must match the tier it's moved to (can be bypassed for data repair)
        if (tier && tier !== 'custom' && !args.force) {
          try {
            OrdersLib.assertOrderAmountMatchesTier(tier, {
              baseAmountInCents: getOrderBaseAmount(order),
              totalAmountInCents: order.totalAmount,
              quantity: order.quantity,
              currency: order.currency,
              taxPercentage: order.data?.tax?.percentage || 0,
            });
          } catch (error) {
            if (error instanceof ValidationFailed) {
              throw new ValidationFailed(`Order #${order.id}: ${error.message}`);
            }
            throw error;
          }
        }
      }

      // -- Move orders --
      const result = await sequelize.transaction(async dbTransaction => {
        let updatedPaymentMethods: PaymentMethod[] = [],
          updatedCredits: Transaction[] = [],
          updatedDebits: Transaction[] = [];

        if (fromAccount) {
          // Payment methods
          [, updatedPaymentMethods] = await models.PaymentMethod.update(
            { CollectiveId: fromAccount.id },
            {
              transaction: dbTransaction,
              returning: ['id'],
              where: { id: paymentMethodIds },
            },
          );

          // Update transactions
          [, updatedCredits] = await models.Transaction.update(
            { FromCollectiveId: fromAccount.id },
            {
              transaction: dbTransaction,
              returning: ['id'],
              where: {
                [Op.or]: orders.map(order => ({ OrderId: order.id, FromCollectiveId: order.FromCollectiveId })),
              },
            },
          );

          [, updatedDebits] = await models.Transaction.update(
            { CollectiveId: fromAccount.id },
            {
              transaction: dbTransaction,
              returning: ['id'],
              where: {
                [Op.or]: orders.map(order => ({ OrderId: order.id, CollectiveId: order.FromCollectiveId })),
              },
            },
          );
        }

        // Update members. Contributions moved together share their source membership: move each membership once,
        // merging into the target one if it exists, and keeping it if contributions that are not moved rely on it.
        const updatedMembers = [];
        const createdMembers = [];
        const removedMembers = [];
        const ordersByMembership = groupBy(orders, o => `${o.FromCollectiveId}-${o.CollectiveId}-${o.TierId || null}`);
        for (const membershipOrders of Object.values(ordersByMembership)) {
          const { FromCollectiveId, CollectiveId, TierId } = membershipOrders[0];
          const { member, createdMember, removedMember } = await moveBackerMembership(
            {
              CollectiveId,
              from: { MemberCollectiveId: FromCollectiveId, TierId },
              to: {
                MemberCollectiveId: fromAccount ? fromAccount.id : FromCollectiveId,
                TierId: !tier ? TierId : tier === 'custom' ? null : tier.id,
              },
              movedOrderIds: ordersIds,
              CreatedByUserId: req.remoteUser.id,
              onlyIfSourceExists: true,
            },
            { transaction: dbTransaction },
          );
          if (member) {
            updatedMembers.push(member);
          }
          if (createdMember) {
            createdMembers.push(createdMember);
          }
          if (removedMember) {
            removedMembers.push(removedMember);
          }
        }

        // Update orders
        const ordersPayload: Record<string, unknown> = {};
        if (fromAccount) {
          ordersPayload['FromCollectiveId'] = fromAccount.id;
        }
        if (tier) {
          ordersPayload['TierId'] = tier === 'custom' ? null : tier.id;
          // An explicit move supersedes any tier change still waiting for a payment
          ordersPayload['data'] = sequelize.literal(`"data" - 'pendingTierChange'`);
        }

        const [, updatedOrders] = await models.Order.update(ordersPayload, {
          transaction: dbTransaction,
          returning: true,
          where: { id: ordersIds },
        });

        // Log the update
        const descriptionDetails = [];
        if (fromAccount) {
          descriptionDetails.push(`@${fromAccount.slug}`);
        }
        if (tier) {
          descriptionDetails.push(tier === 'custom' ? 'custom tier' : `tier #${tier.id}`);
        }

        await models.MigrationLog.create(
          {
            type: MigrationLogType.MOVE_ORDERS,
            description: `Move ${orders.length} orders${
              descriptionDetails.length > 0 ? ` (${descriptionDetails.join(', ')})` : ''
            }`,
            CreatedByUserId: req.remoteUser.id,
            data: {
              orders: updatedOrders.map(o => o.id),
              fromAccount: fromAccount?.id,
              tier: (tier as Tier | undefined)?.id,
              force: args.force || undefined,
              paymentMethods: updatedPaymentMethods.map(pm => pm.id),
              members: uniq(updatedMembers.map(m => m.id)),
              createdMembers: createdMembers.map(m => m.id),
              removedMembers: removedMembers.map(m => m.id),
              transactions: [...updatedCredits.map(t => t.id), ...updatedDebits.map(t => t.id)],
              previousOrdersValues: mapValues(keyBy(orders, 'id'), order =>
                pick(order, ['FromCollectiveId', 'CollectiveId', 'TierId']),
              ),
            },
          },
          { transaction: dbTransaction },
        );

        return updatedOrders;
      });

      // Purge cache(s)
      const collectivesToPurge = flatten(orders.map(order => [order.fromCollective, order.collective]));
      const uniqueCollectivesToPurge = uniqBy(collectivesToPurge, 'id');
      uniqueCollectivesToPurge.forEach(purgeAllCachesForAccount);

      return result;
    },
  },
  createStripePaymentIntent: {
    type: new GraphQLNonNull(GraphQLStripePaymentIntent),
    description: 'Creates a Stripe payment intent',
    args: {
      stripePaymentIntent: {
        type: new GraphQLNonNull(GraphQLStripePaymentIntentInput),
      },
      guestInfo: {
        type: GraphQLGuestInfoInput,
      },
    },
    async resolve(
      _: void,
      args: {
        stripePaymentIntent: GraphQLStripePaymentIntentInputFields;
        guestInfo?: GraphQLGuestInfoInputFields;
      },
      req: express.Request,
    ) {
      if (!checkScope(req, 'orders')) {
        throw new Unauthorized('The User Token is not allowed for operations in scope "orders".');
      }
      if (req.remoteUser && !canUseFeature(req.remoteUser, FEATURE.ORDER)) {
        throw new FeatureNotAllowedForUser();
      }

      const paymentIntentInput = args.stripePaymentIntent;

      const toAccount = await fetchAccountWithReference(paymentIntentInput.toAccount, { throwIfMissing: true });
      await assertCanSeeAccount(req, toAccount);
      const hostStripeAccount = await toAccount.getHostStripeAccount();
      if (
        !['ACTIVE', 'AVAILABLE'].includes(
          await checkReceiveFinancialContributions(toAccount, req, { ignoreActive: true }),
        )
      ) {
        throw new Forbidden('This collective cannot receive financial contributions');
      }

      const isPlatformHost = hostStripeAccount.username === config.stripe.accountId;

      let stripeCustomerId;
      let fromAccount;
      if (req.remoteUser) {
        fromAccount =
          paymentIntentInput.fromAccount &&
          (await fetchAccountWithReference(paymentIntentInput.fromAccount, { throwIfMissing: true }));

        if (!req.remoteUser.isAdminOfCollective(fromAccount)) {
          throw new Unauthorized();
        }

        let stripeCustomerAccount = await fromAccount.getCustomerStripeAccount(hostStripeAccount.username);

        if (!stripeCustomerAccount) {
          const customer = await stripe.customers.create(
            {
              email: req.remoteUser.email,
              description: `${config.host.website}/${fromAccount.slug}`,
            },
            !isPlatformHost
              ? {
                  stripeAccount: hostStripeAccount.username,
                }
              : undefined,
          );

          stripeCustomerAccount = await models.ConnectedAccount.create({
            clientId: hostStripeAccount.username,
            username: customer.id,
            CollectiveId: fromAccount.id,
            service: Service.STRIPE_CUSTOMER,
          });
        }

        stripeCustomerId = stripeCustomerAccount.username;
      } else {
        await checkGuestContribution(
          {
            collective: toAccount,
            fromCollective: fromAccount,
            guestInfo: args.guestInfo,
          },
          req.loaders,
        );

        try {
          await checkCaptcha(args.guestInfo?.captcha, req.ip);
        } catch (err) {
          throw new BadRequest((err as Error).message, undefined, args.guestInfo?.captcha);
        }
      }

      // Logged out visitors are matched through the account that uses their email
      const guestEmail = !req.remoteUser && args.guestInfo.email.toLowerCase();
      await assertNotBlockedByHost(toAccount.HostCollectiveId, {
        user: req.remoteUser || (await models.User.findOne({ where: { email: guestEmail } })),
        accounts: [fromAccount],
      });

      await checkOrdersLimit(
        {
          user: req.remoteUser,
          collective: toAccount,
          fromCollective: fromAccount,
          guestInfo: args.guestInfo,
        },
        req.ip,
        req.mask,
      );
      await orderFraudProtection(req, {
        guestInfo: args.guestInfo,
      }).catch(error => {
        reportErrorToSentry(error, { transactionName: 'orderFraudProtection', user: req.remoteUser });
        throw new ValidationFailed(
          "There's something wrong with the payment, please contact support@opencollective.com.",
          undefined,
          { includeId: true },
        );
      });

      const totalOrderAmount = getValueInCentsFromAmountInput(paymentIntentInput.amount);

      const currency = paymentIntentInput.amount.currency;

      try {
        let paymentMethodConfiguration = config.stripe.oneTimePaymentMethodConfiguration;

        const isRecurring = paymentIntentInput.frequency && paymentIntentInput.frequency !== TierFrequencyKey.ONETIME;
        if (isRecurring) {
          paymentMethodConfiguration = config.stripe.recurringPaymentMethodConfiguration;
        }

        const stripePaymentIntent = await stripe.paymentIntents.create(
          {
            /* eslint-disable camelcase */
            payment_method_configuration: paymentMethodConfiguration,
            customer: stripeCustomerId,
            description: `Contribution to ${toAccount.name}`,
            amount: convertToStripeAmount(currency, totalOrderAmount),
            currency: currency.toLowerCase(),
            setup_future_usage: isRecurring ? 'off_session' : undefined,
            automatic_payment_methods: { enabled: true },
            /* eslint-enable camelcase */
            metadata: {
              from: fromAccount ? `${config.host.website}/${fromAccount.slug}` : undefined,
              to: `${config.host.website}/${toAccount.slug}`,
            },
          },
          !isPlatformHost
            ? {
                stripeAccount: hostStripeAccount.username,
              }
            : undefined,
        );

        return {
          id: stripePaymentIntent.id,
          paymentIntentClientSecret: stripePaymentIntent.client_secret,
          stripeAccount: hostStripeAccount.username,
          stripeAccountPublishableSecret: hostStripeAccount.data.publishableKey,
        };
      } catch (e) {
        logger.error(e);
        // Amounts outside of what Stripe accepts for the currency are user input errors (OC-API-40C). Other errors
        // (misconfigured host account, Stripe outage...) are reported with their original cause.
        if (!['amount_too_small', 'amount_too_large'].includes((e as { code: string })?.code)) {
          reportErrorToSentry(e as Error, {
            req,
            extra: { toAccountId: toAccount.id, stripeAccount: hostStripeAccount.username },
          });
        }
        throw new BadRequest('Sorry, but we cannot support this payment method for this particular transaction.');
      }
    },
  },
  createPendingOrder: {
    type: new GraphQLNonNull(GraphQLOrder),
    description: 'To submit a new order. Scope: "orders".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLPendingOrderCreateInput),
      },
    },
    async resolve(_: void, args: CreatePendingOrderArgs, req: express.Request) {
      if (!checkScope(req, 'orders')) {
        throw new Unauthorized('The User Token is not allowed for operations in scope "orders".');
      }

      const fromAccount = await fetchAccountWithReference(args.order.fromAccount, { throwIfMissing: true });
      const toAccount = await fetchAccountWithReference(args.order.toAccount, { throwIfMissing: true });
      const host = (await toAccount.getHostCollective({ loaders: req.loaders }))!;
      const tier = args.order.tier && (await fetchTierWithReference(args.order.tier, { throwIfMissing: true }));
      OrdersLib.assertTierBelongsToAccount(tier, toAccount);

      if (!req.remoteUser?.isAdminOfCollective(host)) {
        throw new Unauthorized('Only host admins can create pending orders');
      }
      if (!canHostRecordContributionFromAccount(host, fromAccount)) {
        checkRemoteUserCanRoot(req, {
          rootOnlyMessage:
            "You don't have the permission to create pending contributions from this account. Please contact support@opencollective.com if you want to enable this.",
        });
      }

      await checkFeatureAccess(host, FEATURE.EXPECTED_FUNDS, { loaders: req.loaders });

      // Check accounting category
      let AccountingCategoryId = null;
      let accountingCategory = null;
      if (args.order.accountingCategory) {
        accountingCategory = await fetchAccountingCategoryWithReference(args.order.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        });

        OrdersLib.checkCanUseAccountingCategoryForOrder(accountingCategory, host, toAccount);
        AccountingCategoryId = accountingCategory!.id;
      }

      // Ensure amounts are provided with the right currency
      const expectedCurrency = tier?.currency || toAccount.currency;
      ['amount', 'tax.amount'].forEach(field => {
        const amount = get(args.order, field);
        if (amount) {
          assertAmountInputCurrency(amount, expectedCurrency, { name: field });
        }
      });

      if (!(getValueInCentsFromAmountInput(args.order.amount) > 0)) {
        throw new ValidationFailed('Amount should be greater than 0');
      }

      // Get tax info
      const quantity = 1; // Not supported yet by PendingOrderCreateInput
      const { taxInfo, taxAmount } = getOrderTaxInfo(
        args.order.tax,
        quantity,
        args.order.amount,
        fromAccount,
        toAccount,
        host,
        expectedCurrency,
      );

      const baseAmountInCents = getValueInCentsFromAmountInput(args.order.amount);

      // The amount must match the tier (fixed amount or minimum) if there's one
      OrdersLib.assertOrderAmountMatchesTier(tier, {
        baseAmountInCents,
        totalAmountInCents: getTotalAmountForOrderInput(baseAmountInCents, null, args.order.tax, expectedCurrency),
        quantity,
        currency: expectedCurrency,
        taxPercentage: taxInfo?.percentage || 0,
      });

      const valuesByRole = {
        ...(accountingCategory
          ? {
              hostAdmin: {
                accountingCategory: accountingCategory?.publicInfo,
              },
            }
          : {}),
      };

      const orderProps: CreationAttributes<Order> = {
        CreatedByUserId: req.remoteUser.id,
        FromCollectiveId: fromAccount.id,
        CollectiveId: toAccount.id,
        quantity,
        totalAmount: getTotalAmountForOrderInput(baseAmountInCents, null, args.order.tax, expectedCurrency),
        currency: args.order.amount.currency,
        description: args.order.description || models.Order.generateDescription(toAccount, undefined, undefined, tier),
        taxAmount,
        platformTipEligible: false, // Pending Contributions are not eligible to Platform Tips
        AccountingCategoryId,
        data: {
          fromAccountInfo: args.order.fromAccountInfo,
          expectedAt: args.order.expectedAt,
          ponumber: args.order.ponumber,
          memo: args.order.memo,
          paymentMethod: args.order.paymentMethod,
          isPendingContribution: true,
          hostFeePercent: args.order.hostFeePercent,
          tax: taxInfo,
          valuesByRole,
        },
        status: OrderStatuses.PENDING,
      };

      if (tier) {
        if (!args.order.description) {
          orderProps.description = models.Order.generateDescription(toAccount, undefined, undefined, tier);
        }
        orderProps.TierId = tier.id;
      }

      const order = await models.Order.create(orderProps);
      if (!AccountingCategoryId) {
        await applyContributionAccountingCategoryRules(order);
      }

      await models.Activity.create({
        type: activities.ORDER_PENDING_CREATED,
        UserId: req.remoteUser.id,
        CollectiveId: toAccount.id,
        FromCollectiveId: fromAccount.id,
        OrderId: order.id,
        HostCollectiveId: host.id,
        data: {
          order: { ...order.info, ...pick(orderProps.data, ['expectedAt', 'memo']) },
          fromAccountInfo: orderProps.data.fromAccountInfo,
          fromCollective: fromAccount.info,
          host: host.info,
          toCollective: toAccount.info,
          tierName: tier?.name,
        },
      });
      await logContributionFromBlockedAccount(order, fromAccount, host, req.remoteUser);

      // Update VENDOR contact info if needed
      if (
        fromAccount.type === CollectiveType.VENDOR &&
        isEmpty(fromAccount.data?.vendorInfo?.contact) &&
        args.order.fromAccountInfo
      ) {
        await fromAccount.update({
          data: {
            ...fromAccount.data,
            vendorInfo: {
              ...fromAccount.data?.vendorInfo,
              contact: pick(args.order.fromAccountInfo, ['name', 'email']),
            },
          },
        });
      }

      return order;
    },
  },
  editPendingOrder: {
    type: new GraphQLNonNull(GraphQLOrder),
    description: 'To edit a pending order. Scope: "orders".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLPendingOrderEditInput),
      },
    },
    async resolve(_: void, args: EditPendingOrderArgs, req: express.Request) {
      if (!checkScope(req, 'orders')) {
        throw new Unauthorized('The User Token is not allowed for operations in scope "orders".');
      }

      const order = (await fetchOrderWithReference(args.order, {
        throwIfMissing: true,
        include: [
          { model: models.Collective, as: 'collective', required: true },
          { model: models.Tier, required: false },
        ],
      }))!;

      if (!order) {
        throw new NotFound('Contribution not found');
      }

      const host = (await order.collective!.getHostCollective({ loaders: req.loaders }))!;
      if (!req.remoteUser?.isAdminOfCollective(host)) {
        throw new Unauthorized('Only host admins can edit pending orders');
      }

      if (order.data?.isPendingContribution !== true) {
        throw new ValidationFailed(`Only pending contributions created by fiscal-host admins can be editted`);
      }
      if (!(await OrdersLib.canEdit(req, order))) {
        throw new ValidationFailed(`Only pending orders can be edited, this one is ${order.status}`);
      }

      await checkFeatureAccess(host, FEATURE.EXPECTED_FUNDS, { loaders: req.loaders });

      // Load data
      const fromAccount = args.order.fromAccount
        ? await fetchAccountWithReference(args.order.fromAccount)
        : await req.loaders.Collective.byId.load(order.FromCollectiveId);
      const tier = args.order.tier
        ? await fetchTierWithReference(args.order.tier, { throwIfMissing: true })
        : order.Tier; // The `Order.belongsTo(Tier)` association is populated as `order.Tier`
      OrdersLib.assertTierBelongsToAccount(tier, order.collective!);

      if (fromAccount && !canHostRecordContributionFromAccount(host, fromAccount)) {
        checkRemoteUserCanRoot(req, {
          rootOnlyMessage:
            "You don't have the permission to create pending contributions from this account. Please contact support@opencollective.com if you want to enable this.",
        });
      }

      // Check accounting category
      let AccountingCategoryId = isUndefined(args.order.accountingCategory) ? order.AccountingCategoryId : null;
      let accountingCategory = null;
      if (args.order.accountingCategory) {
        accountingCategory = await fetchAccountingCategoryWithReference(args.order.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        });

        OrdersLib.checkCanUseAccountingCategoryForOrder(accountingCategory, host, order.collective!);
        AccountingCategoryId = accountingCategory!.id;
      }

      // Ensure amounts are provided with the right currency
      const expectedCurrency = tier?.currency || order.collective!.currency;
      ['amount', 'tax.amount', 'platformTipAmount'].forEach(field => {
        const amount = get(args.order, field);
        if (amount) {
          assertAmountInputCurrency(amount, expectedCurrency, { name: field });
        }
      });

      if (!(getValueInCentsFromAmountInput(args.order.amount) > 0)) {
        throw new ValidationFailed('Amount should be greater than 0');
      }

      // Get tax info
      const quantity = 1; // Not supported yet by PendingOrderCreateInput
      const { taxInfo, taxAmount } = getOrderTaxInfo(
        args.order.tax,
        quantity,
        args.order.amount,
        fromAccount,
        order.collective!,
        host,
        expectedCurrency,
      );

      const baseAmountInCents = getValueInCentsFromAmountInput(args.order.amount);
      const tax = !isUndefined(args.order.tax) ? args.order.tax : order.data?.tax;
      const platformTip = args.order.platformTipAmount;
      const platformTipAmount = platformTip ? getValueInCentsFromAmountInput(platformTip) : 0;
      if (platformTipAmount < 0) {
        throw new ValidationFailed('Platform tip amount cannot be negative');
      }

      // The amount must match the tier (fixed amount or minimum) if there's one
      OrdersLib.assertOrderAmountMatchesTier(tier, {
        baseAmountInCents,
        totalAmountInCents: getTotalAmountForOrderInput(baseAmountInCents, platformTipAmount, tax, expectedCurrency),
        quantity,
        currency: expectedCurrency,
        taxPercentage: taxInfo?.percentage || 0,
      });

      const valuesByRole = {
        ...(order.data?.valuesByRole || {}),
        ...(isUndefined(args.order.accountingCategory)
          ? {}
          : {
              hostAdmin: {
                accountingCategory: accountingCategory?.id
                  ? accountingCategory?.publicInfo
                  : { code: UncategorizedValue },
              },
            }),
      };

      await order.update({
        FromCollectiveId: fromAccount?.id || undefined,
        TierId: tier?.id || undefined,
        totalAmount: getTotalAmountForOrderInput(baseAmountInCents, platformTipAmount, tax, expectedCurrency),
        platformTipAmount,
        taxAmount: taxAmount || null,
        currency: args.order.amount.currency,
        description: args.order.description,
        AccountingCategoryId,
        data: {
          ...order.data,
          tax: taxInfo || null,
          ...omitBy(
            {
              ponumber: args.order.ponumber,
              memo: args.order.memo,
              paymentMethod: args.order.paymentMethod,
              fromAccountInfo: args.order.fromAccountInfo,
              expectedAt: args.order.expectedAt,
              isPendingContribution: true,
              hostFeePercent: args.order.hostFeePercent,
            },
            isUndefined,
          ),
          valuesByRole,
        },
        status: OrderStatuses.PENDING,
      });

      return order;
    },
  },
  startResumeOrdersProcess: {
    type: new GraphQLNonNull(GraphQLAccount),
    description: 'Starts or resumes the process of notifying contributors for their PAUSED contributions',
    args: {
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The account to start/resume the process for',
      },
      message: {
        type: GraphQLString,
        description: 'An optional message to send to contributors',
      },
    },
    async resolve(_: void, args: StartResumeOrdersProcessArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      const collective = await fetchAccountWithReference(args.account, { throwIfMissing: true });

      if (!req.remoteUser.isAdminOfCollective(collective)) {
        throw new Unauthorized('Only collective admins can start/resume the orders process');
      } else if (collective.ParentCollectiveId) {
        throw new ValidationFailed('The Resume Contributions process can only be started from the root Collective');
      } else if (!collective.HostCollectiveId || !collective.approvedAt) {
        throw new ValidationFailed('The collective is not active');
      } else if (collective.data?.resumeContributionsStartedAt) {
        throw new ValidationFailed('The process has already been started');
      }

      // We're adding a flag to the collective to indicate that the process has started. The process itself is
      // handled by a cron job that will send the emails to the contributors.
      return collective.update({
        data: {
          ...collective.data,
          resumeContributionsMessage: args.message && sanitizeHTML(args.message, optsSanitizeHtmlForSimplified),
          resumeContributionsStartedAt: new Date(),
        },
      });
    },
  },
};

export default orderMutations;
