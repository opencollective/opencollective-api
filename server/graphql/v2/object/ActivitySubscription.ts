import type express from 'express';
import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';

import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { canSeePrivateAccount } from '../../../lib/private-accounts';
import Collective from '../../../models/Collective';
import { GraphQLActivityChannel } from '../enum/ActivityChannel';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';
import { GraphQLAccount } from '../interface/Account';

import { GraphQLIndividual } from './Individual';

export const GraphQLActivitySubscription = new GraphQLObjectType({
  name: 'ActivitySubscription',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'Unique identifier for this notification setting',
      resolve(notification) {
        if (isEntityMigratedToPublicId(EntityShortIdPrefix.Notification, notification.createdAt)) {
          return notification.publicId;
        } else {
          return idEncode(notification.id, IDENTIFIER_TYPES.NOTIFICATION);
        }
      },
    },
    publicId: {
      type: new GraphQLNonNull(GraphQLString),
      description: `The resource public id (ie: ${EntityShortIdPrefix.Notification}_xxxxxxxx)`,
    },
    channel: {
      type: new GraphQLNonNull(GraphQLActivityChannel),
      description: 'The channel this setting is notifying through',
    },
    type: {
      // We use String here to cover all legacy and third-party Notifications we have
      type: new GraphQLNonNull(GraphQLString),
      description: 'The type of Activity this setting is notifying about',
    },
    active: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: 'Wheter this notification setting is active or not',
    },
    createdAt: {
      type: new GraphQLNonNull(GraphQLDateTime),
    },
    webhookUrl: {
      type: GraphQLString,
      description: 'If channel supports, this is the webhook URL we submit the notification to',
    },
    account: {
      type: GraphQLAccount,
      description: 'The account which this notification setting is applied to',
      async resolve(notification, args, req) {
        const account = await req.loaders.Collective.byId.load(notification.CollectiveId);
        return (await canSeePrivateAccount(req, account)) ? account : null;
      },
    },
    individual: {
      type: new GraphQLNonNull(GraphQLIndividual),
      description: 'The user who defined the setting',
      resolve: async (notification, _, req: express.Request): Promise<Collective | undefined> => {
        if (notification.UserId) {
          const collective = await req.loaders.Collective.byUserId.load(notification.UserId);
          if (!collective?.isIncognito) {
            return collective;
          }
        }
      },
    },
  }),
});
