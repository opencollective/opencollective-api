import { GraphQLBoolean, GraphQLString } from 'graphql';

import { assertCanSeeAccount } from '../../lib/private-accounts';
import models from '../../models';
import { NotFound } from '../errors';

import { CollectiveInterfaceType } from './CollectiveInterface';
import { UserType } from './types';

const queries = {
  // Still used by the collective page
  Collective: {
    type: CollectiveInterfaceType,
    deprecationReason: '2025-07-10: Please use GraphQL V2',
    args: {
      slug: { type: GraphQLString },
      throwIfMissing: {
        type: GraphQLBoolean,
        defaultValue: true,
        description: 'If false, will return null instead of an error if collective is not found',
      },
    },
    async resolve(_, args, req) {
      if (!args.slug) {
        return new Error('Please provide a slug');
      }
      const collective = await models.Collective.findBySlug(args.slug.toLowerCase(), null, args.throwIfMissing);
      if (!collective && args.throwIfMissing) {
        throw new NotFound('Collective not found');
      }
      if (collective) {
        await assertCanSeeAccount(req, collective);
      }
      return collective;
    },
  },

  // The user menu & main LoggedInUser query in the frontend is still based on this
  LoggedInUser: {
    type: UserType,
    deprecationReason: '2025-07-10: Please use GraphQL V2',
    resolve(_, args, req) {
      return req.remoteUser;
    },
  },
};

export default queries;
