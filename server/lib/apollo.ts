import type { ApolloServerPlugin, BaseContext } from '@apollo/server';
import { ApolloServerPluginUsageReporting } from '@apollo/server/plugin/usageReporting';
import { AxiosError } from 'axios';
import config from 'config';
import type { Request } from 'express';
import { GraphQLError } from 'graphql';
import { isNil, orderBy, pick, round, uniqBy } from 'lodash';

import { ContentNotReady } from '../graphql/errors';

import cache from './cache';
import logger from './logger';

const minExecutionTimeToCache = parseInt(config.graphql.cache.minExecutionTimeToCache);

const enablePluginIf = (
  condition: boolean,
  plugin: ApolloServerPlugin<BaseContext>,
): ApolloServerPlugin<BaseContext> => (condition ? plugin : {});

export const apolloSlowRequestCachePlugin: ApolloServerPlugin<BaseContext> = {
  async requestDidStart() {
    return {
      async willSendResponse(requestContext) {
        const response = requestContext.response;
        const result = response?.body?.kind === 'single' ? response.body.singleResult : undefined;
        if (!result) {
          return;
        }

        const req = requestContext.contextValue as Request; // From apolloExpressMiddlewareOptions context()

        req.endAt = req.endAt || new Date();
        const executionTime = Number(req.endAt) - Number(req.startAt);
        req.res!.set('Execution-Time', String(executionTime));

        // This will never happen for logged-in users as cacheKey is not set.
        // Never cache responses with errors (validation rejections, resolver failures, partial data): cache hits
        // are served by the GraphQL cache middleware before Apollo runs, so they would skip validation and be
        // replayed to every anonymous user until the TTL expires.
        if (req.cacheKey && !result.errors?.length && executionTime > minExecutionTimeToCache) {
          cache.set(req.cacheKey, result, Number(config.graphql.cache.ttl));
        }
      },
    };
  },
};

const resolverTimeDebugWarning = parseInt(config.graphql?.resolverTimeDebugWarning || '200');

export const apolloSlowResolverDebugPlugin = enablePluginIf(config.env === 'development', {
  async requestDidStart() {
    return {
      async executionDidStart(executionRequestContext) {
        const slow: { timeMs: number; field: string }[] = [];
        return {
          willResolveField({ info }) {
            const start = process.hrtime.bigint();
            return () => {
              const end = process.hrtime.bigint();
              slow.push({
                timeMs: round(Number(end - start) / 1e6, 2),
                field: `${info.parentType.name}.${info.fieldName}`,
              });
            };
          },
          async executionDidEnd() {
            uniqBy(orderBy(slow, ['timeNs'], ['desc']), 'field')
              .filter(s => s.timeMs >= resolverTimeDebugWarning)
              .forEach(s => {
                logger.warn(
                  `${executionRequestContext.operation.name!.value} slow fields: ${s.field} took ${Number(s.timeMs)}ms`,
                );
              });
          },
        };
      },
    };
  },
});

const IGNORED_ERRORS = [ContentNotReady, AxiosError];

export const apolloStudioUsagePlugin = enablePluginIf(
  !isNil(config.graphql?.apollo?.graphRef),
  ApolloServerPluginUsageReporting({
    generateClientInfo: args => {
      return {
        clientName: args.request.http?.headers.get('oc-application') || 'unknown',
        clientVersion: args.request.http?.headers.get('oc-version') || 'unknown',
      };
    },
    sendErrors: {
      transform: err => {
        if (IGNORED_ERRORS.some(e => err instanceof e || err?.originalError instanceof e)) {
          return null;
        }

        return Object.assign({}, err, { originalError: undefined } as Partial<GraphQLError>);
      },
    },
    sendVariableValues: {
      transform: ({ variables }) => {
        return pick(variables, ['slug', 'account', 'fromAccount', 'toAccount', 'id']);
      },
    },
  }),
);
