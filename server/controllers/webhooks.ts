import type express from 'express';

import logger from '../lib/logger';
import { handlePlaidWebhookEvent } from '../lib/plaid/webhooks';
import { reportErrorToSentry } from '../lib/sentry';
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
    next(e);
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
