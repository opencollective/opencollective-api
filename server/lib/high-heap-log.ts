import v8 from 'v8';

import config from 'config';
import type { NextFunction, Request, Response } from 'express';
import { truncate } from 'lodash';

import logger from './logger';

const CHECK_INTERVAL_MS = 1000;
/** While the heap stays high, log again after this delay or as soon as it grew by `LOG_AGAIN_GROWTH_MB` */
const LOG_AGAIN_DELAY_MS = 60 * 1000;
const LOG_AGAIN_GROWTH_MB = 100;
const MAX_LOGGED_REQUESTS = 50;
/** Forget the requests that were closed by the client or by a timeout and never answered */
const MAX_CLOSED_REQUEST_AGE_MS = 5 * 60 * 1000;

type RunningRequest = { req: Request; res: Response; startedAt: number };

const getUsedHeapInMB = () => v8.getHeapStatistics().used_heap_size / 1024 / 1024;

/**
 * Describes a request without its variables, query string or API key (which can be part of the GraphQL path).
 */
const describeRequest = ({ req, res, startedAt }: RunningRequest, now: number): string => {
  const path = req.originalUrl.split('?')[0];
  let label = `${req.method} ${truncate(path, { length: 100 })}`;
  if (req.isGraphQL || path.startsWith('/graphql')) {
    const version = path.startsWith('/graphql/v1') ? 'v1' : 'v2';
    const operationName = req.body?.operationName;
    label = `GraphQL ${version} ${typeof operationName === 'string' ? truncate(operationName, { length: 50 }) : 'Unknown'}`;
  }

  return [
    label,
    `${((now - startedAt) / 1000).toFixed(1)}s`,
    req.service && `service:${req.service.name}`,
    req.remoteUser && `user:${req.remoteUser.id}`,
    req.personalToken && `token:${req.personalToken.id}`,
    res.destroyed && 'connection closed',
  ]
    .filter(Boolean)
    .join(' ');
};

/**
 * Keeps track of the running requests, and logs them when the used heap goes above a threshold.
 */
export class HighHeapLogger {
  private runningRequests = new Set<RunningRequest>();
  private lastLog: { at: number; heapInMB: number } | null = null;

  constructor(
    private thresholdInMB: number,
    private getHeapInMB: () => number = getUsedHeapInMB,
  ) {}

  middleware = (req: Request, res: Response, next: NextFunction): void => {
    const runningRequest = { req, res, startedAt: Date.now() };
    this.runningRequests.add(runningRequest);
    // Not on `close`: when the connection is closed before the response (client gone, server timeout), the work goes on
    res.once('finish', () => this.runningRequests.delete(runningRequest));
    next();
  };

  check = (): void => {
    const now = Date.now();
    for (const runningRequest of this.runningRequests) {
      const { res, startedAt } = runningRequest;
      // `finish` is not emitted when the response is sent on a closed connection
      if (res.destroyed && (res.writableEnded || now - startedAt > MAX_CLOSED_REQUEST_AGE_MS)) {
        this.runningRequests.delete(runningRequest);
      }
    }

    const heapInMB = this.getHeapInMB();
    if (heapInMB < this.thresholdInMB) {
      this.lastLog = null;
      return;
    } else if (
      this.lastLog &&
      now - this.lastLog.at < LOG_AGAIN_DELAY_MS &&
      heapInMB < this.lastLog.heapInMB + LOG_AGAIN_GROWTH_MB
    ) {
      return;
    }

    this.lastLog = { at: now, heapInMB };
    // A `Set` iterates in insertion order: the oldest requests come first
    const requests = [...this.runningRequests];
    const lines = requests.slice(0, MAX_LOGGED_REQUESTS).map(request => `- ${describeRequest(request, now)}`);
    if (requests.length > MAX_LOGGED_REQUESTS) {
      lines.push(`- and ${requests.length - MAX_LOGGED_REQUESTS} more recent`);
    }
    logger.warn(
      [`High heap usage: ${Math.round(heapInMB)} MB, ${requests.length} running requests`, ...lines].join('\n'),
    );
  };

  start(): void {
    setInterval(this.check, CHECK_INTERVAL_MS).unref();
  }
}

/**
 * Returns the middleware tracking the running requests, or `null` if `log.highHeapThreshold` is not set.
 */
export const startHighHeapLogger = (): HighHeapLogger['middleware'] | null => {
  const thresholdInMB = Number(config.log.highHeapThreshold);
  if (!thresholdInMB) {
    return null;
  }

  const highHeapLogger = new HighHeapLogger(thresholdInMB);
  highHeapLogger.start();
  return highHeapLogger.middleware;
};
