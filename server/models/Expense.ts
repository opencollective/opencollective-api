import { TaxType } from '@opencollective/taxes';
import { get, isEmpty, pick, sumBy, uniq } from 'lodash';
import { isMoment, Moment } from 'moment';
import {
  BelongsToGetAssociationMixin,
  BelongsToSetAssociationMixin,
  CreationOptional,
  ForeignKey,
  HasManyGetAssociationsMixin,
  InferAttributes,
  InferCreationAttributes,
  NonAttribute,
} from 'sequelize';
import Stripe from 'stripe';
import validator from 'validator';

import ActivityTypes from '../constants/activities';
import { CollectiveType } from '../constants/collectives';
import { SupportedCurrency } from '../constants/currencies';
import ExpenseStatus from '../constants/expense-status';
import ExpenseType from '../constants/expense-type';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../constants/paymentMethods';
import roles from '../constants/roles';
import { reduceArrayToCurrency } from '../lib/currency';
import logger from '../lib/logger';
import type { UncheckedActivityType } from '../lib/notifications/typed-activity';
import type {
  ExpenseActivityData,
  ExpenseActivityExtraData,
  ExpenseActivityItem,
  ExpenseActivityType,
} from '../lib/notifications/typed-activity-data';
import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import SQLQueries from '../lib/queries';
import { optsSanitizeHtmlForSimplified, sanitizeHTML } from '../lib/sanitize-html';
import { reportErrorToSentry } from '../lib/sentry';
import sequelize, { DataTypes, Op, QueryTypes } from '../lib/sequelize';
import Temporal from '../lib/sequelize-temporal';
import { sanitizeTags, validateTags } from '../lib/tags';
import CustomDataTypes from '../models/DataTypes';
import { Location } from '../types/Location';
import {
  BatchGroup,
  ExpenseDataQuoteV2,
  ExpenseDataQuoteV3,
  QuoteV2PaymentOption,
  QuoteV3PaymentOption,
  RecipientAccount,
  Transfer,
} from '../types/transferwise';

import AccountingCategory from './AccountingCategory';
import Activity from './Activity';
import Collective from './Collective';
import ExpenseAttachedFile from './ExpenseAttachedFile';
import ExpenseItem from './ExpenseItem';
import LegalDocument, { LEGAL_DOCUMENT_TYPE } from './LegalDocument';
import { ModelWithPublicId } from './ModelWithPublicId';
import PaymentMethod from './PaymentMethod';
import PayoutMethod, { PayoutMethodTypes } from './PayoutMethod';
import { Billing } from './PlatformSubscription';
import RecurringExpense from './RecurringExpense';
import Transaction from './Transaction';
import TransactionSettlement from './TransactionSettlement';
import User from './User';
import VirtualCard from './VirtualCard';
import models, { UploadedFile } from '.';

export { ExpenseStatus, ExpenseType };

export type ExpenseDataValuesRoleDetails = {
  accountingCategory?: AccountingCategory['publicInfo'];
};

export type ExpenseDataValuesByRole = {
  hostAdmin?: ExpenseDataValuesRoleDetails;
  collectiveAdmin?: ExpenseDataValuesRoleDetails;
  submitter?: ExpenseDataValuesRoleDetails;
  prediction?: ExpenseDataValuesRoleDetails;
};

export type ExpenseTaxDefinition = {
  id?: TaxType | `${TaxType}`; // deprecated
  type: TaxType | `${TaxType}`;
  rate: number;
  percentage?: number; // deprecated, https://github.com/opencollective/opencollective/issues/5389
  idNumber?: string;
};

export enum ExpenseLockableFields {
  AMOUNT = 'AMOUNT',
  PAYEE = 'PAYEE',
  DESCRIPTION = 'DESCRIPTION',
  TYPE = 'TYPE',
}

class Expense extends ModelWithPublicId<
  EntityShortIdPrefix.Expense,
  InferAttributes<Expense>,
  InferCreationAttributes<Expense>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Expense;
  public static readonly tableName = 'Expenses' as const;

  declare public readonly id: CreationOptional<number>;
  declare public UserId: ForeignKey<User['id']>;
  declare public lastEditedById: ForeignKey<User['id']>;
  declare public HostCollectiveId: number | null;
  declare public FromCollectiveId: number;
  declare public CollectiveId: number;
  declare public PayoutMethodId: ForeignKey<PayoutMethod['id']> | null;
  declare public PaymentMethodId: number | null;
  declare public VirtualCardId: ForeignKey<VirtualCard['id']> | null;
  declare public RecurringExpenseId: ForeignKey<RecurringExpense['id']> | null;
  declare public AccountingCategoryId: ForeignKey<AccountingCategory['id']> | null;
  declare public BalanceAccountingCategoryId: ForeignKey<AccountingCategory['id']> | null;
  declare public InvoiceFileId: UploadedFile['id'] | null;

  declare public payeeLocation: Location | null;
  declare public data:
    | (Record<string, unknown> & {
        batchGroup?: BatchGroup;
        quote?: ExpenseDataQuoteV2 | ExpenseDataQuoteV3;
        paymentOption?: QuoteV2PaymentOption | QuoteV3PaymentOption;
        transfer?: Transfer;
        valuesByRole?: ExpenseDataValuesByRole;
        recipient?: RecipientAccount;
        /** From PayPal Payouts */
        time_processed?: string;
        payee?: {
          id?: number;
          slug?: string;
          name?: string;
          email?: string;
        };
        draftKey?: string;
        taxes?: ExpenseTaxDefinition[];
        lockedFields?: ExpenseLockableFields[];
        payout_item?: {
          note?: string;
          receiver?: string;
          purpose?: string;
        };
        stripePaymentIntent?: Stripe.PaymentIntent;
        previousStripePaymentIntents?: Stripe.PaymentIntent[];
        bill?: Billing;
      })
    | null;

  declare public currency: SupportedCurrency;
  declare public amount: number;
  declare public description: string;
  declare public longDescription: CreationOptional<string | null>;
  declare public privateMessage: CreationOptional<string | null>;
  declare public invoiceInfo: CreationOptional<string | null>;
  declare public legacyPayoutMethod: CreationOptional<'paypal' | 'manual' | 'donation' | 'other'>;

  declare public status: CreationOptional<keyof typeof ExpenseStatus>;
  declare public onHold: CreationOptional<boolean>;
  declare public type: CreationOptional<ExpenseType | null>;
  declare public feesPayer: CreationOptional<'COLLECTIVE' | 'PAYEE'>;
  declare public tags: string[] | null;

  declare public incurredAt: CreationOptional<Date>;
  declare public paidAt: CreationOptional<Date | null>;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date | null>;

  declare public activities?: Activity[];
  declare public Transactions?: Transaction[];
  declare public collective?: Collective;
  declare public fromCollective?: Collective;
  declare public host?: Collective;
  declare public User?: User;
  // @deprecated Some parts of the code rely on this legacy user field, populated by getSubmitterUser
  declare public user?: User;
  declare public PayoutMethod?: PayoutMethod;
  declare public payoutMethod?: PayoutMethod;
  declare public PaymentMethod?: PaymentMethod;
  declare public virtualCard?: VirtualCard;
  declare public items?: ExpenseItem[];
  declare public attachedFiles?: ExpenseAttachedFile[];
  declare public invoiceFile?: NonAttribute<UploadedFile>;
  declare public accountingCategory?: AccountingCategory;
  declare public balanceAccountingCategory?: AccountingCategory;
  declare public reference: string | null;

  // Association getters
  declare getActivities: HasManyGetAssociationsMixin<Activity>;
  declare getCollective: BelongsToGetAssociationMixin<Collective>;
  declare getItems: HasManyGetAssociationsMixin<ExpenseItem>;
  declare getPayoutMethod: BelongsToGetAssociationMixin<PayoutMethod>;
  declare getHost: BelongsToGetAssociationMixin<Collective>;
  declare getPaymentMethod: BelongsToGetAssociationMixin<PaymentMethod>;
  declare getRecurringExpense: BelongsToGetAssociationMixin<RecurringExpense>;
  declare getTransactions: HasManyGetAssociationsMixin<Transaction>;
  declare getVirtualCard: BelongsToGetAssociationMixin<VirtualCard>;
  declare getAccountingCategory: BelongsToGetAssociationMixin<AccountingCategory>;
  declare getFromCollective: BelongsToGetAssociationMixin<Collective>;

  // Association setters
  declare setPaymentMethod: BelongsToSetAssociationMixin<PaymentMethod, number>;

  /**
   * Instance Methods
   */

  /**
   * Create an activity to describe an expense update.
   * @param {string} type: type of the activity, see `constants/activities.js`
   * @param {object} user: the user who triggered the activity. Leave blank for system activities.
   */
  createActivity = async function (
    this: Expense,
    type: ExpenseActivityType,
    user: User | { id: number } | null = null,
    data: (ExpenseActivityExtraData & { ledgerTransaction?: Transaction }) | null = {},
  ) {
    const submittedByUser = await this.getSubmitterUser();
    const submittedByUserCollective = await Collective.findByPk(submittedByUser!.CollectiveId);
    const fromCollective = this.fromCollective || (await Collective.findByPk(this.FromCollectiveId));
    if (!this.collective) {
      this.collective = await this.getCollective();
    }
    const host = await this.collective.getHostCollective(); // may be null
    const payoutMethod = await this.getPayoutMethod();
    // The payout details of a vendor are only for its host, which the account may have left
    const isVendorOfAnotherHost =
      fromCollective!.type === CollectiveType.VENDOR && fromCollective!.ParentCollectiveId !== host?.id;
    const items = (this.items || this.data?.items || (await this.getItems())) as ExpenseActivityItem[];

    let transaction;
    if (data?.ledgerTransaction) {
      transaction = data.ledgerTransaction;
    } else if (this.status === ExpenseStatus.PAID) {
      transaction = await Transaction.findOne({
        where: { type: 'DEBIT', kind: 'EXPENSE', ExpenseId: this.id },
        order: [['id', 'DESC']],
      });
    }

    const protectedUrls: Record<string, string | undefined> = {};
    for (const item of items || []) {
      if (!item.url) {
        continue;
      }

      const uploadedFile = await UploadedFile.getFromURL(item.url);
      if (!uploadedFile) {
        continue;
      }

      protectedUrls[item.url] = UploadedFile.getProtectedURLFromOpenCollectiveS3Bucket(uploadedFile, {
        expenseId: this.id,
        draftKey: data.draftKey,
      });
    }

    // The compiler checks that `data` is the one declared for the type of the activity, see `ExpenseActivityData`
    const activityData: ExpenseActivityData = {
      ...pick(this.data, ['payee', 'bill', 'billPart']),
      ...pick(data, [
        'isManualPayout',
        'error',
        'errorRetrievalFailed',
        'payee',
        'draftKey',
        'inviteUrl',
        'recipientNote',
        'message',
        'event',
        'isSystem',
        'notify',
        'notifyCollective',
        'reference',
        'estimatedDelivery',
        'previousData',
        'newData',
        'taxForm',
        'payoutResponse',
        'payoutItem',
      ]),
      host: get(host, 'minimal'),
      collective: { ...this.collective.minimal, isActive: this.collective.isActive },
      user: submittedByUserCollective!.minimal,
      fromCollective: fromCollective!.minimal,
      // `this.info.grossAmount` relies on `this.items`, which most callers don't load: use the items resolved above
      expense: { ...this.info, grossAmount: Expense.computeTotalAmountForExpense(items || [], []) },
      transaction: transaction?.info,
      amountInHostCurrency: Math.abs(transaction?.info?.amountInHostCurrency),
      payoutMethod: payoutMethod && {
        ...pick(payoutMethod.dataValues, ['id', 'type', 'data']),
        ...(isVendorOfAnotherHost && { data: null }),
      },
      items:
        !isEmpty(items) &&
        items.map(item => ({
          id: item.id,
          incurredAt: item.incurredAt,
          description: item.description,
          amount: item.amount,
          currency: item.currency,
          expenseCurrencyFxRate: item.expenseCurrencyFxRate,
          expenseCurrencyFxRateSource: item.expenseCurrencyFxRateSource,
          url: protectedUrls[item.url] || item.url,
        })),
    };

    // The type is one of many: the compiler does not tie it to its `data`, which is checked above
    return Activity.create({
      type: type as UncheckedActivityType,
      UserId: user?.id,
      CollectiveId: this.collective.id,
      FromCollectiveId: this.FromCollectiveId,
      HostCollectiveId: host?.id,
      ExpenseId: this.id,
      TransactionId: transaction?.id,
      data: activityData,
    });
  };

  getSubmitterUser = async function (this: Expense) {
    if (!this.user) {
      this.user = await User.findByPk(this.UserId);
    }
    return this.user;
  };

  setAndSavePaymentMethodIfMissing = async function (this: Expense) {
    let paymentMethod: PaymentMethod | null | undefined = await this.getPaymentMethod();
    if (!paymentMethod) {
      paymentMethod = await this.fetchPaymentMethod();
      if (paymentMethod) {
        this.setPaymentMethod(paymentMethod);
        await this.save();
      }
    }
    return this;
  };

  fetchPaymentMethod = async function (this: Expense) {
    const collective = this.collective || (await this.getCollective());
    const host = (await this.getHost()) || (await collective.getHostCollective());

    const payoutMethod = this.payoutMethod || (await this.getPayoutMethod());
    if (payoutMethod?.type === PayoutMethodTypes.PAYPAL) {
      return host.findOrCreatePaymentMethod(PAYMENT_METHOD_SERVICE.PAYPAL, PAYMENT_METHOD_TYPE.PAYOUT);
    } else if (payoutMethod?.type === PayoutMethodTypes.BANK_ACCOUNT) {
      return host.findOrCreatePaymentMethod(PAYMENT_METHOD_SERVICE.WISE, PAYMENT_METHOD_TYPE.BANK_TRANSFER);
    } else if (payoutMethod?.type === PayoutMethodTypes.ACCOUNT_BALANCE) {
      return collective.findOrCreatePaymentMethod(
        PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        PAYMENT_METHOD_TYPE.COLLECTIVE,
      );
    }

    const virtualCard = this.virtualCard || (await this.getVirtualCard());
    if (virtualCard) {
      return host.findOrCreatePaymentMethod(PAYMENT_METHOD_SERVICE.STRIPE, PAYMENT_METHOD_TYPE.VIRTUAL_CARD);
    }
  };

  markAsPaid = async function (
    this: Expense,
    {
      user = null,
      isManualPayout = false,
      skipActivity = false,
      paidAt = new Date() as Date,
      activityData = {},
    }: {
      user?: User | null;
      isManualPayout?: boolean;
      skipActivity?: boolean;
      paidAt?: Date;
      activityData?: Record<string, unknown>;
    } = {},
  ) {
    const collective = this.collective || (await this.getCollective());
    const lastEditedById = user?.id || this.lastEditedById;

    await this.update({
      status: ExpenseStatus.PAID,
      lastEditedById,
      HostCollectiveId: collective.HostCollectiveId || (await collective.getHostCollectiveId()),
      paidAt,
      onHold: false,
    });

    // Update transactions settlement
    if (this.type === ExpenseType.SETTLEMENT || this.data?.['isPlatformTipSettlement']) {
      await TransactionSettlement.markExpenseAsSettled(this);
    }

    try {
      await this.createContributorMember();
    } catch (e) {
      // Don't crash if member can't be added as a contributor
      reportErrorToSentry(e as Error);
      logger.error(`Error when trying to add MEMBER in setPaid for expense ${this.id}: ${e}`);
    }

    if (!skipActivity) {
      user = user ?? (await User.findByPk(lastEditedById));
      await this.createActivity(ActivityTypes.COLLECTIVE_EXPENSE_PAID, user, { ...activityData, isManualPayout });
    }
  };

  /**
   * Register the payee as a `CONTRIBUTOR` member if it's a USER
   */
  createContributorMember = async function (this: Expense) {
    // This will return `null` if the payee is not a user
    const fromUser = await User.findOne({ where: { CollectiveId: this.FromCollectiveId } });
    if (!fromUser) {
      return null;
    }

    const collective = this.collective || (await this.getCollective());
    await collective.addUserWithRole(fromUser, roles.CONTRIBUTOR).catch(e => {
      // Ignore if member already exists
      if (e.name === 'SequelizeUniqueConstraintError') {
        logger.debug('User ', fromUser.id, 'is already a contributor');
      }
    });
  };

  setProcessing = function (this: Expense, lastEditedById: number) {
    this.status = ExpenseStatus.PROCESSING;
    this.lastEditedById = lastEditedById;
    return this.save();
  };

  setError = function (this: Expense, lastEditedById: number) {
    this.status = ExpenseStatus.ERROR;
    this.lastEditedById = lastEditedById;
    return this.save();
  };

  verify = async function (this: Expense, remoteUser: User) {
    if (this.status !== ExpenseStatus.UNVERIFIED) {
      throw new Error(`Expense needs to be UNVERIFIED in order to be verified.`);
    }

    await this.update({ status: ExpenseStatus.PENDING });

    // Technically the expense was already created, but it was a draft. It truly becomes visible
    // for everyone (especially admins) at this point, so it's the right time to trigger `COLLECTIVE_EXPENSE_CREATED`
    await this.createActivity(ActivityTypes.COLLECTIVE_EXPENSE_CREATED, remoteUser).catch(e => {
      logger.error('An error happened when creating the COLLECTIVE_EXPENSE_CREATED activity', e);
      reportErrorToSentry(e);
    });

    // In case the expense is subject to tax forms
    try {
      const collective = this.collective || (await this.getCollective());
      const host = (await this.getHost()) || (await collective.getHostCollective());
      const fromCollective = this.fromCollective || (await Collective.findByPk(this.FromCollectiveId));
      await this.updateTaxFormStatus(host, fromCollective, remoteUser);
    } catch (e) {
      reportErrorToSentry(e as Error);
      logger.error('An error happened when updating the tax form status', e);
    }
  };

  /**
   * A function that checks an updates the expense status. Must run whenever creating a new expense,
   * when the amount/payout method change, or when an invited expense goes to pending.
   *
   * @returns the LegalDocument, or null if none required
   */
  updateTaxFormStatus = async function (
    this: Expense,
    host: Collective | null,
    payee: Collective,
    user: User,
    { UserTokenId = null }: { UserTokenId?: number | null } = {},
  ) {
    if (!host) {
      return null;
    }

    // Check if host is connected to the tax form system
    const requiredLegalDocument = await host.getRequiredLegalDocuments({ type: LEGAL_DOCUMENT_TYPE.US_TAX_FORM });
    if (!requiredLegalDocument) {
      return null;
    }

    // Check if tax form is required for expense
    const taxFormRequiredForExpenseIds = await SQLQueries.getTaxFormsRequiredForExpenses([this.id]);
    if (!taxFormRequiredForExpenseIds.has(this.id)) {
      return null;
    }

    // Check if tax form request already exists or create a new one
    return LegalDocument.createTaxFormRequestToCollectiveIfNone(payee, user, {
      UserTokenId,
      ExpenseId: this.id,
      HostCollectiveId: host.id,
    });
  };

  /**
   * Returns the PayoutMethod.type based on the legacy `payoutMethod`
   */
  getPayoutMethodTypeFromLegacy = function (this: Expense) {
    return Expense.getPayoutMethodTypeFromLegacy(this.legacyPayoutMethod);
  };

  // Getters

  get info(): NonAttribute<
    Partial<Expense> & {
      category: string;
      taxes: ExpenseTaxDefinition[];
      grossAmount: number;
    }
  > {
    const taxes = get(this.data, 'taxes', []) as ExpenseTaxDefinition[];
    return {
      type: this.type,
      id: this.id,
      publicId: this.publicId,
      UserId: this.UserId,
      CollectiveId: this.CollectiveId,
      FromCollectiveId: this.FromCollectiveId,
      HostCollectiveId: this.HostCollectiveId,
      AccountingCategoryId: this.AccountingCategoryId,
      currency: this.currency,
      amount: this.amount,
      description: this.description,
      /** @deprecated - now using `tags` */
      category: this.tags?.[1],
      tags: this.tags,
      legacyPayoutMethod: this.legacyPayoutMethod,
      privateMessage: this.privateMessage,
      lastEditedById: this.lastEditedById,
      status: this.status,
      incurredAt: this.incurredAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      taxes,
      grossAmount: Expense.computeTotalAmountForExpense(this.items, []), // Compute without tax
    };
  }

  // Static methods

  /**
   * Creates silent system `COLLECTIVE_EXPENSE_UPDATED` activities for a page of expenses in one insert,
   * for the tax-form and payout-method fan-out (see opencollective/opencollective#8702). Rows carry the same
   * columns and summary data as `createActivity`, without its per-expense lookups (items, files, transaction,
   * payout method).
   */
  static createSystemUpdatedActivities = async (
    expenses: Expense[],
    user: User | { id: number } | null,
    getData: (expense: Expense) => Record<string, unknown>,
  ): Promise<void> => {
    if (!expenses.length) {
      return;
    }

    const submitters = await User.findAll({
      where: { id: uniq(expenses.map(expense => expense.UserId)) },
      attributes: ['id', 'CollectiveId'],
    });
    const submitterCollectiveIds = new Map(submitters.map(submitter => [submitter.id, submitter.CollectiveId]));
    const collectiveIds = [
      ...expenses.flatMap(expense => [expense.CollectiveId, expense.FromCollectiveId]),
      ...submitters.map(submitter => submitter.CollectiveId),
    ];
    const collectives = await Collective.findAll({ where: { id: uniq(collectiveIds) } });
    const collectivesById = new Map<number | null | undefined, Collective>(
      collectives.map(collective => [collective.id, collective]),
    );

    // Same host as `createActivity`: the expense collective's host while the collective is active
    const getHostId = (collective?: Collective): number | null =>
      (collective?.isActive && collective.HostCollectiveId) || null;
    const missingHostIds = uniq(expenses.map(expense => getHostId(collectivesById.get(expense.CollectiveId)))).filter(
      (hostId): hostId is number => Boolean(hostId && !collectivesById.has(hostId)),
    );
    if (missingHostIds.length) {
      const hosts = await Collective.findAll({ where: { id: missingHostIds } });
      hosts.forEach(host => collectivesById.set(host.id, host));
    }

    await Activity.bulkCreate(
      expenses.map(expense => {
        const collective = collectivesById.get(expense.CollectiveId);
        const host = collectivesById.get(getHostId(collective));
        return {
          type: ActivityTypes.COLLECTIVE_EXPENSE_UPDATED,
          UserId: user?.id,
          CollectiveId: expense.CollectiveId,
          FromCollectiveId: expense.FromCollectiveId,
          HostCollectiveId: host?.id,
          ExpenseId: expense.id,
          data: {
            ...pick(expense.data, ['payee', 'bill']),
            ...getData(expense),
            isSystem: true,
            notify: false,
            host: host?.minimal,
            collective: collective && { ...collective.minimal, isActive: collective.isActive },
            user: collectivesById.get(submitterCollectiveIds.get(expense.UserId))?.minimal,
            fromCollective: collectivesById.get(expense.FromCollectiveId)?.minimal,
            expense: expense.info,
          },
        };
      }),
    );
  };

  /**
   * Get the total amount of all expenses filed by the given UserId
   * Converts the amount to baseCurrency if needed
   * @return amount in base currency (int)
   * @param {*} userId
   * @param {*} baseCurrency
   * @param {*} since
   * @param {*} until
   */
  static getTotalExpensesFromUserIdInBaseCurrency = async function (
    userId: number,
    baseCurrency: SupportedCurrency,
    since: Date,
    until = new Date(),
  ) {
    const userExpenses = await Expense.findAll({
      attributes: ['currency', 'amount', 'status', 'updatedAt'],
      where: {
        UserId: userId,
        createdAt: {
          [Op.between]: [since, until], // between means since >= x <= until
        },
      },
    });
    const arr = [];
    for (const expense of userExpenses) {
      const entry: { currency: SupportedCurrency; amount: number; date?: Date } = {
        currency: expense.currency,
        amount: expense.amount,
      };
      if (expense.status === ExpenseStatus.PAID) {
        entry.date = expense.updatedAt;
      }

      if (expense.status !== ExpenseStatus.REJECTED) {
        arr.push(entry);
      }
    }
    return reduceArrayToCurrency(arr, baseCurrency);
  };

  /**
   * Returns the legacy `payoutMethod` based on the new `PayoutMethod` type
   */
  static getLegacyPayoutMethodTypeFromPayoutMethod = function (payoutMethod: PayoutMethod | null): 'paypal' | 'other' {
    if (payoutMethod && payoutMethod.type === PayoutMethodTypes.PAYPAL) {
      return 'paypal';
    } else {
      return 'other';
    }
  };

  /**
   * Returns the PayoutMethod.type based on the legacy `payoutMethod`
   */
  static getPayoutMethodTypeFromLegacy = function (legacyPayoutMethod: string): PayoutMethodTypes {
    return legacyPayoutMethod === 'paypal' ? PayoutMethodTypes.PAYPAL : PayoutMethodTypes.OTHER;
  };

  // TODO: can be deprecated and replaced by getCollectiveExpensesTags
  static getMostPopularExpenseTagsForCollective = async function (collectiveId: number, limit = 100) {
    return sequelize.query(
      `
      SELECT UNNEST(tags) AS id, UNNEST(tags) AS tag, COUNT(id)
      FROM "Expenses"
      WHERE "CollectiveId" = $collectiveId
      AND "deletedAt" IS NULL
      AND "status" NOT IN ('SPAM', 'DRAFT', 'UNVERIFIED')
      GROUP BY UNNEST(tags)
      ORDER BY count DESC
      LIMIT $limit
    `,
      {
        type: QueryTypes.SELECT,
        bind: { collectiveId, limit },
      },
    );
  };

  static getCollectiveExpensesTags = async function (
    collective: Collective,
    {
      dateFrom = null,
      dateTo = null,
      limit = 100,
      includeChildren = false,
    }: {
      dateFrom?: Moment | Date | null;
      dateTo?: Moment | Date | null;
      limit?: number;
      includeChildren?: boolean;
    } = {},
  ): Promise<Array<{ label: string; count: number; amount: number; currency: SupportedCurrency }>> {
    const noTag = 'no tag';
    const collectiveIds = [collective.id];
    if (includeChildren) {
      const collectiveChildrenIds = await collective
        .getChildren({ attributes: ['id'] })
        .then((children: Collective[]) => children.map(child => child.id));
      collectiveIds.push(...collectiveChildrenIds);
    }

    const wheres = [
      {
        CollectiveId: { [Op.in]: collectiveIds },
        FromCollectiveId: { [Op.notIn]: collectiveIds },
        type: 'DEBIT',
        kind: 'EXPENSE', // net=false don't include related PAYMENT_PROCESSOR_FEE
        RefundTransactionId: null,
      },
    ];
    if (dateFrom) {
      wheres.push(
        sequelize.where(
          sequelize.literal(`COALESCE("Transaction"."clearedAt", "Transaction"."createdAt")`),
          Op.gte,
          isMoment(dateFrom) ? dateFrom.toDate() : dateFrom,
        ) as unknown as (typeof wheres)[number],
      );
    }
    if (dateTo) {
      wheres.push(
        sequelize.where(
          sequelize.literal(`COALESCE("Transaction"."clearedAt", "Transaction"."createdAt")`),
          Op.lte,
          isMoment(dateTo) ? dateTo.toDate() : dateTo,
        ) as unknown as (typeof wheres)[number],
      );
    }

    return (await models.Transaction.findAll({
      where: { [Op.and]: wheres },
      attributes: [
        [
          sequelize.fn('TRIM', sequelize.fn('UNNEST', sequelize.literal(`COALESCE("Expense".tags, '{"${noTag}"}')`))),
          'label',
        ],
        [sequelize.fn('COUNT', sequelize.literal('DISTINCT "Expense".id')), 'count'],
        [sequelize.fn('ABS', sequelize.fn('SUM', sequelize.literal('"Transaction".amount'))), 'amount'],
        [sequelize.literal('"Transaction".currency'), 'currency'],
      ],
      include: [
        {
          model: models.Expense,
          required: true,
          where: { status: 'PAID' },
          attributes: [],
        },
      ],
      group: ['label', '"Transaction".currency'],
      order: [[sequelize.literal('ABS(SUM("Transaction".amount))'), 'DESC']],
      limit: limit,
      raw: true,
    })) as unknown as Array<{ label: string; count: number; amount: number; currency: SupportedCurrency }>;
  };

  static getCollectiveExpensesTagsTimeSeries = async function (
    collective: Collective,
    timeUnit: string,
    {
      dateFrom = null,
      dateTo = null,
      includeChildren = false,
    }: { dateFrom?: Moment | Date | null; dateTo?: Moment | Date | null; includeChildren?: boolean } = {},
  ) {
    const noTag = 'no tag';
    const collectiveIds = [collective.id];
    if (includeChildren) {
      const collectiveChildrenIds = await collective
        .getChildren({ attributes: ['id'] })
        .then((children: Collective[]) => children.map(child => child.id));
      collectiveIds.push(...collectiveChildrenIds);
    }

    const wheres = [
      {
        CollectiveId: { [Op.in]: collectiveIds },
        FromCollectiveId: { [Op.notIn]: collectiveIds },
        type: 'DEBIT',
        kind: 'EXPENSE', // net=false don't include related PAYMENT_PROCESSOR_FEE
        RefundTransactionId: null,
      },
    ];
    if (dateFrom) {
      wheres.push(
        sequelize.where(
          sequelize.literal(`COALESCE("Transaction"."clearedAt", "Transaction"."createdAt")`),
          Op.gte,
          isMoment(dateFrom) ? dateFrom.toDate() : dateFrom,
        ) as unknown as (typeof wheres)[number],
      );
    }
    if (dateTo) {
      wheres.push(
        sequelize.where(
          sequelize.literal(`COALESCE("Transaction"."clearedAt", "Transaction"."createdAt")`),
          Op.lte,
          isMoment(dateTo) ? dateTo.toDate() : dateTo,
        ) as unknown as (typeof wheres)[number],
      );
    }

    return (await models.Transaction.findAll({
      where: { [Op.and]: wheres },
      attributes: [
        [
          sequelize.fn(
            'DATE_TRUNC',
            timeUnit,
            sequelize.literal(`COALESCE("Transaction"."clearedAt", "Transaction"."createdAt")`),
          ),
          'date',
        ],
        [
          sequelize.fn('TRIM', sequelize.fn('UNNEST', sequelize.literal(`COALESCE("Expense".tags, '{"${noTag}"}')`))),
          'label',
        ],
        [sequelize.fn('COUNT', sequelize.literal('DISTINCT "Expense".id')), 'count'],
        [sequelize.fn('ABS', sequelize.fn('SUM', sequelize.literal('"Transaction".amount'))), 'amount'],
        [sequelize.literal('"Transaction".currency'), 'currency'],
      ],
      include: [
        {
          model: models.Expense,
          required: true,
          where: { status: 'PAID' },
          attributes: [],
        },
      ],
      group: ['date', 'label', '"Transaction".currency'],
      order: [
        ['date', 'DESC'],
        [sequelize.fn('ABS', sequelize.fn('SUM', sequelize.literal('"Transaction".amount'))), 'DESC'],
      ],
      raw: true,
    })) as unknown as Array<{ date: Date; label: string; count: number; amount: number; currency: SupportedCurrency }>;
  };

  static findPendingCardCharges = async function ({ where = {}, include = [] } = {}) {
    const expenses = await Expense.findAll({
      where: {
        ...where,
        type: ExpenseType.CHARGE,
        status: 'PAID',
        '$items.url$': { [Op.eq]: null },
      },
      include: [
        ...include,
        { model: ExpenseItem, as: 'items', required: true },
        { model: Transaction, as: 'Transactions' },
      ],
    });

    return expenses.filter(expense => expense?.Transactions?.some(t => t.isRefund) === false);
  };

  static verifyUserExpenses = async function (user: User) {
    const expenses = await Expense.findAll({
      where: {
        UserId: user.id,
        status: ExpenseStatus.UNVERIFIED,
      },
    });

    return Promise.all(expenses.map(expense => expense.verify(user)));
  };

  static computeTotalAmountForExpense = (items: Partial<ExpenseItem>[], taxes: ExpenseTaxDefinition[]): number => {
    return Math.round(
      sumBy(items, item => {
        const amountInCents = Math.round(item.amount * (item.expenseCurrencyFxRate || 1));
        const totalTaxes = sumBy(taxes, tax => amountInCents * tax.rate);
        return amountInCents + totalTaxes;
      }),
    );
  };
}

Expense.init(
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

    UserId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: false,
    },

    HostCollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      allowNull: true,
    },

    FromCollectiveId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Collectives' },
      onDelete: 'SET NULL', // Collective deletion will fail if it has expenses
      onUpdate: 'CASCADE',
      allowNull: false,
    },

    payeeLocation: {
      type: DataTypes.JSONB,
      allowNull: true,
      validate: {
        isValidLocation(value: Location | null) {
          if (!value) {
            return true;
          }

          // Validate keys
          const validKeys = ['address', 'country', 'name', 'lat', 'long', 'structured'];
          Object.keys(value).forEach(key => {
            if (!validKeys.includes(key)) {
              throw new Error(`Invalid location key: ${key}`);
            }
          });

          // Validate values
          if (value.country && !validator.isISO31661Alpha2(value.country)) {
            throw new Error('Invalid Country ISO');
          }
        },
      },
    },

    data: DataTypes.JSONB,

    AccountingCategoryId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'AccountingCategories' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    BalanceAccountingCategoryId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'AccountingCategories' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    CollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: false,
    },

    InvoiceFileId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'UploadedFiles',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    currency: CustomDataTypes(DataTypes).currency,

    amount: {
      type: DataTypes.INTEGER,
      validate: { min: 1 },
      allowNull: false,
    },

    description: {
      type: DataTypes.STRING,
      allowNull: false,
      set(description: string) {
        this.setDataValue('description', description.replace(/\s+/g, ' ').trim());
      },
    },

    longDescription: {
      type: DataTypes.TEXT,
      set(value: string) {
        if (value) {
          const cleanHtml = sanitizeHTML(value, optsSanitizeHtmlForSimplified).trim();
          this.setDataValue('longDescription', cleanHtml || null);
        } else {
          this.setDataValue('longDescription', null);
        }
      },
    },

    /**
     * @deprecated Now using PaymentMethodId. The reason why this hadn't been removed yet
     * is because we'd need to migrate the legacy `donation` payout types that exist in the
     * DB and that `PayoutMethod` has no equivalent for.
     */
    legacyPayoutMethod: {
      type: DataTypes.STRING,
      validate: {
        isIn: {
          // donation is deprecated but we keep it in the model because of existing entries
          args: [['paypal', 'manual', 'donation', 'other']],
          msg: 'Must be paypal or other. Deprecated: donation and manual.',
        },
      },
      allowNull: false,
      defaultValue: 'manual',
    },

    PayoutMethodId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'PayoutMethods' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    PaymentMethodId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'PaymentMethods' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    VirtualCardId: {
      type: DataTypes.STRING,
      references: { key: 'id', model: 'VirtualCards' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    privateMessage: {
      type: DataTypes.TEXT,
      set(value: string | null) {
        if (value) {
          const cleanHtml = sanitizeHTML(value, optsSanitizeHtmlForSimplified).trim();
          this.setDataValue('privateMessage', cleanHtml || null);
        } else {
          this.setDataValue('privateMessage', null);
        }
      },
    },

    invoiceInfo: DataTypes.TEXT,

    lastEditedById: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: false,
    },

    status: {
      type: DataTypes.STRING,
      defaultValue: ExpenseStatus.PENDING,
      allowNull: false,
      validate: {
        isIn: {
          args: [Object.keys(ExpenseStatus)],
          msg: `Must be in ${Object.keys(ExpenseStatus)}`,
        },
      },
    },

    type: {
      type: DataTypes.ENUM(...Object.keys(ExpenseType)),
      defaultValue: ExpenseType.UNCLASSIFIED,
    },

    feesPayer: {
      type: DataTypes.ENUM('COLLECTIVE', 'PAYEE'),
      defaultValue: 'COLLECTIVE',
      allowNull: false,
    },

    incurredAt: {
      type: DataTypes.DATE,
      allowNull: false,
    },

    createdAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
      allowNull: false,
    },

    updatedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
      allowNull: false,
    },

    paidAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },

    deletedAt: {
      type: DataTypes.DATE,
    },

    tags: {
      type: DataTypes.ARRAY(DataTypes.STRING),
      set(tags: string[] | null) {
        this.setDataValue('tags', sanitizeTags(tags));
      },
      validate: { validateTags },
    },

    RecurringExpenseId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'RecurringExpenses' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    onHold: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
      allowNull: false,
    },

    reference: {
      type: DataTypes.STRING,
      set(reference: string | null) {
        this.setDataValue('reference', reference?.trim() || null);
      },
    },
  },
  {
    sequelize,
    paranoid: true,
    tableName: 'Expenses',
    hooks: {
      async afterDestroy(expense: Expense, options) {
        // Not considering ExpensesAttachedFiles because they don't support soft delete (they should)
        const promises = [
          ExpenseItem.destroy({ where: { ExpenseId: expense.id }, transaction: options.transaction }),
          models.Comment.destroy({ where: { ExpenseId: expense.id }, transaction: options.transaction }),
          models.TransactionsImportRow.update(
            { ExpenseId: null, status: 'PENDING' },
            { where: { ExpenseId: expense.id }, transaction: options.transaction },
          ),
        ];

        if (expense.RecurringExpenseId) {
          promises.push(
            RecurringExpense.destroy({ where: { id: expense.RecurringExpenseId }, transaction: options.transaction }),
          );
        }
        if (expense.InvoiceFileId) {
          promises.push(
            UploadedFile.destroy({ where: { id: expense.InvoiceFileId }, transaction: options.transaction }),
          );
        }

        await Promise.all(promises);
      },
    },
  },
);

Temporal(Expense, sequelize);

export default Expense;
