import config from 'config';
import jwt from 'jsonwebtoken';
import moment from 'moment';
import { randomInt } from 'node:crypto';

import * as errors from '../graphql/errors';
import type User from '../models/User';

import { crypto, generateKey } from './encryption';

// Helper
const daysToSeconds = (days: number) => moment.duration({ days }).asSeconds();
const minutesToSeconds = (minutes: number) => moment.duration({ minutes }).asSeconds();

/* Constants that determine token expiration */
export const TOKEN_EXPIRATION_LOGIN = minutesToSeconds(75);
export const TOKEN_EXPIRATION_RESET_PASSWORD = minutesToSeconds(75);
export const TOKEN_EXPIRATION_2FA = minutesToSeconds(15);
export const TOKEN_EXPIRATION_CONNECTED_ACCOUNT = daysToSeconds(1);
export const TOKEN_EXPIRATION_SESSION = daysToSeconds(30);
export const TOKEN_EXPIRATION_SESSION_OAUTH = daysToSeconds(90);
export const TOKEN_EXPIRATION_PDF = minutesToSeconds(5);
export const TOKEN_EXPIRATION_CSV = minutesToSeconds(5);

export const ALGORITHM = 'HS256';
export const KID = 'HS256-2019-09-02';

/** Generate a JWToken with the received parameters */
export function createJwt(
  subject: string | number,
  payload: { scope?: string; sessionId?: string } = {},
  expiresIn: number,
) {
  if (payload?.scope === 'session') {
    if (!payload.sessionId) {
      payload.sessionId = crypto.hash(generateKey());
    }
  }
  return jwt.sign(payload, config.keys.opencollective.jwtSecret, {
    expiresIn: expiresIn,
    subject: String(subject),
    algorithm: ALGORITHM,
    header: {
      kid: KID,
    },
  } as jwt.SignOptions);
}

/** Verify JWToken */
export function verifyJwt(token: string) {
  return jwt.verify(token, config.keys.opencollective.jwtSecret, {
    algorithms: [ALGORITHM],
  });
}

export function mustBeLoggedInTo(remoteUser: User | null | undefined, action = 'do this'): asserts remoteUser is User {
  if (!remoteUser) {
    throw new errors.Unauthorized(`You must be logged in to ${action}`);
  }
}

export function mustHaveRole(
  remoteUser: User | null | undefined,
  roles: Parameters<User['hasRole']>[0],
  CollectiveId: number | null | undefined,
  action = 'perform this action',
) {
  mustBeLoggedInTo(remoteUser, action);
  if (!CollectiveId || !remoteUser.hasRole(roles, CollectiveId)) {
    throw new errors.Unauthorized(`You don't have sufficient permissions to ${action}`);
  }
}

/**
 * @param {Express.Response} res
 * @param {string} token
 * */
export function setAuthCookie(res, token: string) {
  const decodedToken = verifyJwt(token) as jwt.JwtPayload;

  const maxAge = decodedToken.exp! * 1000 - new Date().getTime();
  const [header, payload, signature] = token.split('.');
  const cookieOptions = {
    maxAge,
    secure: true,
    sameSite: 'lax' as const,
    path: '/',
  };
  res.cookie('accessTokenPayload', [header, payload].join('.'), { ...cookieOptions, httpOnly: false });
  res.cookie('accessTokenSignature', signature, { ...cookieOptions, httpOnly: true });
}

export const OTP_RATE_LIMIT_WINDOW = minutesToSeconds(15);
export const OTP_RATE_LIMIT_MAX_ATTEMPTS = 5;
export const OTP_TOKEN_EXPIRATION = minutesToSeconds(15);
/**
 * Absolute upper bound on the lifetime of an OTP signup session. `resend-otp` refreshes the
 * short `OTP_TOKEN_EXPIRATION` TTL on every resend, but must never extend this one - otherwise
 * alternating resend with a deliberately invalid verify keeps `OTP_REQUEST_EXISTS` alive forever.
 * Sessions created before this field existed fail closed (treated as expired).
 */
export const OTP_SESSION_MAX_AGE = minutesToSeconds(60);

const OTP_SYMBOLS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function generateOTPCode(length = 6): string {
  return Array.from({ length })
    .map(() => OTP_SYMBOLS.charAt(randomInt(0, OTP_SYMBOLS.length)))
    .join('');
}
