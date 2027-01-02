/**
 * Moves to the trash folder of our bucket (`trash/neverRecorded/` or `trash/deleted/`, see `trashObjectFromS3`) the
 * objects that the database does not need anymore:
 * - the objects that have no row in `UploadedFiles`
 * - with `--includeSoftDeleted`, the objects whose rows are all soft-deleted, the last one more than `--olderThan` days
 *   ago
 *
 * An object is never trashed while it has a live row, or while a reference uses it: any place of
 * `FILE_REFERENCE_SOURCES` (`server/lib/uploaded-files.ts`), live or deleted less than `--olderThan` days ago. The
 * objects used by a reference without a live row are reported instead: run `record-existing-files.ts` to record or
 * restore their rows. Rows and references are matched to objects by key, whatever the way their URL encodes it (see
 * `getKeyFromOpenCollectiveS3BucketURL`). Objects modified less than a week ago, already in the trash or in
 * `IGNORED_FILES` are left alone.
 *
 * The list of objects is cached in `output/s3-files.json` (`--ignoreCache` to list them again). The decisions are saved
 * to `output/files-to-delete.json`. Dry run by default, run with `DRY_RUN=false` to trash.
 */

import '../../server/env';

import fs from 'fs';
import path from 'path';

import { Command } from 'commander';
import config from 'config';
import moment from 'moment';

import { listFilesInS3, S3_TRASH_PREFIX, trashObjectFromS3, TrashType } from '../../server/lib/awsS3';
import logger from '../../server/lib/logger';

import { getS3ObjectsUsage, parseDays, parsePositiveInteger, runTasks, writeJSONFile } from './lib/s3-objects';

const IGNORED_FILES = [
  'robots.txt',
  // Old platform settlements
  'Open Collective Foundation 501(c)(3)-April-2021.gdlV44.csv',
  'Open Collective Foundation 501(c)(3)-August-2021.607fe537.csv',
  'Open Collective Foundation 501(c)(3)-December-2020.vL0CPB.csv',
  'Open Collective Foundation 501(c)(3)-February-2021.bpFNIv.csv',
  'Open Collective Foundation 501(c)(3)-January-2021.lKHZJu.csv',
  'Open Collective Foundation 501(c)(3)-July-2021.f3828857.csv',
  'Open Collective Foundation 501(c)(3)-June-2021.45564876.csv',
  'Open Collective Foundation 501(c)(3)-March-2021.XgOxEN.csv',
  'Open Collective Foundation 501(c)(3)-May-2021.itPy5f.csv',
  'Open Collective Foundation 501(c)(3)-November-2020.QOsUFi.csv',
  'Open Source Collective 501(c)(6)-December-2020.cHHPDT.csv',
  'Open Source Collective 501(c)(6)-November-2020.7FGan5.csv',
];

/** The cache of the listing of the bucket, in the output folder */
const CACHE_FILE_NAME = 's3-files.json';

/**
 * The fields of an object of the bucket that the script uses. Only they are kept, in memory and in the cache: the
 * bucket holds millions of objects.
 */
type S3Object = { Key: string; LastModified: Date };

/** An object of `listFilesInS3`, or of the cache, where `LastModified` is a string */
type ListedS3Object = { Key?: string; LastModified?: Date | string };

/**
 * Keeps the fields of `S3Object` of an object of the listing or of the cache. Previous versions of the script cached
 * every field of the listing: their caches are read the same way.
 */
const toS3Object = ({ Key, LastModified }: ListedS3Object): S3Object => ({
  Key: Key!,
  LastModified: new Date(LastModified!),
});

type Options = {
  dryRun: boolean;
  /** Rows and references deleted less than this number of days ago still keep their file (the grace period) */
  olderThan?: number;
  /** Number of concurrent requests to S3 */
  concurrency?: number;
  /** List the objects of the bucket again instead of reading the cache */
  ignoreCache?: boolean;
  /** Also trash the objects whose rows are all soft-deleted, the last one before the grace period */
  includeSoftDeleted?: boolean;
  /** Only the objects at the root of the bucket */
  onlyRootFolder?: boolean;
  /** Where the cache and the report are written */
  outputDir?: string;
};

type ObjectToTrash = { key: string; trashType: TrashType; deletedFileIds: number[] };

type Summary = {
  /** The objects to move to the trash */
  toTrash: ObjectToTrash[];
  /** The objects moved to the trash (none in dry run) */
  trashed: ObjectToTrash[];
  /**
   * The objects that have no live row but that a reference uses: never trashed. Those with a live reference must be
   * recorded or restored with `record-existing-files.ts`.
   */
  inUse: Array<{ key: string; deletedFileIds: number[]; hasLiveReference: boolean; references: string[] }>;
  /**
   * The objects whose rows are all soft-deleted, the last one before the grace period, and that nothing uses: kept
   * without `--includeSoftDeleted`
   */
  softDeleted: Array<{ key: string; deletedFileIds: number[] }>;
  /** The objects whose rows are all soft-deleted, the last one during the grace period, and that nothing uses: kept */
  recentlyDeleted: Array<{ key: string; deletedFileIds: number[]; lastDeletedAt: Date }>;
  /** The number of objects that have a live row */
  recorded: number;
  /** The objects that were not in the bucket anymore when trashing them (e.g. listed in the cache of a previous run) */
  missing: string[];
  /** The objects that could not be trashed */
  errors: Array<{ key: string; error: string }>;
};

const getNonTrashedFilesFromS3 = async ({
  ignoreCache,
  outputDir,
}: {
  ignoreCache: boolean;
  outputDir: string;
}): Promise<S3Object[]> => {
  const cacheFile = path.join(outputDir, CACHE_FILE_NAME);
  let objects: S3Object[];
  let message: string;

  if (!ignoreCache && fs.existsSync(cacheFile)) {
    // Load the list from local file if it exists
    const cachedObjects: ListedS3Object[] = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    objects = cachedObjects.map(toS3Object);
    message = `Found ${objects.length} files in local cache`;
  } else {
    // Otherwise fetch all files from S3 and save the list locally (in case we need to restart the script)
    objects = (await listFilesInS3(config.aws.s3.bucket))!.map(toS3Object);
    message = `Found ${objects.length} files in S3. Saving list to local cache`;
    writeJSONFile(outputDir, CACHE_FILE_NAME, objects);
  }

  const oneWeekAgo = moment().subtract(1, 'week');
  const filteredList = objects
    // Filters out files that are already in the trash
    .filter(o => !o.Key.startsWith(S3_TRASH_PREFIX))
    // Filters out files recently uploaded (less than 1 week old to be safe) as they might not have been recorded yet
    .filter(o => moment(o.LastModified).isBefore(oneWeekAgo))
    // Some static files are not recorded in the database
    .filter(o => !IGNORED_FILES.includes(o.Key));

  logger.info(`${message} (${filteredList.length} non-trashed/non-ignored files to analyze)`);

  return filteredList;
};

const isNoSuchKeyError = (error: unknown): boolean => (error as { name?: string })?.name === 'NoSuchKey';

export const main = async (options: Options): Promise<Summary> => {
  const { dryRun, olderThan = 60, concurrency = 3, outputDir = 'output' } = options;
  const logPrefix = dryRun ? '[DRY RUN] ' : '';
  fs.mkdirSync(outputDir, { recursive: true });

  const allObjects = await getNonTrashedFilesFromS3({ ignoreCache: Boolean(options.ignoreCache), outputDir });
  const objects = options.onlyRootFolder ? allObjects.filter(o => !o.Key.includes('/')) : allObjects;
  const gracePeriodStart = moment().subtract(olderThan, 'days').toDate();
  const usages = await getS3ObjectsUsage(
    objects.map(o => o.Key),
    { inUseSince: gracePeriodStart },
  );

  const summary: Summary = {
    toTrash: [],
    trashed: [],
    inUse: [],
    softDeleted: [],
    recentlyDeleted: [],
    recorded: 0,
    missing: [],
    errors: [],
  };
  for (const [key, { status, deletedFileIds, lastDeletedAt, hasLiveReference, references }] of usages) {
    if (status === 'recorded') {
      summary.recorded++;
    } else if (status === 'inUse') {
      summary.inUse.push({ key, deletedFileIds, hasLiveReference, references });
    } else if (status === 'deleted' && lastDeletedAt && lastDeletedAt >= gracePeriodStart) {
      // Like a reference, a row deleted during the grace period still keeps its file: it may be restored
      summary.recentlyDeleted.push({ key, deletedFileIds, lastDeletedAt });
    } else if (status === 'deleted' && !options.includeSoftDeleted) {
      summary.softDeleted.push({ key, deletedFileIds });
    } else {
      summary.toTrash.push({ key, trashType: status, deletedFileIds });
    }
  }

  for (const { key, deletedFileIds, hasLiveReference, references } of summary.inUse) {
    const rows = deletedFileIds.length
      ? `soft-deleted uploaded files #${deletedFileIds.join(', #')}`
      : 'no uploaded file';
    const action = hasLiveReference ? ': record or restore it with record-existing-files.ts' : '';
    logger.warn(`Not trashing ${key} (${rows}), used by ${references.join(', ')}${action}`);
  }

  const softDeletedBefore = options.includeSoftDeleted
    ? ''
    : `, ${summary.softDeleted.length} soft-deleted before (kept, see --includeSoftDeleted)`;
  logger.info(
    `${summary.recorded} files with a live uploaded file, ${summary.inUse.length} in use without one, ` +
      `${summary.recentlyDeleted.length} soft-deleted less than ${olderThan} days ago (kept)${softDeletedBefore}`,
  );
  const reportFile = writeJSONFile(outputDir, 'files-to-delete.json', summary);
  logger.info(`${logPrefix}${summary.toTrash.length} files to trash, saved with the decisions to ${reportFile}`);

  if (dryRun) {
    logger.info('DRY_RUN is enabled, skipping actual trashing of files');
    return summary;
  }

  const bucket = config.aws.s3.bucket;
  const failures = await runTasks(
    summary.toTrash,
    async object => {
      try {
        await trashObjectFromS3({ bucket, key: object.key }, object.trashType);
        summary.trashed.push(object);
      } catch (e) {
        if (!isNoSuchKeyError(e)) {
          throw e;
        }

        summary.missing.push(object.key);
      }
    },
    { concurrency, progressLabel: 'Trashed' },
  );

  summary.errors = failures.map(({ item, error }) => ({ key: item.key, error: error?.message || String(error) }));
  for (const { key, error } of summary.errors) {
    logger.error(`Could not trash ${key}: ${error}`);
  }

  writeJSONFile(outputDir, 'files-to-delete.json', summary);
  logger.info(
    `Done: ${summary.trashed.length} files trashed, ${summary.missing.length} already gone, ${summary.errors.length} errors`,
  );

  return summary;
};

export const getProgram = () =>
  new Command()
    .description(
      'Moves to the trash folder the files of our bucket that the database does not need anymore. Dry run unless DRY_RUN=false.',
    )
    .option('--concurrency <number>', 'Number of concurrent requests to S3', parsePositiveInteger, 3)
    .option('--ignoreCache', 'Ignore local cache and fetch all files from S3')
    .option(
      '--includeSoftDeleted',
      'Also trash the files whose uploaded files are all soft deleted in the database, after the grace period',
    )
    .option('--onlyRootFolder', 'Only consider files in the root folder (no subfolders)')
    .option(
      '--olderThan <days>',
      'Keep the files whose uploaded files or references were deleted less than X days ago (the grace period)',
      parseDays,
      60,
    )
    .option('--ignoreDeprecation', 'Does nothing: kept for the commands written when the script had to be unlocked');

if (require.main === module) {
  const { concurrency, ignoreCache, includeSoftDeleted, onlyRootFolder, olderThan } = getProgram()
    .parse(process.argv)
    .opts();
  main({
    dryRun: process.env.DRY_RUN !== 'false',
    concurrency,
    ignoreCache,
    includeSoftDeleted,
    onlyRootFolder,
    olderThan,
  })
    .then(summary => {
      process.exit(summary.errors.length ? 1 : 0);
    })
    .catch(e => {
      console.error(e);
      process.exit(1);
    });
}
