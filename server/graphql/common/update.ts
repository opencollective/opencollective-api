import type express from 'express';
import { get } from 'lodash';

import FEATURE from '../../constants/feature';
import MemberRoles from '../../constants/roles';
import { checkFeatureAccess } from '../../lib/allowed-features';
import cache, { purgeCacheForCollective } from '../../lib/cache';
import { assertCanSeeAccount } from '../../lib/private-accounts';
import twoFactorAuthLib from '../../lib/two-factor-authentication';
import models, { Collective } from '../../models';
import Update, { UPDATE_NOTIFICATION_AUDIENCE } from '../../models/Update';
import { Forbidden, NotFound, ValidationFailed } from '../errors';
import { fetchAccountWithReference } from '../v2/input/AccountReferenceInput';
import { fetchUpdateWithReference } from '../v2/input/UpdateReferenceInput';

import { checkRemoteUserCanUseUpdates, checkScope } from './scope-check';

type CreateUpdateArgs = {
  update: {
    account: Parameters<typeof fetchAccountWithReference>[0];
    title: string;
    html: string;
    isPrivate?: boolean;
    isChangelog?: boolean;
    tier?: { id?: number };
    makePublicOn?: Date;
    notificationAudience?: Update['notificationAudience'];
  };
};

export async function createUpdate(_: unknown, args: CreateUpdateArgs, req: express.Request) {
  checkRemoteUserCanUseUpdates(req);

  const collective = await fetchAccountWithReference(args.update.account);
  if (!collective) {
    throw new NotFound('This collective does not exist');
  } else if (!req.remoteUser.isAdminOfCollective(collective) && !req.remoteUser.isCommunityManager(collective)) {
    throw new Forbidden("You don't have sufficient permissions to create an update");
  } else if (args.update.isChangelog && !collective.data?.canHaveChangelogUpdates) {
    throw new Forbidden('This account cannot have changelog updates');
  }

  await checkFeatureAccess(collective, FEATURE.UPDATES, { loaders: req.loaders });
  await twoFactorAuthLib.enforceForAccount(req, collective, { onlyAskOnLogin: true });

  const update = await models.Update.create({
    title: args.update.title,
    html: args.update.html,
    CollectiveId: collective.id,
    isPrivate: args.update.isPrivate,
    isChangelog: args.update.isChangelog,
    TierId: get(args, 'update.tier.id'),
    CreatedByUserId: req.remoteUser.id,
    FromCollectiveId: req.remoteUser.CollectiveId,
    makePublicOn: args.update.makePublicOn,
    notificationAudience: args.update.notificationAudience,
  });

  purgeCacheForCollective(collective.slug);
  return update;
}

/**
 * Fetches the update. Throws if the update does not exists, if user is not allowed to edit it or if the account
 * doesn't have access to updates.
 */
async function fetchUpdateForEdit(id: string, req: express.Request) {
  if (!id) {
    throw new ValidationFailed(`Update ID is required`);
  }

  const update = await fetchUpdateWithReference({ id });
  if (!update) {
    throw new NotFound(`Update with id ${id} not found`);
  }

  update.collective = (await Collective.findByPk(update.CollectiveId)) as Collective;
  if (!update.collective) {
    throw new NotFound(`Collective with id ${update.CollectiveId} not found`);
  }

  if (
    !req.remoteUser?.isAdminOfCollective(update.collective) &&
    !req.remoteUser?.isCommunityManager(update.collective)
  ) {
    throw new Forbidden("You don't have sufficient permissions to edit this update");
  }

  await checkFeatureAccess(update.collective, FEATURE.UPDATES, { loaders: req.loaders });
  await twoFactorAuthLib.enforceForAccount(req, update.collective, { onlyAskOnLogin: true });

  return update;
}

export async function editUpdate(
  _: unknown,
  args: { update: Parameters<Update['edit']>[1] & { id: string; isChangelog?: boolean } },
  req: express.Request,
) {
  checkRemoteUserCanUseUpdates(req);

  let update = await fetchUpdateForEdit(args.update.id, req);
  if (args.update.isChangelog && !update.isChangelog && !update.collective!.data?.canHaveChangelogUpdates) {
    throw new Forbidden('This account cannot have changelog updates');
  }

  update = await update.edit(req.remoteUser, args.update);
  purgeCacheForCollective(update.collective!.slug);
  return update;
}

export async function publishUpdate(
  _: unknown,
  args: { id: string; notificationAudience?: Parameters<Update['publish']>[1] },
  req: express.Request,
) {
  checkRemoteUserCanUseUpdates(req);

  let update = await fetchUpdateForEdit(args.id, req);
  update = await update.publish(req.remoteUser, args.notificationAudience || update.notificationAudience);
  if (update.isChangelog) {
    cache.delete('latest_changelog_publish_date');
  }
  purgeCacheForCollective(update.collective!.slug);
  return update;
}

export async function unpublishUpdate(_: unknown, args: { id: string }, req: express.Request) {
  checkRemoteUserCanUseUpdates(req);

  let update = await fetchUpdateForEdit(args.id, req);
  update = await update.unpublish(req.remoteUser);
  purgeCacheForCollective(update.collective!.slug);
  return update;
}

export async function deleteUpdate(_: unknown, args: { id: string }, req: express.Request) {
  checkRemoteUserCanUseUpdates(req);

  let update = await fetchUpdateForEdit(args.id, req);
  update = await update.delete(req.remoteUser);
  purgeCacheForCollective(update.collective!.slug);
  return update;
}

/**
 * Personal and OAuth tokens need the `updates` scope to read unpublished or private updates.
 * Session authentication bypasses OAuth scopes and stays role-gated in `canSeeUpdate`.
 */
export function hasUpdatesScopeForNonPublicUpdate(req: express.Request, update: Update): boolean {
  if (!update || (update.publishedAt && !update.isPrivate)) {
    return true;
  } else if (!req.userToken && !req.personalToken) {
    return true;
  } else {
    return checkScope(req, 'updates');
  }
}

/**
 * Whether the remote user is an admin of the collective, or an admin of its host once the host has approved it.
 */
const isAdminOfCollectiveOrApprovedHost = (req: express.Request, collective: Collective): boolean => {
  return (
    req.remoteUser!.isAdminOfCollective(collective) ||
    (collective.hasActiveHost() && req.remoteUser!.isAdmin(collective.HostCollectiveId))
  );
};

const canSeeUpdateForFinancialContributors = (
  req: express.Request,
  collective: Collective,
): boolean | Promise<boolean> => {
  const allowedNonAdminRoles = [
    MemberRoles.MEMBER,
    MemberRoles.COMMUNITY_MANAGER,
    MemberRoles.CONTRIBUTOR,
    MemberRoles.BACKER,
  ];
  return (
    isAdminOfCollectiveOrApprovedHost(req, collective) ||
    req.remoteUser!.hasRole(allowedNonAdminRoles, collective.id) ||
    req.remoteUser!.hasRole(allowedNonAdminRoles, collective.ParentCollectiveId!) ||
    req.loaders.Member.remoteUserIsIndirectFinancialContributor.load(collective.id)
  );
};

const canSeeUpdateForCollectiveAdmins = async (req: express.Request, collective: Collective): Promise<boolean> => {
  if (!collective.hasMoneyManagement) {
    return isAdminOfCollectiveOrApprovedHost(req, collective);
  }

  return (
    isAdminOfCollectiveOrApprovedHost(req, collective) ||
    (await req.loaders.Member.remoteUserIdAdminOfHostedAccount.load(collective.id))
  );
};

export async function canSeeUpdate(req: express.Request, update: Update): Promise<boolean> {
  // Load collective
  update.collective = update.collective || (await req.loaders.Collective.byId.load(update.CollectiveId));
  if (!update.collective) {
    return false;
  } else if (update.collective.isPrivate) {
    try {
      await assertCanSeeAccount(req, update.collective);
    } catch {
      return false;
    }
  }

  if (update.publishedAt && !update.isPrivate) {
    return true; // If the update is published and not private, it's visible to everyone
  } else if (!hasUpdatesScopeForNonPublicUpdate(req, update)) {
    return false;
  } else if (!req.remoteUser) {
    return false; // If the update is not published or private, it's not visible to logged out users
  }

  // Admins & community managers can always see updates
  if (req.remoteUser.isAdminOfCollective(update.collective) || req.remoteUser.isCommunityManager(update.collective)) {
    return true;
  } else if (!update.publishedAt) {
    return false; // Only admins can see drafts
  } else if (isAdminOfCollectiveOrApprovedHost(req, update.collective)) {
    return true; // Admins of the approved host can always see their collective's published updates
  }

  // If it's a private published update, we need to look at the audience
  const audience = update.notificationAudience || UPDATE_NOTIFICATION_AUDIENCE.FINANCIAL_CONTRIBUTORS;
  switch (audience) {
    case UPDATE_NOTIFICATION_AUDIENCE.FINANCIAL_CONTRIBUTORS:
      return canSeeUpdateForFinancialContributors(req, update.collective);
    case UPDATE_NOTIFICATION_AUDIENCE.COLLECTIVE_ADMINS:
      return canSeeUpdateForCollectiveAdmins(req, update.collective);
    case UPDATE_NOTIFICATION_AUDIENCE.ALL:
      return (
        (await canSeeUpdateForFinancialContributors(req, update.collective)) ||
        (await canSeeUpdateForCollectiveAdmins(req, update.collective))
      );
    case UPDATE_NOTIFICATION_AUDIENCE.NO_ONE:
      return req.remoteUser.isAdminOfCollective(update.collective);
    default:
      return false; // Audience type is NO_ONE or unknown
  }
}
