import type { Request } from 'express';
import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import { get, isNil, round } from 'lodash';

import orderStatus from '../../../constants/order-status';
import { PAYMENT_METHOD_SERVICE } from '../../../constants/paymentMethods';
import PlatformConstants from '../../../constants/platform';
import roles from '../../../constants/roles';
import { TransactionKind } from '../../../constants/transaction-kind';
import { canSeePrivateAccount, canSeeTransaction } from '../../../lib/private-accounts';
import { getDashboardObjectIdURL } from '../../../lib/stripe';
import { generateDescription } from '../../../lib/transactions';
import type Expense from '../../../models/Expense';
import type { OrderTax } from '../../../models/Order';
import PaymentMethod from '../../../models/PaymentMethod';
import Transaction, { type TransactionData } from '../../../models/Transaction';
import type User from '../../../models/User';
import { allowContextPermission, getContextPermission, PERMISSION_TYPE } from '../../common/context-permissions';
import { isOrderAccessibleForPrivateCollective } from '../../common/orders';
import * as TransactionLib from '../../common/transactions';
import { GraphQLRefundKind } from '../enum/RefundKind';
import { GraphQLTransactionKind } from '../enum/TransactionKind';
import { GraphQLTransactionType } from '../enum/TransactionType';
import { GraphQLAccountingCategory } from '../object/AccountingCategory';
import { GraphQLAmount } from '../object/Amount';
import { GraphQLExpense } from '../object/Expense';
import { GraphQLOrder } from '../object/Order';
import { GraphQLPaymentMethod } from '../object/PaymentMethod';
import GraphQLPayoutMethod from '../object/PayoutMethod';
import { GraphQLTaxInfo } from '../object/TaxInfo';

import { GraphQLAccount } from './Account';

const { EXPENSE, PLATFORM_TIP, APPLICATION_FEE, HOST_FEE_SHARE } = TransactionKind;

/**
 * @typedef {import("../../../models/PaymentMethod")} PaymentMethod
 * @returns {Promise<PaymentMethod>}
 */
async function getPaymentMethodForTransaction(transaction: Transaction, req: Request): Promise<PaymentMethod | null> {
  if (transaction.PaymentMethodId) {
    let result: PaymentMethod | null = await req.loaders.PaymentMethod.byId.load(transaction.PaymentMethodId);
    // NOTE: we're curently sometime soft-deleting paymentMethods instead of archiving them
    // For the time being, we'll need to fetch them with paranoid=false
    if (!result) {
      result = await PaymentMethod.findByPk(transaction.PaymentMethodId, { paranoid: false });
    }
    return result;
  } else {
    return null;
  }
}

/**
 * Whether the user can see the private profile details (legal name, location, ...) of the
 * accounts involved in a transaction. Host admins and accountants are allowed, matching the
 * behaviour of `Order.fromAccount`.
 */
const canSeeTransactionCounterpartyPrivateDetails = (
  remoteUser: User | undefined,
  hostCollectiveId: number,
): boolean => {
  if (!remoteUser || !hostCollectiveId) {
    return false;
  }
  return remoteUser.isAdmin(hostCollectiveId) || remoteUser.hasRole(roles.ACCOUNTANT, hostCollectiveId);
};

type NetAmountArgs = { fetchHostFee?: boolean; fetchPaymentProcessorFee?: boolean; fetchTax?: boolean };

const GraphQLTransactionPermissions = new GraphQLObjectType({
  name: 'TransactionPermissions',
  description: 'Fields for the user permissions on an transaction',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLString),
      // Same identifier as `Transaction.id`, so that it can be passed back to `TransactionReferenceInput`
      resolve(transaction: Transaction) {
        return transaction.uuid;
      },
    },
    canRefund: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: 'Whether the current user can edit the transaction',
      resolve: TransactionLib.canRefund,
    },
    canDownloadInvoice: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: "Whether the current user can download this transaction's invoice",
      resolve: TransactionLib.canDownloadInvoice,
    },
    canReject: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: 'Whether the current user can reject the transaction',
      resolve: TransactionLib.canReject,
    },
  }),
});

const transactionFieldsDefinition = () => ({
  id: {
    type: new GraphQLNonNull(GraphQLString),
  },
  legacyId: {
    type: new GraphQLNonNull(GraphQLInt),
  },
  publicId: {
    type: new GraphQLNonNull(GraphQLString),
    description: `The resource public id (ie: ${Transaction.nanoIdPrefix}_xxxxxxxx)`,
  },
  uuid: {
    type: new GraphQLNonNull(GraphQLString),
    deprecationReason: '2021-08-15: Use id instead.',
  },
  group: {
    type: new GraphQLNonNull(GraphQLString),
  },
  type: {
    type: new GraphQLNonNull(GraphQLTransactionType),
  },
  kind: {
    type: GraphQLTransactionKind,
  },
  refundKind: {
    type: GraphQLRefundKind,
  },
  description: {
    type: GraphQLString,
    args: {
      dynamic: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Wether to generate the description dynamically.',
      },
      full: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Wether to generate the full description when using dynamic.',
      },
    },
  },
  amount: {
    type: new GraphQLNonNull(GraphQLAmount),
  },
  amountInHostCurrency: {
    type: new GraphQLNonNull(GraphQLAmount),
  },
  hostCurrencyFxRate: {
    type: GraphQLFloat,
    description:
      'Exchange rate between the currency of the transaction and the currency of the host (transaction.amount * transaction.hostCurrencyFxRate = transaction.amountInHostCurrency)',
  },
  netAmount: {
    type: new GraphQLNonNull(GraphQLAmount),
    args: {
      fetchHostFee: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch HOST_FEE transaction and integrate in calculation for retro-compatiblity.',
      },
      fetchPaymentProcessorFee: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
      },
      fetchTax: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch TAX transaction for retro-compatiblity.',
      },
    },
  },
  netAmountInHostCurrency: {
    type: new GraphQLNonNull(GraphQLAmount),
    args: {
      fetchHostFee: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch HOST_FEE transaction and integrate in calculation for retro-compatiblity.',
      },
      fetchPaymentProcessorFee: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
      },
      fetchTax: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch TAX transaction for retro-compatiblity.',
      },
    },
  },
  netAmountInPayeeCurrency: {
    type: GraphQLAmount,
  },
  taxAmount: {
    type: new GraphQLNonNull(GraphQLAmount),
    args: {
      fetchTax: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch TAX transaction for retro-compatiblity.',
      },
    },
  },
  taxInfo: {
    type: GraphQLTaxInfo,
    description: 'If a tax is set, this field will contain more info about the tax',
  },
  platformFee: {
    type: new GraphQLNonNull(GraphQLAmount),
  },
  hostFee: {
    type: GraphQLAmount,
    args: {
      fetchHostFee: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch HOST_FEE transaction for retro-compatiblity.',
      },
    },
  },
  paymentProcessorFee: {
    type: GraphQLAmount,
    args: {
      fetchPaymentProcessorFee: {
        type: GraphQLBoolean,
        defaultValue: false,
        description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
      },
    },
  },
  paymentProcessorUrl: {
    type: GraphQLString,
  },
  host: {
    type: GraphQLAccount,
  },
  account: {
    type: GraphQLAccount,
  },
  oppositeAccount: {
    type: GraphQLAccount,
  },
  fromAccount: {
    type: GraphQLAccount,
    description: 'The sender of a transaction (on CREDIT = oppositeAccount, DEBIT = account)',
  },
  toAccount: {
    type: GraphQLAccount,
    description: 'The recipient of a transaction (on CREDIT = account, DEBIT = oppositeAccount)',
  },
  giftCardEmitterAccount: {
    type: GraphQLAccount,
  },
  createdAt: {
    type: GraphQLDateTime,
  },
  updatedAt: {
    type: GraphQLDateTime,
  },
  clearedAt: {
    type: GraphQLDateTime,
  },
  expense: {
    type: GraphQLExpense,
  },
  order: {
    type: GraphQLOrder,
  },
  balanceAccountingCategory: {
    type: GraphQLAccountingCategory,
    description:
      'The balance/clearing accounting category the funds moved through, inherited from the related order or expense (only visible to host admins and accountants)',
  },
  isRefunded: {
    type: GraphQLBoolean,
  },
  isRefund: {
    type: GraphQLBoolean,
  },
  isDisputed: {
    type: GraphQLBoolean,
  },
  isInReview: {
    type: GraphQLBoolean,
  },
  paymentMethod: {
    type: GraphQLPaymentMethod,
  },
  payoutMethod: {
    type: GraphQLPayoutMethod,
  },
  permissions: {
    type: GraphQLTransactionPermissions,
  },
  isOrderRejected: {
    type: new GraphQLNonNull(GraphQLBoolean),
  },
  refundTransaction: {
    type: GraphQLTransaction,
  },
  oppositeTransaction: {
    type: GraphQLTransaction,
    description: 'The opposite transaction (CREDIT -> DEBIT, DEBIT -> CREDIT)',
  },
  relatedTransactions: {
    type: new GraphQLNonNull(new GraphQLList(GraphQLTransaction)),
    // The transactions of the same group (fees, tips, refunds...)
    extensions: { cost: { listSize: 20 } },
    args: {
      kind: {
        type: new GraphQLList(GraphQLTransactionKind),
        description: 'Filter by kind',
      },
    },
  },
  merchantId: {
    type: GraphQLString,
    description: 'Merchant id related to the Transaction (Stripe, PayPal, Wise, Privacy)',
  },
  balanceInHostCurrency: {
    type: GraphQLAmount,
    description: 'The balance after the Transaction has run. Only for financially active accounts.',
  },
  invoiceTemplate: {
    type: GraphQLString,
    async resolve(transaction: Transaction) {
      return (transaction.data as (TransactionData & { invoiceTemplate?: string }) | null)?.invoiceTemplate;
    },
  },
});

export const GraphQLTransaction: GraphQLInterfaceType = new GraphQLInterfaceType({
  name: 'Transaction',
  description: 'Transaction interface shared by all kind of transactions (Debit, Credit)',
  fields: transactionFieldsDefinition,
});

export const TransactionFields = () => {
  return {
    ...transactionFieldsDefinition(),
    id: {
      type: new GraphQLNonNull(GraphQLString),
      resolve(transaction: Transaction) {
        return transaction.uuid;
      },
    },
    legacyId: {
      type: new GraphQLNonNull(GraphQLInt),
      resolve(transaction: Transaction) {
        return transaction.id;
      },
    },
    group: {
      type: new GraphQLNonNull(GraphQLString),
      resolve(transaction: Transaction) {
        return transaction.TransactionGroup;
      },
    },
    description: {
      type: GraphQLString,
      args: {
        dynamic: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Wether to generate the description dynamically.',
        },
        full: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Wether to generate the full description when using dynamic.',
        },
      },
      resolve(transaction: Transaction, args: { dynamic?: boolean; full?: boolean }, req: Request) {
        return args.dynamic ? generateDescription(transaction, { req, full: args.full }) : transaction.description;
      },
    },
    amount: {
      type: new GraphQLNonNull(GraphQLAmount),
      resolve(transaction: Transaction) {
        return { value: transaction.amount, currency: transaction.currency };
      },
    },
    amountInHostCurrency: {
      type: new GraphQLNonNull(GraphQLAmount),
      resolve(transaction: Transaction) {
        return { value: transaction.amountInHostCurrency, currency: transaction.hostCurrency };
      },
    },

    hostCurrencyFxRate: {
      type: GraphQLFloat,
      description:
        'Exchange rate between the currency of the transaction and the currency of the host (transaction.amount * transaction.hostCurrencyFxRate = transaction.amountInHostCurrency)',
    },
    netAmount: {
      type: new GraphQLNonNull(GraphQLAmount),
      args: {
        fetchHostFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch HOST_FEE transaction and integrate in calculation for retro-compatiblity.',
        },
        fetchPaymentProcessorFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
        },
        fetchTax: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch TAX transaction for retro-compatiblity.',
        },
      },
      async resolve(transaction: Transaction, args: NetAmountArgs, req: Request) {
        let { netAmountInCollectiveCurrency, hostFeeInHostCurrency, paymentProcessorFeeInHostCurrency, taxAmount } =
          transaction;
        if (args.fetchHostFee && !hostFeeInHostCurrency) {
          hostFeeInHostCurrency = await req.loaders.Transaction.hostFeeAmountForTransaction.load(transaction);
        }
        if (args.fetchPaymentProcessorFee && !paymentProcessorFeeInHostCurrency) {
          paymentProcessorFeeInHostCurrency =
            await req.loaders.Transaction.paymentProcessorFeeAmountForTransaction.load(transaction);
        }
        if (args.fetchTax && !taxAmount) {
          taxAmount = await req.loaders.Transaction.taxAmountForTransaction.load(transaction);
        }
        if (args.fetchHostFee || args.fetchPaymentProcessorFee || args.fetchTax) {
          netAmountInCollectiveCurrency = Transaction.calculateNetAmountInCollectiveCurrency({
            ...transaction.dataValues,
            hostFeeInHostCurrency,
            paymentProcessorFeeInHostCurrency,
            taxAmount,
          });
        }
        return {
          value: netAmountInCollectiveCurrency,
          currency: transaction.currency,
        };
      },
    },
    netAmountInHostCurrency: {
      type: new GraphQLNonNull(GraphQLAmount),
      args: {
        fetchHostFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch HOST_FEE transaction and integrate in calculation for retro-compatiblity.',
        },
        fetchPaymentProcessorFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
        },
        fetchTax: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch TAX transaction for retro-compatiblity.',
        },
      },
      async resolve(transaction: Transaction, args: NetAmountArgs, req: Request) {
        let { netAmountInHostCurrency, hostFeeInHostCurrency, paymentProcessorFeeInHostCurrency, taxAmount } =
          transaction;
        if (args.fetchHostFee && !hostFeeInHostCurrency) {
          hostFeeInHostCurrency = await req.loaders.Transaction.hostFeeAmountForTransaction.load(transaction);
        }
        if (args.fetchPaymentProcessorFee && !paymentProcessorFeeInHostCurrency) {
          paymentProcessorFeeInHostCurrency =
            await req.loaders.Transaction.paymentProcessorFeeAmountForTransaction.load(transaction);
        }
        if (args.fetchTax && !taxAmount) {
          taxAmount = await req.loaders.Transaction.taxAmountForTransaction.load(transaction);
        }
        if (args.fetchHostFee || args.fetchPaymentProcessorFee || args.fetchTax) {
          netAmountInHostCurrency = Transaction.calculateNetAmountInHostCurrency({
            ...transaction.dataValues,
            hostFeeInHostCurrency,
            paymentProcessorFeeInHostCurrency,
            taxAmount,
          });
        }
        return {
          value: netAmountInHostCurrency,
          currency: transaction.hostCurrency,
        };
      },
    },
    netAmountInPayeeCurrency: {
      type: GraphQLAmount,
      resolve(transaction: Transaction) {
        const transfer = transaction.data?.transfer;
        if (transaction.kind === EXPENSE && transaction.type === 'CREDIT' && transfer) {
          return { value: transfer.targetValue * 100 || 0, currency: transfer.targetCurrency };
        }
      },
    },
    taxAmount: {
      type: new GraphQLNonNull(GraphQLAmount),
      args: {
        fetchTax: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch TAX transaction for retro-compatiblity.',
        },
      },
      async resolve(transaction: Transaction, args: { fetchTax?: boolean }, req: Request) {
        let taxAmount = transaction.taxAmount;
        if (args.fetchTax && !taxAmount) {
          taxAmount = await req.loaders.Transaction.taxAmountForTransaction.load(transaction);
        }
        return {
          value: taxAmount,
          currency: transaction.currency,
        };
      },
    },
    taxInfo: {
      type: GraphQLTaxInfo,
      description: 'If a tax is set, this field will contain more info about the tax',
      resolve(transaction: Transaction, _: unknown, req: Request) {
        // Order taxes only have `percentage`, expense taxes have `rate` (see `lib/transactions.ts`)
        const tax: { id?: OrderTax['id']; idNumber?: string; percentage?: number; rate?: number } | undefined =
          transaction.data?.tax;
        if (!tax) {
          return null;
        } else {
          return {
            id: tax.id,
            type: tax.id,
            percentage: Math.round(tax.percentage ?? tax.rate! * 100), // Does not support float
            rate: tax.rate ?? round(tax.percentage! / 100, 2),
            hasTaxIdNumber: Boolean(tax.idNumber),
            idNumber: () => {
              const collectiveId = transaction.paymentMethodProviderCollectiveId();
              const canSeeDetails =
                getContextPermission(req, PERMISSION_TYPE.SEE_PAYOUT_METHOD_DETAILS, collectiveId) ||
                (transaction.HostCollectiveId &&
                  req.remoteUser?.hasRole([roles.ACCOUNTANT, roles.ADMIN], transaction.HostCollectiveId));

              return canSeeDetails ? tax.idNumber : null;
            },
          };
        }
      },
    },
    platformFee: {
      type: new GraphQLNonNull(GraphQLAmount),
      resolve(transaction: Transaction) {
        return {
          value: transaction.platformFeeInHostCurrency || 0,
          currency: transaction.hostCurrency,
        };
      },
    },
    hostFee: {
      type: new GraphQLNonNull(GraphQLAmount),
      args: {
        fetchHostFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch HOST_FEE transaction for retro-compatiblity.',
        },
      },
      async resolve(transaction: Transaction, args: { fetchHostFee?: boolean }, req: Request) {
        let hostFeeInHostCurrency = transaction.hostFeeInHostCurrency;
        if (args.fetchHostFee && !hostFeeInHostCurrency) {
          hostFeeInHostCurrency = await req.loaders.Transaction.hostFeeAmountForTransaction.load(transaction);
        }
        return {
          value: hostFeeInHostCurrency || 0,
          currency: transaction.hostCurrency,
        };
      },
    },
    paymentProcessorUrl: {
      type: GraphQLString,
      /**
       * @param {import("../../../models/Transaction").TransactionInterface} transaction
       */
      async resolve(transaction: Transaction, _: unknown, req: Request) {
        if (!req.remoteUser?.isAdmin(transaction.HostCollectiveId)) {
          return null;
        }

        const pm = await getPaymentMethodForTransaction(transaction, req);
        if (!pm) {
          return null;
        }

        if (pm.service === PAYMENT_METHOD_SERVICE.STRIPE) {
          const stripePaymentIntentId = get(transaction, 'data.charge.payment_intent') as string;
          if (!stripePaymentIntentId) {
            return null;
          }

          const stripeAccountId = pm.data?.stripeAccount;

          return getDashboardObjectIdURL(stripePaymentIntentId, stripeAccountId);
        }

        return null;
      },
    },
    paymentProcessorFee: {
      type: new GraphQLNonNull(GraphQLAmount),
      args: {
        fetchPaymentProcessorFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
        },
      },
      description: 'Payment Processor Fee (usually in host currency)',
      async resolve(transaction: Transaction, args: { fetchPaymentProcessorFee?: boolean }, req: Request) {
        let paymentProcessorFeeInHostCurrency = transaction.paymentProcessorFeeInHostCurrency;
        if (args.fetchPaymentProcessorFee && !paymentProcessorFeeInHostCurrency) {
          paymentProcessorFeeInHostCurrency =
            await req.loaders.Transaction.paymentProcessorFeeAmountForTransaction.load(transaction);
        }
        return {
          value: paymentProcessorFeeInHostCurrency || 0,
          currency: transaction.hostCurrency,
        };
      },
    },
    host: {
      type: GraphQLAccount,
      resolve(transaction: Transaction, _: unknown, req: Request) {
        if (transaction.HostCollectiveId) {
          return req.loaders.Collective.byId.load(transaction.HostCollectiveId);
        } else {
          return null;
        }
      },
    },
    account: {
      type: GraphQLAccount,
      description: 'The account on the main side of the transaction (CREDIT -> recipient, DEBIT -> sender)',
      resolve(transaction: Transaction, _: unknown, req: Request) {
        if (canSeeTransactionCounterpartyPrivateDetails(req.remoteUser, transaction.HostCollectiveId)) {
          allowContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, transaction.CollectiveId);
          allowContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_LOCATION, transaction.CollectiveId);
        }

        return req.loaders.Collective.byId.load(transaction.CollectiveId);
      },
    },
    oppositeAccount: {
      type: GraphQLAccount,
      description: 'The account on the opposite side of the transaction (CREDIT -> sender, DEBIT -> recipient)',
      resolve(transaction: Transaction, _: unknown, req: Request) {
        if (canSeeTransactionCounterpartyPrivateDetails(req.remoteUser, transaction.HostCollectiveId)) {
          allowContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, transaction.FromCollectiveId);
          allowContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_LOCATION, transaction.FromCollectiveId);
        }

        return req.loaders.Collective.byId.load(transaction.FromCollectiveId);
      },
    },
    updatedAt: {
      type: GraphQLDateTime,
      resolve(transaction: Transaction) {
        // Transactions are immutable right?
        return transaction.createdAt;
      },
    },
    clearedAt: {
      type: GraphQLDateTime,
      resolve(transaction: Transaction) {
        return transaction.clearedAt || transaction.createdAt;
      },
    },
    expense: {
      type: GraphQLExpense,
      resolve(transaction: Transaction, _: unknown, req: Request) {
        if (transaction.ExpenseId) {
          return req.loaders.Expense.byId.load(transaction.ExpenseId);
        } else {
          return null;
        }
      },
    },
    order: {
      type: GraphQLOrder,
      /** @param {import('../../../models/Transaction').TransactionInterface} transaction */
      async resolve(transaction: Transaction, _: unknown, req: Request) {
        if (transaction.OrderId) {
          const order = transaction.Order || (await req.loaders.Order.byId.load(transaction.OrderId));
          if (order && (await isOrderAccessibleForPrivateCollective(req, order))) {
            return order;
          }
        }

        return null;
      },
    },
    isRefunded: {
      type: GraphQLBoolean,
      resolve(transaction: Transaction) {
        return transaction.isRefund !== true && transaction.RefundTransactionId !== null;
      },
    },
    balanceAccountingCategory: {
      type: GraphQLAccountingCategory,
      description:
        'The balance/clearing accounting category the funds moved through, inherited from the related order or expense (only visible to host admins and accountants)',
      async resolve(transaction: Transaction, _: unknown, req: Request) {
        if (!req.remoteUser?.hasRole([roles.ACCOUNTANT, roles.ADMIN], transaction.HostCollectiveId)) {
          return null;
        }

        let balanceAccountingCategoryId = null;
        if (transaction.OrderId) {
          const order = transaction.Order || (await req.loaders.Order.byId.load(transaction.OrderId));
          balanceAccountingCategoryId = order?.BalanceAccountingCategoryId;
        } else if (transaction.ExpenseId) {
          const expense = await req.loaders.Expense.byId.load(transaction.ExpenseId);
          balanceAccountingCategoryId = expense?.BalanceAccountingCategoryId;
        }

        if (!balanceAccountingCategoryId) {
          return null;
        }

        return req.loaders.AccountingCategory.byId.load(balanceAccountingCategoryId);
      },
    },
    paymentMethod: {
      type: GraphQLPaymentMethod,
      resolve(transaction: Transaction, _: unknown, req: Request) {
        return getPaymentMethodForTransaction(transaction, req);
      },
    },
    payoutMethod: {
      type: GraphQLPayoutMethod,
      resolve(transaction: Transaction, _: unknown, req: Request) {
        if (transaction.PayoutMethodId) {
          return req.loaders.PayoutMethod.byId.load(transaction.PayoutMethodId);
        } else {
          return null;
        }
      },
    },
    permissions: {
      type: new GraphQLNonNull(GraphQLTransactionPermissions),
      description: 'The permissions given to current logged in user for this transaction',
      async resolve(transaction: Transaction) {
        return transaction; // Individual fields are set by TransactionPermissions's resolvers
      },
    },
    giftCardEmitterAccount: {
      type: GraphQLAccount,
      description: 'Account that emitted the gift card used for this transaction (if any)',
      async resolve(transaction: Transaction, _: unknown, req: Request) {
        if (!transaction.UsingGiftCardFromCollectiveId) {
          return null;
        }

        const emitter = await req.loaders.Collective.byId.load(transaction.UsingGiftCardFromCollectiveId);
        return (await canSeePrivateAccount(req, emitter)) ? emitter : null;
      },
    },
    isOrderRejected: {
      type: new GraphQLNonNull(GraphQLBoolean),
      async resolve(transaction: Transaction, _: unknown, req: Request) {
        if (transaction.OrderId) {
          const order = await req.loaders.Order.byId.load(transaction.OrderId);
          return order?.status === orderStatus.REJECTED;
        } else {
          return false;
        }
      },
    },
    refundTransaction: {
      type: GraphQLTransaction,
      resolve(transaction: Transaction, _: unknown, req: Request) {
        if (transaction.RefundTransactionId) {
          return req.loaders.Transaction.byId.load(transaction.RefundTransactionId);
        } else {
          return null;
        }
      },
    },
    oppositeTransaction: {
      type: GraphQLTransaction,
      description: 'The opposite transaction (CREDIT -> DEBIT, DEBIT -> CREDIT)',
      async resolve(transaction: Transaction, _: unknown, req: Request) {
        const relatedTransactions = await req.loaders.Transaction.relatedTransactions.load(transaction);
        return relatedTransactions.find(
          t => t.kind === transaction.kind && t.isDebt === transaction.isDebt && t.type !== transaction.type,
        );
      },
    },
    relatedTransactions: {
      type: new GraphQLNonNull(new GraphQLList(GraphQLTransaction)),
      // The transactions of the same group (fees, tips, refunds...)
      extensions: { cost: { listSize: 20 } },
      args: {
        kind: {
          type: new GraphQLList(GraphQLTransactionKind),
          description: 'Filter by kind',
        },
      },
      async resolve(transaction: Transaction, args: { kind?: TransactionKind[] }, req: Request) {
        const relatedTransactions = await req.loaders.Transaction.relatedTransactions.load(transaction);
        const canSee = await Promise.all(relatedTransactions.map(t => canSeeTransaction(req, t)));
        const visibleTransactions = relatedTransactions.filter((t, index) => canSee[index]);
        if (args.kind) {
          return visibleTransactions.filter(t => args.kind!.includes(t.kind));
        } else {
          return visibleTransactions;
        }
      },
    },
    merchantId: {
      type: GraphQLString,
      description: 'Merchant ID related to the Transaction (Stripe, PayPal, Wise, Privacy)',
      async resolve(transaction: Transaction & { expense?: Expense }, _: unknown, req: Request) {
        const allowedRoles = [roles.ACCOUNTANT, roles.ADMIN];
        if (!req.remoteUser || !req.remoteUser.hasRole(allowedRoles, transaction.HostCollectiveId)) {
          return;
        }

        const merchantIdFromTransaction = transaction.merchantId;
        if (merchantIdFromTransaction) {
          return merchantIdFromTransaction;
        }

        // NOTE: We don't have transaction?.data?.transaction stored for transactions < 2022-09-27, but we have it available in expense.data
        if (transaction.kind === EXPENSE) {
          let expense = transaction.expense;
          if (!expense && transaction.ExpenseId) {
            expense = await req.loaders.Expense.byId.load(transaction.ExpenseId);
          }
          return expense?.data?.transactionId;
        } else if ([PLATFORM_TIP, APPLICATION_FEE].includes(transaction.kind)) {
          // Platform tips & application fees don't carry a merchant id on their own row; we resolve it
          // from the related contribution. These kinds straddle two ledgers/accounts, so the value
          // depends on which row is being read:
          //  - Platform-account row (lands on OFiTech): for OFiTech accountants, reconcile against the
          //    platform's own Stripe report via the application fee id (the charge id lives on the host's
          //    connected account, not the platform's). Covers the legacy/platform-scoped PLATFORM_TIP
          //    CREDIT and its refund (DEBIT, isRefund), and the APPLICATION_FEE CREDIT to OFiTech. See #10491.
          //  - Host-scoped row (new ledger, on the host's platform-tips slice): for host accountants,
          //    reconcile against the host's Stripe/PayPal report via the contribution's merchant id
          //    (Stripe charge id or PayPal capture/sale id). This is the only row a host has for PayPal tips.
          const contributionTransaction =
            await req.loaders.Transaction.relatedContributionTransaction.load(transaction);
          if (
            transaction.HostCollectiveId === PlatformConstants.PlatformCollectiveId &&
            req.remoteUser.hasRole(allowedRoles, PlatformConstants.PlatformCollectiveId) &&
            contributionTransaction?.data?.isPlatformRevenueDirectlyCollected
          ) {
            return get(contributionTransaction, 'data.charge.application_fee');
          }
          return contributionTransaction?.merchantId;
        } else if (
          transaction.kind === HOST_FEE_SHARE &&
          req.remoteUser.hasRole(allowedRoles, PlatformConstants.PlatformCollectiveId)
        ) {
          // For OFiTech accountants: host fee shares collected via Stripe's application fee reconcile
          // against the platform's own Stripe report by the application fee id. See PR #10491.
          const contributionTransaction =
            await req.loaders.Transaction.relatedContributionTransaction.load(transaction);
          if (contributionTransaction && contributionTransaction.data?.isPlatformRevenueDirectlyCollected) {
            return get(contributionTransaction, 'data.charge.application_fee');
          }
        }
      },
    },
    balanceInHostCurrency: {
      type: GraphQLAmount,
      async resolve(transaction: Transaction, _: unknown, req: Request) {
        const result = await req.loaders.Transaction.balanceById.load(transaction.id);
        if (!isNil(result?.balance)) {
          return { value: result.balance, currency: transaction.hostCurrency };
        }
      },
    },
  };
};
