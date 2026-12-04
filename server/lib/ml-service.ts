import config from 'config';

import { ExpenseType } from '../models/Expense';

import { fetchWithTimeout } from './fetch';

const ML_SERVICE_URL = config.host.ml;

type ExpenseCategoryPrediction = {
  code: string;
  name: string;
  confidence: number;
};

export const fetchExpenseCategoryPredictions = async ({
  hostSlug,
  accountSlug,
  type,
  description,
  items,
  isHostExpense,
  includeHostOnly,
  timeoutInMs = 6_000,
}: {
  hostSlug: string;
  accountSlug: string;
  type: ExpenseType;
  description: string;
  items: Array<{ description?: string }>;
  isHostExpense?: boolean;
  includeHostOnly?: boolean;
  timeoutInMs?: number;
}) => {
  if (!ML_SERVICE_URL) {
    return [];
  }

  const cleanStr = (str: string | undefined) => (!str ? '' : str.trim().toLocaleLowerCase());
  const urlParams = new URLSearchParams();
  urlParams.append('host_slug', hostSlug);
  urlParams.append('collective_slug', accountSlug);
  urlParams.append('type', type);
  urlParams.append('description', cleanStr(description));
  urlParams.append(
    'items',
    items
      .map(item => cleanStr(item.description))
      .filter(Boolean)
      .join(' | '),
  );

  if (isHostExpense !== undefined) {
    urlParams.append('is_host_expense', String(isHostExpense));
  }
  if (includeHostOnly !== undefined) {
    urlParams.append('include_host_only', String(includeHostOnly));
  }

  const response = await fetchWithTimeout(`${ML_SERVICE_URL}/models/expense-category?${urlParams}`, {
    timeoutInMs,
  });

  if (!response.ok) {
    // The service answers 400 for unsupported hosts and 500 when a model is unavailable
    throw new Error(`ML service returned HTTP ${response.status} for expense category predictions`);
  }

  const data = await response.json();
  return (data?.predictions || []) as ExpenseCategoryPrediction[];
};
