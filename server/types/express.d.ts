import type { Loaders } from '../graphql/loaders';
import type { MiddlewareTimingTracker } from '../lib/middleware-timing';
import type { PersonalToken, User, UserToken } from '../models';

declare global {
  namespace Express {
    export interface Request {
      remoteUser?: User;
      isGraphQL?: boolean;
      startAt: Date;
      endAt: Date;
      finishedAt?: Date;
      cacheKey?: string;
      cacheSlug?: string;
      apiKey?: string;
      jwtPayload?: {
        sessionId?: string;
        scope?: string;
        iat: number;
        exp: number;
        sub?: string;
        email?: string;
        access_token?: string;
        lastLoginAt?: number;
        passwordUpdatedAt?: number;
        isPasswordLogin?: boolean;
      };
      clientApp?: {
        id: number;
        type?: string;
        name?: string;
        description?: string;
        CollectiveId: number;
      };
      userToken?: UserToken;
      personalToken?: PersonalToken;
      /** The one of our services making the request (frontend, images, rest…), see `identifyService` */
      service?: { name: string; verified: boolean };
      loaders: Loaders;
      rawBody?: string;
      params: Record<string, string | string[]>;
      method: string;
      baseUrl: string;
      /** Undefined when the socket is already closed (Express 5) */
      ip?: string;
      mask?: string;
      middlewareTimingTracker?: MiddlewareTimingTracker;
    }

    export interface Response {
      servedFromGraphqlCache?: boolean;
    }
  }
}
