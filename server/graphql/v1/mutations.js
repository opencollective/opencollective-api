import { GraphQLNonNull } from 'graphql';

import { checkRemoteUserCanUseAccount } from '../common/scope-check';

import { editCollective } from './mutations/collectives';
import { CollectiveInterfaceType } from './CollectiveInterface';
import { CollectiveInputType } from './inputTypes';

const mutations = {
  editCollective: {
    type: CollectiveInterfaceType,
    args: {
      collective: { type: new GraphQLNonNull(CollectiveInputType) },
    },
    resolve(_, args, req) {
      checkRemoteUserCanUseAccount(req, {
        signedOutMessage: 'You need to be logged in to edit a collective',
      });
      return editCollective(_, args, req);
    },
  },
};

export default mutations;
