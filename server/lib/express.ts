import http from 'http';

import config from 'config';
import { RedisStore } from 'connect-redis';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import { get, has } from 'lodash';
import passport from 'passport';
import { Strategy as GitHubStrategy } from 'passport-github';
import { RedisClientType } from 'redis';

import { ENGINEERING_DOMAINS } from '../constants/engineering-domains';
import { loadersMiddleware } from '../graphql/loaders';

import cloudflareIps from './cloudflare-ips.json';
import { startHighHeapLogger } from './high-heap-log';
import hyperwatch from './hyperwatch';
import logger from './logger';
import { HandlerType, reportMessageToSentry } from './sentry';
import { parseToBoolean } from './utils';

const CANONICAL_HOSTNAME = new URL(config.host.api).hostname;

export default function setupExpress(app: express.Application, redisClient?: RedisClientType, server?: http.Server) {
  app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal'].concat(cloudflareIps));
  // Keep Express 4 query parsing behavior (extended) for compatibility in v5.
  app.set('query parser', 'extended');

  // First, to also track the requests waiting in the other middlewares
  const trackRunningRequests = startHighHeapLogger();
  if (trackRunningRequests) {
    app.use(trackRunningRequests);
  }

  // Logs requests received on a non-canonical host (e.g. direct, IP, *.herokuapp.com, etc) to Sentry.
  // Intended as an observability step before blocking such requests.
  if (['production', 'staging'].includes(config.env) && parseToBoolean(process.env.OC_ENABLE_CANONICAL_HOST_CHECK)) {
    app.use((req, res, next) => {
      if (req.hostname !== CANONICAL_HOSTNAME) {
        reportMessageToSentry('Request received on non-canonical host', {
          severity: 'warning',
          handler: HandlerType.EXPRESS,
          domain: ENGINEERING_DOMAINS.SECURITY_PROGRAM,
          tags: {
            receivedHost: req.hostname,
            canonicalHost: CANONICAL_HOSTNAME,
          },
          extra: {
            path: req.path,
            method: req.method,
            ip: req.ip,
          },
          req,
        });
      }
      next();
    });
  }

  app.use(
    helmet({
      // It's currently breaking GraphQL playgrounds, to consider when activating this
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"], // Disallow all sources by default
          upgradeInsecureRequests: [], // Automatically upgrade HTTP requests to HTTPS
        },
      },
    }),
  );

  // Loaders are attached to the request to batch DB queries per request
  // It also creates in-memory caching (based on request auth);
  app.use(loadersMiddleware);

  // Body parser.
  app.use(
    express.json({
      limit: '50mb',
      // If the request is routed to our /webhooks/transferwise endpoint, we add
      // the request body buffer to a new property called `rawBody` so we can
      // calculate the checksum to verify if the request is authentic.
      verify(req: express.Request, res: express.Response, buf: Buffer) {
        if (req.originalUrl.startsWith('/webhooks')) {
          req.rawBody = buf.toString();
        }
      },
    }),
  );
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // Hyperwatch
  hyperwatch(app, server);

  // Cors.
  app.use(cors());

  const verify = (
    accessToken: string,
    tokenSecret: string,
    profile: unknown,
    done: (err: null, user: string, info: { tokenSecret: string; profile: unknown }) => void,
  ) => done(null, accessToken, { tokenSecret, profile });

  // Github
  if (has(config, 'github.clientID') && has(config, 'github.clientSecret')) {
    passport.use(new GitHubStrategy(get(config, 'github'), verify));
  } else {
    logger.info('Configuration missing for passport GitHubStrategy, skipping.');
  }

  app.use(cookieParser());

  // Setup session (required by passport)

  if (redisClient || process.env.OC_ENV === 'development') {
    const store = !redisClient ? undefined : new RedisStore({ client: redisClient });
    app.use(
      session({
        store,
        secret: config.keys.opencollective.sessionSecret,
        resave: false,
        saveUninitialized: false,
        cookie: {
          maxAge: 24 * 60 * 60 * 1000, // 1 day
          httpOnly: true,
          sameSite: 'lax',
          secure: config.env === 'production' || config.env === 'staging',
        },
      }),
    );

    app.use(passport.initialize());
  }
}
