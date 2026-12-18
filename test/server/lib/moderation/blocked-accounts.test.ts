import { expect } from 'chai';

import roles from '../../../../server/constants/roles';
import {
  assertNotBlockedByHost,
  blockAccount,
  hasBlockFromAnyHost,
  isBlockedByHost,
  unblockAccount,
} from '../../../../server/lib/moderation/blocked-accounts';
import models, { FiscalHostNote } from '../../../../server/models';
import {
  fakeActiveHost,
  fakeCollective,
  fakeEvent,
  fakeOrganization,
  fakeProject,
  fakeUser,
} from '../../../test-helpers/fake-data';
import { resetTestDB } from '../../../utils';

describe('server/lib/moderation/blocked-accounts', () => {
  let host, hostAdmin, user, coAdmin, organization;

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    user = await fakeUser();
    coAdmin = await fakeUser();
    organization = await fakeOrganization();
    await organization.addUserWithRole(user, roles.ADMIN);
    await organization.addUserWithRole(coAdmin, roles.ADMIN);
  });

  const blockUserWithOrganization = () =>
    blockAccount(host, user.collective, 'Fraud', hostAdmin, { relatedAccountIds: [organization.id] });
  const blockOrganizationWithAdmins = () =>
    blockAccount(host, organization, 'Fraud', hostAdmin, {
      relatedAccountIds: [user.CollectiveId, coAdmin.CollectiveId],
    });

  const isBlocked = account => isBlockedByHost(host.id, { accounts: [account] });

  it('blocks a user and the listed organizations, but not their co-admins', async () => {
    await blockUserWithOrganization();

    expect(await isBlocked(user.collective)).to.be.true;
    expect(await isBlocked(organization)).to.be.true;
    expect(await isBlocked(coAdmin.collective)).to.be.false;
    expect(await isBlockedByHost(host.id, { user })).to.be.true;
    await expect(assertNotBlockedByHost(host.id, { user })).to.be.rejectedWith(
      'This fiscal host cannot accept this transaction',
    );
  });

  it('blocks an organization, its events and the listed admins', async () => {
    const event = await fakeEvent({ ParentCollectiveId: organization.id });
    await blockOrganizationWithAdmins();

    expect(await isBlocked(event)).to.be.true;
    expect(await isBlocked(user.collective)).to.be.true;
    expect(await isBlocked(coAdmin.collective)).to.be.true;
  });

  it('covers the incognito profile of a blocked user', async () => {
    const incognito = await user.collective.getOrCreateIncognitoProfile();
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);
    expect(await isBlocked(incognito)).to.be.true;
  });

  it('only applies to the host that set it', async () => {
    const otherHost = await fakeActiveHost();
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);
    expect(await isBlockedByHost(otherHost.id, { user })).to.be.false;
  });

  it('keeps an account blocked until all the blocks that reach it are lifted', async () => {
    await blockUserWithOrganization();
    await blockOrganizationWithAdmins();

    await unblockAccount(host, user.collective, hostAdmin);
    expect(await isBlocked(organization)).to.be.true;

    await unblockAccount(host, organization, hostAdmin);
    expect(await isBlocked(organization)).to.be.false;
    expect(await isBlocked(user.collective)).to.be.false;
  });

  it('leaves the host notes untouched', async () => {
    const where = { HostCollectiveId: host.id, CollectiveId: user.CollectiveId };
    const note = await FiscalHostNote.create({ ...where, type: 'POSITIVE', note: '<p>Great</p>' });

    await blockUserWithOrganization();
    await unblockAccount(host, user.collective, hostAdmin);

    await note.reload();
    expect(note.type).to.eq('POSITIVE');
    expect(note.note).to.eq('<p>Great</p>');
    // None was created on the account that had none
    expect(await FiscalHostNote.count()).to.eq(1);
  });

  it('only blocks the picked account by default', async () => {
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);

    expect(await isBlocked(user.collective)).to.be.true;
    expect(await isBlocked(organization)).to.be.false;
    // The blocked user still can't act for it
    expect(await isBlockedByHost(host.id, { user, accounts: [organization] })).to.be.true;
  });

  it('cannot block an unrelated account along', async () => {
    await expect(
      blockAccount(host, user.collective, 'Fraud', hostAdmin, { relatedAccountIds: [coAdmin.CollectiveId] }),
    ).to.be.rejectedWith('Only accounts related to the blocked one can be blocked with it');
    expect(await isBlocked(user.collective)).to.be.false;
  });

  it('refuses a block that would include a host admin', async () => {
    await host.addUserWithRole(coAdmin, roles.ADMIN);
    await expect(
      blockAccount(host, organization, 'Fraud', hostAdmin, { relatedAccountIds: [coAdmin.CollectiveId] }),
    ).to.be.rejectedWith('This block would include the fiscal host or one of its admins');
  });

  it('can block an account related to a host admin without them', async () => {
    await host.addUserWithRole(coAdmin, roles.ADMIN);
    await blockAccount(host, organization, 'Fraud', hostAdmin);
    expect(await isBlocked(organization)).to.be.true;
    expect(await isBlocked(coAdmin.collective)).to.be.false;
  });

  it('blocks and unblocks the person behind an incognito profile', async () => {
    const incognito = await user.collective.getOrCreateIncognitoProfile();
    const blocked = await blockAccount(host, incognito, 'Fraud', hostAdmin);
    expect(blocked.map(o => o.account.id)).to.deep.eq([user.CollectiveId]);
    expect(await isBlocked(user.collective)).to.be.true;
    await expect(blockAccount(host, user.collective, 'Fraud', hostAdmin)).to.be.rejectedWith(
      'This account is already blocked',
    );

    await unblockAccount(host, incognito, hostAdmin);
    expect(await isBlocked(user.collective)).to.be.false;
  });

  it('refuses unsupported account types', async () => {
    await expect(blockAccount(host, await fakeCollective(), 'Fraud', hostAdmin)).to.be.rejectedWith(
      'Only individuals and organizations can be blocked',
    );
  });

  it('refuses to block twice, or to unblock an account that is not blocked', async () => {
    await expect(unblockAccount(host, user.collective, hostAdmin)).to.be.rejectedWith('This account is not blocked');
    await blockAccount(host, user.collective, 'Fraud', hostAdmin);
    await expect(blockAccount(host, user.collective, 'Fraud', hostAdmin)).to.be.rejectedWith(
      'This account is already blocked',
    );
  });

  it('logs activities on every affected account when blocking and unblocking', async () => {
    await blockUserWithOrganization();
    await unblockAccount(host, user.collective, hostAdmin);
    for (const accountId of [user.CollectiveId, organization.id]) {
      const activities = await models.Activity.findAll({
        where: { HostCollectiveId: host.id, FromCollectiveId: accountId },
        order: [['id', 'ASC']],
      });
      expect(activities.map(a => a.type)).to.include.ordered.members([
        'fiscal.host.account.blocked',
        'fiscal.host.account.unblocked',
      ]);
    }
  });

  describe('hasBlockFromAnyHost', () => {
    it('is true for an account that is blocked, or whose parent is', async () => {
      const project = await fakeProject({ ParentCollectiveId: organization.id });
      const unrelated = await fakeOrganization();
      expect(await hasBlockFromAnyHost(project)).to.be.false;

      await blockAccount(host, organization, 'Fraud', hostAdmin);
      expect(await hasBlockFromAnyHost(organization)).to.be.true;
      expect(await hasBlockFromAnyHost(project)).to.be.true;
      expect(await hasBlockFromAnyHost(unrelated)).to.be.false;
    });
  });
});
