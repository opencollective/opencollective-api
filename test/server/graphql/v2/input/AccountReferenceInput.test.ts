import { expect } from 'chai';
import sinon from 'sinon';

import { generateLoaders } from '../../../../../server/graphql/loaders';
import { fetchAccountWithReference } from '../../../../../server/graphql/v2/input/AccountReferenceInput';
import { sequelize } from '../../../../../server/models';
import { fakeCollective } from '../../../../test-helpers/fake-data';
import { makeRequest, resetTestDB } from '../../../../utils';

describe('server/graphql/v2/input/AccountReferenceInput', () => {
  before(async () => {
    await resetTestDB();
  });

  describe('fetchAccountWithReference', () => {
    it('batches lookups by slug when loaders are provided', async () => {
      const collective = await fakeCollective();
      const loaders = generateLoaders(makeRequest());
      const querySpy = sinon.spy(sequelize, 'query');
      let results;
      try {
        results = await Promise.all(
          [collective.slug, collective.slug.toUpperCase(), collective.slug].map(slug =>
            fetchAccountWithReference({ slug }, { loaders }),
          ),
        );
      } finally {
        querySpy.restore();
      }

      expect(querySpy.callCount).to.eq(1);
      results.forEach(result => expect(result.id).to.eq(collective.id));
    });

    it('returns the same account with or without loaders', async () => {
      const collective = await fakeCollective();
      const loaders = generateLoaders(makeRequest());
      const withLoaders = await fetchAccountWithReference({ slug: collective.slug }, { loaders });
      const withoutLoaders = await fetchAccountWithReference({ slug: collective.slug });
      expect(withLoaders.id).to.eq(collective.id);
      expect(withoutLoaders.id).to.eq(collective.id);
    });

    it('throws or returns null for missing or deleted accounts', async () => {
      const collective = await fakeCollective();
      await collective.destroy();
      const loaders = generateLoaders(makeRequest());
      expect(await fetchAccountWithReference({ slug: collective.slug }, { loaders })).to.be.null;
      await expect(
        fetchAccountWithReference({ slug: 'this-slug-does-not-exist' }, { loaders, throwIfMissing: true }),
      ).to.be.rejectedWith('Account Not Found');
      const withDeleted = await fetchAccountWithReference({ slug: collective.slug }, { loaders, paranoid: false });
      expect(withDeleted.id).to.eq(collective.id);
    });
  });
});
