import type express from 'express';
import { GraphQLBoolean, GraphQLFieldConfigMap, GraphQLNonNull, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';
import { compact, pick } from 'lodash';

import ActivityTypes from '../../../constants/activities';
import POLICIES from '../../../constants/policies';
import MemberRoles from '../../../constants/roles';
import { purgeCacheForCollective } from '../../../lib/cache';
import { getPolicy } from '../../../lib/policies';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import models, { sequelize } from '../../../models';
import type Collective from '../../../models/Collective';
import { checkCanEditTeam, editPublicMessage } from '../../common/members';
import { checkRemoteUserCanRoot, checkRemoteUserCanUseAccount } from '../../common/scope-check';
import { BadRequest, Forbidden, Unauthorized, ValidationFailed } from '../../errors';
import { GraphQLMemberRole } from '../enum';
import { fetchAccountWithReference, GraphQLAccountReferenceInput } from '../input/AccountReferenceInput';
import { GraphQLMember } from '../object/Member';

const isLastAdmin = async (account: Collective, memberAccount: Collective) => {
  // When checking if the member is the last admin for Minimum Amount of Admins policy,
  // make sure we consider inherited admins, otherwise we won't be able to remove the event/project admin.
  const CollectiveId = account.ParentCollectiveId ? [account.ParentCollectiveId, account.id] : account.id;
  const admins = await models.Member.findAll({
    where: {
      CollectiveId,
      role: MemberRoles.ADMIN,
    },
  });

  // `editMember` and `removeMember` change all of the member's ADMIN rows on this account (there can be several),
  // so check whether any other admin row, including inherited ones from the parent, would remain
  const isChangedRow = (admin: InstanceType<typeof models.Member>) =>
    admin.CollectiveId === account.id && admin.MemberCollectiveId === memberAccount.id;
  return admins.some(isChangedRow) && admins.every(isChangedRow);
};

/**
 * Throws if removing the member's ADMIN rows on `account` would leave fewer admins than the host's
 * COLLECTIVE_MINIMUM_ADMINS policy requires. Admins are counted once each, including inherited ones from the parent.
 */
const checkHostMinimumAdmins = async (account: Collective, memberAccount: Collective, req: express.Request) => {
  const host = await account.getHostCollective({ loaders: req.loaders });
  if (!host) {
    return;
  }

  const policy = await getPolicy(host, POLICIES.COLLECTIVE_MINIMUM_ADMINS);
  if (!policy?.numberOfAdmins) {
    return;
  }

  const admins = await models.Member.findAll({
    attributes: ['CollectiveId', 'MemberCollectiveId'],
    where: { CollectiveId: compact([account.id, account.ParentCollectiveId]), role: MemberRoles.ADMIN },
  });

  const isChangedRow = (admin: InstanceType<typeof models.Member>) =>
    admin.CollectiveId === account.id && admin.MemberCollectiveId === memberAccount.id;
  const remainingAdmins = new Set(admins.filter(admin => !isChangedRow(admin)).map(admin => admin.MemberCollectiveId));
  if (remainingAdmins.size < policy.numberOfAdmins) {
    throw new Forbidden(`Your host policy requires at least ${policy.numberOfAdmins} admins for this account.`);
  }
};

const memberMutations: GraphQLFieldConfigMap<void, express.Request> = {
  editPublicMessage: {
    type: new GraphQLNonNull(GraphQLMember),
    description: 'Edit the public message for the given Member of a Collective. Scope: "account".',
    args: {
      fromAccount: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Reference to an account for the donating Collective',
      },
      toAccount: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Reference to an account for the receiving Collective',
      },
      message: {
        type: GraphQLString,
        description: 'New public message',
      },
    },
    // eslint-disable-next-line graphql-mutations/require-scope-check -- scope check is performed inside editPublicMessage (common/members.ts)
    async resolve(_, args, req) {
      let { fromAccount, toAccount } = args;
      const { message } = args;

      toAccount = await fetchAccountWithReference(toAccount);
      fromAccount = await fetchAccountWithReference(fromAccount);

      const updatedMembers = await editPublicMessage(
        _,
        {
          fromAccount,
          toAccount,
          message,
        },
        req,
      );

      return updatedMembers[0];
    },
  },
  createMember: {
    type: new GraphQLNonNull(GraphQLMember),
    description: '[Root only] Create a member entry directly. For non-root users, use `inviteMember`',
    args: {
      memberAccount: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Reference to an account for the member',
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'memberAccount will become a member of this account',
      },
      role: {
        type: new GraphQLNonNull(GraphQLMemberRole),
        description: 'Role of the member',
      },
      description: {
        type: GraphQLString,
      },
      since: {
        type: GraphQLDateTime,
      },
    },
    async resolve(_, args, req) {
      checkRemoteUserCanRoot(req);

      // Always enforce 2FA for root actions
      await twoFactorAuthLib.validateRequest(req, { requireTwoFactorAuthEnabled: true });

      if (args.role !== MemberRoles.CONNECTED_COLLECTIVE) {
        throw new BadRequest('This mutation only supports the CONNECTED_ACCOUNT role');
      }

      const memberAccount = await fetchAccountWithReference(args.memberAccount, { throwIfMissing: true });
      const account = await fetchAccountWithReference(args.account, { throwIfMissing: true });
      const memberInfo = pick(args, ['description', 'since']);
      const member = await models.Member.connectCollectives(memberAccount, account, req.remoteUser, memberInfo);
      purgeCacheForCollective(account.slug);
      purgeCacheForCollective(memberAccount.slug);
      return member;
    },
  },
  editMember: {
    type: new GraphQLNonNull(GraphQLMember),
    description: 'Edit an existing member of the Collective. Scope: "account".',
    args: {
      memberAccount: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Reference to an account for the member to edit.',
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Reference to an account for the Collective',
      },
      role: {
        type: GraphQLMemberRole,
        description: 'Role of member',
      },
      description: {
        type: GraphQLString,
      },
      since: {
        type: GraphQLDateTime,
      },
    },
    async resolve(_, args, req) {
      checkRemoteUserCanUseAccount(req);

      let { memberAccount, account } = args;

      memberAccount = await fetchAccountWithReference(memberAccount, { throwIfMissing: true });
      account = await fetchAccountWithReference(account, { throwIfMissing: true });

      if (!req.remoteUser.isAdminOfCollective(account)) {
        throw new Unauthorized('Only admins can edit members.');
      }

      const editableRoles = [
        MemberRoles.ACCOUNTANT,
        MemberRoles.ADMIN,
        MemberRoles.MEMBER,
        MemberRoles.COMMUNITY_MANAGER,
      ];
      if (!editableRoles.includes(args.role)) {
        throw new Forbidden('You can only edit accountants, admins, members or community managers.');
      }

      await checkCanEditTeam(account, req);

      // Make sure we don't edit the role of last admin
      if (args.role !== MemberRoles.ADMIN) {
        if (await isLastAdmin(account, memberAccount)) {
          throw new Forbidden('There must be at least one admin for the account.');
        }

        // Changing the role of an admin removes an admin, so the host policy applies like in `removeMember`
        const isAdmin = await models.Member.count({
          where: { CollectiveId: account.id, MemberCollectiveId: memberAccount.id, role: MemberRoles.ADMIN },
        });
        if (isAdmin) {
          await checkHostMinimumAdmins(account, memberAccount, req);
        }
      }

      // Enforce 2FA if enabled on the account
      await twoFactorAuthLib.enforceForAccount(req, account);

      // Edit member
      const editableAttributes = pick(args, ['role', 'description', 'since']);

      const [, members] = await models.Member.update(editableAttributes, {
        returning: true,
        where: {
          MemberCollectiveId: memberAccount.id,
          CollectiveId: account.id,
          role: editableRoles,
        },
      });

      if (!members.length) {
        await assertCanSeeAccount(req, memberAccount);
        throw new ValidationFailed(`Member ${memberAccount.slug} does not exist in Collective ${account.slug}`);
      }

      if (editableRoles.includes(args.role)) {
        await models.Activity.create({
          type: ActivityTypes.COLLECTIVE_CORE_MEMBER_EDITED,
          CollectiveId: account.id,
          FromCollectiveId: memberAccount.id,
          HostCollectiveId: account.approvedAt ? account.HostCollectiveId : null,
          UserId: req.remoteUser.id,
          UserTokenId: req.userToken?.id,
          data: {
            notify: false,
            memberCollective: memberAccount.activity,
            collective: account.activity,
            user: req.remoteUser.info,
            member: members[0].info,
          },
        });
      }

      return members[0];
    },
  },
  removeMember: {
    type: GraphQLBoolean,
    description: 'Remove a member from the Collective. Scope: "account".',
    args: {
      memberAccount: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Reference to an account of member to remove',
      },
      account: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Reference to the Collective account',
      },
      role: {
        type: new GraphQLNonNull(GraphQLMemberRole),
        description: 'Role of member',
      },
      isInvitation: {
        type: GraphQLBoolean,
      },
    },
    async resolve(_, args, req) {
      checkRemoteUserCanUseAccount(req);

      let { memberAccount, account } = args;

      memberAccount = await fetchAccountWithReference(memberAccount, { throwIfMissing: true });
      account = await fetchAccountWithReference(account, { throwIfMissing: true });

      if (!req.remoteUser.isAdminOfCollective(account)) {
        throw new Unauthorized('Only admins can remove a member.');
      }

      if (
        ![MemberRoles.ACCOUNTANT, MemberRoles.ADMIN, MemberRoles.MEMBER, MemberRoles.COMMUNITY_MANAGER].includes(
          args.role,
        )
      ) {
        throw new Forbidden('You can only remove accountants, admins, members, or community managers.');
      }

      await checkCanEditTeam(account, req);

      if (args.role === MemberRoles.ADMIN) {
        if (await isLastAdmin(account, memberAccount)) {
          throw new Forbidden('There must be at least one admin for the account.');
        }

        await checkHostMinimumAdmins(account, memberAccount, req);
      }

      // Check 2FA
      await twoFactorAuthLib.enforceForAccount(req, account);

      // Remove member
      let members, invitations;
      if (args.isInvitation) {
        invitations = await models.MemberInvitation.destroy({
          where: { MemberCollectiveId: memberAccount.id, CollectiveId: account.id, role: args.role },
          // @ts-expect-error returning does not exist on destroy type, but works since this is really a bulk update to set deletedAt
          returning: true,
        });
      } else {
        members = await sequelize.transaction(async transaction => {
          [, members] = await models.Member.update(
            { deletedAt: new Date() },
            {
              where: { MemberCollectiveId: memberAccount.id, CollectiveId: account.id, role: args.role },
              transaction,
              returning: true,
            },
          );

          if (members.length > 0) {
            const users = await models.User.findAll({
              where: { CollectiveId: members.map(member => member.MemberCollectiveId) },
              attributes: ['id'],
              transaction,
            });

            if (users.length > 0) {
              await models.PersonalToken.destroy({
                where: { UserId: users.map(user => user.id), CollectiveId: account.id },
                transaction,
              });
            }
          }

          return members;
        });
      }
      if ([MemberRoles.ACCOUNTANT, MemberRoles.ADMIN, MemberRoles.MEMBER].includes(args.role)) {
        await models.Activity.create({
          type: ActivityTypes.COLLECTIVE_CORE_MEMBER_REMOVED,
          CollectiveId: account.id,
          FromCollectiveId: memberAccount.id,
          HostCollectiveId: account.approvedAt ? account.HostCollectiveId : null,
          UserId: req.remoteUser.id,
          UserTokenId: req.userToken?.id,
          data: {
            notify: false,
            memberCollective: memberAccount.activity,
            collective: account.activity,
            user: req.remoteUser.info,
            member: members?.[0]?.info,
            invitation: invitations?.[0] && pick(invitations[0], ['id', 'role', 'description', 'since']),
          },
        });
      }

      // purge cache
      purgeCacheForCollective(account.slug);
      purgeCacheForCollective(memberAccount.slug);

      return true;
    },
  },
};

export default memberMutations;
