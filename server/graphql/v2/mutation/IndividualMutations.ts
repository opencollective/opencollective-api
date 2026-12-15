import assert from 'assert';

import bcrypt from 'bcrypt';
import config from 'config';
import express from 'express';
import { GraphQLBoolean, GraphQLFieldConfigMap, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { GraphQLDateTime, GraphQLNonEmptyString } from 'graphql-scalars';
import { pick } from 'lodash';
import { UniqueConstraintError, ValidationError } from 'sequelize';

import * as auth from '../../../lib/auth';
import { EMAIL_ALREADY_EXISTS_MESSAGE } from '../../../lib/database-errors';
import RateLimit, { ONE_HOUR_IN_SECONDS } from '../../../lib/rate-limit';
import TwoFactorAuthLib from '../../../lib/two-factor-authentication';
import models, { Op } from '../../../models';
import {
  checkRemoteUserCanUseAccount,
  rejectOAuthAndPersonalTokenAuth,
  requireSessionToken,
} from '../../common/scope-check';
import { confirmUserEmail, createUser, requestUserEmailChange } from '../../common/user';
import { RateLimitExceeded, Unauthorized, ValidationFailed } from '../../errors';
import { GraphQLIndividualCreateInput } from '../input/IndividualCreateInput';
import { GraphQLIndividual } from '../object/Individual';
import { GraphQLSetPasswordResponse } from '../object/SetPasswordResponse';
import GraphQLEmailAddress from '../scalar/EmailAddress';

const individualMutations: GraphQLFieldConfigMap<void, express.Request> = {
  setChangelogViewDate: {
    type: new GraphQLNonNull(GraphQLIndividual),
    description: 'Update the time which the user viewed the changelog updates. Scope: "account".',
    args: {
      changelogViewDate: {
        type: new GraphQLNonNull(GraphQLDateTime),
      },
    },
    resolve: async (_, { changelogViewDate }, req) => {
      checkRemoteUserCanUseAccount(req);

      const user = await req.remoteUser.update({ changelogViewDate: changelogViewDate });
      return user.getCollective({ loaders: req.loaders });
    },
  },
  setNewsletterOptIn: {
    type: new GraphQLNonNull(GraphQLIndividual),
    description: 'Update newsletter opt-in preference. Scope: "account".',
    args: {
      newsletterOptIn: { type: new GraphQLNonNull(GraphQLBoolean) },
    },
    resolve: async (_, { newsletterOptIn }, req) => {
      checkRemoteUserCanUseAccount(req);

      const user = await req.remoteUser.update({ newsletterOptIn });
      return user.getCollective({ loaders: req.loaders });
    },
  },
  createIncognitoProfile: {
    type: new GraphQLNonNull(GraphQLIndividual),
    description: 'Create an incognito profile for the logged-in user, or return the existing one. Scope: "account".',
    resolve: async (_, __, req: express.Request) => {
      checkRemoteUserCanUseAccount(req);

      const collective = req.remoteUser.collective ?? (await req.remoteUser.getCollective({ loaders: req.loaders }));
      return collective.getOrCreateIncognitoProfile();
    },
  },
  createIndividual: {
    type: new GraphQLNonNull(GraphQLIndividual),
    description:
      'Create the profile of another person from an email and a name, for example to add them as a contributor or a member. The person is not emailed and completes the profile at first sign-in. Session only (OAuth/Personal tokens are not allowed).',
    args: {
      individual: {
        type: new GraphQLNonNull(GraphQLIndividualCreateInput),
        description: 'The email and name of the person',
      },
    },
    resolve: async (_, args, req: express.Request) => {
      checkRemoteUserCanUseAccount(req);
      requireSessionToken(req);

      // Same limit as v1 `createUser`, which this mutation replaces.
      const rateLimitKey = `user_create_${req.remoteUser.id}`;
      const rateLimit = new RateLimit(rateLimitKey, config.limits.userSignUpPerHour, ONE_HOUR_IN_SECONDS, true);
      if (!(await rateLimit.registerCall())) {
        throw new RateLimitExceeded();
      }

      const email = args.individual.email.toLowerCase().trim();
      if (!email) {
        throw new ValidationFailed('Email is required');
      }

      // Includes deleted users (the email stays unique) and pending email changes.
      const existing = await models.User.count({
        where: { [Op.or]: [{ email }, { emailWaitingForValidation: email }] },
        paranoid: false,
      });
      if (existing) {
        throw new ValidationFailed(EMAIL_ALREADY_EXISTS_MESSAGE, 'EMAIL_ALREADY_EXISTS');
      }

      let user;
      try {
        ({ user } = await createUser(
          { ...pick(args.individual, ['name', 'legalName']), email },
          {
            throwIfExists: true,
            sendSignInLink: false,
            // Not `CreatedByUserId`: on a user profile it identifies the owner (see lib/timeline)
            creationRequest: { ip: req.ip, userAgent: req.header('user-agent'), createdByUserId: req.remoteUser.id },
          },
        ));
      } catch (e) {
        if (e instanceof UniqueConstraintError) {
          throw new ValidationFailed(EMAIL_ALREADY_EXISTS_MESSAGE, 'EMAIL_ALREADY_EXISTS');
        } else if (e instanceof ValidationError) {
          // Model validators, e.g. a malformed email
          throw new ValidationFailed(e.errors[0]?.message || e.message);
        }
        throw e;
      }

      return user.collective;
    },
  },
  setPassword: {
    type: new GraphQLNonNull(GraphQLSetPasswordResponse),
    description: 'Set password to Individual. Session only (OAuth/Personal tokens are not allowed). 2FA.',
    args: {
      password: {
        type: new GraphQLNonNull(GraphQLString),
        description: 'The password to set.',
      },
      currentPassword: {
        type: GraphQLString,
        description: 'The current password (if any) to confirm password change.',
      },
    },
    async resolve(_: void, args, req: express.Request): Promise<Record<string, unknown>> {
      // Password resets accept their dedicated token; other password changes require a session.
      rejectOAuthAndPersonalTokenAuth(req, 'OAuth and Personal Tokens are not allowed to set passwords.');
      if (req.jwtPayload?.scope !== 'reset-password') {
        requireSessionToken(req, 'A session or reset-password token is required to set passwords.');
      }

      // No need to check the scope, since personal/oauth tokens are rejected.
      if (!req.remoteUser) {
        throw new Unauthorized('You need to be logged in to manage account.');
      }

      const rateLimitKey = `individual_set_password_${req.remoteUser.id}`;
      const rateLimitMax = config.limits.setPasswordPerUserPerHour;
      const rateLimit = new RateLimit(rateLimitKey, rateLimitMax, ONE_HOUR_IN_SECONDS);
      if (!(await rateLimit.registerCall())) {
        throw new RateLimitExceeded();
      }

      // Enforce 2FA
      const account = await req.remoteUser.getCollective({ loaders: req.loaders });
      await TwoFactorAuthLib.enforceForAccount(req, account, { alwaysAskForToken: true });

      if (req.jwtPayload?.scope === 'reset-password') {
        // If resetting with a reset token, the email must match
        assert(req.jwtPayload['email'] === req.remoteUser.email, 'This token has expired');
      } else if (req.remoteUser.passwordHash) {
        // Check current password if one already set
        if (!args.currentPassword) {
          throw new Unauthorized('Submit current password to change password.');
        }
        const validPassword = await bcrypt.compare(args.currentPassword, req.remoteUser.passwordHash);
        if (!validPassword) {
          throw new Unauthorized('Invalid current password while attempting to change password.');
        }
      }

      // If we're there, it's a success, we can reset the rate limit count
      await rateLimit.reset();

      const user = await req.remoteUser.setPassword(args.password);
      const individual = await user.getCollective({ loaders: req.loaders });

      // Context: this is token generation when updating password
      const token = await user.generateSessionToken({
        sessionId: req.jwtPayload?.sessionId,
        createActivity: false,
        updateLastLoginAt: false,
      });
      auth.setAuthCookie(req.res, token);

      return { individual, token };
    },
  },
  requestEmailChange: {
    type: new GraphQLNonNull(GraphQLIndividual),
    description:
      'Request a change of the email address of the logged-in user. A confirmation link is sent to the new address, and the change is applied by `confirmEmail`. The pending address is returned in `emailWaitingForValidation`. Session only (OAuth/Personal tokens are not allowed). 2FA.',
    args: {
      email: {
        type: new GraphQLNonNull(GraphQLEmailAddress),
        description: 'The new email address. Sending the current address cancels any pending change.',
      },
    },
    resolve: async (_, { email }, req: express.Request) => {
      rejectOAuthAndPersonalTokenAuth(req, 'OAuth and Personal Tokens are not allowed to change the email address.');
      requireSessionToken(req, 'A session token is required to change the email address.');
      if (!req.remoteUser) {
        throw new Unauthorized('You need to be logged in to manage account.');
      }

      await TwoFactorAuthLib.validateRequest(req, { alwaysAskForToken: true });
      const user = await requestUserEmailChange(req.remoteUser, email);
      return user.getCollective({ loaders: req.loaders });
    },
  },
  confirmEmail: {
    description: 'Confirm email for Individual. Scope: "account".',
    type: new GraphQLNonNull(
      new GraphQLObjectType({
        name: 'IndividualConfirmEmailResponse',
        fields: {
          individual: {
            type: new GraphQLNonNull(GraphQLIndividual),
            description: 'The account that was confirmed',
          },
          sessionToken: {
            type: GraphQLString,
            description: 'A new session token to use for the account. Only returned if user is signed in already.',
          },
        },
      }),
    ),
    args: {
      token: {
        type: new GraphQLNonNull(GraphQLNonEmptyString),
        description: 'The token to confirm the email.',
      },
    },
    resolve: async (_, { token: confirmEmailToken }, req) => {
      // Guests can confirm email; authenticated requests must not exchange scoped credentials for a session.
      requireSessionToken(req, 'A session token is required to confirm email while signed in.');

      // Rate limit (by IP, since we support anonymous requests)
      const rateLimitKey = `individual_confirm_email_ip_${req.ip}`;
      const rateLimitMax = config.limits.confirmEmailPerIpPerHour;
      const rateLimit = new RateLimit(rateLimitKey, rateLimitMax, ONE_HOUR_IN_SECONDS);
      if (!(await rateLimit.registerCall())) {
        throw new RateLimitExceeded();
      }

      // Confirm email
      const user = await confirmUserEmail(confirmEmailToken);
      const individual = await user.getCollective({ loaders: req.loaders });

      // The sign-in token
      let sessionToken;

      // Re-generate the session token if the user is already signed in
      if (req.remoteUser && req.remoteUser.id === user.id) {
        sessionToken = await user.generateSessionToken({
          sessionId: req.jwtPayload?.sessionId,
          createActivity: false,
          updateLastLoginAt: false,
        });
        auth.setAuthCookie(req.res, sessionToken);
      }

      return { individual, sessionToken };
    },
  },
};

export default individualMutations;
