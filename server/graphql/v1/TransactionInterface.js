import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';
import { get, round } from 'lodash';

import roles from '../../constants/roles';
import { canSeePrivateAccount } from '../../lib/private-accounts';
import models from '../../models';
import { getContextPermission, PERMISSION_TYPE } from '../common/context-permissions';
import { GraphQLTaxInfo } from '../v2/object/TaxInfo';

import { CollectiveInterfaceType, UserCollectiveType } from './CollectiveInterface';
import { DateString, OrderType, PaymentMethodType, SubscriptionType, UserType } from './types';

export const TransactionInterfaceType = new GraphQLInterfaceType({
  name: 'Transaction',
  description: 'Transaction interface',
  resolveType: transaction => {
    switch (transaction.type) {
      case 'CREDIT':
        return 'Order';
      case 'DEBIT':
        return 'Expense';
      default:
        return null;
    }
  },
  fields: () => {
    return {
      id: { type: GraphQLInt },
      idV2: { type: GraphQLString },
      uuid: { type: GraphQLString },
      amount: { type: GraphQLFloat },
      currency: { type: GraphQLString },
      hostCurrency: { type: GraphQLString },
      hostCurrencyFxRate: { type: GraphQLFloat },
      netAmountInCollectiveCurrency: {
        type: GraphQLFloat,
        description: 'Amount after fees received by the collective in the lowest unit of its own currency (ie. cents)',
        args: {
          fetchHostFee: {
            type: GraphQLBoolean,
            defaultValue: false,
            description: 'Fetch HOST_FEE transaction and integrate in calculation for retro-compatibility.',
          },
          fetchPaymentProcessorFee: {
            type: GraphQLBoolean,
            defaultValue: false,
            description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
          },
        },
      },
      amountInHostCurrency: {
        type: GraphQLFloat,
      },
      hostFeeInHostCurrency: {
        type: GraphQLFloat,
        description: 'Fee kept by the host in the lowest unit of the currency of the host (ie. in cents)',
        args: {
          fetchHostFee: {
            type: GraphQLBoolean,
            defaultValue: false,
            description: 'Fetch HOST_FEE transaction for retro-compatibility.',
          },
        },
      },
      platformFeeInHostCurrency: { type: GraphQLFloat },
      paymentProcessorFeeInHostCurrency: {
        type: GraphQLFloat,
        args: {
          fetchPaymentProcessorFee: {
            type: GraphQLBoolean,
            defaultValue: false,
            description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
          },
        },
      },
      taxAmount: { type: GraphQLFloat },
      taxInfo: { type: GraphQLTaxInfo },
      createdByUser: { type: UserType },
      host: { type: CollectiveInterfaceType },
      paymentMethod: { type: PaymentMethodType },
      fromCollective: { type: CollectiveInterfaceType },
      usingGiftCardFromCollective: { type: CollectiveInterfaceType },
      collective: { type: CollectiveInterfaceType },
      type: { type: GraphQLString },
      kind: { type: GraphQLString },
      description: { type: GraphQLString },
      createdAt: { type: DateString },
      updatedAt: { type: DateString },
      refundTransaction: { type: TransactionInterfaceType },
      isRefund: { type: GraphQLBoolean },
      invoiceTemplate: { type: GraphQLString },
    };
  },
});

const TransactionFields = () => {
  return {
    id: {
      type: GraphQLInt,
      resolve(transaction) {
        return transaction.id;
      },
    },
    idV2: {
      type: GraphQLString,
      resolve(transaction) {
        return transaction.uuid;
      },
    },
    refundTransaction: {
      type: TransactionInterfaceType,
      resolve(transaction) {
        return transaction.getRefundTransaction();
      },
    },
    isRefund: {
      type: GraphQLBoolean,
      resolve(transaction) {
        return transaction.isRefund;
      },
    },
    uuid: {
      type: GraphQLString,
      resolve(transaction) {
        return transaction.uuid;
      },
    },
    type: {
      type: GraphQLString,
      resolve(transaction) {
        return transaction.type;
      },
    },
    kind: {
      type: GraphQLString,
      resolve(transaction) {
        return transaction.kind;
      },
    },
    amount: {
      type: GraphQLFloat,
      resolve(transaction) {
        return transaction.amount;
      },
    },
    currency: {
      type: GraphQLString,
      resolve(transaction) {
        return transaction.currency;
      },
    },
    hostCurrency: {
      type: GraphQLString,
      resolve(transaction) {
        return transaction.hostCurrency;
      },
    },
    hostCurrencyFxRate: {
      type: GraphQLFloat,
      description:
        'Exchange rate between the currency of the transaction and the currency of the host (transaction.amount * transaction.hostCurrencyFxRate = transaction.amountInHostCurrency)',
      resolve(transaction) {
        return transaction.hostCurrencyFxRate;
      },
    },
    hostFeeInHostCurrency: {
      type: GraphQLFloat,
      description: 'Fee kept by the host in the lowest unit of the currency of the host (ie. in cents)',
      args: {
        fetchHostFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch HOST_FEE transaction for retro-compatiblity.',
        },
      },
      resolve(transaction, args, req) {
        if (args.fetchHostFee && !transaction.hostFeeInHostCurrency) {
          return req.loaders.Transaction.hostFeeAmountForTransaction.load(transaction);
        }
        return transaction.hostFeeInHostCurrency;
      },
    },
    platformFeeInHostCurrency: {
      type: GraphQLFloat,
      description:
        'Fee kept by the Open Collective Platform in the lowest unit of the currency of the host (ie. in cents)',
      resolve(transaction) {
        return transaction.platformFeeInHostCurrency;
      },
    },
    paymentProcessorFeeInHostCurrency: {
      type: GraphQLFloat,
      description: 'Fee kept by the payment processor in the lowest unit of the currency of the host (ie. in cents)',
      args: {
        fetchPaymentProcessorFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch PAYMENT_PROCESSOR_FEE transaction for retro-compatiblity.',
        },
      },
      resolve(transaction, args, req) {
        if (args.fetchPaymentProcessorFee && !transaction.paymentProcessorFeeInHostCurrency) {
          return req.loaders.Transaction.paymentProcessorFeeAmountForTransaction.load(transaction);
        }
        return transaction.paymentProcessorFeeInHostCurrency;
      },
    },
    taxAmount: {
      type: GraphQLFloat,
      description: 'The amount paid in tax (for example VAT) for this transaction',
      args: {
        fetchTax: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch TAX transaction for retro-compatiblity.',
        },
      },
      async resolve(transaction, args, req) {
        let taxAmount = transaction.taxAmount;
        if (args.fetchTax && !taxAmount) {
          taxAmount = await req.loaders.Transaction.taxAmountForTransaction.load(transaction);
        }
        return taxAmount;
      },
    },
    taxInfo: {
      type: GraphQLTaxInfo,
      description: 'If taxAmount is set, this field will contain more info about the tax',
      resolve(transaction, _, req) {
        const tax = transaction.data?.tax;
        if (!tax) {
          return null;
        } else {
          return {
            id: tax.id,
            type: tax.id,
            percentage: Math.round(tax.percentage ?? tax.rate * 100), // Does not support float
            rate: tax.rate ?? round(tax.percentage / 100, 2),
            hasTaxIdNumber: Boolean(tax.idNumber),
            idNumber: () => {
              if (!req.remoteUser) {
                return null;
              }

              const collectiveId = transaction.paymentMethodProviderCollectiveId();
              const canSeeDetails =
                getContextPermission(req, PERMISSION_TYPE.SEE_PAYOUT_METHOD_DETAILS, collectiveId) ||
                (transaction.HostCollectiveId &&
                  req.remoteUser.hasRole([roles.ACCOUNTANT, roles.ADMIN], transaction.HostCollectiveId));
              // We should ideally allow fromCollective too, but we need to look at the transaction direction (CREDIT/DEBIT) to make sure we don't allow the collective admins too in the process

              return canSeeDetails ? tax.idNumber : null;
            },
          };
        }
      },
    },
    netAmountInCollectiveCurrency: {
      type: GraphQLFloat,
      description: 'Amount after fees received by the collective in the lowest unit of its own currency (ie. cents)',
      args: {
        fetchHostFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch HOST_FEE transaction and integrate in calculation for retro-compatiblity.',
        },
        fetchPaymentProcessorFee: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch PAYMENT_PROCESSOR_FEE transaction and integrate in calculation for retro-compatiblity.',
        },
        fetchTax: {
          type: GraphQLBoolean,
          defaultValue: false,
          description: 'Fetch TAX transaction transaction and integrate in calculation for retro-compatiblity.',
        },
      },
      async resolve(transaction, args, req) {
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
          netAmountInCollectiveCurrency = models.Transaction.calculateNetAmountInCollectiveCurrency({
            ...transaction.dataValues,
            hostFeeInHostCurrency,
            paymentProcessorFeeInHostCurrency,
            taxAmount,
          });
        }
        return netAmountInCollectiveCurrency;
      },
    },
    amountInHostCurrency: {
      type: GraphQLFloat,
      async resolve(transaction) {
        return transaction.amountInHostCurrency;
      },
    },
    host: {
      type: UserCollectiveType,
      async resolve(transaction, args, req) {
        if (transaction.HostCollectiveId) {
          return req.loaders.Collective.byId.load(transaction.HostCollectiveId);
        }

        const fromCollective = await req.loaders.Collective.byId.load(transaction.FromCollectiveId);
        if (fromCollective.HostCollectiveId) {
          return req.loaders.Collective.byId.load(fromCollective.HostCollectiveId);
        }

        const collective = await req.loaders.Collective.byId.load(transaction.CollectiveId);
        if (collective.HostCollectiveId) {
          return req.loaders.Collective.byId.load(fromCollective.HostCollectiveId);
        }
      },
    },
    createdByUser: {
      type: UserType,
      async resolve(transaction, args, req) {
        if (!transaction.CreatedByUserId) {
          return;
        }

        const [collective, fromCollective] = await req.loaders.Collective.byId.loadMany([
          transaction.CollectiveId,
          transaction.FromCollectiveId,
        ]);

        // Transactions linked to an order (e.g. taxes) also carry the identity of the order's contributor
        const order = transaction.OrderId
          ? (await req.loaders.Order.byId.load(transaction.OrderId)) ||
            (await models.Order.findByPk(transaction.OrderId, { paranoid: false }))
          : null;
        const [orderFromCollective, orderCollective] = order
          ? await req.loaders.Collective.byId.loadMany([order.FromCollectiveId, order.CollectiveId])
          : [];

        const incognitoProfiles = [fromCollective, collective, orderFromCollective].filter(c => c?.isIncognito);
        if (incognitoProfiles.length > 0) {
          // The identity behind an incognito profile is only visible to its owner and to host admins
          const recipient = order ? orderCollective : fromCollective?.isIncognito ? collective : fromCollective;
          const hostIds = [transaction.HostCollectiveId, recipient?.HostCollectiveId].filter(Boolean);
          const remoteUser = req.remoteUser;
          const canSeeIdentity =
            remoteUser &&
            (incognitoProfiles.every(profile => remoteUser.isAdmin(profile.id)) ||
              hostIds.some(hostId => remoteUser.isAdmin(hostId)));
          if (!canSeeIdentity) {
            return {};
          }
        }

        // Only return the user to people who can see their profile
        const user = await req.loaders.User.byId.load(transaction.CreatedByUserId);
        const userCollective = user?.CollectiveId && (await req.loaders.Collective.byId.load(user.CollectiveId));
        if (userCollective && !(await canSeePrivateAccount(req, userCollective))) {
          return {};
        }

        return user;
      },
    },
    fromCollective: {
      type: CollectiveInterfaceType,
      async resolve(transaction, args, req) {
        return req.loaders.Collective.byId.load(transaction.FromCollectiveId);
      },
    },
    usingGiftCardFromCollective: {
      type: CollectiveInterfaceType,
      async resolve(transaction, args, req) {
        if (transaction && transaction.UsingGiftCardFromCollectiveId) {
          const emitter = await req.loaders.Collective.byId.load(transaction.UsingGiftCardFromCollectiveId);
          return (await canSeePrivateAccount(req, emitter)) ? emitter : null;
        }
        return null;
      },
    },
    collective: {
      type: CollectiveInterfaceType,
      async resolve(transaction, args, req) {
        return req.loaders.Collective.byId.load(transaction.CollectiveId);
      },
    },
    createdAt: {
      type: DateString,
      resolve(transaction) {
        return transaction.createdAt;
      },
    },
    updatedAt: {
      type: DateString,
      resolve(transaction) {
        return transaction.updatedAt;
      },
    },
    paymentMethod: {
      type: PaymentMethodType,
      resolve(transaction, args, req) {
        const paymentMethodId = transaction.PaymentMethodId || get(transaction, 'paymentMethod.id');
        if (!paymentMethodId) {
          return null;
        }
        // TODO: put behind a login check
        return req.loaders.PaymentMethod.byId.load(paymentMethodId);
      },
    },
    invoiceTemplate: {
      type: GraphQLString,
      async resolve(transaction) {
        return transaction.data?.invoiceTemplate;
      },
    },
  };
};
export const TransactionExpenseType = new GraphQLObjectType({
  name: 'Expense',
  description: 'Expense model',
  interfaces: [TransactionInterfaceType],
  fields: () => {
    return {
      ...TransactionFields(),
      description: {
        type: GraphQLString,
        resolve(transaction) {
          // If it's a sequelize model transaction, it means it has the method getExpense
          // otherwise we return transaction.description , if not then return null
          const expense = transaction.getExpense
            ? transaction.getExpense().then(expense => expense && expense.description)
            : null;
          return transaction.description || expense;
        },
      },
    };
  },
});

export const TransactionOrderType = new GraphQLObjectType({
  name: 'Order',
  description: 'Order model',
  interfaces: [TransactionInterfaceType],
  fields: () => {
    return {
      ...TransactionFields(),
      description: {
        type: GraphQLString,
        async resolve(transaction, _, req) {
          if (transaction.description) {
            return transaction.description;
          } else {
            const order = await req.loaders.Order.byId.load(transaction.OrderId);
            return order?.description;
          }
        },
      },
      publicMessage: {
        type: GraphQLString,
        async resolve(transaction, _, req) {
          if (transaction.OrderId) {
            const order = await req.loaders.Order.byId.load(transaction.OrderId);
            return order?.publicMessage;
          }
        },
      },
      order: {
        type: OrderType,
        resolve(transaction, _, req) {
          if (transaction.OrderId) {
            return req.loaders.Order.byId.load(transaction.OrderId);
          }
        },
      },
      subscription: {
        type: SubscriptionType,
        async resolve(transaction, _, req) {
          if (transaction.OrderId) {
            const order = await req.loaders.Order.byId.load(transaction.OrderId);
            if (order?.SubscriptionId) {
              return req.loaders.Subscription.byId.load(order.SubscriptionId);
            }
          }
        },
      },
    };
  },
});
