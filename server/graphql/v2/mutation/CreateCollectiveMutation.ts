import config from 'config';
import type express from 'express';
import {
  GraphQLBoolean,
  GraphQLFieldConfig,
  GraphQLFieldResolver,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
} from 'graphql';
import { GraphQLJSON } from 'graphql-scalars';
import { get, pick } from 'lodash';
import assert from 'node:assert';

import POLICIES from '../../../constants/policies';
import roles from '../../../constants/roles';
import { purgeCacheForCollective } from '../../../lib/cache';
import { canUseSlug, defaultHostCollective } from '../../../lib/collectivelib';
import * as github from '../../../lib/github';
import { assertCanApplyToHost } from '../../../lib/moderation/blocked-accounts';
import { OSCValidator } from '../../../lib/osc-validator';
import { isBlockedForUnpaidPlatformBilling } from '../../../lib/platform-subscriptions';
import { getPolicy } from '../../../lib/policies';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import RateLimit, { ONE_HOUR_IN_SECONDS } from '../../../lib/rate-limit';
import { sanitizeHostApplicationData, sanitizeHostApplicationMessage, stripHTML } from '../../../lib/sanitize-html';
import models, { Collective, sequelize } from '../../../models';
import { MEMBER_INVITATION_SUPPORTED_ROLES } from '../../../models/MemberInvitation';
import { fetchInvitedAdminAccounts, processInviteMembersInput } from '../../common/members';
import { checkRemoteUserCanUseAccount } from '../../common/scope-check';
import { Forbidden, RateLimitExceeded, ValidationFailed } from '../../errors';
import { handleCollectiveImageUploadFromArgs } from '../input/AccountCreateInputImageFields';
import { fetchAccountWithReference, GraphQLAccountReferenceInput } from '../input/AccountReferenceInput';
import { GraphQLCollectiveCreateInput } from '../input/CollectiveCreateInput';
import { GraphQLIndividualCreateInput } from '../input/IndividualCreateInput';
import { GraphQLInviteMemberInput } from '../input/InviteMemberInput';
import { GraphQLCollective } from '../object/Collective';

const DEFAULT_COLLECTIVE_SETTINGS = {
  features: { conversations: true },
};

async function createCollective(
  _: void,
  args: Parameters<GraphQLFieldResolver<void, express.Request>>[1],
  req: express.Request,
) {
  // Ok for non-authenticated users, we only check scope
  checkRemoteUserCanUseAccount(req, { signedOutMessage: 'You need to be logged in to create a collective' });

  let shouldAutomaticallyApprove = false;
  const isProd = config.env === 'production';
  const { remoteUser, loaders } = req;

  let host: Collective | null | undefined, validatedRepositoryInfo;

  if (args.host) {
    host = await fetchAccountWithReference(args.host, { loaders, throwIfMissing: true });
    await assertCanSeeAccount(req, host);
    if (isBlockedForUnpaidPlatformBilling(host)) {
      throw new Forbidden('This action is currently unavailable for this host');
    }
  }

  const rateLimitKey = `collective_create_${remoteUser.id}`;
  const rateLimit = new RateLimit(rateLimitKey, 60, ONE_HOUR_IN_SECONDS, true);
  if (!(await rateLimit.registerCall())) {
    throw new RateLimitExceeded();
  }

  const isPrivate = host?.isPrivate ?? false;
  const collective: Collective = await sequelize.transaction(async transaction => {
    const slug = isPrivate ? await Collective.generatePrivateSlug({ transaction }) : args.collective.slug.toLowerCase();
    const collectiveData = {
      ...pick(args.collective, ['name', 'description', 'tags', 'githubHandle', 'repositoryUrl']),
      slug,
      isActive: false,
      CreatedByUserId: remoteUser.id,
      settings: { ...DEFAULT_COLLECTIVE_SETTINGS, ...args.collective.settings },
      isPrivate,
    };

    if (!canUseSlug(collectiveData.slug, remoteUser)) {
      throw new ValidationFailed(`The slug '${collectiveData.slug}' is not allowed.`, 'SLUG_NOT_ALLOWED');
    }
    const collectiveWithSlug = await models.Collective.findOne({ where: { slug: collectiveData.slug }, transaction });

    if (collectiveWithSlug) {
      throw new ValidationFailed('An account already exists for this URL, please choose another one.', null, {
        extraInfo: { slugExists: true },
      });
    }

    // Throw validation error if you have not invited enough admins
    const minAdminsPolicy = await getPolicy(host!, POLICIES.COLLECTIVE_MINIMUM_ADMINS);
    const requiredAdmins = minAdminsPolicy?.numberOfAdmins || 0;
    const adminsIncludingInvitedCount = (args.inviteMembers?.length || 0) + 1;
    if (requiredAdmins > adminsIncludingInvitedCount) {
      throw new ValidationFailed(`This host policy requires at least ${requiredAdmins} admins for this account.`);
    }

    // Trigger Github validation when repository is on github.com
    const repositoryUrl = args.applicationData?.repositoryUrl || args.collective.repositoryUrl;
    if (args.applicationData?.useGithubValidation) {
      assert(!isPrivate, new ValidationFailed('Cannot create a private collective with Github validation'));
      const githubHandle = github.getGithubHandleFromUrl(repositoryUrl) || args.collective.githubHandle;
      if (!githubHandle) {
        throw new ValidationFailed('A GitHub repository or organization URL is required');
      }
      host = await defaultHostCollective('opensource');

      try {
        // For e2e testing, we enable testuser+(admin|member|host)@opencollective.com to create collective without github validation
        const bypassGithubValidation = !isProd && remoteUser.email.match(/.*test.*@opencollective.com$/);

        if (!bypassGithubValidation) {
          const githubAccount = await models.ConnectedAccount.findOne({
            where: { CollectiveId: remoteUser.CollectiveId, service: 'github' },
            transaction,
          });
          if (githubAccount) {
            // In e2e/CI environment, checkGithubAdmin will be stubbed
            await github.checkGithubAdmin(githubHandle, githubAccount.token);

            if (githubHandle.includes('/')) {
              validatedRepositoryInfo = OSCValidator(await github.getValidatorInfo(githubHandle, githubAccount.token));
            }
          }
        }
        shouldAutomaticallyApprove = bypassGithubValidation as unknown as boolean;
      } catch (error) {
        throw new ValidationFailed((error as Error).message);
      }

      if (githubHandle.includes('/')) {
        collectiveData.settings.githubRepo = githubHandle;
      } else {
        collectiveData.settings.githubOrg = githubHandle;
      }

      collectiveData.tags = collectiveData.tags || [];
      if (!collectiveData.tags.includes('open source')) {
        collectiveData.tags.push('open source');
      }
    } else if (args.host) {
      if (!host) {
        throw new ValidationFailed('Host Not Found');
      }
      if (!host.hasMoneyManagement) {
        throw new ValidationFailed('Host account is not activated as Host.');
      }
    }

    // Checked here as Github validation changes the host
    await assertCanApplyToHost(host?.id, {
      user: remoteUser,
      accounts: await fetchInvitedAdminAccounts(args.inviteMembers),
    });

    let collective;
    try {
      collective = await models.Collective.create(collectiveData, { transaction });
    } catch (error) {
      if ((error as Error).name === 'SequelizeUniqueConstraintError') {
        throw new ValidationFailed('An account already exists for this URL, please choose another one.', null, {
          extraInfo: { slugExists: true },
        });
      } else {
        throw error;
      }
    }

    // Add authenticated user as an admin
    if (!args.skipDefaultAdmin) {
      await collective.addUserWithRole(remoteUser, roles.ADMIN, { CreatedByUserId: remoteUser.id }, {}, transaction);
    }

    // Note: member invitations (args.inviteMembers) are processed after the transaction
    // commits (see below) so that downstream notification dispatch can find the newly
    // created collective and invitee records.

    // Add location
    if (args.collective.location) {
      await collective.setLocation(args.collective.location, transaction);
    }

    const { avatar, banner } = await handleCollectiveImageUploadFromArgs(req.remoteUser, args.collective);
    if (avatar || banner) {
      await collective.update(
        { image: avatar?.url ?? collective.image, backgroundImage: banner?.url ?? collective.backgroundImage },
        { transaction, hooks: false },
      );
    }

    return collective;
  });
  // We're out of the main SQL transaction now

  // Process member invitations outside the transaction so that the activity dispatcher
  // (which loads accounts/users in its own connection to send emails) can see the
  // newly-created collective and invitee records.
  if (args.inviteMembers && args.inviteMembers.length) {
    const privateNote = args.privateNote ? stripHTML(args.privateNote).trim() : null;
    await processInviteMembersInput(collective, args.inviteMembers, {
      skipDefaultAdmin: args.skipDefaultAdmin,
      supportedRoles: MEMBER_INVITATION_SUPPORTED_ROLES,
      user: remoteUser,
      privateNote,
      isPrivate,
    });
  }

  // Automated approval if the creator is Github Sponsors
  if (req.remoteUser) {
    const remoteUserCollective = await req.loaders.Collective.byId.load(req.remoteUser.CollectiveId);
    if (remoteUserCollective.slug === 'github-sponsors') {
      shouldAutomaticallyApprove = true;
    }
  }

  // In test/dev environments, we can skip the approval process
  if (args.skipApprovalTestOnly && !isProd) {
    shouldAutomaticallyApprove = true;
  }

  // Add the host if any
  if (host) {
    await collective.addHost(host, remoteUser, {
      shouldAutomaticallyApprove,
      message: sanitizeHostApplicationMessage(args.message),
      applicationData: sanitizeHostApplicationData({ ...args.applicationData, validatedRepositoryInfo }),
    });
    purgeCacheForCollective(host.slug);
  }

  const remoteUserCollective = await loaders.Collective.byId.load(remoteUser.CollectiveId);
  collective.generateCollectiveCreatedActivity(remoteUser, req.userToken, {
    host: get(host, 'info'),
    hostPending: collective.approvedAt ? false : true,
    accountType: collective.type === 'FUND' ? 'fund' : 'collective',
    user: {
      email: remoteUser.email,
      collective: remoteUserCollective.info,
    },
    // Will send an email to the authenticated user OR newly created user
    // - tell them that their collective was successfully created
    // - tell them which fiscal host they picked, if any
    // - tell them the status of their host application
    notify: !args.skipDefaultAdmin,
  });

  return collective;
}

const createCollectiveMutation: GraphQLFieldConfig<void, express.Request> = {
  type: GraphQLCollective,
  description: 'Create a Collective. Scope: "account".',
  args: {
    collective: {
      description: 'Information about the collective to create (name, slug, description, tags, ...)',
      type: new GraphQLNonNull(GraphQLCollectiveCreateInput),
    },
    host: {
      description: 'Reference to the host to apply on creation.',
      type: GraphQLAccountReferenceInput,
    },
    user: {
      description: 'User information to create along with the collective',
      type: GraphQLIndividualCreateInput,
    },
    message: {
      type: GraphQLString,
      description: 'A message to attach for the host to review the application',
    },
    applicationData: {
      type: GraphQLJSON,
      description: 'Further information about collective applying to host',
    },
    skipDefaultAdmin: {
      description: 'Create a Collective without a default admin (authenticated user or user)',
      type: GraphQLBoolean,
      defaultValue: false,
    },
    inviteMembers: {
      type: new GraphQLList(GraphQLInviteMemberInput),
      description: 'List of members to invite on Collective creation.',
    },
    privateNote: {
      type: GraphQLString,
      description: 'Optional private note included in the invitation email sent to invited members.',
    },
    skipApprovalTestOnly: {
      description: 'Marks the collective as approved directly. Only available in test/CI environments.',
      type: GraphQLBoolean,
      defaultValue: false,
    },
  },
  // eslint-disable-next-line graphql-mutations/require-scope-check -- scope check is performed inside createCollective
  resolve: (_, args, req) => {
    return createCollective(_, args, req);
  },
};

export default createCollectiveMutation;
