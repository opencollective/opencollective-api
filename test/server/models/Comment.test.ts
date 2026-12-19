import { expect } from 'chai';
import config from 'config';
import { v4 as uuid } from 'uuid';

import { getS3URL } from '../../../server/lib/awsS3';
import { sleep } from '../../../server/lib/utils';
import models from '../../../server/models';
import { newCollectiveWithHost, randEmail } from '../../stores';

let collective,
  user,
  validCommentParams: { CreatedByUserId: number; CollectiveId: number; FromCollectiveId: number; html: string },
  validConversationParams: {
    CreatedByUserId: number;
    CollectiveId: number;
    FromCollectiveId: number;
    title: string;
    summary: string;
    tags: string[];
  };

describe('server/models/Comment', () => {
  before(async () => {
    user = await models.User.createUserWithCollective({ email: randEmail(), name: 'CommentTester' });
    collective = (await newCollectiveWithHost()).collective;
    validCommentParams = {
      CreatedByUserId: user.id,
      CollectiveId: collective.id,
      FromCollectiveId: user.collective.id,
      html: 'A <b>nice</b> comment',
    };
    validConversationParams = {
      CreatedByUserId: user.id,
      CollectiveId: collective.id,
      FromCollectiveId: user.collective.id,
      title: 'A valid update title',
      summary: 'A <b>valid</b> update title',
      tags: ['opensource', 'test'],
    };
  });

  describe('delete', () => {
    it('Deletes the conversation when the root comment gets destroyed', async () => {
      // Create a conversation thread
      const conversation = await models.Conversation.create(validConversationParams);
      const rootComment = await models.Comment.create({ ...validCommentParams, ConversationId: conversation.id });
      await conversation.update({ RootCommentId: rootComment.id });
      const comments = await Promise.all([
        models.Comment.create({ ...validCommentParams, ConversationId: conversation.id }),
        models.Comment.create({ ...validCommentParams, ConversationId: conversation.id }),
        models.Comment.create({ ...validCommentParams, ConversationId: conversation.id }),
      ]);

      // Destroy the root comment, make sure everything gets deleted
      await sleep(50); // wait for all comment activities to be created
      await rootComment.destroy();

      await Promise.all(
        [conversation, rootComment, ...comments].map(async item => {
          const refreshedItem = await item.reload({ paranoid: false });
          expect(refreshedItem.deletedAt).to.exist;
        }),
      );
    });
  });

  describe('edit', () => {
    it('Edit the conversation summary the root comment gets edited', async () => {
      // Create a conversation thread
      const conversation = await models.Conversation.create(validConversationParams);
      const rootComment = await models.Comment.create({ ...validCommentParams, ConversationId: conversation.id });
      await conversation.update({ RootCommentId: rootComment.id });

      // Destroy the root comment, make sure everything gets updated
      await rootComment.update({ html: 'Wow they <b>EDITED</b> me!!' });
      await conversation.reload();
      expect(conversation.summary).to.eq('Wow they <b>EDITED</b> me!!');
    });
  });

  describe('html', () => {
    let commentParams: typeof validCommentParams & { ConversationId: number };
    const uploadedImageUrl = () => getS3URL(config.aws.s3.bucket, `comment/${uuid()}/image.png`);

    before(async () => {
      const conversation = await models.Conversation.create(validConversationParams);
      commentParams = { ...validCommentParams, ConversationId: conversation.id };
    });

    it('keeps images uploaded to Open Collective', async () => {
      const imageUrl = uploadedImageUrl();
      const comment = await models.Comment.create({
        ...commentParams,
        html: `<p>Receipt</p><figure><img src="${imageUrl}" alt="receipt" /></figure>`,
      });
      expect(comment.html).to.eq(`<p>Receipt</p><figure><img src="${imageUrl}" alt="receipt" /></figure>`);
    });

    it('removes images hosted elsewhere, on create and on update', async () => {
      const comment = await models.Comment.create({
        ...commentParams,
        html: '<p>Hello</p><img src="https://example.com/a.png" />',
      });
      expect(comment.html).to.eq('<p>Hello</p>');

      await comment.update({ html: '<p>Edited</p><img src="https://example.com/b.png" />' });
      await comment.reload();
      expect(comment.html).to.eq('<p>Edited</p>');
    });

    it('rejects a comment left empty once its images are removed', async () => {
      await expect(
        models.Comment.create({ ...commentParams, html: '<img src="https://example.com/a.png" />' }),
      ).to.be.rejectedWith('Comment is empty');

      // Editing the root comment of a conversation keeps both the comment and the conversation summary
      const conversation = await models.Conversation.create(validConversationParams);
      const rootComment = await models.Comment.create({ ...commentParams, ConversationId: conversation.id });
      await conversation.update({ RootCommentId: rootComment.id });
      const summaryBefore = conversation.summary;
      await expect(rootComment.update({ html: '<img src="https://example.com/a.png" />' })).to.be.rejectedWith(
        'Comment is empty',
      );
      await rootComment.reload();
      await conversation.reload();
      expect(rootComment.html).to.eq(validCommentParams.html);
      expect(conversation.summary).to.eq(summaryBefore);
    });

    it('keeps links', async () => {
      const comment = await models.Comment.create({
        ...commentParams,
        html: '<p>See <a href="https://github.com/opencollective">the doc</a></p>',
      });
      expect(comment.html).to.eq('<p>See <a href="https://github.com/opencollective">the doc</a></p>');
    });
  });
});
