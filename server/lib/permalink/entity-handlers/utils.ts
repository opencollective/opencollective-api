import express from 'express';

import Collective from '../../../models/Collective';

export type Handler = (req: express.Request, res: express.Response) => Promise<void>;

export const notFound = (res: express.Response) => res.redirect(302, '/not-found');
export const redirect = (res: express.Response, url: string) => res.redirect(302, url);
export const accessDenied = (res: express.Response) => res.redirect(302, '/access-denied');

/** Redirections to these routes are errors or auth prompts: they must not carry the hash of the target entity */
const ROUTES_WITHOUT_HASH = ['/not-found', '/access-denied', '/signin'];

/**
 * Returns a response whose redirections append `#hash` to the target URL, so that a handler can delegate
 * to the handler of a parent entity while still pointing at a specific element of the page (e.g. a comment).
 */
export const withUrlHash = (res: express.Response, hash: string): express.Response => {
  const wrapped = Object.create(res);
  wrapped.redirect = (status: number, url: string) => {
    const shouldAppendHash = !ROUTES_WITHOUT_HASH.some(route => url === route || url.startsWith(`${route}?`));
    return res.redirect(status, shouldAppendHash ? `${url.split('#')[0]}#${hash}` : url);
  };
  return wrapped;
};

export const getDashboardRoute = (
  account: { slug?: string | null } | null | undefined,
  section: string | null = null,
  params: Record<string, string | number | null | undefined> = {},
) => {
  if (!account?.slug) {
    return '';
  }

  const route = `/dashboard/${account.slug}${section ? `/${section}` : ''}`;
  const searchParams = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) {
      searchParams.set(key, String(value));
    }
  }

  const query = searchParams.toString();
  return query ? `${route}?${query}` : route;
};

export const getCollectivePageRoute = async (
  collective: Collective & { parentCollective?: Collective },
): Promise<string> => {
  if (!collective) {
    return '';
  }

  if (collective.type === 'EVENT' || collective.type === 'PROJECT') {
    const parentCollective =
      collective.parentCollective ||
      collective.parent ||
      (collective.getParentCollective ? await collective.getParentCollective({ attributes: ['id', 'slug'] }) : null);
    const parentSlug = parentCollective?.slug || 'collective';
    return `/${parentSlug}/${collective.type === 'EVENT' ? 'events' : 'projects'}/${collective.slug}`;
  }

  return `/${collective.slug}`;
};
