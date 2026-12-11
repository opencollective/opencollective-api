import DataLoader from 'dataloader';
import express from 'express';
import { groupBy, set, uniqBy } from 'lodash';
import { QueryTypes, Sequelize } from 'sequelize';

import { ReactionEmoji } from '../../constants/reaction-emoji';
import models, { Op, sequelize } from '../../models';
import Comment from '../../models/Comment';
import EmojiReaction from '../../models/EmojiReaction';

type CommentCountByExpenseIdAndType = {
  ExpenseId: number;
  type: string | string[];
  /** Only count the private notes written since this date */
  privateNotesSince?: Date | null;
};

type CommentsPageByExpenseKey = {
  ExpenseId: number;
  type: string[];
  /** Only `createdAt` exists on comments among the chronological fields */
  orderBy: { field: 'createdAt'; direction: 'ASC' | 'DESC' };
  limit: number;
  offset: number;
  /** Only return the private notes written since this date */
  privateNotesSince?: Date | null;
};

const getCommentsPageGroupKey = (key: CommentsPageByExpenseKey): string =>
  `${[...key.type].sort().join('|')}.${key.orderBy.field}.${key.orderBy.direction}.${key.limit}.${key.offset}`;

export default {
  /**
   * One page of comments (ordered by `createdAt`) for each expense, fetched with a single query per
   * distinct (type, orderBy, limit, offset) instead of one query per expense.
   */
  pageByExpense: (): DataLoader<CommentsPageByExpenseKey, Comment[]> =>
    new DataLoader(
      async (keys: readonly CommentsPageByExpenseKey[]) => {
        const results = new Map<string, Comment[]>();
        const groups = groupBy(keys, getCommentsPageGroupKey);
        await Promise.all(
          Object.values(groups).map(async groupKeys => {
            const { type, orderBy, limit, offset } = groupKeys[0];
            const sqlDirection = orderBy.direction === 'DESC' ? 'DESC' : 'ASC';
            const uniqueKeys = uniqBy(groupKeys, 'ExpenseId'); // The date only depends on the expense
            const comments = await sequelize.query<Comment>(
              `
              SELECT * FROM (
                SELECT c.*, ROW_NUMBER() OVER (
                  PARTITION BY c."ExpenseId" ORDER BY c."createdAt" ${sqlDirection}, c."id" ${sqlDirection}
                ) AS "__position"
                FROM "Comments" c
                INNER JOIN unnest(ARRAY[:expenseIds]::integer[], ARRAY[:privateNotesSince]::timestamptz[])
                  AS k("ExpenseId", "privateNotesSince") ON k."ExpenseId" = c."ExpenseId"
                WHERE c."type" IN (:types)
                AND (c."type" != 'PRIVATE_NOTE' OR k."privateNotesSince" IS NULL OR c."createdAt" >= k."privateNotesSince")
                AND c."deletedAt" IS NULL
              ) AS ranked
              WHERE "__position" > :offset AND "__position" <= :offset::bigint + :limit
              ORDER BY "ExpenseId", "__position"
              `,
              {
                type: QueryTypes.SELECT,
                model: models.Comment,
                mapToModel: true,
                replacements: {
                  expenseIds: uniqueKeys.map(k => k.ExpenseId),
                  privateNotesSince: uniqueKeys.map(k => k.privateNotesSince || null),
                  types: type,
                  offset,
                  limit,
                },
              },
            );

            // `__position` is only used for the window, not a Comment attribute
            comments.forEach(comment => delete comment.dataValues['__position']);
            const byExpenseId = groupBy(comments, 'ExpenseId');
            const groupKey = getCommentsPageGroupKey(groupKeys[0]);
            groupKeys.forEach(k => results.set(`${k.ExpenseId}.${groupKey}`, byExpenseId[k.ExpenseId] || []));
          }),
        );

        return keys.map(k => results.get(`${k.ExpenseId}.${getCommentsPageGroupKey(k)}`) || []);
      },
      // Batched but not cached: a comment written earlier in the same request must appear in later pages
      { cache: false },
    ),

  countByExpenseAndType: (): DataLoader<CommentCountByExpenseIdAndType, number> =>
    new DataLoader(
      async (ExpenseIdAndType: ReadonlyArray<CommentCountByExpenseIdAndType>) => {
        const counters = await models.Comment.count({
          attributes: ['ExpenseId'],
          where: {
            [Op.or]: ExpenseIdAndType.map(({ ExpenseId, type, privateNotesSince }) =>
              privateNotesSince
                ? {
                    ExpenseId,
                    type,
                    [Op.or]: [{ type: { [Op.ne]: 'PRIVATE_NOTE' } }, { createdAt: { [Op.gte]: privateNotesSince } }],
                  }
                : { ExpenseId, type },
            ),
          },
          group: ['ExpenseId'],
        });
        return ExpenseIdAndType.map(({ ExpenseId }) => counters.find(c => c.ExpenseId === ExpenseId)?.count || 0);
      },
      {
        cacheKeyFn: arg => {
          const type = Array.isArray(arg.type) ? arg.type.sort().join('|') : arg.type;
          return `${arg.ExpenseId}.${type}.${arg.privateNotesSince?.toISOString() || ''}`;
        },
      },
    ),

  countByHostApplication: () => {
    return new DataLoader<number, { comments: number; privateNotes: number }>(async hostApplicationIds => {
      const counters = (await models.Comment.findAll({
        raw: true,
        attributes: [
          ['"HostApplicationId"', '"HostApplicationId"'],
          [
            Sequelize.literal(`count("HostApplicationId") filter (where "type" = 'COMMENT'::"enum_Comments_type")`),
            '"comments"',
          ],
          [
            Sequelize.literal(
              `count("HostApplicationId") filter (where "type" = 'PRIVATE_NOTE'::"enum_Comments_type")`,
            ),
            '"privateNotes"',
          ],
        ],
        where: { HostApplicationId: hostApplicationIds },
        group: ['HostApplicationId'],
      })) as unknown as { HostApplicationId: number; comments: number; privateNotes: number }[];

      return hostApplicationIds.map(HostApplicationId => {
        const count = counters.find(c => c.HostApplicationId === HostApplicationId);
        return {
          comments: count?.comments || 0,
          privateNotes: count?.privateNotes || 0,
        };
      });
    });
  },

  reactionsByCommentId: (): DataLoader<number, EmojiReaction> => {
    return new DataLoader(async commentIds => {
      type ReactionsListQueryResult = [{ CommentId: number; emoji: ReactionEmoji; count: number }];
      const reactionsList = (await models.EmojiReaction.count({
        where: { CommentId: { [Op.in]: commentIds } },
        group: ['CommentId', 'emoji'],
      })) as unknown as ReactionsListQueryResult;

      const reactionsMap = {};
      reactionsList.forEach(({ CommentId, emoji, count }) => {
        set(reactionsMap, [CommentId, emoji], count);
      });

      return commentIds.map(id => reactionsMap[id] || {});
    });
  },

  remoteUserReactionsByCommentId: (req: express.Request): DataLoader<number, typeof models.EmojiReaction> => {
    return new DataLoader(async commentIds => {
      if (!req.remoteUser) {
        return commentIds.map(() => []);
      }

      type ReactionsListQueryResult = [{ CommentId: number; emojis: ReactionEmoji[] }];
      const reactionsList = (await models.EmojiReaction.findAll({
        attributes: ['CommentId', [sequelize.fn('ARRAY_AGG', sequelize.col('emoji')), 'emojis']],
        where: { FromCollectiveId: req.remoteUser.CollectiveId, CommentId: { [Op.in]: commentIds } },
        group: ['CommentId'],
        raw: true,
      })) as unknown as ReactionsListQueryResult;

      const reactionsMap = {};
      reactionsList.forEach(reaction => {
        reactionsMap[reaction.CommentId] = reaction.emojis;
      });

      return commentIds.map(id => reactionsMap[id] || []);
    });
  },
};
