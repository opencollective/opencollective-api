import '../../server/env';

import { groupBy, pick } from 'lodash';
import { QueryTypes } from 'sequelize';

import { RefundKind } from '../../server/constants/refund-kind';
import { associateTransactionRefundId, buildRefundForTransaction } from '../../server/lib/payments';
import models, { sequelize } from '../../server/models';

const startDate = process.env.START_DATE ? new Date(process.env.START_DATE) : new Date('2024-01-01');

const getTransactionsToMigrateQuery = `
  SELECT *
  FROM "Transactions" t
  WHERE "taxAmount" IS NOT NULL
  AND "taxAmount" != 0
  AND "createdAt" >= :startDate
  AND "isRefund" IS NOT TRUE
  ORDER BY "createdAt" DESC
`;

const BACKUP_COLUMNS = ['amount', 'amountInHostCurrency', 'netAmountInCollectiveCurrency', 'taxAmount'];

const MIGRATION_DATA_FIELD = 'taxMigration';

const migrate = async () => {
  const transactions = await sequelize.query(getTransactionsToMigrateQuery, {
    replacements: { startDate },
    type: QueryTypes.SELECT,
    model: models.Transaction,
    mapToModel: true,
  });

  const groupedTransactions = Object.values(groupBy(transactions, 'TransactionGroup'));
  const timestamp = Date.now().toString();
  const transactionsData = { [MIGRATION_DATA_FIELD]: timestamp };
  let count = 0;

  console.log(`Migrating ${groupedTransactions.length} transaction pairs...`);

  if (process.env.DRY) {
    console.log('Dry run, aborting');
    return;
  }

  for (const transactions of groupedTransactions) {
    if (++count % 100 === 0) {
      console.log(`Migrated ${count}/${groupedTransactions.length} transaction pairs`);
    }

    const credit = transactions.find(t => t.type === 'CREDIT');
    const debit = transactions.find(t => t.type === 'DEBIT');
    if (!credit || !debit) {
      console.error(`Transaction without matching CREDIT/DEBIT, skipping: ${credit?.id || debit?.id}`);
      continue;
    }

    // TODO: do we have cases where DEBIT and CREDIT have a different currency?
    if (credit.currency !== debit.currency) {
      // In that case, the code does not support it and we have to skip for now
      console.error(`DEBIT and CREDIT have a different currency in ${credit.TransactionGroup}, skipping.`);
      continue;
    }

    await sequelize.transaction(async sqlTransaction => {
      const creditPreMigrationData = pick(credit.dataValues, BACKUP_COLUMNS);
      const debitPreMigrationData = pick(debit.dataValues, BACKUP_COLUMNS);

      const transactionToMigrate = credit.kind === 'EXPENSE' ? debit : credit;
      const result = await models.Transaction.createTaxTransactions(
        transactionToMigrate,
        { ...transactionsData, ...transactionToMigrate.data },
        { sequelizeTransaction: sqlTransaction },
      );
      if (!result) {
        return;
      }

      // We're assuming that there are no other fees left. Don't migrate further than what has been done for host fees/processor fees!
      let creditAmount, debitAmount;
      if (result.transaction.type === 'CREDIT') {
        creditAmount = result.transaction.amount!;
        debitAmount = -Math.round(result.transaction.amount!);
      } else {
        debitAmount = result.transaction.amount!;
        creditAmount = -Math.round(result.transaction.amount!);
      }

      await credit.update(
        {
          taxAmount: 0,
          amount: creditAmount,
          netAmountInCollectiveCurrency: creditAmount, // We assume there has no other fees at this point, because they are all migrated
          amountInHostCurrency: Math.round(creditAmount * debit.hostCurrencyFxRate),
          data: {
            ...credit.data,
            ...transactionsData,
            preMigrationData: creditPreMigrationData,
          },
        },
        {
          transaction: sqlTransaction,
        },
      );

      await debit.update(
        {
          taxAmount: 0,
          amount: debitAmount,
          netAmountInCollectiveCurrency: debitAmount, // We assume there has no other fees at this point, because they are all migrated
          amountInHostCurrency: Math.round(debitAmount * debit.hostCurrencyFxRate),
          data: {
            ...debit.data,
            ...transactionsData,
            preMigrationData: debitPreMigrationData,
          },
        },
        {
          transaction: sqlTransaction,
        },
      );

      // If there is a refund for this transaction, it needs to be updated as well
      if (credit.RefundTransactionId) {
        const refundDebit = await credit.getRefundTransaction();
        const refundCredit = await debit.getRefundTransaction();
        await refundCredit.update(
          {
            taxAmount: 0,
            amount: creditAmount,
            amountInHostCurrency: Math.round(creditAmount / debit.hostCurrencyFxRate),
            data: {
              ...refundCredit.data,
              ...transactionsData,
              preMigrationData: pick(refundCredit.dataValues, BACKUP_COLUMNS),
            },
          },
          {
            transaction: sqlTransaction,
          },
        );
        await refundDebit.update(
          {
            taxAmount: 0,
            netAmountInCollectiveCurrency: -creditAmount,
            data: {
              ...refundDebit.data,
              ...transactionsData,
              preMigrationData: pick(refundDebit.dataValues, BACKUP_COLUMNS),
            },
          },
          {
            transaction: sqlTransaction,
          },
        );

        // Create a refund for the host fee
        const taxRefund = {
          ...buildRefundForTransaction(result.taxTransaction, null, transactionsData),
          TransactionGroup: refundCredit.TransactionGroup,
          createdAt: refundCredit.createdAt,
          refundKind: RefundKind.REFUND,
        };

        const taxRefundTransaction = await models.Transaction.createDoubleEntry(taxRefund, {
          sequelizeTransaction: sqlTransaction,
        });
        await associateTransactionRefundId(result.taxTransaction, taxRefundTransaction, sqlTransaction);
      }
    });
  }
};

const check = async () => {
  const [transactionsToMigrate] = await sequelize.query(getTransactionsToMigrateQuery, { replacements: { startDate } });

  if (!transactionsToMigrate.length) {
    console.log('All good with taxes!');
  } else {
    console.log(`${transactionsToMigrate.length} transaction pair(s) to migrate`);
  }
};

type Command = 'migrate' | 'check';

export const main = async (command: Command) => {
  switch (command) {
    case 'migrate':
      return migrate();
    case 'check':
      return check();
    default:
      throw new Error(`Unknown command: ${command}`);
  }
};

if (!module.parent) {
  if (process.argv.length < 3) {
    console.error('Usage: ./scripts/ledger/split-taxes.ts migrate|check');
    process.exit(1);
  }

  main(process.argv[2] as Command)
    .then(() => process.exit())
    .catch(e => {
      console.error(e);
      process.exit(1);
    });
}
