import type express from 'express';
import { GraphQLBoolean, GraphQLID, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';

import { canSeePrivateAccount } from '../../../lib/private-accounts';
import type FiscalHostBlockedAccount from '../../../models/FiscalHostBlockedAccount';
import { getIdEncodeResolver, IDENTIFIER_TYPES } from '../identifiers';
import { GraphQLAccount } from '../interface/Account';

import { GraphQLIndividual } from './Individual';

export const GraphQLHostBlock = new GraphQLObjectType<FiscalHostBlockedAccount, express.Request>({
  name: 'HostBlock',
  description: 'A block set by a fiscal host that applies to an account. Only visible to admins of the host.',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLID),
      description:
        'Identifies this block. Pass it to `unblockAccountForHost` to make sure that it is this block that is lifted.',
      resolve: getIdEncodeResolver(IDENTIFIER_TYPES.HOST_BLOCK),
    },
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
      type: GraphQLAccount,
      description:
        'The account the host picked. This is the one to unblock. Null if it is a private account that the user cannot see.',
      async resolve(block, _, req) {
        const account = await req.loaders.Collective.byId.load(block.SourceCollectiveId);
        return account && (await canSeePrivateAccount(req, account)) ? account : null;
      },
    },
  }),
});
