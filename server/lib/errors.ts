import { inherits } from 'util';

import { z, ZodError } from 'zod';

// The legacy error classes below are plain constructor functions that attach their own fields to `this`
type LegacyErrorInstance = Omit<Error, 'message'> & {
  message: string | undefined;
  code?: number;
  type?: string;
  fields?: unknown;
  data?: unknown;
  timeout?: number;
};

const errors = {
  BadRequest: function (this: LegacyErrorInstance, msg?: string) {
    this.code = 400;
    this.type = 'bad_request';
    this.message = msg;
    Error.call(this, msg);
  },

  ValidationFailed: function (
    this: LegacyErrorInstance,
    type = 'validation_failed',
    fields?: unknown,
    msg = 'Missing required fields',
    data?: unknown,
  ) {
    this.code = 400;
    this.type = type;
    this.message = msg;
    this.fields = fields;
    this.data = data;
  },

  Unauthorized: function (this: LegacyErrorInstance, msg?: string) {
    this.code = 401;
    this.type = 'unauthorized';
    this.message = msg;
    Error.call(this, msg);
  },

  Forbidden: function (this: LegacyErrorInstance, msg?: string) {
    this.code = 403;
    this.type = 'forbidden';
    this.message = msg;
    Error.call(this, msg);
  },

  SpamDetected: function (this: LegacyErrorInstance, msg?: string) {
    this.code = 403;
    this.type = 'spam_detected';
    this.message = msg;
    Error.call(this, msg);
  },

  NotFound: function (this: LegacyErrorInstance, msg?: string) {
    this.code = 404;
    this.type = 'not_found';
    this.message = msg;
    Error.call(this, msg);
  },

  ServerError: function (this: LegacyErrorInstance, msg?: string) {
    this.code = 500;
    this.type = 'server_error';
    this.message = msg;
    Error.call(this, msg);
  },

  Timeout: function (this: LegacyErrorInstance, url: string, ms?: number) {
    this.code = 408;
    this.timeout = ms;
    this.type = 'timeout';
    this.message = `Request to ${url} timed out after ${ms} ms.`;
    Error.call(this, this.message);
  },

  ConflictError: function (this: LegacyErrorInstance, msg?: string, data?: unknown) {
    this.code = 409;
    this.type = 'conflict';
    this.message = msg;
    if (data) {
      this.data = data;
    }
    Error.call(this, msg);
  },

  TooManyRequests: function (this: LegacyErrorInstance, msg?: string, data: unknown = undefined) {
    this.code = 429;
    this.type = 'too_many_requests';
    this.message = msg;
    if (data) {
      this.data = data;
    }
    Error.call(this, msg);
  },

  NotImplemented: function (this: LegacyErrorInstance, msg?: string) {
    this.code = 501;
    this.type = 'not_implemented';
    this.message = msg || 'This is not implemented.';
    Error.call(this, msg);
  },

  CustomError: function (this: LegacyErrorInstance, code: number, type: string, msg?: string) {
    this.code = code;
    this.type = type;
    this.message = msg;
    Error.call(this, msg);
  },

  RateLimitExceeded: function (this: LegacyErrorInstance, msg = 'Rate limit exceeded') {
    this.code = 429;
    this.type = 'rate_limit_exceeded';
    this.message = msg;
    Error.call(this, msg);
  },
};

(Object.keys(errors) as (keyof typeof errors)[]).forEach(error => {
  inherits(errors[error], Error);
});

(Error.prototype as Error & { info?: unknown })['info'] = function (this: LegacyErrorInstance) {
  const result = {
    type: this.type,
    message: this.message || '',
    fields: this.fields,
    data: this.data,
  };

  if (!this.code || this.code >= 500) {
    result.type = 'internal_error';
    result.message += ' Something went wrong.';
  }

  return result;
};

export const formatZodError = (error: ZodError) => {
  const allErrors: string[] = [];
  const flatErrors = z.flattenError(error);
  flatErrors.formErrors.forEach(error => {
    allErrors.push(`- ${error}`);
  });
  Object.entries<string[]>(flatErrors.fieldErrors).forEach(([field, errors]) => {
    allErrors.push(`${field}: ${errors.join(', ')}`);
  });
  return allErrors.join('\n');
};

// TypeScript does not see plain functions as constructible, so we declare their `new` signature
type LegacyErrors = {
  [K in keyof typeof errors]: new (
    ...args: Parameters<(typeof errors)[K]>
  ) => Error & Pick<LegacyErrorInstance, 'code' | 'type' | 'fields' | 'data' | 'timeout'>;
};

export default errors as unknown as LegacyErrors;
