import { GraphQLBoolean, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime, GraphQLJSON } from 'graphql-scalars';
import { FindAndCountOptions, InferAttributes, Order } from 'sequelize';

import { CollectiveType } from '../../../constants/collectives';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { canSeePrivateAccount } from '../../../lib/private-accounts';
import models, { type Comment } from '../../../models';
import { canSeeUpdate, hasUpdatesScopeForNonPublicUpdate } from '../../common/update';
import { CostTier } from '../../cost/extensions';
import { CommentCollection } from '../collection/CommentCollection';
import { GraphQLUpdateAudienceType } from '../enum';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';
import { GraphQLAccount } from '../interface/Account';

import { GraphQLUpdateAudienceStats } from './UpdateAudienceStats';

const GraphQLUpdate: GraphQLObjectType = new GraphQLObjectType({
  name: 'Update',
  description: 'This represents an Update',
  fields: () => {
    return {
      id: {
        type: new GraphQLNonNull(GraphQLString),
        resolve: update => {
          if (isEntityMigratedToPublicId(EntityShortIdPrefix.Update, update.createdAt)) {
            return update.publicId;
          } else {
            return idEncode(update.id, IDENTIFIER_TYPES.UPDATE);
          }
        },
      },
      publicId: {
        type: new GraphQLNonNull(GraphQLString),
        description: `The resource public id (ie: ${models.Update.nanoIdPrefix}_xxxxxxxx)`,
      },
      legacyId: {
        type: GraphQLInt,
        deprecationReason: '2026-02-25: use publicId',
        resolve(update) {
          return update.id;
        },
      },
      slug: { type: new GraphQLNonNull(GraphQLString) },
      userCanSeeUpdate: {
        description: 'Indicates whether or not the user is allowed to see the content of this update',
        type: new GraphQLNonNull(GraphQLBoolean),
        resolve(update, _, req) {
          return canSeeUpdate(req, update);
        },
      },
      userCanPublishUpdate: {
        description: 'Indicates whether or not the user is allowed to publish this update',
        type: new GraphQLNonNull(GraphQLBoolean),
        async resolve(update, _, req) {
          if (!req.remoteUser || update.publishedAt) {
            return false;
          } else {
            update.collective = update.collective || (await req.loaders.Collective.byId.load(update.CollectiveId));
            return Boolean(req.remoteUser.isAdminOfCollective(update.collective));
          }
        },
      },
      isPrivate: { type: new GraphQLNonNull(GraphQLBoolean) },
      isChangelog: { type: new GraphQLNonNull(GraphQLBoolean) },
      title: { type: new GraphQLNonNull(GraphQLString) },
      createdAt: { type: new GraphQLNonNull(GraphQLDateTime) },
      updatedAt: { type: new GraphQLNonNull(GraphQLDateTime) },
      publishedAt: { type: GraphQLDateTime },
      notificationAudience: { type: GraphQLUpdateAudienceType },
      audienceStats: {
        // Counts the members of the account, or of all its hosted accounts for a host. Free for `NO_ONE`.
        extensions: { cost: { weight: args => (args.audience === 'NO_ONE' ? CostTier.Default : CostTier.Report) } },
        type: GraphQLUpdateAudienceStats,
        description: `Some stats about the target audience. Will be null if the update is already published or if you don't have enough permissions so see this information. Not backed by a loader, avoid using this field in lists.`,
        args: {
          audience: {
            type: GraphQLUpdateAudienceType,
            description: 'To override the default notificationAudience',
          },
        },
        async resolve(update, args, req) {
          if (!req.remoteUser || update.publishedAt || !hasUpdatesScopeForNonPublicUpdate(req, update)) {
            return null;
          }

          update.collective = update.collective || (await req.loaders.Collective.byId.load(update.CollectiveId));

          if (
            !req.remoteUser.isAdminOfCollective(update.collective) &&
            !req.remoteUser.isCommunityManager(update.collective)
          ) {
            return null;
          }

          const audience = args.audience || update.notificationAudience || 'ALL';
          let membersStats: Record<string, number> = {};
          let hostedCollectivesCount = 0;

          if (audience === 'NO_ONE') {
            return {
              id: `${update.id}-${audience}`,
              individuals: 0,
              organizations: 0,
              collectives: 0,
              coreContributors: 0,
              hosted: 0,
              total: 0,
            };
          }

          if (audience !== 'COLLECTIVE_ADMINS') {
            membersStats = await update.getAudienceMembersStats(audience);
          }

          if (update.collective.hasMoneyManagement && (audience === 'ALL' || audience === 'COLLECTIVE_ADMINS')) {
            hostedCollectivesCount = await update.collective.getHostedCollectivesCount();
          }

          return {
            id: `${update.id}-${audience}`,
            individuals: membersStats[CollectiveType.USER] || 0,
            organizations: membersStats[CollectiveType.ORGANIZATION] || 0,
            collectives: membersStats[CollectiveType.COLLECTIVE] || 0,
            coreContributors: membersStats['CORE_CONTRIBUTOR'] || 0,
            hosted: hostedCollectivesCount || 0,
            total: await update.countUsersToNotify(audience),
          };
        },
      },
      makePublicOn: { type: GraphQLDateTime },
      summary: {
        type: GraphQLString,
        async resolve(update, _, req) {
          if (!(await canSeeUpdate(req, update))) {
            return null;
          } else {
            return update.summary || '';
          }
        },
      },
      html: {
        type: GraphQLString,
        async resolve(update, _, req) {
          if (!(await canSeeUpdate(req, update))) {
            return null;
          } else {
            return update.html;
          }
        },
      },
      tags: { type: new GraphQLList(GraphQLString) },
      fromAccount: {
        type: GraphQLAccount,
        async resolve(update, args, req) {
          const fromAccount = await req.loaders.Collective.byId.load(update.FromCollectiveId);
          return (await canSeePrivateAccount(req, fromAccount)) ? fromAccount : null;
        },
      },
      account: {
        type: GraphQLAccount,
        async resolve(update, args, req) {
          const account = await req.loaders.Collective.byId.load(update.CollectiveId);
          return (await canSeePrivateAccount(req, account)) ? account : null;
        },
      },
      reactions: {
        type: GraphQLJSON,
        description: 'Returns a map of reactions counts for this update',
        async resolve(update, args, req) {
          return req.loaders.Update.reactionsByUpdateId.load(update.id);
        },
      },
      userReactions: {
        type: new GraphQLList(GraphQLString),
        description: 'Returns the list of reactions added to this update by logged in user',
        async resolve(update, args, req) {
          if (req.remoteUser) {
            return req.loaders.Update.remoteUserReactionsByUpdateId.load(update.id);
          }
        },
      },
      comments: {
        type: CommentCollection,
        description: "List the comments for this update. Not backed by a loader, don't use this in lists.",
        args: {
          limit: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 150 },
          offset: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 0 },
        },
        async resolve(update, args, req) {
          if (!(await canSeeUpdate(req, update))) {
            return null;
          }

          const where = { UpdateId: update.id };
          const order: Order = [['createdAt', 'ASC']];
          const query: FindAndCountOptions<InferAttributes<Comment>> = { where, order };

          if (args.limit) {
            query.limit = args.limit;
          }
          if (args.offset) {
            query.offset = args.offset;
          }

          const result = await models.Comment.findAndCountAll(query);
          return { nodes: result.rows, totalCount: result.count, limit: args.limit, offset: args.offset };
        },
      },
    };
  },
});

export default GraphQLUpdate;
