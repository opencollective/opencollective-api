/**
 * Makes sure that every file of our bucket still in use has a live `UploadedFiles` row. Reads all the references of
 * `FILE_REFERENCE_SOURCES` (`server/lib/uploaded-files.ts`) in one pass, grouped by URL (spelled as `UploadedFiles`
 * stores them, whatever the spelling of the references), then:
 * - records the referenced files that have no row at all (as soft-deleted if no reference is live)
 * - restores the soft-deleted rows that a live reference uses, when its kind allows it (`getKindToRestore`) and the
 *   file is still on S3. The others are reported.
 *
 * Dry run by default, run with `DRY_RUN=false` to write.
 */

import '../../server/env';

import { Command } from 'commander';
import { max, uniq } from 'lodash';
import PQueue from 'p-queue';
import { QueryTypes } from 'sequelize';

import { FileKind } from '../../server/constants/file-kind';
import { getFileInfoFromS3 } from '../../server/lib/awsS3';
import logger from '../../server/lib/logger';
import {
  FILE_REFERENCE_SOURCES,
  FileReference,
  getFileKindFromReferences,
  getFileReferencesQuery,
  getKindToRestore,
  sqlIsLiveFileReference,
} from '../../server/lib/uploaded-files';
import { parseToBoolean } from '../../server/lib/utils';
import models, { sequelize } from '../../server/models';
import { SUPPORTED_FILE_TYPES } from '../../server/models/UploadedFile';

/** A reference, as aggregated by `getReferencedURLsToFix` */
type ReferenceSummary = Pick<FileReference, 'kind' | 'UserId' | 'isStaleDraftCopy' | 'source' | 'sourceId'> & {
  deletedAt: string | null;
};

/** A URL of our bucket that is referenced, with its row when that row is soft-deleted */
type ReferencedURL = {
  url: string;
  id: number | null;
  kind: FileKind | null;
  deletedAt: Date | null;
  references: ReferenceSummary[];
};

type Options = {
  dryRun: boolean;
  concurrency?: number;
  /** Only the URLs referenced by a field that is not rich text */
  onlySimple?: boolean;
  /** Only the URLs referenced by a rich text field */
  onlyLongText?: boolean;
  /** `false` to only report the files that would be restored */
  restore?: boolean;
};

/** A URL, with where it is referenced: that is where to look, as it may be spelled differently there */
type SummaryEntry = { url: string; references: Array<Pick<ReferenceSummary, 'source' | 'sourceId'>> };

type Summary = {
  recorded: Array<SummaryEntry & { kind: FileKind; deletedAt: Date | null }>;
  restored: Array<SummaryEntry & { id: number; previousKind: FileKind; kind: FileKind }>;
  notRestored: Array<SummaryEntry & { id: number; reason: 'kindMismatch' | 'missingOnS3' | 'restoreDisabled' }>;
  skipped: Array<SummaryEntry & { reason: 'missingOnS3' | 'onlyStaleDraftCopies' }>;
  errors: Array<SummaryEntry & { error: Error }>;
};

const isLive = (reference: ReferenceSummary): boolean => reference.deletedAt === null && !reference.isStaleDraftCopy;

const getSummaryEntry = ({ url, references }: ReferencedURL): SummaryEntry => ({
  url,
  references: references.map(({ source, sourceId }) => ({ source, sourceId })),
});

const formatReferences = (references: ReferenceSummary[], limit = 5): string => {
  const formatted = references
    .slice(0, limit)
    .map(ref => `${ref.source} #${ref.sourceId}${ref.deletedAt ? ` (deleted ${ref.deletedAt})` : ''}`);
  return [...formatted, ...(references.length > limit ? [`${references.length - limit} more`] : [])].join(', ');
};

/** The referenced URLs that have no row, or a soft-deleted row with a live reference */
const getReferencedURLsToFix = async (): Promise<ReferencedURL[]> => {
  const references = getFileReferencesQuery();
  return sequelize.query<ReferencedURL>(
    `
      SELECT
        ref."url",
        uf."id",
        uf."kind",
        uf."deletedAt",
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'kind', ref."kind",
            'deletedAt', ref."deletedAt",
            'UserId', ref."UserId",
            'isStaleDraftCopy', ref."isStaleDraftCopy",
            'source', ref."source",
            'sourceId', ref."sourceId"
          )
          ORDER BY ref."source", ref."sourceId"
        ) AS "references"
      FROM (${references.sql}) ref
      LEFT JOIN "UploadedFiles" uf ON uf."url" = ref."url"
      WHERE uf."id" IS NULL OR uf."deletedAt" IS NOT NULL
      GROUP BY ref."url", uf."id"
      HAVING uf."id" IS NULL OR BOOL_OR(${sqlIsLiveFileReference('ref')})
      ORDER BY ref."url"
    `,
    { type: QueryTypes.SELECT, replacements: references.replacements },
  );
};

const isS3NotFoundError = (error: unknown): boolean => {
  const s3Error = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return s3Error?.name === 'NotFound' || s3Error?.$metadata?.httpStatusCode === 404;
};

export const main = async (options: Options): Promise<Summary> => {
  if (options.onlySimple && options.onlyLongText) {
    throw new Error('--onlySimple and --onlyLongText cannot be used together');
  }

  const { dryRun, restore = true } = options;
  const logPrefix = dryRun ? '[DRY RUN] ' : '';
  const summary: Summary = { recorded: [], restored: [], notRestored: [], skipped: [], errors: [] };
  const sourceTypes = new Map(
    Object.values(FILE_REFERENCE_SOURCES)
      .flat()
      .map(source => [source.name, source.type]),
  );

  // Decisions always look at all the references of a URL: the options only pick which URLs to fix
  const isSelected = ({ references }: ReferencedURL): boolean => {
    if (options.onlySimple) {
      return references.some(ref => sourceTypes.get(ref.source) !== 'richText');
    } else if (options.onlyLongText) {
      return references.some(ref => sourceTypes.get(ref.source) === 'richText');
    } else {
      return true;
    }
  };

  const recordFile = async (referencedURL: ReferencedURL): Promise<void> => {
    const { url, references } = referencedURL;
    // Stale copies of submitted drafts don't make a file needed, unless their expense is deleted
    const relevantReferences = references.filter(ref => !ref.isStaleDraftCopy || ref.deletedAt !== null);
    if (!relevantReferences.length) {
      logger.info(`Not recording ${url}: only referenced by submitted drafts (${formatReferences(references)})`);
      summary.skipped.push({ ...getSummaryEntry(referencedURL), reason: 'onlyStaleDraftCopies' });
      return;
    }

    const liveReferences = relevantReferences.filter(isLive);
    const kindReferences = liveReferences.length ? liveReferences : relevantReferences;
    const kind = getFileKindFromReferences(uniq(kindReferences.map(ref => ref.kind)));
    // The last deletion. Compared as dates: the JSON strings have fractions of seconds of varying lengths
    const deletedAt = liveReferences.length
      ? null
      : new Date(max(relevantReferences.map(ref => new Date(ref.deletedAt).getTime())));
    const CreatedByUserId =
      [...kindReferences, ...relevantReferences].find(ref => ref.kind === kind && ref.UserId)?.UserId ?? null;

    let fileInfo: Awaited<ReturnType<typeof getFileInfoFromS3>>;
    try {
      fileInfo = await getFileInfoFromS3(url);
    } catch (e) {
      if (isS3NotFoundError(e)) {
        logger.warn(`Not recording ${url} (${kind}) from ${formatReferences(references)}: not found on S3`);
        summary.skipped.push({ ...getSummaryEntry(referencedURL), reason: 'missingOnS3' });
        return;
      }

      throw e;
    }

    const status = deletedAt ? `deleted (${deletedAt.toISOString()})` : 'live';
    const message = `${kind} ${url} as ${fileInfo.ContentType}, ${status}, from ${formatReferences(references)}`;
    if (!dryRun) {
      const uploadedFile = await models.UploadedFile.create(
        {
          url,
          kind,
          CreatedByUserId,
          createdAt: fileInfo.LastModified,
          deletedAt,
          updatedAt: new Date(),
          fileName: null,
          fileSize: fileInfo.ContentLength,
          fileType: fileInfo.ContentType as (typeof SUPPORTED_FILE_TYPES)[number], // Not necessarily supported, but we still want to record everything
          data: { recordedFrom: 'scripts/uploaded-files/record-existing-files.ts' },
        },
        { validate: false }, // Skipping the validations to allow any `fileType`
      );
      logger.info(`Recorded ${message} with id #${uploadedFile.id}`);
    } else {
      logger.info(`${logPrefix}Would record ${message}`);
    }

    summary.recorded.push({ ...getSummaryEntry(referencedURL), kind, deletedAt });
  };

  const restoreFile = async (referencedURL: ReferencedURL): Promise<void> => {
    const { url, id, kind: currentKind, deletedAt, references } = referencedURL;
    const liveReferences = references.filter(isLive);
    const kind = getKindToRestore(currentKind, uniq(liveReferences.map(ref => ref.kind)));
    const description = `#${id} ${url} (${currentKind}, deleted ${deletedAt.toISOString()})`;
    if (!kind) {
      logger.warn(`Not restoring ${description}: its kind does not match ${formatReferences(liveReferences)}`);
      summary.notRestored.push({ ...getSummaryEntry(referencedURL), id, reason: 'kindMismatch' });
      return;
    } else if (!restore) {
      logger.warn(
        `Not restoring ${description} as ${kind} (--no-restore), used by ${formatReferences(liveReferences)}`,
      );
      summary.notRestored.push({ ...getSummaryEntry(referencedURL), id, reason: 'restoreDisabled' });
      return;
    }

    try {
      await getFileInfoFromS3(url);
    } catch (e) {
      if (isS3NotFoundError(e)) {
        logger.warn(`Not restoring ${description}: not found on S3, used by ${formatReferences(liveReferences)}`);
        summary.notRestored.push({ ...getSummaryEntry(referencedURL), id, reason: 'missingOnS3' });
        return;
      }

      throw e;
    }

    const message = `${description} as ${kind}, used by ${formatReferences(liveReferences)}`;
    if (!dryRun) {
      const restoredFiles = await sequelize.query(
        `
          UPDATE "UploadedFiles"
          SET
            "deletedAt" = NULL,
            "kind" = :kind,
            "updatedAt" = NOW(),
            "data" = COALESCE("data", '{}'::jsonb) || JSONB_BUILD_OBJECT(
              'restoredByRecordExistingFiles',
              JSONB_BUILD_OBJECT('at', NOW(), 'previousKind', "kind", 'previousDeletedAt', "deletedAt")
            )
          WHERE "id" = :id
          AND "deletedAt" IS NOT NULL
          RETURNING "id"
        `,
        { type: QueryTypes.SELECT, replacements: { id, kind } },
      );
      if (!restoredFiles.length) {
        logger.warn(`Not restoring ${description}: it changed while the script was running`);
        return;
      }

      logger.info(`Restored ${message}`);
    } else {
      logger.info(`${logPrefix}Would restore ${message}`);
    }

    summary.restored.push({ ...getSummaryEntry(referencedURL), id, previousKind: currentKind, kind });
  };

  logger.info('Looking for the referenced files that have no live row...');
  const referencedURLs = (await getReferencedURLsToFix()).filter(isSelected);
  logger.info(`Found ${referencedURLs.length} referenced files without a live row`);

  // Limits the concurrent requests to S3. Tasks never reject: errors are reported at the end.
  const queue = new PQueue({ concurrency: options.concurrency || 3 });
  for (const referencedURL of referencedURLs) {
    queue.add(async () => {
      try {
        await (referencedURL.id ? restoreFile(referencedURL) : recordFile(referencedURL));
      } catch (e) {
        const from = formatReferences(referencedURL.references);
        logger.error(`Error while processing ${referencedURL.url} (from ${from}): ${(e as Error)?.message}`);
        summary.errors.push({ ...getSummaryEntry(referencedURL), error: e as Error });
      }
    });
  }

  await queue.onIdle();
  logger.info(
    `${logPrefix}Done: ${summary.recorded.length} recorded, ${summary.restored.length} restored, ` +
      `${summary.notRestored.length} not restored, ${summary.skipped.length} skipped, ${summary.errors.length} errors`,
  );

  return summary;
};

export const getProgram = () =>
  new Command()
    .description(
      'Records the referenced files of our bucket that have no row, restores the soft-deleted ones still used. Dry run unless DRY_RUN=false.',
    )
    .option('--onlySimple', 'Only the files referenced by a field that is not rich text')
    .option('--onlyLongText', 'Only the files referenced by a rich text field')
    .option('--no-restore', 'Only report the soft-deleted files that would be restored')
    .option('--concurrency <number>', 'Number of concurrent requests to S3', '3');

if (require.main === module) {
  const options = getProgram().parse(process.argv).opts();
  main({
    dryRun: process.env.DRY_RUN ? parseToBoolean(process.env.DRY_RUN) : true,
    concurrency: parseInt(options.concurrency) || 3,
    onlySimple: options.onlySimple,
    onlyLongText: options.onlyLongText,
    restore: options.restore,
  })
    .then(summary => {
      process.exit(summary.errors.length ? 1 : 0);
    })
    .catch(e => {
      console.error(e);
      process.exit(1);
    });
}
