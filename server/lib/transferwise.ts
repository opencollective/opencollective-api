/* eslint-disable camelcase */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import url from 'url';

import axios, { AxiosError, AxiosResponse } from 'axios';
import config from 'config';
import Debug from 'debug';
import { Request } from 'express';
import { cloneDeep, escape, isNull, omitBy, pick, set, startCase, toUpper } from 'lodash';
import moment from 'moment';

import ActivityTypes from '../constants/activities';
import { SUPPORTED_CURRENCIES } from '../constants/currencies';
import { TransferwiseError } from '../graphql/errors';
import { Activity, ConnectedAccount } from '../models';
import {
  AccessToken,
  BalanceV4,
  BatchGroup,
  CurrencyPair,
  ExchangeRate,
  ProfileV2,
  QuoteV3,
  RecipientAccount,
  TransactionRequirementsType,
  Transfer,
  Webhook,
  WebhookCreateInput,
  WebhookEvent,
} from '../types/transferwise';

import { FEATURE } from './allowed-features';
import logger from './logger';
import { lockUntilResolved } from './mutex';
import { safeJsonStringify } from './safe-json-stringify';
import { reportErrorToSentry } from './sentry';
import { sleep } from './utils';
import {
  normalizeOptionalWiseId,
  normalizeWiseId,
  normalizeWiseIdList,
  parseLosslessJson,
  stringifyLosslessJson,
  type WiseId,
  wiseInt64,
} from './wise-id';

const debug = Debug('transferwise');

const axiosClient = axios.create({
  baseURL: config.transferwise.apiUrl,
  // Axios' default parser uses `JSON.parse`, which rounds integers above Number.MAX_SAFE_INTEGER.
  // Parse Wise responses losslessly so Int64 identifiers keep their exact digits.
  transformResponse: [
    function losslessTransformResponse(data) {
      if (typeof data === 'string') {
        try {
          return parseLosslessJson(data);
        } catch (e) {
          if ((e as Error).name === 'SyntaxError') {
            return data;
          }
          throw e;
        }
      }
      return data;
    },
  ],
});

const isProduction = config.env === 'production';

type TransferwiseErrorCodes = 'balance.payment-option-unavailable' | 'balance.insufficient-funds';

const signString = (data: string) => {
  const sign = crypto.createSign('SHA256');
  sign.update(data);
  sign.end();
  const key = Buffer.from(config.transferwise.privateKey, 'base64').toString('ascii');
  return sign.sign(key, 'base64');
};

const compactRecipientDetails = <T>(object: T): Partial<T> => <Partial<T>>omitBy(object, isNull);

const getData = <T extends { data?: Record<string, unknown> }>(obj: T | undefined): T['data'] | undefined =>
  obj && obj.data;

type IdContainer = Record<string, unknown>;

/**
 * Canonicalizes the identifier fields of a Wise payload into decimal strings, leaving amounts,
 * rates, timestamps and other numeric fields untouched.
 */
const normalizeIdFields = <T>(payload: T, fields: string[]): T => {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }
  const result = { ...(payload as IdContainer) };
  for (const field of fields) {
    const normalized = normalizeOptionalWiseId(result[field]);
    if (normalized !== undefined) {
      result[field] = normalized;
    }
  }
  return result as T;
};

const normalizeProfile = <T>(profile: T): T => normalizeIdFields(profile, ['id', 'userId']);

const normalizeRecipient = <T>(recipient: T): T => normalizeIdFields(recipient, ['id']);

const normalizeTransfer = <T>(transfer: T): T =>
  normalizeIdFields(transfer, ['id', 'user', 'targetAccount', 'sourceAccount', 'quote', 'business', 'transferRequest']);

const normalizeBalance = <T>(balance: T): T => {
  const normalized = normalizeIdFields(balance, ['id']);
  const record = normalized as IdContainer;
  if (record?.bankDetails && typeof record.bankDetails === 'object') {
    record.bankDetails = normalizeIdFields(record.bankDetails, ['id']);
  }
  return normalized;
};

const normalizeQuote = <T>(quote: T): T => {
  const normalized = normalizeIdFields(quote, ['user', 'profile', 'targetAccount']);
  const record = normalized as IdContainer;
  if (Array.isArray(record?.paymentOptions)) {
    record.paymentOptions = record.paymentOptions.map(option => {
      const optionRecord = option as IdContainer;
      if (optionRecord?.price && typeof optionRecord.price === 'object') {
        optionRecord.price = normalizeIdFields(optionRecord.price, ['priceSetId']);
      }
      return optionRecord;
    });
  }
  return normalized;
};

const normalizeBatchGroup = <T>(batchGroup: T): T => {
  if (!batchGroup || typeof batchGroup !== 'object') {
    return batchGroup;
  }
  // Only `transferIds` are identifiers. `version` is an operational counter (a number) and must not
  // be stringified; the lossless parser already keeps it exact if it ever exceeds the safe range.
  const record = { ...(batchGroup as IdContainer) };
  if (Array.isArray(record.transferIds)) {
    record.transferIds = normalizeWiseIdList(record.transferIds);
  }
  return record as T;
};

const normalizeWebhookEvent = <T extends { data?: { resource?: Record<string, unknown> } }>(event: T): T => {
  if (event?.data?.resource) {
    event.data.resource = normalizeIdFields(event.data.resource, ['id', 'profile_id', 'account_id']);
  }
  return event;
};

/** Losslessly parses a verified webhook's raw body, normalizing it into canonical decimal IDs. */
export const parseWebhookEvent = (rawBody: string): WebhookEvent => {
  return normalizeWebhookEvent(parseLosslessJson<WebhookEvent>(rawBody));
};

const errorMessages = {
  'balance.insufficient-funds': 'You do not have enough funds in your Wise balance to complete this transfer.',
};

/** Shape of the error payloads returned by the Wise API */
type WiseErrorData = {
  errorCode?: TransferwiseErrorCodes | string;
  errorMessage?: string;
  errors?: Record<string, unknown>[];
  error?: string;
  error_description?: string;
};

/**
 * Wise does not always use `balance.insufficient-funds`: funding a batch group returns
 * `ApiError(code=insufficient.funds, ...)` inside the message of a generic 422 error.
 */
const isInsufficientFundsError = (error: AxiosError<WiseErrorData>): boolean => {
  if (error.response?.status !== 422) {
    return false;
  }
  const data = error.response.data;
  return (
    data?.errorCode === 'balance.insufficient-funds' || /\binsufficient[.-]funds\b/.test(safeJsonStringify(data) || '')
  );
};

const parseError = (
  error: AxiosError<WiseErrorData>,
  defaultMessage?: string,
  defaultCode?: string,
): string | Error => {
  let message = defaultMessage;
  let code = defaultCode;
  let fields: { path: string; message: string }[] | undefined;

  if (error.response?.data?.errorCode) {
    code = `transferwise.error.${error.response.data.errorCode}`;
  }
  if (error.response?.data?.errors) {
    message = error.response.data.errors.map(e => e.message).join(' ');
  } else if (error.response?.data?.error) {
    message = error.response.data.error_description || error.response.data.errorMessage || error.response.data.error;
    // OAuth-style errors (e.g. Wise's `/oauth/token` endpoint) expose the error code directly
    // in `error` (e.g. `invalid_grant`, `invalid_token`). Map it so callers can react to it.
    code = error.response.data.error;
  }
  if (error.response?.status === 422) {
    message =
      errorMessages[error.response.data?.errorCode] ||
      (isInsufficientFundsError(error) && errorMessages['balance.insufficient-funds']) ||
      error.response.data.errorMessage ||
      `Validation error: ${message}`;
    code = `transferwise.error.validation`;
    // Wise reports which recipient fields are invalid (e.g. `address.city`), so the frontend can point at them
    fields = error.response.data?.errors
      ?.filter(e => typeof e.path === 'string' && e.path)
      .map(e => ({ path: e.path as string, message: (e.message as string) || 'Invalid value' }));
  }

  // eslint-disable-next-line custom-errors/no-unthrown-errors
  return new TransferwiseError(message, code, {
    tracing: pick(error.response?.headers, ['x-trace-id', 'cf-ray']),
    ...(fields?.length ? { fields } : {}),
  });
};

export async function getToken(connectedAccount: ConnectedAccount, refresh = false): Promise<string> {
  // OAuth token, require us to refresh every 12 hours
  const checkTokenIsExpired = (connectedAccount: ConnectedAccount) => {
    if (!isProduction && connectedAccount.refreshToken === null) {
      return false;
    } else if (refresh) {
      return true;
    } else if (connectedAccount.isNewRecord) {
      return false;
    }
    const tokenCreation = moment.utc(connectedAccount.data.created_at);
    const diff = moment.duration(moment.utc().diff(tokenCreation)).asSeconds();
    return diff > <number>connectedAccount.data.expires_in - 60 * 15;
  };

  const refreshAndUpdateToken = async (connectedAccount: ConnectedAccount) => {
    try {
      const newToken = await getOrRefreshToken({
        refreshToken: connectedAccount.refreshToken,
        errorMeta: {
          extra: {
            CollectiveId: connectedAccount.CollectiveId,
            connectedAccountId: connectedAccount.id,
          },
        },
      });
      if (!newToken) {
        Activity.create({
          type: ActivityTypes.CONNECTED_ACCOUNT_ERROR,
          data: {
            connectedAccount: connectedAccount.activity,
            error: 'There was an error refreshing the Wise token',
          },
          CollectiveId: connectedAccount.CollectiveId,
        });
        throw new Error('There was an error refreshing the Wise token');
      }
      const { access_token: token, refresh_token: refreshToken, ...data } = newToken;
      await connectedAccount.update({ token, refreshToken, data: { ...connectedAccount.data, ...data } });
      return token;
    } catch (e) {
      const extensionsCode = (e as { extensions?: { code?: string } }).extensions?.code;
      if (extensionsCode) {
        if (['invalid_token', 'invalid_grant'].includes(extensionsCode)) {
          logger.error(
            `Invalid token for connected account #${connectedAccount.id}, disconnecting account from Wise and notificating admins...`,
            e,
          );
          const collective = await connectedAccount.getCollective();
          await connectedAccount.destroy();
          await Activity.create({
            type: ActivityTypes.CONNECTED_ACCOUNT_REMOVED,
            data: {
              connectedAccount: connectedAccount.activity,
              message: (e as Error).message,
              collective: collective.minimal,
            },
            CollectiveId: connectedAccount.CollectiveId,
          });
        }
      }

      logger.error(`Error refreshing Wise token for connected account #${connectedAccount.id}`, e);
      throw e;
    }
  };

  if (!checkTokenIsExpired(connectedAccount)) {
    return connectedAccount.token;
  } else {
    return lockUntilResolved(
      `wise-token-${connectedAccount.id}`,
      async () => {
        await connectedAccount.reload();
        if (!checkTokenIsExpired(connectedAccount)) {
          return connectedAccount.token;
        } else {
          return refreshAndUpdateToken(connectedAccount);
        }
      },
      { unlockTimeoutMs: 60 * 1000 },
    );
  }
}

export const requestDataAndThrowParsedError = async <T extends { data?: Record<string, unknown> } = AxiosResponse>(
  fn: (url: string, data?, options?) => Promise<AxiosResponse<T>>,
  url: string,
  {
    data,
    requestPath,
    connectedAccount,
    retries = 0,
    isUserInput = false,
    ...options
  }: {
    data?: Record<string, unknown>;
    headers?: Record<string, unknown>;
    params?: Record<string, unknown>;
    auth?: Record<string, unknown>;
    requestPath?: string;
    connectedAccount?: ConnectedAccount;
    retries?: number;
    /** The request data comes from the user: validation errors (422) are returned to them and not reported to Sentry */
    isUserInput?: boolean;
  },
  defaultErrorMessage?: string,
): Promise<T['data']> => {
  const start = process.hrtime.bigint();

  if (connectedAccount) {
    const token = await getToken(connectedAccount);
    set(options, 'headers.Authorization', `Bearer ${token}`);
  }

  // Serialize Wise JSON bodies losslessly. `LosslessNumber` values are emitted as exact unquoted
  // int64 tokens while regular values keep JSON.stringify-compatible behavior.
  const requestData = data ? stringifyLosslessJson(data) : undefined;
  if (data) {
    set(options, 'headers.Content-Type', 'application/json');
  }

  debug(
    `calling ${config.transferwise.apiUrl}${url}: ${stringifyLosslessJson({ data, params: options.params, retries }, 2)}`,
  );

  try {
    const pRequest = data ? fn(url, requestData, options) : fn(url, options);
    const response = await pRequest;
    return getData(response);
  } catch (e) {
    const error = e as AxiosError<WiseErrorData>;
    const signatureFailed = error?.response?.headers?.['x-2fa-approval-result'] === 'REJECTED';
    const hadSignature = options.headers?.['X-Signature'];
    if (signatureFailed && !hadSignature) {
      const ott = error.response!.headers['x-2fa-approval'];
      const signature = signString(ott);
      options.headers = { ...options.headers, 'X-Signature': signature, 'x-2fa-approval': ott };
      return requestDataAndThrowParsedError(
        fn,
        url,
        { data, requestPath, connectedAccount, retries, isUserInput, ...cloneDeep(options) },
        defaultErrorMessage,
      );
    } else if (
      connectedAccount &&
      retries < 4 &&
      error?.response?.status === 401 &&
      error?.response?.data?.['error'] === 'invalid_token'
    ) {
      const delay = retries * 300;
      debug(`invalid_token: waiting ${delay}ms, refreshing the token and trying again (retries: ${retries})...`);
      await sleep(delay);
      await getToken(connectedAccount, true);
      return requestDataAndThrowParsedError(
        fn,
        url,
        { data, requestPath, connectedAccount, retries: retries + 1, isUserInput, ...cloneDeep(options) },
        defaultErrorMessage,
      );
    } else {
      debug(JSON.stringify(error.response?.data, null, 2) || error);
      const parsedError = parseError(error, defaultErrorMessage);
      if (isUserInput && error?.response?.status === 422) {
        // Wise rejected the data entered by the user (e.g. invalid account number), the message is shown to them
        logger.warn(parsedError.toString());
      } else {
        logger.error(parsedError.toString());
        reportErrorToSentry(error, { feature: FEATURE.TRANSFERWISE, requestPath });
      }
      throw parsedError;
    }
  } finally {
    const end = process.hrtime.bigint();
    const executionTime = Math.round(Number(end - start) / 1000000);
    debug(`called ${config.transferwise.apiUrl}${url} in ${executionTime}ms`);
  }
};

interface CreateQuote {
  profileId: WiseId;
  sourceCurrency: string;
  targetCurrency: string;
  targetAccount?: WiseId;
  targetAmount?: number;
  sourceAmount?: number;
  payOut?: 'BANK_TRANSFER' | 'BALANCE' | 'SWIFT' | 'INTERAC' | null;
  paymentMetadata?: QuoteV3['paymentMetadata'];
}
export const createQuote = async (
  connectedAccount: ConnectedAccount,
  {
    profileId: profile,
    sourceCurrency,
    targetCurrency,
    targetAmount,
    sourceAmount,
    payOut,
    targetAccount,
    paymentMetadata,
  }: CreateQuote,
): Promise<QuoteV3> => {
  const data = {
    payOut,
    targetAccount: wiseInt64(targetAccount),
    preferredPayIn: 'BALANCE',
    sourceAmount,
    sourceCurrency,
    targetAmount,
    targetCurrency,
    paymentMetadata,
  };
  return requestDataAndThrowParsedError(
    axiosClient.post,
    `/v3/profiles/${normalizeWiseId(profile)}/quotes`,
    {
      connectedAccount,
      data,
    },
    'There was an error while creating the quote on Wise',
  ).then(normalizeQuote);
};

export const getQuote = async (connectedAccount: ConnectedAccount, quoteId: string): Promise<QuoteV3> => {
  const profile = connectedAccount.data.id;
  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v3/profiles/${normalizeWiseId(profile)}/quotes/${quoteId}`,
    {
      connectedAccount,
    },
    'There was an error while fetching the quote on Wise',
  ).then(normalizeQuote);
};

export const createRecipientAccount = async (
  connectedAccount: ConnectedAccount,
  { currency, type, accountHolderName, legalType, details }: RecipientAccount,
): Promise<RecipientAccount> => {
  const profile = normalizeWiseId(connectedAccount.data.id);
  const data = { profile: wiseInt64(profile), currency, type, accountHolderName, legalType, details };
  const response = await requestDataAndThrowParsedError(
    axiosClient.post,
    `/v1/accounts`,
    {
      data,
      connectedAccount,
      isUserInput: true,
    },
    "There was an error while creating Wise's recipient",
  );
  return normalizeRecipient({
    ...response,
    details: compactRecipientDetails(response.details),
  });
};

export interface CreateTransfer {
  accountId: WiseId;
  quoteUuid: string;
  customerTransactionId: string;
  details?: {
    reference?: string;
    transferPurpose?: string;
    sourceOfFunds?: string;
    transferNature?: string;
  };
}
export const createTransfer = async (
  connectedAccount: ConnectedAccount,
  { accountId: targetAccount, quoteUuid, customerTransactionId, details }: CreateTransfer,
): Promise<Transfer> => {
  const data = { targetAccount: wiseInt64(targetAccount), quoteUuid, customerTransactionId, details };
  return requestDataAndThrowParsedError(
    axiosClient.post,
    `/v1/transfers`,
    {
      data,
      connectedAccount,
    },
    'There was an error while creating the Wise transfer',
  ).then(normalizeTransfer);
};

export const validateTransferRequirements = async (
  connectedAccount: ConnectedAccount,
  { accountId: targetAccount, quoteUuid, details }: Omit<CreateTransfer, 'customerTransactionId'>,
): Promise<TransactionRequirementsType[]> => {
  const data = { targetAccount: wiseInt64(targetAccount), quoteUuid, details };
  return requestDataAndThrowParsedError(
    axiosClient.post,
    `/v1/transfer-requirements`,
    {
      data,
      connectedAccount,
    },
    'There was an error while creating the Wise transfer',
  );
};

export const cancelTransfer = async (
  connectedAccount: ConnectedAccount,
  transferId: string | number | bigint,
): Promise<Transfer> => {
  return requestDataAndThrowParsedError(
    axiosClient.put,
    `/v1/transfers/${normalizeWiseId(transferId)}/cancel`,
    {
      requestPath: '/v1/transfers/:id/cancel',
      data: {},
      connectedAccount,
    },
    'There was an error while cancelling the Wise transfer',
  ).then(normalizeTransfer);
};

interface FundTransfer {
  transferId: WiseId;
}
export const fundTransfer = async (
  connectedAccount: ConnectedAccount,
  { transferId }: FundTransfer,
): Promise<{ status: 'COMPLETED' | 'REJECTED'; errorCode: string }> => {
  const profileId = normalizeWiseId(connectedAccount.data.id);
  return requestDataAndThrowParsedError(
    axiosClient.post,
    `/v3/profiles/${profileId}/transfers/${normalizeWiseId(transferId)}/payments`,
    {
      requestPath: '/v3/profiles/:profileId/transfers/:transferId/payments',
      data: { type: 'BALANCE' },
      connectedAccount,
    },
    'There was an error while funding the transfer for Wise',
  );
};

export const getProfiles = async (connectedAccount: ConnectedAccount): Promise<ProfileV2[]> => {
  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v2/profiles`,
    {
      connectedAccount,
    },
    'There was an error fetching the profiles for Wise',
  ).then(profiles => (profiles || []).map(normalizeProfile));
};

export const getProfile = async (connectedAccount: ConnectedAccount, profileId: WiseId): Promise<ProfileV2> => {
  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v2/profiles/${normalizeWiseId(profileId)}`,
    {
      connectedAccount,
    },
    'There was an error fetching the profiles for Wise',
  ).then(normalizeProfile);
};

export const listTransfers = async (connectedAccount: ConnectedAccount, params: Record<string, unknown>) => {
  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v1/transfers`,
    {
      connectedAccount,
      params,
    },
    'There was an error fetching transfers from Wise',
  ).then(transfers => (transfers || []).map(normalizeTransfer));
};

export const getRecipient = async (connectedAccount: ConnectedAccount, accountId: WiseId) => {
  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v1/accounts/${normalizeWiseId(accountId)}`,
    {
      connectedAccount,
    },
    'There was an error fetching the recipient information from Wise',
  ).then(normalizeRecipient);
};

interface GetTemporaryQuote {
  sourceCurrency: string;
  targetCurrency: string;
  targetAmount?: number;
  sourceAmount?: number;
}
export const getTemporaryQuote = async (
  connectedAccount: ConnectedAccount,
  { sourceCurrency, targetCurrency, ...amount }: GetTemporaryQuote,
): Promise<QuoteV3> => {
  const data = {
    sourceCurrency,
    targetCurrency,
    ...amount,
  };
  return requestDataAndThrowParsedError(
    axiosClient.post,
    `/v3/quotes`,
    {
      connectedAccount,
      data,
    },
    'There was an error while fetching the Wise quote',
  ).then(normalizeQuote);
};

export const getTransfer = async (connectedAccount: ConnectedAccount, transferId: WiseId): Promise<Transfer> => {
  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v1/transfers/${normalizeWiseId(transferId)}`,
    {
      requestPath: '/v1/transfers/:id',
      connectedAccount,
    },
    'There was an error fetching transfer for Wise',
  ).then(normalizeTransfer);
};

export const simulateTransferSuccess = async (
  connectedAccount: ConnectedAccount,
  transferId: WiseId,
): Promise<Transfer> => {
  if (isProduction) {
    throw new Error('Simulate transfer success is only available in development');
  }

  let response;
  const statuses = ['processing', 'funds_converted', 'outgoing_payment_sent'];
  for (const status of statuses) {
    response = await requestDataAndThrowParsedError(
      axiosClient.get,
      `/v1/simulation/transfers/${transferId}/${status}`,
      {
        requestPath: `/v1/simulation/transfers/:id/${status}`,
        connectedAccount,
      },
      'Development: There was an error simulating transfer status for Wise',
    );
  }

  return normalizeTransfer(response);
};

export const getAccountRequirements = async (
  connectedAccount: ConnectedAccount,
  { sourceCurrency, targetCurrency, ...amount }: GetTemporaryQuote,
): Promise<Array<TransactionRequirementsType>> => {
  const params = {
    source: sourceCurrency,
    target: targetCurrency,
    ...amount,
  };
  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v1/account-requirements`,
    {
      connectedAccount,
      headers: { 'Accept-Minor-Version': 1 },
      params,
    },
    'There was an error while fetching account requirements for Wise',
  );
};

export const getExchangeRates = async (
  connectedAccount: ConnectedAccount,
  source: string,
  target: string,
): Promise<Array<ExchangeRate>> => {
  if (
    typeof source !== 'string' ||
    typeof target !== 'string' ||
    !(SUPPORTED_CURRENCIES as readonly string[]).includes(source) ||
    !(SUPPORTED_CURRENCIES as readonly string[]).includes(target)
  ) {
    throw new Error('Invalid source or target currency');
  }

  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v1/rates?source=${source}&target=${target}`,
    { connectedAccount },
    'There was an error while fetching exchange rates from Wise',
  );
};

export const validateAccountRequirements = async (
  connectedAccount: ConnectedAccount,
  { sourceCurrency, targetCurrency, ...amount }: GetTemporaryQuote,
  accountDetails: Record<string, unknown>,
): Promise<Array<TransactionRequirementsType>> => {
  const params = {
    source: sourceCurrency,
    target: targetCurrency,
    ...amount,
  };
  return requestDataAndThrowParsedError(
    axiosClient.post,
    `/v1/account-requirements`,
    {
      data: accountDetails,
      headers: { 'Accept-Minor-Version': 1 },
      connectedAccount,
      params,
    },
    'There was an error while validating account requirements for Wise',
  );
};

export const getCurrencyPairs = async (
  connectedAccount: ConnectedAccount,
): Promise<{ sourceCurrencies: CurrencyPair[] }> => {
  return requestDataAndThrowParsedError(
    axiosClient.get,
    `/v1/currency-pairs`,
    { connectedAccount },
    'There was an error while fetching currency pairs for Wise',
  );
};

export const listBalancesAccount = async (
  connectedAccount: ConnectedAccount,
  types = 'STANDARD',
): Promise<BalanceV4[]> => {
  try {
    return requestDataAndThrowParsedError(
      axiosClient.get,
      `/v4/profiles/${normalizeWiseId(connectedAccount.data.id)}/balances?types=${types}`,
      {
        requestPath: '/v4/profiles/:profileId/balances',
        connectedAccount,
      },
    ).then(balances => (balances || []).map(normalizeBalance));
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, { feature: FEATURE.TRANSFERWISE });
    throw new Error("There was an error while fetching Host's Wise account");
  }
};

export const createBatchGroup = async (
  connectedAccount: ConnectedAccount,
  data: { name: string; sourceCurrency: string },
): Promise<BatchGroup> => {
  const profileId = normalizeWiseId(connectedAccount.data.id);
  try {
    return requestDataAndThrowParsedError(axiosClient.post, `/v3/profiles/${profileId}/batch-groups`, {
      requestPath: '/v3/profiles/:profileId/batch-groups',
      data,
      connectedAccount,
    }).then(normalizeBatchGroup);
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, { feature: FEATURE.TRANSFERWISE });
    throw new Error('There was an error while creating the batch group.');
  }
};

export const getBatchGroup = async (connectedAccount: ConnectedAccount, batchGroupId: string): Promise<BatchGroup> => {
  const profileId = normalizeWiseId(connectedAccount.data.id);
  try {
    return requestDataAndThrowParsedError(axiosClient.get, `/v3/profiles/${profileId}/batch-groups/${batchGroupId}`, {
      requestPath: '/v3/profiles/:profileId/batch-groups/:batchGroupId',
      connectedAccount,
    }).then(normalizeBatchGroup);
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, { feature: FEATURE.TRANSFERWISE });
    throw new Error('There was an error while fetching the batch group.');
  }
};

export const createBatchGroupTransfer = async (
  connectedAccount: ConnectedAccount,
  batchGroupId: string,
  { accountId: targetAccount, quoteUuid, customerTransactionId, details }: CreateTransfer,
): Promise<Transfer> => {
  const profileId = normalizeWiseId(connectedAccount.data.id);
  const data = { targetAccount: wiseInt64(targetAccount), quoteUuid, customerTransactionId, details };
  try {
    return requestDataAndThrowParsedError(
      axiosClient.post,
      `/v3/profiles/${profileId}/batch-groups/${batchGroupId}/transfers`,
      {
        requestPath: '/v3/profiles/:profileId/batch-groups/:batchGroupId/transfers',
        data,
        connectedAccount,
      },
    ).then(normalizeTransfer);
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, { feature: FEATURE.TRANSFERWISE });
    throw new Error('There was an error while creating the Wise transfer in the batch group');
  }
};

export const completeBatchGroup = async (
  connectedAccount: ConnectedAccount,
  batchGroupId: string,
  version: number | WiseId,
): Promise<BatchGroup> => {
  const profileId = normalizeWiseId(connectedAccount.data.id);
  try {
    return requestDataAndThrowParsedError(axiosClient.patch, `/v3/profiles/${profileId}/batch-groups/${batchGroupId}`, {
      requestPath: '/v3/profiles/:profileId/batch-groups/:batchGroupId',
      data: { version: wiseInt64(version), status: 'COMPLETED' },
      connectedAccount,
    }).then(normalizeBatchGroup);
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, { feature: FEATURE.TRANSFERWISE });
    throw new Error('There was an error while creating the Wise transfer in the batch group');
  }
};

export const cancelBatchGroup = async (
  connectedAccount: ConnectedAccount,
  batchGroupId: string,
  version: number | WiseId,
): Promise<BatchGroup> => {
  const profileId = normalizeWiseId(connectedAccount.data.id);
  try {
    return requestDataAndThrowParsedError(axiosClient.patch, `/v3/profiles/${profileId}/batch-groups/${batchGroupId}`, {
      requestPath: '/v3/profiles/:profileId/batch-groups/:batchGroupId',
      data: { version: wiseInt64(version), status: 'CANCELLED' },
      connectedAccount,
    }).then(normalizeBatchGroup);
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, { feature: FEATURE.TRANSFERWISE });
    throw new Error('There was an error while creating the Wise transfer in the batch group');
  }
};

export type OTTResponse = {
  status: number;
  headers: {
    'x-2fa-approval': string;
  };
};

export const fundBatchGroup = async (
  token: string,
  profileId: string | number | bigint,
  batchGroupId: string,
  x2faApproval?: string,
): Promise<BatchGroup | OTTResponse> => {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (x2faApproval) {
    headers['x-2fa-approval'] = x2faApproval;
  }

  return axiosClient
    .post(
      `/v3/profiles/${normalizeWiseId(profileId)}/batch-payments/${batchGroupId}/payments`,
      { type: 'BALANCE' },
      { headers },
    )
    .then(getData)
    .then(data => (data && typeof data === 'object' && 'transferIds' in data ? normalizeBatchGroup(data) : data))
    .catch(e => {
      const headers = pick(e.response?.headers, ['x-2fa-approval']);
      const status = e.response?.status;

      if (status === 403 && headers['x-2fa-approval']) {
        return { headers, status };
      } else {
        const error = parseError(e, 'There was an error while funding the batch group');
        if (isInsufficientFundsError(e)) {
          // The host needs to top up their Wise balance, the message is shown to them
          logger.warn(error.toString());
        } else {
          logger.error(error);
          reportErrorToSentry(e, { feature: FEATURE.TRANSFERWISE });
        }
        throw error;
      }
    });
};

const publicKey = fs.readFileSync(
  path.join(
    __dirname,
    '..',
    '..',
    'keys',
    isProduction ? 'transferwise.webhook.live.pub' : 'transferwise.webhook.sandbox.pub',
  ),
  { encoding: 'utf-8' },
);

export const verifyEvent = (req: Request & { rawBody: string }): WebhookEvent => {
  const signature = req.headers['x-signature'] as string;
  const sig = crypto.createVerify('RSA-SHA1');
  sig.update(req.rawBody);
  const verified = sig.verify(publicKey, signature, 'base64');
  if (!verified) {
    throw new Error('Could not verify event signature');
  }
  // Parse the verified raw body losslessly so Int64 identifiers keep their exact digits.
  return parseWebhookEvent(req.rawBody);
};

export const formatAccountDetails = (
  payoutMethodData: Record<string, unknown>,
  { asSafeHTML = false }: { asSafeHTML?: boolean } = {},
): string => {
  if (!payoutMethodData) {
    return '';
  }

  const separator = asSafeHTML ? '<br />' : '\n';
  const ignoredKeys = ['type', 'isManualBankTransfer', 'currency'];
  const labels: Record<string, string> = {
    abartn: 'Routing Number: ',
    firstLine: '',
  };

  const formatKey = (s: string) => {
    if (labels[s] !== undefined) {
      return labels[s];
    }
    if (toUpper(s) === s) {
      return `${s}: `;
    }
    return `${startCase(s)}: `;
  };

  const escapeValue = (value: unknown): string => {
    return asSafeHTML ? escape(String(value)) : String(value);
  };

  const renderObject = (object: object, prefix = '', isTopLevel = true): string[] =>
    Object.entries(object)
      .sort(a => (typeof a[1] === 'object' ? 1 : -1))
      .reduce((acc, [key, value]) => {
        if (ignoredKeys.includes(key) || value === null || value === undefined) {
          return acc;
        }
        const formattedKey = formatKey(key);
        const escapedKey = asSafeHTML ? escape(formattedKey) : formattedKey;

        if (typeof value === 'object') {
          if (key === 'details') {
            return [...acc, ...renderObject(value, '', isTopLevel)];
          }
          const keyLabel = asSafeHTML && isTopLevel ? `<strong>${escapedKey}</strong>` : escapedKey;
          return [...acc, keyLabel, ...renderObject(value, '  ', false)];
        }

        const escapedValue = escapeValue(value);
        const keyLabel = asSafeHTML && isTopLevel ? `<strong>${escapedKey}</strong>` : escapedKey;
        return [...acc, `${prefix}${keyLabel}${escapedValue}`];
      }, [] as string[]);

  const lines = renderObject(payoutMethodData);

  return lines.join(separator);
};

export const getOAuthUrl = (state: string): string => {
  return `${config.transferwise.oauthUrl}/oauth/authorize/?client_id=${config.transferwise.clientId}&redirect_uri=${config.transferwise.redirectUri}&state=${state}`;
};

export const getOrRefreshToken = async ({
  code,
  refreshToken,
  application,
  errorMeta,
}: {
  code?: string;
  refreshToken?: string;
  application?: boolean;
  errorMeta?: Parameters<typeof reportErrorToSentry>[1];
}): Promise<AccessToken> => {
  let data;
  // Refresh Token
  if (refreshToken) {
    data = { grant_type: 'refresh_token', refresh_token: refreshToken };
  }
  // Request user token
  else if (code) {
    data = {
      grant_type: 'authorization_code',
      client_id: config.transferwise.clientId,
      code,
      redirect_uri: config.transferwise.redirectUri,
    };
  }
  // Request application token
  else if (application) {
    data = { grant_type: 'client_credentials' };
  } else {
    return;
  }

  const params = new url.URLSearchParams(data);
  try {
    const token: AccessToken = await axiosClient
      .post(`/oauth/token`, params.toString(), {
        auth: { username: config.transferwise.clientId, password: config.transferwise.clientSecret },
      })
      .then(getData);

    debug(`getOrRefreshUserToken: ${JSON.stringify(token, null, 2)}`);
    return token;
  } catch (e) {
    debug(JSON.stringify(e));
    reportErrorToSentry(e as Error, { feature: FEATURE.TRANSFERWISE, ...errorMeta });
    const error = parseError(e as AxiosError<WiseErrorData>, "There was an error while refreshing host's Wise token");
    throw error;
  }
};

export const listApplicationWebhooks = async (): Promise<Webhook[]> => {
  const { access_token } = await getOrRefreshToken({ application: true });

  try {
    const webhooks = await axiosClient
      .get(`/v3/applications/${config.transferwise.clientKey}/subscriptions`, {
        headers: { Authorization: `Bearer ${access_token}` },
      })
      .then(getData);
    return webhooks;
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, {
      feature: FEATURE.TRANSFERWISE,
      requestPath: '/v3/applications/:key/subscriptions',
    });
    throw new Error("There was an error while listing Wise's application webhooks");
  }
};

export const createApplicationWebhook = async (webhookInfo: WebhookCreateInput): Promise<Webhook> => {
  const { access_token } = await getOrRefreshToken({ application: true });
  debug(`createApplicationWebhook: ${JSON.stringify(webhookInfo, null, 2)}`);
  try {
    const webhook: Webhook = await axiosClient
      .post(`/v3/applications/${config.transferwise.clientKey}/subscriptions`, webhookInfo, {
        headers: { Authorization: `Bearer ${access_token}` },
      })
      .then(getData);
    return webhook;
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, {
      feature: FEATURE.TRANSFERWISE,
      requestPath: '/v3/applications/:key/subscriptions',
    });
    throw new Error("There was an error while creating Wise's application webhook");
  }
};

export const deleteApplicationWebhook = async (id: string | number): Promise<Record<string, unknown>> => {
  const { access_token } = await getOrRefreshToken({ application: true });
  debug(`deleteApplicationWebhook: id ${id}`);
  try {
    return await axiosClient
      .delete(`/v3/applications/${config.transferwise.clientKey}/subscriptions/${id}`, {
        headers: { Authorization: `Bearer ${access_token}` },
      })
      .then(getData);
  } catch (e) {
    logger.error(e);
    reportErrorToSentry(e as Error, {
      feature: FEATURE.TRANSFERWISE,
      requestPath: '/v3/applications/:key/subscriptions/:id',
    });
    throw new Error("There was an error while deleting Wise's application webhook");
  }
};
