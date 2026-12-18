/** db.js -- Provide utilities to manage postgres databases
 *
 * This library provides features that are out of the scope of our
 * ORM. There are functions for creating databases, loading databases
 * and things that have to be done before the database exists.
 */
import assert from 'assert';
import { exec } from 'child_process';
import path from 'path';
import { promisify } from 'util';

import config from 'config';
import { get, has, isEqual } from 'lodash';
import pg from 'pg';
import pgConnectionString from 'pg-connection-string';
import format from 'pg-format';
import createSubscriber from 'pg-listen';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';

import logger from './logger';
import { reportErrorToSentry } from './sentry';
import { parseToBoolean } from './utils';

type PostgresTriggerTable = { tableName: string; triggerPrefix: string };

if (parseToBoolean(config.database.logQueryOrigin)) {
  const excludeLineTexts = [
    'node_modules',
    'node:internal',
    'internal/process',
    'anonymous',
    'runMicrotasks',
    'Promise.',
  ];
  // `query` has many overloads; the patch only needs to read and rewrite the SQL in the first argument
  type QueryArgs = [string | { text?: string } | undefined, ...unknown[]];
  const originalQuery = pg.Client.prototype.query as (this: pg.Client, ...args: QueryArgs) => unknown;

  pg.Client.prototype.query = function (this: pg.Client, ...args: QueryArgs) {
    try {
      const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;

      // Skip queries that already carry a comment (added by the Sequelize or
      // Kysely patches further up the call chain).
      if (typeof sql === 'string' && sql.startsWith('/*')) {
        return originalQuery.apply(this, args);
      }

      const o: { stack?: string } = {};
      Error.captureStackTrace(o, pg.Client.prototype.query);
      const lines = o.stack!.split(/\n/g).slice(1);
      const line = lines.find(l => !excludeLineTexts.some(t => l.includes(t)));

      if (line) {
        const methodAndPath = line.replace(/(\s+at (async )?|[^a-z0-9.:/\\\-_ ]|:\d+\)?$)/gi, '');
        if (methodAndPath) {
          const comment = `/* ${methodAndPath} */`;
          if (typeof args[0] === 'string') {
            args[0] = `${comment} ${args[0]}`;
          } else if (args[0] && typeof args[0] === 'object' && typeof args[0].text === 'string') {
            args[0] = { ...args[0], text: `${comment} ${args[0].text}` };
          }
        }
      }
    } catch (e) {
      reportErrorToSentry(e as Error);
    }

    return originalQuery.apply(this, args);
  } as typeof pg.Client.prototype.query;
}

/** Load a dump file into the current database.
 *
 * This operation is very useful for at least two situations: 1) setup
 * scripts to provide a development environment with some data already
 * loaded. 2) tests if the database needs to be reset into a certain
 * state saved in a file.
 *
 * @param {string} name of the file under the `/dumps` directory.
 */
export async function loadDB(name: string) {
  const fullPath = path.join(__dirname, '..', '..', 'test', 'dbdumps', `${name}.pgsql`);
  const { database, username, password, host, port } = getDBConf('database');
  const cmd = format(
    '/usr/bin/pg_restore --no-acl --no-owner --clean --schema=public --if-exists --role=%I --host=%I --port=%s --username=%I -w --dbname=%I %s',
    username,
    host,
    port,
    username,
    database,
    fullPath,
  );
  const pexec = promisify(exec);
  await pexec(cmd, { env: { PGPASSWORD: password } });
}

/** Retrieve configuration parameters of a given database.
 *
 * @param {string} name of the key in the configuration that contains
 *  the database parameters. An error is thrown if there's no section
 *  with such name.
 * @return an object with the keys `database`, `username`, `password`,
 *  `host`, and `port`. The key `port` is the only optional one and
 *  defaults to 5432.
 */
export function getDBConf(name: string) {
  if (!has(config, [name, 'url'])) {
    throw new Error(`Configuration missing key "${name}.url"`);
  }
  let dbConfig = parseDBUrl(get(config, [name, 'url']));
  if (name === 'database') {
    const dbConfigOverride = get(config, [name, 'override'], {});
    dbConfig = { ...dbConfig, ...dbConfigOverride };
  }
  return dbConfig;
}

/** Get a config object from an URL
 *
 * @param {string} url of a database
 */
export function parseDBUrl(url: string) {
  const { database, user, password, host, port, dialect } = pgConnectionString.parse(url);
  return { database, username: user, password, host, port: port || 5432, dialect: dialect || 'postgres' };
}

/** Assemble an URL from database connection options.
 *
 * @param {string} section of the configuration file that will be read
 *  to assemble the URL. The configuration section MUST have the
 *  following fields: `database`, `username`, `password`
 *  `options.host` and optionally `options.port`.
 */
export function getDBUrl(section: string) {
  const { database, username, password, host, port } = getDBConf(section);
  return `postgresql://${username}:${password}@${host}:${port}/${database}`;
}

/** Get an instance of a connected client.
 *
 * @param {string} url of the database to connect to.
 */
export async function getConnectedClient(url: string) {
  const client = new pg.Client(url);
  await client.connect();
  return client;
}

/** Create a database and set its owner.
 *
 * @param {pg.Client} client of the postgres connection.
 * @param {string} database name to be created.
 * @param {string} owner of the database.
 */
export async function createDatabaseQuery(client: pg.Client, database: string, owner: string) {
  const exists = await client.query('SELECT 1 FROM pg_database WHERE datname=$1', [database]);
  if (!exists.rowCount) {
    await client.query(format('CREATE DATABASE %s OWNER %s;', database, owner));
    logger.info(`database ${database} created`);
  } else {
    logger.info('database already exists');
  }
}

/** Create a database and set its owner.
 *
 * @param {pg.Client} client of the postgres connection.
 * @param {string} database name to be destroyed.
 */
export async function dropDatabaseQuery(client: pg.Client, database: string) {
  const exists = await client.query('SELECT 1 FROM pg_database WHERE datname=$1', [database]);
  if (exists.rowCount) {
    await client.query(
      `UPDATE pg_database SET datallowconn = 'false'
       WHERE datname = '${database}';
       ALTER DATABASE ${database} CONNECTION LIMIT 1;`,
    );
    await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = '${database}';`,
    );
    await client.query(format('DROP DATABASE %s;', database));
    logger.info(`database ${database} dropped`);
  } else {
    logger.info('database did not exist');
  }
}

/** Optionally Destroy & Create the application database.
 *
 * This function opens two connections to postgres. One executes
 * functions that need the client to be connected to a maintenance
 * database ({drop,create} database) and another other executes
 * operations in the application database (create extension).
 *
 * @param {boolean} destroy defines if the database should be
 *  destroyed.
 * @return {Array<pg.Client>} both clients connected that must be
 *  closed. The 0th item is the connection to the maintenance database
 *  and the 1st item is the connection to the application database.
 */
export async function recreateDatabase(destroy = true) {
  /* Parameters from the application database */
  const { database, username } = getDBConf('database');

  /* Operations that require connecting to a maintenance database. */
  const client = await getConnectedClient(getDBUrl('maintenancedb'));
  if (destroy) {
    await dropDatabaseQuery(client, database);
  }
  await createDatabaseQuery(client, database, username);

  /* Operations that require connecting to the application
   * database. */
  const clientApp = await getConnectedClient(getDBUrl('database'));
  return [client, clientApp];
}

export const createPostgresListener = () => {
  return createSubscriber({
    connectionString: getDBUrl('database'),
    ...config.database.options.dialectOptions,
  });
};

const TRIGGER_OPERATIONS = ['INSERT', 'UPDATE', 'DELETE'];
const DEFAULT_TRIGGERS_LOCK_TIMEOUT_MS = 5_000;
/** `pg_trigger.tgtype` of `AFTER <operation> ... FOR EACH ROW` (bits from Postgres' `pg_trigger.h`) */
const AFTER_ROW_TRIGGER_TYPES = { INSERT: 1 | 4, DELETE: 1 | 8, UPDATE: 1 | 16 };
/** Function and trigger prefix names are not quoted in the DDL: Postgres would fold uppercase letters */
const UNQUOTED_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

const assertValidTriggersOptions = (
  functionName: string,
  tables: PostgresTriggerTable[],
  operations: string[],
  lockTimeoutMs: number,
) => {
  assert(UNQUOTED_IDENTIFIER.test(functionName), `Invalid trigger function name: ${functionName}`);
  tables.forEach(({ triggerPrefix }) =>
    assert(UNQUOTED_IDENTIFIER.test(triggerPrefix), `Invalid trigger prefix: ${triggerPrefix}`),
  );
  operations.forEach(op => assert(TRIGGER_OPERATIONS.includes(op), `Invalid trigger operation: ${op}`));
  assert(new Set(operations).size === operations.length, 'Duplicate trigger operations');
  // Whole milliseconds: Postgres reads 0 as "wait forever"
  assert(Number.isInteger(lockTimeoutMs) && lockTimeoutMs > 0, 'lockTimeoutMs must be an integer > 0');
};

/**
 * Reads the trigger function and the triggers deployed on `tables` from the catalogs, without locking the tables.
 * `functionSource` is null unless the function is a plain PL/pgSQL trigger function, like the ones we create.
 * A trigger's `signature` is `<table>.<trigger>: <type> <enabled> <function>`, with a suffix when it has a `WHEN`
 * condition, a column list or arguments, which the triggers we create never have.
 */
type DeployedPostgresTriggers = {
  functionExists: boolean;
  functionSource: string | null;
  triggers: { tableName: string; signature: string }[];
};

async function getDeployedPostgresTriggers(
  sequelize: Sequelize,
  functionName: string,
  tables: PostgresTriggerTable[],
  transaction?: Transaction,
): Promise<DeployedPostgresTriggers> {
  const [deployedFunction] = await sequelize.query<{ source: string | null }>(
    `
    SELECT CASE WHEN l.lanname = 'plpgsql' AND p.prorettype = 'trigger'::regtype AND p.proconfig IS NULL
      THEN p.prosrc END AS "source"
    FROM pg_proc p INNER JOIN pg_language l ON l.oid = p.prolang
    WHERE p.proname = :functionName AND p.pronargs = 0 AND pg_function_is_visible(p.oid)
    `,
    { type: QueryTypes.SELECT, replacements: { functionName }, transaction },
  );
  const triggers = await sequelize.query<{ tableName: string; signature: string }>(
    `
    SELECT
      c.relname AS "tableName",
      c.relname || '.' || t.tgname || ': ' || t.tgtype::text || ' ' || t.tgenabled::text || ' ' || p.proname
        || CASE WHEN t.tgqual IS NULL AND t.tgattr::text = '' AND t.tgnargs = 0 THEN '' ELSE ' (customized)' END
        AS "signature"
    FROM pg_trigger t
    INNER JOIN pg_class c ON c.oid = t.tgrelid
    INNER JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE NOT t.tgisinternal AND pg_table_is_visible(c.oid) AND c.relname IN (:tableNames) AND t.tgname IN (:triggerNames)
    `,
    {
      type: QueryTypes.SELECT,
      replacements: {
        tableNames: tables.map(t => t.tableName),
        triggerNames: tables.flatMap(t =>
          TRIGGER_OPERATIONS.map(op => `${t.triggerPrefix}_${op.toLowerCase()}_trigger`),
        ),
      },
      transaction,
    },
  );
  return {
    functionExists: Boolean(deployedFunction),
    functionSource: deployedFunction?.source ?? null,
    triggers,
  };
}

/** The DDL to run, and the tables where it drops a trigger. `null` when the database already matches the code. */
type PostgresTriggersPlan = { sql: string; tablesWithDrops: string[] } | null;

/**
 * Runs the DDL that `getPlan` returns for the deployed state, if any, in one transaction that gives up after
 * `lockTimeoutMs` instead of waiting for its locks: while a DDL statement waits for its lock, every later query on the
 * table (plain SELECTs included) queues behind it.
 *
 * The tables are locked first, in the strongest mode the DDL needs, so that the transaction never upgrades a lock
 * (upgrading would deadlock with an app transaction that reads, then writes the table):
 * - `ACCESS EXCLUSIVE` for tables where the DDL drops a trigger;
 * - `SHARE ROW EXCLUSIVE` otherwise (enough for `CREATE OR REPLACE TRIGGER`, and doesn't block readers).
 * Both modes conflict with themselves and with each other, so concurrent setups/removals (e.g. old and new dynos
 * during a restart) take turns instead of deadlocking on the function and the table.
 *
 * The plan is computed again once the tables are locked, as another process may have changed the triggers since the
 * first read. If it now drops a trigger on a table locked in the weaker mode, the transaction is retried with the
 * stronger one.
 *
 * @returns whether DDL was run
 */
async function applyPostgresTriggersPlan(
  sequelize: Sequelize,
  functionName: string,
  tables: PostgresTriggerTable[],
  getPlan: (deployed: DeployedPostgresTriggers) => PostgresTriggersPlan,
  lockTimeoutMs: number,
): Promise<boolean> {
  // Fast path, without any table lock: nothing to do
  const initialPlan = getPlan(await getDeployedPostgresTriggers(sequelize, functionName, tables));
  if (!initialPlan) {
    return false;
  }

  const exclusiveTables = new Set(initialPlan.tablesWithDrops);
  while (true) {
    const result = await sequelize.transaction(async transaction => {
      await sequelize.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`, { transaction });
      const lockTables = tables.map(
        ({ tableName }) =>
          `LOCK TABLE "${tableName}" IN ${exclusiveTables.has(tableName) ? 'ACCESS EXCLUSIVE' : 'SHARE ROW EXCLUSIVE'} MODE;`,
      );
      await sequelize.query(lockTables.join('\n'), { transaction });

      // The triggers can't change anymore: a concurrent change needs the same locks
      const plan = getPlan(await getDeployedPostgresTriggers(sequelize, functionName, tables, transaction));
      if (!plan) {
        return 'unchanged'; // Another process did it
      } else if (plan.tablesWithDrops.some(tableName => !exclusiveTables.has(tableName))) {
        plan.tablesWithDrops.forEach(tableName => exclusiveTables.add(tableName));
        return 'retry'; // Nothing was changed: commits an empty transaction, releasing the locks
      }

      await sequelize.query(plan.sql, { transaction });
      return 'changed';
    });

    if (result !== 'retry') {
      return result === 'changed';
    }
  }
}

/**
 * Setup Postgres triggers for a given table and channel
 * @param {object} sequelize - Sequelize instance
 * @param {string} channelName - Name of the notification channel
 * @param {string} functionName - Name of the trigger function
 * @param {Array<{tableName: string, triggerPrefix: string}>} tables - Array of table configurations
 * @param {object} options - Options for trigger setup
 * @param {boolean} options.insertTriggersUpdate - If true, INSERT triggers will send 'UPDATE' notifications
 * @param {Array<string>} options.operations - Array of operations to create triggers for (INSERT, UPDATE, DELETE)
 * @param {number} options.lockTimeoutMs - Gives up (throws) if the tables can't be locked within this delay
 * @return {Promise<boolean>} Whether the triggers changed. No DDL is run when they already match.
 */
export async function setupPostgresTriggers(
  sequelize: Sequelize,
  channelName: string,
  functionName: string,
  tables: PostgresTriggerTable[],
  {
    insertTriggersUpdate = true,
    operations = TRIGGER_OPERATIONS,
    lockTimeoutMs = DEFAULT_TRIGGERS_LOCK_TIMEOUT_MS,
  }: { insertTriggersUpdate?: boolean; operations?: string[]; lockTimeoutMs?: number } = {},
): Promise<boolean> {
  const normalizedOperations = operations.map(op => op.toUpperCase());
  assertValidTriggersOptions(functionName, tables, normalizedOperations, lockTimeoutMs);
  const functionBody = `
    DECLARE
        notification JSON;
    BEGIN
        -- Determine the type of operation
        IF (TG_OP = 'INSERT') THEN
          notification = json_build_object('type', '${insertTriggersUpdate ? 'UPDATE' : 'INSERT'}',  'table', TG_TABLE_NAME, 'payload', json_build_object('id', NEW.id));
        ELSIF (TG_OP = 'UPDATE') THEN
          IF (OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL) THEN
            notification = json_build_object('type', 'DELETE', 'table', TG_TABLE_NAME, 'payload', json_build_object('id', NEW.id));
          ELSIF (OLD."deletedAt" IS NOT NULL AND NEW."deletedAt" IS NOT NULL) THEN
            RETURN NULL; -- Do not notify on updates of deleted rows
          ELSE
            notification = json_build_object('type', 'UPDATE', 'table', TG_TABLE_NAME, 'payload', json_build_object('id', NEW.id));
          END IF;
        ELSIF (TG_OP = 'DELETE') THEN
          notification = json_build_object('type', 'DELETE', 'table', TG_TABLE_NAME, 'payload', json_build_object('id', OLD.id));
        END IF;

        -- Publish the notification to the channel
        PERFORM pg_notify('${channelName}', notification::text);

        RETURN NULL;
    END;
    `;
  const triggerFunction = `
    -- Create a trigger function to send notifications on table changes
    CREATE OR REPLACE FUNCTION ${functionName}()
    RETURNS TRIGGER AS $$${functionBody}$$ LANGUAGE plpgsql;
  `;

  const triggers = tables
    .map(
      ({ tableName, triggerPrefix }) => `
    -- Create (or drop, when not wanted) the trigger for INSERT operations
    ${normalizedOperations.includes('INSERT') ? `CREATE OR REPLACE TRIGGER ${triggerPrefix}_insert_trigger AFTER INSERT ON "${tableName}" FOR EACH ROW EXECUTE FUNCTION ${functionName}();` : `DROP TRIGGER IF EXISTS ${triggerPrefix}_insert_trigger ON "${tableName}";`}
    -- Create (or drop, when not wanted) the trigger for UPDATE operations
    ${normalizedOperations.includes('UPDATE') ? `CREATE OR REPLACE TRIGGER ${triggerPrefix}_update_trigger AFTER UPDATE ON "${tableName}" FOR EACH ROW EXECUTE FUNCTION ${functionName}();` : `DROP TRIGGER IF EXISTS ${triggerPrefix}_update_trigger ON "${tableName}";`}
    -- Create (or drop, when not wanted) the trigger for DELETE operations
    ${normalizedOperations.includes('DELETE') ? `CREATE OR REPLACE TRIGGER ${triggerPrefix}_delete_trigger AFTER DELETE ON "${tableName}" FOR EACH ROW EXECUTE FUNCTION ${functionName}();` : `DROP TRIGGER IF EXISTS ${triggerPrefix}_delete_trigger ON "${tableName}";`}
    `,
    )
    .join('\n');

  const expectedTriggers = tables
    .flatMap(({ tableName, triggerPrefix }) =>
      normalizedOperations.map(
        op =>
          `${tableName}.${triggerPrefix}_${op.toLowerCase()}_trigger: ${AFTER_ROW_TRIGGER_TYPES[op]} O ${functionName}`,
      ),
    )
    .sort();
  const expectedTriggerNames = new Set(expectedTriggers.map(t => t.split(':')[0]));

  return applyPostgresTriggersPlan(
    sequelize,
    functionName,
    tables,
    deployed => {
      // No DDL when the database already matches the code: that's every call, unless the triggers changed
      const deployedTriggers = deployed.triggers.map(t => t.signature).sort();
      if (deployed.functionSource === functionBody && isEqual(deployedTriggers, expectedTriggers)) {
        return null;
      }
      // Drops happen only for triggers we don't want anymore: `DROP TRIGGER IF EXISTS` on a missing trigger takes no
      // lock, and `CREATE OR REPLACE TRIGGER` replaces a trigger with `SHARE ROW EXCLUSIVE`
      const unwantedTriggers = deployed.triggers.filter(t => !expectedTriggerNames.has(t.signature.split(':')[0]));
      return { sql: triggerFunction + triggers, tablesWithDrops: unwantedTriggers.map(t => t.tableName) };
    },
    lockTimeoutMs,
  );
}

/**
 * Remove Postgres triggers for a given table and function
 * @param {object} sequelize - Sequelize instance
 * @param {string} functionName - Name of the trigger function
 * @param {Array<{tableName: string, triggerPrefix: string}>} tables - Array of table configurations
 * @param {number} options.lockTimeoutMs - Gives up (throws) if the tables can't be locked within this delay
 * @return {Promise<boolean>} Whether anything was removed
 */
export async function removePostgresTriggers(
  sequelize: Sequelize,
  functionName: string,
  tables: PostgresTriggerTable[],
  { lockTimeoutMs = DEFAULT_TRIGGERS_LOCK_TIMEOUT_MS }: { lockTimeoutMs?: number } = {},
): Promise<boolean> {
  assertValidTriggersOptions(functionName, tables, [], lockTimeoutMs);
  const dropTriggers = tables
    .map(
      ({ tableName, triggerPrefix }) => `
    DROP TRIGGER IF EXISTS ${triggerPrefix}_insert_trigger ON "${tableName}";
    DROP TRIGGER IF EXISTS ${triggerPrefix}_update_trigger ON "${tableName}";
    DROP TRIGGER IF EXISTS ${triggerPrefix}_delete_trigger ON "${tableName}";
  `,
    )
    .join('\n');

  const sql = `${dropTriggers}
    DROP FUNCTION IF EXISTS ${functionName}();
  `;

  return applyPostgresTriggersPlan(
    sequelize,
    functionName,
    tables,
    deployed =>
      deployed.functionExists || deployed.triggers.length > 0
        ? { sql, tablesWithDrops: deployed.triggers.map(t => t.tableName) }
        : null,
    lockTimeoutMs,
  );
}
