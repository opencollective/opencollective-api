import { mapValues } from 'lodash';
import sanitize from 'sanitize-html';

export default () => {
  return (req: { body?: unknown }, res: unknown, next: () => unknown) => {
    if (req.body) {
      req.body = sanitizeHelper(req.body);
    }
    return next();
  };
};

const sanitizeHelper = (value: unknown): unknown => {
  if (!value) {
    return value;
  } else if (typeof value === 'string') {
    value = (value as string).replace(/&gt;/gi, '>');
    value = (value as string).replace(/&lt;/gi, '<');
    value = (value as string).replace(/(&copy;|&quot;|&amp;)/gi, '');
    const res = sanitize(value as string, { allowedTags: [] });
    return res.replace(/&amp;/g, '&');
  } else if (typeof value === 'object') {
    if (Array.isArray(value)) {
      value = value.map(sanitizeHelper);
    } else {
      value = mapValues(value as Record<string, unknown>, val => sanitizeHelper(val));
    }
  }
  return value;
};
