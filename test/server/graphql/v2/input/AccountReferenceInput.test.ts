import { expect } from 'chai';
import sinon from 'sinon';

import { generateLoaders } from '../../../../../server/graphql/loaders';
import { fetchAccountWithReference } from '../../../../../server/graphql/v2/input/AccountReferenceInput';
import { Collective } from '../../../../../server/models';
import { fakeCollective } from '../../../../test-helpers/fake-data';
import { makeRequest, resetTestDB } from '../../../../utils';

describe('server/graphql/v2/input/AccountReferenceInput', () => {
  let sandbox: sinon.SinonSandbox;

  before(async () => {
    await resetTestDB();
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('fetchAccountWithReference by slug', () => {
    it('returns the same account with or without loaders', async () => {
      const collective = await fakeCollective();
      const loaders = generateLoaders(makeRequest());
      const withoutLoaders = await fetchAccountWithReference({ slug: collective.slug });
      const withLoaders = await fetchAccountWithReference({ slug: collective.slug.toUpperCase() }, { loaders });
      expect(withoutLoaders.id).to.eq(collective.id);
      expect(withLoaders.id).to.eq(collective.id);
    });

    it('runs a single query when the same slug is referenced several times in a request', async () => {
      const [collectiveA, collectiveB] = await Promise.all([fakeCollective(), fakeCollective()]);
      const loaders = generateLoaders(makeRequest());
      const findAllSpy = sandbox.spy(Collective, 'findAll');
      const findOneSpy = sandbox.spy(Collective, 'findOne');

      const results = await Promise.all([
        fetchAccountWithReference({ slug: collectiveA.slug }, { loaders }),
        fetchAccountWithReference({ slug: collectiveA.slug }, { loaders }),
        fetchAccountWithReference({ slug: collectiveB.slug }, { loaders }),
      ]);
      // Loaded again later in the same request: served from the loader cache
      results.push(await fetchAccountWithReference({ slug: collectiveA.slug }, { loaders }));

      expect(results.map(c => c.id)).to.deep.eq([collectiveA.id, collectiveA.id, collectiveB.id, collectiveA.id]);
      expect(findAllSpy.callCount).to.eq(1);
      expect(findOneSpy.callCount).to.eq(0);
    });

    it('ignores deleted accounts and handles missing slugs', async () => {
      const deleted = await fakeCollective();
      await deleted.destroy();
      const loaders = generateLoaders(makeRequest());
      expect(await fetchAccountWithReference({ slug: deleted.slug }, { loaders })).to.not.exist;
      expect(await fetchAccountWithReference({ slug: 'this-slug-does-not-exist' }, { loaders })).to.not.exist;
      await expect(
        fetchAccountWithReference({ slug: 'this-slug-does-not-exist' }, { loaders, throwIfMissing: true }),
      ).to.be.rejectedWith('Account Not Found');

      // paranoid: false still returns deleted accounts (does not go through the loader)
      const result = await fetchAccountWithReference({ slug: deleted.slug }, { loaders, paranoid: false });
      expect(result.id).to.eq(deleted.id);
    });
  });
});
