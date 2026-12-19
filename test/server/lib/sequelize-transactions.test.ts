import { expect } from 'chai';
import { UniqueConstraintError } from 'sequelize';

import { transactionWithSideEffects } from '../../../server/lib/sequelize-transactions';
import models, { sequelize } from '../../../server/models';
import { fakeCollective } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

describe('server/lib/sequelize-transactions', () => {
  before(resetTestDB);

  describe('transactionWithSideEffects', () => {
    it('runs the queued side effects in order, once the transaction is committed', async () => {
      const collective = await fakeCollective();
      const seenNames: string[] = [];
      const result = await transactionWithSideEffects(async (transaction, queueSideEffect) => {
        await collective.update({ name: 'Updated in transaction' }, { transaction });
        queueSideEffect(async () => {
          // Runs outside the transaction, so it only sees the change once committed
          const reloaded = await models.Collective.findByPk(collective.id);
          seenNames.push(reloaded!.name);
        });
        queueSideEffect(async () => {
          seenNames.push('second');
        });
        expect(seenNames).to.be.empty;
        return 42;
      });

      expect(result).to.eq(42);
      expect(seenNames).to.deep.eq(['Updated in transaction', 'second']);
    });

    it('does not run the side effects when the transaction is rolled back', async () => {
      const collective = await fakeCollective({ name: 'Original name' });
      let ranSideEffect = false;
      const promise = transactionWithSideEffects(async (transaction, queueSideEffect) => {
        await collective.update({ name: 'Rolled back' }, { transaction });
        queueSideEffect(async () => {
          ranSideEffect = true;
        });
        throw new Error('Something failed');
      });

      await expect(promise).to.be.rejectedWith('Something failed');
      expect(ranSideEffect).to.be.false;
      await collective.reload();
      expect(collective.name).to.eq('Original name');
    });

    it('does not run the side effects when the COMMIT itself fails', async () => {
      const collective = await fakeCollective({ name: 'Original name' });
      let ranSideEffect = false;
      const promise = transactionWithSideEffects(async (transaction, queueSideEffect) => {
        await collective.update({ name: 'Not committed' }, { transaction });
        // A deferred constraint is only checked on COMMIT, so the callback succeeds but the COMMIT fails
        await sequelize.query(
          'CREATE TEMP TABLE "DeferredCheck" (id INTEGER UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP',
          { transaction },
        );
        await sequelize.query('INSERT INTO "DeferredCheck" (id) VALUES (1), (1)', { transaction });
        queueSideEffect(async () => {
          ranSideEffect = true;
        });
        return 42;
      });

      await expect(promise).to.be.rejectedWith(UniqueConstraintError);
      expect(ranSideEffect).to.be.false;
      await collective.reload();
      expect(collective.name).to.eq('Original name');
    });
  });
});
