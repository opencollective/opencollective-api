import { isNull, merge, pickBy } from 'lodash';

import ExpenseStatus from '../constants/expense-status';
import ExpenseType from '../constants/expense-type';
import { Loaders } from '../graphql/loaders';
import { Collective, Expense } from '../models';

import { FEATURE, hasFeature } from './allowed-features';

/**
 * Paid expenses belong to their paying host. Other expenses use the approved current account/parent
 * host when the historical host is absent or stale. Callbacks let collection queries batch the reads.
 */
export const getExpenseHost = async (
  expense: Pick<Expense, 'CollectiveId' | 'HostCollectiveId' | 'status' | 'collective'>,
  {
    getCollectiveById,
    isApproved,
  }: {
    getCollectiveById: (id: number) => Promise<Collective | null>;
    isApproved: (id: number) => Promise<boolean>;
  },
): Promise<Collective | null> => {
  const collective = expense.collective || (await getCollectiveById(expense.CollectiveId));
  if (!collective) {
    return null;
  }

  const hasStaleHost =
    expense.HostCollectiveId &&
    expense.HostCollectiveId !== collective.HostCollectiveId &&
    expense.status !== ExpenseStatus.PAID;
  if (expense.HostCollectiveId && !hasStaleHost) {
    return getCollectiveById(expense.HostCollectiveId);
  }

  return getApprovedHost(collective, { getCollectiveById, isApproved });
};

/**
 * The host currently in charge of an account: its own host once approved (hosts are their own host),
 * otherwise its parent's approved host.
 */
export const getApprovedHost = async (
  collective: Collective,
  {
    getCollectiveById,
    isApproved,
  }: {
    getCollectiveById: (id: number) => Promise<Collective | null>;
    isApproved: (id: number) => Promise<boolean>;
  },
): Promise<Collective | null> => {
  if (collective.HostCollectiveId && (await isApproved(collective.id))) {
    const host = collective.host || (await getCollectiveById(collective.HostCollectiveId));
    if (host) {
      return host;
    }
  }

  const parent = collective.ParentCollectiveId ? await getCollectiveById(collective.ParentCollectiveId) : null;
  return parent?.HostCollectiveId && (await isApproved(parent.id))
    ? parent.host || getCollectiveById(parent.HostCollectiveId)
    : null;
};

export const getSupportedExpenseTypes = async (
  collective: Collective,
  { loaders = null }: { loaders?: Loaders } = {},
) => {
  const getCollectiveById = async (id: number) =>
    loaders ? loaders.Collective.byId.load(id) : await Collective.findByPk(id);

  const host = collective.hasMoneyManagement
    ? collective
    : collective.host || (collective.HostCollectiveId && (await getCollectiveById(collective.HostCollectiveId)));
  const parent = collective.ParentCollectiveId && (await getCollectiveById(collective.ParentCollectiveId));

  // Aggregate all configs, using the order of priority collective > parent > host
  // Unknown keys (e.g. legacy `invoices`) are ignored: they are not valid `ExpenseType` values and would break the API
  const getExpenseTypes = account =>
    pickBy(
      account?.settings?.expenseTypes,
      (value, key) => !isNull(value) && Object.values(ExpenseType).includes(key as ExpenseType),
    );
  const defaultExpenseTypes = { GRANT: false, INVOICE: true, RECEIPT: true };
  const aggregatedConfig = merge(defaultExpenseTypes, ...[host, parent, collective].map(getExpenseTypes));
  const supportedFromConfig = Object.keys(aggregatedConfig).filter(key => aggregatedConfig[key]); // Return only the truthy ones
  if (supportedFromConfig.includes('GRANT')) {
    const hasGrantsFeature = await hasFeature(host, FEATURE.FUNDS_GRANTS_MANAGEMENT, { loaders });
    if (!hasGrantsFeature) {
      return supportedFromConfig.filter(type => type !== 'GRANT');
    }
  }

  return supportedFromConfig;
};
