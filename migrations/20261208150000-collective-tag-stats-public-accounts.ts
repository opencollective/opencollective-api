'use strict';

import type { QueryInterface } from 'sequelize';

/**
 * The platform-wide tag stats (rows without a host) only count public accounts. The stats of a host keep counting all
 * its hosted accounts: they're only served to people who can see all of them.
 */
const getViewQuery = ({ onlyPublicAccountsInPlatformStats }: { onlyPublicAccountsInPlatformStats: boolean }) => `
  CREATE MATERIALIZED VIEW "CollectiveTagStats" AS
  SELECT tag, count, null::integer AS "HostCollectiveId"
  FROM (
    SELECT DISTINCT unnest(tags) AS tag, COUNT(*) AS count
    FROM "Collectives"
    WHERE "deletedAt" IS NULL
    AND "isIncognito" IS NOT TRUE
    ${onlyPublicAccountsInPlatformStats ? 'AND "isPrivate" IS NOT TRUE' : ''}
    AND ("data" ->> 'isGuest')::boolean IS NOT TRUE
    AND (COALESCE(("data"#>>'{spamReport,score}')::float, 0) <= 0.2 OR "createdAt" < (NOW() - interval '2 day'))
    AND (("data" ->> 'hideFromSearch'::text)::boolean) IS NOT TRUE
    GROUP BY tag
  ) AS AllTags
  UNION
  SELECT tag, count, "HostCollectiveId"
  FROM (
    SELECT DISTINCT unnest(tags) AS tag, COUNT(*) AS count, "HostCollectiveId"
    FROM "Collectives"
    WHERE "HostCollectiveId" IS NOT NULL
    AND "deletedAt" IS NULL
    AND "isIncognito" IS NOT TRUE
    AND ("data" ->> 'isGuest')::boolean IS NOT TRUE
    AND (COALESCE(("data"#>>'{spamReport,score}')::float, 0) <= 0.2 OR "createdAt" < (NOW() - interval '2 day'))
    AND (("data" ->> 'hideFromSearch'::text)::boolean) IS NOT TRUE
    GROUP BY tag, "HostCollectiveId"
  ) AS HostTags
  ORDER BY count DESC
`;

module.exports = {
  async up(queryInterface: QueryInterface) {
    // Remember that this view is refreshed by `cron/hourly/50-refresh-materialized-views.ts`
    await queryInterface.sequelize.query(`DROP MATERIALIZED VIEW IF EXISTS "CollectiveTagStats"`);
    await queryInterface.sequelize.query(getViewQuery({ onlyPublicAccountsInPlatformStats: true }));
  },

  async down(queryInterface: QueryInterface) {
    await queryInterface.sequelize.query(`DROP MATERIALIZED VIEW IF EXISTS "CollectiveTagStats"`);
    await queryInterface.sequelize.query(getViewQuery({ onlyPublicAccountsInPlatformStats: false }));
  },
};
