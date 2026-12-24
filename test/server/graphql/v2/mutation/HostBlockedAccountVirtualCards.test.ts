/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'chai';
import gql from 'fake-tag';
import { createSandbox, SinonStub } from 'sinon';

import ActivityTypes from '../../../../../server/constants/activities';
import roles from '../../../../../server/constants/roles';
import VirtualCardProviders from '../../../../../server/constants/virtual-card-providers';
import { blockAccount } from '../../../../../server/lib/moderation/blocked-accounts';
import models from '../../../../../server/models';
import { VirtualCardStatus } from '../../../../../server/models/VirtualCard';
import * as stripeVirtualCards from '../../../../../server/paymentProviders/stripe/virtual-cards';
import {
  fakeActiveHost,
  fakeCollective,
  fakeOrganization,
  fakeProject,
  fakeUser,
  fakeVirtualCard,
} from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const blockMutation = gql`
  mutation Block(
    $host: AccountReferenceInput!
    $account: AccountReferenceInput!
    $relatedAccounts: [AccountReferenceInput!]
    $freezeVirtualCards: Boolean
  ) {
    blockAccountForHost(
      host: $host
      account: $account
      reason: "Fraud"
      relatedAccounts: $relatedAccounts
      freezeVirtualCards: $freezeVirtualCards
    ) {
      frozenVirtualCardsCount
      failedVirtualCardsCount
      accounts {
        account {
          legacyId
        }
        frozenVirtualCardsCount
        failedVirtualCardsCount
      }
    }
  }
`;

const unblockMutation = gql`
  mutation Unblock($host: AccountReferenceInput!, $account: AccountReferenceInput!) {
    unblockAccountForHost(host: $host, account: $account) {
      notResumedPaypalSubscriptionsCount
      notResumedVirtualCardsCount
    }
  }
`;

const countQuery = gql`
  query Count($host: String!, $account: AccountReferenceInput!) {
    host(slug: $host) {
      blockableAccounts(account: $account) {
        activeVirtualCardsCount
      }
    }
  }
`;

const requestCardMutation = gql`
  mutation RequestCard($account: AccountReferenceInput!) {
    requestVirtualCard(account: $account, purpose: "Supplies", spendingLimitAmount: { valueInCents: 5000 })
  }
`;

const createCardMutation = gql`
  mutation CreateCard($account: AccountReferenceInput!, $assignee: AccountReferenceInput!) {
    createVirtualCard(
      name: "Card"
      account: $account
      assignee: $assignee
      limitAmount: { valueInCents: 5000 }
      limitInterval: MONTHLY
    ) {
      id
    }
  }
`;

const assignCardMutation = gql`
  mutation AssignCard($account: AccountReferenceInput!, $assignee: AccountReferenceInput!) {
    assignNewVirtualCard(
      virtualCard: { name: "Card", privateData: { cardNumber: "4242", expiryDate: "01/30", cvv: "123" } }
      account: $account
      assignee: $assignee
    ) {
      id
    }
  }
`;

const editCardMutation = gql`
  mutation EditCard($virtualCard: VirtualCardReferenceInput!, $name: String, $assignee: AccountReferenceInput) {
    editVirtualCard(virtualCard: $virtualCard, name: $name, assignee: $assignee) {
      id
    }
  }
`;

const HOST_MESSAGE = 'This account is blocked by the fiscal host';

describe('server/graphql/v2/mutation/FiscalHostBlockedAccount, virtual cards', () => {
  let host, hostAdmin, collective, collectiveAdmin, user;
  let pauseOnStripe: SinonStub;
  const sandbox = createSandbox();

  beforeEach(async () => {
    await resetTestDB();
    hostAdmin = await fakeUser();
    host = await fakeActiveHost({ admin: hostAdmin });
    collectiveAdmin = await fakeUser();
    collective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });
    user = await fakeUser();
    await collective.addUserWithRole(user, roles.ADMIN);
    pauseOnStripe = sandbox.stub(stripeVirtualCards, 'pauseCard').resolves();
  });

  afterEach(() => sandbox.restore());

  const card = (values: Record<string, unknown> = {}) =>
    fakeVirtualCard({
      HostCollectiveId: host.id,
      CollectiveId: collective.id,
      UserId: user.id,
      provider: VirtualCardProviders.STRIPE,
      data: { status: VirtualCardStatus.ACTIVE },
      ...values,
    });

  const status = async virtualCard => (await virtualCard.reload()).data.status;

  const hostAndAccount = (account = user.collective) => ({
    host: { legacyId: host.id },
    account: { legacyId: account.id },
  });

  const block = async (variables = {}, account = user.collective) => {
    const result = await graphqlQueryV2(
      blockMutation,
      { ...hostAndAccount(account), freezeVirtualCards: true, ...variables },
      hostAdmin,
    );
    expect(result.errors).to.not.exist;
    return result.data.blockAccountForHost;
  };

  describe('when blocking', () => {
    it('leaves their cards active unless asked to freeze them', async () => {
      const virtualCard = await card();
      await block({ freezeVirtualCards: undefined });

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
      expect(pauseOnStripe.called).to.be.false;
    });

    it('freezes their cards, the same way a host admin would', async () => {
      const virtualCard = await card();
      await block();

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);
      expect(virtualCard.data.pauseReason).to.eq('MANUAL');
      expect(pauseOnStripe.calledOnce).to.be.true;
      const activity = await models.Activity.findOne({
        where: { type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_SUSPENDED },
      });
      expect(activity.CollectiveId).to.eq(collective.id);
      expect(JSON.stringify(activity.data)).to.not.include('Fraud');
    });

    it('only touches their cards from this host', async () => {
      const otherHost = await fakeActiveHost();
      const elsewhere = await card({
        HostCollectiveId: otherHost.id,
        CollectiveId: (await fakeCollective({ HostCollectiveId: otherHost.id })).id,
      });
      const someoneElses = await card({ UserId: collectiveAdmin.id });
      const canceled = await card({ data: { status: VirtualCardStatus.CANCELED } });
      await block();

      expect(await status(elsewhere)).to.eq(VirtualCardStatus.ACTIVE);
      expect(await status(someoneElses)).to.eq(VirtualCardStatus.ACTIVE);
      expect(await status(canceled)).to.eq(VirtualCardStatus.CANCELED);
    });

    it('includes the cards of related accounts blocked with them', async () => {
      const organization = await fakeOrganization({ admin: user, HostCollectiveId: host.id });
      const virtualCard = await card({ CollectiveId: organization.id, UserId: collectiveAdmin.id });
      await block({ relatedAccounts: [{ legacyId: organization.id }] });

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);
    });

    it('includes the cards of the projects under a blocked organization', async () => {
      const organization = await fakeOrganization({ admin: user, HostCollectiveId: host.id });
      const project = await fakeProject({ ParentCollectiveId: organization.id, HostCollectiveId: host.id });
      const virtualCard = await card({ CollectiveId: project.id, UserId: collectiveAdmin.id });
      await block({ relatedAccounts: [{ legacyId: organization.id }] });

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);
    });

    it('stops cards paused for missing receipts from being reactivated automatically', async () => {
      const virtualCard = await card({
        data: { status: VirtualCardStatus.INACTIVE, pauseReason: 'MISSING_RECEIPTS' },
      });
      await block();

      await virtualCard.reload();
      expect(virtualCard.data.pauseReason).to.eq('MANUAL');
    });

    it('reports how many cards were frozen for each account', async () => {
      const organization = await fakeOrganization({ admin: user, HostCollectiveId: host.id });
      await card();
      await card({ CollectiveId: organization.id, UserId: collectiveAdmin.id });
      await card({ CollectiveId: organization.id, UserId: collectiveAdmin.id });

      const result = await block({ relatedAccounts: [{ legacyId: organization.id }] });
      expect(result).to.deep.include({ frozenVirtualCardsCount: 3, failedVirtualCardsCount: 0 });
      expect(result.accounts).to.deep.eq([
        { account: { legacyId: user.CollectiveId }, frozenVirtualCardsCount: 1, failedVirtualCardsCount: 0 },
        { account: { legacyId: organization.id }, frozenVirtualCardsCount: 2, failedVirtualCardsCount: 0 },
      ]);
    });

    it('still blocks if Stripe fails, and says so', async () => {
      pauseOnStripe.rejects(new Error('Stripe is down'));
      const virtualCard = await card();
      const result = await block();
      expect(result).to.deep.include({ frozenVirtualCardsCount: 0, failedVirtualCardsCount: 1 });

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
      expect(await models.FiscalHostBlockedAccount.count()).to.eq(1);
    });
  });

  describe('when unblocking', () => {
    let resumeOnStripe: SinonStub;

    beforeEach(() => {
      resumeOnStripe = sandbox.stub(stripeVirtualCards, 'resumeCard').resolves();
    });

    const unblock = async (account = user.collective) => {
      const result = await graphqlQueryV2(unblockMutation, hostAndAccount(account), hostAdmin);
      expect(result.errors).to.not.exist;
      return result.data.unblockAccountForHost;
    };

    const pausedForReceipts = () =>
      card({ data: { status: VirtualCardStatus.INACTIVE, pauseReason: 'MISSING_RECEIPTS' } });

    it('resumes the cards that the block froze', async () => {
      const virtualCard = await card();
      await block();

      expect(await unblock()).to.deep.eq({ notResumedPaypalSubscriptionsCount: 0, notResumedVirtualCardsCount: 0 });
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
      expect(virtualCard.data.pauseReason).to.not.exist;
      expect(await models.Activity.count({ where: { type: ActivityTypes.COLLECTIVE_VIRTUAL_CARD_RESUMED } })).to.eq(1);
    });

    it('resumes the cards that the block froze even if Stripe sent an update of the card since', async () => {
      const virtualCard = await card();
      await block();
      const stripeCard = { id: virtualCard.id, status: 'inactive', currency: 'usd' };
      await stripeVirtualCards.processCardUpdate({ data: { object: stripeCard } } as any);

      await unblock();
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
    });

    it('puts back a card whose pause failed after it took effect', async () => {
      const virtualCard = await card();
      const pause = models.VirtualCard.prototype.pause;
      const stub = sandbox.stub(models.VirtualCard.prototype, 'pause').callsFake(async function (
        this: any,
        ...args: [any]
      ) {
        await pause.apply(this, args);
        throw new Error('Could not reload the card');
      });
      await block();
      stub.restore();
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);

      expect(await unblock()).to.deep.eq({ notResumedPaypalSubscriptionsCount: 0, notResumedVirtualCardsCount: 0 });
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
    });

    it('does not report a card as not resumed when only its activity could not be saved', async () => {
      const virtualCard = await card();
      await block();
      const create = models.Activity.create.bind(models.Activity);
      sandbox.stub(models.Activity, 'create').callsFake(async (values: any, ...args: any[]) => {
        if (values?.type === ActivityTypes.COLLECTIVE_VIRTUAL_CARD_RESUMED) {
          throw new Error('Database is down');
        }
        return create(values, ...args);
      });

      expect(await unblock()).to.deep.eq({ notResumedPaypalSubscriptionsCount: 0, notResumedVirtualCardsCount: 0 });
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
    });

    it('resumes the cards that could not be, when unblocking again', async () => {
      const virtualCard = await card();
      await block();
      resumeOnStripe.rejects(new Error('Stripe is down'));
      expect(await unblock()).to.deep.eq({ notResumedPaypalSubscriptionsCount: 0, notResumedVirtualCardsCount: 1 });
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);

      resumeOnStripe.resolves();
      expect(await unblock()).to.deep.eq({ notResumedPaypalSubscriptionsCount: 0, notResumedVirtualCardsCount: 0 });
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
    });

    it('keeps the marker with the pause, so a card is never frozen without it', async () => {
      const virtualCard = await card();
      await block();
      expect((await virtualCard.reload()).data.frozenByHostBlock).to.be.a('string');
    });

    it('leaves a card that someone paused again while it was frozen', async () => {
      const virtualCard = await card();
      await block();
      await (await virtualCard.reload()).pause({ pauseReason: 'MANUAL' });
      resumeOnStripe.resetHistory();
      await unblock();

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);
      expect(resumeOnStripe.called).to.be.false;
    });

    it('leaves the cards that were paused before the block', async () => {
      const virtualCard = await card({ data: { status: VirtualCardStatus.INACTIVE, pauseReason: 'MANUAL' } });
      await block();
      await unblock();

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);
      expect(resumeOnStripe.called).to.be.false;
    });

    it('leaves the cards that the host paused again since', async () => {
      const virtualCard = await card();
      await block();
      await virtualCard.reload();
      await virtualCard.resume();
      await virtualCard.pause({ pauseReason: 'MANUAL' });
      resumeOnStripe.resetHistory();
      await unblock();

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);
      expect(resumeOnStripe.called).to.be.false;
    });

    it('puts cards back to waiting for receipts, so that uploading them reactivates the card', async () => {
      const virtualCard = await pausedForReceipts();
      // A charge older than 30 days is still missing its receipt
      sandbox.stub(models.Expense, 'findPendingCardCharges').resolves([{ id: 1 } as any]);
      await block();
      await unblock();

      await virtualCard.reload();
      expect(virtualCard.data).to.include({ status: VirtualCardStatus.INACTIVE, pauseReason: 'MISSING_RECEIPTS' });
      expect(resumeOnStripe.called).to.be.false;
    });

    it('resumes them if the receipts are no longer missing', async () => {
      const virtualCard = await pausedForReceipts();
      await block();
      await unblock();

      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
    });

    it('waits for the last block that applies to be lifted', async () => {
      const organization = await fakeOrganization({ admin: user, HostCollectiveId: host.id });
      const virtualCard = await card({ CollectiveId: organization.id });
      await block();
      await block({}, organization);

      await unblock();
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);
      await unblock(organization);
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.ACTIVE);
    });

    it('says how many cards Stripe could not resume', async () => {
      const virtualCard = await card();
      await block();
      resumeOnStripe.rejects(new Error('Stripe is down'));

      expect(await unblock()).to.include({ notResumedVirtualCardsCount: 1 });
      expect(await status(virtualCard)).to.eq(VirtualCardStatus.INACTIVE);
    });
  });

  describe('Host.blockableAccounts, activeVirtualCardsCount', () => {
    const count = async remoteUser => {
      const result = await graphqlQueryV2(
        countQuery,
        { host: host.slug, account: { legacyId: user.CollectiveId } },
        remoteUser,
      );
      return result.errors ? null : result.data.host.blockableAccounts[0].activeVirtualCardsCount;
    };

    it('counts the cards that blocking the account would freeze, for host admins only', async () => {
      await card();
      await card({ data: { status: VirtualCardStatus.INACTIVE, pauseReason: 'MANUAL' } });

      expect(await count(hostAdmin)).to.eq(1);
      expect(await count(user)).to.be.null;
    });
  });

  describe('while blocked', () => {
    beforeEach(async () => {
      await blockAccount(host, user.collective, 'Fraud', hostAdmin);
    });

    const errorOf = async (mutation, variables, remoteUser) => {
      const result = await graphqlQueryV2(mutation, variables, remoteUser);
      return result.errors?.[0]?.message;
    };

    it('refuses their card requests, without saying why', async () => {
      const message = await errorOf(requestCardMutation, { account: { legacyId: collective.id } }, user);

      expect(message).to.eq('This fiscal host cannot accept this transaction');
      expect(await models.VirtualCardRequest.count()).to.eq(0);
    });

    const newCard = () => ({ account: { legacyId: collective.id }, assignee: { legacyId: user.CollectiveId } });

    it('refuses to create a card for them', async () => {
      const createOnStripe = sandbox.stub(stripeVirtualCards, 'createVirtualCard');
      expect(await errorOf(createCardMutation, newCard(), hostAdmin)).to.eq(HOST_MESSAGE);
      expect(createOnStripe.called).to.be.false;
    });

    it('refuses to assign an existing card to them', async () => {
      const assignOnStripe = sandbox.stub(stripeVirtualCards, 'assignCardToCollective');
      expect(await errorOf(assignCardMutation, newCard(), hostAdmin)).to.eq(HOST_MESSAGE);
      expect(assignOnStripe.called).to.be.false;
    });

    it('refuses to hand them a card, without telling collective admins why', async () => {
      const virtualCard = await card({ UserId: collectiveAdmin.id });
      const variables = { virtualCard: { id: virtualCard.id }, assignee: { legacyId: user.CollectiveId } };

      expect(await errorOf(editCardMutation, variables, hostAdmin)).to.eq(HOST_MESSAGE);
      expect(await errorOf(editCardMutation, variables, collectiveAdmin)).to.eq(
        'This fiscal host cannot accept this transaction',
      );
      expect((await virtualCard.reload()).UserId).to.eq(collectiveAdmin.id);
    });

    it('still lets their card be renamed', async () => {
      const virtualCard = await card();
      const variables = {
        virtualCard: { id: virtualCard.id },
        name: 'Renamed',
        assignee: { legacyId: user.CollectiveId },
      };

      expect(await errorOf(editCardMutation, variables, hostAdmin)).to.not.exist;
    });
  });
});
