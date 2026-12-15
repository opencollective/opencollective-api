import { expect } from 'chai';
import { GraphQLError } from 'graphql';
import { DatabaseError as PgDatabaseError } from 'pg';
import { DatabaseError, ForeignKeyConstraintError, UniqueConstraintError } from 'sequelize';

import { CollectiveType } from '../../../server/constants/collectives';
import { formatGraphQLError } from '../../../server/graphql/format-error';
import { DATABASE_ERROR_PUBLIC_MESSAGE, getUniqueConstraintPublicError } from '../../../server/lib/database-errors';
import models, { sequelize } from '../../../server/models';
import { fakeAccountingCategory, fakeCollective, fakeUser } from '../../test-helpers/fake-data';
import { resetTestDB } from '../../utils';

const toApolloArgs = (originalError: Error) => {
  const error = new GraphQLError(originalError.message, { originalError, path: ['orders'] });
  const formattedError = { ...error.toJSON(), extensions: { code: 'INTERNAL_SERVER_ERROR', stacktrace: ['...'] } };
  return [formattedError, error] as const;
};

describe('server/graphql/format-error', () => {
  before(resetTestDB);

  it('masks errors raised by Postgres through Sequelize', async () => {
    const originalError = await sequelize.query('SELECT * FROM "Orders" WHERE id = 99999999999::integer').catch(e => e);
    expect(originalError).to.be.instanceOf(DatabaseError);

    const result = formatGraphQLError(...toApolloArgs(originalError));
    expect(result.message).to.eq(DATABASE_ERROR_PUBLIC_MESSAGE);
    expect(result.path).to.deep.eq(['orders']);
    expect(result.extensions).to.deep.eq({ code: 'INTERNAL_SERVER_ERROR' });
    expect(JSON.stringify(result)).to.not.include('out of range');
  });

  it('masks Sequelize database error subclasses and raw pg errors', () => {
    const fkError = new ForeignKeyConstraintError({
      message: 'violates foreign key constraint "Orders_CollectiveId_fkey"',
    });
    const pgError = new PgDatabaseError('relation "Secrets" does not exist', 0, 'error');
    for (const error of [fkError, pgError, new Error('Wrapped', { cause: pgError })]) {
      expect(formatGraphQLError(...toApolloArgs(error)).message).to.eq(DATABASE_ERROR_PUBLIC_MESSAGE);
    }
  });

  it('masks unique violations that carry the raw Postgres message', async () => {
    // A unique violation without a `Key (...)=(...)` detail makes Sequelize fall back to the driver message
    const originalError = await sequelize
      .query(
        `DO $$ BEGIN RAISE unique_violation USING MESSAGE = 'duplicate key value violates unique constraint "Users_email_key"'; END $$`,
      )
      .catch(e => e);
    expect(originalError).to.be.instanceOf(UniqueConstraintError);
    expect(originalError.message).to.include('Users_email_key');

    const result = formatGraphQLError(...toApolloArgs(originalError));
    expect(result.message).to.eq(DATABASE_ERROR_PUBLIC_MESSAGE);
    expect(JSON.stringify(result)).to.not.include('Users_email_key');
  });

  it('does not mask other errors', () => {
    const forbidden = new GraphQLError('Nope', { extensions: { code: 'Forbidden' } });
    expect(formatGraphQLError(forbidden.toJSON(), forbidden)).to.deep.eq(forbidden.toJSON());
    expect(formatGraphQLError(...toApolloArgs(new Error('Something specific'))).message).to.eq('Something specific');
    // Validation errors are user-facing
    const uniqueError = new UniqueConstraintError({ message: 'Slug already taken' });
    expect(formatGraphQLError(...toApolloArgs(uniqueError)).message).to.eq('Slug already taken');
  });

  describe('unique constraint violations', () => {
    it('explains that the URL of an account is taken', async () => {
      const existingAccount = await fakeCollective();
      const originalError = await models.Collective.create({
        name: 'Duplicate',
        slug: existingAccount.slug,
        type: CollectiveType.ORGANIZATION,
      }).catch(e => e);
      expect(originalError).to.be.instanceOf(UniqueConstraintError);
      expect(originalError.message).to.eq('Validation error');

      const result = formatGraphQLError(...toApolloArgs(originalError));
      expect(result.message).to.eq('An account with this URL already exists. Please choose another one.');
      expect(result.path).to.deep.eq(['orders']);
      expect(result.extensions).to.deep.eq({ code: 'SLUG_USED' });
      // Expected, so reported to Sentry as a warning
      expect(getUniqueConstraintPublicError(originalError)?.isExpected).to.be.true;
    });

    it('explains that the email of a user is taken', async () => {
      const existingUser = await fakeUser();
      const otherUser = await fakeUser();
      const originalError = await otherUser.update({ email: existingUser.email }).catch(e => e);
      expect(originalError).to.be.instanceOf(UniqueConstraintError);

      const result = formatGraphQLError(...toApolloArgs(originalError));
      expect(result.message).to.eq('An account with this email already exists.');
      expect(result.extensions).to.deep.eq({ code: 'EMAIL_ALREADY_EXISTS' });
      expect(JSON.stringify(result)).to.not.include(existingUser.email);
    });

    it('uses a generic message for other constraints, without schema details or values', async () => {
      const category = await fakeAccountingCategory({ code: 'UNIQUE-CODE-123' });
      const originalError = await fakeAccountingCategory({
        CollectiveId: category.CollectiveId,
        code: category.code,
      }).catch(e => e);
      expect(originalError).to.be.instanceOf(UniqueConstraintError);

      const result = formatGraphQLError(...toApolloArgs(originalError));
      expect(result.message).to.eq('This item already exists.');
      expect(result.extensions).to.deep.eq({ code: 'ValidationFailed' });
      expect(JSON.stringify(result)).to.not.include('UNIQUE-CODE-123');
      expect(JSON.stringify(result)).to.not.include('CollectiveId');
      // Not expected: may come from a race or a bug, so reported to Sentry as an error
      expect(getUniqueConstraintPublicError(originalError)?.isExpected).to.be.false;
    });

    it('does not match a known constraint from an expression index', () => {
      const originalError = new UniqueConstraintError({
        message: 'Validation error', // As set by Sequelize for Postgres unique violations
        fields: { 'lower((slug)::text)': 'taken' },
        parent: Object.assign(new Error('duplicate key'), { table: 'Collectives', sql: '' }),
      } as ConstructorParameters<typeof UniqueConstraintError>[0]);
      const result = formatGraphQLError(...toApolloArgs(originalError));
      expect(result.message).to.eq('This item already exists.');
      expect(getUniqueConstraintPublicError(originalError)?.isExpected).to.be.false;
    });

    it('falls back to a generic message when the fields are unknown', () => {
      const result = formatGraphQLError(...toApolloArgs(new UniqueConstraintError({})));
      expect(result.message).to.eq('This item already exists.');
      expect(result.extensions).to.deep.eq({ code: 'ValidationFailed' });
    });
  });
});
