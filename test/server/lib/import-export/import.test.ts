import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect } from 'chai';

import { remapPKs, resetModelsSequences } from '../../../../server/lib/import-export/import';
import { Collective } from '../../../../server/models';
import { fakeCollective, randStr } from '../../../test-helpers/fake-data';
import { resetTestDB } from '../../../utils';

describe('server/lib/import-export/import', () => {
  before(resetTestDB);

  describe('resetModelsSequences', () => {
    it('moves the primary key sequence after the highest existing id', async () => {
      const highId = 90_000_000;
      await fakeCollective({ id: highId });

      await resetModelsSequences([Collective]);

      const newCollective = await fakeCollective();
      expect(newCollective.id).to.be.greaterThan(highId);
    });
  });

  describe('remapPKs', () => {
    let tmpDir: string;

    before(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-test-'));
    });

    after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('remaps records whose id is already used by a different record', async () => {
      const existing = await fakeCollective();

      const dataFile = path.join(tmpDir, 'data.jsonl');
      const record = {
        model: 'Collective',
        id: existing.id,
        slug: randStr('imported-'),
        createdAt: new Date('2000-01-01T00:00:00Z').toISOString(),
      };
      fs.writeFileSync(dataFile, `${JSON.stringify(record)}\n`);

      const pkMap = await remapPKs(dataFile);

      const newId = pkMap.Collective[existing.id] as number;
      expect(newId).to.be.a('number');
      expect(newId).to.be.greaterThan(existing.id);
      expect(await Collective.findByPk(newId, { paranoid: false })).to.not.exist;
    });
  });
});
