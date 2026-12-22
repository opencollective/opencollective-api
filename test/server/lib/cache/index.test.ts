import { assert } from 'chai';
import config from 'config';
import { get } from 'lodash';
import { LRUCache } from 'lru-cache';
import sinon from 'sinon';

import { memoize } from '../../../../server/lib/cache';
import { createRedisClient } from '../../../../server/lib/redis';

describe('server/lib/cache', () => {
  describe('memoize', () => {
    const random = () => {
      const value = Math.round(Math.random() * 1000000);
      return Promise.resolve(value);
    };

    it('should return the same value when called twice', async () => {
      const fixedRandom = memoize(random, { key: 'fixed_random' });
      await fixedRandom.clear();
      const firstValue = await fixedRandom();
      const secondValue = await fixedRandom();
      assert.strictEqual(firstValue, secondValue);
    });

    it('should not return the same value if cleared between calls', async () => {
      const fixedRandom = memoize(random, { key: 'fixed_random' });
      const firstValue = await fixedRandom();
      await fixedRandom.clear();
      const secondValue = await fixedRandom();
      assert.notStrictEqual(firstValue, secondValue);
    });

    it('shares an ongoing cache miss for the same arguments', async () => {
      let releaseComputation: () => void;
      const computationGate = new Promise<void>(resolve => (releaseComputation = resolve));
      let signalStarted: () => void;
      const started = new Promise<void>(resolve => (signalStarted = resolve));
      let calls = 0;
      const getValue = memoize(
        async () => {
          calls++;
          signalStarted();
          await computationGate;
          return 42;
        },
        { key: 'memoize_concurrent_miss' },
      );
      await getValue.clear();

      const first = getValue();
      await started;
      const second = getValue();
      try {
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(calls, 1, 'concurrent cache misses must share the computation');
      } finally {
        releaseComputation();
        await Promise.all([first, second]);
      }
    });

    it('does not restore an obsolete result after clearing an ongoing computation', async () => {
      let releaseFirst: () => void;
      const firstGate = new Promise<void>(resolve => (releaseFirst = resolve));
      let signalStarted: () => void;
      const started = new Promise<void>(resolve => (signalStarted = resolve));
      let calls = 0;
      const getValue = memoize(
        async () => {
          const currentCall = ++calls;
          if (currentCall === 1) {
            signalStarted();
            await firstGate;
          }
          return currentCall;
        },
        { key: 'memoize_clear_during_miss' },
      );
      await getValue.clear();

      const first = getValue();
      await started;
      try {
        await getValue.clear();
        assert.strictEqual(await getValue(), 2);
      } finally {
        releaseFirst();
        await first;
      }
      assert.strictEqual(await getValue(), 2, 'the stale first computation must not repopulate the cache');
    });

    it('returns computed values when an asynchronous cache write fails', async () => {
      const getValue = memoize(async () => 42, { key: 'memoize_failed_write' });
      await getValue.clear();
      const redisClient = get(config, 'redis.serverUrl') && (await createRedisClient());
      const setStub = redisClient
        ? sinon.stub(redisClient, 'set').rejects(new Error('cache write unavailable'))
        : sinon.stub(LRUCache.prototype, 'set').throws(new Error('cache write unavailable'));
      try {
        assert.strictEqual(await getValue(), 42);
        await getValue.refresh();
        assert.isTrue(setStub.called, 'the selected cache provider must attempt a write');
      } finally {
        setStub.restore();
        await getValue.clear();
      }
    });
  });
});
