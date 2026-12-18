import { EntityShortIdPrefix, isEntityPublicId } from '../entity-map';

import { accessDenied, type Handler, notFound, redirect } from './utils';

export const handleNotFound: Handler = async (_req, res) => {
  return notFound(res);
};

export const handleAccessDenied: Handler = async (_req, res) => {
  return accessDenied(res);
};

/** Preserves the comment targeted by a permalink (`?commentId=cmt_xxx`) when sending the user through sign in */
export const preserveTargetedComment = (url: string, query: { commentId?: unknown }): string => {
  if (!isEntityPublicId(query?.commentId, EntityShortIdPrefix.Comment)) {
    return url;
  }

  const [base, existingQuery] = url.split('?');
  const params = new URLSearchParams(existingQuery);
  params.set('commentId', query.commentId);
  return `${base}?${params.toString()}`;
};

export const handleUnauthorized: Handler = async (_req, res) => {
  const id = _req.params.id;
  const permalink = preserveTargetedComment(`/permalink/${id}`, _req.query);
  return redirect(res, `/signin?next=${encodeURIComponent(permalink)}`);
};
