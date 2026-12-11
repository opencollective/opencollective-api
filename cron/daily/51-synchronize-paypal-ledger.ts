/**
 * A script to reconcile PayPal ledgers with the database. Implemented as a CRON job, bu can safely be run manually;
 * especially on longer period of time (we actually ran it to reconcile the ledger of 2022).
 */

import '../../server/env';

import { get, groupBy } from 'lodash';
import moment from 'moment';
import { QueryTypes } from 'sequelize';

import FEATURE from '../../server/constants/feature';
import OrderStatuses from '../../server/constants/order-status';
import logger from '../../server/lib/logger';
import { createRefundTransaction } from '../../server/lib/payments';
import { getHostsWithPayPalConnected, listPayPalTransactions } from '../../server/lib/paypal';
import { recordOrderProcessed } from '../../server/lib/recurring-contributions';
import { reportErrorToSentry, reportMessageToSentry } from '../../server/lib/sentry';
import { parseToBoolean } from '../../server/lib/utils';
import models, { Collective, sequelize } from '../../server/models';
import Transaction from '../../server/models/Transaction';
import { paypalRequestV2 } from '../../server/paymentProviders/paypal/api';
import { getRefundedPaypalFeeInHostCurrency, recordPaypalCapture } from '../../server/paymentProviders/paypal/payment';
import { PaypalCapture, PaypalTransactionSearchResult } from '../../server/types/paypal';
import { runCronJob } from '../utils';

const DISABLE_PAYPAL_SYNC = process.env.DISABLE_PAYPAL_SYNC ? parseToBoolean(process.env.DISABLE_PAYPAL_SYNC) : false;
const LIMITED_TO_HOST_SLUGS = process.env.HOST ? process.env.HOST.split(',') : null;
const EXCLUDED_HOST_SLUGS = process.env.EXCLUDED_HOST ? process.env.EXCLUDED_HOST.split(',') : null;
const START_DATE = process.env.START_DATE ? moment.utc(process.env.START_DATE) : moment.utc().subtract(2, 'day');
const END_DATE = process.env.END_DATE ? moment.utc(process.env.END_DATE) : moment(START_DATE).add(1, 'day');
const DRY_RUN = process.env.DRY_RUN ? parseToBoolean(process.env.DRY_RUN) : false;
const ONLY_CHECK_PAYPAL = process.env.ONLY_CHECK_PAYPAL ? parseToBoolean(process.env.ONLY_CHECK_PAYPAL) : false;

// Filter out transactions that are not related to contributions
// See https://developer.paypal.com/docs/transaction-search/transaction-event-codes/
const WATCHED_EVENT_TYPES = [
  // Subscription
  'T0002',
  // PayPal checkout. These ones are now necessarily recorded in the database, but before we moved to "AUTHORIZE" intent
  // instead of "CAPTURE" (in https://github.com/opencollective/opencollective-frontend/pull/8601) we got some cases where
  // the transactions were never recorded.
  'T0006',
];

// Refund/reversal event types to detect missing refunds directly from the transaction list
const REFUND_EVENT_TYPES = [
  'T1107', // Merchant-initiated payment refund
  'T1106', // PayPal-initiated payment reversal
];

// Ignore some hosts, usually because they haven't enabled transactions search API yet
const IGNORED_HOSTS = [
  // Checked again on 2026-04-15
  'dxura',
  'naarprdfw',
  'taon',
  'tts-miniature-wargames-collective',
  'secdsm',
  'deeptimewalk-cic',
];

/**
 * From a list of PayPal transactions, find the ones that are not recorded in the database.
 */
const getMissingTransactions = async (
  transactions: PaypalTransactionSearchResult['transaction_details'],
): Promise<PaypalTransactionSearchResult['transaction_details']> => {
  if (transactions.length === 0) {
    return [];
  }

  const groupedTransactions = groupBy(transactions, 'transaction_info.transaction_id');
  const results = await sequelize.query<{ paypalId: string }>(
    `
      SELECT *
      FROM UNNEST(ARRAY[:paypalIds]) "paypalId"
      WHERE NOT EXISTS (
        SELECT 1
        FROM "Transactions" t
        WHERE t."data" #>> '{paypalCaptureId}' = "paypalId"
          AND "deletedAt" IS NULL
      )
    `,
    {
      type: QueryTypes.SELECT,
      replacements: { paypalIds: Object.keys(groupedTransactions) },
    },
  );

  return results.map(r => groupedTransactions[r.paypalId][0]);
};

/**
 * Outgoing transactions (negative amount) are payments made by the host itself, e.g. a SaaS subscription it pays
 * with PayPal. They share the event codes of contributions but are not ours to record, and fetching their capture
 * fails with a 401 since the host is not the payee.
 */
const isIncomingTransaction = (transaction: PaypalTransactionSearchResult['transaction_details'][0]): boolean => {
  const amount = parseFloat(transaction.transaction_info.transaction_amount?.value);
  return !(amount < 0);
};

/**
 * Load subscription and all its associations. Returns null if the subscription is not found (it was likely created
 * outside the platform) and fails if it has missing associations.
 */
const loadDataForSubscription = async (paypalSubscriptionId: string | undefined, expectedHost: Collective) => {
  let subscription = await models.Subscription.findOne({ where: { paypalSubscriptionId }, paranoid: false });
  if (!subscription) {
    [subscription] = await sequelize.query(
      `SELECT * FROM "SubscriptionHistories" WHERE "paypalSubscriptionId" = :paypalSubscriptionId LIMIT 1`,
      {
        replacements: { paypalSubscriptionId },
        type: QueryTypes.SELECT,
        mapToModel: true,
        model: models.Subscription,
      },
    );
  }

  if (!subscription) {
    return null;
  }

  // Load associations
  const requiredAssociations = ['paymentMethod', 'createdByUser', 'collective', 'fromCollective'] as const;
  const order = await models.Order.findOne({
    paranoid: false,
    where: { SubscriptionId: subscription.id },
    include: requiredAssociations.map(association => ({ association, required: false, paranoid: false })),
  });

  if (!order) {
    throw new Error(`Could not find order for PayPal subscription ${paypalSubscriptionId} (#${subscription.id})`);
  }

  if (!requiredAssociations.every(association => order[association] && !order[association].deletedAt)) {
    const getAssociationStatus = (association: (typeof requiredAssociations)[number]) =>
      !order[association]
        ? `${association}: missing`
        : order[association].deletedAt
          ? `${association}: deleted`
          : `${association}: ok`;
    throw new Error(
      `Could not find all required associations for PayPal subscription ${paypalSubscriptionId} (subscription #${
        subscription.id
      }): ${requiredAssociations.map(getAssociationStatus).join(', ')}`,
    );
  } else if (
    subscription.deletedAt ||
    order.deletedAt ||
    !requiredAssociations.every(association => !order[association]!.deletedAt)
  ) {
    throw new Error(
      `Subscription ${subscription.id} has deleted entities, please restore them first: ${requiredAssociations.map(
        association => `${association}: ${Boolean(order[association])}`,
      )}`,
    );
  }

  // Check host
  const host = await order.collective!.getHostCollective();
  if (!host) {
    throw new Error(
      `Could not find host for PayPal subscription ${paypalSubscriptionId} (subscription #${subscription.id})`,
    );
  } else if (expectedHost.id !== host.id) {
    throw new Error(
      `Host mismatch for PayPal subscription ${paypalSubscriptionId} (subscription #${subscription.id}): expected ${expectedHost.slug}, got ${host.slug}`,
    );
  }

  return { subscription, order };
};

/**
 * Subscriptions are an easy case, we only need to record the capture
 */
const handleSubscriptionTransaction = async (
  host: Collective,
  transaction: PaypalTransactionSearchResult['transaction_details'][0],
  captureDetails: PaypalCapture,
) => {
  let data: Awaited<ReturnType<typeof loadDataForSubscription>>;
  const paypalSubscriptionId = transaction.transaction_info.paypal_reference_id;
  try {
    data = await loadDataForSubscription(paypalSubscriptionId, host);
  } catch (e) {
    logger.error(`Error while loading data for subscription ${paypalSubscriptionId}: ${(e as Error).message}`);
    reportErrorToSentry(e as Error, { extra: { paypalSubscriptionId, transaction } });
    return;
  }

  if (!data) {
    // The subscription could have been created outside the platform (hosts can use their PayPal account for other things)
    logger.warn(`Could not find subscription ${paypalSubscriptionId}, skipping`);
    reportMessageToSentry(`Could not find subscription for PayPal subscription transaction`, {
      extra: { hostSlug: host.slug, paypalSubscriptionId, transaction },
      feature: FEATURE.PAYPAL_DONATIONS,
      severity: 'warning',
    });
    return;
  }

  const { order, subscription } = data;

  const msg = `Record subscription transaction ${transaction.transaction_info.transaction_id} for order #${order.id}`;
  logger.info(DRY_RUN ? `DRY RUN: ${msg}` : msg);
  if (!DRY_RUN) {
    const captureDate = new Date(captureDetails.create_time);
    const isFirstPayment = subscription?.chargeNumber === 0;
    const dbTransaction = await recordPaypalCapture(order, captureDetails, {
      data: { recordedFrom: 'cron/daily/51-synchronize-paypal-ledger' },
      createdAt: captureDate,
    });

    if (subscription) {
      await subscription.update({ lastChargedAt: captureDate });
    }

    // If the capture is less than 48 hours old, send the thank you email
    await recordOrderProcessed(order, dbTransaction, {
      skipEmail: moment().diff(captureDate, 'hours') > 48,
      isFirstPayment,
    });
  }
};

/**
 * Records a checkout transaction
 */
const handleCheckoutTransaction = async (
  host: Collective,
  transaction: PaypalTransactionSearchResult['transaction_details'][0],
  captureDetails: PaypalCapture,
): Promise<void> => {
  const captureId = transaction.transaction_info.transaction_id;
  const order = await models.Order.findOne({
    where: { data: { paypalCaptureId: captureId } },
    include: [
      { association: 'collective', required: true, where: { HostCollectiveId: host.id } },
      { association: 'fromCollective' },
    ],
  });

  if (!order) {
    // The transaction could be something that happened outside the platform, just log a warning
    reportMessageToSentry(`Could not find order for PayPal capture ${captureId}`, {
      extra: { hostSlug: host.slug, captureDetails, transaction },
      feature: FEATURE.PAYPAL_DONATIONS,
      severity: 'warning',
    });
    return;
  }

  const msg = `Record checkout transaction ${transaction.transaction_info.transaction_id} for order #${order.id}`;
  logger.info(DRY_RUN ? `DRY RUN: ${msg}` : msg);
  if (!DRY_RUN) {
    const captureDate = new Date(captureDetails.create_time);
    const dbTransaction = await recordPaypalCapture(order, captureDetails, {
      data: { recordedFrom: 'cron/daily/51-synchronize-paypal-ledger' },
      createdAt: captureDate,
    });

    if (order.status !== OrderStatuses.PAID) {
      await order.update({ status: OrderStatuses.PAID, processedAt: captureDate });

      // If the capture is less than 48 hours old, send the thank you email
      await recordOrderProcessed(order, dbTransaction, {
        skipEmail: moment().diff(captureDate, 'hours') > 48,
      });
    }
  }
};

type MissingPaypalRefund = {
  dbTransaction: Transaction;
  eventCode: string;
  paypalPayload: Record<string, unknown>;
};

/**
 * From a full list of PayPal transactions for the period, find refund/reversal events (T1107/T1106)
 * whose corresponding contribution is recorded in the database but has no refund entry yet.
 *
 * Both T1107 (merchant refund) and T1106 (PayPal-initiated reversal) carry the original capture ID
 * in `paypal_reference_id` (type TXN), and both use `transaction_id` as the refund/reversal ID
 * queryable via `payments/refunds/{id}`. PayPal creates a Refund resource for both cases.
 */
const getMissingRefundTransactions = async (
  transactions: PaypalTransactionSearchResult['transaction_details'],
  host: Collective,
): Promise<MissingPaypalRefund[]> => {
  // Keep only refund events that reference an original capture via a TXN reference
  const refundTransactions = transactions.filter(
    t =>
      REFUND_EVENT_TYPES.includes(t.transaction_info.transaction_event_code) &&
      t.transaction_info.paypal_reference_id_type === 'TXN' &&
      t.transaction_info.paypal_reference_id,
  );

  if (!refundTransactions.length) {
    return [];
  }

  // Map original capture ID -> refund transaction (transaction_id = the refund ID)
  const refundByOriginalCaptureId = Object.fromEntries(
    refundTransactions.map(t => [t.transaction_info.paypal_reference_id, t]),
  );
  const captureIds = Object.keys(refundByOriginalCaptureId);

  // Find DB contributions whose paypalCaptureId is one of those original capture IDs
  // and that have no refund recorded yet.
  //
  // We intentionally split this into two separate queries. Combining the paypalCaptureId
  // lookup with the type/kind/isRefund filters in a single query causes the planner to
  // perform a BitmapAnd with the CollectiveId-type index (~6M rows, ~700ms), because the
  // statistics on the transactions__data_paypal_capture_id partial index over-estimate its
  // row count by ~30,000x and make the extra bitmap look worthwhile. Isolating the
  // paypalCaptureId conditions in step 1 lets the planner use that index alone.

  // Step 1: use the paypalCaptureId partial index in isolation to get matching TransactionGroups.
  const transactionGroupRows = await sequelize.query<{ TransactionGroup: string }>(
    `SELECT DISTINCT "TransactionGroup"
     FROM "Transactions"
     WHERE data #>> '{paypalCaptureId}' IS NOT NULL
       AND data #>> '{paypalCaptureId}' IN (:captureIds)
       AND "deletedAt" IS NULL
    `,
    { type: QueryTypes.SELECT, replacements: { captureIds } },
  );

  if (!transactionGroupRows.length) {
    return [];
  }

  // Step 2: retrieve the CREDIT/CONTRIBUTION rows for those groups.
  const transactionGroups = transactionGroupRows.map(r => r.TransactionGroup);
  const dbTransactions = await models.Transaction.findAll({
    where: {
      TransactionGroup: transactionGroups,
      type: 'CREDIT',
      kind: 'CONTRIBUTION',
      isRefund: false,
      RefundTransactionId: null,
    },
  });

  const result: MissingPaypalRefund[] = [];
  for (const dbTransaction of dbTransactions) {
    const captureId = (dbTransaction.data as { paypalCaptureId?: string }).paypalCaptureId;
    const paypalEvent = refundByOriginalCaptureId[captureId];
    const eventCode = paypalEvent.transaction_info.transaction_event_code;
    // For both T1107 (merchant refund) and T1106 (PayPal reversal), transaction_id is the refund ID.
    const refundId = paypalEvent.transaction_info.transaction_id;

    let paypalPayload: Record<string, unknown>;
    try {
      paypalPayload = await paypalRequestV2(`payments/refunds/${refundId}`, host, 'GET');
    } catch (e) {
      logger.error(`Error fetching refund ${refundId} for capture ${captureId}: ${(e as Error).message}`);
      reportErrorToSentry(e as Error, {
        extra: { transactionId: dbTransaction.id, captureId, refundId, hostSlug: host.slug, eventCode },
      });
      continue;
    }

    result.push({ dbTransaction, eventCode, paypalPayload });
  }

  return result;
};

/**
 * Split a given period in chunks of `nbOfDays` days
 */
const getDateChunks = (fromDate: moment.Moment, toDate: moment.Moment, nbOfDays = 30) => {
  const dateChunks = [];
  let chunkFromDate = fromDate.clone();
  while (chunkFromDate.isBefore(toDate)) {
    dateChunks.push({ fromDate: chunkFromDate.clone(), toDate: chunkFromDate.clone().add(nbOfDays, 'days') });
    chunkFromDate = chunkFromDate.add(nbOfDays, 'days');
  }

  // Make sure end date for last chunk is not after `toDate`
  dateChunks[dateChunks.length - 1].toDate = toDate;

  return dateChunks;
};

const processHost = async (host: Collective, periodStart: moment.Moment, periodEnd: moment.Moment) => {
  // PayPal doesn't let you fetch date ranges greater than 31 days, so we're splitting the date range in chunks
  for (const { fromDate, toDate } of getDateChunks(periodStart, periodEnd)) {
    let currentPage = 1;
    let totalPages;
    let transactions;
    let fullResponse;

    logger.info(`Fetching transactions between ${fromDate.format('YYYY-MM-DD')} and ${toDate.format('YYYY-MM-DD')}...`);
    do {
      // Fetch all (paginated) transactions from PayPal for this date range
      try {
        ({ fullResponse, transactions, currentPage, totalPages } = await listPayPalTransactions(
          host,
          fromDate,
          toDate,
          {
            transactionStatus: 'S', // Successful transactions
            fields: 'transaction_info',
            currentPage,
          },
        ));
        if (ONLY_CHECK_PAYPAL) {
          return;
        }
      } catch (e) {
        if ((e as Error).message.includes('Authorization failed due to insufficient permissions')) {
          reportMessageToSentry(`PayPal: Skipping @${host.slug} because Transactions Search API is not enabled`, {
            extra: { fullResponse, fromDate, toDate, currentPage, totalPages },
            feature: FEATURE.PAYPAL_DONATIONS,
            severity: 'warning',
          });
          return;
        } else {
          reportErrorToSentry(e as Error, {
            extra: { fullResponse, fromDate, toDate, currentPage, totalPages },
            feature: FEATURE.PAYPAL_DONATIONS,
            severity: 'error',
          });
          return;
        }
      }

      if (!transactions) {
        if (fullResponse?.['total_items'] !== 0) {
          reportMessageToSentry(`Empty response from PayPal sync job while total items is not 0`, {
            extra: { fullResponse, fromDate, toDate, currentPage, totalPages },
            feature: FEATURE.PAYPAL_DONATIONS,
            severity: 'warning',
          });
        }
        break;
      }

      const filteredTransactions = transactions.filter(
        t => WATCHED_EVENT_TYPES.includes(t.transaction_info.transaction_event_code) && isIncomingTransaction(t),
      );

      // Print period
      logger.info(
        `Page ${currentPage}/${totalPages}: Analyzing ${filteredTransactions.length} of ${transactions.length} transactions...`,
      );

      // Find out which transactions are missing from the database (if any)
      const missingTransactions = await getMissingTransactions(filteredTransactions);
      if (!missingTransactions.length) {
        logger.info(`✓ No missing transactions on page ${currentPage}/${totalPages}`);
      } else {
        // Fetch missing transactions details from PayPal
        logger.info(`${missingTransactions.length} transactions seems missing from @${host.slug}'s ledger`);
      }

      for (const transaction of missingTransactions) {
        let captureDetails;
        const captureUrl = `payments/captures/${transaction.transaction_info.transaction_id}`;
        try {
          captureDetails = (await paypalRequestV2(captureUrl, host, 'GET')) as PaypalCapture;
        } catch (e) {
          logger.error(
            `Error while fetching capture details for ${transaction.transaction_info.transaction_id}: ${(e as Error).message}`,
          );
          reportErrorToSentry(e as Error, { extra: { transaction, hostSlug: host.slug } });
          continue;
        }

        if (captureDetails.status !== 'COMPLETED') {
          // If status is REFUNDED, we should ideally record the transaction + its refund (not scoped yet)
          logger.debug(
            `Capture ${transaction.transaction_info.transaction_id} is ${captureDetails.status}, skipping...`,
          );
          continue;
        }

        // Handle the transaction differently based on its type
        try {
          if (transaction.transaction_info.transaction_event_code === 'T0002') {
            await handleSubscriptionTransaction(host, transaction, captureDetails);
          } else if (transaction.transaction_info.transaction_event_code === 'T0006') {
            await handleCheckoutTransaction(host, transaction, captureDetails);
          }
        } catch (e) {
          logger.error(
            `Error while recording PayPal transaction ${transaction.transaction_info.transaction_id}: ${(e as Error).message}`,
          );
          reportErrorToSentry(e as Error, {
            extra: { transaction, hostSlug: host.slug },
            feature: FEATURE.PAYPAL_DONATIONS,
          });
        }
      }

      // Find out which transactions are refunded/reversed on PayPal but still marked as paid in the database.
      // We pass the full unfiltered list so that T1107/T1106 events (excluded from filteredTransactions)
      // are visible to the function.
      const paypalRefundedTransactions = await getMissingRefundTransactions(transactions, host);
      for (const { dbTransaction: transaction, eventCode, paypalPayload } of paypalRefundedTransactions) {
        const isReversal = eventCode === 'T1106';
        const refundedPaypalFee = getRefundedPaypalFeeInHostCurrency(
          transaction,
          get(paypalPayload, 'seller_payable_breakdown.paypal_fee.value', '0.00') as string,
        );

        // Flag partial refunds/reversals for manual investigation. PayPal returns the refunded amount in the
        // capture currency, so convert it to the host currency before comparing it with the ledger.
        const totalRefundedCents = getRefundedPaypalFeeInHostCurrency(
          transaction,
          get(paypalPayload, 'seller_payable_breakdown.total_refunded_amount.value', '0') as string,
        );
        const originalProcessorFee = Math.abs(
          transaction.paymentProcessorFeeInHostCurrency ||
            (await transaction.getPaymentProcessorFeeTransaction())?.amountInHostCurrency ||
            0,
        );
        const expectedMinRefund = transaction.amountInHostCurrency - Math.abs(originalProcessorFee);
        if (totalRefundedCents < expectedMinRefund) {
          reportMessageToSentry(`PayPal partial ${isReversal ? 'reversal' : 'refund'} detected`, {
            extra: {
              transactionId: transaction.id,
              expectedMinRefund,
              totalRefundedCents,
            },
            feature: FEATURE.PAYPAL_DONATIONS,
            severity: 'error',
          });
          continue;
        }

        const msg = `Record missing ${isReversal ? 'reversal' : 'refund'} for PayPal capture ${(transaction.data as { paypalCaptureId?: string }).paypalCaptureId} (transaction #${transaction.id})`;
        logger.info(DRY_RUN ? `DRY RUN: ${msg}` : msg);
        if (!DRY_RUN) {
          try {
            await createRefundTransaction(
              transaction,
              refundedPaypalFee,
              { paypalResponse: paypalPayload, isRefundedFromPayPal: true },
              null,
            );
          } catch (e) {
            logger.error(`Error while recording refund for transaction #${transaction.id}: ${(e as Error).message}`);
            reportErrorToSentry(e as Error, {
              extra: { transactionId: transaction.id, hostSlug: host.slug },
              feature: FEATURE.PAYPAL_DONATIONS,
            });
          }
        }
      }
    } while (currentPage++ < totalPages);
  }

  logger.info(`✓ All done with @${host.slug}`);
};

export const run = async () => {
  if (DISABLE_PAYPAL_SYNC) {
    logger.info('PayPal sync is disabled, skipping...');
    return;
  }

  const hostsWithPayPal = await getHostsWithPayPalConnected({ onlyPaymentsEnabled: true });
  const fromDate = START_DATE.startOf('day');
  const toDate = END_DATE.endOf('day');
  const hostsToIgnore = [...IGNORED_HOSTS, ...(EXCLUDED_HOST_SLUGS || [])];
  const hostsToProcess = LIMITED_TO_HOST_SLUGS
    ? hostsWithPayPal.filter(h => LIMITED_TO_HOST_SLUGS.includes(h.slug))
    : hostsWithPayPal.filter(h => !hostsToIgnore.includes(h.slug));

  if (!hostsToProcess.length) {
    logger.info('No hosts to process');
    return;
  } else if (!fromDate || !toDate || fromDate.isAfter(toDate)) {
    logger.error(`Invalid date range: ${fromDate} - ${toDate}`);
    return;
  }

  logger.info(`Starting reconciliation job for PayPal transactions between ${fromDate} and ${toDate}`);
  for (let i = 0; i < hostsToProcess.length; i++) {
    const host = hostsToProcess[i];
    logger.info(`\n==== Processing host ${i + 1}/${hostsToProcess.length}: ${host.slug} ====`);
    await processHost(host, fromDate, toDate);
  }
};

if (require.main === module) {
  runCronJob('synchronize-paypal-ledger', run, 24 * 60 * 60, { feature: FEATURE.PAYPAL_DONATIONS });
}
