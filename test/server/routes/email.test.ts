import { expect } from 'chai';
import nock from 'nock';
import { createSandbox, SinonSandbox } from 'sinon';
import request from 'supertest';

import ActivityTypes from '../../../server/constants/activities';
import channels from '../../../server/constants/channels';
import MemberRoles from '../../../server/constants/roles';
import app from '../../../server/index';
import emailLib from '../../../server/lib/email';
import models from '../../../server/models';
import { randEmail } from '../../stores';
import * as utils from '../../utils';

const generateToken = (email, slug, template) => emailLib.generateUnsubscribeToken(email, slug, template);

const { Collective } = models;

const usersData: Array<{ name: string; email: string; role: MemberRoles; image?: string; lists?: string[] }> = [
  {
    name: 'Xavier Damman',
    email: 'xdamman+test@gmail.com',
    role: MemberRoles.ADMIN,
    image: 'https://pbs.twimg.com/profile_images/3075727251/5c825534ad62223ae6a539f6a5076d3c.jpeg',
  },
  {
    name: 'Aseem Sood',
    email: randEmail('test@opencollective.com'),
    role: MemberRoles.ADMIN,
  },
  {
    name: 'Pia Mancini',
    email: randEmail('test@opencollective.com'),
    role: MemberRoles.BACKER,
  },
  {
    name: 'github',
    email: 'github+test@opencollective.com',
    image: 'https://assets-cdn.github.com/images/modules/logos_page/GitHub-Logo.png',
    role: MemberRoles.BACKER,
  },
];

const collectiveData = {
  slug: 'testcollective',
  name: 'Test Collective',
  settings: {},
};

let collective,
  users = [];

describe('server/routes/email', () => {
  let sandbox: SinonSandbox, expressApp;

  before(async () => {
    expressApp = await app();
  });

  before(() => utils.resetTestDB());

  beforeEach(() => {
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  after(() => {
    nock.cleanAll();
  });

  before('create collective and members', async () => {
    collective = await Collective.create(collectiveData);

    users = await Promise.all(usersData.map(u => models.User.createUserWithCollective(u)));

    await Promise.all(users.map((user, index) => collective.addUserWithRole(user, usersData[index].role)));

    await Promise.all(
      users.map(async (user, index) => {
        const lists = usersData[index].lists || [];
        return await Promise.all(
          lists.map(list =>
            models.Notification.create({
              channel: channels.EMAIL,
              UserId: user.id,
              CollectiveId: collective.id,
              type: list as ActivityTypes,
            }),
          ),
        );
      }),
    );
  });

  describe('contact form', () => {
    it('rejects related collectives that are not a list', async () => {
      const user = await models.User.createUserWithCollective({
        name: 'Contact',
        email: randEmail('contact@test.com'),
      });
      const response = await request(expressApp)
        .post('/contact/send-message')
        .query({ api_key: utils.data('application').api_key }) // eslint-disable-line camelcase
        .set('Authorization', `Bearer ${user.jwt({ scope: 'session' })}`)
        .send({ name: 'Contact', email: user.email, message: 'Hello', relatedCollectives: 'https://example.com' });

      expect(response.status).to.equal(400);
    });
  });

  describe('unsubscribe', () => {
    const template = 'mailinglist.admins';

    const generateUnsubscribeUrl = email => {
      const token = generateToken(email, collectiveData.slug, template);
      return `/services/email/unsubscribe/${encodeURIComponent(email)}/${collectiveData.slug}/${template}/${token}`;
    };

    it('returns an error if invalid token', () => {
      return request(expressApp)
        .get(
          `/services/email/unsubscribe/${encodeURIComponent(usersData[0].email)}/${
            collectiveData.slug
          }/${template}/xxxxxxxxxx`,
        )
        .then(res => {
          expect(res.statusCode).to.equal(400);
          expect(res.body.error.message).to.equal('Invalid token');
        });
    });

    it('unsubscribes', () => {
      const where = {
        UserId: users[0].id,
        CollectiveId: collective.id,
        type: 'mailinglist.admins',
        active: true,
      };

      return request(expressApp)
        .get(generateUnsubscribeUrl(users[0].email))
        .then(() => models.Notification.count({ where }))
        .then(count => expect(count).to.equal(0));
    });
  });
});
