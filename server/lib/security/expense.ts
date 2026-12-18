import type { Request } from 'express';
import {
  capitalize,
  compact,
  filter,
  find,
  first,
  flatten,
  forIn,
  groupBy,
  isEqual,
  isNil,
  keyBy,
  mapValues,
  max,
  startCase,
  uniq,
  uniqBy,
} from 'lodash';
import moment from 'moment';
import { QueryTypes } from 'sequelize';

import { CollectiveType } from '../../constants/collectives';
import { SupportedCurrency } from '../../constants/currencies';
import status from '../../constants/expense-status';
import expenseType from '../../constants/expense-type';
import type { ConvertToCurrencyArgs } from '../../graphql/loaders/currency-exchange-rate';
import models, { Collective, ExpenseAttachedFile, ExpenseItem, Op, sequelize, UploadedFile, User } from '../../models';
import Expense from '../../models/Expense';
import LegalDocument, { LEGAL_DOCUMENT_REQUEST_STATUS, LEGAL_DOCUMENT_TYPE } from '../../models/LegalDocument';
import { PayoutMethodTypes, PaypalPayoutMethodData } from '../../models/PayoutMethod';
import { Location as LocationType } from '../../types/Location';
import { RecipientAccount as BankAccountPayoutMethodData } from '../../types/transferwise';
import { handleExpenseKycSecurityChecks } from '../kyc/expenses/kyc-expenses-check';
import { findHostBlocks } from '../moderation/blocked-accounts';
import { getNameMatchLevel, NameMatchLevel } from '../name-matching';
import { expenseMightBeSubjectToTaxForm } from '../tax-forms';
import {
  getLegalDocumentAddressMismatchDetails,
  getLegalDocumentCountryMismatchDetails,
  getLegalDocumentIdentity,
  getLegalDocumentNameMismatchDetails,
  getLegalDocumentNamePartialMatchDetails,
  LegalDocumentIdentity,
} from '../tax-forms/identity';
import { formatCurrency } from '../utils';

export enum Scope {
  USER = 'USER',
  COLLECTIVE = 'COLLECTIVE',
  PAYEE = 'PAYEE',
  LEGAL_DOCUMENT = 'LEGAL_DOCUMENT',
  PAYOUT_METHOD = 'PAYOUT_METHOD',
  ATTACHMENTS = 'ATTACHMENTS',
}

export enum Level {
  PASS = 'PASS',
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
}

export type SecurityCheck = {
  scope: Scope;
  level: Level;
  message: string;
  details?: string;
};

const stringifyUser = (user: User) => (user.collective ? user.collective.slug : `#${user.id}`);
const stringifyUserList = (users: User[]) => compact(users.map(stringifyUser)).join(', ');
const isDefinedButNotEqual = (a: unknown, b: unknown) => !isNil(a) && !isNil(b) && !isEqual(a, b);

/** A row of `getGroupedExpensesStats`: the grouping column (`UserId`, `FromCollectiveId` or `PayoutMethodId`) is set */
type ExpenseStats = {
  count: number;
  lastCreatedAt: Date;
  status: status;
  CollectiveId: number;
  UserId?: number;
  FromCollectiveId?: number;
  PayoutMethodId?: number;
};

type ExpenseAmountStats = {
  amountInHostCurrency: number;
  totalApprovedAmountForCollective: number;
  totalApprovedCountForCollective: number;
  averageAmountForCollective: number;
  paidAmountP95ForCollective: number;
  isConvertedCurrency: boolean;
};

const addBooleanCheck = (
  checks: Array<SecurityCheck>,
  condition: boolean,
  ifTrue: SecurityCheck,
  ifFalse?: SecurityCheck,
) => (condition ? checks.push(ifTrue) : ifFalse ? checks.push(ifFalse) : null);

const getTimeWindowFromDate = (
  date: moment.MomentInput,
  amount: moment.DurationInputArg1,
  unit: moment.DurationInputArg2,
) => ({
  [Op.gte]: moment(date).subtract(amount, unit).toDate(),
  [Op.lte]: moment(date).add(amount, unit).toDate(),
});

type StatsAggregatedByStatus = Record<status, ExpenseStats>;
const aggregateByStatus = (stats: ExpenseStats[]) =>
  Object.values(
    stats.reduce((result = {} as StatsAggregatedByStatus, value: ExpenseStats): StatsAggregatedByStatus => {
      if (result[value.status]) {
        result[value.status].count += value.count;
        result[value.status].lastCreatedAt = max([value.lastCreatedAt, result[value.status].lastCreatedAt]);
      } else {
        // Copy the row, as the original stats are reused elsewhere (e.g. to compute the collective stats)
        result[value.status] = { ...value };
      }
      return result;
    }, {} as StatsAggregatedByStatus),
  );

// Runs statistical analysis of past Expenses based on different conditionals
const checkExpenseStats = (
  stats: ExpenseStats[],
  {
    expense,
    checks,
    scope,
    details,
  }: { scope: Scope; details?: string; checks: Array<SecurityCheck>; expense: Expense },
) => {
  const platformStats = aggregateByStatus(stats);
  const collectiveStats = aggregateByStatus(filter(stats, { CollectiveId: expense.CollectiveId }));

  // Checks if there was any SPAM or rejects on the platform
  const spam = find(platformStats, { status: status.SPAM });
  addBooleanCheck(checks, Boolean(spam), {
    scope,
    level: Level.HIGH,
    message: `${startCase(capitalize(scope))} has expenses that were previously  marked as SPAM`,
    details,
  });
  const rejected = find(platformStats, { status: status.REJECTED });
  addBooleanCheck(checks, Boolean(rejected), {
    scope,
    level: Level.LOW,
    message: `${startCase(capitalize(scope))} has expenses that were previously rejected`,
    details,
  });

  const paidInTheCollective = find(collectiveStats, { status: status.PAID });
  const paidOnThePlatform = find(platformStats, { status: status.PAID });

  // Check if there was any past expense already paid in this collective
  if (paidInTheCollective) {
    addBooleanCheck(checks, paidInTheCollective.count > 0, {
      scope,
      level: Level.PASS,
      message: `${startCase(
        capitalize(scope),
      )} was successfully paid ${paidInTheCollective?.count} times by this collective and ${paidOnThePlatform?.count} times on the platform`,
      details,
    });
  }
  const wasNeverPaidOnThePlatform = !paidOnThePlatform;
  // Check if there was any past expense already paid on the platform
  addBooleanCheck(checks, !wasNeverPaidOnThePlatform && !paidInTheCollective, {
    scope,
    level: Level.LOW,
    message: `${startCase(
      capitalize(scope),
    )} has never been paid by this collective but was already paid on the platform`,
    details,
  });
  // Alerts that there was no expenses paid on the platform
  addBooleanCheck(checks, wasNeverPaidOnThePlatform, {
    scope,
    level: Level.MEDIUM,
    message: `${startCase(capitalize(scope))} has never been paid on the platform`,
    details,
  });
};

const checkExpenseAmountStats = (
  checks: Array<SecurityCheck>,
  expenseStats: ExpenseAmountStats,
  collectiveBalanceInDisplayCurrency: number,
  displayCurrency: string,
) => {
  // Add warning if total approved is above the balance of the collective
  addBooleanCheck(checks, expenseStats.totalApprovedAmountForCollective > collectiveBalanceInDisplayCurrency, {
    scope: Scope.COLLECTIVE,
    level: Level.MEDIUM,
    message: `The total amount of approved expenses is higher than the collective balance`,
    details: `There are ${
      expenseStats.totalApprovedCountForCollective
    } approved expenses for this collective for a total of ${formatCurrency(
      expenseStats.totalApprovedAmountForCollective,
      displayCurrency,
    )}, which is higher than the collective balance of ${formatCurrency(
      collectiveBalanceInDisplayCurrency,
      displayCurrency,
    )}.`,
  });

  // Unless it's the 1st expense, add a warning if amount is above p95 for this collective
  if (expenseStats.paidAmountP95ForCollective) {
    addBooleanCheck(checks, expenseStats.amountInHostCurrency >= expenseStats.paidAmountP95ForCollective, {
      scope: Scope.COLLECTIVE,
      level: Level.MEDIUM,
      message: `Amount is higher than usual`,
      details: `The amount of this expense (${formatCurrency(
        expenseStats.amountInHostCurrency,
        displayCurrency,
        2,
        expenseStats.isConvertedCurrency,
      )}) is in the top 5% of expenses for this collective. The average amount of paid expenses is ${formatCurrency(
        expenseStats.averageAmountForCollective,
        displayCurrency,
      )}, with the top 5% being above ${formatCurrency(expenseStats.paidAmountP95ForCollective, displayCurrency)}.`,
    });
  }
};

const buildExpenseAttachmentChecker = async (req: Express.Request, expenses: Array<Expense>) => {
  const attachments = flatten(
    expenses.map(expense =>
      compact(
        flatten([
          expense.items?.map(item => item.url && { expenseId: expense.id, url: item.url }),
          expense.attachedFiles?.map(item => item.url && { expenseId: expense.id, url: item.url }),
        ]),
      ),
    ),
  );

  // Map Attachments and Items from scanned expenses
  const urlToExpenseId = mapValues(groupBy(attachments, 'url'), ids => ids.map(id => id.expenseId));
  // Load Files checksums
  const urls = uniq(attachments.map(a => a.url));
  const uploadedFiles = await req.loaders.UploadedFile.byUrl.loadMany(urls);
  const filesWithChecksum = uploadedFiles
    .filter(f => f instanceof models.UploadedFile)
    .filter(f => Boolean(f.data?.s3SHA256));

  const checksumToExpenseIds = filesWithChecksum.reduce<Record<string, number[]>>((result, file) => {
    if (result[file.data!.s3SHA256!]) {
      result[file.data!.s3SHA256!] = uniq([
        ...result[file.data!.s3SHA256!],
        ...urlToExpenseId[file.getDataValue('url')],
      ]);
    } else {
      result[file.data!.s3SHA256!] = urlToExpenseId[file.getDataValue('url')];
    }
    return result;
  }, {});

  // Load attachments that match checksums, despite their expense
  const similarFiles = flatten(
    (await req.loaders.UploadedFile.byChecksum.loadMany(filesWithChecksum.map(f => f.data!.s3SHA256!))) as Array<
      UploadedFile[]
    >,
  ).filter(f => f instanceof models.UploadedFile);
  const similarFilesUrls = uniq(similarFiles.map(f => f.getDataValue('url')));
  const similarAttachments = compact(
    flatten(
      await Promise.all([
        (await req.loaders.ExpenseItem.byUrl.loadMany(similarFilesUrls)) as Array<unknown>,
        (await req.loaders.ExpenseAttachedFile.byUrl.loadMany(similarFilesUrls)) as Array<unknown>,
      ]),
    ) as Array<ExpenseItem | ExpenseAttachedFile>,
  );

  similarAttachments.forEach(item => {
    const checksum = similarFiles.find(f => f.getDataValue('url') === item.url)?.data?.s3SHA256;
    if (checksum) {
      checksumToExpenseIds[checksum] = checksumToExpenseIds[checksum]
        ? uniq(checksumToExpenseIds[checksum].concat(item.ExpenseId))
        : [item.ExpenseId];
    }
  });

  const checkExpense = (checks: Array<SecurityCheck>, expense: Expense) => {
    forIn(checksumToExpenseIds, (expenseIds, checksum) => {
      if (expenseIds.includes(expense.id) && expenseIds.length > 1) {
        const files = uniq(similarFiles.filter(f => f.data!.s3SHA256! === checksum).map(f => f.fileName));
        checks.push({
          scope: Scope.ATTACHMENTS,
          level: Level.HIGH,
          message: `Same attachment uploaded to multiple expenses`,
          details: `Expenses ${expenseIds.join(', ')} have the same file attached as ${files.join(', ')}.`,
        });
      }
    });
  };

  return checkExpense;
};

const getGroupedExpensesStats = (expenses: Array<Expense>) => {
  const expensesStatsConditions: Array<Partial<Record<'UserId' | 'FromCollectiveId' | 'PayoutMethodId', number>>> = [];
  expenses.forEach(expense => {
    expensesStatsConditions.push({ UserId: expense.UserId });
    if (expense.User!.CollectiveId !== expense.FromCollectiveId) {
      expensesStatsConditions.push({ FromCollectiveId: expense.FromCollectiveId });
    }
    if (
      expense.PayoutMethod &&
      [PayoutMethodTypes.BANK_ACCOUNT, PayoutMethodTypes.PAYPAL].includes(expense.PayoutMethod.type)
    ) {
      expensesStatsConditions.push({ PayoutMethodId: expense.PayoutMethodId });
    }
  });

  const group = uniq(expensesStatsConditions.map(where => Object.keys(where)[0]));
  return models.Expense.findAll({
    where: { [Op.or]: expensesStatsConditions, type: { [Op.ne]: expenseType.CHARGE } },
    attributes: [
      'status',
      'CollectiveId',
      [sequelize.fn('COUNT', sequelize.col('id')), 'count'],
      [sequelize.fn('MAX', sequelize.col('createdAt')), 'lastCreatedAt'],
      ...group,
    ],
    group: ['status', 'CollectiveId', ...group],
    order: [['lastCreatedAt', 'desc']],
    raw: true,
  }) as unknown as Promise<Array<ExpenseStats>>;
};

/**
 * Get some stats about the collectives of the expenses. Returns an object with the expense id as key and the stats as value.
 */
const getExpensesAmountsStats = async (
  expenses: Array<Expense>,
  displayCurrency: string,
): Promise<Record<string, ExpenseAmountStats>> => {
  const collectiveIds = uniq(expenses.map(e => e.CollectiveId));
  const expenseIds = uniq(expenses.map(e => e.id));
  const result: Array<ExpenseAmountStats> = await sequelize.query(
    `
      WITH all_expenses AS (
        SELECT
          e.*,
          e.currency != :displayCurrency AS "isConvertedCurrency",
          CASE
            -- Simple case: expense is already in display currency
            WHEN e.currency = :displayCurrency THEN e.amount
            -- Convert expense to display currency
            ELSE e.amount * COALESCE(
              -- Most recent rate that is older than the expense
              fx_rate(e.currency, :displayCurrency, e."createdAt"),
              -- Fix for old expenses where we didn't have an exchange rate stored yet: use the oldest rate
              -- available, from the first day both currencies have one
              fx_rate(
                e.currency,
                :displayCurrency,
                GREATEST(
                  (SELECT MIN(u."createdAt") FROM "UsdExchangeRates" u WHERE u."currency" = e.currency),
                  (SELECT MIN(u."createdAt") FROM "UsdExchangeRates" u WHERE u."currency" = :displayCurrency)
                )
              )
            )
            END AS "amountInHostCurrency"
        FROM "Expenses" e
        WHERE e."deletedAt" IS NULL
        AND e."CollectiveId" IN (:collectiveIds)
        ORDER BY e."createdAt" ASC
      ), expense_for_stats AS (
        SELECT * FROM all_expenses e WHERE e.status IN ('APPROVED', 'PAID')
      ), all_collective_stats AS (
        SELECT
          e."CollectiveId",
          AVG("amountInHostCurrency") FILTER (WHERE status = 'PAID') AS "averageAmountForCollective",
          SUM("amountInHostCurrency") FILTER (WHERE status = 'APPROVED') AS "totalApprovedAmountForCollective",
          COUNT("id") FILTER (WHERE status = 'APPROVED') AS "totalApprovedCountForCollective",
          (SELECT PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY "amountInHostCurrency") FILTER (WHERE status = 'PAID')) AS "paidAmountP95ForCollective"
        FROM expense_for_stats e
        GROUP BY e."CollectiveId"
      ) SELECT
        e."id",
        e."isConvertedCurrency",
        e."amountInHostCurrency",
        e."CollectiveId",
        COALESCE(s."averageAmountForCollective", 0) AS "averageAmountForCollective",
        COALESCE(s."totalApprovedAmountForCollective", 0) AS "totalApprovedAmountForCollective",
        COALESCE(s."totalApprovedCountForCollective", 0) AS "totalApprovedCountForCollective",
        COALESCE(s."paidAmountP95ForCollective", 0) AS "paidAmountP95ForCollective"
      FROM all_expenses e
      LEFT JOIN all_collective_stats s ON s."CollectiveId" = e."CollectiveId"
      WHERE e.id IN (:expenseIds)
    `,
    {
      type: QueryTypes.SELECT,
      replacements: { displayCurrency, collectiveIds, expenseIds },
    },
  );

  return keyBy(result, 'id');
};

/**
 * The currency that needs to be used will depend on the context. Since, for now, we're only
 * displaying these warnings for fiscal hosts, the assumption is that the currency of the
 * host is the one that should be used; regardless of the other expenses in the batch.
 */
const getDisplayCurrency = async (expenses: Expense[]) => {
  const host = await expenses[0].collective!.getHostCollective();
  return host?.currency || expenses[0].collective!.currency;
};

const getCollectiveBalances = async (
  req: Express.Request,
  expenses: Expense[],
  displayCurrency: SupportedCurrency,
): Promise<Record<string, { currency: SupportedCurrency; value: number }>> => {
  const collectiveIds = uniq(expenses.map(e => e.CollectiveId));
  const balanceLoader = req.loaders.Collective.balance.buildLoader({ withBlockedFunds: true }); // Use the same loader as https://github.com/opencollective/opencollective-api/blob/main/server/graphql/v2/object/AccountStats.js#L70 to make sure we don't hit the DB twice
  const collectiveBalances = (await balanceLoader.loadMany(collectiveIds)).filter(balance => 'currency' in balance);
  const balancesInHostCurrency = await Promise.all(
    collectiveBalances.map(async balance => {
      if (balance.currency === displayCurrency) {
        return balance as { CollectiveId: number; currency: SupportedCurrency; value: number };
      } else {
        const convertParams: ConvertToCurrencyArgs = {
          amount: balance.value,
          fromCurrency: balance.currency as SupportedCurrency,
          toCurrency: displayCurrency,
        };
        return {
          CollectiveId: balance.CollectiveId,
          value: await req.loaders.CurrencyExchangeRate.convert.load(convertParams),
          currency: displayCurrency,
        };
      }
    }),
  );

  return keyBy(balancesInHostCurrency, 'CollectiveId');
};

const getCollectiveHosts = async (
  req: Express.Request,
  expenses: Array<Expense>,
): Promise<Map<number, Collective | null>> => {
  const hostsByCollectiveId = new Map<number, Collective | null>();
  const collectiveIds = uniq(expenses.map(expense => expense.CollectiveId));
  const collectivesById = new Map<number, Collective>();
  for (const expense of expenses) {
    if (expense.collective && !collectivesById.has(expense.CollectiveId)) {
      collectivesById.set(expense.CollectiveId, expense.collective);
    }
  }

  await Promise.all(
    collectiveIds.map(async collectiveId => {
      const collective = collectivesById.get(collectiveId) || (await req.loaders.Collective.byId.load(collectiveId));
      const host =
        collective?.host || (collective ? await collective.getHostCollective({ loaders: req.loaders }) : null);
      hostsByCollectiveId.set(collectiveId, host || null);
    }),
  );

  return hostsByCollectiveId;
};

type LegalDocumentIdentitiesContext = {
  /** Normalized identity of the payees whose expenses are processed by a host collecting tax forms. */
  identitiesByPayeeId: Map<number, LegalDocumentIdentity>;
  /** Ids of the collectives (paying the expenses) whose fiscal host requires a US tax form. */
  collectiveIdsWithRequiredTaxForms: Set<number>;
};

/**
 * Loads the latest RECEIVED US tax form of each payee in the batch and normalizes its identity. Documents
 * are decrypted once, here, and never exposed outside of the security checks.
 *
 * Legal documents are global to a payee, so they are scoped to the fiscal host processing each expense:
 * only hosts that require a US tax form are considered, and checks are only run for their expenses.
 */
const getPayeeLegalDocumentIdentities = async (
  req: Express.Request,
  expenses: Array<Expense>,
): Promise<LegalDocumentIdentitiesContext> => {
  const identitiesByPayeeId = new Map<number, LegalDocumentIdentity>();
  const collectiveIdsWithRequiredTaxForms = new Set<number>();
  const result = { identitiesByPayeeId, collectiveIdsWithRequiredTaxForms };
  if (!expenses.length) {
    return result;
  }

  // Load the payees' latest RECEIVED tax form first. When there is none, there is nothing to compare
  // and we can skip the host and tax-form requirement lookups entirely.
  const payeeIds = uniq(expenses.map(expense => expense.FromCollectiveId));
  const legalDocuments = await models.LegalDocument.findAll({
    where: {
      CollectiveId: { [Op.in]: payeeIds },
      documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
      requestStatus: LEGAL_DOCUMENT_REQUEST_STATUS.RECEIVED,
    },
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
  });
  if (!legalDocuments.length) {
    return result;
  }

  // Load the fiscal host processing each expense, through the expense's collective
  const hostsByCollectiveId = await getCollectiveHosts(req, expenses);
  const hostIds = uniq(compact(Array.from(hostsByCollectiveId.values()).map(host => host?.id)));
  if (!hostIds.length) {
    return result;
  }

  // Only hosts connected to the tax form system can have relevant legal documents
  const requiredLegalDocuments = await models.RequiredLegalDocument.findAll({
    where: {
      HostCollectiveId: { [Op.in]: hostIds },
      documentType: LEGAL_DOCUMENT_TYPE.US_TAX_FORM,
    },
    attributes: ['HostCollectiveId'],
    raw: true,
  });
  const hostIdsWithRequiredTaxForms = new Set(requiredLegalDocuments.map(doc => doc.HostCollectiveId));
  for (const [collectiveId, host] of hostsByCollectiveId) {
    if (host && hostIdsWithRequiredTaxForms.has(host.id)) {
      collectiveIdsWithRequiredTaxForms.add(collectiveId);
    }
  }

  const payeeIdsWithRequiredTaxForms = new Set(
    expenses
      .filter(expense => collectiveIdsWithRequiredTaxForms.has(expense.CollectiveId))
      .map(expense => expense.FromCollectiveId),
  );

  // Keep only the latest document of each payee, and only for payees whose host requires a tax form
  const latestLegalDocumentByPayeeId = new Map<number, LegalDocument>();
  for (const legalDocument of legalDocuments) {
    if (
      payeeIdsWithRequiredTaxForms.has(legalDocument.CollectiveId) &&
      !latestLegalDocumentByPayeeId.has(legalDocument.CollectiveId)
    ) {
      latestLegalDocumentByPayeeId.set(legalDocument.CollectiveId, legalDocument);
    }
  }

  for (const [payeeId, legalDocument] of latestLegalDocumentByPayeeId) {
    const identity = getLegalDocumentIdentity(legalDocument);
    if (identity) {
      identitiesByPayeeId.set(payeeId, identity);
    }
  }

  return result;
};

const getPayeeLocations = async (req: Express.Request, payeeIds: Array<number>): Promise<Map<number, LocationType>> => {
  const locationsByPayeeId = new Map<number, LocationType>();
  if (!payeeIds.length) {
    return locationsByPayeeId;
  }

  const locations = await req.loaders.Location.byCollectiveId.loadMany(payeeIds);
  for (const location of locations) {
    if (location instanceof models.Location) {
      locationsByPayeeId.set(location.CollectiveId, location);
    }
  }

  return locationsByPayeeId;
};

type BankAccountIdentity = {
  accountHolderName: string | null;
  address: {
    city: string | null;
    postalCode: string | null;
    country: string | null;
  };
};

const getBankAccountIdentity = (
  payoutMethodData: BankAccountPayoutMethodData | null | undefined,
): BankAccountIdentity | null => {
  if (!payoutMethodData) {
    return null;
  }

  const address = payoutMethodData.details?.address;
  return {
    accountHolderName: payoutMethodData.accountHolderName || null,
    address: {
      city: address?.city || null,
      postalCode: address?.postCode || null,
      country: address?.country || address?.countryCode || null,
    },
  };
};

const checkLegalDocumentIdentity = (
  checks: Array<SecurityCheck>,
  expense: Expense,
  identity: LegalDocumentIdentity,
  payeeLocation?: LocationType | null,
  bankAccount?: BankAccountIdentity | null,
) => {
  const payeeName = expense.fromCollective!.legalName || expense.fromCollective!.name;
  const payeeAddress =
    expense.payeeLocation?.structured || payeeLocation?.structured || expense.fromCollective!.data?.address;
  const payeeCountry = expense.payeeLocation?.country || payeeLocation?.country || expense.fromCollective!.countryISO;

  const nameMismatchDetails = getLegalDocumentNameMismatchDetails(identity, payeeName);
  if (nameMismatchDetails) {
    checks.push({
      scope: Scope.LEGAL_DOCUMENT,
      level: Level.MEDIUM,
      message: 'Legal document name does not match the payee name',
      details: nameMismatchDetails,
    });
  }

  const namePartialMatchDetails = getLegalDocumentNamePartialMatchDetails(identity, payeeName);
  if (namePartialMatchDetails) {
    checks.push({
      scope: Scope.LEGAL_DOCUMENT,
      level: Level.LOW,
      message: 'Legal document name partially matches the payee name',
      details: namePartialMatchDetails,
    });
  }

  const addressMismatchDetails = getLegalDocumentAddressMismatchDetails(identity, payeeAddress, payeeCountry);
  if (addressMismatchDetails) {
    checks.push({
      scope: Scope.LEGAL_DOCUMENT,
      level: Level.MEDIUM,
      message: 'Legal document address does not match the payee address',
      details: addressMismatchDetails,
    });
  }

  const countryMismatchDetails = getLegalDocumentCountryMismatchDetails(identity, payeeCountry);
  if (countryMismatchDetails) {
    checks.push({
      scope: Scope.LEGAL_DOCUMENT,
      level: Level.MEDIUM,
      message: 'Legal document country does not match the payee country',
      details: countryMismatchDetails,
    });
  }

  // Also compare the legal document to the bank account used to pay the expense, when there is one
  if (bankAccount) {
    const bankNameMismatchDetails = getLegalDocumentNameMismatchDetails(identity, bankAccount.accountHolderName, {
      nameLabel: 'payout method account holder name',
    });
    const bankNamePartialMatchDetails = getLegalDocumentNamePartialMatchDetails(
      identity,
      bankAccount.accountHolderName,
      {
        nameLabel: 'payout method account holder name',
      },
    );
    if (bankNamePartialMatchDetails) {
      checks.push({
        scope: Scope.LEGAL_DOCUMENT,
        level: Level.LOW,
        message: 'Legal document name partially matches the payout method account holder name',
        details: bankNamePartialMatchDetails,
      });
    }
    if (bankNameMismatchDetails) {
      checks.push({
        scope: Scope.LEGAL_DOCUMENT,
        level: Level.MEDIUM,
        message: 'Legal document name does not match the payout method account holder name',
        details: bankNameMismatchDetails,
      });
    }

    const bankAddressMismatchDetails = getLegalDocumentAddressMismatchDetails(
      identity,
      bankAccount.address,
      bankAccount.address.country,
      { counterpartyLabel: 'payout method' },
    );
    if (bankAddressMismatchDetails) {
      checks.push({
        scope: Scope.LEGAL_DOCUMENT,
        level: Level.MEDIUM,
        message: 'Legal document address does not match the payout method address',
        details: bankAddressMismatchDetails,
      });
    }

    const bankCountryMismatchDetails = getLegalDocumentCountryMismatchDetails(identity, bankAccount.address.country, {
      counterpartyLabel: 'payout method',
    });
    if (bankCountryMismatchDetails) {
      checks.push({
        scope: Scope.LEGAL_DOCUMENT,
        level: Level.MEDIUM,
        message: 'Legal document country does not match the payout method country',
        details: bankCountryMismatchDetails,
      });
    }
  }
};

/** Tells host admins that an expense involves an account they blocked */
export const getHostBlockSecurityChecks = async (
  hostId: number | null | undefined,
  expense: Expense,
): Promise<SecurityCheck[]> => {
  const toCheck = (scope: Scope, subject: string, blocks: { reason: string }[]): SecurityCheck | false =>
    blocks.length > 0 && {
      scope,
      level: Level.HIGH,
      message: `${subject} is blocked by this fiscal host`,
      details: uniq(blocks.map(block => block.reason)).join(' / '),
    };

  const fromCollective = expense.fromCollective || (await expense.getFromCollective());
  const user = expense.User || (await expense.getSubmitterUser());
  return compact([
    toCheck(Scope.PAYEE, 'Payee', await findHostBlocks(hostId, { accounts: [fromCollective] })),
    toCheck(Scope.USER, 'Submitter', await findHostBlocks(hostId, { user })),
  ]);
};

export const checkExpensesBatch = async (
  req: Express.Request,
  expenses: Array<Expense>,
): Promise<Array<Array<SecurityCheck>>> => {
  const displayCurrency = await getDisplayCurrency(expenses);
  const expensesStats = await getGroupedExpensesStats(expenses);
  const expensesAmountsStats = await getExpensesAmountsStats(expenses, displayCurrency);
  const collectiveBalances = await getCollectiveBalances(req, expenses, displayCurrency);
  const usersByIpConditions = expenses.map(expense => {
    const ip = expense.User!.getLastKnownIp();
    const timeWindows = compact([
      // Same users that logged in around the time this expense was created
      { lastLoginAt: getTimeWindowFromDate(expense.createdAt, 3, 'days') },
      // Same users that logged in around the time this expense was updated
      expense.updatedAt !== expense.createdAt && { lastLoginAt: getTimeWindowFromDate(expense.updatedAt, 3, 'days') },
      // Same users that logged in around the same time the author
      expense.User!.lastLoginAt && { lastLoginAt: getTimeWindowFromDate(expense.User!.lastLoginAt, 3, 'days') },
      // Same users created around the same period
      { createdAt: getTimeWindowFromDate(expense.User!.createdAt, 3, 'days') },
    ]);
    return {
      [Op.and]: [
        {
          [Op.or]: timeWindows,
        },
        { id: { [Op.ne]: expense.User!.id } },
        { [Op.or]: [{ data: { creationRequest: { ip } } }, { data: { lastSignInRequest: { ip } } }] },
      ],
    };
  });

  const checkExpenseAttachments = await buildExpenseAttachmentChecker(req, expenses);
  const legalDocumentIdentitiesContext = await getPayeeLegalDocumentIdentities(req, expenses);
  const payeeLocationsByPayeeId = await getPayeeLocations(
    req,
    uniq(Array.from(legalDocumentIdentitiesContext.identitiesByPayeeId.keys())),
  );

  const usersByIp = await models.User.findAll({
    where: { [Op.or]: usersByIpConditions },
    include: [{ association: 'collective' }],
  });
  const result = await Promise.all(
    expenses.map(async expense => {
      const checks: SecurityCheck[] = [];

      if (!expense.User!.collective) {
        expense.User!.collective = await req.loaders.Collective.byId.load(expense.User!.CollectiveId);
      }
      await expense.User!.populateRoles();
      checkExpenseAttachments(checks, expense);

      // Sock puppet detection: checks related users by correlating recently used IP address when logging in and creating new accounts.
      const relatedUsersByIp = uniqBy(
        filter(usersByIp, u => {
          const ip = expense.User!.getLastKnownIp();
          return Boolean(
            u.id !== expense.User!.id &&
            ip &&
            (u.data?.creationRequest?.ip === ip || u.data?.lastSignInRequest?.ip === ip),
          );
        }),
        'id',
      );
      const relatedUsersByConnectedAccounts = await expense.User!.findRelatedUsersByConnectedAccounts();
      const details = [];
      if (relatedUsersByIp.length > 0) {
        details.push(`${stringifyUserList([expense.User!, ...relatedUsersByIp])} were all accessed from the same IP.`);
      }
      if (relatedUsersByConnectedAccounts.length > 0) {
        details.push(
          `${stringifyUserList([expense.User!, ...relatedUsersByConnectedAccounts])} share connected account usernames.`,
        );
      }
      addBooleanCheck(checks, relatedUsersByIp.length > 0 || relatedUsersByConnectedAccounts.length > 0, {
        scope: Scope.USER,
        level: relatedUsersByConnectedAccounts.length ? Level.HIGH : Level.MEDIUM,
        message: `This user may be impersonating multiple profiles`,
        details: compact(details).join(' '),
      });

      // Author Security Check: Checks if the author of the expense has 2FA enabled or not.
      addBooleanCheck(
        checks,
        await req.loaders.User.hasTwoFactorAuthEnabled.load(expense.User!.id),
        {
          scope: Scope.USER,
          level: Level.PASS,
          message: 'User has 2FA enabled',
          details: `Expense submitted by ${expense.User!.collective.name} (${expense.User!.collective.slug})`,
        },
        {
          scope: Scope.USER,
          level: Level.MEDIUM,
          message: 'User is not using 2FA',
          details: `Expense submitted by ${expense.User!.collective.name} (${expense.User!.collective.slug})`,
        },
      );

      await handleExpenseKycSecurityChecks(expense, checks, { loaders: req.loaders });

      const blockHostId = expense.HostCollectiveId || expense.collective?.HostCollectiveId;
      checks.push(...(await getHostBlockSecurityChecks(blockHostId, expense)));

      // Author Membership Check: Checks if the user is admin of the fiscal host or the collective paying for the expense
      // `Expenses.HostCollectiveId` is only set when the expense gets paid, fall back on the collective's approved host
      const hostId =
        expense.HostCollectiveId || (expense.collective?.isActive ? expense.collective.HostCollectiveId : null);
      const userIsHostAdmin = expense.User!.isAdmin(hostId);
      addBooleanCheck(checks, userIsHostAdmin, {
        scope: Scope.USER,
        level: Level.PASS,
        message: 'User is the admin of this fiscal host',
        details: `Expense submitted by ${expense.User!.collective.name} (${expense.User!.collective.slug})`,
      });
      addBooleanCheck(checks, !userIsHostAdmin && expense.User!.isAdminOfCollective(expense.collective), {
        scope: Scope.USER,
        level: Level.LOW,
        message: `User is the admin of this collective`,
        details: `Expense submitted by ${expense.User!.collective.name} (${expense.User!.collective.slug})`,
      });

      // Statistical analysis of the user who submitted the expense.
      checkExpenseStats(filter(expensesStats, { UserId: expense.UserId }), {
        expense,
        checks,
        scope: Scope.USER,
        details: `Expense submitted by ${expense.User!.collective.name} (${expense.User!.collective.slug})`,
      });
      // If the user sho submitted the expense is not the same being paid for the expense, run another statistical analysis of the payee.
      if (expense.User!.CollectiveId !== expense.FromCollectiveId) {
        checkExpenseStats(filter(expensesStats, { FromCollectiveId: expense.FromCollectiveId }), {
          expense,
          checks,
          scope: Scope.PAYEE,
          details: `Payee of the expense is ${expense.fromCollective!.name} (${expense.fromCollective!.slug})`,
        });
      }

      // Check amounts
      const balanceInHostCurrency = collectiveBalances[expense.CollectiveId]?.value || 0;
      checkExpenseAmountStats(checks, expensesAmountsStats[expense.id], balanceInHostCurrency, displayCurrency);

      const payoutMethod = expense.PayoutMethod;
      // Add checks on payout method
      if (payoutMethod && [PayoutMethodTypes.BANK_ACCOUNT, PayoutMethodTypes.PAYPAL].includes(payoutMethod?.type)) {
        // Statistical analysis of the Payout Method
        checkExpenseStats(filter(expensesStats, { PayoutMethodId: expense.PayoutMethodId }), {
          expense,
          checks,
          scope: Scope.PAYOUT_METHOD,
        });

        // Check if this Payout Method is being used by someone other user or collective
        const similarPayoutMethods = await expense.PayoutMethod!.findSimilar({
          include: [
            {
              model: models.Collective,
              where: { type: { [Op.ne]: CollectiveType.VENDOR } },
              attributes: ['slug'],
              required: true,
            },
          ],
          where: { CollectiveId: { [Op.ne]: expense.FromCollectiveId } },
        });
        if (similarPayoutMethods) {
          addBooleanCheck(checks, similarPayoutMethods.length > 0, {
            scope: Scope.PAYOUT_METHOD,
            level: Level.HIGH,
            message: `Payout Method details is being used by other user or collectives`,
            details: `This same account information is being used by ${uniq(
              compact(similarPayoutMethods.map(pm => pm.Collective?.slug)),
            ).join(', ')}. This may be a sock puppet account.`,
          });
        }

        if (payoutMethod.type === PayoutMethodTypes.BANK_ACCOUNT) {
          const pmAddress = (payoutMethod.data as BankAccountPayoutMethodData)?.details?.address;
          const payeeAddress = expense.payeeLocation?.structured || expense.fromCollective!.data?.address;

          const pmCountry = pmAddress?.country;
          const payeeCountry = expense.payeeLocation?.country || expense.fromCollective!.countryISO;
          const isDifferentCountry = isDefinedButNotEqual(pmCountry, payeeCountry);

          const pmCity = pmAddress?.city;
          const payeeCity = payeeAddress?.city;
          const isDifferentCity = isDefinedButNotEqual(pmCity, payeeCity);

          const pmCode = pmAddress?.postCode;
          const payeeCode = payeeAddress?.postalCode;
          const isDifferentCode = isDefinedButNotEqual(pmCode, payeeCode);

          addBooleanCheck(checks, isDifferentCountry || isDifferentCity || isDifferentCode, {
            scope: Scope.PAYOUT_METHOD,
            level: Level.MEDIUM,
            message: `Payout Method address is different from the payee's address`,
            details: `While the payee is registered at ${payeeCity}, ${payeeCountry} (${payeeCode}), the payout method used in this expense is located at ${pmCity}, ${pmCountry} (${pmCode})`,
          });
        } else if (payoutMethod.type === PayoutMethodTypes.PAYPAL) {
          const paypalData = payoutMethod.data as PaypalPayoutMethodData;
          const paypalEmail = paypalData?.email;
          const isVerified = Boolean(paypalData?.verifiedAt);
          addBooleanCheck(
            checks,
            isVerified,
            {
              scope: Scope.PAYOUT_METHOD,
              level: Level.PASS,
              message: 'PayPal account has been verified',
              details: `The PayPal account (${paypalEmail}) has been connected and verified, confirming ownership.`,
            },
            {
              scope: Scope.PAYOUT_METHOD,
              level: Level.MEDIUM,
              message: 'PayPal account has not been verified',
              details: `The PayPal account (${paypalEmail}) was entered manually and has not been connected. Verification helps confirm ownership of the account.`,
            },
          );

          if (isVerified) {
            const paypalName = paypalData?.paypalUserInfo?.name;
            if (paypalName) {
              const payeeLegalName = expense.fromCollective!.legalName || expense.fromCollective!.name;
              const nameMatchLevel = getNameMatchLevel(paypalName, payeeLegalName);
              addBooleanCheck(checks, nameMatchLevel === NameMatchLevel.PARTIAL, {
                scope: Scope.PAYOUT_METHOD,
                level: Level.LOW,
                message: 'Payout Method name partially matches the payee name',
                details: `The name on the PayPal account ("${paypalName}") only partially matches the payee name ("${payeeLegalName}").`,
              });
              addBooleanCheck(checks, nameMatchLevel === NameMatchLevel.NONE, {
                scope: Scope.PAYOUT_METHOD,
                level: Level.MEDIUM,
                message: 'Payout Method name does not match the payee name',
                details: `The name on the PayPal account ("${paypalName}") does not match the payee name ("${payeeLegalName}").`,
              });
            }
          }
        }
      }

      // Add check for tax form
      if (expenseMightBeSubjectToTaxForm(expense)) {
        addBooleanCheck(checks, await req.loaders.Expense.taxFormRequiredBeforePayment.load(expense.id), {
          scope: Scope.PAYEE,
          level: Level.MEDIUM,
          message: `Pending required legal documents`,
          details: `Expense is pending a US tax form (W9/W8-BEN)`,
        });
      }

      // Add checks comparing the identity submitted in the legal document to the payee account.
      // Only run them when the fiscal host processing this expense requires a US tax form.
      if (legalDocumentIdentitiesContext.collectiveIdsWithRequiredTaxForms.has(expense.CollectiveId)) {
        const legalDocumentIdentity = legalDocumentIdentitiesContext.identitiesByPayeeId.get(expense.FromCollectiveId);
        if (legalDocumentIdentity) {
          const bankAccountIdentity =
            payoutMethod?.type === PayoutMethodTypes.BANK_ACCOUNT
              ? getBankAccountIdentity(payoutMethod.data as BankAccountPayoutMethodData)
              : null;
          checkLegalDocumentIdentity(
            checks,
            expense,
            legalDocumentIdentity,
            payeeLocationsByPayeeId.get(expense.FromCollectiveId),
            bankAccountIdentity,
          );
        }
      }

      const orderStats:
        | undefined
        | {
            errorRate1M: number;
            errorRate3M: number;
            errorRate12M: number;
            numOrders1M: number;
            numOrders3M: number;
            numOrders12M: number;
          } = await req.loaders.Collective.stats.orders.load(expense.CollectiveId);
      if (orderStats) {
        const checkVector = (stats: number[], threshold: number[]) =>
          stats.every((stat, index) => stat >= threshold[index]);
        // Current month error rate above 30% and more than 10 orders
        addBooleanCheck(checks, checkVector([orderStats.errorRate1M, orderStats.numOrders1M], [0.3, 10]), {
          scope: Scope.COLLECTIVE,
          level: Level.HIGH,
          message: `High contribution error rate in current month`,
          details: `The contribution error rate for this collective has been ${Math.round(
            orderStats.errorRate1M * 100,
          )}% over the current month, which is higher than the average of ${Math.round(
            orderStats.errorRate3M * 100,
          )}% over the past 3 months. This could be a sign of fraudulent activity.`,
        });
        // Current month error rate above 20% and increasing by 40% compared to the previous 3 month period and more than 20 orders in the past 3 months
        addBooleanCheck(
          checks,
          checkVector(
            [orderStats.errorRate1M, orderStats.errorRate1M / (orderStats.errorRate3M || 1), orderStats.numOrders3M],
            [0.2, 1.4, 20],
          ),
          {
            scope: Scope.COLLECTIVE,
            level: Level.HIGH,
            message: `Recent increase in contribution error rate`,
            details: `The contribution error rate for this collective has been ${Math.round(
              orderStats.errorRate1M * 100,
            )}% over the current month, which is higher than the average of ${Math.round(
              orderStats.errorRate3M * 100,
            )}% over the past 3 months. This could be a sign of fraudulent activity.`,
          },
        );
        // 3 month error rate above 30% and yearly error rate above 20%
        addBooleanCheck(checks, checkVector([orderStats.errorRate3M, orderStats.errorRate12M], [0.3, 0.2]), {
          scope: Scope.COLLECTIVE,
          level: Level.MEDIUM,
          message: `Collective has a consistently high contribution error rate`,
          details: `The contribution error rate for this collective has been ${Math.round(
            orderStats.errorRate3M * 100,
          )}% over the past 3 months, which is higher than the average of ${Math.round(
            orderStats.errorRate12M * 100,
          )}% over the past 12 months. This could be a sign of fraudulent activity.`,
        });
      }

      return checks;
    }),
  );
  return result;
};

export const checkExpense = async (expense: Expense, { req }: { req?: Request } = {}): Promise<SecurityCheck[]> => {
  await expense.reload({
    include: [
      { association: 'collective' },
      { association: 'fromCollective' },
      { model: models.User, include: [{ association: 'collective' }] },
      { model: models.PayoutMethod },
    ],
  });
  // `req` is required here: its loaders are used throughout the checks
  expense.items = await req!.loaders.Expense.items.load(expense.id);
  expense.attachedFiles = await req!.loaders.Expense.attachedFiles.load(expense.id);
  return checkExpensesBatch(req!, [expense]).then(checks => first(checks)!);
};
