import bcrypt from 'bcrypt';
import { expect } from 'chai';
import config from 'config';
import { omit } from 'lodash';
import httpMocks from 'node-mocks-http';
import sinon, { SinonSandbox } from 'sinon';

import ActivityTypes from '../../../server/constants/activities';
import {
  exchangeLoginToken,
  exists,
  refreshToken,
  resendEmailVerificationOTP,
  signin,
  signup,
  verifyEmail,
} from '../../../server/controllers/users';
import { generateLoaders } from '../../../server/graphql/loaders';
import { OTP_RATE_LIMIT_MAX_ATTEMPTS, OTP_SESSION_MAX_AGE } from '../../../server/lib/auth';
import cache, { sessionCache } from '../../../server/lib/cache';
import emailLib from '../../../server/lib/email';
import errors from '../../../server/lib/errors';
import logger from '../../../server/lib/logger';
import * as mutexLib from '../../../server/lib/mutex';
import * as sentryLib from '../../../server/lib/sentry';
import models from '../../../server/models';
import { fakeUser, randEmail, randIPV4 } from '../../test-helpers/fake-data';

describe('server/controllers/users', () => {
  let sandbox: SinonSandbox;

  before(async () => {
    sandbox = sinon.createSandbox();
  });
  beforeEach(() => {
    sessionCache.clear();
    cache.clear();
  });

  afterEach(() => {
    sandbox.restore();
    sessionCache.clear();
    cache.clear();
  });

  const makeSignupRequest = async (email: string, ip: string) => {
    const request = httpMocks.createRequest({
      method: 'POST',
      url: `/users/signup`,
      body: {
        email,
      },
      ip,
    });
    request.loaders = generateLoaders({});
    const response = httpMocks.createResponse();

    await signup(request, response);
    return response;
  };

  const makeResendOtpRequest = async (email: string, sessionId: string, ip: string) => {
    const request = httpMocks.createRequest({
      method: 'POST',
      url: `/users/resend-otp`,
      body: {
        email,
        sessionId,
      },
      ip,
    });
    request.loaders = generateLoaders({});
    const response = httpMocks.createResponse();

    await resendEmailVerificationOTP(request, response);
    return response;
  };

  const makeVerifyOtpRequest = async (email: string, otp: string, sessionId: string, ip: string) => {
    const request = httpMocks.createRequest({
      method: 'POST',
      url: `/users/verify-email`,
      body: {
        email,
        otp,
        sessionId,
      },
      ip,
    });
    request.loaders = generateLoaders({});
    const response = httpMocks.createResponse();

    await verifyEmail(request, response);
    return response;
  };

  const makeSignInRequest = async (email: string, ip: string) => {
    const request = httpMocks.createRequest({
      method: 'POST',
      url: `/users/signin`,
      body: {
        user: {
          email,
        },
      },
      ip,
    });
    request.loaders = generateLoaders({});
    const response = httpMocks.createResponse();

    await signin(request, response, () => {});
    return response;
  };

  describe('exists', () => {
    const makeExistsRequest = async (email: string, ip: string) => {
      const request = httpMocks.createRequest({ method: 'GET', url: '/users/exists', query: { email }, ip });
      const response = httpMocks.createResponse();
      const sendSpy = sandbox.spy(response, 'send');
      await exists(request, response);
      return { response, sendSpy };
    };

    it('returns whether the user exists', async () => {
      const user = await fakeUser();
      const ip = randIPV4();

      expect((await makeExistsRequest(user.email, ip)).response._getData()).to.eql({ exists: true });
      expect((await makeExistsRequest(randEmail(), ip)).response._getData()).to.eql({ exists: false });
    });

    it('sends a single rate limit error without looking up the user once the limit is exceeded', async () => {
      const user = await fakeUser();
      const ip = randIPV4();
      for (let i = 0; i < config.limits.search.email.perHourPerIp; i++) {
        await makeExistsRequest(user.email, ip);
      }

      const findOneSpy = sandbox.spy(models.User, 'findOne');
      const { response, sendSpy } = await makeExistsRequest(user.email, ip);

      expect(sendSpy.callCount).to.eql(1);
      expect(response._getData()).to.eql({ error: { message: 'Rate limit exceeded' } });
      expect(findOneSpy.called).to.be.false;
    });
  });

  describe('token scope errors', () => {
    // Must be errors from `lib/errors` so that the Express error handler answers with a 4xx and does not report them
    // to Sentry (OC-API-7KR)
    it('rejects a non-login token on exchangeLoginToken with a known 400 error', async () => {
      const user = await fakeUser();
      const request = httpMocks.createRequest({ method: 'POST', url: '/users/exchange-login-token', ip: randIPV4() });
      request.remoteUser = user;
      request.jwtPayload = { scope: 'session' } as typeof request.jwtPayload;
      const next = sandbox.spy();
      await exchangeLoginToken(request, httpMocks.createResponse(), next);
      expect(next.calledOnce).to.be.true;
      const error = next.firstCall.args[0];
      expect(error).to.be.instanceOf(errors.BadRequest);
      expect(error.code).to.eq(400);
      expect(error.message).to.eq('Cannot use this token on this route (scope: session, expected: login)');
    });

    it('rejects an OAuth access token on refreshToken with a known 400 error', async () => {
      const user = await fakeUser();
      const request = httpMocks.createRequest({ method: 'POST', url: '/users/refresh-token', ip: randIPV4() });
      request.remoteUser = user;
      request.jwtPayload = { scope: 'session', access_token: 'token' } as typeof request.jwtPayload; // eslint-disable-line camelcase
      const next = sandbox.spy();
      await refreshToken(request, httpMocks.createResponse(), next);
      expect(next.calledOnce).to.be.true;
      const error = next.firstCall.args[0];
      expect(error).to.be.instanceOf(errors.BadRequest);
      expect(error.code).to.eq(400);
    });
  });

  describe('signin', () => {
    it('rejects unknown emails without creating a user or sending an email', async () => {
      const sendStub = sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const response = await makeSignInRequest(email, randIPV4());

      expect(response._getStatusCode()).to.eql(400);
      expect(response._getData().errorCode).to.eql('EMAIL_DOES_NOT_EXIST');
      expect(await models.User.findOne({ where: { email } })).to.not.exist;
      expect(sendStub.calledWith(sinon.match.any, email)).to.be.false;
    });

    it('ignores createProfile: true for unknown emails', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const request = httpMocks.createRequest({
        method: 'POST',
        url: `/users/signin`,
        body: { user: { email }, createProfile: true },
        ip: randIPV4(),
      });
      request.loaders = generateLoaders({});
      const response = httpMocks.createResponse();

      await signin(request, response, () => {});

      expect(response._getStatusCode()).to.eql(400);
      expect(await models.User.findOne({ where: { email } })).to.not.exist;
    });

    it('rejects requests without a valid email with a 400', async () => {
      const findOneSpy = sandbox.spy(models.User, 'findOne');
      const bodies = [{ user: { password: 'x' } }, { user: 'foo' }, { user: { email: 42 } }, { user: { email: '' } }];
      for (const body of bodies) {
        const request = httpMocks.createRequest({ method: 'POST', url: `/users/signin`, body, ip: randIPV4() });
        request.loaders = generateLoaders({});
        const response = httpMocks.createResponse();
        const next = sinon.spy();

        await signin(request, response, next);

        expect(response._getStatusCode()).to.eql(400);
        expect(response._getData().errorCode).to.eql('INVALID_EMAIL');
        expect(next.called).to.be.false;
      }
      expect(findOneSpy.called).to.be.false;
    });

    it('still signs in existing users', async () => {
      const sendStub = sandbox.stub(emailLib, 'send').resolves();
      const user = await fakeUser({ confirmedAt: new Date() });

      const response = await makeSignInRequest(user.email, randIPV4());

      expect(response._getStatusCode()).to.eql(200);
      expect(sendStub.calledWith(ActivityTypes.USER_NEW_TOKEN)).to.be.true;
    });
  });

  describe('signup', () => {
    it('should create a new user, create a session information about the OTP and send OTP through email', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);
      expect(response._getData().sessionId).to.be.a('string');

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      expect(otpSession.secret).to.be.a('string');
      expect(otpSession.userId).to.be.a('number');
      expect(otpSession.tries).to.equal(0);

      const user = await models.User.findByPk(otpSession.userId, {
        include: [{ model: models.Collective, as: 'collective' }],
      });
      expect(user.confirmedAt).to.be.null;
      expect(user.data.requiresVerification).to.be.true;
      expect(user.collective.data.isSuspended).to.be.true;

      expect(emailLib.send).to.have.been.calledWithMatch(ActivityTypes.USER_OTP_REQUESTED, user.email);
    });

    it('should stamp the OTP session with the absolute lifetime start (createdAt)', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const before = Date.now();

      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      expect(otpSession.createdAt).to.be.a('number');
      // createdAt must anchor the absolute TTL, so it has to be "now" - not the session's expiry
      expect(otpSession.createdAt).to.be.at.least(before);
      expect(otpSession.createdAt).to.be.at.most(Date.now());
      expect(OTP_SESSION_MAX_AGE).to.be.greaterThan(0);
    });

    it('should reuse an existing unconfirmed user as an alternative to the magic-link ', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const user = await fakeUser({ confirmedAt: null });
      const response = await makeSignupRequest(user.email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);

      const otpSessionKey = `otp_signup_${user.email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      expect(otpSession.secret).to.be.a('string');
      expect(otpSession.userId).to.be.a('number');
      expect(otpSession.tries).to.equal(0);

      expect(emailLib.send).to.have.been.calledWithMatch(ActivityTypes.USER_OTP_REQUESTED, user.email);
    });

    it('should fail if a verified user already exists', async () => {
      const user = await fakeUser({ confirmedAt: new Date() });

      const response = await makeSignupRequest(user.email, randIPV4());
      expect(response._getStatusCode()).to.eql(403);
      expect(response._getData()).to.eql({ error: { message: 'User already exists', type: 'USER_ALREADY_EXISTS' } });
    });

    it('should fail if an ongoing OTP request exists', async () => {
      const email = randEmail();

      await makeSignupRequest(email, randIPV4());
      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(401);
      expect(response._getData()).to.eql({
        error: { message: 'OTP request already exists', type: 'OTP_REQUEST_EXISTS' },
      });
    });

    it('should be rate-limited on the request IP', async () => {
      const ip = randIPV4();

      for (let i = 0; i < OTP_RATE_LIMIT_MAX_ATTEMPTS + 2; i++) {
        await makeSignupRequest(randEmail(), ip);
      }
      const response = await makeSignupRequest(randEmail(), ip);
      expect(response._getStatusCode()).to.eql(403);
    });

    it('should be rate-limited on the email', async () => {
      const email = randEmail();

      for (let i = 0; i < OTP_RATE_LIMIT_MAX_ATTEMPTS; i++) {
        await makeSignupRequest(email, randIPV4());
      }

      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(403);
    });

    it('should share one per-email budget between signup and resend-otp (no alternation bypass)', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      // Every call comes from a fresh IP, so only the per-email budget can stop the alternation
      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);
      const sessionId = response._getData().sessionId;

      await makeResendOtpRequest(email, sessionId, randIPV4()); // 2
      await makeSignupRequest(email, randIPV4()); // 3 - 401 OTP_REQUEST_EXISTS, but it still costs
      await makeResendOtpRequest(email, sessionId, randIPV4()); // 4
      await makeSignupRequest(email, randIPV4()); // 5 - budget now exhausted

      // Alternating the two routes must not unlock calls that neither route would get alone
      const resendResponse = await makeResendOtpRequest(email, sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(403);
      expect(resendResponse._getData()).to.eql({
        error: { message: 'Rate limit exceeded', type: 'RATE_LIMIT_EXCEEDED' },
      });

      const signupResponse = await makeSignupRequest(email, randIPV4());
      expect(signupResponse._getStatusCode()).to.eql(403);
      expect(signupResponse._getData()).to.eql({
        error: { message: 'Rate limit exceeded', type: 'RATE_LIMIT_EXCEEDED' },
      });

      // verify-email keeps its own budget and stays reachable - it sends no mail
      const verifyResponse = await makeVerifyOtpRequest(email, '023456', sessionId, randIPV4());
      expect(verifyResponse._getData()).to.eql({
        error: { message: 'Invalid or expired OTP code', type: 'INVALID_OTP' },
      });
    });

    it('should be impossible to use a pending verification email to sign-in', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      let response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);

      response = await makeSignInRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(403);
      expect(response._getData()).to.eql({
        message: 'Email awaiting verification',
        errorCode: 'EMAIL_AWAITING_VERIFICATION',
      });
    });

    it('should drop the OTP session when the OTP email fails to send, so a retry can succeed', async () => {
      sandbox.stub(sentryLib, 'reportErrorToSentry');
      const sendStub = sandbox.stub(emailLib, 'send');
      sendStub.onFirstCall().rejects(new Error('SMTP unavailable'));
      sendStub.resolves();
      const email = randEmail();

      const failedResponse = await makeSignupRequest(email, randIPV4());
      expect(failedResponse._getStatusCode()).to.eql(500);
      expect(failedResponse._getData()).to.eql({
        error: { message: 'Error sending OTP email', type: 'EMAIL_SEND_ERROR' },
      });
      // The sessionId was never returned, so a cached session could only lock the caller out
      expect(await sessionCache.get(`otp_signup_${email}`)).to.be.undefined;

      const retryResponse = await makeSignupRequest(email, randIPV4());
      expect(retryResponse._getStatusCode()).to.eql(200);
      expect(retryResponse._getData().sessionId).to.be.a('string');
      expect(sendStub).to.have.been.calledTwice;
    });

    it('should not let resend-otp calls without a valid session spend the per-email budget', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const ip = randIPV4();
      for (let i = 0; i < OTP_RATE_LIMIT_MAX_ATTEMPTS; i++) {
        const resendResponse = await makeResendOtpRequest(email, undefined, ip);
        expect(resendResponse._getStatusCode()).to.eql(401);
      }

      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);
      expect(response._getData().sessionId).to.be.a('string');
    });
  });

  describe('resendEmailVerificationOTP', () => {
    it('shoud fail if we are not waiting for an OTP for provided email', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);
      const responseData = response._getData();
      expect(responseData.sessionId).to.be.a('string');

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;

      const user = await models.User.findByPk(otpSession.userId);
      expect(user.confirmedAt).to.be.null;
      expect(user.data.requiresVerification).to.be.true;

      expect(emailLib.send).to.have.been.calledWithMatch(ActivityTypes.USER_OTP_REQUESTED, user.email);

      const otherEmail = randEmail();
      const resendResponse = await makeResendOtpRequest(otherEmail, responseData.sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(401);
      expect(emailLib.send).to.have.not.been.calledWithMatch(ActivityTypes.USER_OTP_REQUESTED, otherEmail);
    });

    it('shoud generate a new OTP and send it to the same email', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);
      const responseData = response._getData();
      expect(responseData.sessionId).to.be.a('string');

      const otpSessionKey = `otp_signup_${email}`;
      let otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      expect(otpSession.secret).to.be.a('string');
      expect(otpSession.userId).to.be.a('number');
      expect(otpSession.tries).to.equal(0);
      const firstSecret = otpSession.secret;

      const user = await models.User.findByPk(otpSession.userId);
      expect(user.data.requiresVerification).to.be.true;
      expect(user.confirmedAt).to.be.null;

      expect(emailLib.send).to.have.been.calledWithMatch(ActivityTypes.USER_OTP_REQUESTED, user.email);
      const firstOtp = (emailLib.send as sinon.SinonStub).getCall(0).args[2]['otp'];

      const resendResponse = await makeResendOtpRequest(email, responseData.sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(200);
      const secondOtp = (emailLib.send as sinon.SinonStub).getCall(1).args[2]['otp'];
      expect(secondOtp).to.not.equal(firstOtp);

      otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      expect(otpSession.secret).to.be.a('string');
      expect(otpSession.secret).to.not.equal(firstSecret);
    });

    it('should preserve the original createdAt when rebuilding the session (resend must not extend the absolute lifetime)', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const response = await makeSignupRequest(email, randIPV4());
      expect(response._getStatusCode()).to.eql(200);
      const responseData = response._getData();

      const otpSessionKey = `otp_signup_${email}`;
      const initialSession = await sessionCache.get(otpSessionKey);
      expect(initialSession.createdAt).to.be.a('number');

      const resendResponse = await makeResendOtpRequest(email, responseData.sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(200);

      const rebuiltSession = await sessionCache.get(otpSessionKey);
      expect(rebuiltSession).to.exist;
      expect(rebuiltSession.createdAt).to.equal(initialSession.createdAt);
    });

    it('should reject and clear a session that outlived OTP_SESSION_MAX_AGE', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      await sessionCache.set(
        otpSessionKey,
        { ...otpSession, createdAt: Date.now() - (OTP_SESSION_MAX_AGE + 60) * 1000 },
        OTP_SESSION_MAX_AGE,
      );

      const sendCountBefore = (emailLib.send as sinon.SinonStub).callCount;
      const resendResponse = await makeResendOtpRequest(email, responseData.sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(401);
      // No new OTP may be emailed for an expired challenge
      expect((emailLib.send as sinon.SinonStub).callCount).to.equal(sendCountBefore);

      const remaining = await sessionCache.get(otpSessionKey);
      expect(remaining).to.be.undefined;
    });

    it('should fail closed on a session that predates the createdAt field', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      const responseData = otpResponse._getData();

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      await sessionCache.set(otpSessionKey, omit(otpSession, ['createdAt']), OTP_SESSION_MAX_AGE);

      const sendCountBefore = (emailLib.send as sinon.SinonStub).callCount;
      const resendResponse = await makeResendOtpRequest(email, responseData.sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(401);
      expect((emailLib.send as sinon.SinonStub).callCount).to.equal(sendCountBefore);

      const remaining = await sessionCache.get(otpSessionKey);
      expect(remaining).to.be.undefined;
    });

    it('should refuse and clear the session when the user has already confirmed their email', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);

      // Confirming out-of-band never clears `data.requiresVerification`, so the existing gate alone
      // would keep re-sending OTPs and refreshing the session past the confirmation.
      await models.User.update({ confirmedAt: new Date() }, { where: { id: otpSession.userId } });

      const sendCountBefore = (emailLib.send as sinon.SinonStub).callCount;
      const resendResponse = await makeResendOtpRequest(email, responseData.sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(401);
      expect((emailLib.send as sinon.SinonStub).callCount).to.equal(sendCountBefore);

      const remaining = await sessionCache.get(otpSessionKey);
      expect(remaining).to.be.undefined;
    });

    it('should resend an OTP to an existing unconfirmed user that does not carry requiresVerification', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      // Shaped like the users created by `server/lib/guest-accounts.ts`
      const user = await fakeUser({ confirmedAt: null, data: { creationRequest: { ip: randIPV4() } } });
      expect(user.data.requiresVerification).to.be.undefined;

      const otpResponse = await makeSignupRequest(user.email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const { sessionId } = otpResponse._getData();

      const resendResponse = await makeResendOtpRequest(user.email, sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(200);
      expect(resendResponse._getData()).to.eql({ success: true });
      expect(emailLib.send).to.have.been.calledTwice;

      // The session survives and the new code verifies the email
      const otpSession = await sessionCache.get(`otp_signup_${user.email}`);
      expect(otpSession?.sessionId).to.equal(sessionId);
      const otp = (emailLib.send as sinon.SinonStub).getCall(1).args[2].otp;
      const verifyResponse = await makeVerifyOtpRequest(user.email, otp, sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(200);
    });
  });

  describe('verifyEmail', () => {
    it('should verify OTP and confirm user email', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();
      expect(responseData.sessionId).to.be.a('string');

      const otpSessionKey = `otp_signup_${email}`;
      let otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      const user = await models.User.findByPk(otpSession.userId);
      expect(user.data.requiresVerification).to.be.true;

      const sendEmailCall = (emailLib.send as sinon.SinonStub).getCall(0);
      const otp = sendEmailCall.args[2].otp;
      const verifyResponse = await makeVerifyOtpRequest(email, otp, responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(200);

      // Should add confirmedAt to user
      await user.reload({ include: [{ model: models.Collective, as: 'collective' }] });
      expect(user.confirmedAt).to.be.instanceOf(Date);
      expect(user.data.requiresVerification).to.be.undefined;
      expect(user.collective.data.isSuspended).to.be.undefined;

      // Should clear OTP session
      otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.be.undefined;
    });

    it('should fail with an invalid OTP', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();
      expect(responseData.sessionId).to.be.a('string');

      const otpSessionKey = `otp_signup_${email}`;
      let otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;

      const verifyResponse = await makeVerifyOtpRequest(email, '023456', responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);

      otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      expect(otpSession.tries).to.equal(1);
    });

    it('should fail with an expired OTP', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();
      expect(responseData.sessionId).to.be.a('string');

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;

      // Simulate expiry
      await sessionCache.delete(otpSessionKey);

      const sendEmailCall = (emailLib.send as sinon.SinonStub).getCall(0);
      const otp = sendEmailCall.args[2].otp;
      const verifyResponse = await makeVerifyOtpRequest(email, otp, responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);
    });

    it('should clear the OTP session but keep the User and Collective rows after too many failed attempts', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();
      expect(responseData.sessionId).to.be.a('string');

      const otpSessionKey = `otp_signup_${email}`;
      let otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      const userId = otpSession.userId;

      let verifyResponse = await makeVerifyOtpRequest(email, '023456', responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);
      verifyResponse = await makeVerifyOtpRequest(email, '023456', responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);

      otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      expect(otpSession.tries).to.equal(2);

      for (let i = 0; i < OTP_RATE_LIMIT_MAX_ATTEMPTS - 2; i++) {
        verifyResponse = await makeVerifyOtpRequest(email, '023456', responseData.sessionId, randIPV4());
      }
      expect(verifyResponse._getStatusCode()).to.eql(403);

      // Three wrong codes invalidate the OTP session and do nothing else: a failed unauthenticated
      // proof must never authorize a persistent destructive change on an account the caller may not own.
      otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.be.undefined;

      const user = await models.User.findByPk(userId, {
        include: [{ model: models.Collective, as: 'collective', paranoid: false }],
        paranoid: false,
      });
      expect(user.deletedAt).to.be.null;
      expect(user.collective.deletedAt).to.be.null;
      expect(user.email).to.equal(email.toLowerCase().trim());
      expect(user.confirmedAt).to.be.null;
    });

    it('should clear the session and reject when the user has already confirmed their email', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();
      const otp = (emailLib.send as sinon.SinonStub).getCall(0).args[2]['otp'];

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      const userId = otpSession.userId;

      // The victim confirms out-of-band (e.g. through the magic link) while the session is still live
      await models.User.update({ confirmedAt: new Date() }, { where: { id: userId } });

      const verifyResponse = await makeVerifyOtpRequest(email, otp, responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);
      // Even the correct OTP must not mint a session for an already-confirmed account
      expect(verifyResponse._getData()).to.not.have.property('token');

      const user = await models.User.findByPk(userId, { paranoid: false });
      expect(user.deletedAt).to.be.null;

      const remaining = await sessionCache.get(otpSessionKey);
      expect(remaining).to.be.undefined;
    });

    it('should still compare the OTP before rejecting an already-confirmed user (no timing oracle)', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      const responseData = otpResponse._getData();

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      await models.User.update({ confirmedAt: new Date() }, { where: { id: otpSession.userId } });

      // Rejecting early, before this comparison, would make confirmed accounts measurably faster to
      // answer than unconfirmed ones and leak account state through latency.
      const bcryptCompare = sandbox.spy(bcrypt, 'compare');
      await makeVerifyOtpRequest(email, '023456', responseData.sessionId, randIPV4());
      expect(bcryptCompare.called).to.be.true;
    });

    it('should reject and clear a session that outlived OTP_SESSION_MAX_AGE', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();
      const otp = (emailLib.send as sinon.SinonStub).getCall(0).args[2]['otp'];

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      const userId = otpSession.userId;

      // Simulate a session kept alive past its absolute lifetime (resend refreshes the idle TTL)
      await sessionCache.set(
        otpSessionKey,
        { ...otpSession, createdAt: Date.now() - (OTP_SESSION_MAX_AGE + 60) * 1000 },
        OTP_SESSION_MAX_AGE,
      );

      // Even the correct OTP must not verify past the absolute lifetime
      const verifyResponse = await makeVerifyOtpRequest(email, otp, responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);
      expect(verifyResponse._getData()).to.not.have.property('token');

      const remaining = await sessionCache.get(otpSessionKey);
      expect(remaining).to.be.undefined;

      const user = await models.User.findByPk(userId, { paranoid: false });
      expect(user.deletedAt).to.be.null;
      expect(user.confirmedAt).to.be.null;
    });

    it('should fail closed on a session that predates the createdAt field', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      const responseData = otpResponse._getData();
      const otp = (emailLib.send as sinon.SinonStub).getCall(0).args[2]['otp'];

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      await sessionCache.set(otpSessionKey, omit(otpSession, ['createdAt']), OTP_SESSION_MAX_AGE);

      const verifyResponse = await makeVerifyOtpRequest(email, otp, responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);
      expect(verifyResponse._getData()).to.not.have.property('token');

      const remaining = await sessionCache.get(otpSessionKey);
      expect(remaining).to.be.undefined;
    });

    it('should not extend the session absolute lifetime when incrementing tries', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      const responseData = otpResponse._getData();

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);

      // Park the session 2 minutes away from its absolute expiry
      const createdAt = Date.now() - (OTP_SESSION_MAX_AGE - 120) * 1000;
      await sessionCache.set(otpSessionKey, { ...otpSession, createdAt }, OTP_SESSION_MAX_AGE);

      const sessionCacheSet = sandbox.spy(sessionCache, 'set');
      await makeVerifyOtpRequest(email, '023456', responseData.sessionId, randIPV4());

      // A wrong guess must not hand the session a fresh TTL - that is a second keep-alive vector,
      // next to `resend-otp`, and must stay bounded by the absolute lifetime.
      const sessionWrite = sessionCacheSet.getCalls().find(call => call.args[0] === otpSessionKey);
      expect(sessionWrite, 'the session must be rewritten to count the try').to.exist;
      const ttlSeconds = sessionWrite.args[2] as number;
      expect(ttlSeconds).to.be.greaterThan(0);
      expect(ttlSeconds).to.be.at.most(120);

      const after = await sessionCache.get(otpSessionKey);
      expect(after.createdAt).to.equal(createdAt);
      expect(after.tries).to.equal(1);
    });

    it('should stay retryable when the verifier throws, without locking the caller out', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const ip = randIPV4();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;
      const otpSessionKey = `otp_signup_${email}`;

      // A transient failure (DB, Redis, bcrypt) must not be reported as "challenge over": the
      // session is still cached, so the client's "start again" would hit OTP_REQUEST_EXISTS and
      // lock the caller out until the session expires.
      sandbox.stub(bcrypt, 'compare').rejects(new Error('transient failure'));

      const verifyResponse = await makeVerifyOtpRequest(email, '023456', sessionId, ip);
      expect(verifyResponse._getData()).to.eql({
        error: { message: 'Invalid or expired OTP code', type: 'INVALID_OTP' },
      });
      expect(await sessionCache.get(otpSessionKey), 'the session must survive a transient failure').to.exist;
    });

    it('should update guest flags when a guest user verifies their email', async () => {
      sandbox.stub(emailLib, 'send').resolves();

      // Create a guest user with pending verification
      const user = await fakeUser(
        { confirmedAt: null, data: { requiresVerification: true } },
        { data: { isGuest: true } },
      );
      const email = user.email;

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const responseData = otpResponse._getData();
      expect(responseData.sessionId).to.be.a('string');

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      expect(otpSession).to.exist;
      expect(otpSession.userId).to.equal(user.id);

      // Verify the guest flags before verification
      await user.reload({ include: [{ model: models.Collective, as: 'collective' }] });
      expect(user.collective.data.isGuest).to.be.true;

      const sendEmailCall = (emailLib.send as sinon.SinonStub).getCall(0);
      const otp = sendEmailCall.args[2].otp;
      const verifyResponse = await makeVerifyOtpRequest(email, otp, responseData.sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(200);

      // Should update guest flags after verification
      await user.reload({ include: [{ model: models.Collective, as: 'collective' }] });
      expect(user.confirmedAt).to.be.instanceOf(Date);
      expect(user.data.requiresVerification).to.be.undefined;
      expect(user.collective.data.isGuest).to.be.false;
      expect(user.collective.data.wasGuest).to.be.true;
      expect(user.collective.data.requiresProfileCompletion).to.be.true;
      expect(user.collective.data.isSuspended).to.be.undefined;
    });

    it('should not let calls without the sessionId spend the per-email budget', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const otpResponse = await makeSignupRequest(email, randIPV4());
      expect(otpResponse._getStatusCode()).to.eql(200);
      const { sessionId } = otpResponse._getData();
      const otp = (emailLib.send as sinon.SinonStub).getCall(0).args[2].otp;

      const strangerIp = randIPV4();
      for (let i = 0; i < OTP_RATE_LIMIT_MAX_ATTEMPTS; i++) {
        const strangerResponse = await makeVerifyOtpRequest(email, '023456', 'not-my-session', strangerIp);
        expect(strangerResponse._getData()).to.eql({ error: { message: 'Not found', type: 'NOT_FOUND' } });
      }

      const verifyResponse = await makeVerifyOtpRequest(email, otp, sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(200);
      expect(verifyResponse._getData().success).to.be.true;
    });

    it('answers a retryable error without reporting to Sentry when the same challenge is already being verified', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const { sessionId } = otpResponse._getData();
      const otp = (emailLib.send as sinon.SinonStub).getCall(0).args[2].otp;

      // Simulates a concurrent request (e.g. a double submit) holding the lock
      const lockStub = sandbox.stub(mutexLib, 'lockUntilOrThrow').callsFake(async key => {
        throw new mutexLib.MutexLockError(`Failed to acquire lock for key lock:${key}`);
      });
      sandbox.stub(sentryLib, 'reportErrorToSentry');

      const verifyResponse = await makeVerifyOtpRequest(email, otp, sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(409);
      expect(verifyResponse._getData().error.type).to.eql('OTP_VERIFICATION_IN_PROGRESS');
      expect(sentryLib.reportErrorToSentry).to.not.have.been.called;

      // The lock key must not contain the email address: it ends up in Redis and in error messages
      const lockKey = lockStub.getCall(0).args[0];
      expect(lockKey).to.not.include(email);
      expect(lockKey).to.not.include(email.split('@')[0]);

      // The challenge is untouched and can still be completed
      lockStub.restore();
      const retryResponse = await makeVerifyOtpRequest(email, otp, sessionId, randIPV4());
      expect(retryResponse._getStatusCode()).to.eql(200);
    });
  });

  describe('OTP error contract', () => {
    // `INVALID_OTP` means "the code was wrong, the challenge is still live - retry".
    // `NOT_FOUND` means "this challenge is over - start again". The client routes on the difference.
    it('returns INVALID_OTP when the code is wrong but the session is still live', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;

      const verifyResponse = await makeVerifyOtpRequest(email, '023456', sessionId, randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);
      expect(verifyResponse._getData()).to.eql({
        error: { message: 'Invalid or expired OTP code', type: 'INVALID_OTP' },
      });
      // The caller is expected to retry against the same session
      expect(await sessionCache.get(`otp_signup_${email}`)).to.exist;
    });

    it('returns NOT_FOUND on the third wrong code, once the session has been invalidated', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;

      let verifyResponse;
      for (let i = 0; i < 3; i++) {
        verifyResponse = await makeVerifyOtpRequest(email, '023456', sessionId, randIPV4());
      }
      expect(verifyResponse._getStatusCode()).to.eql(403);
      expect(verifyResponse._getData()).to.eql({ error: { message: 'Not found', type: 'NOT_FOUND' } });
      expect(await sessionCache.get(`otp_signup_${email}`)).to.be.undefined;
    });

    it('returns NOT_FOUND when no OTP session exists for the email', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();

      const verifyResponse = await makeVerifyOtpRequest(email, '023456', 'some-session-id', randIPV4());
      expect(verifyResponse._getStatusCode()).to.eql(403);
      expect(verifyResponse._getData()).to.eql({ error: { message: 'Not found', type: 'NOT_FOUND' } });
    });

    it('returns NOT_FOUND when the caller presents a foreign session id', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      await makeSignupRequest(email, randIPV4());

      const verifyResponse = await makeVerifyOtpRequest(email, '023456', 'not-my-session', randIPV4());
      expect(verifyResponse._getData()).to.eql({ error: { message: 'Not found', type: 'NOT_FOUND' } });
    });

    it('returns NOT_FOUND from resend-otp when the session is gone', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;
      await sessionCache.delete(`otp_signup_${email}`);

      const resendResponse = await makeResendOtpRequest(email, sessionId, randIPV4());
      expect(resendResponse._getStatusCode()).to.eql(401);
      expect(resendResponse._getData()).to.eql({ error: { message: 'Not found', type: 'NOT_FOUND' } });
    });

    it('returns NOT_FOUND from resend-otp for a session past its absolute lifetime', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;

      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      await sessionCache.set(
        otpSessionKey,
        { ...otpSession, createdAt: Date.now() - (OTP_SESSION_MAX_AGE + 60) * 1000 },
        OTP_SESSION_MAX_AGE,
      );

      const resendResponse = await makeResendOtpRequest(email, sessionId, randIPV4());
      expect(resendResponse._getData()).to.eql({ error: { message: 'Not found', type: 'NOT_FOUND' } });
    });
  });

  describe('OTP security logging', () => {
    // Failures and lockouts must be visible: OWASP Auth CS requires authentication failures and
    // account lockouts to be logged and reviewed. Success was already audited via
    // `generateSessionToken({ createActivity: true })`; failure was silent.
    const warnCallFor = (event: string) => (logger.warn as sinon.SinonStub).getCalls().find(c => c.args[0] === event);
    const emittedEvents = () => (logger.warn as sinon.SinonStub).getCalls().map(c => c.args[0]);

    beforeEach(() => {
      sandbox.spy(logger, 'warn');
      sandbox.spy(sentryLib, 'reportMessageToSentry');
    });

    it('emits otp_session_killed when the third wrong code invalidates the session', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const ip = randIPV4();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;

      for (let i = 0; i < 3; i++) {
        await makeVerifyOtpRequest(email, '023456', sessionId, ip);
      }

      const call = warnCallFor('otp_session_killed');
      expect(call, 'the session kill must be logged').to.exist;
      const payload = call.args[1];
      expect(payload.clientIP).to.equal(ip);
      expect(payload.userId).to.be.a('number');
      expect(payload.tries).to.equal(3);
      // Email must be masked, never raw (Email CS: mask or pseudonymize)
      expect(payload.email).to.not.equal(email);
      expect(payload.email).to.contain('@');
    });

    it('emits otp_confirmed_user_rejected when verifying against an already-confirmed account', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const otp = (emailLib.send as sinon.SinonStub).getCall(0).args[2]['otp'];
      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      await models.User.update({ confirmedAt: new Date() }, { where: { id: otpSession.userId } });

      await makeVerifyOtpRequest(email, otp, otpResponse._getData().sessionId, randIPV4());

      const call = warnCallFor('otp_confirmed_user_rejected');
      expect(call, 'the confirmed-user rejection must be logged').to.exist;
      expect(call.args[1].route).to.equal('verify-email');
      expect(call.args[1].email).to.not.equal(email);
    });

    it('emits otp_confirmed_user_rejected when resending for an already-confirmed account', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const otpSessionKey = `otp_signup_${email}`;
      const otpSession = await sessionCache.get(otpSessionKey);
      await models.User.update({ confirmedAt: new Date() }, { where: { id: otpSession.userId } });

      await makeResendOtpRequest(email, otpResponse._getData().sessionId, randIPV4());

      const call = warnCallFor('otp_confirmed_user_rejected');
      expect(call, 'the confirmed-user rejection must be logged').to.exist;
      expect(call.args[1].route).to.equal('resend-otp');
    });

    it('emits otp_rate_limited to the logger and to Sentry when a limit is hit', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const ip = randIPV4();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;

      let verifyResponse;
      for (let i = 0; i < OTP_RATE_LIMIT_MAX_ATTEMPTS + 1; i++) {
        verifyResponse = await makeVerifyOtpRequest(email, '023456', sessionId, ip);
      }
      expect(verifyResponse._getData()).to.eql({
        error: { message: 'Rate limit exceeded', type: 'RATE_LIMIT_EXCEEDED' },
      });

      const call = warnCallFor('otp_rate_limited');
      expect(call, 'the rate limit must be logged').to.exist;
      expect(call.args[1].route).to.equal('verify-email');
      expect(call.args[1].email).to.not.equal(email);
      expect(sentryLib.reportMessageToSentry).to.have.been.called;
    });

    it('reports rate-limit hits to Sentry once per bucket per window', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const ip = randIPV4();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;

      // Sentry quota is finite and any caller can trigger this: keep hammering an exhausted bucket
      // and every rejection is logged, but Sentry must only see the first one for that bucket.
      for (let i = 0; i < OTP_RATE_LIMIT_MAX_ATTEMPTS + 3; i++) {
        await makeVerifyOtpRequest(email, '023456', sessionId, ip);
      }

      const rejections = (logger.warn as sinon.SinonStub).getCalls().filter(c => c.args[0] === 'otp_rate_limited');
      expect(rejections.length, 'every rejection must still be logged').to.be.greaterThan(1);
      expect(sentryLib.reportMessageToSentry, 'Sentry must only see the first rejection').to.have.been.calledOnce;
    });

    it('stays silent for a wrong code that leaves the session alive', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      const email = randEmail();
      const otpResponse = await makeSignupRequest(email, randIPV4());
      const sessionId = otpResponse._getData().sessionId;

      const verifyResponse = await makeVerifyOtpRequest(email, '023456', sessionId, randIPV4());
      expect(verifyResponse._getData().error.type).to.equal('INVALID_OTP');

      // A typo is routine, not a security event - logging it would drown the real signals
      expect(emittedEvents()).to.not.include('otp_session_killed');
      expect(emittedEvents()).to.not.include('otp_confirmed_user_rejected');
      expect(emittedEvents()).to.not.include('otp_rate_limited');
    });
  });

  describe('OTP debug logging', () => {
    it('should never log the OTP outside local development, even with E2E_TEST set', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      sandbox.stub(config, 'env').value('staging');
      const previousE2e = process.env.E2E_TEST;
      // The resend path used to key off this, which is not env-scoped
      process.env.E2E_TEST = 'true';
      const loggerInfo = sandbox.spy(logger, 'info');

      try {
        const email = randEmail();
        const signupResponse = await makeSignupRequest(email, randIPV4());
        expect(signupResponse._getStatusCode()).to.eql(200);
        const firstOtp = (emailLib.send as sinon.SinonStub).getCall(0).args[2]['otp'];

        const resendResponse = await makeResendOtpRequest(email, signupResponse._getData().sessionId, randIPV4());
        expect(resendResponse._getStatusCode()).to.eql(200);
        const secondOtp = (emailLib.send as sinon.SinonStub).getCall(1).args[2]['otp'];

        const logged = loggerInfo
          .getCalls()
          .map(call => call.args.map(String).join(' '))
          .join('\n');
        expect(logged).to.not.contain(firstOtp);
        expect(logged).to.not.contain(secondOtp);
      } finally {
        if (previousE2e === undefined) {
          delete process.env.E2E_TEST;
        } else {
          process.env.E2E_TEST = previousE2e;
        }
      }
    });

    it('should mask the recipient address in the OTP debug log', async () => {
      sandbox.stub(emailLib, 'send').resolves();
      sandbox.stub(config, 'env').value('development');
      const loggerInfo = sandbox.spy(logger, 'info');

      const email = randEmail();
      await makeSignupRequest(email, randIPV4());
      const otp = (emailLib.send as sinon.SinonStub).getCall(0).args[2]['otp'];

      const logged = loggerInfo
        .getCalls()
        .map(call => call.args.map(String).join(' '))
        .join('\n');
      // The debug aid still works locally, but the log never carries a full email address
      expect(logged).to.contain(otp);
      expect(logged).to.not.contain(email);
      expect(logged).to.contain('@');
    });
  });
});
