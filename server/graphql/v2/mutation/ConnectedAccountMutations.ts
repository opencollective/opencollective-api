import express from 'express';
import { GraphQLNonNull } from 'graphql';
import { pick } from 'lodash';

import { Service } from '../../../constants/connected-account';
import FEATURE from '../../../constants/feature';
import { getErrorMessageFromFeatureAccess, getFeatureAccess } from '../../../lib/allowed-features';
import { crypto } from '../../../lib/encryption';
import { disconnectGoCardlessAccount } from '../../../lib/gocardless/connect';
import * as paypal from '../../../lib/paypal';
import { disconnectPlaidAccount } from '../../../lib/plaid/connect';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import type { ConnectedAccount as ConnectedAccountModel } from '../../../models';
import models from '../../../models';
import { findOrderIdsWithActivePaypalSubscriptionForHost } from '../../../paymentProviders/paypal/subscription-host';
import { checkIsValidBalanceAccountingCategory } from '../../common/balance-accounting-categories';
import { checkRemoteUserCanUseConnectedAccounts } from '../../common/scope-check';
import { Forbidden, Unauthorized, ValidationFailed } from '../../errors';
import {
  fetchAccountingCategoryWithReference,
  GraphQLAccountingCategoryReferenceInput,
  type GraphQLAccountingCategoryReferenceInputFields,
} from '../input/AccountingCategoryInput';
import {
  type AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import { GraphQLConnectedAccountCreateInput } from '../input/ConnectedAccountCreateInput';
import {
  fetchConnectedAccountWithReference,
  GraphQLConnectedAccountReferenceInput,
} from '../input/ConnectedAccountReferenceInput';
import { GraphQLConnectedAccount } from '../object/ConnectedAccount';

type ConnectedAccountReference = Parameters<typeof fetchConnectedAccountWithReference>[0];

type CreateConnectedAccountArgs = {
  connectedAccount: { clientId?: string; token?: string; service: Service };
  account: AccountReferenceInput;
};

type ConnectedAccountArgs = { connectedAccount: ConnectedAccountReference };

type SetBalanceCategoryArgs = ConnectedAccountArgs & {
  accountingCategory?: GraphQLAccountingCategoryReferenceInputFields | null;
};

const connectedAccountMutations = {
  createConnectedAccount: {
    type: GraphQLConnectedAccount,
    description: 'Connect external account to Open Collective Account. Scope: "connectedAccounts".',
    args: {
      connectedAccount: {
        type: new GraphQLNonNull(GraphQLConnectedAccountCreateInput),
        description: 'Connected Account data',
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Account where the external account will be connected',
      },
    },
    async resolve(_: void, args: CreateConnectedAccountArgs, req: express.Request): Promise<ConnectedAccountModel> {
      checkRemoteUserCanUseConnectedAccounts(req);

      const collective = await fetchAccountWithReference(args.account, { loaders: req.loaders, throwIfMissing: true });
      if (!req.remoteUser.isAdminOfCollective(collective)) {
        throw new Unauthorized("You don't have permission to edit this collective");
      }

      await twoFactorAuthLib.enforceForAccount(req, collective);

      // Check feature access for PAYPAL_PAYOUTS
      if (args.connectedAccount.service === Service.PAYPAL) {
        const payoutsAccess = await getFeatureAccess(collective, FEATURE.PAYPAL_PAYOUTS, { loaders: req.loaders });
        const paymentsAccess = await getFeatureAccess(collective, FEATURE.PAYPAL_DONATIONS, { loaders: req.loaders });
        if (payoutsAccess.access !== 'AVAILABLE' && paymentsAccess.access !== 'AVAILABLE') {
          throw new Forbidden(getErrorMessageFromFeatureAccess(payoutsAccess.access, payoutsAccess.reason));
        }
        if (!args.connectedAccount.token) {
          throw new ValidationFailed('A token is required');
        }
        const sameTokenCount = await models.ConnectedAccount.count({
          where: { hash: crypto.hash(args.connectedAccount.service + args.connectedAccount.token) },
        });
        if (sameTokenCount > 0) {
          throw new ValidationFailed('This token is already being used');
        }

        // Webhooks and API calls assume a single PayPal payments account per host
        const existingPaypalAccount = await paypal.getHostPaypalAccount(collective);
        if (existingPaypalAccount) {
          throw new ValidationFailed(
            'This host already has a PayPal account connected. Disconnect it before connecting a new one.',
          );
        }

        if (args.connectedAccount.service === Service.PAYPAL) {
          try {
            await paypal.validateConnectedAccount(args.connectedAccount);
          } catch {
            throw new ValidationFailed('The Client ID and Token are not a valid combination');
          }
        }
      } else {
        throw new Unauthorized('Only PayPal is supported');
      }

      const connectedAccount = await models.ConnectedAccount.create({
        ...pick(args.connectedAccount, ['clientId', 'token', 'service']),
        CollectiveId: collective.id,
        CreatedByUserId: req.remoteUser.id,
        hash: crypto.hash(args.connectedAccount.service + args.connectedAccount.token),
      });

      if (args.connectedAccount.service === Service.PAYPAL) {
        await paypal.setupPaypalWebhookForHost(collective);
      }

      return connectedAccount;
    },
  },
  deleteConnectedAccount: {
    type: GraphQLConnectedAccount,
    description: 'Delete ConnectedAccount. Scope: "connectedAccounts".',
    args: {
      connectedAccount: {
        type: new GraphQLNonNull(GraphQLConnectedAccountReferenceInput),
        description: 'ConnectedAccount reference containing either id or legacyId',
      },
    },
    async resolve(_: void, args: ConnectedAccountArgs, req: express.Request): Promise<ConnectedAccountModel> {
      checkRemoteUserCanUseConnectedAccounts(req);

      const connectedAccount = (await fetchConnectedAccountWithReference(args.connectedAccount, {
        throwIfMissing: true,
      }))!;

      const collective = await req.loaders.Collective.byId.load(connectedAccount.CollectiveId);
      if (!req.remoteUser.isAdminOfCollective(collective)) {
        throw new Unauthorized("You don't have permission to edit this collective");
      }

      await twoFactorAuthLib.enforceForAccount(req, collective, { alwaysAskForToken: true });

      if (connectedAccount.service === Service.PLAID) {
        await disconnectPlaidAccount(connectedAccount);
      } else if (connectedAccount.service === Service.GOCARDLESS) {
        await disconnectGoCardlessAccount(connectedAccount);
      } else if (([Service.STRIPE, Service.PAYPAL] as string[]).includes(connectedAccount.service)) {
        let nbActiveOrders = await models.Order.countActiveRecurringForPaymentService({
          service: connectedAccount.service as Service.STRIPE | Service.PAYPAL,
          HostCollectiveId: connectedAccount.CollectiveId,
        });

        // PayPal subscriptions live on the PayPal account of the host that charges them, which can be a previous
        // host of the collective (e.g. collectives that moved or got archived): they must be counted too.
        if (!nbActiveOrders && connectedAccount.service === Service.PAYPAL) {
          const paypalOrderIds = await findOrderIdsWithActivePaypalSubscriptionForHost(connectedAccount.CollectiveId);
          nbActiveOrders = paypalOrderIds.length;
        }

        if (nbActiveOrders > 0) {
          throw new ValidationFailed(
            'There are active contributions based on this payment provider. Please contact support to disconnect it.',
          );
        }
      }

      if (connectedAccount.service === Service.TRANSFERWISE) {
        const mirroredAccounts = await models.ConnectedAccount.findOne({
          where: {
            data: { MirrorConnectedAccountId: connectedAccount.id },
          },
        });
        if (mirroredAccounts) {
          throw new Error(
            'This connected account is being mirrored by other organization(s). Please disconnect mirrors before removing this account.',
          );
        }
      }

      await connectedAccount.destroy();

      return connectedAccount;
    },
  },
  setConnectedAccountBalanceAccountingCategory: {
    type: new GraphQLNonNull(GraphQLConnectedAccount),
    description:
      'Set the balance/clearing accounting category used to attribute payments processed through this connected account. Scope: "connectedAccounts".',
    args: {
      connectedAccount: {
        type: new GraphQLNonNull(GraphQLConnectedAccountReferenceInput),
        description: 'ConnectedAccount reference containing either id or legacyId',
      },
      accountingCategory: {
        type: GraphQLAccountingCategoryReferenceInput,
        description: 'The balance/clearing accounting category to set. Pass null to unset.',
      },
    },
    async resolve(_: void, args: SetBalanceCategoryArgs, req: express.Request): Promise<ConnectedAccountModel> {
      checkRemoteUserCanUseConnectedAccounts(req);

      const connectedAccount = (await fetchConnectedAccountWithReference(args.connectedAccount, {
        throwIfMissing: true,
      }))!;

      const collective = await req.loaders.Collective.byId.load(connectedAccount.CollectiveId);
      if (!req.remoteUser.isAdminOfCollective(collective)) {
        throw new Unauthorized("You don't have permission to edit this collective");
      }

      const supportedServices: string[] = [Service.STRIPE, Service.PAYPAL, Service.TRANSFERWISE];
      if (!supportedServices.includes(connectedAccount.service)) {
        throw new ValidationFailed(
          `Balance accounting categories are not supported for ${connectedAccount.service} connected accounts`,
        );
      }

      let accountingCategoryId: number | null = null;
      if (args.accountingCategory) {
        const accountingCategory = await fetchAccountingCategoryWithReference(args.accountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        });
        checkIsValidBalanceAccountingCategory(accountingCategory, collective);
        accountingCategoryId = accountingCategory!.id;
      }

      if (connectedAccount.service === Service.TRANSFERWISE) {
        const wiseAccounts = await models.ConnectedAccount.findAll({
          where: { service: Service.TRANSFERWISE, CollectiveId: connectedAccount.CollectiveId },
        });
        await Promise.all(
          wiseAccounts.map(wiseAccount =>
            wiseAccount.update({ data: { ...wiseAccount.data, BalanceAccountingCategoryId: accountingCategoryId } }),
          ),
        );
        return connectedAccount.reload();
      }

      return connectedAccount.update({
        data: { ...connectedAccount.data, BalanceAccountingCategoryId: accountingCategoryId },
      });
    },
  },
};

export default connectedAccountMutations;
