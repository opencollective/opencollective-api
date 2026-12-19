import { expect } from 'chai';
import type { GraphQLResolveInfo } from 'graphql';

import roles from '../../../../../server/constants/roles';
import { GraphQLTransactionsImportRow } from '../../../../../server/graphql/v2/object/TransactionsImportRow';
import { TransactionsImport, TransactionsImportRow } from '../../../../../server/models';
import {
  fakeActiveHost,
  fakeMember,
  fakeTransactionsImport,
  fakeTransactionsImportRow,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import { makeRequest, resetTestDB } from '../../../../utils';

describe('server/graphql/v2/object/TransactionsImportRow', () => {
  before(resetTestDB);

  describe('transactionsImport', () => {
    const resolveTransactionsImport = async (row, remoteUser) => {
      await remoteUser?.populateRoles();
      const field = GraphQLTransactionsImportRow.getFields().transactionsImport;
      return field.resolve(row, {}, makeRequest(remoteUser), {} as GraphQLResolveInfo);
    };

    let importOwnerAdmin, importOwnerAccountant, otherHostAdmin, otherHostAccountant, randomUser;
    let transactionsImport: TransactionsImport, row: TransactionsImportRow;

    before(async () => {
      [importOwnerAdmin, importOwnerAccountant, otherHostAdmin, otherHostAccountant, randomUser] = await Promise.all([
        fakeUser(),
        fakeUser(),
        fakeUser(),
        fakeUser(),
        fakeUser(),
      ]);
      const importOwner = await fakeActiveHost({ admin: importOwnerAdmin.collective });
      await fakeMember({
        CollectiveId: importOwner.id,
        MemberCollectiveId: importOwnerAccountant.CollectiveId,
        role: roles.ACCOUNTANT,
      });
      const otherHost = await fakeActiveHost({ admin: otherHostAdmin.collective });
      await fakeMember({
        CollectiveId: otherHost.id,
        MemberCollectiveId: otherHostAccountant.CollectiveId,
        role: roles.ACCOUNTANT,
      });
      transactionsImport = await fakeTransactionsImport({ CollectiveId: importOwner.id });
      row = await fakeTransactionsImportRow({ TransactionsImportId: transactionsImport.id });
    });

    it('returns the import to admins and accountants of the account that owns it', async () => {
      for (const user of [importOwnerAdmin, importOwnerAccountant]) {
        const result = (await resolveTransactionsImport(row, user)) as { id: number };
        expect(result.id).to.eq(transactionsImport.id);
      }
    });

    it('is not available to anyone else', async () => {
      for (const user of [otherHostAdmin, otherHostAccountant, randomUser, null]) {
        await expect(resolveTransactionsImport(row, user)).to.be.rejectedWith(
          'You need to be an admin or accountant of the account that owns this import',
        );
      }
    });
  });
});
