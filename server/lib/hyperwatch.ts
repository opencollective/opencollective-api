/* eslint-disable no-console */

import hyperwatch, { type Log } from '@hyperwatch/hyperwatch';
import config from 'config';
import type { Application, NextFunction, Request, Response } from 'express';
import expressBasicAuth from 'express-basic-auth';
import type { IncomingMessage, Server } from 'http';
import { get, pick } from 'lodash';
import type { Duplex } from 'stream';

import { hasWorkersSecret } from '../middleware/authentication';

import { md5, parseToBoolean } from './utils';

const computeMask = (req: Request) => {
  const maskHeaders = pick(req.headers, [
    'accept',
    'accept-language',
    'cache-control',
    'dnt',
    'pragma',
    'x-requested-with',
  ]);

  const maskString = (Object.keys(maskHeaders) as Array<keyof typeof maskHeaders>)
    .map(key => [key, maskHeaders[key]].join(':'))
    .join(';');

  return md5(maskString);
};

/**
 * Adds to the log who the API recognized as the caller, so that Watch displays the API's own
 * decision instead of checking the `oc-secret` header a second time:
 * - `opencollective.service` (name, verified): the one of our services making the request,
 *   see `identifyService`;
 * - `opencollective.workers.verified`: the request carried the secret of our Cloudflare workers.
 */
export const setCaller = (log: Log, req: Request): Log => {
  if (req.service) {
    log = log.setIn(['opencollective', 'service', 'name'], req.service.name);
    log = log.setIn(['opencollective', 'service', 'verified'], req.service.verified);
  }
  if (hasWorkersSecret(req)) {
    log = log.setIn(['opencollective', 'workers', 'verified'], true);
  }
  return log;
};

/**
 * @param app
 * @param server The HTTP server of the app, needed to serve the Hyperwatch WebSocket streams
 */
const load = (app: Application, server?: Server) => {
  if (!config.hyperwatch || parseToBoolean(config.hyperwatch.enabled) !== true) {
    return;
  }

  const { input, lib, modules, pipeline } = hyperwatch;

  // Init
  hyperwatch.init({
    modules: {
      // Expose the status page
      status: { active: true },
      // Expose logs (HTTP and Websocket)
      logs: { active: true },
    },
  });

  // Mount Hyperwatch API and WebSocket streams

  if (config.hyperwatch.secret) {
    if (!server) {
      console.warn('Hyperwatch: no HTTP server provided, the API and WebSocket streams will not be mounted.');
    } else {
      const hyperwatchBasicAuth = expressBasicAuth({
        users: { [config.hyperwatch.username]: config.hyperwatch.secret },
        challenge: true,
        realm: config.hyperwatch.realm,
      });
      hyperwatch.app.mount(app, {
        server,
        path: config.hyperwatch.path,
        // The WebSocket upgrades go through the app like HTTP requests, so basic auth applies to both
        middleware: hyperwatchBasicAuth,
        // We don't serve any other WebSocket: close the upgrades that Hyperwatch doesn't own instead of leaving them hanging
        fallback: (_req: IncomingMessage, socket: Duplex) => {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          socket.destroy();
        },
      });
    }
  }

  // Configure input

  const expressInput = input.express.create();

  app.use((req: Request, res: Response, next: NextFunction) => {
    req.startAt = req.startAt || new Date();

    req.mask = computeMask(req);

    const finish = async () => {
      if (req.finishedAt) {
        return;
      }

      req.finishedAt = new Date();
      req.endAt = req.endAt || new Date();
      try {
        const executionTime = req.endAt.getTime() - req.startAt.getTime();
        let log = hyperwatch.util.createLog(req, res).set('executionTime', executionTime);

        log = log.deleteIn(['request', 'headers', 'authorization']);
        log = log.deleteIn(['request', 'headers', 'cookie']);

        if (req.body && req.body.query) {
          log = log.set('graphql', req.body);
          if (res.servedFromGraphqlCache) {
            log = log.setIn(['graphql', 'servedFromCache'], true);
          }
        }

        log = setCaller(log, req);

        if (req.personalToken) {
          log = log.setIn(['opencollective', 'personalToken', 'id'], req.personalToken.id);
        }

        if (req.remoteUser) {
          log = log.setIn(['opencollective', 'user', 'id'], req.remoteUser.id);
          log = log.setIn(['opencollective', 'collective', 'id'], req.remoteUser.CollectiveId);
          const collective = await req.loaders.Collective.byId.load(req.remoteUser.CollectiveId);
          if (collective) {
            log = log.setIn(['opencollective', 'collective', 'slug'], collective.slug);
          }
        }

        expressInput.success!(log);
      } catch (err) {
        expressInput.reject!(err);
      }
    };

    // 30s timeout
    const finishTimeout = setTimeout(() => {
      finish();
    }, 30 * 1000);

    res.on('finish', () => {
      finish();
      clearTimeout(finishTimeout);
    });

    next();
  });

  pipeline.registerInput(expressInput);

  // Configure Pipeline

  pipeline.filter(log => log.has('graphql')).registerNode('graphql');

  pipeline.filter(log => log.get('executionTime') >= config.log.slowRequestThreshold).registerNode('slow');

  // Configure logs

  const formatRequest = (log: Log) => {
    if (!log.has('graphql')) {
      return lib.formatter.request(log);
    }

    const pickList = [
      'id',
      'slug',
      'collectiveSlug',
      'CollectiveSlug',
      'CollectiveId',
      'legacyExpenseId',
      'tierId',
      'term',
    ];
    const operationName = log.getIn(['graphql', 'operationName'], 'unknown');
    const variables = log.hasIn(['graphql', 'variables']) ? log.getIn(['graphql', 'variables']) : {};
    return `${operationName} ${JSON.stringify(pick(variables, pickList))}`;
  };

  lib.logger.defaultFormatter.replaceFormat('request', formatRequest);

  // Access Logs
  const consoleLogOutput = config.env === 'development' ? 'console' : 'text';

  if (get(config, 'log.accessLogs')) {
    pipeline.map(log => console.log(lib.logger.defaultFormatter.format(log, consoleLogOutput)));
  }
  // Or Slow logs
  else if (get(config, 'log.slowRequest')) {
    pipeline.getNode('slow').map(log => console.log(lib.logger.defaultFormatter.format(log, consoleLogOutput)));
  }

  // Start

  modules.start();

  pipeline.start();
};

export default load;
