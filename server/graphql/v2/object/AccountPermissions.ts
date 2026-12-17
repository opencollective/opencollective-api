import express from 'express';
import { GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';

import FEATURE from '../../../constants/feature';
import { hasFeature } from '../../../lib/allowed-features';
import { isCollectiveDeletable } from '../../../lib/collectivelib';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { canUseFeature } from '../../../lib/user-permissions';
import { Collective } from '../../../models';
import { checkScope } from '../../common/scope-check';
import { CostTier } from '../../cost/extensions';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';

import { GraphQLPermission, PermissionFields } from './Permission';

const GraphQLAccountPermissions = new GraphQLObjectType({
  name: 'AccountPermissions',
  description: 'Fields for the user permissions on an account',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLString),
      resolve(collective: Collective) {
        if (isEntityMigratedToPublicId(EntityShortIdPrefix.Collective, collective.createdAt)) {
          return collective.publicId;
        } else {
          return idEncode(collective.id, IDENTIFIER_TYPES.ACCOUNT);
        }
      },
    },
    publicId: {
      type: new GraphQLNonNull(GraphQLString),
      description: `The resource public id (ie: ${EntityShortIdPrefix.Collective}_xxxxxxxx)`,
    },
    addFunds: {
      type: new GraphQLNonNull(GraphQLPermission),
      description: 'Whether the current user can add funds to this account',
      resolve(collective, _, req: express.Request): PermissionFields {
        return { allowed: (checkScope(req, 'host') && req.remoteUser?.isAdmin(collective.HostCollectiveId)) || false };
      },
    },
    contact: {
      type: new GraphQLNonNull(GraphQLPermission),
      description: 'Whether the current user can contact this account',
      resolve(collective, _, req: express.Request): PermissionFields {
        if (!canUseFeature(req.remoteUser, FEATURE.CONTACT_COLLECTIVE)) {
          return { allowed: false, reason: 'You are not authorized to contact other accounts' };
        } else {
          return { allowed: hasFeature(collective, FEATURE.CONTACT_FORM, { loaders: req.loaders }) };
        }
      },
    },
    canDownloadPaymentReceipts: {
      type: new GraphQLNonNull(GraphQLPermission),
      description: "Whether the current user can download this account's payment receipts",
      resolve(collective, _, req: express.Request): PermissionFields {
        return {
          allowed: Boolean(
            checkScope(req, 'transactions') &&
            req.remoteUser?.hasRoleInCollectiveOrHost(['ADMIN', 'ACCOUNTANT'], collective),
          ),
        };
      },
    },
    delete: {
      type: new GraphQLNonNull(GraphQLPermission),
      description: 'Whether the current user can delete this account (same rule as the `deleteAccount` mutation)',
      extensions: { cost: { weight: CostTier.Query } },
      async resolve(collective, _, req: express.Request): Promise<PermissionFields> {
        if (!checkScope(req, 'account') || !req.remoteUser?.isAdminOfCollective(collective)) {
          return { allowed: false };
        }
        return { allowed: await isCollectiveDeletable(collective) };
      },
    },
  }),
});

export default GraphQLAccountPermissions;
