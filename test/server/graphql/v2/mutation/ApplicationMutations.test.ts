import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { times } from 'lodash';
import { generateSecret, generateSync } from 'otplib';
import sinon from 'sinon';

import { crypto } from '../../../../../server/lib/encryption';
import { TwoFactorAuthenticationHeader } from '../../../../../server/lib/two-factor-authentication/lib';
import models from '../../../../../server/models';
import { fakeApplication, fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const CREATE_APPLICATION_MUTATION = gql`
  mutation CreateApplication($application: ApplicationCreateInput!) {
    createApplication(application: $application) {
      id
      legacyId
      name
      description
      type
      apiKey
      redirectUri
      clientId
      clientSecret
    }
  }
`;

const UPDATE_APPLICATION_MUTATION = gql`
  mutation UpdateApplication($application: ApplicationUpdateInput!) {
    updateApplication(application: $application) {
      id
      legacyId
      name
      description
      type
      apiKey
      redirectUri
      clientId
      clientSecret
    }
  }
`;

const DELETE_APPLICATION_MUTATION = gql`
  mutation DeleteApplication($application: ApplicationReferenceInput!) {
    deleteApplication(application: $application) {
      id
      legacyId
    }
  }
`;

const VALID_APPLICATION_PARAMS = {
  name: 'Test Application',
  description: 'Test Application description',
  redirectUri: 'https://example.com/callback',
};

const stubProductionHosts = () =>
  sinon.stub(config, 'host').value({
    ...config.host,
    website: 'https://opencollective.com',
    api: 'https://api.opencollective.com',
  });

describe('server/graphql/v2/mutation/ApplicationMutations', () => {
  before(resetTestDB);
  afterEach(() => sinon.restore());

  describe('createApplicationMutation', () => {
    it('must be logged in', async () => {
      const result = await graphqlQueryV2(CREATE_APPLICATION_MUTATION, { application: VALID_APPLICATION_PARAMS });

      expect(result.errors).to.exist;
      expect(result.errors[0].extensions.code).to.equal('Unauthorized');
    });

    it('has a limitation on the number of apps that can be created', async () => {
      const user = await fakeUser();

      // Create 15 applications (the limit)
      await Promise.all(
        times(config.limits.maxNumberOfAppsPerUser, () =>
          fakeApplication({ UserId: user.id, CollectiveId: user.CollectiveId }),
        ),
      );

      // Another one won't be allowed!
      const result = await graphqlQueryV2(CREATE_APPLICATION_MUTATION, { application: VALID_APPLICATION_PARAMS }, user);
      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('You have reached the maximum number of applications for this user');
    });

    it('creates an OAUTH application', async () => {
      const user = await fakeUser();
      const result = await graphqlQueryV2(CREATE_APPLICATION_MUTATION, { application: VALID_APPLICATION_PARAMS }, user);
      expect(result.errors).to.not.exist;
      const resultApp = result.data.createApplication;
      expect(resultApp.id).to.exist;
      expect(resultApp.type).to.eq('OAUTH');
      expect(resultApp.name).to.eq(VALID_APPLICATION_PARAMS.name);
      expect(resultApp.description).to.eq(VALID_APPLICATION_PARAMS.description);
      expect(resultApp.redirectUri).to.eq(VALID_APPLICATION_PARAMS.redirectUri);
      expect(resultApp.clientId).to.have.length(20);
      expect(resultApp.clientSecret).to.have.length(40);

      // User/application is not provided by GraphQL, so we need to fetch it from the DB
      const appFromDB = await models.Application.findByPk(resultApp.legacyId);
      expect(appFromDB.CreatedByUserId).to.eq(user.id);
      expect(appFromDB.CollectiveId).to.eq(user.CollectiveId);
    });

    it('creates an OAUTH application with 2FA enabled', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      const twoFactorAuthenticatorCode = generateSync({ secret });

      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });
      const result = await graphqlQueryV2(
        CREATE_APPLICATION_MUTATION,
        { application: VALID_APPLICATION_PARAMS },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `totp ${twoFactorAuthenticatorCode}`,
        },
      );
      expect(result.errors).to.not.exist;
      const resultApp = result.data.createApplication;
      expect(resultApp.id).to.exist;
      expect(resultApp.type).to.eq('OAUTH');
      expect(resultApp.name).to.eq(VALID_APPLICATION_PARAMS.name);
      expect(resultApp.description).to.eq(VALID_APPLICATION_PARAMS.description);
      expect(resultApp.redirectUri).to.eq(VALID_APPLICATION_PARAMS.redirectUri);
      expect(resultApp.clientId).to.have.length(20);
      expect(resultApp.clientSecret).to.have.length(40);

      // User/application is not provided by GraphQL, so we need to fetch it from the DB
      const appFromDB = await models.Application.findByPk(resultApp.legacyId);
      expect(appFromDB.CreatedByUserId).to.eq(user.id);
      expect(appFromDB.CollectiveId).to.eq(user.CollectiveId);
    });

    it('invalid 2FA when 2FA enabled and invalid', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);

      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });
      const result = await graphqlQueryV2(
        CREATE_APPLICATION_MUTATION,
        { application: VALID_APPLICATION_PARAMS },
        user,
        null,
        {
          [TwoFactorAuthenticationHeader]: `totp 1234`,
        },
      );
      expect(result.errors[0].message).to.eq('Two-factor authentication code is invalid');
      expect(result.errors[0].extensions.code).to.eq('INVALID_2FA_CODE');
    });

    it('required 2FA when 2FA enabled', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });
      const result = await graphqlQueryV2(CREATE_APPLICATION_MUTATION, { application: VALID_APPLICATION_PARAMS }, user);
      expect(result.errors[0].message).to.eq('Two-factor authentication required');
      expect(result.errors[0].extensions.code).to.eq('2FA_REQUIRED');
    });

    it('rejects javascript: redirect URIs', async () => {
      const user = await fakeUser();
      const result = await graphqlQueryV2(
        CREATE_APPLICATION_MUTATION,
        { application: { ...VALID_APPLICATION_PARAMS, redirectUri: 'javascript:alert(1)' } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.include('URL must use HTTP or HTTPS');
      expect(result.data).to.not.ok;
    });

    it('rejects data: redirect URIs', async () => {
      const user = await fakeUser();
      const result = await graphqlQueryV2(
        CREATE_APPLICATION_MUTATION,
        { application: { ...VALID_APPLICATION_PARAMS, redirectUri: 'data:text/html,hello' } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.include('URL must use HTTP or HTTPS');
      expect(result.data).to.not.ok;
    });

    it('allows http://localhost redirect URIs outside production', async () => {
      const user = await fakeUser();
      const result = await graphqlQueryV2(
        CREATE_APPLICATION_MUTATION,
        { application: { ...VALID_APPLICATION_PARAMS, redirectUri: 'http://localhost:3000/callback' } },
        user,
      );

      expect(result.errors).to.not.exist;
      expect(result.data.createApplication.redirectUri).to.eq('http://localhost:3000/callback');
    });

    it('rejects redirect URIs on the platform hosts', async () => {
      stubProductionHosts();
      const user = await fakeUser();
      for (const redirectUri of [
        'https://opencollective.com/some-page?x=1',
        'https://api.opencollective.com/callback',
      ]) {
        const result = await graphqlQueryV2(
          CREATE_APPLICATION_MUTATION,
          { application: { ...VALID_APPLICATION_PARAMS, redirectUri } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          `OAuth redirect URIs cannot point to the platform's own hosts: ${redirectUri}`,
        );
        expect(result.data.createApplication).to.be.null;
      }

      expect(await models.Application.count({ where: { CreatedByUserId: user.id } })).to.eq(0);
    });
  });

  describe('updateApplicationMutation', () => {
    it('must be logged in', async () => {
      const application = await fakeApplication();
      const result = await graphqlQueryV2(UPDATE_APPLICATION_MUTATION, {
        application: { legacyId: application.id },
      });

      expect(result.errors).to.exist;
      expect(result.errors[0].extensions.code).to.equal('Unauthorized');
    });

    it('must be an admin', async () => {
      const user = await fakeUser();
      const application = await fakeApplication();
      const result = await graphqlQueryV2(
        UPDATE_APPLICATION_MUTATION,
        { application: { legacyId: application.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Authenticated user is not the application owner.');
    });

    it('application must exist', async () => {
      const user = await fakeUser();
      const result = await graphqlQueryV2(UPDATE_APPLICATION_MUTATION, { application: { legacyId: -1 } }, user);

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Application Not Found');
    });

    it('updates an OAUTH application', async () => {
      const application = await fakeApplication({ type: 'oAuth' });
      const user = await application.getCreatedByUser();
      const result = await graphqlQueryV2(
        UPDATE_APPLICATION_MUTATION,
        {
          application: {
            legacyId: application.id,
            ...VALID_APPLICATION_PARAMS,
          },
        },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const resultApp = result.data.updateApplication;
      expect(resultApp.name).to.eq(VALID_APPLICATION_PARAMS.name);
      expect(resultApp.description).to.eq(VALID_APPLICATION_PARAMS.description);
      expect(resultApp.redirectUri).to.eq(VALID_APPLICATION_PARAMS.redirectUri);
    });

    it('required 2FA when 2FA enabled and updating redirectUri', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });
      const application = await fakeApplication({ type: 'oAuth', user });

      const updateResult = await graphqlQueryV2(
        UPDATE_APPLICATION_MUTATION,
        {
          application: {
            legacyId: application.id,
            redirectUri: 'https://attacker.example/oauth/callback',
          },
        },
        user,
      );
      expect(updateResult.errors[0].message).to.eq('Two-factor authentication required');
      expect(updateResult.errors[0].extensions.code).to.eq('2FA_REQUIRED');
    });

    it('invalid 2FA when 2FA enabled and updating redirectUri', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });
      const application = await fakeApplication({ type: 'oAuth', user });

      const updateResult = await graphqlQueryV2(
        UPDATE_APPLICATION_MUTATION,
        {
          application: {
            legacyId: application.id,
            redirectUri: 'https://attacker.example/oauth/callback',
          },
        },
        user,
        null,
        { [TwoFactorAuthenticationHeader]: `totp 1234` },
      );
      expect(updateResult.errors[0].message).to.eq('Two-factor authentication code is invalid');
      expect(updateResult.errors[0].extensions.code).to.eq('INVALID_2FA_CODE');
    });

    it('updates redirectUri with valid 2FA when 2FA enabled', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      const twoFactorAuthenticatorCode = generateSync({ secret });
      const newRedirectUri = 'https://attacker.example/oauth/callback';
      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });

      const createResult = await graphqlQueryV2(
        CREATE_APPLICATION_MUTATION,
        { application: VALID_APPLICATION_PARAMS },
        user,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${twoFactorAuthenticatorCode}` },
      );
      expect(createResult.errors).to.not.exist;
      const appLegacyId = createResult.data.createApplication.legacyId;

      const updateResult = await graphqlQueryV2(
        UPDATE_APPLICATION_MUTATION,
        {
          application: {
            legacyId: appLegacyId,
            redirectUri: newRedirectUri,
          },
        },
        user,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${twoFactorAuthenticatorCode}` },
      );
      expect(updateResult.errors).to.not.exist;
      expect(updateResult.data.updateApplication.redirectUri).to.eq(newRedirectUri);

      const appFromDB = await models.Application.findByPk(appLegacyId);
      expect(appFromDB.callbackUrl).to.eq(newRedirectUri);
    });

    it('rejects javascript: redirect URIs', async () => {
      const application = await fakeApplication({ type: 'oAuth' });
      const user = await application.getCreatedByUser();
      const result = await graphqlQueryV2(
        UPDATE_APPLICATION_MUTATION,
        {
          application: {
            legacyId: application.id,
            redirectUri: 'javascript:alert(1)',
          },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.include('URL must use HTTP or HTTPS');
      expect(result.data).to.not.ok;

      await application.reload();
      expect(application.callbackUrl).to.not.equal('javascript:alert(1)');
    });

    it('rejects redirect URIs on the platform hosts', async () => {
      stubProductionHosts();
      const application = await fakeApplication({ type: 'oAuth', callbackUrl: 'https://example.com/callback' });
      const user = await application.getCreatedByUser();
      for (const redirectUri of [
        'https://opencollective.com/some-page?x=1',
        'https://api.opencollective.com/callback',
      ]) {
        const result = await graphqlQueryV2(
          UPDATE_APPLICATION_MUTATION,
          { application: { legacyId: application.id, redirectUri } },
          user,
        );

        expect(result.errors).to.exist;
        expect(result.errors[0].message).to.eq(
          `OAuth redirect URIs cannot point to the platform's own hosts: ${redirectUri}`,
        );
        expect(result.data.updateApplication).to.be.null;
      }

      await application.reload();
      expect(application.callbackUrl).to.eq('https://example.com/callback');
    });

    it('updates the name of an existing application whose redirect URI is on a platform host', async () => {
      stubProductionHosts();
      const callbackUrl = 'https://opencollective.com/callback';
      const application = await fakeApplication({ type: 'oAuth', callbackUrl });
      const user = await application.getCreatedByUser();
      for (const input of [{ name: 'Renamed application' }, { name: 'Renamed again', redirectUri: callbackUrl }]) {
        const result = await graphqlQueryV2(
          UPDATE_APPLICATION_MUTATION,
          { application: { legacyId: application.id, ...input } },
          user,
        );

        expect(result.errors).to.not.exist;
        expect(result.data.updateApplication.name).to.eq(input.name);
        expect(result.data.updateApplication.redirectUri).to.eq(callbackUrl);
      }
    });

    it('rejects data: redirect URIs', async () => {
      const application = await fakeApplication({ type: 'oAuth' });
      const user = await application.getCreatedByUser();
      const result = await graphqlQueryV2(
        UPDATE_APPLICATION_MUTATION,
        {
          application: {
            legacyId: application.id,
            redirectUri: 'data:text/html,hello',
          },
        },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.include('URL must use HTTP or HTTPS');
      expect(result.data).to.not.ok;
    });

    it('updates name and description without 2FA when redirectUri is unchanged', async () => {
      const secret = generateSecret({ length: 64 });
      const encryptedToken = crypto.encrypt(secret);
      const twoFactorAuthenticatorCode = generateSync({ secret });
      const user = await fakeUser({ twoFactorAuthToken: encryptedToken });

      const createResult = await graphqlQueryV2(
        CREATE_APPLICATION_MUTATION,
        { application: VALID_APPLICATION_PARAMS },
        user,
        null,
        { [TwoFactorAuthenticationHeader]: `totp ${twoFactorAuthenticatorCode}` },
      );
      expect(createResult.errors).to.not.exist;
      const appLegacyId = createResult.data.createApplication.legacyId;

      const updateResult = await graphqlQueryV2(
        UPDATE_APPLICATION_MUTATION,
        {
          application: {
            legacyId: appLegacyId,
            name: 'Updated name only',
            description: 'Updated description only',
            redirectUri: VALID_APPLICATION_PARAMS.redirectUri,
          },
        },
        user,
      );
      expect(updateResult.errors).to.not.exist;
      expect(updateResult.data.updateApplication.name).to.eq('Updated name only');
      expect(updateResult.data.updateApplication.description).to.eq('Updated description only');
      expect(updateResult.data.updateApplication.redirectUri).to.eq(VALID_APPLICATION_PARAMS.redirectUri);
    });
  });

  describe('deleteApplication', () => {
    it('must be logged in', async () => {
      const application = await fakeApplication();
      const result = await graphqlQueryV2(DELETE_APPLICATION_MUTATION, {
        application: { legacyId: application.id },
      });

      expect(result.errors).to.exist;
      expect(result.errors[0].extensions.code).to.equal('Unauthorized');
    });

    it('must be an admin', async () => {
      const user = await fakeUser();
      const application = await fakeApplication();
      const result = await graphqlQueryV2(
        DELETE_APPLICATION_MUTATION,
        { application: { legacyId: application.id } },
        user,
      );

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Authenticated user is not the application owner.');
    });

    it('application must exist', async () => {
      const user = await fakeUser();
      const result = await graphqlQueryV2(DELETE_APPLICATION_MUTATION, { application: { legacyId: -1 } }, user);

      expect(result.errors).to.exist;
      expect(result.errors[0].message).to.equal('Application Not Found');
    });

    it('deletes an application', async () => {
      const application = await fakeApplication();
      const user = await application.getCreatedByUser();
      const result = await graphqlQueryV2(
        DELETE_APPLICATION_MUTATION,
        { application: { legacyId: application.id } },
        user,
      );

      result.errors && console.error(result.errors);
      expect(result.errors).to.not.exist;
      const resultApp = result.data.deleteApplication;
      expect(resultApp.legacyId).to.eq(application.id);

      await application.reload({ paranoid: false });
      expect(application.deletedAt).to.exist;
    });
  });
});
