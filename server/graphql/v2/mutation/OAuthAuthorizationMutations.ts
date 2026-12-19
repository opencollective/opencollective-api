import type { Request } from 'express';
import { GraphQLFieldConfigMap, GraphQLNonNull } from 'graphql';

import { checkRemoteUserCanUseAccount, requireSessionToken } from '../../common/scope-check';
import { NotFound } from '../../errors';
import {
  fetchOAuthAuthorizationWithReference,
  GraphQLOAuthAuthorizationReferenceInput,
} from '../input/OAuthAuthorizationReferenceInput';
import { GraphQLOAuthAuthorization } from '../object/OAuthAuthorization';

const oAuthAuthorizationMutations: GraphQLFieldConfigMap<void, Request> = {
  revokeOAuthAuthorization: {
    type: new GraphQLNonNull(GraphQLOAuthAuthorization),
    description: 'Revoke an OAuth authorization. Scope: "account".',
    args: {
      oAuthAuthorization: {
        type: new GraphQLNonNull(GraphQLOAuthAuthorizationReferenceInput),
        description: 'Reference of the OAuth Authorization',
      },
    },
    async resolve(_, args, req: Request) {
      checkRemoteUserCanUseAccount(req);
      requireSessionToken(req);

      const userToken = await fetchOAuthAuthorizationWithReference(args.oAuthAuthorization);
      if (!userToken || userToken.user!.id !== req.remoteUser.id) {
        throw new NotFound();
      }

      await userToken.destroy();

      return {
        id: userToken.id,
        publicId: userToken.publicId,
        account: req.remoteUser.collective,
        application: userToken.application,
        expiresAt: userToken.accessTokenExpiresAt,
        createdAt: userToken.createdAt,
        updatedAt: userToken.updatedAt,
        preAuthorize2FA: userToken.preAuthorize2FA,
        scope: userToken.scope,
        user: req.remoteUser,
      };
    },
  },
};

export default oAuthAuthorizationMutations;
