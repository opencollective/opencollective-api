import dns from 'dns';

import { expect } from 'chai';
import config from 'config';
import { createSandbox, SinonSandbox, SinonSpy } from 'sinon';

import ActivityTypes, { ActivitiesPerClass, ActivityClasses } from '../../../server/constants/activities';
import channels from '../../../server/constants/channels';
import { CollectiveType } from '../../../server/constants/collectives';
import roles from '../../../server/constants/roles';
import emailLib from '../../../server/lib/email';
import RateLimit, { ONE_HOUR_IN_SECONDS } from '../../../server/lib/rate-limit';
import models, { Collective as CollectiveModel, User as UserModel } from '../../../server/models';
import { fakeCollective, fakeNotification, fakeUser, multiple } from '../../test-helpers/fake-data';
import * as utils from '../../utils';

const { User, Collective, Notification, Tier, Order } = models;

/** `Notification.type` also allows arbitrary mailing list types, which are not part of the enums. */
const notificationType = ({ type }: { type: string }) => type as ActivityTypes | ActivityClasses;

describe('server/models/Notification', () => {
  let host: CollectiveModel,
    collective: CollectiveModel,
    hostAdmin: UserModel,
    sandbox: SinonSandbox,
    emailSendMessageSpy: SinonSpy;

  beforeEach(() => utils.resetTestDB());

  beforeEach(() => {
    sandbox = createSandbox();
    emailSendMessageSpy = sandbox.spy(emailLib, 'sendMessage');
  });

  afterEach(() => sandbox.restore());

  beforeEach(async () => {
    hostAdmin = await User.createUserWithCollective({ name: 'host admin', email: 'admin@host.com' });
    host = await Collective.create({
      name: 'host',
      type: CollectiveType.ORGANIZATION,
      CreatedByUserId: hostAdmin.id,
      settings: { apply: true },
      hasHosting: true,
      hasMoneyManagement: true,
    });
    collective = await Collective.create({ name: 'webpack', type: CollectiveType.COLLECTIVE });
    await host.addUserWithRole(hostAdmin, 'ADMIN');
    await hostAdmin.populateRoles({ force: true });
    await collective.addHost(host, hostAdmin);
  });

  describe('unsubscribe', () => {
    it('should unsubscribe from ActivityType', async () => {
      const user = await fakeUser();
      const notification = await Notification.unsubscribe(ActivityTypes.COLLECTIVE_APPROVED, channels.EMAIL, user.id);

      expect(notification).to.have.property('type').equal(ActivityTypes.COLLECTIVE_APPROVED);
      expect(notification).to.have.property('channel').equal('email');
      expect(notification).to.have.property('UserId').equal(user.id);
      expect(notification).to.have.property('CollectiveId').equal(null);
    });

    it('should unsubscribe from ActivityClass', async () => {
      const user = await fakeUser();
      const notification = await Notification.unsubscribe(
        ActivityClasses.EXPENSES,
        channels.EMAIL,
        user.id,
        collective.id,
      );

      expect(notification).to.have.property('type').equal(ActivityClasses.EXPENSES);
      expect(notification).to.have.property('channel').equal('email');
      expect(notification).to.have.property('UserId').equal(user.id);
      expect(notification).to.have.property('CollectiveId').equal(collective.id);
    });

    it('should delete existing ActivityType when unsubscribe from ActivityClass of such type', async () => {
      const user = await fakeUser();

      await Notification.unsubscribe(ActivityTypes.COLLECTIVE_EXPENSE_CREATED, channels.EMAIL, user.id, collective.id);
      let userNotifications = await Notification.findAll({ where: { UserId: user.id } });
      expect(userNotifications).to.have.length(1);
      expect(userNotifications[0]).to.have.property('type').equal(ActivityTypes.COLLECTIVE_EXPENSE_CREATED);
      expect(userNotifications[0]).to.have.property('channel').equal('email');
      expect(userNotifications[0]).to.have.property('UserId').equal(user.id);
      expect(userNotifications[0]).to.have.property('CollectiveId').equal(collective.id);

      await Notification.unsubscribe(ActivityClasses.EXPENSES, channels.EMAIL, user.id, collective.id);
      userNotifications = await Notification.findAll({ where: { UserId: user.id } });
      expect(userNotifications).to.have.length(1);
      expect(userNotifications[0]).to.have.property('type').equal(ActivityClasses.EXPENSES);
      expect(userNotifications[0]).to.have.property('channel').equal('email');
      expect(userNotifications[0]).to.have.property('UserId').equal(user.id);
      expect(userNotifications[0]).to.have.property('CollectiveId').equal(collective.id);
    });
  });

  describe('subscribe', () => {
    it('should delete all unsubscriptions for ActivityTypes', async () => {
      const user = await fakeUser();
      const notification = await fakeNotification({
        UserId: user.id,
        channel: channels.EMAIL,
        active: false,
        type: ActivityTypes.COLLECTIVE_EXPENSE_CREATED,
      });

      let userNotifications = await Notification.findAll({ where: { UserId: user.id } });
      expect(userNotifications).to.have.length(1);

      await Notification.subscribe(
        notificationType(notification),
        notification.channel,
        user.id,
        notification.CollectiveId,
      );

      userNotifications = await Notification.findAll({ where: { UserId: user.id } });
      expect(userNotifications).to.have.length(0);
    });

    it('should delete all unsubscriptions for ActivityClasses, including its ActivityTypes', async () => {
      const user = await fakeUser();
      const notification = await fakeNotification({
        UserId: user.id,
        channel: channels.EMAIL,
        active: false,
        type: ActivityTypes.COLLECTIVE_EXPENSE_CREATED,
      });

      let userNotifications = await Notification.findAll({ where: { UserId: user.id } });
      expect(userNotifications).to.have.length(1);

      await Notification.subscribe(ActivityClasses.EXPENSES, notification.channel, user.id, notification.CollectiveId);

      userNotifications = await Notification.findAll({ where: { UserId: user.id } });
      expect(userNotifications).to.have.length(0);
    });
  });

  describe('getSubscribers', () => {
    let users: UserModel[];
    beforeEach(() =>
      Promise.all(
        [utils.data('user3'), utils.data('user4')].map(user => models.User.createUserWithCollective(user)),
      ).then(result => (users = result)),
    );

    it('getSubscribers to the backers mailinglist', async () => {
      await Promise.all(users.map(user => collective.addUserWithRole(user, 'BACKER')));
      const subscribers = await Notification.getSubscribersUsers(collective.slug, 'backers');
      expect(subscribers.length).to.equal(2);

      await Notification.unsubscribe(
        notificationType({ type: 'mailinglist.backers' }),
        channels.EMAIL,
        subscribers[0].id,
        collective.id,
      );
      const subscribers2 = await Notification.getSubscribers(collective.slug, 'backers');
      expect(subscribers2.length).to.equal(1);
    });

    it('getSubscribers to an event', async () => {
      const eventData = utils.data('event1');
      const tierData = utils.data('tier1');
      const event = await Collective.create({
        ...eventData,
        ParentCollectiveId: collective.id,
      });
      // NOTE: `tier` is not awaited (pre-existing bug, preserved as-is: `tier.id` below is `undefined`).
      const tier = Tier.create({
        ...tierData,
        CollectiveId: event.id,
      }) as Promise<InstanceType<typeof Tier>> & InstanceType<typeof Tier>;
      await Promise.all(
        users.map(user => {
          return Order.create({
            CreatedByUserId: user.id,
            FromCollectiveId: user.CollectiveId,
            CollectiveId: collective.id,
            TierId: tier.id,
          });
        }),
      );
      await Promise.all(
        users.map(user =>
          models.Member.create({
            CreatedByUserId: user.id,
            MemberCollectiveId: user.CollectiveId,
            CollectiveId: event.id,
            TierId: tier.id,
            role: roles.ATTENDEE,
          }),
        ),
      );

      const subscribers = await Notification.getSubscribers(event.slug, event.slug);
      expect(subscribers.length).to.equal(2);

      await Notification.unsubscribe(
        notificationType({ type: `mailinglist.${event.slug}` }),
        channels.EMAIL,
        users[0].id,
        event.id,
      );
      const subscribers2 = await Notification.getSubscribers(event.slug, event.slug);
      expect(subscribers2.length).to.equal(1);
    });
  });

  describe('getUnsubscribers', () => {
    before(async () => {
      await multiple(fakeNotification, 10);
    });

    it('should return user who unsubscribed for activity type', async () => {
      const notification = await fakeNotification({
        channel: channels.EMAIL,
        CollectiveId: null,
        active: false,
        type: ActivityTypes.COLLECTIVE_APPLY,
      });
      const unsubscribers = await models.Notification.getUnsubscribers({ type: notificationType(notification) });

      expect(unsubscribers).to.containSubset([{ id: notification.UserId }]);
    });

    it('can return only specific user attributes', async () => {
      const notification = await fakeNotification({
        channel: channels.EMAIL,
        CollectiveId: null,
        active: false,
        type: ActivityTypes.COLLECTIVE_APPLY,
      });
      const unsubscribers = await models.Notification.getUnsubscribers({
        type: notificationType(notification),
        attributes: ['email'],
      });

      expect(unsubscribers[0].id).to.eq(notification.UserId); // ID is always returned
      expect(unsubscribers[0].email).to.not.be.undefined;
      expect(unsubscribers[0].createdAt).to.be.undefined;
    });

    it('should return user who unsubscribed for activity class that contains the type', async () => {
      const notification = await fakeNotification({
        channel: channels.EMAIL,
        CollectiveId: null,
        type: ActivityClasses.CONTRIBUTIONS,
        active: false,
      });
      const unsubscribers = await models.Notification.getUnsubscribers({
        type: ActivitiesPerClass[ActivityClasses.CONTRIBUTIONS][0],
      });

      expect(unsubscribers).to.containSubset([{ id: notification.UserId }]);
    });

    it('should return user who unsubscribed for activity type in the collective', async () => {
      const collective = await fakeCollective();
      const notification = await fakeNotification({
        channel: channels.EMAIL,
        CollectiveId: collective.id,
        UserId: collective.CreatedByUserId,
        active: false,
        type: ActivityTypes.COLLECTIVE_APPLY,
      });

      const unsubscribers = await models.Notification.getUnsubscribers({
        type: notificationType(notification),
        CollectiveId: collective.id,
      });

      expect(unsubscribers).to.have.length(1);
      expect(unsubscribers).to.containSubset([{ id: collective.CreatedByUserId }]);
    });

    it('should return user who unsubscribed for activity type from the parent collective', async () => {
      const parentCollective = await fakeCollective();
      const collective = await fakeCollective({ ParentCollectiveId: parentCollective.id });
      const notification = await fakeNotification({
        channel: channels.EMAIL,
        CollectiveId: parentCollective.id,
        UserId: parentCollective.CreatedByUserId,
        active: false,
        type: ActivityTypes.COLLECTIVE_APPLY,
      });

      const unsubscribers = await models.Notification.getUnsubscribers({
        type: notificationType(notification),
        CollectiveId: collective.id,
      });

      expect(unsubscribers).to.have.length(1);
      expect(unsubscribers).to.containSubset([{ id: parentCollective.CreatedByUserId }]);
    });

    it('should return user who unsubscribed for activity type from the host collective', async () => {
      const host = await fakeCollective();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const notification = await fakeNotification({
        channel: channels.EMAIL,
        CollectiveId: host.id,
        UserId: host.CreatedByUserId,
        active: false,
        type: ActivityTypes.COLLECTIVE_COMMENT_CREATED,
      });

      const unsubscribers = await models.Notification.getUnsubscribers({
        type: notificationType(notification),
        CollectiveId: collective.id,
      });

      expect(unsubscribers).to.have.length(1);
      expect(unsubscribers).to.containSubset([{ id: host.CreatedByUserId }]);
    });

    it('should omit a user who unsubscribed for activity type from the host collective but explicitly subscribed at the collective level', async () => {
      const host = await fakeCollective();
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const notification = await fakeNotification({
        channel: channels.EMAIL,
        CollectiveId: host.id,
        UserId: host.CreatedByUserId,
        active: false,
        type: ActivityTypes.COLLECTIVE_COMMENT_CREATED,
      });
      await fakeNotification({
        channel: channels.EMAIL,
        type: notificationType(notification),
        CollectiveId: collective.id,
        UserId: host.CreatedByUserId,
        active: true,
      });
      const otherNotification = await fakeNotification({
        channel: channels.EMAIL,
        type: notificationType(notification),
        CollectiveId: collective.id,
        active: false,
      });

      const unsubscribers = await models.Notification.getUnsubscribers({
        type: notificationType(notification),
        CollectiveId: collective.id,
      });

      expect(unsubscribers).to.not.containSubset([{ id: host.CreatedByUserId }]);
      expect(unsubscribers).to.containSubset([{ id: otherNotification.UserId }]);
    });

    it('should return user who unsubscribed globally (no CollectiveId) when the activity has a collective', async () => {
      const user = await fakeUser();
      const collective = await fakeCollective();
      await fakeNotification({
        channel: channels.EMAIL,
        type: ActivityTypes.COLLECTIVE_UPDATE_PUBLISHED,
        active: false,
        CollectiveId: null,
        UserId: user.id,
      });

      for (const UserId of [user.id, [user.id]]) {
        const unsubscribers = await models.Notification.getUnsubscribers({
          type: ActivityTypes.COLLECTIVE_UPDATE_PUBLISHED,
          UserId,
          CollectiveId: collective.id,
          channel: channels.EMAIL,
          attributes: ['id'],
        });
        expect(unsubscribers.map(u => u.id)).to.deep.eq([user.id]);
      }
    });
  });

  describe('notifySubscribers', () => {
    let user: UserModel, expense;
    beforeEach(async () => {
      user = await models.User.createUserWithCollective({
        name: 'Xavier',
        email: 'xavier@gmail.com',
      });
      expense = await models.Expense.create({
        lastEditedById: user.id,
        incurredAt: new Date(),
        description: 'pizza',
        UserId: user.id,
        FromCollectiveId: user.CollectiveId,
        CollectiveId: collective.id,
        amount: 10000,
        currency: 'USD',
      });

      await models.Transaction.createDoubleEntry({
        CreatedByUserId: user.id,
        ExpenseId: expense.id,
        amount: expense.amount,
        currency: expense.currency,
        type: 'DEBIT',
        CollectiveId: collective.id,
        FromCollectiveId: user.collective.id,
      });

      emailSendMessageSpy.resetHistory();
    });

    it('notifies the author of the expense and the admin of host when expense is paid', async () => {
      await expense.createActivity('collective.expense.paid');
      await utils.waitForCondition(() => emailSendMessageSpy.callCount === 2, {
        tag: '$100.00 from webpack for pizza AND Expense paid on webpack',
      } as Parameters<typeof utils.waitForCondition>[1]);

      expect(emailSendMessageSpy.callCount).to.equal(2);
      expect(emailSendMessageSpy.firstCall.args[0]).to.equal(user.email);
      expect(emailSendMessageSpy.secondCall.args[0]).to.equal(hostAdmin.email);
    });

    it("doesn't notify admin of host if unsubscribed", async () => {
      await models.Notification.create({
        CollectiveId: host.id,
        UserId: hostAdmin.id,
        type: 'collective.expense.paid.for.host',
        active: false,
        channel: channels.EMAIL,
      });

      await expense.createActivity('collective.expense.paid');
      await utils.waitForCondition(() => emailSendMessageSpy.callCount > 0);

      const callArgs = emailSendMessageSpy.getCalls().map(calls => calls.args);
      const emails = callArgs.map(args => args[0]);
      expect(emails).to.not.include(hostAdmin.email);
    });
  });

  describe('webhookURL', () => {
    it('must be a valid URL', async () => {
      await expect(Notification.create({ webhookUrl: 'xxxxxxx' })).to.be.rejectedWith(
        'Validation error: Webhook URL must be a valid URL',
      );
      await expect(Notification.create({ webhookUrl: 'http://' })).to.be.rejectedWith(
        'Validation error: Webhook URL must be a valid URL',
      );
      await expect(Notification.create({ webhookUrl: 'https://' })).to.be.rejectedWith(
        'Validation error: Webhook URL must be a valid URL',
      );
    });

    it('cannot be an internal URL or an IP address', async () => {
      await expect(Notification.create({ webhookUrl: '0.0.0.0' })).to.be.rejectedWith(
        'Validation error: IP addresses cannot be used as webhooks',
      );
      await expect(Notification.create({ webhookUrl: 'localhost' })).to.be.rejectedWith(
        'Validation error: Webhook URL must be a valid URL',
      );
      await expect(Notification.create({ webhookUrl: 'http://localhost' })).to.be.rejectedWith(
        'Validation error: Webhook URL must be a valid URL',
      );
      await expect(Notification.create({ webhookUrl: 'https://opencollective.com' })).to.be.rejectedWith(
        'Validation error: Open Collective URLs cannot be used as webhooks',
      );
      await expect(Notification.create({ webhookUrl: 'https://0.0.0.0' })).to.be.rejectedWith(
        'Validation error: IP addresses cannot be used as webhooks',
      );
      await expect(Notification.create({ webhookUrl: 'https://12.12.12.12' })).to.be.rejectedWith(
        'Validation error: IP addresses cannot be used as webhooks',
      );
    });

    it('accepts valid URLs, adds the protocol automatically', async () => {
      const notif1 = await Notification.create({ webhookUrl: 'https://google.com/stuff' });
      expect(notif1.webhookUrl).to.equal('https://google.com/stuff');

      const notif2 = await Notification.create({ webhookUrl: 'google.com/stuff' });
      expect(notif2.webhookUrl).to.equal('https://google.com/stuff');
    });

    it('rejects webhook URLs that resolve to disallowed addresses', async () => {
      sandbox.stub(dns.promises, 'resolve4').resolves(['127.0.0.1']);
      sandbox.stub(dns.promises, 'resolve6').rejects(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));

      await expect(Notification.create({ webhookUrl: 'http://127.0.0.1.nip.io/hook' })).to.be.rejectedWith(
        'Validation error: Webhook URL resolves to a disallowed address',
      );
    });

    it('allows trusted webhook provider URLs without DNS resolution checks', async () => {
      const resolve4 = sandbox.stub(dns.promises, 'resolve4').resolves(['127.0.0.1']);
      const resolve6 = sandbox
        .stub(dns.promises, 'resolve6')
        .rejects(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));

      const notif = await Notification.create({
        channel: channels.WEBHOOK,
        webhookUrl: 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXX',
      });

      expect(notif.webhookUrl).to.equal('https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXX');
      expect(resolve4).to.not.have.been.called;
      expect(resolve6).to.not.have.been.called;
    });

    it('skips DNS resolution when webhookUrl is unchanged', async () => {
      const resolve4 = sandbox.stub(dns.promises, 'resolve4').resolves(['93.184.216.34']);
      sandbox.stub(dns.promises, 'resolve6').rejects(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));

      const notif = await Notification.create({
        channel: channels.WEBHOOK,
        webhookUrl: 'https://example.com/hook',
      });
      expect(resolve4).to.have.been.calledOnce;
      resolve4.resetHistory();

      await notif.update({ active: false });
      expect(resolve4).to.not.have.been.called;

      await notif.update({ webhookUrl: 'https://example.com/hook' });
      expect(resolve4).to.not.have.been.called;
    });

    it('runs DNS resolution when webhookUrl changes', async () => {
      const resolve4 = sandbox.stub(dns.promises, 'resolve4').resolves(['93.184.216.34']);
      sandbox.stub(dns.promises, 'resolve6').rejects(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));

      const notif = await Notification.create({
        channel: channels.WEBHOOK,
        webhookUrl: 'https://example.com/hook',
      });
      resolve4.resetHistory();

      await notif.update({ webhookUrl: 'https://other.example.com/hook' });
      expect(resolve4).to.have.been.called;
    });

    it('rate limits webhook URL DNS validations per user', async () => {
      sandbox.stub(config, 'limits').value({ webhookUrlValidationPerUserPerHour: 1 });
      const user = await fakeUser();
      const rateLimitKey = `webhook_url_validation_user_${user.id}`;
      const rateLimit = new RateLimit(rateLimitKey, 1, ONE_HOUR_IN_SECONDS);
      await rateLimit.reset();
      await rateLimit.registerCall();

      sandbox.stub(dns.promises, 'resolve4').resolves(['93.184.216.34']);
      sandbox.stub(dns.promises, 'resolve6').rejects(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));

      await expect(
        Notification.create({
          channel: channels.WEBHOOK,
          webhookUrl: 'https://example.com/hook',
          UserId: user.id,
        }),
      ).to.be.rejectedWith('Too many webhook URL validations. Please wait before trying again.');

      await rateLimit.reset();
    });
  });
});
