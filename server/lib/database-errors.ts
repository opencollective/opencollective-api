import { lowerCase } from 'lodash';
import { DatabaseError as PgDatabaseError } from 'pg';
import { ConnectionError, DatabaseError, UniqueConstraintError } from 'sequelize';

/**
 * Message returned to clients in place of a database error. The original error (Postgres message,
 * SQL, parameters...) is logged and reported to Sentry, but must not be sent to the client.
 */
export const DATABASE_ERROR_PUBLIC_MESSAGE =
  'An unexpected error happened while processing your request. Please try again later.';

const MAX_CAUSE_DEPTH = 5;

/**
 * Returns true if the error (or one of the errors it wraps) was raised by Postgres or the database
 * driver: Sequelize `DatabaseError` (also covers Kysely, which runs through Sequelize) and its subclasses,
 * Sequelize `ConnectionError`, or a raw `pg` error.
 *
 * Sequelize `ValidationError`s are not considered database errors, as their messages are meant to be user-facing.
 * The exception is a `UniqueConstraintError` that carries the raw driver message (see below).
 */
/**
 * Walks the error and the errors it wraps, returning the first one that matches the predicate.
 */
const findInErrorChain = <T>(error: unknown, predicate: (error: unknown) => error is T): T | null => {
  let current = error;
  for (let depth = 0; current && depth < MAX_CAUSE_DEPTH; depth++) {
    if (predicate(current)) {
      return current;
    }

    // GraphQL wraps resolver errors in `originalError`, native errors use `cause`
    current = (current as { originalError?: unknown; cause?: unknown }).originalError ?? (current as Error).cause;
  }

  return null;
};

/**
 * Returns true if the error (or one of the errors it wraps) was raised by Postgres or the database
 * driver: Sequelize `DatabaseError` (also covers Kysely, which runs through Sequelize) and its subclasses,
 * Sequelize `ConnectionError`, or a raw `pg` error.
 *
 * Sequelize `ValidationError`s are not considered database errors, as their messages are meant to be user-facing.
 * The exception is a `UniqueConstraintError` that carries the raw driver message (see below).
 */
export const isDatabaseError = (error: unknown): boolean => {
  return Boolean(
    findInErrorChain(
      error,
      (current): current is Error =>
        current instanceof DatabaseError ||
        current instanceof ConnectionError ||
        current instanceof PgDatabaseError ||
        // For unique violations whose `detail` can't be parsed, Sequelize reuses the raw Postgres message
        // (which includes the constraint name) instead of a user-facing one.
        (current instanceof UniqueConstraintError && current.message === current.parent?.message),
    ),
  );
};

/** The message Sequelize gives to unique violations when none is provided ("Validation error" for Postgres) */
const SEQUELIZE_DEFAULT_UNIQUE_CONSTRAINT_MESSAGE = 'validation error';

/** Messages for the unique constraints users commonly hit, by table and column */
const UNIQUE_CONSTRAINT_ERRORS: Record<string, Record<string, { message: string; code: string }>> = {
  Collectives: {
    slug: {
      message: 'An account with this URL already exists. Please choose another one.',
      code: 'SLUG_USED',
    },
  },
  Users: {
    email: {
      message: 'An account with this email already exists. Please sign in instead.',
      code: 'EMAIL_ALREADY_EXISTS',
    },
  },
};

const SQL_KEYWORDS_IN_INDEX_EXPRESSIONS = new Set(['lower', 'upper', 'trim', 'coalesce', 'text', 'varchar']);

/**
 * Postgres reports the key of an expression index as written in the index, e.g. `lower((email)::text)`.
 * Returns the column names it references.
 */
const getColumnsFromIndexKey = (key: string): string[] =>
  (key.match(/[A-Za-z_][A-Za-z0-9_]*/g) || []).filter(word => !SQL_KEYWORDS_IN_INDEX_EXPRESSIONS.has(word));

/**
 * Sequelize reports unique violations as a `UniqueConstraintError` with a generic "Validation error" message,
 * the details being in `fields` / `errors`. This returns the message and code of a validation error that tells the user
 * which field clashed, without leaking the conflicting value. Returns null for any other error, including unique
 * violations that already have a specific message.
 */
export const getUniqueConstraintPublicError = (error: unknown): { message: string; code: string } | null => {
  const uniqueError = findInErrorChain(
    error,
    (current): current is UniqueConstraintError =>
      current instanceof UniqueConstraintError &&
      current.message?.toLowerCase() === SEQUELIZE_DEFAULT_UNIQUE_CONSTRAINT_MESSAGE,
  );
  if (!uniqueError) {
    return null;
  }

  const fieldKeys = uniqueError.fields
    ? Array.isArray(uniqueError.fields)
      ? uniqueError.fields
      : Object.keys(uniqueError.fields)
    : uniqueError.errors.map(item => item.path).filter(Boolean);
  const columns = [...new Set(fieldKeys.flatMap(key => getColumnsFromIndexKey(String(key))))];
  const table = (uniqueError.parent as { table?: string } | undefined)?.table;
  const knownError = columns.length === 1 && table ? UNIQUE_CONSTRAINT_ERRORS[table]?.[columns[0]] : undefined;
  if (knownError) {
    return knownError;
  } else if (columns.length) {
    const fieldNames = columns.map(column => lowerCase(column));
    const fieldsLabel =
      fieldNames.length === 1 ? fieldNames[0] : `${fieldNames.slice(0, -1).join(', ')} and ${fieldNames.at(-1)}`;
    return { message: `An item with the same ${fieldsLabel} already exists.`, code: 'ValidationFailed' };
  } else {
    return { message: 'This item already exists.', code: 'ValidationFailed' };
  }
};
