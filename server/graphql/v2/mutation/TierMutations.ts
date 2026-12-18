import type express from 'express';
import { GraphQLBoolean, GraphQLNonNull } from 'graphql';
import { isNil, isUndefined, omitBy, pick, uniq } from 'lodash';

import { purgeCacheForCollective } from '../../../lib/cache';
import { purgeCacheForPage } from '../../../lib/cloudflare';
import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import models, { sequelize, Tier, Tier as TierModel } from '../../../models';
import { checkRemoteUserCanUseAccount } from '../../common/scope-check';
import { NotFound, Unauthorized, ValidationFailed } from '../../errors';
import { getIntervalFromTierFrequency } from '../enum/TierFrequency';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';
import {
  type AccountReferenceInput,
  fetchAccountWithReference,
  GraphQLAccountReferenceInput,
} from '../input/AccountReferenceInput';
import { AmountInputType, getValueInCentsFromAmountInput } from '../input/AmountInput';
import { GraphQLTierCreateInput, TierCreateInputFields } from '../input/TierCreateInput';
import { fetchTierWithReference, GraphQLTierReferenceInput } from '../input/TierReferenceInput';
import { GraphQLTierUpdateInput, TierUpdateInputFields } from '../input/TierUpdateInput';
import { GraphQLTier } from '../object/Tier';

// Makes sure we default to `undefined` if the amount is not set to not override existing values with `null`
const getAmountWithDefault = (
  amountInput: AmountInputType | undefined,
  existingAmount: number | undefined = undefined,
): number | undefined => (amountInput ? getValueInCentsFromAmountInput(amountInput) : existingAmount) ?? undefined;

const fieldsWithoutTransform = [
  'name',
  'description',
  'button',
  'type',
  'amountType',
  'presets',
  'maxQuantity',
  'useStandalonePage',
  'longDescription',
  'videoUrl',
] as const;

const transformTierInputToAttributes = (
  tierInput: TierCreateInputFields | TierUpdateInputFields,
  existingTier: TierModel | null = null,
) => {
  // Copy all fields that don't need to be transformed
  const attributes = pick(tierInput, fieldsWithoutTransform) as Omit<
    Pick<typeof tierInput, (typeof fieldsWithoutTransform)[number]>,
    'presets'
  > & {
    presets?: number[] | null;
    amount?: number;
    minimumAmount?: number | null;
    interval?: ReturnType<typeof getIntervalFromTierFrequency>;
    data?: TierModel['data'] | null;
    goal?: number | null;
  };

  // Transform fields that need to be transformed
  attributes['amount'] = getAmountWithDefault(tierInput.amount, existingTier?.amount);
  attributes['minimumAmount'] = getAmountWithDefault(tierInput.minimumAmount, existingTier?.minimumAmount);
  attributes['interval'] = getIntervalFromTierFrequency(tierInput.frequency);
  attributes['data'] = existingTier?.data || null;

  // Set data fields
  if (tierInput.singleTicket !== undefined) {
    attributes['data'] = { ...attributes['data'], singleTicket: tierInput.singleTicket };
  }

  if (tierInput.invoiceTemplate !== undefined) {
    attributes['data'] = { ...attributes['data'], invoiceTemplate: tierInput.invoiceTemplate };
  }

  if (tierInput.goal !== undefined) {
    attributes['goal'] = tierInput.goal ? getValueInCentsFromAmountInput(tierInput.goal) : null;
  }

  // Adjust some fields based on other fields
  if (attributes.amountType === 'FIXED') {
    attributes['presets'] = null;
    attributes['minimumAmount'] = null;
  } else if (attributes.presets && !isNil(attributes['amount'])) {
    attributes['presets'] = uniq([attributes['amount'], ...tierInput.presets!]); // Make sure default amount is included in presets
  }

  return omitBy(attributes, isUndefined);
};

const tierMutations = {
  editTier: {
    type: new GraphQLNonNull(GraphQLTier),
    description: 'Edit a tier.',
    args: {
      tier: {
        type: new GraphQLNonNull(GraphQLTierUpdateInput),
      },
    },
    async resolve(_: void, args: { tier: TierUpdateInputFields }, req: express.Request) {
      checkRemoteUserCanUseAccount(req);

      const tierId = isEntityPublicId(args.tier.id, EntityShortIdPrefix.Tier)
        ? await req.loaders.Tier.idByPublicId.load(args.tier.id)
        : idDecode(args.tier.id, IDENTIFIER_TYPES.TIER);
      const tier = await TierModel.findByPk(tierId);
      if (!tier) {
        throw new NotFound('Tier Not Found');
      }

      const collective = await req.loaders.Collective.byId.load(tier.CollectiveId);
      const host = collective.HostCollectiveId && (await req.loaders.Collective.host.load(collective));
      if (!req.remoteUser.isAdminOfCollective(collective) && (!host || !req.remoteUser.isAdminOfCollective(host))) {
        throw new Unauthorized(`Only collective admins or host admins can edit tiers for an account`);
      }

      // Check 2FA
      await twoFactorAuthLib.enforceForAccount(req, collective, { onlyAskOnLogin: true });

      // Validate tier type restriction when changing type
      if (args.tier.type && !Tier.getAllowedTierTypes(collective, host).includes(args.tier.type)) {
        throw new ValidationFailed(
          'This tier type is not allowed by your fiscal host. Reach out to them for more information.',
        );
      }

      // Update tier
      const updatedTier = await tier.update(transformTierInputToAttributes(args.tier, tier));

      // Purge cache
      purgeCacheForCollective(collective.slug);
      purgeCacheForPage(`/${collective.slug}/contribute/${tier.slug}-${tier.id}`);

      return updatedTier;
    },
  },
  createTier: {
    type: new GraphQLNonNull(GraphQLTier),
    description: 'Create a tier.',
    args: {
      tier: {
        type: new GraphQLNonNull(GraphQLTierCreateInput),
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Account to create tier in',
      },
    },
    async resolve(
      _: void,
      args: { tier: TierCreateInputFields; account: AccountReferenceInput },
      req: express.Request,
    ) {
      checkRemoteUserCanUseAccount(req);

      const account = await fetchAccountWithReference(args.account, { throwIfMissing: true });
      const host = account.HostCollectiveId && (await req.loaders.Collective.host.load(account));
      if (!req.remoteUser.isAdminOfCollective(account) && (!host || !req.remoteUser.isAdminOfCollective(host))) {
        throw new Unauthorized();
      }

      // Check 2FA
      await twoFactorAuthLib.enforceForAccount(req, account, { onlyAskOnLogin: true });

      // Validate tier type restriction
      if (args.tier.type && !Tier.getAllowedTierTypes(account, host).includes(args.tier.type)) {
        throw new ValidationFailed(
          'This tier type is not allowed by your fiscal host. Reach out to them for more information.',
        );
      }

      // Create tier
      const tier = await TierModel.create({
        ...transformTierInputToAttributes(args.tier),
        CollectiveId: account.id,
        currency: account.currency,
      });

      // Purge cache
      purgeCacheForCollective(account.slug);

      return tier;
    },
  },
  deleteTier: {
    type: new GraphQLNonNull(GraphQLTier),
    description: 'Delete a tier.',
    args: {
      tier: {
        type: new GraphQLNonNull(GraphQLTierReferenceInput),
      },
      stopRecurringContributions: {
        type: new GraphQLNonNull(GraphQLBoolean),
        defaultValue: false,
      },
    },
    async resolve(
      _: void,
      args: { tier: { id?: string; legacyId?: number }; stopRecurringContributions: boolean },
      req: express.Request,
    ) {
      checkRemoteUserCanUseAccount(req);

      const tier = (await fetchTierWithReference(args.tier, { throwIfMissing: true }))!;
      const collective = await req.loaders.Collective.byId.load(tier.CollectiveId);
      const host = collective.HostCollectiveId && (await req.loaders.Collective.host.load(collective));
      if (!req.remoteUser.isAdminOfCollective(collective) && (!host || !req.remoteUser.isAdminOfCollective(host))) {
        throw new Unauthorized(`Only collective admins or host admins can delete tiers for an account`);
      }

      // Check 2FA
      await twoFactorAuthLib.enforceForAccount(req, collective);

      await sequelize.transaction(async transaction => {
        if (args.stopRecurringContributions) {
          // Flags the orders for asynchronous deactivation in `cron/10mn/00-handle-batch-subscriptions-update.ts`,
          // which deactivates the subscriptions and calls the payment provider for externally managed ones (PayPal).
          const isCollectiveAdmin = req.remoteUser.isAdminOfCollective(collective);
          await models.Order.stopActiveSubscriptionsForTier(tier.id, {
            messageSource: isCollectiveAdmin ? 'COLLECTIVE' : 'HOST',
            messageForContributors: `The tier "${tier.name}" you were contributing to is no longer available.`,
            transaction,
          });
        }

        await tier.destroy({ transaction });
      });

      // Purge cache
      purgeCacheForCollective(collective.slug);
      purgeCacheForPage(`/${collective.slug}/contribute/${tier.slug}-${tier.id}`);

      return tier;
    },
  },
};

export default tierMutations;
