/**
 * Functions related to search
 */

import assert from 'assert';

import config from 'config';
import type { Request } from 'express';
import express from 'express';
import { Expression, RawBuilder, SelectQueryBuilder, sql, SqlBool } from 'kysely';
import slugify from 'limax';
import { isEmpty, isNil, isUndefined, once, toString, words } from 'lodash';
import { QueryTypes } from 'sequelize';
import isEmail from 'validator/lib/isEmail';

import { CollectiveType, PLACEHOLDER_USER_NAME } from '../constants/collectives';
import { MemberRolesForPrivateAccounts } from '../constants/roles';
import { isRemoteUserRoot } from '../graphql/common/scope-check';
import { BadRequest, RateLimitExceeded } from '../graphql/errors';
import { ORDER_BY_PSEUDO_FIELDS } from '../graphql/v2/enum/OrderByFieldType';
import { getValueInCentsFromAmountInput } from '../graphql/v2/input/AmountInput';
import { AmountRangeInputType, makeConsolidatedBalanceSubquery } from '../graphql/v2/input/AmountRangeInput';
import models, { Collective, Op, sequelize, User } from '../models';

import {
  EntityShortIdPrefix,
  getEntityShortIdPrefix,
  isAnyEntityPublicId,
  isEntityPublicId,
} from './permalink/entity-map';
import { floatAmountToCents } from './currency';
import { DatabaseWithViews, getKysely } from './kysely';
import { canSeePrivateAccount } from './private-accounts';
import RateLimit, { ONE_HOUR_IN_SECONDS } from './rate-limit';
import { removeDiacritics } from './string-utils';

// Returned when there's no result for a search
const EMPTY_SEARCH_RESULT = [[], 0] as const;

// In USD: accounts of different hosts hold different currencies (1,000,000 JPY is not more than $500,000)
const CONSOLIDATED_BALANCE_SUBQUERY = makeConsolidatedBalanceSubquery('c', { inUsd: true });

/**
 * `consolidatedBalance` bounds, converted to USD from their own currency (USD when not set).
 *
 * Converted amounts are doubles: a sum of converted balances and a converted bound that should be
 * equal can differ in the last bits (0.1 + 0.1 + ... is not 6 x 0.1). Each bound is widened by a
 * relative 1e-12, plus 1e-9 cent for a bound of 0: far above that noise, far below the smallest
 * difference between two amounts (1 cent of any currency, even at 1e9 cents).
 */
const getConsolidatedBalanceCondition = (range: AmountRangeInputType) => {
  const bounds = [
    ['>=', '-', 'consolidatedBalanceGte', range.gte],
    ['<=', '+', 'consolidatedBalanceLte', range.lte],
  ] as const;
  const conditions = [];
  const replacements: Record<string, unknown> = {};
  for (const [operator, widen, key, amount] of bounds) {
    if (amount) {
      const bound = `(:${key} * fx_rate(:${key}Currency, 'USD'))`;
      conditions.push(
        `AND ${CONSOLIDATED_BALANCE_SUBQUERY} ${operator} ${bound} ${widen} (ABS(${bound}) * 1e-12 + 1e-9)`,
      );
      replacements[key] = getValueInCentsFromAmountInput(amount);
      replacements[`${key}Currency`] = amount.currency || 'USD';
    }
  }
  return { sql: conditions.join(' '), replacements };
};

/**
 * Returns SQL conditions to filter collectives based on private account visibility rules.
 * Mirrors the logic in `canSeePrivateAccount` (server/graphql/loaders/collective.ts).
 */
const buildPrivateAccountSearchVisibilitySQL = async (
  req?: Request,
): Promise<{ sql: string; privilegedCollectiveIds?: number[] }> => {
  const remoteUser = req?.remoteUser;
  if (!remoteUser) {
    return { sql: 'AND c."isPrivate" IS FALSE ' };
  }

  if (isRemoteUserRoot(req)) {
    return { sql: '' };
  }

  await remoteUser.populateRoles();
  const privilegedCollectiveIds = Array.from(remoteUser.getCollectiveIdsForRoles(MemberRolesForPrivateAccounts));

  if (privilegedCollectiveIds.length === 0) {
    return { sql: 'AND c."isPrivate" IS FALSE ' };
  }

  return {
    sql: `
    AND (
      c."isPrivate" IS FALSE
      -- User is admin of private collective
      OR c.id IN (:privilegedCollectiveIds)
      -- User is fiscal-host admin of private collective
      OR c."HostCollectiveId" IN (:privilegedCollectiveIds)
      -- User is admin of private collective who owns this event/project
      OR c."ParentCollectiveId" IN (:privilegedCollectiveIds)
      -- User is admin of private collective hosted by this organization
      OR (
        c."type" = '${CollectiveType.ORGANIZATION}'
        AND c."hasHosting" IS TRUE
        AND EXISTS (
          SELECT 1 FROM "Collectives" hosted
          WHERE hosted."HostCollectiveId" = c.id
          AND hosted."deletedAt" IS NULL
          AND hosted."approvedAt" IS NOT NULL
          AND hosted.id IN (:privilegedCollectiveIds)
        )
      )
    ) `,
    privilegedCollectiveIds,
  };
};

/**
 * Search users by email address. `user` must be set because this endpoint is rate
 * limited to prevent abuse.
 *
 * @param {String} email - a valid email address
 * @param {Object} user - the user triggering the search
 */
export const searchCollectivesByEmail = async (
  email: string,
  user: User,
  offset = 0,
  limit = 10,
): Promise<readonly [readonly Collective[], number]> => {
  if (!email || !user) {
    return EMPTY_SEARCH_RESULT;
  }

  // Put some rate limiting to users can't use this endpoint to bruteforce emails
  const rateLimit = new RateLimit(
    `user_email_search_${user.id}`,
    config.limits.search.email.perHourPerUser,
    ONE_HOUR_IN_SECONDS,
  );

  if (!(await rateLimit.registerCall())) {
    throw new RateLimitExceeded();
  }

  const replacements = { offset, limit, email: email.toLowerCase().trim() };
  const fromAndWhere = `
    FROM "Collectives" c
    INNER JOIN "Users" u ON u."CollectiveId" = c.id
    WHERE c."isIncognito" = FALSE
    AND c."isPrivate" IS FALSE
    AND c.type = 'USER'
    AND u.email = :email
    AND c."deletedAt" IS NULL
    AND u."deletedAt" IS NULL
  `;

  const [collectives, countRows] = await Promise.all([
    sequelize.query(
      `
    SELECT c.*
    ${fromAndWhere}
    OFFSET :offset
    LIMIT :limit
    `,
      {
        model: models.Collective,
        mapToModel: true,
        replacements,
      },
    ),
    sequelize.query<{ total: number }>(`SELECT COUNT(*)::int AS total ${fromAndWhere}`, {
      type: QueryTypes.SELECT,
      replacements,
      plain: true,
    }),
  ]);

  return [collectives, countRows!.total]; // `COUNT(*)` always returns a row
};

/**
 * Trim leading/trailing spaces and remove multiple spaces from the string
 */
function trimSearchTerm(term: string): string;
function trimSearchTerm(term: string | null | undefined): string | undefined;
function trimSearchTerm(term: string | null | undefined): string | undefined {
  return term?.trim().replace(/\s+/g, ' ');
}

/**
 * Removes leading zeros from the decimal text of an integer search term. JSONB `dataFields` are
 * compared as text, so a user searching `007` must still match a stored value of `7`. Zero-like
 * terms keep a single `0` instead of collapsing to an empty string.
 */
export const canonicalizeIntegerSearchText = (text: string): string => {
  return text.replace(/^0+(?=\d)/, '');
};

/**
 * Sanitize a search string to be used in a SQL query
 *
 * Examples: "   crème     brulée => "creme brulee"
 *
 */
const sanitizeSearchTermForTSQuery = (term: string) => {
  return removeDiacritics(term)
    .replace(/[^\p{L}\p{M}\p{N}\-/_. ]/gu, '')
    .trim();
};

/**
 * Removes special ILIKE characters like `%
 */
export const sanitizeSearchTermForILike = (term: string) => {
  return term.replace(/(_|%|\\)/g, '\\$1');
};

// Bounds of the Postgres `integer` type, used by our ID and amount columns.
const PG_INTEGER_MIN = -2147483648;
const PG_INTEGER_MAX = 2147483647;

/**
 * Whether a parsed search number can be compared with an `integer` column. Postgres rejects
 * out-of-range values ("value ... is out of range for type integer"), and digit strings longer
 * than ~309 chars parse to `Infinity`, which Sequelize inlines as an (unknown) column name.
 * Values outside this range can't match any row, so the condition must be skipped instead.
 */
export const isPostgresInteger = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= PG_INTEGER_MIN && (value as number) <= PG_INTEGER_MAX;

// PostgreSQL's tsquery has a fixed internal stack size. Long search terms with many
// tokens can exceed it and throw "tsquery stack too small". Cap the term to a safe length.
export const MAX_SEARCH_TERM_LENGTH = 150;

export const getSearchTermSQLConditions = (term: string, collectiveTable?: string, isRoot = false) => {
  let tsQueryFunc, tsQueryArg;
  let sqlConditions = '';
  let sanitizedTerm = '';
  let sanitizedTermNoWhitespaces = '';
  let sanitizedTermForILike = '';
  let sanitizedTermNoWhitespacesForILike = '';
  const trimmedTerm = trimSearchTerm(term)?.slice(0, MAX_SEARCH_TERM_LENGTH);
  const getField = (field: string) => (collectiveTable ? `${collectiveTable}."${field}"` : `"${field}"`);
  if (trimmedTerm?.length > 0) {
    // Cleanup term
    const splitTerm = trimmedTerm.split(' ');
    if (term[0] === '@' && splitTerm.length === 1) {
      // When the search starts with a `@`, we search by slug only
      sanitizedTerm = sanitizeSearchTermForILike(removeDiacritics(trimmedTerm).replace(/^@+/, ''));
      sanitizedTermForILike = sanitizedTerm;
      sqlConditions = `AND ${getField('slug')} ILIKE :sanitizedTerm || '%' `;
    } else if (isRoot && splitTerm.length === 1 && isEmail(trimmedTerm)) {
      sanitizedTerm = trimmedTerm.toLowerCase();
      sanitizedTermForILike = sanitizeSearchTermForILike(sanitizedTerm);
      sqlConditions = `AND EXISTS (SELECT id FROM "Users" WHERE "deletedAt" IS NULL AND email = :sanitizedTerm AND "CollectiveId" = ${getField('id')})`;
    } else {
      sanitizedTerm = splitTerm.length === 1 ? sanitizeSearchTermForTSQuery(trimmedTerm) : trimmedTerm;
      sanitizedTermNoWhitespaces = sanitizedTerm.replace(/\s/g, '');
      sanitizedTermForILike = sanitizeSearchTermForILike(sanitizedTerm);
      sanitizedTermNoWhitespacesForILike = sanitizeSearchTermForILike(sanitizedTermNoWhitespaces);
      // Only search for existing term
      if (sanitizedTerm) {
        if (splitTerm.length === 1) {
          // `||` on text is immutable, so Postgres folds `to_tsquery(...)` into a constant when planning.
          // `concat()` is only stable: the tsquery was parsed again for every matched row, and for a stop
          // word (`a`, `s`...) each parse sent a NOTICE to the client, one per matched row.
          tsQueryFunc = 'to_tsquery';
          tsQueryArg = `(:sanitizedTerm::text || ':*')`;
          sqlConditions = `AND ${getField('searchTsVector')} @@ to_tsquery('simple', ${tsQueryArg})`;
        } else {
          // Search terms with more than word (seperated by spaces) should be searched for
          // both with and without the spaces.
          // Eg. The collective named BossaNova should be able to be found by searching
          // either "BossaNova" OR "Bossa Nova"
          tsQueryFunc = 'websearch_to_tsquery';
          tsQueryArg = ':sanitizedTerm';
          sqlConditions = `
          AND (${getField('searchTsVector')} @@ websearch_to_tsquery('english', :sanitizedTerm)
          OR ${getField('searchTsVector')} @@ websearch_to_tsquery('simple', :sanitizedTerm)
          OR ${getField('searchTsVector')} @@ websearch_to_tsquery('english', :sanitizedTermNoWhitespaces)
          OR ${getField('searchTsVector')} @@ websearch_to_tsquery('simple', :sanitizedTermNoWhitespaces))`;
        }
      }
    }
  }

  return {
    sqlConditions,
    tsQueryArg,
    tsQueryFunc,
    sanitizedTerm,
    sanitizedTermNoWhitespaces,
    sanitizedTermForILike,
    sanitizedTermNoWhitespacesForILike,
  };
};

const getSortSubQuery = (
  searchTermConditions: ReturnType<typeof getSearchTermSQLConditions>,
  orderBy: { field?: string | ORDER_BY_PSEUDO_FIELDS; direction?: string } | null = null,
) => {
  const sortSubQueries = {
    [ORDER_BY_PSEUDO_FIELDS.ACTIVITY]: {
      query: `COALESCE(transaction_stats."count", 0)`,
      requiredJoin: 'transaction_stats',
    },
    [ORDER_BY_PSEUDO_FIELDS.LAST_TRANSACTION_CREATED_AT]: {
      query: `COALESCE(transaction_stats."LatestTransactionCreatedAt", '2015-11-23')`,
      requiredJoin: 'transaction_stats',
    },
    [ORDER_BY_PSEUDO_FIELDS.RANK]: {
      query: `
      CASE
        WHEN c."slug" = :slugifiedTerm THEN 3
        WHEN c."name" ILIKE :sanitizedTermForILike THEN 2
        ELSE
          ${
            // Normalization 33 (1 | 32) scales the rank to [0, 1) so it never outranks exact matches
            searchTermConditions.tsQueryFunc
              ? `ts_rank(c."searchTsVector", ${searchTermConditions.tsQueryFunc}('english', ${searchTermConditions.tsQueryArg}), 33)`
              : '0'
          }
      END`,
    },
    [ORDER_BY_PSEUDO_FIELDS.CREATED_AT]: {
      query: `c."createdAt"`,
    },
    [ORDER_BY_PSEUDO_FIELDS.HOSTED_COLLECTIVES_COUNT]: {
      query: `
        SELECT COUNT(1) FROM "Collectives" hosted
        WHERE hosted."HostCollectiveId" = c.id
        AND hosted."deletedAt" IS NULL
        AND hosted."isActive" = TRUE
        AND hosted."type" IN ('COLLECTIVE', 'FUND')
      `,
    },
    [ORDER_BY_PSEUDO_FIELDS.HOST_RANK]: {
      query: `
        SELECT
          ARRAY [
            -- is host trusted or first party
            (
              CASE
                WHEN ((c.data#>'{isFirstPartyHost}')::boolean) THEN 3
                WHEN ((c.data#>'{isTrustedHost}')::boolean) THEN 2
                WHEN ((c.data#>'{isVerified}')::boolean) THEN 1
                ELSE 0
              END
            ),

            -- hosted collective count
            (SELECT COUNT(1) FROM "Collectives" hosted
            WHERE hosted."HostCollectiveId" = c.id
            AND hosted."deletedAt" IS NULL
            AND hosted."isActive" = TRUE
            AND hosted."type" IN ('COLLECTIVE', 'FUND'))
          ]`,
    },
    [ORDER_BY_PSEUDO_FIELDS.MONEY_MANAGED]: {
      query: `
        COALESCE((SELECT SUM(balance) FROM "CollectiveBalanceCheckpoint" WHERE "HostCollectiveId" = c.id AND "hostCurrency" = c."currency" GROUP BY "HostCollectiveId", "hostCurrency"), 0)
        * fx_rate(c."currency", 'USD')
      `,
    },
    [ORDER_BY_PSEUDO_FIELDS.BALANCE]: {
      query: CONSOLIDATED_BALANCE_SUBQUERY,
    },
  } as const;

  let sortQueryType = orderBy?.field || 'RANK';
  if (!searchTermConditions.sanitizedTerm && sortQueryType === 'RANK') {
    sortQueryType = 'CREATED_AT'; // We can't sort by rank if there's no search term, fallback on createdAt
  }

  if (!(sortQueryType in sortSubQueries)) {
    throw new BadRequest(`Sort field ${sortQueryType} is not supported for this query`);
  } else {
    return {
      type: sortQueryType,
      query: sortSubQueries[sortQueryType as keyof typeof sortSubQueries].query,
      requiredJoin: (sortSubQueries[sortQueryType as keyof typeof sortSubQueries] as { requiredJoin?: string })
        .requiredJoin,
    };
  }
};

export type SearchCollectivesInDBOptions = {
  countries?: string[];
  currency?: string;
  hasCustomContributionsEnabled?: boolean;
  hostCollectiveIds?: number[];
  vendorVisibleToAccountIds?: number[];
  includeArchived?: boolean;
  includeVendorsForHostId?: number;
  includeAllVendors?: boolean;
  isHost?: boolean;
  onlyActive?: boolean;
  onlyOpenHosts?: boolean;
  orderBy?: { field?: string | ORDER_BY_PSEUDO_FIELDS; direction?: string };
  parentCollectiveIds?: number[];
  skipGuests?: boolean;
  skipRecentAccounts?: boolean;
  tags?: string[];
  tagSearchOperator?: 'AND' | 'OR';
  types?: string[];
  consolidatedBalance?: AmountRangeInputType;
  isRoot?: boolean;
  isPlatformSubscriber?: boolean;
  plan?: string[];
  isVerified?: boolean;
  isFirstPartyHost?: boolean;
  lastTransactionFrom?: Date;
  lastTransactionTo?: Date;
};

type BuildSearchCollectivesQueryResult = {
  pageSql: string;
  countSql: string;
  replacements: Record<string, unknown>;
  sortField: string;
};

/**
 * Builds the page and count SQL for `searchCollectivesInDB` without executing them.
 * Used by the search benchmark script to run EXPLAIN ANALYZE on production-shaped queries.
 */
export const buildSearchCollectivesQuery = async (
  req: express.Request,
  term: string,
  offset = 0,
  limit = 100,
  {
    countries,
    hasCustomContributionsEnabled,
    hostCollectiveIds,
    includeArchived,
    includeVendorsForHostId,
    includeAllVendors,
    vendorVisibleToAccountIds,
    isHost,
    onlyActive,
    orderBy,
    parentCollectiveIds,
    skipGuests = true,
    skipRecentAccounts,
    tags,
    tagSearchOperator,
    types,
    ...args
  }: SearchCollectivesInDBOptions = {},
): Promise<BuildSearchCollectivesQueryResult> => {
  const privateAccountVisibility = await buildPrivateAccountSearchVisibilitySQL(req);
  let dynamicConditions = privateAccountVisibility.sql;
  const countryCodes = countries?.length ? countries : null;
  let searchedTags = [''];

  if (hostCollectiveIds && hostCollectiveIds.length > 0) {
    dynamicConditions += 'AND c."HostCollectiveId" IN (:hostCollectiveIds) ';
    dynamicConditions += 'AND c."approvedAt" IS NOT NULL ';
  }

  if (parentCollectiveIds && parentCollectiveIds.length > 0) {
    dynamicConditions += 'AND c."ParentCollectiveId" IN (:parentCollectiveIds) ';
  }

  if (isHost) {
    dynamicConditions += `AND c."hasMoneyManagement" IS TRUE AND c."type" = 'ORGANIZATION' `;
    if (args.onlyOpenHosts) {
      dynamicConditions += ` AND c."settings" #>> '{apply}' IS NOT NULL AND (c."settings" #>> '{apply}') != 'false'`;
    }
  }

  if (types?.length) {
    dynamicConditions += `AND c."type" IN (:types) `;
  }

  if (onlyActive) {
    dynamicConditions += 'AND c."isActive" = TRUE ';
  }

  if (!includeArchived) {
    dynamicConditions += 'AND c."deactivatedAt" IS NULL ';
  }

  if (includeVendorsForHostId) {
    dynamicConditions +=
      'AND (c."type" != \'VENDOR\' OR (c."type" = \'VENDOR\' AND c."ParentCollectiveId" = :includeVendorsForHostId)) ';
  } else if (!types && !includeAllVendors) {
    dynamicConditions += 'AND c."type" != \'VENDOR\' ';
  }

  if (!isNil(args.isPlatformSubscriber)) {
    dynamicConditions += `AND ${args.isPlatformSubscriber ? '' : 'NOT '}EXISTS (SELECT 1 FROM "PlatformSubscriptions" WHERE "CollectiveId" = c.id AND period @> NOW() AND "deletedAt" IS NULL) `;
  }

  if (!isUndefined(args.plan)) {
    if (args.plan?.includes('LEGACY')) {
      assert(args.plan.length === 1, new BadRequest('If plan includes LEGACY, it must be the only value'));
      dynamicConditions += `AND c."plan" IS NOT NULL `;
    } else {
      dynamicConditions += args.plan === null ? `AND c."plan" IS NULL` : `AND c."plan" IN (:plan) `;
    }
  }

  if (vendorVisibleToAccountIds) {
    dynamicConditions += `
      AND (
        c."type" != \'VENDOR\'
        OR data#>'{canBeUsedWithAccountIds}' IS NULL
        OR data#>'{canBeUsedWithAccountIds}' = '[]'::jsonb
        OR data#>'{canBeUsedWithAccountIds}' = 'null'::jsonb
        OR
          (
            jsonb_typeof(data#>'{canBeUsedWithAccountIds}')='array'
            AND
            EXISTS (
              SELECT v FROM (
                SELECT v::text::int FROM (SELECT jsonb_array_elements(data#>'{canBeUsedWithAccountIds}') as v)
              ) WHERE v IN (:vendorVisibleToAccountIds)
            )
          )
      )
    `;
  }

  if (skipRecentAccounts) {
    dynamicConditions += `AND (COALESCE((c."data"#>>'{spamReport,score}')::float, 0) <= 0.2 OR c."createdAt" < (NOW() - interval '2 day')) `;
  }

  if (skipGuests) {
    dynamicConditions += `AND (c."data" ->> 'isGuest')::boolean IS NOT TRUE `;
  }

  if (args.currency) {
    dynamicConditions += `AND (c."currency" = :currency)`;
  }

  if (typeof hasCustomContributionsEnabled === 'boolean') {
    if (hasCustomContributionsEnabled) {
      dynamicConditions += `AND (c."settings"->>'disableCustomContributions')::boolean IS NOT TRUE `;
    } else {
      dynamicConditions += `AND (c."settings"->>'disableCustomContributions')::boolean IS TRUE `;
    }
  }

  if (countryCodes) {
    dynamicConditions += `AND (c."countryISO" IN (:countryCodes) OR parentCollective."countryISO" IN (:countryCodes)) `;
  }

  if (tags?.length) {
    searchedTags = tags.map(tag => tag.toLowerCase());
    if (tagSearchOperator === 'OR') {
      dynamicConditions += `AND c."tags" && Array[:searchedTags]::varchar[] `;
    } else {
      dynamicConditions += `AND c."tags" @> Array[:searchedTags]::varchar[] `;
    }
  }

  const searchTermConditions = getSearchTermSQLConditions(term, 'c', args.isRoot);
  if (searchTermConditions.sqlConditions) {
    dynamicConditions += searchTermConditions.sqlConditions;
  }

  if (!isNil(args.isVerified) || !isNil(args.isFirstPartyHost)) {
    const verifiedConditions = [];
    if (!isNil(args.isVerified)) {
      verifiedConditions.push(`(c."data" ->> 'isVerified')::boolean IS ${args.isVerified ? 'TRUE' : 'NOT TRUE'}`);
    }
    if (!isNil(args.isFirstPartyHost)) {
      verifiedConditions.push(
        `(c."data" ->> 'isFirstPartyHost')::boolean IS ${args.isFirstPartyHost ? 'TRUE' : 'NOT TRUE'}`,
      );
    }
    if (verifiedConditions.length > 0) {
      dynamicConditions += `AND (${verifiedConditions.join(' OR ')}) `;
    }
  }
  if (args.lastTransactionFrom) {
    dynamicConditions += `AND transaction_stats."LatestTransactionCreatedAt" >= :lastTransactionFrom `;
  }
  if (args.lastTransactionTo) {
    dynamicConditions += `AND transaction_stats."LatestTransactionCreatedAt" <= :lastTransactionTo `;
  }

  // Small optimization: determine if we need to join the transaction stats table
  const sortSubQuery = getSortSubQuery(searchTermConditions, orderBy);
  const needsTransactionStatsJoin =
    sortSubQuery.requiredJoin === 'transaction_stats' || args.lastTransactionFrom || args.lastTransactionTo;

  const sortDirection = orderBy?.direction || 'DESC';
  const fromAndJoins = `
    FROM "Collectives" c
    ${countryCodes ? 'LEFT JOIN "Collectives" parentCollective ON c."ParentCollectiveId" = parentCollective.id' : ''}
    ${needsTransactionStatsJoin ? 'LEFT JOIN "CollectiveTransactionStats" transaction_stats ON transaction_stats."id" = c.id' : ''}`;

  // `hideFromSearch` hides internal accounts (e.g. the per-host platform-tips account) from public
  // search, but their host's admins must still find them, e.g. in the host ledger's account filter.
  const hideFromSearchBypassHostIds = (hostCollectiveIds || []).filter(
    id => args.isRoot || req.remoteUser?.isAdmin(id),
  );
  const hideFromSearchCondition =
    hideFromSearchBypassHostIds.length > 0
      ? `AND ((c."data" ->> 'hideFromSearch')::boolean IS NOT TRUE OR c."HostCollectiveId" IN (:hideFromSearchBypassHostIds))`
      : `AND (c."data" ->> 'hideFromSearch')::boolean IS NOT TRUE`;

  const consolidatedBalanceCondition = isEmpty(args.consolidatedBalance)
    ? { sql: '', replacements: {} }
    : getConsolidatedBalanceCondition(args.consolidatedBalance);
  const whereClause = `
    WHERE c."deletedAt" IS NULL
    ${hideFromSearchCondition}
    AND c.name NOT IN ('incognito', 'anonymous', '${PLACEHOLDER_USER_NAME}')
    AND c."isIncognito" = FALSE ${dynamicConditions}
    ${consolidatedBalanceCondition.sql}`;

  const replacements = {
    ...consolidatedBalanceCondition.replacements,
    types,
    term: term,
    slugifiedTerm: term ? slugify(term) : '',
    sanitizedTerm: searchTermConditions.sanitizedTerm,
    sanitizedTermNoWhitespaces: searchTermConditions.sanitizedTermNoWhitespaces,
    sanitizedTermForILike: searchTermConditions.sanitizedTermForILike,
    searchedTags,
    countryCodes,
    offset,
    limit,
    hostCollectiveIds,
    hideFromSearchBypassHostIds,
    parentCollectiveIds,
    isHost,
    currency: args.currency,
    includeVendorsForHostId,
    plan: args.plan,
    lastTransactionFrom: args.lastTransactionFrom,
    lastTransactionTo: args.lastTransactionTo,
    vendorVisibleToAccountIds,
    privilegedCollectiveIds: privateAccountVisibility.privilegedCollectiveIds,
  };

  return {
    pageSql: `
    SELECT
      c.*,
      (${sortSubQuery.query}) as __sort__
    ${fromAndJoins}
    ${whereClause}
    ORDER BY __sort__ ${sortDirection}, c.id ${sortDirection}
    OFFSET :offset
    LIMIT :limit
    `,
    countSql: `
    SELECT COUNT(*)::int AS total
    ${fromAndJoins}
    ${whereClause}
    `,
    replacements,
    sortField: sortSubQuery.type,
  };
};

/**
 * Search collectives directly in the DB, using a full-text query. The total count is only
 * queried when `getTotal` is called, as many callers (e.g. the collective picker) never read it.
 */
export const searchCollectivesInDBWithLazyTotal = async (
  req: express.Request,
  term: string,
  offset = 0,
  limit = 100,
  options: SearchCollectivesInDBOptions = {},
): Promise<{ collectives: Collective[]; getTotal: () => Promise<number> }> => {
  if (isEntityPublicId(term, EntityShortIdPrefix.Collective)) {
    const collective = await models.Collective.findOne({
      where: { publicId: term },
    });
    if (collective && (!collective.isPrivate || (await canSeePrivateAccount(req, collective)))) {
      return { collectives: [collective], getTotal: async () => 1 };
    }
  }

  const { pageSql, countSql, replacements } = await buildSearchCollectivesQuery(req, term, offset, limit, options);
  const collectives = await sequelize.query(pageSql, { model: models.Collective, mapToModel: true, replacements });
  const getTotal = once(async () => {
    const countRow = await sequelize.query<{ total: number }>(countSql, {
      type: QueryTypes.SELECT,
      replacements,
      plain: true,
    });
    return countRow!.total; // `COUNT(*)` always returns a row
  });

  return { collectives, getTotal };
};

/**
 * Search collectives directly in the DB, using a full-text query.
 */
export const searchCollectivesInDB = async (
  req: express.Request,
  term: string,
  offset = 0,
  limit = 100,
  options: SearchCollectivesInDBOptions = {},
): Promise<[Collective[], number]> => {
  if (isEntityPublicId(term, EntityShortIdPrefix.Collective)) {
    const collective = await models.Collective.findOne({
      where: { publicId: term },
    });
    if (collective && (!collective.isPrivate || (await canSeePrivateAccount(req, collective)))) {
      return [[collective], 1];
    }
  }

  const { pageSql, countSql, replacements } = await buildSearchCollectivesQuery(req, term, offset, limit, options);

  const [result, countRows] = await Promise.all([
    sequelize.query(pageSql, {
      model: models.Collective,
      mapToModel: true,
      replacements,
    }),
    sequelize.query<{ total: number }>(countSql, {
      type: QueryTypes.SELECT,
      replacements,
      plain: true,
    }),
  ]);

  return [result, countRows!.total]; // `COUNT(*)` always returns a row
};

/**
 * Parse and clean a user search query
 */
/**
 * A public ID as generated by `oc_nanoid` in the database: `<prefix>_` followed by 21 alphanumeric characters.
 * Public IDs are matched exactly, so a term that only starts like one (`ex_gratia`) must remain a text search.
 */
const PUBLIC_ID_SEARCH_TERM_REGEX = /^[a-z0-9]+_[0-9a-zA-Z]{21}$/;

export const parseSearchTerm = (
  fullSearchTerm: string,
):
  | {
      type: 'email' | 'slug';
      term: string;
    }
  | {
      type: 'text';
      term: string | number;
      words?: number;
    }
  | {
      type: 'id';
      term: number;
    }
  | {
      type: 'number';
      term: number;
      isFloat?: boolean;
      /**
       * Original decimal text. `term` is coerced through `parseFloat`, which rounds integers above
       * `Number.MAX_SAFE_INTEGER`; JSONB data fields must be compared using the exact digits.
       */
      text: string;
    }
  | {
      type: 'publicId';
      term: string;
      prefix: EntityShortIdPrefix;
    } => {
  const searchTerm = trimSearchTerm(fullSearchTerm);
  if (!searchTerm) {
    return { type: 'text', term: '' };
  }

  if (searchTerm.match(/^@.[^\s]+$/)) {
    // Searching for slugs (e.g. `@babel`). Won't match if there are whitespace chars (eg. `@babel expense from last month`)
    return { type: 'slug', term: searchTerm.replace(/^@/, '') };
  } else if (isEmail(searchTerm)) {
    return { type: 'email', term: searchTerm.toLowerCase() };
  } else if (searchTerm.match(/^#\d+$/)) {
    // Searching for integer IDs (e.g. `#123`)
    return { type: 'id', term: parseInt(searchTerm.replace(/^#/, '')) };
  } else if (searchTerm.match(/^\d+\.?\d*$/)) {
    return { type: 'number', term: parseFloat(searchTerm), isFloat: searchTerm.includes('.'), text: searchTerm };
  } else if (isAnyEntityPublicId(searchTerm) && PUBLIC_ID_SEARCH_TERM_REGEX.test(searchTerm)) {
    // `isAnyEntityPublicId` guarantees a known prefix
    return { type: 'publicId', term: searchTerm, prefix: getEntityShortIdPrefix(searchTerm)! };
  } else {
    // We use a custom pattern here because Lodash will split A123 to ['A', '123']
    const wordsCount = words(searchTerm, /[^, -]+/g).length;
    return { type: 'text', term: searchTerm, words: wordsCount };
  }
};

/**
 *
 * @param {string} searchTerm
 * @param {object} fieldsDefinition
 * @param {object} options
 *  - {string} stringArrayTransformFn: A function to transform values for array strings, usually uppercase/lowercase
 * @returns
 */
export const buildSearchConditions = (
  searchTerm: string,
  {
    slugFields = [],
    idFields = [],
    textFields = [],
    dataFields = [],
    amountFields = [],
    emailFields = [],
    stringArrayFields = [],
    stringArrayTransformFn = null,
    castStringArraysToVarchar = false,
    publicIdFields = [],
  }: {
    slugFields?: string[];
    idFields?: string[];
    textFields?: string[];
    dataFields?: string[];
    amountFields?: string[];
    emailFields?: string[];
    stringArrayFields?: string[];
    stringArrayTransformFn?: ((str: string) => string) | null;
    castStringArraysToVarchar?: boolean;
    publicIdFields?: {
      field: string | string[];
      prefix: EntityShortIdPrefix;
    }[];
  },
) => {
  const parsedTerm = parseSearchTerm(searchTerm);

  // Empty search => no condition
  if (parsedTerm.term === '') {
    return [];
  }

  // Exclusive conditions: if an ID or a slug is searched, on don't search other attributes
  // We don't use ILIKE for them, they must match exactly
  if (parsedTerm.type === 'slug' && slugFields?.length) {
    return slugFields.map(field => ({ [field]: parsedTerm.term }));
  } else if (parsedTerm.type === 'id' && idFields?.length) {
    if (!isPostgresInteger(parsedTerm.term)) {
      return [sequelize.literal('FALSE')]; // No row can have this ID
    }
    return idFields.map(field => ({ [field]: parsedTerm.term }));
  } else if (parsedTerm.type === 'email' && emailFields?.length) {
    return emailFields.map(field => ({ [field]: parsedTerm.term }));
  }

  // A public ID of a searched entity matches exactly too. With another prefix, the term is searched like a text.
  if (parsedTerm.type === 'publicId' && publicIdFields?.length) {
    const fields = publicIdFields
      .filter(field => field.prefix === parsedTerm.prefix)
      .reduce<string[]>((acc, field) => {
        if (Array.isArray(field.field)) {
          return [...acc, ...field.field];
        }
        return [...acc, field.field];
      }, []);

    if (fields.length) {
      return fields.map(field => ({ [field]: parsedTerm.term }));
    }
  }

  // Inclusive conditions, search all fields except
  const conditions = [];

  // Conditions for text fields
  const strTerm = parsedTerm.type === 'number' ? parsedTerm.text : parsedTerm.term.toString(); // Numbers: the typed text, not the `parseFloat`-rounded value
  const iLikeQuery = `%${sanitizeSearchTermForILike(strTerm)}%`;
  const allTextFields = [...(slugFields || []), ...(textFields || [])];
  allTextFields.forEach(field => conditions.push({ [field]: { [Op.iLike]: iLikeQuery } }));

  // Conditions for string array (usually tags lists)
  if (stringArrayFields?.length) {
    const preparedTerm = stringArrayTransformFn ? stringArrayTransformFn(strTerm) : strTerm;
    if (castStringArraysToVarchar) {
      stringArrayFields.forEach(field =>
        conditions.push({ [field]: { [Op.overlap]: sequelize.cast([preparedTerm], 'varchar[]') } }),
      );
    } else {
      stringArrayFields.forEach(field => conditions.push({ [field]: { [Op.overlap]: [preparedTerm] } }));
    }
  }

  if (
    dataFields?.length &&
    ((parsedTerm.type === 'text' && parsedTerm.words === 1) ||
      (parsedTerm.type === 'number' && !parsedTerm.isFloat) ||
      parsedTerm.type === 'publicId')
  ) {
    // For numeric terms, compare the original decimal text rather than the `parseFloat`-rounded
    // value: Wise/external identifiers may exceed `Number.MAX_SAFE_INTEGER`. Leading zeros are
    // canonicalized so `007` still matches a stored `7`.
    const dataTerm =
      parsedTerm.type === 'number' ? canonicalizeIntegerSearchText(parsedTerm.text) : toString(parsedTerm.term);
    conditions.push(...dataFields.map(field => ({ [field]: dataTerm })));
  }

  // Conditions for numbers (ID, amount)
  if (parsedTerm.type === 'number') {
    if (!parsedTerm.isFloat && idFields?.length && isPostgresInteger(parsedTerm.term)) {
      conditions.push(...idFields.map(field => ({ [field]: parsedTerm.term })));
    }
    const amountInCents = floatAmountToCents(parsedTerm.term);
    if (amountFields?.length && isPostgresInteger(amountInCents)) {
      conditions.push(...amountFields.map(field => ({ [field]: amountInCents })));
    }
  }

  return conditions;
};

type KyselySearchField = string | Expression<unknown> | RawBuilder<unknown>;

/**
 * Resolves a dynamic search field to something `eb()` accepts. Plain strings are parsed
 * with `sql.ref`, which uses the same parser as Kysely string references, so the
 * generated SQL is unchanged.
 */
const toKyselyReference = (field: KyselySearchField): Expression<unknown> =>
  typeof field === 'string' ? sql.ref(field) : field;

export const buildKyselySearchConditions =
  (
    searchTerm: string,
    {
      slugFields = [],
      idFields = [],
      textFields = [],
      dataFields = [],
      amountFields = [],
      emailFields = [],
      stringArrayFields = [],
      stringArrayTransformFn = null,
      castStringArraysToVarchar = false,
      publicIdFields = [],
    }: {
      slugFields?: KyselySearchField[];
      idFields?: KyselySearchField[];
      textFields?: KyselySearchField[];
      dataFields?: KyselySearchField[];
      amountFields?: KyselySearchField[];
      emailFields?: KyselySearchField[];
      stringArrayFields?: KyselySearchField[];
      stringArrayTransformFn?: ((str: string) => string) | null;
      castStringArraysToVarchar?: boolean;
      publicIdFields?: {
        field: KyselySearchField | KyselySearchField[];
        prefix: EntityShortIdPrefix;
      }[];
    },
  ) =>
  <DB, TB extends keyof DB, O>(q: SelectQueryBuilder<DB, TB, O>): SelectQueryBuilder<DB, TB, O> => {
    const parsedTerm = parseSearchTerm(searchTerm);

    // Empty search => no condition
    if (parsedTerm.term === '') {
      return q;
    }

    // Exclusive conditions: if an ID, slug, or email is searched, don't search other attributes.
    if (parsedTerm.type === 'slug' && slugFields?.length) {
      return q.where(({ eb, or }) => or(slugFields.map(field => eb(toKyselyReference(field), '=', parsedTerm.term))));
    }
    if (parsedTerm.type === 'id' && idFields?.length) {
      if (!isPostgresInteger(parsedTerm.term)) {
        return q.where(sql<boolean>`FALSE`); // No row can have this ID
      }
      return q.where(({ eb, or }) => or(idFields.map(field => eb(toKyselyReference(field), '=', parsedTerm.term))));
    }
    if (parsedTerm.type === 'email' && emailFields?.length) {
      return q.where(({ eb, or }) => or(emailFields.map(field => eb(toKyselyReference(field), '=', parsedTerm.term))));
    }
    if (parsedTerm.type === 'publicId' && publicIdFields?.length) {
      const fields = publicIdFields
        .filter(field => field.prefix === parsedTerm.prefix)
        .reduce<KyselySearchField[]>((acc, field) => {
          if (Array.isArray(field.field)) {
            return [...acc, ...field.field];
          }
          return [...acc, field.field];
        }, []);
      if (fields.length) {
        return q.where(({ eb, or }) => or(fields.map(field => eb(toKyselyReference(field), '=', parsedTerm.term))));
      }
    }

    // Inclusive conditions: single OR across all applicable field groups

    return q.where(({ eb, or }) => {
      const conditions: Expression<SqlBool>[] = [];

      // Conditions for text fields
      const strTerm = parsedTerm.type === 'number' ? parsedTerm.text : parsedTerm.term.toString(); // Numbers: the typed text, not the `parseFloat`-rounded value
      const allTextFields = [...(slugFields || []), ...(textFields || [])];

      // Partial match on slug + free-text columns (also used for multi-word queries).
      allTextFields.forEach(field =>
        conditions.push(eb(toKyselyReference(field), 'ilike', `%${sanitizeSearchTermForILike(strTerm)}%`)),
      );

      // Tag / string-array overlap
      if (stringArrayFields?.length) {
        const preparedTerm = stringArrayTransformFn ? stringArrayTransformFn(strTerm) : strTerm;
        stringArrayFields.forEach(field => {
          if (castStringArraysToVarchar) {
            conditions.push(eb(toKyselyReference(field), '&&', sql`CAST(ARRAY[${preparedTerm}] AS varchar[])`));
          } else {
            conditions.push(eb(toKyselyReference(field), '&&', sql`ARRAY[${preparedTerm}]::varchar[]`));
          }
        });
      }

      // Exact match on structured data columns (JSON paths, references): single token only,
      // so "foo bar" stays a text search and does not hit dataFields.
      if (
        dataFields?.length &&
        ((parsedTerm.type === 'text' && parsedTerm.words === 1) ||
          (parsedTerm.type === 'number' && !parsedTerm.isFloat))
      ) {
        // For numeric terms, compare the original decimal text rather than the `parseFloat`-rounded
        // value: Wise/external identifiers may exceed `Number.MAX_SAFE_INTEGER`. Leading zeros are
        // canonicalized so `007` still matches a stored `7`.
        const dataTerm =
          parsedTerm.type === 'number' ? canonicalizeIntegerSearchText(parsedTerm.text) : toString(parsedTerm.term);
        dataFields.forEach(field => conditions.push(eb(toKyselyReference(field), '=', dataTerm)));
      }

      // Bare numbers (not #id): match integer id columns and/or amount columns (stored in cents).
      if (parsedTerm.type === 'number') {
        if (!parsedTerm.isFloat && idFields?.length && isPostgresInteger(parsedTerm.term)) {
          idFields.forEach(field => conditions.push(eb(toKyselyReference(field), '=', parsedTerm.term)));
        }
        const amountInCents = floatAmountToCents(parsedTerm.term);
        if (amountFields?.length && isPostgresInteger(amountInCents)) {
          amountFields.forEach(field => conditions.push(eb(toKyselyReference(field), '=', amountInCents)));
        }
      }

      // Same as buildSearchConditions returning []: skip search when no field applies.
      if (!conditions.length) {
        return eb.val(true);
      }

      return or(conditions);
    });
  };

/**
 * `buildSearchArms` only applies to selective searches: its cost grows with the number of matches, where the regular
 * conditions stop at the first page (but have to visit every row of the scope to count, or when matches are rare).
 * Above these limits it returns `null` and the regular conditions are used.
 * - accounts whose name or slug match the term (their IDs are inlined in each account arm)
 * - matches of all the arms (measured: 0.3 s to 0.7 s for 20k to 70k matches)
 *
 * It can also be restricted to large scopes: see `minScope` in `SearchArmsOptions`.
 */
const SEARCH_ARMS_MAX_ACCOUNTS = 10_000;
const SEARCH_ARMS_MAX_MATCHES = 50_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- arms select from the table given in the options
export type SearchArmsQuery = SelectQueryBuilder<DatabaseWithViews, any, { id: number }>;

type SearchArmsOptions = {
  /** The table to search. Fields must be columns (or expressions on the columns) of this table. */
  table: 'Orders' | 'Transactions' | 'Expenses';
  /** Columns that reference an account: searched through the account's name, slug and public ID */
  accountIdFields?: string[];
  /** Columns that reference a user: searched through the name, slug and public ID of the user's account */
  userAccountIdFields?: string[];
  /** Columns that reference a user: searched through the user's email, for email terms only */
  userIdFields?: string[];
  idFields?: KyselySearchField[];
  textFields?: KyselySearchField[];
  /**
   * Structured data (JSON paths, references) matched exactly, for single-word and integer terms. Each field should
   * have an index: its arm is run once to count its matches (see `countMatchesUpTo`).
   */
  dataFields?: KyselySearchField[];
  amountFields?: KyselySearchField[];
  /**
   * `indexPredicate` is for emails stored in a partial index: a condition that every row with an email satisfies,
   * written like the predicate of the index, without which the planner can't use it.
   */
  emailFields?: { field: KyselySearchField; indexPredicate?: Expression<SqlBool> }[];
  stringArrayFields?: KyselySearchField[];
  stringArrayTransformFn?: ((str: string) => string) | null;
  /** Public IDs of the table itself. Accounts are searched by public ID through `accountIdFields`. */
  publicIdFields?: { field: KyselySearchField; prefix: EntityShortIdPrefix }[];
  /**
   * Conditions on `table` that every result satisfies anyway (e.g. its host). They are added to every arm so that it
   * can use the indexes of the scope: they must not be more restrictive than the query the arms are used in.
   */
  scope?: Expression<SqlBool>[];
  /**
   * An arm that has no index of the scope to use looks for its matches in the whole table, where the regular
   * conditions only visit the rows that the query is restricted to: they are the faster ones when these rows are few.
   * With this option, `null` is returned unless at least `rows` rows of `table` satisfy `conditions`. These rows are
   * counted, up to `rows`: the conditions must be served by an index.
   */
  minScope?: { conditions: Expression<SqlBool>[]; rows: number } | null;
  /** Overrides `SEARCH_ARMS_MAX_ACCOUNTS` and `SEARCH_ARMS_MAX_MATCHES` */
  limits?: { maxAccounts?: number; maxMatches?: number };
};

/** Whether a number can be the value of a PostgreSQL `integer` column, the type of IDs and amounts */
const fitsInIntegerColumn = (value: number): boolean =>
  Number.isInteger(value) && value >= -(2 ** 31) && value <= 2 ** 31 - 1;

const unionArms = (arms: SearchArmsQuery[]): SearchArmsQuery =>
  arms.slice(1).reduce((query, arm) => query.union(arm), arms[0]);

/** Planner estimate of the rows returned by these arms, without running them */
const estimateMatches = async (arms: SearchArmsQuery[]): Promise<number> => {
  if (!arms.length) {
    return 0;
  }

  const { rows } = await sql<{ 'QUERY PLAN': unknown }>`EXPLAIN (FORMAT JSON) ${unionArms(arms)}`.execute(getKysely());
  const rawPlan = rows[0]?.['QUERY PLAN'];
  const plan = typeof rawPlan === 'string' ? JSON.parse(rawPlan) : rawPlan;
  return Number(plan?.[0]?.Plan?.['Plan Rows'] ?? 0);
};

/** Number of rows returned by these arms, reading at most `max + 1` rows of each */
const countMatchesUpTo = async (arms: SearchArmsQuery[], max: number): Promise<number> => {
  if (!arms.length) {
    return 0;
  }

  const counts = arms.map(arm => sql<number>`(SELECT count(*) FROM (${arm.limit(max + 1)}) AS arm)`);
  const { rows } = await sql<{ total: string }>`SELECT ${sql.join(counts, sql` + `)} AS total`.execute(getKysely());
  return Number(rows[0]?.total ?? 0);
};

/**
 * Index-friendly alternative to `buildKyselySearchConditions` / `buildSearchConditions` for searches that also look
 * at the accounts of a row (opencollective/opencollective#8947). Same matches, built differently.
 *
 * The regular conditions are a single `OR` across the searched table and its joined accounts
 * (`"fromCollective".name ILIKE … OR collective.name ILIKE … OR description ILIKE …`). No index can serve such a
 * condition: PostgreSQL has to join and test every row of the scope (all the contributions or transactions of a host),
 * for the page when matches are rare and always for the total.
 *
 * Here, the accounts that match the term are resolved first (trigram indexes on their name and slug), then each
 * searched field becomes its own "arm": a query on `table` alone that returns the IDs matching through that field,
 * and that can use the index of that field. The result is the `UNION` of the arms, to use as
 * `WHERE id IN (<result>)` together with the other filters of the query:
 *
 *   WITH "searchMatches" AS MATERIALIZED (
 *     SELECT id FROM "Orders" WHERE "deletedAt" IS NULL AND "FromCollectiveId" = ANY(<accounts>)
 *     UNION SELECT id FROM "Orders" WHERE "deletedAt" IS NULL AND "CollectiveId" = ANY(<accounts>)
 *     UNION SELECT id FROM "Orders" WHERE "deletedAt" IS NULL AND description ILIKE '%term%'
 *     …
 *   )
 *   SELECT id FROM "searchMatches"
 *
 * Returns `null` when the regular conditions should be used instead: empty term, `#id` (already a condition on the
 * table alone), a scope that is too small (see `minScope`), or a term that is not selective enough (see
 * `SEARCH_ARMS_MAX_MATCHES`).
 */
export const buildSearchArms = async (
  searchTerm: string,
  {
    table,
    accountIdFields = [],
    userAccountIdFields = [],
    userIdFields = [],
    idFields = [],
    textFields = [],
    dataFields = [],
    amountFields = [],
    emailFields = [],
    stringArrayFields = [],
    stringArrayTransformFn = null,
    publicIdFields = [],
    scope = [],
    minScope = null,
    limits = {},
  }: SearchArmsOptions,
): Promise<SearchArmsQuery | null> => {
  const parsedTerm = parseSearchTerm(searchTerm);
  if (parsedTerm.term === '' || (parsedTerm.type === 'id' && idFields.length)) {
    return null;
  }

  const db = getKysely();
  const { maxAccounts = SEARCH_ARMS_MAX_ACCOUNTS, maxMatches = SEARCH_ARMS_MAX_MATCHES } = limits;
  // Arms whose matches are estimated by the planner, and arms whose matches are counted: see the comment below
  const conditions: Expression<SqlBool>[] = [];
  const countedConditions: Expression<SqlBool>[] = [];
  const hasAccountFields = accountIdFields.length + userAccountIdFields.length > 0;
  const equals = (field: KyselySearchField, value: string | number) =>
    sql<SqlBool>`${toKyselyReference(field)} = ${value}`;
  const toArm = (...armConditions: Expression<SqlBool>[]) =>
    db
      .selectFrom(table)
      .select(`${table}.id`)
      .where(`${table}.deletedAt`, 'is', null)
      .where(eb => eb.and(armConditions)) as SearchArmsQuery;

  if (minScope && (await countMatchesUpTo([toArm(...minScope.conditions)], minScope.rows - 1)) < minScope.rows) {
    return null;
  }

  /**
   * Adds one arm per account column, for the accounts matching `where`, and one per column that references a user, for
   * the users of these accounts. Returns false if too many accounts match.
   */
  const addAccountArms = async (where: Expression<SqlBool>): Promise<boolean> => {
    const accounts = await db
      .selectFrom('Collectives')
      .select('id')
      .where('deletedAt', 'is', null)
      .where(where)
      .limit(maxAccounts + 1)
      .execute();

    if (accounts.length > maxAccounts) {
      return false;
    } else if (accounts.length) {
      // IDs are integers from the database: inlined rather than sent as thousands of parameters
      const ids = sql.lit(`{${accounts.map(account => Number(account.id)).join(',')}}`);
      accountIdFields.forEach(field => countedConditions.push(sql<SqlBool>`${sql.ref(field)} = ANY(${ids}::int[])`));

      const users = !userAccountIdFields.length
        ? []
        : await db
            .selectFrom('Users')
            .select('id')
            .where('deletedAt', 'is', null)
            .where(sql<SqlBool>`"CollectiveId" = ANY(${ids}::int[])`)
            .execute();

      if (users.length) {
        const userIds = sql.lit(`{${users.map(user => Number(user.id)).join(',')}}`);
        userAccountIdFields.forEach(field =>
          countedConditions.push(sql<SqlBool>`${sql.ref(field)} = ANY(${userIds}::int[])`),
        );
      }
    }

    return true;
  };

  const ownPublicIdFields =
    parsedTerm.type === 'publicId' ? publicIdFields.filter(field => field.prefix === parsedTerm.prefix) : [];
  const isAccountPublicId =
    parsedTerm.type === 'publicId' && parsedTerm.prefix === EntityShortIdPrefix.Collective && hasAccountFields;

  if (parsedTerm.type === 'slug' && hasAccountFields) {
    // Exclusive conditions: if a slug, an email or a public ID is searched, don't search other attributes
    await addAccountArms(sql<SqlBool>`slug = ${parsedTerm.term}`);
  } else if (parsedTerm.type === 'email' && (emailFields.length || userIdFields.length)) {
    emailFields.forEach(({ field, indexPredicate }) =>
      conditions.push(
        indexPredicate
          ? sql<SqlBool>`(${equals(field, parsedTerm.term)} AND ${indexPredicate})`
          : equals(field, parsedTerm.term),
      ),
    );
    userIdFields.forEach(field =>
      conditions.push(
        sql<SqlBool>`${sql.ref(field)} IN (SELECT id FROM "Users" WHERE email = ${parsedTerm.term} AND "deletedAt" IS NULL)`,
      ),
    );
  } else if (parsedTerm.type === 'publicId' && (ownPublicIdFields.length || isAccountPublicId)) {
    ownPublicIdFields.forEach(({ field }) => conditions.push(equals(field, parsedTerm.term)));
    if (isAccountPublicId) {
      await addAccountArms(sql<SqlBool>`"publicId" = ${parsedTerm.term}`);
    }
  } else {
    // Inclusive conditions: one arm per applicable field
    const strTerm = parsedTerm.type === 'number' ? parsedTerm.text : parsedTerm.term.toString(); // Numbers: the typed text, not the `parseFloat`-rounded value
    const iLikeQuery = `%${sanitizeSearchTermForILike(strTerm)}%`;

    // Partial match on the name and slug of the accounts, and on the free-text columns
    if (hasAccountFields) {
      if (!(await addAccountArms(sql<SqlBool>`(name ILIKE ${iLikeQuery} OR slug ILIKE ${iLikeQuery})`))) {
        return null;
      }
    }
    textFields.forEach(field => conditions.push(sql<SqlBool>`${toKyselyReference(field)} ILIKE ${iLikeQuery}`));

    // Tag / string-array overlap
    const preparedTerm = stringArrayTransformFn ? stringArrayTransformFn(strTerm) : strTerm;
    stringArrayFields.forEach(field =>
      conditions.push(sql<SqlBool>`${toKyselyReference(field)} && ARRAY[${preparedTerm}]::varchar[]`),
    );

    // Exact match on structured data, for a single token only: same rule and same term as `buildSearchConditions`
    if (
      dataFields.length &&
      ((parsedTerm.type === 'text' && parsedTerm.words === 1) || (parsedTerm.type === 'number' && !parsedTerm.isFloat))
    ) {
      const dataTerm =
        parsedTerm.type === 'number' ? canonicalizeIntegerSearchText(parsedTerm.text) : toString(parsedTerm.term);
      dataFields.forEach(field => countedConditions.push(equals(field, dataTerm)));
    }

    // Bare numbers (not #id): match integer id columns and/or amount columns (stored in cents).
    // A number that does not fit in an `integer` column cannot match it, and PostgreSQL rejects it as a parameter
    // compared to such a column ("out of range for type integer"): it gets no arm.
    if (parsedTerm.type === 'number') {
      const amountInCents = floatAmountToCents(parsedTerm.term);
      if (!parsedTerm.isFloat && fitsInIntegerColumn(parsedTerm.term)) {
        idFields.forEach(field => conditions.push(equals(field, parsedTerm.term)));
      }
      if (fitsInIntegerColumn(amountInCents)) {
        amountFields.forEach(field => conditions.push(equals(field, amountInCents)));
      }
    }
  }

  // Nothing can match (e.g. `@slug` of an account that does not exist): a single arm without results
  if (!conditions.length && !countedConditions.length) {
    conditions.push(sql<SqlBool>`FALSE`);
  }

  const arms = conditions.map(condition => toArm(...scope, condition));
  const countedArms = countedConditions.map(condition => toArm(...scope, condition));

  // The planner's estimate is good for text matches, but not for:
  // - the rows of a list of accounts: it assumes that each of them has the average number of rows of an account (1.5M
  //   contributions estimated for 6,400 accounts that had 19k);
  // - structured data: without statistics on the expression, a JSON path is estimated at 0.5% of the table, whatever
  //   the term (5,000 expenses out of 1M for each of the four JSON paths of an expense, for a term that matched one).
  // Their index entries are cheap to count though, and the count stops at the limit.
  const [estimatedMatches, countedMatches] = await Promise.all([
    estimateMatches(arms),
    countMatchesUpTo(countedArms, maxMatches),
  ]);
  if (estimatedMatches + countedMatches > maxMatches) {
    return null;
  }

  const union = unionArms([...countedArms, ...arms]);

  // Materialized, so that the query the arms are used in starts from the matches. Otherwise the planner compares
  // its estimate of the matches with its estimate of the rows in scope, and the latter can be very wrong: a host with
  // 5,500 collectives and 1.5M contributions was estimated at 250 contributions, so they were all read first.
  return db
    .with(
      wb => wb('searchMatches').materialized(),
      () => union,
    )
    .selectFrom('searchMatches')
    .select('searchMatches.id') as SearchArmsQuery;
};

/**
 * Returns tags along with their frequency of use. Without a host, only public accounts are counted. With a host, all
 * its hosted accounts are: the caller checks that the user can see all of them.
 */
export const getColletiveTagFrequencies = async (args: {
  searchTerm?: string;
  tagSearchTerm?: string;
  hostCollectiveId?: number | null;
  limit?: number;
  offset?: number;
}) => {
  // If no searchTerm is provided, we can use the pre-computed stats in the materialized view
  if (!args.searchTerm) {
    // Tags are matched with ILIKE, so only escape the ILIKE wildcards (the tsquery sanitizer would strip symbols and non-ASCII letters)
    const sanitizedTermForILike = sanitizeSearchTermForILike(trimSearchTerm(args.tagSearchTerm) || '');
    // Note: The CollectiveTagStats materialized view will return tag stats for all public collectives, with or without host, when HostCollectiveId is NULL
    return sequelize.query(
      `SELECT tag AS id, tag, count
        FROM "CollectiveTagStats"
        WHERE "HostCollectiveId" ${args.hostCollectiveId ? '= :hostCollectiveId' : 'IS NULL'}
        ${args.tagSearchTerm ? `AND "tag" ILIKE :sanitizedTermForILike` : ``}
        ORDER BY count DESC
        LIMIT :limit
        OFFSET :offset`,
      {
        type: QueryTypes.SELECT,
        replacements: {
          sanitizedTermForILike: `%${sanitizedTermForILike}%`,
          hostCollectiveId: args.hostCollectiveId,
          limit: args.limit,
          offset: args.offset,
        },
      },
    );
  }
  const searchConditions = getSearchTermSQLConditions(args.searchTerm);
  return sequelize.query(
    `SELECT  UNNEST(tags) AS id, UNNEST(tags) AS tag, COUNT(id)
      FROM "Collectives"
      WHERE "deletedAt" IS NULL
      AND "deactivatedAt" IS NULL
      AND ((data ->> 'isGuest'::text)::boolean) IS NOT TRUE
      AND ((data ->> 'hideFromSearch'::text)::boolean) IS NOT TRUE
      AND name::text <> 'incognito'::text
      AND name::text <> 'anonymous'::text
      AND name::text <> '${PLACEHOLDER_USER_NAME}'::text
      AND "isIncognito" = false
      ${args.hostCollectiveId ? `AND "HostCollectiveId" = :hostCollectiveId` : `AND "isPrivate" IS NOT TRUE`}
      ${searchConditions.sqlConditions}
      GROUP BY UNNEST(tags)
      ORDER BY count DESC
      LIMIT :limit
      OFFSET :offset`,
    {
      type: QueryTypes.SELECT,
      replacements: {
        sanitizedTerm: searchConditions.sanitizedTerm,
        sanitizedTermNoWhitespaces: searchConditions.sanitizedTermNoWhitespaces,
        hostCollectiveId: args.hostCollectiveId,
        limit: args.limit,
        offset: args.offset,
      },
    },
  );
};

/**
 * Returns expense tags along with their frequency of use.
 */
export const getExpenseTagFrequencies = async (args: {
  tagSearchTerm?: string;
  hostCollectiveId?: number | null;
  accountId?: number | null;
  limit?: number;
  offset?: number;
}) => {
  const replacements: Record<string, unknown> = {
    limit: args.limit ?? 10,
    offset: args.offset ?? 0,
  };

  const whereConditions = [];

  if (args.hostCollectiveId) {
    whereConditions.push(`"HostCollectiveId" = :hostCollectiveId`);
    replacements['hostCollectiveId'] = args.hostCollectiveId;
  }

  if (args.accountId) {
    whereConditions.push(`"CollectiveId" = :accountId`);
    replacements['accountId'] = args.accountId;
  }

  if (args.tagSearchTerm) {
    const sanitizedTermForILike = sanitizeSearchTermForILike(trimSearchTerm(args.tagSearchTerm));
    whereConditions.push(`"tag" ILIKE :sanitizedTermForILike`);
    replacements['sanitizedTermForILike'] = `%${sanitizedTermForILike}%`;
  }

  const whereClause = whereConditions.length ? `WHERE ${whereConditions.join(' AND ')}` : '';

  return sequelize.query<{ id: string; tag: string; count: number }>(
    `SELECT tag AS id, tag, count
     FROM "ExpenseTagStats"
     ${whereClause}
     ORDER BY count DESC
     LIMIT :limit
     OFFSET :offset`,
    {
      type: QueryTypes.SELECT,
      replacements,
    },
  );
};
