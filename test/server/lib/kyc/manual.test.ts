import { expect } from 'chai';
import sinon from 'sinon';

import ActivityTypes from '../../../../server/constants/activities';
import { KYCProviderName } from '../../../../server/lib/kyc/providers';
import { manualKycProvider } from '../../../../server/lib/kyc/providers/manual';
import Activity from '../../../../server/models/Activity';
import { KYCVerificationStatus } from '../../../../server/models/KYCVerification';
import { fakeKYCVerification, fakeOrganization, fakeUser, fakeUserToken } from '../../../test-helpers/fake-data';
import { resetTestDB } from '../../../utils';

// `handleKycRequested` and `handleKycVerified` are protected, so sinon can't stub them through the public type
const manualKycProviderInternals = manualKycProvider as unknown as {
  handleKycRequested: (...args: unknown[]) => Promise<void>;
  handleKycVerified: (...args: unknown[]) => Promise<void>;
};

describe('server/lib/kyc/manual', () => {
  describe('request', () => {
    let sandbox: sinon.SinonSandbox;
    beforeEach(async () => {
      await resetTestDB();
      sandbox = sinon.createSandbox();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('throws if account already verified for requester', async () => {
      const org = await fakeOrganization();
      const user = await fakeUser();
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: user.collective.id,
        RequestedByCollectiveId: org.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      await expect(
        manualKycProvider.requestVerification(
          {
            CollectiveId: user.collective.id,
            RequestedByCollectiveId: org.id,
            CreatedByUserId: user.id,
            UserTokenId: null,
          },
          {
            legalName: 'Legal name',
            legalAddress: 'Legal address',
            notes: 'notes',
            UserTokenId: null,
          },
        ),
      ).to.eventually.be.rejectedWith('Account already verified with this KYC provider');
    });

    it('it creates PENDING verification', async () => {
      const handleKycRequestedStub = sandbox.stub(manualKycProviderInternals, 'handleKycRequested').resolves();

      const org = await fakeOrganization();
      const otherOrg = await fakeOrganization();
      const user = await fakeUser();
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: otherOrg.id,
        RequestedByCollectiveId: user.collective.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: org.id,
        RequestedByCollectiveId: user.collective.id,
        status: KYCVerificationStatus.REVOKED,
      });

      const kycVerification = await manualKycProvider.requestVerification(
        {
          CollectiveId: org.id,
          RequestedByCollectiveId: user.collective.id,
          CreatedByUserId: user.id,
          UserTokenId: null,
        },
        {
          legalName: 'Legal name',
          legalAddress: 'Legal address',
          notes: 'notes',
          UserTokenId: null,
        },
      );

      expect(kycVerification).to.exist;
      expect(kycVerification.status).to.eql(KYCVerificationStatus.PENDING);
      expect(kycVerification.CreatedByUserId).to.equal(user.id);
      expect(kycVerification.providerData).to.eql({
        notes: 'notes',
      });

      expect(handleKycRequestedStub).to.have.been.calledWith(kycVerification);
    });
    it('records the user and token on the KYC_REQUESTED activity', async () => {
      const org = await fakeOrganization();
      const user = await fakeUser();
      const requester = await fakeUser();
      const userToken = await fakeUserToken({ user: requester });

      const kycVerification = await manualKycProvider.requestVerification(
        {
          CollectiveId: user.collective.id,
          RequestedByCollectiveId: org.id,
          CreatedByUserId: requester.id,
          UserTokenId: userToken.id,
        },
        { notes: 'notes', UserTokenId: null },
      );

      const activity = await Activity.findOne({
        where: { type: ActivityTypes.KYC_REQUESTED, CollectiveId: kycVerification.CollectiveId },
      });
      expect(activity).to.exist;
      expect(activity.UserId).to.equal(requester.id);
      expect(activity.UserTokenId).to.equal(userToken.id);
    });
  });

  describe('submit', () => {
    let sandbox: sinon.SinonSandbox;
    beforeEach(async () => {
      await resetTestDB();
      sandbox = sinon.createSandbox();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('throws if account already verified for requester', async () => {
      const org = await fakeOrganization();
      const user = await fakeUser();
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: user.collective.id,
        RequestedByCollectiveId: org.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      await expect(
        manualKycProvider.submitVerification(
          {
            CollectiveId: user.collective.id,
            RequestedByCollectiveId: org.id,
            CreatedByUserId: user.id,
            UserTokenId: null,
          },
          {
            legalName: 'Legal name',
            legalAddress: 'Legal address',
            notes: 'notes',
            UserTokenId: null,
          },
        ),
      ).to.eventually.be.rejectedWith('Account already verified with this KYC provider');
    });

    it('it creates VERIFIED verification', async () => {
      const handleKycVerifiedStub = sandbox.stub(manualKycProviderInternals, 'handleKycVerified').resolves();

      const org = await fakeOrganization();
      const otherOrg = await fakeOrganization();
      const user = await fakeUser();
      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: otherOrg.id,
        RequestedByCollectiveId: user.collective.id,
        status: KYCVerificationStatus.VERIFIED,
      });

      await fakeKYCVerification({
        provider: KYCProviderName.MANUAL,
        CollectiveId: org.id,
        RequestedByCollectiveId: user.collective.id,
        status: KYCVerificationStatus.REVOKED,
      });

      const kycVerification = await manualKycProvider.submitVerification(
        {
          CollectiveId: org.id,
          RequestedByCollectiveId: user.collective.id,
          CreatedByUserId: user.id,
          UserTokenId: null,
        },
        {
          legalName: 'Legal name',
          legalAddress: 'Legal address',
          notes: 'notes',
          UserTokenId: null,
        },
      );

      expect(kycVerification).to.exist;
      expect(kycVerification.status).to.eql(KYCVerificationStatus.VERIFIED);
      expect(kycVerification.CreatedByUserId).to.equal(user.id);
      expect(kycVerification.providerData).to.eql({
        notes: 'notes',
      });

      expect(kycVerification.data).to.eql({
        legalName: 'Legal name',
        legalAddress: 'Legal address',
      });

      expect(handleKycVerifiedStub).to.have.been.calledWith(kycVerification);
    });

    it('it creates VERIFIED verification without legal address', async () => {
      const handleKycVerifiedStub = sandbox.stub(manualKycProviderInternals, 'handleKycVerified').resolves();
      const org = await fakeOrganization();
      const user = await fakeUser();

      const kycVerification = await manualKycProvider.submitVerification(
        {
          CollectiveId: org.id,
          RequestedByCollectiveId: user.collective.id,
          CreatedByUserId: user.id,
          UserTokenId: null,
        },
        {
          legalName: 'Legal name',
          notes: 'notes',
          UserTokenId: null,
        },
      );

      expect(kycVerification).to.exist;
      expect(kycVerification.status).to.eql(KYCVerificationStatus.VERIFIED);
      expect(kycVerification.data.legalName).to.eql('Legal name');
      expect(kycVerification.data.legalAddress).to.be.undefined;

      expect(handleKycVerifiedStub).to.have.been.calledWith(kycVerification);
    });
    it('records the user and token on the KYC_VERIFIED activity', async () => {
      const org = await fakeOrganization();
      const user = await fakeUser();
      const requester = await fakeUser();
      const userToken = await fakeUserToken({ user: requester });

      const kycVerification = await manualKycProvider.submitVerification(
        {
          CollectiveId: user.collective.id,
          RequestedByCollectiveId: org.id,
          CreatedByUserId: requester.id,
          UserTokenId: userToken.id,
        },
        { legalName: 'Legal name', UserTokenId: null },
      );

      const activity = await Activity.findOne({
        where: { type: ActivityTypes.KYC_VERIFIED, CollectiveId: kycVerification.CollectiveId },
      });
      expect(activity).to.exist;
      expect(activity.UserId).to.equal(requester.id);
      expect(activity.UserTokenId).to.equal(userToken.id);
    });
  });
});
