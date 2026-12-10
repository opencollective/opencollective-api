import { GraphQLScalarType } from 'graphql';

import { parseNavigableHttpUrl } from '../../../lib/url-validation';

const GraphQLURL = new GraphQLScalarType({
  name: 'URL',
  description:
    'A field whose value is an HTTP or HTTPS URL as specified in RFC3986: https://www.ietf.org/rfc/rfc3986.txt.',
  parseValue(value: unknown): string {
    return parseNavigableHttpUrl(value as string).toString();
  },
  serialize(value: unknown): string {
    return value as string;
  },
});

export default GraphQLURL;
