import crypto from 'crypto';

import config from 'config';
import slugify from 'limax';
import { UniqueConstraintError } from 'sequelize';
import type Stripe from 'stripe';
import { v4 as uuid } from 'uuid';

import activities from '../constants/activities';
import { CollectiveType } from '../constants/collectives';
import { SupportedCurrency } from '../constants/currencies';
import ExpenseStatus from '../constants/expense-status';
import ExpenseType from '../constants/expense-type';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../constants/paymentMethods';
import { TransactionKind } from '../constants/transaction-kind';
import { TransactionTypes } from '../constants/transactions';
import { getFxRate, roundCentsAmount } from '../lib/currency';
import { crypto as cryptoLib } from '../lib/encryption';
import logger from '../lib/logger';
import { toNegative } from '../lib/math';
import { createRefundTransaction } from '../lib/payments';
import models, { Collective, Op, sequelize } from '../models';
import type Expense from '../models/Expense';
import type Transaction from '../models/Transaction';
import type VirtualCard from '../models/VirtualCard';

export const getVirtualCardForTransaction = async (cardId: string) => {
  return models.VirtualCard.findOne({
    where: {
      id: cardId,
    },
    include: [
      { association: 'collective', required: true },
      { association: 'host', required: true },
      { association: 'user' },
    ],
  });
};

export const notifyCollectiveMissingReceipt = async (expense: Expense, virtualCard: VirtualCard) => {
  expense.collective = expense.collective || (await expense.getCollective());
  expense.fromCollective = expense.fromCollective || (await expense.getFromCollective());
  virtualCard = virtualCard || expense.virtualCard || (await expense.getVirtualCard());

  if (
    (expense.collective.settings as { ignoreExpenseMissingReceiptAlerts?: boolean })
      ?.ignoreExpenseMissingReceiptAlerts === true
  ) {
    return;
  }

  expense.createActivity(
    activities.COLLECTIVE_EXPENSE_MISSING_RECEIPT,
    { id: virtualCard.UserId },
    { ...expense.data, user: virtualCard.user },
  );
};

/**
 * Returns the transaction that already recorded this virtual card refund, if any.
 *
 * The condition must be spelled `data ->> 'refundTransactionId'` to match the expression of the
 * `transactions__data_refund_txn_id` index. Sequelize turns `data: { refundTransactionId }` into
 * `data #>> '{refundTransactionId}'`, which Postgres cannot match to that index: it then reads every
 * transaction of the collective, which took 97 seconds for Open Source Collective's own cards.
 */
export const findVirtualCardRefundTransaction = async (
  CollectiveId: number,
  refundTransactionId: string,
): Promise<Transaction | null> => {
  return models.Transaction.findOne({
    where: {
      CollectiveId,
      [Op.and]: [
        sequelize.where(sequelize.literal(`"Transaction"."data" ->> 'refundTransactionId'`), refundTransactionId),
      ],
    },
  });
};

/** A card transaction, normalized from the provider's payload */
type VirtualCardTransaction = {
  id: string;
  amount: number;
  currency?: string;
  vendorProviderId: string;
  vendorName: string;
  incurredAt: Date;
  clearedAt?: Date;
  isRefund?: boolean;
  fromAuthorizationId?: string | Stripe.Issuing.Authorization | null;
  data?: Record<string, unknown>;
};

export const persistVirtualCardTransaction = async (virtualCard: VirtualCard, transaction: VirtualCardTransaction) => {
  // Make sure amount is an absolute value
  const amount = Math.abs(transaction.amount);

  if (amount === 0) {
    return;
  }

  const transactionId = transaction.id;
  const expenseData = { transactionId };
  const UserId = virtualCard.UserId;
  const host = virtualCard.host!;
  const collective = virtualCard.collective!;
  const vendor = await getOrCreateVendor(transaction.vendorProviderId, transaction.vendorName);
  const currency = (transaction.currency || 'USD') as SupportedCurrency;
  const hostCurrencyFxRate = await getFxRate(currency, host.currency);
  const description = `Virtual Card charge: ${vendor.name}`;
  const paymentMethod = await host.findOrCreatePaymentMethod(
    PAYMENT_METHOD_SERVICE.STRIPE,
    PAYMENT_METHOD_TYPE.VIRTUAL_CARD,
  );

  // Case when expense is already created after the stripe authorization request event
  // Double check if transaction is a refund because sometimes the refund event is sent before the charge event
  if (transaction.fromAuthorizationId && !transaction.isRefund) {
    const processingExpense = await models.Expense.findOne({
      where: {
        status: ExpenseStatus.PROCESSING,
        VirtualCardId: virtualCard.id,
        data: { authorizationId: transaction.fromAuthorizationId },
      },
    });

    if (processingExpense) {
      // Make sure we update the Expense and ExpenseItem amounts.
      // Sometimes there's a difference between the authorized amount and the charged amount.
      await models.ExpenseItem.update({ amount }, { where: { ExpenseId: processingExpense.id } });
      await processingExpense.update({
        amount,
        FromCollectiveId: vendor.id,
        PaymentMethodId: paymentMethod.id,
        data: { ...expenseData, missingDetails: true, ...transaction.data },
      });
      // Mark Expense as Paid, create activity and don't send notifications
      await processingExpense.markAsPaid({ skipActivity: true, paidAt: transaction.clearedAt || new Date() });

      await models.Transaction.createDoubleEntry({
        CollectiveId: collective.id,
        FromCollectiveId: vendor.id,
        HostCollectiveId: host.id,
        description,
        type: 'DEBIT',
        currency,
        ExpenseId: processingExpense.id,
        PaymentMethodId: paymentMethod.id,
        amount: toNegative(amount),
        netAmountInCollectiveCurrency: toNegative(amount),
        hostCurrency: host.currency,
        amountInHostCurrency: roundCentsAmount(toNegative(amount) * hostCurrencyFxRate, host.currency),
        paymentProcessorFeeInHostCurrency: 0,
        hostFeeInHostCurrency: 0,
        platformFeeInHostCurrency: 0,
        hostCurrencyFxRate,
        kind: TransactionKind.EXPENSE,
        data: transaction.data,
        clearedAt: transaction.clearedAt,
      });

      const expenseAttachment = await models.ExpenseAttachedFile.findOne({
        where: { ExpenseId: processingExpense.id },
      });

      const expenseItemWithAttachment = await models.ExpenseItem.findOne({
        where: { ExpenseId: processingExpense.id, url: { [Op.ne]: null } },
      });

      if (!expenseAttachment && !expenseItemWithAttachment) {
        await notifyCollectiveMissingReceipt(processingExpense, virtualCard);
      }

      return processingExpense;
    }
  }

  const existingExpense = await models.Expense.findOne({
    where: {
      status: ExpenseStatus.PAID,
      VirtualCardId: virtualCard.id,
      // TODO : only let transactionId in a few months (today : 11/2021) or make a migration to update data on existing expenses and transactions
      data: { [Op.or]: [{ transactionId }, { id: transactionId }, { token: transactionId }] },
    },
  });

  if (existingExpense) {
    logger.warn(`Virtual Card charge already reconciled, ignoring it: ${transactionId}`);
    return;
  }

  if (transaction.isRefund) {
    const existingTransaction = await findVirtualCardRefundTransaction(collective.id, transactionId);

    if (existingTransaction) {
      logger.warn(`Virtual Card refund already reconciled, ignoring it: ${transactionId}`);
      return;
    }

    const expense = await models.Expense.findOne({
      where: {
        CollectiveId: collective.id,
        FromCollectiveId: vendor.id,
        VirtualCardId: virtualCard.id,
        type: ExpenseType.CHARGE,
        status: ExpenseStatus.PAID,
        amount,
      },
      order: [['createdAt', 'DESC']],
    });

    if (expense) {
      const [originalCreditTransaction] = await expense.getTransactions({
        where: { type: TransactionTypes.CREDIT, kind: TransactionKind.EXPENSE },
      });
      if (originalCreditTransaction?.amount === amount) {
        if (!originalCreditTransaction.RefundTransactionId) {
          await createRefundTransaction(
            originalCreditTransaction,
            0,
            { refundTransactionId: transactionId, transaction },
            null,
          );
        }
        return;
      }
    }

    await models.Transaction.createDoubleEntry({
      CollectiveId: collective.id,
      FromCollectiveId: vendor.id,
      HostCollectiveId: host.id,
      description: `Virtual Card refund: ${vendor.name}`,
      type: 'CREDIT',
      currency,
      amount: amount,
      netAmountInCollectiveCurrency: amount,
      hostCurrency: host.currency,
      amountInHostCurrency: roundCentsAmount(amount * hostCurrencyFxRate, host.currency),
      paymentProcessorFeeInHostCurrency: 0,
      hostFeeInHostCurrency: 0,
      platformFeeInHostCurrency: 0,
      hostCurrencyFxRate,
      isRefund: true,
      kind: TransactionKind.EXPENSE,
      ExpenseId: expense?.id,
      PaymentMethodId: paymentMethod.id,
      data: { refundTransactionId: transactionId, transaction },
    });

    return;
  }

  let expense;

  try {
    expense = await models.Expense.create({
      UserId,
      CollectiveId: collective.id,
      FromCollectiveId: vendor.id,
      HostCollectiveId: host.id,
      currency,
      amount,
      description,
      VirtualCardId: virtualCard.id,
      PaymentMethodId: paymentMethod.id,
      lastEditedById: UserId,
      status: ExpenseStatus.PAID,
      type: ExpenseType.CHARGE,
      incurredAt: transaction.incurredAt,
      data: { ...expenseData, missingDetails: true },
    });

    await models.ExpenseItem.create({
      ExpenseId: expense.id,
      incurredAt: transaction.incurredAt,
      CreatedByUserId: UserId,
      amount,
      currency,
      description: vendor.name,
    });

    await models.Transaction.createDoubleEntry({
      CollectiveId: collective.id,
      FromCollectiveId: vendor.id,
      HostCollectiveId: host.id,
      description,
      type: 'DEBIT',
      currency,
      ExpenseId: expense.id,
      PaymentMethodId: paymentMethod.id,
      amount: toNegative(amount),
      netAmountInCollectiveCurrency: toNegative(amount),
      hostCurrency: host.currency,
      amountInHostCurrency: roundCentsAmount(toNegative(amount) * hostCurrencyFxRate, host.currency),
      paymentProcessorFeeInHostCurrency: 0,
      hostFeeInHostCurrency: 0,
      platformFeeInHostCurrency: 0,
      hostCurrencyFxRate,
      kind: TransactionKind.EXPENSE,
    });

    await notifyCollectiveMissingReceipt(expense, virtualCard);

    return expense;
  } catch (e) {
    if (expense) {
      await models.Transaction.destroy({ where: { ExpenseId: expense.id } });
      await models.ExpenseItem.destroy({ where: { ExpenseId: expense.id } });
      await expense.destroy();
    }
    throw e;
  }
};

type VirtualCardMerchant = { networkId: string; name: string };

/**
 * Merchant vendors are platform-wide accounts created by the system: they have no parent and no creator.
 */
const MERCHANT_VENDOR_CONDITIONS = { type: CollectiveType.VENDOR, ParentCollectiveId: null, CreatedByUserId: null };

/** The conditions must match the expressions of the `collectives__virtual_card_merchant` index */
const findVendorByMerchant = ({ networkId, name }: VirtualCardMerchant): Promise<Collective | null> => {
  return models.Collective.findOne({
    where: {
      ...MERCHANT_VENDOR_CONDITIONS,
      [Op.and]: [
        sequelize.where(sequelize.literal(`"Collective"."data" -> 'virtualCardMerchant' ->> 'networkId'`), networkId),
        sequelize.where(sequelize.literal(`"Collective"."data" -> 'virtualCardMerchant' ->> 'name'`), name),
      ],
    },
  });
};

/** Vendors created before the merchant was stored on them can only be found by their slug */
const claimLegacyVendor = async (merchant: VirtualCardMerchant, slugs: string[]): Promise<Collective | null> => {
  const vendors = await models.Collective.findAll({
    where: {
      ...MERCHANT_VENDOR_CONDITIONS,
      slug: slugs,
      [Op.and]: [sequelize.literal(`"Collective"."data" -> 'virtualCardMerchant' IS NULL`)],
    },
  });

  const vendor = slugs.map(slug => vendors.find(v => v.slug === slug)).find(Boolean);
  if (!vendor) {
    return null;
  }

  if (vendor.name !== merchant.name) {
    logger.warn(`Virtual Card: vendor name mismatch for ${merchant.networkId}: '${merchant.name}' / '${vendor.name}'`);
  }

  try {
    // Concurrent events can pick the same vendor, only the first one gets it
    const [, [claimedVendor]] = await models.Collective.update(
      { data: { ...vendor.data, virtualCardMerchant: merchant } },
      {
        where: { id: vendor.id, [Op.and]: [sequelize.literal(`"data" -> 'virtualCardMerchant' IS NULL`)] },
        returning: true,
      },
    );
    return claimedVendor || null;
  } catch (e) {
    // The merchant was stored on another vendor in the meantime
    if (e instanceof UniqueConstraintError) {
      return null;
    }
    throw e;
  }
};

export const getOrCreateVendor = async (vendorProviderId: string, vendorName: string): Promise<Collective> => {
  const merchant = { networkId: vendorProviderId.toString().toLowerCase(), name: vendorName };
  const hash = cryptoLib.hash(`${merchant.networkId}${vendorName}`);
  const nameSlug = slugify(`${vendorName}-${hash.slice(0, 6)}`);

  const existingVendor =
    (await findVendorByMerchant(merchant)) || (await claimLegacyVendor(merchant, [nameSlug, merchant.networkId]));
  if (existingVendor) {
    return existingVendor;
  }

  const createVendor = (slug: string) =>
    models.Collective.create({
      type: CollectiveType.VENDOR,
      name: vendorName,
      slug,
      data: { virtualCardMerchant: merchant },
    });

  try {
    return await createVendor(nameSlug);
  } catch (e) {
    if (!(e instanceof UniqueConstraintError)) {
      throw e;
    }
  }

  // Either the slug is taken by another account, or a concurrent event just created the vendor
  try {
    return (await findVendorByMerchant(merchant)) || (await createVendor(`${nameSlug}-${uuid().slice(0, 8)}`));
  } catch (e) {
    const vendor = e instanceof UniqueConstraintError && (await findVendorByMerchant(merchant));
    if (!vendor) {
      throw e;
    }
    return vendor;
  }
};

export const validateRedirectUrl = (redirect: string): void => {
  let parsedRedirect;

  try {
    parsedRedirect = new URL(redirect);
    if (parsedRedirect.origin !== config.host.website) {
      throw new Error();
    }
  } catch {
    throw new Error(`Invalid redirect url: ${redirect}`);
  }
};

export const hashObject = (obj: object) =>
  crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 7);
