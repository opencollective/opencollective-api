import config from 'config';
import type Express from 'express';
import { get } from 'lodash';

import { CollectiveType } from '../../constants/collectives';
import FEATURE from '../../constants/feature';
import FEATURE_STATUS from '../../constants/feature-status';
import {
  getFeatureAccess,
  getFeatureAccessWithoutPricing,
  isFeatureBlockedForAccount,
} from '../../lib/allowed-features';
import { isPastEvent } from '../../lib/collectivelib';
import { getSupportedExpenseTypes } from '../../lib/expenses';
import { Collective } from '../../models';
import { type FeatureProbe, queryFeatureProbes } from '../loaders/feature-probes';

import { hasMultiCurrency } from './expenses';

type FeatureProbesRequest = {
  loaders?: { Collective?: { featureProbes?: Express.Request['loaders']['Collective']['featureProbes'] } };
};

/** The parts of the request that `checkReceiveFinancialContributions` reads */
type ContributionsCheckRequest = {
  remoteUser?: Express.Request['remoteUser'] | null;
  loaders: {
    Collective: {
      byId: { load: (id: number) => Promise<Collective> };
      featureProbes?: Express.Request['loaders']['Collective']['featureProbes'];
    };
  };
};

/**
 * Whether the account has the data that the probe looks for.
 *
 * With `req`, the probe joins the other probes of the request in one statement, and its result is cached for the
 * request. Without it, the probe runs alone and is never cached: mutations must use this form, as they would
 * otherwise return what was true before their own write.
 */
const hasData = async (
  collective: Collective,
  probe: FeatureProbe,
  req: FeatureProbesRequest | null = null,
): Promise<boolean> => {
  const key = { accountId: collective.id, probe };
  const loader = req?.loaders?.Collective?.featureProbes;
  return loader ? loader.load(key) : queryFeatureProbes([key]).then(([result]) => result);
};

const checkIsActive = async (
  promise: Promise<boolean>,
  fallback = FEATURE_STATUS.AVAILABLE,
): Promise<FEATURE_STATUS> => {
  return promise.then(result => (result ? FEATURE_STATUS.ACTIVE : fallback));
};

/**
 * @param batchProbes - Answer the data probes through the request loaders. Only for resolvers: see `hasData`.
 */
export const checkReceiveFinancialContributions = async (
  collective: Collective,
  req: ContributionsCheckRequest,
  { ignoreActive = false, batchProbes = false } = {},
) => {
  const probesReq = batchProbes ? req : null;
  if (!collective.HostCollectiveId || !collective.approvedAt) {
    return FEATURE_STATUS.DISABLED;
  } else if (!collective.isActive) {
    return FEATURE_STATUS.UNSUPPORTED;
  } else if (
    collective.type === CollectiveType.EVENT &&
    isPastEvent(collective) &&
    !req.remoteUser?.isAdminOfCollectiveOrHost(collective)
  ) {
    return FEATURE_STATUS.UNSUPPORTED;
  } else if (isFeatureBlockedForAccount(collective, FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS)) {
    return FEATURE_STATUS.DISABLED;
  }

  // Check if contributions are disabled on the parent (for projects and events under a frozen parent)
  if (collective.ParentCollectiveId) {
    const parent = await req.loaders.Collective.byId.load(collective.ParentCollectiveId);
    if (parent && isFeatureBlockedForAccount(parent, FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS)) {
      return FEATURE_STATUS.DISABLED;
    }
  }

  // Check if contributions are disabled at the host level
  const host = await req.loaders.Collective.byId.load(collective.HostCollectiveId);
  if (isFeatureBlockedForAccount(host, FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS)) {
    return FEATURE_STATUS.DISABLED;
  }

  // If `/donate` is disabled, the collective needs to have at least one active tier
  if (collective.settings?.disableCustomContributions) {
    const hasSomeActiveTiers = await hasData(collective, 'HAS_TIERS', probesReq);
    if (!hasSomeActiveTiers) {
      return FEATURE_STATUS.DISABLED;
    }
  }

  if (ignoreActive) {
    return FEATURE_STATUS.AVAILABLE;
  }

  return checkIsActive(hasData(collective, 'HAS_RECEIVED_CONTRIBUTIONS', probesReq));
};

const checkVirtualCardFeatureStatus = async (account: Collective, req: Express.Request) => {
  if (account.hasMoneyManagement) {
    if (get(account.settings, 'features.virtualCards')) {
      return checkIsActive(hasData(account, 'HAS_HOSTED_VIRTUAL_CARDS', req));
    }
  } else if (account.HostCollectiveId) {
    const host = account.host || (await account.getHostCollective({ loaders: req?.loaders }));
    if (host && get(host.settings, 'features.virtualCards')) {
      return checkIsActive(hasData(account, 'HAS_VIRTUAL_CARDS', req));
    }
  }

  return FEATURE_STATUS.DISABLED;
};

/**
 * @param req - Pass it from resolvers only, to answer the data probe through the request loaders: see `hasData`.
 */
export const checkCanUsePaymentMethods = async (collective: Collective, req: FeatureProbesRequest | null = null) => {
  // Ignore type if the account already has some payment methods setup. Useful for Organizations that were turned into Funds.
  if (await hasData(collective, 'HAS_USABLE_PAYMENT_METHODS', req)) {
    return FEATURE_STATUS.ACTIVE;
  } else if ([CollectiveType.USER, CollectiveType.ORGANIZATION].includes(collective.type)) {
    return FEATURE_STATUS.AVAILABLE;
  } else {
    return FEATURE_STATUS.UNSUPPORTED;
  }
};

export const checkCanRequestVirtualCards = async (req: Express.Request, collective: Collective) => {
  if (!collective.HostCollectiveId || !collective.isActive) {
    return FEATURE_STATUS.UNSUPPORTED;
  }

  const host = await collective.getHostCollective({ loaders: req.loaders });
  if (!host?.settings?.virtualcards?.requestcard) {
    return FEATURE_STATUS.DISABLED;
  }

  const balance = await collective.getBalance({ loaders: req.loaders });
  return balance > 0 ? FEATURE_STATUS.AVAILABLE : FEATURE_STATUS.DISABLED;
};

const checkMultiCurrencyExpense = async (collective: Collective, req: Express.Request): Promise<FEATURE_STATUS> => {
  if (!collective.HostCollectiveId || !collective.isActive) {
    return FEATURE_STATUS.UNSUPPORTED;
  }

  const host = collective.host || (await req.loaders.Collective.byId.load(collective.HostCollectiveId));
  if (!hasMultiCurrency(collective, host)) {
    return FEATURE_STATUS.UNSUPPORTED;
  }

  return FEATURE_STATUS.AVAILABLE;
};

const checkCanReceiveGrants = async (collective: Collective, req: Express.Request) => {
  if (collective.deactivatedAt) {
    return FEATURE_STATUS.DISABLED; // Archived accounts cannot receive grants
  }

  const supportedTypes = await getSupportedExpenseTypes(collective, { loaders: req.loaders });
  if (!supportedTypes.includes('GRANT')) {
    return FEATURE_STATUS.DISABLED;
  } else {
    return checkIsActive(hasData(collective, 'HAS_RECEIVED_GRANTS', req));
  }
};

const checkCanReceiveExpenses = async (collective: Collective, req: Express.Request) => {
  if (collective.deactivatedAt) {
    return FEATURE_STATUS.DISABLED; // Archived accounts cannot receive expenses
  }

  const supportedTypes = await getSupportedExpenseTypes(collective, { loaders: req.loaders });
  if (!supportedTypes.includes('INVOICE') && !supportedTypes.includes('RECEIPT')) {
    return FEATURE_STATUS.DISABLED;
  } else {
    return checkIsActive(hasData(collective, 'HAS_RECEIVED_EXPENSES', req));
  }
};

/**
 * The probes that the status of a feature may read, as far as the account alone can tell. A probe that is read
 * without being listed here costs one more statement.
 *
 * Some are loaded for nothing, like the one of `RECEIVE_GRANTS` for the many accounts that do not accept grants, which
 * only their host tells. Each must then stay a single index lookup, whether the account has the data or not: see the
 * `expenses__collective_id_type` index.
 */
const getProbesOfFeature = (feature: FEATURE, collective: Collective): FeatureProbe[] => {
  switch (feature) {
    case FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS:
      if (!collective.HostCollectiveId || !collective.approvedAt || !collective.isActive) {
        return [];
      } else if (collective.settings?.disableCustomContributions) {
        return ['HAS_TIERS', 'HAS_RECEIVED_CONTRIBUTIONS'];
      } else {
        return ['HAS_RECEIVED_CONTRIBUTIONS'];
      }
    case FEATURE.RECEIVE_EXPENSES:
      return ['HAS_RECEIVED_EXPENSES'];
    case FEATURE.RECEIVE_GRANTS:
      return ['HAS_RECEIVED_GRANTS'];
    case FEATURE.UPDATES:
      return ['HAS_PUBLISHED_UPDATES'];
    case FEATURE.CONVERSATIONS:
      return ['HAS_CONVERSATIONS'];
    case FEATURE.RECURRING_CONTRIBUTIONS:
      return ['HAS_ACTIVE_RECURRING_CONTRIBUTIONS'];
    case FEATURE.TRANSFERWISE:
      return ['HAS_WISE_ACCOUNT'];
    case FEATURE.PAYPAL_PAYOUTS:
      return ['HAS_PAYPAL_ACCOUNT'];
    case FEATURE.EVENTS:
      return ['HAS_EVENTS'];
    case FEATURE.PROJECTS:
      return ['HAS_PROJECTS'];
    case FEATURE.CONNECTED_ACCOUNTS:
      return ['HAS_CONNECTED_COLLECTIVES'];
    case FEATURE.TRANSACTIONS:
      return ['HAS_TRANSACTIONS'];
    case FEATURE.USE_PAYMENT_METHODS:
      return ['HAS_USABLE_PAYMENT_METHODS'];
    case FEATURE.VIRTUAL_CARDS:
      if (collective.hasMoneyManagement) {
        return get(collective.settings, 'features.virtualCards') ? ['HAS_HOSTED_VIRTUAL_CARDS'] : [];
      } else {
        return collective.HostCollectiveId ? ['HAS_VIRTUAL_CARDS'] : [];
      }
    default:
      return [];
  }
};

/**
 * Asks the loader for the probes of a feature status before the resolver awaits anything.
 *
 * GraphQL calls the resolvers of all the selected features, for all the accounts of a list, in the same tick, and a
 * loader batches the keys it receives in the same tick. Loaded from here, the probes of a request make one statement.
 * Loaded after the host or its plan, they would be split in as many statements as there are round trips before them.
 *
 * The price: when the plan of the host turns out not to include the feature, its probe ran for nothing.
 */
const primeProbes = (feature: FEATURE, collective: Collective, req: FeatureProbesRequest | undefined): void => {
  const loader = req?.loaders?.Collective?.featureProbes;
  const access = getFeatureAccessWithoutPricing(collective, feature);
  if (!loader || (access && access.access !== 'AVAILABLE')) {
    return;
  }

  for (const probe of getProbesOfFeature(feature, collective)) {
    // The status reads the same cached promise, and reports its error. This one must not be left unhandled.
    loader.load({ accountId: collective.id, probe }).catch(() => {});
  }
};

/**
 * Returns a resolved that will give the `FEATURE_STATUS` for the given collective/feature.
 */
export const getFeatureStatusResolver =
  (feature: FEATURE) =>
  async (collective: Collective, _: unknown, req: Partial<Express.Request> | undefined): Promise<FEATURE_STATUS> => {
    if (!collective) {
      return FEATURE_STATUS.UNSUPPORTED;
    }

    // PAYPAL_CONNECT is a platform-level feature: check server config, ignore account settings
    if (feature === FEATURE.PAYPAL_CONNECT) {
      const clientId = config.paypal?.connect?.clientId;
      return clientId ? FEATURE_STATUS.AVAILABLE : FEATURE_STATUS.DISABLED;
    }

    primeProbes(feature, collective, req); // Must stay before the first `await`
    const { access } = await getFeatureAccess(collective, feature, { loaders: req?.loaders });
    if (access === 'UNSUPPORTED') {
      return FEATURE_STATUS.UNSUPPORTED;
    } else if (access === 'DISABLED') {
      return FEATURE_STATUS.DISABLED;
    }

    // Add some special cases that check for data to see if the feature is `ACTIVE` or just `AVAILABLE`
    // Right now only UPDATES, CONVERSATIONS, and RECURRING CONTRIBUTIONS
    switch (feature) {
      case FEATURE.ABOUT:
        return collective.longDescription ? FEATURE_STATUS.ACTIVE : FEATURE_STATUS.AVAILABLE;
      case FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS:
        return checkReceiveFinancialContributions(collective, req as Express.Request, { batchProbes: true });
      case FEATURE.RECEIVE_EXPENSES:
        return checkCanReceiveExpenses(collective, req as Express.Request);
      case FEATURE.RECEIVE_GRANTS:
        return checkCanReceiveGrants(collective, req as Express.Request);
      case FEATURE.MULTI_CURRENCY_EXPENSES:
        return checkMultiCurrencyExpense(collective, req as Express.Request);
      case FEATURE.UPDATES:
        return checkIsActive(hasData(collective, 'HAS_PUBLISHED_UPDATES', req));
      case FEATURE.CONVERSATIONS:
        return checkIsActive(hasData(collective, 'HAS_CONVERSATIONS', req));
      case FEATURE.RECURRING_CONTRIBUTIONS:
        return checkIsActive(hasData(collective, 'HAS_ACTIVE_RECURRING_CONTRIBUTIONS', req));
      case FEATURE.TRANSFERWISE:
        return checkIsActive(hasData(collective, 'HAS_WISE_ACCOUNT', req));
      case FEATURE.EVENTS:
        return checkIsActive(hasData(collective, 'HAS_EVENTS', req));
      case FEATURE.PROJECTS:
        return checkIsActive(hasData(collective, 'HAS_PROJECTS', req));
      case FEATURE.CONNECTED_ACCOUNTS:
        return checkIsActive(hasData(collective, 'HAS_CONNECTED_COLLECTIVES', req));
      case FEATURE.TRANSACTIONS:
        return checkIsActive(hasData(collective, 'HAS_TRANSACTIONS', req));
      case FEATURE.USE_PAYMENT_METHODS:
        return checkCanUsePaymentMethods(collective, req);
      case FEATURE.VIRTUAL_CARDS:
        return checkVirtualCardFeatureStatus(collective, req as Express.Request);
      case FEATURE.REQUEST_VIRTUAL_CARDS:
        return checkCanRequestVirtualCards(req as Express.Request, collective);
      case FEATURE.PAYPAL_PAYOUTS:
        return checkIsActive(hasData(collective, 'HAS_PAYPAL_ACCOUNT', req), FEATURE_STATUS.DISABLED);
      case FEATURE.PUBLIC_PROFILE: {
        if (collective.isIncognito) {
          return FEATURE_STATUS.DISABLED;
        }
        // For vendors, the PUBLIC_PROFILE is an opt-in feature that needs to be explicitly enabled by fiscal-host admin.
        else if (collective.type === CollectiveType.VENDOR && collective.settings?.features?.publicProfile !== true) {
          return FEATURE_STATUS.DISABLED;
        }
        return FEATURE_STATUS.ACTIVE;
      }
      default:
        return FEATURE_STATUS.ACTIVE;
    }
  };
