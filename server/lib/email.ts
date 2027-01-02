import config from 'config';
import debugLib from 'debug';
import { htmlToText } from 'html-to-text';
import juice from 'juice';
import { cloneDeep, get, includes, isArray, merge, pick } from 'lodash';
import nodemailer, { type SendMailOptions, type SMTPSentMessageInfo } from 'nodemailer';

import { activities } from '../constants';
import { EmailTheme } from '../constants/email-theme';
import { ENGINEERING_DOMAINS } from '../constants/engineering-domains';
import models from '../models';
import type Collective from '../models/Collective';
import type User from '../models/User';

import templates, { EmailTemplates } from './emailTemplates';
import { timingSafeEqualString } from './encryption';
import logger from './logger';
import { redactSecrets, redactSecretsFromError, redactSecretsFromString } from './redact-secrets';
import { reportErrorToSentry } from './sentry';
import { isEmailInternal, sha512 } from './utils';

const debug = debugLib('email');
const isDev = config.env === 'development';

type SendMessageOptions = Pick<
  SendMailOptions,
  'from' | 'cc' | 'to' | 'bcc' | 'subject' | 'text' | 'html' | 'headers' | 'attachments'
> & {
  tag?: string;
  replyTo?: string;
  sendEvenIfNotProduction?: boolean;
  type?: EmailTemplates | 'onboarding';
  isTransactional?: boolean;
  unsubscribeUrl?: string;
  accountSlug?: string;
  listId?: string;
  customEmailHeaders?: Record<string, string>;
  /**
   * Skips the legacy `Notification.isActive` check on `data.user`. Set by `notify.*`, which already checks
   * the recipients' email subscriptions (in a single query for all recipients).
   */
  skipNotificationActiveCheck?: boolean;
};

type SendMessageData = {
  notificationTypeLabel?: string;
  unsubscribeUrl?: string;
  interval?: string;
  config?: unknown;
  theme?: typeof EmailTheme;
} & Record<string, unknown>;

export const getMailer = () => {
  if (config.mailpit.client && config.env !== 'production') {
    return nodemailer.createTransport({
      host: config.mailpit.host,
      ignoreTLS: true,
      port: config.mailpit.smtpPort,
    });
  }

  // Check for AWS SES credentials
  if (get(config, 'aws.ses.smtpUser') && get(config, 'aws.ses.smtpPassword')) {
    return nodemailer.createTransport({
      port: 465,
      host: 'email-smtp.us-west-1.amazonaws.com',
      secure: true,
      auth: {
        user: get(config, 'aws.ses.smtpUser'),
        pass: get(config, 'aws.ses.smtpPassword'),
      },
    });
  }

  // Fallback to Mailgun if configured
  if (get(config, 'mailgun.user') && get(config, 'mailgun.password')) {
    return nodemailer.createTransport({
      service: 'Mailgun',
      auth: {
        user: get(config, 'mailgun.user'),
        pass: get(config, 'mailgun.password'),
      },
    });
  }
};

/**
 * Returns the compiled template function for `template`, or `undefined` if it's not a known template.
 * Guards against inherited properties like `constructor` or `__proto__` being used as template names.
 */
const getTemplateRenderer = (template: string): (typeof templates)[EmailTemplates] | undefined => {
  if (!Object.hasOwn(templates, template)) {
    return undefined;
  }

  const renderer = templates[template as EmailTemplates];
  return typeof renderer === 'function' ? renderer : undefined;
};

const render = (template: string, data: Record<string, unknown>) => {
  const renderTemplate = getTemplateRenderer(template);
  if (!renderTemplate) {
    throw new Error(`Invalid email template: ${template}`);
  }

  const collectiveImage = (data.collective as { image?: string } | undefined)?.image;
  data.imageNotSvg = Boolean(collectiveImage) && !collectiveImage!.endsWith('.svg');
  data = merge({}, data);
  delete data.config;
  data.config = { host: config.host };

  const html = juice(renderTemplate(data));
  const text = htmlToText(html);
  return { text, html };
};

const generateUnsubscribeToken = (email: string, collectiveSlug: string | null | undefined, type: string) => {
  const uid = `${email}.${collectiveSlug || 'any'}.${type}.${config.keys.opencollective.emailUnsubscribeSecret}`;
  return sha512(uid);
};

/**
 * Legacy MD5 tokens (emails sent before June 2020) are no longer accepted.
 */
const isValidUnsubscribeToken = (
  token: string | null | undefined,
  email: string,
  collectiveSlug: string | null | undefined,
  type: string,
) => {
  return timingSafeEqualString(token, emailLib.generateUnsubscribeToken(email, collectiveSlug, type));
};

/*
 * Gets the body from a string (usually a template)
 */
export const getTemplateAttributes = (str: string) => {
  let index = 0;
  const lines = str.split('\n');
  const attributes: { body: string; subject: string; [attribute: string]: string } = { body: '', subject: '' };
  let tokens: RegExpMatchArray | null;
  do {
    tokens = lines[index++].match(/^([a-z]+):(.+)/i);
    if (tokens) {
      attributes[tokens[1].toLowerCase()] = tokens[2].replace(/<br( \/)?>/g, '\n').trim();
    }
  } while (tokens);

  attributes.body = lines.slice(index).join('\n').trim();
  return attributes;
};

const filterBccForTestEnv = (emails: SendMailOptions['bcc']): SendMailOptions['bcc'] => {
  if (!emails) {
    return emails;
  }

  const isString = typeof emails === 'string';
  const list = isString ? emails.split(',') : (emails as string[]);
  const filtered = list.filter(isEmailInternal);
  return isString ? filtered.join(',') : filtered;
};

/*
 * sends an email message to a recipient with given subject and body
 */
const sendMessage = (
  recipients: string | string[],
  subject: string,
  html: string,
  options: SendMessageOptions = {},
): Promise<SMTPSentMessageInfo | void> => {
  if (!isArray(recipients)) {
    recipients = [recipients];
  }

  // Double-check email validity
  recipients = recipients.filter(recipient => {
    if (!recipient || !recipient.match(/.+@.+\..+/)) {
      debug(`${recipient} is an invalid email address, skipping`);
      return false;
    } else {
      return true;
    }
  }) as string[];

  // Add environment to subject if not prod
  if (config.env === 'staging') {
    subject = `[STAGING] ${subject}`;
  } else if (config.env !== 'production' && config.host.website !== 'https://opencollective.com') {
    subject = `[TESTING] ${subject}`;
  }

  let to: string | undefined;
  if (recipients.length > 0) {
    to = recipients.join(', ');
  }

  if (process.env.ONLY) {
    debug('Only sending email to ', process.env.ONLY);
    to = process.env.ONLY;
  } else if (config.env !== 'production') {
    if (!to) {
      debug('emailLib.sendMessage error: No recipient defined');
      return Promise.resolve();
    }

    // Filter users added as BCC
    options.bcc = filterBccForTestEnv(options.bcc);

    let sendToBcc = true;
    // Don't send to BCC if sendEvenIfNotProduction and NOT in testing env
    if (
      options.sendEvenIfNotProduction === true &&
      !(['ci', 'test'] as Array<string | undefined>).includes(config.env)
    ) {
      sendToBcc = false;
    }
    if (sendToBcc) {
      to = `emailbcc+${to.replace(/@/g, '-at-')}@opencollective.com`;
    }
  }

  if (recipients.length === 0) {
    debug('emailLib.sendMessage error: No recipient to send to, only sending to bcc', options.bcc);
  }

  const mailer = getMailer();
  if (mailer) {
    return new Promise((resolve, reject) => {
      const from = options.from || config.email.from;
      const replyTo = options.replyTo;
      const cc = options.cc;
      const bcc = options.bcc;
      const text = options.text;
      const attachments = options.attachments;

      // only attach tag in production to keep data clean
      const tag = config.env === 'production' ? options.tag : 'internal';
      // `tag` can be undefined when `sendMessage` is called directly without one
      const headers: Record<string, string> = { 'X-Mailgun-Tag': tag as string, 'X-Mailgun-Dkim': 'yes' };
      if (replyTo) {
        headers['Reply-To'] = replyTo;
      }
      if (options.accountSlug) {
        headers['X-OpenCollective-Account'] = options.accountSlug;
      }
      if (options.customEmailHeaders) {
        Object.assign(headers, options.customEmailHeaders);
      }
      if (options.listId) {
        headers['List-ID'] = options.listId;
      }
      if (options.unsubscribeUrl) {
        headers['List-Unsubscribe'] = `<${options.unsubscribeUrl}>`;
        headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
      }

      debug('mailer> sending email to ', to, 'bcc', bcc);

      return mailer.sendMail({ from, cc, to, bcc, subject, text, html, headers, attachments }, (err, info) => {
        if (err) {
          debug('>>> mailer.sendMail error', err);
          reportErrorToSentry(redactSecretsFromError(err), {
            transactionName: 'emailLib.sendMessage',
            extra: redactSecrets({ recipients, subject, html, options }) as Record<string, unknown>,
          });
          if (isDev && err.message.includes('ECONNREFUSED')) {
            return resolve();
          }
          return reject(err);
        } else {
          debug('>>> mailer.sendMail success', info);
          return resolve(info);
        }
      });
    });
  } else {
    debug('>>> mailer not configured');
    return Promise.resolve();
  }
};

/**
 * Get the label to unsubscribe from the email notification
 * Shown in the footer of the email following "To unsubscribe from "
 */
const getNotificationLabel = (template: string): string | undefined => {
  const notificationTypeLabels: Record<string, string> = {
    'collective.apply.for.host': 'notifications of new collectives applying to this host',
    'collective.order.created': 'notifications of new donations for this collective',
    'collective.comment.created': 'notifications of new comments submitted to this collective',
    'collective.expense.created': 'notifications of new expenses submitted to this collective',
    'collective.expense.approved.for.host': 'notifications of new expenses approved under this host',
    'collective.expense.paid.for.host': 'notifications of new expenses paid under this host',
    'collective.expense.scheduledForPayment.for.host': 'notifications of PayPal payouts scheduled under this host',
    'collective.member.created': 'notifications of new members',
    'collective.update.published': 'notifications of new updates from this collective',
    'collective.transaction.created': 'notifications of new transactions for this collective',
    onboarding: 'onboarding emails',
    'user.monthlyreport': 'monthly reports for backers',
    'user.yearlyreport': 'yearly reports',
    [activities.ORDER_PROCESSED]: 'thank you for your contribution',
    'conversation.comment.created': 'notifications of new comments submitted to this conversation',
    'update.comment.created': 'notifications of new comments submitted to this update',
    'expense.comment.created': 'notifications of new comments submitted to this expense',
  };

  return notificationTypeLabels[template];
};

/*
 * Given a template, recipient and data, generates email.
 */
const generateEmailFromTemplate = (
  template: string,
  recipient: string,
  data: SendMessageData = {},
  options: SendMessageOptions = {},
): ReturnType<typeof render> => {
  const slug = (get(options, 'collective.slug') || get(data, 'collective.slug') || '') as string;
  const hostSlug = get(data, 'host.slug') as string;
  const eventSlug = get(data, 'event.slug') as string;
  const projectSlug = get(data, 'project.slug') as string;
  const emailId = (get(options, 'type') || template) as string;

  // Populate the `listId` and `accountSlug` options to later populate the email headers. We're doing that here for
  // consistency with the unsubscribe link handling below, but mutating `data` is not ideal and should be refactored.
  if (options) {
    options.listId = slug ? `${slug}::${emailId}` : emailId;
    options.accountSlug = eventSlug ?? projectSlug ?? slug;
  }

  // If we are sending the same email to multiple recipients, it doesn't make sense to allow them to unsubscribe
  if (!isArray(recipient) && !options?.isTransactional) {
    data.notificationTypeLabel = getNotificationLabel(emailId);
    if (data.notificationTypeLabel) {
      // `bcc` is used when there is no recipient: both calls below already stringify it
      const unsubscribeEmail = String(recipient || options.bcc);
      const encodedEmail = encodeURIComponent(unsubscribeEmail);
      const unsubscribeToken = generateUnsubscribeToken(unsubscribeEmail, slug || 'undefined', emailId);
      // We don't support unsubscribe at the event/project level, so we use the collective `slug`. See https://github.com/opencollective/opencollective/issues/7243.
      data.unsubscribeUrl = `${config.host.website}/email/unsubscribe/${encodedEmail}/${slug || 'undefined'}/${emailId}/${unsubscribeToken}`;
    }
  }

  if (template === 'collective.approved') {
    if (['the-social-change-nest', 'opensource'].includes(hostSlug)) {
      template = `${template}.${hostSlug}`;
    }
  }

  if (template === activities.ORDER_PROCESSED) {
    if (['opensource'].includes(hostSlug)) {
      template = `${activities.ORDER_PROCESSED}.${hostSlug}`;
    } else if (includes(['laprimaire', 'lesbarbares', 'enmarchebe', 'monnaie-libre', 'captainfact_io'], slug)) {
      template = `${activities.ORDER_PROCESSED}.fr`;

      // xdamman: hack
      switch (data.interval) {
        case 'month':
          data.interval = 'mois';
          break;
        case 'year':
          data.interval = 'an';
          break;
      }
    }
  }

  data.config = pick(config, ['host']);
  data.theme = EmailTheme;

  const renderedTemplate = render(template, data); // Throws if the template is invalid
  return renderedTemplate;
};

const isNotificationActive = async (template: string, data: SendMessageData) => {
  const user = data.user as User;
  if (user && user.id) {
    return models.Notification.isActive(template, user, data.collective as Collective);
  } else {
    return true;
  }
};

/*
 * Given a template, recipient and data, generates email and sends it.
 */
const generateEmailFromTemplateAndSend = async (
  template: string,
  recipient: string,
  dataInput: SendMessageData,
  optionsInput: SendMessageOptions = {},
) => {
  if (!recipient) {
    logger.info(`Email with template '${template}' not sent. No recipient.`);
    return;
  }

  const notificationIsActive =
    optionsInput.skipNotificationActiveCheck || (await isNotificationActive(template, dataInput));
  if (!notificationIsActive) {
    logger.info(`Email with template '${template}' not sent. Recipient email notification is not active.`);
    return;
  }

  // The function calls below (especially `generateEmailFromTemplate`) mutate the data and options objects.
  const options = cloneDeep(optionsInput);
  const data = cloneDeep(dataInput);

  try {
    const renderedTemplate = generateEmailFromTemplate(template, recipient, data, options);
    const attributes = getTemplateAttributes(renderedTemplate.html);
    options.text = renderedTemplate.text;
    options.tag = template;
    options.unsubscribeUrl = data.unsubscribeUrl;
    debug(`Sending email to: ${recipient} subject: ${attributes.subject}`);
    return emailLib.sendMessage(recipient, attributes.subject, attributes.body, options);
  } catch (err) {
    logger.error(redactSecretsFromString((err as Error).message));
    reportErrorToSentry(redactSecretsFromError(err as Error), {
      severity: 'error',
      domain: ENGINEERING_DOMAINS.EMAIL_NOTIFICATIONS,
      extra: redactSecrets({ template, recipient, data, options }) as Record<string, unknown>,
    });
  }
};

const generateFromEmailHeader = (name: string, email = 'no-reply@opencollective.com') => {
  // Remove extra spaces/newlines and replace `"` by another quote character to avoid errors
  const sanitizedName = name.replace(/\s+/g, ' ').trim().replaceAll('"', '“');
  return `"${sanitizedName}" <${email}>`;
};

const emailLib = {
  render,
  sendMessage,
  generateUnsubscribeToken,
  isValidUnsubscribeToken,
  generateEmailFromTemplate,
  send: generateEmailFromTemplateAndSend,
  generateFromEmailHeader,
};

export default emailLib;
