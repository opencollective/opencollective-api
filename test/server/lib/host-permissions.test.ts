import { expect } from 'chai';
import moment from 'moment';

import roles from '../../../server/constants/roles';
import { getApprovedHost, isApprovedHostAdmin } from '../../../server/lib/host-permissions';
import { fakeActiveHost, fakeCollective, fakeEvent, fakeMember, fakeUser } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('server/lib/host-permissions', () => {
  let hostAdmin, hostAccountant, host, otherHostAdmin, otherHost;

  before(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    hostAccountant = await fakeUser();
    otherHostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    otherHost = await fakeActiveHost({ admin: otherHostAdmin });
    await fakeMember({
      CollectiveId: host.id,
      MemberCollectiveId: hostAccountant.CollectiveId,
      role: roles.ACCOUNTANT,
    });
    await Promise.all([hostAdmin, hostAccountant, otherHostAdmin].map(user => user.populateRoles()));
  });

  describe('getApprovedHost', () => {
    it('returns the host once it approved the account', async () => {
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      expect(await getApprovedHost(collective)).to.deep.eq({ hostId: host.id, approvedAt: collective.approvedAt });
    });

    it('returns null while the application is pending, or without host', async () => {
      expect(await getApprovedHost(await fakeCollective({ HostCollectiveId: host.id, approvedAt: null }))).to.be.null;
      expect(await getApprovedHost(await fakeCollective({ HostCollectiveId: null }))).to.be.null;
      expect(await getApprovedHost(null)).to.be.null;
    });

    it('returns the host itself for host accounts', async () => {
      expect(await getApprovedHost(host)).to.deep.eq({ hostId: host.id, approvedAt: null });
    });

    it('falls back on the parent approved host for child accounts', async () => {
      const parent = await fakeCollective({ HostCollectiveId: host.id });
      const event = await fakeEvent({ ParentCollectiveId: parent.id, HostCollectiveId: host.id });
      await event.update({ approvedAt: null });
      expect(await getApprovedHost(event)).to.deep.eq({ hostId: host.id, approvedAt: parent.approvedAt });

      await parent.update({ approvedAt: null });
      expect(await getApprovedHost(event)).to.be.null;
    });
  });

  describe('isApprovedHostAdmin', () => {
    it('allows the admins of the approved host, and its accountants on demand', async () => {
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      expect(await isApprovedHostAdmin(hostAdmin, collective)).to.be.true;
      expect(await isApprovedHostAdmin(hostAccountant, collective)).to.be.false;
      expect(await isApprovedHostAdmin(hostAccountant, collective, { includeAccountants: true })).to.be.true;
      expect(await isApprovedHostAdmin(otherHostAdmin, collective)).to.be.false;
      expect(await isApprovedHostAdmin(null, collective)).to.be.false;
    });

    it('rejects a host the account only applied to', async () => {
      const collective = await fakeCollective({ HostCollectiveId: host.id, approvedAt: null, isActive: false });
      expect(await isApprovedHostAdmin(hostAdmin, collective)).to.be.false;
      expect(await isApprovedHostAdmin(hostAccountant, collective, { includeAccountants: true })).to.be.false;
    });

    it('uses the host recorded on the data when there is one', async () => {
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      expect(await isApprovedHostAdmin(hostAdmin, collective, { dataHostId: otherHost.id })).to.be.false;
      expect(await isApprovedHostAdmin(otherHostAdmin, collective, { dataHostId: otherHost.id })).to.be.true;
    });

    it('rejects data created before the current host approved the account', async () => {
      const collective = await fakeCollective({ HostCollectiveId: host.id });
      const before = moment(collective.approvedAt).subtract(1, 'day').toDate();
      const after = moment(collective.approvedAt).add(1, 'second').toDate();
      expect(await isApprovedHostAdmin(hostAdmin, collective, { dataCreatedAt: before })).to.be.false;
      expect(await isApprovedHostAdmin(hostAdmin, collective, { dataCreatedAt: after })).to.be.true;
    });
  });
});
