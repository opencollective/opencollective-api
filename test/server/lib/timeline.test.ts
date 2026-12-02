import { expect } from 'chai';
import type { RedisClientType } from 'redis';
import sinon, { createSandbox } from 'sinon';

import ActivityTypes, { ActivityClasses } from '../../../server/constants/activities';
import { CollectiveType } from '../../../server/constants/collectives';
import * as redisLib from '../../../server/lib/redis';
import { getCollectiveFeed } from '../../../server/lib/timeline';
import { Activity, Collective, Op, User } from '../../../server/models';
import { fakeActiveHost, fakeCollective, fakeExpense, fakeUser } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('server/lib/timeline', () => {
  const sandbox = createSandbox();

  before(resetTestDB);

  afterEach(() => sandbox.restore());

  it('rebuilds feeds instead of loading activities cached before follower removal', async () => {
    const collective = Collective.build({ slug: 'timeline-cache', type: CollectiveType.USER });
    const user = User.build();
    sandbox.stub(collective, 'getUser').resolves(user);
    sandbox.stub(user, 'getMemberships').resolves([]);
    sandbox.stub(Activity, 'findAll').resolves([]);

    const legacyKey = `timeline-${collective.slug}-${ActivityClasses.ACTIVITIES_UPDATES}`;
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
    expect(noteBranch.type[Op.in]).to.eql([ActivityTypes.FISCAL_HOST_NOTE_SET, ActivityTypes.FISCAL_HOST_NOTE_REMOVED]);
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
      type: ActivityTypes.ORGANIZATION_CONVERTED_TO_VENDOR,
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
      type: ActivityTypes.ORGANIZATION_CONVERTED_TO_VENDOR,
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
      type: ActivityTypes.FISCAL_HOST_NOTE_SET,
      CollectiveId: host.id,
      HostCollectiveId: host.id,
      FromCollectiveId: flaggedAccount.id,
      UserId: admin.id,
      data: { notify: false },
    });
    // Another host flagged this host: that note must not show up in this host's own feed.
    await Activity.create({
      type: ActivityTypes.FISCAL_HOST_NOTE_SET,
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
