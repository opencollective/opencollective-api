import type { Request } from 'express';

import { md5 } from '../lib/utils';

type GraphqlCacheProperties = {
  cacheKey: string;
  cacheSlug: string;
};

export function getGraphqlCacheProperties(req: Request): GraphqlCacheProperties | undefined {
  if (req.remoteUser) {
    return;
  }

  // The cache key is built from the request body, which Apollo only uses as the operation for POST requests
  if (req.method !== 'POST') {
    return;
  }

  // If it's not a GraphQL query with such properties, no cache
  if (!req.body || !req.body.operationName || !req.body.query || !req.body.variables) {
    return;
  }

  // If it's not a GraphQL query, starting with the 'query' keyword, opt-out
  // This implicitely discard mutations, starting with the keyword 'mutation'
  if (!req.body.query.startsWith('query')) {
    return;
  }

  // We don't want to cache a query with such variable
  // Would not be bad right now for security, because the variables are part of the cache key
  if (req.body.variables.draftKey) {
    return;
  }

  // We only want to cache queries with an Account slug
  const slug =
    req.body.variables.slug ||
    req.body.variables.accountSlug ||
    req.body.variables.collectiveSlug ||
    req.body.variables.CollectiveSlug;
  if (!slug) {
    return;
  }

  const queryHash = md5(req.body.query);
  const variablesHash = md5(JSON.stringify(req.body.variables));

  return {
    cacheKey: `graphqlCache_${slug}_${req.body.operationName}_${queryHash}_${variablesHash}`,
    cacheSlug: slug,
  };
}
