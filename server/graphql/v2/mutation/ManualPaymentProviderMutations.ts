import express from 'express';
import { GraphQLList, GraphQLNonNull } from 'graphql';
import { isUndefined, omitBy } from 'lodash';
import { Transaction } from 'sequelize';

import ActivityTypes from '../../../constants/activities';
import sequelize from '../../../lib/sequelize';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import models, { Activity } from '../../../models';
import ManualPaymentProviderModel, { ManualPaymentProviderData } from '../../../models/ManualPaymentProvider';
import { checkIsValidBalanceAccountingCategory } from '../../common/balance-accounting-categories';
import { checkRemoteUserCanUseHost } from '../../common/scope-check';
import { Forbidden, Unauthorized, ValidationFailed } from '../../errors';
import { GraphQLManualPaymentProviderType } from '../enum/ManualPaymentProviderType';
import {
  fetchAccountingCategoryWithReference,
  type GraphQLAccountingCategoryReferenceInputFields,
} from '../input/AccountingCategoryInput';
import {
  type AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import {
  fetchManualPaymentProviderWithReference,
  GraphQLManualPaymentProviderCreateInput,
  GraphQLManualPaymentProviderReferenceInput,
  GraphQLManualPaymentProviderUpdateInput,
} from '../input/ManualPaymentProviderInput';
import { GraphQLManualPaymentProvider } from '../object/ManualPaymentProvider';

type ProviderReference = Parameters<typeof fetchManualPaymentProviderWithReference>[0];

type ProviderFields = {
  name?: string;
  instructions?: string;
  icon?: string;
  accountDetails?: ManualPaymentProviderData['accountDetails'];
  referenceTemplate?: string | null;
  balanceAccountingCategory?: GraphQLAccountingCategoryReferenceInputFields | null;
};

type CreateArgs = {
  host: AccountReferenceInput;
  manualPaymentProvider: ProviderFields & {
    type: ManualPaymentProviderModel['type'];
    name: string;
    instructions: string;
  };
};

type UpdateArgs = { manualPaymentProvider: ProviderReference; input: ProviderFields };

type DeleteArgs = { manualPaymentProvider: ProviderReference };

type ReorderArgs = {
  host: AccountReferenceInput;
  type: ManualPaymentProviderModel['type'];
  providers: ProviderReference[];
};

const manualPaymentProviderMutations = {
  createManualPaymentProvider: {
    type: new GraphQLNonNull(GraphQLManualPaymentProvider),
    description: 'Create a new manual payment provider for a host. Scope: "host".',
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The host to create the manual payment provider for',
      },
      manualPaymentProvider: {
        type: new GraphQLNonNull(GraphQLManualPaymentProviderCreateInput),
        description: 'The manual payment provider data',
      },
    },
    async resolve(_: void, args: CreateArgs, req: express.Request): Promise<ManualPaymentProviderModel> {
      checkRemoteUserCanUseHost(req);

      const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });
      if (!req.remoteUser.isAdminOfCollective(host)) {
        throw new Unauthorized("You don't have permission to manage this host");
      }

      // Verify host is actually a host
      if (!host.hasMoneyManagement) {
        throw new ValidationFailed('Only hosts can have manual payment providers');
      }

      // Enforce 2FA
      await twoFactorAuthLib.enforceForAccount(req, host);

      const balanceAccountingCategory =
        args.manualPaymentProvider.balanceAccountingCategory &&
        (await fetchAccountingCategoryWithReference(args.manualPaymentProvider.balanceAccountingCategory, {
          throwIfMissing: true,
          loaders: req.loaders,
        }));
      checkIsValidBalanceAccountingCategory(balanceAccountingCategory, host);

      // Get max order to place new provider at the end
      return sequelize.transaction(async (transaction: Transaction) => {
        const maxOrder: number | null = await models.ManualPaymentProvider.max('order', {
          where: { CollectiveId: host.id },
        });

        const data: ManualPaymentProviderData = {};
        if (args.manualPaymentProvider.accountDetails) {
          data.accountDetails = args.manualPaymentProvider.accountDetails;
        }
        if (balanceAccountingCategory) {
          data.BalanceAccountingCategoryId = balanceAccountingCategory.id;
        }

        const provider = await models.ManualPaymentProvider.create(
          {
            CollectiveId: host.id,
            type: args.manualPaymentProvider.type,
            name: args.manualPaymentProvider.name,
            instructions: args.manualPaymentProvider.instructions,
            icon: args.manualPaymentProvider.icon,
            data,
            referenceTemplate: args.manualPaymentProvider.referenceTemplate,
            order: (maxOrder || 0) + 1,
          },
          { transaction },
        );

        await Activity.create(
          {
            type: ActivityTypes.MANUAL_PAYMENT_PROVIDER_CREATED,
            CollectiveId: host.id,
            HostCollectiveId: host.id,
            UserId: req.remoteUser.id,
            UserTokenId: req.userToken?.id,
            data: { manualPaymentProvider: provider.activity() },
          },
          { transaction },
        );

        return provider;
      });
    },
  },
  updateManualPaymentProvider: {
    type: new GraphQLNonNull(GraphQLManualPaymentProvider),
    description: 'Update an existing manual payment provider. Scope: "host".',
    args: {
      manualPaymentProvider: {
        type: new GraphQLNonNull(GraphQLManualPaymentProviderReferenceInput),
        description: 'Reference to the manual payment provider to update',
      },
      input: {
        type: new GraphQLNonNull(GraphQLManualPaymentProviderUpdateInput),
        description: 'The updated fields',
      },
    },
    async resolve(_: void, args: UpdateArgs, req: express.Request): Promise<ManualPaymentProviderModel> {
      checkRemoteUserCanUseHost(req);

      const provider = (await fetchManualPaymentProviderWithReference(args.manualPaymentProvider, {
        loaders: req.loaders,
        throwIfMissing: true,
      }))!;

      const host = await req.loaders.Collective.byId.load(provider.CollectiveId);
      if (!req.remoteUser.isAdminOfCollective(host)) {
        throw new Forbidden("You don't have permission to manage this host");
      }

      if (provider.archivedAt) {
        throw new ValidationFailed('Cannot update an archived manual payment provider');
      }

      // Enforce 2FA
      await twoFactorAuthLib.enforceForAccount(req, host);

      let balanceAccountingCategoryId: number | null | undefined;
      if (args.input.balanceAccountingCategory === null) {
        balanceAccountingCategoryId = null;
      } else if (args.input.balanceAccountingCategory) {
        const balanceAccountingCategory = await fetchAccountingCategoryWithReference(
          args.input.balanceAccountingCategory,
          { throwIfMissing: true, loaders: req.loaders },
        );
        checkIsValidBalanceAccountingCategory(balanceAccountingCategory, host);
        balanceAccountingCategoryId = balanceAccountingCategory!.id;
      }

      const hasDataChanges = !isUndefined(args.input.accountDetails) || !isUndefined(balanceAccountingCategoryId);
      const previousData = provider.activity();
      const updatedProvider = await provider.update(
        omitBy(
          {
            name: args.input.name,
            instructions: args.input.instructions,
            icon: args.input.icon,
            data: !hasDataChanges
              ? undefined
              : omitBy(
                  {
                    ...(provider.data || {}),
                    accountDetails: isUndefined(args.input.accountDetails)
                      ? provider.data?.accountDetails
                      : args.input.accountDetails,
                    BalanceAccountingCategoryId: isUndefined(balanceAccountingCategoryId)
                      ? provider.data?.BalanceAccountingCategoryId
                      : balanceAccountingCategoryId,
                  },
                  isUndefined,
                ),
            referenceTemplate: args.input.referenceTemplate,
          },
          isUndefined,
        ),
      );

      await Activity.create({
        type: ActivityTypes.MANUAL_PAYMENT_PROVIDER_UPDATED,
        CollectiveId: host.id,
        HostCollectiveId: host.id,
        UserId: req.remoteUser.id,
        UserTokenId: req.userToken?.id,
        data: {
          previousData,
          newData: updatedProvider.activity(),
        },
      });

      return updatedProvider;
    },
  },

  deleteManualPaymentProvider: {
    type: new GraphQLNonNull(GraphQLManualPaymentProvider),
    description:
      'Delete a manual payment provider. If orders reference this provider, it will be archived instead. Scope: "host".',
    args: {
      manualPaymentProvider: {
        type: new GraphQLNonNull(GraphQLManualPaymentProviderReferenceInput),
        description: 'Reference to the manual payment provider to delete',
      },
    },
    async resolve(_: void, args: DeleteArgs, req: express.Request): Promise<ManualPaymentProviderModel> {
      checkRemoteUserCanUseHost(req);

      const provider = (await fetchManualPaymentProviderWithReference(args.manualPaymentProvider, {
        loaders: req.loaders,
        throwIfMissing: true,
      }))!;

      const host = await req.loaders.Collective.byId.load(provider.CollectiveId);
      if (!req.remoteUser.isAdminOfCollective(host)) {
        throw new Forbidden("You don't have permission to manage this host");
      }

      // Check if provider can be deleted or should be archived
      return sequelize.transaction(async (transaction: Transaction) => {
        if (await provider.canBeDeleted({ transaction })) {
          await twoFactorAuthLib.enforceForAccount(req, host);
          await provider.destroy({ transaction });
          await Activity.create(
            {
              type: ActivityTypes.MANUAL_PAYMENT_PROVIDER_DELETED,
              CollectiveId: host.id,
              HostCollectiveId: host.id,
              UserId: req.remoteUser.id,
              UserTokenId: req.userToken?.id,
              data: { manualPaymentProvider: provider.activity() },
            },
            { transaction },
          );
          return provider;
        } else {
          // Archive instead of delete if orders reference this provider
          await twoFactorAuthLib.enforceForAccount(req, host, { alwaysAskForToken: true });
          const archivedProvider = await provider.archive({ transaction });
          await Activity.create(
            {
              type: ActivityTypes.MANUAL_PAYMENT_PROVIDER_ARCHIVED,
              CollectiveId: host.id,
              HostCollectiveId: host.id,
              UserId: req.remoteUser.id,
              UserTokenId: req.userToken?.id,
              data: { manualPaymentProvider: archivedProvider.activity() },
            },
            { transaction },
          );
          return archivedProvider;
        }
      });
    },
  },

  reorderManualPaymentProviders: {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLManualPaymentProvider))),
    extensions: { cost: { listSize: 20 } },
    description: 'Reorder manual payment providers for a host. Scope: "host".',
    args: {
      host: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'The host to reorder manual payment providers for',
      },
      type: {
        type: new GraphQLNonNull(GraphQLManualPaymentProviderType),
        description: 'The type of providers to reorder',
      },
      providers: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLManualPaymentProviderReferenceInput))),
        description: 'Ordered list of provider IDs',
      },
    },
    async resolve(_: void, args: ReorderArgs, req: express.Request): Promise<ManualPaymentProviderModel[]> {
      checkRemoteUserCanUseHost(req);

      const host = await fetchAccountWithReference(args.host, { loaders: req.loaders, throwIfMissing: true });

      if (!req.remoteUser.isAdminOfCollective(host)) {
        throw new Forbidden("You don't have permission to manage this host");
      }

      // Decode all provider IDs
      const providers = await Promise.all(
        args.providers.map(
          async provider =>
            fetchManualPaymentProviderWithReference(provider, {
              loaders: req.loaders,
              throwIfMissing: true,
            }) as Promise<ManualPaymentProviderModel>,
        ),
      );

      // Ensure all providers belong to the same host
      if (providers.some(provider => provider.CollectiveId !== host.id)) {
        throw new ValidationFailed('Some providers do not belong to the host');
      }

      // Update order for each provider
      return sequelize.transaction(async (transaction: Transaction) => {
        return Promise.all(
          providers.map(async (provider, idx) => {
            if (idx !== provider.order) {
              await provider.update({ order: idx }, { transaction });
            }

            return provider;
          }),
        );
      });
    },
  },
};
export default manualPaymentProviderMutations;
