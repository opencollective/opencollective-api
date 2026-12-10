import type express from 'express';
import { GraphQLInterfaceType } from 'graphql';

import { CollectiveType } from '../../../constants/collectives';
import { getVisibleLinkedAccount } from '../../../lib/private-accounts';
import { Collective } from '../../../models';

import { GraphQLAccount } from './Account';

export const AccountWithParentFields = {
  parent: {
    description: 'The Account parenting this account',
    type: GraphQLAccount,
    async resolve(account: Collective, _: unknown, req: express.Request): Promise<Collective | null> {
      if (!account.ParentCollectiveId) {
        return null;
      } else {
        const parent = await req.loaders.Collective.byId.load(account.ParentCollectiveId);
        return getVisibleLinkedAccount(req, account, parent);
      }
    },
  },
};

export const GraphQLAccountWithParent = new GraphQLInterfaceType({
  name: 'AccountWithParent',
  description: 'An account that has a parent account',
  fields: () => AccountWithParentFields,
  resolveType: (collective: Collective) => {
    switch (collective.type) {
      case CollectiveType.PROJECT:
        return 'Project';
      case CollectiveType.EVENT:
        return 'Event';
      default:
        return null;
    }
  },
});
