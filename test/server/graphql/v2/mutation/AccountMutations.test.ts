import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { generateSecret, generateSync } from 'otplib';
import type { InferCreationAttributes } from 'sequelize';
import { createSandbox, SinonSandbox, SinonSpy } from 'sinon';

import { activities as ACTIVITY, roles } from '../../../../../server/constants';
import { CollectiveType } from '../../../../../server/constants/collectives';
import FEATURE from '../../../../../server/constants/feature';
import OAuthScopes from '../../../../../server/constants/oauth-scopes';
import OrderStatuses from '../../../../../server/constants/order-status';
import { PlatformSubscriptionTiers } from '../../../../../server/constants/plans';
import POLICIES from '../../../../../server/constants/policies';
import MemberRoles from '../../../../../server/constants/roles';
import { TransactionKind } from '../../../../../server/constants/transaction-kind';
import VirtualCardProviders from '../../../../../server/constants/virtual-card-providers';
import { idEncode } from '../../../../../server/graphql/v2/identifiers';
import emailLib from '../../../../../server/lib/email';
import { crypto } from '../../../../../server/lib/encryption';
import { TwoFactorAuthenticationHeader } from '../../../../../server/lib/two-factor-authentication/lib';
import * as webauthn from '../../../../../server/lib/two-factor-authentication/webauthn';
import * as yubikeyOtp from '../../../../../server/lib/two-factor-authentication/yubikey-otp';
import models, { Collective, sequelize, User } from '../../../../../server/models';
import { VirtualCardStatus } from '../../../../../server/models/VirtualCard';
import * as stripeVirtualCardService from '../../../../../server/paymentProviders/stripe/virtual-cards';
import {
  fakeActiveHost,
  fakeCollective,
  fakeEvent,
  fakeExpense,
  fakeHost,
  fakeLocation,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePersonalToken,
  fakePlatformSubscription,
  fakeProject,
  fakeTier,
  fakeTransaction,
  fakeUser,
  fakeUserToken,
  fakeUserTwoFactorMethod,
  fakeVirtualCard,
  randEmail,
  randStr,
} from '../../../../test-helpers/fake-data';
import {
  getOrCreatePlatformAccount,
  graphqlQueryV2,
  oAuthGraphqlQueryV2,
  resetCaches,
  resetTestDB,
  waitForCondition,
} from '../../../../utils';

const editSettingsMutation = gql`
  mutation EditSettings($account: AccountReferenceInput!, $key: AccountSettingsKey!, $value: JSON!) {
    editAccountSetting(account: $account, key: $key, value: $value) {
      id
      settings
    }
  }
`;

const addTwoFactorAuthTokenMutation = gql`
  mutation AddTwoFactorAuthToIndividual($account: AccountReferenceInput!, $token: String!, $type: TwoFactorMethod) {
    addTwoFactorAuthTokenToIndividual(account: $account, token: $token, type: $type) {
      account {
        id
        ... on Individual {
          hasTwoFactorAuth
        }
      }
      recoveryCodes
    }
  }
`;

const removeTwoFactorAuthTokenMutation = gql`
  mutation RemoveTwoFactorAuthTokenFromIndividual($account: AccountReferenceInput!, $type: TwoFactorMethod) {
    removeTwoFactorAuthTokenFromIndividual(account: $account, type: $type) {
      hasTwoFactorAuth
    }
  }
`;

const editAccountFeeStructureMutation = gql`
  mutation EditAccountFeeStructure($account: AccountReferenceInput!, $hostFeePercent: Float!, $isCustomFee: Boolean!) {
    editAccountFeeStructure(account: $account, hostFeePercent: $hostFeePercent, isCustomFee: $isCustomFee) {
      id
      childrenAccounts {
        nodes {
          ... on AccountWithHost {
            hostFeePercent
            hostFeesStructure
          }
        }
      }
      ... on AccountWithHost {
        hostFeePercent
        hostFeesStructure
      }
    }
  }
`;

const createWebAuthnRegistrationOptionsMutation = gql`
  mutation AddTwoFactorAuthToIndividual($account: AccountReferenceInput!) {
    createWebAuthnRegistrationOptions(account: $account)
  }
`;

const regenerateRecoveryCodesMutation = gql`
  mutation RegenerateRecoveryCodes {
    regenerateRecoveryCodes
  }
`;

const duplicateAccountMutation = gql`
  mutation DuplicateAccount(
    $account: AccountReferenceInput!
    $newSlug: String
    $include: DuplicateAccountDataTypeInput
    $connect: Boolean
  ) {
    duplicateAccount(account: $account, newSlug: $newSlug, include: $include, connect: $connect) {
      id
      legacyId
      name
      description
      longDescription
      slug
      members {
        nodes {
          role
          account {
            id
            slug
          }
        }
      }
    }
  }
`;

describe('server/graphql/v2/mutation/AccountMutations', () => {
  let adminUser: User,
    secondAdminUser: User,
    randomUser: User,
    hostAdminUser: User,
    backerUser: User,
    collective: Collective;

  const TWO_FACTOR_TOKEN_REJECTION_MESSAGE = 'A session token is required to manage two-factor authentication.';

  /**
   * 2FA management is session-only: these mutations must reject login, reset-password, OAuth and personal tokens, even when the token
   * has the "account" scope. Returns the user owning the tokens so that callers can assert nothing was changed.
   */
  const expectTwoFactorMutationsToRejectTokens = async (
    mutation: string,
    getVariables: (user: User) => Record<string, unknown>,
    setup?: (user: User) => Promise<void>,
  ) => {
    const user = await fakeUser();
    if (setup) {
      await setup(user);
    }

    const userToken = await fakeUserToken({ type: 'OAUTH', UserId: user.id, scope: [OAuthScopes.account] });
    const oAuthResult = await graphqlQueryV2(
      mutation,
      getVariables(user),
      user,
      null,
      null as unknown as undefined,
      userToken,
    );
    expect(oAuthResult.errors).to.exist;
    expect(oAuthResult.errors![0].message).to.equal(TWO_FACTOR_TOKEN_REJECTION_MESSAGE);

    const personalToken = await fakePersonalToken({ user, scope: [OAuthScopes.account] });
    const personalTokenResult = await graphqlQueryV2(
      mutation,
      getVariables(user),
      user,
      null,
      null as unknown as undefined,
      null,
      personalToken,
    );
    expect(personalTokenResult.errors).to.exist;
    expect(personalTokenResult.errors![0].message).to.equal(TWO_FACTOR_TOKEN_REJECTION_MESSAGE);

    for (const scope of ['login', 'reset-password']) {
      const result = await graphqlQueryV2(mutation, getVariables(user), user, { scope });
      expect(result.errors, `${scope} tokens must be rejected`).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Forbidden');
      expect(result.errors![0].message).to.equal(TWO_FACTOR_TOKEN_REJECTION_MESSAGE);
    }

    return user;
  };

  before(async () => {
    await resetTestDB();
    adminUser = await fakeUser(null as unknown as undefined, { name: 'Admin Name' });
    secondAdminUser = await fakeUser(null as unknown as undefined, { name: 'Admin Name 2' });
    randomUser = await fakeUser();
    backerUser = await fakeUser();
    hostAdminUser = await fakeUser();
    const host = await fakeHost({ admin: hostAdminUser });
    collective = await fakeCollective({
      admin: adminUser,
      HostCollectiveId: host.id,
      name: 'Bushwick',
      slug: 'bushwick',
      description: 'Doing stuff',
      longDescription: 'Doing more stuff',
      expensePolicy: 'Be reasonable',
      contributionPolicy: 'Be generous',
      currency: 'EUR',
      website: 'https://opencollective.com',
      countryISO: 'FR',
      tags: ['mutual-aid', 'meetup'],
    });
    await collective.addUserWithRole(backerUser, roles.BACKER);

    // Create some children (event + project)
    await Promise.all([
      fakeEvent({ ParentCollectiveId: collective.id, isActive: true }),
      fakeProject({ ParentCollectiveId: collective.id, isActive: true }),
      fakeProject({ ParentCollectiveId: collective.id, isActive: false }),
    ]);

    // Add some members
    await Promise.all([
      collective.addUserWithRole(secondAdminUser, roles.ADMIN),
      collective.addUserWithRole(backerUser, roles.BACKER),
    ]);

    // Add some tiers
    await fakeTier({ CollectiveId: collective.id, description: 'Tier 1 to be copied' });

    // Add a location
    await fakeLocation({ CollectiveId: collective.id });
  });

  describe('editAccountSetting', () => {
    beforeEach(async () => {
      // `update` is a no-op when the instance's in-memory settings already equal `{}`, which
      // silently leaves the previous tests' settings in the database. Force the write instead.
      collective.set('settings', {});
      collective.changed('settings', true);
      await collective.save();
    });

    it('must be authenticated', async () => {
      const result = await graphqlQueryV2(editSettingsMutation, {
        account: { legacyId: collective.id },
        key: 'tos',
        value: 'https://opencollective.com/tos',
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You need to be authenticated to perform this action/);
    });

    it('must be admin', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'tos',
          value: 'https://opencollective.com/tos',
        },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You are authenticated but forbidden to perform this action/);
    });

    it('edits the settings', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'tos',
          value: 'https://opencollective.com/tos',
        },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editAccountSetting.settings).to.deep.eq({ tos: 'https://opencollective.com/tos' });

      // Check activity
      const activity = (await models.Activity.findOne({
        where: { UserId: adminUser.id, type: ACTIVITY.COLLECTIVE_EDITED },
      }))!;

      expect(activity).to.exist;
      expect(activity.CollectiveId).to.equal(collective.id);
      expect(activity.data).to.containSubset({
        previousData: { settings: {} },
        newData: { settings: { tos: 'https://opencollective.com/tos' } },
      });
    });

    it('refuses invalid keys', async () => {
      const settings = { goals: [{ amount: 1 }] } as any;
      await collective.update({ settings });
      for (const key of ['features.constructor', 'goals.map']) {
        const params = { account: { legacyId: collective.id }, key, value: 1 };
        const result = await graphqlQueryV2(editSettingsMutation, params, adminUser);
        expect(result.errors?.[0].message).to.equal(`Not a valid setting key: ${key}`);
      }

      await collective.reload();
      expect(collective.settings).to.deep.equal(settings);
    });

    it('accepts nested keys, in objects and arrays', async () => {
      await collective.update({ settings: { goals: [{ amount: 1 }] } as any });
      const presets = 'exportedTransactionsFieldSets';
      for (const [key, value] of [
        ['goals.0.amount', 2],
        ['goals.1', { amount: 3 }],
        ['collectivePage.background.crop', { x: 1 }],
        [`${presets}.map`, { name: 'Map' }], // Named by the user
        [`${presets}.map.fields`, ['id']],
      ]) {
        const params = { account: { legacyId: collective.id }, key, value };
        const result = await graphqlQueryV2(editSettingsMutation, params, adminUser);
        expect(result.errors, key as string).to.not.exist;
      }

      await collective.reload();
      expect(collective.settings).to.deep.equal({
        goals: [{ amount: 2 }, { amount: 3 }],
        collectivePage: { background: { crop: { x: 1 } } },
        [presets]: { map: { name: 'Map', fields: ['id'] } },
      });
    });

    it('asynchronous mutations are properly supported', async () => {
      const keys = ['lang', 'apply'];
      const baseParams = { account: { legacyId: collective.id } };
      const results = await Promise.all(
        keys.map(key => {
          return graphqlQueryV2(editSettingsMutation, { ...baseParams, key, value: 'New value!' }, adminUser);
        }),
      );

      // Ensure all queries ran fine
      results.forEach(result => {
        expect(result.errors).to.not.exist;
      });

      // Make sure settings were updated correctly
      await collective.reload();
      keys.forEach(key => {
        expect((collective.settings as Record<string, unknown>)[key]).to.eq('New value!');
      });
    });

    it('refuses unknown settings keys', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'anInvalidKey!',
          value: 'https://opencollective.com/tos',
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Variable "\$key" has invalid value.*anInvalidKey!/);
    });

    // oficonsortium/opencollective-security#172, #457, #465
    for (const key of [
      'budget.version',
      'isPlatformRevenueDirectlyCollected',
      'newPlatformTipsLedger',
      'whitelabelDomain',
    ]) {
      it(`refuses internal key ${key}`, async () => {
        const result = await graphqlQueryV2(
          editSettingsMutation,
          { account: { legacyId: collective.id }, key, value: 'v3' },
          adminUser,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Not a valid setting key/);
      });
    }

    it('can set nested values', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'collectivePage.background.zoom',
          value: 0.5,
        },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editAccountSetting.settings).to.deep.eq({ collectivePage: { background: { zoom: 0.5 } } });

      const activity = (await models.Activity.findOne({
        where: { UserId: adminUser.id, type: ACTIVITY.COLLECTIVE_EDITED },
        order: [['createdAt', 'DESC']],
      }))!;

      expect(activity).to.exist;
      expect(activity.CollectiveId).to.equal(collective.id);
      expect(activity.data).to.containSubset({
        previousData: { settings: {} },
        newData: { settings: { collectivePage: { background: { zoom: 0.5 } } } },
      });

      const result2 = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'collectivePage.background.crop',
          value: { x: 0, y: 0 },
        },
        adminUser,
      );

      expect(result2.errors).to.not.exist;
      expect(result2.data.editAccountSetting.settings).to.deep.eq({
        collectivePage: { background: { zoom: 0.5, crop: { x: 0, y: 0 } } },
      });

      // Edit existing key
      const result3 = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'collectivePage.background.crop',
          value: { x: 1, y: 1 },
        },
        adminUser,
      );

      expect(result3.errors).to.not.exist;
      expect(result3.data.editAccountSetting.settings).to.deep.eq({
        collectivePage: { background: { zoom: 0.5, crop: { x: 1, y: 1 } } },
      });

      const activity3 = (await models.Activity.findOne({
        where: { UserId: adminUser.id, type: ACTIVITY.COLLECTIVE_EDITED },
        order: [['createdAt', 'DESC']],
      }))!;

      expect(activity3).to.exist;
      expect(activity3.CollectiveId).to.equal(collective.id);
      expect(activity3.data).to.containSubset({
        previousData: { settings: { collectivePage: { background: { crop: { x: 0, y: 0 } } } } },
        newData: { settings: { collectivePage: { background: { crop: { x: 1, y: 1 } } } } },
      });
    });

    it('does not create activity for some specific keys', async () => {
      const admin = await fakeUser();
      const account = await fakeCollective({ admin });
      const key = 'showSetupGuide.id123';
      await models.Activity.destroy({ where: { UserId: admin.id, type: ACTIVITY.COLLECTIVE_EDITED } });
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: account.id },
          key,
          value: true,
        },
        admin,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.editAccountSetting.settings).to.deep.eq({ showSetupGuide: { id123: true } });

      const activity = await models.Activity.findOne({
        where: { UserId: admin.id, type: ACTIVITY.COLLECTIVE_EDITED },
        order: [['createdAt', 'DESC']],
      });

      expect(activity).to.not.exist;
    });

    it('does not create activity when the value is unchanged', async () => {
      const setExpenseTypes = async (value: Record<string, boolean>) => {
        const account = { legacyId: collective.id };
        const result = await graphqlQueryV2(editSettingsMutation, { account, key: 'expenseTypes', value }, adminUser);
        expect(result.errors).to.not.exist;
        expect(result.data.editAccountSetting.settings).to.deep.eq({ expenseTypes: value });
      };
      const countActivities = () =>
        models.Activity.count({ where: { CollectiveId: collective.id, type: ACTIVITY.COLLECTIVE_EDITED } });

      const initialCount = await countActivities();
      await setExpenseTypes({ INVOICE: true, RECEIPT: false });
      expect(await countActivities()).to.equal(initialCount + 1);
      await setExpenseTypes({ RECEIPT: false, INVOICE: true });
      expect(await countActivities()).to.equal(initialCount + 1);
      await setExpenseTypes({ INVOICE: true, RECEIPT: true });
      expect(await countActivities()).to.equal(initialCount + 2);
    });

    it('can set the host application rules setting', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'hostApplication.blockOnErrors',
          value: false,
        },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editAccountSetting.settings).to.deep.eq({ hostApplication: { blockOnErrors: false } });
    });

    it('can set the virtual card spending limit intervals allowed for requests', async () => {
      const value = {
        ALL_TIME: true,
        DAILY: true,
        MONTHLY: true,
        PER_AUTHORIZATION: true,
        WEEKLY: true,
        YEARLY: false,
      };

      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'virtualcards.allowedSpendingLimitIntervals',
          value,
        },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editAccountSetting.settings).to.deep.eq({
        virtualcards: { allowedSpendingLimitIntervals: value },
      });
    });

    it('rejects virtual card spending limit intervals settings that disable every interval', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'virtualcards.allowedSpendingLimitIntervals',
          value: {
            ALL_TIME: false,
            DAILY: false,
            MONTHLY: false,
            PER_AUTHORIZATION: false,
            WEEKLY: false,
            YEARLY: false,
          },
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/At least one virtual card spending limit interval must be allowed/);
    });

    it('rejects invalid virtual card spending limit intervals settings', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'virtualcards.allowedSpendingLimitIntervals',
          value: { FORTNIGHTLY: true },
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Invalid virtual card spending limit interval: FORTNIGHTLY/);
    });

    it('validates settings and refuses bad values for specific keys', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'moderation',
          value: { rejectedCategories: ['ADULT', 'NOT_A_MODERATION_CATEGORY'] },
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Invalid filtering category/);
    });

    describe('expenseTypes', () => {
      const editExpenseTypes = (key: string, value: unknown) =>
        graphqlQueryV2(editSettingsMutation, { account: { legacyId: collective.id }, key, value }, adminUser);

      it('can enable and disable valid expense types', async () => {
        const result = await editExpenseTypes('expenseTypes', { GRANT: true, INVOICE: false, RECEIPT: null });
        expect(result.errors).to.not.exist;
        expect(result.data.editAccountSetting.settings.expenseTypes).to.deep.eq({
          GRANT: true,
          INVOICE: false,
          RECEIPT: null,
        });

        const nestedResult = await editExpenseTypes('expenseTypes.RECEIPT', true);
        expect(nestedResult.errors).to.not.exist;
        expect(nestedResult.data.editAccountSetting.settings.expenseTypes.RECEIPT).to.be.true;
      });

      it('rejects unknown expense types', async () => {
        const result = await editExpenseTypes('expenseTypes', { invoices: true });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Invalid expense type: invoices/);

        const nestedResult = await editExpenseTypes('expenseTypes.invoices', true);
        expect(nestedResult.errors).to.exist;
        expect(nestedResult.errors![0].message).to.match(/Invalid expense type: invoices/);

        await collective.reload();
        expect(collective.settings.expenseTypes).to.not.exist;
      });

      it('rejects non-boolean values and non-object settings', async () => {
        const result = await editExpenseTypes('expenseTypes', { INVOICE: 'yes' });
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Invalid value for expense type INVOICE: must be a boolean/);

        const arrayResult = await editExpenseTypes('expenseTypes', ['INVOICE']);
        expect(arrayResult.errors).to.exist;
        expect(arrayResult.errors![0].message).to.match(/Invalid type for expense types settings/);
      });

      it('does not prevent editing other settings when the stored expense types are invalid', async () => {
        // Simulate legacy data saved before the validation existed
        await collective.update(
          { settings: { expenseTypes: { invoices: true } } } as unknown as Parameters<typeof collective.update>[0],
          { validate: false },
        );

        const result = await editExpenseTypes('lang', 'fr');
        expect(result.errors).to.not.exist;
        expect(result.data.editAccountSetting.settings).to.deep.eq({ expenseTypes: { invoices: true }, lang: 'fr' });

        // But the invalid expense types can't be edited without being fixed
        const invalidEditResult = await editExpenseTypes('expenseTypes.GRANT', true);
        expect(invalidEditResult.errors).to.exist;
        expect(invalidEditResult.errors![0].message).to.match(/Invalid expense type: invoices/);

        const fixResult = await editExpenseTypes('expenseTypes', { INVOICE: true });
        expect(fixResult.errors).to.not.exist;
        expect(fixResult.data.editAccountSetting.settings.expenseTypes).to.deep.eq({ INVOICE: true });
      });
    });

    it('validates that the terms of service is a proper url address', async () => {
      const result = await graphqlQueryV2(
        editSettingsMutation,
        {
          account: { legacyId: collective.id },
          key: 'tos',
          value: 'This is not a url.',
        },
        adminUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(
        /Enter a valid URL. The URL should have the format https:\/\/example.com\/…/,
      );
    });
  });

  describe('addTwoFactorAuthTokenToIndividual', () => {
    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    const secret = generateSecret({ length: 64 });
    it('must be authenticated', async () => {
      const result = await graphqlQueryV2(addTwoFactorAuthTokenMutation, {
        account: { id: idEncode(adminUser.collective!.id, 'account') },
        token: secret,
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('must be admin', async () => {
      const result = await graphqlQueryV2(
        addTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(adminUser.collective!.id, 'account') },
          token: secret,
        },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You are authenticated but forbidden to perform this action/);
    });

    it('cannot be used with non-session tokens', async () => {
      const user = await expectTwoFactorMutationsToRejectTokens(addTwoFactorAuthTokenMutation, user => ({
        account: { id: idEncode(user.collective!.id, 'account') },
        token: secret,
      }));

      expect(await models.UserTwoFactorMethod.count({ where: { UserId: user.id } })).to.eq(0);
    });

    it('adds 2FA to the user', async () => {
      const result = await graphqlQueryV2(
        addTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(adminUser.collective!.id, 'account') },
          token: secret,
        },
        adminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.addTwoFactorAuthTokenToIndividual.account.hasTwoFactorAuth).to.eq(true);
      expect(result.data.addTwoFactorAuthTokenToIndividual.recoveryCodes).to.have.lengthOf(6);

      // Check activity
      const activity = (await models.Activity.findOne({
        where: { UserId: adminUser.id, type: ACTIVITY.TWO_FACTOR_METHOD_ADDED },
      }))!;

      expect(activity).to.exist;
      expect(activity.CollectiveId).to.equal(adminUser.collective!.id);
    });

    it('asks for 2FA if user already has 2FA', async () => {
      const result = await graphqlQueryV2(
        addTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(adminUser.collective!.id, 'account') },
          token: secret,
        },
        adminUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/Two-factor authentication required/);
    });

    it('Adds multiple methods', async () => {
      sandbox.stub(yubikeyOtp, 'validateYubikeyOTP').resolves(true);
      sandbox.stub(yubikeyOtp.default, 'validateToken').resolves();
      const user = await fakeUser();
      let result = await graphqlQueryV2(
        addTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          token: 'cccc....',
          type: 'YUBIKEY_OTP',
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.addTwoFactorAuthTokenToIndividual.account.hasTwoFactorAuth).to.eq(true);
      expect(result.data.addTwoFactorAuthTokenToIndividual.recoveryCodes).to.have.lengthOf(6);

      result = await graphqlQueryV2(
        addTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          token: secret,
          type: 'TOTP',
        },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: 'yubikey_otp 1234',
        },
      );

      expect(result.errors).to.not.exist;
      expect(result.data.addTwoFactorAuthTokenToIndividual.account.hasTwoFactorAuth).to.eq(true);
      expect(result.data.addTwoFactorAuthTokenToIndividual.recoveryCodes).to.be.null;
    });

    it('truncates the name of WebAuthn devices with a long description', async () => {
      const user = await fakeUser();
      // No network: metadata refresh fails and the bundled cached-metadata.json is used
      sandbox.stub(global, 'fetch').rejects(new Error('No network in tests'));
      sandbox.stub(webauthn, 'verifyRegistrationResponse').resolves({
        verified: true,
        registrationInfo: {
          aaguid: 'b90e7dc1-316e-4fee-a25a-56a666a670fe', // "YubiKey 5 Series with Lightning (Enterprise Profile)" (52 chars)
          credential: { id: 'cred-id', publicKey: new Uint8Array([1, 2, 3]), counter: 0 },
          credentialDeviceType: 'singleDevice',
          credentialType: 'public-key',
          fmt: 'packed',
          attestationObject: new Uint8Array([4, 5, 6]),
        },
      } as Awaited<ReturnType<typeof webauthn.verifyRegistrationResponse>>);

      const result = await graphqlQueryV2(
        addTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          token: Buffer.from(JSON.stringify({ id: 'cred-id' })).toString('base64'),
          type: 'WEBAUTHN',
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.addTwoFactorAuthTokenToIndividual.account.hasTwoFactorAuth).to.eq(true);
      const method = (await models.UserTwoFactorMethod.findOne({ where: { UserId: user.id } }))!;
      expect(method.method).to.eq('webauthn');
      expect(method.name).to.have.lengthOf(50);
      expect(method.name).to.match(/^YubiKey 5 Series with Lightning/);
    });
  });

  describe('removeTwoFactorAuthTokenFromIndividual', () => {
    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    let user: User;
    const secret = generateSecret({ length: 64 });

    beforeEach(async () => {
      sandbox.stub(yubikeyOtp, 'validateYubikeyOTP').resolves(true);
      sandbox.stub(yubikeyOtp.default, 'validateToken').resolves();
      user = await fakeUser();
      let result = await graphqlQueryV2(
        addTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          token: 'cccc....',
          type: 'YUBIKEY_OTP',
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.addTwoFactorAuthTokenToIndividual.account.hasTwoFactorAuth).to.eq(true);
      expect(result.data.addTwoFactorAuthTokenToIndividual.recoveryCodes).to.have.lengthOf(6);

      result = await graphqlQueryV2(
        addTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          token: secret,
          type: 'TOTP',
        },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `yubikey_otp 1234`,
        },
      );

      expect(result.errors).to.not.exist;
      expect(result.data.addTwoFactorAuthTokenToIndividual.account.hasTwoFactorAuth).to.eq(true);
      expect(result.data.addTwoFactorAuthTokenToIndividual.recoveryCodes).to.be.null;
      await user.reload();
    });

    it('removes totp', async () => {
      const result = await graphqlQueryV2(
        removeTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          type: 'TOTP',
        },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `yubikey_otp 1234`,
        },
      );

      expect(result.errors).to.not.exist;
      expect(result.data.removeTwoFactorAuthTokenFromIndividual.hasTwoFactorAuth).to.eq(true);
    });

    it('removes yubikey', async () => {
      const result = await graphqlQueryV2(
        removeTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          type: 'YUBIKEY_OTP',
        },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `yubikey_otp 1234`,
        },
      );

      expect(result.errors).to.not.exist;
      expect(result.data.removeTwoFactorAuthTokenFromIndividual.hasTwoFactorAuth).to.eq(true);
    });

    it('removes all methods', async () => {
      let result = await graphqlQueryV2(
        removeTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          type: 'TOTP',
        },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `yubikey_otp 1234`,
        },
      );

      expect(result.errors).to.not.exist;
      expect(result.data.removeTwoFactorAuthTokenFromIndividual.hasTwoFactorAuth).to.eq(true);

      result = await graphqlQueryV2(
        removeTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
          type: 'YUBIKEY_OTP',
        },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `yubikey_otp 1234`,
        },
      );

      expect(result.errors).to.not.exist;
      expect(result.data.removeTwoFactorAuthTokenFromIndividual.hasTwoFactorAuth).to.eq(false);
    });

    it('removes all methods once', async () => {
      const result = await graphqlQueryV2(
        removeTwoFactorAuthTokenMutation,
        {
          account: { id: idEncode(user.collective!.id, 'account') },
        },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `yubikey_otp 1234`,
        },
      );

      expect(result.errors).to.not.exist;
      expect(result.data.removeTwoFactorAuthTokenFromIndividual.hasTwoFactorAuth).to.eq(false);
    });

    it('returns the current hasTwoFactorAuth when several removals are in the same request', async () => {
      const result = await graphqlQueryV2(
        gql`
          mutation RemoveTwoFactorAuthTwice($account: AccountReferenceInput!) {
            first: removeTwoFactorAuthTokenFromIndividual(account: $account, type: TOTP) {
              hasTwoFactorAuth
            }
            second: removeTwoFactorAuthTokenFromIndividual(account: $account, type: YUBIKEY_OTP) {
              hasTwoFactorAuth
            }
          }
        `,
        { account: { id: idEncode(user.collective.id, 'account') } },
        user,
        null,
        { [TwoFactorAuthenticationHeader]: `yubikey_otp 1234` },
      );

      expect(result.errors).to.not.exist;
      expect(result.data.first.hasTwoFactorAuth).to.eq(true);
      expect(result.data.second.hasTwoFactorAuth).to.eq(false);
    });

    it('cannot be used with non-session tokens', async () => {
      const tokenUser = await expectTwoFactorMutationsToRejectTokens(
        removeTwoFactorAuthTokenMutation,
        user => ({ account: { id: idEncode(user.collective!.id, 'account') }, type: 'TOTP' }),
        async user => {
          await fakeUserTwoFactorMethod({ UserId: user.id });
        },
      );

      expect(await models.UserTwoFactorMethod.count({ where: { UserId: tokenUser.id } })).to.eq(1);
    });
  });

  describe('editAccountFeeStructure', () => {
    it('must be a host admin', async () => {
      const mutationParams = { account: { legacyId: collective.id }, hostFeePercent: 8.88, isCustomFee: true };
      const resultUnauthenticated = await graphqlQueryV2(editAccountFeeStructureMutation, mutationParams);
      expect(resultUnauthenticated.errors).to.exist;
      expect(resultUnauthenticated.errors![0].extensions.code).to.equal('Unauthorized');

      const resultRandomUser = await graphqlQueryV2(editAccountFeeStructureMutation, mutationParams, randomUser);
      expect(resultRandomUser.errors).to.exist;
      expect(resultUnauthenticated.errors![0].extensions.code).to.equal('Unauthorized');

      const resultBacker = await graphqlQueryV2(editAccountFeeStructureMutation, mutationParams, backerUser);
      expect(resultBacker.errors).to.exist;
      expect(resultUnauthenticated.errors![0].extensions.code).to.equal('Unauthorized');

      const resultCollectiveAdmin = await graphqlQueryV2(editAccountFeeStructureMutation, mutationParams, adminUser);
      expect(resultCollectiveAdmin.errors).to.exist;
      expect(resultUnauthenticated.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('updates the main account and all its children', async () => {
      const mutationParams = { account: { legacyId: collective.id }, hostFeePercent: 9.99, isCustomFee: true };
      const result = await graphqlQueryV2(editAccountFeeStructureMutation, mutationParams, hostAdminUser);
      const editedAccount = result.data.editAccountFeeStructure;
      const children = editedAccount.childrenAccounts.nodes;
      expect(editedAccount.hostFeePercent).to.eq(9.99);
      expect(editedAccount.hostFeesStructure).to.eq('CUSTOM_FEE');
      expect(children.length).to.eq(3);
      children.forEach((child: { hostFeePercent: number; hostFeesStructure: string }) => {
        expect(child.hostFeePercent).to.eq(9.99);
        expect(child.hostFeesStructure).to.eq('CUSTOM_FEE');
      });

      // Check activity
      const activity = (await models.Activity.findOne({
        where: { UserId: hostAdminUser.id, type: ACTIVITY.COLLECTIVE_EDITED },
      }))!;

      expect(activity).to.exist;
      expect(activity.CollectiveId).to.equal(collective.id);
      expect(activity.data).to.containSubset({
        previousData: { hostFeePercent: 10 },
        newData: { hostFeePercent: 9.99, useCustomHostFee: true },
      });
    });
  });

  describe('editAccountFreezeStatus', () => {
    let sandbox: SinonSandbox, sendEmailSpy: SinonSpy;
    const editAccountFreezeStatusMutation = gql`
      mutation EditAccountFreezeStatus(
        $account: AccountReferenceInput!
        $action: AccountFreezeAction!
        $messageForAccountAdmins: String
        $messageForContributors: String
        $pauseExistingRecurringContributions: Boolean
      ) {
        editAccountFreezeStatus(
          account: $account
          action: $action
          messageForAccountAdmins: $messageForAccountAdmins
          messageForContributors: $messageForContributors
          pauseExistingRecurringContributions: $pauseExistingRecurringContributions
        ) {
          id
          isFrozen
          features {
            ALL
            RECEIVE_FINANCIAL_CONTRIBUTIONS
            USE_EXPENSES
          }
          childrenAccounts {
            nodes {
              id
              isFrozen
              type
              features {
                ALL
                RECEIVE_FINANCIAL_CONTRIBUTIONS
                USE_EXPENSES
              }
            }
          }
        }
      }
    `;

    before(() => {
      sandbox = createSandbox();
      sendEmailSpy = sandbox.spy(emailLib, 'sendMessage');
    });

    after(() => {
      sandbox.restore();
    });

    afterEach(() => {
      sendEmailSpy.resetHistory();
    });

    const expectAllFeaturesDisabled = (features: Record<string, unknown>) =>
      Object.values(features).forEach(value => expect(value).to.equal('DISABLED'));

    it('must have a fiscal host', async () => {
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ HostCollectiveId: null, admin: collectiveAdmin });
      const mutationParams = { account: { legacyId: collective.id }, action: 'FREEZE' };
      const result = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, collectiveAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Cannot find the host of this account');
    });

    it("must be a host admin of the collective's fiscal host", async () => {
      const collectiveAdmin = await fakeUser();
      const collective = await fakeCollective({ admin: collectiveAdmin });
      const mutationParams = { account: { legacyId: collective.id }, action: 'FREEZE' };
      const resultUnauthenticated = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams);
      expect(resultUnauthenticated.errors).to.exist;
      expect(resultUnauthenticated.errors![0].extensions.code).to.equal('Unauthorized');

      const resultRandomUser = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, randomUser);
      expect(resultRandomUser.errors).to.exist;
      expect(resultRandomUser.errors![0].extensions.code).to.equal('Unauthorized');

      const resultCollectiveAdmin = await graphqlQueryV2(
        editAccountFreezeStatusMutation,
        mutationParams,
        collectiveAdmin,
      );
      expect(resultCollectiveAdmin.errors).to.exist;
      expect(resultCollectiveAdmin.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('must be a COLLECTIVE or FUND (no children)', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });

      const event = await fakeEvent({ ParentCollectiveId: collective.id });
      const mutationParams = { account: { legacyId: event.id }, action: 'FREEZE' };
      let result = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, hostAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'Only collective and funds can be frozen. To freeze children accounts (projects, events) you need to freeze the parent account.',
      );

      const project = await fakeProject({ ParentCollectiveId: collective.id });
      mutationParams.account.legacyId = project.id;
      result = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, hostAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'Only collective and funds can be frozen. To freeze children accounts (projects, events) you need to freeze the parent account.',
      );
    });

    it('throws if already frozen', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      await collective.disableFeature(FEATURE.ALL);

      const mutationParams = { account: { legacyId: collective.id }, action: 'FREEZE' };
      const result = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, hostAdmin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('This account is already frozen');
    });

    describe('when not pausing existing subscriptions (default)', () => {
      it('freezes the account and its children', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ admin: collectiveAdmin, HostCollectiveId: host.id });
        const existingOrder = await fakeOrder(
          { status: OrderStatuses.ACTIVE, CollectiveId: collective.id },
          { withSubscription: true },
        );
        await fakeEvent({ ParentCollectiveId: collective.id });
        await fakeProject({ ParentCollectiveId: collective.id });

        const messageForAccountAdmins = 'This is <strong>unacceptable</strong>!';
        const mutationParams = { action: 'FREEZE', account: { legacyId: collective.id }, messageForAccountAdmins };
        const result = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        // Make sure all accounts are frozen, features marked as disabled
        expect(result.data.editAccountFreezeStatus.isFrozen).to.be.true;
        expect(result.data.editAccountFreezeStatus.childrenAccounts.nodes).to.have.length(2);
        expect(result.data.editAccountFreezeStatus.childrenAccounts.nodes[0].isFrozen).to.be.true;
        expect(result.data.editAccountFreezeStatus.childrenAccounts.nodes[1].isFrozen).to.be.true;
        expectAllFeaturesDisabled(result.data.editAccountFreezeStatus.features);
        expectAllFeaturesDisabled(result.data.editAccountFreezeStatus.childrenAccounts.nodes[0].features);
        expectAllFeaturesDisabled(result.data.editAccountFreezeStatus.childrenAccounts.nodes[1].features);

        // Order should not be affected
        await existingOrder.reload();
        expect(existingOrder.status).to.equal(OrderStatuses.ACTIVE);
        expect(existingOrder.data?.needsAsyncPause).to.be.undefined;

        // Check activity
        const activity = (await models.Activity.findOne({
          where: {
            type: ACTIVITY.COLLECTIVE_FROZEN,
            UserId: hostAdmin.id,
            CollectiveId: collective.id,
            HostCollectiveId: host.id,
          },
        }))!;

        expect(activity).to.exist;
        expect(activity.data.pauseExistingRecurringContributions).to.equal(false);

        // Check email
        await waitForCondition(() => sendEmailSpy.callCount === 1);
        expect(sendEmailSpy.args[0][0]).to.equal(collectiveAdmin.email);
        expect(sendEmailSpy.args[0][1]).to.equal(`Important: ${collective.name} has been frozen by ${host.name}`);
        expect(sendEmailSpy.args[0][2]).to.include(
          'the Collective will still continue to receive recurring donations that were started before this freeze',
        );
        expect(sendEmailSpy.args[0][2]).to.include(`This is &lt;strong&gt;unacceptable&lt;/strong&gt;!`); // HTML is not supported (it's a simple textarea). Make sure it's escaped.
      });

      it('unfreezes the account and its children', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        await collective.disableFeature(FEATURE.ALL);
        await fakeEvent({ ParentCollectiveId: collective.id });
        await fakeProject({ ParentCollectiveId: collective.id });

        const messageForAccountAdmins = 'Ok, this is <strong>acceptable</strong>...';
        const mutationParams = { action: 'UNFREEZE', account: { legacyId: collective.id }, messageForAccountAdmins };
        const { data, errors } = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, hostAdmin);
        expect(errors).to.not.exist;

        // Make sure all accounts are unfrozen, features marked as enabled
        expect(data.editAccountFreezeStatus.isFrozen).to.be.false;
        expect(data.editAccountFreezeStatus.childrenAccounts.nodes).to.have.length(2);
        expect(data.editAccountFreezeStatus.features.ALL).to.equal('ACTIVE');
        expect(data.editAccountFreezeStatus.features.RECEIVE_FINANCIAL_CONTRIBUTIONS).to.equal('AVAILABLE');
        expect(data.editAccountFreezeStatus.features.USE_EXPENSES).to.equal('ACTIVE');

        const returnedProject = data.editAccountFreezeStatus.childrenAccounts.nodes.find(
          (a: { type: string }) => a.type === 'PROJECT',
        );
        expect(returnedProject.isFrozen).to.be.false;
        expect(returnedProject.features.ALL).to.equal('ACTIVE');
        expect(returnedProject.features.RECEIVE_FINANCIAL_CONTRIBUTIONS).to.equal('AVAILABLE');
        expect(returnedProject.features.USE_EXPENSES).to.equal('ACTIVE');

        const returnedEvent = data.editAccountFreezeStatus.childrenAccounts.nodes.find(
          (a: { type: string }) => a.type === 'EVENT',
        );
        expect(returnedEvent.isFrozen).to.be.false;
        expect(returnedEvent.features.ALL).to.equal('ACTIVE');
        expect(returnedEvent.features.RECEIVE_FINANCIAL_CONTRIBUTIONS).to.equal('AVAILABLE');
        expect(returnedEvent.features.USE_EXPENSES).to.equal('ACTIVE');

        // Check activity
        const activity = await models.Activity.findOne({
          where: {
            type: ACTIVITY.COLLECTIVE_UNFROZEN,
            UserId: hostAdmin.id,
            CollectiveId: collective.id,
            HostCollectiveId: host.id,
          },
        });

        expect(activity).to.exist;

        // Check email
        await waitForCondition(() => sendEmailSpy.callCount === 1);
        expect(sendEmailSpy.args[0][0]).to.equal(collectiveAdmin.email);
        expect(sendEmailSpy.args[0][1]).to.equal(`Important: ${collective.name} has been unfrozen by ${host.name}`);
        expect(sendEmailSpy.args[0][2]).to.include('has unfrozen your Collective');
        expect(sendEmailSpy.args[0][2]).to.include(`Ok, this is &lt;strong&gt;acceptable&lt;/strong&gt;...`); // HTML is not supported (it's a simple textarea). Make sure it's escaped.
      });
    });

    describe('when pausing existing subscriptions', () => {
      it('must provide a message for contributors (PayPal requirement)', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        const mutationParams = {
          action: 'FREEZE',
          account: { legacyId: collective.id },
          messageForAccountAdmins: 'This is <strong>unacceptable</strong>!',
          pauseExistingRecurringContributions: true,
        };
        const result = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, hostAdmin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          'You must provide a message for contributors when pausing recurring contributions',
        );
      });

      it('freezes the account and its children and pauses contributions', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        const event = await fakeEvent({ ParentCollectiveId: collective.id });
        await fakeProject({ ParentCollectiveId: collective.id });
        const existingOrder = await fakeOrder(
          { status: OrderStatuses.ACTIVE, CollectiveId: collective.id },
          { withSubscription: true },
        );
        const childOrder = await fakeOrder(
          { status: OrderStatuses.ACTIVE, CollectiveId: event.id },
          { withSubscription: true },
        );

        const mutationParams = {
          action: 'FREEZE',
          account: { legacyId: collective.id },
          messageForAccountAdmins: 'This is <strong>unacceptable</strong>!',
          pauseExistingRecurringContributions: true,
          messageForContributors:
            'Dear contributors, we are freezing the account for a while. We will let you know when it is back to normal.',
        };
        const result = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, hostAdmin);
        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;

        // Make sure all accounts are frozen, features marked as disabled
        expect(result.data.editAccountFreezeStatus.isFrozen).to.be.true;
        expect(result.data.editAccountFreezeStatus.childrenAccounts.nodes).to.have.length(2);
        expect(result.data.editAccountFreezeStatus.childrenAccounts.nodes[0].isFrozen).to.be.true;
        expect(result.data.editAccountFreezeStatus.childrenAccounts.nodes[1].isFrozen).to.be.true;
        expectAllFeaturesDisabled(result.data.editAccountFreezeStatus.features);
        expectAllFeaturesDisabled(result.data.editAccountFreezeStatus.childrenAccounts.nodes[0].features);
        expectAllFeaturesDisabled(result.data.editAccountFreezeStatus.childrenAccounts.nodes[1].features);

        // Orders should be paused
        await existingOrder.reload();
        expect(existingOrder.status).to.equal(OrderStatuses.PAUSED);
        expect(existingOrder.data?.needsAsyncPause).to.be.true;
        await childOrder.reload();
        expect(childOrder.status).to.equal(OrderStatuses.PAUSED);
        expect(childOrder.data?.needsAsyncPause).to.be.true;

        // Check activity
        const activity = (await models.Activity.findOne({
          where: {
            type: ACTIVITY.COLLECTIVE_FROZEN,
            UserId: hostAdmin.id,
            CollectiveId: collective.id,
            HostCollectiveId: host.id,
          },
        }))!;

        expect(activity).to.exist;
        expect(activity.data.messageForContributors).to.equal(mutationParams.messageForContributors);
        expect(activity.data.pauseExistingRecurringContributions).to.equal(true);

        // Check email
        await waitForCondition(() => sendEmailSpy.callCount === 1);
        expect(sendEmailSpy.args[0][0]).to.equal(collectiveAdmin.email);
        expect(sendEmailSpy.args[0][1]).to.equal(`Important: ${collective.name} has been frozen by ${host.name}`);
        expect(sendEmailSpy.args[0][2]).to.include(
          'All existing recurring contributions have been paused, and will not be processed until the Collective is unfrozen',
        );
        expect(sendEmailSpy.args[0][2]).to.include(`This is &lt;strong&gt;unacceptable&lt;/strong&gt;!`); // HTML is not supported (it's a simple textarea). Make sure it's escaped.
      });

      it('unfreezes the account and its children and resumes contributions', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const collectiveAdmin = await fakeUser();
        const collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
        await collective.disableFeature(FEATURE.ALL);
        await fakeEvent({ ParentCollectiveId: collective.id });
        const project = await fakeProject({ ParentCollectiveId: collective.id });
        const existingOrder = await fakeOrder(
          {
            status: OrderStatuses.PAUSED,
            CollectiveId: project.id,
            data: { pausedBy: 'HOST', pausedByFreezeOfHostId: host.id },
          },
          { withSubscription: true },
        );
        // Orders not paused by this host's freeze must not be resumed
        const otherPausedOrders = await Promise.all(
          [
            { pausedBy: 'USER' as const },
            { pausedBy: 'COLLECTIVE' as const },
            { pausedBy: 'HOST' as const }, // e.g. paused when unhosting from a previous host
            { pausedBy: 'HOST' as const, pausedByFreezeOfHostId: (await fakeHost()).id }, // frozen by a previous host
          ].map(data =>
            fakeOrder({ status: OrderStatuses.PAUSED, CollectiveId: project.id, data }, { withSubscription: true }),
          ),
        );

        const mutationParams = {
          action: 'UNFREEZE',
          account: { legacyId: collective.id },
          messageForAccountAdmins: 'Ok, this is <strong>acceptable</strong>...',
          pauseExistingRecurringContributions: true,
          messageForContributors:
            'Dear contributors, we have unfrozen the account. Your recurring contributions will resume shortly.',
        };
        const { data, errors } = await graphqlQueryV2(editAccountFreezeStatusMutation, mutationParams, hostAdmin);
        expect(errors).to.not.exist;

        // Make sure all accounts are unfrozen, features marked as enabled
        expect(data.editAccountFreezeStatus.isFrozen).to.be.false;
        expect(data.editAccountFreezeStatus.features.ALL).to.equal('ACTIVE');
        expect(data.editAccountFreezeStatus.features.RECEIVE_FINANCIAL_CONTRIBUTIONS).to.equal('AVAILABLE');
        expect(data.editAccountFreezeStatus.features.USE_EXPENSES).to.equal('ACTIVE');

        const returnedProject = data.editAccountFreezeStatus.childrenAccounts.nodes.find(
          (a: { type: string }) => a.type === 'PROJECT',
        );
        expect(data.editAccountFreezeStatus.childrenAccounts.nodes).to.have.length(2);
        expect(returnedProject.isFrozen).to.be.false;
        expect(returnedProject.features.ALL).to.equal('ACTIVE');
        expect(returnedProject.features.RECEIVE_FINANCIAL_CONTRIBUTIONS).to.equal('AVAILABLE');
        expect(returnedProject.features.USE_EXPENSES).to.equal('ACTIVE');

        const returnedEvent = data.editAccountFreezeStatus.childrenAccounts.nodes.find(
          (a: { type: string }) => a.type === 'EVENT',
        );
        expect(returnedEvent.isFrozen).to.be.false;
        expect(returnedEvent.features.ALL).to.equal('ACTIVE');
        expect(returnedEvent.features.RECEIVE_FINANCIAL_CONTRIBUTIONS).to.equal('AVAILABLE');
        expect(returnedEvent.features.USE_EXPENSES).to.equal('ACTIVE');

        // Check order
        await existingOrder.reload();
        expect(existingOrder.status).to.equal(OrderStatuses.PAUSED);
        expect(existingOrder.data?.needsAsyncReactivation).to.be.true;
        expect(existingOrder.data?.pausedByFreezeOfHostId).to.not.exist;
        for (const order of otherPausedOrders) {
          await order.reload();
          expect(order.status).to.equal(OrderStatuses.PAUSED);
          expect(order.data?.needsAsyncReactivation).to.not.exist;
        }

        // Check activity
        const activity = (await models.Activity.findOne({
          where: {
            type: ACTIVITY.COLLECTIVE_UNFROZEN,
            UserId: hostAdmin.id,
            CollectiveId: collective.id,
            HostCollectiveId: host.id,
          },
        }))!;

        expect(activity).to.exist;
        expect(activity.data.messageForContributors).to.equal(mutationParams.messageForContributors);

        // Check email
        await waitForCondition(() => sendEmailSpy.callCount === 1);
        expect(sendEmailSpy.args[0][0]).to.equal(collectiveAdmin.email);
        expect(sendEmailSpy.args[0][1]).to.equal(`Important: ${collective.name} has been unfrozen by ${host.name}`);
        expect(sendEmailSpy.args[0][2]).to.include('has unfrozen your Collective');
        expect(sendEmailSpy.args[0][2]).to.include(`Ok, this is &lt;strong&gt;acceptable&lt;/strong&gt;...`); // HTML is not supported (it's a simple textarea). Make sure it's escaped.
      });
    });
  });

  describe('setPolicies', () => {
    const setPoliciesMutation = gql`
      mutation SetPolicies($account: AccountReferenceInput!, $policies: PoliciesInput!) {
        setPolicies(account: $account, policies: $policies) {
          id
          settings
          policies {
            EXPENSE_AUTHOR_CANNOT_APPROVE {
              enabled
            }
          }
        }
      }
    `;

    it('should enable policy', async () => {
      const mutationParams = {
        account: { legacyId: collective.id },
        policies: { [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true } },
      };
      const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, adminUser);
      expect(result.errors).to.not.exist;

      await collective.reload();
      expect(collective.data.policies).to.deep.equal({
        [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true },
        // Expense policies from `expensePolicy` field set at account creation
        [POLICIES.EXPENSE_POLICIES]: {
          grantPolicy: 'Be reasonable',
          invoicePolicy: 'Be reasonable',
          receiptPolicy: 'Be reasonable',
          titlePolicy: '',
        },
      });

      // Check activity
      const activity = (await models.Activity.findOne({
        where: { UserId: adminUser.id, type: ACTIVITY.COLLECTIVE_EDITED },
        order: [['createdAt', 'DESC']],
      }))!;

      expect(activity).to.exist;
      expect(activity.CollectiveId).to.equal(collective.id);
      expect(activity.data).to.containSubset({
        previousData: {
          policies: {
            [POLICIES.EXPENSE_POLICIES]: {
              grantPolicy: 'Be reasonable',
              invoicePolicy: 'Be reasonable',
              receiptPolicy: 'Be reasonable',
              titlePolicy: '',
            },
          },
        },
        newData: {
          policies: {
            [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true },
            [POLICIES.EXPENSE_POLICIES]: {
              grantPolicy: 'Be reasonable',
              invoicePolicy: 'Be reasonable',
              receiptPolicy: 'Be reasonable',
              titlePolicy: '',
            },
          },
        },
      });
    });

    it('should merge with existing policies', async () => {
      const mutationParams = {
        account: { legacyId: collective.id },
        policies: { [POLICIES.COLLECTIVE_MINIMUM_ADMINS]: { numberOfAdmins: 42 } },
      };
      const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, adminUser);
      expect(result.errors).to.not.exist;

      await collective.reload();
      expect(collective.data.policies).to.deep.eq({
        [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true },
        [POLICIES.COLLECTIVE_MINIMUM_ADMINS]: { numberOfAdmins: 42 },
        [POLICIES.EXPENSE_POLICIES]: {
          grantPolicy: 'Be reasonable',
          invoicePolicy: 'Be reasonable',
          receiptPolicy: 'Be reasonable',
          titlePolicy: '',
        },
      });

      // Check activity
      const activity = (await models.Activity.findOne({
        where: { UserId: adminUser.id, type: ACTIVITY.COLLECTIVE_EDITED },
        order: [['createdAt', 'DESC']],
      }))!;

      expect(activity).to.exist;
      expect(activity.CollectiveId).to.equal(collective.id);
      expect(activity.data).to.containSubset({
        previousData: {
          policies: {
            [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true },
            [POLICIES.EXPENSE_POLICIES]: {
              grantPolicy: 'Be reasonable',
              invoicePolicy: 'Be reasonable',
              receiptPolicy: 'Be reasonable',
              titlePolicy: '',
            },
          },
        },
        newData: {
          policies: {
            [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true },
            [POLICIES.COLLECTIVE_MINIMUM_ADMINS]: { numberOfAdmins: 42 },
            [POLICIES.EXPENSE_POLICIES]: {
              grantPolicy: 'Be reasonable',
              invoicePolicy: 'Be reasonable',
              receiptPolicy: 'Be reasonable',
              titlePolicy: '',
            },
          },
        },
      });
    });

    it('should disable policy', async () => {
      const mutationParams = {
        account: { legacyId: collective.id },
        policies: { [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: null, [POLICIES.COLLECTIVE_MINIMUM_ADMINS]: null },
      };
      const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, adminUser);
      expect(result.errors).to.not.exist;

      await collective.reload();
      expect(collective.data.policies).to.deep.equal({
        [POLICIES.EXPENSE_POLICIES]: {
          grantPolicy: 'Be reasonable',
          invoicePolicy: 'Be reasonable',
          receiptPolicy: 'Be reasonable',
          titlePolicy: '',
        },
      });

      // Check activity
      const activity = (await models.Activity.findOne({
        where: { UserId: adminUser.id, type: ACTIVITY.COLLECTIVE_EDITED },
        order: [['createdAt', 'DESC']],
      }))!;

      expect(activity).to.exist;
      expect(activity.CollectiveId).to.equal(collective.id);
      expect(activity.data).to.containSubset({
        newData: {
          policies: {
            [POLICIES.EXPENSE_POLICIES]: {
              grantPolicy: 'Be reasonable',
              invoicePolicy: 'Be reasonable',
              receiptPolicy: 'Be reasonable',
              titlePolicy: '',
            },
          },
        },
        previousData: {
          policies: {
            [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true },
            [POLICIES.COLLECTIVE_MINIMUM_ADMINS]: { numberOfAdmins: 42 },
            [POLICIES.EXPENSE_POLICIES]: {
              grantPolicy: 'Be reasonable',
              invoicePolicy: 'Be reasonable',
              receiptPolicy: 'Be reasonable',
              titlePolicy: '',
            },
          },
        },
      });
    });

    it('should fail if user is not authorized', async () => {
      const mutationParams = {
        account: { legacyId: collective.id },
        policies: { [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true } },
      };
      const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, hostAdminUser);
      expect(result.errors).to.have.lengthOf(1);

      await collective.reload();
      expect(collective.data.policies).to.deep.equal({
        [POLICIES.EXPENSE_POLICIES]: {
          grantPolicy: 'Be reasonable',
          invoicePolicy: 'Be reasonable',
          receiptPolicy: 'Be reasonable',
          titlePolicy: '',
        },
      });
    });

    it('should fail if user is not authorized to remove a policy', async () => {
      // Set the policy first
      await graphqlQueryV2(
        setPoliciesMutation,
        {
          account: { legacyId: collective.id },
          policies: { [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true } },
        },
        adminUser,
      );

      // Try to remove it with `null` from an account that is not an admin of the collective
      const mutationParams = {
        account: { legacyId: collective.id },
        policies: { [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: null },
      };
      const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, hostAdminUser);
      expect(result.errors).to.have.lengthOf(1);
      expect(result.errors![0].message).to.include('You are not allowed to edit the following policies');

      // The policy must be retained
      await collective.reload();
      expect(collective.data.policies![POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]).to.deep.equal({ enabled: true });
    });

    it('should fail if a hosted collective admin tries to remove a policy from its host', async () => {
      const host = await collective.getHostCollective();

      // Set the policy on the host first
      await graphqlQueryV2(
        setPoliciesMutation,
        {
          account: { legacyId: host!.id },
          policies: { [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true } },
        },
        hostAdminUser,
      );

      // Try to remove it with `null` as an admin of the hosted collective
      const mutationParams = {
        account: { legacyId: host!.id },
        policies: { [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: null },
      };
      const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, adminUser);
      expect(result.errors).to.have.lengthOf(1);
      expect(result.errors![0].message).to.include('You need to be an admin of the account or of its host');

      // The policy must be retained
      await host!.reload();
      expect(host!.data.policies![POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]).to.deep.equal({ enabled: true });
    });

    it('should fail if a collective admin tries to remove a host-only policy', async () => {
      // Set the host-only policy first
      await graphqlQueryV2(
        setPoliciesMutation,
        {
          account: { legacyId: collective.id },
          policies: { [POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]: true },
        },
        hostAdminUser,
      );

      // Try to remove it with `null` as a collective admin
      const mutationParams = {
        account: { legacyId: collective.id },
        policies: { [POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]: null },
      };
      const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, adminUser);
      expect(result.errors).to.have.lengthOf(1);
      expect(result.errors![0].message).to.include('You are not allowed to edit the following policies');

      // The policy must be retained
      await collective.reload();
      expect(collective.data.policies![POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]).to.be.true;
    });

    describe('host-only policies', () => {
      const policies = { [POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]: true };

      it('can be set by the admin of the host that approved the account, not by the account admins', async () => {
        const hostAdmin = await fakeUser();
        const collectiveAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const account = await fakeCollective({ admin: collectiveAdmin, HostCollectiveId: host.id });
        const mutationParams = { account: { legacyId: account.id }, policies };

        const resultCollectiveAdmin = await graphqlQueryV2(setPoliciesMutation, mutationParams, collectiveAdmin);
        expect(resultCollectiveAdmin.errors).to.have.lengthOf(1);
        expect(resultCollectiveAdmin.errors![0].message).to.include(
          'You are not allowed to edit the following policies',
        );

        const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, hostAdmin);
        expect(result.errors).to.not.exist;
        await account.reload();
        expect(account.data.policies![POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]).to.be.true;
      });

      it('cannot be set by the admin of a host that has not approved the account yet', async () => {
        const hostAdmin = await fakeUser();
        const collectiveAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin });
        const account = await fakeCollective({ admin: collectiveAdmin, HostCollectiveId: host.id });
        await account.update({ isActive: false, approvedAt: null as unknown as Date });

        const mutationParams = { account: { legacyId: account.id }, policies };
        const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, hostAdmin);
        expect(result.errors).to.have.lengthOf(1);
        expect(result.errors![0].message).to.include(
          'You are not allowed to edit the following policies: COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS',
        );

        await account.reload();
        expect(account.data?.policies?.[POLICIES.COLLECTIVE_ADMINS_CAN_SEE_PAYOUT_METHODS]).to.not.exist;
      });
    });

    describe('should fail for a user who is not an admin, even when the policies do not change', () => {
      const countEditedActivities = () =>
        models.Activity.count({ where: { type: ACTIVITY.COLLECTIVE_EDITED, CollectiveId: collective.id } });

      const cases = {
        'no policies': () => ({}),
        'an unchanged value': () => ({
          [POLICIES.EXPENSE_POLICIES]: collective.data.policies![POLICIES.EXPENSE_POLICIES],
        }),
        'null for a policy that is not set': () => ({ [POLICIES.COLLECTIVE_ADMINS_CAN_REFUND]: null }),
      };

      for (const [name, getPolicies] of Object.entries(cases)) {
        it(`with ${name}`, async () => {
          const activitiesBefore = await countEditedActivities();
          const mutationParams = { account: { legacyId: collective.id }, policies: getPolicies() };
          const result = await graphqlQueryV2(setPoliciesMutation, mutationParams, randomUser);
          expect(result.errors).to.have.lengthOf(1);
          expect(result.errors![0].extensions.code).to.equal('Forbidden');
          expect(await countEditedActivities()).to.equal(activitiesBefore);
        });
      }
    });

    describe('EXPENSE_POLICIES content', () => {
      const setExpensePoliciesMutation = gql`
        mutation SetExpensePolicies($account: AccountReferenceInput!, $policies: PoliciesInput!) {
          setPolicies(account: $account, policies: $policies) {
            id
            expensePolicy
            policies {
              EXPENSE_POLICIES {
                invoicePolicy
                receiptPolicy
                grantPolicy
                titlePolicy
              }
            }
          }
        }
      `;

      const POLICY_KEYS = ['invoicePolicy', 'receiptPolicy', 'grantPolicy', 'titlePolicy'] as const;

      it('expense policies are sanitized when saved', async () => {
        const admin = await fakeUser();
        const account = await fakeCollective({ admin });
        const policies = Object.fromEntries(
          POLICY_KEYS.map(key => [
            key,
            `<div id="policy-box" style="color:red" onclick="x()">Read this ${key}</div><script>x()</script><p><a href="https://example.com">link</a></p>`,
          ]),
        );

        const result = await graphqlQueryV2(
          setExpensePoliciesMutation,
          { account: { legacyId: account.id }, policies: { [POLICIES.EXPENSE_POLICIES]: policies } },
          admin,
        );
        expect(result.errors).to.not.exist;

        await account.reload();
        const returned = result.data.setPolicies.policies.EXPENSE_POLICIES;
        const values = [
          ...POLICY_KEYS.map(key => returned[key]),
          ...POLICY_KEYS.map(key => account.data.policies![POLICIES.EXPENSE_POLICIES][key]),
          result.data.setPolicies.expensePolicy,
        ];
        for (const value of values) {
          expect(value).to.not.include('id=');
          expect(value).to.not.include('style=');
          expect(value).to.not.include('onclick');
          expect(value).to.not.include('<script');
          expect(value).to.include('<a href=');
          expect(value).to.include('>link</a>');
        }

        for (const key of POLICY_KEYS) {
          expect(returned[key]).to.include(`<div>Read this ${key}</div>`);
        }
      });

      it('keeps the content produced by the rich text editor', async () => {
        const admin = await fakeUser();
        const account = await fakeCollective({ admin });
        const editorHtml =
          '<div>Please read <strong>carefully</strong>, <em>before</em> submitting <del>anything</del>.<br>Second line</div>' +
          '<ul><li>First item</li><li>Second item</li></ul>' +
          '<ol><li>Step one</li><li>Step two</li></ol>' +
          '<p>See <a href="https://opencollective.com/help">the docs</a></p>';
        const policies = Object.fromEntries(POLICY_KEYS.map(key => [key, editorHtml]));
        // Line breaks are serialized as self-closing tags, which is equivalent HTML
        const expectedHtml = editorHtml.replace('<br>', '<br />');

        const result = await graphqlQueryV2(
          setExpensePoliciesMutation,
          { account: { legacyId: account.id }, policies: { [POLICIES.EXPENSE_POLICIES]: policies } },
          admin,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.setPolicies.policies.EXPENSE_POLICIES).to.deep.equal(
          Object.fromEntries(POLICY_KEYS.map(key => [key, expectedHtml])),
        );
        expect(result.data.setPolicies.expensePolicy).to.equal(expectedHtml);
      });

      it('keeps null and empty values', async () => {
        const admin = await fakeUser();
        const account = await fakeCollective({ admin });
        const policies = { invoicePolicy: '', receiptPolicy: null, grantPolicy: 'Be reasonable' };

        const result = await graphqlQueryV2(
          setExpensePoliciesMutation,
          { account: { legacyId: account.id }, policies: { [POLICIES.EXPENSE_POLICIES]: policies } },
          admin,
        );
        expect(result.errors).to.not.exist;

        await account.reload();
        expect(account.data.policies![POLICIES.EXPENSE_POLICIES]).to.deep.equal(policies);
      });
    });

    describe('TAX_FORM_THRESHOLDS policy', () => {
      const setTaxFormThresholdsMutation = gql`
        mutation SetPolicies($account: AccountReferenceInput!, $policies: PoliciesInput!) {
          setPolicies(account: $account, policies: $policies) {
            id
            policies {
              TAX_FORM_THRESHOLDS {
                US
                NON_US
                includePayPalExpenses
              }
            }
          }
        }
      `;

      it('should fail if host does not have access to TAX_FORMS feature', async () => {
        const otherHost = await fakeActiveHost({ admin: hostAdminUser, countryISO: 'FR' });
        const mutationParams = {
          account: { legacyId: otherHost.id },
          policies: { [POLICIES.TAX_FORM_THRESHOLDS]: { US: 0, NON_US: 50000 } },
        };
        const result = await graphqlQueryV2(setTaxFormThresholdsMutation, mutationParams, hostAdminUser);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('This feature is not supported for your account');
      });

      it('should fail if threshold is negative', async () => {
        const usHost = await fakeActiveHost({
          admin: hostAdminUser,
          countryISO: 'US',
        });
        await fakePlatformSubscription({
          CollectiveId: usHost.id,
          plan: { features: { [FEATURE.TAX_FORMS]: true } },
        });
        const mutationParams = {
          account: { legacyId: usHost.id },
          policies: { [POLICIES.TAX_FORM_THRESHOLDS]: { US: -100 } },
        };
        const result = await graphqlQueryV2(setTaxFormThresholdsMutation, mutationParams, hostAdminUser);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.include('US threshold must be greater than or equal to 0');
      });

      it('should succeed for host with TAX_FORMS feature', async () => {
        const usHost = await fakeActiveHost({
          admin: hostAdminUser,
          countryISO: 'US',
        });
        await fakePlatformSubscription({
          CollectiveId: usHost.id,
          plan: { features: { [FEATURE.TAX_FORMS]: true } },
        });
        const mutationParams = {
          account: { legacyId: usHost.id },
          policies: { [POLICIES.TAX_FORM_THRESHOLDS]: { US: 0, NON_US: 100000, includePayPalExpenses: false } },
        };
        const result = await graphqlQueryV2(setTaxFormThresholdsMutation, mutationParams, hostAdminUser);
        expect(result.errors).to.not.exist;
        expect(result.data.setPolicies.policies.TAX_FORM_THRESHOLDS).to.deep.equal({
          US: 0,
          NON_US: 100000,
          includePayPalExpenses: false,
        });

        await usHost.reload();
        expect(usHost.data.policies!.TAX_FORM_THRESHOLDS).to.deep.equal({
          US: 0,
          NON_US: 100000,
          includePayPalExpenses: false,
        });
      });
    });
  });

  describe('sendMessage', () => {
    const sendMessageMutation = gql`
      mutation SendMessage($account: AccountReferenceInput!, $message: NonEmptyString!, $subject: String) {
        sendMessage(account: $account, message: $message, subject: $subject) {
          success
        }
      }
    `;

    const message = 'Hello collective, I am reaching out to you for testing purposes.';

    let sandbox: SinonSandbox,
      sendEmailSpy: SinonSpy,
      collectiveWithContact: Collective,
      collectiveWithoutContact: Collective;

    before(async () => {
      await resetCaches();
      sandbox = createSandbox();
      collectiveWithContact = await fakeCollective({
        name: 'Test Collective',
        slug: 'test-collective-with-contact',
        admin: adminUser,
        settings: { features: { contactForm: true } },
      });
      collectiveWithoutContact = await fakeCollective({
        admin: adminUser,
        settings: { features: { contactForm: false } },
      });

      sendEmailSpy = sandbox.spy(emailLib, 'sendMessage');
    });

    after(() => sandbox.restore());

    afterEach(() => {
      sendEmailSpy.resetHistory();
    });

    it('sends the message by email', async () => {
      const result = await graphqlQueryV2(
        sendMessageMutation,
        {
          account: { id: idEncode(collectiveWithContact.id, 'account') },
          message,
          subject: 'Testing',
        },
        randomUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      expect(result.data.sendMessage.success).to.equal(true);

      await waitForCondition(() => sendEmailSpy.callCount === 1);
      expect(sendEmailSpy.callCount).to.equal(1);
      expect(sendEmailSpy.args[0][1]).to.equal(
        `New message from ${randomUser.collective!.name} on Open Collective: Testing`,
      );
      expect(sendEmailSpy.args[0][2]).to.include(message);
    });

    it('cannot inject code in the email (XSS)', async () => {
      const code = '<script>console.log("XSS")</script>';
      const xssUser = await fakeUser(null as unknown as undefined, { name: 'Tester', slug: 'tester' });
      const result = await graphqlQueryV2(
        sendMessageMutation,
        {
          account: { id: idEncode(collectiveWithContact.id, 'account') },
          message: message + code,
          subject: 'Testing',
        },
        xssUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.sendMessage.success).to.equal(true);

      await waitForCondition(() => sendEmailSpy.callCount === 1);

      const expectedMessage = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
  <title></title>
  <style>
@media only screen and (min-device-width: 601px) {
  .content {
    width: 600px !important;
  }
}
.btn.blue:hover {
  background: linear-gradient(180deg,#297EFF 0%,#1869F5 100%);
  background-color: #297EFF;
  border-color: #297EFF;
  color: #FFFFFF;
}
</style>
</head>
<body margin="0" padding="0" yahoo style="margin: 0; padding: 0; min-width: 100%;">

<table bgcolor="white" border="0" cellpadding="0" cellspacing="0" width="100%" style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;box-sizing:border-box;font-size:14px;"><tr><td align="center" valign="top">
  <!--[if (gte mso 9)|(IE)]>
    <table width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td>
  <![endif]-->
  <table class="content" border="0" width="100%" cellpadding="0" cellspacing="0" style="width: 100%; max-width: 600px; padding: 0 10px;">
    <tr>
      <td></td>
      <td>

<p style="color: #494B4D; font-family: 'Helvetica Neue',Helvetica,Arial,sans-serif; line-height: 18px; font-size: 17px; padding: 1em;">
  Hi Test Collective,
  <br><br>
  <a href="http://localhost:3000/tester" style="text-decoration: none; color: #297EFF;">Tester</a> just sent a message to <a href="http://localhost:3000/test-collective-with-contact" style="text-decoration: none; color: #297EFF;">Test Collective</a> on Open
  Collective. Simply reply to this email to reply to the sender.
</p>

<table style="width: 100%;">
  <tbody>
    <tr>
      <td style="border: 1px solid #e8edee; border-radius: 6px; padding: 1em;">
        <br>
          <p style="color: #494B4D; font-family: 'Helvetica Neue',Helvetica,Arial,sans-serif; line-height: 18px; font-size: 18px; font-weight: bold;">Subject</p>
          <blockquote style="color: #6a737d;font-size: 16px;text-align: left;padding: 0.5em 0.75em;margin: 1em 0;border-left: 3px solid #e4e4e4;white-space: pre-line;">Testing</blockquote>
          <br>
        <p style="color: #494B4D; font-family: 'Helvetica Neue',Helvetica,Arial,sans-serif; line-height: 18px; font-size: 18px; font-weight: bold;">Message</p>
        <blockquote style="color: #6a737d;font-size: 16px;text-align: left;padding: 0.5em 0.75em;margin: 1em 0;border-left: 3px solid #e4e4e4;white-space: pre-line;">Hello collective, I am reaching out to you for testing purposes.</blockquote>
      </td>
    </tr>
  </tbody>
</table>

<p style="color: #494B4D; font-family: 'Helvetica Neue',Helvetica,Arial,sans-serif; font-size: 14px; line-height: 18px;">If this message is spam, please forward it to <a href="mailto:support@opencollective.com" style="text-decoration: none; color: #297EFF;">support@opencollective.com</a>.</p>

</td>
</tr>
<tr>
  <td colspan="3" height="40"></td>
</tr>
<tr>
  <td colspan="3" align="center">
    <table width="100%">
      <tr>
        <td></td>
        <td width="200">
          <a href="http://localhost:3000" style="text-decoration: none; color: #297EFF;">
            <img width="220" height="28" src="http://localhost:3000/static/images/email/logo-email-footer@2x.png" style="max-width: 100%;">
          </a>
        </td>
        <td></td>
      </tr>
    </table>
  </td>
</tr>
<tr>
  <td colspan="3" align="center" style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;box-sizing:border-box;font-size:12px;color:#999;">
    We can do great things together<br><br>

    Come chat with us on our public
    <a href="https://discord.opencollective.com" style="text-decoration: none; color: #297EFF;">Discord</a>.
    <br><br>
    Made with ❤️ from <a href="https://documentation.opencollective.com/our-organization/our-team" style="text-decoration: none; color: #297EFF;">all over the world</a>
  </td>
</tr>
<tr>
  <td colspan="3" height="10"></td>
</tr>
</table><!-- 600px width content table -->

<!--[if (gte mso 9)|(IE)]>
  </td></tr></table>
<![endif]-->

</td>
</tr>
</table><!-- 100% width table -->
<!-- OpenCollective.com -->
</body>

</html>`;

      expect(sendEmailSpy.callCount).to.equal(1);
      expect(sendEmailSpy.args[0][1]).to.equal(`New message from Tester on Open Collective: Testing`);
      expect(sendEmailSpy.args[0][2]).to.equal(expectedMessage);
    });

    it('returns an error if not authenticated', async () => {
      const result = await graphqlQueryV2(sendMessageMutation, {
        account: { id: idEncode(collectiveWithContact.id, 'account') },
        message,
      });
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('returns an error if collective cannot be contacted', async () => {
      const result = await graphqlQueryV2(
        sendMessageMutation,
        {
          account: { id: idEncode(collectiveWithoutContact.id, 'account') },
          message,
        },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].message).to.equal(`You can't contact this account`);
    });

    it('returns an error if the feature is blocked for user', async () => {
      const userWithoutContact = await fakeUser();
      await userWithoutContact.limitFeature(FEATURE.CONTACT_COLLECTIVE, 'Sent spam');

      const result = await graphqlQueryV2(
        sendMessageMutation,
        {
          account: { id: idEncode(collectiveWithContact.id, 'account') },
          message,
        },
        userWithoutContact,
      );

      expect(result.errors).to.have.length(1);
      expect(result.errors![0].message).to.equal(
        'You are not authorized to contact Collectives. Please contact support@opencollective.com if you think this is an error.',
      );

      // Stores the reason
      await userWithoutContact.reload();
      const limitReasons = userWithoutContact.data.limitReasons as Array<Record<string, unknown>>;
      expect(limitReasons.length).to.eq(1);
      expect(limitReasons[0].reason).to.eq('Sent spam');
      expect(limitReasons[0].feature).to.eq('CONTACT_COLLECTIVE');
    });

    it('returns an error if the message is invalid', async () => {
      const result = await graphqlQueryV2(
        sendMessageMutation,
        {
          account: { id: idEncode(collectiveWithContact.id, 'account') },
          message: 'short',
        },
        randomUser,
      );
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].message).to.equal('Message is too short');
    });
  });

  describe('createWebAuthnRegistrationOptions', () => {
    it('must be authenticated', async () => {
      const result = await graphqlQueryV2(createWebAuthnRegistrationOptionsMutation, {
        account: { id: idEncode(adminUser.collective!.id, 'account') },
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].extensions.code).to.equal('Unauthorized');
    });

    it('must be admin', async () => {
      const result = await graphqlQueryV2(
        createWebAuthnRegistrationOptionsMutation,
        {
          account: { id: idEncode(adminUser.collective!.id, 'account') },
        },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You are authenticated but forbidden to perform this action/);
    });

    it('cannot be used with non-session tokens', async () => {
      await expectTwoFactorMutationsToRejectTokens(createWebAuthnRegistrationOptionsMutation, user => ({
        account: { id: idEncode(user.collective!.id, 'account') },
      }));
    });

    it('creates a public key request options', async () => {
      const result = await graphqlQueryV2(
        createWebAuthnRegistrationOptionsMutation,
        {
          account: { id: idEncode(adminUser.collective!.id, 'account') },
        },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.createWebAuthnRegistrationOptions).to.containSubset({
        attestation: 'direct',
        excludeCredentials: [],
        pubKeyCredParams: [
          {
            alg: -7,
            type: 'public-key',
          },
          {
            alg: -8,
            type: 'public-key',
          },
          {
            alg: -257,
            type: 'public-key',
          },
        ],
        rp: {
          id: 'localhost',
          name: '[Test] Open Collective',
        },
        user: {
          displayName: 'Admin Name',
          name: adminUser.collective!.slug,
        },
      });
    });
  });

  describe('duplicateAccount', () => {
    it('must be authenticated', async () => {
      const result = await graphqlQueryV2(duplicateAccountMutation, { account: { legacyId: collective.id } });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('must be an admin of the collective to duplicate', async () => {
      const result = await graphqlQueryV2(
        duplicateAccountMutation,
        { account: { legacyId: collective.id } },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'You need to be logged in as an Admin of the account to duplicate it.',
      );
    });

    it('only works with certain types', async () => {
      const vendor = await fakeCollective({ type: CollectiveType.VENDOR, admin: adminUser });
      const result = await graphqlQueryV2(duplicateAccountMutation, { account: { legacyId: vendor.id } }, adminUser);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('VENDOR accounts cannot be duplicated.');
    });

    it('duplicates the account with the requested slug', async () => {
      const newSlug = randStr();
      const result = await graphqlQueryV2(
        duplicateAccountMutation,
        { account: { legacyId: collective.id }, newSlug },
        adminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.duplicateAccount.legacyId).to.not.equal(collective.id);
      expect(result.data.duplicateAccount.slug).to.equal(newSlug);
    });

    it('duplicates the account with an auto-generated slug based on the existing one', async () => {
      const result = await graphqlQueryV2(
        duplicateAccountMutation,
        { account: { legacyId: collective.id } },
        adminUser,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.duplicateAccount.legacyId).to.not.equal(collective.id);
      expect(result.data.duplicateAccount.slug).to.match(/^bushwick.*/);
    });

    it('duplicates the account and its basic information', async () => {
      const result = await graphqlQueryV2(
        duplicateAccountMutation,
        { account: { legacyId: collective.id } },
        adminUser,
      );
      expect(result.errors).to.not.exist;
      const duplicate = (await models.Collective.findByPk(result.data.duplicateAccount.legacyId))!;
      expect(duplicate.dataValues).to.containSubset({
        name: collective.name,
        description: collective.description,
        longDescription: collective.longDescription,
        website: collective.website,
        countryISO: collective.countryISO,
        tags: collective.tags,
        type: collective.type,
        data: { duplicatedFromCollectiveId: collective.id },
      });

      // Admins should not be copied by default
      const admins = await duplicate.getAdminUsers();
      expect(admins).to.have.length(1); // Remote user should be carried over in any case
      expect(admins[0].id).to.equal(adminUser.id);

      // Tiers should not be copied by default
      expect(await duplicate.getTiers()).to.be.empty;

      // Location should always be copied
      const location = await collective.getLocation();
      const duplicateLocation = await duplicate.getLocation();
      expect(duplicateLocation).to.exist;
      expect(duplicateLocation.address).to.equal(location.address);
      expect(duplicateLocation.country).to.equal(location.country);
      expect(duplicateLocation.lat).to.equal(location.lat);
      expect(duplicateLocation.long).to.equal(location.long);
    });

    it('connects the accounts', async () => {
      const result = await graphqlQueryV2(
        duplicateAccountMutation,
        { account: { legacyId: collective.id }, connect: true },
        adminUser,
      );

      expect(result.errors).to.not.exist;
      const duplicate = (await models.Collective.findByPk(result.data.duplicateAccount.legacyId))!;
      const member = await models.Member.findOne({
        where: {
          role: MemberRoles.CONNECTED_COLLECTIVE,
          MemberCollectiveId: collective.id,
          CollectiveId: duplicate.id,
        },
      });

      expect(member).to.exist;
    });

    it('duplicates the account and its requested associations', async () => {
      const result = await graphqlQueryV2(
        duplicateAccountMutation,
        {
          account: { legacyId: collective.id },
          include: {
            admins: true,
            tiers: true,
          },
        },
        adminUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const duplicate = (await models.Collective.findByPk(result.data.duplicateAccount.legacyId))!;
      const admins = await duplicate.getAdminUsers();
      expect(admins).to.have.length(2);
      expect(admins.map(u => u.id)).to.include(adminUser.id);
      expect(admins.map(u => u.id)).to.include(secondAdminUser.id);
      const tiers = await duplicate.getTiers();
      expect(tiers.map(t => t.description)).to.include('Tier 1 to be copied');
    });

    it('duplicates children events and projects', async () => {
      const result = await graphqlQueryV2(
        duplicateAccountMutation,
        {
          account: { legacyId: collective.id },
          include: {
            events: true,
            projects: true,
          },
        },
        adminUser,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const duplicate = (await models.Collective.findByPk(result.data.duplicateAccount.legacyId))!;
      const newChildren = await duplicate.getChildren();
      expect(newChildren).to.have.length(2);
      expect(newChildren.map(c => c.type)).to.include(CollectiveType.EVENT);
      expect(newChildren.map(c => c.type)).to.include(CollectiveType.PROJECT);
      expect(newChildren.map(c => c.isActive)).to.deep.eq([false, false]); // We're not marking the projects as active by default to prevent bypassing the host process
      const duplicatedEvent = newChildren.find(c => c.type === CollectiveType.EVENT)!;
      const originalEventId = duplicatedEvent.data.duplicatedFromCollectiveId as number;
      const originalEvent = (await models.Collective.findByPk(originalEventId))!;

      // The slug for duplicated event should be the same expect for the last part of each (random string)
      expect(duplicatedEvent.slug).to.not.equal(originalEvent.slug);
      const getSlugWithoutRandom = (slug: string) => slug.split('-').slice(0, -1).join('-');
      expect(getSlugWithoutRandom(duplicatedEvent.slug)).to.equal(getSlugWithoutRandom(originalEvent.slug));
    });
  });

  describe('editTwoFactorAuthenticationMethod', () => {
    const editTwoFactorAuthenticationMethodMutation = gql`
      mutation EditTwoFactorAuthenticationMethod(
        $userTwoFactorMethod: UserTwoFactorMethodReferenceInput!
        $name: String!
      ) {
        editTwoFactorAuthenticationMethod(userTwoFactorMethod: $userTwoFactorMethod, name: $name) {
          id
          hasTwoFactorAuth
          twoFactorMethods {
            id
            method
            name
            createdAt
            description
            icon
          }
        }
      }
    `;

    it('needs to be a valid ID', async () => {
      const result = await graphqlQueryV2(
        editTwoFactorAuthenticationMethodMutation,
        {
          userTwoFactorMethod: { id: 'invalid' },
          name: 'New name',
        },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('Invalid user-two-factor-method id: invalid');
    });

    it('must be authenticated', async () => {
      const twoFactorMethod = await fakeUserTwoFactorMethod();
      const result = await graphqlQueryV2(editTwoFactorAuthenticationMethodMutation, {
        userTwoFactorMethod: { id: idEncode(twoFactorMethod.id, 'user-two-factor-method') },
        name: 'New name',
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('must be an admin of the account', async () => {
      const twoFactorMethod = await fakeUserTwoFactorMethod();
      const result = await graphqlQueryV2(
        editTwoFactorAuthenticationMethodMutation,
        {
          userTwoFactorMethod: { id: idEncode(twoFactorMethod.id, 'user-two-factor-method') },
          name: 'New name',
        },
        randomUser,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You are authenticated but forbidden to perform this action');
    });

    it('edits the name of the method', async () => {
      const user = await fakeUser();
      const method = await fakeUserTwoFactorMethod({ UserId: user.id });
      const result = await graphqlQueryV2(
        editTwoFactorAuthenticationMethodMutation,
        {
          userTwoFactorMethod: { id: idEncode(method.id, 'user-two-factor-method') },
          name: 'New name',
        },
        user,
      );
      expect(result.errors).to.not.exist;
      expect(result.data.editTwoFactorAuthenticationMethod.hasTwoFactorAuth).to.eq(true);
      expect(result.data.editTwoFactorAuthenticationMethod.twoFactorMethods).to.have.lengthOf(1);
      expect(result.data.editTwoFactorAuthenticationMethod.twoFactorMethods[0].name).to.equal('New name');
    });

    it('cannot be used with non-session tokens', async () => {
      let method: Awaited<ReturnType<typeof fakeUserTwoFactorMethod>>;
      await expectTwoFactorMutationsToRejectTokens(
        editTwoFactorAuthenticationMethodMutation,
        () => ({
          userTwoFactorMethod: { id: idEncode(method.id, 'user-two-factor-method') },
          name: 'Hacked name',
        }),
        async user => {
          method = await fakeUserTwoFactorMethod({ UserId: user.id, name: 'Authenticator' });
        },
      );

      await method!.reload();
      expect(method!.name).to.equal('Authenticator');
    });
  });

  describe('regenerateRecoveryCodes', () => {
    it('cannot be used with non-session tokens', async () => {
      let initialRecoveryCodes;
      const user = await expectTwoFactorMutationsToRejectTokens(
        regenerateRecoveryCodesMutation,
        () => ({}),
        async user => {
          await fakeUserTwoFactorMethod({ UserId: user.id });
          initialRecoveryCodes = [crypto.hash('initial-code-1'), crypto.hash('initial-code-2')];
          await user.update({ twoFactorAuthRecoveryCodes: initialRecoveryCodes });
        },
      );

      await user.reload();
      expect(user.twoFactorAuthRecoveryCodes).to.deep.equal(initialRecoveryCodes);
    });
  });

  describe('convertAccountToOrganization', () => {
    const convertAccountToOrganizationMutation = gql`
      mutation ConvertAccountToOrganization($account: AccountReferenceInput!, $hasMoneyManagement: Boolean) {
        convertAccountToOrganization(account: $account, hasMoneyManagement: $hasMoneyManagement) {
          id
          type
          isHost
          isActive
          settings
        }
      }
    `;

    it('must be authenticated', async () => {
      const collective = await fakeCollective();
      const result = await graphqlQueryV2(convertAccountToOrganizationMutation, {
        account: { legacyId: collective.id },
      });

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You need to be logged in to manage account.');
    });

    it('must be admin of the account', async () => {
      const collective = await fakeCollective();
      const result = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        randomUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You are authenticated but forbidden to perform this action');
    });

    it('must not be hosted', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user });
      const result = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal("Can't convert an hosted Collective.");
    });

    it('must not be archived', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({
        admin: user,
        HostCollectiveId: null,
        deactivatedAt: new Date(),
        isActive: false,
      });

      const result = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal("Can't convert an archived account. Please unarchive it first.");

      // Verify the account was left untouched
      await collective.reload();
      expect(collective.type).to.equal(CollectiveType.COLLECTIVE);
    });

    it('converts a COLLECTIVE that is not active', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user, HostCollectiveId: null, isActive: false });

      expect(collective.deactivatedAt).to.not.exist;

      const result = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.convertAccountToOrganization.type).to.equal('ORGANIZATION');

      await collective.reload();
      expect(collective.type).to.equal(CollectiveType.ORGANIZATION);
    });

    it('converts a COLLECTIVE to ORGANIZATION', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user, HostCollectiveId: null });

      expect(collective.type).to.equal(CollectiveType.COLLECTIVE);

      const result = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.convertAccountToOrganization.type).to.equal('ORGANIZATION');

      // Verify in database
      await collective.reload();
      expect(collective.type).to.equal(CollectiveType.ORGANIZATION);

      // Check activity
      const activity = (await models.Activity.findOne({
        where: {
          UserId: user.id,
          type: ACTIVITY.COLLECTIVE_CONVERTED_TO_ORGANIZATION,
          CollectiveId: collective.id,
        },
      }))!;

      expect(activity).to.exist;
      expect(activity.data.collective).to.exist;
    });

    it('activates money management when requested', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user, HostCollectiveId: null });

      expect(collective.hasMoneyManagement).to.be.false;

      const result = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
          hasMoneyManagement: true,
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.convertAccountToOrganization.type).to.equal('ORGANIZATION');
      expect(result.data.convertAccountToOrganization.isHost).to.be.true;
      expect(result.data.convertAccountToOrganization.isActive).to.be.true;

      // Verify in database
      await collective.reload();
      expect(collective.type).to.equal(CollectiveType.ORGANIZATION);
      expect(collective.hasMoneyManagement).to.be.true;
      expect(collective.isActive).to.be.true;
    });

    it('does not activate money management by default', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user, HostCollectiveId: null });

      expect(collective.hasMoneyManagement).to.be.false;

      const result = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.convertAccountToOrganization.type).to.equal('ORGANIZATION');
      expect(result.data.convertAccountToOrganization.isHost).to.be.false;

      // Verify in database
      await collective.reload();
      expect(collective.hasMoneyManagement).to.be.false;
    });

    it('allows root users to convert any account', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user, HostCollectiveId: null });
      const rootUser = await fakeUser({ data: { isRoot: true } });

      const platform = await getOrCreatePlatformAccount();
      await fakeMember({ MemberCollectiveId: rootUser.CollectiveId, CollectiveId: platform.id, role: roles.ADMIN });

      const scopedResult = await oAuthGraphqlQueryV2(
        convertAccountToOrganizationMutation,
        { account: { legacyId: collective.id } },
        await fakeUserToken({ user: rootUser, scope: ['account'] }),
      );
      expect(scopedResult.errors).to.not.be.empty;
      expect(scopedResult.errors![0].extensions.code).to.equal('Forbidden');
      expect(scopedResult.errors![0].message).to.equal('The User Token is not allowed for operations in scope "root".');
      expect((await collective.reload()).type).to.equal(CollectiveType.COLLECTIVE);

      const result = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        rootUser,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.convertAccountToOrganization.type).to.equal('ORGANIZATION');

      await collective.reload();
      expect(collective.type).to.equal(CollectiveType.ORGANIZATION);
    });

    it('enforces 2FA when enabled on account', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });

      const collective = await fakeCollective({ admin: user, HostCollectiveId: null });

      // Try without 2FA token
      const resultWithout2FA = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        user,
      );

      expect(resultWithout2FA.errors).to.exist;
      expect(resultWithout2FA.errors![0].extensions.code).to.equal('2FA_REQUIRED');

      // Try with valid 2FA token
      const twoFactorAuthenticatorCode = generateSync({ secret });

      const resultWith2FA = await graphqlQueryV2(
        convertAccountToOrganizationMutation,
        {
          account: { legacyId: collective.id },
        },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `totp ${twoFactorAuthenticatorCode}`,
        },
      );

      expect(resultWith2FA.errors).to.not.exist;
      expect(resultWith2FA.data.convertAccountToOrganization.type).to.equal('ORGANIZATION');
    });

    describe('with new pricing enabled', () => {
      const defaultNewPricing = config.features.newPricing;

      before(() => {
        config.features.newPricing = true;
      });

      after(() => {
        config.features.newPricing = defaultNewPricing;
      });

      it('provisions a discover plan subscription', async () => {
        const user = await fakeUser();
        const collective = await fakeCollective({ admin: user, HostCollectiveId: null });

        const result = await graphqlQueryV2(
          convertAccountToOrganizationMutation,
          { account: { legacyId: collective.id }, hasMoneyManagement: true },
          user,
        );

        expect(result.errors).to.not.exist;

        const subscription = (await models.PlatformSubscription.findOne({ where: { CollectiveId: collective.id } }))!;
        expect(subscription).to.exist;
        expect(subscription.plan.id).to.equal(PlatformSubscriptionTiers[0].id);
        // Since the subscription starts today, it is immediately provisioned
        expect(subscription.featureProvisioningStatus).to.equal('PROVISIONED');
      });
    });
  });

  describe('editAccount', () => {
    const editAccountMutation = gql`
      mutation EditAccount($account: AccountUpdateInput!) {
        editAccount(account: $account) {
          id
          isUSEntity
        }
      }
    `;

    describe('profile created without a name (`/users/signup`)', () => {
      const completeProfileMutation = gql`
        mutation CompleteProfile($account: AccountUpdateInput!) {
          editAccount(account: $account) {
            id
            slug
            name
          }
        }
      `;

      // As `/users/signup` does: no name, so the profile gets a placeholder name and a `user-…` slug
      const createUserWithoutName = async () => {
        const user = await models.User.create({
          email: randEmail(),
          confirmedAt: new Date(),
        } as InferCreationAttributes<User>);
        const collective = await user.createCollective({ data: { requiresProfileCompletion: true } });
        await user.update({ CollectiveId: collective.id });
        return { user, collective };
      };

      // Profiles created before the placeholder changed are named "incognito", with an `incognito-…` slug
      const createLegacyUserWithoutName = async () => {
        const { user, collective } = await createUserWithoutName();
        await collective.update({ name: 'incognito', slug: `incognito-${randStr().toLowerCase().slice(0, 8)}` });
        return { user, collective };
      };

      it('derives the slug from the name when the profile is completed', async () => {
        const { user, collective } = await createUserWithoutName();
        expect(collective.name).to.equal('user');
        expect(collective.slug).to.match(/^user-/);

        const result = await graphqlQueryV2(
          completeProfileMutation,
          { account: { id: idEncode(collective.id, 'account'), name: 'Jane Newslug' } },
          user,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editAccount.slug).to.match(/^jane-newslug/);
      });

      it('derives the slug from the name for a legacy "incognito" profile', async () => {
        const { user, collective } = await createLegacyUserWithoutName();
        expect(collective.slug).to.match(/^incognito-/);

        const result = await graphqlQueryV2(
          completeProfileMutation,
          { account: { id: idEncode(collective.id, 'account'), name: 'Jane Slugtest' } },
          user,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editAccount.slug).to.match(/^jane-slugtest/);
        await collective.reload();
        expect(collective.slug).to.match(/^jane-slugtest/);
        expect(collective.data.requiresProfileCompletion).to.be.false;
      });

      it('keeps the slug when the name is not set', async () => {
        for (const create of [createUserWithoutName, createLegacyUserWithoutName]) {
          const { user, collective } = await create();
          const initialSlug = collective.slug;

          const result = await graphqlQueryV2(
            completeProfileMutation,
            { account: { id: idEncode(collective.id, 'account'), legalName: 'Jane Legal Slugtest' } },
            user,
          );
          expect(result.errors).to.not.exist;
          expect(result.data.editAccount.slug).to.equal(initialSlug);
        }
      });
    });

    describe('legacyId reference and backgroundImage', () => {
      const editMutation = gql`
        mutation EditAccountLegacy($account: AccountUpdateInput!) {
          editAccount(account: $account) {
            id
            description
          }
        }
      `;

      it('edits an account referenced by legacyId', async () => {
        const admin = await fakeUser();
        const account = await fakeCollective({ admin });
        const result = await graphqlQueryV2(
          editMutation,
          { account: { legacyId: account.id, description: 'Edited by legacy id' } },
          admin,
        );
        expect(result.errors).to.not.exist;
        expect((await account.reload()).description).to.equal('Edited by legacy id');
      });

      it('fails when neither id nor legacyId is given, or when both are', async () => {
        const admin = await fakeUser();
        const account = await fakeCollective({ admin });

        const neither = await graphqlQueryV2(editMutation, { account: { description: 'Nope' } }, admin);
        expect(neither.errors).to.exist;
        expect(neither.errors![0].message).to.match(/Exactly one of `id` or `legacyId`/);

        const both = await graphqlQueryV2(
          editMutation,
          { account: { id: idEncode(account.id, 'account'), legacyId: account.id, description: 'Nope' } },
          admin,
        );
        expect(both.errors).to.exist;
        expect(both.errors![0].message).to.match(/Exactly one of `id` or `legacyId`/);
        expect((await account.reload()).description).to.not.equal('Nope');

        // A falsy legacyId still counts as given
        const zero = await graphqlQueryV2(
          editMutation,
          { account: { id: idEncode(account.id, 'account'), legacyId: 0, description: 'Nope' } },
          admin,
        );
        expect(zero.errors).to.exist;
        expect(zero.errors![0].message).to.match(/Exactly one of `id` or `legacyId`/);
        expect((await account.reload()).description).to.not.equal('Nope');
      });

      it('records the saved contribution policy in the activity, not the submitted one', async () => {
        const admin = await fakeUser();
        const account = await fakeCollective({ admin, contributionPolicy: null });
        const result = await graphqlQueryV2(
          editMutation,
          { account: { legacyId: account.id, contributionPolicy: '', description: 'With an empty policy' } },
          admin,
        );
        expect(result.errors).to.not.exist;
        expect((await account.reload()).contributionPolicy).to.be.null;
        const activity = await models.Activity.findOne({
          where: { CollectiveId: account.id, type: ACTIVITY.COLLECTIVE_EDITED },
          order: [['id', 'DESC']],
        });
        expect(activity.data.newData).to.not.have.property('contributionPolicy');
        expect(activity.data.newData.description).to.equal('With an empty policy');
      });

      it('sets and clears the background image', async () => {
        const admin = await fakeUser();
        const account = await fakeCollective({ admin });
        const backgroundImage = 'https://opencollective.com/static/images/default-background.png';

        const setResult = await graphqlQueryV2(
          editMutation,
          { account: { legacyId: account.id, backgroundImage } },
          admin,
        );
        expect(setResult.errors).to.not.exist;
        expect((await account.reload()).backgroundImage).to.equal(backgroundImage);

        const clearResult = await graphqlQueryV2(
          editMutation,
          { account: { legacyId: account.id, backgroundImage: null } },
          admin,
        );
        expect(clearResult.errors).to.not.exist;
        expect((await account.reload()).backgroundImage).to.be.null;
      });

      it('sets and clears the contribution policy', async () => {
        const admin = await fakeUser();
        const account = await fakeCollective({ admin });

        const setResult = await graphqlQueryV2(
          editMutation,
          { account: { legacyId: account.id, contributionPolicy: 'Be kind' } },
          admin,
        );
        expect(setResult.errors).to.not.exist;
        expect((await account.reload()).contributionPolicy).to.equal('Be kind');

        const clearResult = await graphqlQueryV2(
          editMutation,
          { account: { legacyId: account.id, contributionPolicy: null } },
          admin,
        );
        expect(clearResult.errors).to.not.exist;
        expect((await account.reload()).contributionPolicy).to.be.null;
      });

      it('refuses non-admins', async () => {
        const account = await fakeCollective({ admin: await fakeUser() });
        const result = await graphqlQueryV2(
          editMutation,
          { account: { legacyId: account.id, description: 'Hacked' } },
          await fakeUser(),
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Forbidden');
        expect((await account.reload()).description).to.not.equal('Hacked');
      });
    });

    it('requires root scope to edit an unrelated account', async () => {
      const root = await fakeUser({ data: { isRoot: true } });
      const platform = await getOrCreatePlatformAccount();
      await fakeMember({ MemberCollectiveId: root.CollectiveId, CollectiveId: platform.id, role: roles.ADMIN });
      const collective = await fakeCollective({ admin: await fakeUser() });
      const variables = { account: { id: idEncode(collective.id, 'account'), isUSEntity: true } };

      const rejected = await oAuthGraphqlQueryV2(
        editAccountMutation,
        variables,
        await fakeUserToken({ user: root, scope: ['account'] }),
      );
      expect(rejected.errors).to.not.be.empty;
      expect(rejected.errors![0].extensions.code).to.equal('Forbidden');
      expect(rejected.errors![0].message).to.equal('The User Token is not allowed for operations in scope "root".');
      expect((await collective.reload()).data?.isUSEntity).to.be.undefined;

      const allowed = await oAuthGraphqlQueryV2(
        editAccountMutation,
        variables,
        await fakeUserToken({ user: root, scope: ['account', 'root'] }),
      );
      expect(allowed.errors).to.not.exist;
      expect((await collective.reload()).data.isUSEntity).to.be.true;
    });

    it('allows a root user to edit an administered account without root scope', async () => {
      const root = await fakeUser({ data: { isRoot: true } });
      const platform = await getOrCreatePlatformAccount();
      await fakeMember({ MemberCollectiveId: root.CollectiveId, CollectiveId: platform.id, role: roles.ADMIN });
      const collective = await fakeCollective({ admin: root });

      const result = await oAuthGraphqlQueryV2(
        editAccountMutation,
        { account: { id: idEncode(collective.id, 'account'), isUSEntity: true } },
        await fakeUserToken({ user: root, scope: ['account'] }),
      );
      expect(result.errors).to.not.exist;
      expect((await collective.reload()).data.isUSEntity).to.be.true;
    });

    it('can update isUSEntity', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user });

      expect(collective.data?.isUSEntity).to.be.undefined;

      const result = await graphqlQueryV2(
        editAccountMutation,
        {
          account: {
            id: idEncode(collective.id, 'account'),
            isUSEntity: true,
          },
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editAccount.isUSEntity).to.be.true;

      await collective.reload();
      expect(collective.data.isUSEntity).to.be.true;

      // The previous version is archived in CollectiveHistories (see server/lib/sequelize-temporal.ts)
      const getHistory = () =>
        sequelize.models.CollectiveHistory.findAll({ where: { id: collective.id }, order: [['hid', 'ASC']] });
      const historyAfterFirstUpdate = await getHistory();
      expect(historyAfterFirstUpdate).to.have.length(1);
      expect(historyAfterFirstUpdate[0].get('slug')).to.equal(collective.slug);
      expect((historyAfterFirstUpdate[0].get('data') as Record<string, unknown> | undefined)?.['isUSEntity']).to.be
        .undefined;
      expect(historyAfterFirstUpdate[0].get('archivedAt')).to.be.an.instanceOf(Date);

      // Update to false
      const result2 = await graphqlQueryV2(
        editAccountMutation,
        {
          account: {
            id: idEncode(collective.id, 'account'),
            isUSEntity: false,
          },
        },
        user,
      );

      expect(result2.errors).to.not.exist;
      expect(result2.data.editAccount.isUSEntity).to.be.false;

      await collective.reload();
      expect(collective.data.isUSEntity).to.be.false;

      const historyAfterSecondUpdate = await getHistory();
      expect(historyAfterSecondUpdate).to.have.length(2);
      expect((historyAfterSecondUpdate[1].get('data') as Record<string, unknown> | undefined)?.['isUSEntity']).to.be
        .true;
    });

    it('must be an admin to update isUSEntity', async () => {
      const user = await fakeUser();
      const otherUser = await fakeUser();
      const collective = await fakeCollective({ admin: user });

      const result = await graphqlQueryV2(
        editAccountMutation,
        {
          account: {
            id: idEncode(collective.id, 'account'),
            isUSEntity: true,
          },
        },
        otherUser,
      );

      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.match(/You are authenticated but forbidden to perform this action/);
    });

    it('creates a COLLECTIVE_EDITED activity when isUSEntity is updated standalone', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user });

      expect(collective.data?.isUSEntity).to.be.undefined;

      // Reset activities for this user so we can count new ones precisely
      await models.Activity.destroy({ where: { UserId: user.id, type: ACTIVITY.COLLECTIVE_EDITED } });

      const result = await graphqlQueryV2(
        editAccountMutation,
        {
          account: {
            id: idEncode(collective.id, 'account'),
            isUSEntity: true,
          },
        },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.editAccount.isUSEntity).to.be.true;

      const activities = await models.Activity.findAll({
        where: { UserId: user.id, CollectiveId: collective.id, type: ACTIVITY.COLLECTIVE_EDITED },
      });
      expect(activities.length).to.equal(1);

      const activity = activities[0];
      expect(activity.data).to.containSubset({
        previousData: { 'data.isUSEntity': undefined },
        newData: { 'data.isUSEntity': true },
      });
    });

    it('persists both data fields when privateInstructions and isUSEntity are updated in the same mutation', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective({ admin: user });

      expect(collective.data?.privateInstructions).to.be.undefined;
      expect(collective.data?.isUSEntity).to.be.undefined;

      const result = await graphqlQueryV2(
        editAccountMutation,
        {
          account: {
            id: idEncode(collective.id, 'account'),
            privateInstructions: 'Please invoice monthly',
            isUSEntity: true,
          },
        },
        user,
      );

      expect(result.errors).to.not.exist;

      await collective.reload();
      expect(collective.data.privateInstructions).to.equal('Please invoice monthly');
      expect(collective.data.isUSEntity).to.be.true;

      // The activity must record both changes
      const activities = await models.Activity.findAll({
        where: { UserId: user.id, CollectiveId: collective.id, type: ACTIVITY.COLLECTIVE_EDITED },
      });
      expect(activities.length).to.equal(1);
      expect(activities[0].data).to.containSubset({
        previousData: { 'data.privateInstructions': undefined, 'data.isUSEntity': undefined },
        newData: { 'data.privateInstructions': 'Please invoice monthly', 'data.isUSEntity': true },
      });
    });

    it('merges the settings with the existing ones', async () => {
      const mutation = gql`
        mutation EditSettings($account: AccountUpdateInput!) {
          editAccount(account: $account) {
            settings
          }
        }
      `;
      const VAT = { type: 'OWN', number: 'FRXX999999999' };
      for (const [existing, submitted, expected] of [
        [
          { lang: 'fr', features: { updates: true, publicProfile: false } },
          { features: { publicProfile: true } },
          { lang: 'fr', features: { updates: true, publicProfile: true } },
        ],
        [{ features: [] }, { features: { publicProfile: false } }, { features: { publicProfile: false } }],
        [{ VAT }, { VAT: [] }, { VAT }],
        [{ VAT }, { VAT: { type: 'HOST' } }, { VAT: { ...VAT, type: 'HOST' } }],
      ] as any[]) {
        const user = await fakeUser();
        await user.collective!.update({ settings: existing });
        const account = { legacyId: user.CollectiveId, settings: submitted };
        const result = await graphqlQueryV2(mutation, { account }, user);
        expect(result.errors).to.not.exist;
        await user.collective!.reload();
        expect(user.collective!.settings).to.deep.equal(expected);
      }
    });

    describe('slug', () => {
      const editSlugMutation = gql`
        mutation EditAccountSlug($account: AccountUpdateInput!) {
          editAccount(account: $account) {
            id
            slug
          }
        }
      `;

      it('updates the slug', async () => {
        const user = await fakeUser();
        const newSlug = randStr('new-slug-').toLowerCase();
        const result = await graphqlQueryV2(
          editSlugMutation,
          { account: { id: idEncode(user.collective!.id, 'account'), slug: newSlug } },
          user,
        );
        expect(result.errors).to.not.exist;
        expect(result.data.editAccount.slug).to.equal(newSlug);
      });

      it('returns a SLUG_USED error when the slug is used by another account', async () => {
        const user = await fakeUser();
        const otherAccount = await fakeCollective();
        const result = await graphqlQueryV2(
          editSlugMutation,
          { account: { id: idEncode(user.collective!.id, 'account'), slug: otherAccount.slug.toUpperCase() } },
          user,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('SLUG_USED');
        expect(result.errors![0].message).to.equal(
          `The slug '${otherAccount.slug}' is already taken. Please use another one.`,
        );
      });

      it('returns a SLUG_USED error when the slug is used by a deleted account', async () => {
        const user = await fakeUser();
        const deletedAccount = await fakeCollective();
        await deletedAccount.destroy();
        const result = await graphqlQueryV2(
          editSlugMutation,
          { account: { id: idEncode(user.collective!.id, 'account'), slug: deletedAccount.slug } },
          user,
        );
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('SLUG_USED');
      });
    });

    describe('hostFeePercent', () => {
      const editAccountHostFeeMutation = gql`
        mutation EditAccountHostFee($account: AccountUpdateInput!) {
          editAccount(account: $account) {
            id
            description
            ... on AccountWithHost {
              hostFeePercent
            }
          }
        }
      `;

      it('ignores a null hostFeePercent and does not cascade it to hosted collectives', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin, hostFeePercent: 0 });
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, hostFeePercent: 0 });

        const result = await graphqlQueryV2(
          editAccountHostFeeMutation,
          { account: { id: idEncode(host.id, 'account'), hostFeePercent: null, description: 'Updated description' } },
          hostAdmin,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await host.reload();
        await hostedCollective.reload();
        expect(host.description).to.equal('Updated description');
        expect(host.hostFeePercent).to.equal(0);
        expect(hostedCollective.hostFeePercent).to.equal(0);
      });

      it('updates the host fee and cascades it to hosted collectives', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin, hostFeePercent: 0 });
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, hostFeePercent: 0 });

        const result = await graphqlQueryV2(
          editAccountHostFeeMutation,
          { account: { id: idEncode(host.id, 'account'), hostFeePercent: 5 } },
          hostAdmin,
        );

        result.errors && console.error(result.errors);
        expect(result.errors).to.not.exist;
        await host.reload();
        await hostedCollective.reload();
        expect(host.hostFeePercent).to.equal(5);
        expect(hostedCollective.hostFeePercent).to.equal(5);
      });

      it('rejects an out-of-range hostFeePercent', async () => {
        const hostAdmin = await fakeUser();
        const host = await fakeActiveHost({ admin: hostAdmin, hostFeePercent: 0 });
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, hostFeePercent: 0 });

        const result = await graphqlQueryV2(
          editAccountHostFeeMutation,
          { account: { id: idEncode(host.id, 'account'), hostFeePercent: 150 } },
          hostAdmin,
        );

        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.match(/Invalid host fee percent/);
        await host.reload();
        await hostedCollective.reload();
        expect(host.hostFeePercent).to.equal(0);
        expect(hostedCollective.hostFeePercent).to.equal(0);
      });
    });
  });

  describe('archiveAccount / unarchiveAccount', () => {
    const sandbox = createSandbox();
    afterEach(sandbox.restore);

    const archiveAccountMutation = gql`
      mutation ArchiveAccount($account: AccountReferenceInput!) {
        archiveAccount(account: $account) {
          id
          isArchived
        }
      }
    `;

    const unarchiveAccountMutation = gql`
      mutation UnarchiveAccount($account: AccountReferenceInput!) {
        unarchiveAccount(account: $account) {
          id
          isArchived
        }
      }
    `;

    it('must be authenticated', async () => {
      const account = await fakeCollective();
      for (const mutation of [archiveAccountMutation, unarchiveAccountMutation]) {
        const result = await graphqlQueryV2(mutation, { account: { legacyId: account.id } });
        expect(result.errors).to.exist;
        expect(result.errors![0].extensions.code).to.equal('Unauthorized');
      }
    });

    it('must be an admin of the account', async () => {
      const account = await fakeCollective();
      const user = await fakeUser();
      for (const mutation of [archiveAccountMutation, unarchiveAccountMutation]) {
        const result = await graphqlQueryV2(mutation, { account: { legacyId: account.id } }, user);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('You need to be logged in as an Admin.');
      }
    });

    it('archives the account and its children, cancels contributions and unprocessed expenses', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost();
      const account = await fakeCollective({ admin, HostCollectiveId: host.id });
      const project = await fakeProject({ ParentCollectiveId: account.id, HostCollectiveId: host.id });
      const order = await fakeOrder(
        { CollectiveId: account.id, status: OrderStatuses.ACTIVE, subscription: { isManagedExternally: true } },
        { withSubscription: true },
      );
      const pendingExpense = await fakeExpense({ status: 'PENDING', CollectiveId: project.id });
      const paidExpense = await fakeExpense({ status: 'PAID', CollectiveId: account.id });

      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: account.id } }, admin);
      expect(result.errors).to.not.exist;
      expect(result.data.archiveAccount.isArchived).to.be.true;

      await Promise.all([account, project, order, pendingExpense, paidExpense].map(e => e.reload()));
      expect(account.isActive).to.be.false;
      expect(account.deactivatedAt).to.be.a('date');
      expect(account.HostCollectiveId).to.be.null;
      expect(project.isActive).to.be.false;
      expect(project.deactivatedAt).to.be.a('date');
      expect(order.status).to.equal(OrderStatuses.CANCELLED);
      expect(pendingExpense.status).to.equal('CANCELED');
      expect(pendingExpense.data.cancelledWhileArchivedFromCollective).to.be.true;
      expect(pendingExpense.data.previousStatus).to.equal('PENDING');
      expect(paidExpense.status).to.equal('PAID');

      const activity = (await models.Activity.findOne({
        where: { type: ACTIVITY.COLLECTIVE_ARCHIVED, CollectiveId: account.id },
      }))!;
      expect(activity).to.exist;
      expect(activity.HostCollectiveId).to.equal(host.id);
      expect(activity.data.notify).to.be.false;
    });

    it('keeps the unpaid bills of the platform', async () => {
      const admin = await fakeUser();
      const organization = await fakeOrganization({ admin });
      const bills = [
        await fakeExpense({ type: 'PLATFORM_BILLING', status: 'APPROVED', CollectiveId: organization.id }),
        await fakeExpense({ type: 'SETTLEMENT', status: 'PENDING', CollectiveId: organization.id }),
      ];

      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: organization.id } }, admin);
      expect(result.errors).to.not.exist;
      expect(result.data.archiveAccount.isArchived).to.be.true;

      await Promise.all(bills.map(bill => bill.reload()));
      expect(bills.map(bill => bill.status)).to.deep.equal(['APPROVED', 'PENDING']);
    });

    it('cancels the contributions to its children and flags them for deactivation', async () => {
      const admin = await fakeUser();
      const parent = await fakeCollective({ admin });
      const project = await fakeProject({ ParentCollectiveId: parent.id });
      const order = await fakeOrder(
        { CollectiveId: project.id, status: OrderStatuses.ACTIVE },
        { withSubscription: true },
      );

      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: parent.id } }, admin);
      expect(result.errors).to.not.exist;

      await order.reload();
      expect(order.status).to.equal(OrderStatuses.CANCELLED);
      expect(order.data.needsAsyncDeactivation).to.be.true;
    });

    it('cancels the virtual cards of its children and the pending reactivation of their contributions', async () => {
      sandbox.stub(stripeVirtualCardService, 'deleteCard').resolves();
      const admin = await fakeUser();
      const parent = await fakeCollective({ admin });
      const children = [
        await fakeProject({ ParentCollectiveId: parent.id }),
        await fakeEvent({ ParentCollectiveId: parent.id }),
      ];
      const virtualCards = await Promise.all(
        children.map(({ id }) => fakeVirtualCard({ CollectiveId: id, provider: VirtualCardProviders.STRIPE })),
      );
      const pausedOrderValues = {
        status: OrderStatuses.PAUSED,
        subscription: { isActive: false },
        data: { needsAsyncReactivation: true, pausedByFreezeOfHostId: parent.HostCollectiveId! },
      };
      const orders = await Promise.all(
        children.map(({ id }) => fakeOrder({ CollectiveId: id, ...pausedOrderValues }, { withSubscription: true })),
      );

      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: parent.id } }, admin);
      expect(result.errors).to.not.exist;

      for (const virtualCard of virtualCards) {
        await virtualCard.reload();
        expect(virtualCard.data.status).to.equal(VirtualCardStatus.CANCELED);
      }
      for (const order of orders) {
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.PAUSED);
        expect(order.data).to.not.have.any.keys('needsAsyncReactivation', 'pausedByFreezeOfHostId');
      }
    });

    it('is not stopped by a virtual card of its children that cannot be canceled', async () => {
      sandbox.stub(stripeVirtualCardService, 'deleteCard').rejects(new Error('Stripe is not available'));
      const admin = await fakeUser();
      const parent = await fakeCollective({ admin });
      const project = await fakeProject({ ParentCollectiveId: parent.id });
      await fakeVirtualCard({ CollectiveId: project.id, provider: VirtualCardProviders.STRIPE });

      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: parent.id } }, admin);
      expect(result.errors).to.not.exist;
      for (const account of [parent, project]) {
        await account.reload();
        expect(account.deactivatedAt).to.be.a('date');
        expect(account.HostCollectiveId).to.be.null;
      }
    });

    it('leaves the account and its contributions untouched when refused because of a processing expense', async () => {
      const admin = await fakeUser();
      const parent = await fakeCollective({ admin });
      const project = await fakeProject({ ParentCollectiveId: parent.id });
      const orders = await Promise.all(
        [parent, project].map(account =>
          fakeOrder({ CollectiveId: account.id, status: OrderStatuses.ACTIVE }, { withSubscription: true }),
        ),
      );
      await fakeExpense({ status: 'PROCESSING', CollectiveId: project.id });

      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: parent.id } }, admin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'Unable to change host: there are still 1 expenses in a processing state',
      );

      for (const order of orders) {
        await order.reload();
        expect(order.status).to.equal(OrderStatuses.ACTIVE);
        expect(order.data?.needsAsyncDeactivation).to.not.be.true;
      }

      await project.reload();
      expect(project.deactivatedAt).to.be.null;
      expect(project.approvedAt).to.be.a('date');
    });

    for (const positiveAccount of ['parent', 'project'] as const) {
      it(`leaves the family untouched when refused because the ${positiveAccount} balance is offset elsewhere`, async () => {
        const admin = await fakeUser();
        const host = await fakeActiveHost();
        const parent = await fakeCollective({ admin, HostCollectiveId: host.id });
        const project = await fakeProject({ ParentCollectiveId: parent.id, HostCollectiveId: host.id });
        const [positive, negative] = positiveAccount === 'parent' ? [parent, project] : [project, parent];
        await fakeTransaction({ CollectiveId: positive.id, HostCollectiveId: host.id, amount: 10000 });
        await fakeTransaction({ CollectiveId: negative.id, HostCollectiveId: host.id, amount: -10000 });
        expect(await parent.getBalance({ includeChildren: true })).to.equal(0);
        const order = await fakeOrder(
          { CollectiveId: project.id, status: OrderStatuses.ACTIVE },
          { withSubscription: true },
        );

        const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: parent.id } }, admin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal(
          `Cannot archive collective with balance > 0. These accounts still hold a positive balance: ${positive.name} (@${positive.slug}): $100.00`,
        );

        await Promise.all([parent, project, order].map(entity => entity.reload()));
        expect(order.status).to.equal(OrderStatuses.ACTIVE);
        for (const account of [parent, project]) {
          expect(account.isActive).to.be.true;
          expect(account.deactivatedAt).to.be.null;
          expect(account.approvedAt).to.be.a('date');
          expect(account.HostCollectiveId).to.equal(host.id);
        }
      });
    }

    it('cancels the contributions the account makes and flags them for deactivation', async () => {
      const admin = await fakeUser();
      const archivedAccount = await fakeCollective({ admin });
      const recipient = await fakeCollective();
      const order = await fakeOrder(
        {
          status: OrderStatuses.ACTIVE,
          CollectiveId: recipient.id,
          FromCollectiveId: archivedAccount.id,
          subscription: { isManagedExternally: true },
        },
        { withSubscription: true },
      );

      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: archivedAccount.id } }, admin);
      expect(result.errors).to.not.exist;
      expect(result.data.archiveAccount.isArchived).to.be.true;

      // The order is cancelled and flagged for asynchronous deactivation (see #8915)
      await order.reload();
      expect(order.status).to.equal(OrderStatuses.CANCELLED);
      expect(order.data.needsAsyncDeactivation).to.be.true;
      await order.Subscription!.reload();
      expect(order.Subscription!.isActive).to.be.true;
    });

    it('clears approvedAt even when HostCollectiveId is already null', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost();
      const account = await fakeCollective({
        admin,
        HostCollectiveId: host.id,
        isActive: true,
        approvedAt: new Date('2024-01-01'),
      });
      const project = await fakeProject({
        ParentCollectiveId: account.id,
        HostCollectiveId: host.id,
        isActive: true,
        approvedAt: new Date('2024-01-01'),
      });

      // Host already removed without clearing approvedAt
      await account.update({ HostCollectiveId: null as unknown as number }, { hooks: false });
      await project.update({ HostCollectiveId: null as unknown as number }, { hooks: false });

      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: account.id } }, admin);
      expect(result.errors).to.not.exist;
      expect(result.data.archiveAccount.isArchived).to.be.true;

      await Promise.all([account, project].map(e => e.reload()));
      for (const archived of [account, project]) {
        expect(archived.isActive).to.be.false;
        expect(archived.deactivatedAt).to.be.a('date');
        expect(archived.approvedAt).to.be.null;
        expect(archived.HostCollectiveId).to.be.null;
      }
    });

    it('cannot archive a host', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost({ admin });
      const result = await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: host.id } }, admin);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.include("You can't archive your collective while being a host");
    });

    it('unarchives an account', async () => {
      const admin = await fakeUser();
      const account = await fakeCollective({ admin, isActive: false, deactivatedAt: new Date() });

      const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { slug: account.slug } }, admin);
      expect(result.errors).to.not.exist;
      expect(result.data.unarchiveAccount.isArchived).to.be.false;

      await account.reload();
      expect(account.deactivatedAt).to.be.null;
    });

    it('unarchives a project with the status of its parent', async () => {
      const admin = await fakeUser();
      const host = await fakeActiveHost();
      const parent = await fakeCollective({ admin, HostCollectiveId: host.id, isActive: true, approvedAt: new Date() });
      const project = await fakeProject({
        ParentCollectiveId: parent.id,
        HostCollectiveId: null,
        isActive: false,
        approvedAt: null,
        deactivatedAt: new Date(),
      });

      const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { legacyId: project.id } }, admin);
      expect(result.errors).to.not.exist;
      expect(result.data.unarchiveAccount.isArchived).to.be.false;

      await project.reload();
      expect(project.deactivatedAt).to.be.null;
      expect(project.isActive).to.be.true;
      expect(project.HostCollectiveId).to.equal(host.id);
      expect(project.approvedAt).to.be.a('date');
    });

    it('unarchives a project or an event with the host fee of its parent', async () => {
      const admin = await fakeUser();
      const parent = await fakeCollective({ admin, hostFeePercent: 7, data: { useCustomHostFee: true } });
      for (const fakeChild of [fakeProject, fakeEvent]) {
        const child = await fakeChild({ ParentCollectiveId: parent.id });
        for (const mutation of [archiveAccountMutation, unarchiveAccountMutation]) {
          const result = await graphqlQueryV2(mutation, { account: { legacyId: child.id } }, admin);
          expect(result.errors).to.not.exist;
        }

        await child.reload();
        expect(child.hostFeePercent).to.equal(7);
        expect(child.data.useCustomHostFee).to.be.true;
      }
    });

    it('unarchives a project with the host fee that its parent got in the meantime', async () => {
      const admin = await fakeUser();
      const parent = await fakeCollective({ admin, hostFeePercent: 7 });
      const project = await fakeProject({ ParentCollectiveId: parent.id });
      await graphqlQueryV2(archiveAccountMutation, { account: { legacyId: project.id } }, admin);
      sandbox.stub(models.Expense, 'count').callsFake(async () => {
        await parent.update({ hostFeePercent: 9 });
        return 0;
      });

      const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { legacyId: project.id } }, admin);
      expect(result.errors).to.not.exist;
      await project.reload();
      expect(project.hostFeePercent).to.equal(9);
    });

    describe('unarchiving a child account with a balance', () => {
      const fakeArchivedChild = async (
        fakeChild: typeof fakeProject | typeof fakeEvent,
        parent: Collective,
      ): Promise<Collective> => {
        const child = await fakeChild({ ParentCollectiveId: parent.id, isActive: false, deactivatedAt: new Date() });
        // Archived children are detached from their host
        await child.update({ HostCollectiveId: null as unknown as number, approvedAt: null }, { hooks: false });
        return child;
      };

      const creditWithoutHost = (account: Collective, amount: number) =>
        fakeTransaction({
          CollectiveId: account.id,
          HostCollectiveId: null,
          type: 'CREDIT',
          kind: TransactionKind.EXPENSE,
          amount,
          netAmountInCollectiveCurrency: amount,
          amountInHostCurrency: amount,
        });

      it('cannot unarchive a project that received funds while archived', async () => {
        const admin = await fakeUser();
        const host = await fakeActiveHost();
        const parent = await fakeCollective({
          admin,
          HostCollectiveId: host.id,
          isActive: true,
          approvedAt: new Date(),
        });
        const project = await fakeProject({ ParentCollectiveId: parent.id });
        expect(project.HostCollectiveId).to.equal(host.id);

        const archiveResult = await graphqlQueryV2(
          archiveAccountMutation,
          { account: { legacyId: project.id } },
          admin,
        );
        expect(archiveResult.errors).to.not.exist;
        await project.reload();
        expect(project.HostCollectiveId).to.be.null;

        await creditWithoutHost(project, 10000);
        expect(await project.getBalance()).to.equal(10000);

        const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { legacyId: project.id } }, admin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Cannot unarchive project with balance > 0');

        await project.reload();
        expect(project.deactivatedAt).to.be.a('date');
        expect(project.isActive).to.be.false;
        expect(project.HostCollectiveId).to.be.null;
        expect(project.approvedAt).to.be.null;
      });

      for (const [type, fakeChild] of [
        ['project', fakeProject],
        ['event', fakeEvent],
      ] as const) {
        it(`cannot unarchive a child ${type} that holds a balance when its parent has a host`, async () => {
          const admin = await fakeUser();
          const host = await fakeActiveHost();
          const parent = await fakeCollective({
            admin,
            HostCollectiveId: host.id,
            isActive: true,
            approvedAt: new Date(),
          });
          const child = await fakeArchivedChild(fakeChild, parent);
          await creditWithoutHost(child, 5000);

          const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { legacyId: child.id } }, admin);
          expect(result.errors).to.exist;
          expect(result.errors![0].message).to.equal(`Cannot unarchive ${type} with balance > 0`);

          await child.reload();
          expect(child.deactivatedAt).to.be.a('date');
          expect(child.HostCollectiveId).to.be.null;
        });
      }

      it('cannot unarchive a project while a payout to it is in progress', async () => {
        const admin = await fakeUser();
        const parent = await fakeCollective({ admin });
        const project = await fakeArchivedChild(fakeProject, parent);
        await fakeExpense({ FromCollectiveId: project.id, status: 'SCHEDULED_FOR_PAYMENT' });

        const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { legacyId: project.id } }, admin);
        expect(result.errors).to.exist;
        expect(result.errors![0].message).to.equal('Cannot unarchive project with incoming payments in progress');

        await project.reload();
        expect(project.deactivatedAt).to.be.a('date');
        expect(project.HostCollectiveId).to.be.null;
      });

      it('unarchives a project whose transactions net to zero and attaches it to the host of its parent', async () => {
        const admin = await fakeUser();
        const host = await fakeActiveHost();
        const parent = await fakeCollective({
          admin,
          HostCollectiveId: host.id,
          isActive: true,
          approvedAt: new Date(),
        });
        const project = await fakeArchivedChild(fakeProject, parent);
        await creditWithoutHost(project, 5000);
        await fakeTransaction({ CollectiveId: project.id, HostCollectiveId: null, amount: -5000 });
        expect(await project.getBalance()).to.equal(0);

        const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { legacyId: project.id } }, admin);
        expect(result.errors).to.not.exist;
        expect(result.data.unarchiveAccount.isArchived).to.be.false;

        await project.reload();
        expect(project.deactivatedAt).to.be.null;
        expect(project.isActive).to.be.true;
        expect(project.HostCollectiveId).to.equal(host.id);
        expect(project.approvedAt).to.be.a('date');
      });

      it('unarchives a project with a negative balance', async () => {
        const admin = await fakeUser();
        const host = await fakeActiveHost();
        const parent = await fakeCollective({
          admin,
          HostCollectiveId: host.id,
          isActive: true,
          approvedAt: new Date(),
        });
        const project = await fakeArchivedChild(fakeProject, parent);
        await fakeTransaction({ CollectiveId: project.id, HostCollectiveId: null, amount: -5000 });

        const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { legacyId: project.id } }, admin);
        expect(result.errors).to.not.exist;

        await project.reload();
        expect(project.deactivatedAt).to.be.null;
        expect(project.HostCollectiveId).to.equal(host.id);
      });

      it('unarchives a project that holds a balance when its parent has no host', async () => {
        const admin = await fakeUser();
        const parent = await fakeCollective({ admin, HostCollectiveId: null });
        const project = await fakeArchivedChild(fakeProject, parent);
        await creditWithoutHost(project, 5000);

        const result = await graphqlQueryV2(unarchiveAccountMutation, { account: { legacyId: project.id } }, admin);
        expect(result.errors).to.not.exist;

        await project.reload();
        expect(project.deactivatedAt).to.be.null;
        expect(project.HostCollectiveId).to.be.null;
        expect(project.approvedAt).to.be.null;
      });
    });
  });
});
