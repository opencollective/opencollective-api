import { expect } from 'chai';
import config from 'config';
import { repeat, uniq } from 'lodash';
import type { CreationAttributes } from 'sequelize';
import { createSandbox, SinonSandbox, SinonSpy, SinonStub } from 'sinon';

import { expenseStatus, roles } from '../../../server/constants';
import { CollectiveType } from '../../../server/constants/collectives';
import { Service } from '../../../server/constants/connected-account';
import { SupportedCurrency } from '../../../server/constants/currencies';
import FEATURE from '../../../server/constants/feature';
import status from '../../../server/constants/order-status';
import { PAYMENT_METHOD_SERVICE, PAYMENT_METHOD_TYPE } from '../../../server/constants/paymentMethods';
import plans from '../../../server/constants/plans';
import POLICIES, { Policies } from '../../../server/constants/policies';
import { TransactionKind } from '../../../server/constants/transaction-kind';
import { NotFound } from '../../../server/graphql/errors';
import { getFxRate } from '../../../server/lib/currency';
import emailLib from '../../../server/lib/email';
import * as ImagesLib from '../../../server/lib/images';
import type { SpamAnalysisReport } from '../../../server/lib/spam';
import type { Expense, PaymentMethod, PayoutMethod, Transaction as TransactionModel } from '../../../server/models';
import models, { Collective as CollectiveModel, sequelize, User as UserModel } from '../../../server/models';
import { PayoutMethodTypes } from '../../../server/models/PayoutMethod';
import type { Location } from '../../../server/types/Location';
import {
  fakeActiveHost,
  fakeCollective,
  fakeConnectedAccount,
  fakeEvent,
  fakeExpense,
  fakeHost,
  fakeIncognitoProfile,
  fakeMember,
  fakeOrder,
  fakeOrganization,
  fakePaymentMethod,
  fakePayoutMethod,
  fakeProject,
  fakeTransaction,
  fakeUser,
  multiple,
  randStr,
} from '../../test-helpers/fake-data';
import * as utils from '../../utils';

const { Transaction, Collective, User, Member } = models;

/**
 * `location` payloads are validated by the model: these fixtures are intentionally invalid.
 * `geoLocationLatLong` is not part of the `Location` type but is written by `setLocation`.
 */
type CollectiveLocationFixture = Location & { geoLocationLatLong?: unknown };
const locationData = (location: CollectiveLocationFixture) => location;

/** `getExpenses` declares required positional parameters that can all be omitted. */
type CollectiveWithExpenses = {
  getExpenses: (status?: string | null, startDate?: Date | null, endDate?: Date) => Promise<Expense[]>;
};

/** Legacy method that no longer exists in the model (used by a skipped test). */
type CollectiveWithExpensesOverThreshold = {
  getUsersWhoHaveTotalExpensesOverThreshold: (options: {
    threshold: number;
    year: number;
  }) => Promise<{ email: string }[]>;
};

describe('server/models/Collective', () => {
  let collective: CollectiveModel,
    opensourceCollective: CollectiveModel,
    user1: UserModel,
    user2: UserModel,
    hostUser: UserModel;
  let sandbox: SinonSandbox, sendEmailSpy: SinonSpy;

  const collectiveData = {
    slug: 'tipbox',
    name: 'tipbox',
    currency: 'USD' as SupportedCurrency,
    tags: ['#brusselstogether'],
    CreatedByUserId: 1,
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

  const users = [
    {
      slug: 'xdamman',
      name: 'Xavier Damman',
      email: 'xdamman@opencollective.com',
    },
    {
      slug: 'piamancini',
      name: 'Pia Mancini',
      email: 'pia@opencollective.com',
    },
  ];

  const transactions: Array<Partial<TransactionModel> & { tags?: string[] }> = [
    {
      createdAt: new Date('2016-06-14'),
      amount: -1000,
      netAmountInCollectiveCurrency: -1000,
      currency: 'USD',
      type: 'DEBIT',
      description: 'pizza',
      tags: ['food'],
      CreatedByUserId: 1,
      FromCollectiveId: 1,
    },
    {
      createdAt: new Date('2016-07-14'),
      amount: -15000,
      netAmountInCollectiveCurrency: -15000,
      currency: 'USD',
      type: 'DEBIT',
      description: 'stickers',
      tags: ['marketing'],
      CreatedByUserId: 1,
      FromCollectiveId: 1,
    },
    {
      createdAt: new Date('2016-06-15'),
      amount: 25000,
      amountInHostCurrency: 25000,
      paymentProcessorFeeInHostCurrency: -2500,
      netAmountInCollectiveCurrency: 22500,
      currency: 'USD',
      type: 'CREDIT',
      CreatedByUserId: 1,
      FromCollectiveId: 1,
    },
    {
      createdAt: new Date('2016-07-16'),
      amount: 50000,
      amountInHostCurrency: 50000,
      paymentProcessorFeeInHostCurrency: -5000,
      netAmountInCollectiveCurrency: 45000,
      currency: 'USD',
      type: 'CREDIT',
      CreatedByUserId: 1,
      FromCollectiveId: 1,
    },
    {
      createdAt: new Date('2016-08-18'),
      amount: 45000,
      amountInHostCurrency: 50000,
      paymentProcessorFeeInHostCurrency: -5000,
      netAmountInCollectiveCurrency: 45000,
      currency: 'USD',
      type: 'CREDIT',
      CreatedByUserId: 2,
      FromCollectiveId: 2,
      platformFeeInHostCurrency: 0,
    },
  ];

  beforeEach(async () => {
    await utils.resetCaches();
  });

  after(() => sandbox.restore());

  before(async () => {
    sandbox = createSandbox();
    sendEmailSpy = sandbox.spy(emailLib, 'sendMessage');
    await utils.resetTestDB();
    user1 = await User.createUserWithCollective(users[0]);
    user2 = await User.createUserWithCollective(users[1]);
    hostUser = await User.createUserWithCollective(utils.data('host1'));
    collective = await Collective.create(collectiveData as unknown as CreationAttributes<CollectiveModel>);
    opensourceCollective = await Collective.create({
      name: 'Webpack',
      slug: 'webpack',
      tags: ['open source'],
      isActive: true,
    } as CreationAttributes<CollectiveModel>);
    await collective.addUserWithRole(user1, roles.BACKER);
    await models.Expense.create({
      description: 'pizza',
      amount: 1000,
      currency: 'USD',
      UserId: user1.id,
      FromCollectiveId: user1.CollectiveId,
      lastEditedById: user1.id,
      incurredAt: transactions[0].createdAt,
      createdAt: transactions[0].createdAt,
      CollectiveId: collective.id,
    } as CreationAttributes<Expense>);
    await models.Expense.create({
      description: 'stickers',
      amount: 15000,
      currency: 'USD',
      UserId: user1.id,
      FromCollectiveId: user1.CollectiveId,
      lastEditedById: user1.id,
      incurredAt: transactions[1].createdAt,
      createdAt: transactions[1].createdAt,
      CollectiveId: collective.id,
    } as CreationAttributes<Expense>);
    await models.Expense.create({
      description: 'community gardening',
      amount: 60100,
      currency: 'USD',
      UserId: user2.id,
      FromCollectiveId: user2.CollectiveId,
      lastEditedById: user2.id,
      incurredAt: transactions[1].createdAt,
      createdAt: transactions[1].createdAt,
      CollectiveId: opensourceCollective.id,
    } as CreationAttributes<Expense>);
    await Transaction.createManyDoubleEntry([transactions[2]], {
      CollectiveId: opensourceCollective.id,
      HostCollectiveId: hostUser.CollectiveId,
    });
    await Transaction.createManyDoubleEntry(transactions, {
      CollectiveId: collective.id,
      HostCollectiveId: hostUser.CollectiveId,
    });
  });

  it('normalizes the slug', async () => {
    const slug = randStr('slug-');
    const collective = await models.Collective.create({
      name: 'Slug test',
      slug: `  ${slug.toUpperCase()}.org `,
    } as CreationAttributes<CollectiveModel>);
    expect(collective.slug).to.eq(`${slug}org`);
  });

  it('validates name', async () => {
    await expect(models.Collective.create({ name: 'joe', slug: randStr() } as CreationAttributes<CollectiveModel>)).to
      .be.eventually.fulfilled;
    await expect(
      models.Collective.create({ name: 'frank zappa', slug: randStr() } as CreationAttributes<CollectiveModel>),
    ).to.be.eventually.fulfilled;
    await expect(models.Collective.create({ name: '王继磊', slug: randStr() } as CreationAttributes<CollectiveModel>))
      .to.be.eventually.fulfilled;
    await expect(models.Collective.create({ name: 'جهاد', slug: randStr() } as CreationAttributes<CollectiveModel>)).to
      .be.eventually.fulfilled;
  });

  it('validates currency', async () => {
    await expect(fakeCollective({ currency: 'XXX' as SupportedCurrency })).to.be.rejectedWith(
      Error,
      'Validation error: Currency not supported',
    );
  });

  it('trims name', async () => {
    const collective = await models.Collective.create({
      name: '   Frank   Zappa    ',
      slug: randStr(),
    } as CreationAttributes<CollectiveModel>);
    expect(collective.name).to.eq('Frank Zappa');
  });

  it('creates a unique slug', async () => {
    const collective1 = await Collective.create({
      name: 'Pia',
      slug: 'piamancini',
    } as CreationAttributes<CollectiveModel>);
    expect(collective1.slug).to.equal('piamancini');

    const collective2 = await Collective.create({ name: 'XavierDamman' } as CreationAttributes<CollectiveModel>);
    expect(collective2.slug).to.equal('xavierdamman');

    await Collective.create({ name: 'piamancini2' } as CreationAttributes<CollectiveModel>);

    const collective3 = await Collective.create({
      name: 'PiaMancini',
      twitterHandle: '@piamancini',
    } as CreationAttributes<CollectiveModel>);
    expect(collective3.slug).to.match(/^piamancini-[0-9a-f]{8}$/);
    expect(collective3.twitterHandle).to.equal('piamancini');

    const collective4 = await Collective.create({ name: 'XavierDamman' } as CreationAttributes<CollectiveModel>);
    expect(collective4.slug).to.match(/^xavierdamman-[0-9a-f]{8}$/);

    const collective5 = await Collective.create({
      name: 'hélène & les g.arçons',
    } as CreationAttributes<CollectiveModel>);
    expect(collective5.slug).to.equal('helene-and-les-g-arcons');
  });

  it('prefers name over twitter handle for slug', async () => {
    const collective = await Collective.create({
      name: 'usename',
      twitterHandle: '@usetwitter',
    } as CreationAttributes<CollectiveModel>);
    expect(collective.slug).to.equal('usename');
  });

  it('creates a unique slug for incognito profile', async () => {
    const collective = await Collective.create({
      name: 'incognito',
      isIncognito: true,
    } as CreationAttributes<CollectiveModel>);
    expect(collective.slug).to.contain('incognito-');
    expect(collective.slug.length).to.equal(18);
  });

  describe('findBySlug', () => {
    it('throws a typed NotFound error when the collective does not exist', async () => {
      // A typed error is not reported to Sentry by the GraphQL plugin, whatever the query path (e.g. aliases)
      const error = await models.Collective.findBySlug('this-slug-does-not-exist').catch(e => e);
      expect(error).to.be.instanceOf(NotFound);
      expect(error.message).to.eq('No collective found with slug this-slug-does-not-exist');
      expect(error.extensions.code).to.eq('NotFound');
    });

    it('returns null when throwIfMissing is false', async () => {
      expect(await models.Collective.findBySlug('this-slug-does-not-exist', null, false)).to.be.null;
    });
  });

  describe('getOrCreateIncognitoProfile', () => {
    it('creates an incognito USER collective and ADMIN member from the main profile', async () => {
      const user = await fakeUser();
      const main = user.collective!;
      const profile = await main.getOrCreateIncognitoProfile();

      expect(profile.isIncognito).to.be.true;
      expect(profile.type).to.equal('USER');

      const member = await Member.findOne({
        where: { MemberCollectiveId: main.id, CollectiveId: profile.id, role: roles.ADMIN },
      });
      expect(member).to.exist;
    });

    it('returns the same profile on subsequent calls', async () => {
      const user = await fakeUser();
      const main = user.collective!;
      const first = await main.getOrCreateIncognitoProfile();
      const second = await main.getOrCreateIncognitoProfile();
      expect(second.id).to.equal(first.id);
    });

    it('reuses an existing incognito profile already linked with ADMIN', async () => {
      const user = await fakeUser();
      const main = user.collective!;
      const existing = await fakeIncognitoProfile(user);
      const profile = await main.getOrCreateIncognitoProfile();
      expect(profile.id).to.equal(existing.id);
    });

    it('throws when called on a non-USER collective', async () => {
      const collective = await fakeCollective({ type: CollectiveType.COLLECTIVE });
      await expect(collective.getOrCreateIncognitoProfile()).to.be.rejectedWith(
        /Incognito profiles can only be created for users/,
      );
    });

    it('creates a new incognito profile if the ADMIN membership was soft-deleted (main no longer "sees" a profile)', async () => {
      const user = await fakeUser();
      const main = user.collective!;
      const firstProfile = await main.getOrCreateIncognitoProfile();
      const adminMember = (await Member.findOne({
        where: { MemberCollectiveId: main.id, CollectiveId: firstProfile.id, role: roles.ADMIN },
      }))!;
      await adminMember.destroy();

      expect(await main.getIncognitoProfile()).to.be.null;

      const secondProfile = await main.getOrCreateIncognitoProfile();
      expect(secondProfile.id).to.not.equal(firstProfile.id);
    });

    it('runs fully inside a caller-provided transaction', async () => {
      const user = await fakeUser();
      const main = user.collective!;

      await sequelize.transaction(async transaction => {
        const profile = await main.getOrCreateIncognitoProfile({ transaction });
        const member = await Member.findOne({
          where: { MemberCollectiveId: main.id, CollectiveId: profile.id, role: roles.ADMIN },
          transaction,
        });
        expect(member).to.exist;
      });

      const profile = await main.getIncognitoProfile();
      expect(profile).to.exist;
    });

    it('parallel calls can create duplicate incognito profiles (no row-level lock in getOrCreate)', async () => {
      const user = await fakeUser();
      const main = user.collective!;

      await Promise.all([main.getOrCreateIncognitoProfile(), main.getOrCreateIncognitoProfile()]);

      const links = await Member.findAll({
        where: { MemberCollectiveId: main.id, role: roles.ADMIN },
        include: [{ association: 'collective', required: true, where: { isIncognito: true, type: 'USER' } }],
      });
      const distinctIncognitoIds = uniq(links.map(l => l.CollectiveId));

      // Documents current behavior: two concurrent transactions can both pass getIncognitoProfile() before either commits.
      expect(distinctIncognitoIds.length).to.equal(2);
    });
  });

  it('frees up current slug when deleted', async () => {
    const slug = 'hi-this-is-an-unique-slug';
    const collective = await fakeCollective({ slug });
    await collective.destroy();

    expect(slug).to.not.be.equal(collective.slug);
    expect(/-\d+$/.test(collective.slug)).to.be.true;
  });

  it('does not create collective with a blocked slug', () => {
    return Collective.create({ name: 'learn more' } as CreationAttributes<CollectiveModel>).then(collective => {
      // `https://host/learn-more` is a protected page.
      // When the slugified name is reserved, a random user-* slug is generated instead.
      expect(collective.slug).to.not.equal('learn-more');
      expect(collective.slug).to.match(/^user-[0-9a-f]{8}$/);
    });
  });

  describe('images', () => {
    let isValidUploadedImageStub: SinonStub;
    const validImage = 'https://example.com/valid.jpg';
    const invalidImage = 'https://example.com/invalid.jpg';

    before(() => {
      isValidUploadedImageStub = sandbox.stub(ImagesLib, 'isValidUploadedImage').callsFake(url => url === validImage);
    });

    after(() => {
      isValidUploadedImageStub.restore();
    });

    describe('image (avatar)', () => {
      it('creates with a valid image', async () => {
        const collective = await fakeCollective({ image: validImage });
        expect(collective.image).to.equal(validImage);
      });

      it('updates with a valid image', async () => {
        const collective = await fakeCollective();
        await collective.update({ image: validImage });
        expect(collective.image).to.equal(validImage);
      });

      it('must be a URL', async () => {
        await expect(fakeCollective({ image: 'not-a-url' })).to.be.rejectedWith(
          Error,
          'Validation error: The image URL is not valid',
        );
      });

      it('throws if creating with an invalid URL', async () => {
        await expect(fakeCollective({ image: invalidImage })).to.be.rejectedWith(
          Error,
          'Validation error: The image URL is not valid',
        );
      });

      it('throws if updating with an invalid URL', async () => {
        const collective = await fakeCollective({ image: validImage });
        await expect(collective.update({ image: invalidImage })).to.be.rejectedWith(
          Error,
          'Validation error: The image URL is not valid',
        );
      });

      it('does not re-validate the URL if it has not changed', async () => {
        const collective = await fakeCollective({ image: invalidImage }, { validate: false });
        await collective.update({ image: invalidImage, name: 'New Name' });
      });

      it('tolerates passing an URL from the image service if it is the same as the current one', async () => {
        const collective = await fakeCollective({ image: validImage });
        const imageUrl = collective.getImageUrl();
        expect(imageUrl).to.not.equal(validImage);
        expect(imageUrl).to.satisfy((url: string) => url.startsWith(config.host.images));
        await collective.update({ image: imageUrl });
        expect(collective.image).to.equal(validImage); // Not updated
      });

      it('tolerates passing an URL from the image service with a size if it is the same as the current one', async () => {
        const collective = await fakeCollective({ image: validImage });
        const imageUrl = collective.getImageUrl({ height: 64 });
        expect(imageUrl).to.not.equal(validImage);
        expect(imageUrl).to.satisfy((url: string) => url.startsWith(config.host.images));
        await collective.update({ image: imageUrl });
        expect(collective.image).to.equal(validImage); // Not updated
      });

      it('tolerates passing an URL from the image service if only the extension differs', async () => {
        const collective = await fakeCollective({ image: validImage });
        const imageUrl = collective.getImageUrl();
        const newImageUrl = imageUrl.replace(/\.png$/, '.jpg');
        expect(newImageUrl).to.not.equal(imageUrl);
        await collective.update({ image: newImageUrl });
        expect(collective.image).to.equal(validImage); // Not updated
      });

      it('throws if passing an URL from the image service if it is different from the current one', async () => {
        const collective = await fakeCollective({ image: validImage });
        const imageUrl = collective.getImageUrl(); // Looks like https://images-staging.opencollective.com/collective-e948b928/3a3b411/logo.png
        const newImageUrlSplit = imageUrl.split('/');
        newImageUrlSplit[newImageUrlSplit.length - 2] = 'different-hash';
        await expect(collective.update({ image: newImageUrlSplit.join('/') })).to.be.rejectedWith(
          Error,
          'Validation error: The image URL is not valid',
        );
      });
    });

    describe('backgroundImage', () => {
      it('creates with a valid image', async () => {
        const collective = await fakeCollective({ backgroundImage: validImage });
        expect(collective.backgroundImage).to.equal(validImage);
      });

      it('updates with a valid image', async () => {
        const collective = await fakeCollective();
        await collective.update({ backgroundImage: validImage });
        expect(collective.backgroundImage).to.equal(validImage);
      });

      it('must be a URL', async () => {
        await expect(fakeCollective({ backgroundImage: 'not-a-url' })).to.be.rejectedWith(
          Error,
          'Validation error: The background image URL is not valid',
        );
      });

      it('throws if creating with an invalid URL', async () => {
        await expect(fakeCollective({ backgroundImage: invalidImage })).to.be.rejectedWith(
          Error,
          'Validation error: The background image URL is not valid',
        );
      });

      it('throws if updating with an invalid URL', async () => {
        const collective = await fakeCollective({ backgroundImage: validImage });
        await expect(collective.update({ backgroundImage: invalidImage })).to.be.rejectedWith(
          Error,
          'Validation error: The background image URL is not valid',
        );
      });

      it('validates backgroundImage when image field is not loaded on the instance', async () => {
        const collective = await fakeCollective({ backgroundImage: validImage });
        const partial = (await models.Collective.findByPk(collective.id, {
          attributes: ['id', 'slug', 'backgroundImage'],
        }))!;
        await expect(partial.update({ backgroundImage: invalidImage })).to.be.rejectedWith(
          Error,
          'Validation error: The background image URL is not valid',
        );
      });

      it('does not re-validate the URL if it has not changed', async () => {
        const collective = await fakeCollective({ backgroundImage: invalidImage }, { validate: false });
        await collective.update({ backgroundImage: invalidImage, name: 'New Name' });
      });

      it('tolerates passing an URL from the image service if it is the same as the current one', async () => {
        const collective = await fakeCollective({ backgroundImage: validImage });
        const backgroundImageUrl = collective.getBackgroundImageUrl()!;
        expect(backgroundImageUrl).to.not.equal(validImage);
        expect(backgroundImageUrl).to.satisfy((url: string) => url.startsWith(config.host.images));
        await collective.update({ backgroundImage: backgroundImageUrl });
        expect(collective.backgroundImage).to.equal(validImage); // Not updated
      });

      it('tolerates passing an URL from the image service with a size if it is the same as the current one', async () => {
        const collective = await fakeCollective({ backgroundImage: validImage });
        const backgroundImageUrl = collective.getBackgroundImageUrl({ height: 64 })!;
        expect(backgroundImageUrl).to.not.equal(validImage);
        expect(backgroundImageUrl).to.satisfy((url: string) => url.startsWith(config.host.images));
        await collective.update({ backgroundImage: backgroundImageUrl });
        expect(collective.backgroundImage).to.equal(validImage); // Not updated
      });

      it('tolerates passing an URL from the image service if only the extension differs', async () => {
        const collective = await fakeCollective({ backgroundImage: validImage });
        const backgroundImageUrl = collective.getBackgroundImageUrl()!;
        const newBackgroundImageUrl = backgroundImageUrl.replace(/\.jpg$/, '.png');
        expect(newBackgroundImageUrl).to.not.equal(backgroundImageUrl);
        await collective.update({ backgroundImage: newBackgroundImageUrl });
        expect(collective.backgroundImage).to.equal(validImage); // Not updated
      });

      it('throws if passing an URL from the image service if it is different from the current one', async () => {
        const collective = await fakeCollective({ backgroundImage: validImage });
        const backgroundImageUrl = collective.getBackgroundImageUrl()!; // Looks like https://images-staging.opencollective.com/collective-e948b928/3a3b411/logo.png
        const newBackgroundImageUrlSplit = backgroundImageUrl.split('/');
        newBackgroundImageUrlSplit[newBackgroundImageUrlSplit.length - 2] = 'different-hash';
        await expect(collective.update({ backgroundImage: newBackgroundImageUrlSplit.join('/') })).to.be.rejectedWith(
          Error,
          'Validation error: The background image URL is not valid',
        );
      });
    });
  });

  describe('events', () => {
    it('generates the ICS for an EVENT collective', async () => {
      const d = new Date();
      d.setMonth(d.getMonth() + 1);
      const startsAt = d;
      const endsAt = new Date(startsAt);
      endsAt.setHours(endsAt.getHours() + 2);
      const event = await models.Collective.create({
        type: CollectiveType.EVENT,
        ParentCollectiveId: collective.id,
        name: 'Sustain OSS London 2019',
        description: 'Short description',
        longDescription: 'Longer description',
        slug: 'sustainoss-london',
        startsAt,
        endsAt,
      } as CreationAttributes<CollectiveModel>);
      const ics = await event.getICS();
      expect(ics).to.contain('STATUS:CONFIRMED');
      expect(ics).to.contain('/tipbox/events/sustainoss-london');
      expect(ics).to.contain('no-reply@opencollective.com');
    });
  });

  describe('when blocked for unpaid platform billing', () => {
    it('canApply() returns false', async () => {
      const host = await fakeHost({ settings: { apply: true } });
      expect(host.canApply()).to.be.true;
      await host.update({ data: { ...host.data, isBlockedForUnpaidPlatformBilling: true } });
      expect(host.canApply()).to.be.false;
    });

    it('addHost throws a generic error even when the actor is a host admin', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ settings: { apply: true } });
      await host.addUserWithRole(hostAdmin, 'ADMIN');
      await hostAdmin.populateRoles();
      await host.update({ data: { ...host.data, isBlockedForUnpaidPlatformBilling: true } });

      const applicant = await fakeCollective({ HostCollectiveId: null });
      let error: Error | undefined;
      try {
        await applicant.addHost(host, hostAdmin);
      } catch (e) {
        error = e as Error;
      }
      expect(error).to.exist;
      // Generic message — must never disclose the billing reason
      expect(error!.message).to.equal('This host is not open to applications');
      expect(error!.message).to.not.match(/billing|unpaid|blocked/i);
    });
  });

  describe('hosts', () => {
    let newHost: CollectiveModel, newCollective: CollectiveModel;

    before(async () => {
      sendEmailSpy.resetHistory();
      expect(collective.HostCollectiveId).to.be.null;
      // The fixture ledger is already recorded at this host and leaves a balance, which `addHost` refuses:
      // attach the collective to its host directly
      await models.Member.create({
        role: roles.HOST,
        CollectiveId: collective.id,
        MemberCollectiveId: hostUser.CollectiveId,
        CreatedByUserId: hostUser.id,
      } as CreationAttributes<InstanceType<typeof Member>>);
      await collective.update({ HostCollectiveId: hostUser.CollectiveId, isActive: true, approvedAt: new Date() });
      expect(collective.HostCollectiveId).to.equal(hostUser.CollectiveId);
      newHost = await models.Collective.create({
        name: 'BrusselsTogether',
        slug: 'brusselstogether',
        hostFeePercent: 0,
        type: CollectiveType.ORGANIZATION,
        currency: 'EUR',
        hasMoneyManagement: true,
        CreatedByUserId: user1.id,
      } as CreationAttributes<CollectiveModel>);
      await models.Member.create({
        CollectiveId: newHost.id,
        MemberCollectiveId: user1.CollectiveId,
        role: roles.ADMIN,
        CreatedByUserId: user1.id,
      } as CreationAttributes<InstanceType<typeof Member>>);
      newCollective = await models.Collective.create({
        name: 'New collective',
        slug: 'new-collective',
        type: CollectiveType.COLLECTIVE,
        isActive: false,
        CreatedByUserId: user1.id,
      } as CreationAttributes<CollectiveModel>);
      await Promise.all([
        user1.populateRoles(),
        user2.populateRoles(),
        newCollective.addUserWithRole(user1, roles.ADMIN),
        newCollective.addHost(hostUser.collective!, user1),
      ]);
      await utils.waitForCondition(() => sendEmailSpy.callCount === 2, {
        tag: 'New collective would love to be hosted AND Thanks for applying',
      } as Parameters<typeof utils.waitForCondition>[1]);
    });

    it('fails to add another host', async () => {
      try {
        await collective.addHost(newHost, user1);
        throw new Error("Didn't throw expected error!");
      } catch (e) {
        expect((e as Error).message).to.contain('This collective already has a host');
      }
    });

    it('keeps the first host when another one is added from an instance loaded before', async () => {
      const [firstHost, secondHost] = await multiple(fakeHost, 2, { settings: { apply: true } });
      const collective = await fakeCollective({ HostCollectiveId: null });
      const staleCollective = (await Collective.findByPk(collective.id))!;
      await collective.addHost(firstHost, user2);

      await expect(staleCollective.addHost(secondHost, user2)).to.be.rejectedWith('This collective already has a host');
      await collective.reload();
      expect(collective.HostCollectiveId).to.equal(firstHost.id);
      const hostMembers = await Member.findAll({ where: { CollectiveId: collective.id, role: roles.HOST } });
      expect(hostMembers.map(member => member.MemberCollectiveId)).to.deep.equal([firstHost.id]);
    });

    it('fails to change host if there is a pending balance', async () => {
      try {
        await collective.changeHost(undefined, undefined, undefined);
        throw new Error("Didn't throw expected error!");
      } catch (e) {
        expect((e as Error).message).to.contain('Unable to change host: you still have a balance of $1,125.00');
      }
    });

    it('fails to change host if one of the children has a pending balance', async () => {
      const collective = await fakeCollective();
      const event = await fakeEvent({ name: 'Crazy Party', ParentCollectiveId: collective.id });
      const transaction = await fakeTransaction({ CollectiveId: event.id, type: 'CREDIT', amount: 1000 });
      await expect(collective.changeHost(null)).to.be.eventually.rejectedWith(
        'Unable to change host: your event "Crazy Party" still has a balance of $10.00',
      );
      await transaction.destroy(); // We unfortunately have to do that because `getTopBackers` is based on previous tests' data
    });

    it('fails to deactivate as host if it is hosting any collective', async () => {
      try {
        await hostUser.collective!.deactivateHosting();
        throw new Error("Didn't throw expected error!");
      } catch (e) {
        expect((e as Error).message).to.contain("You can't deactivate hosting while still hosting");
      }
    });

    it('auto cancel pending host applications when host is deactivated', async () => {
      const temporaryHost = await fakeHost({
        name: 'Temporary Host',
        slug: 'temporaryHost',
        currency: 'EUR',
        CreatedByUserId: user1.id,
        hasHosting: true,
        settings: { apply: true },
      });
      await models.Member.create({
        CollectiveId: temporaryHost.id,
        MemberCollectiveId: user1.CollectiveId,
        role: roles.ADMIN,
        CreatedByUserId: user1.id,
      } as CreationAttributes<InstanceType<typeof Member>>);
      const pendingCollective = await models.Collective.create({
        name: 'Pending collective',
        slug: 'pending-collective',
        type: CollectiveType.COLLECTIVE,
        isActive: false,
        CreatedByUserId: user2.id,
      } as CreationAttributes<CollectiveModel>);
      await pendingCollective.addHost(temporaryHost, user2);
      expect(pendingCollective.isActive).to.equal(false);
      expect(pendingCollective.HostCollectiveId).to.equal(temporaryHost.id);
      await temporaryHost.deactivateHosting();
      await temporaryHost.deactivateMoneyManagement();
      expect(temporaryHost.hasMoneyManagement).to.be.false;
      await pendingCollective.reload();
      expect(pendingCollective.HostCollectiveId).to.be.null;
    });

    it('clears the approval of its inactive accounts when hosting is deactivated', async () => {
      const host = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id, isActive: false, approvedAt: new Date() });
      await host.deactivateHosting();
      await collective.reload();
      expect(collective).to.include({ HostCollectiveId: null, approvedAt: null });
    });

    it('deletes Stripe and Transferwise connected accounts when deactivateMoneyManagement is called', async () => {
      const host = await fakeHost({
        name: 'Host with connected accounts',
        slug: randStr('host-ca-'),
        currency: 'USD',
        CreatedByUserId: user1.id,
        hasHosting: false,
        hasMoneyManagement: true,
      });

      const stripeAccount = await fakeConnectedAccount({ CollectiveId: host.id, service: 'stripe' });
      const transferwiseAccount = await fakeConnectedAccount({ CollectiveId: host.id, service: 'transferwise' });
      const otherAccount = await fakeConnectedAccount({ CollectiveId: host.id, service: 'github' });

      await host.deactivateMoneyManagement();

      const remainingAccounts = await models.ConnectedAccount.findAll({
        where: { CollectiveId: host.id },
      });

      const remainingServices = remainingAccounts.map(a => a.service);
      expect(remainingServices).to.not.include('stripe');
      expect(remainingServices).to.not.include('transferwise');
      expect(remainingServices).to.include('github');

      // Verify the specific records were destroyed
      const deletedStripe = await models.ConnectedAccount.findByPk(stripeAccount.id);
      const deletedTransferwise = await models.ConnectedAccount.findByPk(transferwiseAccount.id);
      const keptOther = await models.ConnectedAccount.findByPk(otherAccount.id);
      expect(deletedStripe).to.be.null;
      expect(deletedTransferwise).to.be.null;
      expect(keptOther).to.not.be.null;
    });

    it('refuses to activate Money Management for an organization hosted by another account', async () => {
      const host = await fakeActiveHost();
      const organization = await fakeOrganization({ HostCollectiveId: host.id, hasMoneyManagement: false });
      await expect(organization.activateMoneyManagement({ silent: true })).to.be.rejectedWith(
        'Money Management cannot be activated for an account that is hosted by another account.',
      );
      await organization.reload();
      expect(organization.hasMoneyManagement).to.be.false;
      expect(organization.HostCollectiveId).to.equal(host.id);
    });

    it('deletes Stripe and Transferwise connected accounts when a self-hosted collective changes host', async () => {
      const selfHostedCollective = await fakeActiveHost({
        name: 'Self Hosted',
        slug: randStr('self-hosted-'),
        currency: 'USD',
        CreatedByUserId: user1.id,
      });
      // Ensure it is truly self-hosted
      expect(selfHostedCollective.id).to.equal(selfHostedCollective.HostCollectiveId);

      const stripeAccount = await fakeConnectedAccount({ CollectiveId: selfHostedCollective.id, service: 'stripe' });
      const transferwiseAccount = await fakeConnectedAccount({
        CollectiveId: selfHostedCollective.id,
        service: Service.TRANSFERWISE,
      });
      const githubAccount = await fakeConnectedAccount({ CollectiveId: selfHostedCollective.id, service: 'github' });

      // Remove host (changeHost with null)
      await selfHostedCollective.changeHost(null, user1);

      const remainingAccounts = await models.ConnectedAccount.findAll({
        where: { CollectiveId: selfHostedCollective.id },
      });

      const remainingServices = remainingAccounts.map(a => a.service);
      expect(remainingServices).to.not.include('stripe');
      expect(remainingServices).to.not.include('transferwise');
      expect(remainingServices).to.include('github');

      // Verify the specific records were destroyed
      const deletedStripe = await models.ConnectedAccount.findByPk(stripeAccount.id);
      const deletedTransferwise = await models.ConnectedAccount.findByPk(transferwiseAccount.id);
      const keptGithub = await models.ConnectedAccount.findByPk(githubAccount.id);
      expect(deletedStripe).to.be.null;
      expect(deletedTransferwise).to.be.null;
      expect(keptGithub).to.not.be.null;
    });

    it('changes host successfully and sends email notification to host', async () => {
      const assertCollectiveCurrency = async (collective: CollectiveModel, currency: string) => {
        const tiers = await models.Tier.findAll({
          where: { CollectiveId: collective.id },
        });
        // console.log(`>>> assert that the ${tiers.length} tiers of ${collective.slug} (id: ${collective.id}) are in ${currency}`);
        expect(collective.currency).to.equal(currency);
        for (const tier of tiers) {
          expect(tier.currency).to.equal(currency);
        }
      };
      await newCollective.changeHost(newHost.id, user1);
      await assertCollectiveCurrency(newCollective, newHost.currency);
      expect(newCollective.hostFeePercent).to.equal(newHost.hostFeePercent);
      expect(newCollective.HostCollectiveId).to.equal(newHost.id);
      // if the user making the request is an admin of the host, isActive should turn to true
      expect(newCollective.isActive).to.be.true;
      const membership = (await models.Member.findOne({
        where: { role: 'HOST', CollectiveId: newCollective.id },
      }))!;
      expect(membership).to.exist;
      expect(membership.MemberCollectiveId).to.equal(newHost.id);
      expect(newCollective.HostCollectiveId).to.equal(newHost.id);

      // Make sure all previous emails have been sent before resetting
      await utils.sleep(1000);
      await utils.waitForCondition(() => sendEmailSpy.callCount >= 1);
      sendEmailSpy.resetHistory();

      // moving to a host where the user making the request is not an admin of turns isActive to false
      await newCollective.changeHost(hostUser.collective!.id, user2);
      await assertCollectiveCurrency(newCollective, hostUser.collective!.currency);
      expect(newCollective.HostCollectiveId).to.equal(hostUser.id);
      expect(newCollective.isActive).to.be.false;

      await utils.waitForCondition(() => sendEmailSpy.callCount === 2, {
        tag: '"would love to be hosted" by AND "Thanks for applying"',
      } as Parameters<typeof utils.waitForCondition>[1]);
      expect(sendEmailSpy.callCount).to.equal(2);

      const hostedArgs = sendEmailSpy.args.find(callArgs => callArgs[1].includes('wants to be hosted by'))!;
      expect(hostedArgs).to.exist;
      expect(hostedArgs[0]).to.equal(hostUser.email);
      expect(hostedArgs[2]).to.contain(user2.collective!.name);

      const applyArgs = sendEmailSpy.args.find(callArgs => callArgs[1].includes('Thanks for applying'))!;
      expect(applyArgs).to.exist;
      expect(applyArgs[0]).to.equal(user1.email);
      expect(applyArgs[3].from).to.equal('no-reply@opencollective.com');
    });

    it('does not un-archive child projects/events when adding a host', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeHost({ admin: hostAdmin });

      // Create a collective with an archived project, an archived event, and an active project
      const collective = await fakeCollective({ HostCollectiveId: null });
      await collective.addUserWithRole(hostAdmin, 'ADMIN');

      const archivedProject = await fakeProject({
        ParentCollectiveId: collective.id,
        HostCollectiveId: null,
        isActive: false,
        deactivatedAt: new Date(),
      });
      const archivedEvent = await fakeEvent({
        ParentCollectiveId: collective.id,
        HostCollectiveId: null,
        isActive: false,
        deactivatedAt: new Date(),
      });
      const activeProject = await fakeProject({
        ParentCollectiveId: collective.id,
        HostCollectiveId: null,
        isActive: false,
        approvedAt: null,
      });

      // Verify archived children are archived and the active project is not
      expect(Boolean(archivedProject.deactivatedAt && !archivedProject.isActive)).to.be.true;
      expect(Boolean(archivedEvent.deactivatedAt && !archivedEvent.isActive)).to.be.true;
      expect(activeProject.deactivatedAt).to.be.null;

      // Populate roles so that isAdmin checks work correctly
      await hostAdmin.populateRoles();

      // Add the host — hostAdmin is an admin of the host, so it auto-approves
      await collective.addHost(host, hostAdmin);
      await Promise.all([
        archivedProject.reload(),
        archivedEvent.reload(),
        activeProject.reload(),
        collective.reload(),
      ]);

      // The parent collective itself should be active (auto-approved)
      expect(collective.isActive).to.be.true;

      // The active project should be approved and active
      expect(activeProject.HostCollectiveId).to.equal(host.id);
      expect(activeProject.isActive).to.be.true;
      expect(activeProject.approvedAt).to.not.be.null;
      expect(activeProject.deactivatedAt).to.be.null;

      // The archived children should have their host updated but remain archived: deactivatedAt preserved and isActive still false
      expect(archivedProject.HostCollectiveId).to.equal(host.id);
      expect(archivedProject.deactivatedAt).to.not.be.null;
      expect(archivedProject.isActive).to.be.false;
      expect(Boolean(archivedProject.deactivatedAt && !archivedProject.isActive)).to.be.true;
      expect(activeProject.approvedAt).to.not.be.null;

      expect(archivedEvent.HostCollectiveId).to.equal(host.id);
      expect(archivedEvent.deactivatedAt).to.not.be.null;
      expect(archivedEvent.isActive).to.be.false;
      expect(Boolean(archivedEvent.deactivatedAt && !archivedEvent.isActive)).to.be.true;
      expect(activeProject.approvedAt).to.not.be.null;
    });

    it('keeps an account and its projects inactive and not approved while the application is pending', async () => {
      const host = await fakeHost({ settings: { apply: true } });
      const collective = await fakeCollective({ HostCollectiveId: null, isActive: false });
      const projectValues = { ParentCollectiveId: collective.id, approvedAt: new Date() };
      const activeProject = await fakeProject({ ...projectValues, isActive: true });
      const archivedProject = await fakeProject({ ...projectValues, isActive: false, deactivatedAt: new Date() });
      // The `collective` instance does not know about this change
      await Collective.update({ isActive: true, approvedAt: new Date() }, { where: { id: collective.id } });

      await collective.addHost(host, user2);
      for (const account of [collective, activeProject, archivedProject]) {
        await account.reload();
        expect(account).to.include({ HostCollectiveId: host.id, isActive: false, approvedAt: null });
      }
    });

    it('updates hostFeePercent for collective and events when adding or changing host', async () => {
      const collective = await fakeCollective({ hostFeePercent: 0, HostCollectiveId: null });
      const event = await fakeEvent({
        ParentCollectiveId: collective.id,
        hostFeePercent: 0,
      });
      const host = await fakeHost({ hostFeePercent: 3, settings: { apply: true } });
      // Adding new host
      await collective.addHost(host, user2);
      await Promise.all([event.reload(), collective.reload()]);
      expect(collective.hostFeePercent).to.be.equal(3);
      expect(event.hostFeePercent).to.be.equal(3);

      // Changing hosts
      const newHost = await fakeHost({ hostFeePercent: 30, settings: { apply: true } });
      await collective.changeHost(newHost.id, user2);
      await Promise.all([event.reload(), collective.reload()]);
      expect(collective.hostFeePercent).to.be.equal(30);
      expect(event.hostFeePercent).to.be.equal(30);
    });

    describe('addHost with balances', () => {
      const creditWithoutHost = (account: CollectiveModel, amount: number) =>
        fakeTransaction({
          CollectiveId: account.id,
          HostCollectiveId: null,
          type: 'CREDIT',
          kind: TransactionKind.EXPENSE,
          amount,
          netAmountInCollectiveCurrency: amount,
          amountInHostCurrency: amount,
        });

      it('cannot add a host to an account that holds a balance', async () => {
        const host = await fakeHost({ settings: { apply: true }, currency: 'USD' });
        const collective = await fakeCollective({ HostCollectiveId: null, currency: 'USD' });
        await creditWithoutHost(collective, 10000);

        await expect(collective.addHost(host, user2)).to.be.rejectedWith(
          `Unable to add host: ${collective.name} still has a balance of $100.00`,
        );
        await collective.reload();
        expect(collective.HostCollectiveId).to.be.null;
      });

      it('cannot add a host when a child holds a balance, and leaves the whole family unhosted', async () => {
        const host = await fakeHost({ settings: { apply: true }, currency: 'USD' });
        const collective = await fakeCollective({ HostCollectiveId: null, currency: 'USD' });
        const event = await fakeEvent({ ParentCollectiveId: collective.id });
        const project = await fakeProject({ ParentCollectiveId: collective.id, currency: 'USD' });
        await creditWithoutHost(project, 10000);

        await expect(collective.addHost(host, user2)).to.be.rejectedWith(
          `Unable to add host: ${project.name} still has a balance of $100.00`,
        );
        await Promise.all([collective, event, project].map(account => account.reload()));
        for (const account of [collective, event, project]) {
          expect(account.HostCollectiveId).to.be.null;
        }
        const hostMembers = await models.Member.count({
          where: { CollectiveId: [collective.id, event.id, project.id], MemberCollectiveId: host.id },
        });
        expect(hostMembers).to.eq(0);
      });

      it('cannot add a host when a nested project holds a balance, and leaves the whole family unhosted', async () => {
        const host = await fakeHost({ settings: { apply: true }, currency: 'USD' });
        const collective = await fakeCollective({ HostCollectiveId: null, currency: 'USD' });
        const project = await fakeProject({ ParentCollectiveId: collective.id, currency: 'USD' });
        const nestedProject = await fakeProject({ ParentCollectiveId: project.id, currency: 'USD' });
        await creditWithoutHost(nestedProject, 10000);

        await expect(collective.addHost(host, user2)).to.be.rejectedWith(
          `Unable to add host: ${nestedProject.name} still has a balance of $100.00`,
        );
        await Promise.all([collective, project, nestedProject].map(account => account.reload()));
        for (const account of [collective, project, nestedProject]) {
          expect(account.HostCollectiveId).to.be.null;
        }
      });

      it('adds a host to an account and its children with zero or negative balances', async () => {
        const host = await fakeHost({ settings: { apply: true }, currency: 'USD' });
        const collective = await fakeCollective({ HostCollectiveId: null, currency: 'USD' });
        const project = await fakeProject({ ParentCollectiveId: collective.id, currency: 'USD' });
        await fakeTransaction({ CollectiveId: collective.id, HostCollectiveId: null, amount: -5000 });
        await creditWithoutHost(project, 5000);
        await fakeTransaction({ CollectiveId: project.id, HostCollectiveId: null, amount: -5000 });

        await collective.addHost(host, user2);
        await Promise.all([collective.reload(), project.reload()]);
        expect(collective.HostCollectiveId).to.eq(host.id);
        expect(project.HostCollectiveId).to.eq(host.id);
      });
    });

    it('cannot add a host while a payout to the account is in progress', async () => {
      const host = await fakeHost({ settings: { apply: true } });
      const collective = await fakeCollective({ HostCollectiveId: null });
      const expense = await fakeExpense({ FromCollectiveId: collective.id });
      for (const values of [
        { status: expenseStatus.SCHEDULED_FOR_PAYMENT },
        { status: expenseStatus.PROCESSING },
        { status: expenseStatus.APPROVED, data: { isLocked: true } },
      ]) {
        await expense.update(values);
        await expect(collective.addHost(host, user2)).to.be.rejectedWith(
          `Unable to add host: ${collective.name} has incoming payments in progress`,
        );
      }

      await expense.update({ status: expenseStatus.APPROVED, data: { isLocked: false } });
      await collective.addHost(host, user2);
      expect(collective.HostCollectiveId).to.equal(host.id);
    });

    it('keeps its current host when a payout in progress prevents it from joining another one', async () => {
      const [currentHost, newHost] = await multiple(fakeHost, 2, { settings: { apply: true } });
      const collective = await fakeCollective({ HostCollectiveId: null });
      const project = await fakeProject({ ParentCollectiveId: collective.id });
      const nestedProject = await fakeProject({ ParentCollectiveId: project.id });
      await collective.addHost(currentHost, user2);
      const expense = await fakeExpense({ status: expenseStatus.PROCESSING });

      for (const account of [collective, project, nestedProject]) {
        await expense.update({ FromCollectiveId: account.id });
        await expect(collective.changeHost(newHost.id, user2)).to.be.rejectedWith(
          `Unable to change host: ${account.name} has incoming payments in progress`,
        );
        await account.reload();
        expect(account.HostCollectiveId).to.equal(currentHost.id);
        const hostMembers = await Member.findAll({ where: { CollectiveId: account.id, role: roles.HOST } });
        expect(hostMembers.map(member => member.MemberCollectiveId)).to.deep.equal([currentHost.id]);
      }
    });

    it('ignores the payouts that cannot be completed anymore', async () => {
      const [payer, payee] = await multiple(fakeCollective, 2, {});
      const expense = await fakeExpense({
        CollectiveId: payer.id,
        FromCollectiveId: payee.id,
        status: expenseStatus.APPROVED,
        data: { isLocked: true },
      });
      expect(await payee.countIncomingPayoutsInProgress()).to.equal(1);

      // The payment was interrupted, without releasing its lock
      await sequelize.query(`UPDATE "Expenses" SET "updatedAt" = NOW() - INTERVAL '1 day' WHERE id = :id`, {
        replacements: { id: expense.id },
      });
      expect(await payee.countIncomingPayoutsInProgress()).to.equal(0);

      await expense.update({ status: expenseStatus.SCHEDULED_FOR_PAYMENT });
      expect(await payee.countIncomingPayoutsInProgress()).to.equal(1);

      // The payer left its host
      await payer.update({ HostCollectiveId: null });
      expect(await payee.countIncomingPayoutsInProgress()).to.equal(0);
    });

    it('cannot add a host to an account that hosts other accounts', async () => {
      const host = await fakeHost({ settings: { apply: true } });
      const organization = await fakeOrganization();
      await fakeOrganization({ HostCollectiveId: organization.id });
      await expect(organization.addHost(host, user2)).to.be.rejectedWith(
        `Unable to add host: ${organization.name} still hosts other accounts`,
      );
      await organization.reload();
      expect(organization.HostCollectiveId).to.be.null;
    });

    it('clears stale HostCollectiveId from unpaid expenses when changing host', async () => {
      const oldHost = await fakeActiveHost({ currency: 'USD' });
      const newHost = await fakeHost({ settings: { apply: true } });
      const collective = await fakeCollective({ HostCollectiveId: oldHost.id, currency: 'USD' });
      const payoutMethod = await fakePayoutMethod({ type: PayoutMethodTypes.OTHER });
      const unpaidExpense = await fakeExpense({
        CollectiveId: collective.id,
        status: expenseStatus.APPROVED,
        HostCollectiveId: oldHost.id,
        PayoutMethodId: payoutMethod.id,
      });
      const paidExpense = await fakeExpense({
        CollectiveId: collective.id,
        status: expenseStatus.PAID,
        HostCollectiveId: oldHost.id,
        PayoutMethodId: payoutMethod.id,
      });

      await collective.changeHost(newHost.id, user2);
      await Promise.all([unpaidExpense.reload(), paidExpense.reload()]);

      expect(unpaidExpense.HostCollectiveId).to.be.null;
      expect(paidExpense.HostCollectiveId).to.equal(oldHost.id);
    });

    it('returns active plan', async () => {
      const collective = await hostUser.collective!.reload();
      const plan = await collective.getLegacyPlan();

      expect(plan).to.deep.equal({
        name: 'default',
        hostedCollectives: 0,
        addedFunds: 0,
        bankTransfers: 0,
        transferwisePayouts: 0,
        ...plans.default,
        id: collective.id,
        publicId: collective.publicId,
        createdAt: collective.createdAt,
      });
    });

    it('unfreezes the collective when unhosting', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id, isActive: true, approvedAt: new Date() });
      const child = await fakeProject({ ParentCollectiveId: collective.id, isActive: true, approvedAt: new Date() });
      await collective.freeze(undefined, undefined);
      await child.reload();
      expect(collective.isFrozen()).to.be.true;
      expect(child.isFrozen()).to.be.true;

      await collective.changeHost(null, hostAdmin, undefined);
      await collective.reload();
      await child.reload();
      expect(collective.isFrozen()).to.be.false;
      expect(child.isFrozen()).to.be.false;
    });

    it('does not resume the contributions paused by the freeze when unhosting', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id, isActive: true, approvedAt: new Date() });
      const order = await fakeOrder(
        { CollectiveId: collective.id, status: status.ACTIVE, interval: 'month' },
        { withSubscription: true },
      );
      await collective.freeze(undefined, true);
      await order.reload();
      expect(order.status).to.eq(status.PAUSED);
      expect(order.data.pausedByFreezeOfHostId).to.eq(host.id);

      await collective.changeHost(null, hostAdmin, undefined);
      await collective.reload();
      await order.reload();
      expect(collective.isFrozen()).to.be.false;
      expect(order.status).to.eq(status.PAUSED);
      expect(order.data.needsAsyncReactivation).to.not.be.true;
    });

    it('does not let a previous host or a pending reactivation resume paused contributions after unhosting', async () => {
      const hostAdmin = await fakeUser();
      const host = await fakeActiveHost({ admin: hostAdmin });
      const collective = await fakeCollective({ HostCollectiveId: host.id, isActive: true, approvedAt: new Date() });
      const pausedByFreeze = await fakeOrder(
        {
          CollectiveId: collective.id,
          status: status.PAUSED,
          data: { pausedBy: 'HOST', pausedByFreezeOfHostId: host.id },
        },
        { withSubscription: true },
      );
      const pendingReactivation = await fakeOrder(
        {
          CollectiveId: collective.id,
          status: status.PAUSED,
          data: { pausedBy: 'HOST', needsAsyncReactivation: true },
        },
        { withSubscription: true },
      );

      await collective.changeHost(null, hostAdmin, undefined);
      for (const order of [pausedByFreeze, pendingReactivation]) {
        await order.reload();
        expect(order.status).to.eq(status.PAUSED);
        expect(order.data.pausedBy).to.eq('HOST'); // contributor can still resume it
        expect(order.data.pausedByFreezeOfHostId).to.not.exist;
        expect(order.data.needsAsyncReactivation).to.not.exist;
      }
    });
  });

  it('creates an organization with an admin user', async () => {
    sendEmailSpy.resetHistory();
    const organization = await models.Collective.create({
      name: 'Coinbase',
      type: CollectiveType.ORGANIZATION,
      isActive: true,
      CreatedByUserId: user1.id,
    } as CreationAttributes<CollectiveModel>);
    await organization.addUserWithRole(user1, 'ADMIN');
    await organization.generateCollectiveCreatedActivity(user1, null, { collective: organization.info });
    await utils.waitForCondition(() => sendEmailSpy.callCount === 1, {
      tag: 'Your Organization on Open Collective',
    } as Parameters<typeof utils.waitForCondition>[1]);
    expect(sendEmailSpy.firstCall.args[0]).to.equal(user1.email);
    expect(sendEmailSpy.firstCall.args[1]).to.equal('Your Organization on Open Collective');
    expect(sendEmailSpy.firstCall.args[2]).to.contain('Discover');
  });

  it('creates a user and populates avatar image', async () => {
    const user = await models.User.createUserWithCollective({
      name: 'Xavier Damman',
      type: 'USER',
      email: 'xavier@tribal.be',
    });
    // Make sure gravatar image is fetched (done automatically and async in normal conditions)
    await user.collective!.findImageForUser(user, true);
    // Fetch back the collective from the database
    const collective = (await models.Collective.findByPk(user.collective!.id))!;
    expect(collective.image).to.equal('https://www.gravatar.com/avatar/a97d0fcd96579015da610aa284f8d8df?default=404');
  });

  it('computes the balance (v1)', () =>
    collective.getBalance({ version: 'v1' }).then(balance => {
      let sum = 0;
      transactions.map(t => (sum += t.netAmountInCollectiveCurrency!));
      expect(balance).to.equal(sum);
    }));

  it('computes the balance (v2 - default)', () =>
    collective.getBalance().then(balance => {
      let sum = 0;
      transactions.map(
        t =>
          (sum +=
            (t.amountInHostCurrency || 0) +
            (t.hostFeeInHostCurrency || 0) +
            (t.platformFeeInHostCurrency || 0) +
            (t.paymentProcessorFeeInHostCurrency || 0)),
      );
      expect(balance).to.equal(sum);
    }));

  it('computes the balance until a certain month (v1)', done => {
    const until = new Date('2016-07-01');
    collective.getBalance({ version: 'v1', endDate: until }).then(balance => {
      let sum = 0;
      for (const t of transactions) {
        if (t.createdAt! < until) {
          sum += t.netAmountInCollectiveCurrency!;
        }
      }
      expect(balance).to.equal(sum);
      done();
    });
  });

  it('computes the balance until a certain month (v2 - default)', done => {
    const until = new Date('2016-07-01');
    collective.getBalance({ endDate: until }).then(balance => {
      let sum = 0;
      for (const t of transactions) {
        if (t.createdAt! < until) {
          sum +=
            (t.amountInHostCurrency || 0) +
            (t.hostFeeInHostCurrency || 0) +
            (t.platformFeeInHostCurrency || 0) +
            (t.paymentProcessorFeeInHostCurrency || 0);
        }
      }
      expect(balance).to.equal(sum);
      done();
    });
  });

  it('computes the balance deducting expenses scheduled for payment', async () => {
    const collective = await fakeCollective();
    await fakeTransaction({
      createdAt: new Date(),
      CollectiveId: collective.id,
      amount: 50000,
      amountInHostCurrency: 50000,
      paymentProcessorFeeInHostCurrency: -5000,
      netAmountInCollectiveCurrency: 45000,
      currency: 'USD',
      hostCurrency: 'USD',
      type: 'CREDIT',
      CreatedByUserId: 2,
      FromCollectiveId: 2,
      platformFeeInHostCurrency: 0,
    });
    await fakeExpense({
      CollectiveId: collective.id,
      status: expenseStatus.SCHEDULED_FOR_PAYMENT,
      amount: 20000,
    });
    await fakeExpense({
      CollectiveId: collective.id,
      status: expenseStatus.PROCESSING,
      amount: 10000,
      // eslint-disable-next-line camelcase
      data: { payout_batch_id: 1 },
    });

    const balanceV1 = await collective.getBalanceWithBlockedFunds({ version: 'v1' });
    expect(balanceV1).to.equal(50000 - 5000 - 20000 - 10000);

    const balance = await collective.getBalanceWithBlockedFunds();
    expect(balance).to.equal(50000 - 5000 - 20000 - 10000);
  });

  it('computes the number of backers', () =>
    collective.getBackersCount().then(count => {
      expect(count).to.equal(users.length);
    }));

  it('computes the number of backers until a certain month', done => {
    const until = new Date('2016-07-01');
    collective.getBackersCount({ until }).then(count => {
      const backers: Record<number, number> = {};
      for (const t of transactions) {
        if (t.amount! > 0 && t.createdAt! < until) {
          backers[t.CreatedByUserId!] = t.amount!;
        }
      }
      expect(count).to.equal(Object.keys(backers).length);
      done();
    });
  });

  it('gets all the expenses', done => {
    let totalExpenses = 0;
    for (const t of transactions) {
      if (t.netAmountInCollectiveCurrency! < 0) {
        totalExpenses++;
      }
    }

    (collective as unknown as CollectiveWithExpenses)
      .getExpenses()
      .then(expenses => {
        expect(expenses.length).to.equal(totalExpenses);
        done();
      })
      .catch(e => {
        console.error('error', e, e.stack);
        done(e);
      });
  });

  it('gets all the expenses in a given month', done => {
    const startDate = new Date('2016-06-01');
    const endDate = new Date('2016-07-01');

    let totalExpenses = 0;

    for (const t of transactions) {
      if (t.netAmountInCollectiveCurrency! < 0 && t.createdAt! > startDate && t.createdAt! < endDate) {
        totalExpenses++;
      }
    }

    (collective as unknown as CollectiveWithExpenses)
      .getExpenses(null, startDate, endDate)
      .then(expenses => {
        expect(expenses.length).to.equal(totalExpenses);
        done();
      })
      .catch(e => {
        console.error('error', e, e.stack);
      });
  });

  describe('updateHostFeeAsSystem', () => {
    it('updates the host and cascades to approved hosted collectives without a custom fee', async () => {
      const host = await fakeActiveHost({ hostFeePercent: 0 });
      const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, hostFeePercent: 0 });
      const customFeeCollective = await fakeCollective({
        HostCollectiveId: host.id,
        hostFeePercent: 2,
        data: { useCustomHostFee: true },
      });

      await host.updateHostFeeAsSystem(7.5);

      await Promise.all([host.reload(), hostedCollective.reload(), customFeeCollective.reload()]);
      expect(host.hostFeePercent).to.equal(7.5);
      expect(hostedCollective.hostFeePercent).to.equal(7.5);
      expect(customFeeCollective.hostFeePercent).to.equal(2);
    });

    it('is a no-op when hostFeePercent is undefined', async () => {
      const host = await fakeActiveHost({ hostFeePercent: 3 });
      await host.updateHostFeeAsSystem(undefined);
      await host.reload();
      expect(host.hostFeePercent).to.equal(3);
    });

    for (const invalidValue of [null, -1, 101, NaN, Infinity, '5']) {
      it(`rejects ${String(invalidValue)} without touching the host or hosted collectives`, async () => {
        const host = await fakeActiveHost({ hostFeePercent: 0 });
        const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, hostFeePercent: 0 });

        await expect(host.updateHostFeeAsSystem(invalidValue as number)).to.be.rejectedWith(/Invalid host fee percent/);

        await Promise.all([host.reload(), hostedCollective.reload()]);
        expect(host.hostFeePercent).to.equal(0);
        expect(hostedCollective.hostFeePercent).to.equal(0);
      });
    }

    it('rejects null even if the current value is already null', async () => {
      const collective = await fakeCollective({ hostFeePercent: null });
      await expect(collective.updateHostFeeAsSystem(null)).to.be.rejectedWith(/Invalid host fee percent/);
    });
  });

  describe('backers', () => {
    it('gets the latest transactions of a user collective', () => {
      return Collective.findOne({ where: { id: user1.CollectiveId } }).then(userCollective => {
        return userCollective!
          .getLatestTransactions(new Date('2016-06-01'), new Date('2016-08-01'), undefined)
          .then(transactions => {
            expect(transactions.length).to.equal(5);
          });
      });
    });

    it('gets the latest transactions of a user collective to open source', () => {
      // we have like 4 users here
      return Collective.findOne({ where: { id: user1.CollectiveId } }).then(userCollective => {
        return userCollective!
          .getLatestTransactions(new Date('2016-06-01'), new Date('2016-08-01'), ['open source'])
          .then(transactions => {
            expect(transactions.length).to.equal(1);
            expect(transactions[0]).to.have.property('amount');
            expect(transactions[0]).to.have.property('currency');
            expect(transactions[0]).to.have.property('collective');
            expect(transactions[0].collective).to.have.property('name');
          });
      });
    });
  });

  describe('canBeUsedAsPayoutProfile', () => {
    const shouldBeUsableAsPayout = (account: CollectiveModel) => expect(account.canBeUsedAsPayoutProfile()).to.be.true;
    const shouldNotBeUsableAsPayout = (account: CollectiveModel) =>
      expect(account.canBeUsedAsPayoutProfile()).to.be.false;

    it('is true for users and organizations (even if host)', async () => {
      shouldBeUsableAsPayout(await fakeCollective({ type: CollectiveType.USER }));
      shouldBeUsableAsPayout(await fakeCollective({ type: CollectiveType.ORGANIZATION }));
      shouldBeUsableAsPayout(await fakeCollective({ type: CollectiveType.ORGANIZATION, hasMoneyManagement: true }));
      shouldBeUsableAsPayout(await fakeCollective({ type: CollectiveType.COLLECTIVE }));
      shouldBeUsableAsPayout(await fakeCollective({ type: CollectiveType.EVENT }));
      shouldBeUsableAsPayout(await fakeCollective({ type: CollectiveType.PROJECT }));
      shouldBeUsableAsPayout(await fakeCollective({ type: CollectiveType.FUND }));
    });

    it('is false for incognito profiles', async () => {
      shouldNotBeUsableAsPayout(await fakeCollective({ type: CollectiveType.USER, isIncognito: true }));
    });
  });

  describe('addUserWithRole', () => {
    it('does not add a member for the HOST role and resolves to undefined', async () => {
      const hostCollective = await fakeCollective();
      const user = await fakeUser();
      const result = await hostCollective.addUserWithRole(user, roles.HOST);
      expect(result).to.be.undefined;
      expect(await models.Member.count({ where: { MemberCollectiveId: user.CollectiveId, role: roles.HOST } })).to.eq(
        0,
      );
    });
  });

  describe('members', () => {
    describe('getAdminUsers', () => {
      it('gets admin users for collective', async () => {
        let admins = await collective.getAdminUsers();
        expect(admins.length).to.equal(0);

        for (const MemberCollectiveId of [user1.CollectiveId, user2.CollectiveId]) {
          await models.MemberInvitation.invite(collective, {
            role: roles.ADMIN,
            MemberCollectiveId,
            CreatedByUserId: user1.id,
          });
        }

        // Invitation needs to be approved before admins can access the email
        const invitation = (await models.MemberInvitation.findOne({
          where: { CollectiveId: collective.id, MemberCollectiveId: user1.CollectiveId, role: 'ADMIN' },
        }))!;
        await invitation.accept();

        admins = await collective.getAdminUsers();
        expect(admins.length).to.equal(1);

        // Approve user 2
        const invitation2 = (await models.MemberInvitation.findOne({
          where: { CollectiveId: collective.id, MemberCollectiveId: user2.CollectiveId, role: 'ADMIN' },
        }))!;
        await invitation2.accept();

        admins = await collective.getAdminUsers();
        expect(admins.length).to.equal(2);
      });

      it('returns the user profile for user', async () => {
        const admins = await user1.collective!.getAdminUsers();
        expect(admins.length).to.eq(1);
        expect(admins[0].id).to.eq(user1.id);
        expect(admins[0].collective).to.be.undefined; // Not returned by default
      });

      it('can return the member collectives if requested', async () => {
        // For collective
        const collectiveAdmins = await collective.getAdminUsers({ collectiveAttributes: null });
        expect(collectiveAdmins[0].collective!.id).to.eq(user1.CollectiveId);

        // For user
        const admins = await user1.collective!.getAdminUsers({ collectiveAttributes: null });
        expect(admins.length).to.eq(1);
        expect(admins[0].id).to.eq(user1.id);
        expect(admins[0].collective!.id).to.eq(user1.CollectiveId);
      });
    });

    describe('getMembersUsers', () => {
      it('filters by role', async () => {
        await models.Member.destroy({ where: { CollectiveId: collective.id } });

        // Some fake data to fool the tests
        await fakeMember({ CreatedByUserId: user1.id });
        await fakeMember({ CreatedByUserId: user1.id });
        await fakeMember({ CollectiveId: collective.id, CreatedByUserId: user1.id });

        // Add some members
        const backer = await fakeUser();
        const admin = await fakeUser();
        const org = await fakeOrganization();
        await fakeMember({
          CollectiveId: collective.id,
          MemberCollectiveId: org.id,
          CreatedByUserId: backer.id,
          role: roles.BACKER,
        });
        await collective.addUserWithRole(backer, roles.BACKER);
        await collective.addUserWithRole(admin, roles.ADMIN);

        // Check results
        const resultAdmins = await collective.getMembersUsers({ role: roles.ADMIN });
        expect(resultAdmins.length).to.equal(1);
        expect(resultAdmins[0].CollectiveId).to.equal(admin.CollectiveId);

        // Not returning the org for backer
        const resultBackers = await collective.getMembersUsers({ role: roles.BACKER });
        expect(resultBackers.length).to.equal(1);
        expect(resultBackers[0].CollectiveId).to.equal(backer.CollectiveId);

        const adminsAndBackers = await collective.getMembersUsers({ role: [roles.BACKER, roles.ADMIN] });
        expect(adminsAndBackers.length).to.equal(2);
        expect(adminsAndBackers[0].CollectiveId).to.equal(backer.CollectiveId);
        expect(adminsAndBackers[1].CollectiveId).to.equal(admin.CollectiveId);
      });
    });
  });

  describe('goals', () => {
    it('returns the next goal based on balance', async () => {
      const goals = [
        {
          type: 'yearlyBudget',
          amount: 500000,
          title: 'hire fte',
        },
        {
          type: 'balance',
          amount: 200000,
          title: 'buy laptop',
        },
      ];
      await collective.update({ settings: { goals } });
      const nextGoal = (await collective.getNextGoal())!;
      expect(nextGoal.type).to.equal('balance');
      expect(nextGoal.amount).to.equal(200000);
      expect(nextGoal.progress).to.equal(0.56);
      expect(nextGoal.percentage).to.equal('56%');
      expect(nextGoal.missing!.amount).to.equal(87500);
    });

    it('returns the next goal based on yearlBudget', async () => {
      const goals = [
        {
          type: 'yearlyBudget',
          amount: 500000,
          title: 'hire fte',
        },
        {
          type: 'balance',
          amount: 5000,
          title: 'buy stickers',
        },
      ];
      await collective.update({ settings: { goals } });
      const nextGoal = (await collective.getNextGoal())!;
      expect(nextGoal.type).to.equal('yearlyBudget');
      expect(nextGoal.amount).to.equal(500000);
      expect(nextGoal.interval).to.equal('year');
      expect(nextGoal.missing!.amount).to.equal(41667);
      expect(nextGoal.missing!.interval).to.equal('month');
    });
  });

  describe('third party accounts handles', () => {
    it('stores Github handle and strip first @ character', async () => {
      const collective = await Collective.create({
        name: 'test',
        slug: 'my-collective',
        githubHandle: '@test',
      } as CreationAttributes<CollectiveModel>);
      expect(collective.githubHandle).to.equal('test');
    });
  });

  // We skip while waiting for a rewrite
  // This is not playing well with the fix in getExpensesForHost
  // https://github.com/opencollective/opencollective-api/pull/2465/commits/d696d29598d185a47dbbf5459e5b671ba6bcceea
  describe.skip('getUsersWhoHaveTotalExpensesOverThreshold', () => {
    it('it gets the correct Users', async () => {
      const year = 2016;
      const threshold = 600e2;

      const usersOverThreshold = await (
        opensourceCollective as unknown as CollectiveWithExpensesOverThreshold
      ).getUsersWhoHaveTotalExpensesOverThreshold({
        threshold,
        year,
      });

      expect(usersOverThreshold.length).to.eq(1);
      expect(usersOverThreshold[0].email).to.eq(users[1].email);
    });
  });

  describe('getTotalBankTransfers', () => {
    let collective: CollectiveModel, order;
    beforeEach(async () => {
      collective = await fakeCollective({ hasMoneyManagement: true });
      order = await fakeOrder({
        status: status.PAID,
        PaymentMethodId: null,
        totalAmount: 100000,
        processedAt: new Date(),
      });
      await fakeTransaction({
        amount: 100000,
        HostCollectiveId: collective.id,
        currency: 'USD',
        OrderId: order.id,
      });
    });

    it('should return the sum of all bank transfers', async () => {
      const totalBankTransfers = await collective.getTotalBankTransfers();
      expect(totalBankTransfers).to.equals(100000);
    });

    it('should consider the fx rate if another currency', async () => {
      order = await fakeOrder({
        status: status.PAID,
        currency: 'EUR',
        PaymentMethodId: null,
        totalAmount: 20000,
        processedAt: new Date(),
      });
      await fakeTransaction({
        amount: 100000,
        HostCollectiveId: collective.id,
        currency: 'EUR',
        hostCurrency: 'GBP',
        OrderId: order.id,
      });

      const fx = await getFxRate('EUR', 'USD');
      const totalBankTransfers = await collective.getTotalBankTransfers();
      expect(totalBankTransfers).to.equals(100000 + 100000 * fx);
    });
  });

  describe('getTotalAddedFunds', () => {
    let collective: CollectiveModel, order, paymentMethod: PaymentMethod;
    beforeEach(async () => {
      collective = await fakeCollective({ hasMoneyManagement: true });
      paymentMethod = await fakePaymentMethod({
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.HOST,
        data: {},
        CollectiveId: collective.id,
      });
      order = await fakeOrder({
        status: status.PAID,
        totalAmount: 100000,
        processedAt: new Date(),
        PaymentMethodId: paymentMethod.id,
      });
      await fakeTransaction({
        amount: 100000,
        HostCollectiveId: collective.id,
        currency: 'USD',
        OrderId: order.id,
      });
    });

    it('should return the sum of all bank transfers', async () => {
      const totalAddedFunds = await collective.getTotalAddedFunds();
      expect(totalAddedFunds).to.equals(100000);
    });

    it('should consider the fx rate if another currency', async () => {
      order = await fakeOrder({
        status: status.PAID,
        currency: 'EUR',
        PaymentMethodId: paymentMethod.id,
        totalAmount: 20000,
        processedAt: new Date(),
      });
      await fakeTransaction({
        amount: 100000,
        HostCollectiveId: collective.id,
        currency: 'EUR',
        hostCurrency: 'GBP',
        OrderId: order.id,
      });

      const fx = await getFxRate('EUR', 'USD');
      const totalAddedFunds = await collective.getTotalAddedFunds();
      expect(totalAddedFunds).to.equals(100000 + 100000 * fx);
    });
  });

  describe('getTotalTransferwisePayouts', () => {
    let collective: CollectiveModel, expense: Expense, payoutMethod: PayoutMethod;
    beforeEach(async () => {
      collective = await fakeCollective({ hasMoneyManagement: true });
      payoutMethod = await fakePayoutMethod({
        type: PayoutMethodTypes.BANK_ACCOUNT,
      });
      expense = await fakeExpense({
        status: status.PAID,
        amount: 100000,
        PayoutMethodId: payoutMethod.id,
      });
      await fakeTransaction({
        amount: 100000,
        HostCollectiveId: collective.id,
        currency: 'USD',
        ExpenseId: expense.id,
        type: 'DEBIT',
      });
    });

    it('should return the sum of all bank transfers', async () => {
      const totalAddedFunds = await collective.getTotalTransferwisePayouts();
      expect(totalAddedFunds).to.equals(100000);
    });

    it('should consider the fx rate if another currency', async () => {
      await fakeExpense({
        status: status.PAID,
        amount: 50000,
        PayoutMethodId: payoutMethod.id,
      });
      await fakeTransaction({
        amount: 50000,
        HostCollectiveId: collective.id,
        currency: 'EUR',
        ExpenseId: expense.id,
        type: 'DEBIT',
      });

      const fx = await getFxRate('EUR', 'USD');
      const totalAddedFunds = await collective.getTotalTransferwisePayouts();
      expect(totalAddedFunds).to.equals(100000 + 50000 * fx);
    });
  });

  describe('policies', () => {
    let collective: CollectiveModel;
    beforeEach(async () => {
      collective = await fakeCollective({ hasMoneyManagement: true });
    });

    it('should set policies', async () => {
      await collective.setPolicies({
        [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true },
      } as Partial<Policies>);

      expect(collective.data.policies).to.deep.equal({ [POLICIES.EXPENSE_AUTHOR_CANNOT_APPROVE]: { enabled: true } });
    });

    it('should fail setting policies if policy does not exists', async () => {
      return expect(collective.setPolicies({ FAKE_POLICY: true } as unknown as Policies)).to.eventually.be.rejected;
    });
  });

  describe('location', () => {
    it('validates latitude/longitude', async () => {
      // Invalid
      await expect(fakeCollective({ location: locationData({ geoLocationLatLong: 42 }) })).to.be.rejected;
      await expect(fakeCollective({ location: locationData({ geoLocationLatLong: 'nope' }) })).to.be.rejected;
      await expect(fakeCollective({ location: locationData({ geoLocationLatLong: {} }) })).to.be.rejected;
      await expect(fakeCollective({ location: locationData({ geoLocationLatLong: { type: 'Point' } }) })).to.be
        .rejected;
      await expect(
        fakeCollective({ location: locationData({ geoLocationLatLong: { type: 'Point', coordinates: 42 } }) }),
      ).to.be.rejected;
      await expect(
        fakeCollective({ location: locationData({ geoLocationLatLong: { type: 'Point', coordinates: [55] } }) }),
      ).to.be.rejected;
      await expect(
        fakeCollective({ location: locationData({ geoLocationLatLong: { type: 'TOTO', coordinates: [55, -66] } }) }),
      ).to.be.rejected;

      // Valid
      await expect(fakeCollective({ location: locationData({ geoLocationLatLong: null }) })).to.be.fulfilled;
      await expect(
        fakeCollective({ location: locationData({ geoLocationLatLong: { type: 'Point', coordinates: [55, -66] } }) }),
      ).to.be.fulfilled;
    });
  });

  describe('features', () => {
    let collective: CollectiveModel;
    beforeEach(async () => {
      collective = await fakeCollective();
    });

    it('should disable comaptible feature', async () => {
      await collective.disableFeature(FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS);
      expect(collective.data.features).to.have.property(FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS).equals(false);
    });

    it('should enable comaptible feature', async () => {
      await collective.enableFeature(FEATURE.RECEIVE_FINANCIAL_CONTRIBUTIONS);
      expect(collective.data.features).to.be.undefined;
    });

    it('should throw if feature is not supported', async () => {
      return expect(collective.enableFeature('RECEIVE_POTATOES_FOR_THE_GIANT_RACLETTE' as FEATURE)).to.eventually.be
        .rejected;
    });
  });

  describe('settings', () => {
    describe('custom thank you email message', () => {
      it('sanitizes the HTML', async () => {
        const collective = await fakeCollective({
          settings: {
            customEmailMessage:
              '<div>Some content with an iframe <iframe></iframe> and an <img src="/test.jpg"></img></div>',
          },
        });

        expect(collective.settings.customEmailMessage).to.equal(
          '<div>Some content with an iframe  and an <img src="/test.jpg" /></div>',
        );
      });

      it('checks the length ', async () => {
        await expect(fakeCollective({ settings: { customEmailMessage: repeat('x', 600) } })).to.be.rejectedWith(
          'Validation error: Custom "Thank you" email message should be less than 500 characters',
        );
      });

      it('checks the length (ignoring the HTML)', async () => {
        await expect(fakeCollective({ settings: { customEmailMessage: repeat('<div>x</div>', 499) } })).to.be.fulfilled;
      });
    });

    describe('virtual cards policy', () => {
      it('sanitizes the HTML', async () => {
        const collective = await fakeCollective();
        const attachment = JSON.stringify({ content: '<style>* { color: red }</style>' }).replaceAll('"', '&quot;');
        await collective.update({
          settings: {
            ...collective.settings,
            virtualcards: {
              requestcard: true,
              policy: `<style>* { color: red }</style><iframe src="https://opencollective.com"></iframe><figure data-trix-attachment="${attachment}"></figure><div>Keep your <strong>receipts</strong><ul><li>All</li></ul></div>`,
            },
          },
        });

        expect(collective.settings.virtualcards).to.deep.equal({
          requestcard: true,
          policy: '<div>Keep your <strong>receipts</strong><ul><li>All</li></ul></div>',
        });
      });

      it('accepts a value that is not a string', async () => {
        const collective = await fakeCollective();
        for (const [policy, expected] of [
          [{}, '[object Object]'],
          [['<strong>All</strong><style>* { color: red }</style>'], '<strong>All</strong>'],
        ]) {
          await collective.update({ settings: { ...collective.settings, virtualcards: { policy } } as any }); // eslint-disable-line @typescript-eslint/no-explicit-any
          expect(collective.settings.virtualcards?.policy).to.eq(expected);
        }
      });
    });
  });

  describe('getHostCollective', () => {
    it('returns the host of the account', async () => {
      const host = await fakeActiveHost();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      expect((await collective.getHostCollective())!.id).to.equal(host.id);
      expect(await collective.getHostCollectiveId()).to.equal(host.id);
    });

    it('returns the host itself for a host', async () => {
      const host = await fakeActiveHost();
      expect((await host.getHostCollective())!.id).to.equal(host.id);
      expect(await host.getHostCollectiveId()).to.equal(host.id);
    });

    it('uses the host of the parent for projects and events without a host of their own', async () => {
      const host = await fakeActiveHost();
      const parent = await fakeCollective({ HostCollectiveId: host.id });
      for (const child of [
        await fakeProject({ ParentCollectiveId: parent.id }),
        await fakeEvent({ ParentCollectiveId: parent.id }),
      ]) {
        await child.update({ HostCollectiveId: null, isActive: true });
        expect((await child.getHostCollective())!.id).to.equal(host.id);
        expect(await child.getHostCollectiveId()).to.equal(host.id);
      }
    });

    it('only uses the host of an inactive parent with returnEvenIfNotApproved', async () => {
      const host = await fakeActiveHost();
      const parent = await fakeCollective({ HostCollectiveId: host.id, isActive: false, approvedAt: null });
      const project = await fakeProject({ ParentCollectiveId: parent.id });
      await project.update({ HostCollectiveId: null, isActive: true });

      expect(await project.getHostCollective()).to.be.null;
      expect(await project.getHostCollectiveId()).to.be.null;
      expect((await project.getHostCollective({ returnEvenIfNotApproved: true }))!.id).to.equal(host.id);
      expect(await project.getHostCollectiveId({ returnEvenIfNotApproved: true })).to.equal(host.id);
    });
  });

  describe('getAccountForPaymentProvider', () => {
    it('returns the connected account for specific service', async () => {
      const collective = await fakeCollective();
      const connectedAccount = await fakeConnectedAccount({ CollectiveId: collective.id, service: Service.STRIPE });

      const account = await collective.getAccountForPaymentProvider(Service.STRIPE);
      expect(account!.id).to.equal(connectedAccount.id);
    });

    it('returns the mirrored Wise connected account', async () => {
      const collective = await fakeCollective();
      const connectedAccount = await fakeConnectedAccount({ service: Service.TRANSFERWISE });
      await fakeConnectedAccount({
        CollectiveId: collective.id,
        service: Service.TRANSFERWISE,
        data: { MirrorConnectedAccountId: connectedAccount.id },
      });
      await multiple(fakeConnectedAccount, 2, { service: Service.TRANSFERWISE });

      const account = await collective.getAccountForPaymentProvider(Service.TRANSFERWISE);
      expect(account!.id).to.equal(connectedAccount.id);
    });
  });

  describe('info', () => {
    it('does not include the raw data JSONB column', async () => {
      const collective = await fakeCollective({
        data: { privateInstructions: 'secret', spamReport: { score: 0.1 } as SpamAnalysisReport },
      });

      expect(collective.info).to.not.have.property('data');
      expect(collective.info).to.include.keys('id', 'slug', 'name', 'settings');
    });
  });

  describe('generateSlug', () => {
    it('returns the base slug when available', async () => {
      const slug = await Collective.generateSlug('completely-unique-test-slug');
      expect(slug).to.equal('completely-unique-test-slug');
    });

    it('slugifies by default', async () => {
      const slug = await Collective.generateSlug('My Cool Collective!');
      expect(slug).to.equal('my-cool-collective');
    });

    it('appends a random suffix when the slug is taken', async () => {
      const existing = await fakeCollective({ slug: 'taken-slug' });
      try {
        const slug = await Collective.generateSlug('taken-slug');
        expect(slug).to.match(/^taken-slug-[0-9a-f]{8}$/);
      } finally {
        await existing.destroy();
      }
    });

    it('returns an incognito-prefixed slug for "incognito"', async () => {
      const slug = await Collective.generateSlug('incognito');
      expect(slug).to.match(/^incognito(-[0-9a-f]{8})?$/);
    });

    it('returns a random user-* slug for falsy input', async () => {
      const slug = await Collective.generateSlug('');
      expect(slug).to.match(/^user-[0-9a-f]{8}$/);
    });

    it('returns a random user-* slug for reserved slugs', async () => {
      const slug = await Collective.generateSlug('about');
      expect(slug).to.match(/^user-[0-9a-f]{8}$/);
    });
  });

  describe('getYearlyBudgetAmount', () => {
    it('forwards the provided loaders to the budget calculation', async () => {
      const collective = await fakeCollective({ currency: 'USD' });
      const loadedIds: number[] = [];
      const yearlyBudgetLoader = {
        load: async (id: number) => {
          loadedIds.push(id);
          return { value: 4200, currency: 'USD' };
        },
      };

      const result = await collective.getYearlyBudgetAmount({
        loaders: { Collective: { yearlyBudget: yearlyBudgetLoader } },
      });

      expect(loadedIds).to.deep.equal([collective.id]);
      expect(result).to.deep.equal({ value: 4200, currency: 'USD' });
    });
  });

  describe('setCurrency', () => {
    const getOpenCollectivePaymentMethods = (CollectiveId: number) =>
      models.PaymentMethod.findAll({
        where: { CollectiveId, service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE },
        order: [['id', 'ASC']],
      });

    it('updates the currency of the opencollective host and collective payment methods', async () => {
      const organization = await fakeOrganization({ currency: 'USD' });
      await organization.activateMoneyManagement({ silent: true });
      const paymentMethodsBefore = await getOpenCollectivePaymentMethods(organization.id);
      expect(paymentMethodsBefore.map(pm => [pm.type, pm.currency])).to.have.deep.members([
        [PAYMENT_METHOD_TYPE.HOST, 'USD'],
        [PAYMENT_METHOD_TYPE.COLLECTIVE, 'USD'],
      ]);

      await organization.setCurrency('EUR');

      await organization.reload();
      expect(organization.currency).to.eq('EUR');
      const paymentMethodsAfter = await getOpenCollectivePaymentMethods(organization.id);
      expect(paymentMethodsAfter.map(pm => [pm.id, pm.type, pm.currency])).to.have.deep.members(
        paymentMethodsBefore.map(pm => [pm.id, pm.type, 'EUR']),
      );

      // Getters must return the existing payment methods rather than creating new ones
      const hostPaymentMethod = await organization.getOrCreateHostPaymentMethod();
      const internalPaymentMethod = await organization.getOrCreateInternalPaymentMethod();
      expect(paymentMethodsBefore.map(pm => pm.id)).to.include.members([
        hostPaymentMethod.id,
        internalPaymentMethod.id,
      ]);
      expect(await getOpenCollectivePaymentMethods(organization.id)).to.have.length(2);
    });

    it('does not update payment methods that already have transactions', async () => {
      const organization = await fakeOrganization({ currency: 'USD' });
      await organization.activateMoneyManagement({ silent: true });
      const hostPaymentMethod = await organization.getOrCreateHostPaymentMethod();
      const internalPaymentMethod = await organization.getOrCreateInternalPaymentMethod();
      // Recorded with hostCurrency=EUR so that the host currency change itself is allowed
      await fakeTransaction({
        PaymentMethodId: hostPaymentMethod.id,
        HostCollectiveId: organization.id,
        currency: 'EUR',
        hostCurrency: 'EUR',
      });

      await organization.setCurrency('EUR');

      await hostPaymentMethod.reload();
      await internalPaymentMethod.reload();
      expect(hostPaymentMethod.currency).to.eq('USD');
      expect(internalPaymentMethod.currency).to.eq('EUR');
    });

    it('does not touch payment methods from other services or types', async () => {
      const organization = await fakeOrganization({ currency: 'USD' });
      const giftCard = await fakePaymentMethod({
        CollectiveId: organization.id,
        service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
        type: PAYMENT_METHOD_TYPE.GIFTCARD,
        currency: 'USD',
      });
      const creditCard = await fakePaymentMethod({
        CollectiveId: organization.id,
        service: PAYMENT_METHOD_SERVICE.STRIPE,
        type: PAYMENT_METHOD_TYPE.CREDITCARD,
        currency: 'USD',
      });

      await organization.setCurrency('EUR');

      await giftCard.reload();
      await creditCard.reload();
      expect(giftCard.currency).to.eq('USD');
      expect(creditCard.currency).to.eq('USD');
    });

    it('cascades to the payment methods of hosted collectives, events and projects', async () => {
      const host = await fakeOrganization({ currency: 'USD' });
      await host.activateMoneyManagement({ silent: true });
      const hostedCollective = await fakeCollective({ HostCollectiveId: host.id, currency: 'USD' });
      const event = await fakeEvent({ ParentCollectiveId: hostedCollective.id, currency: 'USD' });
      const project = await fakeProject({ ParentCollectiveId: hostedCollective.id, currency: 'USD' });
      const accounts = [hostedCollective, event, project];
      for (const account of accounts) {
        // Clear any payment method created by the fakers, to only keep one we control
        await models.PaymentMethod.destroy({ where: { CollectiveId: account.id }, force: true });
        await fakePaymentMethod({
          CollectiveId: account.id,
          service: PAYMENT_METHOD_SERVICE.OPENCOLLECTIVE,
          type: PAYMENT_METHOD_TYPE.COLLECTIVE,
          currency: 'USD',
        });
      }

      await host.setCurrency('EUR');

      for (const account of accounts) {
        await account.reload();
        expect(account.currency).to.eq('EUR');
        const paymentMethods = await getOpenCollectivePaymentMethods(account.id);
        expect(paymentMethods.map(pm => pm.currency)).to.deep.eq(['EUR']);
      }
    });

    it('refuses a new currency for an account with transactions as a host in another one', async () => {
      const organization = await fakeOrganization({ currency: 'USD' });
      await organization.activateMoneyManagement({ silent: true });
      await fakeTransaction({ HostCollectiveId: organization.id, hostCurrency: 'USD' });
      const expectedError = 'You cannot change the currency of an Host with transactions';
      await expect(organization.setCurrency('EUR')).to.be.rejectedWith(expectedError);

      // Money management can be turned on again
      await organization.deactivateMoneyManagement({ silent: true });
      await expect(organization.setCurrency('EUR')).to.be.rejectedWith(expectedError);

      await organization.reload();
      expect(organization.currency).to.eq('USD');
    });
  });
});
