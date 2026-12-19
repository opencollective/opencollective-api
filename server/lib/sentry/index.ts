/**
 * This file wraps Sentry for our API server. We are plugging it in 3 places:
 * 1. For the GraphQL API, in `server/routes.js` > GraphQL server plugin
 * 2. For all other REST endpoints, in `server/middleware/error-handler.js`
 * 3. As a fallback for the entire APP (esp. CRON jobs), in this own file (see `.on('unhandledRejection')`)
 */

import '../../env';

import { ApolloServerPlugin } from '@apollo/server';
import * as Sentry from '@sentry/node';
import axios, { AxiosError } from 'axios';
import config from 'config';
import debugLib from 'debug';
import {
  ArgumentNode,
  DocumentNode,
  GraphQLError,
  ObjectFieldNode,
  OperationDefinitionNode,
  TypeNode,
  visit,
} from 'graphql';
import { get, isEmpty, isEqual, pick } from 'lodash';

import { ENGINEERING_DOMAINS } from '../../constants/engineering-domains';
import FEATURE from '../../constants/feature';
import { User } from '../../models';
import { getUniqueConstraintPublicError } from '../database-errors';
import logger from '../logger';
import { safeJsonStringify, sanitizeObjectForJSON } from '../safe-json-stringify';

import { checkIfSentryConfigured, HandlerType, redactSensitiveDataFromRequest } from './init';
const debug = debugLib('sentry');

export type CaptureErrorParams = {
  severity?: Sentry.SeverityLevel;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  breadcrumbs?: Sentry.Breadcrumb[];
  user?: Sentry.User | User | null;
  handler?: HandlerType | `${HandlerType}`;
  feature?: FEATURE;
  domain?: ENGINEERING_DOMAINS;
  transactionName?: string;
  /** Used to group Axios errors, when the URL includes parameters */
  requestPath?: string;
  /** Overrides Sentry's default grouping, e.g. to get one issue (and alert) per known failure */
  fingerprint?: string[];
  /** Masked token, only used to add context to the fallback log message */
  accessToken?: string;
  req?: Express.Request;
};

export const dbUserToSentryUser = (user: User | null | undefined): Sentry.User | null => {
  if (!user) {
    return null;
  } else {
    return {
      id: user['id'].toString(),
      email: user['email'],
      username: get(user, 'collective.slug'),
      ip_address: get(user, 'data.lastSignInRequest.ip')?.toString(), // eslint-disable-line camelcase
    };
  }
};

// Matched against every key of the GraphQL variables, at any depth. `redactSensitiveFields` (used for
// `event.request`) only knows exact top-level paths, which misses nested inputs.
const SENSITIVE_VARIABLE_KEY_REGEX =
  /pass(word|phrase)|token|secret|api_?key|authorization|cookie|signature|card_?number|tax_?id|two_?factor|recovery_?code|private_?(key|data)|account_?number|routing_?number|date_?of_?birth|^(cvc|cvv|ssn|tin|giin|otp|code|iban|swift|bic)$/i;

// Personal data (e.g. a guest contributor's `guestInfo`, an invited member), matched against every key at any depth
const PERSONAL_DATA_VARIABLE_KEY_REGEX = /e-?mail|phone|legal_?name|^(address\d?|postal_?code|zip(_?code)?)$/i;

// Keys whose whole value is sensitive (e.g. tax forms, manual payment providers' bank details, postal addresses)
const SENSITIVE_VARIABLE_KEYS = ['formData', 'accountDetails', 'location'];

// Keys whose `name` is a person's name (`GuestInfoInput`, `IndividualCreateInput`)
const PERSONAL_NAME_PARENT_KEYS: ReadonlyArray<string | undefined> = ['guestInfo', 'individual', 'memberInfo', 'user'];

// Email addresses can also be typed in free text fields (e.g. `searchTerm`). The local part is bounded to its maximum
// length (64, RFC 5321) so that matching stays linear on long strings without an `@`.
const EMAIL_IN_TEXT_REGEX = /[^\s@"<>()[\],;:]{1,64}@[^\s@"<>()[\],;:]+\.[^\s@"<>()[\],;:]+/g;

// Keys whose `data` is sensitive (e.g. a payout method's `data` holds bank account details)
const SENSITIVE_VARIABLE_PARENT_KEYS: ReadonlyArray<string | undefined> = [
  'payoutMethod',
  'bankAccount',
  'paymentMethod',
  'legalDocument',
];

// Arguments and input fields holding sensitive data. Any variable used within them in the operation (e.g.
// `formData: $form` or `payoutMethod: { data: $details }`) is redacted entirely, whatever its name or declared type.
const SENSITIVE_ARGUMENT_NAMES = [
  'formData',
  'accountDetails',
  'payoutMethod',
  'paymentMethod',
  'bankAccount',
  'creditCardInfo',
  'paypalInfo',
  'privateData',
];

// Top-level variable names are chosen by the client (e.g. `$input: PayoutMethodInput!`), so the key-based rules
// above can't catch them: variables declared with one of these input types are redacted entirely.
const SENSITIVE_INPUT_TYPES = [
  'PayoutMethodInput',
  'PaymentMethodInput',
  'CreditCardCreateInput',
  'PaypalPaymentInput',
  'VirtualCardInput',
];

const getNamedTypeName = (type: TypeNode): string =>
  type.kind === 'NamedType' ? type.name.value : getNamedTypeName(type.type);

const getSensitiveVariableNames = (operation?: OperationDefinitionNode, document?: DocumentNode): string[] => {
  if (operation?.kind !== 'OperationDefinition') {
    return [];
  }

  const names = (operation.variableDefinitions || [])
    .filter(definition => SENSITIVE_INPUT_TYPES.includes(getNamedTypeName(definition.type)))
    .map(definition => definition.variable.name.value);

  const collectVariables = (node: ArgumentNode | ObjectFieldNode) => {
    if (SENSITIVE_ARGUMENT_NAMES.includes(node.name.value)) {
      visit(node.value, { Variable: variable => void names.push(variable.name.value) });
    }
  };

  // Fragments are siblings of the operation in the document, so walk the whole document when we have it
  const root = document?.kind === 'Document' ? document : operation;
  visit(root, { Argument: collectVariables, ObjectField: collectVariables });

  return names;
};

const MAX_VARIABLES_LENGTH = 10_000;

export const redactGraphQLVariables = (value: unknown, parentKey?: string, depth = 0): unknown => {
  if (depth > 20) {
    return '[MAX DEPTH]';
  } else if (Array.isArray(value)) {
    return value.map(item => redactGraphQLVariables(item, parentKey, depth + 1));
  } else if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, subValue]) => {
        if (
          SENSITIVE_VARIABLE_KEY_REGEX.test(key) ||
          PERSONAL_DATA_VARIABLE_KEY_REGEX.test(key) ||
          SENSITIVE_VARIABLE_KEYS.includes(key)
        ) {
          return [key, '[REDACTED]'];
        } else if (key === 'data' && SENSITIVE_VARIABLE_PARENT_KEYS.includes(parentKey)) {
          return [key, '[REDACTED]'];
        } else if (key === 'name' && PERSONAL_NAME_PARENT_KEYS.includes(parentKey)) {
          return [key, '[REDACTED]'];
        } else {
          return [key, redactGraphQLVariables(subValue, key, depth + 1)];
        }
      }),
    );
  } else if (typeof value === 'string') {
    // The whole output is truncated to MAX_VARIABLES_LENGTH anyway: no need to scan more than that
    const text = value.length > MAX_VARIABLES_LENGTH ? `${value.slice(0, MAX_VARIABLES_LENGTH)}… [TRUNCATED]` : value;
    return text.replace(EMAIL_IN_TEXT_REGEX, '[REDACTED EMAIL]');
  } else {
    return value;
  }
};

/** Returns the redacted GraphQL variables as a string, truncated to keep Sentry events small */
export const formatGraphQLVariablesForSentry = (
  variables: Record<string, unknown> | undefined,
  operation?: OperationDefinitionNode,
  document?: DocumentNode,
): string | undefined => {
  if (isEmpty(variables)) {
    return undefined;
  }

  const sensitiveVariableNames = getSensitiveVariableNames(operation, document);
  const redacted = Object.fromEntries(
    Object.entries(redactGraphQLVariables(variables) as Record<string, unknown>).map(([key, value]) => [
      key,
      sensitiveVariableNames.includes(key) ? '[REDACTED]' : value,
    ]),
  );

  const result = safeJsonStringify(redacted);
  return result?.length > MAX_VARIABLES_LENGTH ? `${result.slice(0, MAX_VARIABLES_LENGTH)}… [TRUNCATED]` : result;
};

const stringifyExtra = (value: unknown) => {
  if (typeof value === 'string') {
    return value;
  } else if (value === null) {
    return 'null';
  } else if (value === undefined) {
    return 'undefined';
  } else if (value instanceof Error) {
    return JSON.stringify(sanitizeObjectForJSON(value), Object.getOwnPropertyNames(value));
  } else if (typeof value === 'object') {
    return safeJsonStringify(value);
  } else {
    return value?.toString();
  }
};

if (checkIfSentryConfigured()) {
  logger.info(`Initializing Sentry in ${config.env} environment `);

  // Catch all errors that haven't been caught anywhere else
  process
    .on('unhandledRejection', (reason: unknown) => {
      // The rejection reason can be anything; Sentry handles non-Error values fine
      reportErrorToSentry(reason as Error, { severity: 'fatal', handler: HandlerType.FALLBACK });
    })
    .on('uncaughtException', (err: Error) => {
      reportErrorToSentry(err, { severity: 'fatal', handler: HandlerType.FALLBACK });
    });
}

const enhanceScopeWithAxiosError = (scope: Sentry.Scope, err: AxiosError, params: CaptureErrorParams) => {
  scope.setTag('lib_axios', 'true');
  if (err.request) {
    // When provided, `requestPath` replaces the actual path, which may hold IDs or secrets (e.g. webhook tokens)
    const request = params.requestPath
      ? { method: err.request.method, path: params.requestPath }
      : pick(err.request, ['method', 'url', 'path']);
    scope.setExtra('axios_request', JSON.stringify(request, null, 2));
    scope.setTransactionName(`Axios query: ${request.method} ${request.path}`);
    const fingerPrint = ['axios', err.request.method, params.requestPath || err.request.path];
    if (err.response) {
      fingerPrint.push(String(err.response.status));
    }

    scope.setFingerprint(fingerPrint);
  }
  if (err.response) {
    scope.setExtra('axios_response_status', err.response.status);
    scope.setExtra('axios_response_body', JSON.stringify(err.response.data, null, 2) || 'undefined');
    scope.setExtra('axios_response_headers', JSON.stringify(err.response.headers, null, 2) || 'undefined');
  }
};

const withScopeFromCaptureErrorParams = (
  {
    severity = 'error',
    tags,
    handler,
    extra,
    user,
    breadcrumbs,
    feature,
    domain,
    requestPath,
    fingerprint,
    req,
  }: CaptureErrorParams = {},
  callback: (scope: Sentry.Scope) => void,
) => {
  Sentry.withScope(scope => {
    scope.setLevel(severity);

    // Set tags
    if (handler) {
      scope.setTag('handler', handler);
    }
    if (feature) {
      scope.setTag('feature', feature);
    }
    if (domain) {
      scope.setTag('engineering-domain', domain);
    }
    if (requestPath) {
      scope.setTag('requestPath', requestPath);
    }
    if (!isEmpty(tags)) {
      Object.entries(tags).forEach(([tag, value]) => scope.setTag(tag, value));
    }

    if (fingerprint?.length) {
      scope.setFingerprint(fingerprint);
    }

    // Set user
    if (user) {
      const sentryUser = user instanceof User ? dbUserToSentryUser(user) : user;
      scope.setUser(sentryUser);
    }

    // Set breadcrumbs
    if (breadcrumbs) {
      breadcrumbs.forEach(breadcrumb => scope.addBreadcrumb(breadcrumb));
    }

    // Set extra
    if (!isEmpty(extra)) {
      Object.entries(extra).forEach(([key, value]) => scope.setExtra(key, stringifyExtra(value)));
    }

    // Add Request data to scope
    if (req) {
      scope.setSDKProcessingMetadata({ request: req });
      if (req.remoteUser) {
        scope.setUser(dbUserToSentryUser(req.remoteUser));
      } else {
        // eslint-disable-next-line camelcase
        scope.setUser({ ip_address: req.ip });
      }
    }

    callback(scope);
  });
};

/**
 * The parts of a request worth logging when Sentry is not configured. Request values can hold credentials in places
 * that cannot all be known in advance (an API key as a path segment, a GraphQL variable with any name), so only the
 * shape of the request is kept: the route pattern rather than the URL, and the names of the parameters without their
 * values. The session, the JWT and the raw body are left out.
 */
const simplifyReq = (rawReq: Express.Request | undefined) => {
  if (!rawReq) {
    return undefined;
  }

  // `route`, `query` and `params` come from Express, the global `Express.Request` only has our own additions
  const req = rawReq as Express.Request & { route?: { path?: unknown }; query?: object; params?: object };

  const simplified: Record<string, unknown> = pick(req, [
    'ip',
    'method',
    'isGraphQL',
    'startAt',
    'endAt',
    'remoteUser.id',
    'userToken.id',
    'personalToken.id',
    'clientApp.id',
  ]);
  const route = req.route?.path;
  if (typeof route === 'string') {
    simplified.route = route; // e.g. `/graphql/:version?/:apiKey?`
  }
  for (const key of ['query', 'params'] as const) {
    if (req[key] && typeof req[key] === 'object') {
      simplified[`${key}Keys`] = Object.keys(req[key]);
    }
  }
  return simplified;
};

/**
 * Helper to capture an error on Sentry
 */
export const reportErrorToSentry = (err: Error, params: CaptureErrorParams = {}): void => {
  if (checkIfSentryConfigured()) {
    withScopeFromCaptureErrorParams(params, (scope: Sentry.Scope) => {
      // Add some more data if the error is an Axios error
      if (axios.isAxiosError(err)) {
        enhanceScopeWithAxiosError(scope, err, params);
      }

      Sentry.captureException(err);
    });
  } else {
    let details = err.stack ? err.stack : err.message;
    if (axios.isAxiosError(err) && err.response?.data) {
      details += '\nAxios response:';
      details += safeJsonStringify(err.response.data);
    }

    logger.error(
      details,
      sanitizeObjectForJSON({
        ...params,
        req: redactSensitiveDataFromRequest(simplifyReq(params.req)),
      }),
    );
  }
};

/**
 * Publish a message directly to Sentry
 */
export const reportMessageToSentry = (message: string, params: CaptureErrorParams | undefined = undefined) => {
  // With `attachStacktrace`, Sentry groups messages by the stack of a synthetic exception. If we let
  // Sentry create it, it happens deep inside `withScope` (~8 frames of Sentry/async-local-storage
  // plumbing), so V8's default `Error.stackTraceLimit` (10) cuts off every caller: all messages end
  // up with the exact same stack and are merged into a single catch-all issue titled `<anonymous>`
  // (see OC-API-7CK). Creating it here keeps the caller frames, so each call site gets its own issue.
  const syntheticException = new Error(message);
  withScopeFromCaptureErrorParams(params, scope => {
    if (checkIfSentryConfigured()) {
      scope.captureMessage(message, params?.severity || 'error', { syntheticException });
    } else {
      // Like `reportErrorToSentry`, never log the raw request (headers, cookies, tokens)
      const errorDetailsStr = safeJsonStringify(
        params?.req ? { ...params, req: redactSensitiveDataFromRequest(simplifyReq(params.req)) } : params,
      );
      const logMsg = `[Sentry fallback] ${message} (${errorDetailsStr})`;
      if (params?.severity === 'warning') {
        logger.warn(logMsg);
      } else {
        logger.error(logMsg);
      }
    }
  });
};

// // GraphQL
const IGNORED_GQL_ERRORS = [
  {
    message: /^No collective found/,
    path: [
      // GQL V1
      ['Collective'],
      // GQL V2
      ['account'],
      ['collective'],
      ['event'],
      ['fund'],
      ['host'],
      ['individual'],
      ['organization'],
      ['project'],
    ],
  },
  {
    // Also thrown on purpose by `checkOrdersLimit` (anti card-testing rate limit)
    message: /^Your card was declined.$/,
    path: [['createOrder'], ['createStripePaymentIntent']],
  },
  {
    message: /The slug .+ is already taken/,
    path: [['createOrganization'], ['createCollective'], ['createFund'], ['createProject']],
  },
  { message: /^Validation error:/ },
];

const isIgnoredGQLError = (err: GraphQLError): boolean => {
  return IGNORED_GQL_ERRORS.some(ignoredError => {
    const isMatchingPath = !ignoredError.path || ignoredError.path.some(path => isEqual(err.path, path));
    return Boolean(isMatchingPath && err.message?.match(ignoredError.message));
  });
};

export const SentryGraphQLPlugin: ApolloServerPlugin = {
  async requestDidStart({ request }) {
    // There's normally no parent transaction, but just in case there's one  - either because it was created in the parent context or
    // if we go back to the default Sentry middleware, we want to make sure we don't create a new transaction
    const transactionName = `GraphQL: ${request.operationName || 'Anonymous Operation'}`;
    Sentry.getCurrentScope()?.setTransactionName(transactionName);
    return {
      async didEncounterErrors(ctx): Promise<void> {
        // If we couldn't parse the operation, don't do anything here
        if (!ctx.operation) {
          return;
        }

        for (const err of ctx.errors) {
          // Only report internal server errors, all errors extending ApolloError should be user-facing
          if (err.extensions?.code || isIgnoredGQLError(err)) {
            debug('Ignoring GraphQL error:', err.message);
            continue;
          }

          debug('Reporting GraphQL error:', err.message);
          // Try to generate a User object for Sentry if logged in
          const req = ctx.contextValue as Express.Request;
          const variables = formatGraphQLVariablesForSentry(ctx.request?.variables, ctx.operation, ctx.document);
          // Expected unique violations (e.g. a taken slug) are returned to the user as validation errors (see
          // `formatGraphQLError`), but they can also come from a race or a bug (e.g. a slug generated by the server):
          // keep reporting them, as warnings.
          const isExpectedUniqueViolation = Boolean(getUniqueConstraintPublicError(err)?.isExpected);
          reportErrorToSentry(err, {
            handler: HandlerType.GQL,
            severity: isExpectedUniqueViolation ? 'warning' : 'error',
            tags: { kind: ctx.operation.operation },
            extra: variables ? { variables } : undefined,
            req,
            breadcrumbs: err.path && [
              {
                category: 'query-path',
                message: err.path.join(' > '),
                level: 'debug' as Sentry.SeverityLevel,
              },
            ],
          });
        }
      },
    };
  },
};

export { Sentry, HandlerType };
