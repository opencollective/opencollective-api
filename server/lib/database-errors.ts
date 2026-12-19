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

/** The email message is shared with the explicit checks that run before writing (see `createUser`) */
export const EMAIL_ALREADY_EXISTS_MESSAGE = 'An account with this email already exists.';
const SLUG_USED_MESSAGE = 'An account with this URL already exists. Please choose another one.';

/** Messages for the unique constraints users commonly hit, by table and column */
const UNIQUE_CONSTRAINT_ERRORS: Record<string, Record<string, { message: string; code: string }>> = {
  Collectives: { slug: { message: SLUG_USED_MESSAGE, code: 'SLUG_USED' } },
  Users: { email: { message: EMAIL_ALREADY_EXISTS_MESSAGE, code: 'EMAIL_ALREADY_EXISTS' } },
};

/** A plain column name, as Postgres reports it in the key of a unique violation (quoted when not lowercase) */
const PLAIN_COLUMN_REGEX = /^"?([A-Za-z_][A-Za-z0-9_]*)"?$/;

type UniqueConstraintPublicError = {
  message: string;
  code: string;
  /**
   * True for the constraints users are expected to hit (see `UNIQUE_CONSTRAINT_ERRORS`), reported to Sentry as
   * warnings. Other unique violations usually come from a race or a bug on our side, and are reported as errors.
   */
  isExpected: boolean;
};

/**
 * Sequelize reports unique violations as a `UniqueConstraintError` with a generic "Validation error" message,
 * the details being in `fields` / `errors`. This returns the message and code of a validation error that the user
 * can act on, without leaking the conflicting value. Only the constraints listed in `UNIQUE_CONSTRAINT_ERRORS` get
 * a specific message, others get a generic one so that no schema detail is exposed. Returns null for any other error,
 * including unique violations that already have a specific message.
 */
export const getUniqueConstraintPublicError = (error: unknown): UniqueConstraintPublicError | null => {
  const uniqueError = findInErrorChain(
    error,
    (current): current is UniqueConstraintError =>
      current instanceof UniqueConstraintError &&
      current.message?.toLowerCase() === SEQUELIZE_DEFAULT_UNIQUE_CONSTRAINT_MESSAGE,
  );
  if (!uniqueError) {
    return null;
  }

  // Expression indexes (e.g. `lower(email)`, `data#>>'{...}'`) are not plain columns: they never match a known error
  const fieldKeys = uniqueError.fields
    ? Array.isArray(uniqueError.fields)
      ? uniqueError.fields
      : Object.keys(uniqueError.fields)
    : uniqueError.errors.map(item => item.path).filter(Boolean);
  const columns = fieldKeys.map(key => String(key).trim().match(PLAIN_COLUMN_REGEX)?.[1]);
  const table = (uniqueError.parent as { table?: string } | undefined)?.table;
  const knownError =
    columns.length === 1 && columns[0] && table ? UNIQUE_CONSTRAINT_ERRORS[table]?.[columns[0]] : undefined;
  if (knownError) {
    return { ...knownError, isExpected: true };
  } else {
    return { message: 'This item already exists.', code: 'ValidationFailed', isExpected: false };
  }
};
