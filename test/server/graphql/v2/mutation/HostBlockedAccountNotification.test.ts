import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox, SinonStub } from 'sinon';

import ActivityTypes from '../../../../../server/constants/activities';
import roles from '../../../../../server/constants/roles';
import emailLib from '../../../../../server/lib/email';
import { isBlockedByHost } from '../../../../../server/lib/moderation/blocked-accounts';
import models from '../../../../../server/models';
import { fakeActiveHost, fakeOrganization, fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const blockMutation = gql`
  mutation Block(
    $host: AccountReferenceInput!
    $account: AccountReferenceInput!
    $relatedAccounts: [AccountReferenceInput!]
    $notificationMessage: String
    $dryRun: Boolean
  ) {
    blockAccountForHost(
      host: $host
      account: $account
      reason: "Internal fraud report"
      relatedAccounts: $relatedAccounts
      notificationMessage: $notificationMessage
      dryRun: $dryRun
    ) {
      legacyId
    }
  }
`;

const unblockMutation = gql`
  mutation Unblock($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
    unblockAccountForHost(host: $host, account: $account) {
      notResumedPaypalSubscriptionsCount
      notResumedVirtualCardsCount
    }
  }
`;

const activitiesQuery = gql`
  query Activities($account: [AccountReferenceInput!]!) {
    activities(account: $account, type: [FISCAL_HOST_ACCOUNT_BLOCKED]) {
      nodes {
        data
      }
    }
  }
`;

describe('server/graphql/v2/mutation/FiscalHostBlockedAccount, notification', () => {
  let host, hostAdmin, user;
  let sendMessage: SinonStub;
  const sandbox = createSandbox();

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin, name: 'Friendly Host' });
    user = await fakeUser();
    sendMessage = sandbox.stub(emailLib, 'sendMessage').resolves();
  });

  afterEach(() => sandbox.restore());

  const block = (variables = {}, account = user.collective) =>
    graphqlQueryV2(
      blockMutation,
      { host: { legacyId: host.id }, account: { legacyId: account.id }, ...variables },
      hostAdmin,
    );

  const emails = () => sendMessage.args.map(([to, subject, html]) => ({ to, subject, html }));

  it('sends nothing by default', async () => {
    const result = await block();
    expect(result.errors).to.not.exist;
    expect(sendMessage.called).to.be.false;
  });

  it('emails the message to the blocked individual, without the internal reason', async () => {
    const result = await block({ notificationMessage: 'You broke our <terms>' });
    expect(result.errors).to.not.exist;
    expect(emails()).to.have.length(1);

    const [{ to, subject, html }] = emails();
    expect(to).to.eq(user.email);
    expect(subject).to.eq('Friendly Host has blocked your account');
    expect(html).to.contain('You broke our &lt;terms&gt;');
    expect(html).to.not.contain('Internal fraud report');
  });

  it('emails the admins of a blocked organization', async () => {
    const otherAdmin = await fakeUser();
    const organization = await fakeOrganization({ name: 'Shady Org', admin: user });
    await organization.addUserWithRole(otherAdmin, roles.ADMIN);
    sendMessage.resetHistory();

    const result = await block({ notificationMessage: 'Hello' }, organization);
    expect(result.errors).to.not.exist;
    expect(emails().map(e => e.to)).to.have.members([user.email, otherAdmin.email]);
    expect(emails()[0].subject).to.eq('Friendly Host has blocked Shady Org');
  });

  it('only notifies the account that was picked, without naming the related ones', async () => {
    const organization = await fakeOrganization({ name: 'Shady Org', admin: user });
    await organization.addUserWithRole(await fakeUser(), roles.ADMIN);
    sendMessage.resetHistory();

    const result = await block({ notificationMessage: 'Hello', relatedAccounts: [{ legacyId: organization.id }] });
    expect(result.errors).to.not.exist;
    expect(emails().map(e => e.to)).to.deep.eq([user.email]);
    expect(emails()[0].html).to.not.contain('Shady Org');
  });

  it('keeps a record of the message for host admins', async () => {
    await block({ notificationMessage: 'Hello' });
    const result = await graphqlQueryV2(activitiesQuery, { account: [{ legacyId: host.id }] }, hostAdmin);
    expect(result.errors).to.not.exist;
    expect(result.data.activities.nodes[0].data.message).to.eq('Hello');
  });

  it('treats a blank message as no notification', async () => {
    const result = await block({ notificationMessage: '   ' });
    expect(result.errors).to.not.exist;
    expect(sendMessage.called).to.be.false;
  });

  it('refuses a message that is too long, without blocking', async () => {
    const result = await block({ notificationMessage: 'a'.repeat(1001) });
    expect(result.errors[0].message).to.eq('The notification message is too long (maximum 1000 characters)');
    expect(await isBlockedByHost(host.id, { user })).to.be.false;
    expect(sendMessage.called).to.be.false;
  });

  it('sends nothing on a dry run', async () => {
    await block({ notificationMessage: 'Hello', dryRun: true });
    expect(sendMessage.called).to.be.false;
  });

  it('keeps the account blocked if the email fails', async () => {
    sendMessage.rejects(new Error('SMTP is down'));
    const result = await block({ notificationMessage: 'Hello' });
    expect(result.errors).to.not.exist;
    expect(await isBlockedByHost(host.id, { user })).to.be.true;
    expect(await models.Activity.count({ where: { type: ActivityTypes.FISCAL_HOST_ACCOUNT_BLOCKED } })).to.eq(1);
  });

  describe('unblocking', () => {
    const unblock = (account = user.collective) =>
      graphqlQueryV2(unblockMutation, { host: { legacyId: host.id }, account: { legacyId: account.id } }, hostAdmin);

    it('tells the account that was told about the block', async () => {
      await block({ notificationMessage: 'Hello' });
      sendMessage.resetHistory();

      const result = await unblock();
      expect(result.errors).to.not.exist;
      expect(emails()).to.have.length(1);
      const [{ to, subject, html }] = emails();
      expect(to).to.eq(user.email);
      expect(subject).to.eq('Friendly Host has unblocked your account');
      expect(html).to.not.contain('Internal fraud report');
    });

    it('sends nothing if the block was silent', async () => {
      await block();
      const result = await unblock();
      expect(result.errors).to.not.exist;
      expect(sendMessage.called).to.be.false;
    });

    it('tells the admins of an organization, and not the related accounts', async () => {
      const otherAdmin = await fakeUser();
      const organization = await fakeOrganization({ name: 'Shady Org', admin: user });
      await organization.addUserWithRole(otherAdmin, roles.ADMIN);
      await block(
        { notificationMessage: 'Hello', relatedAccounts: [{ legacyId: otherAdmin.CollectiveId }] },
        organization,
      );
      sendMessage.resetHistory();

      await unblock(organization);
      expect(emails().map(e => e.to)).to.have.members([user.email, otherAdmin.email]);
      expect(emails()[0].subject).to.eq('Friendly Host has unblocked Shady Org');
    });

    it('sends nothing while another block still applies to the account', async () => {
      const organization = await fakeOrganization({ admin: user });
      await block({ notificationMessage: 'Hello' });
      await block({ relatedAccounts: [{ legacyId: user.CollectiveId }] }, organization);
      sendMessage.resetHistory();

      const result = await unblock();
      expect(result.errors).to.not.exist;
      expect(sendMessage.called).to.be.false;
    });

    it('keeps the account unblocked if the email fails', async () => {
      await block({ notificationMessage: 'Hello' });
      sendMessage.rejects(new Error('SMTP is down'));

      const result = await unblock();
      expect(result.errors).to.not.exist;
      expect(await isBlockedByHost(host.id, { user })).to.be.false;
    });
  });
});
