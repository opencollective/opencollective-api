import { GraphQLInputObjectType, GraphQLString } from 'graphql';

import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import models, { PayoutMethod } from '../../../models';
import { NotFound } from '../../errors';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';

export const GraphQLPayoutMethodReferenceInput = new GraphQLInputObjectType({
  name: 'PayoutMethodReferenceInput',
  fields: () => ({
    id: {
      type: GraphQLString,
      description: `The id assigned to the payout method (ie: ${EntityShortIdPrefix.PayoutMethod}_xxxxxxxx)`,
    },
  }),
});

/**
 * Retrieves a payout method
 *
 * @param {object} input - id of the payout method
 */
export const fetchPayoutMethodWithReference = async (
  input: { id?: string; legacyId?: number },
  {
    sequelizeOpts,
    loaders,
  }: { sequelizeOpts?: Parameters<typeof models.PayoutMethod.findByPk>[1]; loaders?: Express.Request['loaders'] } = {},
) => {
  // Load payout by ID using GQL loaders if we're not using a transaction & loaders are available
  const loadPayoutById = (id: number) =>
    loaders ? loaders.PayoutMethod.byId.load(id) : models.PayoutMethod.findByPk(id, sequelizeOpts);

  let payoutMethod: PayoutMethod | null;
  if (isEntityPublicId(input.id, EntityShortIdPrefix.PayoutMethod)) {
    payoutMethod = await (loaders
      ? loaders.PayoutMethod.byPublicId.load(input.id)
      : models.PayoutMethod.findOne({ where: { publicId: input.id }, ...sequelizeOpts }));
  } else if (input.id) {
    const id = idDecode(input.id, IDENTIFIER_TYPES.PAYOUT_METHOD);
    payoutMethod = await loadPayoutById(id);
  } else {
    throw new Error('Please provide an id');
  }
  if (!payoutMethod) {
    throw new NotFound('Payout Method Not Found');
  }
  return payoutMethod;
};
