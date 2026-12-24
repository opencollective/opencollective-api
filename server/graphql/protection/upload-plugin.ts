import type { ApolloServerPlugin } from '@apollo/server';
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

  const fields = !Array.isArray(value) && isInputObjectType(namedType) ? namedType.getFields() : null;
  return Object.entries(value as object).some(([key, item]) =>
    hasMisplacedUpload(item, fields ? fields[key]?.type : type),
  );
};

/** Only accepts files where the operation expects an `Upload` */
export const uploadPlugin: ApolloServerPlugin<Express.Request> = {
  async requestDidStart() {
    return {
      async didResolveOperation({ request: { variables }, operation, schema }) {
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
