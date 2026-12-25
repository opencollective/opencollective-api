import { cloneDeep, isEqual, omit, pick } from 'lodash';
import { Op, QueryTypes } from 'sequelize';

import activities from '../../../constants/activities';
import { CollectiveType } from '../../../constants/collectives';
import ExpenseStatuses from '../../../constants/expense-status';
import ExpenseType from '../../../constants/expense-type';
import OrderStatuses from '../../../constants/order-status';
import { assertSettingsChangeAllowed } from '../../../lib/account-settings';
import { purgeCacheForCollective } from '../../../lib/cache';
import * as github from '../../../lib/github';
import { assertCanApplyToHost } from '../../../lib/moderation/blocked-accounts';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import { formatCurrency } from '../../../lib/utils';
import models, { Collective, sequelize } from '../../../models';
import { isRemoteUserRoot } from '../../common/scope-check';
import { NotFound, Unauthorized, ValidationFailed } from '../../errors';
import { CollectiveInputType } from '../inputTypes';

function getCollectiveDataDiff(originalCollective, modifiedCollective) {
  const collectiveInputTypeFields = Object.keys(CollectiveInputType.getFields());
  const originalCollectiveData = pick(originalCollective, collectiveInputTypeFields);
  const modifiedCollectiveData = pick(modifiedCollective, collectiveInputTypeFields);
  const differenceKeys = Object.keys(originalCollectiveData).filter(
    k => !isEqual(originalCollectiveData[k], modifiedCollectiveData[k]),
  );
  const previousData = pick(originalCollectiveData, differenceKeys);
  const newData = pick(modifiedCollectiveData, differenceKeys);
  return { previousData, newData };
}

export function editCollective(_, args, req) {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to edit a collective');
  }

  if (!args.collective.id) {
    throw new ValidationFailed('collective.id required');
  }

  const newCollectiveData: Partial<Collective> = {
    ...pick(args.collective, [
      'id',
      'tags',
      'settings',
      'longDescription',
      'image',
      'backgroundImage',
      'HostCollectiveId',
      'contributionPolicy',
    ]),
    LastEditedByUserId: req.remoteUser.id,
  };

  if (args.collective.githubHandle && !github.githubHandleRegex.test(args.collective.githubHandle)) {
    throw new ValidationFailed('githubHandle must be a valid github handle');
  }

  let originalCollective: Collective, collective: Collective, parentCollective: Collective;

  return (
    req.loaders.Collective.byId
      .load(args.collective.id)
      .then(async c => {
        if (!c) {
          throw new Error(`Collective with id ${args.collective.id} not found`);
        }
        await assertCanSeeAccount(req, c);
        originalCollective = cloneDeep(c);
        collective = c;
      })
      .then(() => {
        if (collective.ParentCollectiveId) {
          return req.loaders.Collective.byId.load(collective.ParentCollectiveId).then(pc => {
            if (!pc) {
              return Promise.reject(new Error(`Parent collective with id ${collective.ParentCollectiveId} not found`));
            }
            parentCollective = pc;
          });
        }
      })
      // Check permissions
      .then(() => {
        return req.remoteUser.isAdminOfCollective(collective);
      })
      .then(async canEditCollective => {
        if (!canEditCollective) {
          await assertCanSeeAccount(req, parentCollective);
          let errorMsg;
          switch (collective.type) {
            case CollectiveType.EVENT:
              errorMsg = `You must be logged in as admin of the ${parentCollective.slug} collective to edit this Event.`;
              break;
            case CollectiveType.PROJECT:
              errorMsg = `You must be logged in as admin of the ${parentCollective.slug} collective to edit this Project.`;
              break;

            case CollectiveType.USER:
              errorMsg = `You must be logged in as ${newCollectiveData.name} to edit this User Collective`;
              break;

            default:
              errorMsg = `You must be logged in as an admin or as the host of this ${collective.type.toLowerCase()} collective to edit it`;
          }
          // eslint-disable-next-line custom-errors/no-unthrown-errors
          return Promise.reject(new Unauthorized(errorMsg));
        } else {
          return twoFactorAuthLib.enforceForAccount(req, collective, { onlyAskOnLogin: true });
        }
      })
      .then(async () => {
        // If we try to change the host
        // @deprecated This can now be done through dedicated `removeHost` mutation on GraphQL v2, but we still use it
        // in https://github.com/opencollective/opencollective-frontend/blob/f30fee8638573d317749052de3a37d30fe1112b0/components/edit-collective/sections/Host.js#L91.
        if (
          newCollectiveData.HostCollectiveId !== undefined &&
          newCollectiveData.HostCollectiveId !== collective.HostCollectiveId
        ) {
          if (collective.ParentCollectiveId) {
            throw new ValidationFailed(
              `Cannot unhost projects/events with a parent. Please unhost the parent instead.`,
            );
          } else if (collective.isPrivate && newCollectiveData.HostCollectiveId) {
            throw new ValidationFailed('Private accounts cannot change hosts');
          } else if (newCollectiveData.HostCollectiveId && collective.hasActiveHost()) {
            throw new ValidationFailed(
              'This account already has an active host. It must leave its current host before applying to a new one.',
            );
          }

          const newHost =
            newCollectiveData.HostCollectiveId &&
            (await req.loaders.Collective.byId.load(newCollectiveData.HostCollectiveId));
          await assertCanSeeAccount(req, newHost);
          if (newHost) {
            await assertCanApplyToHost(newHost.id, {
              user: req.remoteUser,
              accounts: [collective],
              adminsOf: collective,
            });
          }
          await twoFactorAuthLib.enforceForAccountsUserIsAdminOf(req, [collective, newHost].filter(Boolean), {
            alwaysAskForToken: true,
          });

          return collective.changeHost(newCollectiveData.HostCollectiveId, req.remoteUser);
        }
      })
      .then(async () => {
        // Some settings are forbidden to be edited via GraphQL v1
        const V1_FORBIDDEN_SETTINGS_KEYS = ['payoutsTwoFactorAuth'] as const;
        if (newCollectiveData.settings !== undefined) {
          for (const key of V1_FORBIDDEN_SETTINGS_KEYS) {
            if (!isEqual(newCollectiveData.settings?.[key], collective.settings?.[key])) {
              throw new ValidationFailed(
                `Setting "${key}" cannot be edited via GraphQL v1. Use editAccountSetting on GraphQL v2.`,
              );
            }
          }

          await assertSettingsChangeAllowed(req, collective, collective.settings, newCollectiveData.settings);
        }
      })
      .then(() => {
        // we omit those attributes that have already been updated above
        return collective.update(omit(newCollectiveData, ['HostCollectiveId']));
      })
      .then(async () => {
        if (args.collective.socialLinks) {
          return collective.updateSocialLinks(args.collective.socialLinks);
        }
      })
      .then(async () => {
        // Ask cloudflare to refresh the cache for this collective's page
        purgeCacheForCollective(collective.slug);
        // Create the activity which will store the data diff
        await models.Activity.create({
          type: activities.COLLECTIVE_EDITED,
          UserId: req.remoteUser.id,
          UserTokenId: req.userToken?.id,
          CollectiveId: collective.id,
          FromCollectiveId: collective.id,
          HostCollectiveId: collective.approvedAt ? collective.HostCollectiveId : null,
          data: {
            collective: collective.minimal,
            ...getCollectiveDataDiff(originalCollective, collective),
          },
        });
        return collective;
      })
  );
}

/**
 * When archiving a collective, this function will mark all expenses that are not in a final state (paid, rejected, etc) as "CANCELED".
 */
const cancelUnprocessedExpenses = async (collectivesIds, remoteUser) => {
  return models.Expense.update(
    {
      status: 'CANCELED',
      lastEditedById: remoteUser.id,
      data: sequelize.literal(`
        COALESCE(data, '{}'::JSONB)
        || JSONB_BUILD_OBJECT('previousStatus', status)
        || JSONB_BUILD_OBJECT('cancelledWhileArchivedFromCollective', TRUE)
      `),
    },
    {
      returning: false,
      where: {
        status: ['DRAFT', 'UNVERIFIED', 'PENDING', 'INCOMPLETE', 'APPROVED', 'ERROR'],
        type: { [Op.notIn]: [ExpenseType.SETTLEMENT, ExpenseType.PLATFORM_BILLING] }, // The bills of the platform stay due
        [Op.or]: [{ CollectiveId: collectivesIds }, { FromCollectiveId: collectivesIds }],
      },
    },
  );
};

export async function archiveCollective(_, args, req) {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to archive a collective');
  }

  const collective = await req.loaders.Collective.byId.load(args.id);

  if (!collective) {
    throw new NotFound(`Collective with id ${args.id} not found`);
  }

  if (!req.remoteUser.isAdminOfCollective(collective) && !isRemoteUserRoot(req)) {
    throw new Unauthorized('You need to be logged in as an Admin.');
  }

  await twoFactorAuthLib.enforceForAccount(req, collective, { onlyAskOnLogin: true });

  if (await collective.isHost()) {
    throw new Error(
      `You can't archive your collective while being a host. Please, deactivate your collective as Host and try again.`,
    );
  }

  if (collective.isActive) {
    const balance = await collective.getBalance({ includeChildren: true });
    if (balance > 0) {
      throw new Error('Cannot archive collective with balance > 0');
    }
  }

  // `changeHost` below refuses to remove the host while the account or one of its children has a positive balance or
  // processing expenses. Check it before changing anything, so that a refused archive does not leave contributions
  // cancelled (and queued for cancellation on the payment provider) or children archived.
  if (collective.HostCollectiveId) {
    const hostedChildren = await collective.getChildren({
      where: { HostCollectiveId: { [Op.ne]: null } },
    });
    // The combined balance checked above can be 0 while one account has a positive balance offset by a negative one
    // elsewhere in the family, so check each account on its own like `changeHost` does.
    const accountsWithBalance: string[] = [];
    for (const account of [collective, ...hostedChildren]) {
      const accountBalance = await account.getBalance();
      if (accountBalance > 0) {
        accountsWithBalance.push(
          `${account.name} (@${account.slug}): ${formatCurrency(accountBalance, account.currency)}`,
        );
      }
    }
    if (accountsWithBalance.length > 0) {
      throw new Error(
        `Cannot archive collective with balance > 0. These accounts still hold a positive balance: ${accountsWithBalance.join(', ')}`,
      );
    }
    const processingExpensesCount = await models.Expense.count({
      where: { CollectiveId: [collective.id, ...hostedChildren.map(c => c.id)], status: ExpenseStatuses.PROCESSING },
    });
    if (processingExpensesCount > 0) {
      throw new Error(
        `Unable to change host: there are still ${processingExpensesCount} expenses in a processing state`,
      );
    }
  }

  const isChildren = collective.type === CollectiveType.EVENT || collective.type === CollectiveType.PROJECT;
  const slugsToClearCacheFor = [collective.slug];
  const hostCollectiveId = collective.HostCollectiveId;
  const host = hostCollectiveId ? await req.loaders.Collective.byId.load(hostCollectiveId) : null;
  const deactivatedAt = new Date();
  let children: { id: number; slug: string }[] = [];
  if (!isChildren) {
    // Stop the contributions received by the children now: their `approvedAt` is reset below, after which neither
    // their `changeHost` nor `Order.stopActiveSubscriptions` would touch them anymore.
    await models.Order.stopActiveSubscriptions(collective.id, OrderStatuses.CANCELLED, {
      includeChildren: true,
      messageForContributors: 'We are archiving this Collective.',
    });

    // Mark all children as archived, with a special `data.archivedFromParent` flag for later un-archive
    children = await sequelize.query<{ id: number; slug: string }>(
      `UPDATE "Collectives"
    SET "deactivatedAt" = :deactivatedAt,
    "isActive" = FALSE,
    "approvedAt" = NULL,
    "data" = JSONB_SET(COALESCE("data", '{}'), '{archivedFromParent}', 'true')
    WHERE "ParentCollectiveId" = :collectiveId
    AND "deletedAt" IS NULL
    AND "deactivatedAt" IS NULL
    RETURNING id, slug
    `,
      {
        replacements: { collectiveId: collective.id, deactivatedAt },
        type: QueryTypes.SELECT,
      },
    );

    slugsToClearCacheFor.push(...children.map(c => c.slug));
  } else {
    // Purge cache for parent to make sure the card gets updated on the collective page
    const parent = await collective.getParentCollective();
    if (parent) {
      slugsToClearCacheFor.push(parent.slug);
    }
  }

  // Resets the host, which marks orders as CANCELLED and recursively unhost children
  await collective.changeHost(null, req.remoteUser, {
    isChildren,
    pauseContributions: false,
    messageForContributors: 'We are archiving this Collective.',
  });

  // Mark main account as archived
  await collective.update({ isActive: false, deactivatedAt, approvedAt: null });

  await models.Activity.create({
    type: activities.COLLECTIVE_ARCHIVED,
    CollectiveId: collective.id,
    HostCollectiveId: hostCollectiveId,
    UserId: req.remoteUser?.id,
    UserTokenId: req.userToken?.id,
    createdAt: deactivatedAt,
    data: {
      collective: collective.info,
      host: host?.info,
      notify: false,
    },
  });

  // Cancel all recurring contributions the account (and its children) is making. The subscriptions are
  // deactivated asynchronously by `cron/10mn/00-handle-batch-subscriptions-update.ts`, which also calls the
  // payment provider for externally managed subscriptions (e.g. PayPal).
  const allAccountIds = [collective.id, ...children.map(c => c.id)];
  await models.Order.stopActiveSubscriptionsFromAccounts(allAccountIds, OrderStatuses.CANCELLED, {
    messageSource: 'PLATFORM',
    messageForContributors: 'This account was archived, so its recurring contributions have been cancelled.',
  });

  // Cancel all unprocessed expenses
  await cancelUnprocessedExpenses(allAccountIds, req.remoteUser);

  // Clear caches
  for (const slug of slugsToClearCacheFor) {
    purgeCacheForCollective(slug);
  }

  return collective;
}

export async function unarchiveCollective(_, args, req) {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to unarchive a collective');
  }

  const collective = await req.loaders.Collective.byId.load(args.id);
  if (!collective) {
    throw new NotFound(`Collective with id ${args.id} not found`);
  }

  if (!req.remoteUser.isAdminOfCollective(collective)) {
    throw new Unauthorized('You need to be logged in as an Admin.');
  }

  await twoFactorAuthLib.enforceForAccount(req, collective, { onlyAskOnLogin: true });

  if (collective.type === CollectiveType.EVENT || collective.type === CollectiveType.PROJECT) {
    const parentCollective = await req.loaders.Collective.byId.load(collective.ParentCollectiveId);
    // Like when leaving a host, an account cannot join one with a balance
    if (parentCollective.HostCollectiveId && (await collective.getBalance()) > 0) {
      throw new Error(`Cannot unarchive ${collective.type.toLowerCase()} with balance > 0`);
    } else if (parentCollective.HostCollectiveId && (await collective.countIncomingPayoutsInProgress())) {
      throw new Error(`Cannot unarchive ${collective.type.toLowerCase()} with incoming payments in progress`);
    }

    const updatedCollective = await sequelize.transaction(async transaction => {
      // The host and the fees of the parent may have changed since it was loaded
      await parentCollective.reload({ lock: true, transaction });
      return collective.update(
        {
          deactivatedAt: null,
          isActive: parentCollective.isActive,
          HostCollectiveId: parentCollective.HostCollectiveId,
          approvedAt: parentCollective.approvedAt ? new Date() : null,
          // Archiving clears the fees (see `changeHost`): take the ones of the parent, like `createProject`
          hostFeePercent: parentCollective.hostFeePercent,
          platformFeePercent: parentCollective.platformFeePercent,
          data: { ...collective.data, useCustomHostFee: Boolean(parentCollective.data?.useCustomHostFee) },
        },
        { transaction },
      );
    });

    // purge cache for parent to make sure the card gets updated on the collective page
    purgeCacheForCollective(parentCollective.slug);
    return updatedCollective;
  }

  return collective.update({ deactivatedAt: null });
}
