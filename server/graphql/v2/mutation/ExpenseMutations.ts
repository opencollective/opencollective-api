import assert from 'assert';

import config from 'config';
import express from 'express';
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
} from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import { groupBy, isNil, omit, pick, size, uniq } from 'lodash';
import type Stripe from 'stripe';
import { v4 as uuid } from 'uuid';

import ActivityTypes from '../../../constants/activities';
import { Service } from '../../../constants/connected-account';
import expenseStatus from '../../../constants/expense-status';
import logger from '../../../lib/logger';
import { assertNotBlockedByHostForRequester } from '../../../lib/moderation/blocked-accounts';
import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import RateLimit from '../../../lib/rate-limit';
import { reportErrorToSentry } from '../../../lib/sentry';
import stripe, { CANCELLABLE_PAYMENT_INTENT_STATUSES, convertToStripeAmount } from '../../../lib/stripe';
import twoFactorAuthLib from '../../../lib/two-factor-authentication/lib';
import models, { sequelize } from '../../../models';
import type Collective from '../../../models/Collective';
import { CommentType } from '../../../models/Comment';
import ExpenseModel, { ExpenseLockableFields } from '../../../models/Expense';
import { isExpensePayableByCard } from '../../../paymentProviders/stripe/platform-billing';
import { checkIsValidBalanceAccountingCategory } from '../../common/balance-accounting-categories';
import { createComment } from '../../common/comment';
import {
  approveExpense,
  assertCanUseAsDraftPayee,
  assertExpenseAccessibleForPrivateCollective,
  canDeleteExpense,
  canEditExpenseAccountingCategory,
  canEditPaidBy,
  canPayExpense,
  canVerifyDraftExpense,
  checkCanCreateExpenseForCollective,
  checkCanReceiveExpense,
  checkExpenseType,
  createExpense,
  declineInvitedExpense,
  DRAFT_EXPENSE_FIELDS,
  editExpense,
  editExpenseDraft,
  getDraftExpenseValues,
  holdExpense,
  isDraftPayee,
  isHostAdmin,
  markAsPaidWithStripe,
  markExpenseAsIncomplete,
  markExpenseAsSpam,
  markExpenseAsUnpaid,
  moveExpenses,
  payExpense,
  prepareAttachedFiles,
  prepareExpenseItemInputs,
  prepareInvoiceFile,
  rejectExpense,
  releaseExpense,
  requestExpenseReApproval,
  scheduleExpenseForPayment,
  sendDraftExpenseInvite,
  submitExpenseDraft,
  unapproveExpense,
  unscheduleExpensePayment,
} from '../../common/expenses';
import { checkRemoteUserCanUseExpenses, enforceScope } from '../../common/scope-check';
import { assertSlugIsAvailable } from '../../common/user';
import { Forbidden, NotFound, RateLimitExceeded, Unauthorized, ValidationFailed } from '../../errors';
import { Loaders } from '../../loaders';
import { GraphQLExpenseLockableFields } from '../enum/ExpenseLockableFields';
import { GraphQLExpenseProcessAction } from '../enum/ExpenseProcessAction';
import { GraphQLFeesPayer } from '../enum/FeesPayer';
import { GraphQLPaymentMethodService } from '../enum/PaymentMethodService';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';
import {
  fetchAccountingCategoryWithReference,
  GraphQLAccountingCategoryReferenceInput,
} from '../input/AccountingCategoryInput';
import { fetchAccountWithReference, GraphQLAccountReferenceInput } from '../input/AccountReferenceInput';
import { GraphQLExpenseCreateInput } from '../input/ExpenseCreateInput';
import { GraphQLExpenseInviteDraftInput } from '../input/ExpenseInviteDraftInput';
import {
  fetchExpenseWithReference,
  getDatabaseIdFromExpenseReference,
  GraphQLExpenseReferenceInput,
} from '../input/ExpenseReferenceInput';
import { GraphQLExpenseUpdateInput } from '../input/ExpenseUpdateInput';
import { GraphQLRecurringExpenseInput } from '../input/RecurringExpenseInput';
import {
  fetchTransactionsImportRowWithReference,
  GraphQLTransactionsImportRowReferenceInput,
} from '../input/TransactionsImportRowReferenceInput';
import { GraphQLExpense } from '../object/Expense';
import GraphQLStripePaymentIntent from '../object/StripePaymentIntent';

const populatePayoutMethodId = async (
  payoutMethod: { id?: string | number | null; legacyId?: number },
  { loaders = null }: { loaders?: Loaders | null } = {},
) => {
  if (isEntityPublicId(payoutMethod?.id as string, EntityShortIdPrefix.PayoutMethod)) {
    const id = await (loaders
      ? loaders.PayoutMethod.idByPublicId.load(payoutMethod.id as string)
      : models.PayoutMethod.findOne({ where: { publicId: payoutMethod.id as string } }).then(
          payoutMethod => payoutMethod?.id,
        ));
    payoutMethod.id = id;
  } else if (payoutMethod?.id) {
    payoutMethod.id = idDecode(payoutMethod.id as string, IDENTIFIER_TYPES.PAYOUT_METHOD);
  } else if (payoutMethod?.legacyId) {
    payoutMethod.id = payoutMethod.legacyId;
  }
};

/** Fields of `ExpenseUpdateInput` that apply to the payee's profile */
const DRAFT_PAYEE_FIELDS = ['payee', 'payoutMethod', 'payeeLocation'] as const;

const expenseMutations: GraphQLFieldConfigMap<void, express.Request> = {
  createExpense: {
    type: new GraphQLNonNull(GraphQLExpense),
    description: 'Submit an expense to a collective. Scope: "expenses".',
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseCreateInput),
        description: 'Expense data',
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Account where the expense will be created',
      },
      recurring: {
        type: GraphQLRecurringExpenseInput,
        description: 'Recurring Expense information',
      },
      transactionsImportRow: {
        type: GraphQLTransactionsImportRowReferenceInput,
        description: 'If the expense was imported, this is the reference to the row',
      },
      balanceAccountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description:
          'Balance/clearing accounting category to record the expense against. Host admins only; defaults to the matched bank account category when created from an import row',
      },
      privateComment: {
        type: GraphQLString,
        description: 'A optional private comment to add to the created expense',
        deprecationReason: '2025-11-03: This field is no longer used',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<ExpenseModel> {
      checkRemoteUserCanUseExpenses(req);

      const fromCollective = await fetchAccountWithReference(args.expense.payee, { throwIfMissing: true });
      const collective = await fetchAccountWithReference(args.account, { loaders: req.loaders, throwIfMissing: true });
      await assertCanSeeAccount(req, collective);
      const host = await collective.getHostCollective({ loaders: req.loaders });
      const accountsFor2FA = [fromCollective, collective, host].filter(Boolean) as Collective[];
      await twoFactorAuthLib.enforceForAccountsUserIsAdminOf(req, accountsFor2FA as Collective[]);

      const payoutMethod = args.expense.payoutMethod;
      await populatePayoutMethodId(payoutMethod, { loaders: req.loaders });

      // Right now this endpoint uses the old mutation by adapting the data for it. Once we get rid
      // of the `createExpense` endpoint in V1, the actual code to create the expense should be moved
      // here and cleaned.
      const expense = await createExpense(req, {
        ...pick(args.expense, [
          'description',
          'longDescription',
          'tags',
          'type',
          'privateMessage',
          'attachedFiles',
          'invoiceFile',
          'invoiceInfo',
          'payeeLocation',
          'currency',
          'items',
          'tax',
          'customData',
          'reference',
        ]),
        payoutMethod,
        collective,
        fromCollective,
        accountingCategory:
          args.expense.accountingCategory &&
          (await fetchAccountingCategoryWithReference(args.expense.accountingCategory, {
            throwIfMissing: true,
            loaders: req.loaders,
          })),
        transactionsImportRow:
          args.transactionsImportRow &&
          (await fetchTransactionsImportRowWithReference(args.transactionsImportRow, {
            throwIfMissing: true,
          })),
        balanceAccountingCategory:
          args.balanceAccountingCategory &&
          (await fetchAccountingCategoryWithReference(args.balanceAccountingCategory, {
            throwIfMissing: true,
            loaders: req.loaders,
          })),
      });

      if (args.recurring) {
        await models.RecurringExpense.createFromExpense(expense, args.recurring.interval, args.recurring.endsAt);
      }

      return expense;
    },
  },
  editExpense: {
    type: new GraphQLNonNull(GraphQLExpense),
    description: 'To update an existing expense',
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseUpdateInput),
        description: 'Expense data',
      },
      isDraftEdit: {
        type: new GraphQLNonNull(GraphQLBoolean),
        defaultValue: false,
        description:
          'When true, a draft is never submitted: its author saves changes to the draft, other users go through the regular edit permissions. The invitee or holder of the draft key cannot change the payee, payout method or payee location this way.',
      },
      draftKey: {
        type: GraphQLString,
        description: 'Expense draft key if invited to submit expense. Scope: "expenses".',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<ExpenseModel> {
      // NOTE(oauth-scope): Ok for non-authenticated users, we only check scope
      enforceScope(req, 'expenses');

      const isExistingAccountReference = (reference: { id?: string | number; legacyId?: number; slug?: string }) =>
        reference?.id || reference?.legacyId || reference?.slug;

      // Support deprecated `attachments` field
      const items = args.expense.items || args.expense.attachments;
      const expense = args.expense;
      const existingExpense = (await fetchExpenseWithReference(expense, {
        loaders: req.loaders,
        throwIfMissing: true,
      }))!;
      await assertExpenseAccessibleForPrivateCollective(req, existingExpense, {
        draftKey: args.draftKey,
        allowPayee: true,
      });
      const requestedPayee =
        isExistingAccountReference(expense.payee) &&
        (await fetchAccountWithReference(expense.payee, { throwIfMissing: false }));
      const originalPayee =
        isExistingAccountReference(existingExpense.data?.payee) &&
        (await fetchAccountWithReference(existingExpense.data.payee, { throwIfMissing: false }));

      const payoutMethod = expense.payoutMethod;
      await populatePayoutMethodId(payoutMethod, { loaders: req.loaders });

      const mapItemPublicIdToId = items?.length
        ? groupBy(
            await Promise.all(
              items
                ?.filter((item: { id?: string }) => isEntityPublicId(item.id, EntityShortIdPrefix.ExpenseItem))
                .map((item: { id?: string }) =>
                  models.ExpenseItem.findOne({ where: { publicId: item.id }, attributes: ['publicId', 'id'] }).then(
                    expenseItem => {
                      if (!expenseItem) {
                        throw new NotFound('Expense item not found');
                      }
                      return { publicId: expenseItem.publicId, id: expenseItem.id };
                    },
                  ),
                ),
            ),
            'publicId',
          )
        : {};

      const itemsWithIds = items?.map((item: { id?: string }) => ({
        ...item,
        id: isEntityPublicId(item.id, EntityShortIdPrefix.ExpenseItem)
          ? mapItemPublicIdToId[item.id][0].id
          : item.id
            ? idDecode(item.id, IDENTIFIER_TYPES.EXPENSE_ITEM)
            : null,
      }));

      let expenseId;
      if (isEntityPublicId(expense.id, EntityShortIdPrefix.Expense)) {
        expenseId = await req.loaders.Expense.idByPublicId.load(expense.id);
      } else {
        expenseId = idDecode(expense.id, IDENTIFIER_TYPES.EXPENSE);
      }

      const attachedFiles =
        expense.attachedFiles &&
        (await Promise.all(
          expense.attachedFiles?.map(async (attachedFile: { id?: string; url: string }) => {
            if (isEntityPublicId(attachedFile.id, EntityShortIdPrefix.ExpenseAttachedFile)) {
              return {
                id: await req.loaders.ExpenseAttachedFile.idByPublicId.load(attachedFile.id),
                url: attachedFile.url,
              };
            } else {
              return {
                id: attachedFile.id && idDecode(attachedFile.id, IDENTIFIER_TYPES.EXPENSE_ATTACHED_FILE),
                url: attachedFile.url,
              };
            }
          }),
        ));

      const expenseData = {
        id: expenseId,
        description: expense.description,
        tags: expense.tags,
        type: expense.type,
        currency: expense.currency,
        payeeLocation: expense.payeeLocation,
        privateMessage: expense.privateMessage,
        invoiceInfo: expense.invoiceInfo,
        customData: expense.customData,
        payoutMethod,
        reference: expense.reference,
        items: itemsWithIds,
        tax: expense.tax,
        attachedFiles: attachedFiles,
        invoiceFile: expense.invoiceFile,
        fromCollective: requestedPayee,
        accountingCategory: isNil(args.expense.accountingCategory)
          ? args.expense.accountingCategory // This will make sure we pass either `null` (to remove the category) or `undefined` (to keep the existing one)
          : await fetchAccountingCategoryWithReference(args.expense.accountingCategory, {
              throwIfMissing: true,
              loaders: req.loaders,
            }),
      };

      const userIsAuthor = req.remoteUser?.id === existingExpense.UserId;
      const userIsOriginalPayee = originalPayee
        ? req.remoteUser?.isAdminOfCollective(originalPayee)
        : !userIsAuthor && (await isDraftPayee(req, existingExpense));
      const isRecurring = Boolean(existingExpense.RecurringExpenseId);
      const isDraft = existingExpense.status === expenseStatus.DRAFT;
      // The author saves changes to the draft when asking for it (`isDraftEdit`), and by default unless they're
      // also the invited payee or it's a recurring draft (they submit it then)
      if (isDraft && userIsAuthor && (args.isDraftEdit || (!userIsOriginalPayee && !isRecurring))) {
        return editExpenseDraft(req, expenseData, args);
      }
      // Draft can be submitted with a draft key, by the invited account/email, or by the author of a recurring draft.
      // `isDraftEdit` never submits a draft.
      else if (
        isDraft &&
        !args.isDraftEdit &&
        (args.draftKey || userIsOriginalPayee || (userIsAuthor && isRecurring))
      ) {
        return submitExpenseDraft(req, expenseData, { args, requestedPayee, originalPayee });
      } else if (
        isDraft &&
        (args.draftKey || userIsOriginalPayee) &&
        DRAFT_PAYEE_FIELDS.some(field => expense[field] !== undefined)
      ) {
        // The regular edit path keeps the author as the payee of the draft: the invitee's payout method or address
        // would end up on the author's profile
        throw new ValidationFailed(
          'Only the author of a draft expense can change its payee, payout method or payee location without submitting it. Use `isDraftEdit: false` to submit it.',
        );
      } else {
        // Regular edit permissions. If the expense is a draft, it stays one.
        return editExpense(req, expenseData);
      }
    },
  },
  moveExpense: {
    type: new GraphQLNonNull(GraphQLExpense),
    description: `Moves an expense from one account within a Collective to another`,
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseReferenceInput),
        description: 'Reference of the expense to move',
      },
      destinationAccount: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Reference of the account to move the expense to',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<ExpenseModel> {
      checkRemoteUserCanUseExpenses(req);

      const expenseId = await getDatabaseIdFromExpenseReference(args.expense);
      const expense = await models.Expense.findByPk(expenseId!, {
        // Need to load the collective/fromCollective because canEditPaidBy checks these
        include: [
          { model: models.Collective, as: 'collective', required: true },
          { model: models.Collective, as: 'fromCollective' },
        ],
      });

      if (!expense) {
        throw new NotFound('Expense not found');

        // Check if user has permissions to move expense and that expense can be moved
      } else if (!(await canEditPaidBy(req, expense))) {
        throw new Unauthorized('You do not have permission to move this expense');
      }

      const destinationAccount = await fetchAccountWithReference(args.destinationAccount, {
        loaders: req.loaders,
        throwIfMissing: true,
      });

      if (expense.collective!.id === destinationAccount.id) {
        throw new Unauthorized('The expense is already on this account');
      }

      const currentAccountParentId = expense.collective!.ParentCollectiveId ?? expense.collective!.id;
      const destinationAccountParentId = destinationAccount.ParentCollectiveId ?? destinationAccount.id;

      // Check that destination account is within the same Collective
      if (currentAccountParentId !== destinationAccountParentId) {
        throw new Unauthorized('You can only move expenses within the same collective');
      }

      // The destination account has to approve the expense
      const resetApproval = expense.status === expenseStatus.INCOMPLETE && !(await isHostAdmin(req, expense));
      const [movedExpense] = await moveExpenses(req, [expense], destinationAccount, { resetApproval });
      return movedExpense;
    },
  },

  updateExpenseBalanceAccountingCategory: {
    type: new GraphQLNonNull(GraphQLExpense),
    description: 'Update the balance/clearing accounting category of an expense. Scope: "expenses".',
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseReferenceInput),
        description: 'Reference to the expense to update',
      },
      accountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'The balance/clearing accounting category to set. Pass null to unset.',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<ExpenseModel> {
      checkRemoteUserCanUseExpenses(req);

      const expense = (await fetchExpenseWithReference(args.expense, { loaders: req.loaders, throwIfMissing: true }))!;
      expense.collective = await req.loaders.Collective.byId.load(expense.CollectiveId);
      if (!(await canEditExpenseAccountingCategory(req, expense, { throw: true }))) {
        throw new Forbidden("You don't have permission to edit the accounting category for this expense");
      }

      const hostId = expense.HostCollectiveId || expense.collective.HostCollectiveId;
      const host = hostId && (await req.loaders.Collective.byId.load(hostId));
      if (!host || !req.remoteUser.isAdmin(host.id)) {
        throw new Forbidden('Only host admins can update the balance accounting category of an expense');
      }

      let accountingCategory = null;
      if (args.accountingCategory) {
        accountingCategory = await fetchAccountingCategoryWithReference(args.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        });
        checkIsValidBalanceAccountingCategory(accountingCategory, host);
      }

      return expense.update({ BalanceAccountingCategoryId: accountingCategory?.id || null });
    },
  },
  deleteExpense: {
    type: new GraphQLNonNull(GraphQLExpense),
    description: `Delete an expense. Only work if the expense is rejected - please check permissions.canDelete. Scope: "expenses".`,
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseReferenceInput),
        description: 'Reference of the expense to delete',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<ExpenseModel> {
      checkRemoteUserCanUseExpenses(req);

      const expenseId = await getDatabaseIdFromExpenseReference(args.expense);
      const expense = await models.Expense.findByPk(expenseId!, {
        // Need to load the collective because canDeleteExpense checks expense.collective.HostCollectiveId
        include: [
          { model: models.Collective, as: 'collective', include: [{ association: 'host' }] },
          { model: models.Collective, as: 'fromCollective' },
        ],
      });

      if (!expense) {
        throw new NotFound('Expense not found');
      } else if (!(await canDeleteExpense(req, expense))) {
        throw new Unauthorized(
          "You don't have permission to delete this expense or it needs to be rejected before being deleted",
        );
      }

      // Check if 2FA is enforced on any of the account remote user is admin of
      const accountsFor2FA = [expense.fromCollective, expense.collective, expense.collective!.host].filter(
        Boolean,
      ) as Collective[];
      await twoFactorAuthLib.enforceForAccountsUserIsAdminOf(req, accountsFor2FA);

      // Load items before deleting: they get soft-deleted in `afterDestroy`, and we want them in the activity
      expense.items = await expense.getItems();

      // Associations are deleted/updated in `afterDestroy`
      await expense.destroy();

      // Keep a trace of who deleted the expense
      await expense.createActivity(ActivityTypes.COLLECTIVE_EXPENSE_DELETED, req.remoteUser).catch(e => {
        logger.error('An error happened when creating the COLLECTIVE_EXPENSE_DELETED activity', e);
        reportErrorToSentry(e, { req });
      });

      return expense;
    },
  },
  processExpense: {
    type: new GraphQLNonNull(GraphQLExpense),
    description: 'Process the expense with the given action. Scope: "expenses".',
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseReferenceInput),
        description: 'Reference of the expense to process',
      },
      draftKey: {
        type: GraphQLString,
        description: 'Expense draft key if its action by invited user without account',
      },
      action: {
        type: new GraphQLNonNull(GraphQLExpenseProcessAction),
        description: 'The action to trigger',
      },
      message: {
        type: GraphQLString,
        description: 'Message to be attached to the action activity.',
      },
      paymentParams: {
        description: 'If action is related to a payment, this object used for the payment parameters',
        type: new GraphQLInputObjectType({
          name: 'ProcessExpensePaymentParams',
          description: 'Parameters for paying an expense',
          fields: () => ({
            paymentProcessorFeeInHostCurrency: {
              type: GraphQLInt,
              description: 'The fee charged by payment processor in host currency',
            },
            totalAmountPaidInHostCurrency: {
              type: GraphQLInt,
              description: 'The total amount paid in host currency',
            },
            shouldRefundPaymentProcessorFee: {
              type: GraphQLBoolean,
              description: 'Whether the payment processor fees should be refunded when triggering MARK_AS_UNPAID',
            },
            markAsUnPaidStatus: {
              type: new GraphQLEnumType({
                name: 'MarkAsUnPaidExpenseStatus',
                values: {
                  [expenseStatus.APPROVED]: { value: expenseStatus.APPROVED },
                  [expenseStatus.INCOMPLETE]: { value: expenseStatus.INCOMPLETE },
                  [expenseStatus.ERROR]: { value: expenseStatus.ERROR },
                },
              }),
              description: 'New expense status when triggering MARK_AS_UNPAID',
              defaultValue: expenseStatus.APPROVED,
            },
            forceManual: {
              type: GraphQLBoolean,
              description: 'Bypass automatic integrations (ie. PayPal, Transferwise) to process the expense manually',
            },
            feesPayer: {
              type: GraphQLFeesPayer,
              description: 'Who is responsible for paying any due fees.',
              defaultValue: 'COLLECTIVE',
            },
            transfer: {
              description: 'Transfer details for fulfilling the expense',
              type: new GraphQLInputObjectType({
                name: 'ProcessExpenseTransferParams',
                fields: () => ({
                  details: {
                    type: new GraphQLInputObjectType({
                      name: 'WiseTransferDetails',
                      fields: () => ({
                        reference: { type: GraphQLString },
                        transferPurpose: { type: GraphQLString },
                        sourceOfFunds: { type: GraphQLString },
                        transferNature: { type: GraphQLString },
                      }),
                    }),
                    description: 'Wise transfer details',
                  },
                }),
              }),
            },
            paymentMethodService: {
              type: GraphQLPaymentMethodService,
              description: 'Payment method using for paying the expense',
            },
            balanceAccountingCategory: {
              type: GraphQLAccountingCategoryReferenceInput,
              description: 'The balance/clearing accounting category the funds were paid from (for manual payments)',
            },
            clearedAt: {
              type: GraphQLDateTime,
              description:
                'Date funds were cleared on the fiscal host bank, Wise, PayPal, Stripe or any other external account holding these funds.',
            },
          }),
        }),
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<ExpenseModel> {
      if (args.action !== 'DECLINE_INVITED_EXPENSE' || !args.draftKey || req.remoteUser) {
        checkRemoteUserCanUseExpenses(req);
      }

      let expense = (await fetchExpenseWithReference(args.expense, { loaders: req.loaders, throwIfMissing: true }))!;
      await assertExpenseAccessibleForPrivateCollective(req, expense, { draftKey: args.draftKey, allowPayee: true });
      expense.collective = await expense.getCollective();
      expense.collective.host = await expense.collective.getHostCollective({ loaders: req.loaders });

      // Enforce 2FA for processing expenses, except for `PAY` action which handles it internally (with rolling limit)
      if (!['PAY', 'SCHEDULE_FOR_PAYMENT'].includes(args.action)) {
        const accountsFor2FA = [expense.collective.host, expense.collective].filter(Boolean) as Collective[];
        await twoFactorAuthLib.enforceForAccountsUserIsAdminOf(req, accountsFor2FA);
      }

      switch (args.action) {
        case 'APPROVE':
          expense = await approveExpense(req, expense);
          break;
        case 'UNAPPROVE':
          expense = await unapproveExpense(req, expense);
          break;
        case 'REQUEST_RE_APPROVAL':
          expense = await requestExpenseReApproval(req, expense);
          break;
        case 'MARK_AS_INCOMPLETE':
          expense = await markExpenseAsIncomplete(req, expense);
          break;
        case 'REJECT':
          expense = await rejectExpense(req, expense);
          break;
        case 'MARK_AS_SPAM':
          expense = await markExpenseAsSpam(req, expense);
          break;
        case 'MARK_AS_UNPAID':
          expense = await markExpenseAsUnpaid(
            req,
            expense.id,
            args.paymentParams?.shouldRefundPaymentProcessorFee || args.paymentParams?.paymentProcessorFee,
            args.paymentParams?.markAsUnPaidStatus,
          );
          break;
        case 'SCHEDULE_FOR_PAYMENT':
          expense = await scheduleExpenseForPayment(req, expense, {
            feesPayer: args.paymentParams?.feesPayer,
            transferDetails: args.paymentParams?.transfer?.details,
          });
          break;
        case 'UNSCHEDULE_PAYMENT':
          expense = await unscheduleExpensePayment(req, expense);
          break;
        case 'PAY':
          expense = await payExpense(req, {
            id: expense.id,
            forceManual: args.paymentParams?.forceManual,
            feesPayer: args.paymentParams?.feesPayer,
            paymentMethodService: args.paymentParams?.paymentMethodService,
            balanceAccountingCategory: args.paymentParams?.balanceAccountingCategory,
            paymentProcessorFeeInHostCurrency: args.paymentParams?.paymentProcessorFeeInHostCurrency,
            totalAmountPaidInHostCurrency: args.paymentParams?.totalAmountPaidInHostCurrency,
            transferDetails: args.paymentParams?.transfer?.details,
            clearedAt: args.paymentParams?.clearedAt,
          });
          break;
        case 'HOLD':
          expense = await holdExpense(req, expense);
          break;
        case 'RELEASE':
          expense = await releaseExpense(req, expense);
          break;
        case 'DECLINE_INVITED_EXPENSE':
          expense = await declineInvitedExpense(req, expense, args.draftKey, args.message);
          break;
        case 'MARK_AS_PAID_WITH_STRIPE':
          expense = await markAsPaidWithStripe(req, expense);
          break;
      }

      if (args.message && args.action !== 'DECLINE_INVITED_EXPENSE') {
        await createComment(
          {
            ExpenseId: expense.id,
            html: args.message,
            type: ['HOLD', 'RELEASE'].includes(args.action) ? CommentType.PRIVATE_NOTE : CommentType.COMMENT,
          },
          req,
          // The expense has already been processed at this point, and each action needs a valid status change
          { skipRateLimits: true },
        );
      }

      return expense;
    },
  },
  draftExpenseAndInviteUser: {
    type: new GraphQLNonNull(GraphQLExpense),
    description: 'Persist an Expense as a draft and invite someone to edit and submit it. Scope: "expenses".',
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseInviteDraftInput),
        description: 'Expense data',
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Account where the expense will be created',
      },
      skipInvite: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: 'Skip sending the invite email',
        defaultValue: false,
      },
      lockedFields: {
        type: new GraphQLList(GraphQLExpenseLockableFields),
        description: 'Fields that the user should not be able to edit when submitting the draft',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<ExpenseModel> {
      checkRemoteUserCanUseExpenses(req);

      const remoteUser = req.remoteUser;
      const expenseData = args.expense;

      if (remoteUser.data?.limits?.draftExpenses !== 'bypass') {
        const rateLimit = new RateLimit(`draft_expense_${remoteUser.id}`, 1, 10, true);
        if (!(await rateLimit.registerCall())) {
          throw new RateLimitExceeded();
        }
      }

      if (size(expenseData.attachedFiles) > 15) {
        throw new ValidationFailed('The number of files that you can attach to an expense is limited to 15');
      }

      let collective = await fetchAccountWithReference(args.account, req);
      if (!collective) {
        throw new ValidationFailed('Collective not found');
      }
      await assertCanSeeAccount(req, collective);

      collective = (await models.Collective.findByPk(collective.id, {
        include: [
          { association: 'host', required: false },
          { association: 'parent', required: false },
        ],
      }))!;

      checkCanReceiveExpense(collective);
      checkCanCreateExpenseForCollective(collective, req);

      const collectiveWithAccounts = (await models.Collective.findByPk(collective.id, {
        include: [
          { association: 'host', required: false },
          { association: 'parent', required: false },
        ],
      }))!;
      const fromCollective = await remoteUser.getCollective({ loaders: req.loaders });
      await checkExpenseType(
        expenseData.type,
        fromCollective,
        collectiveWithAccounts,
        collectiveWithAccounts.parent!,
        collectiveWithAccounts.host!,
        null,
        remoteUser,
        req,
      );

      const draftKey = uuid();
      const currency = expenseData.currency || collective.currency;
      const items = await prepareExpenseItemInputs(req, currency, expenseData.items, {
        expenseType: expenseData.type,
      });
      const attachedFiles = await prepareAttachedFiles(req, expenseData.attachedFiles);
      const invoiceFile = await prepareInvoiceFile(req, expenseData.invoiceFile);

      const assertCanUseAsPayee = (payeeAccount: Collective): Promise<void> =>
        assertCanUseAsDraftPayee(req, payeeAccount, collective, expenseData.type);

      let payee, payeeAccount: Collective | null;
      if (expenseData.payee?.legacyId || expenseData.payee?.id) {
        payeeAccount = await fetchAccountWithReference(
          { legacyId: expenseData.payee?.legacyId || expenseData.payee?.id, id: expenseData.payee?.id },
          { throwIfMissing: true },
        );
        await assertCanUseAsPayee(payeeAccount);
        payee = payeeAccount.minimal;
      } else {
        // An existing account can also be referenced by its slug
        payeeAccount =
          (expenseData.payee?.slug &&
            (await req.loaders.Collective.bySlug.load(expenseData.payee.slug.toLowerCase()))) ||
          null;
        if (payeeAccount) {
          await assertCanUseAsPayee(payeeAccount);
        }
        // Keep the id of the account, its slug can change before the invitation is submitted
        payee = payeeAccount ? payeeAccount.minimal : expenseData.payee;
      }

      if (payee?.email) {
        payee.email = payee.email.toLowerCase();
      }

      // Fail early rather than when the invitee submits the expense
      if (payee?.organization?.slug) {
        await assertSlugIsAvailable(payee.organization.slug);
      }

      const payeeUser = payee?.email ? await models.User.findOne({ where: { email: payee.email } }) : null;
      await assertNotBlockedByHostForRequester(
        collective.HostCollectiveId,
        { user: remoteUser, accounts: [fromCollective, payeeAccount || (await payeeUser?.getCollective())] },
        req,
      );

      const amount = models.Expense.computeTotalAmountForExpense(items, expenseData.tax);

      if (args.lockedFields?.includes(ExpenseLockableFields.AMOUNT)) {
        assert(items.length > 0, new ValidationFailed('You need to provide at least one item to lock the amount'));
        assert(
          items.every(item => item.amount),
          new ValidationFailed('All items must have an amount to lock the total amount'),
        );
        assert(amount > 0, new ValidationFailed('The total amount must be greater than 0'));
      }

      await populatePayoutMethodId(expenseData.payoutMethod, { loaders: req.loaders });
      const draftValues = await getDraftExpenseValues(
        req,
        {
          ...pick(expenseData, ['currency', 'payoutMethod', 'payeeLocation', 'customData']),
          accountingCategory:
            expenseData.accountingCategory &&
            (await fetchAccountingCategoryWithReference(expenseData.accountingCategory, {
              throwIfMissing: true,
              loaders: req.loaders,
            })),
        },
        { collective, expenseType: expenseData.type, payeeAccount },
      );

      const expense = await models.Expense.create({
        ...pick(expenseData, DRAFT_EXPENSE_FIELDS),
        status: expenseStatus.DRAFT,
        CollectiveId: collective.id,
        FromCollectiveId: fromCollective.id,
        lastEditedById: remoteUser.id,
        UserId: remoteUser.id,
        currency: collective.currency,
        ...draftValues.values,
        incurredAt: new Date(),
        amount,
        data: {
          items,
          attachedFiles,
          invoiceFile: invoiceFile
            ? {
                url: invoiceFile.getDataValue('url'),
              }
            : null,
          payee,
          invitedByCollectiveId: fromCollective.id,
          draftKey,
          recipientNote: expenseData.recipientNote,
          ...draftValues.data,
          taxes: expenseData.tax,
          reference: expenseData.reference,
          notify: !args.skipInvite,
          lockedFields: args.lockedFields,
        },
      });

      await sendDraftExpenseInvite(req, expense, collective, draftKey);

      return expense;
    },
  },
  resendDraftExpenseInvite: {
    type: new GraphQLNonNull(GraphQLExpense),
    description: 'To re-send the invitation to complete a draft expense. Scope: "expenses".',
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseReferenceInput),
        description: 'Reference of the expense to process',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<ExpenseModel> {
      // NOTE(oauth-scope): Ok for non-authenticated users, we only check scope
      enforceScope(req, 'expenses');

      const expenseId = await getDatabaseIdFromExpenseReference(args.expense);

      const rateLimit = new RateLimit(`resend_draft_invite_${expenseId}`, 2, 10);
      if (!(await rateLimit.registerCall())) {
        throw new RateLimitExceeded();
      }

      const expense = await models.Expense.findByPk(expenseId!, {
        include: [{ model: models.Collective, as: 'collective' }],
      });
      if (!expense) {
        throw new NotFound('Expense not found');
      } else if (expense.status !== expenseStatus.DRAFT) {
        throw new Unauthorized('Expense was already submitted.');
      } else if (!(await canVerifyDraftExpense(req, expense))) {
        throw new Unauthorized("You don't have the permission resend a draft for this expense.");
      }

      const draftKey = expense.data.draftKey;
      await sendDraftExpenseInvite(req, expense, expense.collective!, draftKey!);

      return expense;
    },
  },
  createExpenseStripePaymentIntent: {
    type: new GraphQLNonNull(GraphQLStripePaymentIntent),
    description: 'Create a Stripe payment intent',
    args: {
      expense: {
        type: new GraphQLNonNull(GraphQLExpenseReferenceInput),
        description: 'Reference of the expense to process',
      },
    },
    async resolve(_: void, args, req: express.Request) {
      checkRemoteUserCanUseExpenses(req);

      const expenseId = await getDatabaseIdFromExpenseReference(args.expense);

      const expense = await models.Expense.findByPk(expenseId!, {
        include: [
          { model: models.Collective, as: 'collective', required: true },
          { model: models.Collective, as: 'fromCollective', required: true },
        ],
      });

      if (!expense) {
        throw new NotFound('Expense not found');
      }

      const payee = expense.fromCollective!;
      const payer = expense.collective!;

      if (!(await canPayExpense(req, expense))) {
        throw new Forbidden("You don't have permission to pay this expense");
      }

      if (!(await isExpensePayableByCard(expense))) {
        throw new Forbidden('Only platform billing and settlement expenses can be paid by card');
      }

      const payeeHostStripeAccount = await payee.getHostStripeAccount();
      if (!payeeHostStripeAccount) {
        throw new Forbidden('Payee not setup to receive Stripe payments');
      }

      const isPlatformHost = payeeHostStripeAccount.username === config.stripe.accountId;
      const stripeRequestOptions = !isPlatformHost ? { stripeAccount: payeeHostStripeAccount.username } : undefined;
      // Stripe calls happen between reads and writes here, and webhooks update the same `data` concurrently:
      // always write from a fresh copy, under the expense row lock that the webhook handlers also take.
      const updateExpenseData = (getData: (data: ExpenseModel['data']) => ExpenseModel['data']) =>
        sequelize.transaction(async transaction => {
          const lockedExpense = await models.Expense.findByPk(expense.id, {
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          await lockedExpense!.update({ data: getData(lockedExpense!.data ?? {}) }, { transaction });
          expense.data = lockedExpense!.data;
        });

      // Archived intents can still be confirmed (e.g. after a decline, or a failure once processing): list them
      // before touching the stored one, so they can be cancelled before a new intent is created.
      const archivedStripePaymentIntentIds = uniq(
        (expense.data?.previousStripePaymentIntents ?? [])
          .filter(pi => pi?.id && !['canceled', 'succeeded'].includes(pi.status))
          .map(pi => pi.id),
      );

      const storedStripePaymentIntent = expense.data?.stripePaymentIntent;
      if (storedStripePaymentIntent?.id) {
        const stripePaymentIntent = await stripe.paymentIntents.retrieve(
          storedStripePaymentIntent.id,
          stripeRequestOptions,
        );

        const matchesExpense =
          stripePaymentIntent.amount === convertToStripeAmount(expense.currency, expense.amount) &&
          stripePaymentIntent.currency?.toLowerCase() === expense.currency.toLowerCase() &&
          !['canceled', 'succeeded'].includes(stripePaymentIntent.status);

        if (matchesExpense) {
          return {
            id: stripePaymentIntent.id,
            paymentIntentClientSecret: stripePaymentIntent.client_secret,
            stripeAccount: payeeHostStripeAccount.username,
            stripeAccountPublishableSecret: payeeHostStripeAccount.data.publishableKey,
          };
        }

        // The stored intent is outdated (e.g. the expense amount changed): cancel it so that only one
        // intent can be confirmed for this expense.
        // Archive the intent as cancelled, so it isn't fetched again on the next call.
        const archivedStripePaymentIntent = CANCELLABLE_PAYMENT_INTENT_STATUSES.includes(stripePaymentIntent.status)
          ? await stripe.paymentIntents.cancel(stripePaymentIntent.id, undefined, stripeRequestOptions)
          : stripePaymentIntent;

        await updateExpenseData(data => ({
          // A webhook may have made another intent current in the meantime: only detach the one we cancelled
          ...(data.stripePaymentIntent?.id === stripePaymentIntent.id ? omit(data, ['stripePaymentIntent']) : data),
          previousStripePaymentIntents: [...(data.previousStripePaymentIntents ?? []), archivedStripePaymentIntent],
        }));
      }

      const refreshedStripePaymentIntents = new Map<string, Stripe.PaymentIntent>();
      for (const archivedStripePaymentIntentId of archivedStripePaymentIntentIds) {
        try {
          const archivedStripePaymentIntent = await stripe.paymentIntents.retrieve(
            archivedStripePaymentIntentId,
            stripeRequestOptions,
          );
          refreshedStripePaymentIntents.set(
            archivedStripePaymentIntentId,
            CANCELLABLE_PAYMENT_INTENT_STATUSES.includes(archivedStripePaymentIntent.status)
              ? await stripe.paymentIntents.cancel(archivedStripePaymentIntentId, undefined, stripeRequestOptions)
              : archivedStripePaymentIntent,
          );
        } catch (e) {
          // Don't block the payment (e.g. intent on a Stripe account the host no longer uses). The webhook
          // still refuses to record a second payment for the expense if this intent ever succeeds.
          logger.warn(
            `Could not cancel archived payment intent ${archivedStripePaymentIntentId}: ${(e as Error).message}`,
          );
          reportErrorToSentry(e as Error, { req, extra: { expenseId: expense.id, archivedStripePaymentIntentId } });
        }
      }

      // Store the up-to-date statuses, so that terminal intents are skipped on the next call
      if (refreshedStripePaymentIntents.size > 0) {
        await updateExpenseData(data => ({
          ...data,
          previousStripePaymentIntents: (data.previousStripePaymentIntents ?? []).map(
            pi => refreshedStripePaymentIntents.get(pi?.id) ?? pi,
          ),
        }));
      }

      let stripeCustomerAccount = await payer.getCustomerStripeAccount(payeeHostStripeAccount.username);
      if (!stripeCustomerAccount) {
        const customer = await stripe.customers.create(
          {
            email: req.remoteUser.email,
            description: `${config.host.website}/${payee.slug}`,
          },
          !isPlatformHost
            ? {
                stripeAccount: payeeHostStripeAccount.username,
              }
            : undefined,
        );

        stripeCustomerAccount = await models.ConnectedAccount.create({
          clientId: payeeHostStripeAccount.username,
          username: customer.id,
          CollectiveId: payer.id,
          service: Service.STRIPE_CUSTOMER,
        });
      }

      try {
        const paymentMethodConfiguration = config.stripe.oneTimePaymentMethodConfiguration;

        const stripePaymentIntent = await stripe.paymentIntents.create(
          {
            /* eslint-disable camelcase */
            payment_method_configuration: paymentMethodConfiguration,
            customer: stripeCustomerAccount.username,
            description: `Expense ${expense.id}: ${expense.description}`,
            amount: convertToStripeAmount(expense.currency, expense.amount),
            currency: expense.currency,
            automatic_payment_methods: { enabled: true },
            setup_future_usage: 'off_session',
            /* eslint-enable camelcase */
            metadata: {
              from: `${config.host.website}/${payer.slug}`,
              to: `${config.host.website}/${payee.slug}`,
              expenseId: expense.id,
            },
          },
          !isPlatformHost
            ? {
                stripeAccount: payeeHostStripeAccount.username,
              }
            : undefined,
        );

        await updateExpenseData(data => {
          // Keep any intent a webhook made current in the meantime in the history, so it can still be resolved
          const current = data.stripePaymentIntent;
          const replacesCurrent = current?.id && current.id !== stripePaymentIntent.id;
          return {
            ...data,
            previousStripePaymentIntents: replacesCurrent
              ? [...(data.previousStripePaymentIntents ?? []), current]
              : data.previousStripePaymentIntents,
            stripePaymentIntent,
          };
        });

        return {
          id: stripePaymentIntent.id,
          paymentIntentClientSecret: stripePaymentIntent.client_secret,
          stripeAccount: payeeHostStripeAccount.username,
          stripeAccountPublishableSecret: payeeHostStripeAccount.data.publishableKey,
        };
      } catch (e) {
        logger.error(e);
        throw new Error('Sorry, but we cannot support this payment method for this particular transaction.');
      }
    },
  },
};

export default expenseMutations;
