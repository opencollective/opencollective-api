import {
  GraphQLBoolean,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
} from 'graphql';
import { GraphQLDateTime, GraphQLJSON } from 'graphql-scalars';

import { EntityShortIdPrefix } from '../../../lib/permalink/entity-map';
import { GraphQLCurrency } from '../enum/Currency';
import GraphQLURL from '../scalar/URL';

import { GraphQLLocationInput } from './LocationInput';
import { GraphQLSocialLinkInput } from './SocialLinkInput';

export const GraphQLAccountUpdateInput = new GraphQLInputObjectType({
  name: 'AccountUpdateInput',
  fields: () => ({
    id: {
      type: GraphQLString,
      description: `The public id identifying the account (ie: dgm9bnk8-0437xqry-ejpvzeol-jdayw5re, ${EntityShortIdPrefix.Collective}_xxxxxxxx). Exactly one of \`id\` or \`legacyId\` must be provided.`,
    },
    legacyId: {
      type: GraphQLInt,
      description: 'The legacy id of the account. Exactly one of `id` or `legacyId` must be provided.',
      deprecationReason: '2026-12-14: use id. Only for callers still on GraphQL v1 data',
    },
    name: { type: GraphQLString },
    legalName: { type: GraphQLString },
    isUSEntity: {
      type: GraphQLBoolean,
      description: 'Whether the account is a US person or entity.',
    },
    slug: { type: GraphQLString },
    description: { type: GraphQLString },
    image: { type: GraphQLURL },
    backgroundImage: { type: GraphQLURL },
    contributionPolicy: { type: GraphQLString },
    longDescription: { type: GraphQLString },
    company: { type: GraphQLString },
    tags: { type: new GraphQLList(GraphQLString) },
    location: { type: GraphQLLocationInput },
    socialLinks: { type: new GraphQLList(new GraphQLNonNull(GraphQLSocialLinkInput)) },
    currency: { type: GraphQLCurrency },
    hostFeePercent: {
      type: GraphQLInt,
      description: 'The host fee percentage for this account. Must be between 0 and 100.',
    },
    settings: {
      type: new GraphQLInputObjectType({
        name: 'AccountUpdateSettingsInput',
        fields: () => ({
          // Be careful if adding more fields here: some settings require permission checks or 2FA. See `server/lib/account-settings.ts`.
          apply: {
            type: GraphQLBoolean,
            description: 'Whether this host account is accepting fiscal sponsorship applications.',
          },
          applyMessage: {
            type: GraphQLString,
            description: 'Message shown to users when applying to join this account.',
          },
          tos: { type: GraphQLString, description: 'Terms of Service for this account.' },
          VAT: { type: GraphQLJSON },
          GST: { type: GraphQLJSON },
          features: {
            type: new GraphQLInputObjectType({
              name: 'AccountUpdateSettingsFeaturesInput',
              fields: () => ({
                publicProfile: { type: GraphQLBoolean },
              }),
            }),
          },
        }),
      }),
      description: 'Settings for the account.',
    },
    // Event specific fields
    startsAt: {
      description: 'The Event start date and time',
      type: GraphQLDateTime,
    },
    endsAt: {
      description: 'The Event end date and time',
      type: GraphQLDateTime,
    },
    timezone: {
      description: 'Timezone of the Event (TZ database format, e.g. UTC or Europe/Berlin)',
      type: GraphQLString,
    },
    privateInstructions: {
      type: GraphQLString,
      description: 'Private instructions for the host to be sent to participating users.',
    },
  }),
});
