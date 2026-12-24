import assert from 'assert';

import config from 'config';
import { Request } from 'express';
import { omit, pick, toString } from 'lodash';

import activities from '../../constants/activities';
import { Service } from '../../constants/connected-account';
import type { SupportedCurrency } from '../../constants/currencies';
import expenseStatus from '../../constants/expense-status';
import FEATURE from '../../constants/feature';
import { TransactionKind } from '../../constants/transaction-kind';
import { TransactionTypes } from '../../constants/transactions';
import { roundCentsAmount } from '../../lib/currency';
import logger from '../../lib/logger';
import { lockUntilResolved, MutexLockError } from '../../lib/mutex';
import { createRefundTransaction } from '../../lib/payments';
import { reportErrorToSentry, reportMessageToSentry } from '../../lib/sentry';
import { ErrorType, MetricEvent, MetricFlow, MetricProvider, recordPaymentOutcome } from '../../lib/sentry/metrics';
import { createTransactionsFromPaidExpense } from '../../lib/transactions';
import { getQuote, getTransfer, verifyEvent } from '../../lib/transferwise';
import { parseToBoolean } from '../../lib/utils';
import { wiseIdsEqual } from '../../lib/wise-id';
import models, { type User } from '../../models';
import { PayoutMethodTypes } from '../../models/PayoutMethod';
import {
  ExpenseDataQuoteV3,
  QuoteV2PaymentOption,
  QuoteV3PaymentOption,
  TransferRefundEvent,
  TransferStateChangeEvent,
} from '../../types/transferwise';

export async function handleTransferStateChange(event: TransferStateChangeEvent): Promise<void> {
  const isUsingTransferRefundHandler = parseToBoolean(config.transferwise.useTransferRefundHandler);

  // This state is emitted right after a transfer is created and is waiting to be funded (e.g. a transfer added to a
  // batch group, or a direct transfer before it is funded). At this point the expense is still APPROVED or
  // SCHEDULED_FOR_PAYMENT, so there is nothing to do yet. Bail early to avoid the misleading
  // "Could not find related Expense" log for transfers that are not (yet) linked to a PROCESSING/PAID expense.
  if (event.data.current_state === 'incoming_payment_waiting') {
    return;
  }

  const expense = await models.Expense.findOne({
    where: {
      status: [expenseStatus.PROCESSING, expenseStatus.PAID],
      data: { transfer: { id: toString(event.data.resource.id) } },
    },
    include: [
      { model: models.Collective, as: 'host' },
      { model: models.User, as: 'User' },
    ],
  });

  if (!expense) {
    // This is probably some other transfer not executed through our platform.
    logger.debug('Wise: Could not find related Expense, ignoring event.', event);
    return;
  }

  const MUTEX_LOCK_KEY = `wise-webhook-${expense.id}`;
  return lockUntilResolved(MUTEX_LOCK_KEY, async () => {
    await expense.reload();
    const connectedAccount = await expense.host!.getAccountForPaymentProvider(Service.TRANSFERWISE, {
      throwIfMissing: false,
    });

    let transfer;
    if (!connectedAccount) {
      logger.error(`Wise: No connected account found for host ${expense.host!.slug}.`);
      transfer = expense.data.transfer;
    } else {
      transfer = await getTransfer(connectedAccount, event.data.resource.id).catch(e => {
        logger.error(`Wise: Failed to fetch transfer ${event.data.resource.id} from Wise`, e);
        return expense.data.transfer;
      });
    }

    // Without a connected account, we can't check the saved payment option against what Wise applied
    const reportUnconfirmedAmounts = () => {
      if (!connectedAccount) {
        reportMessageToSentry(
          `Wise: recorded expense #${expense.id} without confirming its fee and amount with Wise (no connected account)`,
          {
            severity: 'error',
            feature: FEATURE.TRANSFERWISE,
            extra: {
              expenseId: expense.id,
              hostId: expense.host!.id,
              transferId: event.data.resource.id,
              paymentOption: expense.data.paymentOption,
            },
          },
        );
      }
    };

    const transaction = await models.Transaction.findOne({
      where: {
        ExpenseId: expense.id,
        data: { transfer: { id: toString(event.data.resource.id) } },
      },
    });
    if (
      transaction &&
      expense.status === expenseStatus.PROCESSING &&
      event.data.current_state === 'outgoing_payment_sent'
    ) {
      logger.info(`Wise: Transfer sent, marking expense as paid.`, event);
      reportUnconfirmedAmounts();
      // Mark Expense as Paid, create activity and send notifications
      await expense.markAsPaid({ paidAt: transaction.clearedAt || transaction.createdAt });

      // Terminal success of the payout attempt (the state/status guards above make redeliveries no-ops)
      recordPaymentOutcome({
        provider: MetricProvider.WISE,
        flow: MetricFlow.PAYOUT,
        method: expense.PayoutMethod?.type ?? PayoutMethodTypes.BANK_ACCOUNT,
        outcome: MetricEvent.SUCCEEDED,
      });
    } else if (expense.status === expenseStatus.PROCESSING && event.data.current_state === 'outgoing_payment_sent') {
      logger.info(`Wise: Transfer sent, marking expense as paid and creating transactions.`, event);
      const feesInHostCurrency = (expense.data.feesInHostCurrency || {}) as {
        paymentProcessorFeeInHostCurrency: number;
        hostFeeInHostCurrency: number;
        platformFeeInHostCurrency: number;
      };

      let paymentOption = expense.data.paymentOption as QuoteV2PaymentOption | QuoteV3PaymentOption;
      // Fetch up-to-date quote to check if payment option has changed. The host may have disconnected Wise since the
      // payment was made, in which case we keep the payment option saved at that time.
      if (connectedAccount) {
        const quote = await getQuote(connectedAccount, transfer.quoteUuid);
        assert(quote, 'Failed to fetch quote from Wise');
        const wisePaymentOption = quote.paymentOptions.find(p => p.payIn === 'BALANCE' && p.payOut === quote.payOut);
        if (
          // Check if existing quote is QuoteV3
          'price' in paymentOption &&
          // Check if the priceDecisionReferenceId has changed
          paymentOption.price.priceDecisionReferenceId !== wisePaymentOption.price?.priceDecisionReferenceId
        ) {
          logger.warn(`Wise: updated the payment option for expense ${expense.id}, updating existing values...`);
          paymentOption = wisePaymentOption;
          const expenseDataQuote = { ...omit(quote, ['paymentOptions']), paymentOption } as ExpenseDataQuoteV3;
          await expense.update({ data: { ...expense.data, quote: expenseDataQuote, paymentOption } });
        }
      }

      // Wise amounts are in the currency of the quote, which can differ from the host's if it changed since the payment
      const quoteCurrency = (paymentOption.sourceCurrency || expense.host!.currency) as SupportedCurrency;
      const quoteToHostFxRate = await models.Transaction.getFxRate(quoteCurrency, expense.host!.currency);

      if (expense.host?.settings?.transferwise?.ignorePaymentProcessorFees) {
        // TODO: We should not just ignore fees, they should be recorded as a transaction from the host to the collective
        // See https://github.com/opencollective/opencollective/issues/5113
        feesInHostCurrency.paymentProcessorFeeInHostCurrency = 0;
      } else {
        feesInHostCurrency.paymentProcessorFeeInHostCurrency = roundCentsAmount(
          paymentOption.fee.total * 100 * quoteToHostFxRate,
          expense.host!.currency,
        );
      }

      const hostAmount =
        quoteToHostFxRate *
        (expense.feesPayer === 'PAYEE'
          ? paymentOption.sourceAmount
          : paymentOption.sourceAmount - paymentOption.fee.total);
      assert(hostAmount, 'Expense is missing paymentOption information');
      const expenseToHostRate = hostAmount ? (hostAmount * 100) / expense.amount : 'auto';

      // This will detect that payoutMethodType=BANK_ACCOUNT and set service=wise AND type=bank_transfer
      await expense.setAndSavePaymentMethodIfMissing();

      await createTransactionsFromPaidExpense(expense.host!, expense, feesInHostCurrency, expenseToHostRate, {
        ...pick(expense.data, ['fund']),
        transfer,
        clearedAt: event.data?.occurred_at && new Date(event.data.occurred_at),
      });
      reportUnconfirmedAmounts();
      await expense.update({ data: { ...expense.data, feesInHostCurrency, transfer } });

      const paidAt = (event.data?.occurred_at && new Date(event.data.occurred_at)) || new Date();
      // Mark Expense as Paid, create activity and send notifications
      await expense.markAsPaid({ paidAt });

      // Terminal success of the payout attempt (the status guard above makes redeliveries no-ops)
      recordPaymentOutcome({
        provider: MetricProvider.WISE,
        flow: MetricFlow.PAYOUT,
        method: expense.PayoutMethod?.type ?? PayoutMethodTypes.BANK_ACCOUNT,
        outcome: MetricEvent.SUCCEEDED,
      });
    }
    // Legacy refund handler
    else if (
      !isUsingTransferRefundHandler &&
      (expense.status === expenseStatus.PROCESSING || expense.status === expenseStatus.PAID) &&
      (event.data.current_state === 'funds_refunded' || event.data.current_state === 'cancelled')
    ) {
      logger.info(`Wise: Transfer failed, setting status to error and refunding existing transactions.`, event);
      const transaction = await models.Transaction.findOne({
        where: {
          ExpenseId: expense.id,
          RefundTransactionId: null,
          kind: TransactionKind.EXPENSE,
          isRefund: false,
          data: { transfer: { id: toString(event.data.resource.id) } },
        },
        include: [{ model: models.Expense }],
      });
      if (transaction) {
        await createRefundTransaction(transaction, transaction.paymentProcessorFeeInHostCurrency, null, expense.User);
        logger.info(`Wise: Refunded transactions for Wise transfer #${event.data.resource.id}.`);
      } else {
        logger.info(`Wise: Wise transfer #${event.data.resource.id} has no transactions, skipping refund.`);
      }
      await expense.update({ data: { ...expense.data, transfer } });
      await expense.setError(expense.lastEditedById);
      await expense.createActivity(activities.COLLECTIVE_EXPENSE_ERROR, null, { isSystem: true, event });

      // Terminal failure of the payout attempt (the expense lookup above skips already-errored expenses)
      recordPaymentOutcome({
        provider: MetricProvider.WISE,
        flow: MetricFlow.PAYOUT,
        method: expense.PayoutMethod?.type ?? PayoutMethodTypes.BANK_ACCOUNT,
        outcome: MetricEvent.FAILED,
        errorType:
          event.data.current_state === 'funds_refunded' ? ErrorType.FUNDS_REFUNDED : ErrorType.TRANSFER_CANCELLED,
      });
    } else if (
      isUsingTransferRefundHandler &&
      expense.status === expenseStatus.PROCESSING &&
      event.data.current_state === 'cancelled'
    ) {
      logger.info(`Wise: Transfer failed, setting status to error.`, event);
      await expense.update({ data: { ...expense.data, transfer } });
      await expense.setError(expense.lastEditedById);
      await expense.createActivity(activities.COLLECTIVE_EXPENSE_ERROR, null, { isSystem: true, event });

      // Terminal failure of the payout attempt (the status guard makes redeliveries no-ops)
      recordPaymentOutcome({
        provider: MetricProvider.WISE,
        flow: MetricFlow.PAYOUT,
        method: expense.PayoutMethod?.type ?? PayoutMethodTypes.BANK_ACCOUNT,
        outcome: MetricEvent.FAILED,
        errorType: ErrorType.TRANSFER_CANCELLED,
      });
    }
  });
}

const handleTransferRefund = async (event: TransferRefundEvent): Promise<void> => {
  const isUsingTransferRefundHandler = parseToBoolean(config.transferwise.useTransferRefundHandler);
  if (!isUsingTransferRefundHandler) {
    logger.debug('Wise: Ignoring refund event, transfers#refund handler is disabled.', event);
    return;
  }

  const transferId = event.data.resource.id;
  const refundWiseEventTimestamp = event.data.occurred_at;
  const expense = await models.Expense.findOne({
    where: {
      status: [expenseStatus.PROCESSING, expenseStatus.PAID, expenseStatus.ERROR],
      data: { transfer: { id: toString(event.data.resource.id) } },
    },
    include: [
      {
        model: models.Collective,
        as: 'collective',
        include: [{ model: models.Collective, as: 'host', required: true }],
        required: true,
      },
      { model: models.User, as: 'User' },
      { model: models.Transaction },
    ],
  });

  if (!expense) {
    // This is probably some other transfer not executed through our platform.
    logger.warn('Wise: Could not find related Expense, ignoring transferwise event.', event);
    return;
  } else if (expense.data.refundWiseEventTimestamp === refundWiseEventTimestamp) {
    logger.debug('Wise: Ignoring duplicate refund event.', event);
    return;
  }

  const MUTEX_LOCK_KEY = `wise-webhook-${expense.id}`;
  return lockUntilResolved(MUTEX_LOCK_KEY, async () => {
    await expense.reload();
    // A concurrent delivery of the same event may have been processed while we were waiting for the lock
    if (expense.data.refundWiseEventTimestamp === refundWiseEventTimestamp) {
      logger.debug('Wise: Ignoring duplicate refund event.', event);
      return;
    }

    const collective = expense.collective!;
    const host = collective.host!;

    const refundCurrency = event.data.resource.refund_currency;
    if (refundCurrency !== expense.data.transfer!.sourceCurrency) {
      // This condition is guaranteed by Wise, but we should still check it
      // Can we recover from this? How to infer the correct FX Rate so we know if this is a partial refund or not?
      logger.warn('Wise: Refund currency does not match transfer source currency', event);
      throw new Error('Refund currency does not match transfer source currency.');
    }

    const refundedAmount = event.data.resource.refund_amount;
    const sourceAmount = expense.data.transfer!.sourceValue;
    const relatedTransferTransactions = expense.Transactions!.filter(t =>
      wiseIdsEqual(t.data?.transfer?.id, transferId),
    );
    const hasTransactions = relatedTransferTransactions.some(t => t.kind === TransactionKind.EXPENSE);

    if (hasTransactions) {
      assert.equal(refundCurrency, host.currency, 'Refund currency does not match host currency');
      const creditTransaction = relatedTransferTransactions.find(
        t => t.type === TransactionTypes.CREDIT && t.kind === TransactionKind.EXPENSE,
      );
      assert(creditTransaction, 'Could not find related CREDIT transaction');
      const paymentProcessorFee = expense.data.paymentOption!.fee.total;
      if (refundedAmount < sourceAmount) {
        logger.verbose('Wise: Paid Expense was partially refunded', event);
        const difference = sourceAmount - refundedAmount;
        const paymentProcessorFee = expense.data.paymentOption!.fee.total;
        await createRefundTransaction(
          creditTransaction,
          roundCentsAmount((paymentProcessorFee - difference) * 100, host.currency),
          pick(creditTransaction.data, ['transfer']),
          expense.User as User | null,
        );
      } else {
        logger.verbose('Wise: Paid Expense was fully refunded', event);
        await createRefundTransaction(
          creditTransaction,
          roundCentsAmount(paymentProcessorFee * 100, host.currency),
          pick(creditTransaction.data, ['transfer']),
          expense.User as User | null,
        );
      }

      await expense.update({ data: { ...expense.data, refundWiseEventTimestamp, refundEvent: event } });
      await Promise.all(
        relatedTransferTransactions.map(t => t.update({ data: { ...t.data, refundWiseEventTimestamp } })),
      );
      if (expense.status !== expenseStatus.ERROR) {
        await expense.setError(expense.lastEditedById);
        await expense.createActivity(activities.COLLECTIVE_EXPENSE_ERROR, null, { isSystem: true, event });

        // Terminal failure of the payout attempt (the status guard makes redeliveries no-ops)
        recordPaymentOutcome({
          provider: MetricProvider.WISE,
          flow: MetricFlow.PAYOUT,
          method: expense.PayoutMethod?.type ?? PayoutMethodTypes.BANK_ACCOUNT,
          outcome: MetricEvent.FAILED,
          errorType: ErrorType.FUNDS_REFUNDED,
        });
      }
    } else {
      if (refundedAmount < sourceAmount) {
        logger.verbose(
          'Wise: Expense was never marked as Paid and it was just partially refunded, creating Payment Processor Fee transaction',
          event,
        );
        assert.equal(refundCurrency, host.currency, 'Refund currency does not match host currency');
        const hostCurrency = host.currency;
        const difference = sourceAmount - refundedAmount;
        const paymentProcessorFeeInHostCurrency = difference * 100;
        const hostCurrencyFxRate = await models.Transaction.getFxRate(collective.currency, hostCurrency);
        await models.Transaction.createPaymentProcessorFeeTransactions({
          amount: 0,
          paymentProcessorFeeInHostCurrency,
          currency: collective.currency,
          hostCurrencyFxRate,
          hostCurrency,
          CollectiveId: expense.CollectiveId,
          ExpenseId: expense.id,
          HostCollectiveId: host.id,
          PayoutMethodId: expense.PayoutMethodId,
        });
        await expense.update({ data: { ...expense.data, refundWiseEventTimestamp, refundEvent: event } });
        if (expense.status !== expenseStatus.ERROR) {
          await expense.setError(expense.lastEditedById);
          await expense.createActivity(activities.COLLECTIVE_EXPENSE_ERROR, null, { isSystem: true, event });

          // Terminal failure of the payout attempt (the status guard makes redeliveries no-ops)
          recordPaymentOutcome({
            provider: MetricProvider.WISE,
            flow: MetricFlow.PAYOUT,
            method: expense.PayoutMethod?.type ?? PayoutMethodTypes.BANK_ACCOUNT,
            outcome: MetricEvent.FAILED,
            errorType: ErrorType.FUNDS_REFUNDED,
          });
        }
      } else {
        logger.verbose('Wise: Expense was never marked as Paid, marking it as error', event);
        await expense.update({ data: { ...expense.data, refundWiseEventTimestamp, refundEvent: event } });
        if (expense.status !== expenseStatus.ERROR) {
          await expense.setError(expense.lastEditedById);
          await expense.createActivity(activities.COLLECTIVE_EXPENSE_ERROR, null, { isSystem: true, event });

          // Terminal failure of the payout attempt (the status guard makes redeliveries no-ops)
          recordPaymentOutcome({
            provider: MetricProvider.WISE,
            flow: MetricFlow.PAYOUT,
            method: expense.PayoutMethod?.type ?? PayoutMethodTypes.BANK_ACCOUNT,
            outcome: MetricEvent.FAILED,
            errorType: ErrorType.FUNDS_REFUNDED,
          });
        }
      }
    }
  });
};

async function webhook(req: Request & { rawBody: string }): Promise<void> {
  const event = verifyEvent(req);

  try {
    switch (event.event_type) {
      case 'transfers#state-change':
        await handleTransferStateChange(event as TransferStateChangeEvent);
        break;
      case 'transfers#refund':
        await handleTransferRefund(event as TransferRefundEvent);
        break;
      default:
        logger.debug('Wise: Ignoring unknown event.', event.event_type);
        break;
    }
  } catch (error) {
    if (error instanceof MutexLockError) {
      // Another delivery for the same expense is being processed (Wise sends several state changes at once, and
      // a lock can outlive a restarted dyno until it expires). The caller answers with a retryable status and
      // Wise delivers the event again later, so there is nothing to report (OC-API-7DZ).
      logger.warn(`Wise: ${error.message}, the event will be retried by Wise`);
      throw error;
    }

    logger.error('Wise: Error processing event', error);
    reportErrorToSentry(error as Error, { extra: { event }, feature: FEATURE.TRANSFERWISE });
    throw error;
  }
}

export default webhook;
