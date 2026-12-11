import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox } from 'sinon';

import ActivityTypes from '../../../../../server/constants/activities';
import { idDecode, idEncode, IDENTIFIER_TYPES } from '../../../../../server/graphql/v2/identifiers';
import * as kycExpensesCheck from '../../../../../server/lib/kyc/expenses/kyc-expenses-check';
import {
  disableActivityDispatchTracking,
  enableActivityDispatchTracking,
} from '../../../../../server/lib/notifications/activity-dispatch-tracker';
import { EntityPublicId, EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import models, { Collective, User } from '../../../../../server/models';
import PayoutMethod, { PayoutMethodTypes, PaypalPayoutMethodData } from '../../../../../server/models/PayoutMethod';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeExpense,
  fakePayoutMethod,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import * as utils from '../../../../utils';
import { graphqlQueryV2 } from '../../../../utils';

describe('server/graphql/v2/mutation/PayoutMethodMutations', () => {
  describe('createPayoutMethod', () => {
    const createPayoutMethodMutation = gql`
      mutation CreatePayoutMethod($payoutMethod: PayoutMethodInput!, $account: AccountReferenceInput!) {
        createPayoutMethod(payoutMethod: $payoutMethod, account: $account) {
          data
          id
          name
          type
        }
      }
    `;

    const removeLinkedPayPalPayoutMutation = gql`
      mutation RemovePayoutSanitizeCheck($id: String!) {
        removePayoutMethod(payoutMethodId: $id) {
          id
        }
      }
    `;

    // Each test creates its own accounts, so they can share one clean database
    before(utils.resetTestDB);

    let user: User, collective: Collective;
    beforeEach(async () => {
      user = await fakeUser();
      collective = await fakeCollective({
        admin: user.collective,
      });
    });

    it('should create a new payout method', async () => {
      const payoutMethod = {
        name: 'Test Bank',
        type: PayoutMethodTypes.BANK_ACCOUNT,
        data: {
          accountHolderName: 'Nicolas Cage',
          currency: 'EUR',
          type: 'IBAN',
          details: {
            iban: 'FR893219828398123',
          },
        },
      };

      const result = await graphqlQueryV2(
        createPayoutMethodMutation,
        {
          payoutMethod,
          account: { legacyId: collective.id },
        },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data).to.exist;
      expect(result.data.createPayoutMethod).to.deep.include(payoutMethod);
    });

    it('ignores client-supplied connectedAccountId (and does not link another collective PayPal OAuth row)', async () => {
      const victimUser = await fakeUser();
      const otherCollective = await fakeCollective({ admin: victimUser.collective });
      const otherConnectedAccount = await fakeConnectedAccount({
        service: 'paypal',
        CollectiveId: otherCollective.id,
        token: 'other-token',
      });

      const attackerUser = await fakeUser();
      const attackerCollective = await fakeCollective({ admin: attackerUser.collective });

      const result = await graphqlQueryV2(
        createPayoutMethodMutation,
        {
          payoutMethod: {
            type: PayoutMethodTypes.PAYPAL,
            name: 'Inject attempt',
            data: {
              email: 'attacker@paypal.com',
              currency: 'USD',
              isPayPalOAuth: true,
              connectedAccountId: otherConnectedAccount.id,
            },
          },
          account: { legacyId: attackerCollective.id },
        },
        attackerUser,
      );

      expect(result.errors, JSON.stringify(result.errors)).to.not.exist;

      const created = (await models.PayoutMethod.findOne({
        where: { CollectiveId: attackerCollective.id },
        order: [['id', 'DESC']],
      }))!;
      expect(created?.data?.['connectedAccountId']).to.be.undefined;
      expect(created.ConnectedAccountId).to.be.null;

      await otherConnectedAccount.reload({ paranoid: false });
      expect(otherConnectedAccount.deletedAt).to.be.null;
    });

    it('does not revoke another collective PayPal ConnectedAccount when remove runs on a sanitized OAuth PayPal payout method', async () => {
      const victimUser = await fakeUser();
      const otherCollective = await fakeCollective({ admin: victimUser.collective });
      const otherConnectedAccount = await fakeConnectedAccount({
        service: 'paypal',
        CollectiveId: otherCollective.id,
        token: 'other-token',
        refreshToken: 'other-refresh',
      });

      const attackerUser = await fakeUser();
      const attackerCollective = await fakeCollective({ admin: attackerUser.collective });

      const createResult = await graphqlQueryV2(
        createPayoutMethodMutation,
        {
          payoutMethod: {
            type: PayoutMethodTypes.PAYPAL,
            name: 'Strip then remove',
            data: {
              email: 'attacker@paypal.com',
              currency: 'USD',
              isPayPalOAuth: true,
              connectedAccountId: otherConnectedAccount.id,
            },
          },
          account: { legacyId: attackerCollective.id },
        },
        attackerUser,
      );
      expect(createResult.errors).to.not.exist;

      const created = (await models.PayoutMethod.findOne({
        where: { CollectiveId: attackerCollective.id },
        order: [['id', 'DESC']],
      }))!;
      expect(created?.type).to.equal(PayoutMethodTypes.PAYPAL);
      expect(created?.data?.['connectedAccountId']).to.be.undefined;
      expect(created.ConnectedAccountId).to.be.null;

      const removeResult = await graphqlQueryV2(
        removeLinkedPayPalPayoutMutation,
        { id: idEncode(created!.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
        attackerUser,
      );
      expect(removeResult.errors).to.not.exist;

      await otherConnectedAccount.reload({ paranoid: false });
      expect(otherConnectedAccount.deletedAt).to.be.null;
    });
  });

  describe('removePayoutMethod', () => {
    const removePayoutMethodMutation = gql`
      mutation RemovePayoutMethod($id: String!) {
        removePayoutMethod(payoutMethodId: $id) {
          id
          data
          name
          type
          isSaved
        }
      }
    `;

    let adminUser: User, randomUser: User, payoutMethod: PayoutMethod;
    let mutationArgs: { id: string };

    before(async () => {
      adminUser = await fakeUser();
      randomUser = await fakeUser();
      payoutMethod = await fakePayoutMethod({ CollectiveId: adminUser.CollectiveId, isSaved: true });
      mutationArgs = { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) };
    });

    it('Must be authenticated', async () => {
      const result = await graphqlQueryV2(removePayoutMethodMutation, mutationArgs, null);
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it("Must be admin of the payout method's collective", async () => {
      const result = await graphqlQueryV2(removePayoutMethodMutation, mutationArgs, randomUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You are authenticated but forbidden to perform this action');
      expect(result.errors![0].extensions.code).to.equal('Forbidden');
    });

    it('Archives the payout method if it was already used', async () => {
      expect(payoutMethod.isSaved).to.be.true;
      await fakeExpense({ PayoutMethodId: payoutMethod.id, status: 'PAID' });
      const result = await graphqlQueryV2(removePayoutMethodMutation, mutationArgs, adminUser);
      expect(result.errors).to.not.exist;
      expect(result.data.removePayoutMethod.isSaved).to.be.false;
      await payoutMethod.reload();
      expect(payoutMethod.isSaved).to.be.false;
    });

    it('Deletes the payout method if it never used', async () => {
      const payoutMethod = await fakePayoutMethod({ CollectiveId: adminUser.CollectiveId, isSaved: true });
      const mutationArgs = { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) };

      expect(payoutMethod.isSaved).to.be.true;
      const result = await graphqlQueryV2(removePayoutMethodMutation, mutationArgs, adminUser);
      expect(result.errors).to.not.exist;
      await payoutMethod.reload({ paranoid: false });
      expect(payoutMethod.deletedAt).to.not.be.null;
    });

    it('Prevents removing STRIPE payout method', async () => {
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: adminUser.CollectiveId,
        isSaved: true,
        type: PayoutMethodTypes.STRIPE,
      });
      const mutationArgs = { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD) };

      expect(payoutMethod.isSaved).to.be.true;
      const result = await graphqlQueryV2(removePayoutMethodMutation, mutationArgs, adminUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eql('You are authenticated but forbidden to perform this action');
      await payoutMethod.reload({ paranoid: false });
      expect(payoutMethod.deletedAt).to.be.null;
    });

    it('accepts publicId when removing a payout method', async () => {
      const payoutMethod = await fakePayoutMethod({ CollectiveId: adminUser.CollectiveId, isSaved: true });
      const publicId =
        `${EntityShortIdPrefix.PayoutMethod}_${payoutMethod.id}` as EntityPublicId<EntityShortIdPrefix.PayoutMethod>;
      await payoutMethod.update({ publicId });

      const result = await graphqlQueryV2(removePayoutMethodMutation, { id: publicId }, adminUser);

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await payoutMethod.reload({ paranoid: false });
      expect(payoutMethod.deletedAt).to.not.be.null;
    });

    describe('PayPal OAuth disconnection', () => {
      let paypalAdminUser: User;

      before(async () => {
        paypalAdminUser = await fakeUser();
      });

      it('soft-deletes the linked ConnectedAccount when archiving (payout method has been used)', async () => {
        const connectedAccount = await fakeConnectedAccount({
          service: 'paypal',
          CollectiveId: paypalAdminUser.CollectiveId,
          token: 'paypal-access-token',
          refreshToken: 'paypal-refresh-token',
        });
        const pm = await fakePayoutMethod({
          CollectiveId: paypalAdminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          isSaved: true,
          ConnectedAccountId: connectedAccount.id,
          data: {
            email: 'user@paypal.com',
            currency: 'USD',
            isPayPalOAuth: true,
            verifiedAt: new Date().toISOString(),
            // eslint-disable-next-line camelcase
            paypalUserInfo: { payer_id: 'PAYERID123' },
          },
        });
        await fakeExpense({ PayoutMethodId: pm.id, status: 'PAID' });

        const result = await graphqlQueryV2(
          removePayoutMethodMutation,
          { id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
          paypalAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        expect(result.data.removePayoutMethod.isSaved).to.be.false;

        await connectedAccount.reload({ paranoid: false });
        expect(connectedAccount.deletedAt).to.not.be.null;
        expect(connectedAccount.token).to.be.null;
        expect(connectedAccount.refreshToken).to.be.null;

        // PayoutMethod data (verification status, email, payee ID) is preserved
        await pm.reload({ paranoid: false });
        const paypalData = pm.data as PaypalPayoutMethodData;
        expect(paypalData.verifiedAt).to.exist;
        expect(paypalData.email).to.equal('user@paypal.com');
        expect(pm.ConnectedAccountId).to.equal(connectedAccount.id);
      });

      it('soft-deletes the linked ConnectedAccount when hard-deleting (payout method never used)', async () => {
        const connectedAccount = await fakeConnectedAccount({
          service: 'paypal',
          CollectiveId: paypalAdminUser.CollectiveId,
          token: 'paypal-access-token',
          refreshToken: 'paypal-refresh-token',
        });
        const pm = await fakePayoutMethod({
          CollectiveId: paypalAdminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          isSaved: true,
          ConnectedAccountId: connectedAccount.id,
          data: {
            email: 'user@paypal.com',
            currency: 'USD',
            isPayPalOAuth: true,
            verifiedAt: new Date().toISOString(),
          },
        });

        const result = await graphqlQueryV2(
          removePayoutMethodMutation,
          { id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
          paypalAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        await pm.reload({ paranoid: false });
        expect(pm.deletedAt).to.not.be.null;

        await connectedAccount.reload({ paranoid: false });
        expect(connectedAccount.deletedAt).to.not.be.null;
      });

      it('does not fail for non-OAuth PayPal payout methods (no connectedAccountId)', async () => {
        const pm = await fakePayoutMethod({
          CollectiveId: paypalAdminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          isSaved: true,
          data: {
            email: 'manual@paypal.com',
            currency: 'USD',
          },
        });

        const result = await graphqlQueryV2(
          removePayoutMethodMutation,
          { id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD) },
          paypalAdminUser,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await pm.reload({ paranoid: false });
        expect(pm.deletedAt).to.not.be.null;
      });
    });
  });

  describe('editPayoutMethod', () => {
    const editPayoutMethodMutation = gql`
      mutation EditPayoutMethod($payoutMethod: PayoutMethodInput!) {
        editPayoutMethod(payoutMethod: $payoutMethod) {
          id
          data
          name
          type
          isSaved
        }
      }
    `;

    let adminUser: User, randomUser: User, payoutMethod;
    let mutationArgs: { payoutMethod: { id: string; name: string } };

    before(async () => {
      adminUser = await fakeUser();
      randomUser = await fakeUser();
      payoutMethod = await fakePayoutMethod({ CollectiveId: adminUser.CollectiveId, isSaved: true });
      mutationArgs = {
        payoutMethod: { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD), name: 'New Name' },
      };
    });

    it('Must be authenticated', async () => {
      const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, null);
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it("Must be admin of the payout method's collective", async () => {
      const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, randomUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eq('You are authenticated but forbidden to perform this action');
      expect(result.errors![0].extensions.code).to.equal('Forbidden');
    });

    it('Updates the payout method if it was never used', async () => {
      const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, adminUser);
      expect(result.errors).to.not.exist;

      await payoutMethod.reload();
      expect(payoutMethod.name).to.equal('New Name');
      expect(result.data.editPayoutMethod.id).to.equal(mutationArgs.payoutMethod.id);
    });

    it('accepts publicId when editing a payout method', async () => {
      const publicId = `${EntityShortIdPrefix.PayoutMethod}_${payoutMethod.id}`;
      await payoutMethod.update({ publicId });

      const result = await graphqlQueryV2(
        editPayoutMethodMutation,
        {
          payoutMethod: { id: publicId, name: 'PublicId Name' },
        },
        adminUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      await payoutMethod.reload();
      expect(payoutMethod.name).to.equal('PublicId Name');
    });

    it('Updates the payout method if it is only associated with pending expenses', async () => {
      mutationArgs.payoutMethod.name = 'IBAN 123';
      await fakeExpense({ PayoutMethodId: payoutMethod.id, status: 'PENDING' });
      const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, adminUser);
      expect(result.errors).to.not.exist;

      await payoutMethod.reload();
      expect(payoutMethod.name).to.equal('IBAN 123');
      expect(result.data.editPayoutMethod.id).to.equal(mutationArgs.payoutMethod.id);
    });

    it('Creates a new payout method and archive existing one if already associated with an expense', async () => {
      mutationArgs.payoutMethod.name = 'Offshore Bank';
      const oldExpense = await fakeExpense({ PayoutMethodId: payoutMethod.id, status: 'PAID' });
      const pendingExpense = await fakeExpense({ PayoutMethodId: payoutMethod.id, status: 'PENDING' });
      const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, adminUser);
      expect(result.errors).to.not.exist;

      await payoutMethod.reload();
      expect(result.data.editPayoutMethod.name).to.equal('Offshore Bank');
      expect(result.data.editPayoutMethod.data).to.deep.include(payoutMethod.data);
      expect(result.data.editPayoutMethod.id).to.not.equal(mutationArgs.payoutMethod.id);

      await oldExpense.reload();
      expect(oldExpense.PayoutMethodId).to.equal(payoutMethod.id);

      await pendingExpense.reload();
      expect(pendingExpense.PayoutMethodId).to.equal(
        idDecode(result.data.editPayoutMethod.id, IDENTIFIER_TYPES.EXPENSE),
      );
    });

    it('Prevents editing STRIPE payout method', async () => {
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: adminUser.CollectiveId,
        type: PayoutMethodTypes.STRIPE,
        isSaved: true,
      });
      const mutationArgs = {
        payoutMethod: { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD), name: 'New Name' },
      };
      const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, adminUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.eql('You are authenticated but forbidden to perform this action');
    });

    it('Rejects setting isSaved true on an archived payout method (restore via edit)', async () => {
      const archivedPayoutMethod = await fakePayoutMethod({
        CollectiveId: adminUser.CollectiveId,
        isSaved: false,
        name: 'Archived Bank',
      });
      await fakeExpense({ PayoutMethodId: archivedPayoutMethod.id, status: 'PAID' });
      const mutationArgs = {
        payoutMethod: {
          id: idEncode(archivedPayoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
          isSaved: true,
        },
      };
      const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, adminUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include('Archived payout methods cannot be restored');
      await archivedPayoutMethod.reload();
      expect(archivedPayoutMethod.isSaved).to.be.false;
    });

    describe('isPayPalOAuth (verified PayPal accounts)', () => {
      const paypalOAuthData = {
        email: 'verified-oauth@paypal.com',
        currency: 'USD',
        isPayPalOAuth: true,
      };

      it('allows editing name', async () => {
        const pm = await fakePayoutMethod({
          CollectiveId: adminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          data: paypalOAuthData,
          isSaved: true,
          name: 'Original Name',
        });
        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          {
            payoutMethod: {
              id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
              name: 'Updated PayPal Name',
            },
          },
          adminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editPayoutMethod.name).to.equal('Updated PayPal Name');
        await pm.reload();
        expect(pm.name).to.equal('Updated PayPal Name');
      });

      it('allows editing isSaved', async () => {
        const pm = await fakePayoutMethod({
          CollectiveId: adminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          data: paypalOAuthData,
          isSaved: true,
          name: 'My PayPal',
        });
        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          {
            payoutMethod: {
              id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
              isSaved: false,
            },
          },
          adminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editPayoutMethod.isSaved).to.be.false;
        await pm.reload();
        expect(pm.isSaved).to.be.false;
      });

      it('allows editing currency in data', async () => {
        const pm = await fakePayoutMethod({
          CollectiveId: adminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          data: paypalOAuthData,
          isSaved: true,
          name: 'My PayPal',
        });
        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          {
            payoutMethod: {
              id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
              data: {
                ...paypalOAuthData,
                currency: 'EUR',
              },
            },
          },
          adminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editPayoutMethod.data.currency).to.equal('EUR');
        await pm.reload();
        expect((pm.data as { currency?: string }).currency).to.equal('EUR');
      });

      it('rejects editing email in data', async () => {
        const pm = await fakePayoutMethod({
          CollectiveId: adminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          data: paypalOAuthData,
          isSaved: true,
          name: 'My PayPal',
        });
        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          {
            payoutMethod: {
              id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
              data: {
                ...paypalOAuthData,
                email: 'different@paypal.com',
              },
            },
          },
          adminUser,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include(
          'Verified PayPal accounts can only be edited to change the name, saved status and currency',
        );
        await pm.reload();
        expect((pm.data as { email?: string }).email).to.equal('verified-oauth@paypal.com');
      });

      it('rejects editing isPayPalOAuth flag in data', async () => {
        const pm = await fakePayoutMethod({
          CollectiveId: adminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          data: paypalOAuthData,
          isSaved: true,
          name: 'My PayPal',
        });
        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          {
            payoutMethod: {
              id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
              data: {
                ...paypalOAuthData,
                isPayPalOAuth: false,
              },
            },
          },
          adminUser,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include(
          'Verified PayPal accounts can only be edited to change the name, saved status and currency',
        );
      });

      it('is not fooled by extra fields in data not provided by the user (and does not modify them)', async () => {
        const pm = await fakePayoutMethod({
          CollectiveId: adminUser.CollectiveId,
          type: PayoutMethodTypes.PAYPAL,
          ConnectedAccountId: (await fakeConnectedAccount({ CollectiveId: adminUser.CollectiveId })).id,
          data: { ...paypalOAuthData, currency: 'USD' },
          isSaved: true,
        });
        const originalConnectedAccountId = pm.ConnectedAccountId;
        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          {
            payoutMethod: {
              id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
              data: {
                ...paypalOAuthData,
                currency: 'EUR',
              },
            },
          },
          adminUser,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editPayoutMethod.data.currency).to.equal('EUR');
        await pm.reload();
        expect(pm.data.currency).to.equal('EUR');
        expect(pm.ConnectedAccountId).to.equal(originalConnectedAccountId);
      });
    });

    describe('client linked-account field sanitization', () => {
      // Each test creates its own accounts, so they can share one clean database
      before(utils.resetTestDB);

      it('preserves OAuth PayPal connectedAccountId when client submits a foreign id with an allowed currency change', async () => {
        const user = await fakeUser();
        const collective = await fakeCollective({ admin: user.collective });
        const otherCollective = await fakeCollective();
        const otherConnectedAccount = await fakeConnectedAccount({
          service: 'paypal',
          CollectiveId: otherCollective.id,
          token: 'other-token',
          refreshToken: 'other-refresh',
        });
        const legitCa = await fakeConnectedAccount({
          service: 'paypal',
          CollectiveId: collective.id,
          token: 'legit-token',
          refreshToken: 'legit-refresh',
        });
        const paypalOAuthData = {
          email: 'verified-oauth@paypal.com',
          currency: 'USD',
          isPayPalOAuth: true,
        };
        const pm = await fakePayoutMethod({
          CollectiveId: collective.id,
          type: PayoutMethodTypes.PAYPAL,
          ConnectedAccountId: legitCa.id,
          data: paypalOAuthData,
          isSaved: true,
        });

        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          {
            payoutMethod: {
              id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
              data: {
                ...paypalOAuthData,
                currency: 'EUR',
                connectedAccountId: otherConnectedAccount.id,
              },
            },
          },
          user,
        );

        expect(result.errors, JSON.stringify(result.errors)).to.not.exist;
        await pm.reload();
        expect(pm.ConnectedAccountId).to.equal(legitCa.id);
      });

      it('preserves the connected account when a used OAuth payout method is replaced', async () => {
        const user = await fakeUser();
        const account = await fakeConnectedAccount({ service: 'paypal', CollectiveId: user.CollectiveId });
        const pm = await fakePayoutMethod({
          CollectiveId: user.CollectiveId,
          ConnectedAccountId: account.id,
          data: { email: 'verified@paypal.com', currency: 'USD', isPayPalOAuth: true },
        });
        await fakeExpense({ PayoutMethodId: pm.id, status: 'PAID' });
        const pendingExpense = await fakeExpense({ PayoutMethodId: pm.id, status: 'PENDING' });

        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          { payoutMethod: { id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD), name: 'Updated' } },
          user,
        );
        expect(result.errors, JSON.stringify(result.errors)).not.to.exist;
        await pm.reload();
        await pendingExpense.reload();
        const replacement = (await models.PayoutMethod.findByPk(pendingExpense.PayoutMethodId))!;
        expect(pm.isSaved).to.be.false;
        expect(replacement.id).not.to.equal(pm.id);
        expect(replacement.ConnectedAccountId).to.equal(account.id);
      });

      it('does not set connectedAccountId on manual PayPal when client submits a foreign connectedAccountId', async () => {
        const user = await fakeUser();
        const collective = await fakeCollective({ admin: user.collective });
        const otherCollective = await fakeCollective();
        const otherConnectedAccount = await fakeConnectedAccount({
          service: 'paypal',
          CollectiveId: otherCollective.id,
          token: 'other-token',
          refreshToken: 'other-refresh',
        });
        const pm = await fakePayoutMethod({
          CollectiveId: collective.id,
          type: PayoutMethodTypes.PAYPAL,
          data: { email: 'manual@paypal.com', currency: 'USD' },
          isSaved: true,
        });

        const result = await graphqlQueryV2(
          editPayoutMethodMutation,
          {
            payoutMethod: {
              id: idEncode(pm.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
              data: {
                email: 'manual@paypal.com',
                currency: 'EUR',
                connectedAccountId: otherConnectedAccount.id,
              },
            },
          },
          user,
        );

        expect(result.errors, JSON.stringify(result.errors)).to.not.exist;
        await pm.reload();
        expect(pm.data?.['connectedAccountId']).to.be.undefined;
        expect(pm.ConnectedAccountId).to.be.null;
      });
    });

    describe('KYC handlers', () => {
      let sandbox: ReturnType<typeof createSandbox>;

      // Each test creates its own accounts, so they can share one clean database
      before(async () => {
        await utils.resetTestDB();
      });

      beforeEach(() => {
        sandbox = createSandbox();
      });

      afterEach(() => {
        sandbox.restore();
      });

      it('calls handleKycPayoutMethodEdited when payout method is edited in place', async () => {
        const handleKycPayoutMethodEditedStub = sandbox
          .stub(kycExpensesCheck, 'handleKycPayoutMethodEdited')
          .resolves();

        const user = await fakeUser();
        const collective = await fakeCollective({ admin: user.collective });
        const payoutMethod = await fakePayoutMethod({
          CollectiveId: collective.id,
          isSaved: true,
          name: 'Original Name',
        });
        // No expenses (or only PENDING/DRAFT) so canBeEdited() is true → in-place update
        const mutationArgs = {
          payoutMethod: {
            id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
            name: 'Updated Name',
          },
        };

        const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, user);

        expect(result.errors).to.not.exist;
        expect(result.data.editPayoutMethod.name).to.equal('Updated Name');
        expect(result.data.editPayoutMethod.id).to.equal(mutationArgs.payoutMethod.id);
        expect(handleKycPayoutMethodEditedStub).to.have.been.calledOnce;
        const [oldDataValues, updatedPayoutMethod] = handleKycPayoutMethodEditedStub.firstCall.args;
        expect(oldDataValues.id).to.equal(payoutMethod.id);
        expect(updatedPayoutMethod.id).to.equal(payoutMethod.id);
        expect(updatedPayoutMethod.name).to.equal('Updated Name');
      });

      it('calls handleKycPayoutMethodReplaced when payout method is archived and replaced', async () => {
        const handleKycPayoutMethodReplacedStub = sandbox
          .stub(kycExpensesCheck, 'handleKycPayoutMethodReplaced')
          .resolves();

        const user = await fakeUser();
        const collective = await fakeCollective({ admin: user.collective });
        const payoutMethod = await fakePayoutMethod({
          CollectiveId: collective.id,
          isSaved: true,
          name: 'Old Bank',
        });
        // Expense with PAID status so canBeEdited() is false → archive and replace
        await fakeExpense({ PayoutMethodId: payoutMethod.id, status: 'PAID' });
        const mutationArgs = {
          payoutMethod: {
            id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
            name: 'New Bank',
          },
        };

        const result = await graphqlQueryV2(editPayoutMethodMutation, mutationArgs, user);

        expect(result.errors).to.not.exist;
        expect(result.data.editPayoutMethod.name).to.equal('New Bank');
        expect(result.data.editPayoutMethod.id).to.not.equal(mutationArgs.payoutMethod.id);
        expect(handleKycPayoutMethodReplacedStub).to.have.been.calledOnce;
        const [oldPayoutMethod, newPayoutMethod] = handleKycPayoutMethodReplacedStub.firstCall.args;
        expect(oldPayoutMethod.id).to.equal(payoutMethod.id);
        expect(newPayoutMethod.id).to.not.equal(payoutMethod.id);
        expect(newPayoutMethod.name).to.equal('New Bank');
      });
    });
  });

  describe('expense thread fan-out (see #8702)', () => {
    const editPayoutMethodMutation = gql`
      mutation EditPayoutMethod($payoutMethod: PayoutMethodInput!) {
        editPayoutMethod(payoutMethod: $payoutMethod) {
          id
          data
          name
          type
          isSaved
        }
      }
    `;

    beforeEach(async () => {
      await utils.resetTestDB();
      // The fan-out runs after the response: tests wait for it with `waitAllDispatch`
      enableActivityDispatchTracking();
    });

    afterEach(() => {
      disableActivityDispatchTracking();
    });

    it('does not create expense activities when nothing changed', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user.collective });
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: collective.id,
        isSaved: true,
        name: 'Same Name',
      });
      const expense = await fakeExpense({
        PayoutMethodId: payoutMethod.id,
        status: 'PENDING',
        FromCollectiveId: collective.id,
        CollectiveId: collective.id,
      });

      const result = await graphqlQueryV2(
        editPayoutMethodMutation,
        {
          payoutMethod: { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD), name: 'Same Name' },
        },
        user,
      );

      expect(result.errors).to.not.exist;
      await models.Activity.waitAllDispatch();
      const activities = await models.Activity.findAll({
        where: { type: ActivityTypes.COLLECTIVE_EXPENSE_UPDATED, ExpenseId: expense.id },
      });
      expect(activities).to.have.length(0);
    });

    it('fans out to all linked expenses, including beyond 100', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user.collective });
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: collective.id,
        isSaved: true,
        name: 'Shared method',
      });

      const expenseIds = [];
      for (let i = 0; i < 105; i++) {
        const expense = await fakeExpense({
          PayoutMethodId: payoutMethod.id,
          status: 'PENDING',
          FromCollectiveId: collective.id,
          CollectiveId: collective.id,
          UserId: user.id,
          lastEditedById: user.id,
          items: [],
        });
        expenseIds.push(expense.id);
      }

      const result = await graphqlQueryV2(
        editPayoutMethodMutation,
        {
          payoutMethod: { id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD), name: 'Renamed method' },
        },
        user,
      );

      expect(result.errors).to.not.exist;
      await models.Activity.waitAllDispatch();
      const activitiesCount = await models.Activity.count({
        where: { type: ActivityTypes.COLLECTIVE_EXPENSE_UPDATED, ExpenseId: expenseIds },
      });
      expect(activitiesCount).to.equal(105);

      const sampleActivity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_EXPENSE_UPDATED, ExpenseId: expenseIds[0] },
      }))!;
      expect(sampleActivity.data.previousData.payoutMethod.name).to.equal('Shared method');
      expect(sampleActivity.data.newData.payoutMethod.name).to.equal('Renamed method');
      expect(sampleActivity.data.notify).to.equal(false);
      expect(sampleActivity.data.isSystem).to.equal(true);
      expect(sampleActivity.UserId).to.equal(user.id);
      expect(sampleActivity.data.expense.id).to.equal(expenseIds[0]);
      expect(sampleActivity.data.expense.status).to.equal('PENDING');
      expect(sampleActivity.data.collective.id).to.equal(collective.id);
    });

    it('only records the new method details on expenses that use it after a replace', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user.collective });
      const payoutMethod = await fakePayoutMethod({
        CollectiveId: collective.id,
        type: PayoutMethodTypes.PAYPAL,
        isSaved: true,
        name: 'Old method',
        data: { email: 'old-payee@example.com', currency: 'USD' },
      });
      const expenseProps = {
        PayoutMethodId: payoutMethod.id,
        FromCollectiveId: collective.id,
        UserId: user.id,
        lastEditedById: user.id,
        items: [],
      };
      // The paid expense makes the method non-editable, so the edit archives it and creates a new one
      const paidExpense = await fakeExpense({ ...expenseProps, status: 'PAID' });
      const pendingExpense = await fakeExpense({ ...expenseProps, status: 'PENDING' });

      const result = await graphqlQueryV2(
        editPayoutMethodMutation,
        {
          payoutMethod: {
            id: idEncode(payoutMethod.id, IDENTIFIER_TYPES.PAYOUT_METHOD),
            name: 'New method',
            data: { email: 'new-payee@example.com', currency: 'USD' },
          },
        },
        user,
      );

      expect(result.errors).to.not.exist;
      await models.Activity.waitAllDispatch();
      await paidExpense.reload();
      await pendingExpense.reload();
      expect(paidExpense.PayoutMethodId).to.equal(payoutMethod.id);
      const newPayoutMethodId = pendingExpense.PayoutMethodId;
      expect(newPayoutMethodId).to.not.equal(payoutMethod.id);

      // The pending expense moved to the new method: both snapshots are recorded
      const pendingActivity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_EXPENSE_UPDATED, ExpenseId: pendingExpense.id },
      }))!;
      expect(pendingActivity.data.previousData.payoutMethod.data.email).to.equal('old-payee@example.com');
      expect(pendingActivity.data.newData.payoutMethod.name).to.equal('New method');
      expect(pendingActivity.data.newData.payoutMethod.data.email).to.equal('new-payee@example.com');

      // The paid expense stays on the archived method: the new one is only referenced
      const paidActivity = (await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_EXPENSE_UPDATED, ExpenseId: paidExpense.id },
      }))!;
      expect(paidActivity.data.previousData.payoutMethod.data.email).to.equal('old-payee@example.com');
      expect(paidActivity.data.newData.payoutMethod).to.deep.equal({
        id: newPayoutMethodId,
        type: PayoutMethodTypes.PAYPAL,
      });
      expect(JSON.stringify(paidActivity.data)).to.not.include('new-payee@example.com');
      expect(JSON.stringify(paidActivity.data)).to.not.include('New method');
    });
  });
});
