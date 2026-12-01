import axios from 'axios';
import config from 'config';
import { isEmpty, isNil, kebabCase, omit } from 'lodash';
import moment from 'moment';
import assert from 'node:assert';
import Stream from 'node:stream';

import type { AccountReferenceInput } from '../../graphql/v2/input/AccountReferenceInput';
import type { ExpenseReferenceInputFields } from '../../graphql/v2/input/ExpenseReferenceInput';
import type { OrderReferenceInputGraphQLType } from '../../graphql/v2/input/OrderReferenceInput';
import { UploadedFile } from '../../models';
import { ExportRequestTypes } from '../../models/ExportRequest';

import type { ExportProcessor } from './types';

/**
 * The transaction search filter as provided by the REST service, translated to URL search params.
 * Fields not listed here are ignored.
 */
type TransactionExportRequestVariables = {
  account?: AccountReferenceInput;
  excludeAccount?: AccountReferenceInput;
  expense?: ExpenseReferenceInputFields;
  order?: OrderReferenceInputGraphQLType;
  expenseType?: string | string[];
  kind?: string | string[];
  amount?: {
    gte?: { valueInCents: number; currency?: string };
    lte?: { valueInCents: number; currency?: string };
  };
  paymentMethodService?: string | string[];
  paymentMethodType?: string | string[];
  manualPaymentProvider?: Array<{ id: string }>;
  paymentMethod?: Array<{ id: string }>;
  payoutMethod?: { id: string };
  virtualCard?: Array<{ id: string }>;
  type?: string;
  searchTerm?: string;
  dateFrom?: string;
  dateTo?: string;
  clearedFrom?: string;
  clearedTo?: string;
  isRefund?: boolean;
  hasDebt?: boolean;
  includeEditedReversedTransactions?: boolean;
  merchantId?: string;
  accountingCategory?: string | string[];
  group?: string | string[];
};

type TransactionExportRequestParameters = {
  fields?: string[];
  useFieldNames?: boolean;
  isHostReport?: boolean;
  flattenTaxesAndPaymentProcessorFees?: boolean;
  fetchAll?: boolean;
  variables?: TransactionExportRequestVariables;
};

const safeJoinString = (value: string[] | string) => (Array.isArray(value) ? value.join(',') : value);

/** Encodes a value as a single URL path segment, so that it can never add or remove path segments. */
const encodePathSegment = (value: string): string => {
  assert(typeof value === 'string' && value && value !== '.' && value !== '..', 'Invalid account slug for export URL');
  return encodeURIComponent(value);
};

/** If neither the download nor the upload moves data for this long, the export stream is considered wedged. */
export const EXPORT_IDLE_TIMEOUT_MS = 15 * 60_000;

export const makeUrl = ({
  account,
  isHostReport,
  variables = {},
  flattenTaxesAndPaymentProcessorFees,
  useFieldNames,
  fields,
  fetchAll,
}: TransactionExportRequestParameters & { account: AccountReferenceInput }) => {
  const queryFilter = { variables };
  const url = new URL(config.host.rest);
  const endpoint = isHostReport ? 'hostTransactions.csv' : 'transactions.csv';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/v2/${encodePathSegment(account?.slug)}/${endpoint}`;

  if (isHostReport) {
    if (queryFilter.variables.account) {
      url.searchParams.set('account', queryFilter.variables.account.slug);
    }
    if (queryFilter.variables.excludeAccount) {
      url.searchParams.set('excludeAccount', queryFilter.variables.excludeAccount.slug);
    }
  }
  if (fetchAll) {
    url.searchParams.set('fetchAll', '1');
  }

  url.searchParams.set('includeGiftCardTransactions', '1');
  url.searchParams.set('includeIncognitoTransactions', '1');
  url.searchParams.set('includeChildrenTransactions', '1');

  if (queryFilter.variables.expenseType) {
    url.searchParams.set('expenseType', safeJoinString(queryFilter.variables.expenseType));
  }
  if (queryFilter.variables.kind) {
    url.searchParams.set('kind', safeJoinString(queryFilter.variables.kind));
  }
  if (queryFilter.variables.amount) {
    if (queryFilter.variables.amount.gte) {
      url.searchParams.set('minAmount', String(queryFilter.variables.amount.gte.valueInCents));
    }
    if (queryFilter.variables.amount.lte) {
      url.searchParams.set('maxAmount', String(queryFilter.variables.amount.lte.valueInCents));
    }
  }
  if (queryFilter.variables.paymentMethodService) {
    url.searchParams.set('paymentMethodService', safeJoinString(queryFilter.variables.paymentMethodService));
  }
  if (queryFilter.variables.paymentMethodType) {
    url.searchParams.set('paymentMethodType', safeJoinString(queryFilter.variables.paymentMethodType));
  }
  if (!isEmpty(queryFilter.variables.manualPaymentProvider)) {
    url.searchParams.set(
      'manualPaymentProvider',
      queryFilter.variables.manualPaymentProvider!.map(provider => provider.id).join(','),
    );
  }
  if (!isEmpty(queryFilter.variables.paymentMethod)) {
    url.searchParams.set('paymentMethod', queryFilter.variables.paymentMethod!.map(pm => pm.id).join(','));
  }
  if (queryFilter.variables.payoutMethod?.id) {
    url.searchParams.set('payoutMethod', queryFilter.variables.payoutMethod.id);
  }
  if (!isEmpty(queryFilter.variables.virtualCard)) {
    url.searchParams.set('virtualCard', queryFilter.variables.virtualCard!.map(vc => vc.id).join(','));
  }
  if (queryFilter.variables.type) {
    url.searchParams.set('type', queryFilter.variables.type);
  }
  if (queryFilter.variables.searchTerm) {
    url.searchParams.set('searchTerm', queryFilter.variables.searchTerm);
  }
  if (queryFilter.variables.dateFrom) {
    url.searchParams.set('dateFrom', queryFilter.variables.dateFrom);
  }
  if (queryFilter.variables.dateTo) {
    url.searchParams.set('dateTo', queryFilter.variables.dateTo);
  }
  if (queryFilter.variables.clearedFrom) {
    url.searchParams.set('clearedFrom', queryFilter.variables.clearedFrom);
  }
  if (queryFilter.variables.clearedTo) {
    url.searchParams.set('clearedTo', queryFilter.variables.clearedTo);
  }
  if (!isNil(queryFilter.variables.isRefund)) {
    url.searchParams.set('isRefund', queryFilter.variables.isRefund ? '1' : '0');
  }
  if (!isNil(queryFilter.variables.hasDebt)) {
    url.searchParams.set('hasDebt', queryFilter.variables.hasDebt ? '1' : '0');
  }
  if (!isNil(queryFilter.variables.includeEditedReversedTransactions)) {
    url.searchParams.set(
      'includeEditedReversedTransactions',
      queryFilter.variables.includeEditedReversedTransactions ? '1' : '0',
    );
  }
  if (queryFilter.variables.order) {
    url.searchParams.set('orderId', String(queryFilter.variables.order.legacyId));
  }
  if (queryFilter.variables.expense) {
    url.searchParams.set('expenseId', String(queryFilter.variables.expense.legacyId));
  }
  if (queryFilter.variables.merchantId) {
    url.searchParams.set('merchantId', queryFilter.variables.merchantId);
  }
  if (queryFilter.variables.accountingCategory) {
    url.searchParams.set('accountingCategory', safeJoinString(queryFilter.variables.accountingCategory));
  }
  if (queryFilter.variables.group) {
    url.searchParams.set('group', safeJoinString(queryFilter.variables.group));
  }
  if (flattenTaxesAndPaymentProcessorFees) {
    url.searchParams.set('flattenPaymentProcessorFee', '1');
    url.searchParams.set('flattenTax', '1');
  }
  if (useFieldNames) {
    url.searchParams.set('useFieldNames', '1');
  }
  if (!isEmpty(fields)) {
    const selectedFields = fields!.join(',').replace('debitAndCreditAmounts', 'debitAmount,creditAmount');
    url.searchParams.set('fields', selectedFields);
  }

  return url.toString();
};

/** Set expiration date based on export type, with a 90 days fallback for unconfigured types. */
export const getExportExpirationDate = (type: ExportRequestTypes): Date => {
  const expirationDays = config.exports?.expirationDays?.[type] || 90;
  return moment().add(expirationDays, 'days').toDate();
};

export const processTransactionsRequest: ExportProcessor = async (request, workerAbortSignal) => {
  const user = await request.getCreatedByUser();
  assert(user, 'ExportRequest must have a CreatedByUser');
  const account = await request.getCollective();
  assert(account, 'ExportRequest must have a Collective');
  const token = await user.generateSessionToken({ createActivity: false, updateLastLoginAt: false });
  // The exported account is always the one the request was created (and permission-checked) for. Any `account`
  // key in the stored parameters is ignored: clients pass account filters through `variables` instead.
  const params = omit(request.parameters, ['account']) as TransactionExportRequestParameters;
  const url = makeUrl({ ...params, account: { slug: account.slug } });

  const abortController = new AbortController();
  // Propagate worker abort signal to the upload and download stream
  const propagateAbort = () => abortController.abort();
  workerAbortSignal.addEventListener('abort', propagateAbort, { once: true });

  let idleTimer: NodeJS.Timeout | null = null;
  try {
    const fileName = kebabCase(request.name) || `transactions-export`;
    const stream = new Stream.PassThrough();
    // Teardown helper: when either leg fails, cancel the other one so we never wait forever on a leg that
    // can no longer make progress (e.g. a download backpressured by a dead upload). The first failure wins.
    let failure: Error | null = null;
    const abortLegs = (error: Error) => {
      if (!failure) {
        failure = error;
      }
      stream.destroy();
      abortController.abort();
    };

    // Idle watchdog: if neither the download nor the upload moves data for `EXPORT_IDLE_TIMEOUT_MS`, the
    // stream is wedged (stalled upstream, half-open connection): tear both legs down so the attempt fails and
    // is retried instead of holding a worker slot and its heartbeat forever.
    const armIdleWatchdog = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(() => {
        abortLegs(new Error(`Export stalled: no data transferred for ${EXPORT_IDLE_TIMEOUT_MS / 60_000} minutes`));
      }, EXPORT_IDLE_TIMEOUT_MS);
    };

    const pUpload = UploadedFile.uploadStream(stream, 'TRANSACTIONS_CSV_EXPORT', user, {
      fileName: `${fileName}-${Date.now()}.csv`,
      mimetype: 'text/csv',
      abortController,
      onProgress: armIdleWatchdog,
    });

    const pDownload = axios
      .get(url, {
        responseType: 'stream',
        signal: abortController.signal,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })
      .then(
        response =>
          new Promise<void>((resolve, reject) => {
            // The S3 upload only completes when the pass-through ends: forward download stream failures and
            // settle when the pass-through is torn down, since a destroyed stream never drains the source
            response.data.on('data', armIdleWatchdog);
            response.data.on('error', (error: Error) => {
              abortLegs(error);
              reject(error);
            });
            response.data.on('end', resolve);
            stream.on('close', () => (failure ? reject(failure) : resolve()));
            response.data.pipe(stream);
          }),
        error => {
          abortLegs(error);
          throw error;
        },
      );
    pUpload.catch(error => abortLegs(error));
    armIdleWatchdog();

    // Wait for both legs to settle so a failed download can never leave the S3 upload running
    const [uploadResult, downloadResult] = await Promise.allSettled([pUpload, pDownload]);
    if (failure) {
      throw failure;
    } else if (downloadResult.status === 'rejected') {
      throw downloadResult.reason;
    } else if (uploadResult.status === 'rejected') {
      throw uploadResult.reason;
    }
    const uploadedFile = uploadResult.value;
    const expiresAt = getExportExpirationDate(request.type);

    await request.update({
      UploadedFileId: uploadedFile.id,
      expiresAt,
    });
  } finally {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    workerAbortSignal.removeEventListener('abort', propagateAbort);
  }
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const processHostedCollectivesRequest: ExportProcessor = async (_request, _abortSignal) => {
  throw new Error('Not implemented yet');
};
