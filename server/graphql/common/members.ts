import type express from 'express';
import { pick } from 'lodash';
import type { Transaction } from 'sequelize';

import FEATURE from '../../constants/feature';
import roles from '../../constants/roles';
import { isFeatureBlockedForAccount } from '../../lib/allowed-features';
import { invalidateContributorsCache } from '../../lib/contributors';
import twoFactorAuthLib from '../../lib/two-factor-authentication';
import models, { Collective, MemberInvitation, User } from '../../models';
import { Forbidden, NotFound, Unauthorized } from '../errors';
import { type AccountReferenceInput, fetchAccountWithReference } from '../v2/input/AccountReferenceInput';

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
export async function editPublicMessage(
  _: unknown,
  { fromAccount, toAccount, message }: { fromAccount: Collective; toAccount: Collective; message: string },
  req: express.Request,
) {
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

/** The existing accounts that the input invites as admins, without inviting them */
const MAX_INVITATIONS = 30;

const assertNotTooManyInvitations = (inviteMemberInputs: unknown[]) => {
  if (inviteMemberInputs.length > MAX_INVITATIONS) {
    throw new Error('You exceeded the maximum number of invitations allowed at Collective creation.');
  }
};

export async function fetchInvitedAdminAccounts(
  inviteMemberInputs: Parameters<typeof processInviteMembersInput>[1] | null | undefined,
): Promise<Collective[]> {
  assertNotTooManyInvitations(inviteMemberInputs ?? []);
  const accounts: Collective[] = [];
  for (const { role, memberAccount, memberInfo } of inviteMemberInputs ?? []) {
    if (role !== roles.ADMIN) {
      continue;
    } else if (memberAccount) {
      accounts.push(await fetchAccountWithReference(memberAccount, { throwIfMissing: true }));
    } else if (memberInfo?.email) {
      const user = await models.User.findOne({ where: { email: memberInfo.email.toLowerCase().trim() } });
      if (user) {
        accounts.push(await user.getCollective());
      }
    }
  }
  return accounts;
}

export async function processInviteMembersInput(
  collective: Collective,
  inviteMemberInputs: Array<{
    memberAccount?: AccountReferenceInput;
    memberInfo?: { email: string; name?: string };
    role: string;
    description?: string;
    since?: Date;
  }>,
  options: {
    skipDefaultAdmin?: boolean;
    transaction?: Transaction;
    supportedRoles?: readonly string[];
    user?: User | null;
    privateNote?: string;
    isPrivate?: boolean;
  } = {},
) {
  assertNotTooManyInvitations(inviteMemberInputs);

  const returnValue: MemberInvitation[] = [];
  for (const inviteMember of inviteMemberInputs) {
    if (!options.supportedRoles?.includes(inviteMember.role)) {
      throw new Forbidden('You can only invite accountants, admins, or members.');
    }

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
      MemberCollectiveId: memberAccount!.id,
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
