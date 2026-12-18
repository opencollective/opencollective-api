import { expect } from 'chai';
import pg from 'pg';
import { QueryTypes } from 'sequelize';

import { getDBUrl, removePostgresTriggers, setupPostgresTriggers } from '../../../server/lib/db';
import { fakeExportRequest, sequelize } from '../../test-helpers/fake-data';
import { waitForCondition } from '../../utils';

const CHANNEL = 'test-notify';
const FUNCTION = 'test_notify_on_change';
const TABLES = [{ tableName: 'ExportRequests', triggerPrefix: 'test_notify' }];
const OPTIONS = { insertTriggersUpdate: false, operations: ['INSERT'] };
const INSERT_TRIGGER = { name: 'test_notify_insert_trigger', enabled: 'O' };

const setup = (options = {}) => setupPostgresTriggers(sequelize, CHANNEL, FUNCTION, TABLES, { ...OPTIONS, ...options });
const remove = (options = {}) => removePostgresTriggers(sequelize, FUNCTION, TABLES, options);

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Resolves with the promise's result or error, or with 'still waiting' after `ms`: keeps a regression from hanging */
const settleWithin = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise.catch(error => error), sleep(ms).then(() => 'still waiting')]);

const getTriggers = () =>
  sequelize.query<{ name: string; enabled: string }>(
    `SELECT tgname AS "name", tgenabled AS "enabled" FROM pg_trigger
     WHERE tgrelid = '"ExportRequests"'::regclass AND tgname LIKE 'test_notify_%' ORDER BY tgname`,
    { type: QueryTypes.SELECT },
  );

const getFunctionSource = async () => {
  const [fn] = await sequelize.query<{ source: string }>(`SELECT prosrc AS "source" FROM pg_proc WHERE proname = :fn`, {
    type: QueryTypes.SELECT,
    replacements: { fn: FUNCTION },
  });
  return fn?.source ?? null;
};

const dropEverything = () =>
  sequelize.query(`
    DROP TRIGGER IF EXISTS test_notify_insert_trigger ON "ExportRequests";
    DROP TRIGGER IF EXISTS test_notify_update_trigger ON "ExportRequests";
    DROP TRIGGER IF EXISTS test_notify_delete_trigger ON "ExportRequests";
    DROP FUNCTION IF EXISTS ${FUNCTION}();
  `);

describe('server/lib/db', () => {
  describe('setupPostgresTriggers / removePostgresTriggers', () => {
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

    it('creates the function and triggers, then runs no DDL once they match the code', async () => {
      expect(await setup()).to.be.true;
      expect(await getTriggers()).to.deep.eq([INSERT_TRIGGER]);
      expect(await getFunctionSource()).to.contain(`pg_notify('${CHANNEL}'`);

      // No DDL: it would hit the lock timeout
      const holder = await connect('test-lock-holder');
      await holder.query(`BEGIN; LOCK TABLE "ExportRequests" IN ACCESS EXCLUSIVE MODE`);
      expect(await setup({ lockTimeoutMs: 100 })).to.be.false;
    });

    it('notifies the channel once per inserted row, even after several setups', async () => {
      await setup();
      await setup();
      const listener = await connect('test-listener');
      const notifications: unknown[] = [];
      listener.on('notification', ({ payload }) => notifications.push(JSON.parse(payload)));
      await listener.query(`LISTEN "${CHANNEL}"`);

      const exportRequest = await fakeExportRequest();

      await waitForCondition(() => notifications.length > 0, { timeout: 2_000 });
      await sleep(100); // Give a duplicate the time to arrive
      expect(notifications).to.deep.eq([
        { type: 'INSERT', table: 'ExportRequests', payload: { id: exportRequest.id } },
      ]);
    });

    it('gives up quickly when it must create a trigger and the table is busy', async () => {
      await holdLock('write'); // `CREATE TRIGGER` can't proceed while this transaction is open
      const result = await settleWithin(setup({ lockTimeoutMs: 200 }), 2_000);
      expect(result).to.be.instanceOf(Error);
      expect(result.original?.code).to.eq('55P03'); // lock_not_available
      expect(await getTriggers()).to.be.empty; // Rolled back
      expect(await getFunctionSource()).to.be.null;

      // Once the table is free again, a retry succeeds
      await Promise.all(clients.splice(0).map(client => client.end()));
      expect(await setup()).to.be.true;
    });

    // Regression tests for the 2026-12-18 incident: a `DROP TRIGGER` waiting for its lock behind an open transaction
    // made every reader of `ExportRequests` queue behind it for over an hour.
    describe('does not block readers for longer than the lock timeout when the table is busy', () => {
      const lockTimeoutMs = 300;
      const cases = [
        { name: 'removing the triggers', run: () => remove({ lockTimeoutMs }) },
        {
          name: 'dropping a trigger that is not wanted anymore',
          run: () => setup({ operations: ['UPDATE'], lockTimeoutMs }),
        },
      ];

      for (const { name, run } of cases) {
        it(name, async () => {
          await setup();
          await holdLock('read'); // Any open transaction on the table blocks `DROP TRIGGER`
          const ddlPromise = settleWithin(run(), 2_000);
          await sleep(50); // The DDL is now waiting for its lock

          // A reader (e.g. the GraphQL `exportRequests` collection) arrives while the DDL waits: it queues behind it
          const reader = await connect('test-reader');
          await reader.query(`SET statement_timeout = '3s'`); // Bounds the test if it regresses
          const readStart = Date.now();
          const readResult = await reader.query(`SELECT count(*) FROM "ExportRequests"`).catch(error => error);
          const readDurationMs = Date.now() - readStart;

          expect(readResult).to.not.be.instanceOf(Error);
          expect(readDurationMs).to.be.lessThan(lockTimeoutMs + 500);
          const ddlResult = await ddlPromise;
          expect(ddlResult).to.be.instanceOf(Error);
          expect(ddlResult.original?.code).to.eq('55P03'); // lock_not_available
          expect(await getTriggers()).to.deep.eq([INSERT_TRIGGER]); // Rolled back, nothing half-done
        });
      }
    });

    // The incident started when a restart overlapped the old dyno (dropping the triggers) and the new one (creating
    // them): their DDL deadlocked on the function and the table.
    it('serializes overlapping setups and removals instead of deadlocking', async () => {
      await Promise.all([setup(), setup(), remove(), setup()]);
      await setup(); // Whatever the order, a final setup converges
      expect(await getTriggers()).to.deep.eq([INSERT_TRIGGER]);
    });

    describe('updates what differs from the code', () => {
      beforeEach(() => setup());

      it('a changed function', async () => {
        const expectedSource = await getFunctionSource();
        await sequelize.query(
          `CREATE OR REPLACE FUNCTION ${FUNCTION}() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$`,
        );
        expect(await setup()).to.be.true;
        expect(await getFunctionSource()).to.eq(expectedSource);
      });

      it('a changed channel', async () => {
        expect(await setupPostgresTriggers(sequelize, 'other-channel', FUNCTION, TABLES, OPTIONS)).to.be.true;
        expect(await getFunctionSource()).to.contain(`pg_notify('other-channel'`);
      });

      it('a missing trigger', async () => {
        await sequelize.query(`DROP TRIGGER test_notify_insert_trigger ON "ExportRequests"`);
        expect(await setup()).to.be.true;
        expect(await getTriggers()).to.deep.eq([INSERT_TRIGGER]);
      });

      it('a disabled trigger', async () => {
        await sequelize.query(`ALTER TABLE "ExportRequests" DISABLE TRIGGER test_notify_insert_trigger`);
        expect(await setup()).to.be.true;
        expect(await getTriggers()).to.deep.eq([INSERT_TRIGGER]);
      });

      it('a trigger on the wrong operation, or one that is not wanted anymore', async () => {
        await sequelize.query(`
          CREATE OR REPLACE TRIGGER test_notify_insert_trigger AFTER UPDATE ON "ExportRequests" FOR EACH ROW EXECUTE FUNCTION ${FUNCTION}();
          CREATE TRIGGER test_notify_delete_trigger AFTER DELETE ON "ExportRequests" FOR EACH ROW EXECUTE FUNCTION ${FUNCTION}();
        `);
        expect(await setup()).to.be.true;
        expect(await getTriggers()).to.deep.eq([INSERT_TRIGGER]);
        expect(await setup()).to.be.false;
      });
    });

    it('removePostgresTriggers removes the triggers and the function, then does nothing', async () => {
      await setup();
      expect(await remove()).to.be.true;
      expect(await getTriggers()).to.be.empty;
      expect(await getFunctionSource()).to.be.null;
      expect(await remove()).to.be.false;
    });
  });
});
