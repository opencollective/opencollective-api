import { URLSearchParams } from 'url';

import hyperwatch from '@hyperwatch/hyperwatch';
import * as Sentry from '@sentry/node';
import config from 'config';
import debugLib from 'debug';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { stripIgnoredCharacters } from 'graphql';
import { get, isNil, omitBy, pick } from 'lodash';
import moment from 'moment';
import passport from 'passport';
import { v4 as uuid } from 'uuid';

import * as connectedAccounts from '../controllers/connectedAccounts';
import { verifyJwt } from '../lib/auth';
import { sessionCache } from '../lib/cache';
import { timingSafeEqualString } from '../lib/encryption';
import errors from '../lib/errors';
import logger from '../lib/logger';
import RateLimit from '../lib/rate-limit';
import { clearRedirectCookie, setRedirectCookie } from '../lib/redirect-cookie';
import { dbUserToSentryUser, reportMessageToSentry } from '../lib/sentry';
import { getBearerTokenFromCookie, getBearerTokenFromRequestHeaders, parseToBoolean } from '../lib/utils';
import models from '../models';
import type UserModel from '../models/User';
import paymentProviders from '../paymentProviders';

const GITHUB_OAUTH_STATE_CACHE_PREFIX = 'oauth-github-state:';
const GITHUB_OAUTH_STATE_TTL_SECONDS = 10 * 60; // 10 minutes

const { User, UserToken } = models;

const { CustomError, Unauthorized } = errors;

const debug = debugLib('auth');

// The user agent parser of Hyperwatch (`modules.get` isn't typed per module)
const { lookup: lookupAgent } = hyperwatch.modules.get('agent') as unknown as {
  lookup: (userAgent: string) => Promise<{ family?: string | null }>;
};

/**
 * Middleware related to authentication.
 *
 * Identification is provided through two vectors:
 * - api_key URL parameter which uniquely identifies an application
 * - JSON web token JWT payload which contains 3 items:
 *   - sub: user ID
 *   - scope: user scope (e.g. 'subscriptions')
 *
 * Thus:
 * - a user is identified with a JWT
 */

type RequestWithJwtPayload = Request & { jwtPayload: NonNullable<Request['jwtPayload']> };

type OAuthProvider = {
  oauth: {
    redirectUrl: (user: UserModel, CollectiveId: string, query: Request['query']) => Promise<string>;
    callback: RequestHandler;
  };
};

/**
 * Express-jwt will either force all routes to have auth and throw
 * errors for public routes. Or authorize all the routes and not throw
 * expirations errors. This is a cleaned up version of that code that only
 * decodes the token (expected behaviour).
 */
const parseJwt = (req: Request) => {
  const params = req.params || {};
  const body = req.body || {};
  let token: string | null | undefined = params.access_token || body.access_token;
  if (!token) {
    token = getBearerTokenFromRequestHeaders(req) || getBearerTokenFromCookie(req);
  }

  if (token) {
    try {
      return verifyJwt(token) as Request['jwtPayload'];
    } catch (err) {
      if ((err as Error).name === 'TokenExpiredError') {
        throw new CustomError(401, 'jwt_expired', 'jwt expired');
      } else {
        // If a token was submitted but is invalid, we continue without authenticating the user
        // NOTE: This is historical behavior and could be reconsidered.
        return;
        // throw new BadRequest(err.message);
      }
    }
  }
};

const ALLOWED_RESET_PASSWORD_GRAPHQL_OPERATIONS = [
  'query ResetPasswordAccount{loggedInAccount{id type slug name email imageUrl __typename}}',
  'mutation ResetPassword($password:String!){setPassword(password:$password){individual{id __typename}token __typename}}',
];

/**
 * Reset-password tokens are only accepted for the two reset-password GraphQL operations, sent as a POST JSON body.
 * The operation is normalized with the GraphQL lexer (`stripIgnoredCharacters`) so that the compared string
 * is exactly the document that the GraphQL server executes. URL parameters (`query`, `extensions`) are refused
 * because Apollo may execute them instead of the body.
 */
const isAllowedResetPasswordGraphqlRequest = (req: Request): boolean => {
  if (!req.isGraphQL || req.method !== 'POST') {
    return false;
  } else if (req.query && (Object.hasOwn(req.query, 'query') || Object.hasOwn(req.query, 'extensions'))) {
    return false;
  } else if (typeof req.body?.query !== 'string') {
    return false;
  }

  try {
    return ALLOWED_RESET_PASSWORD_GRAPHQL_OPERATIONS.includes(stripIgnoredCharacters(req.body.query));
  } catch {
    return false; // Not a valid GraphQL document
  }
};

const checkJwtScope = (req: RequestWithJwtPayload) => {
  const errorMessage = `Cannot use this token on this route (scope: ${req.jwtPayload.scope})`;

  const scope = req.jwtPayload.scope || 'session';

  const path = req.originalUrl || req.path;

  switch (scope) {
    case 'twofactorauth':
      if (!path.startsWith('/users/two-factor-auth')) {
        throw new errors.Unauthorized(errorMessage);
      }
      break;

    case 'connected-account':
      if (!path.startsWith('/github-repositories') && !path.startsWith('/connected-accounts/github/verify')) {
        throw new errors.Unauthorized(errorMessage);
      }
      break;

    case 'login':
      if (!path.startsWith('/users/exchange-login-token')) {
        if (['production', 'staging'].includes(config.env as string)) {
          throw new errors.Unauthorized(errorMessage);
        } else {
          logger.info(`${errorMessage}. Ignoring in non-production environment.`);
        }
      }
      break;

    case 'reset-password':
      if (!isAllowedResetPasswordGraphqlRequest(req)) {
        throw new errors.Unauthorized(
          'Not allowed to use tokens with reset-password scope on anything else than the ResetPassword allowed GraphQL operations',
        );
      }
      break;

    case 'oauth':
    case 'session':
      // No generic check

      // In other places, OAuth tokens will be prevented to:
      // - use GraphQL v1
      // - refreshToken to get a session token
      break;

    default:
      // Unknown scope
      throw new errors.Unauthorized(errorMessage);
  }
};

/**
 * Authenticate the user using the JWT token and populates:
 *  - req.remoteUser
 *  - req.remoteUser.memberships[CollectiveId] = [roles]
 */
const _authenticateUserByJwt = async (req: RequestWithJwtPayload, res: Response, next: NextFunction) => {
  const userId = Number(req.jwtPayload.sub);
  const user = await User.findByPk(userId, {
    include: [{ association: 'collective', required: false }],
  });
  if (!user) {
    logger.warn(`User id ${userId} not found`);
    next();
    return;
  } else if (!user.collective) {
    logger.error(`User id ${userId} has no collective linked`);
    reportMessageToSentry(`User has no collective linked`, { user });
    next();
    return;
  } else if (req.jwtPayload.email && user.email !== req.jwtPayload.email) {
    return next(new errors.Unauthorized('This token has expired'));
  }

  Sentry.setUser(dbUserToSentryUser(user));

  if (
    // Ignore redirect if profile completion is required
    !user.collective?.data?.requiresProfileCompletion
  ) {
    setRedirectCookie(res);
  } else {
    clearRedirectCookie(res);
  }

  // Make tokens expire on password update
  const iat = moment(req.jwtPayload.iat * 1000);
  if (user.passwordUpdatedAt && moment(user.passwordUpdatedAt).diff(iat, 'seconds') > 0) {
    const errorMessage = 'This token is expired';
    logger.warn(errorMessage);
    return next(new errors.Unauthorized(errorMessage));
  }

  const accessToken = req.jwtPayload.access_token;
  if (accessToken) {
    const userToken = await UserToken.findOne({ where: { accessToken } });
    if (!userToken) {
      logger.warn(`UserToken for ${userId} not found`);
      next();
      return;
    }
    const now = moment();
    // Check token expiration
    if (userToken.accessTokenExpiresAt && now.diff(moment(userToken.accessTokenExpiresAt), 'seconds') > 0) {
      logger.warn(`UserToken expired for ${userId}`);
      next();
      return;
    } else if (user.isLimited()) {
      next(new Unauthorized(`Your account has been limited. Please contact support to reactivate it.`));
      return;
    }

    // Update lastUsedAt if lastUsedAt older than 1 minute ago
    if (!userToken.lastUsedAt || now.diff(moment(userToken.lastUsedAt), 'minutes') > 1) {
      if (!parseToBoolean(config.database.readOnly)) {
        await userToken.update({ lastUsedAt: new Date() });
      }
    }

    req.userToken = userToken;
  }

  // Extra checks for `login` and `reset-password` scopes
  if (req.jwtPayload.scope === 'login') {
    if (user.lastLoginAt) {
      if (!req.jwtPayload.lastLoginAt || user.lastLoginAt.getTime() !== req.jwtPayload.lastLoginAt) {
        const errorMessage = 'This login link is expired or has already been used';
        if (['production', 'staging'].includes(config.env as string)) {
          logger.warn(errorMessage);
          return next(new errors.Unauthorized(errorMessage));
        } else {
          logger.info(`${errorMessage}. Ignoring in non-production environment.`);
        }
      }
    } else {
      // Verify any Expenses marked as UNVERIFIED that were created before the login link was generated
      await models.Expense.verifyUserExpenses(user);
    }
  } else if (req.jwtPayload.scope === 'reset-password' && user.passwordUpdatedAt) {
    if (!req.jwtPayload.passwordUpdatedAt || user.passwordUpdatedAt.getTime() !== req.jwtPayload.passwordUpdatedAt) {
      const errorMessage = 'This reset password token is expired or has already been used';
      logger.warn(errorMessage);
      return next(new errors.Unauthorized(errorMessage));
    }
  }

  await user.populateRoles();

  req.remoteUser = user;

  debug('logged in user', req.remoteUser.id, 'roles:', req.remoteUser.rolesByCollectiveId);
  next();
};

/**
 * Authenticate the user with the JWT token if any, otherwise continues
 *
 * @PRE: Request with a `Authorization: Bearer [token]` with a valid token
 * @POST: req.remoteUser is set to the logged in user or null if authentication failed
 * @ERROR: Will return an error if a JWT token is provided and invalid
 */
export function authenticateUser(req: Request, res: Response, next: NextFunction) {
  if (req.remoteUser && req.remoteUser.id) {
    return next();
  }

  try {
    req.jwtPayload = parseJwt(req);
  } catch (e) {
    debug('>>> parseJwt invalid error', e);
    return next(e);
  }

  if (!req.jwtPayload) {
    return next();
  }

  try {
    checkJwtScope(req as RequestWithJwtPayload);
  } catch (e) {
    debug('>>> checkJwtScope error', e);
    return next(e);
  }

  // Tokens signed with our secret for other purposes may have no user ID
  if (!Number.isInteger(Number(req.jwtPayload.sub))) {
    return next(new errors.Unauthorized('Invalid token'));
  }

  _authenticateUserByJwt(req as RequestWithJwtPayload, res, next).catch(next);
}

export const rateLimitServiceAuthentication = async (req: Request, res: Response, next: NextFunction) => {
  // Both initiation aliases share a limit of 60 requests per IP in a 10-second window.
  const rateLimit = new RateLimit(`connected-accounts-authenticate-${req.ip}`, 60, 10);
  try {
    await rateLimit.registerCallOrThrow();
  } catch {
    return next(new errors.RateLimitExceeded());
  }

  return next();
};

export const authenticateService = async (req: Request, res: Response, next: NextFunction) => {
  const { service } = req.params;
  const { context, CollectiveId } = req.query || {};

  if (service === 'github') {
    if (!req.remoteUser) {
      return next(new errors.Unauthorized('You must be logged in to connect a GitHub account'));
    }

    const stateKey = uuid();
    await sessionCache.set(
      `${GITHUB_OAUTH_STATE_CACHE_PREFIX}${stateKey}`,
      { userId: req.remoteUser.id, context, CollectiveId },
      GITHUB_OAUTH_STATE_TTL_SECONDS,
    );

    let scope;
    if (context === 'createCollective') {
      scope = [
        // We need this to call github.getOrgMemberships and check if the user is an admin of a given Organization
        'read:org',
        // We need this for the `github.getValidatorInfo` query
        'public_repo',
      ];
    } else {
      // We try to deprecate this scope by progressively forcing a context
      scope = ['user:email', 'public_repo', 'read:org'];
    }

    const callbackUrl = buildGitHubCallbackUrl(context as string, CollectiveId as string);
    const authUrl = new URL('https://github.com/login/oauth/authorize');
    authUrl.searchParams.set('client_id', config.github.clientID);
    authUrl.searchParams.set('redirect_uri', callbackUrl);
    authUrl.searchParams.set('scope', scope.join(' '));
    authUrl.searchParams.set('state', stateKey);

    return res.json({ redirectUrl: authUrl.toString() });
  }

  const opts: passport.AuthenticateOptions = { callbackURL: getOAuthCallbackUrl(req) };

  if (!req.query.CollectiveId) {
    return next(new errors.ValidationFailed(undefined, 'CollectiveId', 'Please provide a CollectiveId'));
  } else if (Array.isArray(req.query.CollectiveId)) {
    return next(new errors.ValidationFailed(undefined, 'CollectiveId', 'Please provide a single CollectiveId'));
  } else if (!req.remoteUser || !req.remoteUser.isAdmin(req.query.CollectiveId as string)) {
    return next(new errors.Unauthorized('Please login as an admin of this collective to add a connected account'));
  }

  if ((paymentProviders as unknown as Record<string, OAuthProvider>)[service]) {
    return (paymentProviders as unknown as Record<string, OAuthProvider>)[service].oauth
      .redirectUrl(req.remoteUser, req.query.CollectiveId as string, req.query)
      .then(redirectUrl => res.send({ redirectUrl }))
      .catch(next);
  }

  return passport.authenticate(service, opts)(req, res, next);
};

export const authenticateServiceCallback = async (req: Request, res: Response, next: NextFunction) => {
  // How many times a user can call this endpoint in a minute.
  const rateLimit = new RateLimit(`connected-accounts-callback-${req.ip}`, 60, 10);
  try {
    await rateLimit.registerCallOrThrow();
  } catch {
    return next(new errors.RateLimitExceeded());
  }

  const { service } = req.params;
  if (get(paymentProviders, `${service}.oauth.callback`)) {
    return (paymentProviders as unknown as Record<string, OAuthProvider>)[service].oauth.callback(req, res, next);
  }

  if (service === 'github') {
    const stateKey = req.query.state as string;
    if (!stateKey) {
      return next(new errors.Unauthorized('Missing OAuth state parameter'));
    }

    const cacheKey = `${GITHUB_OAUTH_STATE_CACHE_PREFIX}${stateKey}`;
    const storedState = (await sessionCache.consume(cacheKey)) as
      { userId: number; context?: string; CollectiveId?: string } | undefined;

    if (!storedState) {
      return next(new errors.Unauthorized('OAuth state expired or invalid. Please restart the GitHub connect flow.'));
    }

    const user = await models.User.findByPk(storedState.userId, {
      include: [{ association: 'collective', required: false }],
    });
    if (!user) {
      return next(new errors.Unauthorized('User not found'));
    }
    await user.populateRoles();
    req.remoteUser = user;

    // Rebuild the exact callback URL used during initiation so GitHub accepts the code exchange
    const callbackURL = buildGitHubCallbackUrl(storedState.context, storedState.CollectiveId);
    return passport.authenticate(
      service,
      { callbackURL },
      async (err: unknown, accessToken: string | undefined, data: connectedAccounts.OAuthData) => {
        if (err) {
          return next(err);
        } else if (!accessToken) {
          return next(new errors.Unauthorized('No access token returned from OAuth provider'));
        }
        return connectedAccounts.createOrUpdate(req, res, next, accessToken, data).catch(next);
      },
    )(req, res, next);
  }

  const opts = { callbackURL: getOAuthCallbackUrl(req) };
  return passport.authenticate(
    service,
    opts,
    async (err: unknown, accessToken: string | undefined, data: connectedAccounts.OAuthData) => {
      if (err) {
        return next(err);
      } else if (!accessToken) {
        return next(new errors.Unauthorized('No access token returned from OAuth provider'));
      }

      return connectedAccounts.createOrUpdate(req, res, next, accessToken, data).catch(next);
    },
  )(req, res, next);
};

function getOAuthCallbackUrl(req: Request) {
  const { service } = req.params;
  const params = new URLSearchParams(
    omitBy(pick(req.query, ['context', 'CollectiveId']), isNil) as Record<string, string>,
  );

  if (params.toString().length > 0) {
    return `${config.host.website}/api/connected-accounts/${service}/callback?${params.toString()}`;
  } else {
    return `${config.host.website}/api/connected-accounts/${service}/callback`;
  }
}

function buildGitHubCallbackUrl(context?: string, CollectiveId?: string): string {
  const params = new URLSearchParams(omitBy({ context, CollectiveId }, isNil) as Record<string, string>);
  const base = `${config.host.website}/api/connected-accounts/github/callback`;
  return params.toString() ? `${base}?${params.toString()}` : base;
}

/**
 * Check Personal Token
 */
export async function checkPersonalToken(req: Request, res: Response, next: NextFunction) {
  const apiKey = req.get('Api-Key') || req.query.apiKey || req.apiKey;
  const token = req.get('Personal-Token') || req.query.personalToken;

  if (apiKey || token) {
    const now = moment();
    if (Array.isArray(apiKey)) {
      return next(new errors.ValidationFailed(undefined, 'apiKey', 'Please provide a single apiKey'));
    } else if (Array.isArray(token)) {
      return next(new errors.ValidationFailed(undefined, 'token', 'Please provide a single token'));
    }

    const personalToken = await models.PersonalToken.findOne({
      where: { token: apiKey || token },
      include: [
        {
          association: 'user',
          required: true,
          include: [{ association: 'collective', required: true }],
        },
        {
          association: 'collective',
          required: true,
        },
      ],
    });

    if (personalToken) {
      if (personalToken.expiresAt && now.diff(moment(personalToken.expiresAt), 'seconds') > 0) {
        debug(`Expired Personal Token (Api Key): ${personalToken.id}`);
        next(new Unauthorized(`Expired Personal Token (Api Key)`));
        return;
      } else if (personalToken.data?.isSuspended) {
        debug(`Suspended Personal Token (Api Key)`);
        next(
          new Unauthorized(
            `Your personal token has been suspended, likely due to abuse. Please contact support to reactivate it.`,
          ),
        );
        return;
      }

      debug('Valid Personal Token (Api Key)');
      // Update lastUsedAt if lastUsedAt older than 1 minute ago
      if (!personalToken.lastUsedAt || now.diff(moment(personalToken.lastUsedAt), 'minutes') > 1) {
        if (!parseToBoolean(config.database.readOnly)) {
          await personalToken.update({ lastUsedAt: new Date() });
        }
      }

      req.personalToken = personalToken;
      req.remoteUser = personalToken.user!;

      if (!req.remoteUser.isAdminOfCollective(personalToken.collective)) {
        next(new Unauthorized('Invalid personal token for collective'));
        return;
      } else if (req.remoteUser.isLimited()) {
        next(new Unauthorized(`Your account has been limited. Please contact support to reactivate it.`));
        return;
      }

      await req.remoteUser.populateRoles();
      next();
    } else {
      clearRedirectCookie(res);
      debug('Invalid Personal Token (Api Key)');
      next(new Unauthorized('Invalid Personal Token (Api Key)'));
    }
  } else {
    clearRedirectCookie(res);
    next();
    debug('No Personal Token (Api Key)');
  }
}

/**
 * Authorize api_key
 */
export function authorizeClient(req: Request, res: Response, next: NextFunction) {
  // TODO: we should remove those exceptions
  // those routes should only be accessed via the website (which automatically adds the api_key)
  const exceptions = [
    { method: 'POST', regex: /^\/webhooks\/(mailgun|stripe|transferwise)/ },
    {
      method: 'GET',
      regex: /^\/connected-accounts\/(stripe)\/callback/,
    },
    {
      method: 'GET',
      regex: /^\/services\/email\/unsubscribe\/(.+)\/([a-zA-Z0-9-_]+)\/([a-zA-Z0-9-_\.]+)\/.+/,
    },
  ];

  for (const exception of exceptions) {
    if (req.method === exception.method && req.originalUrl.match(exception.regex)) {
      return next();
    }
  }

  if (req.personalToken) {
    debug('Valid Personal Token');
    next();
    return;
  }

  const query = req.query || {};
  const body = req.body || {};
  const apiKey = req.get('Api-Key') || query.apiKey || query.api_key || body.api_key;
  if (apiKey === config.keys.opencollective.apiKey) {
    debug('Valid API key');
    next();
  } else if (apiKey) {
    debug('Invalid API key');
    next(new Unauthorized('Invalid API key'));
  } else {
    debug('Missing API key');
    next();
  }
}

/**
 * Recognizes which of our own services (frontend, images, rest, pdf…) makes the request, and
 * sets `req.service`. It doesn't authenticate a user. Two levels:
 * - verified: the service sends its secret in the `oc-secret` header (`OC_SECRET` on its side,
 *   `keys.opencollective.serviceSecrets` here). The secret alone names the service.
 * - not verified: without a known secret, the user agent our services set on their calls
 *   (`opencollective-frontend/1.0`, `contributors-svg/1.0`…). Anyone can send it: enough to
 *   name a client, never to grant something.
 *
 * The GraphQL context is the request, so a resolver can restrict itself to some services with
 * `req.service?.verified && req.service.name`.
 */
export async function identifyService(req: Request, res: Response, next: NextFunction) {
  const serviceSecrets: Record<string, string | null> = config.keys.opencollective.serviceSecrets;
  const services = Object.keys(serviceSecrets);
  const secret = req.get('oc-secret');
  const verified = secret && services.find(service => timingSafeEqualString(secret, serviceSecrets[service]));
  if (verified) {
    req.service = { name: verified, verified: true };
  } else if (req.get('user-agent')) {
    // The Hyperwatch parser (cached), so the name is the one Hyperwatch and Watch give to the agent
    const agent = await lookupAgent(req.get('user-agent')!);
    const claimed = agent?.family?.replace(/^opencollective-/, '');
    if ((services as (string | undefined)[]).includes(claimed)) {
      req.service = { name: claimed as string, verified: false };
    }
  }
  next();
}

/**
 * Whether the request is exempt from the GraphQL rate limit:
 * - the ones made by our own services, verified;
 * - the ones forwarded by our Cloudflare workers (opencollective.com/api), which send their own
 *   secret as `oc-secret` (`keys.opencollective.workersSecret`). The workers aren't a service:
 *   they forward the requests of any visitor, already rate limited by Cloudflare.
 * A personal token keeps its own limit, also when one of our services or the workers forward it.
 */
export function isRateLimitExempt(req: Request): boolean {
  // The API key shared by all our services and the workers, being replaced by their own secrets
  const apiKey = req.query?.api_key || req.body?.api_key;
  if (apiKey === config.keys.opencollective.apiKey) {
    return true;
  } else if (req.personalToken) {
    return false;
  }
  return (
    Boolean(req.service?.verified) ||
    timingSafeEqualString(req.get('oc-secret'), config.keys.opencollective.workersSecret)
  );
}

/**
 * OAuth and personal tokens are scoped for the GraphQL API. REST connected-account
 * initiation would otherwise grant full user privileges and bypass GraphQL scope
 * checks. Wise batch payments also intentionally require a user session, even
 * though the controller checks the expenses scope (see docs/wise.md).
 */
export function rejectOAuthAndPersonalTokenAuth(req: Request, res: Response, next: NextFunction) {
  if (req.userToken || req.personalToken) {
    return next(
      new Unauthorized('OAuth and personal tokens cannot be used on this endpoint. Please use the GraphQL API.'),
    );
  }
  next();
}

/** Rejects all non-session tokens before reaching session-only REST endpoints. */
export function requireSessionToken(req: Request, res: Response, next: NextFunction) {
  rejectOAuthAndPersonalTokenAuth(req, res, error => {
    if (error) {
      return next(error);
    }
    if (req.jwtPayload?.scope && req.jwtPayload.scope !== 'session') {
      return next(new Unauthorized('A session token is required on this endpoint. Please use the web interface.'));
    }
    next();
  });
}

/**
 * Makes sure that the user is logged in and req.remoteUser is populated.
 * If we cannot authenticate the user, we directly return an Unauthorized error.
 */
export function mustBeLoggedIn(req: Request, res: Response, next: NextFunction) {
  authenticateUser(req, res, e => {
    if (e) {
      return next(e);
    }
    if (!req.remoteUser) {
      return next(new Unauthorized('User is not authenticated'));
    } else {
      return next();
    }
  });
}
