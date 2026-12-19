import type { Request } from 'express';
import { GraphQLBoolean, GraphQLFieldConfig, GraphQLFieldResolver, GraphQLNonNull } from 'graphql';
import { pick, set } from 'lodash';

import { CollectiveType, PROJECTS_ALLOWED_ACCOUNT_TYPES } from '../../../constants/collectives';
import FEATURE from '../../../constants/feature';
import roles from '../../../constants/roles';
import { canUseSlug } from '../../../lib/collectivelib';
import { assertCanApplyToHost } from '../../../lib/moderation/blocked-accounts';
import { canSeePrivateAccount } from '../../../lib/private-accounts';
import models, { sequelize } from '../../../models';
import { checkRemoteUserCanUseAccount } from '../../common/scope-check';
import { BadRequest, Forbidden, NotFound, Unauthorized, ValidationFailed } from '../../errors';
import { handleCollectiveImageUploadFromArgs } from '../input/AccountCreateInputImageFields';
import { fetchAccountWithReference, GraphQLAccountReferenceInput } from '../input/AccountReferenceInput';
import { GraphQLProjectCreateInput } from '../input/ProjectCreateInput';
import { GraphQLProject } from '../object/Project';

const DEFAULT_PROJECT_SETTINGS = {
  collectivePage: {
    sections: [
      {
        name: 'BUDGET',
        type: 'CATEGORY',
        isEnabled: true,
        sections: [{ name: 'budget', type: 'SECTION', isEnabled: true, restrictedTo: null }],
      },
      {
        name: 'ABOUT',
        type: 'CATEGORY',
        isEnabled: true,
        sections: [{ type: 'SECTION', name: 'about', isEnabled: true, restrictedTo: null }],
      },
    ],
  },
};

async function createProject(_: void, args: Parameters<GraphQLFieldResolver<void, Request>>[1], req: Request) {
  checkRemoteUserCanUseAccount(req);

  const parent = await fetchAccountWithReference(args.parent);
  if (!parent) {
    throw new NotFound('Parent not found');
  } else if (!(await canSeePrivateAccount(req, parent))) {
    throw new Unauthorized('You are not authorized to create a project under this parent account');
  } else if (!req.remoteUser.hasRole([roles.ADMIN], parent.id)) {
    throw new Forbidden(`You must be logged in as an admin of the ${parent.slug} collective to create a Project`);
  } else if (!(PROJECTS_ALLOWED_ACCOUNT_TYPES as readonly CollectiveType[]).includes(parent.type)) {
    throw new BadRequest('This account can not be used to create a project');
  } else if (parent.isFrozen()) {
    throw new Forbidden('This account is frozen and cannot create new projects at this time.');
  }

  await assertCanApplyToHost(parent.HostCollectiveId, { user: req.remoteUser, accounts: [parent], adminsOf: parent });

  const projectData: Parameters<typeof models.Collective.build>[0] = {
    type: CollectiveType.PROJECT,
    slug: args.project.slug.toLowerCase(),
    ...pick(args.project, ['name', 'description', 'tags']),
    ...pick(parent, ['currency', 'isActive', 'platformFeePercent', 'hostFeePercent', 'data.useCustomHostFee']),
    approvedAt: parent.isActive ? new Date() : null,
    ParentCollectiveId: parent.id,
    CreatedByUserId: req.remoteUser.id,
    isPrivate: parent.isPrivate,
    settings: { ...DEFAULT_PROJECT_SETTINGS, ...args.project.settings },
    data: {
      ...pick(parent.data, 'allowedTierTypes'),
    },
  };

  if (args.disableContributions) {
    set(projectData.data, `features.${FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS}`, false);
  }

  if (args.disableExpenses) {
    set(projectData.data, `features.${FEATURE.RECEIVE_EXPENSES}`, false);
  }

  if (!canUseSlug(projectData.slug, req.remoteUser)) {
    throw new ValidationFailed(`The slug '${projectData.slug}' is not allowed.`, 'SLUG_NOT_ALLOWED');
  }
  const checkSlug = await models.Collective.findOne({ where: { slug: projectData.slug } });
  if (checkSlug) {
    throw new Error(`The slug '${projectData.slug}' is already taken. Please use another slug for your Project.`);
  }

  const project = await sequelize.transaction(async dbTransaction => {
    const project = await models.Collective.create(projectData, { transaction: dbTransaction });
    if (args.project.socialLinks) {
      await project.updateSocialLinks(args.project.socialLinks, dbTransaction);
    }

    // Attach images
    const { avatar, banner } = await handleCollectiveImageUploadFromArgs(req.remoteUser, args.project);
    if (avatar || banner) {
      await project.update({ image: avatar?.url, backgroundImage: banner?.url }, { transaction: dbTransaction });
    }

    return project;
  });

  if (parent.HostCollectiveId) {
    const host = await req.loaders.Collective.byId.load(parent.HostCollectiveId);
    if (host) {
      await project.addHost(host, req.remoteUser);

      // Inherit fees from parent collective after setting its host
      await project.update({
        hostFeePercent: parent.hostFeePercent,
        data: { ...project.data, useCustomHostFee: Boolean(parent.data?.useCustomHostFee) },
      });
    }
  }

  project.generateCollectiveCreatedActivity(req.remoteUser, req.userToken);
  return project;
}

const createProjectMutation: GraphQLFieldConfig<void, Request> = {
  type: GraphQLProject,
  description: 'Create a Project. Scope: "account".',
  args: {
    project: {
      description: 'Information about the Project to create (name, slug, description, tags, settings)',
      type: new GraphQLNonNull(GraphQLProjectCreateInput),
    },
    parent: {
      description: 'Reference to the parent Account creating the Project.',
      type: GraphQLAccountReferenceInput,
    },
    disableContributions: {
      description: 'Set to true to disable contributions to this project. Host admins will still be able to add funds.',
      type: new GraphQLNonNull(GraphQLBoolean),
      defaultValue: false,
    },
    disableExpenses: {
      description: 'Set to true to disable expenses for this project.',
      type: new GraphQLNonNull(GraphQLBoolean),
      defaultValue: false,
    },
  },
  // eslint-disable-next-line graphql-mutations/require-scope-check -- scope check is performed inside createProject
  resolve: (_, args, req) => {
    return createProject(_, args, req);
  },
};

export default createProjectMutation;
