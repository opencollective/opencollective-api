import { URL } from 'url';

import { expect } from 'chai';
import config from 'config';
import type { JwtPayload } from 'jsonwebtoken';
import { ValidationError } from 'sequelize';
import { SinonFakeTimers, stub, useFakeTimers } from 'sinon';

import { CollectiveType } from '../../../server/constants/collectives';
import { Service } from '../../../server/constants/connected-account';
import MemberRoles from '../../../server/constants/roles';
import { ValidationFailed } from '../../../server/graphql/errors';
import * as auth from '../../../server/lib/auth';
import models, { sequelize, User as UserModel } from '../../../server/models';
import { randEmail } from '../../stores';
import {
  fakeCollective,
  fakeConnectedAccount,
  fakeEvent,
  fakeOrganization,
  fakeUser,
  multiple,
} from '../../test-helpers/fake-data';
import * as utils from '../../utils';
const userData = utils.data('user1');

/** `password` is not a model attribute: it is ignored by Sequelize, but kept to preserve the original fixtures. */
const withLegacyPassword = (email: string, password = '123456') =>
  ({ email, password }) as Parameters<typeof User.create>[0];

const { User } = models;

/** Links a user to an account without going through the model, like the legacy data did */
const linkUserInDB = (user, CollectiveId: number) =>
  sequelize.query(`UPDATE "Users" SET "CollectiveId" = :CollectiveId WHERE id = :id`, {
    replacements: { CollectiveId, id: user.id },
  });

describe('server/models/User', () => {
  beforeEach(() => utils.resetTestDB());

  /**
   * Create a user.
   */
  describe('#create', () => {
    it('fails without email', () => {
      return expect(User.create({})).to.be.rejectedWith(
        ValidationError,
        'notNull Violation: User.email cannot be null',
      );
    });

    it('fails if invalid email', () => {
      User.create({ email: 'johndoe' }).catch(err => expect(err).to.exist);
    });

    it('successfully creates a user and lowercase email', async () => {
      const user = await User.create({ email: userData.email });
      expect(user).to.have.property('email', userData.email.toLowerCase());
      expect(user).to.have.property('createdAt');
      expect(user).to.have.property('updatedAt');
    });
  });

  describe('CollectiveId', () => {
    it('can be linked to a USER profile', async () => {
      const user = await fakeUser();
      const otherProfile = await fakeCollective({ type: CollectiveType.USER, HostCollectiveId: null });
      await user.update({ CollectiveId: otherProfile.id });
      await user.reload();
      expect(user.CollectiveId).to.eq(otherProfile.id);
    });

    it('rejects a link to a non-USER account on update', async () => {
      const user = await fakeUser();
      const organization = await fakeOrganization();
      await expect(user.update({ CollectiveId: organization.id })).to.be.rejectedWith(
        ValidationFailed,
        'A user can only be linked to an individual profile',
      );
      await user.reload();
      expect(user.CollectiveId).to.not.eq(organization.id);
    });

    it('rejects a link to a non-USER account on create', async () => {
      const collective = await fakeCollective();
      await expect(User.create({ email: randEmail(), CollectiveId: collective.id })).to.be.rejectedWith(
        ValidationFailed,
        'A user can only be linked to an individual profile',
      );
    });

    it('rejects a link to a non-USER account on bulk update', async () => {
      const user = await fakeUser();
      const organization = await fakeOrganization();
      await expect(User.update({ CollectiveId: organization.id }, { where: { id: user.id } })).to.be.rejectedWith(
        ValidationFailed,
        'A user can only be linked to an individual profile',
      );
      await user.reload();
      expect(user.CollectiveId).to.not.eq(organization.id);
    });

    it('can be linked to a USER profile on bulk update', async () => {
      const user = await fakeUser();
      const otherProfile = await fakeCollective({ type: CollectiveType.USER, HostCollectiveId: null });
      await User.update({ CollectiveId: otherProfile.id }, { where: { id: user.id } });
      await user.reload();
      expect(user.CollectiveId).to.eq(otherProfile.id);
    });

    it('does not block other updates of users already linked to a non-USER account', async () => {
      const user = await fakeUser();
      const organization = await fakeOrganization();
      await linkUserInDB(user, organization.id);
      await user.reload();
      await user.update({ newsletterOptIn: true });
      expect(user.newsletterOptIn).to.be.true;
    });
  });

  describe('#createUserWithCollective', () => {
    it('uses a placeholder name and a "user" slug if name is not provided', () => {
      const userParams = { email: 'frank@zappa.com' };
      return User.createUserWithCollective(userParams).then(user => {
        expect(user.collective.name).to.equal('user');
        expect(user.collective.slug).to.match(/^user-[0-9a-f]{8}$/);
      });
    });

    it('uses "user" slug if name is not sluggifyable', () => {
      return User.createUserWithCollective({ email: randEmail('user@domain.com'), name: '????...' }).then(user => {
        expect(user.collective.name).to.equal('user');
        expect(user.collective.slug).to.match(/^user-[0-9a-f]{8}$/);
      });
    });

    it('knows how to deal with special characters', () => {
      return User.createUserWithCollective({
        email: randEmail('user@domain.com'),
        name: '很棒的用户 awesome',
      }).then(user => {
        expect(user.collective.slug).to.equal('hen3-bang4-de-yong4-hu4-awesome');
      });
    });

    it('allows the profile completion requirement to be overridden', async () => {
      const user = await User.createUserWithCollective({
        email: randEmail('user@domain.com'),
        data: { customFlag: true, requiresProfileCompletion: false },
      });

      expect(user.collective.data).to.include({ customFlag: true, requiresProfileCompletion: false, UserId: user.id });
    });
  });

  /**
   * Get a user.
   */
  describe('#get', () => {
    beforeEach(() => User.create(userData));

    it('successfully get a user, user.info and user.public return correct information', done => {
      User.findOne({}).then(user => {
        expect(user.info).to.have.property('email');
        expect(user.public).to.not.have.property('email');
        done();
      });
    });
  });

  describe('#jwt', () => {
    // Ensure the date will start at 0 instead of starting at epoch so
    // date related things can be tested
    let clock: SinonFakeTimers;
    beforeEach(
      () =>
        (clock = useFakeTimers({
          now: 0,
          toFake: ['Date'],
        })),
    );
    afterEach(() => clock.restore());

    it('should generate valid JWTokens with user data', async () => {
      // Given a user instance
      const user = await User.create(withLegacyPassword('foo@oc.com'));

      // When the token is generated
      const token = user.jwt();

      // Then the token should be valid
      const decoded = auth.verifyJwt(token) as JwtPayload;

      // And then the decoded token should contain the user data
      expect(Number(decoded.sub)).to.equal(user.id);

      // And then the default expiration of the token should have a
      // short life time
      expect(decoded.exp).to.equal(auth.TOKEN_EXPIRATION_LOGIN);
    });
  });

  describe('permissions', () => {
    describe('isAdminOfCollective', () => {
      it('returns true if user is a direct admin of the collective', async () => {
        const user = await fakeUser();
        const collective = await fakeCollective({ admin: user });
        await user.populateRoles();
        expect(user.isAdminOfCollective(collective)).to.be.true;
      });

      it('returns true if user is an admin of the parent', async () => {
        const user = await fakeUser();
        const parent = await fakeCollective({ admin: user });
        const collective = await fakeEvent({ ParentCollectiveId: parent.id });
        await user.populateRoles();
        expect(user.isAdminOfCollective(collective)).to.be.true;
      });

      it('returns false if user is not an admin of the collective', async () => {
        const collective = await fakeCollective();

        const randomUser = await fakeUser();
        await randomUser.populateRoles();
        expect(randomUser.isAdminOfCollective(collective)).to.be.false;

        const hostAdmin = await fakeUser();
        await collective.host.addUserWithRole(hostAdmin, 'ADMIN');
        await hostAdmin.populateRoles();
        expect(hostAdmin.isAdminOfCollective(collective)).to.be.false;
      });
    });

    describe('hasRoleInCollectiveOrHost', () => {
      it('returns true if user has any of the roles in the collective', async () => {
        const user = await fakeUser();
        const collective = await fakeCollective({ admin: user });
        await user.populateRoles();
        expect(user.hasRoleInCollectiveOrHost(['ADMIN', 'ACCOUNTANT'], collective)).to.be.true;
      });

      it('returns true if user has any of the roles on the parent collective', async () => {
        const user = await fakeUser();
        const parent = await fakeCollective({ admin: user });
        const collective = await fakeEvent({ ParentCollectiveId: parent.id });
        await user.populateRoles();
        expect(user.hasRoleInCollectiveOrHost('ADMIN', collective)).to.be.true;
      });

      it('returns true if user has any of the roles in the host', async () => {
        const user = await fakeUser();
        const collective = await fakeCollective();
        await collective.host.addUserWithRole(user, 'ADMIN');
        await user.populateRoles();
        expect(user.hasRoleInCollectiveOrHost(['ADMIN', 'ACCOUNTANT'], collective)).to.be.true;
      });

      it('returns false if user does not have any of the roles in the collective or host', async () => {
        const user = await fakeUser();
        const collective = await fakeCollective();
        await user.populateRoles();
        expect(user.hasRoleInCollectiveOrHost(['ADMIN', 'ACCOUNTANT'], collective)).to.be.false;

        await collective.addUserWithRole(user, 'ADMIN');
        expect(user.hasRoleInCollectiveOrHost(['BACKER'], collective)).to.be.false;
      });
    });

    describe('getCollectiveIdsForRoles', () => {
      it('returns an empty set when roles have not been populated', async () => {
        const user = await fakeUser();
        const ids = user.getCollectiveIdsForRoles(new Set([MemberRoles.ADMIN]));
        expect(ids.size).to.equal(0);
      });

      it('returns collective ids where the user has at least one of the requested roles', async () => {
        const user = await fakeUser();
        const asAdmin = await fakeCollective({ admin: user });
        const asAccountantCollective = await fakeCollective();
        await asAccountantCollective.addUserWithRole(user, 'ACCOUNTANT');
        const backerOnly = await fakeCollective();
        await backerOnly.addUserWithRole(user, 'BACKER');
        await user.populateRoles({ force: true });

        const adminOrAccountant = user.getCollectiveIdsForRoles(new Set([MemberRoles.ADMIN, MemberRoles.ACCOUNTANT]));
        expect(adminOrAccountant.has(asAdmin.id)).to.be.true;
        expect(adminOrAccountant.has(asAccountantCollective.id)).to.be.true;
        expect(adminOrAccountant.has(backerOnly.id)).to.be.false;

        const adminOnly = user.getCollectiveIdsForRoles(new Set([MemberRoles.ADMIN]));
        expect(adminOnly.has(asAdmin.id)).to.be.true;
        expect(adminOnly.has(asAccountantCollective.id)).to.be.false;
      });
    });
  });

  describe('#generateLoginLink', () => {
    it('contains the right base URL from config and the right query parameter', async () => {
      // Given a user instance with a mocked `jwt` method
      const user = await User.create(withLegacyPassword('foo@oc.com'));
      const mockUser = stub(user, 'jwt').callsFake(() => 'foo');

      // When a login link is created
      const link = user.generateLoginLink('/path/to/redirect', undefined);

      // Then the link should contain the right url
      const parsedUrl = new URL(link);
      expect(`${parsedUrl.protocol}//${parsedUrl.host}`).to.equal(config.host.website);
      expect(parsedUrl.searchParams.get('next')).to.equal('/path/to/redirect');
      expect(parsedUrl.pathname).to.equal('/signin/foo');

      // And Then restore the mock
      mockUser.restore();
    });

    describe('carries the redirect as a single encoded `next` parameter', () => {
      let user: UserModel;

      beforeEach(async () => {
        user = await fakeUser();
        stub(user, 'jwt').returns('foo');
      });

      const getNext = (link: string) => {
        const parsedUrl = new URL(link);
        expect(`${parsedUrl.protocol}//${parsedUrl.host}`).to.equal(config.host.website);
        expect(parsedUrl.pathname).to.equal('/signin/foo');
        expect([...parsedUrl.searchParams.keys()]).to.deep.equal(['next']);
        return parsedUrl.searchParams.get('next');
      };

      const cases: Array<[string, unknown, string]> = [
        ['the root path', '/', '/'],
        ['a simple path', '/foo', '/foo'],
        ['a path with a query string', '/foo?a=1&b=2', '/foo?a=1&b=2'],
        ['an encoded path with a query string', encodeURIComponent('/foo?a=1&b=2'), '/foo?a=1&b=2'],
        ['an encoded absolute URL', encodeURIComponent('https://example.org/path'), 'https://example.org/path'],
        ['a value that is not valid URI encoding', '/foo%E0%A4%A', '/foo%E0%A4%A'],
        ['a value that cannot be URI encoded', '/foo\ud800', '/'],
        [
          'a redirect containing quotes and markup',
          `"><a href='https://example.org/'>`,
          `"><a href='https://example.org/'>`,
        ],
        ['undefined', undefined, '/'],
        ['null', null, '/'],
        ['an empty string', '', '/'],
        ['an object', { path: '/foo' }, '/'],
        ['an array', ['/foo', '/bar'], '/'],
      ];

      for (const [label, redirect, expectedNext] of cases) {
        it(`with ${label}`, () => {
          const link = user.generateLoginLink(redirect, undefined);
          expect(getNext(link)).to.equal(expectedNext);
          expect(link).to.not.match(/["<> ]/);
        });
      }

      it('keeps the same link for clients that send an encoded redirect', () => {
        for (const path of ['/', '/dashboard', '/foo?a=1&b=2', 'https://example.org/path']) {
          const encoded = encodeURIComponent(path);
          expect(user.generateLoginLink(encoded, undefined)).to.equal(
            `${config.host.website}/signin/foo?next=${encoded}`,
          );
        }
      });
    });
  });

  describe('#generateConnectedAccountVerifiedToken', () => {
    it('generates a valid token with right expiration time', async () => {
      // Given a user instance with a mocked `jwt` method
      const user = await User.create(withLegacyPassword('foo@oc.com'));
      const mockUser = stub(user, 'jwt').returns('foo');

      // When an account verification link is created
      const output = user.generateConnectedAccountVerifiedToken(1, 'user');

      // Then the expiration time should match with a constant
      expect(output).to.equal('foo');
      expect(mockUser.firstCall.args[1]).to.equal(auth.TOKEN_EXPIRATION_CONNECTED_ACCOUNT);

      // And then restore the mocked object
      mockUser.restore();
    });
  });

  describe('class methods', () => {
    beforeEach(() => utils.resetTestDB());
    beforeEach(() => User.createUserWithCollective(utils.data('user1')));

    it('creates a new user collective and generates a unique slug', () => {
      const email = 'xavier.damman@email.com';
      return User.createUserWithCollective({
        email,
        name: 'Xavier Damman',
      })
        .then(user => {
          expect(user.email).to.equal(email);
          expect(user.collective.slug).to.equal('xavier-damman');
          expect(user.collective.type).to.equal('USER');
          return User.createUserWithCollective({
            name: 'Xavier Damman',
            email: 'xavierdamman+test@mail.com',
          });
        })
        .then(user2 => {
          expect(user2.collective.slug).to.match(/^xavier-damman-[0-9a-f]{8}$/);
          expect(user2.collective.name).to.equal('Xavier Damman');
        });
    });
  });

  describe('setPassword', () => {
    it('rejects passwords that are too long or too short with a typed validation error', async () => {
      const user = await fakeUser();
      await expect(user.setPassword('a'.repeat(73))).to.be.rejectedWith(
        ValidationFailed,
        'Password is too long, should not be more than 72 bytes.',
      );
      await expect(user.setPassword('abc')).to.be.rejectedWith(
        ValidationFailed,
        'Password must be at least 6 characters long.',
      );
    });
  });

  describe('safeDestroy', () => {
    it('does not delete a non-USER account the user is linked to', async () => {
      const user = await fakeUser();
      const profile = user.collective;
      const organization = await fakeOrganization();
      await linkUserInDB(user, organization.id);
      await user.reload();
      await user.safeDestroy();

      const deletedUser = await User.findByPk(user.id, { paranoid: false });
      expect(deletedUser.deletedAt).to.not.be.null;
      await organization.reload();
      expect(organization.deletedAt).to.be.null;
      await profile.reload();
      expect(profile.deletedAt).to.be.null;
    });

    it('soft-deletes the user and frees up the email', async () => {
      const email = randEmail();
      const user = await fakeUser({ email });
      await user.safeDestroy();

      const deletedUser = await User.findByPk(user.id, { paranoid: false });
      expect(deletedUser.deletedAt).to.not.be.null;
      const deletedProfile = await models.Collective.findByPk(user.CollectiveId, { paranoid: false });
      expect(deletedProfile.deletedAt).to.not.be.null;
      expect(deletedUser.email).to.not.eq(email);
      expect(deletedUser.email.startsWith(`${email.split('@')[0]}-`)).to.be.true;
      expect(deletedUser.email.endsWith(`@${email.split('@')[1]}`)).to.be.true;
    });

    it('works when the email local part is close to the 64 characters limit', async () => {
      const email = `${'a'.repeat(60)}@example.com`;
      const user = await fakeUser({ email });
      await user.safeDestroy();

      const deletedUser = await User.findByPk(user.id, { paranoid: false });
      expect(deletedUser.deletedAt).to.not.be.null;
      expect(deletedUser.email).to.not.eq(email);
      expect(deletedUser.email.split('@')[0]).to.have.length.lte(64);
      expect(deletedUser.email.split('@')[1]).to.eq('example.com');
    });

    it('works when the email is close to the 128 characters limit', async () => {
      const domain = `${'b'.repeat(60)}.${'c'.repeat(10)}.com`;
      const email = `${'a'.repeat(50)}@${domain}`;
      const user = await fakeUser({ email });
      await user.safeDestroy();

      const deletedUser = await User.findByPk(user.id, { paranoid: false });
      expect(deletedUser.deletedAt).to.not.be.null;
      expect(deletedUser.email).to.not.eq(email);
      expect(deletedUser.email).to.have.length.lte(128);
      expect(deletedUser.email.split('@')[1]).to.eq(domain);
    });
  });

  describe('findRelatedUsersByIp', () => {
    it('returns empty list if there are no other useres sharing the same IP', async () => {
      await fakeUser({ data: { lastSignInRequest: { ip: '201.32.14.2' }, creationRequest: { ip: '201.32.14.2' } } });
      const user = await fakeUser({ data: { creationRequest: { ip: '143.23.13.2' } } });

      const relatedUsers = await user.findRelatedUsersByIp();
      expect(relatedUsers).to.have.length(0);
    });

    it('returns list of users that are using the same IP address', async () => {
      const ip = '192.168.0.27';

      await fakeUser({ data: { lastSignInRequest: { ip: '201.32.14.2' }, creationRequest: { ip: '201.32.14.2' } } });
      const otherUser = await fakeUser({ data: { lastSignInRequest: { ip } } });
      const user = await fakeUser({ data: { creationRequest: { ip } } });

      const relatedUsers = await user.findRelatedUsersByIp();
      expect(relatedUsers).to.have.length(1);
      expect(relatedUsers).to.have.nested.property('[0].id', otherUser.id);
    });
  });

  describe('findRelatedUsersByConnectedAccounts', () => {
    let user1, user2, user3, user4;
    beforeEach(async () => {
      [user1, user2, user3, user4] = await multiple(fakeUser, 10, {});
      await fakeConnectedAccount({ CollectiveId: user1.CollectiveId, service: Service.GITHUB, username: 'bob' });
      await fakeConnectedAccount({ CollectiveId: user2.CollectiveId, service: Service.GITHUB, username: 'bob' });
      await fakeConnectedAccount({ CollectiveId: user1.CollectiveId, service: Service.STRIPE, username: 'bob' });
      await fakeConnectedAccount({ CollectiveId: user3.CollectiveId, service: Service.STRIPE, username: 'bob' });
      await fakeConnectedAccount({
        CollectiveId: user1.CollectiveId,
        service: Service.PAYPAL,
        username: 'bob@hotmail.com',
      });
      await fakeConnectedAccount({
        CollectiveId: user4.CollectiveId,
        service: Service.PAYPAL,
        username: 'bob@hotmail.com',
      });
    });

    it('should return related users if another user has the same username', async () => {
      let relatedUsers = await user1.findRelatedUsersByConnectedAccounts();

      expect(relatedUsers).to.containSubset([{ id: user2.id }, { id: user4.id }]);

      relatedUsers = await user4.findRelatedUsersByConnectedAccounts();
      expect(relatedUsers).to.containSubset([{ id: user1.id }]);
    });

    it('should not include irrelevant services', async () => {
      const relatedUsers = await user1.findRelatedUsersByConnectedAccounts();

      expect(relatedUsers).to.not.containSubset([{ id: user3.id }]);
    });
  });
});
