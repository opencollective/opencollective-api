import config from 'config';
import { get } from 'lodash';
import moment from 'moment';

import models, { Collective, Op, Transaction } from '../models';
import { USTaxFormType } from '../models/LegalDocument';

import { TOKEN_EXPIRATION_PDF } from './auth';
import { fetchWithTimeout } from './fetch';
import logger from './logger';
import { reportErrorToSentry, reportMessageToSentry } from './sentry';
import { parseToBoolean } from './utils';

export const getTransactionPdf = async (transaction: Transaction, user) => {
  if (parseToBoolean(config.pdfService.fetchTransactionsReceipts) === false || !config.host.pdf) {
    return;
  }

  const pdfUrl = `${config.host.pdf}/receipts/transaction/${transaction.uuid}/receipt.pdf`;
  const accessToken = user.jwt({}, TOKEN_EXPIRATION_PDF);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'x-api-key': config.keys.opencollective.pdfApiKey,
  };

  return fetchWithTimeout(pdfUrl, { method: 'get', headers, timeoutInMs: 10000 })
    .then(response => {
      const { status } = response;
      if (status >= 200 && status < 300) {
        return response.arrayBuffer().then(ab => Buffer.from(ab));
      } else {
        logger.warn('Failed to fetch PDF');
        return null;
      }
    })
    .catch(error => {
      logger.error(`Error fetching PDF: ${error.message}`);
      reportErrorToSentry(error);
    });
};

export const getConsolidatedInvoicesData = async (
  fromCollective: Collective,
  { includeIncognito = true }: { includeIncognito?: boolean } = {},
) => {
  const fromAccountCondition = [fromCollective.id];

  const incognitoProfile = includeIncognito ? await fromCollective.getIncognitoProfile() : null;
  if (incognitoProfile) {
    fromAccountCondition.push(incognitoProfile.id);
  }

  const where: {
    kind: string[];
    createdAt: { [Op.lt]: moment.Moment };
    [Op.or]: Record<string, number | number[]>[];
    HostCollectiveId?: { [Op.ne]: number };
  } = {
    kind: ['CONTRIBUTION', 'PLATFORM_TIP', 'ADDED_FUNDS'],
    createdAt: { [Op.lt]: moment().startOf('month') },
    [Op.or]: [{ FromCollectiveId: fromAccountCondition }, { UsingGiftCardFromCollectiveId: fromCollective.id }],
  };

  // If collective is a Host account, we'll ignore receipts that were fulfilled by the same host
  if (fromCollective.hasMoneyManagement) {
    where['HostCollectiveId'] = { [Op.ne]: fromCollective.id };
  }

  const transactions = await models.Transaction.findAll({
    attributes: ['createdAt', 'HostCollectiveId'],
    where,
  });

  const hostsById: Record<number, Collective | null> = {};
  const invoicesByKey: Record<
    string,
    {
      HostCollectiveId: number;
      FromCollectiveId: number;
      slug: string;
      year: number;
      month: number;
      totalTransactions: number;
    }
  > = {};
  for (const transaction of transactions) {
    const HostCollectiveId = transaction.HostCollectiveId;
    if (!HostCollectiveId) {
      continue;
    }

    if (!hostsById[HostCollectiveId]) {
      hostsById[HostCollectiveId] = await models.Collective.findByPk(HostCollectiveId, {
        attributes: ['id', 'slug'],
      });
    }

    const createdAt = new Date(transaction.createdAt);
    const year = createdAt.getFullYear();
    const month = createdAt.getMonth() + 1;
    const monthToDigit = month < 10 ? `0${month}` : `${month}`;
    const slug = `${year}${monthToDigit}.${hostsById[HostCollectiveId]!.slug}.${fromCollective.slug}`;
    const totalTransactions = invoicesByKey[slug] ? invoicesByKey[slug].totalTransactions + 1 : 1;

    invoicesByKey[slug] = {
      HostCollectiveId,
      FromCollectiveId: fromCollective.id,
      slug,
      year,
      month,
      totalTransactions,
    };
  }

  const invoices = Object.values(invoicesByKey);
  invoices.sort((a, b) => {
    return b.slug.localeCompare(a.slug);
  });

  return invoices;
};

export const getConsolidatedInvoicePdfs = async fromCollective => {
  if (parseToBoolean(config.pdfService.fetchTransactionsReceipts) === false || !config.host.pdf) {
    return;
  }

  // Get invoices
  const invoices = await getConsolidatedInvoicesData(fromCollective);

  const pdfAttachments: { filename: string; content: string }[] = [];

  // Get URL info from invoices
  for (const invoice of invoices) {
    const invoiceInfo = get(invoice, 'slug').split('.');
    const dateYYYYMM = invoiceInfo[0];
    const month = dateYYYYMM.slice(-2);
    const year = dateYYYYMM.slice(0, 4);
    const startDate = moment([year, month]);
    const endDate = moment(startDate).endOf('month');
    const startOfMonth = startDate.toISOString();
    const endOfMonth = endDate.toISOString();
    const toOrgCollectiveSlug = invoiceInfo[1];
    const fromCollectiveSlug = invoiceInfo[2];

    // Get user so we can generate access token
    const fromCollectiveUser = await models.User.findOne({
      where: { CollectiveId: invoice.FromCollectiveId },
    });

    // Call PDF service for the invoice
    const pdfUrl = `${config.host.pdf2}/receipts/period/${fromCollectiveSlug}/${toOrgCollectiveSlug}/${startOfMonth}/${endOfMonth}/receipt.pdf`;
    const accessToken = fromCollectiveUser!.jwt({}, TOKEN_EXPIRATION_PDF);
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'x-api-key': config.keys.opencollective.pdfApiKey,
    };

    let invoicePdf;
    try {
      const response = await fetchWithTimeout(pdfUrl, { method: 'get', headers, timeoutInMs: 10000 });

      const { status } = response;
      if (status >= 200 && status < 300) {
        invoicePdf = await response.text();
      } else {
        logger.warn('Failed to fetch PDF');
      }
    } catch (error) {
      logger.error(`Error fetching PDF: ${(error as Error).message}`);
      reportErrorToSentry(error as Error);
    }

    // Push invoice to attachments if fetch is successful
    if (invoicePdf) {
      pdfAttachments.push({
        filename: `${fromCollectiveSlug}_${toOrgCollectiveSlug}_${startOfMonth}_${endOfMonth}.pdf`,
        content: invoicePdf,
      });
    }
  }

  return pdfAttachments;
};

export const getUSTaxFormPdf = async (formType: USTaxFormType, formData: Record<string, unknown>) => {
  if (!config.host.pdf) {
    throw new Error('The PDF generation service is not available at this time');
  }

  const pdfURL = new URL(`${config.host.pdf}/tax-forms/${formType}.pdf`);
  const base64Values = Buffer.from(JSON.stringify(formData)).toString('base64');
  pdfURL.searchParams.set('formType', formType);
  pdfURL.searchParams.set('values', base64Values);
  pdfURL.searchParams.set('isFinal', 'true');

  let response;
  try {
    const headers = {
      'x-api-key': config.keys.opencollective.pdfApiKey,
    };
    response = await fetchWithTimeout(pdfURL.toString(), { method: 'get', headers, timeoutInMs: 15000 });
  } catch (e) {
    reportErrorToSentry(e as Error, { severity: 'error', extra: { formType, formData } });
    throw new Error(`Failed to generate PDF. The service is either offline or unresponsive.`);
  }

  const { status } = response;
  if (status >= 200 && status < 300) {
    return Buffer.from(await response.arrayBuffer());
  } else {
    reportMessageToSentry(`Failed to generate PDF: ${status}`, { extra: { formType, formData } });
    throw new Error(`Failed to generate PDF`);
  }
};
