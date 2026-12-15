/**
 * Soft-deletes the uploaded files that nothing uses anymore: files of our bucket created more than `--olderThan` days
 * ago, with no reference (any place of `FILE_REFERENCE_SOURCES` in `server/lib/uploaded-files.ts`, whatever the kind of
 * the file and the spelling of its URL there) that is live or was deleted less than `--olderThan` days ago. They are
 * marked with `data.deletedByTrashLegacyFilesInDbAt`.
 *
 * Dry run by default, run with `DRY_RUN=false` to delete.
 */

import '../../server/env';

import { Command, InvalidArgumentError } from 'commander';
import { groupBy } from 'lodash';
import moment from 'moment';
import { QueryTypes } from 'sequelize';

import { FileKind, SUPPORTED_FILE_KINDS } from '../../server/constants/file-kind';
import logger from '../../server/lib/logger';
import {
  createFileReferencesTable,
  FILE_REFERENCES_TABLE,
  getBucketURLLikePattern,
  sqlIsFileReferenceInUse,
} from '../../server/lib/uploaded-files';
import { parseToBoolean } from '../../server/lib/utils';
import { sequelize } from '../../server/models';

/** Files that go with their agreement or transactions import, never deleted by this script */
const IGNORED_KINDS: readonly FileKind[] = ['AGREEMENT_ATTACHMENT', 'TRANSACTIONS_IMPORT'];

type UnusedFile = { id: number; kind: FileKind; url: string };

export const main = async ({ olderThan, dryRun }: { olderThan: number; dryRun: boolean }): Promise<UnusedFile[]> => {
  const olderThanDate = moment().subtract(olderThan, 'days').toDate();
  const replacements = {
    olderThanDate,
    kinds: SUPPORTED_FILE_KINDS.filter(kind => !IGNORED_KINDS.includes(kind)),
    bucketURLLike: getBucketURLLikePattern(),
  };

  // Files outside our bucket are left alone: their references are not collected
  const unusedFilesSQL = `
    SELECT candidate."id"
    FROM "UploadedFiles" candidate
    WHERE candidate."deletedAt" IS NULL
    AND candidate."createdAt" < :olderThanDate
    AND candidate."kind" IN (:kinds)
    AND candidate."url" LIKE :bucketURLLike
    AND NOT EXISTS (
      SELECT 1
      FROM "${FILE_REFERENCES_TABLE}" ref
      WHERE ref."url" = candidate."url"
      AND ${sqlIsFileReferenceInUse('ref', 'olderThanDate')}
    )
  `;

  const startTime = Date.now();
  const transaction = await sequelize.transaction();
  let files: UnusedFile[];
  try {
    await createFileReferencesTable(transaction);
    const [{ count }] = await sequelize.query<{ count: number }>(
      `SELECT COUNT(*)::integer AS "count" FROM "${FILE_REFERENCES_TABLE}"`,
      { type: QueryTypes.SELECT, transaction },
    );
    logger.info(`Found ${count} references to files of our bucket`);
    files = await sequelize.query<UnusedFile>(
      dryRun
        ? `
          SELECT uf."id", uf."kind", uf."url"
          FROM "UploadedFiles" uf
          WHERE uf."id" IN (${unusedFilesSQL})
          ORDER BY uf."id"
        `
        : `
          UPDATE "UploadedFiles" uf
          SET
            "deletedAt" = NOW(),
            "data" = JSONB_SET(COALESCE(uf."data", '{}'::jsonb), '{deletedByTrashLegacyFilesInDbAt}', to_jsonb(NOW()))
          WHERE uf."id" IN (${unusedFilesSQL})
          RETURNING uf."id", uf."kind", uf."url"
        `,
      { type: QueryTypes.SELECT, replacements, transaction },
    );
  } catch (e) {
    await transaction.rollback();
    throw e;
  }

  // In dry run, this only drops the temporary table
  await (dryRun ? transaction.rollback() : transaction.commit());

  logger.info(`Looked for unused files in ${Math.round((Date.now() - startTime) / 1000)}s`);
  const action = dryRun ? '[DRY RUN] Would delete' : 'Deleted';
  for (const [kind, filesOfKind] of Object.entries(groupBy(files, 'kind'))) {
    logger.info(`${action} ${filesOfKind.length} files in ${kind}: ${filesOfKind.map(file => file.id).join(', ')}`);
  }
  logger.info(`${action} ${files.length} files`);
  return files;
};

const parseDays = (value: string): number => {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError('Expected a number of days.');
  }

  return parseInt(value, 10);
};

export const getProgram = () =>
  new Command()
    .description('Soft-deletes the uploaded files that nothing uses anymore. Dry run unless DRY_RUN=false.')
    .option(
      '--olderThan <days>',
      'Only delete files created more than X days ago, whose references were all deleted more than X days ago',
      parseDays,
      60,
    );

if (require.main === module) {
  const { olderThan } = getProgram().parse(process.argv).opts();
  const dryRun = process.env.DRY_RUN ? parseToBoolean(process.env.DRY_RUN) : true;
  main({ olderThan, dryRun })
    .then(() => {
      process.exit(0);
    })
    .catch(e => {
      console.error(e);
      process.exit(1);
    });
}
