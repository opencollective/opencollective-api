/**
 * One-off audit of the tax form links stored on legal documents, for links that were stored before
 * `LegalDocument.canDownload` bound S3 keys to the document owner.
 *
 * It reports documents whose link points to the tax forms bucket and:
 * - MANUAL: was set manually by a host admin (`TAXFORM_RECEIVED` activity with `isManual`). These links can't be
 *   set manually anymore, and they are the only way a host admin could point a document to another account's file.
 * - NOT_DOWNLOADABLE: is refused by `canDownload` (e.g. ambiguous link, or a key that belongs to another account).
 * - FOREIGN_ACCOUNT_ID: was created before keys included the account ID (so `canDownload` doesn't check it), but its
 *   key looks like it belongs to another account. Can be a false positive for names that end with digits.
 *
 * Usage: npm run script scripts/tax-forms/audit-document-links.ts [--fix]
 * With `--fix`, the links of MANUAL documents are removed (and kept in `data.removedDocumentLink`).
 */

import '../../server/env';

import { Command } from 'commander';
import { QueryTypes } from 'sequelize';

import ActivityTypes from '../../server/constants/activities';
import { parseS3Url } from '../../server/lib/awsS3';
import logger from '../../server/lib/logger';
import { getTaxFormS3KeyCollectiveId, getTaxFormsS3Bucket } from '../../server/lib/tax-forms';
import models, { Op, sequelize } from '../../server/models';

export enum TaxFormLinkAuditReason {
  MANUAL = 'MANUAL',
  NOT_DOWNLOADABLE = 'NOT_DOWNLOADABLE',
  FOREIGN_ACCOUNT_ID = 'FOREIGN_ACCOUNT_ID',
}

type TaxFormLinkAuditResult = {
  id: number;
  CollectiveId: number;
  createdAt: Date;
  documentLink: string;
  reasons: TaxFormLinkAuditReason[];
};

const getManuallySetDocumentIds = async (): Promise<Set<number>> => {
  const rows = await sequelize.query<{ documentId: string }>(
    `
    SELECT DISTINCT data -> 'document' ->> 'id' AS "documentId"
    FROM "Activities"
    WHERE type = :type
    AND (data ->> 'isManual')::boolean IS TRUE
    AND data -> 'document' ->> 'id' IS NOT NULL
  `,
    { type: QueryTypes.SELECT, replacements: { type: ActivityTypes.TAXFORM_RECEIVED } },
  );

  return new Set(rows.map(row => Number(row.documentId)));
};

export const auditTaxFormDocumentLinks = async ({ fix = false } = {}): Promise<TaxFormLinkAuditResult[]> => {
  const bucket = getTaxFormsS3Bucket();
  const manuallySetDocumentIds = await getManuallySetDocumentIds();
  const documents = await models.LegalDocument.findAll({
    where: { documentLink: { [Op.iLike]: `%${bucket}%` } },
    order: [['id', 'ASC']],
  });

  const results: TaxFormLinkAuditResult[] = [];
  for (const document of documents) {
    let parsed: { bucket: string; key: string };
    try {
      parsed = parseS3Url(document.documentLink);
    } catch {
      parsed = null;
    }

    if (parsed && parsed.bucket !== bucket) {
      continue; // e.g. a link to another bucket whose name contains the tax forms bucket name
    }

    const reasons: TaxFormLinkAuditReason[] = [];
    if (manuallySetDocumentIds.has(document.id)) {
      reasons.push(TaxFormLinkAuditReason.MANUAL);
    }

    if (!(await document.canDownload())) {
      reasons.push(TaxFormLinkAuditReason.NOT_DOWNLOADABLE);
    } else {
      const keyCollectiveId = parsed && getTaxFormS3KeyCollectiveId(parsed.key);
      if (keyCollectiveId && !(await document.isOwnerOrMergedIntoOwner(keyCollectiveId))) {
        reasons.push(TaxFormLinkAuditReason.FOREIGN_ACCOUNT_ID);
      }
    }

    if (!reasons.length) {
      continue;
    }

    results.push({
      id: document.id,
      CollectiveId: document.CollectiveId,
      createdAt: document.createdAt,
      documentLink: document.documentLink,
      reasons,
    });

    if (fix && reasons.includes(TaxFormLinkAuditReason.MANUAL)) {
      await document.update({
        documentLink: null,
        data: {
          ...document.data,
          removedDocumentLink: {
            documentLink: document.documentLink,
            reasons,
            removedAt: new Date().toISOString(),
          },
        },
      });
    }
  }

  return results;
};

const main = async () => {
  const program = new Command();
  program.option('--fix', 'Remove the links of documents whose tax form link was set manually');
  program.parse();
  const { fix } = program.opts();

  const results = await auditTaxFormDocumentLinks({ fix: Boolean(fix) });
  if (!results.length) {
    logger.info('No suspicious tax form links found');
    return;
  }

  for (const result of results) {
    logger.info(
      `LegalDocument #${result.id} (account #${result.CollectiveId}, created ${result.createdAt.toISOString()}): ${result.reasons.join(', ')} - ${result.documentLink}`,
    );
  }

  const manualCount = results.filter(result => result.reasons.includes(TaxFormLinkAuditReason.MANUAL)).length;
  logger.info(
    `${results.length} suspicious tax form links found. ${fix ? `Removed ${manualCount} manually set links.` : `Run with --fix to remove the ${manualCount} manually set links.`}`,
  );
};

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(e => {
      console.error(e);
      process.exit(1);
    });
}
