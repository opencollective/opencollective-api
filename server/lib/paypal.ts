/* eslint-disable camelcase */
import paypal from '@paypal/payouts-sdk';
import { TokenCache } from '@paypal/payouts-sdk/lib/core/token_cache';
import config from 'config';
import express from 'express';
import { difference, find } from 'lodash';
import moment from 'moment';

import { Collective, ConnectedAccount, Op, sequelize } from '../models';
import { paypalRequest } from '../paymentProviders/paypal/api';
import {
  PayoutBatchDetails,
  PayoutError,
  PayoutItemDetails,
  PayoutRequestBody,
  PayoutRequestResult,
  PaypalTransactionSearchResult,
  PaypalWebhook,
  PaypalWebhookEventType,
  PaypalWebhookPatch,
} from '../types/paypal';

import { floatAmountToCents } from './currency';
import { crypto } from './encryption';
import logger from './logger';

const getPaypalWebhookUrl = (host: Collective) => {
  if (config.env === 'development') {
    // localhost URLs are not supported by PayPal
    // Start this with: smee -u https://smee.io/opencollective-paypal-dev-testing-9805 -p 3060 -P /webhooks/paypal/9805
    // (replace 9805 with the host id)
    return `https://smee.io/opencollective-paypal-dev-testing-${host.id}`;
  } else {
    return `${config.host.api}/webhooks/paypal/${host.id}`;
  }
};

const parseError = (e: Error) => {
  try {
    return JSON.parse(e.message).message;
  } catch {
    return e.message;
  }
};

const getPayPalClient = ({
  token,
  clientId,
}: Partial<ConnectedAccount>): ReturnType<typeof paypal.core.PayPalHttpClient> => {
  const environment =
    config.env === 'production'
      ? new paypal.core.LiveEnvironment(clientId, token)
      : new paypal.core.SandboxEnvironment(clientId, token);

  const client = new paypal.core.PayPalHttpClient(environment);
  // One access token per client ID and secret
  client._cache = TokenCache.cacheForEnvironment({ clientId: `${clientId}_${crypto.hash(token!)}` });
  return client;
};

const executeRequest = async <T>(
  connectedAccount: ConnectedAccount,
  request: PayoutRequestBody | Record<string, unknown>,
): Promise<T> => {
  const client = getPayPalClient(connectedAccount);
  const response = await client.execute(request);
  return response.result as T;
};

export const executePayouts = async (
  connectedAccount: ConnectedAccount,
  requestBody: PayoutRequestBody,
): Promise<PayoutRequestResult | PayoutError> => {
  const request = new paypal.payouts.PayoutsPostRequest();
  request.requestBody(requestBody);
  try {
    return await executeRequest<PayoutRequestResult>(connectedAccount, request);
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode) {
      // Try to parse and return PayoutError
      try {
        const parsedError = JSON.parse((e as Error).message);
        if (parsedError !== null && typeof parsedError === 'object') {
          return parsedError;
        }
      } catch {
        // Not an expected PayoutError, fallback to probable runtime error
      }
      throw e;
    }
    throw e;
  }
};

export const getBatchInfo = async (
  connectedAccount: ConnectedAccount,
  batchId: string,
): Promise<PayoutBatchDetails> => {
  const request = new paypal.payouts.PayoutsGetRequest(batchId);
  request.page(1);
  request.pageSize(100);
  request.totalRequired(true);
  return executeRequest<PayoutBatchDetails>(connectedAccount, request);
};

/**
 * Shows details for a single payout item. Batch responses omit `errors` for some failed items, while
 * this endpoint is the documented source for them.
 * See https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#payouts-item_get
 */
export const getPayoutItem = async (
  connectedAccount: ConnectedAccount,
  payoutItemId: string,
): Promise<PayoutItemDetails> => {
  const request = new paypal.payouts.PayoutsItemGetRequest(payoutItemId);
  return executeRequest<PayoutItemDetails>(connectedAccount, request);
};

export const validateConnectedAccount = async ({ token, clientId }: Partial<ConnectedAccount>): Promise<void> => {
  const client = getPayPalClient({ token, clientId });
  await client.fetchAccessToken();
};

export const getHostPaypalAccount = async (host: Collective): Promise<ConnectedAccount | null> => {
  const [account] = await host.getConnectedAccounts({
    where: { service: 'paypal', clientId: { [Op.not]: null }, token: { [Op.not]: null } },
    order: [['createdAt', 'DESC']],
  });

  if (!account || !account.clientId || !account.token) {
    return null;
  } else {
    return account;
  }
};

export const getHostsWithPayPalConnected = async ({
  onlyPaymentsEnabled = false,
}: {
  onlyPaymentsEnabled?: boolean;
} = {}): Promise<Collective[]> => {
  return Collective.findAll({
    where: {
      hasMoneyManagement: true,
      ...(onlyPaymentsEnabled
        ? {
            settings: {
              disablePaypalDonations: { [Op.not]: true },
            },
          }
        : {}),
    },
    group: [sequelize.col('Collective.id')],
    order: [[sequelize.col('Collective.slug'), 'ASC']],
    include: [
      {
        association: 'ConnectedAccounts',
        required: true,
        attributes: [],
        where: { service: 'paypal', clientId: { [Op.not]: null }, token: { [Op.not]: null } },
      },
    ],
  });
};

export const validateWebhookEvent = async (
  { token, clientId, settings }: Partial<ConnectedAccount>,
  req: express.Request,
): Promise<void> => {
  const client = getPayPalClient({ token, clientId });
  const request = {
    path: '/v1/notifications/verify-webhook-signature',
    verb: 'POST',
    body: {
      auth_algo: req.get('PAYPAL-AUTH-ALGO'),
      cert_url: req.get('PAYPAL-CERT-URL'),
      transmission_id: req.get('PAYPAL-TRANSMISSION-ID'),
      transmission_sig: req.get('PAYPAL-TRANSMISSION-SIG'),
      transmission_time: req.get('PAYPAL-TRANSMISSION-TIME'),
      webhook_id: settings!.webhookId,
      webhook_event: req.body,
    },
    headers: {
      'Content-Type': 'application/json',
    },
  };
  try {
    const response = await client.execute(request);
    if (response?.result?.verification_status !== 'SUCCESS') {
      throw new Error('Invalid webhook request');
    }
  } catch (e) {
    throw new Error(parseError(e as Error));
  }
};

/** Converts a PayPal amount like '12.50' to its value in cents (1250) */
export const paypalAmountToCents = (amountStr: string): number => {
  return floatAmountToCents(parseFloat(amountStr));
};

// ---- Webhooks management ----

/**
 * This enum defines all the event types that we're watching in `server/paymentProviders/paypal/webhook.ts`.
 * After adding something here, you'll need to run `scripts/paypal/webhooks.ts` to update
 * all the existing webhooks.
 */
export enum WatchedPaypalWebhookEvent {
  // Payouts
  PAYOUTS_BATCH_DENIED = 'PAYMENT.PAYOUTSBATCH.DENIED',
  PAYOUTS_BATCH_PROCESSING = 'PAYMENT.PAYOUTSBATCH.PROCESSING',
  PAYOUTS_BATCH_SUCCESS = 'PAYMENT.PAYOUTSBATCH.SUCCESS',
  PAYOUTS_ITEM_BLOCKED = 'PAYMENT.PAYOUTS-ITEM.BLOCKED',
  PAYOUTS_ITEM_CANCELED = 'PAYMENT.PAYOUTS-ITEM.CANCELED',
  PAYOUTS_ITEM_DENIED = 'PAYMENT.PAYOUTS-ITEM.DENIED',
  PAYOUTS_ITEM_FAILED = 'PAYMENT.PAYOUTS-ITEM.FAILED',
  PAYOUTS_ITEM_HELD = 'PAYMENT.PAYOUTS-ITEM.HELD',
  PAYOUTS_ITEM_REFUNDED = 'PAYMENT.PAYOUTS-ITEM.REFUNDED',
  PAYOUTS_ITEM_RETURNED = 'PAYMENT.PAYOUTS-ITEM.RETURNED',
  PAYOUTS_ITEM_SUCCEEDED = 'PAYMENT.PAYOUTS-ITEM.SUCCEEDED',
  PAYOUTS_ITEM_UNCLAIMED = 'PAYMENT.PAYOUTS-ITEM.UNCLAIMED',
  // Payments
  CAPTURE_COMPLETED = 'PAYMENT.CAPTURE.COMPLETED',
  CAPTURE_REFUNDED = 'PAYMENT.CAPTURE.REFUNDED',
  CAPTURE_REVERSED = 'PAYMENT.CAPTURE.REVERSED',
  // Subscriptions
  SUBSCRIPTION_CANCELLED = 'BILLING.SUBSCRIPTION.CANCELLED',
  SUBSCRIPTION_SUSPENDED = 'BILLING.SUBSCRIPTION.SUSPENDED',
  SUBSCRIPTION_ACTIVATED = 'BILLING.SUBSCRIPTION.ACTIVATED',
  // Sales
  SALE_COMPLETED = 'PAYMENT.SALE.COMPLETED',
  SALE_REFUNDED = 'PAYMENT.SALE.REFUNDED',
  SALE_REVERSED = 'PAYMENT.SALE.REVERSED',
}

const WATCHED_EVENT_TYPES = Object.values(WatchedPaypalWebhookEvent);

/**
 * See https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_list
 */
export const listPaypalWebhooks = async (host: Collective): Promise<PaypalWebhook[]> => {
  const result = await paypalRequest('notifications/webhooks', null, host, 'GET');
  return <PaypalWebhook[]>result['webhooks'];
};

/**
 * See https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_post
 */
const createPaypalWebhook = async (
  host: Collective,
  webhookData: { url: string; event_types: { name: string }[] },
): Promise<PaypalWebhook> => {
  return <PaypalWebhook>await paypalRequest(`notifications/webhooks`, webhookData, host, 'POST');
};

/**
 * See https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_update
 */
const updatePaypalWebhook = async (
  host: Collective,
  webhookId: string,
  patchRequest: PaypalWebhookPatch,
): Promise<PaypalWebhook> => {
  return <PaypalWebhook>await paypalRequest(`notifications/webhooks/${webhookId}`, patchRequest, host, 'PATCH');
};

/**
 * See https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_get
 */
const getPaypalWebhook = async (host: Collective, webhookId: string): Promise<PaypalWebhook> => {
  return <PaypalWebhook>await paypalRequest(`notifications/webhooks/${webhookId}`, null, host, 'GET');
};

/**
 * See https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_delete
 */
export const deletePaypalWebhook = async (host: Collective, webhookId: string): Promise<void> => {
  await paypalRequest(`notifications/webhooks/${webhookId}`, null, host, 'DELETE');
};

export const isOpenCollectiveWebhook = (webhook: PaypalWebhook): boolean => {
  if (config.env === 'development') {
    // localhost URLs are not supported by PayPal
    return webhook.url.startsWith(`https://smee.io/opencollective-paypal-dev-testing`);
  } else {
    return webhook.url.startsWith(`${config.host.api}/webhooks/paypal`);
  }
};

/**
 * Check if a webhook has all event types required by Open Collective
 * @returns An error message if the webhook is not compatible, `undefined` otherwise
 */
const getWebhookIncompatibilities = (webhook: PaypalWebhook): string | undefined => {
  if (!isOpenCollectiveWebhook(webhook)) {
    return 'Not an Open Collective webhook';
  } else if (webhook.url.endsWith('/paypal')) {
    // Old format, force update
    return 'Using legacy URL format';
  } else {
    const webhookEvents = webhook['event_types'].map(event => event.name);
    const differences = difference(WATCHED_EVENT_TYPES, webhookEvents);
    if (differences.length) {
      return `Missing event types: ${differences.join(', ')}`;
    }
  }
};

/**
 * Check if the connected account setup for this host is compatible with our system
 */
const hostPaypalWebhookIsReady = async (host: Collective): Promise<boolean> => {
  const connectedAccount = await getHostPaypalAccount(host);
  const webhookId = connectedAccount?.settings?.webhookId;
  if (!webhookId) {
    return false;
  }

  try {
    const webhook = await getPaypalWebhook(host, webhookId);
    return Boolean(webhook && !getWebhookIncompatibilities(webhook));
  } catch {
    // Can happen when the webhook has been deleted manually on PayPal
    logger.info(`Something's wrong with ${host.slug}'s webhook, let's recreate it`);
    return false;
  }
};

const updatePaypalAccountWithWebhook = async (connectedAccount: ConnectedAccount, webhook: PaypalWebhook) => {
  if (connectedAccount.settings?.webhookId === webhook.id) {
    return connectedAccount; // Nothing to do
  }

  return connectedAccount.update({ settings: { ...connectedAccount.settings, webhookId: webhook.id } });
};

/**
 * If needed, create a new webhook on PayPal and update host's connected account with its new info
 */
export const setupPaypalWebhookForHost = async (host: Collective): Promise<void> => {
  if (await hostPaypalWebhookIsReady(host)) {
    logger.debug(`Host ${host.slug} already has a compatible webhook linked, skipping`);
    return;
  }

  let newWebhook;
  const connectedAccount = await getHostPaypalAccount(host);
  const existingWebhooks = await listPaypalWebhooks(host);
  const existingOCWebhook = find(existingWebhooks, isOpenCollectiveWebhook);
  const webhookUrl = getPaypalWebhookUrl(host);

  if (existingOCWebhook) {
    const incompatibilities = getWebhookIncompatibilities(existingOCWebhook);
    if (!incompatibilities) {
      // Link webhook directly if it has the right events
      logger.info(`Found an existing PayPal webhook to use, linking ${existingOCWebhook.id} to ${host.slug}`);
      newWebhook = existingOCWebhook;
    } else if (incompatibilities === 'Using legacy URL format') {
      // Update webhook
      logger.info(`Updating PayPal webhook ${existingOCWebhook.id} for ${host.slug}`);
      const patchRequest = [{ op: 'replace', path: '/url', value: webhookUrl }];
      newWebhook = await updatePaypalWebhook(host, existingOCWebhook.id, patchRequest);
    } else if (incompatibilities.startsWith('Missing event types')) {
      // Update webhook
      logger.info(`Updating PayPal webhook ${existingOCWebhook.id} for ${host.slug}`);
      const eventTypes = <PaypalWebhookEventType[]>WATCHED_EVENT_TYPES.map(name => ({ name }));
      const patchRequest = [{ op: 'replace', path: '/event_types', value: eventTypes }];
      newWebhook = await updatePaypalWebhook(host, existingOCWebhook.id, patchRequest);
    } else {
      throw new Error(`Could not configure PayPal webhook: ${incompatibilities}`);
    }
  } else {
    // Create webhook
    logger.info(`Creating PayPal webhook for ${host.slug}`);
    const eventTypes = WATCHED_EVENT_TYPES.map(name => ({ name }));
    const webhookData = { url: webhookUrl, event_types: eventTypes };
    newWebhook = await createPaypalWebhook(host, webhookData);
  }

  await updatePaypalAccountWithWebhook(connectedAccount!, newWebhook);
};

/**
 * Removes all the Paypal webhooks pointing to Open Collective that are currently not used
 */
export const removeUnusedPaypalWebhooks = async (host: Collective): Promise<number> => {
  const connectedAccount = await getHostPaypalAccount(host);
  const currentWebhookId = connectedAccount?.settings?.webhookId;
  const allHostWebhooks = await listPaypalWebhooks(host);

  let deletedCount = 0;
  for (const webhook of allHostWebhooks) {
    if (isOpenCollectiveWebhook(webhook) && webhook.id !== currentWebhookId) {
      logger.info(`Removing webhook: ${JSON.stringify(webhook)} for ${host.slug}`);
      await deletePaypalWebhook(host, webhook.id);
      deletedCount += 1;
    }
  }

  return deletedCount;
};

type ListPaypalTransactionsResult = {
  fullResponse: PaypalTransactionSearchResult;
  transactions: PaypalTransactionSearchResult['transaction_details'];
  totalPages: number;
  currentPage: number;
};

/**
 * A helper to fetch all PayPal transactions for a given host that supports pagination.
 */
export async function listPayPalTransactions(
  host,
  fromDate: moment.Moment | Date,
  toDate: moment.Moment | Date,
  {
    currentPage = 1,
    fetchSize = 500,
    transactionStatus = 'S', // The transaction successfully completed without a denial and after any pending statuses.
    transactionId = null,
    fields = 'all', // See transactions-get-query-parameters
  } = {},
): Promise<ListPaypalTransactionsResult> {
  const urlParams = new URLSearchParams();
  urlParams.append('fields', fields);
  urlParams.append('page_size', `${fetchSize}`);
  urlParams.append('page', `${currentPage}`);
  urlParams.append('start_date', fromDate.toISOString());
  urlParams.append('end_date', toDate.toISOString());

  if (transactionStatus) {
    urlParams.append('transaction_status', transactionStatus);
  }
  if (transactionId) {
    urlParams.append('transaction_id', transactionId);
  }

  const apiUrl = `reporting/transactions?${urlParams.toString()}`;
  const response = (await paypalRequest(apiUrl, null, host, 'GET')) as PaypalTransactionSearchResult;
  const totalPages = response.total_pages || 1;
  const transactions = response.transaction_details;
  return { fullResponse: response, transactions, totalPages, currentPage };
}

export { paypal };
