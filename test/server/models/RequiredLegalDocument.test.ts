import { expect } from 'chai';

import { SupportedCurrency } from '../../../server/constants/currencies';
import type { Collective as CollectiveModel, RequiredLegalDocument } from '../../../server/models';
import models from '../../../server/models';
import { LEGAL_DOCUMENT_TYPE } from '../../../server/models/LegalDocument';
import * as utils from '../../utils';

const { Collective } = models;

/**
 * The `hostCollective` association is registered in `models/index.ts` but not declared on the
 * `RequiredLegalDocument` model type.
 */
const getHostCollective = (doc: RequiredLegalDocument) =>
  (doc as RequiredLegalDocument & { getHostCollective: () => Promise<CollectiveModel> }).getHostCollective();

describe('server/models/RequiredLegalDocument', () => {
  // globals to be set in the before hooks.
  let hostCollective: CollectiveModel;

  const hostCollectiveData = {
    slug: 'myhost',
    name: 'myhost',
    currency: 'USD' as SupportedCurrency,
    tags: ['#brusselstogether'],
    tiers: [
      {
        name: 'backer',
        range: [2, 100],
        interval: 'monthly',
      },
      {
        name: 'sponsor',
        range: [100, 100000],
        interval: 'yearly',
      },
    ],
  };

  beforeEach(async () => await utils.resetTestDB());
  beforeEach(async () => {
    hostCollective = await Collective.create(hostCollectiveData);
  });

  it('it can be found via its host collective', async () => {
    const requiredDoc = Object.assign(
      {},
      {
        HostCollectiveId: hostCollective.id,
      },
    );
    const doc = await models.RequiredLegalDocument.create(requiredDoc);

    const retrievedDocs = await hostCollective.getRequiredLegalDocuments();

    expect(retrievedDocs[0].id).to.eq(doc.id);
  });

  it('it can get its associated host collective', async () => {
    const requiredDoc = Object.assign(
      {},
      {
        HostCollectiveId: hostCollective.id,
      },
    );
    const doc = await models.RequiredLegalDocument.create(requiredDoc);

    const retrievedHost = await getHostCollective(doc);

    expect(retrievedHost.id).to.eq(hostCollective.id);
  });

  it("it can't be created if the HostCollectiveId is null", async () => {
    const requiredDoc = Object.assign(
      {},
      {
        HostCollectiveId: null,
      },
    );
    expect(models.RequiredLegalDocument.create(requiredDoc)).to.be.rejected;
  });

  it('can be created and has expected values', async () => {
    const requiredDoc = Object.assign(
      {},
      {
        HostCollectiveId: hostCollective.id,
      },
    );
    const doc = await models.RequiredLegalDocument.create(requiredDoc);
    expect(doc.documentType).to.eq(LEGAL_DOCUMENT_TYPE.US_TAX_FORM);
  });
});
