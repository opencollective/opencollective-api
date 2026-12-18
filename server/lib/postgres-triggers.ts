/**
 * Postgres triggers that publish row changes with `pg_notify`, kept in sync with their definition in the code.
 *
 * DDL on a table (`CREATE TRIGGER`, `DROP TRIGGER`) needs a strong table lock. While such a statement waits for its
 * lock, every later query on the table, plain `SELECT`s included, queues behind it: one blocked DDL statement stops
 * all traffic on the table (see the 2026-12-18 `ExportRequests` incident). So `syncPostgresTriggers`:
 * - reads the deployed definition from the catalogs first (no table lock) and runs no DDL when it already matches;
 * - otherwise runs only the DDL that is needed, in one transaction with a short `lock_timeout`, so a blocked attempt
 *   gives up quickly instead of freezing the table;
 * - serializes concurrent syncs (overlapping dynos during a restart) with an advisory lock, so they never deadlock.
 */
import { QueryTypes, Transaction } from 'sequelize';

import { POSTGRES_LOCK_NAMESPACES } from '../constants/postgres-locks';

import sequelize from './sequelize';

type PostgresTriggerOperation = 'INSERT' | 'UPDATE' | 'DELETE';

export type PostgresNotifyTriggers = {
  /** Channel that receives the notifications */
  channelName: string;
  /** Trigger function, shared by all the triggers */
  functionName: string;
  /** Triggers are named `${triggerPrefix}_${operation}_trigger` */
  tables: { tableName: string; triggerPrefix: string }[];
  operations: PostgresTriggerOperation[];
  /** If true, INSERT triggers send 'UPDATE' notifications */
  insertTriggersUpdate?: boolean;
};

/**
 * - `unchanged`: the database already matched the code, no DDL was run
 * - `updated`: the function and/or triggers were created, replaced or dropped
 * - `busy`: another process is syncing the same triggers right now, nothing was done (try again later)
 */
export type PostgresTriggersSyncResult = 'unchanged' | 'updated' | 'busy';

const OPERATIONS: PostgresTriggerOperation[] = ['INSERT', 'UPDATE', 'DELETE'];

// `pg_trigger.tgtype` bits, see `TRIGGER_TYPE_*` in Postgres' `pg_trigger.h`
const TRIGGER_TYPE_ROW = 1 << 0;
const TRIGGER_TYPE_OPERATION: Record<PostgresTriggerOperation, number> = {
  INSERT: 1 << 2,
  DELETE: 1 << 3,
  UPDATE: 1 << 4,
};

type TriggerDefinition = { name: string; tableName: string; operation: PostgresTriggerOperation; type: number };
type DeployedTrigger = { name: string; tableName: string; type: number; enabled: string; functionName: string };
type DeployedState = { functionSource: string | null; triggers: DeployedTrigger[] };
type SyncPlan = {
  replaceFunction: boolean;
  dropFunction: boolean;
  dropTriggers: { name: string; tableName: string }[];
  createTriggers: TriggerDefinition[];
};

const getTriggerName = (triggerPrefix: string, operation: PostgresTriggerOperation) =>
  `${triggerPrefix}_${operation.toLowerCase()}_trigger`;

/** The body of the trigger function, exactly as Postgres stores it in `pg_proc.prosrc` */
export const getTriggerFunctionSource = ({ channelName, insertTriggersUpdate }: PostgresNotifyTriggers): string => `
DECLARE
    notification JSON;
BEGIN
    IF (TG_OP = 'INSERT') THEN
      notification = json_build_object('type', '${insertTriggersUpdate ? 'UPDATE' : 'INSERT'}', 'table', TG_TABLE_NAME, 'payload', json_build_object('id', NEW.id));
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

    PERFORM pg_notify('${channelName}', notification::text);

    RETURN NULL;
END;
`;

const getTriggerDefinitions = ({ tables, operations }: PostgresNotifyTriggers): TriggerDefinition[] =>
  tables.flatMap(({ tableName, triggerPrefix }) =>
    operations.map(operation => ({
      name: getTriggerName(triggerPrefix, operation),
      tableName,
      operation,
      type: TRIGGER_TYPE_ROW | TRIGGER_TYPE_OPERATION[operation], // AFTER <operation> FOR EACH ROW
    })),
  );

/** Reads the deployed function and triggers from the catalogs: takes no lock on the tables. */
const readDeployedState = async (spec: PostgresNotifyTriggers, transaction?: Transaction): Promise<DeployedState> => {
  const [deployedFunction] = await sequelize.query<{ source: string }>(
    `SELECT prosrc AS source FROM pg_proc WHERE proname = :functionName AND pronargs = 0 AND pg_function_is_visible(oid)`,
    { type: QueryTypes.SELECT, replacements: { functionName: spec.functionName }, transaction },
  );

  // Every trigger that could have been created for these tables (any operation, so that triggers of an operation
  // that was removed from `spec.operations` get dropped), plus anything else that calls the function
  const managedTriggerNames = spec.tables.flatMap(({ triggerPrefix }) =>
    OPERATIONS.map(operation => getTriggerName(triggerPrefix, operation)),
  );
  const triggers = await sequelize.query<DeployedTrigger>(
    `
    SELECT t.tgname AS "name", c.relname AS "tableName", t.tgtype AS "type", t.tgenabled AS "enabled", p.proname AS "functionName"
    FROM pg_trigger t
    INNER JOIN pg_class c ON c.oid = t.tgrelid
    INNER JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE NOT t.tgisinternal
    AND pg_table_is_visible(c.oid)
    AND c.relname IN (:tableNames)
    AND (t.tgname IN (:managedTriggerNames) OR p.proname = :functionName)
    `,
    {
      type: QueryTypes.SELECT,
      replacements: {
        tableNames: spec.tables.map(t => t.tableName),
        managedTriggerNames,
        functionName: spec.functionName,
      },
      transaction,
    },
  );

  return { functionSource: deployedFunction?.source ?? null, triggers };
};

const planSync = (spec: PostgresNotifyTriggers, enabled: boolean, deployed: DeployedState): SyncPlan => {
  if (!enabled) {
    return {
      replaceFunction: false,
      dropFunction: deployed.functionSource !== null,
      dropTriggers: deployed.triggers.map(({ name, tableName }) => ({ name, tableName })),
      createTriggers: [],
    };
  }

  const wanted = getTriggerDefinitions(spec);
  const isWanted = (trigger: DeployedTrigger) =>
    wanted.some(w => w.name === trigger.name && w.tableName === trigger.tableName);
  const isUpToDate = (definition: TriggerDefinition) =>
    deployed.triggers.some(
      trigger =>
        trigger.name === definition.name &&
        trigger.tableName === definition.tableName &&
        trigger.type === definition.type &&
        trigger.enabled === 'O' && // Enabled ("origin" mode). `ALTER TABLE ... DISABLE TRIGGER` is overwritten here.
        trigger.functionName === spec.functionName,
    );

  const createTriggers = wanted.filter(definition => !isUpToDate(definition));
  return {
    replaceFunction: deployed.functionSource !== getTriggerFunctionSource(spec),
    dropFunction: false,
    dropTriggers: [
      // Triggers we don't want anymore
      ...deployed.triggers.filter(trigger => !isWanted(trigger)),
      // Outdated triggers, dropped then re-created
      ...createTriggers.filter(definition =>
        deployed.triggers.some(t => t.name === definition.name && t.tableName === definition.tableName),
      ),
    ].map(({ name, tableName }) => ({ name, tableName })),
    createTriggers,
  };
};

const isPlanEmpty = (plan: SyncPlan) =>
  !plan.replaceFunction && !plan.dropFunction && plan.dropTriggers.length === 0 && plan.createTriggers.length === 0;

const getPlanStatements = (spec: PostgresNotifyTriggers, plan: SyncPlan): string[] => [
  // The function first: replacing it takes no table lock, and the triggers need it
  ...(plan.replaceFunction
    ? [
        `CREATE OR REPLACE FUNCTION ${spec.functionName}() RETURNS TRIGGER LANGUAGE plpgsql AS $function$${getTriggerFunctionSource(spec)}$function$`,
      ]
    : []),
  ...plan.dropTriggers.map(({ name, tableName }) => `DROP TRIGGER IF EXISTS ${name} ON "${tableName}"`),
  ...plan.createTriggers.map(
    ({ name, tableName, operation }) =>
      `CREATE TRIGGER ${name} AFTER ${operation} ON "${tableName}" FOR EACH ROW EXECUTE FUNCTION ${spec.functionName}()`,
  ),
  ...(plan.dropFunction ? [`DROP FUNCTION IF EXISTS ${spec.functionName}()`] : []),
];

/**
 * Makes the database match `spec`: creates, replaces or drops the trigger function and triggers as needed. With
 * `enabled: false`, removes them instead.
 *
 * Throws if a lock can't be acquired within `lockTimeoutMs` (Postgres error `55P03`): the table was busy, nothing
 * changed, try again later.
 */
export async function syncPostgresTriggers(
  spec: PostgresNotifyTriggers,
  { enabled = true, lockTimeoutMs = 5_000 }: { enabled?: boolean; lockTimeoutMs?: number } = {},
): Promise<PostgresTriggersSyncResult> {
  // Fast path, without any table lock: nothing to do
  if (isPlanEmpty(planSync(spec, enabled, await readDeployedState(spec)))) {
    return 'unchanged';
  }

  return sequelize.transaction(async transaction => {
    // A blocked DDL statement makes every later query on the table wait: give up quickly instead
    await sequelize.query(
      `SELECT set_config('lock_timeout', :lockTimeout, true), set_config('statement_timeout', :statementTimeout, true)`,
      {
        replacements: { lockTimeout: `${lockTimeoutMs}ms`, statementTimeout: `${lockTimeoutMs * 2}ms` },
        transaction,
      },
    );

    // Overlapping processes (e.g. old and new dynos during a restart) would otherwise deadlock on the function and
    // table locks. The loser skips: the winner does the work.
    const [{ acquired }] = await sequelize.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_xact_lock(:namespace, hashtext(:functionName)) AS "acquired"`,
      {
        type: QueryTypes.SELECT,
        replacements: { namespace: POSTGRES_LOCK_NAMESPACES.POSTGRES_TRIGGERS_SYNC, functionName: spec.functionName },
        transaction,
      },
    );
    if (!acquired) {
      return 'busy';
    }

    // Plan again under the lock: another process may have synced in the meantime
    const plan = planSync(spec, enabled, await readDeployedState(spec, transaction));
    if (isPlanEmpty(plan)) {
      return 'unchanged';
    }

    for (const statement of getPlanStatements(spec, plan)) {
      await sequelize.query(statement, { transaction });
    }

    return 'updated';
  });
}
