import type Express from 'express';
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
import { findLast, omit, pick, round, takeRightWhile, toString, uniq } from 'lodash';
import { WhereOptions } from 'sequelize';

import { roles } from '../../../constants';
import ActivityTypes from '../../../constants/activities';
import { Service } from '../../../constants/connected-account';
import expenseStatus from '../../../constants/expense-status';
import ExpenseTypes from '../../../constants/expense-type';
import FEATURE from '../../../constants/feature';
import OAuthScopes from '../../../constants/oauth-scopes';
import { hasFeature } from '../../../lib/allowed-features';
import { floatAmountToCents } from '../../../lib/currency';
import { expenseKycStatus } from '../../../lib/kyc/expenses/kyc-expenses-check';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import SQLQueries from '../../../lib/queries';
import { getHostBlockSecurityChecks } from '../../../lib/security/expense';
import { Activity, UploadedFile } from '../../../models';
import { CommentType } from '../../../models/Comment';
import ExpenseModel, { ExpenseTaxDefinition } from '../../../models/Expense';
import LegalDocument, { LEGAL_DOCUMENT_TYPE, LegalDocumentAttributes } from '../../../models/LegalDocument';
import transferwise from '../../../paymentProviders/transferwise';
import { allowContextPermission, PERMISSION_TYPE } from '../../common/context-permissions';
import * as ExpenseLib from '../../common/expenses';
import { checkScope, isRemoteUserRoot } from '../../common/scope-check';
import { CostTier } from '../../cost/extensions';
import { BadRequest, Unauthorized } from '../../errors';
import { CommentCollection } from '../collection/CommentCollection';
import { GraphQLLegalDocumentCollection } from '../collection/LegalDocumentCollection';
import { GraphQLCurrency } from '../enum';
import { GraphQLExpenseCurrencySource } from '../enum/ExpenseCurrencySource';
import { GraphQLExpenseLockableFields } from '../enum/ExpenseLockableFields';
import GraphQLExpenseStatus from '../enum/ExpenseStatus';
import { GraphQLExpenseType } from '../enum/ExpenseType';
import { GraphQLFeesPayer } from '../enum/FeesPayer';
import { GraphQLLegalDocumentRequestStatus } from '../enum/LegalDocumentRequestStatus';
import { GraphQLLegalDocumentType } from '../enum/LegalDocumentType';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';
import {
  CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
  GraphQLChronologicalOrderInput,
} from '../input/ChronologicalOrderInput';
import { GraphQLAccount } from '../interface/Account';
import { CollectionArgs } from '../interface/Collection';
import { GraphQLFileInfo } from '../interface/FileInfo';

import { GraphQLAccountingCategory } from './AccountingCategory';
import { GraphQLActivity } from './Activity';
import { GraphQLAmount } from './Amount';
import GraphQLExpenseAttachedFile from './ExpenseAttachedFile';
import GraphQLExpenseItem from './ExpenseItem';
import { GraphQLExpenseKYCStatus } from './ExpenseKYCStatus';
import GraphQLExpensePermissions from './ExpensePermissions';
import GraphQLExpenseQuote from './ExpenseQuote';
import { GraphQLExpenseValuesByRole } from './ExpenseValuesByRole';
import { GraphQLHost } from './Host';
import { GraphQLLocation } from './Location';
import { GraphQLPaymentMethod } from './PaymentMethod';
import GraphQLPayoutMethod from './PayoutMethod';
import GraphQLRecurringExpense from './RecurringExpense';
import { GraphQLSecurityCheck } from './SecurityCheck';
import { GraphQLTaxInfo } from './TaxInfo';
import { GraphQLTransactionsImportRow } from './TransactionsImportRow';
import { GraphQLTransferWiseRequiredField } from './TransferWise';
import { canSeeVirtualCardPrivateInfo, GraphQLVirtualCard } from './VirtualCard';

const EXPENSE_DRAFT_PUBLIC_FIELDS = [
  'taxes',
  'invitedByCollectiveId',
  'payee.name',
  'payee.slug',
  'payee.id',
  'payee.organization',
];
const EXPENSE_DRAFT_PRIVATE_FIELDS = [
  'recipientNote',
  'attachedFiles',
  'invoiceFile',
  'payoutMethod.type',
  'payeeLocation',
  'payee.email',
  'payee.legalName',
  'reference',
];
const EXPENSE_DRAFT_ITEMS_PUBLIC_FIELDS = [
  'id',
  'amount',
  'amountV2',
  'currency',
  'expenseCurrencyFxRate',
  'expenseCurrencyFxRateSource',
  'incurredAt',
  'description',
];
const EXPENSE_DRAFT_ITEMS_PRIVATE_FIELDS = ['url'];

const loadHostForExpense = async (expense: ExpenseModel, req: Express.Request) => {
  return expense.HostCollectiveId
    ? req.loaders.Collective.byId.load(expense.HostCollectiveId)
    : req.loaders.Collective.hostByCollectiveId.load(expense.CollectiveId);
};

export const GraphQLExpense: GraphQLObjectType<ExpenseModel, Express.Request> = new GraphQLObjectType<
  ExpenseModel,
  Express.Request
>({
  name: 'Expense',
  description: 'This represents an Expense',
  fields: () => {
    return {
      id: {
        type: new GraphQLNonNull(GraphQLString),
        resolve(expense) {
          if (isEntityMigratedToPublicId(EntityShortIdPrefix.Expense, expense.createdAt)) {
            return expense.publicId;
          } else {
            return idEncode(expense.id, IDENTIFIER_TYPES.EXPENSE);
          }
        },
      },
      publicId: {
        type: new GraphQLNonNull(GraphQLString),
        description: `The resource public id (ie: ${EntityShortIdPrefix.Expense}_xxxxxxxx)`,
      },
      legacyId: {
        type: new GraphQLNonNull(GraphQLInt),
        description: 'Legacy ID as returned by API V1. Avoid relying on this field as it may be removed in the future.',
        deprecationReason: '2026-02-25: use publicId',
        resolve(expense) {
          return expense.id;
        },
      },
      description: {
        type: new GraphQLNonNull(GraphQLString),
        description: 'Title/main description for this expense',
      },
      longDescription: {
        type: GraphQLString,
        description: 'Longer description for this expense',
      },
      reference: {
        type: GraphQLString,
        description: 'User-provided reference number or any other identifier that references the invoice',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseInvoiceInfo(req, expense)) {
            return expense.reference;
          }
        },
      },
      amount: {
        type: new GraphQLNonNull(GraphQLInt),
        description: "Total amount of the expense (sum of the item's amounts).",
        deprecationReason: '2022-02-09: Please use amountV2',
      },
      amountV2: {
        type: GraphQLAmount,
        description: 'Total amount of the expense',
        args: {
          currencySource: {
            type: GraphQLExpenseCurrencySource,
            description: 'Source of the currency to express the amount. Defaults to the expense currency',
            defaultValue: 'EXPENSE',
          },
        },
        async resolve(expense, args, req) {
          let currency = expense.currency;

          // Pick the right currency based on args
          if (args.currencySource === 'ACCOUNT') {
            expense.collective = expense.collective || (await req.loaders.Collective.byId.load(expense.CollectiveId));
            currency = expense.collective?.currency;
          } else if (args.currencySource === 'HOST') {
            const host = await loadHostForExpense(expense, req);
            currency = host?.currency;
          } else if (args.currencySource === 'CREATED_BY_ACCOUNT') {
            expense.User = expense.User || (await req.loaders.User.byId.load(expense.UserId));
            if (expense.User) {
              expense.User.collective =
                expense.User.collective || (await req.loaders.Collective.byId.load(expense.User.CollectiveId));
              currency = expense.User?.collective?.currency || 'USD';
            }
          }

          // Return null if the currency can't be looked up (e.g. asking for the host currency when the collective has no fiscal host)
          if (!currency) {
            return null;
          }

          return ExpenseLib.getExpenseAmountInDifferentCurrency(expense, currency, req);
        },
      },
      taxes: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLTaxInfo))),
        extensions: { cost: { listSize: 5 } },
        description: 'Taxes applied to this expense',
        resolve(expense, _, req) {
          if (!expense.data?.taxes) {
            return [];
          } else {
            return (expense.data.taxes as ExpenseTaxDefinition[]).map(({ type, rate, idNumber }) => ({
              id: type,
              percentage: round(rate * 100, 2),
              type,
              rate,
              hasTaxIdNumber: Boolean(idNumber),
              idNumber: async () => {
                const canSeePayoutDetails = await ExpenseLib.canSeeExpenseInvoiceInfo(req, expense);
                return canSeePayoutDetails ? idNumber : null;
              },
            }));
          }
        },
      },
      accountCurrencyFxRate: {
        type: new GraphQLNonNull(GraphQLFloat),
        description: 'The exchange rate between the expense currency and the account currency',
        deprecationReason: '2022-02-09: Please use amountV2',
        async resolve(expense, args, req) {
          expense.collective = expense.collective || (await req.loaders.Collective.byId.load(expense.CollectiveId));
          if (expense.collective.currency === expense.currency) {
            return 1;
          } else {
            return req.loaders.CurrencyExchangeRate.fxRate.load({
              fromCurrency: expense.currency,
              toCurrency: expense.collective.currency,
            });
          }
        },
      },
      accountingCategory: {
        type: GraphQLAccountingCategory,
        description: 'The accounting category attached to this expense',
        async resolve(expense, _, req) {
          if (expense.AccountingCategoryId) {
            return req.loaders.AccountingCategory.byId.load(expense.AccountingCategoryId);
          }
        },
      },
      balanceAccountingCategory: {
        type: GraphQLAccountingCategory,
        description: 'The balance/clearing accounting category the expense was paid from',
        async resolve(expense, _, req) {
          if (!expense.BalanceAccountingCategoryId) {
            return null;
          }
          const collective = expense.collective || (await req.loaders.Collective.byId.load(expense.CollectiveId));
          if (req.remoteUser?.hasRole([roles.ACCOUNTANT, roles.ADMIN], collective?.HostCollectiveId)) {
            return req.loaders.AccountingCategory.byId.load(expense.BalanceAccountingCategoryId);
          }
          return null;
        },
      },
      valuesByRole: {
        type: GraphQLExpenseValuesByRole,
        description:
          'If available, this field will contain a breakdown of the expense values depending on who edited it',
        resolve: expense => expense, // Fields resolved in GraphQLExpenseValuesByRole
      },
      createdAt: {
        type: new GraphQLNonNull(GraphQLDateTime),
        description: 'The time of creation',
      },
      incurredAt: {
        type: new GraphQLNonNull(GraphQLDateTime),
        description: 'Date of the expense',
      },
      currency: {
        type: new GraphQLNonNull(GraphQLCurrency),
        description: 'Currency that should be used for the payout',
      },
      type: {
        type: new GraphQLNonNull(GraphQLExpenseType),
        description: 'Whether this expense is a receipt or an invoice',
      },
      status: {
        type: new GraphQLNonNull(GraphQLExpenseStatus),
        description: 'The state of the expense (pending, approved, paid, rejected...etc)',
      },
      approvedBy: {
        type: new GraphQLNonNull(new GraphQLList(GraphQLAccount)),
        extensions: { cost: { listSize: 10 } },
        description: 'The accounts who approved this expense',
        async resolve(expense, _, req) {
          const activities: Activity[] = await req.loaders.Expense.activities.load(expense.id);
          const approvalActivitiesSinceLastUnapprovedState = takeRightWhile(
            activities,
            a =>
              ![
                ActivityTypes.COLLECTIVE_EXPENSE_UNAPPROVED,
                ActivityTypes.COLLECTIVE_EXPENSE_RE_APPROVAL_REQUESTED,
                ActivityTypes.COLLECTIVE_EXPENSE_REJECTED,
              ].includes(a.type),
          ).filter(a => a.type === ActivityTypes.COLLECTIVE_EXPENSE_APPROVED);

          const approvingUserIds = uniq(
            approvalActivitiesSinceLastUnapprovedState.map(a => a.UserId).filter(userId => !!userId),
          );
          if (approvingUserIds.length === 0) {
            return [];
          }

          return await req.loaders.Collective.byUserId.loadMany(approvingUserIds);
        },
      },
      paidBy: {
        type: GraphQLAccount,
        description: 'The account who paid this expense',
        async resolve(expense, _, req) {
          if (expense.status !== expenseStatus.PAID) {
            return null;
          }
          const activities: Activity[] = await req.loaders.Expense.activities.load(expense.id);
          const paidActivity = findLast(activities, a => a.type === ActivityTypes.COLLECTIVE_EXPENSE_PAID);

          if (paidActivity?.UserId) {
            return req.loaders.Collective.byUserId.load(paidActivity.UserId);
          }
        },
      },
      paidAt: {
        type: GraphQLDateTime,
        description: 'The date on which the expense was paid',
        resolve(expense) {
          return expense.paidAt || null;
        },
      },
      onHold: {
        type: GraphQLBoolean,
        description: 'Whether this expense is on hold',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseOnHoldFlag(req, expense)) {
            return expense.onHold;
          }
        },
      },
      comments: {
        type: CommentCollection,
        description: 'Returns the list of comments for this expense, or `null` if user is not allowed to see them',
        extensions: { cost: { weight: CostTier.Default } }, // Batched by the pageByExpense loader
        args: {
          ...CollectionArgs,
          orderBy: {
            type: GraphQLChronologicalOrderInput,
            defaultValue: { field: 'createdAt', direction: 'ASC' },
          },
        },
        async resolve(expense, { limit, offset, orderBy: orderByArg }, req) {
          const orderBy = orderByArg ?? { field: 'createdAt', direction: 'ASC' }; // An explicit `null` skips the default
          if (orderBy.field !== 'createdAt') {
            throw new BadRequest('Comments can only be ordered by CREATED_AT');
          } else if (offset < 0 || limit < 0) {
            throw new BadRequest('Offset and limit must be positive');
          }
          if (!(await ExpenseLib.canComment(req, expense))) {
            return null;
          }

          const type = [CommentType.COMMENT];
          if (await ExpenseLib.canUsePrivateNotes(req, expense)) {
            type.push(CommentType.PRIVATE_NOTE);
          }

          return {
            offset,
            limit,
            totalCount: async () => req.loaders.Comment.countByExpenseAndType.load({ ExpenseId: expense.id, type }),
            nodes: async () =>
              req.loaders.Comment.pageByExpense.load({ orderBy, ExpenseId: expense.id, type, limit, offset }),
          };
        },
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccount),
        description: 'The account where the expense was submitted',
        resolve(expense, _, req) {
          return req.loaders.Collective.byId.load(expense.CollectiveId);
        },
      },
      payee: {
        type: new GraphQLNonNull(GraphQLAccount),
        description: 'The account being paid by this expense',
        async resolve(expense, _, req) {
          // Allow users to see account's legal names if they can see expense invoice details. Until it's submitted, the
          // payee of an invitation is its author: the invited payee is in `draft.payee`.
          const isInvitation = ['DRAFT', 'INVITE_DECLINED'].includes(expense.status);
          if (!isInvitation && (await ExpenseLib.canSeeExpenseInvoiceInfo(req, expense))) {
            allowContextPermission(req, PERMISSION_TYPE.SEE_ACCOUNT_PRIVATE_PROFILE_INFO, expense.FromCollectiveId);
          }

          // Expenses are guarded above, but we still add this layer of protection just in case. The people who manage
          // the expense for the account that pays it need to know who the payee is: they get the payee account even
          // when it is private, and the data under this account keeps its own visibility checks.
          const payee = await req.loaders.Collective.byId.load(expense.FromCollectiveId);
          if (payee?.isPrivate && !(await ExpenseLib.isManagedByRemoteUser(req, expense))) {
            await assertCanSeeAccount(req, payee);
          }

          return payee;
        },
      },
      payeeLocation: {
        type: GraphQLLocation,
        description: 'The address of the payee',
        async resolve(expense, _, req) {
          const canSeeLocation = await ExpenseLib.canSeeExpensePayeeLocation(req, expense);
          return !canSeeLocation ? null : { id: `location-expense-${expense.id}`, ...expense.payeeLocation };
        },
      },
      createdByAccount: {
        type: GraphQLAccount,
        description: 'The account who created this expense',
        async resolve(expense, _, req) {
          const user = await req.loaders.User.byId.load(expense.UserId);
          if (user && user.CollectiveId) {
            const collective = await req.loaders.Collective.byId.load(user.CollectiveId);
            if (collective && !collective.isIncognito) {
              return collective;
            }
          }
        },
      },
      host: {
        type: GraphQLHost,
        description: 'The account from where the expense was paid',
        async resolve(expense, _, req) {
          return loadHostForExpense(expense, req);
        },
      },
      payoutMethod: {
        type: GraphQLPayoutMethod,
        description: 'The payout method to use for this expense',
        async resolve(expense, _, req) {
          if (expense.PayoutMethodId) {
            if (await ExpenseLib.canSeeExpensePayoutMethodPrivateDetails(req, expense)) {
              allowContextPermission(req, PERMISSION_TYPE.SEE_PAYOUT_METHOD_DETAILS, expense.PayoutMethodId);
            }

            return req.loaders.PayoutMethod.byId.load(expense.PayoutMethodId);
          }
        },
      },
      paymentMethod: {
        type: GraphQLPaymentMethod,
        resolve(expense, _, req) {
          if (expense.PaymentMethodId) {
            return req.loaders.PaymentMethod.byId.load(expense.PaymentMethodId);
          } else {
            return null;
          }
        },
      },
      virtualCard: {
        type: GraphQLVirtualCard,
        description: 'The virtual card used to pay for this charge',
        async resolve(expense, _, req) {
          if (!expense.VirtualCardId) {
            return null;
          }

          const virtualCard = await req.loaders.VirtualCard.byId.load(expense.VirtualCardId);
          if (!virtualCard || !(await canSeeVirtualCardPrivateInfo(req, virtualCard))) {
            return null;
          }

          return virtualCard;
        },
      },
      attachedFiles: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLExpenseAttachedFile)),
        extensions: { cost: { listSize: 20 } },
        description: '(Optional) files attached to the expense',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseAttachments(req, expense)) {
            return req.loaders.Expense.attachedFiles.load(expense.id);
          }
        },
      },
      invoiceFile: {
        type: GraphQLFileInfo,
        description: '(Optional - applicable to invoice expense only) The invoice file for this expense',
        async resolve(expense, _, req) {
          if (expense.type !== ExpenseTypes.INVOICE) {
            return null;
          }

          if (!(await ExpenseLib.canSeeExpenseAttachments(req, expense))) {
            return null;
          }

          return expense.invoiceFile || (await UploadedFile.findByPk(expense.InvoiceFileId));
        },
      },
      items: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLExpenseItem))),
        extensions: { cost: { listSize: 50 } },
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseAttachments(req, expense)) {
            allowContextPermission(req, PERMISSION_TYPE.SEE_EXPENSE_ATTACHMENTS_URL, expense.id);
          }

          const items = await req.loaders.Expense.items.load(expense.id);
          return items.sort((a, b) => a.order - b.order);
        },
      },
      privateMessage: {
        type: GraphQLString,
        description: 'Additional information about the payment as HTML. Only visible to user and admins.',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseAttachments(req, expense)) {
            return expense.privateMessage;
          }
        },
      },
      invoiceInfo: {
        type: GraphQLString,
        description: 'Information to display on the invoice. Only visible to user and admins.',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseInvoiceInfo(req, expense)) {
            return expense.invoiceInfo;
          }
        },
      },
      feesPayer: {
        type: new GraphQLNonNull(GraphQLFeesPayer),
        description: 'The fees payer for this expense',
      },
      permissions: {
        type: new GraphQLNonNull(GraphQLExpensePermissions),
        description: 'The permissions given to current logged in user for this expense',
        async resolve(expense) {
          return expense; // Individual fields are set by ExpensePermissions's resolvers
        },
      },
      activities: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLActivity))),
        extensions: { cost: { listSize: 100 } },
        description: 'The list of activities (ie. approved, edited, etc) for this expense ordered by date ascending',
        async resolve(expense, _, req) {
          let activities = await req.loaders.Expense.activities.load(expense.id);
          if (!req.remoteUser || !(await ExpenseLib.canSeeExpenseOnHoldFlag(req, expense))) {
            activities = activities.filter(
              activity =>
                ![
                  ActivityTypes.COLLECTIVE_EXPENSE_PUT_ON_HOLD,
                  ActivityTypes.COLLECTIVE_EXPENSE_RELEASED_FROM_HOLD,
                ].includes(activity.type),
            );
          }

          if (!(await ExpenseLib.isHostAdmin(req, expense))) {
            activities = activities.filter(
              activity =>
                ![
                  ActivityTypes.COLLECTIVE_EXPENSE_KYC_PAYOUT_METHOD_CHANGED,
                  ActivityTypes.COLLECTIVE_EXPENSE_KYC_REQUESTED,
                  ActivityTypes.COLLECTIVE_EXPENSE_KYC_VERIFIED,
                  ActivityTypes.COLLECTIVE_EXPENSE_KYC_REVOKED,
                  ActivityTypes.COLLECTIVE_EXPENSE_PAYMENT_ERROR,
                ].includes(activity.type),
            );
          }
          return activities;
        },
      },
      tags: {
        type: new GraphQLNonNull(new GraphQLList(GraphQLString)),
        resolve(expense) {
          return expense.tags || [];
        },
      },
      requiredLegalDocuments: {
        type: new GraphQLList(GraphQLLegalDocumentType),
        description:
          'Returns the list of legal documents required from the payee before the expense can be payed. Must be logged in.',
        async resolve(expense, _, req) {
          if (!(await ExpenseLib.canViewRequiredLegalDocuments(req, expense))) {
            return null;
          } else if (await req.loaders.Expense.taxFormRequiredBeforePayment.load(expense.id)) {
            return [LEGAL_DOCUMENT_TYPE.US_TAX_FORM];
          } else {
            return [];
          }
        },
      },
      legalDocuments: {
        type: GraphQLLegalDocumentCollection,
        description: 'Returns the list of legal documents attached to this expense. Must be logged in as a host admin.',
        args: {
          ...CollectionArgs,
          type: {
            type: new GraphQLList(GraphQLLegalDocumentType),
            description: 'Filter by type of legal document',
          },
          status: {
            type: new GraphQLList(GraphQLLegalDocumentRequestStatus),
            description: 'Filter by status of legal document',
          },
          orderBy: {
            type: new GraphQLNonNull(GraphQLChronologicalOrderInput),
            description: 'The order of results',
            defaultValue: CHRONOLOGICAL_ORDER_INPUT_DEFAULT_VALUE,
          },
        },
        async resolve(expense, args, req) {
          if (!req.remoteUser || !checkScope(req, OAuthScopes.host)) {
            return null;
          }

          const { limit, offset } = args;
          const host = await loadHostForExpense(expense, req);
          if (!host || !req.remoteUser.isAdminOfCollective(host)) {
            return null;
          }

          const accountIds = await SQLQueries.getTaxFormsRequiredForAccounts({
            ignoreReceived: false,
            HostCollectiveId: host.id,
            CollectiveId: expense.FromCollectiveId,
            allTime: true,
          });
          if (!accountIds.size || !accountIds.has(expense.FromCollectiveId)) {
            return { nodes: [], totalCount: 0, limit, offset };
          }

          const where: WhereOptions<LegalDocumentAttributes> = {
            CollectiveId: expense.FromCollectiveId,
          };
          if (args.type) {
            where.documentType = args.type;
          }
          if (args.status) {
            where.requestStatus = args.status;
          }
          return {
            offset,
            limit,
            totalCount: () => LegalDocument.count({ where }),
            nodes: () => LegalDocument.findAll({ where, order: [[args.orderBy.field, args.orderBy.direction]] }),
          };
        },
      },
      draft: {
        type: GraphQLJSON,
        description: 'Drafted field values that were still not persisted',
        async resolve(expense, _, req) {
          if (expense.status === expenseStatus.DRAFT) {
            let draftFields = EXPENSE_DRAFT_PUBLIC_FIELDS;
            let itemsFields = EXPENSE_DRAFT_ITEMS_PUBLIC_FIELDS;
            const canSeeExpenseDraftPrivateDetails = await ExpenseLib.canSeeExpenseDraftPrivateDetails(req, expense);
            if (canSeeExpenseDraftPrivateDetails) {
              draftFields = [...draftFields, ...EXPENSE_DRAFT_PRIVATE_FIELDS];
              itemsFields = [...itemsFields, ...EXPENSE_DRAFT_ITEMS_PRIVATE_FIELDS];
              if (await ExpenseLib.canSeeExpenseDraftPayoutMethod(req, expense)) {
                draftFields.push('payoutMethod');
              }
            }

            const draftData: Record<string, unknown> & { invoiceFile?: { url?: string } } = pick(
              expense.data,
              draftFields,
            );

            // Keep tax IDs consistent with the structured `Expense.taxes` resolver.
            if (Array.isArray(draftData.taxes) && !(await ExpenseLib.canSeeExpenseInvoiceInfo(req, expense))) {
              draftData.taxes = (draftData.taxes as ExpenseTaxDefinition[]).map(tax => {
                if (tax && typeof tax === 'object' && 'idNumber' in tax) {
                  return omit(tax, 'idNumber');
                }
                return tax;
              });
            }
            const items = ((expense.data.items as { url?: string }[]) || []).map(item => pick(item, itemsFields));
            for (const item of items) {
              if (item.url) {
                const uploadedFile = await req.loaders.UploadedFile.byUrl.load(item.url);
                item.url = uploadedFile
                  ? UploadedFile.getProtectedURLFromOpenCollectiveS3Bucket(uploadedFile, {
                      expenseId: expense.id,
                      draftKey: req.remoteUser ? null : expense.data.draftKey,
                    })
                  : item.url;
              }
            }

            if (items.length > 0) {
              draftData.items = items;
            }

            const attachedFiles = (draftData.attachedFiles as { url?: string }[]) || [];
            for (const attachedFile of attachedFiles) {
              if (attachedFile.url) {
                const uploadedFile = await req.loaders.UploadedFile.byUrl.load(attachedFile.url);

                attachedFile.url = uploadedFile
                  ? UploadedFile.getProtectedURLFromOpenCollectiveS3Bucket(uploadedFile, {
                      expenseId: expense.id,
                      draftKey: req.remoteUser ? null : expense.data.draftKey,
                    })
                  : attachedFile.url;
              }
            }

            if (attachedFiles.length > 0) {
              draftData.attachedFiles = attachedFiles;
            }

            if (draftData.invoiceFile) {
              const uploadedFile = await req.loaders.UploadedFile.byUrl.load(draftData.invoiceFile['url']);
              draftData.invoiceFile['url'] = uploadedFile
                ? UploadedFile.getProtectedURLFromOpenCollectiveS3Bucket(uploadedFile, {
                    expenseId: expense.id,
                    draftKey: req.remoteUser ? null : expense.data.draftKey,
                  })
                : draftData.invoiceFile['url'];

              draftData.invoiceFile = pick(draftData.invoiceFile, ['url']);
            }

            return draftData;
          }
        },
      },
      requestedByAccount: {
        type: GraphQLAccount,
        description: 'The account that requested this expense to be submitted',
        async resolve(expense, _, req) {
          if (expense.data?.invitedByCollectiveId) {
            return await req.loaders.Collective.byId.load(expense.data.invitedByCollectiveId as number);
          }
        },
      },
      quote: {
        type: GraphQLExpenseQuote,
        async resolve(expense, _, req) {
          const isScheduledForPayment = expense.status === 'SCHEDULED_FOR_PAYMENT';
          const canSeeQuote = isScheduledForPayment
            ? await ExpenseLib.canUnschedulePayment(req, expense)
            : await ExpenseLib.canPayExpense(req, expense);
          if (canSeeQuote) {
            if (!(await ExpenseLib.canPayExpense(req, expense))) {
              throw new Unauthorized("You don't have permission to pay this expense");
            }
            const quote = isScheduledForPayment ? expense.data?.quote : await ExpenseLib.quoteExpense(expense);
            if (!quote?.paymentOption) {
              return null;
            }

            const sourceAmount = {
              value: floatAmountToCents(quote.paymentOption.sourceAmount),
              currency: quote.paymentOption.sourceCurrency,
            };
            const estimatedDeliveryAt = quote.paymentOption.estimatedDelivery;
            const paymentProcessorFeeAmount = {
              value: floatAmountToCents(quote.paymentOption.fee.total),
              currency: quote.sourceCurrency,
            };
            return { sourceAmount, estimatedDeliveryAt, paymentProcessorFeeAmount, notices: quote.notices || [] };
          }
        },
      },
      validateTransferRequirements: {
        type: new GraphQLList(GraphQLTransferWiseRequiredField),
        extensions: { cost: { listSize: 10 } },
        args: {
          details: {
            type: GraphQLJSON,
            description: 'Details of the transfer',
          },
        },
        async resolve(expense, args, req) {
          const payoutMethod = await req.loaders.PayoutMethod.byId.load(expense.PayoutMethodId);
          if (payoutMethod?.type === 'BANK_ACCOUNT' && (await ExpenseLib.canPayExpense(req, expense))) {
            const collective = await req.loaders.Collective.byId.load(expense.CollectiveId);
            const host = await loadHostForExpense(expense, req);
            if (!host) {
              throw new Error(
                collective.deactivatedAt
                  ? `@${collective.slug} has been archived`
                  : `Host not found for account @${collective.slug}`,
              );
            }

            const connectedAccount = await host.getAccountForPaymentProvider(Service.TRANSFERWISE);
            return await transferwise.validateTransferRequirements(
              connectedAccount!, // Throws when missing
              payoutMethod,
              expense,
              args.details,
            );
          }
        },
      },
      recurringExpense: {
        type: GraphQLRecurringExpense,
        async resolve(expense) {
          return expense.getRecurringExpense();
        },
      },
      securityChecks: {
        type: new GraphQLList(GraphQLSecurityCheck),
        extensions: { cost: { weight: CostTier.Query, listSize: 20 } },
        description: '[Admin only] Security checks for this expense. Only available to expenses under trusted hosts.',
        async resolve(expense, _, req) {
          if (expense.type === ExpenseTypes.CHARGE) {
            return null;
          } else if (await ExpenseLib.canSeeExpenseSecurityChecks(req, expense)) {
            return req.loaders.Expense.securityChecks.load(expense);
          } else if (checkScope(req, OAuthScopes.expenses) && (await ExpenseLib.isHostAdmin(req, expense))) {
            // Block warnings are shown to all host admins, even without access to the other security checks
            const collective = await req.loaders.Collective.byId.load(expense.CollectiveId);
            const checks = await getHostBlockSecurityChecks(
              expense.HostCollectiveId || collective?.HostCollectiveId,
              expense,
            );
            return checks.length ? checks : null;
          }
        },
      },
      draftKey: {
        type: GraphQLString,
        description: '[Host Admin only] Key to access the draft of this expense',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeDraftKey(req, expense)) {
            return expense.data?.draftKey;
          }
        },
      },
      customData: {
        type: GraphQLJSON,
        description: 'Custom data for this expense',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseCustomData(req, expense)) {
            return expense.data?.customData || null;
          }
        },
      },
      merchantId: {
        type: GraphQLString,
        description: 'The merchant ID for this expense',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseCustomData(req, expense)) {
            return (
              toString(
                expense.data?.transactionId ||
                  expense.data?.transfer?.id ||
                  expense.data?.transaction_id ||
                  expense.data?.batchGroup?.id,
              ) || null
            );
          }
        },
      },
      transferReference: {
        type: GraphQLString,
        description: 'The reference text used in the payment transfer',
        async resolve(expense, _, req) {
          if (await ExpenseLib.canSeeExpenseCustomData(req, expense)) {
            return (
              toString(
                // Wise
                expense.data?.transfer?.details?.reference ||
                  // PayPal Payouts
                  expense.data?.payout_item?.note,
              ) || null
            );
          }
        },
      },
      lockedFields: {
        type: new GraphQLList(GraphQLExpenseLockableFields),
        description: 'Fields that cannot be edited on this expense',
        async resolve(expense) {
          return expense.data?.lockedFields || [];
        },
      },
      transactionImportRow: {
        type: GraphQLTransactionsImportRow,
        description:
          '[Host admins only] If the expense associated with a transactions import row, this field will reference it',
        async resolve(expense, _, req: Express.Request) {
          if (await ExpenseLib.canSeeExpenseTransactionImportRow(req, expense)) {
            return req.loaders.TransactionsImportRow.byExpenseId.load(expense.id);
          }
        },
      },
      platformBillingData: {
        type: GraphQLJSON,
        async resolve(expense, _, req) {
          if (isRemoteUserRoot(req)) {
            return expense.data.bill;
          }
        },
      },
      kycStatus: {
        type: GraphQLExpenseKYCStatus,
        async resolve(expense, _, req) {
          if (!req.remoteUser) {
            return null;
          }

          if (expense.status === expenseStatus.DRAFT) {
            return null;
          }

          expense.fromCollective = await req.loaders.Collective.byId.load(expense.FromCollectiveId);

          const host = await loadHostForExpense(expense, req);
          if (!host || !req.remoteUser.isAdminOfCollective(host)) {
            return null;
          }

          if (!(await hasFeature(host, FEATURE.KYC, { loaders: req.loaders }))) {
            return null;
          }

          return expenseKycStatus(expense, { loaders: req.loaders });
        },
      },
    };
  },
});
