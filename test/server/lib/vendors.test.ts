import { expect } from 'chai';

import { CollectiveType } from '../../../server/constants/collectives';
import { convertOrganizationToVendor } from '../../../server/lib/vendors';
import models from '../../../server/models';
import { fakeActiveHost, fakeOrganization, fakePaymentMethod, fakeUser } from '../../test-helpers/fake-data';

describe('server/lib/vendors', () => {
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
