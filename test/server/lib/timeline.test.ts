import { expect } from 'chai';
import type { RedisClientType } from 'redis';
import sinon, { createSandbox } from 'sinon';

import ActivityTypes, { ActivityClasses } from '../../../server/constants/activities';
import { CollectiveType } from '../../../server/constants/collectives';
import type { UncheckedActivityType } from '../../../server/lib/notifications/typed-activity';
import * as redisLib from '../../../server/lib/redis';
import { getCollectiveFeed } from '../../../server/lib/timeline';
import { Activity, Collective, Op, User } from '../../../server/models';
import { fakeActiveHost, fakeCollective, fakeExpense, fakeUser, randStr } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

/** In-memory Redis supporting what the timeline uses: sorted sets for the feed, strings for the lock */
const makeInMemoryRedis = () => {
  const sortedSets = new Map<string, { score: number; value: string }[]>();
  const strings = new Map<string, string>();
  const parseScore = (bound: string | number): { value: number; exclusive: boolean } => {
    const str = String(bound);
    const exclusive = str.startsWith('(');
    const raw = exclusive ? str.slice(1) : str;
    const value = raw === '-inf' ? -Infinity : raw === '+inf' ? Infinity : Number(raw);
    return { value, exclusive };
  };
  const inRange = (score: number, min: string | number, max: string | number) => {
    const lower = parseScore(min);
    const upper = parseScore(max);
    return (
      (lower.exclusive ? score > lower.value : score >= lower.value) &&
      (upper.exclusive ? score < upper.value : score <= upper.value)
    );
  };
  // Sorted by score, then by value, like Redis
  const sorted = (key: string) =>
    [...(sortedSets.get(key) || [])].sort((a, b) => a.score - b.score || a.value.localeCompare(b.value));

  return {
    exists: async (key: string) => (sortedSets.has(key) || strings.has(key) ? 1 : 0),
    get: async (key: string) => strings.get(key) ?? null,
    set: async (key: string, value: string) => {
      strings.set(key, value);
      return 'OK';
    },
    del: async (keys: string | string[]) => {
      let count = 0;
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        count += Number(strings.delete(key) || sortedSets.delete(key));
      }
      return count;
    },
    expire: async () => 1,
    zAdd: async (key: string, items: { score: number; value: string }[]) => {
      const set = sortedSets.get(key) || [];
      for (const item of items) {
        const existing = set.find(entry => entry.value === item.value);
        if (existing) {
          existing.score = item.score;
        } else {
          set.push({ ...item });
        }
      }
      sortedSets.set(key, set);
      return items.length;
    },
    zCount: async (key: string, min: string, max: string) =>
      sorted(key).filter(({ score }) => inRange(score, min, max)).length,
    zRemRangeByRank: async (key: string, start: number, stop: number) => {
      const removed = sorted(key).slice(start, stop + 1);
      sortedSets.set(
        key,
        sorted(key).filter(entry => !removed.includes(entry)),
      );
      return removed.length;
    },
    zRange: async (
      key: string,
      start: string | number,
      stop: string | number,
      options: { REV?: boolean; BY?: 'SCORE'; LIMIT?: { offset: number; count: number } } = {},
    ) => {
      let entries = sorted(key);
      if (options.REV) {
        entries = entries.reverse();
      }
      if (options.BY === 'SCORE') {
        // With REV, Redis takes the max score first
        const [min, max] = options.REV ? [stop, start] : [start, stop];
        entries = entries.filter(({ score }) => inRange(score, min, max));
        if (options.LIMIT) {
          entries = entries.slice(options.LIMIT.offset, options.LIMIT.offset + options.LIMIT.count);
        }
      } else {
        const length = entries.length;
        const from = Number(start) < 0 ? length + Number(start) : Number(start);
        const to = Number(stop) < 0 ? length + Number(stop) : Number(stop);
        entries = entries.slice(from, to + 1);
      }
      return entries.map(({ value }) => value);
    },
  };
};

describe('server/lib/timeline', () => {
  const sandbox = createSandbox();

  before(resetTestDB);

  afterEach(() => sandbox.restore());

  it('rebuilds feeds instead of loading activities cached under a previous key format', async () => {
    const collective = Collective.build({ id: 424242, slug: 'timeline-cache', type: CollectiveType.USER });
    const user = User.build();
    sandbox.stub(collective, 'getUser').resolves(user);
    sandbox.stub(user, 'getMemberships').resolves([]);
    sandbox.stub(Activity, 'findAll').resolves([]);

    const legacyKey = `timeline-v3-${collective.slug}-${ActivityClasses.ACTIVITIES_UPDATES}`;
    let finishRebuilding: () => void;
    const rebuilt = new Promise<void>(resolve => (finishRebuilding = resolve));
    const redis = {
      exists: sandbox.stub().callsFake(async key => (key === legacyKey ? 1 : 0)),
      get: sandbox.stub().resolves(null),
      set: sandbox.stub().resolves('OK'),
      del: sandbox.stub().resolves(0),
      zAdd: sandbox.stub().resolves(1),
      zRange: sandbox.stub(),
      expire: sandbox.stub().callsFake(async () => {
        finishRebuilding();
        return 1;
      }),
    };
    sandbox.stub(redisLib, 'createRedisClient').resolves(redis as unknown as RedisClientType);

    const result = await getCollectiveFeed({
      collective,
      dateTo: null,
      limit: 20,
      classes: [ActivityClasses.ACTIVITIES_UPDATES],
    });
    await rebuilt;

    expect(result).to.be.null;
    expect(redis.exists).to.not.have.been.calledWith(legacyKey);
    expect(redis.zRange).to.not.have.been.called;
    expect(redis.zAdd).to.have.been.calledOnce;
    expect(redis.expire).to.have.been.calledOnce;
    expect(redis.expire).to.have.been.calledWith(
      `timeline-v4-${collective.id}-${collective.slug}-${ActivityClasses.ACTIVITIES_UPDATES}`,
    );
  });

  describe('cache key', () => {
    let redis: ReturnType<typeof makeInMemoryRedis>;

    beforeEach(() => {
      redis = makeInMemoryRedis();
      sandbox.stub(redisLib, 'createRedisClient').resolves(redis as unknown as RedisClientType);
    });

    /** The first call builds the cache in the background and returns null: poll until it is served */
    const waitForFeed = async (
      collective: Collective,
      classes: ActivityClasses[],
      { dateTo = null, limit = 20 }: { dateTo?: Date; limit?: number } = {},
    ) => {
      for (let i = 0; i < 50; i++) {
        const feed = await getCollectiveFeed({ collective, dateTo, limit, classes });
        if (feed) {
          return feed;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Timeline was never built');
    };

    const createActivity = (collective: Collective, type: ActivityTypes, createdAt: Date) =>
      Activity.create({
        type: type as UncheckedActivityType,
        CollectiveId: collective.id,
        createdAt,
        data: { notify: false },
      });

    it('keys the cached feed by account id, so a slug taken over by another account starts a new feed', async () => {
      const accountA = await fakeCollective();
      const accountB = await fakeCollective();
      const activityA = await createActivity(accountA, ActivityTypes.ORDER_PROCESSED, new Date('2026-01-01'));
      const activityB = await createActivity(accountB, ActivityTypes.ORDER_PROCESSED, new Date('2026-01-02'));
      const classes = [ActivityClasses.CONTRIBUTIONS];

      const feedA = await waitForFeed(accountA, classes);
      expect(feedA.map(({ id }) => id)).to.deep.eq([activityA.id]);

      // A changes its slug, B takes the one A used
      const slug = accountA.slug;
      await accountA.update({ slug: `${slug}-renamed` });
      await accountB.update({ slug });

      expect(await getCollectiveFeed({ collective: accountB, dateTo: null, limit: 20, classes })).to.be.null;
      const feedB = await waitForFeed(accountB, classes);
      expect(feedB.map(({ id }) => id)).to.deep.eq([activityB.id]);
      const paginatedFeedB = await waitForFeed(accountB, classes, { dateTo: new Date('2026-06-01') });
      expect(paginatedFeedB.map(({ id }) => id)).to.deep.eq([activityB.id]);
    });

    it('rebuilds the cached feed of an account after it changes its slug', async () => {
      const account = await fakeCollective();
      const older = await createActivity(account, ActivityTypes.COLLECTIVE_EXPENSE_CREATED, new Date('2026-01-01'));
      const newer = await createActivity(account, ActivityTypes.COLLECTIVE_EXPENSE_PAID, new Date('2026-01-02'));
      const classes = [ActivityClasses.EXPENSES];

      expect((await waitForFeed(account, classes)).map(({ id }) => id)).to.deep.eq([newer.id, older.id]);
      await account.update({ slug: `${account.slug}-renamed` });

      // The feed is rebuilt under the new slug, with the same activities
      expect(await getCollectiveFeed({ collective: account, dateTo: null, limit: 20, classes })).to.be.null;
      const feed = await waitForFeed(account, classes);
      expect(feed.map(({ id }) => id)).to.deep.eq([newer.id, older.id]);
      const page = await getCollectiveFeed({ collective: account, dateTo: newer.createdAt, limit: 1, classes });
      expect(page.map(({ id }) => id)).to.deep.eq([older.id]);

      // New activities are added to the same cached feed
      const latest = await createActivity(account, ActivityTypes.COLLECTIVE_EXPENSE_APPROVED, new Date('2026-01-03'));
      const updated = await getCollectiveFeed({ collective: account, dateTo: null, limit: 20, classes });
      expect(updated.map(({ id }) => id)).to.deep.eq([latest.id, newer.id, older.id]);
    });

    it('does not mix the class names with the slug in the key', async () => {
      const accountA = await fakeCollective({ slug: randStr('timeline-') });
      const accountB = await fakeCollective({ slug: `${accountA.slug}-contributions` });
      const activityA = await createActivity(
        accountA,
        ActivityTypes.COLLECTIVE_EXPENSE_CREATED,
        new Date('2026-01-01'),
      );

      const feedA = await waitForFeed(accountA, [ActivityClasses.CONTRIBUTIONS, ActivityClasses.EXPENSES]);
      expect(feedA.map(({ id }) => id)).to.deep.eq([activityA.id]);

      const feedB = await waitForFeed(accountB, [ActivityClasses.EXPENSES]);
      expect(feedB).to.deep.eq([]);
    });
  });

  describe('system expense updates', () => {
    before(resetTestDB);

    it('skips system fan-out activities and keeps normal expense updates', async () => {
      sandbox.stub(redisLib, 'createRedisClient').resolves(null); // Query the database directly
      const submitter = await fakeUser();
      const collective = await fakeCollective();
      const expense = await fakeExpense({
        UserId: submitter.id,
        FromCollectiveId: submitter.CollectiveId,
        CollectiveId: collective.id,
      });
      const normalUpdate = await expense.createActivity(ActivityTypes.COLLECTIVE_EXPENSE_UPDATED, submitter);
      const systemUpdate = await expense.createActivity(ActivityTypes.COLLECTIVE_EXPENSE_UPDATED, submitter, {
        isSystem: true,
        notify: false,
      });

      for (const account of [submitter.collective, collective]) {
        const feed = await getCollectiveFeed({
          collective: account,
          dateTo: null,
          limit: 20,
          classes: [ActivityClasses.EXPENSES],
        });
        const ids = feed.map(activity => activity.id);
        expect(ids, account.type).to.include(normalUpdate.id);
        expect(ids, account.type).to.not.include(systemUpdate.id);
      }
    });
  });

  it('includes fiscal host note activities in fiscal host feeds', async () => {
    const collective = Collective.build({
      slug: 'timeline-host',
      type: CollectiveType.COLLECTIVE,
      hasHosting: true,
    });

    let finishRebuilding: () => void;
    const rebuilt = new Promise<void>(resolve => (finishRebuilding = resolve));
    const redis = {
      exists: sandbox.stub().resolves(0),
      get: sandbox.stub().resolves(null),
      set: sandbox.stub().resolves('OK'),
      del: sandbox.stub().resolves(0),
      zAdd: sandbox.stub().resolves(1),
      zRange: sandbox.stub(),
      expire: sandbox.stub().callsFake(async () => {
        finishRebuilding();
        return 1;
      }),
    };
    sandbox.stub(redisLib, 'createRedisClient').resolves(redis as unknown as RedisClientType);
    const findAll = sandbox.stub(Activity, 'findAll').resolves([]);

    const result = await getCollectiveFeed({
      collective,
      dateTo: null,
      limit: 20,
      classes: [ActivityClasses.COLLECTIVE],
    });
    await rebuilt;

    expect(result).to.be.null;
    const where = findAll.firstCall.args[0].where;
    const branches = where[Op.or];
    const noteBranch = branches.find(branch => branch.type?.[Op.in]?.includes(ActivityTypes.FISCAL_HOST_NOTE_SET));
    expect(noteBranch).to.exist;
    expect(noteBranch.type[Op.in]).to.eql([
      ActivityTypes.FISCAL_HOST_NOTE_SET,
      ActivityTypes.FISCAL_HOST_NOTE_REMOVED,
      ActivityTypes.FISCAL_HOST_ACCOUNT_BLOCKED,
      ActivityTypes.FISCAL_HOST_ACCOUNT_UNBLOCKED,
      ActivityTypes.FISCAL_HOST_BLOCKED_CONTRIBUTION_RECORDED,
    ]);
    expect(noteBranch.HostCollectiveId).to.equal(collective.id);
    expect(noteBranch.CollectiveId).to.be.undefined;
    expect(noteBranch.FromCollectiveId).to.be.undefined;
    expect(noteBranch[Op.or]).to.be.undefined;
  });

  it('omits fiscal host note activities when the COLLECTIVE class is not requested', async () => {
    const collective = Collective.build({
      slug: 'timeline-host-expenses',
      type: CollectiveType.COLLECTIVE,
      hasHosting: true,
    });

    let finishRebuilding: () => void;
    const rebuilt = new Promise<void>(resolve => (finishRebuilding = resolve));
    const redis = {
      exists: sandbox.stub().resolves(0),
      get: sandbox.stub().resolves(null),
      set: sandbox.stub().resolves('OK'),
      del: sandbox.stub().resolves(0),
      zAdd: sandbox.stub().resolves(1),
      zRange: sandbox.stub(),
      expire: sandbox.stub().callsFake(async () => {
        finishRebuilding();
        return 1;
      }),
    };
    sandbox.stub(redisLib, 'createRedisClient').resolves(redis as unknown as RedisClientType);
    const findAll = sandbox.stub(Activity, 'findAll').resolves([]);

    await getCollectiveFeed({
      collective,
      dateTo: null,
      limit: 20,
      classes: [ActivityClasses.EXPENSES],
    });
    await rebuilt;

    const where = findAll.firstCall.args[0].where;
    const branches = where[Op.or];
    expect(branches.find(branch => branch.type?.[Op.in]?.includes(ActivityTypes.FISCAL_HOST_NOTE_SET))).to.be.undefined;
  });

  it('includes vendor conversions in fiscal host feeds', async () => {
    const host = await fakeActiveHost();
    const organization = await fakeCollective({ type: CollectiveType.VENDOR, ParentCollectiveId: host.id });
    const activity = await Activity.create({
      type: ActivityTypes.ORGANIZATION_CONVERTED_TO_VENDOR as UncheckedActivityType,
      CollectiveId: host.id,
      HostCollectiveId: host.id,
      FromCollectiveId: organization.id,
      data: { notify: false },
    });
    sandbox.stub(redisLib, 'createRedisClient').resolves(null);

    const feed = await getCollectiveFeed({
      collective: host,
      dateTo: null,
      limit: 20,
      classes: [ActivityClasses.COLLECTIVE],
    });

    expect(feed.map(({ id }) => id)).to.include(activity.id);
  });

  it('keeps vendor conversions in feeds served from the cache', async () => {
    const host = await fakeActiveHost();
    const activity = await Activity.create({
      type: ActivityTypes.ORGANIZATION_CONVERTED_TO_VENDOR as UncheckedActivityType,
      CollectiveId: host.id,
      HostCollectiveId: host.id,
      data: { notify: false },
    });
    const cached = JSON.stringify({ id: activity.id, type: activity.type });
    const zRange = sandbox.stub().resolves([]);
    zRange.withArgs(sinon.match.any, -1, -1).resolves([cached]);
    zRange.withArgs(sinon.match.any, 0, 20).resolves([cached]);
    sandbox.stub(redisLib, 'createRedisClient').resolves({
      exists: sandbox.stub().resolves(1),
      zRange,
      zCount: sandbox.stub().resolves(1),
      zAdd: sandbox.stub().resolves(1),
      expire: sandbox.stub().resolves(1),
    } as unknown as RedisClientType);

    const feed = await getCollectiveFeed({
      collective: host,
      dateTo: null,
      limit: 20,
      classes: [ActivityClasses.COLLECTIVE],
    });

    expect(feed.map(({ id }) => id)).to.include(activity.id);
  });

  it('does not leak notes about the host from another host into its feed', async () => {
    const host = await fakeActiveHost();
    const otherHost = await fakeActiveHost();
    const admin = await fakeUser();
    const flaggedAccount = await fakeCollective({ HostCollectiveId: host.id });

    await Activity.create({
      type: ActivityTypes.FISCAL_HOST_NOTE_SET as UncheckedActivityType,
      CollectiveId: host.id,
      HostCollectiveId: host.id,
      FromCollectiveId: flaggedAccount.id,
      UserId: admin.id,
      data: { notify: false },
    });
    // Another host flagged this host: that note must not show up in this host's own feed.
    await Activity.create({
      type: ActivityTypes.FISCAL_HOST_NOTE_SET as UncheckedActivityType,
      CollectiveId: otherHost.id,
      HostCollectiveId: otherHost.id,
      FromCollectiveId: host.id,
      UserId: admin.id,
      data: { notify: false },
    });

    sandbox.stub(redisLib, 'createRedisClient').resolves(null);

    const feed = await getCollectiveFeed({
      collective: host,
      dateTo: null,
      limit: 20,
      classes: [ActivityClasses.COLLECTIVE],
    });

    expect(feed).to.have.length(1);
    expect(feed[0].CollectiveId).to.equal(host.id);
    expect(feed[0].FromCollectiveId).to.equal(flaggedAccount.id);
  });
});
