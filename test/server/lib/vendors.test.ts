import { expect } from 'chai';
import { createSandbox } from 'sinon';

import { CollectiveType } from '../../../server/constants/collectives';
import { convertOrganizationToVendor } from '../../../server/lib/vendors';
import models from '../../../server/models';
import { fakeActiveHost, fakeOrganization, fakePaymentMethod, fakeUser } from '../../test-helpers/fake-data';

describe('server/lib/vendors', () => {
  const sandbox = createSandbox();
  afterEach(() => sandbox.restore());

  it('does not convert the organization when the activity cannot be recorded', async () => {
    const host = await fakeActiveHost();
    const organization = await fakeOrganization();
    sandbox.stub(models.Activity, 'create').rejects(new Error('Activity failure'));

    await expect(convertOrganizationToVendor(organization, host, { bySupport: true })).to.be.rejectedWith(
      'Activity failure',
    );
    expect((await models.Collective.findByPk(organization.id)).type).to.equal(CollectiveType.ORGANIZATION);
  });

  describe('convertOrganizationToVendor by support', () => {
    it('converts an organization without admins and keeps its creator', async () => {
      const host = await fakeActiveHost();
      const creator = await fakeUser();
      const organization = await fakeOrganization({ CreatedByUserId: creator.id });

      await convertOrganizationToVendor(organization, host, { bySupport: true });

      const reloaded = await models.Collective.findByPk(organization.id);
      expect(reloaded.type).to.equal(CollectiveType.VENDOR);
      expect(reloaded.ParentCollectiveId).to.equal(host.id);
      expect(reloaded.CreatedByUserId).to.equal(creator.id);
    });

    it('refuses an organization that has admins', async () => {
      const host = await fakeActiveHost();
      const organization = await fakeOrganization({ admin: await fakeUser() });

      await expect(convertOrganizationToVendor(organization, host, { bySupport: true })).to.be.rejectedWith(
        /has admins/,
      );
    });

    it('still applies the other safety checks, and writes nothing on a dry run', async () => {
      const host = await fakeActiveHost();
      const organization = await fakeOrganization();

      await convertOrganizationToVendor(organization, host, { bySupport: true, dryRun: true });
      expect((await organization.reload()).type).to.equal(CollectiveType.ORGANIZATION);

      await fakePaymentMethod({ CollectiveId: organization.id, saved: true });
      await expect(convertOrganizationToVendor(organization, host, { bySupport: true })).to.be.rejectedWith(
        /saved payment methods/,
      );
    });
  });
});
