import { expect } from 'chai';

import roles from '../../../../server/constants/roles';
import { fetchInvitedAdminAccounts } from '../../../../server/graphql/common/members';

describe('server/graphql/common/members', () => {
  describe('fetchInvitedAdminAccounts', () => {
    it('refuses too many invitations before looking any account up', async () => {
      const invitations = Array.from({ length: 31 }, () => ({
        role: roles.ADMIN,
        memberAccount: { legacyId: 1 },
      }));

      await expect(fetchInvitedAdminAccounts(invitations)).to.be.rejectedWith(
        'You exceeded the maximum number of invitations allowed at Collective creation.',
      );
    });

    it('finds nothing without invitations', async () => {
      expect(await fetchInvitedAdminAccounts(null)).to.deep.eq([]);
    });
  });
});
