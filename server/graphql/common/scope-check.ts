import moment from 'moment';

import FEATURE from '../../constants/feature';
import OAuthScopes from '../../constants/oauth-scopes';
import { canUseFeature } from '../../lib/user-permissions';
import type { User } from '../../models';
import Comment from '../../models/Comment';
import ExportRequest, { ExportRequestTypes } from '../../models/ExportRequest';
import { FeatureNotAllowedForUser, Forbidden, Unauthorized } from '../errors';

/** A request with an authenticated user, as guaranteed by the `checkRemoteUser*` assertions below */
type WithRemoteUser<R extends Express.Request> = R & { remoteUser: User };

export function checkRemoteUserCanUseKYC<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage KYC.');
  }
  enforceScope(req, 'kyc');
}

export function checkRemoteUserCanUseVirtualCards<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage virtual cards.');
  }
  enforceScope(req, 'virtualCards');
}

export function checkRemoteUserCanUseAccount<R extends Express.Request>(
  req: R,
  { signedOutMessage = 'You need to be logged in to manage account.' } = {},
): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized(signedOutMessage);
  }
  enforceScope(req, 'account');
}

function checkRemoteUserCanUseIncognito<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage incognito details.');
  }
  enforceScope(req, 'incognito');
}

export function checkRemoteUserCanUseExportRequests<R extends Express.Request>(
  req: R,
): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage export requests.');
  }
  enforceScope(req, 'exportRequests');
}

export function checkRemoteUserCanUseHost<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage hosted accounts.');
  }
  enforceScope(req, 'host');
}

export function checkRemoteUserCanUseTransactions<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage transactions.');
  }
  enforceScope(req, 'transactions');
}

export function checkRemoteUserCanUseOrders<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage orders');
  }
  if (!canUseFeature(req.remoteUser, FEATURE.ORDER)) {
    throw new FeatureNotAllowedForUser();
  }
  enforceScope(req, 'orders');
}

export function checkRemoteUserCanUseApplications<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage applications.');
  }
  enforceScope(req, 'applications');
}

export function checkRemoteUserCanUseConversations<R extends Express.Request>(
  req: R,
): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage conversations');
  }
  if (!canUseFeature(req.remoteUser, FEATURE.CONVERSATIONS)) {
    throw new FeatureNotAllowedForUser();
  }
  enforceScope(req, 'conversations');
}

export function checkRemoteUserCanUseExpenses<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage expenses');
  }
  if (!canUseFeature(req.remoteUser, FEATURE.USE_EXPENSES)) {
    throw new FeatureNotAllowedForUser();
  }
  enforceScope(req, 'expenses');
}

export function checkRemoteUserCanUseUpdates<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage updates.');
  }
  enforceScope(req, 'updates');
}

export function checkRemoteUserCanUseConnectedAccounts<R extends Express.Request>(
  req: R,
): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage connected accounts.');
  }
  enforceScope(req, 'connectedAccounts');
}

export function checkRemoteUserCanUseWebhooks<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage webhooks');
  }
  enforceScope(req, 'webhooks');
}

function checkRemoteUserCanUseHostApplications<R extends Express.Request>(req: R): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in to manage host applications');
  }
  enforceScope(req, 'account');
}

export const checkRemoteUserCanUseComment = (comment: Comment, req: Express.Request): void => {
  if (comment.ConversationId) {
    checkRemoteUserCanUseConversations(req);
  } else if (comment.UpdateId) {
    checkRemoteUserCanUseUpdates(req);
  } else if (comment.ExpenseId) {
    checkRemoteUserCanUseExpenses(req);
  } else if (comment.HostApplicationId) {
    checkRemoteUserCanUseHostApplications(req);
  } else if (comment.OrderId) {
    checkRemoteUserCanUseOrders(req);
  }
};

export function checkRemoteUserCanRoot<R extends Express.Request>(
  req: R,
  { rootOnlyMessage = 'You need to be logged in as root.' } = {},
): asserts req is WithRemoteUser<R> {
  if (!req.remoteUser) {
    throw new Unauthorized('You need to be logged in.');
  }
  if (!req.remoteUser.isRoot()) {
    throw new Forbidden(rootOnlyMessage);
  }
  enforceScope(req, 'root');
}

export const checkScopeForExportRequest = (
  req: Express.Request,
  exportRequest: {
    type: ExportRequest['type'];
    parameters: ExportRequest['parameters'];
  },
): void => {
  if (exportRequest.type === ExportRequestTypes.TRANSACTIONS) {
    checkRemoteUserCanUseTransactions(req);
    checkRemoteUserCanUseIncognito(req);
    if (exportRequest.parameters?.isHostReport) {
      checkRemoteUserCanUseHost(req);
    }
  } else if (exportRequest.type === ExportRequestTypes.HOSTED_COLLECTIVES) {
    checkRemoteUserCanUseHost(req);
  }
};

// In many places we check the scope using a direct string. This type will ensure we still use values from the enum.
type OAuthScope = keyof typeof OAuthScopes;

export const checkScope = (req: Express.Request, scope: OAuthScope): boolean => {
  // For now, limited users don't have any scope regardless of the authentication method
  if (req.remoteUser?.isLimited()) {
    return false;
  }

  if (req.userToken) {
    return req.userToken.hasScope(scope);
  } else if (req.personalToken) {
    // Personal Tokens had no scope until this date, all scopes were assumed
    if (moment('2023-01-03') > moment(req.personalToken.updatedAt)) {
      return true;
    }
    return req.personalToken.hasScope(scope);
  }

  // No userToken or personalToken, no checkScope
  return true;
};

/**
 * Returns true if the remote user is root AND the current authentication method grants the `root` scope.
 * Use this instead of `req.remoteUser?.isRoot()` to make sure root privileges are not used through
 * OAuth/Personal tokens that were not granted the `root` scope.
 */
export const isRemoteUserRoot = (req: Express.Request): boolean => {
  return Boolean(req.remoteUser?.isRoot() && checkScope(req, 'root'));
};

/**
 * Enforces the scope **only** if the remoteUser is authenticated with a OAuth or Personal Token.
 */
export const enforceScope = (req: Express.Request, scope: OAuthScope): void => {
  if (!checkScope(req, scope)) {
    if (req.userToken) {
      throw new Forbidden(`The User Token is not allowed for operations in scope "${scope}".`);
    }
    if (req.personalToken) {
      throw new Forbidden(`The Personal Token is not allowed for operations in scope "${scope}".`);
    }
  }
};

export const rejectOAuthAndPersonalTokenAuth = (
  req: Express.Request,
  message = 'OAuth and personal tokens cannot be used to manage tokens. Please use the web interface.',
): void => {
  if (req.userToken || req.personalToken) {
    throw new Forbidden(message);
  }
};

/**
 * Rejects scoped credentials other than sessions. Legacy session JWTs have no explicit scope.
 * Authentication and account permissions must still be checked by the caller.
 */
export const requireSessionToken = (
  req: Express.Request,
  message = 'A session token is required. Please use the web interface.',
): void => {
  rejectOAuthAndPersonalTokenAuth(req, message);
  if (req.jwtPayload?.scope && req.jwtPayload.scope !== 'session') {
    throw new Forbidden(message);
  }
};
