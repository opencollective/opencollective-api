import { CreationOptional, ForeignKey, InferAttributes, InferCreationAttributes, NonAttribute, Op } from 'sequelize';

import { EntityShortIdPrefix } from '../lib/permalink/entity-map';
import { buildSanitizerOptions, sanitizeHTML } from '../lib/sanitize-html';
import sequelize, { DataTypes } from '../lib/sequelize';
import Temporal from '../lib/sequelize-temporal';

import Collective from './Collective';
import Conversation from './Conversation';
import Expense from './Expense';
import HostApplication from './HostApplication';
import { ModelWithPublicId } from './ModelWithPublicId';
import Order from './Order';
import Update from './Update';
import User from './User';

// Options for sanitizing comment's body. Only images uploaded to Open Collective are kept.
const sanitizeOptions = buildSanitizerOptions({
  basicTextFormatting: true,
  multilineTextFormatting: true,
  links: true,
  imagesInternal: true,
});

export enum CommentType {
  COMMENT = 'COMMENT',
  PRIVATE_NOTE = 'PRIVATE_NOTE',
}

export enum CommentMainRole {
  HOST_ADMIN = 'HOST_ADMIN',
  COLLECTIVE_ADMIN = 'COLLECTIVE_ADMIN',
  FROM_COLLECTIVE_ADMIN = 'FROM_COLLECTIVE_ADMIN',
  SUBMITTER = 'SUBMITTER',
  BACKER = 'BACKER',
  PUBLIC = 'PUBLIC',
}

class Comment extends ModelWithPublicId<
  EntityShortIdPrefix.Comment,
  InferAttributes<Comment>,
  InferCreationAttributes<Comment>
> {
  public static readonly nanoIdPrefix = EntityShortIdPrefix.Comment;
  public static readonly tableName = 'Comments' as const;

  declare public readonly id: CreationOptional<number>;
  declare public CollectiveId: number;
  declare public FromCollectiveId: number;
  declare public CreatedByUserId: ForeignKey<User['id']> | null;
  declare public ExpenseId: ForeignKey<Expense['id']> | null;
  declare public HostApplicationId: ForeignKey<HostApplication['id']> | null;
  declare public OrderId: number | null;
  declare public UpdateId: number | null;
  declare public ConversationId: number | null;
  declare public html: string | null;
  declare public type: CreationOptional<CommentType>;
  declare public mainCommenterRole: CreationOptional<CommentMainRole>;
  declare public createdAt: CreationOptional<Date>;
  declare public updatedAt: CreationOptional<Date>;
  declare public deletedAt: CreationOptional<Date | null>;

  declare public fromCollective?: NonAttribute<Collective>;
  declare public collective?: NonAttribute<Collective>;
  declare public expense?: NonAttribute<Expense>;
  declare public hostApplication?: NonAttribute<HostApplication>;
  declare public order?: NonAttribute<Order>;
  declare public conversation?: NonAttribute<Conversation>;
  declare public commentUpdate?: NonAttribute<Update>;

  // Returns the User model of the User that created this Comment
  getUser = function (this: Comment) {
    return User.findByPk(this.CreatedByUserId);
  };

  /**
   * Getters
   */
  get info(): NonAttribute<Partial<Comment>> {
    return {
      id: this.id,
      publicId: this.publicId,
      html: this.html,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  get minimal(): NonAttribute<Partial<Comment>> {
    return {
      id: this.id,
      publicId: this.publicId,
      createdAt: this.createdAt,
    };
  }

  get activity(): NonAttribute<Partial<Comment>> {
    return {
      id: this.id,
      publicId: this.publicId,
      createdAt: this.createdAt,
    };
  }
}

Comment.init(
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },

    publicId: {
      type: DataTypes.STRING,
      unique: true,
    },

    CollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: false,
    },

    FromCollectiveId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Collectives',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    CreatedByUserId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Users',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    ExpenseId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Expenses',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    HostApplicationId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'HostApplications',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    OrderId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Orders',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    UpdateId: {
      type: DataTypes.INTEGER,
      references: {
        model: 'Updates',
        key: 'id',
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    ConversationId: {
      type: DataTypes.INTEGER,
      references: { key: 'id', model: 'Conversations' },
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
      allowNull: true,
    },

    html: {
      type: DataTypes.TEXT,
      validate: {
        notEmpty: { msg: 'Comment is empty' }, // e.g. when it only contained content removed by the sanitizer
      },
      set(value: string) {
        if (value) {
          const cleanHtml = sanitizeHTML(value, sanitizeOptions).trim();
          this.setDataValue('html', cleanHtml);
        }
      },
    },

    createdAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },

    updatedAt: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },

    deletedAt: {
      type: DataTypes.DATE,
    },

    type: {
      type: DataTypes.ENUM(...Object.values(CommentType)),
      defaultValue: CommentType.COMMENT,
      allowNull: false,
    },

    mainCommenterRole: {
      type: DataTypes.ENUM(...Object.values(CommentMainRole)),
      defaultValue: CommentMainRole.PUBLIC,
      allowNull: false,
      validate: {
        isIn: [Object.values(CommentMainRole)],
      },
    },
  },
  {
    sequelize,
    paranoid: true,
    hooks: {
      beforeCreate: instance => {
        if (
          !instance.ExpenseId &&
          !instance.UpdateId &&
          !instance.ConversationId &&
          !instance.HostApplicationId &&
          !instance.OrderId
        ) {
          throw new Error(
            'Comment must be linked to an expense, an update, a conversation, a host application or an order',
          );
        }
      },
      beforeDestroy: async (comment, options) => {
        if (comment.ConversationId) {
          const transaction = options.transaction;
          const conversation = await Conversation.findOne({ where: { RootCommentId: comment.id }, transaction });
          if (conversation) {
            await conversation.destroy();
            await Comment.destroy({
              where: { id: { [Op.not]: comment.id }, ConversationId: conversation.id },
              transaction,
            });
          }
        }
      },
      afterUpdate: async (comment, options) => {
        if (comment.ConversationId) {
          const transaction = options.transaction;
          const conversation = await Conversation.findOne({ where: { RootCommentId: comment.id }, transaction });
          if (conversation) {
            await conversation.update({ summary: comment.html }, { transaction });
          }
        }
      },
    },
  },
);

Temporal(Comment, sequelize);

export default Comment;
