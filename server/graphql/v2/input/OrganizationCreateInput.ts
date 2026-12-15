import { GraphQLInputObjectType, GraphQLNonNull, GraphQLString } from 'graphql';
import { GraphQLJSON } from 'graphql-scalars';

import { GraphQLCurrency } from '../enum';

import { AccountImagesInputFields } from './AccountCreateInputImageFields';
import { GraphQLLocationInput } from './LocationInput';

export const GraphQLOrganizationCreateInput = new GraphQLInputObjectType({
  name: 'OrganizationCreateInput',
  fields: () => ({
    name: { type: new GraphQLNonNull(GraphQLString) },
    legalName: { type: GraphQLString },
    slug: { type: new GraphQLNonNull(GraphQLString) },
    description: { type: GraphQLString },
    website: { type: GraphQLString, deprecationReason: '2024-11-12: Please use socialLinks' },
    settings: { type: GraphQLJSON },
    countryISO: { type: GraphQLString, description: 'Two-letters country code following ISO31661' },
    currency: { type: GraphQLCurrency },
    location: {
      type: GraphQLLocationInput,
      description: 'The address of the organization. If no country is set, `countryISO` will be used.',
    },
    ...AccountImagesInputFields,
  }),
});
