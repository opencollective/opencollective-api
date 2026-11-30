import type express from 'express';
import { pick } from 'lodash';

import FEATURE from '../../constants/feature';
import { isFeatureBlockedForAccount } from '../../lib/allowed-features';
import { invalidateContributorsCache } from '../../lib/contributors';
import twoFactorAuthLib from '../../lib/two-factor-authentication';
import models, { Collective } from '../../models';
import { MEMBER_DESCRIPTION_MAX_LENGTH } from '../../models/MemberInvitation';
import { BadRequest, Forbidden, NotFound, Unauthorized } from '../errors';
import { fetchAccountWithReference } from '../v2/input/AccountReferenceInput';

import { checkRemoteUserCanUseAccount } from './scope-check';

/**
 * Throws if the team (admins, members, accountants...) of `account` cannot be changed. This happens when
 * the TEAM feature is blocked for the account or its parent, which includes frozen and suspended accounts.
 */
export const checkCanEditTeam = async (account: Collective, req: express.Request): Promise<void> => {
  const parent = account.ParentCollectiveId ? await req.loaders.Collective.byId.load(account.ParentCollectiveId) : null;
  if ([account, parent].some(a => a && isFeatureBlockedForAccount(a, FEATURE.TEAM))) {
    throw new Forbidden(
      'The team of this account is locked and cannot be changed at the moment. Please contact your fiscal host for more information.',
      'TeamLocked',
    );
  }
};

/** A mutation to edit the public message of all matching members. */
export async function editPublicMessage(_, { fromAccount, toAccount, message }, req) {
  checkRemoteUserCanUseAccount(req);

  if (!req.remoteUser.isAdminOfCollective(fromAccount)) {
    throw new Unauthorized("You don't have the permission to edit member public message");
  }

  await twoFactorAuthLib.enforceForAccount(req, fromAccount, { onlyAskOnLogin: true });

  const [quantityUpdated, updatedMembers] = await models.Member.update(
    {
      publicMessage: message,
    },
    {
      returning: true,
      where: {
        MemberCollectiveId: fromAccount.id,
        CollectiveId: toAccount.id,
      },
    },
  );
  if (quantityUpdated === 0) {
    throw new NotFound('No member found');
  }

  /**
   * After updating the public message it is necessary to update the cache
   * used in the collective page. Member's `afterUpdate` hook is not triggered here
   * because we don't update the model directly (we use Model.update(..., {where})).
   */
  invalidateContributorsCache(toAccount.id);
  return updatedMembers;
}

/**
 * Throws a `BadRequest` if the member/invitation description doesn't fit in the database column.
 */
export function checkMemberDescriptionLength(description: string | null | undefined): void {
  if (description && description.length > MEMBER_DESCRIPTION_MAX_LENGTH) {
    throw new BadRequest(`Description must be ${MEMBER_DESCRIPTION_MAX_LENGTH} characters or less.`);
  }
}

export async function processInviteMembersInput(
  collective: Collective,
  inviteMemberInputs: [{ memberAccount?; memberInfo?; role; description?; since? }],
  options: {
    skipDefaultAdmin?;
    transaction?;
    supportedRoles?: readonly string[];
    user?;
    privateNote?: string;
    isPrivate?: boolean;
  } = {},
) {
  if (inviteMemberInputs.length > 30) {
    throw new Error('You exceeded the maximum number of invitations allowed at Collective creation.');
  }

  const returnValue = [];
  for (const inviteMember of inviteMemberInputs) {
    if (!options.supportedRoles?.includes(inviteMember.role)) {
      throw new Forbidden('You can only invite accountants, admins, or members.');
    }

    checkMemberDescriptionLength(inviteMember.description);

    let memberAccount;
    if (inviteMember.memberAccount) {
      memberAccount = await fetchAccountWithReference(inviteMember.memberAccount, { throwIfMissing: true });
    } else if (inviteMember.memberInfo) {
      const email = inviteMember.memberInfo.email.toLowerCase().trim();
      if (!email) {
        throw new Error('Email is required to invite a member.');
      }

      let user = await models.User.findOne({
        where: { email },
        transaction: options.transaction,
      });
      if (!user) {
        const userData = {
          email,
          ...pick(inviteMember.memberInfo, ['name']),
          data: { requiresProfileCompletion: true },
          isPrivate: options.isPrivate,
        };
        user = await models.User.createUserWithCollective(userData, options.transaction);
      }
      memberAccount = await models.Collective.findByPk(user.CollectiveId, { transaction: options.transaction });
    } else {
      throw new Error('memberAccount or memberInfo is required to invite a member.');
    }

    const memberParams = {
      ...pick(inviteMember, ['role', 'description', 'since']),
      MemberCollectiveId: memberAccount.id,
      CreatedByUserId: options.user?.id,
    };
    const invite = await models.MemberInvitation.invite(collective, memberParams, {
      transaction: options.transaction,
      skipDefaultAdmin: options.skipDefaultAdmin,
      privateNote: options.privateNote,
    });
    returnValue.push(invite);
  }

  return returnValue;
}
