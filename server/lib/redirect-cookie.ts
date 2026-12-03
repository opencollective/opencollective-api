import config from 'config';
import type { Response } from 'express';

const cookieName = 'rootRedirectDashboard';

export const setRedirectCookie = (res: Response) => {
  res.cookie(cookieName, 'true', {
    secure: true,
    httpOnly: true,
    sameSite: config.env === 'production' ? 'lax' : 'none',
    maxAge: 24 * 60 * 60 * 1000 * 365,
  });
};

export const clearRedirectCookie = (res: Response) => {
  res.clearCookie(cookieName);
};
