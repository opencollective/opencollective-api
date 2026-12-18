import assert from 'assert';

import config from 'config';
import debugLib from 'debug';
import moment from 'moment';
import PQueue from 'p-queue';

import ActivityTypes from '../../constants/activities';
import Activity from '../../models/Activity';
import ExportRequest, { ExportRequestStatus, ExportRequestTypes } from '../../models/ExportRequest';
import { createPostgresListener } from '../db';
import logger from '../logger';
import { lockUntilOrThrow, MutexLockError } from '../mutex';
import { PostgresNotifyTriggers, syncPostgresTriggers } from '../postgres-triggers';
import { runWithTimeout } from '../promises';
import { HandlerType, reportErrorToSentry } from '../sentry';
import { Op } from '../sequelize';
import { parseToBoolean } from '../utils';

import { processHostedCollectivesRequest, processTransactionsRequest } from './export-csv';
import type { ExportProcessor, NotificationEvent } from './types';

const debug = debugLib('export-requests-worker');

const CHANNEL_NAME = 'export-requests';
const FUNCTION_NAME = 'notify_export_requests_on_change';
const TICK_INTERVAL = 1 * 60_000;
const ABORT_ERROR = 'Process aborted';
const MAX_RETRIES = 3;
/** While processing, the request is touched every `HEARTBEAT_INTERVAL` so stuck detection only catches dead runs. */
export const HEARTBEAT_INTERVAL = 5 * 60_000;
/** A `PROCESSING` request without a heartbeat for this long is considered dead and failed by `checkStuckTasks`. */
export const STUCK_THRESHOLD = 10 * 60_000;
/**
 * How long a processing run holds its `export-request-*` lock, renewed on every heartbeat. Must stay greater
 * than `STUCK_THRESHOLD` so a live (but slow) run always still holds its lock when `checkStuckTasks` probes
 * it (#8765); a crashed run stops renewing and its lock expires within this TTL, so it can then be reaped.
 */
export const EXPORT_REQUEST_LOCK_TTL_MS = 2 * STUCK_THRESHOLD;
/**
 * Notifies the worker of new export requests. The triggers stay in place when the worker stops (notifications sent
 * while no worker listens are dropped, and `tick` polls for missed requests): restarts must not run DDL on the table.
 */
export const EXPORT_REQUESTS_TRIGGERS: PostgresNotifyTriggers = {
  channelName: CHANNEL_NAME,
  functionName: FUNCTION_NAME,
  tables: [{ tableName: 'ExportRequests', triggerPrefix: 'export_requests' }],
  operations: ['INSERT'],
  insertTriggersUpdate: false,
};

/** Set `EXPORTS_POSTGRES_TRIGGERS=false` to remove the triggers and rely on `tick` polling only */
const arePostgresTriggersEnabled = (): boolean => parseToBoolean(config.exports?.postgresTriggers ?? true);

/** `data.retryCount` is the number of retries granted so far: a request runs at most `1 + MAX_RETRIES` times. */
const canRetry = (request: ExportRequest): boolean => (request.data?.retryCount || 0) < MAX_RETRIES;

// 1-minute base on purpose: the frontend keeps showing "generating" until the export settles, so retries start fast
const RETRY_BACKOFF_BASE_MS = 1 * 60_000;
const RETRY_BACKOFF_MAX_MS = 60 * 60_000;

/** Exponential backoff between retries: `RETRY_BACKOFF_BASE_MS * 2^retryCount`, capped at `RETRY_BACKOFF_MAX_MS` (1 h). */
export const getRetryBackoffMs = (retryCount = 0): number =>
  Math.min(RETRY_BACKOFF_BASE_MS * 2 ** Math.max(retryCount, 0), RETRY_BACKOFF_MAX_MS);

/** Notifies the user of a terminal export failure (the activity triggers the failure email). */
const createExportFailedActivity = async (request: ExportRequest, error: string): Promise<void> => {
  const collective = await request.getCollective();
  await Activity.create({
    type: ActivityTypes.EXPORT_REQUEST_FAILED,
    UserId: request.CreatedByUserId,
    CollectiveId: request.CollectiveId,
    HostCollectiveId: collective?.HostCollectiveId,
    data: {
      exportRequest: {
        id: request.id,
        publicId: request.publicId,
        name: request.name,
        type: request.type,
        error,
      },
      collective: collective?.info,
    },
  });
};
export const EXPORT_PROCESSORS: Record<ExportRequestTypes, ExportProcessor> = {
  [ExportRequestTypes.TRANSACTIONS]: processTransactionsRequest,
  [ExportRequestTypes.HOSTED_COLLECTIVES]: processHostedCollectivesRequest,
} as const;

class ExportWorker {
  shutdownPromise?: Promise<void>;
  subscriber?: ReturnType<typeof createPostgresListener>;
  queue: PQueue;
  controller: AbortController;
  interval: NodeJS.Timeout | null = null;
  /** False until the triggers match `EXPORT_REQUESTS_TRIGGERS` (or are removed when disabled): `tick` retries */
  triggersSynced = false;

  constructor() {
    this.queue = new PQueue({ concurrency: config?.exports?.concurrency || 5 });
    this.queue.addEventListener('next', () => {
      debug('Queue: task completed, pending tasks:', this.queue.pending, 'queue size:', this.queue.size);
    });
    this.controller = new AbortController();
  }

  validateEvent(event: unknown): event is NotificationEvent {
    debug('Validating event:', event);
    return (
      typeof event === 'object' &&
      event !== null &&
      'type' in event &&
      (event.type === 'INSERT' || event.type === 'UPDATE' || event.type === 'DELETE') &&
      'table' in event &&
      event.table === 'ExportRequests' &&
      'payload' in event &&
      typeof (event.payload as Record<string, unknown>)['id'] === 'number'
    );
  }

  async processRequest(requestId: number, signal: AbortSignal): Promise<void> {
    return await lockUntilOrThrow(
      `export-request-${requestId}`,
      async (_release, extendLock) => {
        const request = await ExportRequest.findByPk(requestId);
        assert(request, 'ExportRequest not found');
        if (request.status !== ExportRequestStatus.ENQUEUED) {
          // Expected loser race (duplicate notification or queue entry for an already-claimed request), not an error
          debug(`ExportRequest ${request.id} is ${request.status}, skipping (already processed or claimed)`);
          return;
        }
        debug('Processing request:', request.id);

        const processor = EXPORT_PROCESSORS[request.type];
        assert(processor, `No processor found for ExportRequest type ${request.type}`);

        // Per-attempt abort controller: the processor gets this signal so the attempt can be cancelled locally
        // (worker shutdown, or when the processing lock is lost) without aborting the shared worker signal.
        const attemptController = new AbortController();

        // Single, idempotent settle per attempt: the abort handler, the processor error path and the success path all
        // go through it and only the first caller writes. `settled` is claimed synchronously so concurrent callers
        // always observe the same winner, whatever the abort/rejection interleaving.
        let settled = false;
        let settleWrite: Promise<void> | null = null;
        let completionWriteFailed = false;
        const markFailed = (error: string, { force = false } = {}): Promise<void> => {
          if (settled && !force) {
            return settleWrite ?? Promise.resolve();
          }
          settled = true;
          settleWrite = (async () => {
            const shouldRetry = canRetry(request);
            await request.fail(error, { shouldRetry });

            // Notify the user on terminal failure
            if (!shouldRetry) {
              await createExportFailedActivity(request, error);
            }
          })();
          return settleWrite;
        };

        const abortHandler = () => {
          debug(`Processing of export request ${request.id} aborted`);
          attemptController.abort();
          markFailed(ABORT_ERROR).catch(error => reportErrorToSentry(error, { handler: HandlerType.EXPORTS_WORKER }));
        };
        signal.addEventListener('abort', abortHandler);
        let heartbeat: NodeJS.Timeout | null = null;
        try {
          // Update status
          await request.update({ status: ExportRequestStatus.PROCESSING });
          // Processing heartbeat: keeps `updatedAt` fresh so `checkStuckTasks` only reaps dead runs (#8765),
          // and renews the request lock so a crashed run loses it within the lock TTL
          heartbeat = setInterval(() => {
            Promise.all([
              request.heartbeat(),
              extendLock?.().then(renewed => {
                if (renewed) {
                  return;
                }
                // The lock was lost (expired or taken over): this run no longer owns the request. Stop
                // heartbeating, abort the processor locally and leave the status writes to the new owner.
                logger.warn(`Export request ${request.id} processing lock is no longer held, aborting this run`);
                settled = true;
                attemptController.abort();
                if (heartbeat) {
                  clearInterval(heartbeat);
                  heartbeat = null;
                }
              }),
            ]).catch(error => logger.warn(`Export request ${request.id} heartbeat failed: ${error.message}`));
          }, HEARTBEAT_INTERVAL);
          await processor(request, attemptController.signal)
            .then(async () => {
              if (settled) {
                // The attempt was already aborted/failed while the processor was finishing: the failure transition wins
                debug(`Export request ${request.id} finished after being settled, not marking it as COMPLETED`);
                await settleWrite;
                return;
              }
              settled = true;
              settleWrite = (async () => {
                // The worker is the sole writer of `ExportRequest.status`: processors only return their result
                try {
                  await request.update({ status: ExportRequestStatus.COMPLETED });
                } catch (error) {
                  // The COMPLETED write never landed: fall back to the failure transition in the catch below
                  completionWriteFailed = true;
                  throw error;
                }
                // Create activity on successful completion
                const collective = await request.getCollective();
                await Activity.create({
                  type: ActivityTypes.EXPORT_REQUEST_COMPLETED,
                  UserId: request.CreatedByUserId,
                  CollectiveId: request.CollectiveId,
                  HostCollectiveId: collective?.HostCollectiveId,
                  data: {
                    exportRequest: {
                      id: request.id,
                      publicId: request.publicId,
                      name: request.name,
                      type: request.type,
                    },
                    collective: collective?.info,
                  },
                });
                logger.info(`Export request ${request.id} processed successfully`);
              })();
              await settleWrite;
            })
            .catch(async error => {
              debug(`Error in processor for export request ${request.id}:`, error);
              if (completionWriteFailed) {
                // The COMPLETED write failed and never landed: record the attempt as failed instead of leaving
                // it in PROCESSING until the stuck reaper reports it with a misleading error
                await markFailed(error.message || 'Unknown error', { force: true });
                throw error;
              }
              const isFirstSettle = !settled;
              await markFailed(error.message || 'Unknown error');
              if (isFirstSettle) {
                reportErrorToSentry(error, { handler: HandlerType.EXPORTS_WORKER });
              }
            });
        } finally {
          if (heartbeat) {
            clearInterval(heartbeat);
          }
          signal.removeEventListener('abort', abortHandler);
        }
      },
      { unlockTimeoutMs: EXPORT_REQUEST_LOCK_TTL_MS },
    );
  }

  async makeTask(event: NotificationEvent, signal: AbortSignal): Promise<void> {
    debug('New task started:', event);
    if (event.type === 'INSERT') {
      await this.processRequest(event.payload.id, signal).catch(error => {
        if (error instanceof MutexLockError) {
          debug(`Lock for export request ${event.payload.id} could not be acquired`);
        } else {
          reportErrorToSentry(error, { handler: HandlerType.EXPORTS_WORKER });
        }
      });
    }
  }

  private async checkErroredTasks(): Promise<void> {
    const erroredRequests = await ExportRequest.findAll({
      where: {
        status: ExportRequestStatus.FAILED,
        data: {
          shouldRetry: true,
        },
        updatedAt: { [Op.gt]: moment.utc().subtract(1, 'day').toDate() },
      },
    });
    if (erroredRequests.length === 0) {
      return;
    }
    debug(`Found ${erroredRequests.length} errored requests`);
    // Grant a retry only if one remains and the exponential backoff window has elapsed since the last attempt
    const now = moment.utc();
    const requestsToRetry = erroredRequests.filter(
      request =>
        canRetry(request) &&
        moment.utc(request.updatedAt).isBefore(now.clone().subtract(getRetryBackoffMs(request.data?.retryCount), 'ms')),
    );
    if (requestsToRetry.length === 0) {
      return;
    }
    logger.info(`Export Worker: Found ${requestsToRetry.length} errored requests ready to retry`);
    await Promise.all(
      requestsToRetry.map(async request =>
        request.update({
          status: ExportRequestStatus.ENQUEUED,
          data: Object.assign({}, request.data, {
            shouldRetry: false,
            retryCount: (request.data?.retryCount || 0) + 1,
          }),
        }),
      ),
    );
  }

  private async checkStuckTasks(): Promise<void> {
    // Only requests with no processing heartbeat for over `STUCK_THRESHOLD` are considered stuck: a live run
    // keeps touching `updatedAt`, so in-flight requests are never re-enqueued and duplicated (#8765)
    const stuckRequests = await ExportRequest.findAll({
      where: {
        status: ExportRequestStatus.PROCESSING,
        updatedAt: { [Op.lt]: moment.utc().subtract(STUCK_THRESHOLD, 'ms').toDate() },
      },
    });
    debug(`Found ${stuckRequests.length} stuck requests`);
    if (stuckRequests.length === 0) {
      return;
    }
    logger.info(`Export Worker: Found ${stuckRequests.length} stuck requests, marking them as FAILED`);
    await Promise.all(
      stuckRequests.map(async request => {
        try {
          await lockUntilOrThrow(
            `export-request-${request.id}`,
            async () => {
              await request.reload();
              if (request.status !== ExportRequestStatus.PROCESSING) {
                // The run settled between the stuck scan and this lock
                return;
              }
              const error = `Request stuck in PROCESSING state without a heartbeat for over ${STUCK_THRESHOLD / 60_000} minutes`;
              const shouldRetry = canRetry(request);
              await request.fail(error, { shouldRetry });
              if (!shouldRetry) {
                // Terminal failure: notify the user, like on any other terminal failure
                await createExportFailedActivity(request, error);
              }
            },
            { unlockTimeoutMs: EXPORT_REQUEST_LOCK_TTL_MS },
          );
        } catch (error) {
          if (error instanceof MutexLockError) {
            // Ignore lock errors, since this means this request is being processed
          } else {
            logger.error(`Error while marking stuck request ${request.id} as FAILED: ${(error as Error).message}`);
            reportErrorToSentry(error as Error, { handler: HandlerType.EXPORTS_WORKER });
          }
        }
      }),
    );
  }

  /**
   * Fallback tick to ensure no requests are missed and to perform periodic maintenance.
   */
  async tick(): Promise<void> {
    debug(`Exports Worker Tick: running ${this.queue.pending} tasks, ${this.queue.size} more tasks in the queue`);

    if (!this.triggersSynced) {
      await this.syncTriggers();
    }

    await this.checkStuckTasks();
    await this.checkErroredTasks();

    // If there are no tasks in the queue, fetch some ENQUEUED requests from the DB
    if (this.queue.size === 0) {
      const pendingRequests = await ExportRequest.findAll({
        where: {
          status: ExportRequestStatus.ENQUEUED,
        },
        order: [['updatedAt', 'ASC']],
        limit: 10,
      });
      if (pendingRequests.length === 0) {
        debug('Exports Worker Tick: no pending ENQUEUED requests found');
        return;
      }
      logger.info(`Exports Worker Tick: found ${pendingRequests.length} pending ENQUEUED requests`);
      for (const request of pendingRequests) {
        const event: NotificationEvent = { type: 'INSERT', table: 'ExportRequests', payload: { id: request.id } };
        try {
          this.queue.add(({ signal }) => this.makeTask(event, signal!), {
            signal: this.controller.signal,
            id: `export-request-${event.payload.id}`,
          });
        } catch (error) {
          reportErrorToSentry(error as Error, { handler: HandlerType.EXPORTS_WORKER });
        }
      }
    }
  }

  /**
   * Creates, updates or removes the notification triggers if they don't match the code. Never throws: if the table
   * is busy, the worker runs on `tick` polling and the next tick tries again.
   */
  async syncTriggers(): Promise<void> {
    const enabled = arePostgresTriggersEnabled();
    try {
      const result = await syncPostgresTriggers(EXPORT_REQUESTS_TRIGGERS, { enabled });
      this.triggersSynced = result !== 'busy';
      if (result === 'updated') {
        logger.info(`Exports Worker: Postgres triggers ${enabled ? 'updated' : 'removed'}`);
      } else if (result === 'busy') {
        debug('Postgres triggers are being synced by another process, will check again on next tick');
      }
    } catch (error) {
      this.triggersSynced = false;
      logger.warn(
        `Exports Worker: could not sync Postgres triggers, will retry on next tick: ${(error as Error).message}`,
      );
      reportErrorToSentry(error as Error, { handler: HandlerType.EXPORTS_WORKER, severity: 'warning' });
    }
  }

  async start() {
    delete this.shutdownPromise;
    logger.info('Starting Exports Worker...');

    if (arePostgresTriggersEnabled()) {
      // Setup DB message queue
      this.subscriber = createPostgresListener();
      this.subscriber.notifications.on(CHANNEL_NAME, (event: NotificationEvent) => {
        if (!this.validateEvent(event)) {
          reportErrorToSentry(new Error('Invalid Export Request'), {
            extra: { event: event },
            handler: HandlerType.EXPORTS_WORKER,
            severity: 'error',
          });
          return;
        }
        try {
          this.queue.add(({ signal }) => this.makeTask(event, signal!), {
            signal: this.controller.signal,
            id: `export-request-${event.payload.id}`,
          });
          logger.info(`Queued export request ${event.payload.id} for processing`);
        } catch (error) {
          reportErrorToSentry(error as Error, { handler: HandlerType.EXPORTS_WORKER });
        }
      });

      this.subscriber.events.on('error', error => {
        reportErrorToSentry(error, { handler: HandlerType.EXPORTS_WORKER });
      });

      await this.subscriber.connect();
      await this.subscriber.listenTo(CHANNEL_NAME);
    } else {
      this.subscriber = undefined;
      logger.info('Exports Worker: Postgres triggers disabled, polling for new requests every tick');
    }

    // Create, update or remove the triggers. Only runs DDL if they differ from the code.
    await this.syncTriggers();

    this.interval = setInterval(() => this.tick(), TICK_INTERVAL);
    logger.info('Exports Worker Running');
    this.tick();

    return this.subscriber;
  }

  async stop(): Promise<void> {
    if (!this.shutdownPromise) {
      logger.info('Shutting down Exports Worker <-> Postgres sync job');
      this.shutdownPromise = runWithTimeout(
        (async () => {
          // No DDL here: the triggers stay in place (see `EXPORT_REQUESTS_TRIGGERS`)
          if (this.interval) {
            clearInterval(this.interval);
          }
          this.controller?.abort();
          await this.subscriber?.close?.();
          await this.queue?.onPendingZero();
          logger.info('Exports Worker <-> Postgres sync job shutdown complete');
        })(),
        30_000,
        'Exports Worker <-> Postgres sync job took too long to shutdown, forcing exit',
      );
    }
    return this.shutdownPromise;
  }
}

const singletonWorker = new ExportWorker();

export default singletonWorker;
