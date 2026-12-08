import { GraphQLInputObjectType, GraphQLInt, GraphQLString } from 'graphql';
import { Includeable } from 'sequelize';

import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import { TwoFactorMethod } from '../../../lib/two-factor-authentication';
import UserTwoFactorMethod from '../../../models/UserTwoFactorMethod';
import { NotFound } from '../../errors';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';

export const GraphQLUserTwoFactorMethodReferenceInput = new GraphQLInputObjectType({
  name: 'UserTwoFactorMethodReferenceInput',
  fields: () => ({
    id: {
      type: GraphQLString,
      description: `The public id identifying the user two factor method (ie: ${UserTwoFactorMethod.nanoIdPrefix}_xxxxxxxx)`,
    },
    legacyId: {
      type: GraphQLInt,
      deprecationReason: '2026-02-25: use id',
    },
  }),
});

export async function fetchUserTwoFactorMethodWithReference(
  input: { id?: string; legacyId?: number },
  {
    include = null,
    throwIfMissing = false,
  }: { include?: Includeable | Includeable[] | null; throwIfMissing?: boolean } = {},
) {
  const loadUserTwoFactorMethodById = (id: number) => {
    return UserTwoFactorMethod.findByPk(id, { include } as { include?: Includeable | Includeable[] });
  };

  let userTwoFactorMethod: UserTwoFactorMethod<Exclude<TwoFactorMethod, TwoFactorMethod.RECOVERY_CODE>> | null;
  if (isEntityPublicId(input.id, EntityShortIdPrefix.UserTwoFactorMethod)) {
    userTwoFactorMethod = await UserTwoFactorMethod.findOne({ where: { publicId: input.id }, include } as {
      where: { publicId: string };
      include?: Includeable | Includeable[];
    });
  } else if (input.id) {
    const id = idDecode(input.id, IDENTIFIER_TYPES.USER_TWO_FACTOR_METHOD);
    userTwoFactorMethod = await loadUserTwoFactorMethodById(id);
  } else if (input.legacyId) {
    userTwoFactorMethod = await loadUserTwoFactorMethodById(input.legacyId);
  } else {
    throw new Error('Please provide an id');
  }
  if (!userTwoFactorMethod && throwIfMissing) {
    throw new NotFound('User Two Factor Method Not Found');
  }
  return userTwoFactorMethod;
}
