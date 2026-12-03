import debugLib from 'debug';
import type Express from 'express';
import { compact, concat, keys, pick, set, uniqBy, values } from 'lodash';
import type { Model as SequelizeModel, ModelStatic, Order, WhereOptions } from 'sequelize';
import { DataType, QueryTypes } from 'sequelize';

import type { ModelInstance, ModelNames, Models } from '../../models';
import models, { sequelize } from '../../models';
import { crypto } from '../encryption';
import logger from '../logger';

import { getSanitizers } from './sanitize';
import type { ExportedItem, RecipeItem } from './types';

const debug = debugLib('export');

type Attributues = {
  allowNull?: boolean;
  field?: string;
  fieldName?: string;
  onDelete?: string;
  onUpdate?: string;
  type: DataType;
  references?: {
    model: string;
    key: string;
  };
};

type Model = {
  name: ModelNames;
  tableName: string;
  getAttributes: () => Record<string, Attributues>;
};

export const buildForeignKeyTree = (models: Models) => {
  const tree: Partial<Record<ModelNames, Partial<Record<ModelNames, string[]>>>> = {};
  const modelsArray = Object.values(models) as Model[];

  modelsArray.forEach(model => {
    const { name: modelName } = model;
    const columns = model.getAttributes();

    Object.values(columns).forEach(column => {
      if (column.references) {
        // Every `references.model` points to one of our tables
        const referencedModel = modelsArray.find(model => model.tableName === column.references!.model)!;
        if (tree[referencedModel.name]?.[modelName]) {
          tree[referencedModel.name]![modelName]!.push(column.fieldName!);
        } else {
          set(tree, `${referencedModel.name}.${modelName}`, [column.fieldName]);
        }
      }
    });
  });

  return tree;
};

const sanitizers = getSanitizers();

const serialize = async (model: ModelNames, req: Express.Request, document: SequelizeModel) => {
  const baseValues = { ...document.dataValues, model };
  if (!sanitizers[model]) {
    logger.warn(`No sanitizer found for model ${model}`);
    return baseValues;
  }

  const sanitizedValues = await sanitizers[model](document as ModelInstance<ModelNames>, req);
  if (sanitizedValues === null) {
    return null; // A null return means the record should be skipped
  }

  return { ...baseValues, ...sanitizedValues };
};

const PAGINATION_LIMIT = 10000;

async function* paginate(model: ModelNames, where: WhereOptions, order?: Order, limit?: number) {
  let offset = 0;
  let totalCount;
  const modelStatic = models[model] as ModelStatic<SequelizeModel>;
  if (limit) {
    yield await modelStatic.findAll({ where, order, limit });
  } else {
    do {
      const result = await modelStatic.findAndCountAll({ where, order, limit: PAGINATION_LIMIT, offset });
      totalCount = result.count;
      yield result.rows;
      offset += PAGINATION_LIMIT;
    } while (offset < totalCount);
  }
}

const hashObject = (obj: unknown) => crypto.hash(JSON.stringify(obj));

/** A recipe item with a plain (non-function) `where` clause */
type Query = RecipeItem & { where: WhereOptions };

const isTargetWhere = (q: Query) => {
  const queryValues = values(q.where);
  return queryValues.length === 1 && typeof queryValues[0] !== 'object';
};

/**
 * Reducer that combines multiple queries that target a single EQ property to a single query with an IN clause
 */
const compactQueries = (queries: Query[], maxBatchSize = 500): Query[] => {
  const compactableQueries = queries.reduce((acc, query) => {
    if (isTargetWhere(query)) {
      const key = keys(query.where)[0];
      const value = values(query.where)[0];

      const hasExistingQuery = acc.findLast(
        q =>
          q.model === query.model &&
          key === keys(q.where)[0] &&
          (q.where as Record<string, unknown[]>)[key].length < maxBatchSize,
      );
      if (hasExistingQuery) {
        (hasExistingQuery.where as Record<string, unknown[]>)[key].push(value);
      } else {
        acc.push({ ...query, where: { [key]: [value] } });
      }
      return acc;
    } else {
      return acc.concat(query);
    }
  }, [] as Query[]);

  return compactableQueries;
};

export const traverse = async (
  { model, where, order, dependencies, limit, defaultDependencies = {}, parsed = {}, depth = 1 }: RecipeItem,
  req: Express.Request,
  callback: (ei: ExportedItem) => Promise<unknown>,
): Promise<void> => {
  // A `where` function is only supported for dependencies; the top-level item always has a static where clause
  if (model && where && typeof where !== 'function') {
    debug('traverse', { model, where });
    const hasIdField = (models[model] as unknown as { tableAttributes: Record<string, unknown> })['tableAttributes'].id;
    if (hasIdField) {
      if (!parsed[model]) {
        parsed[model] = new Set();
      }
    }
    let records;
    for await (const pageRecords of paginate(model, where, order, limit)) {
      records = await Promise.all(pageRecords.map(record => serialize(model, req, record)));
      records = records.filter(Boolean);

      for (const record of records) {
        if (!hasIdField) {
          await callback(record);
        } else if (hasIdField && !parsed[model]?.has(record.id)) {
          parsed[model].add(record.id);
          await callback(record);
        }
      }

      // Inject default dependencies for the model
      dependencies = compact(concat(dependencies, defaultDependencies[model]));
      let queries: Query[] = [];
      for (const record of records) {
        for (const dep of dependencies) {
          let where: WhereOptions = {};
          // If the dependency has a custom function
          if (typeof dep.where === 'function') {
            where = dep.where(record);
          }
          // Find dependency which ID from record foreign key
          else if (dep.from && record[dep.from]) {
            where['id'] = record[dep.from];
          }
          // Find dependency which foreign key is equal to the record ID
          else if (dep.on) {
            where[dep.on] = record.id;
          } else {
            continue;
          }
          queries.push({ ...dep, where, defaultDependencies, parsed, depth: depth + 1 });
        }
      }
      // Remove duplicates
      queries = uniqBy(queries, query => hashObject(pick(query, ['model', 'where'])));
      queries = compactQueries(queries);
      // TODO: COMBINE QUERIES FOR THE SAME MODEL
      await Promise.all(queries.map(query => traverse(query, req, callback)));
    }
  }
};

export const getMigrationsHash = async () => {
  const data = await sequelize.query<{ name: string }>('SELECT name FROM "SequelizeMeta" ORDER BY name', {
    type: QueryTypes.SELECT,
  });
  const migrationNames = data.map(d => d.name);
  migrationNames.sort();
  return hashObject(migrationNames);
};
