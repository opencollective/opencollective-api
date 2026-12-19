import { expect } from 'chai';
import sinon from 'sinon';

import { CollectiveType } from '../../../server/constants/collectives';
import ExpenseStatus from '../../../server/constants/expense-status';
import ExpenseType from '../../../server/constants/expense-type';
import models from '../../../server/models';
import { getOrCreateVendor, persistVirtualCardTransaction } from '../../../server/paymentProviders/utils';
import {
  fakeActiveHost,
  fakeCollective,
  fakeExpense,
  fakeUser,
  fakeVendor,
  fakeVirtualCard,
} from '../../test-helpers/fake-data';
import { waitForBackgroundQueries } from '../../test-helpers/wait-for-background-queries';
import * as utils from '../../utils';

const NETWORK_ID = '3433223';
const NAME = 'Public Mobile';
// The slug derived from the network ID and name above
const NAME_SLUG = 'public-mobile-d4fccc';

/** A vendor as created by the system before the merchant was stored on it: no parent and no creator */
const fakeLegacyMerchantVendor = (slug: string) =>
  models.Collective.create({ type: CollectiveType.VENDOR, name: NAME, slug });

describe('server/paymentProviders/utils', () => {
  beforeEach(() => utils.resetTestDB());

  describe('getOrCreateVendor', () => {
    const expectSystemVendor = vendor => {
      expect(vendor.type).to.eq(CollectiveType.VENDOR);
      expect(vendor.ParentCollectiveId).to.not.exist;
      expect(vendor.CreatedByUserId).to.not.exist;
      expect(vendor.data.virtualCardMerchant).to.deep.eq({ networkId: NETWORK_ID, name: NAME });
    };

    it('creates a system vendor that stores the merchant, then reuses it', async () => {
      const vendor = await getOrCreateVendor(NETWORK_ID, NAME);
      expectSystemVendor(vendor);
      expect(vendor.slug).to.eq(NAME_SLUG);
      expect((await getOrCreateVendor(NETWORK_ID, NAME)).id).to.eq(vendor.id);
    });

    it('finds the vendor by its stored merchant, even if its slug changed', async () => {
      const vendor = await getOrCreateVendor(NETWORK_ID, NAME);
      await vendor.update({ slug: 'renamed-vendor' });
      expect((await getOrCreateVendor(NETWORK_ID, NAME)).id).to.eq(vendor.id);
    });

    it('creates one vendor per merchant name for the same network ID', async () => {
      const vendor = await getOrCreateVendor(NETWORK_ID, NAME);
      const otherVendor = await getOrCreateVendor(NETWORK_ID, 'Another merchant');
      expect(otherVendor.id).to.not.eq(vendor.id);
    });

    for (const [label, slug] of [
      ['name based', NAME_SLUG],
      ['network ID', NETWORK_ID],
    ]) {
      it(`reuses an existing system vendor with the ${label} slug and stores the merchant on it`, async () => {
        const legacyVendor = await fakeLegacyMerchantVendor(slug);
        const vendor = await getOrCreateVendor(NETWORK_ID, NAME);
        expect(vendor.id).to.eq(legacyVendor.id);
        expectSystemVendor(await vendor.reload());
      });
    }

    it('does not give a vendor that already has a merchant to another one', async () => {
      const legacyVendor = await fakeLegacyMerchantVendor(NETWORK_ID);
      await getOrCreateVendor(NETWORK_ID, NAME);
      const otherVendor = await getOrCreateVendor(NETWORK_ID, 'Another merchant');
      expect(otherVendor.id).to.not.eq(legacyVendor.id);
    });

    it('gives a vendor to a single merchant when concurrent calls try to claim it', async () => {
      const legacyVendor = await fakeLegacyMerchantVendor(NETWORK_ID);
      const names = [NAME, 'Another merchant'];
      const vendors = await Promise.all(names.map(name => getOrCreateVendor(NETWORK_ID, name)));
      expect(vendors[0].id).to.not.eq(vendors[1].id);
      expect(vendors.map(vendor => vendor.id)).to.include(legacyVendor.id);
      for (const [index, name] of names.entries()) {
        expect((await getOrCreateVendor(NETWORK_ID, name)).id).to.eq(vendors[index].id);
      }
    });

    it('uses the merchant vendor created while it was claiming an older one', async () => {
      await fakeLegacyMerchantVendor(NETWORK_ID);
      const findAll = models.Collective.findAll.bind(models.Collective);
      let concurrentVendor;
      const stub = sinon.stub(models.Collective, 'findAll').callsFake(async options => {
        const vendors = await findAll(options);
        // `findOne` also goes through `findAll`, only act on the lookup by slugs
        if (!options.where?.['slug']) {
          return vendors;
        }
        concurrentVendor = await models.Collective.create({
          type: CollectiveType.VENDOR,
          name: NAME,
          slug: 'concurrent-vendor',
          data: { virtualCardMerchant: { networkId: NETWORK_ID, name: NAME } },
        });
        return vendors;
      });

      try {
        expect((await getOrCreateVendor(NETWORK_ID, NAME)).id).to.eq(concurrentVendor.id);
      } finally {
        stub.restore();
      }
    });

    const otherAccounts = {
      'a collective': (slug: string) => fakeCollective({ slug }),
      'a vendor created by a user': async (slug: string) =>
        models.Collective.create({
          type: CollectiveType.VENDOR,
          name: NAME,
          slug,
          CreatedByUserId: (await fakeUser()).id,
        }),
      'a fiscal host vendor': (slug: string) => fakeVendor({ slug }),
    };

    for (const [label, createAccount] of Object.entries(otherAccounts)) {
      for (const [slugLabel, slug] of [
        ['name based', NAME_SLUG],
        ['network ID', NETWORK_ID],
      ]) {
        it(`does not use ${label} with the ${slugLabel} slug as the merchant vendor`, async () => {
          const account = await createAccount(slug);
          const vendor = await getOrCreateVendor(NETWORK_ID, NAME);
          expect(vendor.id).to.not.eq(account.id);
          expectSystemVendor(vendor);
          expect((await account.reload()).slug).to.eq(slug);
          expect((await getOrCreateVendor(NETWORK_ID, NAME)).id).to.eq(vendor.id);
        });
      }
    }

    for (const [label, takenSlug] of [
      ['free', null],
      ['taken', NAME_SLUG],
    ]) {
      it(`creates a single vendor for concurrent calls when the slug is ${label}`, async () => {
        if (takenSlug) {
          await fakeCollective({ slug: takenSlug });
        }
        const vendors = await Promise.all([1, 2, 3].map(() => getOrCreateVendor(NETWORK_ID, NAME)));
        expect(new Set(vendors.map(vendor => vendor.id)).size).to.eq(1);
        expect(await models.Collective.count({ where: { type: CollectiveType.VENDOR } })).to.eq(1);
      });
    }
  });

  describe('persistVirtualCardTransaction', () => {
    // Activities are recorded in the background
    after(waitForBackgroundQueries);

    it('sets the merchant vendor as payee when settling an authorized charge', async () => {
      const host = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const virtualCard = await fakeVirtualCard({
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        UserId: (await fakeUser()).id,
      });
      virtualCard.collective = collective;
      virtualCard.host = host;
      const processingExpense = await fakeExpense({
        CollectiveId: collective.id,
        FromCollectiveId: (await fakeCollective()).id,
        VirtualCardId: virtualCard.id,
        type: ExpenseType.CHARGE,
        status: ExpenseStatus.PROCESSING,
        amount: 50000,
        currency: 'USD',
        data: { authorizationId: 'iauth_1' },
      });

      await persistVirtualCardTransaction(virtualCard, {
        id: 'ipi_charge',
        fromAuthorizationId: 'iauth_1',
        amount: 50000,
        currency: 'USD',
        vendorProviderId: NETWORK_ID,
        vendorName: NAME,
        incurredAt: new Date(),
      });

      const vendor = await getOrCreateVendor(NETWORK_ID, NAME);
      await processingExpense.reload();
      expect(processingExpense.status).to.eq(ExpenseStatus.PAID);
      expect(processingExpense.FromCollectiveId).to.eq(vendor.id);
      expect(await vendor.getBalance()).to.eq(50000);
    });

    it('records the charge and its refund on a system vendor, not on another account with a matching slug', async () => {
      const host = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const otherAccount = await fakeCollective({ slug: NETWORK_ID });
      const virtualCard = await fakeVirtualCard({
        CollectiveId: collective.id,
        HostCollectiveId: host.id,
        UserId: (await fakeUser()).id,
      });
      virtualCard.collective = collective;
      virtualCard.host = host;
      const transaction = {
        amount: 50000,
        currency: 'USD',
        vendorProviderId: NETWORK_ID,
        vendorName: NAME,
        incurredAt: new Date(),
      };

      const expense = await persistVirtualCardTransaction(virtualCard, { ...transaction, id: 'ipi_charge' });
      const vendor = await models.Collective.findByPk(expense.FromCollectiveId);
      expect(vendor.id).to.not.eq(otherAccount.id);
      expect(vendor.type).to.eq(CollectiveType.VENDOR);
      expect(await otherAccount.getBalance()).to.eq(0);

      await persistVirtualCardTransaction(virtualCard, { ...transaction, id: 'ipi_refund', isRefund: true });
      expect(await vendor.getBalance()).to.eq(0);
      expect(await collective.getBalance()).to.eq(0);
      expect(await models.Transaction.count({ where: { CollectiveId: otherAccount.id } })).to.eq(0);
    });
  });
});
