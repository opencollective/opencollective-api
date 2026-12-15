/**
 * Makes sure that every file of our bucket still in use has a live `UploadedFiles` row. Reads all the references of
 * `FILE_REFERENCE_SOURCES` (`server/lib/uploaded-files.ts`) in one pass, grouped by URL (spelled as `UploadedFiles`
 * stores them, whatever the spelling of the references), then:
 * - records the referenced files that have no row at all (as soft-deleted if no reference is live), one row per S3
 *   object: S3 decodes the key from the path of the URL, so several URLs can point at the same object
 *   (`getKeyFromOpenCollectiveS3BucketURL`). A URL is not recorded when a row, soft-deleted or not, already points at
 *   its object with another URL, nor when another URL of its object is recorded: the first in URL order with a live
 *   reference outside rich text, else the first in URL order. The owner of a recorded row (`CreatedByUserId`) only
 *   comes from references outside rich text, whose writes are checked.
 * - restores the soft-deleted rows that a live reference uses, when its kind allows it (`getKindToRestore`) and the
 *   file is still on S3. For protected kinds (`isProtectedFileKind`), only the references that the API reads count:
 *   outside rich text, with the URL written exactly as the row stores it.
 * The files that are not recorded or restored are reported.
 *
 * Dry run by default, run with `DRY_RUN=false` to write.
 */

import '../../server/env';

import { Command } from 'commander';
import { max, sortBy, uniq } from 'lodash';
import PQueue from 'p-queue';
import { QueryTypes } from 'sequelize';

import { FileKind } from '../../server/constants/file-kind';
import { getFileInfoFromS3, getKeyFromOpenCollectiveS3BucketURL } from '../../server/lib/awsS3';
import logger from '../../server/lib/logger';
import {
  FILE_REFERENCE_SOURCES,
  FileReference,
  getFileKindFromReferences,
  getFileReferencesQuery,
  getKindToRestore,
  isProtectedFileKind,
  sqlIsLiveFileReference,
} from '../../server/lib/uploaded-files';
import models, { sequelize } from '../../server/models';
import { SUPPORTED_FILE_TYPES } from '../../server/models/UploadedFile';

/** A reference, as aggregated by `getReferencedURLsToFix` */
type ReferenceSummary = Pick<
  FileReference,
  'kind' | 'UserId' | 'isStaleDraftCopy' | 'isStoredSpelling' | 'source' | 'sourceId'
> & {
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

type FileRow = { id: number; url: string; deletedAt: Date | null };

/** Why a URL is not recorded: the S3 object it points at has a row with another URL, or gets one */
type SameObjectDecision =
  { reason: 'sameKeyAsUploadedFile'; files: FileRow[] } | { reason: 'sameKeyAsAnotherURL'; recordedURL: string };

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
  /** `noExactReference`: a protected kind whose live references are all in rich text or spell its URL another way */
  notRestored: Array<
    SummaryEntry & { id: number; reason: 'kindMismatch' | 'noExactReference' | 'missingOnS3' | 'restoreDisabled' }
  >;
  /**
   * `sameKeyAsUploadedFile`: rows (`uploadedFileIds`) point at the same S3 object with another URL.
   * `sameKeyAsAnotherURL`: another URL of the same S3 object (`recordedURL`) is recorded in its place.
   */
  skipped: Array<
    SummaryEntry &
      (
        | { reason: 'missingOnS3' | 'onlyStaleDraftCopies' }
        | { reason: 'sameKeyAsUploadedFile'; uploadedFileIds: number[] }
        | { reason: 'sameKeyAsAnotherURL'; recordedURL: string }
      )
  >;
  errors: Array<SummaryEntry & { error: Error }>;
};

const PAGE_SIZE = 10000;

const SOURCE_TYPES = new Map(
  Object.values(FILE_REFERENCE_SOURCES)
    .flat()
    .map(source => [source.name, source.type]),
);

const isFromRichText = (reference: ReferenceSummary): boolean => SOURCE_TYPES.get(reference.source) === 'richText';

const isLive = (reference: ReferenceSummary): boolean => reference.deletedAt === null && !reference.isStaleDraftCopy;

/** Stale copies of submitted drafts don't make a file needed, unless their expense is deleted */
const getRelevantReferences = (references: ReferenceSummary[]): ReferenceSummary[] =>
  references.filter(ref => !ref.isStaleDraftCopy || ref.deletedAt !== null);

const isToRecord = ({ id, references }: ReferencedURL): boolean => !id && getRelevantReferences(references).length > 0;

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
            'isStoredSpelling', ref."isStoredSpelling",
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

/**
 * The rows of `UploadedFiles`, soft-deleted ones included, that point at the S3 objects of `keys`, by key. The table
 * is read page by page, keeping only these rows.
 */
const getUploadedFilesByKey = async (keys: ReadonlySet<string>): Promise<Map<string, FileRow[]>> => {
  const filesByKey = new Map<string, FileRow[]>();
  let fileCount = 0;
  let afterId = 0;
  let files: FileRow[];
  do {
    files = await sequelize.query<FileRow>(
      `SELECT "id", "url", "deletedAt" FROM "UploadedFiles" WHERE "id" > :afterId ORDER BY "id" LIMIT :limit`,
      { type: QueryTypes.SELECT, replacements: { afterId, limit: PAGE_SIZE } },
    );
    for (const file of files) {
      const key = getKeyFromOpenCollectiveS3BucketURL(file.url);
      if (key !== null && keys.has(key)) {
        filesByKey.set(key, [...(filesByKey.get(key) || []), file]);
      }
    }

    fileCount += files.length;
    afterId = files.at(-1)?.id;
  } while (files.length === PAGE_SIZE);

  logger.info(`Read ${fileCount} uploaded files`);
  return filesByKey;
};

/**
 * Keeps one row per S3 object: S3 decodes the key from the path of the URL, so URLs that spell it differently (e.g.
 * `%28` and `(`) point at the same object. Returns, with why, the URLs of `urlsToRecord` not to record:
 * - those whose object already has a row, soft-deleted or not, with another URL
 * - when several of them point at an object without a row, all but one: the first in URL order with a live reference
 *   outside rich text (the API looks files up by the URLs of these fields), else the first in URL order
 */
const getSameObjectDecisions = async (urlsToRecord: ReferencedURL[]): Promise<Map<string, SameObjectDecision>> => {
  const urlsByKey = new Map<string, ReferencedURL[]>();
  for (const referencedURL of urlsToRecord) {
    const key = getKeyFromOpenCollectiveS3BucketURL(referencedURL.url);
    if (key !== null) {
      urlsByKey.set(key, [...(urlsByKey.get(key) || []), referencedURL]);
    }
  }

  logger.info(`Looking for the rows of the S3 objects of ${urlsToRecord.length} files to record...`);
  const filesByKey = await getUploadedFilesByKey(new Set(urlsByKey.keys()));
  const decisions = new Map<string, SameObjectDecision>();
  for (const [key, referencedURLs] of urlsByKey) {
    const files = filesByKey.get(key);
    if (files) {
      for (const { url } of referencedURLs) {
        decisions.set(url, { reason: 'sameKeyAsUploadedFile', files });
      }
    } else if (referencedURLs.length > 1) {
      const sortedURLs = sortBy(referencedURLs, 'url'); // Whatever the collation of the database
      const recorded =
        sortedURLs.find(({ references }) => references.some(ref => isLive(ref) && !isFromRichText(ref))) ??
        sortedURLs[0];
      for (const { url } of sortedURLs) {
        if (url !== recorded.url) {
          decisions.set(url, { reason: 'sameKeyAsAnotherURL', recordedURL: recorded.url });
        }
      }
    }
  }

  return decisions;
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

  // Decisions always look at all the references of a URL: the options only pick which URLs to fix
  const isSelected = ({ references }: ReferencedURL): boolean => {
    if (options.onlySimple) {
      return references.some(ref => !isFromRichText(ref));
    } else if (options.onlyLongText) {
      return references.some(isFromRichText);
    } else {
      return true;
    }
  };

  const recordFile = async (
    referencedURL: ReferencedURL,
    sameObject: SameObjectDecision | undefined,
  ): Promise<void> => {
    const { url, references } = referencedURL;
    const relevantReferences = getRelevantReferences(references);
    if (!relevantReferences.length) {
      logger.info(`Not recording ${url}: only referenced by submitted drafts (${formatReferences(references)})`);
      summary.skipped.push({ ...getSummaryEntry(referencedURL), reason: 'onlyStaleDraftCopies' });
      return;
    } else if (sameObject?.reason === 'sameKeyAsUploadedFile') {
      const files = sameObject.files
        .map(file => `#${file.id} ${file.url}${file.deletedAt ? ' (deleted)' : ''}`)
        .join(', ');
      logger.warn(
        `Not recording ${url} from ${formatReferences(references)}: its S3 object has a row with another URL, ${files}`,
      );
      const uploadedFileIds = sameObject.files.map(file => file.id);
      summary.skipped.push({ ...getSummaryEntry(referencedURL), reason: 'sameKeyAsUploadedFile', uploadedFileIds });
      return;
    } else if (sameObject?.reason === 'sameKeyAsAnotherURL') {
      const { recordedURL } = sameObject;
      logger.info(
        `Not recording ${url} from ${formatReferences(references)}: its S3 object is recorded with ${recordedURL}`,
      );
      summary.skipped.push({ ...getSummaryEntry(referencedURL), reason: 'sameKeyAsAnotherURL', recordedURL });
      return;
    }

    const liveReferences = relevantReferences.filter(isLive);
    const kindReferences = liveReferences.length ? liveReferences : relevantReferences;
    const kind = getFileKindFromReferences(uniq(kindReferences.map(ref => ref.kind)));
    // The last deletion. Compared as dates: the JSON strings have fractions of seconds of varying lengths
    const deletedAt = liveReferences.length
      ? null
      : new Date(max(relevantReferences.map(ref => new Date(ref.deletedAt).getTime())));
    // Only from the references whose writes are checked: not rich text (drafts have no user)
    const CreatedByUserId =
      [...kindReferences, ...relevantReferences].find(ref => ref.kind === kind && ref.UserId && !isFromRichText(ref))
        ?.UserId ?? null;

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
    const description = `#${id} ${url} (${currentKind}, deleted ${deletedAt.toISOString()})`;
    const liveReferences = references.filter(isLive);
    // The API finds the files of protected kinds by their exact URL, in the fields that are not rich text: the other
    // references would not make it serve the file again
    const usedBy = isProtectedFileKind(currentKind)
      ? liveReferences.filter(ref => ref.isStoredSpelling && !isFromRichText(ref))
      : liveReferences;
    if (!usedBy.length) {
      logger.warn(
        `Not restoring ${description}: no live reference outside rich text spells its URL as stored, ` +
          `used by ${formatReferences(liveReferences)}`,
      );
      summary.notRestored.push({ ...getSummaryEntry(referencedURL), id, reason: 'noExactReference' });
      return;
    }

    const kind = getKindToRestore(currentKind, uniq(usedBy.map(ref => ref.kind)));
    if (!kind) {
      logger.warn(`Not restoring ${description}: its kind does not match ${formatReferences(usedBy)}`);
      summary.notRestored.push({ ...getSummaryEntry(referencedURL), id, reason: 'kindMismatch' });
      return;
    } else if (!restore) {
      logger.warn(`Not restoring ${description} as ${kind} (--no-restore), used by ${formatReferences(usedBy)}`);
      summary.notRestored.push({ ...getSummaryEntry(referencedURL), id, reason: 'restoreDisabled' });
      return;
    }

    try {
      await getFileInfoFromS3(url);
    } catch (e) {
      if (isS3NotFoundError(e)) {
        logger.warn(`Not restoring ${description}: not found on S3, used by ${formatReferences(usedBy)}`);
        summary.notRestored.push({ ...getSummaryEntry(referencedURL), id, reason: 'missingOnS3' });
        return;
      }

      throw e;
    }

    const message = `${description} as ${kind}, used by ${formatReferences(usedBy)}`;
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
  const allReferencedURLs = await getReferencedURLsToFix();
  const referencedURLs = allReferencedURLs.filter(isSelected);
  logger.info(`Found ${referencedURLs.length} referenced files without a live row`);
  // Taken from all the URLs to record, so that the options don't change which URL of an S3 object is recorded
  const sameObjectDecisions = referencedURLs.some(isToRecord)
    ? await getSameObjectDecisions(allReferencedURLs.filter(isToRecord))
    : new Map<string, SameObjectDecision>();

  // Limits the concurrent requests to S3. Tasks never reject: errors are reported at the end.
  const queue = new PQueue({ concurrency: options.concurrency || 3 });
  for (const referencedURL of referencedURLs) {
    queue.add(async () => {
      try {
        await (referencedURL.id
          ? restoreFile(referencedURL)
          : recordFile(referencedURL, sameObjectDecisions.get(referencedURL.url)));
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
      'Records the referenced files of our bucket that have no row, one row per S3 object, and restores the soft-deleted ones still used (protected kinds: by their exact URL, outside rich text). Dry run unless DRY_RUN=false.',
    )
    .option('--onlySimple', 'Only the files referenced by a field that is not rich text')
    .option('--onlyLongText', 'Only the files referenced by a rich text field')
    .option('--no-restore', 'Only report the soft-deleted files that would be restored')
    .option('--concurrency <number>', 'Number of concurrent requests to S3', '3');

if (require.main === module) {
  const options = getProgram().parse(process.argv).opts();
  main({
    dryRun: process.env.DRY_RUN !== 'false', // Any other value, a typo included, keeps the dry run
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
