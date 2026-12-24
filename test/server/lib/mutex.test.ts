import { assert, expect } from 'chai';
import config from 'config';
import { has } from 'lodash';
import { stub } from 'sinon';

import { lockUntilOrThrow, lockUntilResolved, MutexLockError } from '../../../server/lib/mutex';
import { createRedisClient, RedisInstanceType } from '../../../server/lib/redis';
import { getResumableSleep, sleep, waitForCondition } from '../../utils';

describe('lockUntilResolved', () => {
  if (has(config, 'redis.serverUrl')) {
    const clearRedis = async () => {
      const redis = await createRedisClient(RedisInstanceType.SESSION);
      await redis.del('lock:test');
    };
    beforeEach(clearRedis);
    afterEach(clearRedis);

    it('should wait for the first lock to finish', async () => {
      const firstHold = getResumableSleep();
      let firstRunning = false;
      const pFirst = lockUntilResolved('test', async () => {
        firstRunning = true;
        await firstHold.promise;
        return 'first';
      });

      await waitForCondition(() => firstRunning, { timeout: 5000 });

      let secondRunning = false;
      const pSecond = lockUntilResolved(
        'test',
        async () => {
          secondRunning = true;
          return 'second';
        },
        { retryDelayMs: 1 },
      );

      for (let i = 0; i < 10; i++) {
        assert.isFalse(secondRunning, 'second should wait while first holds the lock');
        await sleep(5);
      }

      firstHold.resume();
      const [first, second] = await Promise.all([pFirst, pSecond]);

      assert.equal(first, 'first');
      assert.equal(second, 'second');
      assert.isTrue(secondRunning);
    });

    it('releases the lock if the callback function fails', async () => {
      const firstHold = getResumableSleep();
      let firstRunning = false;
      const pFirst = lockUntilResolved('test', async () => {
        firstRunning = true;
        await firstHold.promise;
        throw new Error('first');
      });

      await waitForCondition(() => firstRunning, { timeout: 5000 });

      let secondRunning = false;
      const pSecond = lockUntilResolved(
        'test',
        async () => {
          secondRunning = true;
          return 'second';
        },
        { retryDelayMs: 1 },
      );

      for (let i = 0; i < 10; i++) {
        assert.isFalse(secondRunning, 'second should wait while first holds the lock');
        await sleep(5);
      }

      firstHold.resume();
      const second = await pSecond;

      await assert.isRejected(pFirst, /first/);
      assert.equal(second, 'second');
      assert.isTrue(secondRunning);
    });

    it('returns the result even if the lock cannot be released', async () => {
      const redis = await createRedisClient(RedisInstanceType.SESSION);
      const del = stub(redis, 'del').rejects(new Error('Socket closed unexpectedly'));
      try {
        assert.equal(await lockUntilResolved('test', async () => 'result'), 'result');
        assert.isTrue(del.calledOnce);
      } finally {
        del.restore();
      }
    });

    it('throws if it fails to acquire a lock', async () => {
      lockUntilResolved('test3', async () => sleep(300));
      const pSecond = lockUntilResolved('test3', async () => sleep(1), { lockAcquireTimeoutMs: 50 });
      await expect(pSecond).to.be.rejectedWith(MutexLockError, /Timeout to acquire lock for key lock:test3/);
    });

    it('keeps a lock obtained on the last attempt', async () => {
      lockUntilResolved('test', async () => sleep(50));
      const second = await lockUntilResolved('test', async () => 'second', { lockAcquireTimeoutMs: 10 });
      assert.equal(second, 'second');
    });

    it('automatically releases the lock after expiring', async () => {
      lockUntilResolved('test4', async () => sleep(1000), { unlockTimeoutMs: 50 });
      await sleep(51);
      const second = await lockUntilResolved('test4', async () => 'second', {
        retryDelayMs: 1,
        lockAcquireTimeoutMs: 10,
      });
      assert.equal(second, 'second');
    });
  }
});

describe('lockUntilOrThrow', () => {
  if (has(config, 'redis.serverUrl')) {
    const clearRedis = async () => {
      const redis = await createRedisClient();
      await redis.del('lock:test');
    };
    beforeEach(clearRedis);
    afterEach(clearRedis);

    it("should throw if lock can't be acquired", async () => {
      const pFirst = lockUntilOrThrow('test', async () => {
        await sleep(25);
        return 'first';
      });
      const pSecond = lockUntilOrThrow('test', async () => {
        return 'second';
      });

      assert.equal(await pFirst, 'first');
      await expect(pSecond).to.be.rejectedWith(MutexLockError, /acquire lock/);
    });

    it('releases the lock if the callback function fails', async () => {
      const pFirst = lockUntilOrThrow('test', async () => {
        throw new Error('first');
      });
      await assert.isRejected(pFirst, /first/);

      const second = await lockUntilOrThrow('test', async () => {
        return 'second';
      });
      assert.equal(second, 'second');
    });

    it('should not swallow internal errors', async () => {
      const pFirst = lockUntilOrThrow('test', async () => {
        throw new Error('first');
      });

      await assert.isRejected(pFirst, /first/);
    });

    it('only deletes the lock it still owns when releasing (fenced release)', async () => {
      const redis = await createRedisClient();
      await lockUntilOrThrow('test', async () => {
        // Simulate the lock expiring and being taken over by another run
        await redis.set('lock:test', 'another-owner');
      });

      // The stale run must not delete the lock that now belongs to someone else
      assert.equal(await redis.get('lock:test'), 'another-owner');
    });

    it('renews the lock TTL when extend is called', async () => {
      const redis = await createRedisClient();
      await lockUntilOrThrow(
        'test',
        async (_release, extend) => {
          const ttlBefore = await redis.ttl('lock:test');
          assert.isTrue(ttlBefore > 0 && ttlBefore <= 30);
          const renewed = await extend(120_000);
          assert.isTrue(renewed);
          assert.isAbove(await redis.ttl('lock:test'), 60);
        },
        { unlockTimeoutMs: 30_000 },
      );
    });

    it('does not renew a lock that was taken over', async () => {
      const redis = await createRedisClient();
      await lockUntilOrThrow(
        'test',
        async (_release, extend) => {
          await redis.set('lock:test', 'another-owner', { PX: 30_000 });
          const renewed = await extend(120_000);
          assert.isFalse(renewed);
        },
        { unlockTimeoutMs: 1000 },
      );

      assert.equal(await redis.get('lock:test'), 'another-owner');
      assert.isBelow(await redis.ttl('lock:test'), 60);
    });
  }
});
