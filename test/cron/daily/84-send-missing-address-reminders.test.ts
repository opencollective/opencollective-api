import { expect } from 'chai';
import moment from 'moment';
import sinon, { SinonSandbox, SinonSpy } from 'sinon';

import { run } from '../../../cron/daily/84-send-missing-address-reminders';
import ActivityTypes from '../../../server/constants/activities';
import { PlatformSubscriptionTiers } from '../../../server/constants/plans';
import emailLib from '../../../server/lib/email';
import { sleep } from '../../../server/lib/utils';
import models, { Collective, sequelize, User } from '../../../server/models';
import {
  fakeActivity,
  fakeLocation,
  fakeOrganization,
  fakePlatformSubscription,
  fakeUser,
} from '../../test-helpers/fake-data';
import { resetTestDB, waitForCondition } from '../../utils';

const PAID_PLAN = PlatformSubscriptionTiers.find(tier => tier.id === 'basic-5')!;
const FREE_PLAN = PlatformSubscriptionTiers.find(tier => tier.id === 'discover-1')!;

describe('cron/daily/84-send-missing-address-reminders', () => {
  let sandbox: SinonSandbox;
  let sendEmailSpy: SinonSpy;

  before(() => {
    sandbox = sinon.createSandbox();
    sendEmailSpy = sandbox.spy(emailLib, 'sendMessage');
  });

  beforeEach(async () => {
    await resetTestDB();
    sendEmailSpy.resetHistory();
  });

  afterEach(() => {
    delete process.env.DRY_RUN;
  });

  after(() => {
    sandbox.restore();
  });

  const fakeAccount = async ({ plan = PAID_PLAN, billedTo = null as Collective | null } = {}) => {
    const admin = await fakeUser();
    const account = await fakeOrganization({ admin, hasMoneyManagement: true });
    const subscriptionPlan = billedTo ? { ...plan, billedToCollectiveId: billedTo.id } : plan;
    await fakePlatformSubscription({ CollectiveId: account.id, plan: subscriptionPlan });
    return { account, admin };
  };

  const fakeReminder = async (account: Collective, daysAgo: number) => {
    const activity = await fakeActivity({
      type: ActivityTypes.PLATFORM_SUBSCRIPTION_MISSING_ADDRESS_REMINDER,
      CollectiveId: account.id,
      data: { notify: false },
    });
    await sequelize.query(`UPDATE "Activities" SET "createdAt" = :createdAt WHERE id = :id`, {
      replacements: { id: activity.id, createdAt: moment().subtract(daysAgo, 'days').toDate() },
    });
  };

  const getReminders = (account: Collective) =>
    models.Activity.findAll({
      where: { type: ActivityTypes.PLATFORM_SUBSCRIPTION_MISSING_ADDRESS_REMINDER, CollectiveId: account.id },
      order: [['createdAt', 'DESC']],
    });

  const getEmailsTo = (user: User) => sendEmailSpy.args.filter(args => args[0] === user.email);

  /** Runs the job and waits for the given number of emails */
  const runAndWaitForEmails = async (count: number) => {
    await run();
    if (count > 0) {
      await waitForCondition(() => sendEmailSpy.callCount >= count);
    } else {
      await sleep(100);
    }
  };

  it('reminds the admins of an account on a paid plan without a location', async () => {
    const { account, admin } = await fakeAccount();
    const otherAdmin = await fakeUser();
    await account.addUserWithRole(otherAdmin, 'ADMIN');

    await runAndWaitForEmails(2);

    expect(sendEmailSpy.callCount).to.equal(2);
    for (const user of [admin, otherAdmin]) {
      const [[, subject, html]] = getEmailsTo(user);
      expect(subject).to.equal(`Action required: add ${account.name}'s address on Open Collective`);
      expect(html).to.contain(`/dashboard/${account.slug}/info`);
    }

    const reminders = await getReminders(account);
    expect(reminders).to.have.length(1);
    expect(reminders[0].data.isReminder).to.be.false;
  });

  it('reminds an account whose location only has a country', async () => {
    const { account, admin } = await fakeAccount();
    await fakeLocation({ CollectiveId: account.id, country: 'FR', address: '  ', structured: { city: ' ' } });

    await runAndWaitForEmails(1);

    expect(getEmailsTo(admin)).to.have.length(1);
  });

  it('reminds a secondary host billed to an account on a paid plan', async () => {
    const { account: billedTo } = await fakeAccount();
    await fakeLocation({ CollectiveId: billedTo.id });
    const { account, admin } = await fakeAccount({ plan: FREE_PLAN, billedTo });

    await runAndWaitForEmails(1);

    expect(sendEmailSpy.callCount).to.equal(1);
    expect(getEmailsTo(admin)).to.have.length(1);
    expect(await getReminders(account)).to.have.length(1);
  });

  it('does not remind accounts with an address, on a free plan, or without a current paid subscription', async () => {
    // Paid plan with an address (formatted or structured only)
    const { account: withAddress } = await fakeAccount();
    await fakeLocation({ CollectiveId: withAddress.id });
    const { account: withStructuredAddress } = await fakeAccount();
    await fakeLocation({
      CollectiveId: withStructuredAddress.id,
      address: null,
      structured: { address1: '1 Main St' },
    });

    // Free plan
    await fakeAccount({ plan: FREE_PLAN });

    // Secondary host billed to an account on a free plan
    const { account: freeBilledTo } = await fakeAccount({ plan: FREE_PLAN });
    await fakeAccount({ plan: FREE_PLAN, billedTo: freeBilledTo });

    // Paid subscription that has ended
    const { account: ended } = await fakeAccount();
    await models.PlatformSubscription.update(
      {
        period: [
          { value: moment().subtract(2, 'months').toDate(), inclusive: true },
          { value: moment().subtract(1, 'month').toDate(), inclusive: false },
        ],
      },
      { where: { CollectiveId: ended.id } },
    );

    // Deleted account
    const { account: deleted } = await fakeAccount();
    await deleted.destroy();

    await runAndWaitForEmails(0);

    expect(sendEmailSpy.called).to.be.false;
    const reminders = await models.Activity.count({
      where: { type: ActivityTypes.PLATFORM_SUBSCRIPTION_MISSING_ADDRESS_REMINDER },
    });
    expect(reminders).to.equal(0);
  });

  it('reminds an account at most once every 30 days', async () => {
    const { account: recentlyReminded } = await fakeAccount();
    await fakeReminder(recentlyReminded, 29);
    const { account: remindedLongAgo, admin } = await fakeAccount();
    await fakeReminder(remindedLongAgo, 31);

    await runAndWaitForEmails(1);

    expect(sendEmailSpy.callCount).to.equal(1);
    const [[, subject]] = getEmailsTo(admin);
    expect(subject).to.equal(`Reminder: add ${remindedLongAgo.name}'s address on Open Collective`);
    const reminders = await getReminders(remindedLongAgo);
    expect(reminders).to.have.length(2);
    expect(reminders[0].data.isReminder).to.be.true;

    // Running again does not send anything
    sendEmailSpy.resetHistory();
    await runAndWaitForEmails(0);
    expect(sendEmailSpy.called).to.be.false;
    expect(await getReminders(remindedLongAgo)).to.have.length(2);
  });

  it('does not send anything with DRY_RUN', async () => {
    const { account } = await fakeAccount();
    process.env.DRY_RUN = 'true';

    await runAndWaitForEmails(0);

    expect(sendEmailSpy.called).to.be.false;
    expect(await getReminders(account)).to.have.length(0);
  });
});
