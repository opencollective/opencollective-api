import { GraphQLInputObjectType, GraphQLInt, GraphQLString } from 'graphql';
import { Includeable } from 'sequelize';

import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import VirtualCardRequest from '../../../models/VirtualCardRequest';
import { NotFound } from '../../errors';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';

export const GraphQLVirtualCardRequestReferenceInput = new GraphQLInputObjectType({
  name: 'VirtualCardRequestReferenceInput',
  fields: () => ({
    id: {
      type: GraphQLString,
      description: `The public id identifying the virtual card request (ie: ${EntityShortIdPrefix.VirtualCardRequest}_xxxxxxxx)`,
    },
    legacyId: {
      type: GraphQLInt,
      deprecationReason: '2026-02-25: use id',
    },
  }),
});

export async function fetchVirtualCardRequestWithReference(
  input: { id?: string; legacyId?: number },
  {
    include = null,
    throwIfMissing = false,
  }: { include?: Includeable | Includeable[] | null; throwIfMissing?: boolean } = {},
) {
  const loadVirtualCardRequestById = (id: number) => {
    return VirtualCardRequest.findByPk(id, { include } as { include?: Includeable | Includeable[] });
  };

  let virtualCardRequest: VirtualCardRequest | null;
  if (isEntityPublicId(input.id, EntityShortIdPrefix.VirtualCardRequest)) {
    virtualCardRequest = await VirtualCardRequest.findOne({ where: { publicId: input.id }, include } as {
      where: { publicId: string };
      include?: Includeable | Includeable[];
    });
  } else if (input.id) {
    const id = idDecode(input.id, IDENTIFIER_TYPES.VIRTUAL_CARD_REQUEST);
    virtualCardRequest = await loadVirtualCardRequestById(id);
  } else if (input.legacyId) {
    virtualCardRequest = await loadVirtualCardRequestById(input.legacyId);
  } else {
    throw new Error('Please provide an id');
  }
  if (!virtualCardRequest && throwIfMissing) {
    throw new NotFound('Virtual Card Request Not Found');
  }
  return virtualCardRequest;
}
