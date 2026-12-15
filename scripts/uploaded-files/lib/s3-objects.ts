/**
 * Helpers shared by the scripts that clean our bucket (`trash-legacy-files-in-s3.ts`, `empty-trash.ts`): what the
 * database still says of its objects, and how to act on many of them.
 */

import fs from 'fs';
import path from 'path';

import { InvalidArgumentError } from 'commander';
import PQueue from 'p-queue';
import { QueryTypes } from 'sequelize';

import { getKeyFromOpenCollectiveS3BucketURL } from '../../../server/lib/awsS3';
import logger from '../../../server/lib/logger';
import {
  createFileReferencesTable,
  FILE_REFERENCES_TABLE,
  sqlIsFileReferenceInUse,
  sqlIsLiveFileReference,
} from '../../../server/lib/uploaded-files';
import { sequelize } from '../../../server/models';

/**
 * What the database says of an object of our bucket, by `status`:
 * - `recorded`: a live row of `UploadedFiles` points at it
 * - `inUse`: no live row, but a reference uses it: live (stale draft copies included) or deleted since the grace date
 * - `deleted`: its rows are all soft-deleted and no reference uses it
 * - `neverRecorded`: no row, and no reference uses it
 */
type S3ObjectUsage = {
  status: 'recorded' | 'inUse' | 'deleted' | 'neverRecorded';
  /** The soft-deleted rows that point at it */
  deletedFileIds: number[];
  /** When the last of `deletedFileIds` was soft-deleted (`null` without any): a `deleted` object has no live row since */
  lastDeletedAt: Date | null;
  /** `inUse` only: a reference makes the file needed, so `record-existing-files.ts` would record or restore it */
  hasLiveReference: boolean;
  /** `inUse` only: the first references that use it, for the reports */
  references: string[];
};

const PAGE_SIZE = 10000;
const MAX_REFERENCES = 3;

type FileRow = { id: number; url: string; deletedAt: Date | null };

/** The references in use of a URL */
type ReferencedURL = { url: string; hasLiveReference: boolean; references: string[] };

/**
 * Reads what the database says of each object of `keys` (see `S3ObjectUsage`). Rows and references point at objects by
 * URL, and one key is written in several ways in URLs: they are matched by the key they point at
 * (`getKeyFromOpenCollectiveS3BucketURL`). The tables are read page by page, keeping only what concerns `keys`.
 *
 * @param inUseSince references deleted since this date still use their file (the grace period)
 */
export const getS3ObjectsUsage = async (
  keys: Iterable<string>,
  { inUseSince }: { inUseSince: Date },
): Promise<Map<string, S3ObjectUsage>> => {
  const usages = new Map<string, S3ObjectUsage>();
  for (const key of keys) {
    usages.set(key, {
      status: 'neverRecorded',
      deletedFileIds: [],
      lastDeletedAt: null,
      hasLiveReference: false,
      references: [],
    });
  }

  if (!usages.size) {
    return usages;
  }

  const transaction = await sequelize.transaction();
  try {
    let fileCount = 0;
    let afterId = 0;
    let files: FileRow[];
    do {
      files = await sequelize.query<FileRow>(
        `SELECT "id", "url", "deletedAt" FROM "UploadedFiles" WHERE "id" > :afterId ORDER BY "id" LIMIT :limit`,
        { type: QueryTypes.SELECT, replacements: { afterId, limit: PAGE_SIZE }, transaction },
      );
      for (const file of files) {
        const usage = usages.get(getKeyFromOpenCollectiveS3BucketURL(file.url));
        if (usage && !file.deletedAt) {
          usage.status = 'recorded';
        } else if (usage && file.deletedAt) {
          usage.deletedFileIds.push(file.id);
          if (!usage.lastDeletedAt || file.deletedAt > usage.lastDeletedAt) {
            usage.lastDeletedAt = file.deletedAt;
          }

          usage.status = usage.status === 'neverRecorded' ? 'deleted' : usage.status;
        }
      }

      fileCount += files.length;
      afterId = files.at(-1)?.id;
    } while (files.length === PAGE_SIZE);

    logger.info(`Read ${fileCount} uploaded files`);
    if ([...usages.values()].every(usage => usage.status === 'recorded')) {
      return usages;
    }

    // The references in use, by URL. Those of objects that have a live row don't matter.
    await createFileReferencesTable(transaction);
    let urlCount = 0;
    let afterURL = '';
    let urls: ReferencedURL[];
    do {
      urls = await sequelize.query<ReferencedURL>(
        `
          SELECT
            ref."url",
            BOOL_OR(${sqlIsLiveFileReference('ref')}) AS "hasLiveReference",
            (ARRAY_AGG(
              ref."source" || ' #' || ref."sourceId" || CASE
                WHEN ref."deletedAt" IS NOT NULL
                THEN ' (deleted on ' || TO_CHAR(ref."deletedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ')'
                WHEN ref."isStaleDraftCopy" THEN ' (stale draft copy)'
                ELSE ''
              END
              ORDER BY ref."deletedAt" DESC NULLS FIRST, ref."isStaleDraftCopy", ref."source", ref."sourceId"
            ))[1:${MAX_REFERENCES}] AS "references"
          FROM "${FILE_REFERENCES_TABLE}" ref
          WHERE ref."url" > :afterURL
          AND ${sqlIsFileReferenceInUse('ref', 'inUseSince')}
          GROUP BY ref."url"
          ORDER BY ref."url"
          LIMIT :limit
        `,
        { type: QueryTypes.SELECT, replacements: { afterURL, inUseSince, limit: PAGE_SIZE }, transaction },
      );
      for (const { url, hasLiveReference, references } of urls) {
        const usage = usages.get(getKeyFromOpenCollectiveS3BucketURL(url));
        if (usage && usage.status !== 'recorded') {
          usage.status = 'inUse';
          usage.hasLiveReference ||= hasLiveReference;
          usage.references.push(...references.slice(0, Math.max(0, MAX_REFERENCES - usage.references.length)));
        }
      }

      urlCount += urls.length;
      afterURL = urls.at(-1)?.url;
    } while (urls.length === PAGE_SIZE);

    logger.info(`Read ${urlCount} URLs used by references`);
  } finally {
    // Nothing was written: this only drops the temporary table
    await transaction.rollback();
  }

  return usages;
};

/**
 * Runs `task` for each item, `concurrency` at a time, logging the progress. A failing task does not stop the others:
 * the failures are returned.
 */
export const runTasks = async <T>(
  items: readonly T[],
  task: (item: T) => Promise<void>,
  { concurrency, progressLabel }: { concurrency: number; progressLabel: string },
): Promise<Array<{ item: T; error: Error }>> => {
  const queue = new PQueue({ concurrency });
  const failures: Array<{ item: T; error: Error }> = [];
  let done = 0;
  for (const item of items) {
    queue.add(async () => {
      try {
        await task(item);
      } catch (error) {
        failures.push({ item, error: error as Error });
      }

      done++;
      if (done % 100 === 0 || done === items.length) {
        logger.info(`${progressLabel} ${done}/${items.length} (${((done / items.length) * 100).toFixed(2)}%)`);
      }
    });
  }

  await queue.onIdle();
  return failures;
};

/**
 * Writes `content` as JSON to `fileName` in `outputDir`, created if missing. Returns the path of the file.
 *
 * Without indentation, to keep the files small: they can list every object of the bucket, millions of them, and
 * `JSON.stringify` cannot return more than about 500 million characters.
 */
export const writeJSONFile = (outputDir: string, fileName: string, content: unknown): string => {
  fs.mkdirSync(outputDir, { recursive: true });
  const filePath = path.join(outputDir, fileName);
  fs.writeFileSync(filePath, JSON.stringify(content));
  return filePath;
};

/** Parses the number of days of a command line option */
export const parseDays = (value: string): number => {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError('Expected a number of days.');
  }

  return parseInt(value, 10);
};

/** Parses the positive integer of a command line option */
export const parsePositiveInteger = (value: string): number => {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }

  return parseInt(value, 10);
};
