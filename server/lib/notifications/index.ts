import axios, { AxiosError } from 'axios';
import config from 'config';

import { channels } from '../../constants';
import ActivityTypes, { HostApplicationActivities } from '../../constants/activities';
import { Activity, Notification } from '../../models';
import logger from '../logger';
import { reportErrorToSentry, reportMessageToSentry } from '../sentry';
import slackLib, { isDeadWebhookError } from '../slack';
import { parseToBoolean } from '../utils';
import {
  enrichActivityForWebhookPayload,
  getPinnedAxiosAgentsForWebhookUrl,
  sanitizeActivityForWebhookPayload,
  WebhookUrlNotAllowedError,
} from '../webhooks';

import { notifyByEmail } from './email';
import type { TypedActivity } from './typed-activity';

const shouldSkipActivity = (activity: TypedActivity) => {
  if (activity.type === ActivityTypes.COLLECTIVE_TRANSACTION_CREATED) {
    if (parseToBoolean(config.activities?.skipTransactions)) {
      return true;
    } else if (!['CONTRIBUTION', 'ADDED_FUNDS'].includes(activity.data?.transaction?.kind ?? '')) {
      return true;
    }
  }

  return false;
};

const publishToWebhook = async (notification: Notification, activity: TypedActivity): Promise<boolean> => {
  if (slackLib.isSlackWebhookUrl(notification.webhookUrl!)) {
    await slackLib.postActivityOnPublicChannel(activity, notification.webhookUrl!);
    return true;
  } else {
    const sanitizedActivity = sanitizeActivityForWebhookPayload(activity);
    const enrichedActivity = enrichActivityForWebhookPayload(sanitizedActivity);
    try {
      const agents = await getPinnedAxiosAgentsForWebhookUrl(notification.webhookUrl!);
      const response = await axios.post(notification.webhookUrl!, enrichedActivity, {
        maxRedirects: 0,
        timeout: 30000,
        ...agents,
      });
      return response.status >= 200 && response.status < 300;
    } catch (error) {
      if (error instanceof WebhookUrlNotAllowedError) {
        if (error.isUnresolvableHostname) {
          // The webhook's domain no longer exists (e.g. it expired): a configuration issue on the user's side
          logger.warn(`Skipping webhook #${notification.id}: ${error.message}`);
        } else {
          // Only send identifiers: the activity holds personal data and the webhook URL often embeds a secret
          reportMessageToSentry(`Blocked webhook delivery to disallowed URL`, {
            extra: {
              notificationId: notification.id,
              CollectiveId: notification.CollectiveId,
              activityId: activity.id,
              activityType: activity.type,
              reason: error.message,
            },
          });
        }
      }
      // Silently fail, we ignore the fact that the webhook is not reachable
      return false;
    }
  }
};

const dispatch = async (
  createdActivity: Activity,
  {
    onlyChannels = null,
    force = false,
    onlyAwaitEmails = false,
  }: { onlyChannels?: ReadonlyArray<`${channels}`> | null; force?: boolean; onlyAwaitEmails?: boolean } = {},
): Promise<void> => {
  // An activity is dispatched right after its creation, so it has what its creation site set: see `TypedActivity`
  const activity = createdActivity as TypedActivity;
  const shouldNotifyChannel = (channel: channels) => !onlyChannels || onlyChannels.includes(channel);

  if (shouldNotifyChannel(channels.EMAIL)) {
    try {
      await notifyByEmail(activity);
    } catch (e) {
      if (!(['ci', 'test', 'e2e'] as Array<string | undefined>).includes(config.env)) {
        reportErrorToSentry(e as Error, {
          extra: { activityId: activity.id, onlyChannels, force },
        });
      }
    }
  }

  const dispatchToOtherChannels = async () => {
    // process notification entries for slack, webhooks, etc...
    if (!activity.CollectiveId || !activity.type) {
      return;
    }

    if (shouldSkipActivity(activity) && !force) {
      return;
    }

    // Some activities involve multiple collectives (eg. collective applying to a host). Host application
    // activities are all recorded on the applicant, so the host has to be notified explicitly.
    const collectiveIdsToNotify = [activity.CollectiveId];
    if (HostApplicationActivities.includes(activity.type) && activity.data?.host?.id) {
      collectiveIdsToNotify.push(activity.data.host.id);
    }

    const where = {
      CollectiveId: collectiveIdsToNotify,
      type: [ActivityTypes.ACTIVITY_ALL, activity.type],
      active: true,
    };

    const notificationChannels = await Notification.findAll({ where });
    return Promise.all(
      notificationChannels.map(async notifConfig => {
        if (!shouldNotifyChannel(notifConfig.channel!)) {
          return;
        }

        try {
          if (notifConfig.channel === channels.SLACK) {
            await slackLib.postActivityOnPublicChannel(activity, notifConfig.webhookUrl!);
            notifConfig.recordSuccess(); // No need to await
          } else if (notifConfig.channel === channels.WEBHOOK) {
            // Send message to Webhook and ignore any failures
            const success = await publishToWebhook(notifConfig, activity).catch(e => {
              logger.error(`Error notifying webhook #${notifConfig.id}`);
              logger.debug(e);
            });
            if (success) {
              notifConfig.recordSuccess(); // No need to await
            }
          }
        } catch (e) {
          if (isDeadWebhookError(e)) {
            // The webhook was deleted on the provider's side, already logged by the Slack lib
            return;
          }

          // The webhook URL often embeds a secret: only send identifiers
          const stringifiedError = e instanceof AxiosError ? `${e.response?.status} ${e.response?.statusText}` : e;
          if (e instanceof AxiosError) {
            e.message = `Error sending Activity notification`;
          }
          reportErrorToSentry(e as Error, {
            tags: { notificationChannel: notifConfig.channel! },
            // Group failures per channel (and status, added by the Sentry lib) without exposing the URL
            requestPath: e instanceof AxiosError ? `${notifConfig.channel}/[REDACTED]` : undefined,
            extra: {
              activityId: activity.id,
              activityType: activity.type,
              notificationId: notifConfig.id,
              CollectiveId: notifConfig.CollectiveId,
              onlyChannels,
              force,
              stringifiedError,
            },
          });
        }
      }),
    );
  };

  if (onlyAwaitEmails) {
    dispatchToOtherChannels();
  } else {
    await dispatchToOtherChannels();
  }
};

export default dispatch;
