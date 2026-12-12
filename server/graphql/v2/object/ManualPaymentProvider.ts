import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime, GraphQLJSON, GraphQLNonEmptyString } from 'graphql-scalars';

import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import {
  DEFAULT_MANUAL_PAYMENT_REFERENCE_TEMPLATE,
  ManualPaymentProviderTypes,
} from '../../../models/ManualPaymentProvider';
import { GraphQLManualPaymentProviderType } from '../enum/ManualPaymentProviderType';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';

import { GraphQLAccountingCategory } from './AccountingCategory';

export const GraphQLManualPaymentProvider = new GraphQLObjectType({
  name: 'ManualPaymentProvider',
  description: 'A manual payment provider configured by a host for contributors to use',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'Unique identifier for this provider',
      resolve: provider => {
        if (isEntityMigratedToPublicId(EntityShortIdPrefix.ManualPaymentProvider, provider.createdAt)) {
          return provider.publicId;
        } else {
          return idEncode(provider.id, IDENTIFIER_TYPES.MANUAL_PAYMENT_PROVIDER);
        }
      },
    },
    publicId: {
      type: new GraphQLNonNull(GraphQLString),
      description: `The resource public id (ie: ${EntityShortIdPrefix.ManualPaymentProvider}_xxxxxxxx)`,
    },
    type: {
      type: new GraphQLNonNull(GraphQLManualPaymentProviderType),
      description: 'The type of manual payment provider',
    },
    name: {
      type: new GraphQLNonNull(GraphQLNonEmptyString),
      description: 'Display name for this payment provider',
    },
    instructions: {
      type: GraphQLString,
      description: 'Payment instructions to show contributors (HTML)',
    },
    icon: {
      type: GraphQLString,
      description: 'Icon name for this payment provider',
    },
    accountDetails: {
      type: GraphQLJSON,
      description: 'Bank account details for BANK_TRANSFER type providers',
      resolve: provider =>
        provider.type === ManualPaymentProviderTypes.BANK_TRANSFER ? provider.data?.accountDetails : null,
    },
    referenceTemplate: {
      type: GraphQLString,
      description:
        'Plain-text template used to build the payment reference shown as {reference} in instructions (default {contributionId})',
      resolve: provider => provider.referenceTemplate ?? DEFAULT_MANUAL_PAYMENT_REFERENCE_TEMPLATE,
    },
    balanceAccountingCategory: {
      type: GraphQLAccountingCategory,
      description: 'The balance/clearing accounting category used to attribute payments through this provider',
      resolve: (provider, _, req) => {
        if (!provider.data?.BalanceAccountingCategoryId || !req.remoteUser?.isAdmin(provider.CollectiveId)) {
          return null;
        }
        return req.loaders.AccountingCategory.byId.load(provider.data.BalanceAccountingCategoryId);
      },
    },
    isArchived: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: 'Whether this provider has been archived',
      resolve: provider => !!provider.archivedAt,
    },
    createdAt: {
      type: new GraphQLNonNull(GraphQLDateTime),
      description: 'When this provider was created',
    },
    updatedAt: {
      type: new GraphQLNonNull(GraphQLDateTime),
      description: 'When this provider was last updated',
    },
  }),
});
