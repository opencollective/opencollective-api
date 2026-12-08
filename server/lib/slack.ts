/*
 * Slack message sending logic
 */

import axios, { AxiosError } from 'axios';
import config from 'config';

import activitiesLib from '../lib/activities';

import logger from './logger';
import { reportErrorToSentry } from './sentry';
import { isTrustedWebhookProviderUrl, toDiscordSlackCompatibleWebhookUrl } from './trusted-webhook-providers';

export const OPEN_COLLECTIVE_SLACK_CHANNEL = {
  ABUSE: 'abuse',
  ENGINEERING_ALERTS: 'engineeringAlerts',
} as const;

type OpenCollectiveSlackChannel = (typeof OPEN_COLLECTIVE_SLACK_CHANNEL)[keyof typeof OPEN_COLLECTIVE_SLACK_CHANNEL];
type SlackMessageOptions = Record<string, unknown>;

/** HTTP statuses returned by Slack (`no_service`) and Discord (`Unknown Webhook`) once a webhook has been deleted */
const DEAD_WEBHOOK_STATUSES = new Set([404, 410]);

export const isDeadWebhookError = (
  err: unknown,
): err is AxiosError & { response: NonNullable<AxiosError['response']> } =>
  axios.isAxiosError(err) && DEAD_WEBHOOK_STATUSES.has(err.response?.status);

const getWebhookHostname = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return 'invalid-url';
  }
};

export default {
  /*
   * Post a given activity to a public channel (meaning scrubbed info only)
   */
  postActivityOnPublicChannel(activity, webhookUrl: string) {
    const { message, options } = activitiesLib.formatMessageForPublicChannel(activity, 'slack');
    return this.postMessage(message, webhookUrl, options);
  },

  /**
   * Post a message on Open Collective's Slack. Channel must be a valid key of
   * `config.slack.webhooks`. Use the `OPEN_COLLECTIVE_SLACK_CHANNEL` helper.
   */
  postMessageToOpenCollectiveSlack(
    message: string,
    channel: OpenCollectiveSlackChannel,
    options: SlackMessageOptions | undefined = undefined,
  ) {
    const webhookUrl = config.slack!.webhooks![channel];
    if (webhookUrl) {
      return this.postMessage(message, webhookUrl, options);
    } else if (typeof webhookUrl === 'undefined') {
      logger.warn(`Unknown slack channel ${channel}`);
    }
  },

  /*
   * Posts a message to a slack webhook
   */
  async postMessage(msg: string, webhookUrl: string, options?: SlackMessageOptions) {
    if (!options) {
      options = {};
    }

    const slackOptions = {
      text: msg,
      username: 'OpenCollective',
      icon_url: 'https://opencollective.com/favicon.ico', // eslint-disable-line camelcase
      attachments: options.attachments || [],
    };

    // production check
    if (config.env !== 'production' && !process.env.TEST_SLACK) {
      return;
    }

    if (!slackOptions.text) {
      return;
    }

    const targetUrl = toDiscordSlackCompatibleWebhookUrl(webhookUrl);

    try {
      return await axios.post(targetUrl, slackOptions);
    } catch (err) {
      const isOpenCollectiveWebhook = Object.values(config.slack?.webhooks || {}).includes(webhookUrl);
      if (isDeadWebhookError(err) && !isOpenCollectiveWebhook) {
        // A user's webhook was deleted on the provider's side (Slack, Discord...): a configuration issue on their side
        logger.warn(`Slack-compatible webhook returned ${err.response.status}, it was probably deleted`);
      } else {
        // The webhook path holds the secret, only report the hostname. The message itself can hold personal data
        // (e.g. application answers), so only report its shape.
        const hostname = getWebhookHostname(targetUrl);
        reportErrorToSentry(err as Error, {
          requestPath: `${hostname}/[REDACTED]`,
          extra: {
            hostname,
            attachmentsCount: Array.isArray(slackOptions.attachments) ? slackOptions.attachments.length : 0,
          },
        });
      }
      throw err;
    }
  },

  isSlackWebhookUrl(url: string) {
    return isTrustedWebhookProviderUrl(url);
  },
};
