import '../../server/env';

import fs from 'fs';

import { Parser, ParserOptions } from '@json2csv/plainjs';
import { Command } from 'commander';
import PQueue from 'p-queue';

import FEATURE from '../../server/constants/feature';
import emailLib from '../../server/lib/email';
import {
  findCancelledOrdersWithActiveSubscriptions,
  groupProcessedOrders,
  ordersWithPendingCharges,
  processOrderWithSubscription,
} from '../../server/lib/recurring-contributions';
import { reportErrorToSentry } from '../../server/lib/sentry';
import { parseToBoolean } from '../../server/lib/utils';
import type Order from '../../server/models/Order';
import { runCronJob } from '../utils';

const json2csv = (data: ProcessedOrderCsvEntry[], opts: ParserOptions | undefined = undefined) =>
  new Parser(opts).parse(data);

const REPORT_EMAIL = 'ops@opencollective.com';

type ProcessedOrderCsvEntry = NonNullable<Awaited<ReturnType<typeof processOrderWithSubscription>>>;

/** Options accepted by `run`, as returned by `parseCommandLineArguments` */
type RunOptions = {
  dryRun: boolean;
  limit: number;
  concurrency: number;
  simulate: boolean;
  orderIds?: number[];
  startDate?: Date;
};

// These field names are the ones returned by
// processOrderWithSubscription().
const csvFields = [
  'orderId',
  'subscriptionId',
  'amount',
  'from',
  'to',
  'status',
  'error',
  'retriesBefore',
  'retriesAfter',
  'chargeDateBefore',
  'chargeDateAfter',
  'nextPeriodStartBefore',
  'nextPeriodStartAfter',
];

const startTime = new Date();

/**
 * Tripwire for #8915 / #7701. A CANCELLED order whose subscription is still active means a cancellation path
 * (bulk tier deletion, account archive, ...) forgot to flag the order for asynchronous deactivation.
 * `ordersWithPendingCharges` refuses to charge those orders, so no money moves - but the subscription is still
 * live on the payment provider side and any other code path could pick it up, so we want to hear about it now
 * rather than when a contributor asks for a refund.
 *
 * This never blocks or alters the charging run.
 */
async function reportCancelledOrdersWithActiveSubscriptions() {
  try {
    const { count, orderIds } = await findCancelledOrdersWithActiveSubscriptions();
    if (!count) {
      return;
    }

    const message = `${count} cancelled recurring contribution(s) still have an active subscription`;
    console.warn(`${message}. Order ids: ${orderIds.join(', ')}`);
    reportErrorToSentry(new Error(message), {
      severity: 'warning',
      tags: { feature: FEATURE.RECURRING_CONTRIBUTIONS },
      extra: { count, orderIds },
    });
  } catch (e) {
    // The tripwire must never prevent the actual charging run
    reportErrorToSentry(e as Error, { severity: 'error', tags: { feature: FEATURE.RECURRING_CONTRIBUTIONS } });
  }
}

/** Run the script with parameters read from the command line */
export async function run(options: RunOptions) {
  options.startDate = process.env.START_DATE ? new Date(process.env.START_DATE) : new Date();

  const queue = new PQueue({ concurrency: options.concurrency });

  // The tripwire is global, don't run it for targeted (`--order-ids`) runs
  if (!options.orderIds?.length) {
    await reportCancelledOrdersWithActiveSubscriptions();
  }

  const { count, rows: orders } = await ordersWithPendingCharges({
    limit: options.limit,
    startDate: options.startDate,
    limitedToOrderIds: options.orderIds,
  });
  console.log(
    `${count} recurring contributions pending charges. Charging ${orders.length} contributions right now. dryRun: ${options.dryRun}`,
  );
  const data: ProcessedOrderCsvEntry[] = [];

  for (const order of orders) {
    queue.add(() =>
      processOrderWithSubscription(order, options)
        .then(csvEntry => {
          if (csvEntry) {
            data.push(csvEntry);
          }
        })
        .catch(err => {
          console.log(`Error while processing order #${order.id} ${err.message}`);
          reportErrorToSentry(err, { severity: 'fatal', tags: { feature: FEATURE.RECURRING_CONTRIBUTIONS } });
        }),
    );
  }

  return await queue.onIdle().then(async () => {
    if (data.length === 0) {
      // We used to send a "ReportNoCharges" here but we're stopping this while moving to an Hourly schedule
      console.log('Not generating CSV file');
      return;
    }
    console.log('Writing the output to a CSV file');
    try {
      const csv = json2csv(data, { fields: csvFields });
      if (options.dryRun) {
        fs.writeFileSync('charge_recurring_contributions.output.csv', csv);
      }
      if (!options.dryRun) {
        console.log('Sending email report');
        const attachments = [
          {
            filename: `${new Date().toLocaleDateString()}.csv`,
            content: csv,
          },
        ];
        await emailReport(orders, groupProcessedOrders(data), attachments);
      }
    } catch (err) {
      console.log(`Error while generating report ${(err as Error).message}`);
      reportErrorToSentry(err as Error, { severity: 'fatal', tags: { feature: FEATURE.RECURRING_CONTRIBUTIONS } });
    }

    console.log('Finished running charge recurring contributions');
  });
}

/** Send an email with details of the subscriptions processed */
async function emailReport(
  orders: Order[],
  data: ReturnType<typeof groupProcessedOrders>,
  attachments: { filename: string; content: string }[],
) {
  const icon = (err: string | null) => (err ? '❌' : '✅');
  let result = [`Total recurring contributions pending charges found: ${orders.length}`, ''];

  // Add entries of each group to the result list
  const printGroup = ([name, { total, entries }]: [string, { total: number; entries: ProcessedOrderCsvEntry[] }]) => {
    result.push(`>>> ${entries.length} orders ${name} (sum of amounts: ${total})`);
    result = result.concat(
      entries.map(i =>
        [
          ` ${i.status !== 'unattempted' ? icon(i.error) : ''} order: ${i.orderId}`,
          `subscription: ${i.subscriptionId}`,
          `amount: ${i.amount}`,
          `from: ${i.from}`,
          `to: ${i.to}`,
          `status: ${i.status}`,
          `error: ${i.error}`,
        ].join(', '),
      ),
    );
    result.push('');
  };

  // Iterate over grouped orders to populate the result list with
  // details of each group
  for (const group of data) {
    printGroup(group);
  }

  // Time we spent running the whole script
  const now = new Date();
  const end = now.getTime() - startTime.getTime();
  result.push(`\n\nTotal time taken: ${end}ms`);

  // Subject line of the email
  const subject = `Recurring Contributions Report - ${now.toLocaleDateString()}`;

  // Actual send
  return emailLib.sendMessage(REPORT_EMAIL, subject, '', {
    text: result.join('\n'),
    attachments,
  });
}

/** Return the options passed by the user to run the script */
function parseCommandLineArguments(): RunOptions {
  const program = new Command()
    .description('Charge due recurring contributions')
    .option('--dryrun', "Don't perform any payment or change to the database", false)
    .option('-l, --limit <n>', 'Total recurring contributions to process', Number, 500)
    .option('-c, --concurrency <n>', 'Number of operations to process at the same time', Number, 3)
    .option('-s, --simulate', 'If in dry run, simulate operation between 0 to 5 seconds', false)
    .option('--orders <ids>', 'Comma separated list of order ids to process')
    .parse(process.argv);

  const opts = program.opts();
  return {
    dryRun: opts.dryrun,
    limit: opts.limit,
    concurrency: opts.concurrency,
    simulate: opts.simulate,
    orderIds: opts.orders
      ? opts.orders.split(',').map((str: string) => {
          const num = Number(str);
          if (isNaN(num)) {
            throw new Error(`Invalid order id: ${str}`);
          }
          return num;
        })
      : undefined,
  };
}

/** Kick off the script with all the user selected options */
if (require.main === module) {
  if (parseToBoolean(process.env.SKIP_CHARGE_RECURRING_CONTRIBUTIONS) && !process.env.OFFCYCLE) {
    console.log('Skipping because SKIP_CHARGE_RECURRING_CONTRIBUTIONS is set.');
    process.exit();
  }
  runCronJob('charge-recurring-contributions', () => run(parseCommandLineArguments()), 60 * 60);
}
