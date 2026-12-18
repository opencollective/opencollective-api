import assert from 'assert';

import express from 'express';
import { GraphQLFloat, GraphQLNonNull, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import { InferAttributes } from 'sequelize';

import ActivityTypes from '../../../constants/activities';
import { CollectiveType } from '../../../constants/collectives';
import OrderStatuses from '../../../constants/order-status';
import { RefundKind } from '../../../constants/refund-kind';
import { TransactionKind } from '../../../constants/transaction-kind';
import { purgeCacheForCollective } from '../../../lib/cache';
import { roundCentsAmount } from '../../../lib/currency';
import { getDiffBetweenInstances } from '../../../lib/data';
import { logContributionFromBlockedAccount } from '../../../lib/moderation/blocked-accounts';
import { executeOrder } from '../../../lib/payments';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import models, { Collective, Order, sequelize } from '../../../models';
import type AccountingCategory from '../../../models/AccountingCategory';
import type Tier from '../../../models/Tier';
import { checkIsValidBalanceAccountingCategory } from '../../common/balance-accounting-categories';
import {
  addFunds,
  assertOrderAmountMatchesTier,
  canAddFundsFromAccount,
  checkCanUseAccountingCategoryForOrder,
} from '../../common/orders';
import { checkRemoteUserCanRoot, checkRemoteUserCanUseHost } from '../../common/scope-check';
import { refundTransaction } from '../../common/transactions';
import { ValidationFailed } from '../../errors';
import { getOrderTaxInfoFromTaxInput } from '../../v1/mutations/orders';
import {
  fetchAccountingCategoryWithReference,
  GraphQLAccountingCategoryReferenceInput,
  GraphQLAccountingCategoryReferenceInputFields,
} from '../input/AccountingCategoryInput';
import { fetchAccountWithReference, GraphQLAccountReferenceInput } from '../input/AccountReferenceInput';
import { AmountInputType, getValueInCentsFromAmountInput, GraphQLAmountInput } from '../input/AmountInput';
import {
  fetchOrderWithReference,
  GraphQLOrderReferenceInput,
  OrderReferenceInputGraphQLType,
} from '../input/OrderReferenceInput';
import { GraphQLTaxInput, TaxInput } from '../input/TaxInput';
import { fetchTierWithReference, GraphQLTierReferenceInput } from '../input/TierReferenceInput';
import {
  fetchTransactionsImportRowWithReference,
  GraphQLTransactionsImportRowReferenceInput,
  GraphQLTransactionsImportRowReferenceInputFields,
} from '../input/TransactionsImportRowReferenceInput';
import { UncategorizedValue } from '../object/AccountingCategory';
import { GraphQLOrder } from '../object/Order';

type AddFundsMutationArgs = {
  fromAccount: Record<string, unknown>;
  account: Record<string, unknown>;
  tier: Record<string, unknown>;
  amount: AmountInputType;
  paymentProcessorFee?: AmountInputType;
  description: string;
  memo: string;
  processedAt: Date;
  hostFeePercent: number;
  invoiceTemplate: string;
  tax: TaxInput;
  accountingCategory: GraphQLAccountingCategoryReferenceInputFields;
  balanceAccountingCategory?: GraphQLAccountingCategoryReferenceInputFields;
  transactionsImportRow: GraphQLTransactionsImportRowReferenceInputFields;
};

const validateAddFundsArgs = ({
  account,
  fromAccount,
  args,
  paymentProcessorFee,
  totalAmount,
  host,
  tier,
  accountingCategory,
  req,
}: {
  account: Collective;
  fromAccount: Collective;
  args: Omit<AddFundsMutationArgs, 'transactionsImportRow'>;
  paymentProcessorFee: number;
  totalAmount: number;
  host: Collective | null;
  tier: Tier | null | undefined;
  accountingCategory: AccountingCategory | null | undefined;
  req: express.Request;
}) => {
  const accountAllowedTypes = ['ORGANIZATION', 'COLLECTIVE', 'EVENT', 'FUND', 'PROJECT'];
  if (!accountAllowedTypes.includes(account.type)) {
    throw new ValidationFailed(
      `Adding funds is only possible to the following types: ${accountAllowedTypes.join(',')}`,
    );
  }

  if (account.isFrozen()) {
    throw new ValidationFailed('Adding funds is not allowed for frozen accounts.');
  }

  // For now, we'll tolerate internal Added Funds whatever the type
  // because we found it was a practice for Independent Collectives especially
  const isInternal =
    account.id === fromAccount.id ||
    (account.ParentCollectiveId && account.ParentCollectiveId === fromAccount.id) ||
    (fromAccount.ParentCollectiveId && account.id === fromAccount.ParentCollectiveId);
  if (!isInternal) {
    const fromAccountAllowedTypes = ['USER', 'ORGANIZATION', 'VENDOR'];
    if (!fromAccountAllowedTypes.includes(fromAccount.type)) {
      throw new ValidationFailed(
        `Adding funds is only possible from the following types: ${fromAccountAllowedTypes.join(',')}`,
      );
    }
  }

  if (args.hostFeePercent < 0 || args.hostFeePercent > 100) {
    throw new ValidationFailed('hostFeePercent should be a value between 0 and 100.');
  } else if (args.tax && (args.tax.rate < 0 || args.tax.rate > 1)) {
    throw new ValidationFailed('Tax rate must be between 0 and 1');
  } else if (paymentProcessorFee > totalAmount) {
    throw new ValidationFailed('Payment processor fee cannot be higher than the total amount');
  } else if (args.hostFeePercent === 100 && paymentProcessorFee > 0) {
    throw new ValidationFailed('Payment processor fee cannot be applied when host fee is 100%');
  } else if (!totalAmount || totalAmount < 0) {
    throw new ValidationFailed('Amount should be greater than 0');
  }

  if (!host) {
    throw new ValidationFailed('Adding funds is only possible for account with a host or independent.');
  }
  if (!req.remoteUser!.isAdmin(host.id)) {
    checkRemoteUserCanRoot(req, { rootOnlyMessage: 'Only an site admin or collective host admin can add fund' });
  }
  if (fromAccount.type === CollectiveType.VENDOR && fromAccount.ParentCollectiveId !== host.id) {
    throw new Error('You can only add funds from a vendor account that belongs to the same host');
  }
  if (tier) {
    if (tier.CollectiveId !== account.id) {
      throw new Error(`Tier #${tier.id} is not part of collective #${account.id}`);
    }

    // The amount must match the tier (fixed amount or minimum). Added funds amounts include taxes:
    // tier amounts are pre-tax, so we compare the net amount for the collective.
    const taxRate = args.tax?.rate || 0;
    const baseAmountInCents = taxRate ? roundCentsAmount(totalAmount / (1 + taxRate), account.currency) : totalAmount;
    assertOrderAmountMatchesTier(tier, {
      baseAmountInCents,
      totalAmountInCents: totalAmount,
      quantity: 1,
      currency: account.currency,
      taxPercentage: taxRate * 100,
    });
  }
  if (accountingCategory) {
    checkCanUseAccountingCategoryForOrder(accountingCategory, host, account);
  }
};

export default {
  addFunds: {
    type: new GraphQLNonNull(GraphQLOrder),
    description: 'Add funds to the given account. Scope: "host".',
    args: {
      fromAccount: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The account that will be used as the source of the funds',
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The account that will receive the funds',
      },
      tier: {
        type: GraphQLTierReferenceInput,
        description: 'The tier to which the funds will be added',
      },
      amount: {
        type: new GraphQLNonNull(GraphQLAmountInput),
        description: 'The total amount of the order, including fees and taxes',
      },
      paymentProcessorFee: {
        type: GraphQLAmountInput,
        description: 'The payment processor fee amount',
      },
      hostFeePercent: {
        type: GraphQLFloat,
        description: 'The host fee percent to apply to the order, as a float between 0 and 100',
      },
      description: {
        type: new GraphQLNonNull(GraphQLString),
        description: 'A short description of the contribution',
      },
      memo: {
        type: GraphQLString,
        description: 'A private note for the host',
      },
      processedAt: {
        type: GraphQLDateTime,
        description: 'The date at which the order was processed',
      },
      invoiceTemplate: {
        type: GraphQLString,
        description: 'The invoice template to use for this order',
      },
      tax: {
        type: GraphQLTaxInput,
        description: 'The tax to apply to the order',
      },
      accountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'The accounting category of this order',
      },
      balanceAccountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'The balance/clearing accounting category the funds were received through',
      },
      transactionsImportRow: {
        type: GraphQLTransactionsImportRowReferenceInput,
        description: 'The transaction import row to associate with this order',
      },
    },
    resolve: async (_: void, args: AddFundsMutationArgs, req: express.Request) => {
      checkRemoteUserCanUseHost(req);

      const account: Collective = await fetchAccountWithReference(args.account, { throwIfMissing: true });
      const fromAccount: Collective = await fetchAccountWithReference(args.fromAccount, { throwIfMissing: true });
      const tier = args.tier && (await fetchTierWithReference(args.tier, { throwIfMissing: true }));
      const host = await account.getHostCollective({ loaders: req.loaders });
      const accountingCategory =
        args.accountingCategory &&
        (await fetchAccountingCategoryWithReference(args.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        }));
      const balanceAccountingCategory =
        args.balanceAccountingCategory &&
        (await fetchAccountingCategoryWithReference(args.balanceAccountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        }));
      checkIsValidBalanceAccountingCategory(balanceAccountingCategory, host!);

      // Check amounts
      const totalAmount = getValueInCentsFromAmountInput(args.amount, { expectedCurrency: account.currency });
      const paymentProcessorFee = args.paymentProcessorFee
        ? getValueInCentsFromAmountInput(args.paymentProcessorFee, { expectedCurrency: account.currency })
        : 0;

      validateAddFundsArgs({
        account,
        fromAccount,
        args,
        paymentProcessorFee,
        totalAmount,
        host,
        tier,
        accountingCategory,
        req,
      });

      // Enforce 2FA
      await twoFactorAuthLib.enforceForAccount(req, host!, { onlyAskOnLogin: true });

      const transactionsImportRow =
        args.transactionsImportRow &&
        (await fetchTransactionsImportRowWithReference(args.transactionsImportRow, {
          throwIfMissing: true,
        }));

      const order = await addFunds(
        {
          totalAmount,
          paymentProcessorFee,
          collective: account,
          fromCollective: fromAccount,
          host,
          description: args.description,
          memo: args.memo,
          processedAt: args.processedAt,
          hostFeePercent: args.hostFeePercent,
          tier,
          invoiceTemplate: args.invoiceTemplate,
          tax: args.tax,
          transactionsImportRow,
          accountingCategory,
          balanceAccountingCategory,
        },
        req,
      );
      await logContributionFromBlockedAccount(order, fromAccount, host!, req.remoteUser!);

      return order;
    },
  },
  editAddedFunds: {
    type: new GraphQLNonNull(GraphQLOrder),
    description: 'Add funds to the given account. Scope: "host".',
    args: {
      order: {
        type: new GraphQLNonNull(GraphQLOrderReferenceInput),
        description: 'The order to edit',
      },
      fromAccount: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The account that will be used as the source of the funds',
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The account that will receive the funds',
      },
      tier: {
        type: GraphQLTierReferenceInput,
        description: 'The tier to which the funds will be added',
      },
      amount: {
        type: new GraphQLNonNull(GraphQLAmountInput),
        description: 'The total amount of the order, including fees and taxes',
      },
      paymentProcessorFee: {
        type: GraphQLAmountInput,
        description: 'The payment processor fee amount',
      },
      hostFeePercent: {
        type: GraphQLFloat,
        description: 'The host fee percent to apply to the order, as a float between 0 and 100',
      },
      description: {
        type: new GraphQLNonNull(GraphQLString),
        description: 'A short description of the contribution',
      },
      memo: {
        type: GraphQLString,
        description: 'A private note for the host',
      },
      processedAt: {
        type: GraphQLDateTime,
        description: 'The date at which the order was processed',
      },
      invoiceTemplate: {
        type: GraphQLString,
        description: 'The invoice template to use for this order',
      },
      tax: {
        type: GraphQLTaxInput,
        description: 'The tax to apply to the order',
      },
      accountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'The accounting category of this order',
      },
      balanceAccountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'The balance/clearing accounting category the funds were received through',
      },
    },
    resolve: async (
      _: void,
      args: Omit<AddFundsMutationArgs, 'transactionsImportRow'> & { order: OrderReferenceInputGraphQLType },
      req: express.Request,
    ) => {
      checkRemoteUserCanUseHost(req);

      const order = (await fetchOrderWithReference(args.order, { throwIfMissing: true }))!;
      const account: Collective = await fetchAccountWithReference(args.account, { throwIfMissing: true });
      const fromAccount: Collective = await fetchAccountWithReference(args.fromAccount, { throwIfMissing: true });
      const tier = args.tier && (await fetchTierWithReference(args.tier, { throwIfMissing: true }));
      // When `tier` is not specified the order keeps its current tier: validate the amounts against it as well
      const effectiveTier =
        tier === undefined ? (order.TierId ? await req.loaders.Tier.byId.load(order.TierId) : null) : tier;
      const host = await account.getHostCollective({ loaders: req.loaders });
      const accountingCategory =
        args.accountingCategory &&
        (await fetchAccountingCategoryWithReference(args.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        }));
      const balanceAccountingCategory =
        args.balanceAccountingCategory &&
        (await fetchAccountingCategoryWithReference(args.balanceAccountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        }));
      checkIsValidBalanceAccountingCategory(balanceAccountingCategory, host!);

      // Check amounts
      const totalAmount = getValueInCentsFromAmountInput(args.amount, { expectedCurrency: account.currency });
      const paymentProcessorFee = args.paymentProcessorFee
        ? getValueInCentsFromAmountInput(args.paymentProcessorFee, { expectedCurrency: account.currency })
        : 0;

      validateAddFundsArgs({
        account,
        fromAccount,
        args,
        paymentProcessorFee,
        totalAmount,
        host,
        tier: effectiveTier,
        accountingCategory,
        req,
      });

      if (!canAddFundsFromAccount(fromAccount, host!, req)) {
        throw new Error(
          "You don't have the permission to add funds from accounts you don't own or host. Please contact support@opencollective.com if you want to enable this.",
        );
      }
      await twoFactorAuthLib.enforceForAccount(req, host!);

      const orderCollective = await req.loaders.Collective.byId.load(order.CollectiveId);
      const orderFiscalHost = await orderCollective.getHostCollective({ loaders: req.loaders }); // Not ideal, as older PAID orders may belong to a different host.
      if (!orderFiscalHost || orderFiscalHost.id !== host!.id) {
        throw new ValidationFailed(
          'This order does not belong to the fiscal host of the selected account, it cannot be edited through editAddedFunds.',
        );
      }

      // Refund Existing Order
      const transactions = await order.getTransactions({
        where: { kind: TransactionKind.ADDED_FUNDS },
        order: [['id', 'desc']],
      });
      assert(transactions.length > 0, 'No ADDED FUNDS transaction found for this order');
      const creditTransction = transactions.find(t => t.type === 'CREDIT');
      assert(creditTransction, 'No CREDIT transaction found for this order');

      const previousData = order.toJSON();
      // Update existing Order

      const valuesByRole = {
        ...(order.data?.valuesByRole || {}),
        ...(accountingCategory === null ? { hostAdmin: { accountingCategory: { code: UncategorizedValue } } } : {}),
        ...(accountingCategory?.id ? { hostAdmin: { accountingCategory: accountingCategory?.publicInfo } } : {}),
      };

      const orderData: Partial<InferAttributes<Order>> = {
        CreatedByUserId: req.remoteUser.id,
        FromCollectiveId: fromAccount.id,
        CollectiveId: account.id,
        totalAmount: totalAmount,
        currency: account.currency,
        description: args.description || order.description,
        status: OrderStatuses.NEW,
        TierId: tier === null ? null : tier?.id || order.TierId,
        AccountingCategoryId: accountingCategory === null ? null : accountingCategory?.id || order.AccountingCategoryId,
        BalanceAccountingCategoryId:
          balanceAccountingCategory === null
            ? null
            : balanceAccountingCategory?.id || order.BalanceAccountingCategoryId,
        processedAt: args.processedAt || order.processedAt,
        data: {
          ...order.data,
          hostFeePercent: args.hostFeePercent ?? order.data.hostFeePercent,
          paymentProcessorFee: paymentProcessorFee ?? order.data.paymentProcessorFee,
          memo: args.memo ?? order.data.memo,
          valuesByRole,
        },
      };

      if (args.tax?.rate) {
        orderData.taxAmount = roundCentsAmount(
          orderData.totalAmount! - orderData.totalAmount! / (1 + args.tax.rate),
          orderData.currency!,
        );
        orderData.data!.tax = getOrderTaxInfoFromTaxInput(args.tax, fromAccount, account, host);
      }
      // Reverting the transactions below cannot be rolled back: make sure the order can be saved with its new values
      // first, with a copy of the order in a DB transaction that is always rolled back
      const dryRunTransaction = await sequelize.transaction();
      try {
        const orderCopy = await models.Order.findByPk(order.id, { transaction: dryRunTransaction });
        await orderCopy!.update(orderData, { transaction: dryRunTransaction });
      } finally {
        await dryRunTransaction.rollback();
      }

      // `refundTransaction` will throw if the user is not authorized to refund the transaction (/edit the order)
      await refundTransaction(creditTransction, req, RefundKind.EDIT, { ignoreBalanceCheck: true });

      await order.update(orderData);
      const diff = getDiffBetweenInstances(order.toJSON(), previousData, ['status', 'updatedAt']);

      // Execute Order
      await executeOrder(req.remoteUser, order, {
        invoiceTemplate: args.invoiceTemplate,
        isAddedFund: true,
      });

      // Create Activity
      const editedTransactions = transactions.map(t => t.id);
      await models.Activity.create({
        type: ActivityTypes.ADDED_FUNDS_EDITED,
        UserId: req.remoteUser.id,
        FromCollectiveId: fromAccount.id,
        OrderId: order.id,
        CollectiveId: account.id,
        HostCollectiveId: host!.id,
        data: {
          ...diff,
          editedTransactions,
        },
      });

      // Invalidate Cloudflare cache for the collective pages
      purgeCacheForCollective(account.slug);
      purgeCacheForCollective(fromAccount.slug);

      return order;
    },
  },
};
