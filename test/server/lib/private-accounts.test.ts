import { expect } from 'chai';
import type { Request } from 'express';
import { stub } from 'sinon';

import { Forbidden } from '../../../server/graphql/errors';
import {
  assertCanSeeAccount,
  assertCanSeeAllAccounts,
  canSeeAllPrivateAccounts,
  canSeePrivateAccount,
  canSeeTransaction,
} from '../../../server/lib/private-accounts';
import { Collective } from '../../../server/models';
import { fakeCollective, fakeOrganization, fakeUser } from '../../test-helpers/fake-data';
import { makeRequest } from '../../utils';

type MinimalCollective = { id: number; isPrivate: boolean };

function mockReq(canSeeById: Record<number, boolean>): Request {
  const load = stub().callsFake((id: number) => Promise.resolve(Boolean(canSeeById[id])));
  const loadMany = stub().callsFake((ids: number[]) => Promise.resolve(ids.map(id => Boolean(canSeeById[id]))));
  return {
    loaders: {
      Collective: {
        canSeePrivateAccount: { load, loadMany },
      },
    },
  } as unknown as Request;
}

describe('server/lib/private-accounts', () => {
  describe('canSeePrivateAccount', () => {
    it('returns true without using the loader when the account is not private', async () => {
      const req = mockReq({});
      const account = { id: 1, isPrivate: false } as MinimalCollective;
      const result = await canSeePrivateAccount(req, account as never);
      expect(result).to.be.true;
      expect(req.loaders.Collective.canSeePrivateAccount.load).to.not.have.been.called;
    });

    it('delegates to canSeePrivateAccount loader when the account is private', async () => {
      const req = mockReq({ 99: true });
      const account = { id: 99, isPrivate: true } as MinimalCollective;
      const result = await canSeePrivateAccount(req, account as never);
      expect(result).to.be.true;
      expect(req.loaders.Collective.canSeePrivateAccount.load).to.have.been.calledOnceWithExactly(99);
    });

    it('returns true without using the loader when the account is null', async () => {
      const req = mockReq({});
      const result = await canSeePrivateAccount(req, null);
      expect(result).to.be.true;
      expect(req.loaders.Collective.canSeePrivateAccount.load).to.not.have.been.called;
    });
  });

  describe('canSeeAllPrivateAccounts', () => {
    it('returns true when there are no private accounts (loader not used)', async () => {
      const req = mockReq({});
      const accounts = [
        { id: 1, isPrivate: false },
        { id: 2, isPrivate: false },
      ] as MinimalCollective[];
      const result = await canSeeAllPrivateAccounts(req, accounts as never[]);
      expect(result).to.be.true;
      expect(req.loaders.Collective.canSeePrivateAccount.loadMany).to.not.have.been.called;
    });

    it('returns true when every private account passes the loader', async () => {
      const req = mockReq({ 10: true, 11: true });
      const accounts = [
        { id: 10, isPrivate: true },
        { id: 11, isPrivate: true },
      ] as MinimalCollective[];
      const result = await canSeeAllPrivateAccounts(req, accounts as never[]);
      expect(result).to.be.true;
      expect(req.loaders.Collective.canSeePrivateAccount.loadMany).to.have.been.calledOnceWithExactly([10, 11]);
    });

    it('returns false when any private account fails the loader', async () => {
      const req = mockReq({ 10: true, 11: false });
      const accounts = [
        { id: 10, isPrivate: true },
        { id: 11, isPrivate: true },
      ] as MinimalCollective[];
      const result = await canSeeAllPrivateAccounts(req, accounts as never[]);
      expect(result).to.be.false;
    });
  });

  describe('assertCanSeeAccount', () => {
    it('does not throw when the account is not private', async () => {
      const req = mockReq({});
      const account = { id: 1, isPrivate: false } as MinimalCollective;
      await assertCanSeeAccount(req, account as never);
      expect(req.loaders.Collective.canSeePrivateAccount.load).to.not.have.been.called;
    });

    it('does not throw when the account is null (e.g. soft-deleted)', async () => {
      const req = mockReq({});
      await assertCanSeeAccount(req, null);
      expect(req.loaders.Collective.canSeePrivateAccount.load).to.not.have.been.called;
    });

    it('does not throw when the account is private and the loader allows access', async () => {
      const req = mockReq({ 42: true });
      const account = { id: 42, isPrivate: true } as MinimalCollective;
      await assertCanSeeAccount(req, account as never);
    });

    it('throws Forbidden when the account is private and the loader denies access', async () => {
      const req = mockReq({ 7: false });
      const account = { id: 7, isPrivate: true } as MinimalCollective;
      await expect(assertCanSeeAccount(req, account as never)).to.be.rejectedWith(
        Forbidden,
        'This account is private. You must be a member to view it.',
      );
    });
  });

  describe('assertCanSeeAllAccounts', () => {
    it('throws when canSeeAllPrivateAccounts is false', async () => {
      const req = mockReq({ 10: false });
      const accounts = [{ id: 10, isPrivate: true }] as MinimalCollective[];
      await expect(assertCanSeeAllAccounts(req, accounts as never[])).to.be.rejectedWith(
        Forbidden,
        'One or more of the accounts are private. You must be a member to view them.',
      );
    });

    it('does not throw when all private accounts are visible', async () => {
      const req = mockReq({ 10: true });
      const accounts = [{ id: 10, isPrivate: true }] as MinimalCollective[];
      await assertCanSeeAllAccounts(req, accounts as never[]);
    });
  });

  describe('canSeeTransaction', () => {
    const PUBLIC_COLLECTIVE = 1;
    const PUBLIC_HOST = 2;
    const PRIVATE_ORGANIZATION = 3;
    const accountsById: Record<number, MinimalCollective> = {
      [PUBLIC_COLLECTIVE]: { id: PUBLIC_COLLECTIVE, isPrivate: false },
      [PUBLIC_HOST]: { id: PUBLIC_HOST, isPrivate: false },
      [PRIVATE_ORGANIZATION]: { id: PRIVATE_ORGANIZATION, isPrivate: true },
    };

    const publicTransaction = {
      CollectiveId: PUBLIC_COLLECTIVE,
      FromCollectiveId: PUBLIC_HOST,
      HostCollectiveId: PUBLIC_HOST,
    };
    const transactionFromPrivateOrganization = {
      CollectiveId: PUBLIC_COLLECTIVE,
      FromCollectiveId: PRIVATE_ORGANIZATION,
      HostCollectiveId: PUBLIC_HOST,
    };

    const mockTransactionReq = (remoteUser?: { rolesOn?: number[]; isRoot?: boolean; canSee?: number[] }): Request => {
      const loadMany = stub().callsFake((ids: number[]) => Promise.resolve(ids.map(id => accountsById[id] ?? null)));
      const canSeeMany = stub().callsFake((ids: number[]) =>
        Promise.resolve(ids.map(id => Boolean(remoteUser?.canSee?.includes(id)))),
      );
      return {
        remoteUser: remoteUser && {
          isRoot: () => Boolean(remoteUser.isRoot),
          isLimited: () => false,
          hasRole: (_roles: unknown, id: number) => Boolean(remoteUser.rolesOn?.includes(id)),
        },
        loaders: { Collective: { byId: { loadMany }, canSeePrivateAccount: { loadMany: canSeeMany } } },
      } as unknown as Request;
    };

    it('returns true for everyone when no account of the transaction is private', async () => {
      expect(await canSeeTransaction(mockTransactionReq(), publicTransaction as never)).to.be.true;
      expect(await canSeeTransaction(mockTransactionReq({}), publicTransaction as never)).to.be.true;
    });

    describe('with a deleted account', () => {
      const DELETED_ACCOUNT = 404;
      const transaction = {
        CollectiveId: PUBLIC_COLLECTIVE,
        FromCollectiveId: DELETED_ACCOUNT,
        HostCollectiveId: DELETED_ACCOUNT,
      };
      let countStub;

      afterEach(() => countStub.restore());

      it('returns true for everyone when the deleted account was not private', async () => {
        countStub = stub(Collective, 'count').resolves(1);
        expect(await canSeeTransaction(mockTransactionReq(), transaction as never)).to.be.true;
        expect(await canSeeTransaction(mockTransactionReq({}), transaction as never)).to.be.true;
        expect(countStub.firstCall.args[0]).to.deep.eq({
          where: { id: [DELETED_ACCOUNT], isPrivate: false },
          paranoid: false,
        });
      });

      it('returns false when the deleted account was private or has no row left, except for root users', async () => {
        countStub = stub(Collective, 'count').resolves(0);
        expect(await canSeeTransaction(mockTransactionReq(), transaction as never)).to.be.false;
        expect(await canSeeTransaction(mockTransactionReq({ rolesOn: [PUBLIC_COLLECTIVE] }), transaction as never)).to
          .be.false;
        expect(await canSeeTransaction(mockTransactionReq({ isRoot: true }), transaction as never)).to.be.true;
      });

      it('does not look for deleted accounts when all the accounts are loaded', async () => {
        countStub = stub(Collective, 'count').resolves(0);
        expect(await canSeeTransaction(mockTransactionReq(), publicTransaction as never)).to.be.true;
        expect(countStub.called).to.be.false;
      });
    });

    it('reads the privacy of a deleted account from its row', async () => {
      const collective = await fakeCollective();
      const user = await fakeUser();
      const deletedOrganization = await fakeOrganization();
      const deletedPrivateOrganization = await fakeOrganization({ isPrivate: true });
      await deletedOrganization.destroy();
      await deletedPrivateOrganization.destroy();

      for (const remoteUser of [null, user]) {
        const getTransaction = (organization: Collective) => ({
          CollectiveId: collective.id,
          FromCollectiveId: organization.id,
          HostCollectiveId: collective.HostCollectiveId,
        });
        expect(await canSeeTransaction(makeRequest(remoteUser) as never, getTransaction(deletedOrganization))).to.be
          .true;
        expect(await canSeeTransaction(makeRequest(remoteUser) as never, getTransaction(deletedPrivateOrganization))).to
          .be.false;
      }
    });

    it('returns false when an account failed to load', async () => {
      const FAILING_ACCOUNT = 500;
      accountsById[FAILING_ACCOUNT] = new Error('Failed to load') as never;
      try {
        const transaction = {
          CollectiveId: PUBLIC_COLLECTIVE,
          FromCollectiveId: FAILING_ACCOUNT,
          HostCollectiveId: null,
        };
        expect(await canSeeTransaction(mockTransactionReq(), transaction as never)).to.be.false;
        expect(await canSeeTransaction(mockTransactionReq({ rolesOn: [PUBLIC_COLLECTIVE] }), transaction as never)).to
          .be.false;
      } finally {
        delete accountsById[FAILING_ACCOUNT];
      }
    });

    it('returns false when an account is private and the user is not logged in or has no role on any account', async () => {
      expect(await canSeeTransaction(mockTransactionReq(), transactionFromPrivateOrganization as never)).to.be.false;
      expect(await canSeeTransaction(mockTransactionReq({}), transactionFromPrivateOrganization as never)).to.be.false;
    });

    it('returns true when an account is private and the user has a role on one of the accounts', async () => {
      for (const id of [PUBLIC_COLLECTIVE, PRIVATE_ORGANIZATION, PUBLIC_HOST]) {
        const req = mockTransactionReq({ rolesOn: [id] });
        expect(await canSeeTransaction(req, transactionFromPrivateOrganization as never)).to.be.true;
      }
    });

    it('returns true when the user can see all the private accounts of the transaction', async () => {
      const req = mockTransactionReq({ canSee: [PRIVATE_ORGANIZATION] });
      expect(await canSeeTransaction(req, transactionFromPrivateOrganization as never)).to.be.true;
    });

    it('returns true for root users', async () => {
      const req = mockTransactionReq({ isRoot: true });
      expect(await canSeeTransaction(req, transactionFromPrivateOrganization as never)).to.be.true;
    });
  });
});
