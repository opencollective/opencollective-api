import { expect } from 'chai';
import { createSandbox, SinonSandbox, SinonSpy } from 'sinon';

import {
  handleComment,
  handleExpense,
  handleTransaction,
} from '../../../../server/lib/permalink/entity-handlers/handlers';
import { Collective, type User } from '../../../../server/models';
import { fakeComment, fakeExpense, fakeOrder, fakeTransaction, fakeUser } from '../../../test-helpers/fake-data';
import { makeRequest, resetTestDB } from '../../../utils';

describe('server/lib/permalink/entity-handlers', () => {
  let sandbox: SinonSandbox;
  let redirect: SinonSpy;

  const call = async (handler, publicId: string, remoteUser?: User) => {
    const req = Object.assign(makeRequest(remoteUser), { params: { id: publicId }, query: {} });
    await handler(req, { redirect });
  };

  before(resetTestDB);

  beforeEach(() => {
    sandbox = createSandbox();
    redirect = sandbox.spy();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('handleComment', () => {
    it('redirects to not found when the order of the comment was deleted', async () => {
      const order = await fakeOrder();
      const comment = await fakeComment({ OrderId: order.id });
      await order.destroy();

      await call(handleComment, comment.publicId);

      expect(redirect.calledOnceWithExactly(302, '/not-found')).to.be.true;
    });
  });

  describe('handleTransaction', () => {
    it('redirects to not found when the expense of the transaction was deleted', async () => {
      const expense = await fakeExpense();
      const transaction = await fakeTransaction({ ExpenseId: expense.id, CollectiveId: expense.CollectiveId });
      await expense.destroy();

      await call(handleTransaction, transaction.publicId);

      expect(redirect.calledOnceWithExactly(302, '/not-found')).to.be.true;
    });

    it('redirects to not found when the order of the transaction was deleted', async () => {
      const order = await fakeOrder();
      const transaction = await fakeTransaction({ OrderId: order.id, CollectiveId: order.CollectiveId });
      await order.destroy();

      await call(handleTransaction, transaction.publicId);

      expect(redirect.calledOnceWithExactly(302, '/not-found')).to.be.true;
    });
  });

  describe('handleExpense', () => {
    it('does not crash when the payee of the expense was deleted', async () => {
      const expense = await fakeExpense();
      const collective = await expense.getCollective();
      await Collective.destroy({ where: { id: expense.FromCollectiveId } });
      const user = await fakeUser();

      await call(handleExpense, expense.publicId, user);

      expect(redirect.calledOnce).to.be.true;
      expect(redirect.firstCall.args[1]).to.include(`/${collective.slug}/expenses/${expense.id}`);
    });
  });
});
