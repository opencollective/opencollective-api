import chai from 'chai';
import chaiAsPromised from 'chai-as-promised';
import chaiJestSnapshot from 'chai-jest-snapshot';
import chaiSorted from 'chai-sorted';
import { mapValues } from 'lodash';
import { markdownTable } from 'markdown-table';
import Sequelize from 'sequelize';
import sinonChai from 'sinon-chai';

import { checkS3Configured, dangerouslyInitNonProductionBuckets } from '../server/lib/awsS3';
import { getDBConf } from '../server/lib/db';

/** Tests truncate and reset data; they must never run against a dev or shared DB. */
const REQUIRED_TEST_DATABASE_NAME = 'opencollective_test';

function assertPostgresTestDatabase() {
  const { database } = getDBConf('database');
  if (database !== REQUIRED_TEST_DATABASE_NAME) {
    throw new Error(
      `Refusing to run API tests: configured PostgreSQL database is "${database}" but must be "${REQUIRED_TEST_DATABASE_NAME}". ` +
        'Check DATABASE_URL, PG_URL, and PG_DATABASE.',
    );
  }
}

// setting up NODE_ENV to test when running the tests.
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'test';
}

chai.use(chaiAsPromised);
chai.use(chaiJestSnapshot);
chai.use(chaiSorted);
chai.use(sinonChai);

// ts-unused-exports:disable-next-line
export const mochaHooks = {
  beforeAll: async function () {
    assertPostgresTestDatabase();

    chaiJestSnapshot.resetSnapshotRegistry();

    try {
      if (checkS3Configured()) {
        await dangerouslyInitNonProductionBuckets();
      } else {
        console.warn('S3 is not configured, skipping S3 bucket initialization');
      }
    } catch {
      if (process.env.OC_ENV !== 'ci') {
        console.warn(
          'Unable to initialize test S3 buckets. This is expected if you are running the tests locally without touching uploaded files tests. Otherwise, start the local S3 server (see docs/s3.md).',
        );
      }
    }
  },
  beforeEach: function (this: Mocha.Context) {
    chaiJestSnapshot.configureUsingMochaContext(this);
  },
};

// Chai plugins

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- augmenting the chai types
  namespace Chai {
    interface Assertion {
      /** Deep-compares the value with `expected` after sorting all the arrays it contains */
      eqInAnyOrder(expected: unknown, message?: string): void;
      /** Reloads the Sequelize model and checks whether it is soft-deleted. Must be awaited. */
      softDeleted: Promise<void>;
      /** Renders an array of rows as a markdown table and matches it against the snapshot */
      matchTableSnapshot(): void;
    }
    interface Deep {
      eqInAnyOrder(expected: unknown, message?: string): void;
    }
  }
}

/** The (untyped) internals of a chai `Assertion`, available as `this` in custom assertions */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ChaiAssertionContext = { __flags: { object?: unknown; negate?: boolean; message?: string }; _obj: any };

const sortDeep = (item: unknown): unknown => {
  if (Array.isArray(item)) {
    return item.sort();
  } else if (item && typeof item === 'object') {
    return mapValues(item, sortDeep);
  } else {
    return item;
  }
};

chai.util.addMethod(
  chai.Assertion.prototype,
  'eqInAnyOrder',
  function equalInAnyOrder(this: ChaiAssertionContext, b: unknown, m?: string) {
    const a = this.__flags.object;
    const { negate, message } = this.__flags;

    const msg = m || message;

    if (negate) {
      new chai.Assertion(sortDeep(a), msg).to.not.deep.equal(sortDeep(b));
    } else {
      new chai.Assertion(sortDeep(a), msg).to.deep.equal(sortDeep(b));
    }
  },
);

/**
 * Custom chai assertion to ensure that sequelize object is soft deleted
 */
chai.util.addProperty(chai.Assertion.prototype, 'softDeleted', async function (this: ChaiAssertionContext) {
  // Make sure we are working with a sequelize model
  new chai.Assertion(this._obj).to.be.instanceOf(Sequelize.Model, 'softDeleted');

  // Check if `deletedAt` is set after reloading
  const promiseGetEntityDeletedAt = this._obj
    .reload({ paranoid: false })
    .then((updatedEntity: { dataValues: { deletedAt?: unknown } }) => updatedEntity.dataValues.deletedAt);

  if (this.__flags.negate) {
    await new chai.Assertion(promiseGetEntityDeletedAt, 'Entity should not be deleted in DB').to.eventually.not.exist;
  } else {
    await new chai.Assertion(promiseGetEntityDeletedAt, 'Entity should be deleted in DB').to.eventually.exist;
  }
});

chai.util.addMethod(chai.Assertion.prototype, 'matchTableSnapshot', function (this: ChaiAssertionContext) {
  const headers = Object.keys(this._obj[0]);
  const prettyTable = markdownTable([headers, ...this._obj.map(Object.values)]);
  new chai.Assertion(`\n${prettyTable}`).to.matchSnapshot();
});
