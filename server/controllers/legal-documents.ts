import config from 'config';
import type express from 'express';

import MemberRoles from '../constants/roles';
import { idDecode } from '../graphql/v2/identifiers';
import { getFileWithMetadataFromS3 } from '../lib/awsS3';
import { EntityShortIdPrefix, isEntityPublicId } from '../lib/permalink/entity-map';
import SQLQueries from '../lib/queries';
import RateLimit from '../lib/rate-limit';
import { reportErrorToSentry, reportMessageToSentry } from '../lib/sentry';
import twoFactorAuthLib from '../lib/two-factor-authentication';
import { LegalDocument, RequiredLegalDocument, User } from '../models';

/**
 * User must be an admin of the host where the legal document is attached
 */
const hasPermissionToDownload = async (legalDocument: LegalDocument, remoteUser: User): Promise<boolean> => {
  const administratedCollectiveIds = Object.entries(remoteUser.rolesByCollectiveId!)
    .filter(([, roles]) => roles.some(role => role === MemberRoles.ADMIN || role === MemberRoles.ACCOUNTANT))
    .map(([collectiveId]) => Number(collectiveId));

  if (!administratedCollectiveIds.length) {
    return false;
  }

  const administratedHostRequiredLegalDocs = await RequiredLegalDocument.findAll({
    attributes: ['HostCollectiveId'],
    where: { HostCollectiveId: administratedCollectiveIds },
    raw: true,
  });

  if (!administratedHostRequiredLegalDocs.length) {
    return false;
  }

  const taxFormAccounts = await SQLQueries.getTaxFormsRequiredForAccounts({
    HostCollectiveId: administratedHostRequiredLegalDocs.map(doc => doc.HostCollectiveId),
    CollectiveId: legalDocument.CollectiveId,
    allTime: true,
  });

  return taxFormAccounts.has(legalDocument.CollectiveId);
};

export default {
  async download(req: express.Request, res: express.Response) {
    // Must be logged in
    if (!req.remoteUser) {
      return res.status(401).send({ message: 'Unauthorized' });
    } else if (req.userToken || req.personalToken) {
      return res
        .status(403)
        .send({ message: 'Unauthorized - OAuth and Personal Tokens are not allowed for this route' });
    }

    // Rate limit by user. Fail fast here, the download is registered after the 2FA check.
    const rateLimitKey = `legal-document-download-${req.remoteUser.id}`;
    const rateLimit = new RateLimit(rateLimitKey, config.limits.taxForms.downloadPerHour);
    if (await rateLimit.hasReachedLimit()) {
      return res.status(429).send({ message: 'Rate limit exceeded' });
    }

    // Parse ID
    const { id } = req.params as { id: string };

    let decodedId;
    if (isEntityPublicId(id, EntityShortIdPrefix.LegalDocument)) {
      decodedId = await LegalDocument.findOne({ where: { publicId: id }, attributes: ['id'] }).then(doc => doc?.id);
      if (!decodedId) {
        return res.status(404).send({ message: 'Legal document not found' });
      }
    } else {
      try {
        decodedId = idDecode(id, 'legal-document');
      } catch {
        return res.status(400).send({ message: 'Invalid id' });
      }
    }

    try {
      // Load & check legal document
      const legalDocument = await LegalDocument.findByPk(decodedId, {
        include: {
          association: 'collective',
          required: true,
        },
      });

      if (!legalDocument) {
        return res.status(404).send({ message: 'Legal document not found' });
      } else if (!(await hasPermissionToDownload(legalDocument, req.remoteUser))) {
        return res.status(403).send({ message: 'Unauthorized' });
      } else if (!(await twoFactorAuthLib.userHasTwoFactorAuthEnabled(req.remoteUser))) {
        return res.status(403).send({ message: 'Two-factor authentication required' });
      } else if (!(await legalDocument.canDownload())) {
        return res.status(403).send({ message: 'Document cannot be downloaded' });
      }

      // Check 2FA
      await twoFactorAuthLib.enforceForAccount(req, legalDocument.collective!, { alwaysAskForToken: true });

      // Register the download before fetching the file: the check above doesn't stop concurrent requests
      if (!(await rateLimit.registerCall())) {
        return res.status(429).send({ message: 'Rate limit exceeded' });
      }

      // Download associated file with `fetch`
      const { body: encryptedFileContent, metadata } = await getFileWithMetadataFromS3(legalDocument.documentLink);

      // Defense in depth: files uploaded by the platform are tagged with the owner's collective ID
      const fileCollectiveId = metadata?.collectiveid ?? metadata?.collectiveId;
      if (fileCollectiveId && !(await legalDocument.isOwnerOrMergedIntoOwner(Number(fileCollectiveId)))) {
        reportMessageToSentry('Legal document file does not belong to the document owner', {
          severity: 'error',
          extra: { legalDocumentId: legalDocument.id, CollectiveId: legalDocument.CollectiveId, fileCollectiveId },
        });
        return res.status(403).send({ message: 'Document cannot be downloaded' });
      }

      const decryptedFileContent = LegalDocument.decrypt(encryptedFileContent);
      return res.set('Content-Type', 'application/pdf').send(decryptedFileContent);
    } catch (error) {
      const { extensions } = error as {
        extensions?: { code?: string; supportedMethods?: unknown; authenticationOptions?: unknown };
      };
      if (extensions?.code === '2FA_REQUIRED') {
        return res.status(401).send({
          message: (error as Error).message,
          supportedMethods: extensions.supportedMethods,
          authenticationOptions: extensions.authenticationOptions,
        });
      } else if (extensions?.code === 'INVALID_2FA_CODE') {
        return res.status(401).send({ message: (error as Error).message });
      }

      reportErrorToSentry(error as Error, { req });
      return res.status(500).send({ message: 'Internal server error' });
    }
  },
};
