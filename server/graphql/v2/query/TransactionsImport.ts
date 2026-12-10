import type express from 'express';
import { GraphQLNonNull } from 'graphql';
import { GraphQLNonEmptyString } from 'graphql-scalars';

import { EntityShortIdPrefix, isEntityPublicId } from '../../../lib/permalink/entity-map';
import models from '../../../models';
import { checkRemoteUserCanUseTransactions } from '../../common/scope-check';
import { Unauthorized } from '../../errors';
import { idDecode, IDENTIFIER_TYPES } from '../identifiers';
import { GraphQLTransactionsImport } from '../object/TransactionsImport';

const TransactionsImportQuery = {
  type: GraphQLTransactionsImport,
  description: 'Fetch a transactions import',
  args: {
    id: {
      type: new GraphQLNonNull(GraphQLNonEmptyString),
      description: 'The public id identifying the import (ie: rvelja97-pkzqbgq7-bbzyx6wd-50o8n4rm)',
    },
  },
  async resolve(_: void, args: { id: string }, req: express.Request) {
    checkRemoteUserCanUseTransactions(req);

    const id = isEntityPublicId(args.id, EntityShortIdPrefix.TransactionsImport)
      ? await req.loaders.TransactionsImport.idByPublicId.load(args.id)
      : idDecode(args.id, IDENTIFIER_TYPES.TRANSACTIONS_IMPORT);

    const transactionsImport = await models.TransactionsImport.findByPk(id);
    if (!transactionsImport) {
      return null;
    } else if (!req.remoteUser.isAdmin(transactionsImport.CollectiveId)) {
      throw new Unauthorized('You need to be an admin of the account to fetch the import');
    }

    return transactionsImport;
  },
};

export default TransactionsImportQuery;
