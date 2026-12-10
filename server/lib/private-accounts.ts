/**
 * Helpers to enforce visibility rules for private organizations.
 */

import type { Request } from 'express';
import { uniq } from 'lodash';

import { MemberRolesForPrivateAccounts } from '../constants/roles';
import { isRemoteUserRoot } from '../graphql/common/scope-check';
import { Forbidden } from '../graphql/errors';
import { Collective, type Transaction } from '../models';

/**
 * Returns true when the remote user is allowed to see the given account.
 * Always returns true for non-private accounts.
 */
export async function canSeePrivateAccount(req: Request, account: Collective | null): Promise<boolean> {
  if (!account?.isPrivate) {
    return true;
  }
  return req.loaders.Collective.canSeePrivateAccount.load(account.id);
}

export async function canSeeAllPrivateAccounts(req: Request, accounts: Collective[]): Promise<boolean> {
  const privateAccounts = accounts.filter(account => account?.isPrivate);
  if (privateAccounts.length === 0) {
    return true;
  }

  const result = await req.loaders.Collective.canSeePrivateAccount.loadMany(privateAccounts.map(account => account.id));
  return result.every(canSee => canSee === true);
}

/**
 * Returns true when the remote user is part of the team that manages the given account: its admins and accountants,
 * and those of its parent or of its fiscal host. Always true for non-private accounts. Seeing a private account is not
 * enough: the admins of a hosted collective see their fiscal host, not what belongs to it.
 */
export function hasRoleOnPrivateAccount(req: Request, account: Collective): boolean {
  return (
    !account.isPrivate ||
    isRemoteUserRoot(req) ||
    [account.id, account.ParentCollectiveId, account.HostCollectiveId].some(id =>
      Boolean(id && req.remoteUser?.hasRole(MemberRolesForPrivateAccounts, id)),
    )
  );
}

/**
 * Returns the account linked to the given one (its parent, the account it was duplicated from...) for a field of this
 * account. People can get a private account they cannot see, like the payee of an expense they manage: they get its
 * profile, not the private accounts it is linked to.
 */
export async function getVisibleLinkedAccount(
  req: Request,
  account: Collective,
  linkedAccount: Collective | null,
): Promise<Collective | null> {
  if (!account.isPrivate || !linkedAccount?.isPrivate) {
    return linkedAccount;
  } else if ((await canSeePrivateAccount(req, account)) || (await canSeePrivateAccount(req, linkedAccount))) {
    return linkedAccount;
  } else {
    return null;
  }
}

/**
 * Returns true when the remote user is allowed to see everything hosted by the given account, like the figures
 * aggregated from all its hosted accounts. For a private host, that's only its admins and accountants: the admins of
 * a hosted collective can see the host, but not the other accounts it hosts.
 */
export function canSeeAllHostedAccounts(req: Request, host: Collective): boolean {
  return (
    !host.isPrivate || isRemoteUserRoot(req) || Boolean(req.remoteUser?.hasRole(MemberRolesForPrivateAccounts, host.id))
  );
}

/**
 * Returns true when the remote user is allowed to see the given transaction. Follows the rule of the transactions
 * collection: either none of the accounts of the transaction (collective, fromCollective, host) is private, or the
 * remote user is one of them or has a privileged role on one of them. People who can see all the private accounts of
 * the transaction can see it too.
 */
export async function canSeeTransaction(
  req: Request,
  transaction: Pick<Transaction, 'CollectiveId' | 'FromCollectiveId' | 'HostCollectiveId'>,
): Promise<boolean> {
  const accountIds = [transaction.CollectiveId, transaction.FromCollectiveId, transaction.HostCollectiveId].filter(
    Boolean,
  );
  const accounts = await req.loaders.Collective.byId.loadMany(accountIds);
  if (accounts.some(account => account instanceof Error)) {
    return false; // The privacy of an account that could not be loaded is unknown
  }

  // The loader returns nothing for a deleted account: its privacy is read from the deleted row
  const missingAccountIds = uniq(accountIds.filter((_, index) => !accounts[index]));
  if (missingAccountIds.length > 0 && !isRemoteUserRoot(req)) {
    const where = { id: missingAccountIds, isPrivate: false };
    if ((await Collective.count({ where, paranoid: false })) !== missingAccountIds.length) {
      return false;
    }
  }

  if (!accounts.some(account => !(account instanceof Error) && account?.isPrivate)) {
    return true;
  } else if (!req.remoteUser) {
    return false;
  } else if (isRemoteUserRoot(req)) {
    return true;
  }

  const remoteUser = req.remoteUser;
  if (accountIds.some(id => remoteUser.hasRole(MemberRolesForPrivateAccounts, id))) {
    return true;
  }

  // People who can see all the private accounts of the transaction (e.g. through their host or parent) can see it too
  return canSeeAllPrivateAccounts(
    req,
    accounts.filter((account): account is Collective => Boolean(account) && !(account instanceof Error)),
  );
}

/**
 * Throws a Forbidden error when the remote user is not allowed to see the given account.
 * The error deliberately states that the account exists but is not accessible, so the
 * frontend can distinguish "not found" from "access denied".
 */
export async function assertCanSeeAccount(req: Request, account: Collective | null): Promise<void> {
  // A missing (e.g. soft-deleted) account has no private data to protect
  if (!account?.isPrivate) {
    return;
  }
  const canSee = await req.loaders.Collective.canSeePrivateAccount.load(account.id);
  if (!canSee) {
    throw new Forbidden('This account is private. You must be a member to view it.');
  }
}

export async function assertCanSeeAllAccounts(req: Request, accounts: Collective[]): Promise<void> {
  if (!(await canSeeAllPrivateAccounts(req, accounts))) {
    throw new Forbidden('One or more of the accounts are private. You must be a member to view them.');
  }
}
