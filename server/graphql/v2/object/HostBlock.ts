import type express from 'express';
import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';

import type FiscalHostBlockedAccount from '../../../models/FiscalHostBlockedAccount';
import { GraphQLAccount } from '../interface/Account';

import { GraphQLIndividual } from './Individual';

export const GraphQLHostBlock = new GraphQLObjectType<FiscalHostBlockedAccount, express.Request>({
  name: 'HostBlock',
  description: 'A block set by a fiscal host that applies to an account. Only visible to admins of the host.',
  fields: () => ({
    reason: { type: new GraphQLNonNull(GraphQLString) },
    createdAt: { type: new GraphQLNonNull(GraphQLDateTime) },
    createdBy: {
      type: GraphQLIndividual,
      description: 'The host admin who set the block',
      async resolve(block, _, req) {
        if (!block.CreatedByUserId) {
          return null;
        }

        const user = await req.loaders.User.byId.load(block.CreatedByUserId);
        if (user?.CollectiveId) {
          return user.collective || (await req.loaders.Collective.byId.load(user.CollectiveId));
        }
      },
    },
    isSource: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: 'Whether the host picked the account this block is on, rather than a related one',
      resolve(block) {
        return block.CollectiveId === block.SourceCollectiveId;
      },
    },
    sourceAccount: {
      type: new GraphQLNonNull(GraphQLAccount),
      description: 'The account the host picked. This is the one to unblock.',
      resolve(block, _, req) {
        return req.loaders.Collective.byId.load(block.SourceCollectiveId);
      },
    },
  }),
});
