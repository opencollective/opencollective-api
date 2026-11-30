import { sanitizeObjectForJSON } from './safe-json-stringify';

export const REDACTED = '[REDACTED]';

/** Keys whose values are always considered secret, whatever their content (e.g. `loginLink`, `resetPasswordLink`). */
const SENSITIVE_KEY = /(password|secret|token|api_?key|authorization|signature|otp|link)$|^unsubscribeUrl$/i;

/** Character class for a URL path segment or query value, stopping at quotes and HTML delimiters. */
const URL_CHUNK = `[^/\\s"'<>?#&]+`;

/** Secrets that can be embedded anywhere in a string: error messages, rendered HTML, URLs... */
const SECRET_VALUE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // JSON Web Tokens, used in sign-in (`/signin/<jwt>`), reset password (`/reset-password/<jwt>`) and other links
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, REDACTED],
  // `Authorization: Bearer <token>` credentials
  [/\b(Bearer\s+)[\w~+/.=-]+/gi, `$1${REDACTED}`],
  // Secrets passed as query string parameters
  [
    new RegExp(`([?&](?:token|access_token|refresh_token|code|key|api_key|secret|signature|sig)=)${URL_CHUNK}`, 'gi'),
    `$1${REDACTED}`,
  ],
  // Email unsubscribe links: /email/unsubscribe/<email>/<slug>/<type>/<token>
  [new RegExp(`(/email/unsubscribe/${URL_CHUNK}/${URL_CHUNK}/${URL_CHUNK}/)${URL_CHUNK}`, 'g'), `$1${REDACTED}`],
];

/**
 * Removes the secrets (JWTs, bearer tokens, secret query params, unsubscribe tokens) embedded in a string.
 */
export const redactSecretsFromString = (str: string): string => {
  return SECRET_VALUE_PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), str);
};

const visit = (value: unknown, key?: string): unknown => {
  if (key && SENSITIVE_KEY.test(key) && value !== null && value !== undefined && value !== '') {
    return REDACTED;
  } else if (typeof value === 'string') {
    return redactSecretsFromString(value);
  } else if (Array.isArray(value)) {
    return value.map(item => visit(item));
  } else if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, k)]));
  } else {
    return value;
  }
};

/**
 * Returns a JSON-safe copy of `value` without secrets, suitable for logs and error reports:
 * - values of sensitive keys (`password`, `*Token`, `*Link`, `*Secret`...) are replaced entirely;
 * - secrets embedded in any other string (see `redactSecretsFromString`) are replaced in place.
 *
 * Model instances and other objects are serialized through `toJSON` first, and circular references are handled.
 * The input is never mutated.
 */
export const redactSecrets = (value: unknown): unknown => {
  return visit(sanitizeObjectForJSON(value));
};

const defineHiddenProperty = (obj: object, key: string, value: unknown) => {
  Object.defineProperty(obj, key, { value, writable: true, configurable: true, enumerable: false });
};

/**
 * Returns a copy of `error` without secrets in its message, stack, `cause` and own properties (e.g. `response`,
 * `config` for HTTP errors), suitable for error reports. The copy keeps the prototype of the original error, so
 * `instanceof` checks and helpers like `axios.isAxiosError` keep working.
 *
 * The original error is never mutated, as callers may still rethrow or inspect it.
 */
export const redactSecretsFromError = <T>(error: T): T => {
  if (!(error instanceof Error)) {
    return error;
  }

  const redacted = Object.create(Object.getPrototypeOf(error));
  const ownProperties = redactSecrets(Object.fromEntries(Object.entries(error))) as Record<string, unknown>;
  Object.assign(redacted, ownProperties);
  defineHiddenProperty(redacted, 'message', redactSecretsFromString(error.message));
  if (error.stack) {
    defineHiddenProperty(redacted, 'stack', redactSecretsFromString(error.stack));
  }
  if (error.cause !== undefined) {
    defineHiddenProperty(
      redacted,
      'cause',
      error.cause instanceof Error ? redactSecretsFromError(error.cause) : redactSecrets(error.cause),
    );
  }

  return redacted;
};
