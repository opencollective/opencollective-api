import { expect } from 'chai';
import gql from 'fake-tag';

import models, { Collective, Conversation, User } from '../../../../../server/models';
import { fakeCollective, fakeComment, fakeUser } from '../../../../test-helpers/fake-data';
import { graphqlQueryV2, resetTestDB } from '../../../../utils';

const conversationQuery = gql`
  query Conversation($id: String!, $followersLimit: Int! = 10, $followersOffset: Int! = 0) {
    conversation(id: $id) {
      id
      title
      body {
        id
        html
        fromAccount {
          slug
          name
        }
        account {
          slug
        }
      }
      comments {
        totalCount
        nodes {
          id
          html
          fromAccount {
            slug
            name
          }
          account {
            slug
          }
        }
      }
      followers(limit: $followersLimit, offset: $followersOffset) {
        totalCount
        nodes {
          slug
          name
        }
      }
    }
  }
`;

describe('server/graphql/v2/object/Conversation', () => {
  let collective: Collective, conversation: Conversation;
  let privateProfileUser: User, publicProfileUser: User, otherPublicProfileUser: User, randomUser: User;

  before(async function () {
    this.timeout(60_000);
    await resetTestDB();

    collective = await fakeCollective();
    privateProfileUser = await fakeUser(undefined, { isPrivate: true, name: 'Private Profile' });
    publicProfileUser = await fakeUser(undefined, { name: 'Public Profile' });
    otherPublicProfileUser = await fakeUser(undefined, { name: 'Other Public Profile' });
    randomUser = await fakeUser();

    // The author of a conversation follows it
    conversation = await models.Conversation.createWithComment(
      privateProfileUser,
      collective,
      'A conversation',
      '<p>Root comment</p>',
    );

    for (const user of [privateProfileUser, publicProfileUser]) {
      await fakeComment({
        ConversationId: conversation.id,
        CollectiveId: collective.id,
        FromCollectiveId: user.CollectiveId,
        CreatedByUserId: user.id,
        html: `<p>Comment from ${user.collective.name}</p>`,
      });
    }

    await models.ConversationFollower.follow(publicProfileUser.id, conversation.id);
    await models.ConversationFollower.follow(otherPublicProfileUser.id, conversation.id);
  });

  const query = async (remoteUser: User | null, variables = {}) => {
    const result = await graphqlQueryV2(conversationQuery, { id: conversation.publicId, ...variables }, remoteUser);
    expect(result.errors).to.not.exist;
    return result.data.conversation;
  };

  describe('body and comments', () => {
    it('returns all the comments, with the authors who have a public profile', async () => {
      for (const remoteUser of [null, randomUser, publicProfileUser, privateProfileUser]) {
        const result = await query(remoteUser);
        expect(result.body.html).to.eq('<p>Root comment</p>');
        expect(result.body.account.slug).to.eq(collective.slug);
        expect(result.comments.totalCount).to.eq(2);
        expect(result.comments.nodes.map(comment => comment.html)).to.deep.eq([
          '<p>Comment from Private Profile</p>',
          '<p>Comment from Public Profile</p>',
        ]);
        expect(result.comments.nodes[1].fromAccount.slug).to.eq(publicProfileUser.collective.slug);
        expect(result.comments.nodes[1].fromAccount.name).to.eq('Public Profile');
        expect(result.comments.nodes[1].account.slug).to.eq(collective.slug);
      }
    });

    it('only returns the author of a comment to people who can see their profile', async () => {
      for (const remoteUser of [null, randomUser, publicProfileUser]) {
        const result = await query(remoteUser);
        expect(result.body.fromAccount).to.be.null;
        expect(result.comments.nodes[0].fromAccount).to.be.null;
      }
    });

    it('returns their own profile to the author of a comment', async () => {
      const result = await query(privateProfileUser);
      expect(result.body.fromAccount.slug).to.eq(privateProfileUser.collective.slug);
      expect(result.body.fromAccount.name).to.eq('Private Profile');
      expect(result.comments.nodes[0].fromAccount.slug).to.eq(privateProfileUser.collective.slug);
      expect(result.comments.nodes[0].fromAccount.name).to.eq('Private Profile');
    });
  });

  describe('followers', () => {
    const publicFollowers = () => [otherPublicProfileUser.collective.slug, publicProfileUser.collective.slug].sort();
    const getSlugs = result => result.followers.nodes.map(follower => follower.slug).sort();

    it('only returns the followers whose profile can be seen', async () => {
      for (const remoteUser of [null, randomUser, publicProfileUser]) {
        const result = await query(remoteUser);
        expect(getSlugs(result)).to.deep.eq(publicFollowers());
        expect(result.followers.totalCount).to.eq(2);
      }
    });

    it('returns their own profile to a follower', async () => {
      const result = await query(privateProfileUser);
      expect(getSlugs(result)).to.deep.eq([...publicFollowers(), privateProfileUser.collective.slug].sort());
      expect(result.followers.totalCount).to.eq(3);
    });

    it('counts and paginates the followers whose profile can be seen', async () => {
      const slugs = [];
      for (const followersOffset of [0, 1]) {
        const result = await query(null, { followersLimit: 1, followersOffset });
        expect(result.followers.totalCount).to.eq(2);
        expect(result.followers.nodes).to.have.length(1);
        slugs.push(result.followers.nodes[0].slug);
      }

      expect(slugs.sort()).to.deep.eq(publicFollowers());
      const lastPage = await query(null, { followersLimit: 1, followersOffset: 2 });
      expect(lastPage.followers.nodes).to.be.empty;
      expect(lastPage.followers.totalCount).to.eq(2);
    });
  });
});
