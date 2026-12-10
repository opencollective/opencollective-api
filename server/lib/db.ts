/** db.js -- Provide utilities to manage postgres databases
 *
 * This library provides features that are out of the scope of our
 * ORM. There are functions for creating databases, loading databases
 * and things that have to be done before the database exists.
 */
import { exec } from 'child_process';
import path from 'path';
import { promisify } from 'util';

import config from 'config';
import { get, has } from 'lodash';
import pg from 'pg';
import pgConnectionString from 'pg-connection-string';
import format from 'pg-format';
import createSubscriber from 'pg-listen';

import logger from './logger';
import { reportErrorToSentry } from './sentry';
import { ifStr, parseToBoolean } from './utils';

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

/**
 * Setup Postgres triggers for a given table and channel
 * @param {object} sequelize - Sequelize instance
 * @param {string} channelName - Name of the notification channel
 * @param {string} functionName - Name of the trigger function
 * @param {Array<{tableName: string, triggerPrefix: string}>} tables - Array of table configurations
 * @param {object} options - Options for trigger setup
 * @param {boolean} options.insertTriggersUpdate - If true, INSERT triggers will send 'UPDATE' notifications
 * @param {Array<string>} options.operations - Array of operations to create triggers for (INSERT, UPDATE, DELETE)
 * @return {Promise<void>}
 */
export async function setupPostgresTriggers(
  sequelize: { query: (sql: string) => Promise<unknown> },
  channelName: string,
  functionName: string,
  tables: PostgresTriggerTable[],
  { insertTriggersUpdate, operations = ['INSERT', 'UPDATE', 'DELETE'] } = {
    insertTriggersUpdate: true,
    operations: ['INSERT', 'UPDATE', 'DELETE'],
  },
) {
  const normalizedOperations = operations.map(op => op.toUpperCase());
  const triggerFunction = `
    -- Create a trigger function to send notifications on table changes
    CREATE OR REPLACE FUNCTION ${functionName}()
    RETURNS TRIGGER AS $$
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
    $$ LANGUAGE plpgsql;
  `;

  const triggers = tables
    .map(
      ({ tableName, triggerPrefix }) => `
    -- Create the trigger for INSERT operations
    ${ifStr(normalizedOperations.includes('INSERT'), `CREATE OR REPLACE TRIGGER ${triggerPrefix}_insert_trigger AFTER INSERT ON "${tableName}" FOR EACH ROW EXECUTE FUNCTION ${functionName}();`)}
    -- Create the trigger for UPDATE operations
    ${ifStr(normalizedOperations.includes('UPDATE'), `CREATE OR REPLACE TRIGGER ${triggerPrefix}_update_trigger AFTER UPDATE ON "${tableName}" FOR EACH ROW EXECUTE FUNCTION ${functionName}();`)}
    -- Create the trigger for DELETE operations
    ${ifStr(normalizedOperations.includes('DELETE'), `CREATE OR REPLACE TRIGGER ${triggerPrefix}_delete_trigger AFTER DELETE ON "${tableName}" FOR EACH ROW EXECUTE FUNCTION ${functionName}();`)}
    `,
    )
    .join('\n');

  await sequelize.query(triggerFunction + triggers);
}

/**
 * Remove Postgres triggers for a given table and function
 * @param {object} sequelize - Sequelize instance
 * @param {string} functionName - Name of the trigger function
 * @param {Array<{tableName: string, triggerPrefix: string}>} tables - Array of table configurations
 */
export async function removePostgresTriggers(
  sequelize: { query: (sql: string) => Promise<unknown> },
  functionName: string,
  tables: PostgresTriggerTable[],
) {
  const dropTriggers = tables
    .map(
      ({ tableName, triggerPrefix }) => `
    DROP TRIGGER IF EXISTS ${triggerPrefix}_insert_trigger ON "${tableName}";
    DROP TRIGGER IF EXISTS ${triggerPrefix}_update_trigger ON "${tableName}";
    DROP TRIGGER IF EXISTS ${triggerPrefix}_delete_trigger ON "${tableName}";
  `,
    )
    .join('\n');

  await sequelize.query(
    `${dropTriggers}
    DROP FUNCTION IF EXISTS ${functionName}();
  `,
  );
}
