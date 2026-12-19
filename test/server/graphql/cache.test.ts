import { expect } from 'chai';
import type { Request } from 'express';

import { getGraphqlCacheProperties } from '../../../server/graphql/cache';

describe('server/graphql/cache', () => {
  describe('getGraphqlCacheProperties', () => {
    const body = {
      operationName: 'Q',
      query: 'query Q($slug: String) { account(slug: $slug) { slug } }',
      variables: { slug: 'test-collective' },
    };

    it('returns cache properties for an anonymous POST request', () => {
      const result = getGraphqlCacheProperties({ method: 'POST', body } as Request);
      expect(result?.cacheSlug).to.eq('test-collective');
      expect(result?.cacheKey).to.be.a('string');
    });

    it('does not cache GET requests', () => {
      expect(getGraphqlCacheProperties({ method: 'GET', body } as Request)).to.be.undefined;
    });

    it('does not cache requests from logged-in users', () => {
      expect(getGraphqlCacheProperties({ method: 'POST', body, remoteUser: {} } as unknown as Request)).to.be.undefined;
    });
  });
});
