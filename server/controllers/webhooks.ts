import type express from 'express';

import logger from '../lib/logger';
import { MutexLockError } from '../lib/mutex';
import { handlePlaidWebhookEvent } from '../lib/plaid/webhooks';
import { reportErrorToSentry } from '../lib/sentry';
import { OrderLockedError } from '../models/Order';
import paymentProviders from '../paymentProviders';
import paypalWebhookHandler from '../paymentProviders/paypal/webhook';
import transferwiseWebhookHandler from '../paymentProviders/transferwise/webhook';

export async function stripeWebhook(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): Promise<void> {
  try {
    await paymentProviders.stripe.webhook(req);
    res.sendStatus(200);
  } catch (error) {
    if (error instanceof OrderLockedError) {
      // Another process is working on this order: Stripe will deliver the event again later
      logger.info(
        `stripe/webhook : order locked while handling ${req.body?.type} event ${req.body?.id}, Stripe will retry`,
      );
      res.sendStatus(409);
      return;
    }

    logger.error(`stripe/webhook : ${(error as Error).message}`, { body: req.body });
    reportErrorToSentry(error as Error, { req, handler: 'WEBHOOK' });
    next(error);
  }
}

export async function transferwiseWebhook(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): Promise<void> {
  try {
    await transferwiseWebhookHandler(req as express.Request & { rawBody: string });
    res.sendStatus(200);
  } catch (e) {
    if (e instanceof MutexLockError) {
      // Concurrent delivery for the same expense: ask Wise to retry later instead of going through the error handler
      res.set('Retry-After', '60').sendStatus(503);
    } else {
      next(e);
    }
  }
}

export async function paypalWebhook(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): Promise<void> {
  try {
    await paypalWebhookHandler(req);
    res.sendStatus(200);
  } catch (e) {
    next(e);
  }
}

export async function plaidWebhook(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): Promise<void> {
  try {
    await handlePlaidWebhookEvent(req);
    res.sendStatus(200);
  } catch (error) {
    logger.error(`plaid/webhook : ${(error as Error).message}`, { body: req.body });
    reportErrorToSentry(error as Error, { req, handler: 'WEBHOOK' });
    next(error);
  }
}
