/* eslint-disable camelcase */
import { expect } from 'chai';
import config from 'config';
import type { Express } from 'express';
import jwt from 'jsonwebtoken';
import moment from 'moment';
import { createHash, randomBytes } from 'node:crypto';
import { SinonFakeTimers, useFakeTimers } from 'sinon';
import request from 'supertest';

import activities from '../../../server/constants/activities';
import OAuthScopes from '../../../server/constants/oauth-scopes';
import models, { Application, OAuthAuthorizationCode, User, UserToken } from '../../../server/models';
import {
  fakeApplication,
  fakeOAuthAuthorizationCode,
  fakePersonalToken,
  fakeUser,
  fakeUserToken,
} from '../../test-helpers/fake-data';
import { startTestServer, stopTestServer } from '../../test-helpers/server';
import { resetTestDB } from '../../utils';

function generatePKCECodeVerifier() {
  return randomBytes(32).toString('base64url');
}

async function calculatePKCECodeChallenge(codeVerifier: string): Promise<string> {
  return createHash('sha256').update(codeVerifier).digest().toString('base64url');
}

describe('server/routes/oauth', () => {
  let expressApp: Express, clock: SinonFakeTimers | null;

  before(async () => {
    await resetTestDB();
    expressApp = await startTestServer();
  });

  after(async () => {
    await stopTestServer();
  });

  afterEach(() => {
    if (clock) {
      clock.restore();
      clock = null;
    }
  });

  it('goes through the entire OAuth flow', async () => {
    const fakeNow = new Date(2022, 0, 1);
    clock = useFakeTimers({ now: fakeNow, toFake: ['Date'] });
    const application = await fakeApplication();

    // Get authorization code
    const authorizeParams = new URLSearchParams({
      response_type: 'code',
      client_id: application.clientId,
      redirect_uri: application.callbackUrl,
      scope: 'email account',
    });

    const authorizeResponse = await request(expressApp)
      .post(`/oauth/authorize?${authorizeParams.toString()}`)
      .set('Content-Type', `application/x-www-form-urlencoded`)
      .set('Authorization', `Bearer ${application.createdByUser.jwt()}`)
      .expect(200);

    // Exchange authorization code for access token
    const redirectUri = new URL(authorizeResponse.body['redirect_uri']);
    const code = redirectUri.searchParams.get('code')!;
    const tokenResponse = await request(expressApp)
      .post(`/oauth/token`)
      .type(`application/x-www-form-urlencoded`)
      .send({
        grant_type: 'authorization_code',
        code,
        client_id: application.clientId,
        client_secret: application.clientSecret,
        redirect_uri: application.callbackUrl,
      })
      .expect(res => {
        if (res.status !== 200) {
          throw new Error(JSON.stringify(res.body, null, 2));
        }
      });

    // Decode returned OAuth token
    const oauthToken = tokenResponse.body;
    expect(oauthToken).to.be.an('object');
    expect(oauthToken.access_token).to.be.a('string');
    expect(oauthToken.token_type).to.eq('Bearer');
    expect(oauthToken.expires_in).to.eq(7776000);
    // scope should be a string of scopes:
    expect(oauthToken.scope).to.eq('email account');

    const decodedToken = jwt.verify(oauthToken.access_token, config.keys.opencollective.jwtSecret) as jwt.JwtPayload;
    expect(decodedToken.sub).to.eq(application.CreatedByUserId.toString());
    expect(decodedToken.access_token.startsWith('test_oauth_')).to.be.true;
    const iat = fakeNow.getTime() / 1000;
    expect(decodedToken.iat).to.eq(iat); // 1640995200
    expect(decodedToken.exp).to.eq(iat + 7776000); // 90 days
    expect(decodedToken.scope).to.eq('oauth');

    // Test OAuth token with a real query
    const gqlRequestResult = await request(expressApp)
      .post('/graphql/v2')
      .set('Authorization', `Bearer ${oauthToken.access_token}`)
      .accept('application/json')
      .send({
        query: '{ loggedInAccount { legacyId } }',
      });

    const jsonResponse = JSON.parse(gqlRequestResult.text);
    const loggedInAccount = jsonResponse.data.loggedInAccount;
    expect(loggedInAccount.legacyId).to.eq(application.CreatedByUserId);
  });

  describe('authorize', () => {
    describe('session-only authorization', () => {
      let application: Application,
        user: User,
        limitedToken: UserToken,
        authorizeUrl: (clientId?: string, scope?: string) => string;

      beforeEach(async () => {
        application = await fakeApplication();
        user = application.createdByUser;
        limitedToken = await fakeUserToken({ user, ApplicationId: application.id, scope: [OAuthScopes.email] });
        authorizeUrl = (clientId = application.clientId, scope = 'email account') => {
          const params = new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: application.callbackUrl,
            scope,
          });
          return `/oauth/authorize?${params.toString()}`;
        };
      });

      const expectNoNewAuthorization = async (
        user: User,
        application: Application,
        codeCount: number,
        activityCount: number,
      ) => {
        expect(
          await models.OAuthAuthorizationCode.count({ where: { UserId: user.id, ApplicationId: application.id } }),
        ).to.eq(codeCount);
        expect(
          await models.Activity.count({ where: { UserId: user.id, type: activities.OAUTH_APPLICATION_AUTHORIZED } }),
        ).to.eq(activityCount);
      };

      for (const scope of ['email account', 'email', '']) {
        it(`rejects an OAuth token requesting ${scope || 'no'} scopes without creating a grant`, async () => {
          const codeCount = await models.OAuthAuthorizationCode.count({
            where: { UserId: user.id, ApplicationId: application.id },
          });
          const activityCount = await models.Activity.count({
            where: { UserId: user.id, type: activities.OAUTH_APPLICATION_AUTHORIZED },
          });

          const response = await request(expressApp)
            .post(authorizeUrl(application.clientId, scope))
            .set('Authorization', `Bearer ${user.jwt({ scope: 'oauth', access_token: limitedToken.accessToken })}`)
            .expect(401);

          expect(response.body).to.be.empty;
          expect(response.get('www-authenticate')).to.eq('Bearer realm="service"');
          await expectNoNewAuthorization(user, application, codeCount, activityCount);
          expect((await models.UserToken.findByPk(limitedToken.id))!.scope).to.deep.eq([OAuthScopes.email]);
        });
      }

      it('rejects an OAuth token when authorizing another application', async () => {
        const otherApplication = await fakeApplication({ user });
        const codeCount = await models.OAuthAuthorizationCode.count({
          where: { UserId: user.id, ApplicationId: otherApplication.id },
        });
        const params = new URLSearchParams({
          response_type: 'code',
          client_id: otherApplication.clientId,
          redirect_uri: otherApplication.callbackUrl,
          scope: 'email account',
        });

        await request(expressApp)
          .post(`/oauth/authorize?${params.toString()}`)
          .set('Authorization', `Bearer ${user.jwt({ scope: 'oauth', access_token: limitedToken.accessToken })}`)
          .expect(401);

        expect(
          await models.OAuthAuthorizationCode.count({ where: { UserId: user.id, ApplicationId: otherApplication.id } }),
        ).to.eq(codeCount);
      });

      it('rejects personal tokens in headers and query parameters, even with a session JWT', async () => {
        const personalToken = await fakePersonalToken({ user });
        const codeCount = await models.OAuthAuthorizationCode.count({
          where: { UserId: user.id, ApplicationId: application.id },
        });
        const activityCount = await models.Activity.count({
          where: { UserId: user.id, type: activities.OAUTH_APPLICATION_AUTHORIZED },
        });

        await request(expressApp).post(authorizeUrl()).set('Personal-Token', personalToken.token).expect(401);
        await request(expressApp).post(`${authorizeUrl()}&personalToken=${personalToken.token}`).expect(401);
        await request(expressApp)
          .post(authorizeUrl())
          .set('Personal-Token', personalToken.token)
          .set('Authorization', `Bearer ${user.jwt()}`)
          .expect(401);

        await expectNoNewAuthorization(user, application, codeCount, activityCount);
      });

      it('rejects an explicit OAuth JWT scope without a persisted user token', async () => {
        await request(expressApp)
          .post(authorizeUrl())
          .set('Authorization', `Bearer ${user.jwt({ scope: 'oauth' })}`)
          .expect(401);
      });

      it('keeps the limited token denied by an account-scope mutation after a rejected expansion', async () => {
        const bearer = `Bearer ${user.jwt({ scope: 'oauth', access_token: limitedToken.accessToken })}`;
        await request(expressApp).post(authorizeUrl()).set('Authorization', bearer).expect(401);

        const response = await request(expressApp)
          .post('/graphql/v2')
          .set('Authorization', bearer)
          .send({
            query: 'mutation { inviteMembers(account: { legacyId: 1 }, members: []) { id } }',
          })
          .expect(200);

        expect(response.body.errors?.[0]?.message).to.include('scope');
      });

      it('allows a session to expand an existing grant and exchanges the code with its approved scopes', async () => {
        const response = await request(expressApp)
          .post(authorizeUrl())
          .set('Authorization', `Bearer ${user.jwt({ scope: 'session' })}`)
          .expect(200);
        const code = new URL(response.body.redirect_uri).searchParams.get('code')!;
        const authorization = await models.OAuthAuthorizationCode.findOne({ where: { code } });
        expect(authorization!.scope).to.deep.eq(['email', 'account']);

        const tokenResponse = await request(expressApp)
          .post('/oauth/token')
          .type('application/x-www-form-urlencoded')
          .send({
            grant_type: 'authorization_code',
            code,
            client_id: application.clientId,
            client_secret: application.clientSecret,
            redirect_uri: application.callbackUrl,
            scope: 'root',
          })
          .expect(200);

        expect(tokenResponse.body.scope).to.eq('email account');
        expect(
          (await models.UserToken.findOne({ where: { UserId: user.id, ApplicationId: application.id } }))!.scope,
        ).to.deep.eq(['email', 'account']);
      });
    });

    describe('silent approval (prompt=none)', () => {
      let application: Application, user: User;

      beforeEach(async () => {
        application = await fakeApplication();
        user = await fakeUser();
      });

      const authorizeSilently = (scope: string, jwtUser = user) => {
        const params = new URLSearchParams({
          response_type: 'code',
          client_id: application.clientId,
          redirect_uri: application.callbackUrl,
          prompt: 'none',
          ...(scope && { scope }),
        });
        return request(expressApp)
          .post(`/oauth/authorize?${params.toString()}`)
          .set('Authorization', `Bearer ${jwtUser.jwt()}`);
      };

      const expectConsentRequired = async (response: request.Response) => {
        expect(response.status).to.eq(400);
        expect(response.body.error).to.eq('consent_required');
        expect(response.body.redirect_uri).to.be.undefined;
        expect(await models.OAuthAuthorizationCode.count({ where: { ApplicationId: application.id } })).to.eq(0);
      };

      it('gives a code to a user who already granted the scopes', async () => {
        await fakeUserToken({ user, ApplicationId: application.id, scope: [OAuthScopes.email, OAuthScopes.account] });
        for (const scope of ['email', 'account email', '']) {
          const response = await authorizeSilently(scope).expect(200);
          expect(new URL(response.body.redirect_uri).searchParams.get('code')).to.have.length(64);
        }
      });

      it('refuses a user without a grant, even if someone else has one', async () => {
        await fakeUserToken({ ApplicationId: application.id, scope: [OAuthScopes.email] });
        await fakeUserToken({ user, scope: [OAuthScopes.email] }); // Another application
        await expectConsentRequired(await authorizeSilently('email'));
        await expectConsentRequired(await authorizeSilently(''));
      });

      it('refuses scopes that the grant does not cover', async () => {
        await fakeUserToken({ user, ApplicationId: application.id, scope: [OAuthScopes.email] });
        await expectConsentRequired(await authorizeSilently('email account'));
      });

      it('refuses an expired or revoked grant', async () => {
        const token = await fakeUserToken({
          user,
          ApplicationId: application.id,
          scope: [OAuthScopes.email],
          accessTokenExpiresAt: moment().subtract(1, 'minute').toDate(),
        });
        await expectConsentRequired(await authorizeSilently('email'));
        await token.update({ accessTokenExpiresAt: moment().add(1, 'day').toDate() });
        await token.destroy();
        await expectConsentRequired(await authorizeSilently('email'));
      });

      it('reads the parameters from the body too', async () => {
        const response = await request(expressApp)
          .post('/oauth/authorize')
          .type('form')
          .send({
            response_type: 'code', // eslint-disable-line camelcase
            client_id: application.clientId, // eslint-disable-line camelcase
            redirect_uri: application.callbackUrl, // eslint-disable-line camelcase
            prompt: 'none',
          })
          .set('Authorization', `Bearer ${user.jwt()}`);
        await expectConsentRequired(response);
      });
    });

    it('allows a session to authorize a connection with no scopes', async () => {
      const application = await fakeApplication();
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: application.clientId,
        redirect_uri: application.callbackUrl,
      });
      const response = await request(expressApp)
        .post(`/oauth/authorize?${params.toString()}`)
        .set('Authorization', `Bearer ${application.createdByUser.jwt()}`)
        .expect(200);
      const code = new URL(response.body.redirect_uri).searchParams.get('code')!;
      expect((await models.OAuthAuthorizationCode.findOne({ where: { code } }))!.scope).to.deep.eq([]);

      const tokenResponse = await request(expressApp)
        .post('/oauth/token')
        .type('application/x-www-form-urlencoded')
        .send({
          grant_type: 'authorization_code',
          code,
          client_id: application.clientId,
          client_secret: application.clientSecret,
          redirect_uri: application.callbackUrl,
        })
        .expect(200);
      expect(tokenResponse.body.access_token).to.be.a('string');
      expect(
        (await models.UserToken.findOne({
          where: { UserId: application.CreatedByUserId, ApplicationId: application.id },
        }))!.scope,
      ).to.deep.eq([]);
    });

    for (const scope of ['unknown', 'email unknown']) {
      it(`rejects unsupported scopes: ${scope}`, async () => {
        const application = await fakeApplication();
        const params = new URLSearchParams({
          response_type: 'code',
          client_id: application.clientId,
          redirect_uri: application.callbackUrl,
          scope,
        });
        const response = await request(expressApp)
          .post(`/oauth/authorize?${params.toString()}`)
          .set('Authorization', `Bearer ${application.createdByUser.jwt()}`)
          .expect(400);

        expect(response.body.error).to.eq('invalid_scope');
      });
    }

    it('must provide a client_id', async () => {
      const response = await request(expressApp).post('/oauth/authorize?response_type=code').expect(400);
      const body = response.body;
      expect(body).to.be.an('object');
      expect(body.error).to.eq('invalid_request');
      expect(body.error_description).to.eq('Missing parameter: `client_id`');
    });

    it('must provide a valid client', async () => {
      const randomUser = await fakeUser();
      const response = await request(expressApp)
        .post('/oauth/authorize?response_type=code&client_id=nope')
        .set('Authorization', `Bearer ${randomUser.jwt()}`)
        .expect(400);

      const body = response.body;
      expect(body).to.be.an('object');
      expect(body.error).to.eq('invalid_client');
      expect(body.error_description).to.eq('Invalid client');
    });

    it('must provide an Authorization token', async () => {
      const application = await fakeApplication({ type: 'oAuth' });
      const response = await request(expressApp)
        .post(`/oauth/authorize?response_type=code&client_id=${application.clientId}`)
        .expect(401);

      // Body myst be empty, see https://datatracker.ietf.org/doc/html/rfc6750#section-3.1:
      // "If the request lacks any authentication information (e.g., the client
      // was unaware that authentication is necessary or attempted using an
      // unsupported authentication method), the resource server SHOULD NOT
      // include an error code or other error information.""
      expect(response.body).to.be.empty;
      expect(response.get('www-authenticate')).to.eq('Bearer realm="service"');
    });

    it('must provide a valid Authorization token', async () => {
      const application = await fakeApplication({ type: 'oAuth' });
      const response = await request(expressApp)
        .post(`/oauth/authorize?response_type=code&client_id=${application.clientId}`)
        .set('Authorization', `Bearer NOT A VALID JWT`)
        .expect(401);

      // Body myst be empty, see https://datatracker.ietf.org/doc/html/rfc6750#section-3.1:
      // "If the request lacks any authentication information (e.g., the client
      // was unaware that authentication is necessary or attempted using an
      // unsupported authentication method), the resource server SHOULD NOT
      // include an error code or other error information.""
      expect(response.body).to.be.empty;
      expect(response.get('www-authenticate')).to.eq('Bearer realm="service"');
    });

    it('correctly handles invalid response type', async () => {
      const application = await fakeApplication({ type: 'oAuth' });
      // Get authorization code
      const authorizeParams = new URLSearchParams({
        response_type: 'invalid',
        client_id: application.clientId,
      });

      const authorizeResponse = await request(expressApp)
        .post(`/oauth/authorize?${authorizeParams.toString()}`)
        .set('Content-Type', `application/x-www-form-urlencoded`)
        .set('Authorization', `Bearer ${application.createdByUser.jwt()}`)
        .expect(400);

      const body = authorizeResponse.body;
      expect(body).to.be.an('object');
      expect(body.error).to.eq('unsupported_response_type');
    });

    it('correctly handles denial of the authorization request', async () => {
      const application = await fakeApplication({ type: 'oAuth' });
      // Get authorization code
      const authorizeParams = new URLSearchParams({
        response_type: 'code',
        client_id: application.clientId,
        redirect_uri: application.callbackUrl,
        scope: 'email account',
        allowed: 'false',
      });

      const expectedRedirect = new URL(application.callbackUrl);
      expectedRedirect.searchParams.set('error', 'access_denied');
      expectedRedirect.searchParams.set('error_description', 'Access denied: user denied access to application');

      // For some reason the error_description is encoded differently by URL
      // SearchParams, but the result is effectively the same:
      const expectedRedirectUrl = expectedRedirect.href.replaceAll('+', '%20');

      const authorizeResponse = await request(expressApp)
        .post(`/oauth/authorize?${authorizeParams.toString()}`)
        .set('Content-Type', `application/x-www-form-urlencoded`)
        .set('Authorization', `Bearer ${application.createdByUser.jwt()}`)
        .expect(200);

      const authorizeBody = authorizeResponse.body;
      expect(authorizeBody).to.be.an('object');
      expect(authorizeBody.redirect_uri).to.eq(expectedRedirectUrl);
    });
  });

  describe('token', () => {
    let authorization: OAuthAuthorizationCode,
      validParams: { grant_type: string; code: string; client_id: string; client_secret: string; redirect_uri: string };

    beforeEach(async () => {
      authorization = await fakeOAuthAuthorizationCode();
      validParams = {
        grant_type: 'authorization_code',
        code: authorization.code,
        client_id: authorization.application!.clientId,
        client_secret: authorization.application!.clientSecret,
        redirect_uri: authorization.application!.callbackUrl,
      };
    });

    it('works with valid params', async () => {
      await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(validParams)
        .expect(200);
    });

    it('invalidates the authorization code', async () => {
      // First request should succeed
      await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(validParams)
        .expect(200);

      // Second request should fail
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(validParams)
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_grant',
        error_description: 'Invalid authorization code',
      });
    });

    it('throws if the authorization is expired', async () => {
      await authorization.update({ expiresAt: new Date(Date.now() - 1000000) });
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(validParams)
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_grant',
        error_description: 'Invalid grant: authorization code has expired',
      });
    });

    it('must provide a client_id', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, client_id: null })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_client',
        error_description: 'Invalid client: cannot retrieve client credentials',
      });
    });

    it('must provide a valid client_id', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, client_id: 'NOPE' })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_client',
        error_description: 'Invalid client',
      });
    });

    it('must provide a client secret', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, client_secret: null })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_client',
        error_description: 'Invalid client: cannot retrieve client credentials',
      });
    });

    it('must provide a valid client secret', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, client_secret: 'NOPE' })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_client',
        error_description: 'Invalid client credentials',
      });
    });

    it('must provide a grant type', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, grant_type: null })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_request',
        error_description: 'Missing parameter: `grant_type`',
      });
    });

    it('must provide a valid grant type', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, grant_type: 'NOPE' })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'unsupported_grant_type',
        error_description: 'Unsupported grant type: `grant_type` is invalid',
      });
    });

    it('must provide a code', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, code: null })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_request',
        error_description: 'Missing parameter: `code`',
      });
    });

    it('must provide a valid code', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, code: 'NOPE' })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_grant',
        error_description: 'Invalid authorization code',
      });
    });

    it('must provide a redirect URI', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, redirect_uri: null })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_request',
        error_description: 'Invalid request: `redirect_uri` is not a valid URI',
      });
    });

    it('must provide a valid redirect URI', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, redirect_uri: 'NOPE' })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_request',
        error_description: 'Invalid request: `redirect_uri` is not a valid URI',
      });
    });

    it('must provide a redirect URI that matches the authorization', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({ ...validParams, redirect_uri: 'http://not-the-right-uri.com' })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_request',
        error_description: 'Invalid request: `redirect_uri` is invalid',
      });
    });

    describe('PKCE', async () => {
      let authorization: OAuthAuthorizationCode,
        validParams: {
          grant_type: string;
          code: string;
          client_id: string;
          client_secret: string;
          redirect_uri: string;
          code_verifier: string;
        },
        codeVerifier,
        codeChallenge;

      beforeEach(async () => {
        codeVerifier = generatePKCECodeVerifier();
        codeChallenge = await calculatePKCECodeChallenge(codeVerifier);

        authorization = await fakeOAuthAuthorizationCode({
          codeChallenge: codeChallenge,
          codeChallengeMethod: 'S256',
        });

        validParams = {
          grant_type: 'authorization_code',
          code: authorization.code,
          client_id: authorization.application!.clientId,
          client_secret: authorization.application!.clientSecret,
          redirect_uri: authorization.application!.callbackUrl,
          code_verifier: codeVerifier,
        };
      });

      it('succeeds with a valid code_verifier', async () => {
        await request(expressApp)
          .post('/oauth/token')
          .type(`application/x-www-form-urlencoded`)
          .send({ ...validParams })
          .expect(200);
      });

      it('must provide a code_verifier', async () => {
        const response = await request(expressApp)
          .post('/oauth/token')
          .type(`application/x-www-form-urlencoded`)
          .send({
            grant_type: 'authorization_code',
            code: authorization.code,
            client_id: authorization.application!.clientId,
            client_secret: authorization.application!.clientSecret,
            redirect_uri: authorization.application!.callbackUrl,
          })
          .expect(400);

        expect(response.body).to.deep.eq({
          error: 'invalid_grant',
          error_description: 'Missing parameter: `code_verifier`',
        });
      });

      it('must provide a code_verifier that matches the PKCE code challenge', async () => {
        const response = await request(expressApp)
          .post('/oauth/token')
          .type(`application/x-www-form-urlencoded`)
          .send({ ...validParams, code_verifier: 'not-valid' })
          .expect(400);

        expect(response.body).to.deep.eq({
          error: 'invalid_request',
          error_description: 'Invalid parameter: `code_verifier`',
        });
      });
    });
  });

  describe('refresh token', () => {
    let application: Application,
      user: User,
      originalToken: { access_token: string; refresh_token: string },
      refreshTokenParams: Record<string, string>;

    beforeEach(async () => {
      // Create application and user
      application = await fakeApplication();
      user = application.createdByUser;

      // Get an initial access token with authorization code flow
      const authorizeParams = new URLSearchParams({
        response_type: 'code',
        client_id: application.clientId,
        redirect_uri: application.callbackUrl,
        scope: 'email account',
      });

      const authorizeResponse = await request(expressApp)
        .post(`/oauth/authorize?${authorizeParams.toString()}`)
        .set('Content-Type', `application/x-www-form-urlencoded`)
        .set('Authorization', `Bearer ${user.jwt()}`)
        .expect(200);

      const redirectUri = new URL(authorizeResponse.body['redirect_uri']);
      const code = redirectUri.searchParams.get('code')!;

      const tokenResponse = await request(expressApp)
        .post(`/oauth/token`)
        .type(`application/x-www-form-urlencoded`)
        .send({
          grant_type: 'authorization_code',
          code,
          client_id: application.clientId,
          client_secret: application.clientSecret,
          redirect_uri: application.callbackUrl,
        })
        .expect(200);

      originalToken = tokenResponse.body;

      refreshTokenParams = {
        grant_type: 'refresh_token',
        refresh_token: originalToken.refresh_token,
        client_id: application.clientId,
        client_secret: application.clientSecret,
      };
    });

    it('successfully exchanges a refresh token for a new access token', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(refreshTokenParams)
        .expect(200);

      const newToken = response.body;
      expect(newToken).to.be.an('object');
      expect(newToken.access_token).to.be.a('string');
      expect(newToken.access_token).to.not.eq(originalToken.access_token); // New access token
      expect(newToken.refresh_token).to.be.a('string');
      expect(newToken.token_type).to.eq('Bearer');
      expect(newToken.expires_in).to.eq(7776000); // 90 days
      expect(newToken.scope).to.eq('email account');

      // Verify the new access token is valid by making a GraphQL request
      const gqlRequestResult = await request(expressApp)
        .post('/graphql/v2')
        .set('Authorization', `Bearer ${newToken.access_token}`)
        .accept('application/json')
        .send({
          query: '{ loggedInAccount { legacyId } }',
        });

      const jsonResponse = JSON.parse(gqlRequestResult.text);
      expect(jsonResponse.data.loggedInAccount.legacyId).to.eq(user.CollectiveId);
    });

    it('invalidates the old access token after refresh', async () => {
      // First, verify the original token works
      let gqlRequestResult = await request(expressApp)
        .post('/graphql/v2')
        .set('Authorization', `Bearer ${originalToken.access_token}`)
        .accept('application/json')
        .send({
          query: '{ loggedInAccount { legacyId } }',
        });

      let jsonResponse = JSON.parse(gqlRequestResult.text);
      expect(jsonResponse.data.loggedInAccount.legacyId).to.eq(user.CollectiveId);

      // Use refresh token to get a new access token
      await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(refreshTokenParams)
        .expect(200);

      // Now the old token should be invalid
      gqlRequestResult = await request(expressApp)
        .post('/graphql/v2')
        .set('Authorization', `Bearer ${originalToken.access_token}`)
        .accept('application/json')
        .send({
          query: '{ loggedInAccount { legacyId } }',
        })
        .expect(200);

      jsonResponse = JSON.parse(gqlRequestResult.text);
      expect(jsonResponse.data.loggedInAccount).to.be.null; // User should not be authenticated
    });

    it('invalidates the old refresh token after use', async () => {
      // First refresh should succeed
      await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(refreshTokenParams)
        .expect(200);

      // Second attempt with the same refresh token should fail
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(refreshTokenParams)
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_grant',
        error_description: 'Invalid refresh token',
      });
    });

    it('requires a valid refresh token', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({
          ...refreshTokenParams,
          refresh_token: 'invalid_refresh_token',
        })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_grant',
        error_description: 'Invalid refresh token',
      });
    });

    it('requires client_id', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({
          ...refreshTokenParams,
          client_id: null,
        })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_client',
        error_description: 'Invalid client: cannot retrieve client credentials',
      });
    });

    it('requires valid client_id', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({
          ...refreshTokenParams,
          client_id: 'invalid_client_id',
        })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_client',
        error_description: 'Invalid client',
      });
    });

    it('requires client_secret', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({
          ...refreshTokenParams,
          client_secret: null,
        })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_client',
        error_description: 'Invalid client: cannot retrieve client credentials',
      });
    });

    it('requires valid client_secret', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({
          ...refreshTokenParams,
          client_secret: 'invalid_secret',
        })
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_client',
        error_description: 'Invalid client credentials',
      });
    });

    it('preserves the original scope when refreshing', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(refreshTokenParams)
        .expect(200);

      const newToken = response.body;
      expect(newToken.scope).to.eq('email account');

      // Verify the JWT has the correct scope
      const decodedToken = jwt.verify(newToken.access_token, config.keys.opencollective.jwtSecret) as jwt.JwtPayload;
      expect(decodedToken.scope).to.eq('oauth');
    });

    it('rejects an attempt to expand scope during refresh', async () => {
      const response = await request(expressApp)
        .post('/oauth/token')
        .type('application/x-www-form-urlencoded')
        .send({ ...refreshTokenParams, scope: 'email account root' })
        .expect(400);

      expect(response.body.error).to.eq('invalid_scope');
      // The OAuth library checks the scope before revoking, so the original token survives and no broader token is issued.
      const tokens = await models.UserToken.findAll({ where: { UserId: user.id, ApplicationId: application.id } });
      expect(tokens).to.have.length(1);
      expect(tokens[0].refreshToken).to.eq(originalToken.refresh_token);
    });

    it('issues a new refresh token on each refresh', async () => {
      const firstRefreshResponse = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(refreshTokenParams)
        .expect(200);

      const firstNewToken = firstRefreshResponse.body;
      expect(firstNewToken.refresh_token).to.not.eq(originalToken.refresh_token);

      // Use the new refresh token
      const secondRefreshResponse = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send({
          ...refreshTokenParams,
          refresh_token: firstNewToken.refresh_token,
        })
        .expect(200);

      const secondNewToken = secondRefreshResponse.body;
      expect(secondNewToken.refresh_token).to.not.eq(firstNewToken.refresh_token);
      expect(secondNewToken.access_token).to.not.eq(firstNewToken.access_token);
    });

    it('rejects expired refresh tokens', async () => {
      // Manually expire the refresh token in the database
      const userToken = (await models.UserToken.findOne({
        where: { refreshToken: originalToken.refresh_token },
      }))!;
      await userToken.update({ refreshTokenExpiresAt: new Date(Date.now() - 1000000) });

      const response = await request(expressApp)
        .post('/oauth/token')
        .type(`application/x-www-form-urlencoded`)
        .send(refreshTokenParams)
        .expect(400);

      expect(response.body).to.deep.eq({
        error: 'invalid_grant',
        error_description: 'Invalid grant: refresh token has expired',
      });
    });

    it('can use a refresh token multiple times if a new one is issued each time', async () => {
      let currentRefreshToken = originalToken.refresh_token;

      // Perform 3 refresh cycles
      for (let i = 0; i < 3; i++) {
        const response = await request(expressApp)
          .post('/oauth/token')
          .type(`application/x-www-form-urlencoded`)
          .send({
            grant_type: 'refresh_token',
            refresh_token: currentRefreshToken,
            client_id: application.clientId,
            client_secret: application.clientSecret,
          })
          .expect(200);

        const newToken = response.body;
        expect(newToken.access_token).to.be.a('string');
        expect(newToken.refresh_token).to.be.a('string');
        expect(newToken.refresh_token).to.not.eq(currentRefreshToken);

        // Verify the new access token works
        const gqlRequestResult = await request(expressApp)
          .post('/graphql/v2')
          .set('Authorization', `Bearer ${newToken.access_token}`)
          .accept('application/json')
          .send({
            query: '{ loggedInAccount { legacyId } }',
          });

        const jsonResponse = JSON.parse(gqlRequestResult.text);
        expect(jsonResponse.data.loggedInAccount.legacyId).to.eq(user.CollectiveId);

        // Update for next iteration
        currentRefreshToken = newToken.refresh_token;
      }
    });
  });
});
