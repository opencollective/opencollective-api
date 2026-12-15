import '../../server/env';

import { Parser } from '@json2csv/plainjs';
import config from 'config';
import { compact, groupBy, sumBy } from 'lodash';
import moment from 'moment';

import activityType from '../../server/constants/activities';
import { SupportedCurrency } from '../../server/constants/currencies';
import expenseStatus from '../../server/constants/expense-status';
import expenseTypes from '../../server/constants/expense-type';
import PlatformConstants from '../../server/constants/platform';
import logger from '../../server/lib/logger';
import { notify } from '../../server/lib/notifications/email';
import { reportErrorToSentry } from '../../server/lib/sentry';
import { parseToBoolean } from '../../server/lib/utils';
import models, { Collective, Op, PlatformSubscription, sequelize } from '../../server/models';
import PayoutMethod, { PayoutMethodTypes } from '../../server/models/PayoutMethod';
import { Billing, BillingPeriod } from '../../server/models/PlatformSubscription';
import { runCronJob } from '../utils';

const json2csv = (data: object[], opts = undefined) => new Parser(opts).parse(data);

const today = moment.utc();

const defaultDate = process.env.START_DATE ? moment.utc(process.env.START_DATE) : moment.utc();

const DRY = parseToBoolean(process.env.DRY);
const isProduction = config.env === 'production';
const SKIP_BILLING_FOR_ORGANIZATIONS = process.env.SKIP_BILLING_FOR_ORGANIZATIONS?.split(',') ?? [];
const SKIP_ORGANIZATIONS_WITHOUT_TRANSACTIONS = parseToBoolean(process.env.SKIP_ORGANIZATIONS_WITHOUT_TRANSACTIONS);
/** Organizations billed the crowdfunding fee in its own expense, apart from the subscription (asked by their accountants) */
const SEPARATE_CROWDFUNDING_FEE_BILL_FOR_ORGANIZATIONS =
  process.env.SEPARATE_CROWDFUNDING_FEE_BILL_FOR_ORGANIZATIONS?.split(',').map(slug => slug.trim()) ?? [];

/** Which part of the monthly bill an expense holds, stored as `data.billPart`. Absent when the expense holds the whole bill */
enum BillPart {
  SUBSCRIPTION = 'SUBSCRIPTION',
  CROWDFUNDING_FEE = 'CROWDFUNDING_FEE',
}

type BillItem = { description: string; amount: number; incurredAt: Date; currency: SupportedCurrency };

/** Skip billing when every platform subscription in the period was a short trial */
function shouldSkipBillForShortEndedTrial(bill: Billing, asOf: moment.Moment): boolean {
  if (bill.totalAmount >= 10e2 || bill.subscriptions.length === 0) {
    return false;
  }

  for (const sub of bill.subscriptions) {
    // Only if there is no more active subscriptions
    const endDate = sub.endDate;
    if (endDate === null || moment.utc(endDate).isAfter(asOf)) {
      return false;
    }

    // Only if the subscription was active for less than 15 days
    const durationDays = moment.utc(endDate).diff(moment.utc(sub.startDate), 'days');
    if (durationDays >= 15) {
      return false;
    }
  }

  return true;
}

/**
 * Whether the organization, or any account it hosts, has at least one transaction in the billing period.
 * Refunds and refunded transactions are not counted: a contribution refunded right away is not activity.
 */
async function hasTransactionsInBillingPeriod(organization: Collective, billingPeriod: BillingPeriod) {
  const billingRange = PlatformSubscription.getBillingPeriodRange(billingPeriod);
  const hostIds = await PlatformSubscription.getBilledHostIds(organization.id, billingPeriod);
  const transaction = await models.Transaction.findOne({
    attributes: ['id'],
    where: {
      [Op.or]: [{ CollectiveId: hostIds }, { HostCollectiveId: hostIds }],
      isRefund: { [Op.not]: true },
      RefundTransactionId: null,
      createdAt: {
        [Op.gte]: PlatformSubscription.periodStartDate(billingRange),
        [Op.lte]: PlatformSubscription.periodEndDate(billingRange)!, // The billing period range always has a finite end
      },
    },
  });

  return Boolean(transaction);
}

/** Whether the organization has a platform bill that was not canceled, which makes it a customer we never skip */
async function hasPlatformBill(organization: Collective) {
  const bill = await models.Expense.findOne({
    attributes: ['id'],
    where: {
      CollectiveId: organization.id,
      type: expenseTypes.PLATFORM_BILLING,
      status: { [Op.ne]: expenseStatus.CANCELED },
    },
  });

  return Boolean(bill);
}

export async function run(
  baseDate: Date | moment.Moment = defaultDate,
  {
    skipOrganizationsWithoutTransactions = SKIP_ORGANIZATIONS_WITHOUT_TRANSACTIONS,
    separateCrowdfundingFeeBillForOrganizations = SEPARATE_CROWDFUNDING_FEE_BILL_FOR_ORGANIZATIONS,
  } = {},
): Promise<void> {
  const momentDate = moment(baseDate);
  const billingPeriodDate = moment(momentDate).subtract(1, 'months');
  const year = billingPeriodDate.year();
  const month = billingPeriodDate.month();
  logger.info(`Submitting platform subscription bills for ${billingPeriodDate.format('MMMM/YYYY')}...`);

  const payoutMethods = groupBy(
    await models.PayoutMethod.findAll({
      where: { CollectiveId: PlatformConstants.PlatformCollectiveId, isSaved: true },
    }),
    'type',
  ) as Record<PayoutMethodTypes, PayoutMethod[]>;
  const settlementBankAccountPayoutMethod = payoutMethods[PayoutMethodTypes.BANK_ACCOUNT].find(
    pm => pm.data?.['currency'] === 'USD',
  );

  const billableCollectiveIds = await PlatformSubscription.getBillableCollectiveIds({ year, month });
  logger.info(`Found ${billableCollectiveIds.length} billable subscribers...`);

  const currency = 'USD' as SupportedCurrency;
  for (let i = 0; i < billableCollectiveIds.length; i++) {
    const logPrefix = `[${i + 1}/${billableCollectiveIds.length}]`;
    const orgId = billableCollectiveIds[i];
    try {
      const organization: Collective = await models.Collective.findByPk(orgId);
      if (SKIP_BILLING_FOR_ORGANIZATIONS.includes(organization.slug)) {
        logger.info(
          `${logPrefix} Skipping billing for organization ${organization.name} #${organization.id} because it is in the SKIP_BILLING_FOR_ORGANIZATIONS list`,
        );
        continue;
      }

      logger.info(`${logPrefix} Processing subscriptions for organization ${organization.name} #${organization.id}`);
      const bill = await PlatformSubscription.calculateBilling(organization.id, { year, month });
      // Ignore bills for $0
      if (bill.totalAmount === 0) {
        logger.info(`${logPrefix} Ignoring $0 bill for organization ${organization.name} #${organization.id}`);
        continue;
      } else {
        logger.info(
          `${logPrefix} Processing bill for organization ${organization.name} #${organization.id} total: \$${bill.totalAmount / 100}`,
        );
      }

      const separateCrowdfundingFeeBill = separateCrowdfundingFeeBillForOrganizations.includes(organization.slug);

      // Check if we already billed this organization for the current billing period. With a separate crowdfunding fee
      // bill, each part is checked on its own so that a part that failed is submitted on the next run.
      const existingExpenses = await models.Expense.findAll({
        where: {
          CollectiveId: organization.id,
          type: expenseTypes.PLATFORM_BILLING,
          createdAt: {
            [Op.gte]: moment(billingPeriodDate).subtract(2, 'month').toDate(),
          },
          data: { bill: { billingPeriod: bill.billingPeriod } },
        },
      });
      const billedParts = existingExpenses.map(expense => expense.data?.billPart ?? null);
      if (existingExpenses.length > 0 && (!separateCrowdfundingFeeBill || billedParts.includes(null))) {
        logger.info(
          `${logPrefix} Organization ${organization.name} #${organization.id} has already been billed for this period, skipping...`,
        );
        continue;
      }

      if (
        skipOrganizationsWithoutTransactions &&
        !(await hasTransactionsInBillingPeriod(organization, bill.billingPeriod)) &&
        !(await hasPlatformBill(organization))
      ) {
        logger.info(
          `${logPrefix} Skipping bill for organization ${organization.name} #${organization.id} because it has no transactions in the billing period and was never billed (SKIP_ORGANIZATIONS_WITHOUT_TRANSACTIONS)`,
        );
        continue;
      }

      // A bill already partly submitted (separate crowdfunding fee) is finished, whatever the grace
      if (existingExpenses.length === 0 && shouldSkipBillForShortEndedTrial(bill, momentDate)) {
        logger.info(
          `${logPrefix} Skipping bill under short-trial grace (ended subscription(s) under 15 days, total under $10) for organization ${organization.name} #${organization.id}`,
        );
        continue;
      }

      function subscriptionBaseItemDescription(sub: Billing['base']['subscriptions'][number]) {
        const startDate = moment.utc(sub.startDate).format('DD-MMM-YYYY');
        const endDate = moment.utc(sub.endDate).format('DD-MMM-YYYY');
        return `Base subscription ${sub.title} - ${startDate} to ${endDate}`;
      }

      const incurredAt = moment.utc(bill.billingPeriod).toDate();
      const subscriptionItems: BillItem[] = compact([
        ...bill.base.subscriptions
          .filter(sub => sub.amount > 0)
          .map(sub => ({
            description: subscriptionBaseItemDescription(sub),
            amount: sub.amount,
            incurredAt: sub.endDate,
            currency,
          })),
        bill.additional.utilization.activeCollectives > 0 && {
          description: `Additional Active Collective Utilization: ${bill.additional.utilization.activeCollectives}`,
          amount: bill.additional.amounts.activeCollectives,
          incurredAt,
          currency,
        },
        bill.additional.utilization.expensesPaid > 0 && {
          description: `Additional Paid Expenses Utilization: ${bill.additional.utilization.expensesPaid}`,
          amount: bill.additional.amounts.expensesPaid,
          incurredAt,
          currency,
        },
      ]);
      const crowdfundingFeeItems: BillItem[] = compact([
        bill.crowdfunding.fee > 0 && {
          description: `Crowdfunding Fee: ${bill.crowdfunding.feePercent}% of $${(bill.crowdfunding.totalAmount / 100).toFixed(2)}`,
          amount: bill.crowdfunding.fee,
          incurredAt,
          currency,
        },
      ]);

      const period = billingPeriodDate.format('MMMM, YYYY');
      const expensesToSubmit: { part: BillPart | null; description: string; items: BillItem[] }[] =
        separateCrowdfundingFeeBill
          ? [
              {
                part: BillPart.SUBSCRIPTION,
                description: `Platform subscription payment for ${period}`,
                items: subscriptionItems,
              },
              {
                part: BillPart.CROWDFUNDING_FEE,
                description: `Crowdfunding fee for ${period}`,
                items: crowdfundingFeeItems,
              },
            ]
          : [
              {
                part: null,
                description: `Platform subscription payment for ${period}`,
                items: [...subscriptionItems, ...crowdfundingFeeItems],
              },
            ];

      for (const { part, description, items } of expensesToSubmit) {
        // A part with nothing to charge is not submitted (an expense cannot be $0)
        if (sumBy(items, 'amount') === 0 || billedParts.includes(part)) {
          continue;
        }

        // Each part is submitted on its own: a failure on one does not keep the other from being billed
        try {
          await submitBillExpense({
            organization,
            bill,
            part,
            description,
            items,
            payoutMethods,
            settlementBankAccountPayoutMethod,
          });
        } catch (e) {
          reportErrorToSentry(e as Error, { extra: { organizationId: orgId, billPart: part } });
        }
      }
    } catch (e) {
      reportErrorToSentry(e as Error, {
        extra: {
          organizationId: orgId,
        },
      });
    }
  }
}

async function submitBillExpense({
  organization,
  bill,
  part,
  description,
  items,
  payoutMethods,
  settlementBankAccountPayoutMethod,
}: {
  organization: Collective;
  bill: Billing;
  part: BillPart | null;
  description: string;
  items: BillItem[];
  payoutMethods: Record<PayoutMethodTypes, PayoutMethod[]>;
  settlementBankAccountPayoutMethod: PayoutMethod;
}): Promise<void> {
  const totalAmountCharged = sumBy(items, 'amount');
  // Chosen from the whole bill, not the part: splitting must not bring a bill under the Stripe maximum
  const payoutMethod = await PlatformSubscription.getPreferredPlatformPayout(
    organization,
    payoutMethods,
    settlementBankAccountPayoutMethod,
    bill.totalAmount, // bills are in USD
  );

  if (!payoutMethod) {
    throw new Error(
      `No Payout Method found, ${PlatformConstants.PlatformName} needs to have at least one payout method.`,
    );
  }

  const expenseData = {
    FromCollectiveId: PlatformConstants.PlatformCollectiveId,
    lastEditedById: PlatformConstants.PlatformUserId,
    UserId: PlatformConstants.PlatformUserId,
    payeeLocation: {
      address: PlatformConstants.PlatformAddress,
      country: PlatformConstants.PlatformCountry,
    },
    PayoutMethodId: payoutMethod.id,
    amount: totalAmountCharged,
    CollectiveId: organization.id,
    currency: 'USD' as SupportedCurrency,
    description,
    incurredAt: today.toDate(),
    data: part ? { bill, billPart: part } : { bill },
    type: expenseTypes.PLATFORM_BILLING,
    status: expenseStatus.APPROVED,
  };

  if (DRY) {
    console.debug(`Expense:\n${JSON.stringify(expenseData, null, 2)}`);
    console.debug(`PayoutMethod: ${payoutMethod.id} - ${payoutMethod.type}`);
    console.debug(`Items:\n${json2csv(items)}\n`);
  } else {
    // Create the Expense and its items atomically: an Expense without items would not be billed again
    const expense = await sequelize.transaction(async transaction => {
      const createdExpense = await models.Expense.create(expenseData, { transaction });
      await models.ExpenseItem.bulkCreate(
        items.map(i => ({
          ...i,
          ExpenseId: createdExpense.id,
          CreatedByUserId: PlatformConstants.PlatformUserId,
        })),
        { transaction },
      );
      return createdExpense;
    });

    const platformUser = await models.User.findByPk(PlatformConstants.PlatformUserId);
    const newExpenseActivity = await expense.createActivity(activityType.COLLECTIVE_EXPENSE_CREATED, platformUser, {
      notify: false,
    });

    try {
      await PlatformSubscription.chargeExpense(expense);
    } catch (err) {
      logger.error(
        `Error while charging platform expense #${expense.id} to #${organization.id}: ${(err as Error).message}`,
      );
      await notify.collective(newExpenseActivity, {
        template: 'platform.billing.new.expense',
      });
    }
  }
}

if (require.main === module) {
  // Only run on the 1th of the month
  if (isProduction && new Date().getDate() !== 1 && !parseToBoolean(process.env.OFFCYCLE)) {
    console.log('OC_ENV is production and today is not the 1st of month, script aborted!');
    process.exit();
  } else if (parseToBoolean(process.env.SKIP_PLATFORM_BILLING)) {
    console.log('Skipping because SKIP_PLATFORM_BILLING is set.');
    process.exit();
  }

  if (DRY) {
    logger.warn('Running dry, changes are not going to be persisted to the DB.');
  }
  runCronJob('submit-platform-subscription-bills', () => run(defaultDate), 23 * 60 * 60);
}
