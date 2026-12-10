import type express from 'express';
import { GraphQLFieldConfigMap, GraphQLNonNull } from 'graphql';

import { checkFeatureAccess, FEATURE } from '../../../lib/allowed-features';
import { getKYCProvider } from '../../../lib/kyc';
import { assertCanSeeAccount } from '../../../lib/private-accounts';
import { Collective } from '../../../models';
import { KYCVerification } from '../../../models/KYCVerification';
import { checkRemoteUserCanUseKYC } from '../../common/scope-check';
import { Forbidden, NotFound } from '../../errors';
import { GraphQLKYCProvider } from '../enum/KYCProvider';
import { fetchAccountWithReference, GraphQLAccountReferenceInput } from '../input/AccountReferenceInput';
import { GraphQLKYCVerificationReferenceInput } from '../input/KYCVerificationReferenceInput';
import {
  GraphQLRequestKYCVerificationInput,
  GraphQLSubmitKYCVerificationInput,
} from '../input/RequestKYCVerificationInput';
import { GraphQLKYCVerification } from '../object/KYCVerification';

const KYCMutations: GraphQLFieldConfigMap<void, express.Request> = {
  requestKYCVerification: {
    type: new GraphQLNonNull(GraphQLKYCVerification),
    description: 'Requests an account to be verified using a KYC provider',
    args: {
      requestedByAccount: {
        description: 'Account request KYC Verification',
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      },
      verifyAccount: {
        description: 'Account that will be verified',
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      },
      provider: {
        type: new GraphQLNonNull(GraphQLKYCProvider),
      },
      request: {
        description: 'Provider specific request data',
        type: new GraphQLNonNull(GraphQLRequestKYCVerificationInput),
      },
    },
    async resolve(_, args, req: Express.Request): Promise<KYCVerification> {
      checkRemoteUserCanUseKYC(req);
      const requestedByAccount = await fetchAccountWithReference(args.requestedByAccount, { throwIfMissing: true });
      if (!req.remoteUser.isAdminOfCollective(requestedByAccount)) {
        throw new Forbidden();
      }

      await checkFeatureAccess(requestedByAccount, FEATURE.KYC);

      const verifyAccount = await fetchAccountWithReference(args.verifyAccount, { throwIfMissing: true });
      await assertCanSeeAccount(req as express.Request, verifyAccount);

      const provider = getKYCProvider(args.provider);
      const providerRequest = args.request[provider.providerName];

      return await provider.requestVerification(
        {
          RequestedByCollectiveId: requestedByAccount.id,
          CollectiveId: verifyAccount.id,
          CreatedByUserId: req.remoteUser.id,
          UserTokenId: req.userToken?.id,
        },
        providerRequest,
      );
    },
  },
  submitKYCVerification: {
    type: new GraphQLNonNull(GraphQLKYCVerification),
    description: 'Submits a KYC verification',
    args: {
      requestedByAccount: {
        description: 'Account request KYC Verification',
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      },
      verifyAccount: {
        description: 'Account that will be verified',
        type: new GraphQLNonNull(GraphQLAccountReferenceInput),
      },
      provider: {
        type: new GraphQLNonNull(GraphQLKYCProvider),
      },
      request: {
        description: 'Provider specific request data',
        type: new GraphQLNonNull(GraphQLSubmitKYCVerificationInput),
      },
    },
    async resolve(_, args, req: Express.Request): Promise<KYCVerification> {
      checkRemoteUserCanUseKYC(req);
      const requestedByAccount = await fetchAccountWithReference(args.requestedByAccount, { throwIfMissing: true });
      if (!req.remoteUser.isAdminOfCollective(requestedByAccount)) {
        throw new Forbidden();
      }

      await checkFeatureAccess(requestedByAccount, FEATURE.KYC);

      const verifyAccount = await fetchAccountWithReference(args.verifyAccount, { throwIfMissing: true });
      await assertCanSeeAccount(req as express.Request, verifyAccount);

      const provider = getKYCProvider(args.provider);
      const providerRequest = args.request[provider.providerName];

      return await provider.submitVerification(
        {
          RequestedByCollectiveId: requestedByAccount.id,
          CollectiveId: verifyAccount.id,
          CreatedByUserId: req.remoteUser.id,
          UserTokenId: req.userToken?.id,
        },
        providerRequest,
      );
    },
  },
  revokeKYCVerification: {
    description: 'Revoke the KYC Verification',
    type: new GraphQLNonNull(GraphQLKYCVerification),
    args: {
      kycVerification: { type: new GraphQLNonNull(GraphQLKYCVerificationReferenceInput) },
    },
    async resolve(_, args, req: Express.Request): Promise<KYCVerification> {
      checkRemoteUserCanUseKYC(req);

      const where =
        typeof args.kycVerification === 'string' ? { publicId: args.kycVerification } : { id: args.kycVerification };

      const kycVerification = await KYCVerification.findOne({
        where,
        include: [
          {
            as: 'requestedByCollective',
            model: Collective,
          },
        ],
      });

      if (!kycVerification) {
        throw new NotFound('KYC Verification not found');
      }

      if (!req.remoteUser.isAdminOfCollective(kycVerification.requestedByCollective)) {
        throw new Forbidden();
      }

      await checkFeatureAccess(kycVerification.requestedByCollective!, FEATURE.KYC);

      return await kycVerification.revoke(req.remoteUser.id, req.userToken?.id);
    },
  },
};

export default KYCMutations;
