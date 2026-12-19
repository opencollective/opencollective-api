import { GraphQLNonNull, GraphQLObjectType, GraphQLString, GraphQLUnionType } from 'graphql';
import { GraphQLDateTime } from 'graphql-scalars';

import { KYCProviderName } from '../../../lib/kyc/providers';
import { EntityShortIdPrefix, isEntityMigratedToPublicId } from '../../../lib/permalink/entity-map';
import { KYCVerification } from '../../../models/KYCVerification';
import { GraphQLKYCProvider } from '../enum/KYCProvider';
import { GraphQLKYCVerificationStatus } from '../enum/KYCVerificationStatus';
import { idEncode, IDENTIFIER_TYPES } from '../identifiers';
import { GraphQLAccount } from '../interface/Account';

import { GraphQLIndividual } from './Individual';
import { GraphQLKYCVerificationPermissions } from './KYCVerificationPermissions';

export const GraphQLKYCVerification: GraphQLObjectType = new GraphQLObjectType({
  name: 'KYCVerification',
  description: 'A KYC Verification',
  fields: () => ({
    id: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'Unique identifier for this KYC verification',
      resolve(kycVerification: KYCVerification) {
        if (isEntityMigratedToPublicId(EntityShortIdPrefix.KYCVerification, kycVerification.createdAt)) {
          return kycVerification.publicId;
        } else {
          return idEncode(kycVerification.id, IDENTIFIER_TYPES.KYC_VERIFICATION);
        }
      },
    },
    publicId: {
      type: new GraphQLNonNull(GraphQLString),
      description: `The resource public id (ie: ${KYCVerification.nanoIdPrefix}_xxxxxxxx)`,
    },
    provider: {
      description: 'Provider used to make this KYC verification',
      type: new GraphQLNonNull(GraphQLKYCProvider),
    },
    requestedByAccount: {
      description: 'The account that requested the KYC verification',
      type: new GraphQLNonNull(GraphQLAccount),
      resolve(kycVerification: KYCVerification, _, req: Express.Request) {
        return req.loaders.Collective.byId.load(kycVerification.RequestedByCollectiveId);
      },
    },
    account: {
      description: 'The account that is verified',
      type: new GraphQLNonNull(GraphQLAccount),
      resolve(kycVerification: KYCVerification, _, req: Express.Request) {
        return req.loaders.Collective.byId.load(kycVerification.CollectiveId);
      },
    },
    createdByUser: {
      description: 'The user who added this account to the KYC verification list',
      type: GraphQLIndividual,
      resolve(kycVerification: KYCVerification, _, req: Express.Request) {
        if (kycVerification.CreatedByUserId) {
          return req.loaders.Collective.byUserId.load(kycVerification.CreatedByUserId);
        }
        return null;
      },
    },
    providerData: {
      description: 'Provider specific data',
      type: new GraphQLNonNull(GraphQLKYCProviderData),
      resolve(kycVerification, _, req: Express.Request) {
        const hasAccess =
          req.remoteUser?.isAdmin(kycVerification.RequestedByCollectiveId) ||
          req.remoteUser?.isAdmin(kycVerification.CollectiveId);
        if (!hasAccess) {
          return null;
        }
        return kycVerification;
      },
    },
    verifiedData: {
      description: 'Verified KYC data',
      type: new GraphQLNonNull(GraphQLKYCVerifiedData),
      resolve(kycVerification, _, req: Express.Request) {
        const hasAccess =
          req.remoteUser?.isAdmin(kycVerification.RequestedByCollectiveId) ||
          req.remoteUser?.isAdmin(kycVerification.CollectiveId);
        if (!hasAccess) {
          return null;
        }
        return kycVerification.data;
      },
    },
    status: {
      type: new GraphQLNonNull(GraphQLKYCVerificationStatus),
    },
    requestedAt: {
      type: new GraphQLNonNull(GraphQLDateTime),
      resolve: ({ createdAt }) => createdAt,
    },
    revokedAt: {
      type: GraphQLDateTime,
      resolve: ({ revokedAt }) => revokedAt,
    },
    verifiedAt: {
      type: GraphQLDateTime,
      resolve: ({ verifiedAt }) => verifiedAt,
    },
    permissions: {
      type: new GraphQLNonNull(GraphQLKYCVerificationPermissions),
      resolve: kycVerification => kycVerification,
    },
  }),
});

const GraphQLKYCVerifiedData = new GraphQLObjectType({
  name: 'KYCVerifiedData',
  description: 'Verified KYC data',
  fields: () => ({
    legalName: {
      type: GraphQLString,
      description: 'Account legal name as verified by KYC',
    },
    legalAddress: {
      type: GraphQLString,
      description: 'Account legal address as verified by KYC',
    },
  }),
});

const GraphQLManualKYCProviderData = new GraphQLObjectType({
  name: 'ManualKYCProviderData',
  description: 'Manual KYC data',
  fields: () => ({
    notes: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'Notes added during manual verification',
      resolve(kycVerification: KYCVerification<KYCProviderName.MANUAL>) {
        return kycVerification.providerData.notes;
      },
    },
  }),
});

const GraphQLKYCProviderData = new GraphQLUnionType({
  name: 'KYCProviderData',
  types: [GraphQLManualKYCProviderData],
  resolveType(kycVerification: KYCVerification) {
    switch (kycVerification.provider) {
      case KYCProviderName.MANUAL:
        return 'ManualKYCProviderData';
    }
  },
});
