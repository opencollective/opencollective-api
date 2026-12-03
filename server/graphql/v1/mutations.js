import { GraphQLInt, GraphQLList, GraphQLNonNull } from 'graphql';

import twoFactorAuthLib from '../../lib/two-factor-authentication';
import { checkCanEditTeam } from '../common/members';
import { checkRemoteUserCanUseAccount } from '../common/scope-check';
import { NotFound, Unauthorized } from '../errors';

import { createCollective, editCollective } from './mutations/collectives';
import { CollectiveInterfaceType } from './CollectiveInterface';
import { CollectiveInputType, MemberInputType } from './inputTypes';

const mutations = {
  createCollective: {
    type: CollectiveInterfaceType,
    args: {
      collective: { type: new GraphQLNonNull(CollectiveInputType) },
    },
    resolve(_, args, req) {
      checkRemoteUserCanUseAccount(req, {
        signedOutMessage: 'You need to be logged in to create a collective',
      });
      return createCollective(_, args, req);
    },
  },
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
  editCoreContributors: {
    type: CollectiveInterfaceType,
    description: 'Updates all the core contributors (role = ADMIN or MEMBER) for this collective.',
    deprecationReason: '2021-07-02: Please use inviteMember, editMember or removeMember mutations from GraphQLV2',
    args: {
      collectiveId: { type: new GraphQLNonNull(GraphQLInt) },
      members: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(MemberInputType))) },
    },
    async resolve(_, args, req) {
      checkRemoteUserCanUseAccount(req);
      const collective = await req.loaders.Collective.byId.load(args.collectiveId);
      if (!collective) {
        throw new NotFound();
      } else if (!req.remoteUser || !req.remoteUser.isAdminOfCollective(collective)) {
        throw new Unauthorized();
      } else {
        await checkCanEditTeam(collective, req);
        await twoFactorAuthLib.enforceForAccount(req, collective, { onlyAskOnLogin: true });

        await collective.editMembers(args.members, {
          CreatedByUserId: req.remoteUser.id,
          remoteUserCollectiveId: req.remoteUser.CollectiveId,
        });
        return collective;
      }
    },
  },
};

export default mutations;
