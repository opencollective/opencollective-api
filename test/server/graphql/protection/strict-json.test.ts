import { expect } from 'chai';
import { graphql, type GraphQLInputType, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import GraphQLUpload from 'graphql-upload/GraphQLUpload.mjs';
import Upload from 'graphql-upload/Upload.mjs';
import { describe, it } from 'mocha';

import schemaV1 from '../../../../server/graphql/v1/schema';
import schemaV2 from '../../../../server/graphql/v2/schema';

describe('server/graphql/protection/strict-json', () => {
  for (const [version, original] of Object.entries({ v1: schemaV1, v2: schemaV2 })) {
    for (const type of ['JSON', 'JSONObject'].filter(name => original.getType(name))) {
      describe(`${type} in ${version}`, () => {
        // Returns the argument, with the scalar of the API's schema
        const schema = new GraphQLSchema({
          types: [GraphQLUpload],
          query: new GraphQLObjectType({
            name: 'Query',
            fields: {
              json: {
                type: GraphQLString,
                args: { value: { type: original.getType(type) as GraphQLInputType } },
                resolve: (_, args) => JSON.stringify(args.value),
              },
            },
          }),
        });

        const viaVariable = (value: unknown) =>
          graphql({
            schema,
            source: `query ($value: ${type}) { json(value: $value) }`,
            variableValues: { value },
          });

        it('accepts JSON data', async () => {
          const value = { a: [1, 'two', null, { b: true }], length: 2, c: { d: [] } };
          const result = await viaVariable(value);
          expect(result.errors).to.not.exist;
          expect(result.data!.json).to.equal(JSON.stringify(value));
        });

        it('accepts literals with variables', async () => {
          const result = await graphql({
            schema,
            source: `query ($x: Boolean, $y: ${type}) { json(value: { x: $x, y: [$y], z: 1.5 }) }`,
            variableValues: { x: true, y: { a: null } },
          });
          expect(result.errors).to.not.exist;
          expect(result.data!.json).to.equal('{"x":true,"y":[{"a":null}],"z":1.5}');
        });

        it('refuses anything else, at any depth', async () => {
          const upload = new Upload();
          upload.promise.catch(() => {});
          const arrayWithProperty = Object.assign([1], { upload });
          for (const value of [upload, Infinity, NaN, () => 1, Promise.resolve(1), new Date(), arrayWithProperty]) {
            for (const variable of [value, { a: value }, { a: [{ b: value }] }]) {
              const result = await viaVariable(variable);
              expect(result.errors).to.have.length(1);
              expect(result.errors?.[0].message).to.match(/can only represent plain JSON data|non-object value/);
            }
          }
        });

        it('refuses a file brought by a variable in a literal', async () => {
          const result = await graphql({
            schema,
            source: `query ($file: Upload) { json(value: { a: [$file] }) }`,
            variableValues: { file: new Upload() },
          });
          expect(result.errors).to.have.length(1);
          expect(result.data?.json ?? null).to.be.null;
        });
      });
    }
  }
});
