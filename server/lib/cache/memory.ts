import { LRUCache } from 'lru-cache';

import type { CacheGetOptions, CacheSetOptions } from './redis';

const makeMemoryProvider = (opts: LRUCache.Options<string, NonNullable<unknown>, unknown>) => {
  const cache = new LRUCache<string, NonNullable<unknown>>(opts);
  return {
    clear: async () => cache.clear(),
    delete: async (key: string | string[]) => {
      if (Array.isArray(key)) {
        let i = 0;
        for (const k of key) {
          const deleted = cache.delete(k);
          if (deleted) {
            i++;
          }
        }
        return i;
      } else {
        const deleted = cache.delete(key);
        return deleted ? 1 : 0;
      }
    },
    // Values are not serialized in memory: the options only keep the signature in line with the redis provider
    get: async (key: string, options?: CacheGetOptions) => {
      void options;
      return cache.get(key);
    },
    has: async (key: string) => cache.has(key),
    // Without `expirationInSeconds`, the TTL is NaN, which lru-cache treats as no expiry
    set: async (key: string, value: unknown, expirationInSeconds?: number, options?: CacheSetOptions) => {
      void options;
      return cache.set(key, value as NonNullable<unknown>, { ttl: (expirationInSeconds as number) * 1000 });
    },
    keys: async (pattern: string) => {
      const k: string[] = [];
      const reg = new RegExp(`^${pattern.replace(/\*/g, '.*')}`);
      for (const key of cache.keys()) {
        if (reg.test(key)) {
          k.push(key);
        }
      }
      return k;
    },
    /** Atomic: no await between the read and the write. The TTL is only set when the key is created (fixed window). */
    increment: async (key: string, amount: number, expirationInSeconds: number): Promise<number | undefined> => {
      const count = (Number(cache.get(key)) || 0) + amount;
      cache.set(key, count, { ttl: expirationInSeconds * 1000, noUpdateTTL: true });
      return count;
    },
    /** Atomic. Like `increment`, but only for an existing key, which keeps its TTL: an expired counter is never recreated. */
    incrementIfExists: async (key: string, amount: number): Promise<number | undefined> => {
      // A single read decides whether the key is live: it could expire between `has` and `get`
      const value = cache.get(key);
      if (value === undefined) {
        return undefined;
      }
      const count = (Number(value) || 0) + amount;
      cache.set(key, count, { noUpdateTTL: true });
      return count;
    },
    /** Atomic. Only decrements an existing key (an expired window is never recreated), never below zero, keeping its TTL. */
    decrement: async (key: string, amount: number): Promise<number | undefined> => {
      if (!cache.has(key)) {
        return 0;
      }
      const count = Math.max(0, (Number(cache.get(key)) || 0) - amount);
      cache.set(key, count, { noUpdateTTL: true });
      return count;
    },
    /** Atomically return the value if present and remove the key (no await between checks - safe vs concurrent callers). */
    consume: async (key: string, options?: unknown) => {
      void options;
      if (!cache.has(key)) {
        return undefined;
      }
      const value = cache.get(key);
      cache.delete(key);
      return value;
    },
  };
};

export default makeMemoryProvider;
