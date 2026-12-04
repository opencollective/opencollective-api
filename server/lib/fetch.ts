import { get, omit } from 'lodash';

import logger from './logger';

type FetchOptions = RequestInit & { timeoutInMs?: number };

/**
 * Removes the query string and hash from a URL, to keep the parameters (which can contain
 * user-provided content or secrets) out of logs and error messages.
 */
const getUrlForLogs = (url: string): string => {
  try {
    const parsedUrl = new URL(url);
    return `${parsedUrl.origin}${parsedUrl.pathname}`;
  } catch {
    return url.split(/[?#]/)[0];
  }
};

/**
 * Make a fetch call with a timeout. Returns a thenable Promise.
 */
export const fetchWithTimeout = (url: string, fetchOptions: FetchOptions): Promise<Response> => {
  const timeoutInMs = get(fetchOptions, 'timeoutInMs', 5000);
  const externalSignal = fetchOptions.signal;
  const restOptions = omit(fetchOptions, 'timeoutInMs');

  const timeoutSignal = AbortSignal.timeout(timeoutInMs);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;

  const urlForLogs = getUrlForLogs(url);

  return fetch(url, { ...restOptions, signal })
    .then(response => {
      logger.info(`Fetch request to ${urlForLogs} successful`);
      return response;
    })
    .catch(err => {
      if (err.name === 'TimeoutError' || (timeoutSignal.aborted && !externalSignal?.aborted)) {
        logger.warn(`Fetch request to ${urlForLogs} timed out`);
        throw new Error(`Fetch request to ${urlForLogs} timed out`);
      }
      throw new Error(`Fetch error: ${err.message}`);
    });
};
