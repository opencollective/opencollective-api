import { GraphQLError } from 'graphql';
import { GraphQLJSON, GraphQLJSONObject } from 'graphql-scalars';
import { isPlainObject } from 'lodash';

const isJSON = (value: unknown): boolean =>
  value === null ||
  ['string', 'boolean', 'undefined'].includes(typeof value) ||
  Number.isFinite(value) ||
  ((Array.isArray(value) || isPlainObject(value)) && Object.values(value as object).every(isJSON));

/** Makes the JSON scalars accept plain JSON data only. They are changed in place, so that every argument uses them. */
for (const scalar of [GraphQLJSON, GraphQLJSONObject]) {
  const { parseValue, parseLiteral } = scalar;
  const assertJSON = (value: unknown) => {
    if (!isJSON(value)) {
      throw new GraphQLError(`${scalar.name} can only represent plain JSON data`);
    }
    return value;
  };

  scalar.parseValue = scalar.coerceInputValue = value => assertJSON(parseValue(value));
  scalar.parseLiteral = (node, variables) => assertJSON(parseLiteral(node, variables)); // Can hold variables
}
