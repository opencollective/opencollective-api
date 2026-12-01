/**
 * The text of a GraphQL query, safe to send to Sentry or to the logs.
 *
 * A query can hold secrets in its literal arguments (`setPassword(password: "...")`), which the request redaction does
 * not see. This keeps the shape of the query (fields, aliases, fragments, variables, enums) and blanks the string and
 * number literals. It works on the raw text, so that queries that failed to parse or were rejected before parsing can
 * be reported too.
 */
import { Lexer, Source, TokenKind } from 'graphql';

const REDACTED_LITERALS: Partial<Record<TokenKind, string>> = {
  [TokenKind.STRING]: '""',
  [TokenKind.BLOCK_STRING]: '""',
  [TokenKind.INT]: '0',
  [TokenKind.FLOAT]: '0',
};

/** Longest query text kept by default */
const DEFAULT_MAX_LENGTH = 10_000;

/**
 * Returns `query` with its string and number literals blanked and its comments removed, cut at `maxLength`
 * characters. Stops at the first token that cannot be read (the rest of the text is not returned). Never throws.
 */
export const getQueryForReport = (query: unknown, maxLength = DEFAULT_MAX_LENGTH): string | undefined => {
  if (typeof query !== 'string') {
    return undefined;
  }

  let result = '';
  let previousEnd = 0;
  try {
    const lexer = new Lexer(new Source(query));
    for (let token = lexer.advance(); token.kind !== TokenKind.EOF; token = lexer.advance()) {
      // Keep line breaks and commas between tokens, so the query stays readable. Comments are in the gaps: dropped.
      const gap = query.slice(previousEnd, token.start);
      const separator = !result ? '' : gap.includes('\n') ? '\n' : gap.includes(',') ? ', ' : gap ? ' ' : '';
      const text = REDACTED_LITERALS[token.kind] ?? query.slice(token.start, token.end);
      result += separator + text;
      previousEnd = token.end;
      if (result.length >= maxLength) {
        return `${result.slice(0, maxLength)}…`;
      }
    }
  } catch {
    // Not valid GraphQL from here: what was read so far is safe to return
    return result ? `${result}…` : '';
  }

  return result;
};
