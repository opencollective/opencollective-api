import { expect } from 'chai';

// @ts-expect-error - migration uses module.exports interop
import migration from '../../migrations/20261201120000-rename-virtual-card-expire-date-to-expiry-date'; // eslint-disable-line import/default
import { crypto } from '../../server/lib/encryption';
import { sequelize } from '../../server/models';
import { fakeVirtualCard } from '../test-helpers/fake-data';
import { resetTestDB } from '../utils';

describe('migrations/20261201120000-rename-virtual-card-expire-date-to-expiry-date', () => {
  before(resetTestDB);

  /** Writes `privateData` as stored in the DB, bypassing the model setter */
  const fakeCard = async (privateData: Record<string, unknown> | null, values = {}) => {
    const card = await fakeVirtualCard(values);
    await sequelize.query(`UPDATE "VirtualCards" SET "privateData" = :value WHERE id = :id`, {
      replacements: { id: card.id, value: privateData ? crypto.encrypt(JSON.stringify(privateData)) : null },
    });
    return card.id;
  };

  const getPrivateData = async (id: string) => {
    const [[row]] = (await sequelize.query(`SELECT "privateData" FROM "VirtualCards" WHERE id = :id`, {
      replacements: { id },
    })) as [{ privateData: string | null }[], unknown];
    return row.privateData ? JSON.parse(crypto.decrypt(row.privateData)) : null;
  };

  it('renames expireDate, leaves other rows alone and is idempotent', async () => {
    const legacy = await fakeCard({ number: '1', cvv: '2', expireDate: '12/2030' });
    const deleted = await fakeCard({ expireDate: '01/2031' }, { deletedAt: new Date() });
    const current = await fakeCard({ number: '3', expiryDate: '02/2032' });
    const both = await fakeCard({ expireDate: 'old', expiryDate: 'new' });
    const neither = await fakeCard({ number: '4' });
    const empty = await fakeCard(null);

    await migration.up(sequelize.getQueryInterface());
    const snapshot = await Promise.all([legacy, deleted, current, both, neither].map(getPrivateData));

    expect(snapshot[0]).to.deep.eq({ number: '1', cvv: '2', expiryDate: '12/2030' });
    expect(snapshot[1]).to.deep.eq({ expiryDate: '01/2031' });
    expect(snapshot[2]).to.deep.eq({ number: '3', expiryDate: '02/2032' });
    expect(snapshot[3]).to.deep.eq({ expireDate: 'old', expiryDate: 'new' });
    expect(snapshot[4]).to.deep.eq({ number: '4' });
    expect(await getPrivateData(empty)).to.be.null;

    await migration.up(sequelize.getQueryInterface());
    expect(await Promise.all([legacy, deleted, current, both, neither].map(getPrivateData))).to.deep.eq(snapshot);
  });

  it('fails and rolls back when a row cannot be decrypted', async () => {
    const legacy = await fakeCard({ expireDate: '12/2030' });
    const broken = await fakeCard({ a: 1 });
    await sequelize.query(`UPDATE "VirtualCards" SET "privateData" = 'garbage' WHERE id = :id`, {
      replacements: { id: broken },
    });
    await expect(migration.up(sequelize.getQueryInterface())).to.be.rejected;
    expect(await getPrivateData(legacy)).to.deep.eq({ expireDate: '12/2030' });
    await sequelize.query(`DELETE FROM "VirtualCards" WHERE id = :id`, { replacements: { id: broken } });
  });
});
