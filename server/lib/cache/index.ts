import config from 'config';
import debug from 'debug';
import { get } from 'lodash';

import models from '../../models';
import { purgeCacheForPage } from '../cloudflare';
import { invalidateContributorsCache } from '../contributors';
import logger from '../logger';
import { RedisInstanceType } from '../redis';
import { md5 } from '../utils';

import makeMemoryProvider from './memory';
import makeRedisProvider, { CacheGetOptions, CacheSetOptions } from './redis';

export const PROVIDER_TYPES = {
  MEMORY: 'MEMORY',
  REDIS: 'REDIS',
};

const debugCache = debug('cache');

const oneDayInSeconds = 60 * 60 * 24;

export const getProvider = async (providerType: string, instanceType = RedisInstanceType.DEFAULT) => {
  switch (providerType) {
    case PROVIDER_TYPES.REDIS:
      return makeRedisProvider(instanceType);
    case PROVIDER_TYPES.MEMORY:
      return makeMemoryProvider({ max: 1000 });
    default:
      throw new Error(`Unsupported cache provider: ${providerType}`);
  }
};

const getDefaultProviderType = (instanceType = RedisInstanceType.DEFAULT) => {
  if (
    get(config, 'redis.serverUrl') ||
    (instanceType === RedisInstanceType.SESSION && get(config, 'redis.serverUrlSession'))
  ) {
    return PROVIDER_TYPES.REDIS;
  } else {
    return PROVIDER_TYPES.MEMORY;
  }
};

const providers: Partial<Record<RedisInstanceType, ReturnType<typeof getProvider>>> = {};

const getDefaultProvider = (instanceType = RedisInstanceType.DEFAULT): ReturnType<typeof getProvider> => {
  const defaultProviderType = getDefaultProviderType(instanceType);
  if (!providers[instanceType]) {
    providers[instanceType] = getProvider(defaultProviderType, instanceType);
  }
  return providers[instanceType]!;
};

const buildCache = (instanceType = RedisInstanceType.DEFAULT) => ({
  clear: async () => {
    try {
      debugCache('clear');
      const provider = await getDefaultProvider(instanceType);
      return provider.clear();
    } catch (err) {
      logger.warn(`Error while clearing cache: ${(err as Error).message}`);
    }
  },
  delete: async (key: string | string[]) => {
    try {
      debugCache(`delete ${key}`);
      const provider = await getDefaultProvider(instanceType);
      return provider.delete(key);
    } catch (err) {
      logger.warn(`Error while deleting from cache: ${(err as Error).message}`);
    }
  },
  get: async (key: string, options?: CacheGetOptions) => {
    try {
      debugCache(`get ${key}`);
      const provider = await getDefaultProvider(instanceType);
      return provider.get(key, options);
    } catch (err) {
      logger.warn(`Error while fetching from cache: ${(err as Error).message}`);
    }
  },
  keys: async (pattern: string) => {
    try {
      debugCache(`keys ${pattern}`);
      const provider = await getDefaultProvider(instanceType);
      return provider.keys(pattern);
    } catch (err) {
      logger.warn(`Error while fetching keys from cache: ${(err as Error).message}`);
    }
  },
  has: async (key: string) => {
    try {
      debugCache(`has ${key}`);
      const provider = await getDefaultProvider(instanceType);
      return provider.has(key);
    } catch (err) {
      logger.warn(`Error while checking from cache: ${(err as Error).message}`);
    }
  },
  set: async (key: string, value: unknown, expirationInSeconds?: number, options?: CacheSetOptions) => {
    try {
      debugCache(`set ${key} ttl:${expirationInSeconds}s`);
      const provider = await getDefaultProvider(instanceType);
      return provider.set(key, value, expirationInSeconds, options);
    } catch (err) {
      logger.warn(`Error while writing to cache: ${(err as Error).message}`);
    }
  },
  /** Atomically increments a counter. No try/catch: rate limits must not silently fail open on store errors. */
  increment: async (key: string, amount: number, expirationInSeconds: number): Promise<number | undefined> => {
    debugCache(`increment ${key} by ${amount} ttl:${expirationInSeconds}s`);
    const provider = await getDefaultProvider(instanceType);
    return provider.increment(key, amount, expirationInSeconds);
  },
  /**
   * Atomically increments a counter that exists, keeping its expiry. Returns `undefined`, and creates nothing, if the
   * key is missing or expired. No try/catch, like `increment`.
   */
  incrementIfExists: async (key: string, amount: number): Promise<number | undefined> => {
    debugCache(`incrementIfExists ${key} by ${amount}`);
    const provider = await getDefaultProvider(instanceType);
    return provider.incrementIfExists(key, amount);
  },
  /** Decrements an existing counter, never below zero. Does nothing if the key expired. No try/catch, like `increment`. */
  decrement: async (key: string, amount: number): Promise<number | undefined> => {
    debugCache(`decrement ${key} by ${amount}`);
    const provider = await getDefaultProvider(instanceType);
    return provider.decrement(key, amount);
  },
  consume: async (key: string, options?: CacheGetOptions) => {
    try {
      debugCache(`consume ${key}`);
      const provider = await getDefaultProvider(instanceType);
      const consuming = provider as {
        consume?: (k: string, o?: unknown) => Promise<unknown>;
      };
      if (consuming.consume) {
        return consuming.consume(key, options);
      }
      const value = await provider.get(key, options);
      if (value !== undefined) {
        await provider.delete(key);
      }
      return value;
    } catch (err) {
      logger.warn(`Error while consuming from cache: ${(err as Error).message}`);
    }
  },
});

export async function fetchCollectiveId(collectiveSlug: string) {
  const cacheKey = `collective_id_with_slug_${collectiveSlug}`;
  const collectiveId = await cache.get(cacheKey);
  if (collectiveId) {
    return collectiveId;
  }
  const collective = await models.Collective.findOne({
    attributes: ['id'],
    where: { slug: collectiveSlug.toLowerCase() },
  });
  if (collective) {
    cache.set(cacheKey, collective.id, oneDayInSeconds);
    return collective.id;
  }
}

/** Removes the cached slug -> id mapping (e.g. after a merge renames the account's slug) */
export async function purgeCollectiveIdCacheForSlug(collectiveSlug: string) {
  await cache.delete(`collective_id_with_slug_${collectiveSlug}`);
}

export function memoize<Args extends unknown[], Result>(
  func: (...args: Args) => Promise<Result>,
  {
    key,
    maxAge = 0,
    serialize = JSON.stringify,
    unserialize = JSON.parse,
  }: {
    key: string;
    maxAge?: number;
    serialize?: (value: Result) => string;
    unserialize?: (value: string) => Result;
  },
) {
  const cacheKey = (args: Args) => {
    return args.length ? `${key}_${md5(JSON.stringify(args))}` : key;
  };

  const memoizedFunction = async function (...args: Args): Promise<Result> {
    let value = (await cache.get(cacheKey(args), { unserialize })) as Result | undefined;
    if (value === undefined) {
      value = await func(...args);
      cache.set(cacheKey(args), value, maxAge, { serialize: serialize as CacheSetOptions['serialize'] });
    }
    return value;
  };

  memoizedFunction.refresh = async function (...args: Args) {
    const value = await func(...args);
    cache.set(cacheKey(args), value, maxAge, { serialize: serialize as CacheSetOptions['serialize'] });
  };

  memoizedFunction.clear = async function (...args: Args) {
    cache.delete(cacheKey(args));
  };

  return memoizedFunction;
}

export async function purgeGraphqlCacheForCollective(slug: string) {
  // `keys` is undefined when the cache is unavailable: there is nothing to purge then
  const keys = await cache.keys(`graphqlCache_${slug}_*`);
  if (keys?.length) {
    cache.delete(keys);
  }
}

export function purgeCacheForCollective(slug: string) {
  purgeCacheForPage(`/${slug}`);
  purgeGraphqlCacheForCollective(slug);
}

/**
 * purgeCacheForCollective + purge contributors cache
 */
export async function purgeAllCachesForAccount(account) {
  purgeCacheForCollective(account.slug);
  await invalidateContributorsCache(account.id);
}

const cache = buildCache(RedisInstanceType.DEFAULT);

export const sessionCache = buildCache(RedisInstanceType.SESSION);

export default cache;
