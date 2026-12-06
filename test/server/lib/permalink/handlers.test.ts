import { expect } from 'chai';
import { createSandbox, SinonSandbox, SinonSpy } from 'sinon';

import {
  handleComment,
  handleExpense,
  handleTransaction,
} from '../../../../server/lib/permalink/entity-handlers/handlers';
import { Collective, type User } from '../../../../server/models';
import {
  fakeCollective,
  fakeComment,
  fakeExpense,
  fakeOrder,
  fakeTransaction,
  fakeUpdate,
  fakeUser,
} from '../../../test-helpers/fake-data';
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

    it('redirects to the update page, targeting the comment', async () => {
      const update = await fakeUpdate({ publishedAt: new Date() });
      const collective = await update.getCollective();
      const comment = await fakeComment({ UpdateId: update.id, CollectiveId: collective.id });

      await call(handleComment, comment.publicId);

      expect(
        redirect.calledOnceWithExactly(302, `/${collective.slug}/updates/${update.slug}#comment-${comment.publicId}`),
      ).to.be.true;
    });

    it('redirects to the update page without targeting the comment if the comment was deleted', async () => {
      const update = await fakeUpdate({ publishedAt: new Date() });
      const collective = await update.getCollective();
      const comment = await fakeComment({ UpdateId: update.id, CollectiveId: collective.id });
      await comment.destroy();

      await call(handleComment, comment.publicId);

      expect(redirect.calledOnceWithExactly(302, `/${collective.slug}/updates/${update.slug}`)).to.be.true;
    });

    it('still resolves the comment when its author was deleted', async () => {
      const update = await fakeUpdate({ publishedAt: new Date() });
      const collective = await update.getCollective();
      const comment = await fakeComment({ UpdateId: update.id, CollectiveId: collective.id });
      await Collective.destroy({ where: { id: comment.FromCollectiveId } });

      await call(handleComment, comment.publicId);

      expect(
        redirect.calledOnceWithExactly(302, `/${collective.slug}/updates/${update.slug}#comment-${comment.publicId}`),
      ).to.be.true;
    });

    it('does not add the comment hash when redirecting to sign in', async () => {
      const collective = await fakeCollective({ isPrivate: true });
      const update = await fakeUpdate({ CollectiveId: collective.id, publishedAt: new Date() });
      const comment = await fakeComment({ UpdateId: update.id, CollectiveId: collective.id });

      await call(handleComment, comment.publicId);

      expect(redirect.calledOnce).to.be.true;
      expect(redirect.firstCall.args[1]).to.match(/^\/signin\?next=/);
      expect(redirect.firstCall.args[1]).to.not.include('#');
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
