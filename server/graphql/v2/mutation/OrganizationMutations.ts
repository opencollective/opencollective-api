import assert from 'assert';

import config from 'config';
import type express from 'express';
import { GraphQLBoolean, GraphQLFieldConfigMap, GraphQLList, GraphQLNonNull, GraphQLString } from 'graphql';
import { pick } from 'lodash';

import activities from '../../../constants/activities';
import { CollectiveType } from '../../../constants/collectives';
import roles from '../../../constants/roles';
import { checkCaptcha } from '../../../lib/check-captcha';
import { canUseSlug } from '../../../lib/collectivelib';
import { isUniqueConstraintError } from '../../../lib/data';
import RateLimit, { ONE_HOUR_IN_SECONDS } from '../../../lib/rate-limit';
import twoFactorAuthLib from '../../../lib/two-factor-authentication';
import models, { Collective, sequelize } from '../../../models';
import { MEMBER_INVITATION_SUPPORTED_ROLES } from '../../../models/MemberInvitation';
import { SocialLinkType } from '../../../models/SocialLink';
import { processInviteMembersInput } from '../../common/members';
import { checkRemoteUserCanRoot, checkRemoteUserCanUseAccount } from '../../common/scope-check';
import { RateLimitExceeded, Unauthorized, ValidationFailed } from '../../errors';
import { CaptchaInputType } from '../../v1/inputTypes';
import { handleCollectiveImageUploadFromArgs } from '../input/AccountCreateInputImageFields';
import { fetchAccountWithReference, GraphQLAccountReferenceInput } from '../input/AccountReferenceInput';
import { GraphQLIndividualCreateInput } from '../input/IndividualCreateInput';
import { GraphQLInviteMemberInput } from '../input/InviteMemberInput';
import { GraphQLOrganizationCreateInput } from '../input/OrganizationCreateInput';
import { GraphQLCollective } from '../object/Collective';
import { GraphQLOrganization } from '../object/Organization';

const DEFAULT_ORGANIZATION_SETTINGS = {
  features: { conversations: true },
};

const { COLLECTIVE, ORGANIZATION } = CollectiveType;

export default {
  createOrganization: {
    type: GraphQLOrganization,
    description: 'Create an Organization. Scope: "account".',
    args: {
      organization: {
        description: 'Information about the organization to create (name, slug, description, website, ...)',
        type: new GraphQLNonNull(GraphQLOrganizationCreateInput),
      },
      inviteMembers: {
        type: new GraphQLList(GraphQLInviteMemberInput),
        description: 'List of members to invite on Organization creation.',
      },
      individual: {
        type: GraphQLIndividualCreateInput,
        description:
          'If creating organization as a new user, provide the user information (name, email, password, etc.).',
      },
      roleDescription: {
        type: GraphQLString,
        description: 'Description of the role of the user creating the organization.',
      },
      captcha: {
        type: CaptchaInputType,
      },
      hasMoneyManagement: {
        type: GraphQLBoolean,
        description:
          'If true, the organization will be created with Money Management activated, allowing the organization to receive contributions and pay for expenses. Defaults to false.',
        defaultValue: false,
      },
      hasHosting: {
        type: GraphQLBoolean,
        description:
          'If true, the organization will be created with Hosting activated, allowing the organization to host Collectives and Funds. Defaults to false.',
        defaultValue: false,
      },
    },
    resolve: async (_, args, req: express.Request) => {
      checkRemoteUserCanUseAccount(req);
      const user = req.remoteUser;
      if (!user) {
        throw new Unauthorized('You need to be logged in to create an organization');
      }

      if (args.inviteMembers) {
        assert(args.inviteMembers.length <= 5, new ValidationFailed('You can only invite up to 5 members'));
      }

      const organizationData = {
        type: ORGANIZATION,
        slug: args.organization.slug.toLowerCase(),
        ...pick(args.organization, ['name', 'legalName', 'description', 'countryISO']),
        isActive: false,
        CreatedByUserId: user.id,
        settings: { ...DEFAULT_ORGANIZATION_SETTINGS, ...args.organization.settings },
      };

      if (!canUseSlug(organizationData.slug, user)) {
        throw new ValidationFailed(`The slug '${organizationData.slug}' is not allowed.`, 'SLUG_NOT_ALLOWED');
      }

      const slugTakenMessage = `The slug ${organizationData.slug} is already taken. Please use another slug for your organization.`;

      // Slugs are unique across all accounts, including deleted ones
      const collectiveWithSlug = await models.Collective.findOne({
        where: { slug: organizationData.slug },
        paranoid: false,
      });
      if (collectiveWithSlug) {
        throw new ValidationFailed(slugTakenMessage, 'SLUG_USED');
      }

      const rateLimitKey = `user_create_${user.id}`;
      const rateLimit = new RateLimit(rateLimitKey, config.limits.userSignUpPerHour, ONE_HOUR_IN_SECONDS, true);
      if (!(await rateLimit.registerCall())) {
        throw new RateLimitExceeded();
      }

      // Only the signup flow sends a captcha. The caller is always logged in and rate limited above, so a
      // request without one (e.g. creating a payee organization while submitting an expense) is legitimate.
      if (args.captcha) {
        await checkCaptcha(args.captcha, req.ip as string);
      }

      // Validate now to avoid uploading images if the collective is invalid
      const organization = models.Collective.build(organizationData);
      await organization.validate();

      // Attach images
      const { avatar, banner } = await handleCollectiveImageUploadFromArgs(user, args.organization);
      organization.image = avatar?.url ?? organization.image;
      organization.backgroundImage = banner?.url ?? organization.backgroundImage;

      // Save all to database
      await sequelize.transaction(async transaction => {
        try {
          await organization.save({ transaction });
        } catch (e) {
          // Another account may have taken the slug since we checked
          if (isUniqueConstraintError(e, 'slug')) {
            throw new ValidationFailed(slugTakenMessage, 'SLUG_USED');
          }
          throw e;
        }

        if (args.organization.website) {
          await organization.updateSocialLinks(
            [{ type: SocialLinkType.WEBSITE, url: args.organization.website }],
            transaction,
          );
        }
        if (args.organization.location) {
          const location = args.organization.location;
          await organization.setLocation(
            { ...location, country: location.country || args.organization.countryISO || null },
            transaction,
          );
        }
        if (args.organization.currency) {
          await organization.setCurrency(args.organization.currency, { transaction });
        }
        if (args.hasMoneyManagement || args.hasHosting) {
          await organization.activateMoneyManagement({ remoteUser: user, transaction });
          if (args.hasHosting) {
            await organization.activateHosting({ remoteUser: user, transaction });
          }
        }

        await organization.addUserWithRole(
          user,
          roles.ADMIN,
          {
            CreatedByUserId: user.id,
            description: args.roleDescription,
          },
          undefined,
          transaction,
        );

        if (args.inviteMembers && args.inviteMembers.length) {
          await processInviteMembersInput(organization, args.inviteMembers, {
            supportedRoles: MEMBER_INVITATION_SUPPORTED_ROLES,
            user,
            transaction,
          });
        }
      });

      return organization;
    },
  },
  editOrganizationMoneyManagementAndHosting: {
    type: new GraphQLNonNull(GraphQLOrganization),
    description: 'Convert an account to an Organization. Scope: "account".',
    args: {
      organization: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Organization to edit money management capability.',
      },
      hasMoneyManagement: {
        type: GraphQLBoolean,
        description: 'Should the Organization have money management capabilities',
      },
      hasHosting: {
        type: GraphQLBoolean,
        description: 'Should the Organization have hosting capabilities',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<Collective> {
      checkRemoteUserCanUseAccount(req);

      const organization = await fetchAccountWithReference(args.organization, {
        loaders: req.loaders,
        throwIfMissing: true,
      });

      if (!req.remoteUser.isAdminOfCollective(organization)) {
        checkRemoteUserCanRoot(req, { rootOnlyMessage: 'You are authenticated but forbidden to perform this action' });
      }

      await twoFactorAuthLib.enforceForAccount(req, organization, { alwaysAskForToken: true });

      const shouldHaveHosting = args.hasHosting;
      const shouldHaveMoneyManagement = args.hasMoneyManagement;

      // Activate Money Management first, so Hosting can be properly activated
      await sequelize.transaction(async transaction => {
        if (shouldHaveMoneyManagement === true && !organization.hasMoneyManagement) {
          await organization.activateMoneyManagement({ remoteUser: req.remoteUser, transaction });
        }
        if (shouldHaveHosting === true && !organization.hasHosting && organization.hasMoneyManagement) {
          await organization.activateHosting({ remoteUser: req.remoteUser, transaction });
        }

        // Deactivate Hosting first, so Money Management can be properly deactivated
        if (shouldHaveHosting === false && organization.hasHosting) {
          await organization.deactivateHosting({ remoteUser: req.remoteUser, transaction });
        }
        if (shouldHaveMoneyManagement === false && organization.hasMoneyManagement) {
          await organization.deactivateMoneyManagement({ remoteUser: req.remoteUser, transaction });
        }
      });

      return organization;
    },
  },
  convertOrganizationToCollective: {
    type: new GraphQLNonNull(GraphQLCollective),
    description: 'Convert an Organization to a Collective. Scope: "account".',
    args: {
      organization: {
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
        description: 'Account to convert.',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<Collective> {
      checkRemoteUserCanUseAccount(req);

      const organization = await fetchAccountWithReference(args.organization, {
        loaders: req.loaders,
        throwIfMissing: true,
      });

      if (!req.remoteUser.isAdminOfCollective(organization)) {
        checkRemoteUserCanRoot(req, { rootOnlyMessage: 'You are authenticated but forbidden to perform this action' });
      }

      if (organization.type !== ORGANIZATION) {
        throw new Error('Mutation only available to ORGANIZATION.');
      } else if (organization.hasHosting) {
        throw new Error('Organization should not have Hosting activated.');
      } else if (organization.hasMoneyManagement) {
        throw new Error('Organization should not have Money Management activated.');
      } else if ((await organization.getBalance()) !== 0) {
        throw new Error('Organization should have a zero balance.');
      } else if (await organization.countOtherHostedAccounts()) {
        throw new Error('Organization should not host other accounts.');
      }

      await twoFactorAuthLib.enforceForAccount(req, organization, { alwaysAskForToken: true });

      // There's not need to update the plan here, as is has normally been updated when disabling money management
      const collective = await organization.update({ type: COLLECTIVE });

      await models.Activity.create({
        type: activities.ORGANIZATION_CONVERTED_TO_COLLECTIVE,
        UserId: req.remoteUser.id,
        UserTokenId: req.userToken?.id,
        CollectiveId: collective.id,
        FromCollectiveId: collective.id,
        data: {
          collective: collective.minimal,
        },
      });

      return collective;
    },
  },
} satisfies GraphQLFieldConfigMap<void, express.Request>;
