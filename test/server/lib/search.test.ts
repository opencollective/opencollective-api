import { expect } from 'chai';
import config from 'config';
import { sql } from 'kysely';
import { times } from 'lodash';
import { QueryTypes } from 'sequelize';

import { CollectiveType } from '../../../server/graphql/v1/CollectiveInterface';
import type { AmountRangeInputType } from '../../../server/graphql/v2/input/AmountRangeInput';
import { getKysely } from '../../../server/lib/kysely';
import { EntityShortIdPrefix } from '../../../server/lib/permalink/entity-map';
import {
  buildKyselySearchConditions,
  buildSearchCollectivesQuery,
  buildSearchConditions,
  canonicalizeIntegerSearchText,
  getColletiveTagFrequencies,
  getExpenseTagFrequencies,
  getSearchTermSQLConditions,
  isPostgresInteger,
  MAX_SEARCH_TERM_LENGTH,
  parseSearchTerm,
  sanitizeSearchTermForILike,
  searchCollectivesByEmail,
  searchCollectivesInDB,
} from '../../../server/lib/sql-search';
import { getOrCreateHostPlatformTipsAccount } from '../../../server/lib/transactions';
import models, { Collective, Op, sequelize, User } from '../../../server/models';
import { newUser } from '../../stores';
import {
  fakeCollective,
  fakeExpense,
  fakeHost,
  fakePlatformSubscription,
  fakeProject,
  fakeTransaction,
  fakeUser,
  randStr,
} from '../../test-helpers/fake-data';
import { createPrivateAccountFixture } from '../../test-helpers/private-account-fixture';
import { makeRequest, resetTestDB } from '../../utils';

describe('server/lib/search', () => {
  const publicReq = makeRequest();

  before(async () => {
    await resetTestDB();
  });

  describe('Search in DB', () => {
    it('By slug', async () => {
      const { userCollective } = await newUser();
      const [results] = await searchCollectivesInDB(publicReq, userCollective.slug);
      expect(results.find(collective => collective.id === userCollective.id)).to.exist;
    });

    it('By slug (prefixed with an @)', async () => {
      const { userCollective } = await newUser();
      const [results] = await searchCollectivesInDB(publicReq, `@${userCollective.slug}`);
      expect(results.find(collective => collective.id === userCollective.id)).to.exist;
    });

    describe('Ranking', () => {
      it('ranks an exact slug match first, then exact name matches, then partial matches', async () => {
        const term = `rankterm${randStr()}`.toLowerCase();
        // Created first so that the `id DESC` tiebreaker would otherwise rank it last
        const exactSlug = await fakeCollective({ name: term, slug: term });
        const exactNames = [];
        for (const suffix of ['-app', '1', '-org']) {
          exactNames.push(await fakeCollective({ name: term, slug: `${term}${suffix}` }));
        }
        const partial = await fakeCollective({ name: `${term} Player`, slug: `${term}-player` });

        const [results] = await searchCollectivesInDB(publicReq, term);
        expect(results.map(c => c.id)).to.deep.eq([exactSlug.id, ...exactNames.map(c => c.id).reverse(), partial.id]);
      });

      it('ranks single-word searches like the per-row concat() tsquery it replaces', async () => {
        const prefix = `tsq${randStr()}`.toLowerCase();
        await fakeCollective({ name: prefix, slug: prefix });
        await fakeCollective({ name: `${prefix}abc Club`, slug: `${prefix}-club` });
        await fakeCollective({ name: 'Other', description: `About ${prefix}xyz and a ${prefix}`, tags: [prefix] });
        await fakeCollective({
          name: 'A Stopword Team',
          longDescription: `<p>${prefix}long ${prefix}long a story</p>`,
        });
        await fakeCollective({ name: 'Unrelated', description: 'Nothing to see here' });

        // Prefixes of a fixture word, a full word, a stop word (empty ranking tsquery) and a term without matches
        for (const term of [prefix.slice(0, 5), prefix, `${prefix}long`, 'a', 's', `${prefix}nomatch`]) {
          const { pageSql, replacements } = await buildSearchCollectivesQuery(publicReq, term, 0, 100);
          const legacyPageSql = pageSql.replaceAll(`(:sanitizedTerm::text || ':*')`, `concat(:sanitizedTerm, ':*')`);
          expect(legacyPageSql).to.not.eq(pageSql);
          const run = async (query: string) => {
            const rows = await sequelize.query<{ id: number; __sort__: number }>(query, {
              type: QueryTypes.SELECT,
              replacements,
            });
            return rows.map(row => [row.id, row.__sort__]);
          };
          const results = await run(pageSql);
          expect(results, term).to.deep.eq(await run(legacyPageSql));
          if (term !== `${prefix}nomatch`) {
            expect(results, term).to.not.be.empty;
          }
        }
      });
    });

    describe('By name', () => {
      it('matches with the exact search term', async () => {
        const name = 'AVeryUniqueName ThatNoOneElseHas';
        const { userCollective } = await newUser(name);
        const [results] = await searchCollectivesInDB(publicReq, name);
        expect(results.find(collective => collective.id === userCollective.id)).to.exist;
      });

      it('matches when spaces are included in search term and not in name', async () => {
        const name = 'SomethingNew';
        const { userCollective } = await newUser(name);
        const [results] = await searchCollectivesInDB(publicReq, 'Something New');
        expect(results.find(collective => collective.id === userCollective.id)).to.exist;
      });

      it('does not match when spaces are not included in search term and are in name', async () => {
        const name = 'Something New';
        const { userCollective } = await newUser(name);
        const [results] = await searchCollectivesInDB(publicReq, 'SomethingNew');
        expect(results.find(collective => collective.id === userCollective.id)).to.not.exist;
      });
    });

    describe('By tag', () => {
      it('works with the basics', async () => {
        const tags = ['open source', 'stuff', 'potatoes'];
        const collective = await fakeCollective({ tags });
        const [results] = await searchCollectivesInDB(publicReq, 'potatoes');
        expect(results.find(c => c.id === collective.id)).to.exist;
      });

      it('does not break with special characters', async () => {
        await fakeCollective({ tags: ['something with "double" quotes'] });
        await fakeCollective({ tags: ["something with 'simple' quotes"] });

        const [results1] = await searchCollectivesInDB(publicReq, '"double');
        expect(results1).to.have.length(1);
        expect(results1[0].tags).to.include('something with "double" quotes');

        const [results2] = await searchCollectivesInDB(publicReq, "'simple");
        expect(results2).to.have.length(1);
        expect(results2[0].tags).to.include("something with 'simple' quotes");
      });
    });

    it("Doesn't return items with the wrong type", async () => {
      const typeFilter = [CollectiveType['ORGANIZATION']];
      const { userCollective } = await newUser();
      const [results, count] = await searchCollectivesInDB(publicReq, userCollective.slug, 0, 10000, {
        types: typeFilter,
      });
      expect(results.length).to.eq(0);
      expect(count).to.eq(0);
    });

    it('Does not break if submitting strange input', async () => {
      const description = 'Wow thats&&}{\'" !%|wow AVeryUniqueDescriptionZZZzzz I swear!!!';
      const tags = ['\'"{}[]!&|dsa🔥️das'];
      const collective = await fakeCollective({ description, tags });
      const [results] = await searchCollectivesInDB(publicReq, '!%|wow🔥️🔥️ AVeryUniqueDescriptionZZZzzz!! &&}{\'"');
      expect(results.find(c => c.id === collective.id)).to.exist;
    });

    it('escapes ILIKE special characters (\\, %, _) to avoid "LIKE pattern must not end with escape character"', async () => {
      const [results] = await searchCollectivesInDB(publicReq, 'le 47 \\');
      expect(results).to.be.an('array');
      // No error should be thrown; the search completes successfully
    });

    it('does not throw "tsquery stack too small" for very long search terms', async () => {
      // Reproduces OC-API-7NC: a user pasted a lengthy Chinese academic text as a search term.
      // websearch_to_tsquery exceeds its internal stack when given too many tokens.
      const longTerm =
        '漢學研究第 33 卷第 3 期 「真本」一詞，乃「手稿」、「原本」之意，不能望文生義，更絕非真假之謂。 ' +
        '《漢書》「真本」出現於蕭琛宣城太守任上，他在天監元年（502）擔任此職， ' +
        '「俄遷員外散騎常侍。三年，除太子中庶子、散騎常侍」。因此，蕭琛獲得這 ' +
        '份文獻的時間，應該在天監元年或二年（503），即梁朝剛建立時。 ' +
        '在南北長期分裂下，南北雙方在政治、軍事、社會、經濟、學術等層面，' +
        '都出現各自發展的情況。經過日積月累，南北學術上的差距和特色益形明顯。';

      // Must resolve without error (previously caused "tsquery stack too small")
      const [results] = await searchCollectivesInDB(publicReq, longTerm);
      expect(results).to.be.an('array');
    });

    it(`truncates search terms longer than ${MAX_SEARCH_TERM_LENGTH} characters before querying`, async () => {
      // Use a single-token term so search stays on the prefix-match path after truncation.
      // Multi-word terms use websearch_to_tsquery (AND across tokens), which would not match
      // a name that only contains the leading portion of the query.
      const uniquePrefix = randStr('searchtrunc-');
      const searchableName = uniquePrefix + 'x'.repeat(MAX_SEARCH_TERM_LENGTH - uniquePrefix.length);
      expect(searchableName.length).to.eq(MAX_SEARCH_TERM_LENGTH);

      const collective = await fakeCollective({ name: searchableName });
      const longTerm = searchableName + 'y'.repeat(500);
      expect(longTerm.length).to.be.greaterThan(MAX_SEARCH_TERM_LENGTH);

      const [results] = await searchCollectivesInDB(publicReq, longTerm);
      expect(results.find(c => c.id === collective.id)).to.exist;
    });

    describe('Works with punctuation', async () => {
      it('with an apostrophe', async () => {
        const name = "The Watchers' defense Collective";
        const collective = await fakeCollective({ name });
        const [results] = await searchCollectivesInDB(publicReq, "Watcher's defense");
        expect(results.find(res => res.id === collective.id)).to.exist;
      });

      it('with a comma', async () => {
        const name = 'Ethics, Public Policy, and Technological Change Course';
        const collective = await fakeCollective({ name });
        const [results] = await searchCollectivesInDB(
          publicReq,
          'Ethics, Public Policy, and Technological Change Course',
        );
        expect(results.length).to.eq(1);
        expect(results.find(res => res.id === collective.id)).to.exist;
      });
    });

    it('supports OR operator', async () => {
      const accounts = await Promise.all(times(3, () => fakeCollective({ name: randStr() })));
      const accountNames = accounts.map(c => c.name);
      const [results] = await searchCollectivesInDB(publicReq, accountNames.join(' OR '));
      expect(results.length).to.eq(3);
      expect(results.map(c => c.name)).to.deep.eqInAnyOrder(accountNames);
    });

    it('supports quotes for exact search', async () => {
      const accountWithExactMatch = await fakeCollective({ description: 'The description must match exactly' });
      await fakeCollective({ description: 'Exactly must the description match' }); // Should not match
      const [results] = await searchCollectivesInDB(publicReq, '"The description must match exactly"');
      expect(results.length).to.eq(1);
      expect(results[0].id).to.eq(accountWithExactMatch.id);
    });

    it('supports empty search', async () => {
      const [results] = await searchCollectivesInDB(publicReq, '');
      expect(results.length).to.be.above(1);

      const [results2] = await searchCollectivesInDB(publicReq, '   ');
      expect(results2.length).to.be.above(1);
    });

    it('empty quotes', async () => {
      // act as empty search
      const [results] = await searchCollectivesInDB(publicReq, '""');
      expect(results.length).to.be.above(1);

      // we have no account with multiple spaces in their searchable content
      const [results2] = await searchCollectivesInDB(publicReq, '"  "');
      expect(results2.length).to.eq(0);
    });

    describe('ignores diacritics', () => {
      let accountWithDiacritics: Collective;

      before(async () => {
        accountWithDiacritics = await fakeCollective({ name: 'Árvíztűrő tükörfúrógép' });
      });

      it('when searching for a phrase with diacritics in the search input', async () => {
        const [results2] = await searchCollectivesInDB(publicReq, 'árvíztűrő tükörfúrógép');
        expect(results2.length).to.eq(1);
        expect(results2[0].id).to.eq(accountWithDiacritics.id);
      });

      it('when searching with a country filter give correct results', async () => {
        const collectiveName = 'JHipster Canada';
        const collective = await fakeCollective({ name: collectiveName, countryISO: 'CA' });
        const [results] = await searchCollectivesInDB(publicReq, 'JHipster', undefined, undefined, {
          countries: ['CA'],
        });
        expect(results.length).to.eq(1);
        expect(results.find(res => res.id === collective.id)).to.exist;
      });

      it('return child collectives whose parents country match the given country filter', async () => {
        const collectiveName = 'JHipster';
        const childCollective = 'JHipsterLite Project';
        const collective = await fakeCollective({ name: collectiveName, countryISO: 'LK' });
        const project = await fakeCollective({ name: childCollective, ParentCollectiveId: collective.id });
        const [results] = await searchCollectivesInDB(publicReq, '', undefined, undefined, { countries: ['LK'] });
        expect(results.length).to.eq(2);
        expect(results.find(res => res.id === collective.id)).to.exist;
        expect(results.find(res => res.id === project.id)).to.exist;
      });

      // TODO: We want the 3 cases below to be supported, but it probably requires removing the diacritics when building Collectives.searchTsVector

      // it('when searching for a phrase without diacritics in the search input', async () => {
      //   const [results2] = await searchCollectivesInDB(publicReq, 'arvizturo tukorfurogep');
      //   expect(results2.length).to.eq(1);
      //   expect(results2[0].id).to.eq(accountWithDiacritics.id);
      // });

      // it('when searching for a single word without diacritics in the search input', async () => {
      //   const [results] = await searchCollectivesInDB(publicReq, 'arvizturo');
      //   expect(results.length).to.eq(1);
      //   expect(results[0].id).to.eq(accountWithDiacritics.id);
      // });

      // it('when searching for a single word with diacritics in the search input', async () => {
      //   const [results] = await searchCollectivesInDB(publicReq, 'árvíztűrő');
      //   expect(results.length).to.eq(1);
      //   expect(results[0].id).to.eq(accountWithDiacritics.id);
      // });
    });

    describe('Filters', () => {
      // A unique tag isolates the accounts created by each test from the rest of the DB
      const searchWithTag = async (tag: string, options = {}) => {
        const [results] = await searchCollectivesInDB(publicReq, '', 0, 100, { tags: [tag], ...options });
        return results.map(c => c.id);
      };

      it('filters on several countries', async () => {
        const tag = randStr('countries-');
        const us = await fakeCollective({ countryISO: 'US', tags: [tag] });
        const fr = await fakeCollective({ countryISO: 'FR', tags: [tag] });
        const de = await fakeCollective({ countryISO: 'DE', tags: [tag] });
        expect(await searchWithTag(tag, { countries: ['US'] })).to.deep.eq([us.id]);
        const results = await searchWithTag(tag, { countries: ['US', 'FR'] });
        expect(results).to.have.members([us.id, fr.id]);
        expect(results).to.not.include(de.id);
      });

      it('filters on isPlatformSubscriber', async () => {
        const tag = randStr('subscriber-');
        const subscriber = await fakeCollective({ tags: [tag] });
        const notSubscriber = await fakeCollective({ tags: [tag] });
        await fakePlatformSubscription({ CollectiveId: subscriber.id });
        expect(await searchWithTag(tag, { isPlatformSubscriber: true })).to.deep.eq([subscriber.id]);
        expect(await searchWithTag(tag, { isPlatformSubscriber: false })).to.deep.eq([notSubscriber.id]);
      });

      it('treats a missing isVerified / isFirstPartyHost flag as false', async () => {
        const tag = randStr('verified-');
        const noKey = await fakeCollective({ tags: [tag], data: {} });
        const explicitFalse = await fakeCollective({
          tags: [tag],
          data: { isVerified: false, isFirstPartyHost: false },
        });
        const flagged = await fakeCollective({ tags: [tag], data: { isVerified: true, isFirstPartyHost: true } });
        for (const filter of ['isVerified', 'isFirstPartyHost']) {
          expect(await searchWithTag(tag, { [filter]: false })).to.have.members([noKey.id, explicitFalse.id]);
          expect(await searchWithTag(tag, { [filter]: true })).to.deep.eq([flagged.id]);
        }
      });
    });

    describe('Non-ASCII single-word terms', () => {
      it('searches on the term', async () => {
        const japanese = await fakeCollective({ name: '日本語 コミュニティ' });
        const russian = await fakeCollective({ name: 'Привет Community' });
        const [japaneseResults] = await searchCollectivesInDB(publicReq, '日本語');
        expect(japaneseResults.map(c => c.id)).to.deep.eq([japanese.id]);
        const [russianResults] = await searchCollectivesInDB(publicReq, 'Привет');
        expect(russianResults.map(c => c.id)).to.deep.eq([russian.id]);
      });

      it('keeps the letters in the tsquery term', () => {
        expect(getSearchTermSQLConditions('Привет', 'c').sanitizedTerm).to.eq('Привет');
        expect(getSearchTermSQLConditions('crème', 'c').sanitizedTerm).to.eq('creme');
        expect(getSearchTermSQLConditions("foo'&|!():*<>bar", 'c').sanitizedTerm).to.eq('foobar');
      });
    });

    describe('By email', async () => {
      it('returns exact match', async () => {
        const user = await fakeUser();
        const searchedUser = await fakeUser();
        const [collectives] = await searchCollectivesByEmail(searchedUser.email, user);
        expect(collectives[0].id).to.equal(searchedUser.CollectiveId);
      });

      it('is rate limited', async () => {
        const user = await fakeUser();
        const searchedUser = await fakeUser();
        for (let i = 0; i < config.limits.search.email.perHourPerUser; i++) {
          await searchCollectivesByEmail(searchedUser.email, user);
        }

        const searchPromise = searchCollectivesByEmail(searchedUser.email, user);
        await expect(searchPromise).to.be.eventually.rejectedWith('Rate limit exceeded');
      });
    });

    describe('Consolidated balance across currencies', () => {
      let tag: string, usdCollective: Collective, jpyCollective: Collective;

      before(async () => {
        // 1 USD = 150 JPY: ¥100,000 is about $667. 1 USD = 10 NOK: 1 NOK cent is 0.1 USD cent
        await models.UsdExchangeRate.record({ USD: 1, JPY: 150, NOK: 10 });
        tag = `balance-${randStr()}`;
        const usdHost = await fakeHost({ currency: 'USD' });
        const jpyHost = await fakeHost({ currency: 'JPY' });
        usdCollective = await fakeCollective({ HostCollectiveId: usdHost.id, currency: 'USD', tags: [tag] });
        jpyCollective = await fakeCollective({ HostCollectiveId: jpyHost.id, currency: 'JPY', tags: [tag] });
        for (const [collective, host, currency, amount] of [
          [usdCollective, usdHost, 'USD', 5000e2],
          [jpyCollective, jpyHost, 'JPY', 100000e2],
        ] as [Collective, Collective, 'USD' | 'JPY', number][]) {
          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: collective.id,
            HostCollectiveId: host.id,
            amount,
            netAmountInHostCurrency: amount,
            currency,
            hostCurrency: currency,
          });
        }
        // Balances are read from "CurrentCollectiveBalance", which starts from these checkpoints
        await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
        await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');
      });

      it('sorts by balance converted to USD', async () => {
        const [results] = await searchCollectivesInDB(publicReq, '', 0, 10, {
          tags: [tag],
          orderBy: { field: 'BALANCE', direction: 'DESC' },
        });
        expect(results.map(c => c.id)).to.deep.eq([usdCollective.id, jpyCollective.id]);
      });

      it('filters by balance, converting the bound from its currency', async () => {
        const search = async (consolidatedBalance: AmountRangeInputType) => {
          const [results] = await searchCollectivesInDB(publicReq, '', 0, 10, { tags: [tag], consolidatedBalance });
          return results.map(c => c.id).sort();
        };
        // $1,000: only the USD collective, the yen balance is worth less
        expect(await search({ gte: { valueInCents: 1000e2, currency: 'USD' } })).to.deep.eq([usdCollective.id]);
        // ¥50,000 (about $333): both
        expect(await search({ gte: { valueInCents: 50000e2, currency: 'JPY' } })).to.deep.eq(
          [usdCollective.id, jpyCollective.id].sort(),
        );
        // Up to $1,000: only the yen balance
        expect(await search({ lte: { valueInCents: 1000e2, currency: 'USD' } })).to.deep.eq([jpyCollective.id]);
      });

      it('matches an inclusive bound equal to a sum of converted balances', async () => {
        // Six 1-cent NOK balances (a collective and its 5 projects) sum to 0.6 USD cent in doubles,
        // while the 6 NOK cents bound converts to 0.6000000000000001
        const nokTag = `balance-${randStr()}`;
        const nokHost = await fakeHost({ currency: 'NOK' });
        const nokCollective = await fakeCollective({ HostCollectiveId: nokHost.id, currency: 'NOK', tags: [nokTag] });
        const projects = await Promise.all(
          times(5, () => fakeProject({ ParentCollectiveId: nokCollective.id, currency: 'NOK' })),
        );
        for (const account of [nokCollective, ...projects]) {
          await fakeTransaction({
            type: 'CREDIT',
            CollectiveId: account.id,
            HostCollectiveId: nokHost.id,
            amount: 1,
            netAmountInHostCurrency: 1,
            currency: 'NOK',
            hostCurrency: 'NOK',
          });
        }
        await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
        await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');

        const [results] = await searchCollectivesInDB(publicReq, '', 0, 10, {
          tags: [nokTag],
          consolidatedBalance: { gte: { valueInCents: 6, currency: 'NOK' }, lte: { valueInCents: 6, currency: 'NOK' } },
        });
        expect(results.map(c => c.id)).to.deep.eq([nokCollective.id]);
      });

      it('matches a zero bound when balances cancel out', async () => {
        // -6 NOK cents and six +1 NOK cents, converted one by one, sum to about -1.4e-16 USD cents
        const zeroTag = `balance-${randStr()}`;
        const nokHost = await fakeHost({ currency: 'NOK' });
        const nokCollective = await fakeCollective({ HostCollectiveId: nokHost.id, currency: 'NOK', tags: [zeroTag] });
        const projects = await Promise.all(
          times(6, () => fakeProject({ ParentCollectiveId: nokCollective.id, currency: 'NOK' })),
        );
        const balances: [Collective, number][] = [
          [nokCollective, -6],
          ...projects.map(p => [p, 1] as [Collective, number]),
        ];
        for (const [account, amount] of balances) {
          await fakeTransaction({
            type: amount > 0 ? 'CREDIT' : 'DEBIT',
            CollectiveId: account.id,
            HostCollectiveId: nokHost.id,
            amount,
            netAmountInHostCurrency: amount,
            currency: 'NOK',
            hostCurrency: 'NOK',
          });
        }
        await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
        await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');

        const [results] = await searchCollectivesInDB(publicReq, '', 0, 10, {
          tags: [zeroTag],
          consolidatedBalance: { gte: { valueInCents: 0, currency: 'USD' }, lte: { valueInCents: 0, currency: 'USD' } },
        });
        expect(results.map(c => c.id)).to.deep.eq([nokCollective.id]);
      });

      it('keeps amounts smaller than a USD cent apart', async () => {
        // ¥1 and ¥2 are 0.67 and 1.33 USD cents: they must not compare equal
        const yenTag = `balance-${randStr()}`;
        const jpyHost = await fakeHost({ currency: 'JPY' });
        const yenCollective = await fakeCollective({ HostCollectiveId: jpyHost.id, currency: 'JPY', tags: [yenTag] });
        await fakeTransaction({
          type: 'CREDIT',
          CollectiveId: yenCollective.id,
          HostCollectiveId: jpyHost.id,
          amount: 2e2,
          netAmountInHostCurrency: 2e2,
          currency: 'JPY',
          hostCurrency: 'JPY',
        });
        await sequelize.query('REFRESH MATERIALIZED VIEW "TransactionBalances"');
        await sequelize.query('REFRESH MATERIALIZED VIEW "CollectiveBalanceCheckpoint"');

        const search = async (consolidatedBalance: AmountRangeInputType) => {
          const [results] = await searchCollectivesInDB(publicReq, '', 0, 10, { tags: [yenTag], consolidatedBalance });
          return results.map(c => c.id);
        };
        expect(await search({ lte: { valueInCents: 1e2, currency: 'JPY' } })).to.deep.eq([]);
        expect(await search({ gte: { valueInCents: 3e2, currency: 'JPY' } })).to.deep.eq([]);
        expect(await search({ gte: { valueInCents: 2e2, currency: 'JPY' } })).to.deep.eq([yenCollective.id]);
      });
    });

    describe('Private collectives', () => {
      let fixture: Awaited<ReturnType<typeof createPrivateAccountFixture>>;

      before(async () => {
        fixture = await createPrivateAccountFixture();
        await fixture.privateCollective.update({ name: 'AVeryUniquePrivateCollectiveSearchName' });
        await fixture.privateHost.update({ name: 'AVeryUniquePrivateHostSearchName' });
        await fixture.privateProject.update({ name: 'AVeryUniquePrivateProjectSearchName' });
        await Promise.all(
          [fixture.randomUser, fixture.privateHostAdmin, fixture.privateCollectiveAdmin, fixture.rootAdmin].map(user =>
            user.populateRoles(),
          ),
        );
      });

      it('does not return private collectives to unauthenticated users', async () => {
        const [results] = await searchCollectivesInDB(publicReq, 'AVeryUniquePrivateCollectiveSearchName');
        expect(results.find(c => c.id === fixture.privateCollective.id)).to.not.exist;
      });

      it('does not return private collectives to unrelated users', async () => {
        const [results] = await searchCollectivesInDB(
          makeRequest(fixture.randomUser),
          'AVeryUniquePrivateCollectiveSearchName',
          0,
          100,
        );
        expect(results.find(c => c.id === fixture.privateCollective.id)).to.not.exist;
      });
      it('returns private collectives to root admins', async () => {
        const [results] = await searchCollectivesInDB(
          makeRequest(fixture.rootAdmin),
          'AVeryUniquePrivateCollectiveSearchName',
          0,
          100,
        );
        expect(results.find(c => c.id === fixture.privateCollective.id)).to.exist;
      });

      it('returns private projects to parent collective admins', async () => {
        const [results] = await searchCollectivesInDB(
          makeRequest(fixture.privateCollectiveAdmin),
          'AVeryUniquePrivateProjectSearchName',
          0,
          100,
        );
        expect(results.find(c => c.id === fixture.privateProject.id)).to.exist;
      });

      it('returns private host organizations to admins of hosted collectives', async () => {
        const [results] = await searchCollectivesInDB(
          makeRequest(fixture.privateCollectiveAdmin),
          'AVeryUniquePrivateHostSearchName',
          0,
          100,
        );
        expect(results.find(c => c.id === fixture.privateHost.id)).to.exist;
      });
    });

    describe('Hosts', async () => {
      beforeEach(async () => {
        await resetTestDB();
      });
      it('returns exact match', async () => {
        const host = await fakeHost({
          name: 'New Host',
        });
        const [collectives] = await searchCollectivesInDB(publicReq, 'New Host', 0, 10, {
          isHost: true,
        });
        expect(collectives[0].id).to.equal(host.id);
      });

      it('Returns all hosts', async () => {
        await fakeHost({
          name: 'New Host 1',
        });
        await fakeHost({
          name: 'New Host 2',
        });
        const [collectives] = await searchCollectivesInDB(publicReq, '', 0, 10, {
          isHost: true,
        });
        expect(collectives).to.have.length(2);
      });

      it('Returns only hosts with open applications', async () => {
        await fakeHost({
          name: 'New Host 1',
        });
        const openHost = await fakeHost({
          name: 'New Host 2',
          settings: {
            apply: true,
          },
        });
        const [collectives] = await searchCollectivesInDB(publicReq, '', 0, 10, {
          isHost: true,
          onlyOpenHosts: true,
        });
        expect(collectives).to.have.length(1);
        expect(collectives[0].id).to.equal(openHost.id);
      });

      it('Orders by host flags and hosted collectives count', async () => {
        const zeroCollectives = await fakeHost({
          name: 'New Host 1',
        });
        const threeCollectives = await fakeHost({
          name: 'New Host 2',
        });
        await fakeCollective({ HostCollectiveId: threeCollectives.id });
        await fakeCollective({ HostCollectiveId: threeCollectives.id });
        await fakeCollective({ HostCollectiveId: threeCollectives.id });

        const oneCollective = await fakeHost({
          name: 'New Host 3',
        });

        await fakeCollective({ HostCollectiveId: oneCollective.id });

        const firstPartyHost = await fakeHost({
          name: 'First party Host',
          data: {
            isFirstPartyHost: true,
          },
        });

        const trustedHost = await fakeHost({
          name: 'Trusted Host',
          data: {
            isTrustedHost: true,
          },
        });

        const [collectives] = await searchCollectivesInDB(publicReq, '', 0, 10, {
          isHost: true,
          orderBy: { field: 'HOST_RANK', direction: 'DESC' },
        });
        expect(collectives).to.have.length(5);
        expect(collectives[0].id).to.equal(firstPartyHost.id);
        expect(collectives[1].id).to.equal(trustedHost.id);
        expect(collectives[2].id).to.equal(threeCollectives.id);
        expect(collectives[3].id).to.equal(oneCollective.id);
        expect(collectives[4].id).to.equal(zeroCollectives.id);
      });
    });

    describe('Accounts hidden from search (hideFromSearch)', () => {
      let host: Collective, hostAdmin: User, platformTipsAccount: Collective;

      before(async () => {
        await resetTestDB();
        hostAdmin = await fakeUser();
        host = await fakeHost({ admin: hostAdmin });
        platformTipsAccount = await getOrCreateHostPlatformTipsAccount(host);
        await hostAdmin.populateRoles();
      });

      it('does not return hidden accounts in public search', async () => {
        const [results] = await searchCollectivesInDB(publicReq, 'Platform Tips');
        expect(results.find(c => c.id === platformTipsAccount.id)).to.not.exist;
      });

      it('does not return hidden accounts in host-scoped search for unrelated users', async () => {
        const [results] = await searchCollectivesInDB(makeRequest(await fakeUser()), 'Platform Tips', 0, 100, {
          hostCollectiveIds: [host.id],
        });
        expect(results.find(c => c.id === platformTipsAccount.id)).to.not.exist;
      });

      it('returns hidden accounts in host-scoped search for host admins', async () => {
        const [results] = await searchCollectivesInDB(makeRequest(hostAdmin), 'Platform Tips', 0, 100, {
          hostCollectiveIds: [host.id],
        });
        expect(results.find(c => c.id === platformTipsAccount.id)).to.exist;
      });

      it('returns hidden accounts in host-scoped search for root users', async () => {
        const [results] = await searchCollectivesInDB(publicReq, 'Platform Tips', 0, 100, {
          hostCollectiveIds: [host.id],
          isRoot: true,
        });
        expect(results.find(c => c.id === platformTipsAccount.id)).to.exist;
      });

      it('does not return hidden accounts in host-scoped search for admins of another host', async () => {
        const otherHostAdmin = await fakeUser();
        await fakeHost({ admin: otherHostAdmin });
        await otherHostAdmin.populateRoles();
        const [results] = await searchCollectivesInDB(makeRequest(otherHostAdmin), 'Platform Tips', 0, 100, {
          hostCollectiveIds: [host.id],
        });
        expect(results.find(c => c.id === platformTipsAccount.id)).to.not.exist;
      });
    });
  });

  describe('Search by email', async () => {
    it('Returns the user profile', async () => {
      const { user, userCollective } = await newUser();
      const [results, count] = await searchCollectivesByEmail(user.email, user);
      expect(count).to.eq(1);
      expect(results.find(collective => collective.id === userCollective.id)).to.exist;
    });

    it('Ignores the case of the email', async () => {
      const searcher = await fakeUser();
      const email = `${randStr('John.Doe-')}@Example.com`;
      const target = await fakeUser({ email });
      const [results, count] = await searchCollectivesByEmail(email, searcher);
      expect(count).to.eq(1);
      expect(results[0].id).to.eq(target.CollectiveId);
    });
  });

  describe('Tag frequencies', () => {
    const tags = ['café', 'c++', '日本', 'r&d', 'music'];
    let collective: Collective;

    before(async () => {
      collective = await fakeCollective({ tags });
      await fakeExpense({ CollectiveId: collective.id, status: 'APPROVED', tags });
      await sequelize.query(`REFRESH MATERIALIZED VIEW "CollectiveTagStats"`);
      await sequelize.query(`REFRESH MATERIALIZED VIEW "ExpenseTagStats"`);
    });

    it('matches tags with accents, symbols and non-latin characters', async () => {
      for (const tag of ['café', 'c++', '日本', 'r&d']) {
        const collectiveTags = await getColletiveTagFrequencies({ tagSearchTerm: tag, limit: 100, offset: 0 });
        expect((collectiveTags as { tag: string }[]).map(t => t.tag)).to.deep.eq([tag]);
        const expenseTags = await getExpenseTagFrequencies({ accountId: collective.id, tagSearchTerm: tag });
        expect(expenseTags.map(t => t.tag)).to.deep.eq([tag]);
      }
    });
  });

  describe('parseSearchTerm', () => {
    it('detects IDs', () => {
      expect(parseSearchTerm('#123')).to.deep.equal({ type: 'id', term: 123 });
    });

    it('detects slugs', () => {
      expect(parseSearchTerm('@test')).to.deep.equal({ type: 'slug', term: 'test' });
      expect(parseSearchTerm('@test-hyphen')).to.deep.equal({ type: 'slug', term: 'test-hyphen' });
    });

    it('detects numbers', () => {
      expect(parseSearchTerm('42')).to.deep.equal({ type: 'number', term: 42, isFloat: false, text: '42' });
      expect(parseSearchTerm('42.')).to.deep.equal({ type: 'number', term: 42, isFloat: true, text: '42.' });
      expect(parseSearchTerm('42.64')).to.deep.equal({ type: 'number', term: 42.64, isFloat: true, text: '42.64' });
    });

    it('preserves the exact decimal text for integers above Number.MAX_SAFE_INTEGER', () => {
      const parsed = parseSearchTerm('9223372036854775807');
      expect(parsed).to.deep.equal({
        type: 'number',
        term: parseFloat('9223372036854775807'), // parseFloat rounds, which is why `text` matters
        isFloat: false,
        text: '9223372036854775807',
      });
    });

    it('detects public ids', () => {
      expect(parseSearchTerm('acc_a1B2c3D4e5F6g7H8i9J0k')).to.deep.equal({
        type: 'publicId',
        term: 'acc_a1B2c3D4e5F6g7H8i9J0k',
        prefix: EntityShortIdPrefix.Collective,
      });
      expect(parseSearchTerm('tir_a1B2c3D4e5F6g7H8i9J0k')).to.deep.equal({
        type: 'publicId',
        term: 'tir_a1B2c3D4e5F6g7H8i9J0k',
        prefix: EntityShortIdPrefix.TransactionsImportRow,
      });
    });

    it('detects the public ids generated by the database', async () => {
      const collective = await fakeCollective();
      expect(collective.publicId).to.exist;
      expect(parseSearchTerm(collective.publicId)).to.deep.equal({
        type: 'publicId',
        term: collective.publicId,
        prefix: EntityShortIdPrefix.Collective,
      });
    });

    it('searches terms that only start like a public id as text', () => {
      expect(parseSearchTerm('ex_gratia')).to.deep.equal({ type: 'text', term: 'ex_gratia', words: 1 });
      expect(parseSearchTerm('acc_xyz789')).to.deep.equal({ type: 'text', term: 'acc_xyz789', words: 1 });
      expect(parseSearchTerm('tx_a1B2c3D4e5F6g7H8i9J0k and more').type).to.eq('text');
      expect(parseSearchTerm('tx_a1B2c3D4e5F6g7H8i9J0-').type).to.eq('text');
      expect(parseSearchTerm('unknown_a1B2c3D4e5F6g7H8i9J0k').type).to.eq('text');
    });

    it('detects emails', () => {
      for (const email of [
        'john.doe@example.com',
        'john+tag@example.com',
        'john-doe@example.com',
        "o'brien@example.com",
        'john@example.technology',
      ]) {
        expect(parseSearchTerm(email)).to.deep.equal({ type: 'email', term: email });
      }
      expect(parseSearchTerm('John.Doe@Example.com')).to.deep.equal({ type: 'email', term: 'john.doe@example.com' });
    });

    it('goes back to text for everything else', () => {
      expect(parseSearchTerm('')).to.deep.equal({ type: 'text', term: '' });
      expect(parseSearchTerm('test')).to.deep.equal({ type: 'text', term: 'test', words: 1 });
      expect(parseSearchTerm('A123')).to.deep.equal({ type: 'text', term: 'A123', words: 1 });
      expect(parseSearchTerm('test-hyphen')).to.deep.equal({ type: 'text', term: 'test-hyphen', words: 2 });
      expect(parseSearchTerm('#4242 not an id')).to.deep.equal({ type: 'text', term: '#4242 not an id', words: 4 });
      expect(parseSearchTerm('@slug not a slug')).to.deep.equal({ type: 'text', term: '@slug not a slug', words: 4 });
    });
  });

  describe('isPostgresInteger', () => {
    it('accepts integers within the Postgres integer range', () => {
      expect(isPostgresInteger(0)).to.be.true;
      expect(isPostgresInteger(4242)).to.be.true;
      expect(isPostgresInteger(2147483647)).to.be.true;
      expect(isPostgresInteger(-2147483648)).to.be.true;
    });

    it('rejects out-of-range, non-integer and non-finite values', () => {
      expect(isPostgresInteger(2147483648)).to.be.false;
      expect(isPostgresInteger(-2147483649)).to.be.false;
      expect(isPostgresInteger(parseFloat('9'.repeat(20)))).to.be.false;
      expect(isPostgresInteger(parseFloat('1'.repeat(400)))).to.be.false; // Infinity
      expect(isPostgresInteger(NaN)).to.be.false;
      expect(isPostgresInteger(42.5)).to.be.false;
      expect(isPostgresInteger('42')).to.be.false;
    });
  });

  describe('canonicalizeIntegerSearchText', () => {
    it('removes leading zeros', () => {
      expect(canonicalizeIntegerSearchText('007')).to.eq('7');
      expect(canonicalizeIntegerSearchText('000123')).to.eq('123');
      expect(canonicalizeIntegerSearchText('00700')).to.eq('700');
    });

    it('retains a single zero for zero-like terms', () => {
      expect(canonicalizeIntegerSearchText('0')).to.eq('0');
      expect(canonicalizeIntegerSearchText('000')).to.eq('0');
    });

    it('leaves terms without leading zeros unchanged', () => {
      expect(canonicalizeIntegerSearchText('9223372036854775807')).to.eq('9223372036854775807');
    });
  });

  describe('buildSearchConditions', () => {
    const TEST_FIELDS_CONFIGURATION = {
      slugFields: ['slug', '$fromCollective.slug$'],
      idFields: ['id', '$fromCollective.id$'],
      textFields: ['name', '$fromCollective.name$'],
      amountFields: ['amount', '$order.totalAmount$'],
      stringArrayFields: ['tags'],
    };

    const testBuildSearchConditionsWithCustomConfig = (
      searchTerm: string,
      fieldsConfig: Parameters<typeof buildSearchConditions>[1],
    ) => {
      return buildSearchConditions(searchTerm, fieldsConfig);
    };

    const testBuildSearchConditions = (searchTerm: string) => {
      return testBuildSearchConditionsWithCustomConfig(searchTerm, TEST_FIELDS_CONFIGURATION);
    };

    it('returns no condition for an empty search', () => {
      expect(testBuildSearchConditions('')).to.deep.eq([]);
    });

    it('does not treat zero as an empty search', () => {
      expect(testBuildSearchConditions('#0')).to.deep.eq([{ id: 0 }, { '$fromCollective.id$': 0 }]);
      for (const term of ['0', '0.0', '00']) {
        expect(testBuildSearchConditions(term)).to.deep.include({ name: { [Op.iLike]: `%${term}%` } });
      }
    });

    it('matches numbers on text fields with the typed text', () => {
      const pattern = (term: string) =>
        (
          buildSearchConditions(term, { textFields: ['description'] })[0] as unknown as {
            description: { [Op.iLike]: string };
          }
        )['description'][Op.iLike];
      expect(pattern('12345678901234567890')).to.eq('%12345678901234567890%');
      expect(pattern('007')).to.eq('%007%');
      expect(pattern('100.00')).to.eq('%100.00%');
      expect(pattern('9876543210987654321098765')).to.eq('%9876543210987654321098765%');
    });

    it('build conditions for IDs', () => {
      expect(testBuildSearchConditions('#4242')).to.deep.eq([{ id: 4242 }, { '$fromCollective.id$': 4242 }]);
    });

    describe('numbers that do not fit in a Postgres integer', () => {
      const HUGE_NUMBER = '1'.repeat(400); // parseFloat => Infinity
      const BIG_NUMBER = '99999999999'; // > 2^31 - 1

      it('match nothing when searched as an #ID', () => {
        for (const term of [`#${BIG_NUMBER}`, `#${HUGE_NUMBER}`]) {
          const conditions = testBuildSearchConditions(term);
          expect(conditions).to.have.length(1);
          expect(conditions[0]).to.deep.eq(sequelize.literal('FALSE'));
        }
      });

      it('skip ID and amount conditions but keep text conditions', () => {
        for (const term of [BIG_NUMBER, HUGE_NUMBER, `${HUGE_NUMBER}.5`]) {
          const conditions = testBuildSearchConditions(term);
          const fields = conditions.flatMap(condition => Object.keys(condition));
          expect(fields).to.include('name');
          expect(fields).to.not.include.members(['id', '$fromCollective.id$', 'amount', '$order.totalAmount$']);
        }
      });

      it('do not make the query fail', async () => {
        for (const term of [BIG_NUMBER, HUGE_NUMBER, `#${BIG_NUMBER}`, `#${HUGE_NUMBER}`]) {
          const conditions = buildSearchConditions(term, {
            idFields: ['id'],
            amountFields: ['amount'],
            textFields: ['description'],
          });
          const count = await models.Expense.count({ where: { [Op.or]: conditions } });
          expect(count).to.eq(0);
        }
      });
    });

    it('builds dataFields conditions from the exact decimal text for large integers', () => {
      const config = { ...TEST_FIELDS_CONFIGURATION, dataFields: ['data.transfer.id'] };
      const conditions = buildSearchConditions('9223372036854775807', config);
      expect(conditions).to.deep.include({ 'data.transfer.id': '9223372036854775807' });
      expect(conditions).to.not.deep.include({ 'data.transfer.id': '9223372036854776000' });
    });

    it('canonicalizes leading zeros for numeric dataFields searches', () => {
      const config = { ...TEST_FIELDS_CONFIGURATION, dataFields: ['data.transfer.id'] };
      const conditions = buildSearchConditions('007', config);
      expect(conditions).to.deep.include({ 'data.transfer.id': '7' });
      expect(conditions).to.not.deep.include({ 'data.transfer.id': '007' });
    });

    it('build conditions for slugs', () => {
      expect(testBuildSearchConditions('@betree')).to.deep.eq([
        { slug: 'betree' },
        { '$fromCollective.slug$': 'betree' },
      ]);
    });

    it('matches public ids exactly, without the other conditions, when publicIdFields match the prefix', () => {
      const publicId = 'acc_a1B2c3D4e5F6g7H8i9J0k';
      const base = {
        ...TEST_FIELDS_CONFIGURATION,
        publicIdFields: [{ field: 'publicId', prefix: EntityShortIdPrefix.Collective }],
      };
      expect(buildSearchConditions(publicId, base)).to.deep.eq([{ publicId }]);

      expect(
        buildSearchConditions(publicId, {
          ...base,
          publicIdFields: [
            { field: 'publicId', prefix: EntityShortIdPrefix.Collective },
            { field: 'mirrorPublicId', prefix: EntityShortIdPrefix.Collective },
          ],
        }),
      ).to.deep.eq([{ publicId }, { mirrorPublicId: publicId }]);

      expect(
        buildSearchConditions(publicId, {
          ...base,
          publicIdFields: [{ field: ['publicId', 'Collective.publicId'], prefix: EntityShortIdPrefix.Collective }],
        }),
      ).to.deep.eq([{ publicId }, { 'Collective.publicId': publicId }]);
    });

    it('searches a term that only starts like a public id in the text fields', () => {
      expect(
        buildSearchConditions('acc_ounting', {
          textFields: ['description'],
          publicIdFields: [{ field: 'publicId', prefix: EntityShortIdPrefix.Collective }],
        }),
      ).to.deep.eq([{ description: { [Op.iLike]: `%${sanitizeSearchTermForILike('acc_ounting')}%` } }]);
    });

    it('returns no conditions for public ids when publicIdFields exist but none match the prefix', () => {
      const publicId = 'tx_a1B2c3D4e5F6g7H8i9J0k';
      const term = `%${sanitizeSearchTermForILike(publicId)}%`;
      expect(
        buildSearchConditions(publicId, {
          slugFields: ['slug'],
          textFields: ['name', 'description'],
          publicIdFields: [{ field: 'publicId', prefix: EntityShortIdPrefix.Collective }],
        }),
      ).to.deep.eq([
        {
          slug: {
            [Op.iLike]: term,
          },
        },
        {
          name: {
            [Op.iLike]: term,
          },
        },
        {
          description: {
            [Op.iLike]: term,
          },
        },
      ]);
    });

    it('treats public ids like text when publicIdFields is not configured', () => {
      const publicId = 'acc_a1B2c3D4e5F6g7H8i9J0k';
      const iLike = `%${sanitizeSearchTermForILike(publicId)}%`;
      expect(testBuildSearchConditions(publicId)).to.deep.eq([
        { slug: { [Op.iLike]: iLike } },
        { '$fromCollective.slug$': { [Op.iLike]: iLike } },
        { name: { [Op.iLike]: iLike } },
        { '$fromCollective.name$': { [Op.iLike]: iLike } },
        { tags: { [Op.overlap]: [publicId] } },
      ]);
    });

    it('build conditions for numbers', () => {
      expect(testBuildSearchConditions('4242')).to.deep.eq([
        { slug: { [Op.iLike]: '%4242%' } },
        { '$fromCollective.slug$': { [Op.iLike]: '%4242%' } },
        { name: { [Op.iLike]: '%4242%' } },
        { '$fromCollective.name$': { [Op.iLike]: '%4242%' } },
        { tags: { [Op.overlap]: ['4242'] } },
        { id: 4242 },
        { '$fromCollective.id$': 4242 },
        { amount: 424200 },
        { '$order.totalAmount$': 424200 },
      ]);

      expect(testBuildSearchConditions('4242.66')).to.deep.eq([
        { slug: { [Op.iLike]: '%4242.66%' } },
        { '$fromCollective.slug$': { [Op.iLike]: '%4242.66%' } },
        { name: { [Op.iLike]: '%4242.66%' } },
        { '$fromCollective.name$': { [Op.iLike]: '%4242.66%' } },
        { tags: { [Op.overlap]: ['4242.66'] } },
        { amount: 424266 },
        { '$order.totalAmount$': 424266 },
      ]);
    });

    it('build conditions for full text', () => {
      expect(testBuildSearchConditions('   hello world   ')).to.deep.eq([
        { slug: { [Op.iLike]: '%hello world%' } },
        { '$fromCollective.slug$': { [Op.iLike]: '%hello world%' } },
        { name: { [Op.iLike]: '%hello world%' } },
        { '$fromCollective.name$': { [Op.iLike]: '%hello world%' } },
        { tags: { [Op.overlap]: ['hello world'] } },
      ]);
    });

    it('can transform text for string arrays', () => {
      const fieldsConfig = { stringArrayFields: ['tags'] };

      // No transform: will only trim
      expect(testBuildSearchConditionsWithCustomConfig('   hello   WorlD   ', fieldsConfig)).to.deep.eq([
        { tags: { [Op.overlap]: ['hello WorlD'] } },
      ]);

      // Uppercase
      expect(
        testBuildSearchConditionsWithCustomConfig('   hello   WorlD   ', {
          ...fieldsConfig,
          stringArrayTransformFn: (value: string) => value.toUpperCase(),
        }),
      ).to.deep.eq([{ tags: { [Op.overlap]: ['HELLO WORLD'] } }]);
    });
  });

  describe('buildKyselySearchConditions', () => {
    const compileWithSearch = (searchTerm: string, config: Parameters<typeof buildKyselySearchConditions>[1]) => {
      const kysely = getKysely();
      const query = buildKyselySearchConditions(searchTerm, config)(kysely.selectFrom('Orders').selectAll('Orders'));
      return query.compile();
    };

    it('returns query unchanged for an empty search', () => {
      const { sql: compiledSql, parameters } = compileWithSearch('', { textFields: ['name'] });
      expect(compiledSql).to.not.include('ilike');
      expect(parameters).to.be.empty;
    });

    it('does not treat zero as an empty search', () => {
      for (const term of ['0', '#0', '0.0', '00']) {
        const { sql: compiledSql } = compileWithSearch(term, { idFields: ['id'], textFields: ['description'] });
        expect(compiledSql).to.match(/where/i);
      }
    });

    it('applies no search filter when no fields apply to the parsed term', () => {
      const { sql: compiledSql, parameters } = compileWithSearch('#4242', {});
      expect(compiledSql).to.not.include('ilike');
      expect(compiledSql).to.not.include('"Orders"."id"');
      expect(parameters).to.not.include(4242);
      expect(parameters).to.include(true);
    });

    it('builds exclusive id condition for #id', () => {
      const { sql: compiledSql, parameters } = compileWithSearch('#4242', { idFields: ['Orders.id'] });
      expect(compiledSql).to.include('"Orders"."id"');
      expect(compiledSql).to.not.include('ilike');
      expect(parameters).to.include(4242);
    });

    describe('numbers that do not fit in a Postgres integer', () => {
      const HUGE_NUMBER = '1'.repeat(400); // parseFloat => Infinity
      const BIG_NUMBER = '99999999999'; // > 2^31 - 1
      const config = {
        idFields: ['Orders.id'],
        amountFields: ['Orders.totalAmount'],
        textFields: ['Orders.description'],
      };

      it('match nothing when searched as an #ID', () => {
        for (const term of [`#${BIG_NUMBER}`, `#${HUGE_NUMBER}`]) {
          const { sql: compiledSql, parameters } = compileWithSearch(term, config);
          expect(compiledSql).to.include('FALSE');
          expect(compiledSql).to.not.include('"Orders"."id"');
          expect(parameters).to.be.empty;
        }
      });

      it('skip ID and amount conditions but keep text conditions', () => {
        for (const term of [BIG_NUMBER, HUGE_NUMBER, `${HUGE_NUMBER}.5`]) {
          const { sql: compiledSql } = compileWithSearch(term, config);
          expect(compiledSql).to.include('ilike');
          expect(compiledSql).to.not.include('"Orders"."id"');
          expect(compiledSql).to.not.include('"Orders"."totalAmount"');
        }
      });

      it('do not make the query fail', async () => {
        const kysely = getKysely();
        for (const term of [BIG_NUMBER, HUGE_NUMBER, `#${BIG_NUMBER}`, `#${HUGE_NUMBER}`]) {
          const results = await buildKyselySearchConditions(
            term,
            config,
          )(kysely.selectFrom('Orders').select('Orders.id')).execute();
          expect(results).to.be.empty;
        }
      });
    });

    it('builds exclusive slug condition for @slug', () => {
      const { sql: compiledSql, parameters } = compileWithSearch('@betree', { slugFields: ['slug'] });
      expect(compiledSql).to.include('"slug"');
      expect(compiledSql).to.not.include('ilike');
      expect(parameters).to.include('betree');
    });

    it('builds exclusive publicId condition without inclusive ILIKE (Kysely deviation)', () => {
      const publicId = 'acc_a1B2c3D4e5F6g7H8i9J0k';
      const { sql: compiledSql, parameters } = compileWithSearch(publicId, {
        slugFields: ['slug'],
        textFields: ['name'],
        publicIdFields: [{ field: 'publicId', prefix: EntityShortIdPrefix.Collective }],
      });
      expect(compiledSql).to.include('"publicId"');
      expect(compiledSql).to.not.include('ilike');
      expect(parameters).to.include(publicId);
    });

    it('falls through to inclusive ILIKE when publicId prefix does not match', () => {
      const publicId = 'tx_a1B2c3D4e5F6g7H8i9J0k';
      const { sql: compiledSql } = compileWithSearch(publicId, {
        slugFields: ['slug'],
        textFields: ['name'],
        publicIdFields: [{ field: 'publicId', prefix: EntityShortIdPrefix.Collective }],
      });
      expect(compiledSql).to.include('ilike');
    });

    it('builds inclusive conditions for numbers including id and amount', () => {
      const { sql: compiledSql, parameters } = compileWithSearch('4242', {
        slugFields: ['slug'],
        textFields: ['name'],
        idFields: ['Orders.id'],
        amountFields: ['totalAmount'],
        stringArrayFields: ['tags'],
      });
      expect(compiledSql).to.include('ilike');
      expect(compiledSql).to.include('"Orders"."id"');
      expect(compiledSql).to.include('"totalAmount"');
      expect(parameters).to.include(4242);
      expect(parameters).to.include(424200);
    });

    it('includes jsonb sql expression in textFields ILIKE OR', () => {
      const { sql: compiledSql } = compileWithSearch('PO-123', {
        textFields: [sql`"Orders".data->>'ponumber'`],
      });
      expect(compiledSql).to.include(`"Orders".data->>'ponumber'`);
      expect(compiledSql).to.include('ilike');
    });

    it('uses exact match for dataFields on single-word text', () => {
      const { sql: compiledSql, parameters } = compileWithSearch('ref_abc', {
        dataFields: ['data.reference'],
      });
      expect(compiledSql).to.include('"data"."reference"');
      expect(compiledSql).to.not.include('ilike');
      expect(parameters).to.include('ref_abc');
    });

    it('builds dataFields conditions from the exact decimal text for large integers (Kysely)', () => {
      const { parameters } = compileWithSearch('9223372036854775807', {
        dataFields: ['data.transfer.id'],
      });
      expect(parameters).to.include('9223372036854775807');
      expect(parameters).to.not.include('9223372036854776000');
    });

    it('canonicalizes leading zeros for numeric dataFields searches (Kysely)', () => {
      const { parameters } = compileWithSearch('007', {
        dataFields: ['data.transfer.id'],
      });
      expect(parameters).to.include('7');
      expect(parameters).to.not.include('007');
    });

    it('falls through to inclusive ILIKE when email type has empty emailFields', () => {
      const { sql: compiledSql, parameters } = compileWithSearch('a@b.com', {
        emailFields: [],
        textFields: ['data.email'],
      });
      expect(compiledSql).to.include('ilike');
      expect(compiledSql).to.include('"data"."email"');
      expect(parameters).to.not.include('a@b.com');
    });

    it('builds exclusive email condition when emailFields is set', () => {
      const email = 'contributor@example.com';
      const { sql: compiledSql, parameters } = compileWithSearch(email, {
        emailFields: ['Users.email'],
        textFields: ['description'],
      });
      expect(compiledSql).to.include('"Users"."email"');
      expect(compiledSql).to.not.include('ilike');
      expect(parameters).to.include(email);
    });
  });
});
