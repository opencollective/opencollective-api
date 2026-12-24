import type { ApolloServerPlugin } from '@apollo/server';
import type express from 'express';
import { getNamedType, type GraphQLInputType, isInputObjectType, typeFromAST } from 'graphql';
import GraphQLUpload from 'graphql-upload/GraphQLUpload.mjs';
import Upload from 'graphql-upload/Upload.mjs';
import { isObjectLike } from 'lodash';

import { BadRequest } from '../errors';

const hasMisplacedUpload = (value: unknown, type: GraphQLInputType | undefined): boolean => {
  const namedType = getNamedType(type);
  if (value instanceof Upload) {
    return namedType !== GraphQLUpload;
  } else if (!isObjectLike(value)) {
    return false;
  }

  if (Array.isArray(value)) {
    // `map` can also add named properties to an array, which GraphQL ignores
    return Object.entries(value).some(([key, item]) => hasMisplacedUpload(item, /^\d+$/.test(key) ? type : undefined));
  }

  const fields = isInputObjectType(namedType) ? namedType.getFields() : null;
  return Object.entries(value as object).some(([key, item]) =>
    hasMisplacedUpload(item, fields ? fields[key]?.type : type),
  );
};

/** Only accepts files where the operation expects an `Upload` */
export const uploadPlugin: ApolloServerPlugin<express.Request> = {
  async requestDidStart() {
    return {
      async didResolveOperation({ request: { variables }, contextValue, operation, schema }) {
        if (!contextValue.is('multipart/form-data')) {
          return; // `graphqlUploadExpress` only adds files to these requests
        }

        const isMisplaced = ([name, value]: [string, unknown]) => {
          const definition = operation.variableDefinitions?.find(({ variable }) => variable.name.value === name);
          return hasMisplacedUpload(value, definition && (typeFromAST(schema, definition.type) as GraphQLInputType));
        };

        if (variables instanceof Upload || Object.entries(variables ?? {}).some(isMisplaced)) {
          throw new BadRequest('Files can only be sent for `Upload` arguments', undefined, { http: { status: 400 } });
        }
      },
    };
  },
};
