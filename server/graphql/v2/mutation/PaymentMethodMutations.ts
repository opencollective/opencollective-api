import config from 'config';
import type express from 'express';
import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { omit, pick } from 'lodash';

import { Service } from '../../../constants/connected-account';
import FEATURE_STATUS from '../../../constants/feature-status';
import OrderStatuses from '../../../constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../constants/paymentMethods';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import RateLimit, { ONE_HOUR_IN_SECONDS } from '../../../lib/rate-limit';
import stripe, { sanitizeStripeError } from '../../../lib/stripe';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import models, { Op, sequelize } from '../../../models';
import { createOrRetrievePaymentMethodFromSetupIntent } from '../../../paymentProviders/stripe/common';
import { setupCreditCard } from '../../../paymentProviders/stripe/creditcard';
import { checkCanUsePaymentMethods } from '../../common/features';
import { checkRemoteUserCanUseOrders } from '../../common/scope-check';
import { BadRequest, Forbidden, NotFound, RateLimitExceeded, Unauthorized } from '../../errors';
import {
  type AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import { GraphQLCreditCardCreateInput } from '../input/CreditCardCreateInput';
import {
  fetchPaymentMethodWithReference,
  GraphQLPaymentMethodReferenceInput,
} from '../input/PaymentMethodReferenceInput';
import GraphQLSetupIntentInput from '../input/SetupIntentInput';
import { GraphQLPaymentMethod } from '../object/PaymentMethod';
import GraphQLSetupIntent from '../object/SetupIntent';
import { GraphQLStripeError } from '../object/StripeError';

type PaymentMethodReference = Parameters<typeof fetchPaymentMethodWithReference>[0];

/** How many of the most recent setup intents created for a Stripe customer are kept, see `createSetupIntent` */
const MAX_RECORDED_SETUP_INTENTS = 20;

type AddCreditCardArgs = {
  creditCardInfo: { token: string };
  name: string;
  isSavedForLater?: boolean;
  account: AccountReferenceInput;
};

type PaymentMethodArgs = { paymentMethod: PaymentMethodReference };

type CreateSetupIntentArgs = { host: AccountReferenceInput; account: AccountReferenceInput };

type AddFromSetupIntentArgs = {
  setupIntent: { id: string; stripeAccount: string };
  account: AccountReferenceInput;
};

type RemovePaymentMethodArgs = PaymentMethodArgs & { cancelActiveSubscriptions?: boolean };

const GraphQLCreditCardWithStripeError = new GraphQLObjectType({
  name: 'CreditCardWithStripeError',
  fields: () => ({
    paymentMethod: {
      type: new GraphQLNonNull(GraphQLPaymentMethod),
      description: 'The payment method created',
    },
    stripeError: {
      type: GraphQLStripeError,
      description: 'This field will be set if there was an error with Stripe during strong customer authentication',
    },
  }),
});

const addCreditCard = {
  type: new GraphQLNonNull(GraphQLCreditCardWithStripeError),
  description: 'Add a new payment method to be used with an Order. Scope: "orders".',
  args: {
    creditCardInfo: {
      type: new GraphQLNonNull(GraphQLCreditCardCreateInput),
      description: 'The credit card info',
    },
    name: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'Name associated to this credit card',
    },
    isSavedForLater: {
      type: GraphQLBoolean,
      description: 'Whether this credit card should be saved for future payments',
      defaultValue: true,
    },
    account: {
      type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      description: 'Account to add the credit card to',
    },
  },
  async resolve(_: void, args: AddCreditCardArgs, req: express.Request) {
    checkRemoteUserCanUseOrders(req);

    const collective = await fetchAccountWithReference(args.account, { throwIfMissing: true });
    await assertCanSeeAccount(req, collective);
    if (!req.remoteUser?.isAdminOfCollective(collective)) {
      throw new Forbidden(`Must be an admin of ${collective.name}`);
    } else if ((await checkCanUsePaymentMethods(collective)) === FEATURE_STATUS.UNSUPPORTED) {
      throw new Forbidden('This collective cannot use payment methods');
    }

    // Check 2FA
    await twoFactorAuthLib.enforceForAccount(req, collective, { onlyAskOnLogin: true });

    const rateLimit = new RateLimit(
      `add-credit-card-user-${req.remoteUser.id}`,
      config.limits.addCreditCardPerUserPerHour,
      ONE_HOUR_IN_SECONDS,
    );
    if (!(await rateLimit.registerCall())) {
      throw new RateLimitExceeded('Too many credit cards added. Please try again later.');
    }

    const creditCardCount = await models.PaymentMethod.count({
      where: { CollectiveId: collective.id, type: 'creditcard' },
    });
    if (creditCardCount >= config.limits.maxCreditCardsPerAccount) {
      throw new RateLimitExceeded(
        `Accounts cannot have more than ${config.limits.maxCreditCardsPerAccount} credit cards`,
      );
    }

    const token = await stripe.tokens.retrieve(args.creditCardInfo.token);
    const newPaymentMethodData = {
      service: PAYMENT_METHOD_SERVICE.STRIPE,
      type: PAYMENT_METHOD_TYPE.CREDITCARD,
      name: args.name,
      CreatedByUserId: req.remoteUser.id,
      currency: collective.currency,
      saved: args.isSavedForLater,
      CollectiveId: collective.id,
      token: args.creditCardInfo.token,
      data: {
        ...pick(token.card, ['brand', 'country', 'fullName', 'funding', 'zip', 'fingerprint']),
        name: token.card!.name,
        expMonth: token.card!.exp_month,
        expYear: token.card!.exp_year,
      },
    };

    let pm = await models.PaymentMethod.create(newPaymentMethodData);

    try {
      pm = await setupCreditCard(pm, { collective, user: req.remoteUser });
    } catch (error) {
      // unsave payment method if saved (and mark this in pm.data), we will resave it in confirmCreditCard
      if (args.isSavedForLater) {
        await pm.update({ saved: false, data: { ...pm.data, saveCardOnConfirm: true } });
      }

      const stripeError = error as {
        type?: string;
        raw?: { message?: string };
        stripeResponse?: unknown;
        stripeAccount?: string;
      };
      if (stripeError.type === 'StripeCardError') {
        // Declined cards are an expected outcome on the payer's side (and a common card-testing pattern), not a bug
        throw new BadRequest(stripeError.raw?.message || 'An error occurred while processing the card');
      } else if (!stripeError.stripeResponse) {
        throw error;
      }

      return {
        paymentMethod: pm,
        stripeError: sanitizeStripeError({
          message: (error as Error).message,
          account: stripeError.stripeAccount,
          response: stripeError.stripeResponse,
        }),
      };
    }

    // Success: delete reference to setupIntent
    if (pm.data.setupIntent) {
      delete pm.data.setupIntent;
    }

    await pm.update({ confirmedAt: new Date(), data: pm.data });

    return { paymentMethod: pm };
  },
};

const confirmCreditCard = {
  type: new GraphQLNonNull(GraphQLCreditCardWithStripeError),
  description: 'Confirm a credit card is ready for use after strong customer authentication. Scope: "orders".',
  args: {
    paymentMethod: {
      type: new GraphQLNonNull(GraphQLPaymentMethodReferenceInput),
    },
  },
  async resolve(_: void, args: PaymentMethodArgs, req: express.Request) {
    checkRemoteUserCanUseOrders(req);

    const paymentMethod = await fetchPaymentMethodWithReference(args.paymentMethod);

    if (!paymentMethod || !req.remoteUser?.isAdmin(paymentMethod.CollectiveId)) {
      throw new Forbidden("This payment method does not exist or you don't have the permission to edit it.");
    }

    // Success: delete reference to setupIntent and mark again as saved if needed
    await paymentMethod.update({
      confirmedAt: new Date(),
      saved: paymentMethod.data?.saveCardOnConfirm,
      data: omit(paymentMethod.data, ['setupIntent', 'saveCardOnConfirm']),
    });

    return { paymentMethod };
  },
};

const paymentMethodMutations = {
  addCreditCard,
  confirmCreditCard,
  createSetupIntent: {
    type: new GraphQLNonNull(GraphQLSetupIntent),
    description: 'Creates a Stripe setup intent',
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      },
    },
    async resolve(_: void, args: CreateSetupIntentArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      const host = await fetchAccountWithReference(args.host, { throwIfMissing: true });
      await assertCanSeeAccount(req, host);
      const [hostStripeAccount] = await host.getConnectedAccounts({
        limit: 1,
        where: {
          service: 'stripe',
        },
      });

      if (!hostStripeAccount) {
        throw new BadRequest('Host not connected to stripe');
      }

      const account = await fetchAccountWithReference(args.account, { throwIfMissing: true });
      if (!req.remoteUser.isAdminOfCollective(account)) {
        throw new Unauthorized();
      }

      await twoFactorAuthLib.enforceForAccount(req, account, { onlyAskOnLogin: true });

      const isPlatformHost = hostStripeAccount.username === config.stripe.accountId;

      let stripeCustomerAccount = await account.getCustomerStripeAccount(hostStripeAccount.username);
      const user = (await account.getUser()) || req.remoteUser;

      const stripeRequestOptions = !isPlatformHost
        ? {
            stripeAccount: hostStripeAccount.username,
          }
        : undefined;

      if (!stripeCustomerAccount) {
        const customer = await stripe.customers.create(
          {
            email: user.email,
            description: `${config.host.website}/${account.slug}`,
          },
          stripeRequestOptions,
        );

        stripeCustomerAccount = await models.ConnectedAccount.create({
          clientId: hostStripeAccount.username,
          username: customer.id,
          CollectiveId: account.id,
          service: Service.STRIPE_CUSTOMER,
        });
      }

      const setupIntent = await stripe.setupIntents.create(
        {
          customer: stripeCustomerAccount.username,
          // eslint-disable-next-line camelcase
          automatic_payment_methods: { enabled: true },
          usage: 'off_session',
        },
        stripeRequestOptions,
      );

      // Record the setup intent on the customer, so that `addStripePaymentMethodFromSetupIntent` only accepts
      // setup intents created by the platform for this account. Atomic update that keeps the most recent ids.
      await sequelize.query(
        `UPDATE "ConnectedAccounts"
         SET "data" = jsonb_set(
               COALESCE("data", '{}'::jsonb),
               '{setupIntentIds}',
               (
                 SELECT COALESCE(jsonb_agg(recent.value ORDER BY recent.position), '[]'::jsonb)
                 FROM (
                   SELECT ids.value, ids.position
                   FROM jsonb_array_elements(
                     COALESCE("data" -> 'setupIntentIds', '[]'::jsonb) || jsonb_build_array(:setupIntentId::text)
                   ) WITH ORDINALITY AS ids(value, position)
                   ORDER BY ids.position DESC
                   LIMIT :maxSetupIntents
                 ) AS recent
               )
             ),
             "updatedAt" = NOW()
         WHERE id = :id`,
        {
          replacements: {
            id: stripeCustomerAccount.id,
            setupIntentId: setupIntent.id,
            maxSetupIntents: MAX_RECORDED_SETUP_INTENTS,
          },
        },
      );

      return {
        id: setupIntent.id,
        setupIntentClientSecret: setupIntent.client_secret,
        stripeAccount: hostStripeAccount.username,
        stripeAccountPublishableSecret: hostStripeAccount.data.publishableKey,
      };
    },
  },
  addStripePaymentMethodFromSetupIntent: {
    type: new GraphQLNonNull(GraphQLPaymentMethod),
    description: 'Adds a Stripe payment method',
    args: {
      setupIntent: {
        type: new GraphQLNonNull(GraphQLSetupIntentInput),
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      },
    },
    async resolve(_: void, args: AddFromSetupIntentArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      const account = await fetchAccountWithReference(args.account, { throwIfMissing: true });
      await assertCanSeeAccount(req, account);
      if (!req.remoteUser?.isAdminOfCollective(account)) {
        throw new Forbidden(`Must be an admin of ${account.name}`);
      } else if ((await checkCanUsePaymentMethods(account)) === FEATURE_STATUS.UNSUPPORTED) {
        throw new Forbidden('This collective cannot use payment methods');
      }

      await twoFactorAuthLib.enforceForAccount(req, account, { onlyAskOnLogin: true });

      const stripeCustomerAccount = await account.getCustomerStripeAccount(args.setupIntent.stripeAccount);
      if (!stripeCustomerAccount) {
        throw new NotFound('Stripe customer account not found');
      }

      // Only accept setup intents created by the platform for this account (see `createSetupIntent`)
      const recordedSetupIntentIds = stripeCustomerAccount.data?.setupIntentIds;
      if (!Array.isArray(recordedSetupIntentIds) || !recordedSetupIntentIds.includes(args.setupIntent.id)) {
        throw new NotFound('Setup intent not found');
      }

      const stripeRequestOptions =
        args.setupIntent.stripeAccount !== config.stripe.accountId
          ? {
              stripeAccount: args.setupIntent.stripeAccount,
            }
          : undefined;

      const setupIntentResponse = await stripe.setupIntents.retrieve(
        args.setupIntent.id,
        {
          expand: ['payment_method', 'latest_attempt'],
        },
        stripeRequestOptions,
      );

      if (stripeCustomerAccount.username !== setupIntentResponse.customer) {
        throw new Unauthorized('Stripe Setup Intent does not belong to requested account');
      }

      return await createOrRetrievePaymentMethodFromSetupIntent(setupIntentResponse);
    },
  },
  removePaymentMethod: {
    type: new GraphQLNonNull(GraphQLPaymentMethod),
    description: 'Remove a payment method',
    args: {
      paymentMethod: {
        type: new GraphQLNonNull(GraphQLPaymentMethodReferenceInput),
      },
      cancelActiveSubscriptions: {
        type: GraphQLBoolean,
        description: 'Whether to cancel active subscriptions using this payment method',
      },
    },
    async resolve(_: void, args: RemovePaymentMethodArgs, req: express.Request) {
      checkRemoteUserCanUseOrders(req);

      const paymentMethod = await fetchPaymentMethodWithReference(args.paymentMethod);
      if (!req.remoteUser?.isAdmin(paymentMethod.CollectiveId)) {
        throw new Forbidden("This payment method does not exist or you don't have the permission to edit it.");
      }

      const collective = await req.loaders.Collective.byId.load(paymentMethod.CollectiveId);
      await twoFactorAuthLib.enforceForAccount(req, collective);

      const recurringOrders = await paymentMethod.getOrders({
        where: {
          status: { [Op.or]: [OrderStatuses.ACTIVE, OrderStatuses.ERROR, OrderStatuses.REQUIRE_CLIENT_CONFIRMATION] },
        },
        include: [
          {
            model: models.Subscription,
            where: { isActive: true },
            required: true,
          },
        ],
      });

      if (recurringOrders.length > 0) {
        if (args.cancelActiveSubscriptions) {
          await Promise.all(
            recurringOrders.map(async order => {
              await order.Subscription!.deactivate();
              return order.update({ status: OrderStatuses.CANCELLED });
            }),
          );
        } else {
          throw new Unauthorized('The payment method has active subscriptions', 'PM.Remove.HasActiveSubscriptions');
        }
      }

      await paymentMethod.destroy();
      return paymentMethod;
    },
  },
};

export default paymentMethodMutations;
