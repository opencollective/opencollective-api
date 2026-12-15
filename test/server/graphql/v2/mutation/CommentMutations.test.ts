import { expect } from 'chai';
import config from 'config';
import gql from 'fake-tag';
import { describe, it } from 'mocha';
import { assert, createSandbox, SinonSandbox, SinonSpy } from 'sinon';
import { v4 as uuid } from 'uuid';

import { roles } from '../../../../../server/constants';
import ActivityTypes from '../../../../../server/constants/activities';
import ExpenseStatuses from '../../../../../server/constants/expense-status';
import { idDecode, idEncode } from '../../../../../server/graphql/v2/identifiers';
import { getS3URL } from '../../../../../server/lib/awsS3';
import { sessionCache } from '../../../../../server/lib/cache';
import emailLib from '../../../../../server/lib/email';
import { EntityPublicId, EntityShortIdPrefix } from '../../../../../server/lib/permalink/entity-map';
import models, { Collective, Comment, Conversation, Expense, User } from '../../../../../server/models';
import { CommentMainRole, CommentType } from '../../../../../server/models/Comment';
import { UPDATE_NOTIFICATION_AUDIENCE } from '../../../../../server/models/Update';
import {
  fakeActiveHost,
  fakeCollective,
  fakeComment,
  fakeConversation,
  fakeExpense,
  fakeHostApplication,
  fakeMember,
  FakeOrder,
  fakeOrder,
  fakeProject,
  fakeUpdate,
  fakeUser,
} from '../../../../test-helpers/fake-data';
import * as utils from '../../../../utils';

describe('test/server/graphql/v2/mutation/CommentMutations', () => {
  let validCommentData: { html: string; expense: { legacyId: number } },
    collective: Collective,
    expense: Expense,
    admin: User,
    hostAdmin: User,
    expenseSubmitter: User,
    host: Collective;

  before(async () => {
    await utils.resetTestDB();
    admin = await fakeUser(undefined, { name: 'The Collective Admin' });
    hostAdmin = await fakeUser(undefined, { name: 'The Host Admin' });
    expenseSubmitter = await fakeUser(undefined, { name: 'The Expense Submitter' });
    host = await fakeActiveHost({ name: 'Test Host', admin: hostAdmin.collective });
    collective = await fakeCollective({ admin: admin.collective, HostCollectiveId: host.id });
    expense = await fakeExpense({
      FromCollectiveId: expenseSubmitter.CollectiveId,
      UserId: expenseSubmitter.id,
      CollectiveId: collective.id,
      description: 'Test expense mutations',
    });
    validCommentData = {
      html: '<p>This is the <strong>comment</strong></p>',
      expense: { legacyId: expense.id },
    };
  });

  describe('create a comment', () => {
    let sandbox: SinonSandbox, sendEmailSpy: SinonSpy;
    const createCommentMutation = gql`
      mutation CreateComment($comment: CommentCreateInput!) {
        createComment(comment: $comment) {
          id
          html
        }
      }
    `;

    beforeEach(() => {
      sandbox = createSandbox();
      sendEmailSpy = sandbox.spy(emailLib, 'sendMessage');
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('fails if not authenticated', async () => {
      const result = await utils.graphqlQueryV2(createCommentMutation, { comment: validCommentData });
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].message).to.equal('You must be logged in to create a comment');
    });

    it('creates a comment & sends an email', async () => {
      const parentCollective = await fakeCollective({
        name: 'The P@rent Collective',
        admin: admin,
        HostCollectiveId: host.id,
      });
      const project = await fakeProject({
        name: 'The Pr0ject',
        ParentCollectiveId: parentCollective.id,
        HostCollectiveId: host.id,
      });
      const anotherProjectAdmin = await fakeUser();
      await project.addUserWithRole(anotherProjectAdmin, roles.ADMIN);
      const payee = await fakeUser(undefined, { name: 'The Payee' });
      const expense = await fakeExpense({
        FromCollectiveId: payee.CollectiveId,
        UserId: expenseSubmitter.id,
        CollectiveId: project.id,
        description: 'Test expense mutations',
      });
      const commentData = {
        ...validCommentData,
        expense: { legacyId: expense.id },
      };

      const result = await utils.graphqlQueryV2(createCommentMutation, { comment: commentData }, anotherProjectAdmin);
      utils.expectNoErrorsFromResult(result);
      const createdComment = result.data.createComment;
      expect(createdComment.html).to.equal('<p>This is the <strong>comment</strong></p>');

      // Creates the activity
      const activity = (await models.Activity.findOne({
        where: { type: ActivityTypes.EXPENSE_COMMENT_CREATED, ExpenseId: expense.id },
      }))!;
      expect(activity).to.exist;
      expect(activity.data.CommentId).to.equal(idDecode(createdComment.id, 'comment'));
      expect(activity.data.expense.description).to.equal(expense.description);
      expect(activity.data.collective.name).to.equal(project.name);
      expect(activity.data.fromCollective.name).to.equal(payee.collective!.name);
      expect(activity.FromCollectiveId).to.equal(anotherProjectAdmin.CollectiveId);

      // Sends an email
      await utils.waitForCondition(() => sendEmailSpy.callCount === 4);
      expect(sendEmailSpy.callCount).to.equal(4);
      const expectedTitle = `${project.name}: New comment on expense ${expense.description} by ${anotherProjectAdmin.collective!.name}`;
      assert.calledWithMatch(sendEmailSpy, hostAdmin.email, expectedTitle);
      assert.calledWithMatch(sendEmailSpy, admin.email, expectedTitle);
      assert.calledWithMatch(sendEmailSpy, expenseSubmitter.email, expectedTitle);
      assert.calledWithMatch(sendEmailSpy, payee.email, expectedTitle);

      // General fields
      expect(sendEmailSpy.args[0][2]).to.include('Expense Info');
      expect(sendEmailSpy.args[0][3].text).to.include('Fiscal Host: Test Host');
      expect(sendEmailSpy.args[0][3].text).to.include('Collective: The P@rent Collective → The Pr0ject');
      expect(sendEmailSpy.args[0][3].text).to.include('Payee: The Payee');
      expect(sendEmailSpy.args[0][3].text).to.include('Status: Pending');
    });

    it('creates private notes without notifying users out of context', async () => {
      const anotherHostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: anotherHostAdmin.CollectiveId, role: roles.ADMIN });
      const result = await utils.graphqlQueryV2(
        createCommentMutation,
        { comment: { ...validCommentData, type: CommentType.PRIVATE_NOTE } },
        hostAdmin,
      );
      utils.expectNoErrorsFromResult(result);
      const createdComment = result.data.createComment;
      expect(createdComment.html).to.equal('<p>This is the <strong>comment</strong></p>');

      // Creates the activity
      const activity = (await models.Activity.findOne({
        where: { type: ActivityTypes.EXPENSE_COMMENT_CREATED, ExpenseId: expense.id },
        order: [['createdAt', 'DESC']],
      }))!;
      expect(activity).to.exist;
      expect(activity.data.CommentId).to.equal(idDecode(createdComment.id, 'comment'));
      expect(activity.data.comment.type).to.equal(CommentType.PRIVATE_NOTE);

      // Sends an email
      await utils.waitForCondition(() => sendEmailSpy.callCount === 1);
      const expectedTitle = `${collective.name}: New comment on expense ${expense.description} by ${hostAdmin.collective!.name}`;
      assert.neverCalledWithMatch(sendEmailSpy, admin.email);
      assert.neverCalledWithMatch(sendEmailSpy, expenseSubmitter.email);
      assert.calledWithMatch(sendEmailSpy, anotherHostAdmin.email, expectedTitle);
    });

    it('creates a host application comment from the applicant and notifies the host admin', async () => {
      const host = await fakeActiveHost();
      const hostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: hostAdmin.CollectiveId, role: roles.ADMIN });

      const collectiveAdmin = await fakeUser();
      const applyingCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        isActive: false,
        approvedAt: null,
      });
      const hostApplication = await fakeHostApplication({
        CollectiveId: applyingCollective.id,
        HostCollectiveId: host.id,
      });

      const hostApplicationCommentInput = {
        html: '<p>Host application comment</p>',
        hostApplication: { id: idEncode(hostApplication.id, 'host-application') },
      };

      const result = await utils.graphqlQueryV2(
        createCommentMutation,
        { comment: hostApplicationCommentInput },
        collectiveAdmin,
      );
      utils.expectNoErrorsFromResult(result);
      const createdComment = result.data.createComment;
      expect(createdComment.html).to.equal('<p>Host application comment</p>');

      const commentId = idDecode(createdComment.id, 'comment');

      const activity = (await models.Activity.findOne({
        where: {
          type: ActivityTypes.HOST_APPLICATION_COMMENT_CREATED,
        },
        order: [['createdAt', 'DESC']],
      }))!;

      expect(activity).to.exist;
      expect(activity.data.CommentId).to.equal(commentId);
      expect(activity.data.HostApplicationId).to.equal(hostApplication.id);
      expect(activity.data.host.id).to.equal(host.id);
      expect(activity.data.collective.id).to.equal(applyingCollective.id);

      await utils.waitForCondition(() => sendEmailSpy.callCount > 0);
      expect(sendEmailSpy.callCount).to.be.greaterThan(0);

      const isHostAdminEmailSent = sendEmailSpy
        .getCalls()
        .some(
          call => call.args[0] === hostAdmin.email && call.lastArg.template === 'host.application.comment.created.host',
        );
      expect(isHostAdminEmailSent).to.be.true;
    });

    it('creates a host application comment from the host admin and notifies the collective admin', async () => {
      const host = await fakeActiveHost();
      const hostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: hostAdmin.CollectiveId, role: roles.ADMIN });

      const collectiveAdmin = await fakeUser();
      const applyingCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        isActive: false,
        approvedAt: null,
      });
      const hostApplication = await fakeHostApplication({
        CollectiveId: applyingCollective.id,
        HostCollectiveId: host.id,
      });

      const hostApplicationCommentInput = {
        html: '<p>Host application comment from host admin</p>',
        hostApplication: { id: idEncode(hostApplication.id, 'host-application') },
      };

      const result = await utils.graphqlQueryV2(
        createCommentMutation,
        { comment: hostApplicationCommentInput },
        hostAdmin,
      );
      utils.expectNoErrorsFromResult(result);
      const createdComment = result.data.createComment;
      expect(createdComment.html).to.equal('<p>Host application comment from host admin</p>');

      const commentId = idDecode(createdComment.id, 'comment');

      const activity = (await models.Activity.findOne({
        where: {
          type: ActivityTypes.HOST_APPLICATION_COMMENT_CREATED,
        },
        order: [['createdAt', 'DESC']],
      }))!;

      expect(activity).to.exist;
      expect(activity.data.CommentId).to.equal(commentId);
      expect(activity.data.HostApplicationId).to.equal(hostApplication.id);
      expect(activity.data.host.id).to.equal(host.id);
      expect(activity.data.collective.id).to.equal(applyingCollective.id);

      await utils.waitForCondition(() => sendEmailSpy.callCount > 0);
      expect(sendEmailSpy.callCount).to.be.greaterThan(0);

      const isCollectiveAdminEmailSent = sendEmailSpy
        .getCalls()
        .some(
          call => call.args[0] === collectiveAdmin.email && call.args[1].includes('New message about your application'),
        );
      expect(isCollectiveAdminEmailSent).to.be.true;
    });

    it('creates a host application PRIVATE_NOTE and does not notify the applicant admin', async () => {
      const host = await fakeActiveHost();
      const hostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: hostAdmin.CollectiveId, role: roles.ADMIN });
      const anotherHostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: anotherHostAdmin.CollectiveId, role: roles.ADMIN });

      const collectiveAdmin = await fakeUser();
      const applyingCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        isActive: false,
        approvedAt: null,
      });
      const hostApplication = await fakeHostApplication({
        CollectiveId: applyingCollective.id,
        HostCollectiveId: host.id,
      });

      const result = await utils.graphqlQueryV2(
        createCommentMutation,
        {
          comment: {
            html: '<p>Host private note</p>',
            type: CommentType.PRIVATE_NOTE,
            hostApplication: { id: idEncode(hostApplication.id, 'host-application') },
          },
        },
        hostAdmin,
      );
      utils.expectNoErrorsFromResult(result);

      await utils.waitForCondition(() => sendEmailSpy.callCount > 0);
      assert.neverCalledWithMatch(sendEmailSpy, collectiveAdmin.email);
      const isOtherHostAdminEmailSent = sendEmailSpy
        .getCalls()
        .some(
          call =>
            call.args[0] === anotherHostAdmin.email &&
            call.lastArg.template === 'host.application.comment.created.host',
        );
      expect(isOtherHostAdminEmailSent).to.be.true;
    });
    it('only keeps images uploaded to Open Collective', async () => {
      const uploadedImageUrl = getS3URL(config.aws.s3.bucket, `comment/${uuid()}/receipt.png`);
      const html = `<p>See <a href="https://github.com/opencollective">the doc</a></p><img src="https://example.com/a.png" /><figure><img src="${uploadedImageUrl}" /></figure>`;
      const result = await utils.graphqlQueryV2(
        createCommentMutation,
        { comment: { ...validCommentData, html } },
        expenseSubmitter,
      );
      utils.expectNoErrorsFromResult(result);
      expect(result.data.createComment.html).to.equal(
        `<p>See <a href="https://github.com/opencollective">the doc</a></p><figure><img src="${uploadedImageUrl}" /></figure>`,
      );
    });
  });

  describe('host application PRIVATE_NOTE edit and delete', () => {
    const editCommentMutation = gql`
      mutation EditComment($comment: CommentUpdateInput!) {
        editComment(comment: $comment) {
          id
          html
        }
      }
    `;
    const deleteCommentMutation = gql`
      mutation DeleteComment($id: String!) {
        deleteComment(id: $id) {
          id
        }
      }
    `;

    it('prevents applicant admin from editing or deleting a host application PRIVATE_NOTE', async () => {
      const host = await fakeActiveHost();
      const hostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: hostAdmin.CollectiveId, role: roles.ADMIN });

      const collectiveAdmin = await fakeUser();
      const applyingCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        isActive: false,
        approvedAt: null,
      });
      const hostApplication = await fakeHostApplication({
        CollectiveId: applyingCollective.id,
        HostCollectiveId: host.id,
      });
      const privateNote = await fakeComment({
        HostApplicationId: hostApplication.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        CollectiveId: applyingCollective.id,
        CreatedByUserId: hostAdmin.id,
        type: CommentType.PRIVATE_NOTE,
        html: '<p>Host private note</p>',
      });

      const editResult = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(privateNote.id, 'comment'), html: '<p>Applicant overwrite</p>' } },
        collectiveAdmin,
      );
      expect(editResult.errors).to.exist;
      expect(editResult.errors![0].message).to.equal('You need to be a host admin to edit or delete this comment');

      const deleteResult = await utils.graphqlQueryV2(
        deleteCommentMutation,
        { id: idEncode(privateNote.id, 'comment') },
        collectiveAdmin,
      );
      expect(deleteResult.errors).to.exist;
      expect(deleteResult.errors![0].message).to.equal('You need to be a host admin to edit or delete this comment');
    });

    it('allows host admin to edit a host application PRIVATE_NOTE', async () => {
      const host = await fakeActiveHost();
      const hostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: hostAdmin.CollectiveId, role: roles.ADMIN });

      const collectiveAdmin = await fakeUser();
      const applyingCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        isActive: false,
        approvedAt: null,
      });
      const hostApplication = await fakeHostApplication({
        CollectiveId: applyingCollective.id,
        HostCollectiveId: host.id,
      });
      const privateNote = await fakeComment({
        HostApplicationId: hostApplication.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        CollectiveId: applyingCollective.id,
        CreatedByUserId: hostAdmin.id,
        type: CommentType.PRIVATE_NOTE,
        html: '<p>Host private note</p>',
      });

      const html = '<p>Updated host private note</p>';
      const editResult = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(privateNote.id, 'comment'), html } },
        hostAdmin,
      );
      utils.expectNoErrorsFromResult(editResult);
      expect(editResult.data.editComment.html).to.equal(html);
    });
  });

  describe('expense PRIVATE_NOTE edit and delete', () => {
    const editCommentMutation = gql`
      mutation EditComment($comment: CommentUpdateInput!) {
        editComment(comment: $comment) {
          id
          html
        }
      }
    `;
    const deleteCommentMutation = gql`
      mutation DeleteComment($id: String!) {
        deleteComment(id: $id) {
          id
        }
      }
    `;

    it('prevents collective admin from editing or deleting an expense PRIVATE_NOTE', async () => {
      const host = await fakeActiveHost();
      const hostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: hostAdmin.CollectiveId, role: roles.ADMIN });

      const collectiveAdmin = await fakeUser();
      const hostedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
      });
      const expense = await fakeExpense({
        CollectiveId: hostedCollective.id,
        status: ExpenseStatuses.APPROVED,
      });
      const privateNote = await fakeComment({
        ExpenseId: expense.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        CollectiveId: hostedCollective.id,
        CreatedByUserId: hostAdmin.id,
        type: CommentType.PRIVATE_NOTE,
        html: '<p>Host private expense note</p>',
      });

      const editResult = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(privateNote.id, 'comment'), html: '<p>Collective overwrite</p>' } },
        collectiveAdmin,
      );
      expect(editResult.errors).to.exist;
      expect(editResult.errors![0].message).to.equal('You need to be a host admin to edit or delete this comment');

      const deleteResult = await utils.graphqlQueryV2(
        deleteCommentMutation,
        { id: idEncode(privateNote.id, 'comment') },
        collectiveAdmin,
      );
      expect(deleteResult.errors).to.exist;
      expect(deleteResult.errors![0].message).to.equal('You need to be a host admin to edit or delete this comment');
    });

    it('allows host admin to edit an expense PRIVATE_NOTE', async () => {
      const host = await fakeActiveHost();
      const hostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: hostAdmin.CollectiveId, role: roles.ADMIN });

      const collectiveAdmin = await fakeUser();
      const hostedCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
      });
      const expense = await fakeExpense({
        CollectiveId: hostedCollective.id,
        status: ExpenseStatuses.APPROVED,
      });
      const privateNote = await fakeComment({
        ExpenseId: expense.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        CollectiveId: hostedCollective.id,
        CreatedByUserId: hostAdmin.id,
        type: CommentType.PRIVATE_NOTE,
        html: '<p>Host private expense note</p>',
      });

      const html = '<p>Updated host private expense note</p>';
      const editResult = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(privateNote.id, 'comment'), html } },
        hostAdmin,
      );
      utils.expectNoErrorsFromResult(editResult);
      expect(editResult.data.editComment.html).to.equal(html);
    });
  });

  describe('private notes of an account that applied to a new host', () => {
    const editCommentMutation = gql`
      mutation EditComment($comment: CommentUpdateInput!) {
        editComment(comment: $comment) {
          id
          html
        }
      }
    `;
    const deleteCommentMutation = gql`
      mutation DeleteComment($id: String!) {
        deleteComment(id: $id) {
          id
        }
      }
    `;
    const hostAdminError = 'You need to be a host admin to edit or delete this comment';

    let previousHostAdmin: User, newHostAdmin: User, collectiveAdmin: User;
    let account: Collective, newHost: Collective, previousHost: Collective;
    let unpaidExpense: Expense, paidExpense: Expense, order: FakeOrder;

    const fakePrivateNote = (entity: { ExpenseId?: number; OrderId?: number }) =>
      fakeComment({
        ...entity,
        FromCollectiveId: previousHostAdmin.CollectiveId,
        CollectiveId: account.id,
        CreatedByUserId: previousHostAdmin.id,
        type: CommentType.PRIVATE_NOTE,
        html: '<p>Host private note</p>',
      });

    const expectCanEditAndDelete = async (comment: Comment, user: User) => {
      const id = idEncode(comment.id, 'comment');
      const html = '<p>Edited private note</p>';
      const editResult = await utils.graphqlQueryV2(editCommentMutation, { comment: { id, html } }, user);
      utils.expectNoErrorsFromResult(editResult);
      expect(editResult.data.editComment.html).to.equal(html);
      const deleteResult = await utils.graphqlQueryV2(deleteCommentMutation, { id }, user);
      utils.expectNoErrorsFromResult(deleteResult);
      expect(await models.Comment.findByPk(comment.id)).to.be.null;
    };

    const expectCannotEditOrDelete = async (comment: Comment, user: User) => {
      const id = idEncode(comment.id, 'comment');
      const editResult = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id, html: '<p>Edited private note</p>' } },
        user,
      );
      expect(editResult.errors).to.exist;
      expect(editResult.errors![0].message).to.equal(hostAdminError);
      const deleteResult = await utils.graphqlQueryV2(deleteCommentMutation, { id }, user);
      expect(deleteResult.errors).to.exist;
      expect(deleteResult.errors![0].message).to.equal(hostAdminError);
      await comment.reload();
      expect(comment.html).to.equal('<p>Host private note</p>');
    };

    beforeEach(async () => {
      previousHostAdmin = await fakeUser();
      newHostAdmin = await fakeUser();
      collectiveAdmin = await fakeUser();
      previousHost = await fakeActiveHost({ admin: previousHostAdmin });
      newHost = await fakeActiveHost({ admin: newHostAdmin, settings: { apply: true } });
      account = await fakeCollective({ HostCollectiveId: previousHost.id, admin: collectiveAdmin });
      unpaidExpense = await fakeExpense({
        CollectiveId: account.id,
        HostCollectiveId: previousHost.id,
        status: ExpenseStatuses.APPROVED,
      });
      paidExpense = await fakeExpense({
        CollectiveId: account.id,
        HostCollectiveId: previousHost.id,
        status: ExpenseStatuses.PAID,
      });
      order = await fakeOrder({ CollectiveId: account.id });

      // The account leaves its host and applies to a new one, which has not approved it yet
      await account.changeHost(newHost.id, collectiveAdmin);
      await account.reload();
      expect(account.HostCollectiveId).to.equal(newHost.id);
      expect(account.approvedAt).to.be.null;
      expect(account.isActive).to.be.false;
      await unpaidExpense.reload();
      expect(unpaidExpense.HostCollectiveId).to.be.null;
    });

    it('only admins of an approved host can edit or delete private notes on expenses', async () => {
      const note = await fakePrivateNote({ ExpenseId: unpaidExpense.id });
      await expectCannotEditOrDelete(note, newHostAdmin);
      await expectCannotEditOrDelete(note, previousHostAdmin);

      await account.update({ approvedAt: new Date(), isActive: true });
      await expectCanEditAndDelete(note, newHostAdmin);
    });

    it('only admins of an approved host can edit or delete private notes on orders', async () => {
      const note = await fakePrivateNote({ OrderId: order.id });
      await expectCannotEditOrDelete(note, newHostAdmin);
      await expectCannotEditOrDelete(note, previousHostAdmin);

      await account.update({ approvedAt: new Date(), isActive: true });
      await expectCanEditAndDelete(note, newHostAdmin);
    });

    it('private notes on expenses paid by the previous host stay editable by its admins', async () => {
      const note = await fakePrivateNote({ ExpenseId: paidExpense.id });
      await expectCannotEditOrDelete(note, newHostAdmin);
      await expectCanEditAndDelete(note, previousHostAdmin);
    });
  });

  describe('comment types per entity', () => {
    const createCommentMutation = gql`
      mutation CreateComment($comment: CommentCreateInput!) {
        createComment(comment: $comment) {
          id
          type
        }
      }
    `;

    let typesHost: Collective, typesHostAdmin: User, typesCollective: Collective, typesCollectiveAdmin: User;

    before(async () => {
      typesHostAdmin = await fakeUser();
      typesHost = await fakeActiveHost({ admin: typesHostAdmin });
      typesCollectiveAdmin = await fakeUser();
      typesCollective = await fakeCollective({ HostCollectiveId: typesHost.id, admin: typesCollectiveAdmin });
    });

    describe('private notes are only allowed on expenses, orders and host applications', () => {
      it('cannot create a private note on an update', async () => {
        const update = await fakeUpdate({
          CollectiveId: typesCollective.id,
          FromCollectiveId: typesCollectiveAdmin.CollectiveId,
          CreatedByUserId: typesCollectiveAdmin.id,
          publishedAt: new Date(),
          isPrivate: false,
        });

        for (const user of [await fakeUser(), typesCollectiveAdmin, typesHostAdmin]) {
          const result = await utils.graphqlQueryV2(
            createCommentMutation,
            {
              comment: {
                html: '<p>note</p>',
                type: CommentType.PRIVATE_NOTE,
                update: { id: idEncode(update.id, 'update') },
              },
            },
            user,
          );
          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.equal('Private notes are not allowed on updates');
        }

        expect(await models.Comment.count({ where: { UpdateId: update.id } })).to.equal(0);
      });

      it('cannot create a private note on a conversation', async () => {
        const conversation = await fakeConversation({ CollectiveId: typesCollective.id });
        const commentsBefore = await models.Comment.count({ where: { ConversationId: conversation.id } });

        for (const user of [await fakeUser(), typesCollectiveAdmin, typesHostAdmin]) {
          const result = await utils.graphqlQueryV2(
            createCommentMutation,
            {
              comment: {
                html: '<p>note</p>',
                type: CommentType.PRIVATE_NOTE,
                conversation: { legacyId: conversation.id },
              },
            },
            user,
          );
          expect(result.errors).to.exist;
          expect(result.errors[0].message).to.equal('Private notes are not allowed on conversations');
        }

        expect(await models.Comment.count({ where: { ConversationId: conversation.id } })).to.equal(commentsBefore);
      });

      it('can still create a private note on an expense, an order and a host application', async () => {
        const expense = await fakeExpense({ CollectiveId: typesCollective.id });
        const order = await fakeOrder({ CollectiveId: typesCollective.id });
        const applyingCollective = await fakeCollective({
          HostCollectiveId: typesHost.id,
          isActive: false,
          approvedAt: null,
        });
        const hostApplication = await fakeHostApplication({
          CollectiveId: applyingCollective.id,
          HostCollectiveId: typesHost.id,
        });

        for (const target of [
          { expense: { legacyId: expense.id } },
          { order: { legacyId: order.id } },
          { hostApplication: { id: idEncode(hostApplication.id, 'host-application') } },
        ]) {
          const result = await utils.graphqlQueryV2(
            createCommentMutation,
            { comment: { html: '<p>note</p>', type: CommentType.PRIVATE_NOTE, ...target } },
            typesHostAdmin,
          );
          utils.expectNoErrorsFromResult(result);
          expect(result.data.createComment.type).to.equal(CommentType.PRIVATE_NOTE);
        }
      });
    });

    it('can still create regular comments on updates and conversations', async () => {
      const update = await fakeUpdate({
        CollectiveId: typesCollective.id,
        FromCollectiveId: typesCollectiveAdmin.CollectiveId,
        CreatedByUserId: typesCollectiveAdmin.id,
        publishedAt: new Date(),
        isPrivate: false,
      });
      const conversation = await fakeConversation({ CollectiveId: typesCollective.id });

      for (const target of [
        { update: { id: idEncode(update.id, 'update') } },
        { conversation: { legacyId: conversation.id } },
      ]) {
        for (const type of [undefined, CommentType.COMMENT]) {
          const result = await utils.graphqlQueryV2(
            createCommentMutation,
            { comment: { html: '<p>comment</p>', type, ...target } },
            await fakeUser(),
          );
          utils.expectNoErrorsFromResult(result);
          expect(result.data.createComment.type).to.equal(CommentType.COMMENT);
        }
      }
    });
  });

  describe('comments on private updates of an account with a pending host application', () => {
    const createCommentMutation = gql`
      mutation CreateComment($comment: CommentCreateInput!) {
        createComment(comment: $comment) {
          id
        }
      }
    `;

    it('only admins of an approved host can comment on private updates', async () => {
      const host = await fakeActiveHost();
      const hostAdmin = await fakeUser();
      await fakeMember({ CollectiveId: host.id, MemberCollectiveId: hostAdmin.CollectiveId, role: roles.ADMIN });
      const collectiveAdmin = await fakeUser();
      const pendingCollective = await fakeCollective({
        HostCollectiveId: host.id,
        admin: collectiveAdmin,
        isActive: false,
        approvedAt: null,
      });
      const approvedCollective = await fakeCollective({ HostCollectiveId: host.id, admin: collectiveAdmin });

      for (const audience of [
        UPDATE_NOTIFICATION_AUDIENCE.FINANCIAL_CONTRIBUTORS,
        UPDATE_NOTIFICATION_AUDIENCE.COLLECTIVE_ADMINS,
        UPDATE_NOTIFICATION_AUDIENCE.ALL,
      ]) {
        for (const [account, canComment] of [
          [pendingCollective, false],
          [approvedCollective, true],
        ] as const) {
          const update = await fakeUpdate({
            CollectiveId: account.id,
            FromCollectiveId: collectiveAdmin.CollectiveId,
            CreatedByUserId: collectiveAdmin.id,
            publishedAt: new Date(),
            isPrivate: true,
            notificationAudience: audience,
          });
          const comment = { html: '<p>comment</p>', update: { id: idEncode(update.id, 'update') } };
          const hostAdminResult = await utils.graphqlQueryV2(createCommentMutation, { comment }, hostAdmin);
          if (canComment) {
            utils.expectNoErrorsFromResult(hostAdminResult);
          } else {
            expect(hostAdminResult.errors, audience).to.exist;
            expect(hostAdminResult.errors[0].message).to.equal(
              'You do not have the permission to post comments on this update',
            );
          }

          // Collective admins can always comment
          const adminResult = await utils.graphqlQueryV2(createCommentMutation, { comment }, collectiveAdmin);
          utils.expectNoErrorsFromResult(adminResult);
        }
      }
    });
  });

  describe('mainCommenterRole on createComment (snapshot at creation)', () => {
    const createCommentMutation = gql`
      mutation CreateCommentForRoleTest($comment: CommentCreateInput!) {
        createComment(comment: $comment) {
          id
        }
      }
    `;

    const html = '<p>role test</p>';

    const expectCommentRole = async (commentId: string, expected: CommentMainRole) => {
      const row = (await models.Comment.findByPk(idDecode(commentId, 'comment')))!;
      expect(row).to.exist;
      expect(row.mainCommenterRole).to.equal(expected);
    };

    describe('expense', () => {
      it('sets HOST_ADMIN when a fiscal host admin comments', async () => {
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, expense: { legacyId: expense.id } } },
          hostAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.HOST_ADMIN);
      });

      it('sets COLLECTIVE_ADMIN when an admin of the expense collective comments', async () => {
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, expense: { legacyId: expense.id } } },
          admin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.COLLECTIVE_ADMIN);
      });

      it('prefers HOST_ADMIN over COLLECTIVE_ADMIN when the user is admin of both the host and the collective', async () => {
        const dualHost = await fakeActiveHost();
        const dualHostAdmin = await fakeUser();
        await fakeMember({
          CollectiveId: dualHost.id,
          MemberCollectiveId: dualHostAdmin.CollectiveId,
          role: roles.ADMIN,
        });
        const dualCollective = await fakeCollective({ HostCollectiveId: dualHost.id });
        await fakeMember({
          CollectiveId: dualCollective.id,
          MemberCollectiveId: dualHostAdmin.CollectiveId,
          role: roles.ADMIN,
        });
        const otherUser = await fakeUser();
        const dualExpense = await fakeExpense({
          CollectiveId: dualCollective.id,
          FromCollectiveId: otherUser.CollectiveId,
          UserId: otherUser.id,
          HostCollectiveId: dualHost.id,
          items: [],
          status: ExpenseStatuses.PENDING,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, expense: { legacyId: dualExpense.id } } },
          dualHostAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.HOST_ADMIN);
      });

      it('sets FROM_COLLECTIVE_ADMIN when an admin of the payee (FromCollectiveId) comments', async () => {
        const payeeAdmin = await fakeUser();
        const payeeCollective = await fakeCollective({ admin: payeeAdmin });
        const payeeExpense = await fakeExpense({
          CollectiveId: collective.id,
          FromCollectiveId: payeeCollective.id,
          UserId: expenseSubmitter.id,
          description: 'Payee admin comment role',
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, expense: { legacyId: payeeExpense.id } } },
          payeeAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.FROM_COLLECTIVE_ADMIN);
      });

      it('sets SUBMITTER when the expense submitter comments and is not admin of the payee collective', async () => {
        const orgAdmin = await fakeUser();
        const payeeOrg = await fakeCollective({ admin: orgAdmin });
        const submitterOnly = await fakeUser();
        const submitterExpense = await fakeExpense({
          CollectiveId: collective.id,
          FromCollectiveId: payeeOrg.id,
          UserId: submitterOnly.id,
          description: 'Submitter-only role test',
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, expense: { legacyId: submitterExpense.id } } },
          submitterOnly,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.SUBMITTER);
      });

      it('prefers FROM_COLLECTIVE_ADMIN over SUBMITTER when the submitter is also payee admin', async () => {
        const payeeAdmin = await fakeUser();
        const payeeCollective = await fakeCollective({ admin: payeeAdmin });
        const dualExpense = await fakeExpense({
          CollectiveId: collective.id,
          FromCollectiveId: payeeCollective.id,
          UserId: payeeAdmin.id,
          description: 'Payee admin is submitter',
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, expense: { legacyId: dualExpense.id } } },
          payeeAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.FROM_COLLECTIVE_ADMIN);
      });

      it('sets PUBLIC when a collective accountant comments (no higher-priority role)', async () => {
        const accountant = await fakeUser();
        await fakeMember({
          CollectiveId: collective.id,
          MemberCollectiveId: accountant.CollectiveId,
          role: roles.ACCOUNTANT,
        });
        const accountantExpense = await fakeExpense({
          CollectiveId: collective.id,
          FromCollectiveId: admin.CollectiveId,
          UserId: expenseSubmitter.id,
          description: 'Accountant comment role',
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, expense: { legacyId: accountantExpense.id } } },
          accountant,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.PUBLIC);
      });
    });

    describe('order (private notes only; API only allows fiscal host admins to comment)', () => {
      let orderHost;
      let orderCollective;
      let order: FakeOrder;
      let orderHostAdmin: User;

      before(async () => {
        orderHost = await fakeActiveHost();
        orderHostAdmin = await fakeUser();
        await fakeMember({
          CollectiveId: orderHost.id,
          MemberCollectiveId: orderHostAdmin.CollectiveId,
          role: roles.ADMIN,
        });
        orderCollective = await fakeCollective({ HostCollectiveId: orderHost.id });
        const contributor = await fakeUser();
        order = await fakeOrder({
          CollectiveId: orderCollective.id,
          CreatedByUserId: contributor.id,
          FromCollectiveId: contributor.CollectiveId,
        });
      });

      it('sets HOST_ADMIN when a fiscal host admin posts a private note', async () => {
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          {
            comment: {
              html,
              type: CommentType.PRIVATE_NOTE,
              order: { legacyId: order.id },
            },
          },
          orderHostAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.HOST_ADMIN);
      });
    });

    describe('hostApplication', () => {
      it('sets COLLECTIVE_ADMIN when the applying collective admin comments', async () => {
        const appHost = await fakeActiveHost();
        const appHostAdmin = await fakeUser();
        await fakeMember({
          CollectiveId: appHost.id,
          MemberCollectiveId: appHostAdmin.CollectiveId,
          role: roles.ADMIN,
        });

        const applicantAdmin = await fakeUser();
        const applyingCollective = await fakeCollective({
          HostCollectiveId: appHost.id,
          admin: applicantAdmin,
          isActive: false,
          approvedAt: null,
        });
        const hostApplication = await fakeHostApplication({
          CollectiveId: applyingCollective.id,
          HostCollectiveId: appHost.id,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          {
            comment: {
              html,
              hostApplication: { id: idEncode(hostApplication.id, 'host-application') },
            },
          },
          applicantAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.COLLECTIVE_ADMIN);
      });

      it('sets HOST_ADMIN when the fiscal host admin comments', async () => {
        const appHost = await fakeActiveHost();
        const appHostAdmin = await fakeUser();
        await fakeMember({
          CollectiveId: appHost.id,
          MemberCollectiveId: appHostAdmin.CollectiveId,
          role: roles.ADMIN,
        });

        const applicantAdmin = await fakeUser();
        const applyingCollective = await fakeCollective({
          HostCollectiveId: appHost.id,
          admin: applicantAdmin,
          isActive: false,
          approvedAt: null,
        });
        const hostApplication = await fakeHostApplication({
          CollectiveId: applyingCollective.id,
          HostCollectiveId: appHost.id,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          {
            comment: {
              html,
              hostApplication: { id: idEncode(hostApplication.id, 'host-application') },
            },
          },
          appHostAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.HOST_ADMIN);
      });
    });

    describe('update', () => {
      let updHost;
      let updCollective: Collective;
      let updHostAdmin: User;
      let updCollectiveAdmin: User;

      before(async () => {
        updHost = await fakeActiveHost();
        updHostAdmin = await fakeUser();
        await fakeMember({
          CollectiveId: updHost.id,
          MemberCollectiveId: updHostAdmin.CollectiveId,
          role: roles.ADMIN,
        });
        updCollectiveAdmin = await fakeUser();
        updCollective = await fakeCollective({
          HostCollectiveId: updHost.id,
          admin: updCollectiveAdmin,
        });
      });

      it('sets HOST_ADMIN when a fiscal host admin comments on a published update', async () => {
        const update = await fakeUpdate({
          CollectiveId: updCollective.id,
          FromCollectiveId: updCollectiveAdmin.CollectiveId,
          CreatedByUserId: updCollectiveAdmin.id,
          publishedAt: new Date(),
          isPrivate: false,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, update: { id: idEncode(update.id, 'update') } } },
          updHostAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.HOST_ADMIN);
      });

      it('sets COLLECTIVE_ADMIN when a collective admin comments', async () => {
        const update = await fakeUpdate({
          CollectiveId: updCollective.id,
          FromCollectiveId: updCollectiveAdmin.CollectiveId,
          CreatedByUserId: updCollectiveAdmin.id,
          publishedAt: new Date(),
          isPrivate: false,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, update: { id: idEncode(update.id, 'update') } } },
          updCollectiveAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.COLLECTIVE_ADMIN);
      });

      it('sets SUBMITTER when the update author comments and is not a collective admin', async () => {
        const author = await fakeUser();
        const update = await fakeUpdate({
          CollectiveId: updCollective.id,
          FromCollectiveId: author.CollectiveId,
          CreatedByUserId: author.id,
          publishedAt: new Date(),
          isPrivate: false,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, update: { id: idEncode(update.id, 'update') } } },
          author,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.SUBMITTER);
      });

      it('sets BACKER when a financial backer comments on a private update for contributors', async () => {
        const backer = await fakeUser();
        await fakeMember({
          CollectiveId: updCollective.id,
          MemberCollectiveId: backer.CollectiveId,
          role: roles.BACKER,
        });
        const update = await fakeUpdate({
          CollectiveId: updCollective.id,
          FromCollectiveId: updCollectiveAdmin.CollectiveId,
          CreatedByUserId: updCollectiveAdmin.id,
          publishedAt: new Date(),
          isPrivate: true,
          notificationAudience: UPDATE_NOTIFICATION_AUDIENCE.FINANCIAL_CONTRIBUTORS,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, update: { id: idEncode(update.id, 'update') } } },
          backer,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.BACKER);
      });

      it('sets PUBLIC when a logged-in user with no role on the collective comments on a public published update', async () => {
        const outsider = await fakeUser();
        const update = await fakeUpdate({
          CollectiveId: updCollective.id,
          FromCollectiveId: updCollectiveAdmin.CollectiveId,
          CreatedByUserId: updCollectiveAdmin.id,
          publishedAt: new Date(),
          isPrivate: false,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, update: { id: idEncode(update.id, 'update') } } },
          outsider,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.PUBLIC);
      });
    });

    describe('conversation', () => {
      let convHost;
      let convCollective: Collective;
      let convCollectiveAdmin: User;
      let convHostAdmin: User;
      let convStarter: User;
      let conversation: Conversation;

      before(async () => {
        convHost = await fakeActiveHost();
        convHostAdmin = await fakeUser();
        await fakeMember({
          CollectiveId: convHost.id,
          MemberCollectiveId: convHostAdmin.CollectiveId,
          role: roles.ADMIN,
        });
        convCollectiveAdmin = await fakeUser();
        convCollective = await fakeCollective({
          HostCollectiveId: convHost.id,
          admin: convCollectiveAdmin,
        });
        convStarter = await fakeUser();
        conversation = await fakeConversation({
          CollectiveId: convCollective.id,
          CreatedByUserId: convStarter.id,
          FromCollectiveId: convStarter.CollectiveId,
        });
      });

      it('sets HOST_ADMIN when a fiscal host admin comments', async () => {
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, conversation: { legacyId: conversation.id } } },
          convHostAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.HOST_ADMIN);
      });

      it('sets COLLECTIVE_ADMIN when an admin of the conversation collective comments', async () => {
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, conversation: { legacyId: conversation.id } } },
          convCollectiveAdmin,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.COLLECTIVE_ADMIN);
      });

      it('sets SUBMITTER when the conversation author comments', async () => {
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, conversation: { legacyId: conversation.id } } },
          convStarter,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.SUBMITTER);
      });

      it('sets BACKER when a financial backer of the collective comments', async () => {
        const backer = await fakeUser();
        await fakeMember({
          CollectiveId: convCollective.id,
          MemberCollectiveId: backer.CollectiveId,
          role: roles.BACKER,
        });
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, conversation: { legacyId: conversation.id } } },
          backer,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.BACKER);
      });

      it('sets PUBLIC when a logged-in user with no relationship to the collective comments', async () => {
        const outsider = await fakeUser();
        const result = await utils.graphqlQueryV2(
          createCommentMutation,
          { comment: { html, conversation: { legacyId: conversation.id } } },
          outsider,
        );
        utils.expectNoErrorsFromResult(result);
        await expectCommentRole(result.data.createComment.id, CommentMainRole.PUBLIC);
      });

      it('returns their own profile to an author whose profile is private', async () => {
        const author = await fakeUser(undefined, { isPrivate: true, name: 'Private Profile' });
        const result = await utils.graphqlQueryV2(
          gql`
            mutation CreateComment($comment: CommentCreateInput!) {
              createComment(comment: $comment) {
                id
                fromAccount {
                  slug
                  name
                }
                account {
                  slug
                }
              }
            }
          `,
          { comment: { html, conversation: { legacyId: conversation.id } } },
          author,
        );
        utils.expectNoErrorsFromResult(result);
        expect(result.data.createComment.fromAccount.slug).to.eq(author.collective.slug);
        expect(result.data.createComment.fromAccount.name).to.eq('Private Profile');
        expect(result.data.createComment.account.slug).to.eq(convCollective.slug);
      });
    });
  });

  describe('limits on comment creation', () => {
    const createCommentMutation = gql`
      mutation CreateComment($comment: CommentCreateInput!) {
        createComment(comment: $comment) {
          id
        }
      }
    `;

    const limitMessage = 'Too many comments posted in a limited time frame. Please try again later.';
    const html = '<p>Hello</p>';

    let limitsHost: Collective, limitsHostAdmin: User, limitsCollective: Collective, limitsCollectiveAdmin: User;

    before(async () => {
      limitsHostAdmin = await fakeUser();
      limitsHost = await fakeActiveHost({ admin: limitsHostAdmin });
      limitsCollectiveAdmin = await fakeUser();
      limitsCollective = await fakeCollective({ HostCollectiveId: limitsHost.id, admin: limitsCollectiveAdmin });
    });

    beforeEach(async () => {
      await sessionCache.clear();
    });

    const postComment = (user: User, comment: Record<string, unknown>) =>
      utils.graphqlQueryV2(createCommentMutation, { comment: { html, ...comment } }, user);

    const postComments = async (nb: number, user: User, comment: Record<string, unknown>) => {
      for (let i = 0; i < nb; i++) {
        utils.expectNoErrorsFromResult(await postComment(user, comment));
      }
    };

    const expectRefused = (result: Awaited<ReturnType<typeof utils.graphqlQueryV2>>) => {
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].message).to.equal(limitMessage);
      expect(result.errors![0].extensions.code).to.equal('RateLimitExceeded');
    };

    /** Starts a new minute for the per-minute limit only, keeping the hourly counters */
    const startNewMinute = (user: User) => sessionCache.delete(`comment_create_per_minute_${user.id}`);

    const makePublicUpdate = () =>
      fakeUpdate({
        CollectiveId: limitsCollective.id,
        FromCollectiveId: limitsCollectiveAdmin.CollectiveId,
        CreatedByUserId: limitsCollectiveAdmin.id,
        publishedAt: new Date(),
        isPrivate: false,
      });

    it('refuses the 21st comment in a minute and creates nothing', async () => {
      const submitter = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: submitter.CollectiveId,
        UserId: submitter.id,
        CollectiveId: limitsCollective.id,
      });

      await postComments(20, submitter, { expense: { legacyId: expense.id } });
      expectRefused(await postComment(submitter, { expense: { legacyId: expense.id } }));

      expect(await models.Comment.count({ where: { ExpenseId: expense.id } })).to.equal(20);
      const activities = await models.Activity.count({
        where: { type: ActivityTypes.EXPENSE_COMMENT_CREATED, ExpenseId: expense.id },
      });
      expect(activities).to.equal(20);
    });

    it('refuses the 151st comment in an hour', async () => {
      const submitter = await fakeUser();
      const expense = await fakeExpense({
        FromCollectiveId: submitter.CollectiveId,
        UserId: submitter.id,
        CollectiveId: limitsCollective.id,
      });

      // 149 comments already posted in the last hour
      await sessionCache.increment(`comment_create_per_hour_${submitter.id}`, 149, 60 * 60);

      await postComments(1, submitter, { expense: { legacyId: expense.id } });
      expectRefused(await postComment(submitter, { expense: { legacyId: expense.id } }));
      expect(await models.Comment.count({ where: { ExpenseId: expense.id } })).to.equal(1);
    });

    it('refuses the 26th public comment in an hour on updates by a user who is not an admin', async () => {
      const user = await fakeUser();
      const update = await makePublicUpdate();
      const otherUpdate = await makePublicUpdate();

      await postComments(20, user, { update: { id: idEncode(update.id, 'update') } });
      await startNewMinute(user);
      await postComments(5, user, { update: { id: idEncode(otherUpdate.id, 'update') } });
      expectRefused(await postComment(user, { update: { id: idEncode(otherUpdate.id, 'update') } }));

      expect(await models.Comment.count({ where: { UpdateId: [update.id, otherUpdate.id] } })).to.equal(25);
    });

    it('refuses the 26th public comment in an hour on conversations by a user who is not an admin', async () => {
      const user = await fakeUser();
      const conversation = await fakeConversation({
        CollectiveId: limitsCollective.id,
        CreatedByUserId: user.id,
        FromCollectiveId: user.CollectiveId,
      });

      await postComments(20, user, { conversation: { legacyId: conversation.id } });
      await startNewMinute(user);
      await postComments(5, user, { conversation: { legacyId: conversation.id } });
      expectRefused(await postComment(user, { conversation: { legacyId: conversation.id } }));

      expect(await models.Comment.count({ where: { ConversationId: conversation.id } })).to.equal(25);
    });

    it('only applies the per-minute and per-hour limits to admins of the account on updates and conversations', async () => {
      const update = await makePublicUpdate();
      const conversation = await fakeConversation({
        CollectiveId: limitsCollective.id,
        CreatedByUserId: limitsCollectiveAdmin.id,
        FromCollectiveId: limitsCollectiveAdmin.CollectiveId,
      });

      // Admin of the account
      await postComments(20, limitsCollectiveAdmin, { update: { id: idEncode(update.id, 'update') } });
      await startNewMinute(limitsCollectiveAdmin);
      await postComments(20, limitsCollectiveAdmin, { update: { id: idEncode(update.id, 'update') } });
      expectRefused(await postComment(limitsCollectiveAdmin, { update: { id: idEncode(update.id, 'update') } }));
      expect(await models.Comment.count({ where: { UpdateId: update.id } })).to.equal(40);

      // Admin of its host
      await postComments(20, limitsHostAdmin, { conversation: { legacyId: conversation.id } });
      await startNewMinute(limitsHostAdmin);
      await postComments(10, limitsHostAdmin, { conversation: { legacyId: conversation.id } });
      expect(await models.Comment.count({ where: { ConversationId: conversation.id } })).to.equal(30);

      // Still held to the hourly limit
      await sessionCache.increment(`comment_create_per_hour_${limitsHostAdmin.id}`, 120, 60 * 60);
      expectRefused(await postComment(limitsHostAdmin, { conversation: { legacyId: conversation.id } }));
    });

    it('only applies the per-minute and per-hour limits to private notes of host admins on expenses', async () => {
      const expenses = await Promise.all(
        [1, 2, 3].map(() => fakeExpense({ CollectiveId: limitsCollective.id, status: ExpenseStatuses.PENDING })),
      );
      const privateNote = (expense: Expense) => ({ expense: { legacyId: expense.id }, type: CommentType.PRIVATE_NOTE });

      await postComments(20, limitsHostAdmin, privateNote(expenses[0]));
      expectRefused(await postComment(limitsHostAdmin, privateNote(expenses[1])));
      await startNewMinute(limitsHostAdmin);
      await postComments(20, limitsHostAdmin, privateNote(expenses[1]));
      await startNewMinute(limitsHostAdmin);
      await postComments(10, limitsHostAdmin, privateNote(expenses[2]));

      const notes = await models.Comment.count({
        where: { ExpenseId: expenses.map(e => e.id), type: CommentType.PRIVATE_NOTE },
      });
      expect(notes).to.equal(50);
    });

    it('counts each createComment of a request', async () => {
      const user = await fakeUser();
      const update = await makePublicUpdate();
      const updateId = idEncode(update.id, 'update');
      const aliases = Array.from({ length: 21 }, (_, i) => `c${i}: createComment(comment: $comment) { id }`);
      const query = `mutation CreateComments($comment: CommentCreateInput!) { ${aliases.join('\n')} }`;

      const result = await utils.graphqlQueryV2(query, { comment: { html, update: { id: updateId } } }, user);

      expectRefused(result);
      expect(result.errors![0].path).to.deep.equal(['c20']);
      expect(Object.values(result.data).filter(Boolean)).to.have.length(20);
      expect(await models.Comment.count({ where: { UpdateId: update.id } })).to.equal(20);
    });
  });

  describe('edit a comment', () => {
    let comment: Comment;
    const editCommentMutation = gql`
      mutation EditComment($comment: CommentUpdateInput!) {
        editComment(comment: $comment) {
          id
          html
        }
      }
    `;

    before(async () => {
      comment = await fakeComment({
        ExpenseId: expense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: expense.CollectiveId,
      });
    });

    it('fails to delete a comment if not logged in', async () => {
      const result = await utils.graphqlQueryV2(editCommentMutation, {
        comment: { id: idEncode(comment.id, 'comment') },
      });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You must be logged in to edit this comment');
    });

    it('fails if not authenticated as author or admin of collective', async () => {
      const user = await fakeUser();
      const result = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(comment.id, 'comment') } },
        user,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'You must be the author, an admin, or a community manager of this collective to edit this comment',
      );
    });

    it('fails to edit a comment on an expense that is being processed', async () => {
      const processingExpense = await fakeExpense({
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: collective.id,
        status: ExpenseStatuses.PROCESSING,
      });
      const processingComment = await fakeComment({
        ExpenseId: processingExpense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: processingExpense.CollectiveId,
        CreatedByUserId: admin.id,
      });
      const result = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(processingComment.id, 'comment'), html: '<p>Edited</p>' } },
        admin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You cannot edit or delete comments on expenses that are processing');
    });

    it('fails to edit a comment on an expense that is paid', async () => {
      const paidExpense = await fakeExpense({
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
      });
      const paidComment = await fakeComment({
        ExpenseId: paidExpense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: paidExpense.CollectiveId,
        CreatedByUserId: admin.id,
      });
      const result = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(paidComment.id, 'comment'), html: '<p>Edited</p>' } },
        admin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You cannot edit or delete comments on expenses that are paid');
    });

    it('fails to edit a comment on an expense that is scheduled for payment', async () => {
      const scheduledExpense = await fakeExpense({
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: collective.id,
        status: ExpenseStatuses.SCHEDULED_FOR_PAYMENT,
      });
      const scheduledComment = await fakeComment({
        ExpenseId: scheduledExpense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: scheduledExpense.CollectiveId,
        CreatedByUserId: admin.id,
      });
      const result = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(scheduledComment.id, 'comment'), html: '<p>Edited</p>' } },
        admin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'You cannot edit or delete comments on expenses that are scheduled for payment',
      );
    });

    it('allows fiscal host admin to edit a comment on a paid expense', async () => {
      const paidExpense = await fakeExpense({
        FromCollectiveId: hostAdmin.CollectiveId,
        CollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
      });
      const paidComment = await fakeComment({
        ExpenseId: paidExpense.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        CollectiveId: paidExpense.CollectiveId,
        CreatedByUserId: hostAdmin.id,
      });
      const html = '<p>Edited by host admin</p>';
      const result = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(paidComment.id, 'comment'), html } },
        hostAdmin,
      );
      utils.expectNoErrorsFromResult(result);
      expect(result.data.editComment.html).to.equal(html);
    });

    it('edits a comment successfully', async () => {
      const html = '<p>new <em>comment</em> text</p>';
      const result = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(comment.id, 'comment'), html } },
        admin,
      );
      utils.expectNoErrorsFromResult(result);

      // Check the returned edited comment has the correct value.
      result.errors && console.error(result.errors);
      expect(result.data.editComment.html).to.equal(html);

      // Check the database has the correct value.
      const commentFromDb = (await models.Comment.findByPk(comment.id))!;
      expect(commentFromDb.html).to.equal(html);
    });
    it('only keeps images uploaded to Open Collective when editing', async () => {
      const uploadedImageUrl = getS3URL(config.aws.s3.bucket, `comment/${uuid()}/receipt.png`);
      const html = `<p>Updated</p><img src="https://example.com/a.png" /><figure><img src="${uploadedImageUrl}" /></figure>`;
      const result = await utils.graphqlQueryV2(
        editCommentMutation,
        { comment: { id: idEncode(comment.id, 'comment'), html } },
        admin,
      );
      utils.expectNoErrorsFromResult(result);
      const expectedHtml = `<p>Updated</p><figure><img src="${uploadedImageUrl}" /></figure>`;
      expect(result.data.editComment.html).to.equal(expectedHtml);
      expect((await models.Comment.findByPk(comment.id))!.html).to.equal(expectedHtml);
    });
  });

  describe('delete Comment', () => {
    let comment: Comment;
    const deleteCommentMutation = gql`
      mutation DeleteComment($id: String!) {
        deleteComment(id: $id) {
          id
        }
      }
    `;

    before(async () => {
      comment = await fakeComment({
        ExpenseId: expense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: expense.CollectiveId,
      });
    });

    it('fails to delete a comment if not logged in', async () => {
      const result = await utils.graphqlQueryV2(deleteCommentMutation, { id: idEncode(comment.id, 'comment') });
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You must be logged in to delete this comment');
      return models.Comment.findByPk(comment.id).then(commentFound => {
        expect(commentFound).to.not.be.null;
      });
    });

    it('fails to delete a comment if logged in as another user', async () => {
      const user = await fakeUser();
      const result = await utils.graphqlQueryV2(deleteCommentMutation, { id: idEncode(comment.id, 'comment') }, user);
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'You need to be logged in as the author, an admin, a community manager, or as a host to delete this comment',
      );
      return models.Comment.findByPk(comment.id).then(commentFound => {
        expect(commentFound).to.not.be.null;
      });
    });

    it('fails to delete a comment on an expense that is being processed', async () => {
      const processingExpense = await fakeExpense({
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: collective.id,
        status: ExpenseStatuses.PROCESSING,
      });
      const processingComment = await fakeComment({
        ExpenseId: processingExpense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: processingExpense.CollectiveId,
        CreatedByUserId: admin.id,
      });
      const result = await utils.graphqlQueryV2(
        deleteCommentMutation,
        { id: idEncode(processingComment.id, 'comment') },
        admin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You cannot edit or delete comments on expenses that are processing');
      const commentFound = await models.Comment.findByPk(processingComment.id);
      expect(commentFound).to.not.be.null;
    });

    it('fails to delete a comment on an expense that is paid', async () => {
      const paidExpense = await fakeExpense({
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
      });
      const paidComment = await fakeComment({
        ExpenseId: paidExpense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: paidExpense.CollectiveId,
        CreatedByUserId: admin.id,
      });
      const result = await utils.graphqlQueryV2(
        deleteCommentMutation,
        { id: idEncode(paidComment.id, 'comment') },
        admin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal('You cannot edit or delete comments on expenses that are paid');
      const commentFound = await models.Comment.findByPk(paidComment.id);
      expect(commentFound).to.not.be.null;
    });

    it('fails to delete a comment on an expense that is scheduled for payment', async () => {
      const scheduledExpense = await fakeExpense({
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: collective.id,
        status: ExpenseStatuses.SCHEDULED_FOR_PAYMENT,
      });
      const scheduledComment = await fakeComment({
        ExpenseId: scheduledExpense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: scheduledExpense.CollectiveId,
        CreatedByUserId: admin.id,
      });
      const result = await utils.graphqlQueryV2(
        deleteCommentMutation,
        { id: idEncode(scheduledComment.id, 'comment') },
        admin,
      );
      expect(result.errors).to.exist;
      expect(result.errors![0].message).to.equal(
        'You cannot edit or delete comments on expenses that are scheduled for payment',
      );
      const commentFound = await models.Comment.findByPk(scheduledComment.id);
      expect(commentFound).to.not.be.null;
    });

    it('allows fiscal host admin to delete a comment on a paid expense', async () => {
      const paidExpense = await fakeExpense({
        FromCollectiveId: hostAdmin.CollectiveId,
        CollectiveId: collective.id,
        status: ExpenseStatuses.PAID,
      });
      const paidComment = await fakeComment({
        ExpenseId: paidExpense.id,
        FromCollectiveId: hostAdmin.CollectiveId,
        CollectiveId: paidExpense.CollectiveId,
        CreatedByUserId: hostAdmin.id,
      });
      const result = await utils.graphqlQueryV2(
        deleteCommentMutation,
        { id: idEncode(paidComment.id, 'comment') },
        hostAdmin,
      );
      utils.expectNoErrorsFromResult(result);
      const commentFound = await models.Comment.findByPk(paidComment.id);
      expect(commentFound).to.be.null;
    });

    it('deletes a comment', async () => {
      const result = await utils.graphqlQueryV2(deleteCommentMutation, { id: idEncode(comment.id, 'comment') }, admin);
      utils.expectNoErrorsFromResult(result);
      expect(result.errors).to.not.exist;
      return models.Comment.findByPk(comment.id).then(commentFound => {
        expect(commentFound).to.be.null;
      });
    });

    it('accepts publicId when deleting a comment', async () => {
      const anotherComment = await fakeComment({
        ExpenseId: expense.id,
        FromCollectiveId: admin.CollectiveId,
        CollectiveId: expense.CollectiveId,
      });
      const publicId =
        `${EntityShortIdPrefix.Comment}_${anotherComment.id}` as EntityPublicId<EntityShortIdPrefix.Comment>;
      await anotherComment.update({ publicId });

      const result = await utils.graphqlQueryV2(deleteCommentMutation, { id: publicId }, admin);

      utils.expectNoErrorsFromResult(result);
      await models.Comment.findByPk(anotherComment.id).then(commentFound => {
        expect(commentFound).to.be.null;
      });
    });
  });
});
