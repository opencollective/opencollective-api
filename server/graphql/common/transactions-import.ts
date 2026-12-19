import type express from 'express';

import roles from '../../constants/roles';
import type { TransactionsImport, TransactionsImportRow } from '../../models';

/**
 * Only admins and accountants of the account that owns a transactions import can read it, and its rows.
 */
export const canSeeTransactionsImport = (
  req: express.Request,
  transactionsImport: TransactionsImport | null | undefined,
): boolean => {
  if (!req.remoteUser || !transactionsImport) {
    return false;
  }

  return (
    req.remoteUser.isAdmin(transactionsImport.CollectiveId) ||
    req.remoteUser.hasRole(roles.ACCOUNTANT, transactionsImport.CollectiveId)
  );
};

export const canSeeTransactionsImportRow = async (
  req: express.Request,
  row: TransactionsImportRow | null | undefined,
): Promise<boolean> => {
  if (!req.remoteUser || !row) {
    return false;
  }

  const transactionsImport = await req.loaders.TransactionsImport.byId.load(row.TransactionsImportId);
  return canSeeTransactionsImport(req, transactionsImport);
};
