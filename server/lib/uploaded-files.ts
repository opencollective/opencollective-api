import assert from 'assert';

import config from 'config';
import { escapeRegExp, minBy } from 'lodash';
import type { Transaction } from 'sequelize';

import { FileKind } from '../constants/file-kind';
import { sequelize } from '../models';

import { getOpenCollectiveS3BucketURLPrefix } from './images';

/**
 * A place where a file of our bucket can be referenced. `sql` is a SELECT returning, for each reference:
 * - `url` (text): the referenced URL, as written. `getFileReferencesQuery` keeps those of our bucket and spells them
 *   as `UploadedFiles` stores them
 * - `deletedAt` (timestamptz): `NULL` while the reference is live, else when it stopped being live, the deletion of a
 *   parent included (e.g. an item of a deleted expense)
 * - `UserId` (integer): who created the file, when known
 * - `isStaleDraftCopy` (boolean): a file left in `Expense.data` by a draft that was since submitted (see `FileReference`)
 * - `UploadedFileId` (integer): for foreign keys, the linked `UploadedFiles` row
 * - `sourceId` (integer): the id of the referencing row in its table
 */
type FileReferenceSource = {
  /** Where the reference is, for logs and reports */
  name: string;
  /** `url`: a column or JSON value holding a URL; `richText`: images of an HTML field; `foreignKey`: an `UploadedFileId` */
  type: 'url' | 'richText' | 'foreignKey';
  sql: string;
};

/** A row of `getFileReferencesQuery` (and of the `FILE_REFERENCES_TABLE` table) */
export type FileReference = {
  /**
   * A URL of our bucket, spelled as `UploadedFiles` stores them (`getOpenCollectiveS3BucketURLPrefix`) whatever the
   * spelling of the reference, so that it can be compared with `UploadedFiles.url`. The key is left as written.
   */
  url: string;
  /**
   * Whether the reference writes `url` exactly so: always for foreign keys, whose URL is the one of their row, else
   * when it uses the scheme and host that `UploadedFiles` stores. The API looks files up by exact URL: it only finds the
   * row of a reference written this way.
   */
  isStoredSpelling: boolean;
  /** The kind of file this use implies */
  kind: FileKind;
  /**
   * `NULL` while the reference is live. Otherwise, when it stopped being live: `LEAST(item."deletedAt",
   * expense."deletedAt")` for expense items, the expense's `deletedAt` for attached files, invoices and draft files.
   */
  deletedAt: Date | null;
  UserId: number | null;
  /**
   * The draft files of an expense (`Expense.data.items`, `attachedFiles`, `invoiceFile`) are only used while it is a
   * `DRAFT`: submitted drafts keep stale copies there. They don't make a file needed (record, restore, kind) but they
   * still keep it from being trashed: see `sqlIsLiveFileReference` and `sqlIsFileReferenceInUse`.
   */
  isStaleDraftCopy: boolean;
  /** For `foreignKey` sources, the `UploadedFiles` row they link (soft-deleted rows included). `url` is its URL. */
  UploadedFileId: number | null;
  /** `FileReferenceSource.name` */
  source: string;
  /** The id of the referencing row in its table (e.g. `ExpenseItems.id`, or `Expenses.id` for draft files) */
  sourceId: number;
};

/*
 * /!\ The tables, columns and JSON keys below are interpolated into SQL: they must stay constants of this file, never
 * user input. Values (our bucket's URL prefix, kinds, source names) go through `replacements`.
 */

/** References in a column (or JSON value) holding a URL, live while their row (`t`, paranoid) is not deleted */
const urlFieldSQL = (table: string, urlSQL: string, userIdSQL = 'NULL::integer') => `
  SELECT ${urlSQL} AS "url", t."deletedAt", ${userIdSQL} AS "UserId", FALSE AS "isStaleDraftCopy",
    NULL::integer AS "UploadedFileId", t."id" AS "sourceId"
  FROM "${table}" t
`;

/**
 * References in the `<img src="...">` of an HTML field, live while their row (`t`, paranoid) is not deleted. The
 * `ILIKE` on the bucket name spares the regular expression to the rows that have no file of our bucket.
 */
const richTextFieldSQL = (table: string, htmlSQL: string, userIdSQL = 'NULL::integer') => `
  SELECT (img."captures")[1] AS "url", t."deletedAt", ${userIdSQL} AS "UserId", FALSE AS "isStaleDraftCopy",
    NULL::integer AS "UploadedFileId", t."id" AS "sourceId"
  FROM "${table}" t
  CROSS JOIN LATERAL regexp_matches(${htmlSQL}, :fileRefImgSrcRegex, 'g') AS img("captures")
  WHERE ${htmlSQL} ILIKE :fileRefBucketLike
`;

/** References by foreign key, soft-deleted files included, live while their row (`t`, paranoid) is not deleted */
const foreignKeySQL = (table: string, column: string) => `
  SELECT uf."url", t."deletedAt", uf."CreatedByUserId" AS "UserId", FALSE AS "isStaleDraftCopy",
    uf."id" AS "UploadedFileId", t."id" AS "sourceId"
  FROM "${table}" t
  INNER JOIN "UploadedFiles" uf ON uf."id" = t."${column}"
`;

/**
 * Files of an array of `Expense.data`. Guarded with `jsonb_typeof`, as a malformed value would make
 * `jsonb_array_elements` throw.
 */
const expenseDraftArraySQL = (key: 'items' | 'attachedFiles') => `
  SELECT element."value"->>'url' AS "url", e."deletedAt", NULL::integer AS "UserId",
    e."status" IS DISTINCT FROM 'DRAFT' AS "isStaleDraftCopy", NULL::integer AS "UploadedFileId", e."id" AS "sourceId"
  FROM "Expenses" e
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(e."data"->'${key}') = 'array' THEN e."data"->'${key}' ELSE '[]'::jsonb END
  ) AS element("value")
  WHERE jsonb_typeof(e."data"->'${key}') = 'array'
`;

/**
 * Every place a file of our bucket can be referenced, by the kind of file each use implies. A new kind must say how
 * it is referenced here, with an empty list if nothing references it.
 *
 * Left out on purpose: history tables and activities (snapshots, not uses), `Updates.image` (no longer written nor
 * served) and rich text fields whose sanitizer drops images (policies, expense notes, accounting categories...).
 */
export const FILE_REFERENCE_SOURCES: Record<FileKind, readonly FileReferenceSource[]> = {
  ACCOUNT_AVATAR: [{ name: 'Collectives.image', type: 'url', sql: urlFieldSQL('Collectives', 't."image"') }],
  ACCOUNT_BANNER: [
    { name: 'Collectives.backgroundImage', type: 'url', sql: urlFieldSQL('Collectives', 't."backgroundImage"') },
  ],
  RECEIPT_EMBEDDED_IMAGE: [
    {
      name: 'Collectives.settings.invoice.templates.*.embeddedImage',
      type: 'url',
      sql: `
        SELECT template."value"->>'embeddedImage' AS "url", t."deletedAt", NULL::integer AS "UserId",
          FALSE AS "isStaleDraftCopy", NULL::integer AS "UploadedFileId", t."id" AS "sourceId"
        FROM "Collectives" t
        CROSS JOIN LATERAL jsonb_each(
          CASE WHEN jsonb_typeof(t."settings"->'invoice'->'templates') = 'object'
          THEN t."settings"->'invoice'->'templates' ELSE '{}'::jsonb END
        ) AS template("name", "value")
        WHERE jsonb_typeof(t."settings"->'invoice'->'templates') = 'object'
      `,
    },
  ],
  ACCOUNT_LONG_DESCRIPTION: [
    {
      name: 'Collectives.longDescription',
      type: 'richText',
      sql: richTextFieldSQL('Collectives', 't."longDescription"'),
    },
  ],
  ACCOUNT_CUSTOM_EMAIL: [
    {
      name: 'Collectives.settings.customEmailMessage',
      type: 'richText',
      sql: richTextFieldSQL('Collectives', `t."settings"->>'customEmailMessage'`),
    },
  ],
  TIER_LONG_DESCRIPTION: [
    { name: 'Tiers.longDescription', type: 'richText', sql: richTextFieldSQL('Tiers', 't."longDescription"') },
  ],
  UPDATE: [
    {
      name: 'Updates.html',
      type: 'richText',
      sql: richTextFieldSQL('Updates', 't."html"', 'COALESCE(t."LastEditedByUserId", t."CreatedByUserId")'),
    },
  ],
  COMMENT: [
    { name: 'Comments.html', type: 'richText', sql: richTextFieldSQL('Comments', 't."html"', 't."CreatedByUserId"') },
  ],
  CUSTOM_PAYMENT_METHOD_TEMPLATE: [
    {
      name: 'ManualPaymentProviders.instructions',
      type: 'richText',
      sql: richTextFieldSQL('ManualPaymentProviders', 't."instructions"'),
    },
  ],
  EXPENSE_ITEM: [
    {
      name: 'ExpenseItems.url',
      type: 'url',
      sql: `
        SELECT item."url", LEAST(item."deletedAt", e."deletedAt") AS "deletedAt", item."CreatedByUserId" AS "UserId",
          FALSE AS "isStaleDraftCopy", NULL::integer AS "UploadedFileId", item."id" AS "sourceId"
        FROM "ExpenseItems" item
        INNER JOIN "Expenses" e ON e."id" = item."ExpenseId"
      `,
    },
    {
      // Grant descriptions keep images (see `sanitizeExpenseItemDescription`): pasted from other places, the editor
      // does not upload any
      name: 'ExpenseItems.description',
      type: 'richText',
      sql: `
        SELECT (img."captures")[1] AS "url", LEAST(item."deletedAt", e."deletedAt") AS "deletedAt",
          item."CreatedByUserId" AS "UserId", FALSE AS "isStaleDraftCopy", NULL::integer AS "UploadedFileId",
          item."id" AS "sourceId"
        FROM "ExpenseItems" item
        INNER JOIN "Expenses" e ON e."id" = item."ExpenseId"
        CROSS JOIN LATERAL regexp_matches(item."description", :fileRefImgSrcRegex, 'g') AS img("captures")
        WHERE item."description" ILIKE :fileRefBucketLike
      `,
    },
    { name: 'Expenses.data.items[].url', type: 'url', sql: expenseDraftArraySQL('items') },
  ],
  EXPENSE_ATTACHED_FILE: [
    {
      // Not paranoid, and kept when their expense is deleted
      name: 'ExpenseAttachedFiles.url',
      type: 'url',
      sql: `
        SELECT file."url", e."deletedAt", file."CreatedByUserId" AS "UserId", FALSE AS "isStaleDraftCopy",
          NULL::integer AS "UploadedFileId", file."id" AS "sourceId"
        FROM "ExpenseAttachedFiles" file
        INNER JOIN "Expenses" e ON e."id" = file."ExpenseId"
      `,
    },
    { name: 'Expenses.data.attachedFiles[].url', type: 'url', sql: expenseDraftArraySQL('attachedFiles') },
  ],
  EXPENSE_INVOICE: [
    { name: 'Expenses.InvoiceFileId', type: 'foreignKey', sql: foreignKeySQL('Expenses', 'InvoiceFileId') },
    {
      name: 'Expenses.data.invoiceFile.url',
      type: 'url',
      sql: `
        SELECT e."data"->'invoiceFile'->>'url' AS "url", e."deletedAt", NULL::integer AS "UserId",
          e."status" IS DISTINCT FROM 'DRAFT' AS "isStaleDraftCopy", NULL::integer AS "UploadedFileId",
          e."id" AS "sourceId"
        FROM "Expenses" e
      `,
    },
  ],
  TRANSACTIONS_CSV_EXPORT: [
    {
      name: 'ExportRequests.UploadedFileId',
      type: 'foreignKey',
      sql: foreignKeySQL('ExportRequests', 'UploadedFileId'),
    },
    {
      // Legacy: not written anymore
      name: 'ExportRequests.data.url',
      type: 'url',
      sql: urlFieldSQL('ExportRequests', `t."data"->>'url'`, 't."CreatedByUserId"'),
    },
  ],
  AGREEMENT_ATTACHMENT: [
    { name: 'Agreements.UploadedFileId', type: 'foreignKey', sql: foreignKeySQL('Agreements', 'UploadedFileId') },
  ],
  TRANSACTIONS_IMPORT: [
    {
      name: 'TransactionsImports.UploadedFileId',
      type: 'foreignKey',
      sql: foreignKeySQL('TransactionsImports', 'UploadedFileId'),
    },
  ],
};

/** Escapes the wildcards of a `LIKE` pattern (`\` is the default escape character) */
const escapeLikePattern = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

const getRequiredBucketURLPrefix = (): string => {
  const prefix = getOpenCollectiveS3BucketURLPrefix();
  if (!prefix) {
    // Without it, no reference could be found and every file would look unused
    throw new Error('No S3 bucket is configured: cannot tell which URLs are files of our bucket');
  }

  return prefix;
};

/**
 * A `LIKE` pattern matching the URLs of our bucket, as `UploadedFiles` stores them. Throws when no bucket is
 * configured.
 */
export const getBucketURLLikePattern = (): string => `${escapeLikePattern(getRequiredBucketURLPrefix())}%`;

/** `text` in a regular expression, matched whatever the case of its letters */
const anyCase = (text: string): string =>
  escapeRegExp(text).replace(/[a-z]/gi, letter => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);

/**
 * A regular expression (Postgres) matching the start of the URLs of our bucket, up to the `/` before the key.
 *
 * On AWS, it also matches the other spellings of these URLs that older data holds, as they reach the same objects:
 * their scheme can be `https:`, `http:` or omitted (`//`), and their host, matched whatever its case, can be
 * - `<bucket>.s3.us-west-1.amazonaws.com` (the one `UploadedFiles` stores), `<bucket>.s3-us-west-1.amazonaws.com` or
 *   `<bucket>.s3.amazonaws.com`
 * - `s3.us-west-1.amazonaws.com`, `s3-us-west-1.amazonaws.com` or `s3.amazonaws.com`, followed by `/<bucket>`: S3
 *   reads a bucket name in a path as written, so this one is case-sensitive
 */
const getBucketURLStartRegExp = (prefix: string): string => {
  const bucket: string = config.aws.s3.bucket;
  if (prefix !== `https://${bucket}.s3.us-west-1.amazonaws.com/`) {
    return escapeRegExp(prefix); // A local S3 server (path-style), whose URLs have only been spelled this way
  }

  const s3Host = `${anyCase('s3')}(?:[.-]${anyCase('us-west-1')})?\\.${anyCase('amazonaws.com')}`;
  const virtualHosted = `${anyCase(bucket)}\\.${s3Host}`;
  const pathStyle = `${s3Host}/${escapeRegExp(bucket)}`;
  return `(?:${anyCase('http')}[sS]?:)?//(?:${virtualHosted}|${pathStyle})/`;
};

/**
 * A query returning every reference (`FileReference`) to a file of our bucket, from all the sources of
 * `FILE_REFERENCE_SOURCES`, with the `replacements` it needs (their names start with `fileRef`). It has no trailing
 * semicolon, to be wrapped by the caller: in a sub-query, or in a temporary table (`createFileReferencesTable`) since
 * it reads large tables. Throws when no bucket is configured.
 *
 * The URLs of the references are spelled as `UploadedFiles` stores them: other spellings of our bucket's URLs (see
 * `getBucketURLStartRegExp`) get the scheme and host of `getOpenCollectiveS3BucketURLPrefix`, and `isStoredSpelling`
 * says which references were written so. The data is not changed.
 */
export const getFileReferencesQuery = (): { sql: string; replacements: Record<string, string> } => {
  const prefix = getRequiredBucketURLPrefix();
  const urlStartRegExp = getBucketURLStartRegExp(prefix);
  const replacements: Record<string, string> = {
    fileRefUrlLike: `${escapeLikePattern(prefix)}%`,
    // Every spelling has the bucket name, in the host or in the path
    fileRefBucketLike: `%${escapeLikePattern(config.aws.s3.bucket)}%`,
    fileRefUrlStartRegex: `^${urlStartRegExp}`,
    fileRefUrlPrefix: prefix.replace(/\\/g, '\\\\'), // `\` is special in the replacement of `regexp_replace`
    fileRefImgSrcRegex: `src="(${urlStartRegExp}[^"]+)"`,
  };

  const selects: string[] = [];
  for (const [kind, sources] of Object.entries(FILE_REFERENCE_SOURCES)) {
    for (const source of sources) {
      const index = selects.length;
      replacements[`fileRefKind${index}`] = kind;
      replacements[`fileRefSource${index}`] = source.name;
      // A foreign key gives the URL of its `UploadedFiles` row: it must stay equal to it
      const urlSQL =
        source.type === 'foreignKey' ? '"url"' : 'regexp_replace("url", :fileRefUrlStartRegex, :fileRefUrlPrefix)';
      selects.push(`
        SELECT
          "url", "url" = "writtenUrl" AS "isStoredSpelling", :fileRefKind${index}::text AS "kind", "deletedAt", "UserId",
          "isStaleDraftCopy", "UploadedFileId", :fileRefSource${index}::text AS "source", "sourceId"
        FROM (
          SELECT
            ${urlSQL} AS "url", "url" AS "writtenUrl", "deletedAt", "UserId", "isStaleDraftCopy", "UploadedFileId",
            "sourceId"
          FROM (${source.sql}) AS "reference"
          WHERE "url" ILIKE :fileRefBucketLike
        ) AS "canonicalReference"
        WHERE "url" LIKE :fileRefUrlLike
      `);
    }
  }

  return { sql: selects.join(' UNION ALL '), replacements };
};

/** The temporary table filled by `createFileReferencesTable` */
export const FILE_REFERENCES_TABLE = 'uploaded_file_references';

/**
 * Stores `getFileReferencesQuery` in the temporary table `FILE_REFERENCES_TABLE`, indexed on `url`, for the queries of
 * `transaction` (a temporary table belongs to its connection). It is dropped when the transaction ends.
 */
export const createFileReferencesTable = async (transaction: Transaction): Promise<void> => {
  assert(transaction, 'The temporary table of references needs a transaction');
  const { sql, replacements } = getFileReferencesQuery();
  await sequelize.query(`CREATE TEMPORARY TABLE "${FILE_REFERENCES_TABLE}" ON COMMIT DROP AS ${sql}`, {
    replacements,
    transaction,
  });
  await sequelize.query(`CREATE INDEX ON "${FILE_REFERENCES_TABLE}" ("url")`, { transaction });
  await sequelize.query(`ANALYZE "${FILE_REFERENCES_TABLE}"`, { transaction }); // Not done automatically for temporary tables
};

const assertSQLName = (name: string): void => {
  assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), `Invalid SQL name: ${name}`);
};

/**
 * SQL condition on the reference aliased `alias`: it makes its file needed (record, restore, kind), being live and not
 * a stale draft copy.
 */
export const sqlIsLiveFileReference = (alias: string): string => {
  assertSQLName(alias);
  return `(${alias}."deletedAt" IS NULL AND NOT ${alias}."isStaleDraftCopy")`;
};

/**
 * SQL condition on the reference aliased `alias`: it keeps its file in use, so the file must not be deleted. That is
 * when it is live, stale draft copies included, or was deleted since the date given in the replacement named
 * `sinceReplacement` (the grace period).
 */
export const sqlIsFileReferenceInUse = (alias: string, sinceReplacement: string): string => {
  assertSQLName(alias);
  assertSQLName(sinceReplacement);
  return `(${alias}."deletedAt" IS NULL OR ${alias}."deletedAt" >= :${sinceReplacement})`;
};

/**
 * How much each use of a file matters, from 1 (most). A file used in several ways takes the kind of its most important
 * use: expense files first, then the other files only shown through `/api/files`, then the public ones.
 */
const FILE_KIND_PRIORITY: Record<FileKind, number> = {
  EXPENSE_INVOICE: 1,
  EXPENSE_ATTACHED_FILE: 2,
  EXPENSE_ITEM: 3,
  TRANSACTIONS_CSV_EXPORT: 4,
  AGREEMENT_ATTACHMENT: 5,
  TRANSACTIONS_IMPORT: 6,
  ACCOUNT_AVATAR: 7,
  ACCOUNT_BANNER: 8,
  RECEIPT_EMBEDDED_IMAGE: 9,
  ACCOUNT_LONG_DESCRIPTION: 10,
  ACCOUNT_CUSTOM_EMAIL: 11,
  TIER_LONG_DESCRIPTION: 12,
  UPDATE: 13,
  COMMENT: 14,
  CUSTOM_PAYMENT_METHOD_TEMPLATE: 15,
};

/** All the kinds, most important first */
export const FILE_KINDS_BY_PRIORITY = (Object.keys(FILE_KIND_PRIORITY) as FileKind[]).sort(
  (a, b) => FILE_KIND_PRIORITY[a] - FILE_KIND_PRIORITY[b],
);

const EXPENSE_FILE_KINDS: readonly FileKind[] = ['EXPENSE_INVOICE', 'EXPENSE_ATTACHED_FILE', 'EXPENSE_ITEM'];

const isExpenseFileKind = (kind: FileKind): boolean => EXPENSE_FILE_KINDS.includes(kind);

/**
 * The kinds whose files are served through `/api/files` rather than by their S3 URL, as the `url` getter of
 * `UploadedFile` does
 */
const PROTECTED_FILE_KINDS: readonly FileKind[] = [
  ...EXPENSE_FILE_KINDS,
  'TRANSACTIONS_CSV_EXPORT',
  'AGREEMENT_ATTACHMENT',
  'TRANSACTIONS_IMPORT',
];

export const isProtectedFileKind = (kind: FileKind): boolean => PROTECTED_FILE_KINDS.includes(kind);

/**
 * The kind of a file given the kinds of its live references: its current kind if one of them has it, else the most
 * important of them (`FILE_KIND_PRIORITY`). `null` without references.
 */
export const getFileKindFromReferences = (
  referenceKinds: readonly FileKind[],
  currentKind?: FileKind | null,
): FileKind | null => {
  if (currentKind && referenceKinds.includes(currentKind)) {
    return currentKind;
  }

  return minBy(referenceKinds, kind => FILE_KIND_PRIORITY[kind]) ?? null;
};

/**
 * The kind to restore a soft-deleted file with, given the kinds of its live references, or `null` when it must stay
 * deleted: a restore keeps the kind of the file, or changes it only between expense kinds. A file of another kind
 * (e.g. an export) was deleted on purpose, an expense reference does not bring it back.
 */
export const getKindToRestore = (currentKind: FileKind, liveReferenceKinds: readonly FileKind[]): FileKind | null => {
  const kind = getFileKindFromReferences(liveReferenceKinds, currentKind);
  if (kind === currentKind || (kind && isExpenseFileKind(currentKind) && isExpenseFileKind(kind))) {
    return kind;
  }

  return null;
};
