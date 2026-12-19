import { GraphQLInputObjectType, GraphQLInt, GraphQLString } from 'graphql';

import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import models, { ConnectedAccount } from '../../../models';
import { NotFound } from '../../errors';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';

/**
 * An input for referencing ConnectedAccounts.
 */
export const GraphQLConnectedAccountReferenceInput = new GraphQLInputObjectType({
  name: 'ConnectedAccountReferenceInput',
  fields: () => ({
    id: {
      type: GraphQLString,
      description: `The public id identifying the connected account (ie: dgm9bnk8-0437xqry-ejpvzeol-jdayw5re, ${models.ConnectedAccount.nanoIdPrefix}_xxxxxxxx)`,
    },
    legacyId: {
      type: GraphQLInt,
      description: 'The internal id of the account (ie: 580)',
      deprecationReason: '2026-02-25: use id',
    },
  }),
});

export const fetchConnectedAccountWithReference = async (
  input: { id?: string; legacyId?: number },
  { throwIfMissing } = { throwIfMissing: false },
): Promise<ConnectedAccount | null> => {
  let connectedAccount;
  if (isEntityPublicId(input.id, EntityShortIdPrefix.ConnectedAccount)) {
    connectedAccount = await models.ConnectedAccount.findOne({ where: { publicId: input.id } });
  } else if (input.id) {
    const id = idDecode(input.id, IDENTIFIER_TYPES.CONNECTED_ACCOUNT);
    connectedAccount = await models.ConnectedAccount.findByPk(id);
  } else if (input.legacyId) {
    connectedAccount = await models.ConnectedAccount.findByPk(input.legacyId);
  } else {
    throw new Error('Please provide an id or a legacyId');
  }
  if (!connectedAccount && throwIfMissing) {
    throw new NotFound('ConnectedAccount Not Found');
  }
  return connectedAccount;
};
