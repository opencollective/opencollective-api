import config from 'config';
import debugLib from 'debug';
import {
  type Compilable,
  Kysely,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryId,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from 'kysely';
import { KyselySequelizeDialect } from 'kysely-sequelize';
import type { Model, ModelStatic } from 'sequelize';

import type { Database } from '../types/kysely-tables';
import { ViewsDatabase } from '../types/kysely-views';

import { reportErrorToSentry } from './sentry';
import sequelize from './sequelize';
import { parseToBoolean } from './utils';

const debug = debugLib('kysely');

function rowToModel<T extends Model>(row: object, ModelClass: ModelStatic<T>): T {
  const rawAttrs = ModelClass.rawAttributes;
  const attrs: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    if (Object.prototype.hasOwnProperty.call(rawAttrs, key)) {
      attrs[key] = (row as Record<string, unknown>)[key];
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- building from plain Kysely row
  return ModelClass.build(attrs as any, { isNewRecord: false, raw: true }) as T;
}

/**
 * Returns a function that turns Kysely query rows into Sequelize model instances.
 * Use with .execute(): `.execute().then(kyselyToSequelizeModels(models.Collective))`
 *
 * Accepts a single row or an array of rows; returns a single instance or an array.
 * Instances are not persisted.
 */
export function kyselyToSequelizeModels<T extends Model>(ModelClass: ModelStatic<T>) {
  return function <R extends object[] | object>(rows: R): R extends unknown[] ? T[] : T {
    if (Array.isArray(rows)) {
      return rows.map(row => rowToModel(row, ModelClass)) as R extends unknown[] ? T[] : T;
    }
    return rowToModel(rows, ModelClass) as R extends unknown[] ? T[] : T;
  };
}

/**
 * Returns the SQL of a Kysely query with its parameters inlined, to embed it in a Sequelize query, e.g. with
 * `sequelize.literal`. Throws rather than return SQL that could read differently from the parameterized query:
 * - The `$N` sequences of the compiled SQL must be `$1` to `$n` in order, for `n` parameters. Kysely emits exactly
 *   that, so anything else is text of the query itself (`sql.lit`, `sql.raw`), which must not be replaced.
 * - A placeholder must not directly follow a letter, digit, `_`, `$`, `&` or quote, as the value would merge with
 *   that token: `E$1` would become an escape string (`E'…'`), where a backslash escapes the closing quote.
 * - Parameters must be strings (escaped by Sequelize) or finite numbers. Negative numbers are put in parentheses:
 *   `3-$1` would otherwise become `3--2`, where `--` starts a comment.
 *
 * Errors do not include the parameters, which can be user input.
 */
export function compileToInlineSQL(query: Compilable): string {
  const { sql, parameters } = query.compile();
  const placeholders = Array.from(sql.matchAll(/\$(\d+)/g));
  const isExpected = (placeholder: RegExpExecArray, index: number) =>
    placeholder[1] === String(index + 1) && !/[\w$&']/.test(sql.charAt(placeholder.index - 1));
  if (placeholders.length !== parameters.length || !placeholders.every(isExpected)) {
    throw new Error('compileToInlineSQL: the placeholders of the query do not match its parameters');
  }

  // Single pass with a function: `$1`-like text in a value is not replaced again
  return sql.replace(/\$(\d+)/g, (_, position) => {
    const value = parameters[Number(position) - 1];
    if (typeof value === 'string') {
      return sequelize.escape(value);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      return value < 0 ? `(${value})` : `${value}`;
    } else {
      throw new Error(`compileToInlineSQL: only strings and finite numbers can be inlined (parameter $${position})`);
    }
  });
}

export type DatabaseWithViews = Database & ViewsDatabase;

let kyselyInstance: Kysely<DatabaseWithViews> | null = null;

/**
 * Shared mailbox between QueryOriginPlugin and QueryOriginCompiler.
 * Both methods receive the same QueryId object reference per execute() call —
 * transformQuery writes, compileQuery reads, both synchronously within compile().
 * WeakMap handles GC automatically when the QueryId is released.
 */
const queryOriginMap = new WeakMap<QueryId, string>();

export function getKysely(): Kysely<DatabaseWithViews> {
  if (!kyselyInstance) {
    const logQueryOrigin = parseToBoolean(config.database?.logQueryOrigin);
    kyselyInstance = new Kysely<DatabaseWithViews>({
      dialect: new KyselySequelizeDialect({
        sequelize,
        kyselySubDialect: {
          createAdapter: () => new PostgresAdapter(),
          createIntrospector: db => new PostgresIntrospector(db),
          createQueryCompiler: () => (logQueryOrigin ? new QueryOriginCompiler() : new PostgresQueryCompiler()),
        },
      }),
      plugins: logQueryOrigin ? [new QueryOriginPlugin()] : [],
      log: debug.enabled
        ? e => {
            if (e.level === 'query') {
              debug('Kysely query: %s\n\nParameters: %o', e.query.sql, e.query.parameters);
            } else {
              debug('Kysely error on query: %s\n\nParameters: %o', e.query.sql, e.query.parameters);
            }
          }
        : undefined,
    });
  }
  return kyselyInstance;
}

/**
 * Captures the call-site stack frame synchronously in transformQuery (which
 * runs before the first `await` in execute()) and stores it in queryOriginMap.
 * QueryOriginCompiler reads it in compileQuery — also synchronous, within the
 * same compile() call — and prepends it to the SQL string, so the comment
 * appears before WITH clauses and SELECT alike.
 */
class QueryOriginPlugin implements KyselyPlugin {
  private static readonly excludeLineTexts = [
    'node_modules',
    'node:internal',
    'internal/process',
    ' anonymous ',
    'runMicrotasks',
    'Promise.',
  ];

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    try {
      const o: { stack?: string } = {};
      Error.captureStackTrace(o, this.transformQuery);
      const lines = (o.stack ?? '').split(/\n/g).slice(1);
      const line = lines.find(l => !QueryOriginPlugin.excludeLineTexts.some(t => l.includes(t)));
      if (!line) {
        return args.node;
      }

      const methodAndPath = line.replace(/(\s+at (async )?|[^a-z0-9.:/\\\-_ ]|:\d+\)?$)/gi, '');
      if (methodAndPath) {
        queryOriginMap.set(args.queryId, `/* Kysely: ${methodAndPath} */`);
      }
    } catch (e) {
      reportErrorToSentry(e as Error);
    }

    return args.node;
  }

  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }
}

/**
 * Reads the comment stored by QueryOriginPlugin and prepends it to the
 * compiled SQL before it is sent to the driver.
 */
class QueryOriginCompiler extends PostgresQueryCompiler {
  override compileQuery(node: RootOperationNode, queryId: QueryId): ReturnType<PostgresQueryCompiler['compileQuery']> {
    const compiled = super.compileQuery(node, queryId);
    const comment = queryOriginMap.get(queryId);
    return comment ? { ...compiled, sql: `${comment} ${compiled.sql}` } : compiled;
  }
}
