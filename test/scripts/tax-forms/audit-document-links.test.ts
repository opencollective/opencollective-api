import { expect } from 'chai';
import config from 'config';

import { auditTaxFormDocumentLinks, TaxFormLinkAuditReason } from '../../../scripts/tax-forms/audit-document-links';
import ActivityTypes from '../../../server/constants/activities';
import { fakeActivity, fakeCollective, fakeLegalDocument, fakeOpenCollectiveS3URL } from '../../test-helpers/fake-data';

describe('scripts/tax-forms/audit-document-links', () => {
  const taxFormUrl = (key: string) => fakeOpenCollectiveS3URL({ bucket: config.taxForms.aws.s3.bucket, key });

  it('reports manually set, non-downloadable and foreign tax form links, and only removes the manual ones', async () => {
    const owner = await fakeCollective();
    const victim = await fakeCollective();
    const year = new Date().getFullYear();

    const valid = await fakeLegalDocument({
      CollectiveId: owner.id,
      year,
      documentLink: taxFormUrl(`US_TAX_FORM/${year}/Owner-${owner.id}.pdf`),
    });
    const external = await fakeLegalDocument({
      CollectiveId: owner.id,
      year: year - 1,
      documentLink: 'https://drive.google.com/whatever',
    });
    const notDownloadable = await fakeLegalDocument({
      CollectiveId: owner.id,
      year: year - 2,
      documentLink: taxFormUrl(`US_TAX_FORM/${year}/Victim-${victim.id}.pdf`),
    });
    const foreignOldDocument = await fakeLegalDocument({
      CollectiveId: owner.id,
      year: 2024,
      createdAt: new Date('2024-06-01'),
      documentLink: taxFormUrl(`US_TAX_FORM/2024/Victim-${victim.id}.pdf`),
    });
    const manualOldDocument = await fakeLegalDocument({
      CollectiveId: owner.id,
      year: 2023,
      createdAt: new Date('2024-06-01'),
      documentLink: taxFormUrl('US_TAX_FORM/2023/Victim.pdf'),
    });
    await fakeActivity({
      type: ActivityTypes.TAXFORM_RECEIVED,
      CollectiveId: owner.id,
      data: { isManual: true, document: { id: manualOldDocument.id } },
    });

    const dryRun = await auditTaxFormDocumentLinks();
    const reasonsById = Object.fromEntries(dryRun.map(result => [result.id, result.reasons]));
    expect(reasonsById[valid.id]).to.be.undefined;
    expect(reasonsById[external.id]).to.be.undefined;
    expect(reasonsById[notDownloadable.id]).to.deep.eq([TaxFormLinkAuditReason.NOT_DOWNLOADABLE]);
    expect(reasonsById[foreignOldDocument.id]).to.deep.eq([TaxFormLinkAuditReason.FOREIGN_ACCOUNT_ID]);
    expect(reasonsById[manualOldDocument.id]).to.deep.eq([TaxFormLinkAuditReason.MANUAL]);
    await manualOldDocument.reload();
    expect(manualOldDocument.documentLink).to.not.be.null; // Dry run

    await auditTaxFormDocumentLinks({ fix: true });
    await manualOldDocument.reload();
    expect(manualOldDocument.documentLink).to.be.null;
    expect(manualOldDocument.data.removedDocumentLink.documentLink).to.eq(taxFormUrl('US_TAX_FORM/2023/Victim.pdf'));
    for (const document of [valid, notDownloadable, foreignOldDocument]) {
      const previousLink = document.documentLink;
      await document.reload();
      expect(document.documentLink).to.eq(previousLink);
    }
  });
});
