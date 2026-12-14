import { expect } from 'chai';
import { graphql, GraphQLObjectType, GraphQLSchema } from 'graphql';

import { GraphQLLocation } from '../../../../../server/graphql/v2/object/Location';

const queryAddress = async (location: Record<string, unknown>) => {
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: { location: { type: GraphQLLocation, resolve: () => location } },
    }),
  });
  const result = await graphql({ schema, source: '{ location { address } }' });
  expect(result.errors).to.not.exist;
  return (result.data as { location: { address: string | null } }).location.address;
};

describe('server/graphql/v2/object/Location', () => {
  const structured = { address1: '12 Opensource Avenue', city: 'Paris', postalCode: '75000' };

  it('returns the stored address', async () => {
    expect(await queryAddress({ address: 'Stored address', structured, country: 'FR' })).to.equal('Stored address');
  });

  it('formats the structured fields when there is no stored address', async () => {
    expect(await queryAddress({ structured, country: 'FR' })).to.equal('12 Opensource Avenue, 75000 Paris');
  });

  it('returns null without a stored address or structured fields', async () => {
    expect(await queryAddress({ country: 'FR' })).to.be.null;
  });
});
