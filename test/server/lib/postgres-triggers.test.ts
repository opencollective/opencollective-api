import { expect } from 'chai';
import pg from 'pg';
import { QueryTypes } from 'sequelize';

import { getDBUrl } from '../../../server/lib/db';
import { EXPORT_REQUESTS_TRIGGERS } from '../../../server/lib/export-requests/worker';
import { getTriggerFunctionSource, syncPostgresTriggers } from '../../../server/lib/postgres-triggers';
import { fakeExportRequest, sequelize } from '../../test-helpers/fake-data';
import { waitForCondition } from '../../utils';

const spec = EXPORT_REQUESTS_TRIGGERS;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Resolves with the promise's result or error, or with 'still waiting' after `ms`: keeps a regression from hanging */
const settleWithin = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise.catch(error => error), sleep(ms).then(() => 'still waiting')]);

const getDeployedState = async () => {
  const triggers = await sequelize.query<{ name: string; enabled: string }>(
    `SELECT tgname AS "name", tgenabled AS "enabled" FROM pg_trigger
     WHERE tgrelid = '"ExportRequests"'::regclass AND NOT tgisinternal ORDER BY tgname`,
    { type: QueryTypes.SELECT },
  );
  const [fn] = await sequelize.query<{ source: string }>(
    `SELECT prosrc AS "source" FROM pg_proc WHERE proname = :functionName`,
    { type: QueryTypes.SELECT, replacements: { functionName: spec.functionName } },
  );
  return { triggers, functionSource: fn?.source ?? null };
};

const dropEverything = () =>
  sequelize.query(`
    DROP TRIGGER IF EXISTS export_requests_insert_trigger ON "ExportRequests";
    DROP TRIGGER IF EXISTS export_requests_update_trigger ON "ExportRequests";
    DROP TRIGGER IF EXISTS export_requests_delete_trigger ON "ExportRequests";
    DROP FUNCTION IF EXISTS ${spec.functionName}();
  `);

describe('server/lib/postgres-triggers', () => {
  // Raw connections, outside of the Sequelize pool: other "processes" holding locks or reading the table
  const clients: pg.Client[] = [];
  const connect = async (applicationName: string) => {
    // eslint-disable-next-line camelcase -- pg connection option
    const client = new pg.Client({ connectionString: getDBUrl('database'), application_name: applicationName });
    await client.connect();
    clients.push(client);
    return client;
  };

  /**
   * Opens a transaction on `ExportRequests` that stays idle, like the session that blocked the DDL on 2026-12-18.
   * - `read` (AccessShareLock) blocks `DROP TRIGGER` (AccessExclusiveLock)
   * - `write` (RowExclusiveLock) also blocks `CREATE TRIGGER` (ShareRowExclusiveLock)
   */
  const holdLock = async (kind: 'read' | 'write') => {
    const holder = await connect('test-lock-holder');
    await holder.query(
      kind === 'read'
        ? `BEGIN; SELECT count(*) FROM "ExportRequests"`
        : `BEGIN; UPDATE "ExportRequests" SET "updatedAt" = NOW() WHERE FALSE`,
    );
    return holder;
  };

  beforeEach(dropEverything);

  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.end()));
  });

  after(dropEverything);

  it('creates the function and triggers, then does nothing once they match the code', async () => {
    expect(await syncPostgresTriggers(spec)).to.eq('updated');
    const state = await getDeployedState();
    expect(state.triggers).to.deep.eq([{ name: 'export_requests_insert_trigger', enabled: 'O' }]);
    expect(state.functionSource).to.eq(getTriggerFunctionSource(spec));

    expect(await syncPostgresTriggers(spec)).to.eq('unchanged');
  });

  it('notifies the channel once per inserted row', async () => {
    await syncPostgresTriggers(spec);
    await syncPostgresTriggers(spec); // Second start: must not duplicate the triggers
    const listener = await connect('test-listener');
    const notifications: unknown[] = [];
    listener.on('notification', ({ payload }) => notifications.push(JSON.parse(payload)));
    await listener.query(`LISTEN "${spec.channelName}"`);

    const exportRequest = await fakeExportRequest();

    await waitForCondition(() => notifications.length > 0, { timeout: 2_000 });
    await sleep(100); // Give a duplicate the time to arrive
    expect(notifications).to.deep.eq([{ type: 'INSERT', table: 'ExportRequests', payload: { id: exportRequest.id } }]);
  });

  it('runs no DDL when the triggers are up to date, even with the table locked', async () => {
    await syncPostgresTriggers(spec);
    const holder = await connect('test-lock-holder');
    await holder.query(`BEGIN; LOCK TABLE "ExportRequests" IN ACCESS EXCLUSIVE MODE`);

    // Any DDL on the table would hit the lock timeout
    expect(await syncPostgresTriggers(spec, { lockTimeoutMs: 100 })).to.eq('unchanged');
  });

  it('gives up quickly when it must create a trigger and the table is busy', async () => {
    await holdLock('write'); // `CREATE TRIGGER` can't proceed while this transaction is open
    const result = await settleWithin(syncPostgresTriggers(spec, { lockTimeoutMs: 200 }), 2_000);
    expect(result).to.be.instanceOf(Error);
    expect(result.original?.code).to.eq('55P03'); // lock_not_available
    expect(await getDeployedState()).to.deep.eq({ triggers: [], functionSource: null }); // Rolled back

    // Once the table is free again, a retry succeeds
    await Promise.all(clients.splice(0).map(client => client.end()));
    expect(await syncPostgresTriggers(spec)).to.eq('updated');
  });

  // Regression tests for the 2026-12-18 incident: a `DROP TRIGGER` waiting for its lock behind an open transaction
  // made every reader of `ExportRequests` queue behind it for over an hour.
  describe('does not block readers for longer than the lock timeout when the table is busy', () => {
    const lockTimeoutMs = 300;
    const cases = [
      { name: 'removing the triggers', enabled: false, makeOutdated: async () => {} },
      {
        name: 'replacing an outdated trigger',
        enabled: true,
        makeOutdated: () =>
          sequelize.query(`ALTER TABLE "ExportRequests" DISABLE TRIGGER export_requests_insert_trigger`),
      },
    ];

    for (const { name, enabled, makeOutdated } of cases) {
      it(name, async () => {
        await syncPostgresTriggers(spec);
        await makeOutdated();
        await holdLock('read'); // Any open transaction on the table blocks `DROP TRIGGER`
        const syncPromise = settleWithin(syncPostgresTriggers(spec, { enabled, lockTimeoutMs }), 2_000);
        await sleep(50); // The sync is now waiting for its lock

        // A reader (e.g. the GraphQL `exportRequests` collection) arrives while the DDL waits: it queues behind it
        const reader = await connect('test-reader');
        await reader.query(`SET statement_timeout = '3s'`); // Bounds the test if it regresses
        const readStart = Date.now();
        const readResult = await reader.query(`SELECT count(*) FROM "ExportRequests"`).catch(error => error);
        const readDurationMs = Date.now() - readStart;

        expect(readResult).to.not.be.instanceOf(Error);
        expect(readDurationMs).to.be.lessThan(lockTimeoutMs + 500);
        const syncResult = await syncPromise;
        expect(syncResult).to.be.instanceOf(Error);
        expect(syncResult.original?.code).to.eq('55P03'); // lock_not_available
        expect((await getDeployedState()).triggers).to.have.length(1); // Rolled back, nothing half-done
      });
    }
  });

  // The incident started when a restart overlapped the old dyno (dropping the triggers) and the new one (creating
  // them): their DDL deadlocked on the function and the table.
  it('serializes overlapping syncs instead of deadlocking', async () => {
    const results = await Promise.all([
      syncPostgresTriggers(spec),
      syncPostgresTriggers(spec),
      syncPostgresTriggers(spec, { enabled: false }),
      syncPostgresTriggers(spec),
    ]);
    expect(results).to.include('updated');
    results.forEach(result => expect(result).to.be.oneOf(['updated', 'unchanged', 'busy']));

    // Whatever the order, a final sync converges
    await syncPostgresTriggers(spec);
    expect((await getDeployedState()).triggers).to.deep.eq([{ name: 'export_requests_insert_trigger', enabled: 'O' }]);
  });

  describe('updates what differs from the code', () => {
    beforeEach(() => syncPostgresTriggers(spec));

    it('a changed function', async () => {
      await sequelize.query(
        `CREATE OR REPLACE FUNCTION ${spec.functionName}() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$`,
      );
      expect(await syncPostgresTriggers(spec)).to.eq('updated');
      expect((await getDeployedState()).functionSource).to.eq(getTriggerFunctionSource(spec));
    });

    it('a missing trigger', async () => {
      await sequelize.query(`DROP TRIGGER export_requests_insert_trigger ON "ExportRequests"`);
      expect(await syncPostgresTriggers(spec)).to.eq('updated');
      expect((await getDeployedState()).triggers).to.deep.eq([
        { name: 'export_requests_insert_trigger', enabled: 'O' },
      ]);
    });

    it('a disabled trigger', async () => {
      await sequelize.query(`ALTER TABLE "ExportRequests" DISABLE TRIGGER export_requests_insert_trigger`);
      expect(await syncPostgresTriggers(spec)).to.eq('updated');
      expect((await getDeployedState()).triggers).to.deep.eq([
        { name: 'export_requests_insert_trigger', enabled: 'O' },
      ]);
    });

    it('a trigger on the wrong operation, or one that is not wanted anymore', async () => {
      await sequelize.query(`
        DROP TRIGGER export_requests_insert_trigger ON "ExportRequests";
        CREATE TRIGGER export_requests_insert_trigger AFTER UPDATE ON "ExportRequests" FOR EACH ROW EXECUTE FUNCTION ${spec.functionName}();
        CREATE TRIGGER export_requests_delete_trigger AFTER DELETE ON "ExportRequests" FOR EACH ROW EXECUTE FUNCTION ${spec.functionName}();
      `);
      expect(await syncPostgresTriggers(spec)).to.eq('updated');
      expect((await getDeployedState()).triggers).to.deep.eq([
        { name: 'export_requests_insert_trigger', enabled: 'O' },
      ]);
      expect(await syncPostgresTriggers(spec)).to.eq('unchanged');
    });
  });

  describe('when disabled', () => {
    it('removes the triggers and the function, then does nothing', async () => {
      await syncPostgresTriggers(spec);
      expect(await syncPostgresTriggers(spec, { enabled: false })).to.eq('updated');
      expect(await getDeployedState()).to.deep.eq({ triggers: [], functionSource: null });
      expect(await syncPostgresTriggers(spec, { enabled: false })).to.eq('unchanged');
    });
  });
});
