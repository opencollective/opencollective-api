/**
 * Permanently deletes the objects that `trash-legacy-files-in-s3.ts` moved to the trash folder of our bucket more than 20
 * months ago (`trash/deleted/` and `trash/neverRecorded/`, see `trashObjectFromS3`).
 *
 * An object is kept, and reported, while its original key (its key without `trash/deleted/` or `trash/neverRecorded/`)
 * is still needed: when it has a live row in `UploadedFiles`, or when a reference uses it (any place of
 * `FILE_REFERENCE_SOURCES` in `server/lib/uploaded-files.ts`, live or deleted less than `--olderThan` days ago). Those
 * must be restored with `restoreObjectFromS3Trash`, not deleted. Objects elsewhere in `trash/` are never deleted.
 *
 * The decisions are saved to `output/empty-trash.json`. Dry run by default, run with `DRY_RUN=false` to delete.
 */

import '../../server/env';

import { Command } from 'commander';
import config from 'config';
import { maxBy, minBy, uniq } from 'lodash';
import moment from 'moment';

import { listFilesInS3, parseS3TrashKey, permanentlyDeleteFileFromS3, S3_TRASH_PREFIX } from '../../server/lib/awsS3';
import logger from '../../server/lib/logger';

import { getS3ObjectsUsage, parseDays, parsePositiveInteger, runTasks, writeJSONFile } from './lib/s3-objects';

/** How long objects stay in the trash */
const TRASH_RETENTION_MONTHS = 20;

type Options = {
  dryRun: boolean;
  /** References deleted less than this number of days ago still use their file */
  olderThan?: number;
  /** Number of concurrent requests to S3 */
  concurrency?: number;
  /** Where the report is written */
  outputDir?: string;
};

type Summary = {
  /** The objects to delete: in the trash for more than 20 months, and not needed */
  toDelete: string[];
  /** The objects deleted (none in dry run) */
  deleted: string[];
  /** Objects in the trash for more than 20 months, but still needed: restore them with `restoreObjectFromS3Trash` */
  kept: Array<{
    key: string;
    originalKey: string;
    /** `recorded`: the original key has a live row. `inUse`: a reference uses it (see `S3ObjectUsage`). */
    reason: 'recorded' | 'inUse';
    references: string[];
  }>;
  /** Objects in `trash/` but outside the folders of `trashObjectFromS3`: never deleted */
  unknown: string[];
  /** The number of objects moved to the trash less than 20 months ago */
  recent: number;
  /** The objects that could not be deleted */
  errors: Array<{ key: string; error: string }>;
};

export const main = async ({ dryRun, olderThan = 60, concurrency = 3, outputDir = 'output' }: Options) => {
  const logPrefix = dryRun ? '[DRY RUN] ' : '';
  const bucket = config.aws.s3.bucket;
  const trashedBefore = moment().subtract(TRASH_RETENTION_MONTHS, 'months');
  const summary: Summary = { toDelete: [], deleted: [], kept: [], unknown: [], recent: 0, errors: [] };

  logger.info('Listing files in trash folder');
  const allObjects = (await listFilesInS3(bucket, S3_TRASH_PREFIX))!;
  // Objects get a new `LastModified` when they are moved
  const oldObjects = allObjects.filter(o => moment(o.LastModified).isBefore(trashedBefore));
  summary.recent = allObjects.length - oldObjects.length;
  logger.info(
    `Found ${allObjects.length} files in trash folder, ${oldObjects.length} older than ${trashedBefore.format()}`,
  );

  const trashedObjects: Array<{ key: string; originalKey: string }> = [];
  for (const { Key: key } of oldObjects) {
    const trashed = parseS3TrashKey(key!);
    if (trashed) {
      trashedObjects.push({ key: key!, originalKey: trashed.key });
    } else {
      summary.unknown.push(key!);
    }
  }

  const usages = await getS3ObjectsUsage(uniq(trashedObjects.map(o => o.originalKey)), {
    inUseSince: moment().subtract(olderThan, 'days').toDate(),
  });
  for (const { key, originalKey } of trashedObjects) {
    const { status, references } = usages.get(originalKey)!;
    if (status === 'recorded' || status === 'inUse') {
      summary.kept.push({ key, originalKey, reason: status, references });
    } else {
      summary.toDelete.push(key);
    }
  }

  for (const { key, reason, references } of summary.kept) {
    const why = reason === 'recorded' ? 'it has a live uploaded file' : `used by ${references.join(', ')}`;
    logger.warn(
      `Not deleting ${key}: ${why}. Restore it (S3 RestoreObject from Glacier, then restoreObjectFromS3Trash).`,
    );
  }

  for (const key of summary.unknown) {
    logger.warn(`Not deleting ${key}: not in a trash folder of trashObjectFromS3`);
  }

  const reportFile = writeJSONFile(outputDir, 'empty-trash.json', summary);
  logger.info(`${logPrefix}${summary.toDelete.length} files to delete, saved with the decisions to ${reportFile}`);

  if (dryRun) {
    const toDelete = new Set(summary.toDelete);
    const objectsToDelete = oldObjects.filter(o => toDelete.has(o.Key!));
    logger.info('DRY_RUN is enabled, skipping actual deletion of files');
    logger.info('Example of files that would be deleted:');
    objectsToDelete.slice(0, 5).forEach(o => logger.info(`- ${JSON.stringify(o)}`));
    logger.info(`Oldest file: ${JSON.stringify(minBy(objectsToDelete, 'LastModified'))}`);
    logger.info(`Newest file: ${JSON.stringify(maxBy(objectsToDelete, 'LastModified'))}`);
    return summary;
  }

  const failures = await runTasks(
    summary.toDelete,
    async key => {
      await permanentlyDeleteFileFromS3(bucket, key);
      summary.deleted.push(key);
    },
    { concurrency, progressLabel: 'Deleted' },
  );

  summary.errors = failures.map(({ item, error }) => ({ key: item, error: error?.message || String(error) }));
  for (const { key, error } of summary.errors) {
    logger.error(`Could not delete ${key}: ${error}`);
  }

  writeJSONFile(outputDir, 'empty-trash.json', summary);
  logger.info(`Done: ${summary.deleted.length} files deleted, ${summary.errors.length} errors`);
  return summary;
};

export const getProgram = () =>
  new Command()
    .description(
      `Permanently deletes the files moved to the trash folder more than ${TRASH_RETENTION_MONTHS} months ago, unless they are still needed. Dry run unless DRY_RUN=false.`,
    )
    .option(
      '--olderThan <days>',
      'Keep the files used by references deleted less than X days ago (the grace period)',
      parseDays,
      60,
    )
    .option('--concurrency <number>', 'Number of concurrent requests to S3', parsePositiveInteger, 3);

if (require.main === module) {
  const { olderThan, concurrency } = getProgram().parse(process.argv).opts();
  main({ dryRun: process.env.DRY_RUN !== 'false', olderThan, concurrency })
    .then(summary => {
      process.exit(summary.errors.length ? 1 : 0);
    })
    .catch(e => {
      console.error(e);
      process.exit(1);
    });
}
