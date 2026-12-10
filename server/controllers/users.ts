import { createHash } from 'crypto';

import bcrypt from 'bcrypt';
import config from 'config';
import type express from 'express';
import { omit } from 'lodash';

import { activities } from '../constants';
import { ENGINEERING_DOMAINS } from '../constants/engineering-domains';
import * as auth from '../lib/auth';
import cache, { sessionCache } from '../lib/cache';
import { checkCaptcha, isCaptchaSetup } from '../lib/check-captcha';
import emailLib from '../lib/email';
import { generateKey } from '../lib/encryption';
import errors from '../lib/errors';
import { confirmGuestAccount } from '../lib/guest-accounts';
import logger from '../lib/logger';
import { lockUntilOrThrow, MutexLockError } from '../lib/mutex';
import RateLimit, { ONE_HOUR_IN_SECONDS } from '../lib/rate-limit';
import { HandlerType, reportErrorToSentry, reportMessageToSentry } from '../lib/sentry';
import twoFactorAuthLib, { TwoFactorMethod } from '../lib/two-factor-authentication';
import * as webauthn from '../lib/two-factor-authentication/webauthn';
import { isValidEmail, parseToBoolean } from '../lib/utils';
import models, { sequelize } from '../models';

const { BadRequest, Unauthorized, TooManyRequests } = errors;

const { User } = models;

/**
 *
 * Public methods.
 *
 */

/**
 * Check existence of a user based on email
 */
export const exists = async (req: express.Request, res: express.Response) => {
  const email = (req.query.email as string)?.toLowerCase();
  if (!isValidEmail(email)) {
    res.send({ exists: false });
    return;
  } else {
    const rateLimit = new RateLimit(
      `user_email_search_ip_${req.ip}`,
      config.limits.search.email.perHourPerIp,
      ONE_HOUR_IN_SECONDS,
    );
    if (!(await rateLimit.registerCall())) {
      res.send({
        error: { message: 'Rate limit exceeded' },
      });
      return;
    }
    const user = await models.User.findOne({
      attributes: ['id'],
      where: { email },
    });
    res.send({ exists: Boolean(user) });
    return;
  }
};

/**
 * Login an existing user. New users must go through `/users/signup` (captcha + OTP).
 */
export const signin = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const { redirect, websiteUrl, sendLink, resetPassword } = req.body;
  try {
    const rateLimit = new RateLimit(
      `user_signin_attempt_ip_${req.ip}`,
      config.limits.userSigninAttemptsPerHourPerIp,
      ONE_HOUR_IN_SECONDS,
      true,
    );
    if (!(await rateLimit.registerCall())) {
      res.status(403).send({
        error: { message: 'Rate limit exceeded' },
      });
      return;
    }
    const email = req.body.user?.email;
    if (typeof email !== 'string' || !email.trim()) {
      res.status(400).send({
        errorCode: 'INVALID_EMAIL',
        message: 'A valid email is required to sign in',
      });
      return;
    }

    const user = await models.User.findOne({ where: { email: email.toLowerCase() } });
    if (!user) {
      res.status(400).send({
        errorCode: 'EMAIL_DOES_NOT_EXIST',
        message: 'Email does not exist',
      });
      return;
    } else if (!user.CollectiveId || user.data?.requiresVerification === true) {
      res.status(403).send({
        errorCode: 'EMAIL_AWAITING_VERIFICATION',
        message: 'Email awaiting verification',
      });
      return;
    }

    // If password set and not passed, challenge user with password
    if (user.passwordHash && !sendLink && !resetPassword) {
      if (!req.body.user.password) {
        res.status(403).send({
          errorCode: 'PASSWORD_REQUIRED',
          message: 'Password requested to complete sign in.',
        });
        return;
      }
      const validPassword = await bcrypt.compare(req.body.user.password, user.passwordHash);
      if (!validPassword) {
        // Would be great to be consistent in the way we send errors
        // This is what works best with Frontend today
        res.status(401).send({
          error: { errorCode: 'PASSWORD_INVALID', message: 'Invalid password' },
        });
        return;
      }

      const twoFactorAuthenticationEnabled = parseToBoolean(config.twoFactorAuthentication.enabled);
      if (twoFactorAuthenticationEnabled && (await twoFactorAuthLib.userHasTwoFactorAuthEnabled(user))) {
        const supported2FAMethods = await twoFactorAuthLib.twoFactorMethodsSupportedByUser(user);

        const authenticationOptions: { webauthn?: Awaited<ReturnType<typeof webauthn.authenticationOptions>> } = {};

        if (supported2FAMethods.includes(TwoFactorMethod.WEBAUTHN)) {
          authenticationOptions['webauthn'] = await webauthn.authenticationOptions(user, req);
        }

        // Send 2FA token, can only be used to get a long term token
        const token = user.jwt(
          {
            scope: 'twofactorauth',
            supported2FAMethods,
            authenticationOptions,
            isPasswordLogin: true, // Track that this 2FA was initiated from password login
          },
          auth.TOKEN_EXPIRATION_2FA,
        );
        res.send({ token });
        return;
      } else {
        // Context: this is token generation when using a password and no 2FA
        const token = await user.generateSessionToken({
          req,
          createActivity: true,
          updateLastLoginAt: true,
          isPasswordLogin: true,
        });
        auth.setAuthCookie(res, token);
        res.send({ token });
        return;
      }
    }

    if (resetPassword) {
      const resetPasswordLink = user.generateResetPasswordLink({ websiteUrl });
      if (config.env === 'development') {
        logger.info(`Reset Password Link: ${resetPasswordLink}`);
      }
      try {
        await emailLib.send(
          activities.USER_RESET_PASSWORD,
          user.email,
          { resetPasswordLink, clientIP: req.ip },
          { sendEvenIfNotProduction: true },
        );
      } catch (e) {
        reportErrorToSentry(e as Error, { user });
        res.status(500).send({
          error: { message: 'Error sending reset password email' },
        });
        return;
      }
    } else {
      const collective = await user.getCollective();
      const loginLink = user.generateLoginLink(redirect || '/', websiteUrl);
      const securitySettingsLink = new URL(loginLink);
      securitySettingsLink.searchParams.set('next', `/${collective.slug}/admin/user-security`);
      if (config.env === 'development') {
        logger.info(`Login Link: ${loginLink}`);
      }
      try {
        await emailLib.send(
          activities.USER_NEW_TOKEN,
          user.email,
          { loginLink, clientIP: req.ip, noPassword: !user.passwordHash, securitySettingsLink },
          { sendEvenIfNotProduction: true },
        );
      } catch (e) {
        reportErrorToSentry(e as Error, { user });
        res.status(500).send({
          error: { message: 'Error sending login email' },
        });
        return;
      }

      // For e2e testing, we enable testuser+(admin|member)@opencollective.com to automatically receive the login link
      if (
        !['production', 'staging'].includes(config.env as string) &&
        user.email.match(/.*test.*@opencollective.com$/)
      ) {
        res.send({ success: true, redirect: loginLink });
        return;
      }
    }
    res.send({ success: true });
  } catch (e) {
    next(e);
  }
};

type SignupRequestSession = {
  sessionId: string;
  secret: string;
  tries: number;
  userId: number;
  /** Absolute-lifetime anchor (ms). Sessions missing this are treated as expired (fail closed). */
  createdAt: number;
};

/** `john.doe@example.com` -> `j**********@example.com`. Logs must never carry a full address. */
function maskEmailForLogs(email: string): string {
  const [localPart, domain] = email.split('@');
  if (!localPart || !domain) {
    return '***';
  }
  return `${localPart[0]}${'*'.repeat(Math.max(3, localPart.length - 1))}@${domain}`;
}

/**
 * Emits the plaintext OTP so it can be read off a local or e2e console.
 *
 * An OTP is an authentication secret and must never reach real logs (OWASP MFA CS: "Do not log OTP
 * values"; Email CS: "Never log verification, reset, or authentication tokens"). This used to be
 * enabled by `process.env.E2E_TEST` alone, which is not scoped to a non-production environment and
 * would silently leak OTPs from any deployment that happened to have it set. The recipient is
 * masked too, so logs never carry a full email address.
 */
function logOtpForDebug(email: string, otp: string): void {
  // Allowlist only, so an unknown or future environment cannot leak OTPs: local development, and
  // the e2e stack - which runs the API as `OC_ENV=e2e` (`npm run start:e2e`) or as `OC_ENV=ci`
  // (the frontend's `test/playwright/run-local.sh` sets it). Both stay allowed so the OTP can be read
  // off these logs; `test`, `staging`, `production` and anything unknown fail closed.
  const isDevelopment = config.env === 'development';
  const isE2E = Boolean(process.env.E2E_TEST) && ['e2e', 'ci'].includes(config.env as string);
  if (!isDevelopment && !isE2E) {
    return;
  }
  logger.info(`OTP Code for ${maskEmailForLogs(email)}: ${otp}`);
}

type OtpSecurityEventName = 'otp_session_killed' | 'otp_confirmed_user_rejected' | 'otp_rate_limited';

/**
 * Sentry quota is finite and `otp_rate_limited` can be triggered by any anonymous caller, so those
 * reports are deduplicated: one per rate-limit bucket per window, and at most
 * `MAX_RATE_LIMIT_REPORTS` per window overall. The markers live in the default cache with the same
 * TTL as the window, so they expire on their own - the keys are attacker-controlled and must never
 * accumulate.
 *
 * Logs are deliberately *not* throttled: they are cheap and carry the detail (masked email, IP,
 * route) that triage needs.
 */
const MAX_RATE_LIMIT_REPORTS = 20;
const RATE_LIMIT_REPORTS_KEY = 'otp_rate_limit_sentry_reports';

async function shouldReportRateLimitToSentry(rateLimitKey: string): Promise<boolean> {
  const bucketKey = `otp_rate_limit_sentry_reported_${rateLimitKey}`;
  if (await cache.has(bucketKey)) {
    return false;
  }

  // The counter is a best-effort ceiling: a lost race only lets a few extra events through.
  const reported = ((await cache.get(RATE_LIMIT_REPORTS_KEY)) as number) ?? 0;
  if (reported >= MAX_RATE_LIMIT_REPORTS) {
    return false;
  }

  await cache.set(bucketKey, true, auth.OTP_RATE_LIMIT_WINDOW);
  await cache.set(RATE_LIMIT_REPORTS_KEY, reported + 1, auth.OTP_RATE_LIMIT_WINDOW);
  return true;
}

/**
 * Emit a security-relevant OTP event.
 *
 * OWASP Authentication CS ("Logging and Monitoring") requires authentication failures and account
 * lockouts to be logged and reviewed. The success path was already audited through
 * `generateSessionToken({ createActivity: true })`, but every failure was completely silent - so an
 * account could be locked out of signup without leaving a trace.
 *
 * Deliberately narrow: a wrong code that leaves the session alive, an expired session and a refused
 * resend are all routine and are not logged, so the events stay a useful signal. The OTP and the
 * session id are never included - the Email CS forbids logging verification tokens.
 *
 * Note: log emissions are deliberately *not* rate limited, which means an attacker can generate
 * unbounded log volume. Accepted trade-off - Sentry, which is billed and finite, is deduplicated.
 */
async function logOtpSecurityEvent(event: {
  event: OtpSecurityEventName;
  /** Always masked before logging - never a raw address */
  email?: string;
  userId?: number;
  clientIP?: string;
  route?: 'signup' | 'resend-otp' | 'verify-email';
  tries?: number;
  /** Rate-limit bucket key. Throttles Sentry reporting only - it is never logged. */
  rateLimitKey?: string;
}): Promise<void> {
  const payload: Record<string, unknown> = { event: event.event, clientIP: event.clientIP };
  if (event.email) {
    payload.email = maskEmailForLogs(event.email);
  }
  if (event.userId !== undefined) {
    payload.userId = event.userId;
  }
  if (event.route) {
    payload.route = event.route;
  }
  if (event.tries !== undefined) {
    payload.tries = event.tries;
  }

  logger.warn(event.event, payload);
  if (event.event === 'otp_rate_limited' && (await shouldReportRateLimitToSentry(event.rateLimitKey ?? 'unknown'))) {
    reportMessageToSentry('OTP rate limit exceeded', {
      severity: 'warning',
      extra: payload,
      domain: ENGINEERING_DOMAINS.INDIVIDUAL_ONBOARDING,
    });
  }
}

/** Reject with `RATE_LIMIT_EXCEEDED`, emitting the security event in the same place. */
async function rejectRateLimited(
  res: express.Response,
  rateLimitKey: string,
  ctx: { email?: string; clientIP?: string; route: 'signup' | 'resend-otp' | 'verify-email' },
): Promise<void> {
  await logOtpSecurityEvent({ event: 'otp_rate_limited', rateLimitKey, ...ctx });
  res.status(403).send({
    error: { message: 'Rate limit exceeded', type: 'RATE_LIMIT_EXCEEDED' },
  });
}

/**
 * Creates a new User and sends a new OTP verification code.
 */
export async function signup(req: express.Request, res: express.Response) {
  const { email, captcha } = req.body;
  if (captcha) {
    try {
      await checkCaptcha(captcha, req.ip);
    } catch {
      res.status(403).send({
        error: { message: 'Captcha verification failed', type: 'CAPTCHA_VERIFICATION_FAILED' },
      });
      return;
    }
  } else if (!req.remoteUser && isCaptchaSetup()) {
    res.status(403).send({
      error: { message: 'Captcha is required', type: 'CAPTCHA_REQUIRED' },
    });
    return;
  }

  const ipRateLimit = new RateLimit(
    `signup_ip_${req.ip}`,
    auth.OTP_RATE_LIMIT_MAX_ATTEMPTS,
    auth.OTP_RATE_LIMIT_WINDOW,
  );
  if (!(await ipRateLimit.registerCall())) {
    await rejectRateLimited(res, ipRateLimit.cacheKey, { email: req.body.email, clientIP: req.ip, route: 'signup' });
    return;
  }

  const sanitizedEmail = email?.toLowerCase()?.trim();
  if (!sanitizedEmail || !isValidEmail(sanitizedEmail)) {
    res.status(400).send({
      error: { message: 'Invalid email address', type: 'INVALID_EMAIL' },
    });
    return;
  }

  const emailRateLimit = new RateLimit(
    // Shared with `resend-otp`: these are the two routes that send OTP mail, and separate keys per
    // route let an attacker alternate them to bypass the per-email budget entirely.
    `otp_send_email_${sanitizedEmail}`,
    auth.OTP_RATE_LIMIT_MAX_ATTEMPTS,
    auth.OTP_RATE_LIMIT_WINDOW,
  );
  if (!(await emailRateLimit.registerCall())) {
    await rejectRateLimited(res, emailRateLimit.cacheKey, { email: sanitizedEmail, clientIP: req.ip, route: 'signup' });
    return;
  }

  // Check if OTP request already exists
  const otpSessionKey = `otp_signup_${sanitizedEmail}`;
  const otpSession: SignupRequestSession = await sessionCache.get(otpSessionKey);
  if (otpSession) {
    res.status(401).send({
      error: { message: 'OTP request already exists', type: 'OTP_REQUEST_EXISTS' },
    });
    return;
  }

  // Check if Users exists
  let user = await models.User.findOne({
    where: { email: sanitizedEmail },
    include: [{ model: models.Collective, as: 'collective' }],
  });
  if (user) {
    if (user.confirmedAt) {
      res.status(403).send({
        error: { message: 'User already exists', type: 'USER_ALREADY_EXISTS' },
      });
      return;
    }
    if (user.collective) {
      const newData = Object.assign({}, user.collective.data, { requiresProfileCompletion: true });
      await user.collective.update({ data: newData });
    }
  } else {
    user = await sequelize.transaction(async transaction => {
      const user = await models.User.create(
        {
          email: sanitizedEmail,
          confirmedAt: null,
          data: {
            creationRequest: {
              ip: req.ip,
              userAgent: req.header('user-agent'),
            },
            requiresVerification: true,
          },
        },
        { transaction },
      );
      const collective = await user.createCollective(
        { data: { requiresProfileCompletion: true, isSuspended: true } },
        transaction,
      );
      await user.update({ CollectiveId: collective.id }, { transaction });
      return user;
    });
  }

  const otp = auth.generateOTPCode();
  logOtpForDebug(email, otp);
  const sessionId = generateKey();
  const secret = await bcrypt.hash(otp, 10);
  const session: SignupRequestSession = {
    sessionId,
    secret,
    tries: 0,
    userId: user.id,
    createdAt: Date.now(),
  };
  await sessionCache.set(otpSessionKey, session, auth.OTP_TOKEN_EXPIRATION);
  try {
    await emailLib.send(
      activities.USER_OTP_REQUESTED,
      user.email,
      { otp, clientIP: req.ip, ttl: auth.OTP_TOKEN_EXPIRATION / 60 },
      { sendEvenIfNotProduction: true },
    );
  } catch (e) {
    // The sessionId is not returned on this path: drop the session so the caller can sign up again
    await sessionCache.delete(otpSessionKey);
    reportErrorToSentry(e as Error, {
      user,
      handler: HandlerType.EXPRESS,
      domain: ENGINEERING_DOMAINS.INDIVIDUAL_ONBOARDING,
    });
    res.status(500).send({
      error: { message: 'Error sending OTP email', type: 'EMAIL_SEND_ERROR' },
    });
    return;
  }

  res.send({ success: true, sessionId });
}

export async function resendEmailVerificationOTP(req: express.Request, res: express.Response) {
  const { email, sessionId } = req.body;

  const ipRateLimit = new RateLimit(
    `resendOTP_ip_${req.ip}`,
    auth.OTP_RATE_LIMIT_MAX_ATTEMPTS,
    auth.OTP_RATE_LIMIT_WINDOW,
  );
  if (!(await ipRateLimit.registerCall())) {
    await rejectRateLimited(res, ipRateLimit.cacheKey, {
      email: req.body.email,
      clientIP: req.ip,
      route: 'resend-otp',
    });
    return;
  }

  const sanitizedEmail = email?.toLowerCase()?.trim();
  if (!sanitizedEmail || !isValidEmail(sanitizedEmail)) {
    res.status(400).send({
      error: { message: 'Invalid email address', type: 'INVALID_EMAIL' },
    });
    return;
  }

  // Check if OTP request already exists
  const otpSessionKey = `otp_signup_${sanitizedEmail}`;
  const existingSession: SignupRequestSession = await sessionCache.get(otpSessionKey);
  if (!sessionId || !existingSession || existingSession.sessionId !== sessionId) {
    res.status(401).send({
      error: { message: 'Not found', type: 'NOT_FOUND' },
    });
    return;
  }

  // Registered only once the caller has proven it owns the session: a sessionless call sends no
  // mail, and charging it would let anyone lock an email out of `signup` without a captcha.
  const emailRateLimit = new RateLimit(
    // Shared with `signup`: these are the two routes that send OTP mail, and separate keys per
    // route let an attacker alternate them to bypass the per-email budget entirely.
    `otp_send_email_${sanitizedEmail}`,
    auth.OTP_RATE_LIMIT_MAX_ATTEMPTS,
    auth.OTP_RATE_LIMIT_WINDOW,
  );
  if (!(await emailRateLimit.registerCall())) {
    await rejectRateLimited(res, emailRateLimit.cacheKey, {
      email: sanitizedEmail,
      clientIP: req.ip,
      route: 'resend-otp',
    });
    return;
  }

  // This is the call that refreshes the short cache TTL, so it is exactly where a session gets
  // extended. Enforce the absolute lifetime here too, and fail closed on a session without
  // `createdAt` - it predates the field and is expired.
  const sessionAgeMs = existingSession.createdAt ? Date.now() - existingSession.createdAt : Number.POSITIVE_INFINITY;
  if (sessionAgeMs > auth.OTP_SESSION_MAX_AGE * 1000) {
    await sessionCache.delete(otpSessionKey);
    res.status(401).send({
      error: { message: 'Not found', type: 'NOT_FOUND' },
    });
    return;
  }

  const user = await models.User.findByPk(existingSession.userId);
  // A confirmed account has nothing left to verify - drop the stale session instead of leaving
  // it cached. `confirmedAt` is the only test: `signup` also opens sessions for existing
  // unconfirmed users (guests), which never carry `data.requiresVerification`.
  if (!user || user.confirmedAt) {
    if (user?.confirmedAt) {
      await logOtpSecurityEvent({
        event: 'otp_confirmed_user_rejected',
        email: sanitizedEmail,
        userId: user.id,
        clientIP: req.ip,
        route: 'resend-otp',
      });
    }
    await sessionCache.delete(otpSessionKey);
    res.status(401).send({
      error: { message: 'Not found', type: 'NOT_FOUND' },
    });
    return;
  }

  const otp = auth.generateOTPCode();
  logOtpForDebug(email, otp);
  const secret = await bcrypt.hash(otp, 10);
  const session: SignupRequestSession = {
    sessionId,
    secret,
    tries: 0,
    userId: user.id,
    // Carry the absolute-lifetime anchor through: rebuilding the session must not reset it.
    // A session without one is rejected as expired upstream, so this is always defined here.
    createdAt: existingSession.createdAt,
  };
  await sessionCache.set(otpSessionKey, session, auth.OTP_TOKEN_EXPIRATION);
  try {
    await emailLib.send(
      activities.USER_OTP_REQUESTED,
      user.email,
      { otp, clientIP: req.ip, ttl: auth.OTP_TOKEN_EXPIRATION / 60 },
      { sendEvenIfNotProduction: true },
    );
  } catch (e) {
    reportErrorToSentry(e as Error, {
      user,
      handler: HandlerType.EXPRESS,
      domain: ENGINEERING_DOMAINS.INDIVIDUAL_ONBOARDING,
    });
    res.status(500).send({
      error: { message: 'Error sending OTP email', type: 'EMAIL_SEND_ERROR' },
    });
    return;
  }

  res.send({ success: true });
}

export async function verifyEmail(req: express.Request, res: express.Response) {
  const { email, otp, sessionId } = req.body;
  const sanitizedEmail = email?.toLowerCase()?.trim();
  if (!sanitizedEmail || !isValidEmail(sanitizedEmail)) {
    res.status(400).send({
      error: { message: 'Invalid email address', type: 'INVALID_EMAIL' },
    });
    return;
  }

  const ipRateLimit = new RateLimit(
    `verifyEmail_ip_${req.ip}`,
    auth.OTP_RATE_LIMIT_MAX_ATTEMPTS,
    auth.OTP_RATE_LIMIT_WINDOW,
  );
  if (!(await ipRateLimit.registerCall())) {
    await rejectRateLimited(res, ipRateLimit.cacheKey, {
      email: sanitizedEmail,
      clientIP: req.ip,
      route: 'verify-email',
    });
    return;
  }

  // The per-email budget is shared by everyone who knows the address, so it must only be spent by
  // callers holding the challenge's `sessionId`. Anyone else is bounded by the per-IP budget above.
  const pendingSession: SignupRequestSession = await sessionCache.get(`otp_signup_${sanitizedEmail}`);
  if (!pendingSession || pendingSession.sessionId !== sessionId) {
    res.status(403).send({ error: { message: 'Not found', type: 'NOT_FOUND' } });
    return;
  }

  const emailRateLimit = new RateLimit(
    `verifyEmail_email_${sanitizedEmail}`,
    auth.OTP_RATE_LIMIT_MAX_ATTEMPTS,
    auth.OTP_RATE_LIMIT_WINDOW,
  );
  if (!(await emailRateLimit.registerCall())) {
    await rejectRateLimited(res, emailRateLimit.cacheKey, {
      email: sanitizedEmail,
      clientIP: req.ip,
      route: 'verify-email',
    });
    return;
  }

  // The client distinguishes "wrong code, retry" (`INVALID_OTP`) from "this challenge is over,
  // start again" (`NOT_FOUND`) and routes on the difference, so the two must not collapse.
  // Defaults to "retryable" and is only flipped where the challenge really ends: an unexpected
  // error must not answer `NOT_FOUND`, because the session is still cached and the client's
  // "start again" would then hit `OTP_REQUEST_EXISTS`, locking the caller out until it expires.
  let challengeIsOver = false;

  try {
    // The lock key ends up in Redis and in `MutexLockError` messages (and thus in Sentry): never put the raw
    // address in it (OC-API-71N).
    const emailHash = createHash('sha256').update(sanitizedEmail).digest('hex');
    await lockUntilOrThrow(
      `otp:verifyEmail:${emailHash}`,
      async () => {
        const otpSessionKey = `otp_signup_${sanitizedEmail}`;
        const otpSession: SignupRequestSession = await sessionCache.get(otpSessionKey);
        if (!otpSession || otpSession.sessionId !== sessionId) {
          // Nothing to retry: the challenge is gone, or it was never ours to begin with.
          challengeIsOver = true;
          return;
        }
        // Absolute lifetime: `resend-otp` refreshes the short cache TTL but never this bound.
        // Fail closed on a session without `createdAt` - it predates the field and is expired.
        const sessionAgeMs = otpSession.createdAt ? Date.now() - otpSession.createdAt : Number.POSITIVE_INFINITY;
        if (sessionAgeMs > auth.OTP_SESSION_MAX_AGE * 1000) {
          challengeIsOver = true;
          await sessionCache.delete(otpSessionKey);
          return;
        }
        const user = await models.User.findByPk(otpSession.userId, {
          include: [{ model: models.Collective, as: 'collective' }],
        });
        if (!user) {
          challengeIsOver = true;
          await sessionCache.delete(otpSessionKey);
          return;
        }
        const validOtp = await bcrypt.compare(otp, otpSession.secret);
        // An already-confirmed account has nothing left to verify: drop the stale session and
        // stop. This deliberately runs *after* the comparison - bailing out earlier would answer
        // measurably faster for confirmed accounts and leak account state through latency.
        if (user.confirmedAt) {
          challengeIsOver = true;
          await logOtpSecurityEvent({
            event: 'otp_confirmed_user_rejected',
            email: sanitizedEmail,
            userId: user.id,
            clientIP: req.ip,
            route: 'verify-email',
          });
          await sessionCache.delete(otpSessionKey);
          return;
        }
        if (validOtp) {
          await sequelize.transaction(async transaction => {
            await user.update(
              { confirmedAt: new Date(), data: omit(user.data, ['requiresVerification']) },
              { transaction },
            );
            if (user.collective) {
              let newData = omit(user.collective.data, ['isSuspended']);
              if (user.collective.data?.isGuest) {
                newData = { ...newData, isGuest: false, wasGuest: true, requiresProfileCompletion: true };
              }
              await user.collective.update({ data: newData }, { transaction });
            }
          });
          await sessionCache.delete(otpSessionKey);
          const token = await user.generateSessionToken({ createActivity: true, updateLastLoginAt: true, req });
          auth.setAuthCookie(res, token);
          res.send({ token, success: true });
          return;
        }

        const tries = otpSession.tries + 1;
        if (tries >= 3) {
          // Three wrong codes say something about the caller's guesses, not about the victim's
          // account. The only thing they authorize is invalidating the OTP session - never a
          // persistent change to a User/Collective the caller may not own.
          challengeIsOver = true;
          await logOtpSecurityEvent({
            event: 'otp_session_killed',
            email: sanitizedEmail,
            userId: user.id,
            clientIP: req.ip,
            route: 'verify-email',
            tries,
          });
          await sessionCache.delete(otpSessionKey);
          return;
        }

        // The challenge survives this guess, so the caller may retry the same code.
        // Counting a try must not hand the session a fresh TTL - that is a second keep-alive
        // vector alongside `resend-otp`. Cap the rewrite at whichever is sooner: the normal
        // idle TTL, or the time left on the absolute lifetime.
        const remainingSeconds = Math.ceil((auth.OTP_SESSION_MAX_AGE * 1000 - sessionAgeMs) / 1000);
        const ttlSeconds = Math.max(1, Math.min(auth.OTP_TOKEN_EXPIRATION, remainingSeconds));
        await sessionCache.set(otpSessionKey, { ...otpSession, tries }, ttlSeconds);
      },
      {
        unlockTimeoutMs: 30 * 1000,
      },
    );
  } catch (e) {
    if (e instanceof MutexLockError) {
      // Another verification of the same challenge is in flight (e.g. a double submit): expected, and the
      // challenge is untouched, so let the caller retry rather than reporting it.
      res.status(409).send({
        error: {
          message: 'This code is already being verified, please try again in a moment.',
          type: 'OTP_VERIFICATION_IN_PROGRESS',
        },
      });
      return;
    }

    reportErrorToSentry(e as Error, {
      extra: { email: maskEmailForLogs(sanitizedEmail) },
      handler: HandlerType.EXPRESS,
      domain: ENGINEERING_DOMAINS.INDIVIDUAL_ONBOARDING,
    });
  }

  if (!res.headersSent) {
    res
      .status(403)
      .send(
        challengeIsOver
          ? { error: { message: 'Not found', type: 'NOT_FOUND' } }
          : { error: { message: 'Invalid or expired OTP code', type: 'INVALID_OTP' } },
      );
  }
}

/**
 * Exchange a login JWT (received by email).

 * A) Check if the user has two-factor authentication
 * enabled on their account, and if they do, we send
 * back a JWT with scope 'twofactorauth' to trigger
 * the 2FA flow on the frontend
 *
 * B) If no 2FA, we send back a "session" token
 */
export const exchangeLoginToken = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const rateLimit = new RateLimit(
    `user_exchange_login_token_ip_${req.ip}`,
    config.limits.userExchangeLoginTokenPerHourPerIp,
    ONE_HOUR_IN_SECONDS,
    true,
  );
  if (!(await rateLimit.registerCall())) {
    res.status(403).send({
      error: { message: 'Rate limit exceeded' },
    });
    return;
  }

  // This is already checked in checkJwtScope but lets' make it clear
  if (req.jwtPayload?.scope !== 'login') {
    const errorMessage = `Cannot use this token on this route (scope: ${
      req.jwtPayload?.scope || 'session'
    }, expected: login)`;
    next(new BadRequest(errorMessage));
    return;
  }

  // If a guest signs in, it's safe to directly confirm its account
  if (!req.remoteUser!.confirmedAt) {
    await confirmGuestAccount(req.remoteUser!);
  }

  const twoFactorAuthenticationEnabled = parseToBoolean(config.twoFactorAuthentication.enabled);
  if (twoFactorAuthenticationEnabled && (await twoFactorAuthLib.userHasTwoFactorAuthEnabled(req.remoteUser!))) {
    const supported2FAMethods = await twoFactorAuthLib.twoFactorMethodsSupportedByUser(req.remoteUser!);

    const authenticationOptions: { webauthn?: Awaited<ReturnType<typeof webauthn.authenticationOptions>> } = {};

    if (supported2FAMethods.includes(TwoFactorMethod.WEBAUTHN)) {
      authenticationOptions['webauthn'] = await webauthn.authenticationOptions(req.remoteUser!, req);
    }

    const token = req.remoteUser!.jwt(
      {
        scope: 'twofactorauth',
        supported2FAMethods,
        authenticationOptions,
      },
      auth.TOKEN_EXPIRATION_2FA,
    );

    res.send({ token });
  } else {
    // Context: this is token generation after using a signin link (magic link) and no 2FA
    const token = await req.remoteUser!.generateSessionToken({
      sessionId: req.jwtPayload.sessionId,
      createActivity: true,
      updateLastLoginAt: true,
      req,
    });
    auth.setAuthCookie(res, token);
    res.send({ token });
  }
};

/**
 * Exchange a session JWT against a fresh one with extended expiration
 */
export const refreshToken = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const rateLimit = new RateLimit(
    `user_refresh_token_ip_${req.ip}`,
    config.limits.userRefreshTokenPerHourPerIp,
    ONE_HOUR_IN_SECONDS,
    true,
  );
  if (!(await rateLimit.registerCall())) {
    res.status(403).send({
      error: { message: 'Rate limit exceeded' },
    });
    return;
  }

  if (req.personalToken) {
    const errorMessage = `Cannot use this token on this route (personal token)`;
    next(new BadRequest(errorMessage));
    return;
  }

  if (req.jwtPayload?.scope !== 'session') {
    const errorMessage = `Cannot use this token on this route (scope: ${
      req.jwtPayload?.scope || 'unknown'
    }, expected: session)`;
    next(new Unauthorized(errorMessage));
    return;
  }

  // TODO: not necessary once all oAuth tokens have the scope "oauth"
  if (req.jwtPayload?.access_token) {
    const errorMessage = `Cannot use this token on this route (oAuth access_token)`;
    next(new BadRequest(errorMessage));
    return;
  }

  // Context: this is token generation when extending a session
  const token = await req.remoteUser!.generateSessionToken({
    sessionId: req.jwtPayload?.sessionId,
    createActivity: false,
    updateLastLoginAt: false,
  });
  auth.setAuthCookie(res, token);

  res.send({ token });
};

/**
 * Verify the 2FA code or recovery code the user has entered when logging in and send back another JWT.
 */
export const twoFactorAuthAndUpdateToken = async (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  if (req.jwtPayload?.scope !== 'twofactorauth') {
    const errorMessage = `Cannot use this token on this route (scope: ${
      req.jwtPayload?.scope || 'session'
    }, expected: twofactorauth)`;
    next(new BadRequest(errorMessage));
    return;
  }

  const { twoFactorAuthenticatorCode, twoFactorAuthenticationRecoveryCode, twoFactorAuthenticationType } = req.body;

  const userId = Number(req.jwtPayload.sub);

  // Both 2FA and recovery codes rate limited to 10 failed tries per hour. The attempt is registered before validating
  // so that concurrent requests can't all pass the check, and given back on success.
  const rateLimit = new RateLimit(`user_2FA_endpoint_${userId}`, 10, ONE_HOUR_IN_SECONDS);
  if (!(await rateLimit.registerCall())) {
    next(new TooManyRequests('Too many attempts. Please try again in an hour'));
    return;
  }

  const user = await User.findByPk(userId);
  if (!user) {
    logger.warn(`User id ${userId} not found`);
    next();
    return;
  }

  const code = twoFactorAuthenticatorCode || twoFactorAuthenticationRecoveryCode;
  const type =
    twoFactorAuthenticationType ?? (twoFactorAuthenticatorCode ? TwoFactorMethod.TOTP : TwoFactorMethod.RECOVERY_CODE);

  if (!code) {
    next(new BadRequest('This endpoint requires you to provide a 2FA code or a recovery code'));
    return;
  }

  try {
    await twoFactorAuthLib.validateToken(
      user,
      {
        code: code,
        type: type,
      },
      req,
    );
  } catch {
    next(new Unauthorized('Two-factor authentication code failed. Please try again'));
    return;
  }

  // Successful validations don't consume the budget
  await rateLimit.unregisterCall();

  // Context: this is token generation after signin and valid 2FA authentication

  const token = await user.generateSessionToken({
    req,
    sessionId: req.jwtPayload.sessionId,
    createActivity: true,
    updateLastLoginAt: true,
    isPasswordLogin: req.jwtPayload.isPasswordLogin === true, // Check if this 2FA was initiated from password login (not magic link)
  });
  auth.setAuthCookie(res, token);

  res.send({ token: token });
};
