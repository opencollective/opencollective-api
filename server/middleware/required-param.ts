import type { NextFunction, Request, Response } from 'express';

import errors from '../lib/errors';

type RequestSource = 'query' | 'body' | 'headers';

/**
 *  Parameters required for a route (POST, GET or headers params)
 */
export default function required(properties: string | string[]) {
  properties = [].slice.call(arguments);
  return requiredOptions({ include: ['query', 'body', 'headers'] }, properties);
}

function requiredOptions(options: { include: RequestSource[] }, properties: string[]) {
  return function (req: Request & { required?: Record<string, unknown> }, res: Response, next: NextFunction) {
    const missing: Record<string, string> = {};
    req.required = req.required || {};

    properties.forEach(prop => {
      let value: unknown;
      options.include.forEach(source => {
        if (value || value === false) {
          return;
        }
        value = source
          ? (req[source] as Record<string, unknown> | undefined)?.[prop]
          : (req as unknown as Record<string, unknown>)?.[prop];
      });

      if ((!value || value === 'null') && value !== false) {
        missing[prop] = `Required field ${prop} missing`;
      } else {
        try {
          // Try to parse if JSON
          value = JSON.parse(value as string);
        } catch {
          // ignore error: leave value as it is
        }
        req.required![prop] = value;
      }
    });

    const missingProps = Object.keys(missing);
    if (missingProps.length) {
      if (missingProps.indexOf('remoteUser') !== -1) {
        return next(new errors.Unauthorized('User is not authenticated'));
      } else {
        return next(new errors.ValidationFailed('missing_required', missing));
      }
    }

    next();
  };
}
