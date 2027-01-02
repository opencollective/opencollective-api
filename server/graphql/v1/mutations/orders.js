import assert from 'assert';
import crypto from 'crypto';

import * as LibTaxes from '@opencollective/taxes';
import config from 'config';
import debugLib from 'debug';
import { get, isEmpty, isNil, omit, pick, set } from 'lodash';

import activities from '../../../constants/activities';
import { CollectiveType } from '../../../constants/collectives';
import FEATURE from '../../../constants/feature';
import INTERVALS from '../../../constants/intervals';
import status from '../../../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../constants/paymentMethods';
import roles from '../../../constants/roles';
import { VAT_OPTIONS } from '../../../constants/vat';
import { purgeCacheForCollective } from '../../../lib/cache';
import { checkCaptcha } from '../../../lib/check-captcha';
import { isValidLegalName } from '../../../lib/contributor-info';
import { assertContributorInfoForOrder } from '../../../lib/contributor-info-order';
import { roundCentsAmount } from '../../../lib/currency';
import { getOrCreateGuestProfile } from '../../../lib/guest-accounts';
import { mustUpdateLocation } from '../../../lib/location';
import { assertNotBlockedByHost } from '../../../lib/moderation/blocked-accounts';
import { applyPendingTierChangeAfterCharge } from '../../../lib/order-tier-change';
import {
  executeOrder,
  getOrderPaymentReference,
  isBalanceOnlyCollectiveType,
  isPlatformTipEligible,
  processOrder,
} from '../../../lib/payments';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import { getChargeRetryCount, getNextChargeAndPeriodStartDates } from '../../../lib/recurring-contributions';
import {
  checkGuestContribution,
  checkManualOrdersLimit,
  checkOrdersLimit,
  cleanOrdersLimit,
  getOrdersLimitKeys,
} from '../../../lib/security/limit';
import { orderFraudProtection } from '../../../lib/security/order';
import { reportErrorToSentry } from '../../../lib/sentry';
import {
  mapErrorToType,
  MetricEvent,
  MetricFlow,
  MetricProvider,
  paymentServiceToMetricProvider,
  recordPaymentOutcome,
} from '../../../lib/sentry/metrics';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import { canUseFeature } from '../../../lib/user-permissions';
import { formatCurrency } from '../../../lib/utils';
import models, { Op, Order } from '../../../models';
import { checkReceiveFinancialContributions } from '../../common/features';
import { assertOrderAmountMatchesTier, canAddFundsFromAccount } from '../../common/orders';
import {
  BadRequest,
  FeatureNotAllowedForUser,
  FeatureNotSupportedForCollective,
  Forbidden,
  NotFound,
  Unauthorized,
  ValidationFailed,
} from '../../errors';
import { fetchManualPaymentProviderWithReference } from '../../v2/input/ManualPaymentProviderInput';
const debug = debugLib('orders');

const mustUpdateNames = (fromAccount, fromAccountInfo) => {
  return (
    (!fromAccount.name && fromAccountInfo?.name) ||
    (!fromAccount.legalName && fromAccountInfo?.legalName) ||
    // Replace a legal name that is too short for tax reporting by a valid one
    (!isValidLegalName(fromAccount.legalName) && isValidLegalName(fromAccountInfo?.legalName))
  );
};

/**
 * Whether the info sent with an order is saved on the contributing profile: only by an admin of the profile (or of its
 * host), or for a guest contribution made with an unverified guest profile (we don't want to let guests update the
 * profile of an existing account that they may not own)
 */
const canUpdateProfileInfo = (remoteUser, fromAccount, isGuest) => {
  if (isGuest) {
    return Boolean(fromAccount.data?.isGuest);
  } else {
    return Boolean(remoteUser?.isAdminOfCollectiveOrHost(fromAccount));
  }
};

/**
 * Checks that the profile has all requirements for this contribution (name, address, etc) and updates
 * it if necessary. Must be called **after** checking permissions and authentication!
 */
const checkAndUpdateProfileInfo = async (order, remoteUser, fromAccount, isGuest) => {
  const { fromAccountInfo, guestInfo } = order;
  const accountUpdatePayload = {};
  const existingLocation = await fromAccount.getLocation();
  const location = fromAccountInfo?.location || guestInfo?.location || existingLocation;
  // Same sources as the contributor info check (`assertContributorInfoForOrder`)
  const nameInfo = {
    name: fromAccountInfo?.name,
    legalName: fromAccountInfo?.legalName || guestInfo?.legalName,
  };

  if (canUpdateProfileInfo(remoteUser, fromAccount, isGuest)) {
    if (mustUpdateLocation(existingLocation, location)) {
      await fromAccount.setLocation(location);
    }
    if (mustUpdateNames(fromAccount, nameInfo)) {
      accountUpdatePayload.name = nameInfo.name || fromAccount.name;
      accountUpdatePayload.legalName = nameInfo.legalName || fromAccount.legalName;
    }
    if (!isEmpty(accountUpdatePayload)) {
      await fromAccount.update(accountUpdatePayload);
    }
  }
};

/**
 * Check the taxes for order, returns the tax info
 */
const getOrderTaxInfo = async (order, collective, host, tier, loaders) => {
  // Load optional data
  if (collective.ParentCollectiveId && !collective.parentCollective) {
    collective.parentCollective = await loaders.Collective.byId.load(collective.ParentCollectiveId);
  }

  const taxes = LibTaxes.getApplicableTaxes(collective, host, tier?.type);
  if (taxes.some(({ type }) => type === LibTaxes.TaxType.VAT)) {
    // ---- Taxes (VAT) ----
    const parentCollective = collective.parentCollective;
    let taxFromCountry = null;
    let taxPercent = 0;
    let vatSettings = {};

    // Load tax info from DB, ignore if amount is 0
    if (order.totalAmount !== 0 && tier && LibTaxes.isTierTypeSubjectToVAT(tier.type)) {
      const vatType =
        get(collective, 'settings.VAT.type') ||
        get(collective.parentCollective, 'settings.VAT.type') ||
        VAT_OPTIONS.HOST;

      const baseCountry = collective.countryISO || get(parentCollective, 'countryISO');
      if (vatType === VAT_OPTIONS.OWN) {
        taxFromCountry = LibTaxes.getVatOriginCountry(tier.type, baseCountry, baseCountry);
        vatSettings = { ...get(parentCollective, 'settings.VAT'), ...get(collective, 'settings.VAT') };
      } else if (vatType === VAT_OPTIONS.HOST) {
        const hostCountry = get(host, 'countryISO');
        taxFromCountry = LibTaxes.getVatOriginCountry(tier.type, hostCountry, baseCountry);
        vatSettings = get(host, 'settings.VAT') || {};
      }

      // Adapt tax based on country / tax ID number
      if (taxFromCountry) {
        if (!order.tax) {
          throw Error('This contribution should have a tax attached');
        } else if (!order.tax.country) {
          throw Error('This order has a tax attached, you must set a country');
        } else if (order.tax.idNumber && !LibTaxes.checkVATNumberFormat(order.tax.idNumber).isValid) {
          throw Error('Invalid VAT number');
        }

        const hasVatNumber = Boolean(order.tax.idNumber);
        taxPercent = LibTaxes.getVatPercentage(tier.type, taxFromCountry, order.tax.country, hasVatNumber);
      }
    }

    return {
      id: LibTaxes.TaxType.VAT,
      taxerCountry: taxFromCountry,
      taxedCountry: order.tax?.country,
      percentage: taxPercent,
      idNumber: order.tax?.idNumber,
      idNumberFrom: vatSettings.number,
    };
  } else if (taxes.some(({ type }) => type === LibTaxes.TaxType.GST)) {
    const hostGSTNumber = get(host, 'settings.GST.number');
    let taxPercent = LibTaxes.GST_RATE_PERCENT;
    if (!hostGSTNumber) {
      throw new Error('GST tax is not enabled for this host');
    } else if (order.tax.country && order.tax.country !== 'NZ') {
      taxPercent = 0;
    }

    return {
      id: LibTaxes.TaxType.GST,
      taxerCountry: host.countryISO,
      taxedCountry: order.tax.country,
      percentage: taxPercent,
      idNumber: order.tax.idNumber,
      idNumberFrom: hostGSTNumber,
    };
  }
};

const hasPaymentMethod = order => {
  const { paymentMethod } = order;
  if (!paymentMethod) {
    return false;
  } else if (paymentMethod.service === 'paypal' && paymentMethod.type === 'payment') {
    return Boolean(paymentMethod.data?.orderId);
  } else {
    return Boolean(
      paymentMethod.id ||
      paymentMethod.uuid ||
      paymentMethod.token ||
      paymentMethod.type === 'manual' ||
      paymentMethod.type === PAYMENT_METHOD_TYPE.PAYMENT_INTENT ||
      (paymentMethod.service === PAYMENT_METHOD_SERVICE.STRIPE && paymentMethod.data?.stripePaymentMethodId),
    );
  }
};

export const getOrderTaxInfoFromTaxInput = (tax, fromCollective, collective, host) => {
  return {
    id: tax.type,
    percentage: Math.round(tax.rate * 100),
    idNumber: tax.idNumber,
    taxedCountry: tax.country || fromCollective.countryISO,
    taxerCountry: (collective.type === 'EVENT' && collective.countryISO) || host.countryISO,
  };
};

// A skeleton of the order object to move it to typescript
// type OrderInputType = {
//   quantity: number;
//   amount: number;
//   platformTipAmount: number;
//   taxAmount: number;
//   totalAmount: number;
//   currency: SupportedCurrency;
//   interval: string;
//   tax: any;
//   paymentMethod: any;
//   fromCollective: any;
//   fromAccountInfo: any;
//   collective: any;
//   data: any;
//   customData: any;
//   isBalanceTransfer: boolean;
//   tier?: any;
//   guestInfo?: any;
//   context: any;
//   tags: string[];
// };

/**
 * Returns true if the payment method input resolves to the Host payment method (opencollective/host),
 * loading it from the database when only a reference (id/uuid) is provided.
 */
const isHostPaymentMethodInput = async paymentMethodInput => {
  let { service, type } = paymentMethodInput;
  if ((!service || !type) && (paymentMethodInput.id || paymentMethodInput.uuid)) {
    const where = paymentMethodInput.id ? { id: paymentMethodInput.id } : { uuid: paymentMethodInput.uuid };
    const paymentMethod = await models.PaymentMethod.findOne({ where, attributes: ['service', 'type'] });
    service = paymentMethod?.service;
    type = paymentMethod?.type;
  }

  return service === PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE && type === PAYMENT_METHOD_TYPE.HOST;
};

/**
 * Only people who can see an account can contribute to it. The one exception is the admin of a project or
 * event sending its balance to the parent account (balance transfer).
 */
export const assertCanSeeOrderRecipient = async (req, collective, { fromCollective, isBalanceTransfer }) => {
  const isBalanceTransferToParent =
    Boolean(isBalanceTransfer) &&
    Boolean(fromCollective) &&
    [CollectiveType.PROJECT, CollectiveType.EVENT].includes(fromCollective.type) &&
    fromCollective.ParentCollectiveId === collective.id &&
    Boolean(req.remoteUser?.isAdminOfCollective(fromCollective));

  if (!isBalanceTransferToParent) {
    await assertCanSeeAccount(req, collective);
  }
};

/** Payment methods charged with the payment intent made by `createStripePaymentIntent` (see `stripe/payment-intent.ts`) */
const PAYMENT_INTENT_METHOD_TYPES = [
  PAYMENT_METHOD_TYPE.PAYMENT_INTENT,
  PAYMENT_METHOD_TYPE.US_BANK_ACCOUNT,
  PAYMENT_METHOD_TYPE.SEPA_DEBIT,
  PAYMENT_METHOD_TYPE.LINK,
];

export async function createOrder(order, req) {
  debug('Beginning creation of order', order);
  const { loaders, ip: reqIp, mask: reqMask } = req;
  const userAgent = req.header('user-agent');
  let remoteUser = req.remoteUser;

  if (remoteUser && !canUseFeature(remoteUser, FEATURE.ORDER)) {
    throw new FeatureNotAllowedForUser();
  }

  // Check the existence of the recipient Collective
  if (!order.collective?.id) {
    throw new Error('Collective not found');
  }

  const collective = await loaders.Collective.byId.load(order.collective.id);
  if (!collective) {
    throw new Error(`No collective found: ${order.collective.id || order.collective.website}`);
  }

  await assertCanSeeOrderRecipient(req, collective, {
    fromCollective: order.fromCollective?.id ? await loaders.Collective.byId.load(order.fromCollective.id) : null,
    isBalanceTransfer: order.isBalanceTransfer,
  });

  if (order.fromCollective && order.fromCollective.id === collective.id) {
    throw new Error('Orders cannot be created for a collective by that same collective.');
  }

  const host = await collective.getHostCollective({ loaders: req.loaders });
  if (!host) {
    throw new Error('This collective has no host and cannot accept financial contributions at this time.');
  }

  const receiveOrdersStatus = await checkReceiveFinancialContributions(collective, req, { ignoreActive: true });

  // The balance of an account can still be sent to an account that does not accept contributions
  const isBalanceTransfer =
    order.isBalanceTransfer &&
    !order.tier &&
    order.paymentMethod?.type === PAYMENT_METHOD_TYPE.COLLECTIVE &&
    !order.paymentMethod.stripePaymentIntentId;
  if (!['ACTIVE', 'AVAILABLE'].includes(receiveOrdersStatus) && !isBalanceTransfer) {
    throw new Forbidden('This collective cannot receive financial contributions');
  }

  if (!remoteUser) {
    await checkGuestContribution(order, loaders);
  }

  if (order.interval && (!order.paymentMethod || order.paymentMethod?.type === PAYMENT_METHOD_TYPE.MANUAL)) {
    throw new ValidationFailed('Manual payment methods cannot be used for subscriptions');
  } else if (order.interval && order.totalAmount === 0) {
    throw new ValidationFailed('Subscriptions cannot be free');
  }

  if (order.paymentMethod?.stripePaymentIntentId) {
    const stripePaymentIntentId = order.paymentMethod.stripePaymentIntentId;
    const existingOrder = await Order.findOne({
      where: {
        data: { stripePaymentIntent: { id: stripePaymentIntentId } },
      },
    });

    if (existingOrder) {
      throw new ValidationFailed('Payment intent already used for another order');
    }
  }

  if (order.paymentMethod?.type === PAYMENT_METHOD_TYPE.MANUAL) {
    await checkManualOrdersLimit(remoteUser, reqIp);
  }
  // Persisted on the order so the Stripe webhook can release them for Payment Intent orders, which are confirmed
  // asynchronously (other payment methods are released by `cleanOrdersLimit` below, once the order is processed)
  const ordersLimitKeys = getOrdersLimitKeys(order, reqIp, reqMask);

  let orderCreated, isGuest, guestToken;
  try {
    // ---- Set defaults ----
    order.quantity = order.quantity ?? 1;
    order.taxAmount = order.taxAmount || 0;
    order.collective = collective;

    if (!Number.isInteger(order.quantity) || order.quantity < 1) {
      throw new ValidationFailed('Quantity must be at least 1');
    }

    if (order.platformTipAmount < 0) {
      throw new ValidationFailed('Platform tip amount cannot be negative');
    }

    let tier;
    if (order.tier) {
      tier = await models.Tier.findByPk(order.tier.id);
      if (!tier) {
        throw new Error(`No tier found with tier id: ${order.tier.id} for collective slug ${order.collective.slug}`);
      } else if (tier.CollectiveId !== collective.id) {
        throw new Error(
          `This tier (#${tier.id}) doesn't belong to the given Collective (${collective.name} #${collective.id})`,
        );
      } else if (
        host?.settings?.disabledTierTypes?.includes(tier.type) &&
        !models.Tier.getAllowedTierTypes(collective, host).includes(tier.type)
      ) {
        throw new ValidationFailed('This tier type is not allowed by the fiscal host of this account');
      }
    }

    // Free contributions are only possible through a free tier: without a tier, the contribution amount
    // (excluding taxes and platform tip) must be positive
    if (!tier) {
      const contributionAmount = order.totalAmount - order.taxAmount - (order.platformTipAmount || 0);
      if (contributionAmount <= 0) {
        throw new ValidationFailed('Contributions without a tier must have an amount');
      }
    }

    const paymentRequired = (order.totalAmount > 0 || tier?.requiresPayment()) && collective.isActive;
    debug('paymentRequired', paymentRequired, 'total amount:', order.totalAmount, 'isActive', collective.isActive);
    if (paymentRequired && !hasPaymentMethod(order)) {
      throw new Error('This order requires a payment method');
    }

    if (tier) {
      if (tier.data?.singleTicket) {
        if (order.quantity > 1) {
          throw new Error('Cannot order more than 1 ticket per account');
        } else if (order.fromCollective || remoteUser) {
          const existingTicket = await models.Order.findOne({
            where: {
              TierId: tier.id,
              FromCollectiveId: order.fromCollective?.id ?? remoteUser.CollectiveId,
              status: { [Op.not]: [status.ERROR, status.EXPIRED, status.NEW] },
            },
          });
          if (existingTicket) {
            throw new Error('Cannot order more than 1 ticket per account');
          }
        }
      }

      if (tier.maxQuantity) {
        const availableQuantity = await loaders.Tier.availableQuantity.load(tier.id);
        if (order.quantity > availableQuantity) {
          throw new Error(`No more tickets left for ${tier.name}`);
        }
      }
    }

    // Set remote user profile
    let fromCollective;

    // If a `fromCollective` is provided, we check its existence and if the user can create an order on its behalf
    if (order.fromCollective?.id) {
      fromCollective = await loaders.Collective.byId.load(order.fromCollective.id);
      if (!fromCollective) {
        throw new Error(`From collective id ${order.fromCollective.id} not found`);
      }

      // Check if the Collective paying for the order is not blocked/frozen
      if (!canUseFeature(fromCollective, FEATURE.ORDER)) {
        throw new FeatureNotSupportedForCollective();
      }

      // We only allow to add funds on behalf of a collective if the user is an admin of that collective, or an admin of
      // the host of the collective that receives the money who is allowed to add funds from that account
      if (remoteUser?.isAdminOfCollective(fromCollective)) {
        await twoFactorAuthLib.enforceForAccount(req, fromCollective, { onlyAskOnLogin: true });
      } else if (remoteUser?.isAdminOfCollective(host) && canAddFundsFromAccount(fromCollective, host, req)) {
        await twoFactorAuthLib.enforceForAccount(req, host, { onlyAskOnLogin: true });
      } else {
        await assertCanSeeAccount(req, fromCollective);
        throw new Error(
          `You don't have sufficient permissions to create an order on behalf of the ${
            fromCollective.name
          } ${fromCollective.type.toLowerCase()}`,
        );
      }
    } else if (remoteUser) {
      fromCollective = await loaders.Collective.byId.load(remoteUser.CollectiveId);
    }

    // Check currency
    const currency = (tier && tier.currency) || collective.currency;
    if (order.currency && order.currency !== currency) {
      throw new Error(`Invalid currency. Expected ${currency}.`);
    }

    // Counted on the contributing account: only once we know that the user can contribute from it
    await checkOrdersLimit(order, reqIp, reqMask);
    await orderFraudProtection(req, order).catch(error => {
      reportErrorToSentry(error, { transactionName: 'orderFraudProtection', user: req.remoteUser });
      throw new ValidationFailed(
        "There's something wrong with the payment, please contact support@opencollective.com.",
        undefined,
        { includeId: true },
      );
    });

    // Guest contribution
    let captchaResponse;
    if (!fromCollective) {
      // Create or retrieve guest profile from GUEST_TOKEN
      const creationRequest = { ip: reqIp, userAgent, mask: reqMask };

      // We're just enforcing Captcha if the order is using Credit Card
      const isCreditCardOrder = order.paymentMethod?.type === PAYMENT_METHOD_TYPE.CREDITCARD;
      if (isCreditCardOrder) {
        try {
          captchaResponse = await checkCaptcha(order.guestInfo?.captcha, reqIp);
        } catch (err) {
          throw new BadRequest(err.message, undefined, order.guestInfo?.captcha);
        }
      }

      // The legal name and location are saved by `checkAndUpdateProfileInfo`, once the contributor info check passed
      const guestInfoInput = {
        ...order.guestInfo,
        legalName: undefined,
        location: undefined,
        currency: order.currency,
      };
      // Free tickets: sign in when the email has an account
      const guestOptions = { throwIfAVerifiedAccountExists: !host.data?.isTrustedHost || !paymentRequired };
      const guestProfile = await getOrCreateGuestProfile(guestInfoInput, creationRequest, guestOptions);
      if (!canUseFeature(guestProfile.user, FEATURE.ORDER)) {
        throw new FeatureNotAllowedForUser();
      }

      remoteUser = guestProfile.user;
      fromCollective = guestProfile.collective;
      isGuest = true;
      guestToken = crypto.randomBytes(48).toString('hex');
    }

    // Host admins can record contributions from blocked accounts
    if (host && (isGuest || !remoteUser?.isAdminOfCollective(host))) {
      await assertNotBlockedByHost(host.id, { user: remoteUser, accounts: [fromCollective] });
    }

    // The host payment method ("Added Funds") bypasses balance checks and books funds on behalf of `fromCollective`.
    // Make sure we enforce the same permissions as `addFunds` to prevent host admins from using it to debit
    // accounts they don't own or host.
    if (paymentRequired && order.paymentMethod && (await isHostPaymentMethodInput(order.paymentMethod))) {
      if (!host || !canAddFundsFromAccount(fromCollective, host, req)) {
        throw new Forbidden(
          "You don't have the permission to add funds from accounts you don't own or host. Please contact support@opencollective.com if you want to enable this.",
        );
      }
    }

    // Enforce the host's contributor info requirements (same rules as the contribution flow), before updating the
    // profile (a rejected order must not save invalid info) and before any charge
    await assertContributorInfoForOrder({
      host,
      fromCollective,
      amount: (order.totalAmount || 0) - (order.taxAmount || 0) - (order.platformTipAmount || 0),
      currency,
      interval: order.interval,
      providedInfo: {
        legalName: order.fromAccountInfo?.legalName || order.guestInfo?.legalName,
        location: order.fromAccountInfo?.location || order.guestInfo?.location,
      },
      profileWillBeUpdated: canUpdateProfileInfo(remoteUser, fromCollective, isGuest),
      isGuest,
    });

    // Update the contributing profile with legal name / location
    await checkAndUpdateProfileInfo(order, remoteUser, fromCollective, isGuest);

    if (paymentRequired && order.paymentMethod && isBalanceOnlyCollectiveType(fromCollective.type)) {
      const { service, type } = order.paymentMethod;
      const isAllowedPaymentMethod =
        service === PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE &&
        (type === PAYMENT_METHOD_TYPE.COLLECTIVE || type === PAYMENT_METHOD_TYPE.HOST);
      if (!isAllowedPaymentMethod) {
        throw new ValidationFailed('This account can only pay with its balance');
      }
    }

    // ---- Taxes ----
    const taxInfo = await getOrderTaxInfo(order, collective, host, tier, loaders);
    const taxPercent = taxInfo?.percentage || 0;

    // Ensure tax amount is not out-of-bound
    if (order.taxAmount < 0) {
      throw Error('Tax amount cannot be negative');
    } else if (taxPercent === 0 && order.taxAmount !== 0) {
      throw Error(
        `This order should not have any tax attached. Received tax amount ${formatCurrency(order.taxAmount, currency)}`,
      );
    }

    // ---- Checks on totalAmount ----
    if (order.totalAmount < 0 || isNil(order.totalAmount)) {
      throw new Error(`Invalid total amount: ${order.totalAmount}`);
    }

    const tipAmount = order.platformTipAmount || 0;
    const netAmountForCollective = roundCentsAmount(order.totalAmount - order.taxAmount - tipAmount, currency);
    // A new order must never credit the collective with a negative net amount, even if
    // `quantity × unitAmount` happens to be self-consistent with a negative quantity.
    if (netAmountForCollective < 0) {
      throw new ValidationFailed(`Invalid net amount for collective: ${netAmountForCollective}`);
    }

    // Make sure the net amount and tax amount are correct, and that the amount matches the tier if there's one
    assertOrderAmountMatchesTier(tier, {
      baseAmountInCents: netAmountForCollective,
      unitAmountInCents: order.amount, // order.amount is always set when called from GraphQL v2
      taxAmountInCents: order.taxAmount,
      totalAmountInCents: order.totalAmount,
      quantity: order.quantity,
      currency,
      taxPercentage: taxPercent,
    });

    // Tiers with a fixed interval only accept contributions with this interval (free contributions excepted)
    if (
      tier?.interval &&
      tier.interval !== INTERVALS.FLEXIBLE &&
      tier.interval !== order.interval &&
      order.amount > 0
    ) {
      throw new ValidationFailed(`This tier only accepts contributions with a "${tier.interval}" interval`);
    }

    // Default status, will get updated after the order is processed
    let orderStatus = status.NEW;
    let manualPaymentProvider;
    const isManualPayment = get(order, 'paymentMethod.type') === 'manual';
    if (isManualPayment) {
      orderStatus = status.PENDING;
      assert(order.paymentMethod.manualPaymentProvider, 'manualPaymentProvider is required for manual payments');
      manualPaymentProvider = await fetchManualPaymentProviderWithReference(order.paymentMethod.manualPaymentProvider, {
        throwIfMissing: true,
        loaders: req.loaders,
      });
      if (manualPaymentProvider.CollectiveId !== host.id) {
        throw new Error(`This payment provider is not available for this account.`);
      } else if (manualPaymentProvider.archivedAt) {
        throw new Error(`This payment provider is not available anymore, please select a different one.`);
      }
    }

    let orderPublicData;
    if (order.data) {
      // There used to be some public values allowed (thegivingblock, ORDER_PUBLIC_DATA_FIELDS), but not anymore
      orderPublicData = pick(order.data, []);
    }

    // When the frontend explicitly indicates the tip was not offered (e.g. OSC platform tip A/B
    // treatment arm), persist the order as not eligible so downstream tip logic respects it and
    // analytics can group by this flag.
    const platformTipEligible =
      order.context?.platformTipOffered === false ? false : await isPlatformTipEligible({ ...order, collective });

    const orderData = {
      CreatedByUserId: remoteUser.id,
      FromCollectiveId: fromCollective.id,
      CollectiveId: collective.id,
      TierId: tier && tier.id,
      quantity: order.quantity,
      totalAmount: order.totalAmount,
      currency,
      taxAmount: taxInfo ? order.taxAmount : null,
      interval: order.interval,
      description: models.Order.generateDescription(collective, order.totalAmount, order.interval, tier),
      processedAt: paymentRequired || !collective.isActive ? null : new Date(),
      tags: order.tags,
      platformTipAmount: order.platformTipAmount,
      platformTipEligible,
      ManualPaymentProviderId: isManualPayment ? manualPaymentProvider?.id : null,
      data: {
        ...orderPublicData,
        reqIp,
        reqMask,
        captchaResponse,
        tax: taxInfo,
        customData: order.customData,
        savePaymentMethod: Boolean(!isGuest && order.paymentMethod?.save),
        guestToken, // For guest contributions, this token is a way to authenticate to confirm the order
        isEmbed: Boolean(order.context?.isEmbed),
        isNewPlatformTipFlow: Boolean(order.context?.isNewPlatformTipFlow),
        isGuest,
        isBalanceTransfer: order.isBalanceTransfer,
        fromAccountInfo: order.fromAccountInfo,
        // The other types of payment methods never charge this intent
        ...(order.paymentMethod?.stripePaymentIntentId && PAYMENT_INTENT_METHOD_TYPES.includes(order.paymentMethod.type)
          ? {
              stripePaymentIntent: {
                id: order.paymentMethod.stripePaymentIntentId,
              },
            }
          : {}),
        isManualContribution: isManualPayment,
        ordersLimitKeys,
      },
      status: orderStatus,
    };

    // Handle specific fees
    // we use data instead of a column for now because it's an edge/experimental case
    // should be moved to a column if it starts to be widely used
    if (!isNil(tier?.data?.hostFeePercent)) {
      orderData.data.hostFeePercent = tier.data.hostFeePercent;
    }

    // Handle status for "free" orders
    if (orderData.totalAmount === 0) {
      orderData.status = order.interval ? status.ACTIVE : status.PAID;
    }

    orderCreated = await models.Order.create(orderData);

    // Store the payment reference so that hosts can match incoming manual payments, even if the template changes later
    if (isManualPayment) {
      const paymentReference = getOrderPaymentReference(orderCreated, manualPaymentProvider, collective);
      await orderCreated.update({ data: { ...orderCreated.data, paymentReference } });
    }

    if (paymentRequired) {
      if (get(order, 'paymentMethod.type') === 'manual') {
        orderCreated.paymentMethod = order.paymentMethod;
      } else {
        order.paymentMethod.CollectiveId = orderCreated.FromCollectiveId;
        if (get(order, 'paymentMethod.service') === 'stripe') {
          // For Stripe `save` will be manually set to `true`, in `processOrder` if the order succeed
          order.paymentMethod.saved = null;
        } else {
          order.paymentMethod.saved = Boolean(orderCreated.data.savePaymentMethod);
        }

        if (isGuest) {
          set(order.paymentMethod, 'data.isGuest', true);
        }

        await orderCreated.setPaymentMethod(order.paymentMethod);
      }
      // also adds the user as a BACKER of collective
      await executeOrder(remoteUser, orderCreated);
      if (order.paymentMethod.type === 'paymentintent') {
        await orderCreated.reload();
        return { order: orderCreated };
      }
    } else if (collective.type === CollectiveType.EVENT) {
      // Free ticket, mark as processed and add user as an ATTENDEE
      await orderCreated.update({ status: 'PAID', processedAt: new Date() });
      // Like for paid tickets, the attendee is the account of the order: it can be an incognito profile or an organization
      const attendee = { id: remoteUser.id, CollectiveId: fromCollective.id };
      await collective.addUserWithRole(attendee, roles.ATTENDEE, { TierId: tier?.id }, { order: orderCreated });
      await models.Activity.create({
        type: activities.TICKET_CONFIRMED,
        CollectiveId: collective.id,
        FromCollectiveId: fromCollective.id,
        HostCollectiveId: collective.approvedAt ? collective.HostCollectiveId : null,
        UserId: remoteUser.id,
        UserTokenId: req.userToken?.id,
        data: {
          EventCollectiveId: collective.id,
          UserId: remoteUser.id,
          recipient: { name: fromCollective.name },
          order: orderCreated.info,
          tier: tier && tier.info,
        },
      });
    }

    // Invalidate Cloudflare cache for the collective pages
    purgeCacheForCollective(collective.slug);
    purgeCacheForCollective(fromCollective.slug);

    const skipCleanOrdersLimitSlugs = config.limits.skipCleanOrdersLimitSlugs;

    if (!skipCleanOrdersLimitSlugs || !skipCleanOrdersLimitSlugs.includes(collective.slug)) {
      await cleanOrdersLimit(order, reqIp, reqMask);
    }

    order = await models.Order.findByPk(orderCreated.id);

    return { order, guestToken };
  } catch (error) {
    if (orderCreated) {
      if (!orderCreated.processedAt) {
        if (error.stripeResponse) {
          orderCreated.status = status.REQUIRE_CLIENT_CONFIRMATION;
        } else {
          const wasAlreadyFailed = orderCreated.status === status.ERROR;
          orderCreated.status = status.ERROR;

          // Terminal failure of a synchronous payment attempt - only when a payment method was set,
          // and only when the order transitions to ERROR here (errors that already landed the order
          // in ERROR, e.g. the PayPal subscription setup, have been counted at their own site).
          // `REQUIRE_CLIENT_CONFIRMATION` (3DS) is not terminal and is not counted. Internal flows
          // (opencollective service) are out of scope.
          if (!wasAlreadyFailed) {
            const provider = paymentServiceToMetricProvider(orderCreated.paymentMethod?.service);
            if (provider === MetricProvider.STRIPE || provider === MetricProvider.PAYPAL) {
              recordPaymentOutcome({
                provider,
                flow: MetricFlow.CONTRIBUTION,
                method: orderCreated.paymentMethod.type,
                outcome: MetricEvent.FAILED,
                errorType: mapErrorToType(error),
              });
            }
          }
        }
        // This is not working
        // orderCreated.data.error = { message: error.message };
        // This is working
        orderCreated.data = { ...orderCreated.data, error: { message: error.message } };
        await orderCreated.save();
      }

      if (!error.stripeResponse) {
        throw error;
      }

      const stripeError = {
        message: error.message,
        account: error.stripeAccount,
        response: error.stripeResponse,
      };

      orderCreated.stripeError = stripeError;
      return { order: orderCreated, stripeError, guestToken };
    }

    throw error;
  }
}

export async function confirmOrder(order, remoteUser, guestToken) {
  if (remoteUser && !canUseFeature(remoteUser, FEATURE.ORDER)) {
    return new FeatureNotAllowedForUser();
  }

  order = await models.Order.findOne({
    where: {
      id: order.id,
    },
    include: [
      { model: models.Collective, as: 'collective', required: true },
      { model: models.Collective, as: 'fromCollective', required: true },
      { model: models.PaymentMethod, as: 'paymentMethod', required: true },
      { model: models.Subscription, as: 'Subscription' },
      { association: 'createdByUser' },
    ],
  });

  if (!order) {
    throw new NotFound('Order not found');
  }

  if (!remoteUser) {
    if (!guestToken || guestToken !== order.data?.guestToken) {
      throw new Error('We could not authenticate your request');
    } else {
      // Guest token is verified, we can consider that request submitter is the owner of this order
      remoteUser = order.createdByUser;
    }
  }

  if (!remoteUser.isAdmin(order.FromCollectiveId)) {
    throw new Unauthorized("You don't have permission to confirm this order");
  }

  // Confirm the contribution only once, even when several confirmation requests run at the same time. PayPal payments
  // are left out: their provider takes this same lock to record the payment, and PayPal does not capture an order twice.
  if (order.paymentMethod.service === PAYMENT_METHOD_SERVICE.PAYPAL) {
    return processOrderConfirmation(order, remoteUser);
  }

  let confirmedOrder;
  await order.lock(
    async () => {
      // Reload to see changes made by a request that held the lock before this one, and to keep the lock flag in
      // `order.data`, which is written while processing the order
      await order.reload();
      // The contributor may have been changed since the order was loaded
      if (!remoteUser.isAdmin(order.FromCollectiveId)) {
        throw new Unauthorized("You don't have permission to confirm this order");
      }

      confirmedOrder = await processOrderConfirmation(order, remoteUser);
    },
    // Wait for a concurrent confirmation to finish, to report the status it left the order in
    { retries: 10, retryDelay: 500 },
  );

  return confirmedOrder;
}

async function processOrderConfirmation(order, remoteUser) {
  if (order.status === status.PAID || order.status === status.ACTIVE) {
    throw new Error('This contribution has already been confirmed.');
  } else if (![status.ERROR, status.PENDING, status.REQUIRE_CLIENT_CONFIRMATION].includes(order.status)) {
    // As August 2020, we're transitionning from PENDING to REQUIRE_CLIENT_CONFIRMATION
    // PENDING can be safely removed after a few days (it will be dedicated for "Manual" payments)
    throw new Error('Order can only be confirmed if its status is ERROR, PENDING or REQUIRE_CLIENT_CONFIRMATION.');
  } else if (order.status === status.ERROR && !order.processedAt) {
    // Its first payment was refused: trying again takes a new contribution
    throw new Error('The payment for this contribution failed. Please make a new contribution.');
  }

  await assertNotBlockedByHost(order.collective.HostCollectiveId, {
    user: remoteUser,
    accounts: [order.fromCollective],
  });

  // The permissions of the user on the account that owns the payment method may have changed since the order was created
  const paymentMethodAccount = await order.paymentMethod.getCollective();
  if (paymentMethodAccount && !remoteUser.isAdminOfCollectiveOrHost(paymentMethodAccount)) {
    throw new Forbidden("You don't have permission to use this payment method");
  }

  try {
    // If it's a first order -> executeOrder
    // If it's a recurring subscription and not the initial order -> processOrder
    if (!order.processedAt) {
      await executeOrder(remoteUser, order);
      // executeOrder is updating the order to PAID
    } else {
      const transaction = await processOrder(order);

      order.status = status.ACTIVE;
      order.data = omit(order.data, ['error', 'latestError', 'stripePaymentIntent', 'needsConfirmation']);
      order.Subscription = Object.assign(order.Subscription, getNextChargeAndPeriodStartDates('success', order));
      order.Subscription.chargeRetryCount = getChargeRetryCount('success', order);
      if (order.Subscription.chargeNumber !== null) {
        order.Subscription.chargeNumber += 1;
      }

      await order.Subscription.save();
      await order.save();
      await applyPendingTierChangeAfterCharge(order, transaction);
    }

    return order;
  } catch (error) {
    if (!error.stripeResponse) {
      throw error;
    }

    order.stripeError = {
      message: error.message,
      account: error.stripeAccount,
      response: error.stripeResponse,
    };

    return order;
  }
}
